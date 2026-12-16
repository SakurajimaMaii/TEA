import { describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  Client,
  PROTOCOL_VERSION_META_KEY,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { SERVER_INSTRUCTIONS, buildApiReference } from "../src/guidance.js";
import { JevService } from "../src/jev/service.js";
import { SERVER_INFO } from "../src/mcp.js";
import { filterAppsByQuery } from "../src/reply.js";
import { TeaServer } from "../src/server.js";
import { SessionManager } from "../src/session.js";
import { extractLocateClickTarget } from "../src/vision.js";
import type { DeviceProvider, TargetPlatform } from "../src/device/types.js";
import { connectInMemoryMcpClient, createDirectToolHandlers } from "./helpers/tea-tools.js";
import { createSolidPng } from "./png-fixture.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_MAIN = path.resolve(__dirname, "../dist/main.js");

function findChildPids(ppid: number): number[] {
  const out = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" });
  const pids: number[] = [];
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const pid = Number(parts[0]);
    const parent = Number(parts[1]);
    if (Number.isInteger(pid) && parent === ppid) {
      pids.push(pid);
    }
  }
  return pids;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForPidExit(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return !isPidAlive(pid);
}

const FORBIDDEN_CONTRACT_TERMS = [
  "adb",
  "ActivityRecord",
  "UiAutomator",
  "AccessibilityNodeInfo",
  "Jev",
  "jev",
  "TypeSafe",
  "OpenRouter",
  "System One",
  "Noul",
  "Obsidian",
  "PTC",
  "DSH",
  "路线",
  "气泡",
  "page_ids",
  "bundleID",
  "Folder Note",
  "folder_note",
  "subPages",
  "is_host",
  "cycles",
  "宿主页",
  "strip_parent",
  "--promote",
  "iOS",
];

const ALLOWED_PORTABLE_JSON_SCHEMA_KEYWORDS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "description",
  "title",
  "default",
  "examples",
]);

function assertCleanV2JsonSchema(schemaPath: string, node: unknown): void {
  expect(typeof node === "object" && node !== null && !Array.isArray(node)).toBe(true);
  const obj = node as Record<string, unknown>;

  for (const key of Object.keys(obj)) {
    expect(
      ALLOWED_PORTABLE_JSON_SCHEMA_KEYWORDS.has(key),
      `${schemaPath}: unexpected keyword "${key}"`,
    ).toBe(true);
    expect(key, `${schemaPath}: inputSchema must not use oneOf/anyOf`).not.toBe("oneOf");
    expect(key, `${schemaPath}: inputSchema must not use oneOf/anyOf`).not.toBe("anyOf");
  }

  if (obj.type !== undefined) {
    expect(typeof obj.type, `${schemaPath}: type must be a single string`).toBe("string");
    expect([
      "object",
      "array",
      "string",
      "number",
      "integer",
      "boolean",
      "null",
    ]).toContain(obj.type);
    if (obj.type !== "null") {
      expect(obj.default).not.toBeNull();
    }
  } else {
    expect(
      "enum" in obj || "const" in obj,
      `${schemaPath}: must declare type, enum, or const`,
    ).toBe(true);
  }

  if (Array.isArray(obj.enum)) {
    expect(obj.enum.length).toBeGreaterThan(0);
    if (obj.type !== "null") {
      expect(obj.enum).not.toContain(null);
    }
  }

  if (obj.properties && typeof obj.properties === "object") {
    for (const [k, v] of Object.entries(obj.properties as Record<string, unknown>)) {
      assertCleanV2JsonSchema(`${schemaPath}.properties.${k}`, v);
    }
  }
  if (obj.items !== undefined) {
    assertCleanV2JsonSchema(`${schemaPath}.items`, obj.items);
  }
  if (obj.additionalProperties !== undefined && typeof obj.additionalProperties !== "boolean") {
    assertCleanV2JsonSchema(`${schemaPath}.additionalProperties`, obj.additionalProperties);
  }
}

describe("5-tool surface contract, platform neutrality, API reference, and live stdio E2E", () => {
  it("exposes exact 5 tools via official SDK v2 McpServer with Zod v4 constraints, metadata, length caps, and zero leaks", async () => {
    const serverUnconfigured = new TeaServer();
    const conn = await connectInMemoryMcpClient(serverUnconfigured);
    try {
      const pkg = JSON.parse(
        fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf8"),
      ) as { name: string; version: string };
      expect(SERVER_INFO.name).toBe(pkg.name);
      expect(SERVER_INFO.version).toBe(pkg.version);
      expect(conn.client.getServerVersion()).toMatchObject(SERVER_INFO);
      expect(conn.client.getServerCapabilities()?.tools).toEqual({ listChanged: false });
      expect(conn.client.getInstructions()).toBe(SERVER_INSTRUCTIONS);

      const { tools } = await conn.client.listTools();
      const names = tools.map((t) => t.name);
      expect(names).toEqual([
        "preflight",
        "landing",
        "tea_get_api_reference",
        "tea_run_code",
        "tea_reset",
      ]);

      expect(SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(600);
      expect(SERVER_INSTRUCTIONS).not.toContain("Do not use console.");
      expect(SERVER_INSTRUCTIONS).toContain("trees/");
      expect(SERVER_INSTRUCTIONS).toContain("parseTree");
      expect(SERVER_INSTRUCTIONS).toContain("setTimeout");
      expect(SERVER_INSTRUCTIONS).toContain("inspect");
      expect(SERVER_INSTRUCTIONS).not.toContain("console.log");
      expect(SERVER_INSTRUCTIONS.toLowerCase()).not.toContain("android");
      for (const term of FORBIDDEN_CONTRACT_TERMS) {
        expect(SERVER_INSTRUCTIONS, `SERVER_INSTRUCTIONS leaked ${term}`).not.toContain(term);
      }
      for (const engineTerm of [
        "xcuitest",
        "simctl",
        "devicectl",
        "webdriveragent",
        "wda",
        "isaccessibilityready",
        "app_not_ready",
      ]) {
        expect(SERVER_INSTRUCTIONS.toLowerCase(), `SERVER_INSTRUCTIONS leaked ${engineTerm}`).not.toContain(
          engineTerm,
        );
      }

      for (const tool of tools) {
        expect(tool.title).toBeTruthy();
        expect((tool.description ?? "").length).toBeLessThanOrEqual(2000);
        expect(tool.inputSchema.type).toBe("object");
        assertCleanV2JsonSchema(`${tool.name}.inputSchema`, tool.inputSchema);
        expect(tool.outputSchema, `${tool.name} must not expose outputSchema`).toBeUndefined();

        const serialized = JSON.stringify({
          name: tool.name,
          title: tool.title,
          description: tool.description,
          inputSchema: tool.inputSchema,
        });
        for (const term of FORBIDDEN_CONTRACT_TERMS) {
          expect(serialized, `${tool.name} leaked ${term}`).not.toContain(term);
        }
        for (const engineTerm of [
          "xcuitest",
          "simctl",
          "devicectl",
          "webdriveragent",
          "wda",
          "isaccessibilityready",
          "app_not_ready",
          "stale_element",
          "@en",
          "auto-waiting",
        ]) {
          expect(serialized.toLowerCase(), `${tool.name} leaked ${engineTerm}`).not.toContain(engineTerm);
        }
        expect((tool.description ?? "").toLowerCase()).not.toContain("android");
        expect((tool.description ?? "").toLowerCase()).not.toContain("ios");
        const propEntries = Object.entries(
          (tool.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>,
        );
        for (const [propName, propSchema] of propEntries) {
          const propDesc = String(propSchema?.description ?? "").toLowerCase();
          expect(propDesc, `${tool.name}.${propName} description leaked android`).not.toContain("android");
          expect(propDesc, `${tool.name}.${propName} description leaked ios`).not.toContain("ios");
        }
      }

      const byName = new Map(tools.map((t) => [t.name, t]));
      expect(byName.get("landing")?.description).toContain("`device`");
      expect(byName.get("tea_get_api_reference")?.description).not.toContain("auto-waiting");
      expect(byName.get("preflight")?.annotations?.idempotentHint).toBe(false);
      expect(byName.get("landing")?.annotations?.idempotentHint).toBe(false);
      expect(byName.get("tea_get_api_reference")?.annotations?.idempotentHint).toBe(true);
      expect(byName.get("tea_run_code")?.annotations?.idempotentHint).toBe(false);
      expect(byName.get("tea_reset")?.annotations?.idempotentHint).toBe(true);

      // Verify portable core JSON Schema in tools/list (no $schema or scalar bound keywords)
      // while documenting non-empty / range constraints in descriptions and keeping Zod runtime checks.
      const preProps = byName.get("preflight")?.inputSchema.properties as Record<
        string,
        Record<string, unknown>
      >;
      expect(byName.get("preflight")?.inputSchema).not.toHaveProperty("$schema");
      expect(preProps.platform?.enum).toEqual(["android", "ios-simulator"]);
      const refProps = byName.get("tea_get_api_reference")?.inputSchema.properties as Record<
        string,
        Record<string, unknown>
      >;
      expect(refProps.platform?.enum).toEqual(["android", "ios-simulator"]);
      expect(preProps.goal).toMatchObject({ type: "string" });
      expect(preProps.goal).not.toHaveProperty("minLength");
      expect(String(preProps.goal?.description ?? "")).toMatch(/non-empty/i);
      expect(preProps.workspace_root).toMatchObject({ type: "string" });
      expect(preProps.workspace_root).not.toHaveProperty("minLength");
      expect(String(preProps.workspace_root?.description ?? "")).toMatch(/non-empty/i);

      const landProps = byName.get("landing")?.inputSchema.properties as Record<
        string,
        Record<string, unknown>
      >;
      expect(byName.get("landing")?.inputSchema).not.toHaveProperty("$schema");
      expect(landProps.reason?.enum).toEqual(["completed", "blocked"]);
      expect(landProps.note).toMatchObject({ type: "string" });
      expect(landProps.note).not.toHaveProperty("minLength");
      expect(String(landProps.note?.description ?? "")).toMatch(/non-empty/i);

      const runProps = byName.get("tea_run_code")?.inputSchema.properties as Record<
        string,
        Record<string, unknown>
      >;
      expect(byName.get("tea_run_code")?.inputSchema).not.toHaveProperty("$schema");
      expect(runProps.code).toMatchObject({ type: "string" });
      expect(runProps.code).not.toHaveProperty("minLength");
      expect(String(runProps.code?.description ?? "")).toMatch(/non-empty/i);
      expect(runProps.description).toMatchObject({ type: "string" });
      expect(runProps.description).not.toHaveProperty("minLength");
      expect(String(runProps.description?.description ?? "")).toMatch(/non-empty/i);
      expect(runProps.timeout_ms).toMatchObject({
        type: "integer",
      });
      expect(runProps.timeout_ms).not.toHaveProperty("minimum");
      expect(runProps.timeout_ms).not.toHaveProperty("maximum");
      expect(String(runProps.timeout_ms?.description ?? "")).toContain("100..600000");

      expect(byName.get("tea_reset")?.inputSchema).toEqual({
        type: "object",
        properties: {},
      });

      // Runtime validation must still enforce Zod min(1) / int / 100..600000 and EXPOSED_PLATFORMS constraints via tools/call
      const rejectedPreflightIosDevice = await conn.client.callTool({
        name: "preflight",
        arguments: { platform: "ios-device", goal: "test", workspace_root: "/tmp" },
      });
      expect(rejectedPreflightIosDevice.isError).toBe(true);

      const rejectedRefIosDevice = await conn.client.callTool({
        name: "tea_get_api_reference",
        arguments: { platform: "ios-device" },
      });
      expect(rejectedRefIosDevice.isError).toBe(true);

      const emptyGoal = await conn.client.callTool({
        name: "preflight",
        arguments: { platform: "android", goal: "", workspace_root: "/tmp" },
      });
      expect(emptyGoal.isError).toBe(true);

      const emptyNote = await conn.client.callTool({
        name: "landing",
        arguments: { reason: "completed", note: "" },
      });
      expect(emptyNote.isError).toBe(true);

      const badTimeoutLow = await conn.client.callTool({
        name: "tea_run_code",
        arguments: { code: "inspect(1);", description: "test", timeout_ms: 50 },
      });
      expect(badTimeoutLow.isError).toBe(true);

      const badTimeoutHigh = await conn.client.callTool({
        name: "tea_run_code",
        arguments: { code: "inspect(1);", description: "test", timeout_ms: 600_001 },
      });
      expect(badTimeoutHigh.isError).toBe(true);

      const badTimeoutFloat = await conn.client.callTool({
        name: "tea_run_code",
        arguments: { code: "inspect(1);", description: "test", timeout_ms: 123.5 },
      });
      expect(badTimeoutFloat.isError).toBe(true);
    } finally {
      await conn.close();
    }

    const fakeJev = {} as JevService;
    const serverConfigured = new TeaServer({ jevService: fakeJev });
    const refAndroidUnconfigured = buildApiReference(serverUnconfigured, "android");
    const refAndroidConfigured = buildApiReference(serverConfigured, "android");
    const refIosSimUnconfigured = buildApiReference(serverUnconfigured, "ios-simulator");
    const refIosSimConfigured = buildApiReference(serverConfigured, "ios-simulator");
    const refIosDevUnconfigured = buildApiReference(serverUnconfigured, "ios-device");
    const refIosDevConfigured = buildApiReference(serverConfigured, "ios-device");

    for (const ref of [refAndroidUnconfigured, refIosSimUnconfigured, refIosDevUnconfigured]) {
      expect(ref).toContain("Not Configured");
      expect(ref).toContain("tea.fastFindByImage");
      expect(ref).toContain("vision_not_configured");
      expect(ref).not.toContain("FastFindResult");
      expect(ref).not.toContain("vision_target_not_found");
      expect(ref).not.toContain("vision_error");
      expect(ref).not.toContain("visual-handoff");
      expect(ref).toContain("Observation calls (`uiTree`, `findElements`, `waitTransient`, `screenshot`, `map.*`)");
      const recoveryIdx = ref.indexOf("## Error-Code Recovery Quick Table");
      expect(recoveryIdx).toBeGreaterThan(-1);
      const recoverySection = ref.slice(recoveryIdx);
      expect(recoverySection).toContain("`vision_not_configured`");
      expect(recoverySection).not.toContain("`vision_error`");
      expect(recoverySection).not.toContain("`vision_target_not_found`");
      const notFoundRow = recoverySection.split("\n").find((l) => l.includes("`element_not_found`")) ?? "";
      const ambiguousRow = recoverySection.split("\n").find((l) => l.includes("`ambiguous` (warning)")) ?? "";
      expect(notFoundRow).not.toContain("fastFindByImage");
      expect(notFoundRow).toContain("inspect(await tea.screenshot())");
      expect(ambiguousRow).not.toContain("fastFindByImage");
      expect(ambiguousRow).toContain("inspect(await tea.screenshot())");
      expect(recoverySection).not.toContain("`ambiguous_element`");
    }
    for (const ref of [refAndroidConfigured, refIosSimConfigured, refIosDevConfigured]) {
      expect(ref).toContain("tea.fastFindByImage(");
      expect(ref).toContain("FastFindResult");
      expect(ref).toContain("vision_target_not_found");
      expect(ref).toContain("vision_error");
      expect(ref).not.toContain("vision_not_configured");
      expect(ref).toContain("visual-handoff");
      expect(ref).toContain("tea.fastFindByImage(shot,");
      expect(ref).toContain("Observation calls (`uiTree`, `findElements`, `waitTransient`, `screenshot`, `fastFindByImage`, `map.*`)");
      expect(ref.toLowerCase()).toContain("sub-second");
      expect(ref).toContain("20–60s");
      expect(ref).toContain("English");
      expect(ref).toContain("inspect(shot)");
    }

    for (const ref of [refAndroidUnconfigured, refAndroidConfigured]) {
      const recoverySection = ref.slice(ref.indexOf("## Error-Code Recovery Quick Table"));
      for (const code of [
        "screenshot_failed",
        "screenshot_unsupported",
        "authentication_failed",
        "bad_request",
        "interrupted",
        "invalid_argument",
        "internal",
      ]) {
        expect(recoverySection).toContain(`\`${code}\``);
      }
    }
    for (const ref of [
      refIosSimUnconfigured,
      refIosSimConfigured,
      refIosDevUnconfigured,
      refIosDevConfigured,
    ]) {
      const recoverySection = ref.slice(ref.indexOf("## Error-Code Recovery Quick Table"));
      for (const code of ["screenshot_failed", "bad_request", "invalid_argument", "internal"]) {
        expect(recoverySection).toContain(`\`${code}\``);
      }
      for (const androidOnly of ["screenshot_unsupported", "authentication_failed", "interrupted"]) {
        expect(recoverySection).not.toContain(`\`${androidOnly}\``);
      }
    }

    for (const ref of [
      refAndroidUnconfigured,
      refAndroidConfigured,
      refIosSimUnconfigured,
      refIosSimConfigured,
      refIosDevUnconfigured,
      refIosDevConfigured,
    ]) {
      expect(ref).toContain("tea.openUrl");
      expect(ref).toContain("tea.setClipboard");
      expect(ref).toContain("tea.swipe(");
      expect(ref).toContain("parseTree(");
      expect(ref).toContain("setTimeout");
      expect(ref).toContain("unfocused system bars");
      expect(ref).toContain("status bar");
      expect(ref).toContain("500ms apart");
      expect(ref).not.toContain("actions do not reset");
      expect(ref).toContain("every action except `setClipboard`");
      expect(ref).toContain("const deadline = Date.now() + 10_000;");
      expect(ref).toContain("await settle(200);");
      expect(ref).toContain("roots, find(pred), filter(pred)");
      expect(ref).toContain("node `.window`");
      expect(ref).not.toContain("relying on the 500ms");
      expect(ref).not.toContain("relies on 500ms");
      expect(ref).toContain("wait >= 200ms before uiTree()");
      expect(ref).toContain("## Idiomatic Orchestration Patterns");
      expect(ref).toContain("const settle = (ms = 200)");
      expect(ref).toContain('inspect("handoff"');
      expect(ref).toContain("let prevSig = \"\";");
      expect(ref).toContain("matchLabel");
      expect(ref).toContain("matchType");
      expect(ref).toContain("unsupported_key");
      expect(ref).toContain("tea.typeText(");
      expect(ref).toContain("currently focused input field");
      expect(ref).toContain("await tea.typeText(\"<text>\");");
      expect(ref).toContain("ambiguous");
      expect(ref).toContain("Avoid tight-polling `uiTree()`");
      expect(ref).toContain("Compact trees omit `scrollable` attributes on all nodes");
      expect(ref).toContain("silent in timeline unless passed to inspect(res.report)");
      expect(ref).toContain("type ActionResult = { dispatched: true; detail?: string; warning?: string };");
      expect(ref).toContain(
        "type ScreenshotHandle = { width: number; height: number; format: string; savedPath: string; };",
      );
      expect(ref).toContain("`settle` is not a built-in global");
      const invariantsSection = ref.slice(0, ref.indexOf("## Worker Globals"));
      expect(invariantsSection).not.toContain("settle(");
      for (const legacy of [
        "inputText",
        "tea.fast(",
        "tea.paste(",
        "tea.swipeTo",
        "tea.scrollUntilVisible",
        "distancePct",
        "scrollDirections",
        "scroll=",
        "tea.clickByVision",
        "tea.findByVision",
        "tea.checkByVision",
        "tea.fastAsk",
        "withScreenshot",
        "tea.backgroundApp",
        "tea.eraseText",
        "tea.parseTree",
        "tea.readTimeline",
        "attached_images",
        "do not use console",
        ".transients",
        "focused overlay",
        "executionPath",
        "inputMethod",
        "跨页业务流",
        "matchContentDesc",
        "matchClass",
        "contentDesc",
        "content-desc",
        "announcement",
        "FBTypeText",
        "GET /screenshot",
        "TeaIosHelper",
        "setup_notes",
        "1500ms",
        "2500ms",
        "built-in waiting",
        "auto-waiting",
      ]) {
        expect(ref, `API reference leaked legacy term ${legacy}`).not.toContain(legacy);
      }
      expect(ref).toContain("defaults to `0ms` with no retry, extendable up to `500ms` via `timeoutMs`");
      expect(ref).toContain("pre-order DFS");
      expect(ref).toContain("micro-settle");
      expect(ref).toContain("supportsElementRef: boolean");
      expect(ref).toContain("| `timeout` |");
    }

    for (const ref of [refAndroidUnconfigured, refAndroidConfigured]) {
      expect(ref).toContain("Android package name");
      expect(ref).toContain("com.example.app/com.example.app.MainActivity");
      expect(ref).toContain("ACTION_SET_TEXT");
      expect(ref).toContain("textOrOpts: string | { text: string; append?: boolean }");
      expect(ref).toContain("no_focus");
      expect(ref).toContain("| `no_focus` |");
      expect(ref).toContain("| `not_editable` |");
      expect(ref).toContain("| `set_text_rejected` |");
      expect(ref).toContain("| `element_index_out_of_range` |");
      expect(ref).not.toContain("| `device_locked` |");
      expect(ref).not.toContain("| `set_text_failed` |");
      expect(ref).not.toContain("hardwareKeyboardConnected");
      expect(ref).not.toContain("hardware-keyboard connection");
      expect(ref).toContain("tea.setClipboard(");
      expect(ref).toContain('tea.pressKey("paste")');
      expect(ref).toContain('"paste"');
      expect(ref).toContain("back");
      expect(ref).toContain("recents");
      expect(ref).toContain("notifications");
      expect(ref).toContain('"toast" | "notification"');
      expect(ref).toContain("clickable");
      expect(ref).toContain("inputType");
      expect(ref).toContain("page_changed");
      expect(ref).toContain("currentPage");
      expect(ref).toContain("snap.page");
      expect(ref).toContain("[window type=<app|ime|system|...>");
      expect(ref).not.toContain("UIWindow");
      expect(ref).not.toContain("hittable");
      expect(ref).not.toContain("SpringBoard");
      expect(ref).not.toContain(".ips");
      expect(ref).not.toContain("isAccessibilityReady");
      expect(ref).not.toContain("app_not_ready");
      expect(ref).not.toContain("stale_element");
      expect(ref).not.toContain("@eN");
      expect(ref).not.toContain("@e9");
      expect(ref).not.toContain("node.ref");
      expect(ref).not.toContain("{ ref:");
      expect(ref).not.toContain("device_not_paired");
      expect(ref).not.toContain("developer_mode_disabled");
      expect(ref).not.toContain("signing_identity_missing");
      for (const term of FORBIDDEN_CONTRACT_TERMS) {
        expect(ref, `Android API reference leaked ${term}`).not.toContain(term);
      }
    }

    const iosForbiddenTerms = FORBIDDEN_CONTRACT_TERMS.filter((t) => t !== "iOS");
    for (const ref of [
      refIosSimUnconfigured,
      refIosSimConfigured,
      refIosDevUnconfigured,
      refIosDevConfigured,
    ]) {
      expect(ref).toContain("iOS bundle ID");
      expect(ref).toContain('"home" | "enter" | "backspace"');
      expect(ref).toContain("tea.setClipboard(");
      expect(ref).toContain("Paste");
      expect(ref).not.toContain("粘贴");
      expect(ref).toContain("Allow Paste");
      expect(ref).toContain("longPress: true");
      expect(ref).toContain("app_changed");
      expect(ref).toContain("currentApp");
      expect(ref).toContain("snap.app");
      expect(ref).toContain("SpringBoard");
      expect(ref).not.toContain("ContactsUI.LimitedAccessPromptView");
      expect(ref).toContain("UIWindow");
      expect(ref).toContain("[window type=<app|system|...>");
      expect(ref).not.toContain("type=<app|ime|system");
      expect(ref).not.toContain("type=ime");
      expect(ref).toContain("same-window modal/overlay");
      expect(ref).toContain("target_occluded");
      expect(ref).toContain("device_locked");
      expect(ref).toContain("| `device_locked` |");
      expect(ref).toContain("| `set_text_failed` |");
      expect(ref).toContain("| `element_index_out_of_range` |");
      expect(ref).toContain("app_not_ready");
      expect(ref).toContain("stale_element");
      expect(ref).toContain("no longer present, visible, or of the same type");
      expect(ref).not.toContain("unchanged");
      expect(ref).toContain("@eN");
      expect(ref).toContain("@e9");
      expect(ref).toContain("node.ref");
      expect(ref).toContain("{ ref: string");
      expect(ref).toContain("tea.isAccessibilityReady(appIdOrOpts?: string | { appId?: string })");
      expect(ref).toContain("tea.isAccessibilityReady(bundleId)");
      expect(ref).toContain("contentDeadline");
      expect(ref).not.toContain("| `no_focus` |");
      expect(ref).not.toContain("| `set_text_rejected` |");
      expect(ref).not.toContain("fb_uid");
      expect(ref).not.toContain("FBTypeText");
      expect(ref).not.toContain("GET /screenshot");
      expect(ref).not.toContain("and `uiTree()` throttling");
      expect(ref).not.toContain("uiTree throttle");
      expect(ref).toContain("tea.typeText(textOrOpts: string | { text: string }): Promise<ActionResult>");
      expect(ref).not.toContain("| `not_editable` |");
      expect(ref).not.toContain("targeted `");
      expect(ref).toContain("dispatches launch only");
      expect(ref).toContain("bundleId");
      expect(ref).toContain(".ips");
      expect(ref).toContain("Watchdog");
      expect(ref).toContain("truncated");
      for (const androidOnly of [
        "ACTION_SET_TEXT",
        "recents",
        "notifications",
        "entries",
        "ANR",
        "Android",
        "android",
        "clickable",
        "inputType",
        "pkg/Activity",
        "hittable",
        "safe-area",
        "safe_area",
        "Hardware Keyboard",
        "Chinese",
        "CJK",
        "page_changed",
        "currentPage",
        "snap.page",
        "append?: boolean",
        "entry?: string",
        "WebDriverAgent",
        "WDA",
        "XCUITest",
        "xcuitest",
        "devicectl",
        "7 天",
        "1 年",
        "$99",
      ]) {
        expect(ref, `iOS API reference leaked forbidden term ${androidOnly}`).not.toContain(
          androidOnly,
        );
      }
      for (const term of iosForbiddenTerms) {
        expect(ref, `iOS API reference leaked ${term}`).not.toContain(term);
      }
    }

    // Single-layer iOS spec with minimal simulator vs device parameter notes
    for (const simRef of [refIosSimUnconfigured, refIosSimConfigured]) {
      expect(simRef).toContain('platform: "ios-simulator"');
      expect(simRef).toContain("Platform Specification: iOS");
      expect(simRef).toContain("orientation-normalized JPEG");
      expect(simRef).toContain("UIPasteboard");
      expect(simRef).toContain("within?: Selector | { ref: string } |");
      expect(simRef).toContain("within: { ref: \"@e31\" }");
      expect(simRef).toContain("hardwareKeyboardConnected: boolean | null");
      expect(simRef).toContain("hardware-keyboard connection");
      expect(simRef).not.toContain("Shift+Cmd+K");
      expect(simRef).not.toContain("simctl");
      expect(simRef).not.toContain("Developer Mode");
      expect(simRef).not.toContain("| `device_not_paired` |");
      expect(simRef).not.toContain("| `developer_mode_disabled` |");
      expect(simRef).not.toContain("| `signing_identity_missing` |");
    }
    for (const devRef of [refIosDevUnconfigured, refIosDevConfigured]) {
      expect(devRef).toContain('platform: "ios-device"');
      expect(devRef).toContain("Platform Specification: iOS");
      expect(devRef).toContain("Developer Mode");
      expect(devRef).toContain("UIPasteboard");
      expect(devRef).toContain("zero UI side effects");
      expect(devRef).toContain("orientation-normalized JPEG");
      expect(devRef).toContain("| `device_not_paired` |");
      expect(devRef).toContain("| `developer_mode_disabled` |");
      expect(devRef).toContain("| `signing_identity_missing` |");
      expect(devRef).not.toContain("hardwareKeyboardConnected");
      expect(devRef).not.toContain("hardware-keyboard connection");
      expect(devRef).not.toContain("simctl");
    }
  });

  it("enforces all tea_get_api_reference session/platform states, cross-variant mismatch notices, and clean preflight without setupNotes or duplicate replace reminders", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-api-ref-states-"));
    try {
      const makeProviderFor = (platform: TargetPlatform): DeviceProvider =>
        ({
          platform,
          capabilities: () =>
            platform === "android"
              ? {
                  platform: "android",
                  supportedKeys: ["home", "enter", "backspace", "back", "recents", "notifications"],
                  supportsAppEntry: true,
                  supportsInputAppend: true,
                  supportsElementRef: false,
                }
              : {
                  platform,
                  supportedKeys: ["home", "enter", "backspace"],
                  supportsAppEntry: false,
                  supportsInputAppend: false,
                  supportsElementRef: true,
                },
          prepare: async () => ({
            connection:
              platform === "android"
                ? { serial: `${platform}-dev`, token: "tok" }
                : { serial: `${platform}-dev` },
            warnings: [],
          }),
          deviceEpochMs: async () => Date.now(),
          page: async () => (platform === "android" ? "com.demo/.MainActivity" : "com.demo.ios"),
          perform: async () => "ok",
          uiSignals: async () => ({ nowEpochMs: Date.now(), keyboardVisible: false, events: [] }),
          pollCrashes: async () => ({ reports: [], maxEpochMs: null }),
          pollSystemEvents: async (_c: unknown, _s: number, _t: unknown, _p: unknown, env: unknown) => ({
            events: [],
            anrs: [],
            maxEpochMs: null,
            updatedEnv: env,
            discoveredPackages: [],
          }),
        }) as unknown as DeviceProvider;

      // State 1 & 2: Offline
      const offlineServer = new TeaServer({
        sessions: new SessionManager((p) => makeProviderFor(p)),
      });
      const offlineTools = createDirectToolHandlers(offlineServer);

      const offlineMissing = await offlineTools.get("tea_get_api_reference")!({});
      expect(offlineMissing.isError).toBe(true);
      const offlineMissingText = (offlineMissing.content[0] as { text: string }).text;
      expect(offlineMissingText).toContain("[invalid_argument]");
      expect(offlineMissingText).toContain(
        "`tea.map.*` queries do not require `tea_get_api_reference`",
      );

      const offlineAndroid = await offlineTools.get("tea_get_api_reference")!({
        platform: "android",
      });
      expect(offlineAndroid.isError).not.toBe(true);
      const offlineAndroidText = (offlineAndroid.content[0] as { text: string }).text;
      expect(offlineAndroidText).toContain("Android package name");
      expect(offlineAndroidText).toContain("ACTION_SET_TEXT");
      expect(offlineAndroidText).toContain("matchLabel");
      expect(offlineAndroidText).toContain("matchType");
      expect(offlineAndroidText).toContain("clickable");
      expect(offlineAndroidText).toContain("inputType");
      expect(offlineAndroidText).toContain('"toast" | "notification"');

      // Offline ios-simulator request and internal ios-device reference handling
      const offlineIosSim = await offlineTools.get("tea_get_api_reference")!({
        platform: "ios-simulator",
      });
      expect(offlineIosSim.isError).not.toBe(true);
      const offlineIosSimText = (offlineIosSim.content[0] as { text: string }).text;
      expect(offlineIosSimText).toContain('platform: "ios-simulator"');
      expect(offlineIosSimText).toContain("iOS bundle ID");
      expect(offlineIosSimText).toContain("tea.setClipboard(");
      expect(offlineIosSimText).toContain("app_changed");
      expect(offlineIosSimText).not.toContain("tea.paste(");
      expect(offlineIosSimText).not.toContain("Android");

      // Internal WIP buildApiReference still supports ios-device, while MCP PlatformSchema rejects it
      const offlineIosDevText = buildApiReference(offlineServer, "ios-device");
      expect(offlineIosDevText).toContain('platform: "ios-device"');
      expect(offlineIosDevText).toContain("UIPasteboard");
      expect(offlineIosDevText).toContain("Developer Mode");
      expect(offlineIosDevText).not.toContain("Android");

      // State 3: Active Android session with {}
      await offlineTools.get("preflight")!({
        platform: "android",
        goal: "Test active Android tea_get_api_reference",
        workspace_root: tmp,
      });
      const activeAndroidEmpty = await offlineTools.get("tea_get_api_reference")!({});
      expect(activeAndroidEmpty.isError).not.toBe(true);
      const activeAndroidText = (activeAndroidEmpty.content[0] as { text: string }).text;
      expect(activeAndroidText).toContain("ACTION_SET_TEXT");
      expect(activeAndroidText).not.toContain("Platform Mismatch Notice");
      await offlineServer.dispose();

      // State 4: Active ios-simulator session + mismatches against android and ios-device
      const iosSimServer = new TeaServer({
        sessions: new SessionManager((p) => makeProviderFor(p)),
      });
      await iosSimServer.sessions.start({
        platform: "ios-simulator",
        goal: "Test active ios-simulator tea_get_api_reference mismatch",
        workspace_root: tmp,
      });
      const iosSimTools = createDirectToolHandlers(iosSimServer);

      const iosWithAndroidMismatch = await iosSimTools.get("tea_get_api_reference")!({
        platform: "android",
      });
      expect(iosWithAndroidMismatch.isError).not.toBe(true);
      const iosMismatchText = (iosWithAndroidMismatch.content[0] as { text: string }).text;
      expect(iosMismatchText).toContain("Platform Mismatch Notice");
      expect(iosMismatchText).toContain("android");
      expect(iosMismatchText).toContain("ios-simulator");
      expect(iosMismatchText).toContain("iOS bundle ID");
      expect(iosMismatchText).toContain("SpringBoard");
      expect(iosMismatchText).not.toContain("ACTION_SET_TEXT");

      const simVsDevMismatch = await iosSimTools.get("tea_get_api_reference")!({
        platform: "ios-device",
      });
      expect(simVsDevMismatch.isError).not.toBe(true);
      const simVsDevText = (simVsDevMismatch.content[0] as { text: string }).text;
      expect(simVsDevText).toContain("Platform Mismatch Notice");
      expect(simVsDevText).toContain("ios-device");
      expect(simVsDevText).toContain("ios-simulator");
      expect(simVsDevText).toContain('platform: "ios-simulator"');

      const iosNoArg = await iosSimTools.get("tea_get_api_reference")!({});
      expect(iosNoArg.isError).not.toBe(true);
      const iosNoArgText = (iosNoArg.content[0] as { text: string }).text;
      expect(iosNoArgText).toContain("iOS bundle ID");
      expect(iosNoArgText).not.toContain("Platform Mismatch Notice");
      await iosSimServer.dispose();

      // State 5: preflight omits setup_notes in reply/trace and deduplicates replaced-session notice to <system-reminder> only
      const simServer = new TeaServer({
        sessions: new SessionManager((p) => makeProviderFor(p)),
      });
      const simTools = createDirectToolHandlers(simServer);
      const simPre1 = await simTools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify clean preflight without setup_notes",
        workspace_root: tmp,
      });
      expect(simPre1.isError).not.toBe(true);
      const simPre1Text = (simPre1.content[0] as { text: string }).text;
      expect(simPre1Text).not.toContain("setup_notes");
      const traceRel1 = simPre1Text.match(/^Trace log: (.+)$/m)?.[1];
      expect(traceRel1).toBeTruthy();
      const firstTrace = JSON.parse(
        fs.readFileSync(path.join(tmp, traceRel1!), "utf8").trim().split("\n")[0]!,
      ) as Record<string, unknown>;
      expect(firstTrace.type).toBe("session_start");
      expect(firstTrace.platform).toBe("ios-simulator");
      expect("setup_notes" in firstTrace).toBe(false);

      // Replacing an unclosed prior session emits replaced-session notice EXACTLY ONCE (inside <system-reminder>)
      const simPre2 = await simTools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify deduplicated replace notice",
        workspace_root: tmp,
      });
      expect(simPre2.isError).not.toBe(true);
      const simPre2Text = (simPre2.content[0] as { text: string }).text;
      const replaceMatches = simPre2Text.match(/Replaced unclosed prior session/g) ?? [];
      expect(replaceMatches).toHaveLength(1);
      const reminderStart = simPre2Text.indexOf("<system-reminder>");
      expect(reminderStart).toBeGreaterThan(-1);
      expect(simPre2Text.indexOf("Replaced unclosed prior session")).toBeGreaterThan(reminderStart);
      const traceRel2 = simPre2Text.match(/^Trace log: (.+)$/m)?.[1];
      const secondTrace = JSON.parse(
        fs.readFileSync(path.join(tmp, traceRel2!), "utf8").trim().split("\n")[0]!,
      ) as Record<string, unknown>;
      expect(secondTrace.replaced_run_dir).toBeTruthy();
      expect(
        Array.isArray(secondTrace.warnings)
          ? (secondTrace.warnings as string[]).some((w) => w.includes("Replaced unclosed prior session"))
          : false,
      ).toBe(false);
      await simServer.dispose();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("filterAppsByQuery matches fuzzy queries case-insensitively and ranks best hits first", () => {
    const sample = [
      { appId: "com.android.settings", name: "Settings" },
      { appId: "com.tencent.mm", name: "WeChat" },
      { appId: "com.example.demo_song", name: "樂唱" },
      { appId: "com.demo.player", name: "Music Player Pro" },
      { appId: "org.example.unnamed", name: null },
    ];

    expect(filterAppsByQuery(sample, "wechat").map((a) => a.appId)).toEqual(["com.tencent.mm"]);
    expect(filterAppsByQuery(sample, "樂").map((a) => a.appId)).toEqual(["com.example.demo_song"]);
    expect(filterAppsByQuery(sample, "com.example.demo_song").map((a) => a.appId)).toEqual([
      "com.example.demo_song",
    ]);
    expect(filterAppsByQuery(sample, "player music").map((a) => a.appId)).toEqual([
      "com.demo.player",
    ]);
    expect(filterAppsByQuery(sample, "unnamed").map((a) => a.appId)).toEqual([
      "org.example.unnamed",
    ]);
    expect(filterAppsByQuery(sample, "不存在的应用xyz")).toEqual([]);
  });

  it("extractLocateClickTarget maps pixel locate answers and blocks absent or refused targets", () => {
    expect(extractLocateClickTarget({ matchText: "Save" })).toBeNull();

    const parsed = extractLocateClickTarget({
      ok: true,
      kind: "locate",
      present: true,
      presenceProbability: 0.96,
      center: { x: 250, y: 600 },
      expectedWidth: 1000,
      expectedHeight: 2000,
      description: "Save button",
    });
    expect(parsed).toEqual({
      x: 250,
      y: 600,
      expectedWidth: 1000,
      expectedHeight: 2000,
      description: "Save button",
    });

    expect(() =>
      extractLocateClickTarget({
        ok: true,
        kind: "locate",
        present: false,
        presenceProbability: 0.12,
      }),
    ).toThrow(/not confidently present/);

    expect(() =>
      extractLocateClickTarget({
        ok: false,
        kind: "locate",
        refused: true,
        error: "refused",
      }),
    ).toThrow(/refused/);
  });

  it("injects minimal black-box <system-reminder> on preflight when fast config is unconfigured or incomplete", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-preflight-rem-"));
    const prevEnv = {
      JEV_PROVIDER: process.env.JEV_PROVIDER,
      JEV_API_KEY: process.env.JEV_API_KEY,
      JEV_BASE_URL: process.env.JEV_BASE_URL,
      JEV_MODEL: process.env.JEV_MODEL,
    };
    const makeMockProvider = (): DeviceProvider =>
      ({
        platform: "android",
        capabilities: () => ({
          platform: "android",
          supportedKeys: ["home", "enter", "backspace", "back", "recents", "notifications"],
          supportsAppEntry: true,
          supportsInputAppend: true,
          supportsElementRef: false,
        }),
        prepare: async () => ({
          connection: { serial: "mock-dev", token: "tok" },
          warnings: [],
        }),
        deviceEpochMs: async () => Date.now(),
        page: async () => "com.demo/.MainActivity",
        perform: async () => "ok",
      }) as unknown as DeviceProvider;

    const REMINDER_LINE =
      "Visual localization is not configured for this session; do not call tea.fastFindByImage().";

    try {
      // 1. Unconfigured
      delete process.env.JEV_PROVIDER;
      delete process.env.JEV_API_KEY;
      delete process.env.JEV_BASE_URL;
      delete process.env.JEV_MODEL;

      const s1 = new TeaServer({ sessions: new SessionManager(makeMockProvider) });
      const t1 = createDirectToolHandlers(s1);
      const r1 = await t1.get("preflight")!({
        platform: "android",
        goal: "Test unconfigured preflight reminder",
        workspace_root: tmp,
      });
      const text1 = (r1.content[0] as { text: string }).text;
      expect("structuredContent" in r1).toBe(false);
      expect(text1).not.toContain("# TEA Runtime API Reference");
      expect(text1).toContain(`<system-reminder>\n- ${REMINDER_LINE}\n</system-reminder>`);
      const text1WithoutRandomHex = text1
        .replace(/^session_id: .+$/m, "session_id: <redacted>")
        .replace(/\d{4}-\d{2}-\d{2}-[0-9a-f]{10}/g, "<run_id>");
      for (const term of FORBIDDEN_CONTRACT_TERMS) {
        expect(text1WithoutRandomHex, `unconfigured preflight leaked ${term}`).not.toContain(term);
      }
      expect(text1).not.toContain("JEV_");
      const traceRel1 = text1.match(/^Trace log: (.+)$/m)?.[1];
      expect(traceRel1).toBeTruthy();
      const trace1 = JSON.parse(
        fs.readFileSync(path.join(tmp, traceRel1!), "utf8").trim().split("\n")[0]!,
      ) as Record<string, unknown>;
      expect(trace1.vision_config_status).toBe("unconfigured");
      expect(trace1.warnings).toContain(REMINDER_LINE);
      await s1.dispose();

      // 2. Incomplete
      process.env.JEV_PROVIDER = "typesafe";
      process.env.JEV_BASE_URL = "bad-url";
      const s2 = new TeaServer({ sessions: new SessionManager(makeMockProvider) });
      const t2 = createDirectToolHandlers(s2);
      const r2 = await t2.get("preflight")!({
        platform: "android",
        goal: "Test incomplete preflight reminder",
        workspace_root: tmp,
      });
      const text2 = (r2.content[0] as { text: string }).text;
      expect("structuredContent" in r2).toBe(false);
      expect(text2).toContain(`<system-reminder>\n- ${REMINDER_LINE}\n</system-reminder>`);
      expect(text2).not.toContain("JEV_");
      const traceRel2 = text2.match(/^Trace log: (.+)$/m)?.[1];
      const trace2 = JSON.parse(
        fs.readFileSync(path.join(tmp, traceRel2!), "utf8").trim().split("\n")[0]!,
      ) as Record<string, unknown>;
      expect(trace2.vision_config_status).toBe("incomplete");
      await s2.dispose();

      // 3. Configured
      const s3 = new TeaServer({
        sessions: new SessionManager(makeMockProvider),
        jevService: {} as JevService,
      });
      const t3 = createDirectToolHandlers(s3);
      const r3 = await t3.get("preflight")!({
        platform: "android",
        goal: "Test configured preflight has no vision reminder",
        workspace_root: tmp,
      });
      const text3 = (r3.content[0] as { text: string }).text;
      expect("structuredContent" in r3).toBe(false);
      expect(text3).not.toContain(REMINDER_LINE);
      expect(text3).not.toContain("# TEA Runtime API Reference");
      await s3.dispose();
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it(
    "responds to stdio initialize, tools/list, tea_get_api_reference, offline tea_run_code, and tea_reset",
    async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-stdio-e2e-"));
      try {
        const proj = path.join(tmp, "projects/demo-android");
        fs.mkdirSync(path.join(proj, "pages"), { recursive: true });
        fs.mkdirSync(path.join(proj, "screenshots"), { recursive: true });
        fs.writeFileSync(path.join(proj, "screenshots/home.png"), "png");
        fs.writeFileSync(
          path.join(proj, "index.md"),
          "---\nname: DemoE2E\napp_id: com.demo.e2e\n---\n# DemoE2E\n- [[pages/主页]]\n",
        );
        fs.writeFileSync(
          path.join(proj, "pages/主页.md"),
          "---\nupdated_at: 2026-11-30\nsource_run: runs/2026-11-30-a3f27c91bd\n---\n# 主页\n## Reference Screenshots\n![[screenshots/home.png]]\n## UI Layout\n<div>home</div>\n## Capabilities\n- 首页\n## Navigation\n- 无\n",
        );

        const child = spawn(process.execPath, [DIST_MAIN], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env },
        });
        const result = await new Promise<{
          code: number | null;
          stdout: string;
          stderr: string;
          responses: Array<{
            id?: number;
            result?: {
              instructions?: string;
              tools?: Array<{
                name: string;
                description: string;
                inputSchema?: { properties?: Record<string, { description?: string }> };
                outputSchema?: unknown;
              }>;
              isError?: boolean;
              structuredContent?: Record<string, unknown>;
            };
          }>;
        }>((resolve, reject) => {
          let stdout = "";
          let stderr = "";
          const responses: Array<{
            id?: number;
            result?: {
              instructions?: string;
              tools?: Array<{
                name: string;
                description: string;
                inputSchema?: { properties?: Record<string, { description?: string }> };
                outputSchema?: unknown;
              }>;
              isError?: boolean;
              structuredContent?: Record<string, unknown>;
            };
          }> = [];
          const waiters = new Map<number, () => void>();

          child.stdin.on("error", () => {});
          let buf = "";
          child.stdout.on("data", (d) => {
            const text = d.toString();
            stdout += text;
            buf += text;
            const lines = buf.split(/\r?\n/);
            buf = lines.pop() ?? "";
            for (const line of lines) {
              if (!line.trim()) continue;
              try {
                const parsed = JSON.parse(line) as { id?: number; result?: Record<string, unknown> };
                responses.push(parsed);
                if (typeof parsed.id === "number") {
                  waiters.get(parsed.id)?.();
                  waiters.delete(parsed.id);
                }
              } catch {
                // Ignore non-JSON noise
              }
            }
          });
          child.stderr.on("data", (d) => {
            stderr += d.toString();
          });
          child.on("close", (code) => resolve({ code, stdout, stderr, responses }));

          const rpc = (msg: Record<string, unknown>) =>
            new Promise<void>((res, rej) => {
              const id = msg.id as number;
              const t = setTimeout(() => rej(new Error(`Timed out waiting for id=${id}`)), 25_000);
              waiters.set(id, () => {
                clearTimeout(t);
                res();
              });
              child.stdin.write(`${JSON.stringify(msg)}\n`);
            });

          void (async () => {
            try {
              await rpc({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                  protocolVersion: "2024-11-05",
                  capabilities: {},
                  clientInfo: { name: "test-client", version: "2.0.0" },
                },
              });
              child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
              await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
              await rpc({
                jsonrpc: "2.0",
                id: 3,
                method: "tools/call",
                params: { name: "tea_get_api_reference", arguments: {} },
              });
              await rpc({
                jsonrpc: "2.0",
                id: 31,
                method: "tools/call",
                params: { name: "tea_get_api_reference", arguments: { platform: "android" } },
              });
              await rpc({
                jsonrpc: "2.0",
                id: 32,
                method: "tools/call",
                params: { name: "tea_get_api_reference", arguments: { platform: "ios-simulator" } },
              });
              await rpc({
                jsonrpc: "2.0",
                id: 33,
                method: "tools/call",
                params: { name: "tea_get_api_reference", arguments: { platform: "ios-device" } },
              });
              await rpc({
                jsonrpc: "2.0",
                id: 4,
                method: "tools/call",
                params: {
                  name: "tea_run_code",
                  arguments: {
                    description: "Check capabilities and offline map overview",
                    code: `const caps = await tea.getCapabilities();\nconst ov = await tea.map.overview({ workspaceRoot: ${JSON.stringify(tmp)}, includeAudit: true });\ninspect({ active: caps.activeSession, project: ov.project, pages: ov.page_count, hasV23Methods: caps.methods.includes("fastFindByImage") && caps.methods.includes("swipe") && caps.methods.includes("openUrl") && caps.methods.includes("setClipboard") && caps.methods.includes("pressKey") && !caps.methods.includes("paste") && !caps.methods.includes("fast") && !caps.methods.includes("swipeTo") && !caps.methods.includes("scrollUntilVisible") && !caps.methods.includes("backgroundApp") && !caps.methods.includes("eraseText") && !caps.methods.includes("parseTree") });`,
                  },
                },
              });
              await rpc({
                jsonrpc: "2.0",
                id: 5,
                method: "tools/call",
                params: {
                  name: "tea_run_code",
                  arguments: {
                    description: "Reuse binding, run parseTree, setTimeout, and quiet console.log",
                    code: `const ov = "redeclared";\nlet timerDone = false;\nawait new Promise<void>((r) => setTimeout(() => { timerDone = true; r(); }, 10));\nconst treeParsed = parseTree('[1080x2400 rotation=0]\\n- TextView text="Hello" clickable [0,0][100,100]');\nconsole.log("e2e-console", treeParsed.find((n) => n.text === "Hello")?.clickable);\ninspect({ prevPlatform: caps.platform, ov, timerDone });`,
                  },
                },
              });
              await rpc({
                jsonrpc: "2.0",
                id: 6,
                method: "tools/call",
                params: { name: "tea_reset", arguments: {} },
              });
              child.stdin.end();
            } catch (err) {
              reject(err);
            }
          })();
        });

        expect(result.code, `stderr: ${result.stderr}`).toBe(0);
        const responses = result.responses;

        const initResp = responses.find((m) => m.id === 1);
        expect(initResp?.result?.instructions).toContain("preflight");
        expect(initResp?.result?.instructions).toContain("trace.jsonl");
        expect(initResp?.result?.instructions).toContain("trees/");
        expect(initResp?.result?.instructions).toContain("tea_get_api_reference");
        expect(initResp?.result?.instructions).not.toContain("Do not use console.");
        expect(initResp?.result?.instructions).not.toContain("tmp/");
        expect((initResp?.result?.instructions ?? "").length).toBeLessThanOrEqual(600);

        const listResp = responses.find((m) => m.id === 2);
        expect("ttlMs" in (listResp?.result ?? {})).toBe(false);
        expect("cacheScope" in (listResp?.result ?? {})).toBe(false);
        const listedNames = (listResp?.result?.tools ?? []).map((t) => t.name);
        expect(listedNames).toEqual([
          "preflight",
          "landing",
          "tea_get_api_reference",
          "tea_run_code",
          "tea_reset",
        ]);
        for (const tool of listResp?.result?.tools ?? []) {
          expect(tool.outputSchema, `stdio ${tool.name} must omit outputSchema`).toBeUndefined();
          expect(tool.description).not.toContain("tmp/");
          expect(tool.description).not.toContain("saveToTmp");
          expect(tool.description).not.toContain("plaintext credential");
        }
        const landingTool = (listResp?.result?.tools ?? []).find((t) => t.name === "landing");
        expect(landingTool?.description).toContain("trees/");
        const runCodeTool = (listResp?.result?.tools ?? []).find((t) => t.name === "tea_run_code");
        const runCodeCodeDesc = runCodeTool?.inputSchema?.properties?.code?.description ?? "";
        expect(runCodeCodeDesc).toContain("All `tea.*` methods are async");
        expect(runCodeCodeDesc).toContain("parseTree");
        expect(runCodeCodeDesc).not.toContain("console.log");
        expect(runCodeCodeDesc).toContain("inspect");

        const preToolSchema = (listResp?.result?.tools ?? []).find(
          (t) => t.name === "preflight",
        );
        expect(
          (preToolSchema?.inputSchema?.properties?.platform as { enum?: unknown } | undefined)?.enum,
        ).toEqual(["android", "ios-simulator"]);

        const refToolSchema = (listResp?.result?.tools ?? []).find(
          (t) => t.name === "tea_get_api_reference",
        );
        expect(refToolSchema?.inputSchema?.properties?.platform).toBeDefined();
        expect(
          (refToolSchema?.inputSchema?.properties?.platform as { enum?: unknown } | undefined)?.enum,
        ).toEqual(["android", "ios-simulator"]);

        // Offline tea_get_api_reference requires `platform`, while { platform: "android" } succeeds
        const refMissingResp = responses.find((m) => m.id === 3) as {
          result?: {
            isError?: boolean;
            structuredContent?: unknown;
            content?: Array<{ type: string; text?: string }>;
          };
        };
        expect(refMissingResp?.result?.isError).toBe(true);
        expect(refMissingResp?.result?.content?.[0]?.text).toContain("[invalid_argument]");

        const refResp = responses.find((m) => m.id === 31) as {
          result?: {
            isError?: boolean;
            structuredContent?: unknown;
            content?: Array<{ type: string; text?: string }>;
          };
        };
        expect(refResp?.result?.isError).not.toBe(true);
        expect(refResp?.result?.structuredContent).toBeUndefined();
        const refText = refResp?.result?.content?.[0]?.text ?? "";
        expect(refText).toContain("# TEA Runtime API Reference");
        expect(refText).toContain("tea.fastFindByImage");
        expect(refText).toContain("tea.swipe(");
        expect(refText).toContain("ACTION_SET_TEXT");
        expect(refText).toContain("tea.setClipboard(");

        const refIosResp = responses.find((m) => m.id === 32) as {
          result?: {
            isError?: boolean;
            structuredContent?: unknown;
            content?: Array<{ type: string; text?: string }>;
          };
        };
        expect(refIosResp?.result?.isError).not.toBe(true);
        expect(refIosResp?.result?.structuredContent).toBeUndefined();
        const refIosText = refIosResp?.result?.content?.[0]?.text ?? "";
        expect(refIosText).toContain('platform: "ios-simulator"');
        expect(refIosText).toContain("iOS bundle ID");
        expect(refIosText).toContain("tea.setClipboard(");
        expect(refIosText).not.toContain("tea.paste(");
        expect(refIosText).not.toContain("Android");

        // Unreleased ios-device platform must be rejected by PlatformSchema over live stdio JSON-RPC
        const refIosDevResp = responses.find((m) => m.id === 33) as {
          result?: {
            isError?: boolean;
            structuredContent?: unknown;
            content?: Array<{ type: string; text?: string }>;
          };
        };
        expect(refIosDevResp?.result?.isError).toBe(true);
        expect(refIosDevResp?.result?.structuredContent).toBeUndefined();

        const run1 = responses.find((m) => m.id === 4) as {
          result?: {
            isError?: boolean;
            structuredContent?: unknown;
            content?: Array<{ type: string; text?: string }>;
          };
        };
        expect(run1?.result?.isError).not.toBe(true);
        expect(run1?.result?.structuredContent).toBeUndefined();
        const run1Text = run1?.result?.content?.[0]?.text ?? "";
        expect(run1Text).toMatch(/^status: ok \(\d+\.\ds\)\n\ntimeline:/);
        expect(run1Text).toContain("DemoE2E");
        expect(run1Text).toContain("hasV23Methods: true");

        const run2 = responses.find((m) => m.id === 5) as {
          result?: {
            isError?: boolean;
            structuredContent?: unknown;
            content?: Array<{ type: string; text?: string }>;
          };
        };
        expect(run2?.result?.isError).not.toBe(true);
        expect(run2?.result?.structuredContent).toBeUndefined();
        const run2Text = run2?.result?.content?.[0]?.text ?? "";
        expect(run2Text).not.toContain("<system-reminder>");
        expect(run2Text).toContain("e2e-console true");
        expect(run2Text).toContain("redeclared");
        expect(run2Text).toContain("timerDone: true");

        const resetResp = responses.find((m) => m.id === 6) as {
          result?: {
            isError?: boolean;
            structuredContent?: unknown;
            content?: Array<{ type: string; text?: string }>;
          };
        };
        expect(resetResp?.result?.isError).not.toBe(true);
        expect(resetResp?.result?.structuredContent).toBeUndefined();
        expect(resetResp?.result?.content?.[0]?.text).toContain("status: reset");
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    45_000,
  );

  it(
    "validates Zod v4 schemas, rejects unknown tools with ProtocolError, discovers legacy roots/list, and streams interleaved images over SDK v2 InMemoryTransport",
    async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-v2-inmem-"));
      try {
        const proj = path.join(tmp, "projects/rootdemo-android");
        fs.mkdirSync(path.join(proj, "pages"), { recursive: true });
        fs.mkdirSync(path.join(proj, "screenshots"), { recursive: true });
        fs.writeFileSync(path.join(proj, "screenshots/home.png"), "png");
        fs.writeFileSync(
          path.join(proj, "index.md"),
          "---\nname: RootDemo\napp_id: com.demo.root\n---\n# RootDemo\n- [[pages/主页]]\n",
        );
        fs.writeFileSync(
          path.join(proj, "pages/主页.md"),
          "---\nupdated_at: 2026-12-07\nsource_run: runs/2026-12-07-a3f27c91bd\n---\n# 主页\n## Reference Screenshots\n![[screenshots/home.png]]\n## UI Layout\n<div>home</div>\n## Capabilities\n- 首页\n## Navigation\n- 无\n",
        );

        const pngBytes = await createSolidPng(16, 16, 120, 120, 120);
        const provider = {
          platform: "android" as const,
          capabilities: () => ({
            platform: "android" as const,
            supportedKeys: ["home", "enter", "backspace", "back", "recents", "notifications"],
            supportsAppEntry: true,
            supportsInputAppend: true,
            supportsElementRef: false,
          }),
          prepare: async () => ({
            connection: { serial: "V2-DEV", token: "tok" },
            warnings: [],
          }),
          deviceEpochMs: async () => Date.now(),
          page: async () => "com.demo.root/.MainActivity",
          shot: async () => ({
            bytes: pngBytes,
            meta: { width: 16, height: 16, format: "png" },
          }),
          perform: async () => "ok",
          uiSignals: async () => ({
            nowEpochMs: Date.now(),
            keyboardVisible: false,
            events: [],
          }),
          pollCrashes: async () => ({ reports: [], maxEpochMs: null }),
          pollSystemEvents: async (
            _c: unknown,
            _s: number,
            _t: unknown,
            _p: unknown,
            env: unknown,
          ) => ({
            events: [],
            anrs: [],
            maxEpochMs: null,
            updatedEnv: env,
            discoveredPackages: [],
          }),
        } as unknown as DeviceProvider;

        const tea = new TeaServer({ sessions: new SessionManager(() => provider) });
        const conn = await connectInMemoryMcpClient(tea, {
          clientOptions: { capabilities: { roots: {} } },
          configureClient: (client) => {
            client.setRequestHandler("roots/list", async () => ({
              roots: [{ uri: pathToFileURL(tmp).href, name: "tea-root" }],
            }));
          },
        });

        try {
          // 1. Zod v4 validation failures return isError: true tool results (handler never runs)
          const badPlatform = await conn.client.callTool({
            name: "preflight",
            arguments: { platform: "windows", goal: "Bad", workspace_root: tmp },
          });
          expect(badPlatform.isError).toBe(true);
          expect((badPlatform.content[0] as { text?: string })?.text).toContain(
            "Input validation error",
          );
          expect(tea.sessions.getActive()).toBeNull();

          const emptyGoal = await conn.client.callTool({
            name: "preflight",
            arguments: { platform: "android", goal: "", workspace_root: tmp },
          });
          expect(emptyGoal.isError).toBe(true);
          expect((emptyGoal.content[0] as { text?: string })?.text).toContain(
            "Input validation error",
          );

          const lowTimeout = await conn.client.callTool({
            name: "tea_run_code",
            arguments: { description: "Too small timeout", code: "inspect(1);", timeout_ms: 50 },
          });
          expect(lowTimeout.isError).toBe(true);
          expect((lowTimeout.content[0] as { text?: string })?.text).toContain(
            "Input validation error",
          );

          const highTimeout = await conn.client.callTool({
            name: "tea_run_code",
            arguments: {
              description: "Too large timeout",
              code: "inspect(1);",
              timeout_ms: 600_001,
            },
          });
          expect(highTimeout.isError).toBe(true);
          expect((highTimeout.content[0] as { text?: string })?.text).toContain(
            "Input validation error",
          );

          const badLandingReason = await conn.client.callTool({
            name: "landing",
            arguments: { reason: "done", note: "Finished" },
          });
          expect(badLandingReason.isError).toBe(true);
          expect((badLandingReason.content[0] as { text?: string })?.text).toContain(
            "Input validation error",
          );

          // 2. Unknown tool rejects with ProtocolError(-32602 InvalidParams)
          let unknownErr: unknown;
          try {
            await conn.client.callTool({ name: "unknown_v2_tool", arguments: {} });
          } catch (err) {
            unknownErr = err;
          }
          expect(unknownErr).toBeInstanceOf(ProtocolError);
          expect((unknownErr as ProtocolError).code).toBe(ProtocolErrorCode.InvalidParams);

          // 3. Legacy roots/list auto-populates tea.clientRoot for offline tea.map.overview()
          const offlineMapRes = await conn.client.callTool({
            name: "tea_run_code",
            arguments: {
              description: "Read map overview using client root",
              code: `const ov = await tea.map.overview(); inspect({ project: ov.project, pages: ov.page_count });`,
            },
          });
          expect(offlineMapRes.isError).not.toBe(true);
          expect(offlineMapRes.structuredContent).toBeUndefined();
          expect(tea.clientRoot).toBe(tmp);
          expect((offlineMapRes.content[0] as { text?: string })?.text).toContain("RootDemo");

          // 4. Interleaved text + image content blocks pass through McpServer without structuredContent
          const preRes = await conn.client.callTool({
            name: "preflight",
            arguments: { platform: "android", goal: "Verify interleaved images", workspace_root: tmp },
          });
          expect(preRes.isError).not.toBe(true);

          const imgRes = await conn.client.callTool({
            name: "tea_run_code",
            arguments: {
              description: "Capture screenshot and inspect inline image",
              code: `const shot = await tea.screenshot(); inspect("shot-inline", shot);`,
            },
          });
          expect(imgRes.isError).not.toBe(true);
          expect(imgRes.structuredContent).toBeUndefined();
          const textBlocks = imgRes.content.filter((b) => b.type === "text");
          const imageBlocks = imgRes.content.filter((b) => b.type === "image");
          expect(textBlocks.length).toBeGreaterThanOrEqual(1);
          expect(imageBlocks.length).toBe(1);
          expect((imageBlocks[0] as { mimeType: string; data: string }).mimeType).toMatch(
            /^image\/(png|jpeg)$/,
          );
          expect((imageBlocks[0] as { data: string }).data.length).toBeGreaterThan(10);

          // 5. 0-arg tea_reset works with omitted arguments and explicit {}
          const resetNoArgs = await conn.client.callTool({ name: "tea_reset" });
          expect(resetNoArgs.isError).not.toBe(true);
          expect((resetNoArgs.content[0] as { text?: string })?.text).toContain("status: reset");
        } finally {
          await conn.close();
        }
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it(
    "serves modern 2026-07-28 stdio clients via @modelcontextprotocol/client StdioClientTransport and handles probe-then-legacy fallback",
    async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-v2-stdio-"));
      try {
        const proj = path.join(tmp, "projects/modern-android");
        fs.mkdirSync(path.join(proj, "pages"), { recursive: true });
        fs.mkdirSync(path.join(proj, "screenshots"), { recursive: true });
        fs.writeFileSync(path.join(proj, "screenshots/home.png"), "png");
        fs.writeFileSync(
          path.join(proj, "index.md"),
          "---\nname: ModernE2E\napp_id: com.demo.modern\n---\n# ModernE2E\n- [[pages/主页]]\n",
        );
        fs.writeFileSync(
          path.join(proj, "pages/主页.md"),
          "---\nupdated_at: 2026-12-07\nsource_run: runs/2026-12-07-a3f27c91bd\n---\n# 主页\n## Reference Screenshots\n![[screenshots/home.png]]\n## UI Layout\n<div>home</div>\n## Capabilities\n- 首页\n## Navigation\n- 无\n",
        );

        // 1. Official v2 Client + StdioClientTransport pinned to modern 2026-07-28 era via serveStdio
        const client = new Client(
          { name: "tea-v2-stdio-client", version: "1.0.0" },
          { versionNegotiation: { mode: { pin: "2026-07-28" } } },
        );
        const transport = new StdioClientTransport({
          command: process.execPath,
          args: [DIST_MAIN],
          stderr: "pipe",
        });
        let stderr = "";
        transport.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
        });

        try {
          await client.connect(transport);
          expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
          expect(client.getServerVersion()).toMatchObject(SERVER_INFO);
          expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);

          const listed = await client.listTools();
          expect((listed as { ttlMs?: number; cacheScope?: string }).ttlMs).toBe(300_000);
          expect((listed as { ttlMs?: number; cacheScope?: string }).cacheScope).toBe("public");
          expect(listed.tools.map((t) => t.name)).toEqual([
            "preflight",
            "landing",
            "tea_get_api_reference",
            "tea_run_code",
            "tea_reset",
          ]);
          for (const tool of listed.tools) {
            expect(tool.outputSchema).toBeUndefined();
          }

          const refRes = await client.callTool({
            name: "tea_get_api_reference",
            arguments: { platform: "android" },
          });
          expect(refRes.isError).not.toBe(true);
          expect((refRes.content[0] as { text?: string })?.text).toContain(
            "# TEA Runtime API Reference",
          );

          const runRes = await client.callTool({
            name: "tea_run_code",
            arguments: {
              description: "Check offline map overview over v2 stdio",
              code: `const ov = await tea.map.overview({ workspaceRoot: ${JSON.stringify(tmp)} }); inspect({ project: ov.project, pages: ov.page_count });`,
            },
          });
          expect(runRes.isError).not.toBe(true);
          expect(runRes.structuredContent).toBeUndefined();
          expect((runRes.content[0] as { text?: string })?.text).toContain("ModernE2E");

          const invalidRes = await client.callTool({
            name: "tea_run_code",
            arguments: { description: "Bad timeout", code: "inspect(1);", timeout_ms: 10 },
          });
          expect(invalidRes.isError).toBe(true);
          expect((invalidRes.content[0] as { text?: string })?.text).toContain(
            "Input validation error",
          );

          const resetRes = await client.callTool({ name: "tea_reset" });
          expect(resetRes.isError).not.toBe(true);
          expect((resetRes.content[0] as { text?: string })?.text).toContain("status: reset");
        } finally {
          await client.close();
        }
        expect(stderr).toBe("");

        // 2. serveStdio probe-then-legacy fallback: modern server/discover followed by legacy initialize
        const child = spawn(process.execPath, [DIST_MAIN], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env },
        });
        const fallbackRes = await new Promise<{
          code: number | null;
          stderr: string;
          responses: Array<{ id?: number; result?: Record<string, unknown>; error?: unknown }>;
        }>((resolve, reject) => {
          let childStderr = "";
          const responses: Array<{
            id?: number;
            result?: Record<string, unknown>;
            error?: unknown;
          }> = [];
          const waiters = new Map<number, () => void>();
          let buf = "";

          child.stdout.on("data", (d) => {
            buf += d.toString();
            const lines = buf.split(/\r?\n/);
            buf = lines.pop() ?? "";
            for (const line of lines) {
              if (!line.trim()) continue;
              const parsed = JSON.parse(line) as {
                id?: number;
                result?: Record<string, unknown>;
                error?: unknown;
              };
              responses.push(parsed);
              if (typeof parsed.id === "number") {
                waiters.get(parsed.id)?.();
                waiters.delete(parsed.id);
              }
            }
          });
          child.stderr.on("data", (d) => {
            childStderr += d.toString();
          });
          child.on("close", (code) => resolve({ code, stderr: childStderr, responses }));

          const rpc = (msg: Record<string, unknown>) =>
            new Promise<void>((res, rej) => {
              const id = msg.id as number;
              const t = setTimeout(() => rej(new Error(`Timed out waiting for id=${id}`)), 15_000);
              waiters.set(id, () => {
                clearTimeout(t);
                res();
              });
              child.stdin.write(`${JSON.stringify(msg)}\n`);
            });

          void (async () => {
            try {
              await rpc({
                jsonrpc: "2.0",
                id: 1,
                method: "server/discover",
                params: {
                  _meta: {
                    [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
                    [CLIENT_CAPABILITIES_META_KEY]: {},
                    [CLIENT_INFO_META_KEY]: { name: "fallback-probe", version: "1.0.0" },
                  },
                },
              });
              await rpc({
                jsonrpc: "2.0",
                id: 2,
                method: "initialize",
                params: {
                  protocolVersion: "2025-03-26",
                  capabilities: {},
                  clientInfo: { name: "fallback-client", version: "1.0.0" },
                },
              });
              child.stdin.write(
                `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
              );
              await rpc({
                jsonrpc: "2.0",
                id: 3,
                method: "tools/call",
                params: { name: "tea_reset", arguments: {} },
              });
              child.stdin.end();
            } catch (err) {
              reject(err);
            }
          })();
        });

        expect(fallbackRes.code, `stderr: ${fallbackRes.stderr}`).toBe(0);
        expect(fallbackRes.stderr).toBe("");
        const discoverResult = fallbackRes.responses.find((r) => r.id === 1)?.result;
        expect(discoverResult).toBeDefined();
        expect(discoverResult?.ttlMs).toBe(300_000);
        expect(discoverResult?.cacheScope).toBe("public");
        expect(fallbackRes.responses.find((r) => r.id === 2)?.result?.protocolVersion).toBe(
          "2025-03-26",
        );
        const resetCall = fallbackRes.responses.find((r) => r.id === 3)?.result as {
          content?: Array<{ text?: string }>;
        };
        expect(resetCall?.content?.[0]?.text).toContain("status: reset");
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    45_000,
  );

  it(
    "scopes legacy roots/list fallback to offline tea_run_code with abort-safe one-shot probing",
    async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-roots-scope-"));
      const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "tea-roots-scope-b-"));
      try {
        const proj = path.join(tmp, "projects/scopedemo-android");
        fs.mkdirSync(path.join(proj, "pages"), { recursive: true });
        fs.mkdirSync(path.join(proj, "screenshots"), { recursive: true });
        fs.writeFileSync(path.join(proj, "screenshots/home.png"), "png");
        fs.writeFileSync(
          path.join(proj, "index.md"),
          "---\nname: ScopeDemo\napp_id: com.demo.scope\n---\n# ScopeDemo\n- [[pages/主页]]\n",
        );
        fs.writeFileSync(
          path.join(proj, "pages/主页.md"),
          "---\nupdated_at: 2026-12-07\nsource_run: runs/2026-12-07-a3f27c91bd\n---\n# 主页\n## Reference Screenshots\n![[screenshots/home.png]]\n## UI Layout\n<div>home</div>\n## Capabilities\n- 首页\n## Navigation\n- 无\n",
        );

        const makeMockProvider = (): DeviceProvider =>
          ({
            platform: "android",
            capabilities: () => ({
              platform: "android",
              supportedKeys: ["home", "enter", "backspace", "back", "recents", "notifications"],
              supportsAppEntry: true,
              supportsInputAppend: true,
              supportsElementRef: false,
            }),
            prepare: async () => ({
              connection: { serial: "ROOTS-DEV", token: "tok" },
              warnings: [],
            }),
            deviceEpochMs: async () => Date.now(),
            page: async () => "com.demo.scope/.MainActivity",
            perform: async () => "ok",
            uiSignals: async () => ({
              nowEpochMs: Date.now(),
              keyboardVisible: false,
              events: [],
            }),
            pollCrashes: async () => ({ reports: [], maxEpochMs: null }),
            pollSystemEvents: async (
              _c: unknown,
              _s: number,
              _t: unknown,
              _p: unknown,
              env: unknown,
            ) => ({
              events: [],
              anrs: [],
              maxEpochMs: null,
              updatedEnv: env,
              discoveredPackages: [],
            }),
          }) as unknown as DeviceProvider;

        // 1. Not triggered by tea_get_api_reference, preflight, landing, or tea_reset;
        //    triggered once on offline tea_run_code and cached afterward.
        let singleRootCalls = 0;
        const tea1 = new TeaServer({ sessions: new SessionManager(makeMockProvider) });
        const conn1 = await connectInMemoryMcpClient(tea1, {
          clientOptions: { capabilities: { roots: {} } },
          configureClient: (client) => {
            client.setRequestHandler("roots/list", async () => {
              singleRootCalls += 1;
              return { roots: [{ uri: pathToFileURL(tmp).href, name: "tea-root" }] };
            });
          },
        });
        try {
          const refRes = await conn1.client.callTool({
            name: "tea_get_api_reference",
            arguments: { platform: "android" },
          });
          expect(refRes.isError).not.toBe(true);
          expect(singleRootCalls).toBe(0);

          const resetRes = await conn1.client.callTool({ name: "tea_reset" });
          expect(resetRes.isError).not.toBe(true);
          expect(singleRootCalls).toBe(0);

          const preRes = await conn1.client.callTool({
            name: "preflight",
            arguments: { platform: "android", goal: "Verify roots scoping", workspace_root: tmp },
          });
          expect(preRes.isError).not.toBe(true);
          expect(singleRootCalls).toBe(0);

          const landRes = await conn1.client.callTool({
            name: "landing",
            arguments: { reason: "completed", note: "Finished" },
          });
          expect(landRes.isError).not.toBe(true);
          expect(singleRootCalls).toBe(0);

          const run1 = await conn1.client.callTool({
            name: "tea_run_code",
            arguments: {
              description: "Offline map overview triggers legacy roots/list once",
              code: `const ov = await tea.map.overview(); inspect(ov.project);`,
            },
          });
          expect(run1.isError).not.toBe(true);
          expect(singleRootCalls).toBe(1);
          expect(tea1.clientRoot).toBe(tmp);
          expect((run1.content[0] as { text?: string })?.text).toContain("ScopeDemo");

          const run2 = await conn1.client.callTool({
            name: "tea_run_code",
            arguments: {
              description: "Second offline run does not re-probe roots/list",
              code: `inspect("second");`,
            },
          });
          expect(run2.isError).not.toBe(true);
          expect(singleRootCalls).toBe(1);
        } finally {
          await conn1.close();
        }

        // 2. Legacy client returning 0 roots is probed once and not re-probed on subsequent calls.
        let zeroRootCalls = 0;
        const teaZero = new TeaServer();
        const connZero = await connectInMemoryMcpClient(teaZero, {
          clientOptions: { capabilities: { roots: {} } },
          configureClient: (client) => {
            client.setRequestHandler("roots/list", async () => {
              zeroRootCalls += 1;
              return { roots: [] };
            });
          },
        });
        try {
          await connZero.client.callTool({
            name: "tea_run_code",
            arguments: { description: "First 0-root run", code: `inspect(1);` },
          });
          await connZero.client.callTool({
            name: "tea_run_code",
            arguments: { description: "Second 0-root run", code: `inspect(2);` },
          });
          expect(zeroRootCalls).toBe(1);
          expect(teaZero.clientRoot).toBeNull();
        } finally {
          await connZero.close();
        }

        // 3. Legacy client returning >=2 roots is probed once and not re-probed on subsequent calls.
        let multiRootCalls = 0;
        const teaMulti = new TeaServer();
        const connMulti = await connectInMemoryMcpClient(teaMulti, {
          clientOptions: { capabilities: { roots: {} } },
          configureClient: (client) => {
            client.setRequestHandler("roots/list", async () => {
              multiRootCalls += 1;
              return {
                roots: [
                  { uri: pathToFileURL(tmp).href, name: "root-a" },
                  { uri: pathToFileURL(tmp2).href, name: "root-b" },
                ],
              };
            });
          },
        });
        try {
          await connMulti.client.callTool({
            name: "tea_run_code",
            arguments: { description: "First multi-root run", code: `inspect(1);` },
          });
          await connMulti.client.callTool({
            name: "tea_run_code",
            arguments: { description: "Second multi-root run", code: `inspect(2);` },
          });
          expect(multiRootCalls).toBe(1);
          expect(teaMulti.clientRoot).toBeNull();
        } finally {
          await connMulti.close();
        }

        // 4. Aborted roots/list probe does not poison rootsProbed and retries on the next run.
        let abortRetryCalls = 0;
        let resolveEnteredProbe!: () => void;
        const enteredProbe = new Promise<void>((res) => {
          resolveEnteredProbe = res;
        });
        let resolveProbeAborted!: () => void;
        const probeAborted = new Promise<void>((res) => {
          resolveProbeAborted = res;
        });
        const teaAbort = new TeaServer();
        const connAbort = await connectInMemoryMcpClient(teaAbort, {
          clientOptions: { capabilities: { roots: {} } },
          configureClient: (client) => {
            client.setRequestHandler("roots/list", async (_req, ctx) => {
              abortRetryCalls += 1;
              if (abortRetryCalls === 1) {
                resolveEnteredProbe();
                return new Promise((_resolve, reject) => {
                  const onAbort = () => {
                    resolveProbeAborted();
                    reject(new Error("roots probe aborted"));
                  };
                  if (ctx.mcpReq.signal.aborted) {
                    onAbort();
                  } else {
                    ctx.mcpReq.signal.addEventListener("abort", onAbort, { once: true });
                  }
                });
              }
              return { roots: [{ uri: pathToFileURL(tmp).href, name: "recovered-root" }] };
            });
          },
        });
        try {
          const ac = new AbortController();
          const cancelledCall = connAbort.client.callTool(
            {
              name: "tea_run_code",
              arguments: {
                description: "Cancelled during roots/list probe",
                code: `inspect("should not run");`,
              },
            },
            { signal: ac.signal },
          );
          await enteredProbe;
          ac.abort("cancel during roots probe");
          await expect(cancelledCall).rejects.toThrow();
          await probeAborted;
          await new Promise((r) => setTimeout(r, 20));
          expect(abortRetryCalls).toBe(1);
          expect(teaAbort.clientRoot).toBeNull();

          const retryRes = await connAbort.client.callTool({
            name: "tea_run_code",
            arguments: {
              description: "Retry after aborted roots probe succeeds",
              code: `const ov = await tea.map.overview(); inspect(ov.project);`,
            },
          });
          expect(retryRes.isError).not.toBe(true);
          expect(abortRetryCalls).toBe(2);
          expect(teaAbort.clientRoot).toBe(tmp);
          expect((retryRes.content[0] as { text?: string })?.text).toContain("ScopeDemo");

          await connAbort.client.callTool({
            name: "tea_run_code",
            arguments: {
              description: "Subsequent call after recovered probe does not re-probe",
              code: `inspect("cached");`,
            },
          });
          expect(abortRetryCalls).toBe(2);
        } finally {
          await connAbort.close();
        }
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
        fs.rmSync(tmp2, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it(
    "advertises 2026-07-28 cacheHints on raw wire, tears down live active REPL worker on stdin EOF without tea_reset, and handles 2026-07-28 notifications/cancelled over live stdio",
    async () => {
      // 1. Live dist/main.js stdin EOF teardown with a live active REPL worker (no tea_reset)
      //    + raw wire verification of 2026-07-28 cacheHints on server/discover and tools/list.
      const child = spawn(process.execPath, [DIST_MAIN], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env },
      });
      const eofRes = await new Promise<{
        code: number | null;
        stderr: string;
        eofElapsedMs: number;
        workerPid: number;
        responses: Array<{ id?: number; result?: Record<string, unknown>; error?: unknown }>;
      }>((resolve, reject) => {
        let childStderr = "";
        const responses: Array<{
          id?: number;
          result?: Record<string, unknown>;
          error?: unknown;
        }> = [];
        const waiters = new Map<number, () => void>();
        let buf = "";
        let workerPid = -1;
        let eofAt = 0;

        child.stdout.on("data", (d) => {
          buf += d.toString();
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            const parsed = JSON.parse(line) as {
              id?: number;
              result?: Record<string, unknown>;
              error?: unknown;
            };
            responses.push(parsed);
            if (typeof parsed.id === "number") {
              waiters.get(parsed.id)?.();
              waiters.delete(parsed.id);
            }
          }
        });
        child.stderr.on("data", (d) => {
          childStderr += d.toString();
        });
        child.on("close", (code) =>
          resolve({
            code,
            stderr: childStderr,
            eofElapsedMs: eofAt > 0 ? Date.now() - eofAt : 0,
            workerPid,
            responses,
          }),
        );

        const modernMeta = {
          [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
          [CLIENT_CAPABILITIES_META_KEY]: {},
          [CLIENT_INFO_META_KEY]: { name: "eof-e2e-client", version: "1.0.0" },
        };

        const rpc = (msg: Record<string, unknown>) =>
          new Promise<void>((res, rej) => {
            const id = msg.id as number;
            const t = setTimeout(() => rej(new Error(`Timed out waiting for id=${id}`)), 15_000);
            waiters.set(id, () => {
              clearTimeout(t);
              res();
            });
            child.stdin.write(`${JSON.stringify(msg)}\n`);
          });

        void (async () => {
          try {
            await rpc({
              jsonrpc: "2.0",
              id: 1,
              method: "server/discover",
              params: { _meta: modernMeta },
            });
            await rpc({
              jsonrpc: "2.0",
              id: 2,
              method: "tools/list",
              params: { _meta: modernMeta },
            });
            await rpc({
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: {
                _meta: modernMeta,
                name: "tea_run_code",
                arguments: {
                  description: "Spawn persistent REPL worker before EOF",
                  code: `const alive = "worker-up"; inspect(alive);`,
                },
              },
            });

            const childPids = findChildPids(child.pid!);
            expect(childPids.length).toBe(1);
            workerPid = childPids[0]!;
            expect(isPidAlive(workerPid)).toBe(true);

            // Start an active long-running script in the live worker and close stdin without tea_reset
            child.stdin.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: 4,
                method: "tools/call",
                params: {
                  _meta: modernMeta,
                  name: "tea_run_code",
                  arguments: {
                    description: "Keep worker active across stdin EOF",
                    timeout_ms: 30_000,
                    code: `await new Promise((r) => setTimeout(r, 25_000));`,
                  },
                },
              })}\n`,
            );
            await new Promise((r) => setTimeout(r, 150));
            expect(isPidAlive(workerPid)).toBe(true);
            eofAt = Date.now();
            child.stdin.end();
          } catch (err) {
            child.kill("SIGKILL");
            reject(err);
          }
        })();
      });

      expect(eofRes.code, `stderr: ${eofRes.stderr}`).toBe(0);
      expect(eofRes.stderr).toBe("");
      expect(eofRes.eofElapsedMs).toBeLessThan(3000);
      expect(eofRes.workerPid).toBeGreaterThan(0);
      expect(await waitForPidExit(eofRes.workerPid, 2000)).toBe(true);

      const rawDiscover = eofRes.responses.find((r) => r.id === 1)?.result;
      expect(rawDiscover?.ttlMs).toBe(300_000);
      expect(rawDiscover?.cacheScope).toBe("public");
      const rawToolsList = eofRes.responses.find((r) => r.id === 2)?.result;
      expect(rawToolsList?.ttlMs).toBe(300_000);
      expect(rawToolsList?.cacheScope).toBe("public");

      // 2. 2026-07-28 pinned StdioClientTransport notifications/cancelled aborts in-flight
      //    tea_run_code promptly and emits REPL-cleared <system-reminder> on the next run.
      const client = new Client(
        { name: "tea-v2-cancel-client", version: "1.0.0" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [DIST_MAIN],
        stderr: "pipe",
      });
      let stderr = "";
      transport.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });

      try {
        await client.connect(transport);
        expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");

        const seedRes = await client.callTool({
          name: "tea_run_code",
          arguments: {
            description: "Seed persistent variable before cancellation",
            code: `const cancelMarker = 42; inspect(cancelMarker);`,
          },
        });
        expect(seedRes.isError).not.toBe(true);
        expect((seedRes.content[0] as { text?: string })?.text).toContain("42");

        const ac = new AbortController();
        const inFlight = client.callTool(
          {
            name: "tea_run_code",
            arguments: {
              description: "Long run aborted by 2026-07-28 notifications/cancelled",
              timeout_ms: 30_000,
              code: `const inFlightMarker = 99; await new Promise((r) => setTimeout(r, 25_000));`,
            },
          },
          { signal: ac.signal },
        );
        await new Promise((r) => setTimeout(r, 250));
        const cancelAt = Date.now();
        ac.abort("cancel 2026-07-28 in-flight tea_run_code");
        await expect(inFlight).rejects.toThrow();
        expect(Date.now() - cancelAt).toBeLessThan(1500);

        const nextRes = await client.callTool({
          name: "tea_run_code",
          arguments: {
            description: "Confirm worker restarted cleanly with cleared reminder",
            code: `inspect({ cancelMarker: typeof cancelMarker, inFlightMarker: typeof inFlightMarker });`,
          },
        });
        expect(Date.now() - cancelAt).toBeLessThan(5000);
        expect(nextRes.isError).not.toBe(true);
        expect(nextRes.structuredContent).toBeUndefined();
        const nextText = (nextRes.content[0] as { text?: string })?.text ?? "";
        expect(nextText).toContain("cancelMarker: 'undefined'");
        expect(nextText).toContain("inFlightMarker: 'undefined'");
        expect(nextText).toContain("<system-reminder>");
        expect(nextText).toContain("cleared");
      } finally {
        await client.close();
      }
      expect(stderr).toBe("");
    },
    45_000,
  );

  it("emits unconditional preflight hardware-keyboard reminder iff hardwareKeyboardConnected === true and records runtime state in trace.jsonl (A1)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-preflight-hwkb-"));
    try {
      const makeProvider = (
        platform: TargetPlatform,
        hwKb?: boolean | null,
      ): DeviceProvider =>
        ({
          platform,
          capabilities: () =>
            platform === "android"
              ? {
                  platform: "android",
                  supportedKeys: ["home", "enter", "backspace", "back", "recents", "notifications"],
                  supportsAppEntry: true,
                  supportsInputAppend: true,
                  supportsElementRef: false,
                }
              : {
                  platform,
                  supportedKeys: ["home", "enter", "backspace"],
                  supportsAppEntry: false,
                  supportsInputAppend: false,
                  supportsElementRef: true,
                },
          prepare: async () => ({
            connection: { serial: `${platform}-hwkb` },
            warnings: [],
          }),
          ...(hwKb !== undefined
            ? {
                runtimeInfo: async () => ({ hardwareKeyboardConnected: hwKb }),
              }
            : {}),
          deviceEpochMs: async () => Date.now(),
          page: async () => (platform === "android" ? "com.demo/.MainActivity" : "com.apple.Preferences"),
          perform: async () => "ok",
        }) as unknown as DeviceProvider;

      // 1. ios-simulator with hardwareKeyboardConnected === true -> reminder emitted ONCE inside <system-reminder> + trace warnings + flag
      const sTrue = new TeaServer({
        sessions: new SessionManager(() => makeProvider("ios-simulator", true)),
        jevService: {} as JevService,
      });
      const tTrue = createDirectToolHandlers(sTrue);
      const rTrue = await tTrue.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify hardware keyboard reminder when enabled",
        workspace_root: tmp,
      });
      expect(rTrue.isError).not.toBe(true);
      const textTrue = (rTrue.content[0] as { text: string }).text;
      const matches = textTrue.match(/Connect Hardware Keyboard/g) ?? [];
      expect(matches).toHaveLength(2); // appears twice inside the single reminder sentence (title + menu path)
      const reminderIdx = textTrue.indexOf("<system-reminder>");
      expect(reminderIdx).toBeGreaterThan(-1);
      expect(textTrue.indexOf("hardwareKeyboardConnected=true")).toBeGreaterThan(reminderIdx);
      expect(textTrue).toContain("Shift+Cmd+K");
      expect(textTrue).toContain("STOP before operating the device");
      const traceRelTrue = textTrue.match(/^Trace log: (.+)$/m)?.[1];
      const traceTrue = JSON.parse(
        fs.readFileSync(path.join(tmp, traceRelTrue!), "utf8").trim().split("\n")[0]!,
      ) as Record<string, unknown>;
      expect(traceTrue.hardware_keyboard_connected).toBe(true);
      expect(
        Array.isArray(traceTrue.warnings) &&
          (traceTrue.warnings as string[]).some((w) => w.includes("hardwareKeyboardConnected=true")),
      ).toBe(true);
      await sTrue.dispose();

      // 2. ios-simulator with hardwareKeyboardConnected === false -> silent, trace records false
      const sFalse = new TeaServer({
        sessions: new SessionManager(() => makeProvider("ios-simulator", false)),
        jevService: {} as JevService,
      });
      const tFalse = createDirectToolHandlers(sFalse);
      const rFalse = await tFalse.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify no reminder when hardware keyboard disabled",
        workspace_root: tmp,
      });
      const textFalse = (rFalse.content[0] as { text: string }).text;
      expect(textFalse).not.toContain("Connect Hardware Keyboard");
      expect(textFalse).not.toContain("<system-reminder>");
      const traceRelFalse = textFalse.match(/^Trace log: (.+)$/m)?.[1];
      const traceFalse = JSON.parse(
        fs.readFileSync(path.join(tmp, traceRelFalse!), "utf8").trim().split("\n")[0]!,
      ) as Record<string, unknown>;
      expect(traceFalse.hardware_keyboard_connected).toBe(false);
      expect(traceFalse.warnings).toBeUndefined();
      await sFalse.dispose();

      // 3. ios-simulator with hardwareKeyboardConnected === null -> silent, trace records null
      const sNull = new TeaServer({
        sessions: new SessionManager(() => makeProvider("ios-simulator", null)),
        jevService: {} as JevService,
      });
      const tNull = createDirectToolHandlers(sNull);
      const rNull = await tNull.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify no reminder when hardware keyboard unreadable",
        workspace_root: tmp,
      });
      const textNull = (rNull.content[0] as { text: string }).text;
      expect(textNull).not.toContain("Connect Hardware Keyboard");
      expect(textNull).not.toContain("<system-reminder>");
      const traceRelNull = textNull.match(/^Trace log: (.+)$/m)?.[1];
      const traceNull = JSON.parse(
        fs.readFileSync(path.join(tmp, traceRelNull!), "utf8").trim().split("\n")[0]!,
      ) as Record<string, unknown>;
      expect(traceNull.hardware_keyboard_connected).toBeNull();
      expect(traceNull.warnings).toBeUndefined();
      await sNull.dispose();

      // 4. Android (no runtimeInfo) -> omits hardware_keyboard_connected from trace, no reminder
      const sAndroid = new TeaServer({
        sessions: new SessionManager(() => makeProvider("android")),
        jevService: {} as JevService,
      });
      const tAndroid = createDirectToolHandlers(sAndroid);
      const rAndroid = await tAndroid.get("preflight")!({
        platform: "android",
        goal: "Verify Android omits hardware_keyboard_connected",
        workspace_root: tmp,
      });
      const textAndroid = (rAndroid.content[0] as { text: string }).text;
      expect(textAndroid).not.toContain("Connect Hardware Keyboard");
      const traceRelAndroid = textAndroid.match(/^Trace log: (.+)$/m)?.[1];
      const traceAndroid = JSON.parse(
        fs.readFileSync(path.join(tmp, traceRelAndroid!), "utf8").trim().split("\n")[0]!,
      ) as Record<string, unknown>;
      expect("hardware_keyboard_connected" in traceAndroid).toBe(false);
      await sAndroid.dispose();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("resets REPL immediately on mid-replacement preflight failure and preserves replaced_run_dir for retry (P1-9)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-p1-9-replace-"));
    let prepareAttempt = 0;
    const provider: DeviceProvider = {
      platform: "android",
      capabilities: () => ({
        platform: "android",
        supportedKeys: ["home", "enter", "backspace", "paste", "back", "recents", "notifications"],
        supportsAppEntry: true,
        supportsInputAppend: true,
        supportsElementRef: false,
      }),
      prepare: async () => {
        prepareAttempt += 1;
        if (prepareAttempt === 2) {
          throw new Error("helper_setup_required_sim");
        }
        return {
          connection: { serial: `DEV-${prepareAttempt}`, token: "tok" },
          warnings: [],
        };
      },
      deviceEpochMs: async () => Date.now(),
      page: async () => "com.demo/.MainActivity",
      tree: async () => ({ tree: "[1080x2400 rotation=0]" }),
      shot: async () => ({
        bytes: Buffer.from([1]),
        meta: { width: 1080, height: 2400, format: "png" },
      }),
      apps: async () => [],
      launch: async (_c, appId) => appId,
      stop: async () => {},
      openUrl: async (_c, u) => u,
      setClipboard: async (_c, t) => t,
      pressKey: async (_c, k) => k,
      perform: async () => "ok",
      waitTransient: async () => ({ matched: false, timedOut: true, elapsedMs: 10 }),
      uiSignals: async () => ({ nowEpochMs: Date.now(), keyboardVisible: false, events: [] }),
      pollCrashes: async () => ({ reports: [], maxEpochMs: null }),
      pollSystemEvents: async (_c, _s, _t, _p, env) => ({
        events: [],
        anrs: [],
        maxEpochMs: null,
        updatedEnv: env,
        discoveredPackages: [],
      }),
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => provider),
      jevService: {} as JevService,
    });
    const tools = createDirectToolHandlers(server);

    try {
      // 1. Start Session 1 and persist a REPL variable
      const pre1 = await tools.get("preflight")!({
        platform: "android",
        goal: "Session 1",
        workspace_root: tmp,
      });
      expect(pre1.isError).not.toBe(true);
      const runDir1 = (pre1.content[0] as { text: string }).text.match(/^Run directory: (.+)$/m)?.[1]?.trim();
      expect(runDir1).toBeTruthy();

      const seedRun = await tools.get("tea_run_code")!({
        description: "Seed variable in Session 1",
        code: `const session1Secret = "must-not-leak"; inspect(session1Secret);`,
      });
      expect(seedRun.isError).not.toBe(true);
      expect((seedRun.content[0] as { text: string }).text).toContain("must-not-leak");

      // 2. Replacement preflight #2 fails during prepare() -> Session 1 closed & REPL ALREADY wiped!
      const pre2 = await tools.get("preflight")!({
        platform: "android",
        goal: "Failed replacement attempt",
        workspace_root: tmp,
      });
      expect(pre2.isError).toBe(true);
      expect(server.sessions.getActive()).toBeNull();

      // Immediate offline tea_run_code confirms Session 1 variable did NOT leak; set a temporary offline var too
      const checkAfterFail = await tools.get("tea_run_code")!({
        description: "Verify Session 1 REPL var was wiped on mid-replacement failure",
        code: `const betweenAttemptsVar = "temp"; inspect({ session1Secret: typeof session1Secret, betweenAttemptsVar });`,
      });
      expect(checkAfterFail.isError).not.toBe(true);
      expect((checkAfterFail.content[0] as { text: string }).text).toContain(
        "session1Secret: 'undefined'",
      );

      // 3. Retry preflight #3 succeeds -> emits replaced_run_dir pointing to Session 1, <system-reminder>, and clears betweenAttemptsVar
      const pre3 = await tools.get("preflight")!({
        platform: "android",
        goal: "Recovered replacement session",
        workspace_root: tmp,
      });
      expect(pre3.isError).not.toBe(true);
      const pre3Text = (pre3.content[0] as { text: string }).text;
      expect(pre3Text).toContain("<system-reminder>");
      expect(pre3Text).toContain(`Replaced unclosed prior session (${runDir1})`);
      const traceRel3 = pre3Text.match(/^Trace log: (.+)$/m)?.[1];
      const trace3 = JSON.parse(
        fs.readFileSync(path.join(tmp, traceRel3!), "utf8").trim().split("\n")[0]!,
      ) as Record<string, unknown>;
      expect(trace3.replaced_run_dir).toBe(runDir1);

      const checkAfterRetry = await tools.get("tea_run_code")!({
        description: "Verify offline var set between failed replacement and retry was also cleared",
        code: `inspect({ betweenAttemptsVar: typeof betweenAttemptsVar });`,
      });
      expect(checkAfterRetry.isError).not.toBe(true);
      expect((checkAfterRetry.content[0] as { text: string }).text).toContain(
        "betweenAttemptsVar: 'undefined'",
      );
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
