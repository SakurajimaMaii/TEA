import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AnrReport,
  Connection,
  CrashReport,
  DeviceError,
  DeviceOp,
  DeviceProvider,
  EnvBaseline,
  PrepareResult,
  TargetPlatform,
  TransientWaitResult,
  UiSignals,
  WatchdogReport,
} from "../src/device/types.js";
import { JevService } from "../src/jev/service.js";
import { sanitizeTraceValue } from "../src/kernel.js";
import { AppInfo } from "../src/reply.js";
import { TeaServer } from "../src/server.js";
import { SessionManager } from "../src/session.js";
import { createDirectToolHandlers, connectInMemoryMcpClient } from "./helpers/tea-tools.js";
import { simpleTimelineEvent, TimelineEvent } from "../src/timeline.js";
import { createSolidPng } from "./png-fixture.js";

async function makePngBytes(shade = 90): Promise<Buffer> {
  return createSolidPng(18, 16, shade, shade, shade);
}

interface MockDeviceHarness {
  provider: DeviceProvider;
  performs: Array<{ op: DeviceOp; body: Record<string, unknown> }>;
  launches: Array<{ pkg: string; entry?: string }>;
  openUrls: string[];
  pasteCalls: string[];
  pressKeyCalls: Array<{ key: string; count?: number }>;
  waitTransientCalls: Array<{ text: string; match_mode: string; timeout_ms: number }>;
  waitTransientResults: TransientWaitResult[];
  waitTransientIdx: number;
  pollSystemCalls: Array<{ baselinePage: string | null }>;
  pageCalls: number;
  treeCalls: number;
  displayMetricsCalls: number;
  displayMetrics: { width: number; height: number } | null;
  readOrder: Array<"page" | "tree">;
  currentPage: string | null;
  pageSequence: Array<string | null>;
  pageIdx: number;
  trees: string[];
  treeIdx: number;
  findResults: string[];
  findIdx: number;
  shotShade: number;
  keyboardVisible: boolean | null;
  pendingCrashes: CrashReport[];
  pendingAnrs: AnrReport[];
  pendingWatchdogs: WatchdogReport[];
  pendingEvents: TimelineEvent[];
  pendingBufferedEvents: Array<{ hostEpochMs: number; detail: string }>;
  deviceNowOffsetMs: number;
  inputDetail: string;
  treeDelayMs: number;
  failNextTree: boolean;
  failNextShot: boolean;
  failNextWaitTransient: boolean;
  hangNextClick: boolean;
}

function createMockHarness(): MockDeviceHarness {
  const state: MockDeviceHarness = {
    provider: null as unknown as DeviceProvider,
    performs: [],
    launches: [],
    openUrls: [],
    pasteCalls: [],
    pressKeyCalls: [],
    waitTransientCalls: [],
    waitTransientResults: [
      { matched: true, timedOut: false, kind: "toast", text: "保存成功", elapsedMs: 64 },
    ],
    waitTransientIdx: 0,
    pollSystemCalls: [],
    pageCalls: 0,
    treeCalls: 0,
    displayMetricsCalls: 0,
    displayMetrics: { width: 1080, height: 2400 },
    readOrder: [],
    currentPage: "com.demo/.MainActivity",
    pageSequence: [],
    pageIdx: 0,
    trees: [
      '[1080x2400 rotation=0]\n- RecyclerView [0,100][1080,2200]\n  - TextView text="Welcome" clickable [40,120][400,220]',
    ],
    treeIdx: 0,
    findResults: ['[1080x2400 rotation=0]\n- TextView text="Target" clickable [40,400][300,500]'],
    findIdx: 0,
    shotShade: 90,
    keyboardVisible: false,
    pendingCrashes: [],
    pendingAnrs: [],
    pendingWatchdogs: [],
    pendingEvents: [],
    pendingBufferedEvents: [],
    deviceNowOffsetMs: 0,
    inputDetail: "set",
    treeDelayMs: 0,
    failNextTree: false,
    failNextShot: false,
    failNextWaitTransient: false,
    hangNextClick: false,
  };

  const mock: DeviceProvider = {
    platform: "android",
    capabilities: () => ({
      platform: "android",
      supportedKeys: ["home", "enter", "backspace", "paste", "back", "recents", "notifications"],
      supportsAppEntry: true,
      supportsInputAppend: true,
      supportsElementRef: false,
    }),
    async prepare(requested?: string | null): Promise<PrepareResult> {
      return {
        connection: { serial: requested ?? "MOCK-01", token: "tok-1" },
        warnings: [],
      };
    },
    async deviceEpochMs(): Promise<number> {
      return Date.now() + state.deviceNowOffsetMs;
    },
    async displayMetrics(): Promise<{ width: number; height: number } | null> {
      state.displayMetricsCalls += 1;
      return state.displayMetrics;
    },
    async page(): Promise<string | null> {
      state.pageCalls += 1;
      state.readOrder.push("page");
      if (state.pageSequence.length > 0) {
        const idx = Math.min(state.pageIdx, state.pageSequence.length - 1);
        if (state.pageIdx < state.pageSequence.length - 1) {
          state.pageIdx += 1;
        }
        state.currentPage = state.pageSequence[idx]!;
      }
      return state.currentPage;
    },
    async tree(): Promise<string> {
      state.treeCalls += 1;
      state.readOrder.push("tree");
      if (state.treeDelayMs > 0) {
        await new Promise((r) => setTimeout(r, state.treeDelayMs));
      }
      if (state.failNextTree) {
        state.failNextTree = false;
        throw DeviceError.command("mock tree failure");
      }
      const idx = Math.min(state.treeIdx, state.trees.length - 1);
      if (state.trees.length > 1 && state.treeIdx < state.trees.length - 1) {
        state.treeIdx += 1;
      }
      return state.trees[idx]!;
    },
    async shot() {
      if (state.failNextShot) {
        state.failNextShot = false;
        throw DeviceError.command("mock shot failure");
      }
      const bytes = await makePngBytes(state.shotShade);
      return {
        bytes,
        meta: { width: 1080, height: 2400, format: "png" },
      };
    },
    async apps(): Promise<AppInfo[]> {
      return [
        { appId: "com.demo", name: "DemoApp" },
        { appId: "com.other", name: "OtherApp", entries: ["com.other/.A", "com.other/.B"] },
      ];
    },
    async launch(_c: Connection, pkg: string, entry?: string): Promise<string> {
      state.launches.push({ pkg, entry });
      state.currentPage = `${pkg}/.EntryActivity`;
      return state.currentPage;
    },
    async stop(): Promise<void> {},
    async openUrl(_c: Connection, url: string): Promise<string> {
      const trimmed = url.trim();
      state.openUrls.push(trimmed);
      return trimmed;
    },
    async setClipboard(_c: Connection, text: string): Promise<string> {
      state.pasteCalls.push(text);
      return `clipboard set (${text.length} chars)`;
    },
    async pressKey(_c: Connection, key: string, count?: number): Promise<string> {
      state.pressKeyCalls.push(count !== undefined ? { key, count } : { key });
      return count && count > 1 ? `key ${key} x${count}` : `key ${key}`;
    },
    async waitTransient(
      _c: Connection,
      body: { text: string; match_mode: string; timeout_ms: number },
    ): Promise<TransientWaitResult> {
      state.waitTransientCalls.push(body);
      if (state.failNextWaitTransient) {
        state.failNextWaitTransient = false;
        throw DeviceError.command("mock waitTransient failure");
      }
      const idx = Math.min(state.waitTransientIdx, state.waitTransientResults.length - 1);
      if (state.waitTransientResults.length > 1 && state.waitTransientIdx < state.waitTransientResults.length - 1) {
        state.waitTransientIdx += 1;
      }
      return state.waitTransientResults[idx]!;
    },
    async perform(_c: Connection, op: DeviceOp, body: Record<string, unknown>): Promise<string> {
      state.performs.push({ op, body });
      if ((op === "click_element" || op === "click_screen") && state.hangNextClick) {
        state.hangNextClick = false;
        await new Promise<void>((resolve) => setTimeout(resolve, 4000).unref());
      }
      if (op === "find_elements") {
        const idx = Math.min(state.findIdx, state.findResults.length - 1);
        if (state.findResults.length > 1 && state.findIdx < state.findResults.length - 1) {
          state.findIdx += 1;
        }
        const res = state.findResults[idx]!;
        if (res.startsWith("__ERR__:")) {
          throw DeviceError.command(res.slice("__ERR__:".length));
        }
        return res;
      }
      if (op === "type_text") {
        return JSON.stringify({ ok: true, detail: state.inputDetail });
      }
      return JSON.stringify({ ok: true, detail: "ok" });
    },
    async pollCrashes() {
      const reports = state.pendingCrashes.splice(0, state.pendingCrashes.length);
      return {
        reports,
        maxEpochMs: reports.length > 0 ? reports[reports.length - 1]!.timestampMs : null,
      };
    },
    async pollSystemEvents(
      _c: Connection,
      _sinceMs: number,
      _tracked: ReadonlySet<string>,
      baselinePage: string | null,
      envBaseline: EnvBaseline,
    ) {
      state.pollSystemCalls.push({ baselinePage });
      const events = state.pendingEvents.splice(0, state.pendingEvents.length);
      const anrs = state.pendingAnrs.splice(0, state.pendingAnrs.length);
      const watchdogs = state.pendingWatchdogs.splice(0, state.pendingWatchdogs.length);
      return {
        events,
        anrs,
        watchdogs,
        maxEpochMs: events.length > 0 ? events[events.length - 1]!.epochMs : null,
        updatedEnv: envBaseline,
        discoveredPackages: [],
      };
    },
    drainBufferedEvents(_c: Connection, toDeviceEpochMs: (hostEpochMs: number) => number) {
      const items = state.pendingBufferedEvents.splice(0, state.pendingBufferedEvents.length);
      return items.map((item) =>
        simpleTimelineEvent(toDeviceEpochMs(item.hostEpochMs), "user_interaction", item.detail),
      );
    },
    async uiSignals(): Promise<UiSignals> {
      return {
        nowEpochMs: Date.now() + state.deviceNowOffsetMs,
        keyboardVisible: state.keyboardVisible,
        events: [],
      };
    },
  };

  state.provider = mock;
  return state;
}

function textOf(res: { content?: unknown }): string {
  const blocks = (res.content ?? []) as Array<{ type: string; text?: string }>;
  return blocks
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("\n");
}

function extractPreflightPaths(res: { content?: unknown }) {
  const txt = textOf(res);
  const runDir = txt.match(/^Run directory: (.+)$/m)?.[1]?.trim() ?? "";
  const traceFile = txt.match(/^Trace log: (.+)$/m)?.[1]?.trim() ?? "";
  const shotsDir = txt.match(/^Screenshots directory: (.+)$/m)?.[1]?.trim() ?? "";
  const treesDir = txt.match(/^UI trees directory: (.+)$/m)?.[1]?.trim() ?? "";
  const logsDir = txt.match(/^Logs directory: (.+)$/m)?.[1]?.trim() ?? "";
  return { runDir, traceFile, shotsDir, treesDir, logsDir };
}

function createMockJev(visionCalls: string[]) {
  return {
    config: {
      provider: "typesafe",
      apiKey: "mock-secret-key",
      baseUrl: "https://api.typesafe.ai",
      model: "jev-latest",
      timeoutMs: 30_000,
      longContext: true,
    },
    async locate(
      req: {
        shot: { ref: string; width: number; height: number; bytes: Uint8Array };
        targets: Record<string, { target: string; minPresenceProbability?: number }>;
      },
      _signal?: AbortSignal,
    ) {
      const keys = Object.keys(req.targets);
      visionCalls.push(`locate:${keys.length}:${req.shot.ref}`);
      const width = req.shot.width;
      const height = req.shot.height;
      const out: Record<string, unknown> = {};
      for (const [k, spec] of Object.entries(req.targets)) {
        if (spec.target === "MISSING") {
          out[k] = {
            ok: true,
            kind: "locate",
            present: false,
            presenceProbability: 0.12,
            expectedWidth: width,
            expectedHeight: height,
            description: spec.target,
          };
          continue;
        }
        if (spec.target === "REFUSED") {
          out[k] = {
            ok: false,
            kind: "locate",
            refused: true,
            error: "Question refused by upstream.",
          };
          continue;
        }
        out[k] = {
          ok: true,
          kind: "locate",
          present: true,
          presenceProbability: 0.96,
          confidence: 0.92,
          box: {
            left: Math.round(0.4 * width),
            top: Math.round(0.4 * height),
            right: Math.round(0.6 * width),
            bottom: Math.round(0.6 * height),
          },
          center: { x: Math.round(0.5 * width), y: Math.round(0.5 * height) },
          expectedWidth: width,
          expectedHeight: height,
          description: spec.target,
        };
      }
      return out;
    },
  } as unknown as JevService;
}

function createValidMapWorkspace(tmp: string): void {
  const proj = path.join(tmp, "projects/demo-android");
  fs.mkdirSync(path.join(proj, "pages"), { recursive: true });
  fs.mkdirSync(path.join(proj, "screenshots"), { recursive: true });
  fs.writeFileSync(path.join(proj, "screenshots/home.png"), "png");
  fs.writeFileSync(
    path.join(proj, "index.md"),
    "---\nname: Demo\napp_id: com.demo\n---\n# Demo\n- [[pages/主页]]\n",
  );
  fs.writeFileSync(
    path.join(proj, "pages/主页.md"),
    "---\nupdated_at: 2026-11-30\nsource_run: runs/2026-11-30-a3f27c91bd\n---\n# 主页\n## 参考截图\n![[screenshots/home.png]]\n## UI 示意\n<div>home</div>\n## 页面功能\n- f\n## 页面跳转\n- 无\n",
  );
}

describe("TeaKernel & isolated persistent REPL runtime", () => {
  it("persists bindings across calls, allows const redeclaration, isolates secrets, and retains progress on errors", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-persist-"));
    const prevSecret = process.env.JEV_API_KEY;
    process.env.JEV_API_KEY = "super-secret-value-should-not-leak";
    const harness = createMockHarness();
    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      // Offline before preflight: map + capabilities work
      createValidMapWorkspace(tmp);
      const r0 = await tools.get("tea_run_code")!({
        description: "Set offline var and check capabilities",
        code: `
          const cachedTag: string = "offline-preserved";
          const caps = await tea.getCapabilities();
          inspect(caps.activeSession);
        `,
      });
      expect(r0.isError).toBe(false);
      expect("structuredContent" in r0).toBe(false);
      expect(textOf(r0)).toMatch(/^status: ok \(\d+\.\ds\)\n\ntimeline:/);
      expect(textOf(r0)).toContain("inspect               false");
      // getCapabilities is excluded from timeline
      expect(textOf(r0)).not.toContain("getCapabilities");

      // Calling tea_get_api_reference before preflight requires `platform`, and succeeds when provided
      const refMissingOffline = await tools.get("tea_get_api_reference")!({});
      expect(refMissingOffline.isError).toBe(true);
      expect(textOf(refMissingOffline)).toContain("[invalid_argument]");
      const refBeforePre = await tools.get("tea_get_api_reference")!({ platform: "android" });
      expect(refBeforePre.isError).not.toBe(true);
      expect("structuredContent" in refBeforePre).toBe(false);
      expect(textOf(refBeforePre)).toContain("# TEA Runtime API Reference");
      expect(textOf(refBeforePre)).toContain("tea.fastFindByImage");

      // preflight with no unclosed prior session keeps offline REPL vars and stays compact (does NOT embed full API manual)
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Test persistence",
        workspace_root: tmp,
      });
      expect(pre.isError).not.toBe(true);
      expect("structuredContent" in pre).toBe(false);
      const pre1Paths = extractPreflightPaths(pre);
      expect(pre1Paths.traceFile).toMatch(/^runs\/.*\/trace\.jsonl$/);
      expect(pre1Paths.shotsDir).toMatch(/^runs\/.*\/shots$/);
      expect(pre1Paths.treesDir).toMatch(/^runs\/.*\/trees$/);
      const pre1TraceRel = pre1Paths.traceFile;
      const preText = textOf(pre);
      expect(preText).not.toContain("# TEA Runtime API Reference");
      expect(preText).not.toContain("Replaced unclosed prior session");
      expect(preText).not.toContain("/tmp");

      // Inside active session, tea_get_api_reference also works and logs trace
      const refActive = await tools.get("tea_get_api_reference")!({});
      expect(refActive.isError).not.toBe(true);
      expect(textOf(refActive)).toContain("tea.uiTree");

      const r1 = await tools.get("tea_run_code")!({
        description: "Reuse offline var and capture tree",
        code: `
          const { page, tree, savedPath } = await tea.uiTree();
          const hasTag = cachedTag === "offline-preserved";
          function fmt(s: string): string { return s.toUpperCase(); }
          inspect({ hasTag, page, hasSavedPath: Boolean(savedPath), len: fmt("ok").length });
        `,
      });
      expect(r1.isError).toBe(false);
      expect(textOf(r1)).toContain("hasTag: true");
      expect(textOf(r1)).toContain("hasSavedPath: true");
      expect(textOf(r1)).toContain("0001-uitree.txt");

      // Re-declare `const` + partial survival on error + sandbox isolation
      const r2 = await tools.get("tea_run_code")!({
        description: "Test partial persistence before error and sandbox env",
        code: `
          const page = "redeclared-page";
          const envIsolated = typeof process === "undefined" && typeof require === "undefined";
          inspect("before-throw", envIsolated);
          throw new Error("mid-script-failure");
        `,
      });
      expect(r2.isError).toBe(true);
      const r2Text = textOf(r2);
      expect(r2Text).toContain("mid-script-failure");
      expect(r2Text).toContain("before-throw true");

      const r3 = await tools.get("tea_run_code")!({
        description: "Verify bindings assigned before throw survived and eval is blocked",
        code: `
          let evalBlocked = false;
          try { eval("1+1"); } catch (e) { evalBlocked = true; }
          inspect({ page, envIsolated, evalBlocked, formatted: fmt("hi") });
        `,
      });
      expect(r3.isError).toBe(false);
      const r3Out = textOf(r3);
      expect(r3Out).toContain("page: 'redeclared-page'");
      expect(r3Out).toContain("envIsolated: true");
      expect(r3Out).toContain("evalBlocked: true");
      expect(r3Out).toContain("formatted: 'HI'");

      // Replacing an unclosed session resets REPL, emits reminder, and preserves prior run trace with session_end(replaced)
      const pre2 = await tools.get("preflight")!({
        platform: "android",
        goal: "Replace session",
        workspace_root: tmp,
      });
      expect(pre2.isError).not.toBe(true);
      const pre2Text = textOf(pre2);
      expect(pre2Text.match(/Replaced unclosed prior session/g) ?? []).toHaveLength(1);
      expect(pre2Text).toContain("<system-reminder>");
      expect(pre2Text.indexOf("Replaced unclosed prior session")).toBeGreaterThan(
        pre2Text.indexOf("<system-reminder>"),
      );
      expect(pre2Text).not.toContain("cleaned its tmp/");
      const priorTraceEntries = fs
        .readFileSync(path.join(tmp, pre1TraceRel), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(priorTraceEntries[0]?.type).toBe("session_start");
      const replacedEnd = priorTraceEntries.at(-1) as Record<string, unknown>;
      expect(replacedEnd).toMatchObject({ type: "session_end", reason: "replaced" });
      expect(replacedEnd.timeline_events).toBeUndefined();
      expect(replacedEnd.crashes).toBeUndefined();
      expect(replacedEnd.anrs).toBeUndefined();

      const r4 = await tools.get("tea_run_code")!({
        description: "Confirm prior bindings cleared on session replacement",
        code: `inspect(typeof page);`,
      });
      expect(r4.isError).toBe(false);
      expect(textOf(r4)).toContain("inspect               undefined");

      // Reject import / top-level return / enum
      const badEnum = await tools.get("tea_run_code")!({
        description: "Reject enum",
        code: `enum Color { Red }`,
      });
      expect(badEnum.isError).toBe(true);
      expect((badEnum.content[0] as { text: string }).text).toContain("enum");

      const badRet = await tools.get("tea_run_code")!({
        description: "Reject top level return",
        code: `if (true) return;`,
      });
      expect(badRet.isError).toBe(true);
      expect((badRet.content[0] as { text: string }).text).toContain("top-level return");
    } finally {
      await server.dispose();
      if (prevSecret === undefined) delete process.env.JEV_API_KEY;
      else process.env.JEV_API_KEY = prevSecret;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("handles screenshot inspect without duplicate base64, timeout SIGKILL, decoupled landing teardown, reminders, and single-dispatch actions", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-kernel-"));
    const visionCalls: string[] = [];
    const harness = createMockHarness();
    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
      jevService: createMockJev(visionCalls),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const preMain = await tools.get("preflight")!({
        platform: "android",
        goal: "Full kernel checks",
        workspace_root: tmp,
      });
      const mainPaths = extractPreflightPaths(preMain);
      const mainRunRel = mainPaths.runDir;
      const mainShotsDir = path.join(tmp, mainPaths.shotsDir);
      const mainTreesDir = path.join(tmp, mainPaths.treesDir);
      const mainTraceFile = path.join(tmp, mainPaths.traceFile);

      // Option A: pure uiTree leaves shots/ empty and saves tree to trees/; every tea.screenshot() auto-saves to shots/
      const treesOnly = await tools.get("tea_run_code")!({
        description: "Verify observation uiTree creates tree file and no shots",
        code: `const snapOnly = await tea.uiTree(); inspect(Boolean(snapOnly.page), snapOnly.savedPath);`,
      });
      expect(treesOnly.isError).toBe(false);
      expect(fs.readdirSync(mainShotsDir)).toHaveLength(0);
      expect(fs.readdirSync(mainTreesDir)).toHaveLength(1);
      const savedTreeAbs = path.join(mainTreesDir, "0001-uitree.txt");
      expect(fs.readFileSync(savedTreeAbs, "utf8")).toBe(harness.trees[0]);
      expect(textOf(treesOnly)).toContain(`${mainRunRel}/trees/0001-uitree.txt (3 lines)`);
      expect(textOf(treesOnly)).not.toContain("delayed");

      // 1. Direct AND nested inspect(shot) attach interleaved pixels with per-run dedupe & full runs/ paths;
      //    consecutive uiTree calls auto-delay >= 500ms, label uiTree throttle in timeline, and emit reminder!
      const shotRes = await tools.get("tea_run_code")!({
        description: "Take screenshots and test direct + nested inspect + dedupe + uiTree auto-delay",
        code: `
          const t1 = await tea.uiTree();
          const t2 = await tea.uiTree();
          const saved = await tea.screenshot();
          const live = await tea.screenshot();
          inspect("direct", live, live);
          inspect("nested", { nestedShot: saved, arr: [saved, live] }, t1.page === t2.page);
        `,
      });
      expect(shotRes.isError).toBe(false);
      expect("structuredContent" in shotRes).toBe(false);
      expect(fs.readdirSync(mainShotsDir)).toHaveLength(2);
      expect(fs.readdirSync(mainTreesDir)).toHaveLength(3);
      // Both `live` (image 1) and `saved` (image 2) attached once each, interleaved at their inspect lines,
      // followed by the trailing <system-reminder> text block for uiTree throttling!
      const imageBlocks1 = shotRes.content.filter((c) => c.type === "image");
      expect(imageBlocks1).toHaveLength(2);
      expect(shotRes.content.map((c) => c.type)).toEqual(["text", "image", "text", "image", "text"]);
      const shotText1 = textOf(shotRes);
      expect(shotText1).toContain(`[image 1: ${mainRunRel}/shots/0002-screenshot.png]`);
      expect(shotText1).toContain(`[image 2: ${mainRunRel}/shots/0001-screenshot.png]`);
      expect(shotText1).toContain(`${mainRunRel}/trees/0003-uitree.txt`);
      expect(shotText1).toMatch(/delayed \d+\.\ds by uiTree throttle/);
      expect(shotText1).toContain("<system-reminder>");
      expect(shotText1).toContain("minimum interval 500ms");
      expect(shotText1).toMatch(
        new RegExp(`screenshot\\s+${mainRunRel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/shots/0001-screenshot\\.png \\(1080x2400\\)  \\d+\\.\\ds`),
      );
      expect(shotText1).not.toContain("attached_images:");
      expect(shotText1).not.toContain("inspected:");
      expect(shotText1).not.toContain("iVBOR"); // no raw base64 in text block
      // treesOnly polled once + four observation calls in shotRes polled device events only ONCE at finalizeRun
      expect(harness.pollSystemCalls).toHaveLength(2);

      // 1b. Cross-turn inspect(saved) reloads Turn-1 screenshot from Session.issuedShots on disk!
      //     CUA WeakMap identity: real handle is frozen & hides __teaImageId; forged plain objects are printed as plain JS objects (0 images);
      //     deleted-on-disk real handles degrade gracefully to [image unavailable: ...] without throwing!
      const crossTurnInspect = await tools.get("tea_run_code")!({
        description: "Inspect Turn-1 handle across turns plus forged plain object ignored",
        code: `
          const ephemeralForDelete = await tea.screenshot();
          inspect(
            saved,
            { __teaImageId: "forged-handle-xyz" },
            { ...saved },
            Object.isFrozen(saved),
            "__teaImageId" in saved,
          );
        `,
      });
      expect(crossTurnInspect.isError).toBe(false);
      expect(crossTurnInspect.content.filter((c) => c.type === "image")).toHaveLength(1);
      const crossText = textOf(crossTurnInspect);
      expect(crossText).toContain(`[image 1: ${mainRunRel}/shots/0001-screenshot.png]`);
      expect(crossText).toContain("{ __teaImageId: 'forged-handle-xyz' }");
      expect(crossText).toContain("true false");

      // Delete the third shot on disk and inspect it -> graceful [image unavailable: ...] without crashing
      const thirdShotPath = path.join(mainShotsDir, "0003-screenshot.png");
      expect(fs.existsSync(thirdShotPath)).toBe(true);
      fs.unlinkSync(thirdShotPath);
      const deletedShotInspect = await tools.get("tea_run_code")!({
        description: "Inspect shot whose disk file was removed",
        code: `inspect(ephemeralForDelete);`,
      });
      expect(deletedShotInspect.isError).toBe(false);
      expect(deletedShotInspect.content.filter((c) => c.type === "image")).toHaveLength(0);
      expect(textOf(deletedShotInspect)).toContain(`[image unavailable: ${mainRunRel}/shots/0003-screenshot.png`);

      // 2. click (selector + coordinate tuple + coordinate object + locate result), cross-turn fastFindByImage, anti-forgery, typeText + unified timeline
      const pollsBeforeAct = harness.pollSystemCalls.length;
      const actRes = await tools.get("tea_run_code")!({
        description: "Click selector/coords/locate and run cross-turn fastFindByImage",
        code: `
          const cRes = await tea.click({ matchText: "Welcome" });
          const coordRes = await tea.click([200, 500], { description: "Join button" });
          const coordObjRes = await tea.click({ x: 50, y: 50, unit: "percent", longPress: true });
          const afterShot = await tea.screenshot();
          const quickBtn = await tea.fastFindByImage(saved, "the Send button");
          const batchRes = await tea.fastFindByImage({
            shot: afterShot,
            targets: {
              sendBtn: "the Send button",
              missingBtn: "MISSING",
              refusedBtn: "REFUSED",
            },
          });
          const vRes = await tea.click(batchRes.sendBtn);
          const vHoldRes = await tea.click(quickBtn, { longPress: true });
          let missingClickCode = "";
          try {
            await tea.click(batchRes.missingBtn);
          } catch (e) {
            missingClickCode = (e as { code?: string }).code ?? "";
          }
          let refusedClickCode = "";
          try {
            await tea.click(batchRes.refusedBtn);
          } catch (e) {
            refusedClickCode = (e as { code?: string }).code ?? "";
          }
          let forgedCode = "";
          try {
            await tea.fastFindByImage(
              { __teaImageId: "forged-id", savedPath: "/etc/passwd", width: 100, height: 100, format: "png", page: null },
              "Send button",
            );
          } catch (e) {
            forgedCode = (e as { code?: string }).code ?? "";
          }
          const iRes = await tea.typeText("hello");
          const iClearRes = await tea.typeText("");
          const iAppendRes = await tea.typeText(" world", { append: true });
          const iObjRes = await tea.typeText({ text: "obj", append: false });
          inspect({
            cDispatched: cRes.dispatched,
            coordDispatched: coordRes.dispatched,
            coordObjDispatched: coordObjRes.dispatched,
            vDispatched: vRes.dispatched,
            vHoldDispatched: vHoldRes.dispatched,
            quickCenter: quickBtn.center,
            missingClickCode,
            refusedClickCode,
            forgedCode,
            inputDispatched: iRes.dispatched && iClearRes.dispatched && iAppendRes.dispatched && iObjRes.dispatched,
            hasExtraFields: "inputMethod" in iRes || "executionPath" in iRes,
            hasLegacyInputText: "inputText" in tea,
            hasReadTimeline: "readTimeline" in tea,
          });
        `,
      });
      expect(actRes.isError).toBe(false);
      const actText = textOf(actRes);
      expect(actText).toContain("cDispatched: true");
      expect(actText).toContain("coordDispatched: true");
      expect(actText).toContain("coordObjDispatched: true");
      expect(actText).toContain("vDispatched: true");
      expect(actText).toContain("vHoldDispatched: true");
      expect(actText).toContain("missingClickCode: 'vision_target_not_found'");
      expect(actText).toContain("refusedClickCode: 'vision_target_not_found'");
      expect(actText).toContain("forgedCode: 'invalid_argument'");
      expect(actText).toContain("inputDispatched: true");
      expect(actText).toContain("hasExtraFields: false");
      expect(actText).toContain("hasLegacyInputText: false");
      expect(actText).toContain("hasReadTimeline: false");
      const typeTextCalls = harness.performs.filter((p) => p.op === "type_text");
      expect(typeTextCalls.map((p) => p.body)).toEqual([
        { text: "hello", append: false },
        { text: "", append: false },
        { text: " world", append: true },
        { text: "obj", append: false },
      ]);

      const clickScreenCalls = harness.performs.filter((p) => p.op === "click_screen");
      expect(clickScreenCalls.length).toBeGreaterThanOrEqual(4);
      expect(clickScreenCalls[0]?.body).toMatchObject({
        x: 200,
        y: 500,
        description: "Join button",
        expected_width: 1080,
        expected_height: 2400,
      });
      expect(clickScreenCalls[1]?.body).toMatchObject({
        x: 50,
        y: 50,
        unit: "percent",
        duration_ms: 700,
        expected_width: 1080,
        expected_height: 2400,
      });
      expect(clickScreenCalls[2]?.body).toMatchObject({
        x: 540,
        y: 1200,
        description: "the Send button",
        expected_width: 1080,
        expected_height: 2400,
      });
      expect(clickScreenCalls[3]?.body).toMatchObject({
        x: 540,
        y: 1200,
        duration_ms: 700,
        description: "the Send button",
        expected_width: 1080,
        expected_height: 2400,
      });
      // finalizeRun polls once; unified timeline includes action ok/duration & fastFindByImage summaries
      expect(harness.pollSystemCalls.length - pollsBeforeAct).toBe(1);
      expect(actText).toMatch(/>>> click\(text="Welcome"\)\s+ok \d+\.\ds/);
      expect(actText).toMatch(/>>> click\(200,500\)\s+ok \d+\.\ds/);
      expect(actText).toMatch(/>>> longPress\(50,50%\)\s+ok \d+\.\ds/);
      expect(actText).toMatch(/fastFindByImage\s+present \(540,1200\)  \d+\.\ds/);
      expect(actText).toMatch(/fastFindByImage\s+sendBtn=\(540,1200\), missingBtn=absent, refusedBtn=refused  \d+\.\ds/);

      // 2b. Multi-tree read during page change preserves baselinePage -> page_changed appears in run timeline
      harness.currentPage = "com.demo/.LoginActivity";
      const navRes = await tools.get("tea_run_code")!({
        description: "Observe multi-tree across navigation without dropping page_changed",
        code: `
          const tA = await tea.uiTree();
          const tB = await tea.uiTree();
          inspect(tA.page, tB.page);
        `,
      });
      expect(navRes.isError).toBe(false);
      const navText = textOf(navRes);
      expect(navText).toContain("page_changed");
      expect(navText).toContain(".MainActivity -> .LoginActivity");

      // 3. Unified tea.swipe: fullscreen directional (x=60%, adaptive duration), within rect, within selector, explicit drag, legacy arg rejection
      harness.performs.length = 0;
      harness.findResults = ['[1080x2400 rotation=0]\n- RecyclerView id="carousel" [0,300][1080,620]'];
      harness.findIdx = 0;
      const swipeTestRes = await tools.get("tea_run_code")!({
        description: "Test unified tea.swipe modes and adaptive duration",
        code: `
          await tea.swipe({ direction: "up" }); // 1080x2400 -> x=648, y1=1800, y2=600, dist=1200 -> 900ms
          await tea.swipe({ direction: "left", within: { matchId: "carousel" }, distance: 70 }); // y=460, x1=918, x2=162, dist=756 -> 800ms
          await tea.swipe({ direction: "down", within: { left: 10, top: 20, right: 90, bottom: 50, unit: "percent" }, distance: 50 }); // box [108,480][972,1200], x=626, span=360, cy=840 -> y1=660, y2=1020 -> 550ms
          await tea.swipe({ from: [100, 500], to: [100, 300] }); // dist=200 -> 350ms
          await tea.swipe({ from: [50, 80], to: [50, 20], unit: "percent", durationMs: 1200 }); // 540,1920 -> 540,480
          let legacyCode = "";
          try {
            await tea.swipe({ direction: "up", distancePct: 0.5 } as unknown as { direction: "up" });
          } catch (e) {
            legacyCode = (e as { code?: string }).code ?? "";
          }
          inspect({ legacyCode });
        `,
      });
      expect(swipeTestRes.isError).toBe(false);
      expect(textOf(swipeTestRes)).toContain("legacyCode: 'invalid_argument'");
      const swipeCalls = harness.performs.filter((p) => p.op === "swipe");
      expect(swipeCalls).toHaveLength(5);
      expect(swipeCalls[0]?.body).toEqual({ x1: 648, y1: 1800, x2: 648, y2: 600, duration: 900 });
      expect(swipeCalls[1]?.body).toEqual({ x1: 918, y1: 460, x2: 162, y2: 460, duration: 800 });
      expect(swipeCalls[2]?.body).toEqual({ x1: 626, y1: 660, x2: 626, y2: 1020, duration: 550 });
      expect(swipeCalls[3]?.body).toEqual({ x1: 100, y1: 500, x2: 100, y2: 300, duration: 350 });
      expect(swipeCalls[4]?.body).toEqual({ x1: 540, y1: 1920, x2: 540, y2: 480, duration: 1200 });

      // 3b. Objective multi-window headers parse without overlay or throttle reminder when unthrottled
      server.sessions.getActive()!.lastUiTreeFinishedAtMs = Date.now() - 1000;
      harness.trees = [
        '[1080x2400 rotation=0]\n[window type=app layer=7 bounds=[120,1400][960,2100] focused]\n- FrameLayout [120,1400][960,2100]\n  - TextView text="Share" clickable [160,1500][400,1600]\n[window type=app layer=1 bounds=[0,0][1080,2400]]\n- FrameLayout [0,0][1080,2400]\n  - TextView text="Behind" [0,0][200,100]',
      ];
      harness.treeIdx = 0;
      const multiWinRes = await tools.get("tea_run_code")!({
        description: "Observe objective window headers without overlay reminder",
        code: `const snap = await tea.uiTree(); inspect(parseTree(snap).windows.length);`,
      });
      expect(multiWinRes.isError).toBe(false);
      const multiWinText = textOf(multiWinRes);
      expect(multiWinText).toContain("inspect               2");
      expect(multiWinText).not.toContain("<system-reminder>");
      expect(multiWinText).not.toContain("partial overlay window");

      // Restore normal tree
      harness.trees = [
        '[1080x2400 rotation=0]\n- RecyclerView [0,100][1080,2200]\n  - TextView text="Welcome" clickable [40,120][400,220]',
      ];
      harness.treeIdx = 0;

      // 4. Console output surfaces identically to inspect; <system-reminder> only fires for Crash/ANR/REPL cleared (NO keyboard reminder)
      harness.keyboardVisible = true;
      harness.pendingCrashes.push({
        timestampMs: Date.now(),
        app: "com.demo",
        pid: 999,
        summary: "NullPointerException",
        stack: ["at com.demo.Foo.bar(Foo.java:10)"],
        preCrashLogs: [],
      });

      const remRes = await tools.get("tea_run_code")!({
        description: "Trigger crash reminder via device click and surface console output",
        code: `
          const stableVar = "still-alive";
          const res = await tea.click({ matchText: "Welcome" });
          console.log("debug value only", res.dispatched);
          console.warn("careful now");
          console.error("err detail");
        `,
      });
      expect(remRes.isError).toBe(false);
      const remText = textOf(remRes);
      expect(remText).toContain("inspect               debug value only true");
      expect(remText).toContain("inspect               careful now");
      expect(remText).toContain("inspect               err detail");
      expect(remText).not.toContain("[warn]");
      expect(remText).not.toContain("[error]");
      expect(remText).toContain("<system-reminder>");
      expect(remText).toContain("Crash detected");
      expect(remText).not.toContain("On-screen keyboard is currently visible");
      expect(remText).not.toContain("console.*");
      expect(remText).not.toContain("ui_unsettled");

      // Restore calm harness
      harness.keyboardVisible = false;

      // 5. Hard timeout kills worker, preserves prior streamed inspect output + image, and clears REPL state
      const timeoutRes = await tools.get("tea_run_code")!({
        description: "Trigger execution timeout after streamed inspect",
        timeout_ms: 250,
        code: `
          inspect("before-timeout-clue", saved);
          await new Promise<void>((r) => setTimeout(r, 2000));
          inspect("never");
        `,
      });
      expect(timeoutRes.isError).toBe(true);
      const toText = textOf(timeoutRes);
      expect(toText).toMatch(/^status: error \(\d+\.\ds\)\nerror: \[timeout\]/);
      expect(toText).toContain("timed out");
      expect(toText).toContain("before-timeout-clue");
      expect(toText).toContain(`[image 1: ${mainRunRel}/shots/0001-screenshot.png]`);
      expect(timeoutRes.content.filter((c) => c.type === "image")).toHaveLength(1);
      expect(toText).toContain("cleared");

      const postTimeout = await tools.get("tea_run_code")!({
        description: "Verify variable cleared after timeout",
        code: `inspect(typeof stableVar);`,
      });
      expect(postTimeout.isError).toBe(false);
      expect(textOf(postTimeout)).toContain("inspect               undefined");

      // 6. Exercise tool/transpile/wait/map trace events and verify decoupled landing closes session cleanly
      // without invoking check_notes.py (even when result.md is not written yet), retains trace/shots/logs, and resets REPL
      createValidMapWorkspace(tmp);
      const mainRunAbs = path.join(tmp, mainRunRel);
      const mainRunId = path.posix.basename(mainRunRel);
      const preMainText = textOf(preMain);
      expect(preMainText).toContain(`run_id: ${mainRunId}`);
      expect(preMainText).toMatch(/started_at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\r?\n|$)/);

      const refMid = await tools.get("tea_get_api_reference")!({});
      expect(refMid.isError).not.toBe(true);

      const resetMid = await tools.get("tea_reset")!({});
      expect(resetMid.isError).not.toBe(true);

      const transpileErr = await tools.get("tea_run_code")!({
        description: "Trigger transpile error for trace verification",
        code: `import x from "y";`,
      });
      expect(transpileErr.isError).toBe(true);

      harness.findResults = ['[1080x2400 rotation=0]\n- TextView text="Welcome" clickable [40,400][300,500]'];
      harness.findIdx = 0;

      const fullTraceBatch = await tools.get("tea_run_code")!({
        description: "Exercise remaining action, observe, vision, and map methods",
        code: `
          const beforeLanding = "cleared-on-landing";
          await tea.getCapabilities();
          await tea.listApps({ query: "Demo" });
          await tea.findElements({ matchText: "Welcome" });
          await tea.setClipboard("trace clip");
          await tea.swipe({ direction: "up" });
          await tea.swipe({ from: [100, 800], to: [100, 300] });
          await tea.pressKey("enter");
          const traceShot = await tea.screenshot();
          await tea.fastFindByImage(traceShot, "Search icon");
          await new Promise<void>((r) => setTimeout(r, 10));
          await tea.map.overview({ workspaceRoot: ${JSON.stringify(tmp)} });
          await tea.map.inspect({ workspaceRoot: ${JSON.stringify(tmp)}, node: "pages/主页" });
          await tea.map.route({ workspaceRoot: ${JSON.stringify(tmp)}, from: "pages/主页", to: "pages/主页" });
          inspect("all-categories-done", beforeLanding);
        `,
      });
      expect(fullTraceBatch.isError).toBe(false);
      const fullTraceText = textOf(fullTraceBatch);
      // Excluded calls do not clutter timeline; device calls do
      expect(fullTraceText).not.toContain("getCapabilities");
      expect(fullTraceText).not.toContain("listApps");
      expect(fullTraceText).not.toContain("map.overview");
      expect(fullTraceText).not.toContain("map.inspect");
      expect(fullTraceText).not.toContain("map.route");
      expect(fullTraceText).toContain("findElements");
      expect(fullTraceText).toContain("1 matched");

      const okLand = await tools.get("landing")!({
        reason: "completed",
        note: "Session finished cleanly (masked 139****5678)",
      });
      expect(okLand.isError).not.toBe(true);
      expect("structuredContent" in okLand).toBe(false);
      expect(server.sessions.getActive()).toBeNull();
      const landText = textOf(okLand);
      expect(landText).toContain("status: closed");
      expect(landText).toContain(`run_id: ${mainRunId}`);
      expect(landText).toContain("device: MOCK-01");
      expect(landText).toMatch(/started_at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\r?\n|$)/);
      expect(landText).toMatch(/ended_at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\r?\n|$)/);
      expect(landText).toMatch(/duration_s: \d+(?:\.\d+)?/);
      expect(landText).toContain("goal: Full kernel checks");
      expect(landText).toContain(`run_dir: ${mainRunRel}`);
      expect(landText).toContain(`trace_file: ${mainRunRel}/trace.jsonl`);
      expect(landText).toContain(`shots_dir: ${mainRunRel}/shots`);
      expect(landText).toContain(`trees_dir: ${mainRunRel}/trees`);
      expect(landText).toContain(`logs_dir: ${mainRunRel}/logs`);
      expect(landText).toContain("<system-reminder>");
      expect(landText).toContain("TEA Skill");
      expect(landText).toContain(`${mainRunRel}/result.md is not present yet`);
      expect(landText).not.toContain("check_notes.py");

      // Verify run directory retention after landing (no tmp/ folder, trace.jsonl + shots/ + trees/ + logs/ preserved)
      const mainLogsDir = path.join(mainRunAbs, "logs");
      expect(fs.existsSync(path.join(mainRunAbs, "tmp"))).toBe(false);
      expect(fs.existsSync(mainTraceFile)).toBe(true);
      expect(fs.existsSync(mainShotsDir)).toBe(true);
      expect(fs.existsSync(mainTreesDir)).toBe(true);
      expect(fs.existsSync(mainLogsDir)).toBe(true);
      // Only explicit screenshot() calls produced shots (1 of 5 was unlinked in test):
      // shotRes(2) + crossTurnInspect(1, unlinked) + actRes(1) + fullTraceBatch(1) -> 4 files on disk
      expect(fs.readdirSync(mainShotsDir)).toHaveLength(4);

      const traceRows = fs
        .readFileSync(mainTraceFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(traceRows.map((r) => r.seq)).toEqual(traceRows.map((_, i) => i + 1));
      const traceTypes = new Set(traceRows.map((r) => r.type));
      for (const expectedType of [
        "session_start",
        "run_code_start",
        "action",
        "observe",
        "vision",
        "map",
        "event",
        "run_code_end",
        "tool",
        "session_end",
      ]) {
        expect(traceTypes.has(expectedType), `missing trace type ${expectedType}`).toBe(true);
      }
      expect(traceRows.some((r) => r.type === "event" && r.kind === "crash" && r.log === "logs/crash-0001.log")).toBe(true);
      expect(traceRows.some((r) => r.type === "tool" && r.op === "tea_get_api_reference")).toBe(true);
      expect(traceRows.some((r) => r.type === "tool" && r.op === "tea_reset")).toBe(true);
      const clearedRunEnd = traceRows.find(
        (r) => r.type === "run_code_end" && r.repl_state === "cleared",
      ) as Record<string, unknown> | undefined;
      expect(clearedRunEnd).toBeDefined();
      expect(
        traceRows.some(
          (r) =>
            Number(r.seq) > Number(clearedRunEnd!.seq) &&
            r.run_code_id === clearedRunEnd!.run_code_id,
        ),
      ).toBe(false);
      expect(traceRows.some((r) => r.type === "run_code_end" && typeof r.run_code_id === "number" && r.ok === false)).toBe(true);
      const sessionEndRow = traceRows.at(-1) as Record<string, unknown>;
      expect(sessionEndRow).toMatchObject({ type: "session_end", reason: "completed" });
      expect(sessionEndRow.timeline_events).toBeUndefined();
      expect(sessionEndRow.crashes).toBeUndefined();
      expect(sessionEndRow.anrs).toBeUndefined();

      const afterLanding = await tools.get("tea_run_code")!({
        description: "Confirm REPL cleared after landing",
        code: `inspect(typeof beforeLanding);`,
      });
      expect(afterLanding.isError).toBe(false);
      expect(textOf(afterLanding)).toContain("inspect               undefined");

      // tea_get_api_reference remains available after landing when platform is provided
      const refAfterLanding = await tools.get("tea_get_api_reference")!({ platform: "android" });
      expect(refAfterLanding.isError).not.toBe(true);
      expect(textOf(refAfterLanding)).toContain("# TEA Runtime API Reference");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("enforces v2.2 contracts: global parseTree/setTimeout, openUrl/paste/pressKey, and null page propagation", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-v22-"));
    const harness = createMockHarness();
    const visionCalls: string[] = [];
    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
      jevService: createMockJev(visionCalls),
    });
    const tools = createDirectToolHandlers(server);

    try {
      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify v2.2 DSH-aligned kernel contracts",
        workspace_root: tmp,
      });

      // 1. Capabilities expose fastFindByImage/swipe/openUrl/paste/pressKey and exclude removed legacy methods;
      //    global parseTree works synchronously and parent is non-enumerable
      const parseAndCaps = await tools.get("tea_run_code")!({
        description: "Verify capabilities and global parseTree inside tea_run_code",
        code: `
          const caps = await tea.getCapabilities();
          const raw = await tea.uiTree();
          const parsedFromResult = parseTree(raw);
          const parsedFromStr = parseTree(raw.tree);
          const welcome = parsedFromResult.find((n) => n.text === "Welcome");
          inspect({
            hasFastFindByImage: caps.methods.includes("fastFindByImage"),
            hasFast: caps.methods.includes("fast"),
            hasSwipeTo: caps.methods.includes("swipeTo"),
            hasScrollUntilVisible: caps.methods.includes("scrollUntilVisible"),
            hasOpenUrl: caps.methods.includes("openUrl"),
            hasSetClipboard: caps.methods.includes("setClipboard"),
            hasPaste: caps.methods.includes("paste"),
            hasPressKey: caps.methods.includes("pressKey"),
            hasBackgroundApp: caps.methods.includes("backgroundApp"),
            hasEraseText: caps.methods.includes("eraseText"),
            hasTeaParseTreeMethod: caps.methods.includes("parseTree"),
            teaParseTreeType: typeof (tea as unknown as { parseTree?: unknown }).parseTree,
            width: parsedFromResult.width,
            height: parsedFromResult.height,
            strRoots: parsedFromStr.roots.length,
            welcomeDepth: welcome?.depth,
            parentTag: welcome?.parent?.tag,
            clickable: welcome?.clickable,
            center: welcome?.bounds?.center,
          });
          inspect(parsedFromResult);
        `,
      });
      expect(parseAndCaps.isError).toBe(false);
      const parseCapsText = textOf(parseAndCaps);
      expect(parseCapsText).toContain("hasFastFindByImage: true");
      expect(parseCapsText).toContain("hasFast: false");
      expect(parseCapsText).toContain("hasSwipeTo: false");
      expect(parseCapsText).toContain("hasScrollUntilVisible: false");
      expect(parseCapsText).toContain("hasOpenUrl: true");
      expect(parseCapsText).toContain("hasSetClipboard: true");
      expect(parseCapsText).toContain("hasPaste: false");
      expect(parseCapsText).toContain("hasPressKey: true");
      expect(parseCapsText).toContain("hasBackgroundApp: false");
      expect(parseCapsText).toContain("hasEraseText: false");
      expect(parseCapsText).toContain("hasTeaParseTreeMethod: false");
      expect(parseCapsText).toContain("teaParseTreeType: 'undefined'");
      expect(parseCapsText).toContain("width: 1080");
      expect(parseCapsText).toContain("welcomeDepth: 1");
      expect(parseCapsText).toContain("parentTag: 'RecyclerView'");
      expect(parseCapsText).toContain("clickable: true");
      expect(parseCapsText).not.toContain("[Circular]");

      // 2. findElements and JS swipe-poll loop do NOT call provider.page() on repeat reads
      harness.findResults = [
        '[1080x2400 rotation=0]\n- TextView text="Target" clickable [40,400][300,500]',
      ];
      harness.findIdx = 0;
      const pageCallsBeforeNoopOps = harness.pageCalls;
      const noPageRes = await tools.get("tea_run_code")!({
        description: "Verify findElements and swipe avoid extra page() calls",
        code: `
          const fe = await tea.findElements({ matchText: "Target" });
          await tea.swipe({ direction: "up", distance: 40 });
          inspect({ fePage: fe.page, count: fe.count });
        `,
      });
      expect(noPageRes.isError).toBe(false);
      expect(harness.pageCalls).toBe(pageCallsBeforeNoopOps);
      expect(textOf(noPageRes)).toContain("fePage: 'com.demo/.MainActivity'");

      // 3. Multi-read condition loop with uiTree() auto-spaces >= 500ms and never pollutes event baseline
      harness.trees = [
        '[1080x2400 rotation=0]\n- TextView text="Loading" [0,0][100,100]',
        '[1080x2400 rotation=0]\n- TextView text="Done" [0,0][100,100]',
      ];
      harness.treeIdx = 0;
      const loopRes = await tools.get("tea_run_code")!({
        description: "Verify uiTree condition loop auto-spaces and finds target",
        code: `
          let snap = await tea.uiTree();
          for (let i = 0; i < 3 && !snap.tree.includes("Done"); i += 1) {
            snap = await tea.uiTree();
          }
          const doneNode = parseTree(snap).find((n) => n.text === "Done");
          inspect({ found: Boolean(doneNode), page: snap.page });
        `,
      });
      expect(loopRes.isError).toBe(false);
      expect(textOf(loopRes)).toContain("found: true");
      expect(textOf(loopRes)).toMatch(/delayed \d+\.\ds by uiTree throttle/);
      expect(textOf(loopRes)).toContain("<system-reminder>");
      expect(textOf(loopRes)).toContain("minimum interval 500ms");

      // 4. Verify removed methods are no longer exposed on tea.*
      const capsRes = await tools.get("tea_run_code")!({
        description: "Check tea.* capabilities omit removed legacy methods",
        code: `const c = await tea.getCapabilities(); inspect({ methods: c.methods, hasWT: "waitForText" in tea, hasWD: "waitForDelay" in tea, hasSUV: "scrollUntilVisible" in tea, hasST: "swipeTo" in tea, hasFast: "fast" in tea, hasRT: "readTimeline" in tea });`,
      });
      expect(capsRes.isError).toBe(false);
      const capsText = textOf(capsRes);
      expect(capsText).toContain("hasWT: false");
      expect(capsText).toContain("hasWD: false");
      expect(capsText).toContain("hasSUV: false");
      expect(capsText).toContain("hasST: false");
      expect(capsText).toContain("hasFast: false");
      expect(capsText).toContain("hasRT: false");

      // 5. openUrl, setClipboard, pressKey (including Android "paste"), and JS background/resume composition with setTimeout
      const opsRes = await tools.get("tea_run_code")!({
        description: "Run openUrl, setClipboard, pressKey, and JS background/resume composition",
        code: `
          const u1 = await tea.openUrl("https://example.com/home");
          const u2 = await tea.openUrl({ url: "myapp://profile/42" });
          const p1 = await tea.setClipboard("hello world");
          const p2 = await tea.setClipboard({ text: "second" });
          const kPaste = await tea.pressKey("paste");
          const kHome = await tea.pressKey("home");
          await new Promise<void>((r) => setTimeout(r, 15));
          const kDel = await tea.pressKey("backspace", { count: 3 });
          const reopened = await tea.openApp("com.demo");
          inspect({ u1, u2, p1, p2, kPaste, kHome, kDel, reopened });
        `,
      });
      expect(opsRes.isError).toBe(false);
      expect(harness.openUrls).toEqual(["https://example.com/home", "myapp://profile/42"]);
      expect(harness.pasteCalls).toEqual(["hello world", "second"]);
      expect(harness.pressKeyCalls).toEqual([
        { key: "paste", count: 1 },
        { key: "home", count: 1 },
        { key: "backspace", count: 3 },
      ]);
      const opsOut = textOf(opsRes);
      expect(opsOut).toContain("detail: 'opened: https://example.com/home'");
      expect(opsOut).toContain("detail: 'clipboard set (11 chars)'");
      expect(opsOut).toContain("detail: 'key paste'");
      expect(opsOut).toContain("detail: 'key backspace x3'");
      expect(opsOut).toContain("dispatched: true");
      expect(opsOut).not.toContain("executionPath");
      expect(opsOut).not.toContain("inputMethod");
      expect(opsOut).not.toContain("resumedPackage");

      // 6. Null page propagates cleanly across uiTree and capabilities, while screenshot() is a pure image primitive (no page/app, zero provider.page calls)
      harness.currentPage = null;
      harness.trees = ['[1080x2400 rotation=0]\n- TextView text="SystemBlank" [0,0][100,100]'];
      harness.treeIdx = 0;
      const pageSpy = vi.spyOn(harness.provider, "page");
      const nullPageRes = await tools.get("tea_run_code")!({
        description: "Verify null page propagation and pure screenshot handle without page/app",
        code: `
          const tNull = await tea.uiTree();
          const capsNull = await tea.getCapabilities();
          const shotNull = await tea.screenshot();
          const foundNull = await tea.fastFindByImage(shotNull, "blank button");
          inspect({
            tPage: tNull.page,
            capsPage: capsNull.currentPage,
            shotHasPage: "page" in shotNull,
            shotHasApp: "app" in shotNull,
            shotKeys: Object.keys(shotNull).sort(),
            foundPresent: foundNull.present,
          });
          inspect(shotNull);
        `,
      });
      expect(nullPageRes.isError).toBe(false);
      // Only uiTree() (plain string fallback) called provider.page(); screenshot() did NOT
      expect(pageSpy).toHaveBeenCalledTimes(1);
      pageSpy.mockRestore();
      const nullOut = textOf(nullPageRes);
      expect(nullOut).toContain("tPage: null");
      expect(nullOut).toContain("capsPage: null");
      expect(nullOut).toContain("shotHasPage: false");
      expect(nullOut).toContain("shotHasApp: false");
      expect(nullOut).toContain("[ 'format', 'height', 'savedPath', 'width' ]");
      expect(nullOut).toContain("foundPresent: true");
      expect(nullOut).toMatch(/\[image 1: runs\/[^/]+\/shots\/0001-screenshot\.png\]/);
      expect(nullPageRes.content.filter((c) => c.type === "image")).toHaveLength(1);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("aborts timed-out host loops immediately, prevents cross-session trace bleed, and reports unified vision_not_configured", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-abort-vis-"));
    const prevJev = {
      JEV_PROVIDER: process.env.JEV_PROVIDER,
      JEV_API_KEY: process.env.JEV_API_KEY,
      JEV_BASE_URL: process.env.JEV_BASE_URL,
      JEV_MODEL: process.env.JEV_MODEL,
    };
    delete process.env.JEV_PROVIDER;
    delete process.env.JEV_API_KEY;
    delete process.env.JEV_BASE_URL;
    delete process.env.JEV_MODEL;

    const harness = createMockHarness();
    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      // 1. tea.fastFindByImage fails cleanly with vision_not_configured without leaking JEV_* names
      const preA = await tools.get("preflight")!({
        platform: "android",
        goal: "Check vision_not_configured and timeout abort",
        workspace_root: tmp,
      });
      expect(preA.isError).not.toBe(true);
      const traceRelA = extractPreflightPaths(preA).traceFile;

      const visionErrRes = await tools.get("tea_run_code")!({
        description: "Verify tea.fastFindByImage throws vision_not_configured",
        code: `
          const s = await tea.screenshot();
          let caught: { code?: string; message: string } | null = null;
          try {
            await tea.fastFindByImage(s, "Ready button");
          } catch (e) {
            const err = e as Error & { code?: string };
            caught = { code: err.code, message: err.message };
          }
          inspect(caught);
        `,
      });
      expect(visionErrRes.isError).toBe(false);
      const visionText = textOf(visionErrRes);
      expect(visionText).toContain("code: 'vision_not_configured'");
      expect(visionText).toContain("[vision_not_configured]");
      expect(visionText).not.toMatch(/JEV|Jev/);

      // 2. Timeout cancels JS setTimeout promptly; immediate session replacement suffers zero bleed
      const t0 = Date.now();
      const timedWaitDelay = await tools.get("tea_run_code")!({
        description: "Timed-out JS sleep must abort promptly",
        timeout_ms: 150,
        code: `await new Promise<void>((r) => setTimeout(r, 5000));`,
      });
      expect(timedWaitDelay.isError).toBe(true);
      expect(Date.now() - t0).toBeLessThan(3500);

      const preB = await tools.get("preflight")!({
        platform: "android",
        goal: "Fresh session B must stay clean",
        workspace_root: tmp,
      });
      const traceRelB = extractPreflightPaths(preB).traceFile;
      await tools.get("tea_run_code")!({
        description: "Run one quick call in session B",
        code: `inspect(await tea.getCapabilities());`,
      });
      await new Promise((r) => setTimeout(r, 80));

      const rowsA = fs
        .readFileSync(path.join(tmp, traceRelA), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(rowsA.filter((r) => r.error_code === "vision_not_configured")).toHaveLength(1);
      expect(rowsA.at(-1)).toMatchObject({ type: "session_end", reason: "replaced" });
      expect(rowsA.some((r) => r.type === "wait")).toBe(false);

      const rowsB = fs
        .readFileSync(path.join(tmp, traceRelB), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(rowsB.some((r) => r.op === "waitForDelay" || r.op === "waitForText")).toBe(false);

      const landB = await tools.get("landing")!({
        reason: "completed",
        note: "Clean session B",
      });
      expect(landB.isError).not.toBe(true);
      expect(textOf(landB)).toContain("goal: Fresh session B must stay clean");
    } finally {
      await server.dispose();
      for (const [k, v] of Object.entries(prevJev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("enforces strict camelCase options, unknown-key rejection, and uniform error codes across all tea.* APIs", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-plan-a-"));
    const harness = createMockHarness();
    const fakeJev = {
      locate: async () => ({
        target: {
          ok: true as const,
          kind: "locate" as const,
          present: true,
          presenceProbability: 0.99,
          center: { x: 100, y: 100 },
        },
      }),
    } as unknown as JevService;
    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
      jevService: fakeJev,
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Verify strict camelCase and unknown-option contract",
        workspace_root: tmp,
      });
      expect(pre.isError, textOf(pre)).not.toBe(true);

      const res = await tools.get("tea_run_code")!({
        description: "Verify unknown-option and strict validation rejection across tea.*",
        code: `
          const shot = await tea.screenshot();
          const cases: Array<[string, () => Promise<unknown>]> = [
            ["listApps_snake", () => tea.listApps({ include_system_apps: true } as any)],
            ["openApp_alias", () => tea.openApp({ pkg: "com.demo" } as any)],
            ["openApp_retired_package", () => tea.openApp({ package: "com.demo" } as any)],
            ["openApp_empty", () => tea.openApp("")],
            ["closeApp_alias", () => tea.closeApp({ package: "com.demo" } as any)],
            ["openUrl_empty", () => tea.openUrl("")],
            ["uiTree_snake", () => tea.uiTree({ include_system_ui: true } as any)],
            ["findElements_empty", () => tea.findElements({} as any)],
            ["findElements_snake", () => tea.findElements({ match_text: "OK" } as any)],
            ["findElements_retired_class", () => tea.findElements({ matchClass: "Button" } as any)],
            ["screenshot_unknown", () => (tea.screenshot as any)({ window: 1 })],
            ["click_snake", () => tea.click({ match_text: "OK" } as any)],
            ["click_retired_contentDesc", () => tea.click({ matchContentDesc: "x" } as any)],
            ["click_coord_typo", () => tea.click([10, 20], { duration_ms: 500 } as any)],
            ["typeText_legacy_value", () => tea.typeText({ value: "hi" } as any)],
            ["typeText_selector_matchText", () => tea.typeText({ text: "hi", matchText: "Search" } as any)],
            ["typeText_selector_matchId", () => tea.typeText({ text: "hi", matchId: "et_msg" } as any)],
            ["typeText_selector_anchorText", () => tea.typeText({ text: "hi", anchorText: "Name" } as any)],
            ["typeText_selector_matchIndex", () => tea.typeText({ text: "hi", matchIndex: 0 } as any)],
            ["typeText_selector_matchMode", () => tea.typeText({ text: "hi", matchMode: "exact" } as any)],
            ["typeText_includeSystemUi", () => tea.typeText({ text: "hi", includeSystemUi: true } as any)],
            ["typeText_timeoutMs", () => tea.typeText({ text: "hi", timeoutMs: 1500 } as any)],
            ["typeText_bad_text", () => tea.typeText({ text: 123 } as any)],
            ["typeText_obj_second_arg", () => (tea.typeText as any)({ text: "hi" }, { append: true })],
            ["setClipboard_alias", () => tea.setClipboard({ value: "hi" } as any)],
            ["setClipboard_empty", () => tea.setClipboard("")],
            ["swipe_fromX", () => tea.swipe({ fromX: 10, fromY: 20, toX: 10, toY: 5 } as any)],
            ["swipe_distancePct", () => tea.swipe({ direction: "up", distancePct: 0.5 } as any)],
            ["swipe_unknown", () => tea.swipe({ direction: "up", speed: "fast" } as any)],
            ["pressKey_alias", () => tea.pressKey({ key_pressed: "back" } as any)],
            ["pressKey_bad", () => tea.pressKey("invalid_key" as any)],
            ["fastFind_snake", () => tea.fastFindByImage(shot, "btn", { min_presence_probability: 0.8 } as any)],
            ["fastFind_unknown", () => tea.fastFindByImage({ shot, target: "btn", badKey: 1 } as any)],
            ["map_overview_snake", () => tea.map.overview({ workspace_root: ${JSON.stringify(tmp)} } as any)],
            ["map_inspect_snake", () => tea.map.inspect({ edge_types: ["nav"] } as any)],
            ["map_route_snake", () => tea.map.route({ from: "a", to: "b", max_hops: 3 } as any)],
          ];
          const results: Record<string, { code: string; hasAllowed: boolean }> = {};
          for (const [name, fn] of cases) {
            try {
              await fn();
              results[name] = { code: "DID_NOT_THROW", hasAllowed: false };
            } catch (err) {
              const e = err as Error & { code?: string };
              results[name] = {
                code: e.code ?? "NO_CODE",
                hasAllowed: e.message.includes("Allowed keys:"),
              };
            }
          }
          inspect(JSON.stringify(results));
        `,
      });
      expect(res.isError, textOf(res)).toBe(false);
      const text = textOf(res);
      const jsonMatch = /inspect\s+(\{.*\})/.exec(text);
      expect(jsonMatch).toBeTruthy();
      const results = JSON.parse(jsonMatch![1]!) as Record<string, { code: string; hasAllowed: boolean }>;

      expect(results.findElements_empty).toEqual({ code: "invalid_selector", hasAllowed: false });
      for (const [name, entry] of Object.entries(results)) {
        if (name === "findElements_empty") continue;
        expect(entry.code, `expected invalid_argument for ${name}`).toBe("invalid_argument");
      }
      for (const unknownCase of [
        "listApps_snake",
        "openApp_alias",
        "openApp_retired_package",
        "closeApp_alias",
        "uiTree_snake",
        "findElements_snake",
        "findElements_retired_class",
        "screenshot_unknown",
        "click_snake",
        "click_retired_contentDesc",
        "click_coord_typo",
        "typeText_legacy_value",
        "typeText_selector_matchText",
        "typeText_selector_matchId",
        "typeText_selector_anchorText",
        "typeText_selector_matchIndex",
        "typeText_selector_matchMode",
        "typeText_includeSystemUi",
        "typeText_timeoutMs",
        "setClipboard_alias",
        "swipe_fromX",
        "swipe_distancePct",
        "swipe_unknown",
        "pressKey_alias",
        "fastFind_snake",
        "fastFind_unknown",
        "map_overview_snake",
        "map_inspect_snake",
        "map_route_snake",
      ]) {
        expect(results[unknownCase]?.hasAllowed, `expected Allowed keys hint for ${unknownCase}`).toBe(true);
      }

      const land = await tools.get("landing")!({ reason: "completed", note: "Plan A verified" });
      expect(land.isError).not.toBe(true);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("supports event-driven tea.waitTransient branching, portable regex translation, strict validation, and implicit-wait guidance", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-wait-transient-"));
    const harness = createMockHarness();
    harness.waitTransientResults = [
      { matched: true, timedOut: false, kind: "toast", text: "已保存 3 条", elapsedMs: 48 },
      { matched: false, timedOut: true, elapsedMs: 1200 },
    ];
    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
    });
    const tools = createDirectToolHandlers(server);
    const mcpConn = await connectInMemoryMcpClient(server);

    try {
      const apiRef = await tools.get("tea_get_api_reference")!({ platform: "android" });
      const apiRefText = textOf(apiRef);
      expect(apiRefText).toContain("tea.waitTransient(");
      expect(apiRefText).toContain("defaults to `0ms` with no retry, extendable up to `500ms` via `timeoutMs`");
      expect(apiRefText).toContain("type ActionResult = { dispatched: true; detail?: string; warning?: string };");
      expect(apiRefText).toContain("type ScreenshotHandle = {");
      expect(apiRefText).toContain("savedPath: string;");
      expect(apiRefText).not.toContain("type TimelineItem = {");
      expect(apiRefText).not.toContain("tea.readTimeline");
      const listed = await mcpConn.client.listTools();
      const runCodeTool = listed.tools.find((t) => t.name === "tea_run_code");
      expect(runCodeTool?.description).toContain("tea_get_api_reference");
      expect((runCodeTool?.description ?? "").length).toBeLessThanOrEqual(500);
      const refTool = listed.tools.find((t) => t.name === "tea_get_api_reference");
      expect(refTool?.description).toContain("complete `tea.*` runtime API reference");

      // Offline map.overview error must guide camelCase workspaceRoot (never workspace_root)
      const missingWsRes = await tools.get("tea_run_code")!({
        description: "Verify offline map.overview error suggests camelCase workspaceRoot",
        code: `await tea.map.overview();`,
      });
      expect(missingWsRes.isError).toBe(true);
      expect(textOf(missingWsRes)).toContain("workspaceRoot");
      expect(textOf(missingWsRes)).not.toContain("workspace_root");

      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Verify tea.waitTransient matched/timedOut branching and validation",
        workspace_root: tmp,
      });
      expect(pre.isError).not.toBe(true);
      const { traceFile } = extractPreflightPaths(pre);

      // When provider.tree() returns plain string (Android v0.1.1 fallback), uiTree() calls tree() first and falls back to page()
      harness.readOrder.length = 0;
      const orderRes = await tools.get("tea_run_code")!({
        description: "Verify uiTree calls tree first and falls back to page when tree omits page",
        code: `const s = await tea.uiTree(); inspect(s.page);`,
      });
      expect(orderRes.isError).toBe(false);
      expect(harness.readOrder.slice(0, 2)).toEqual(["tree", "page"]);

      const res = await tools.get("tea_run_code")!({
        description: "Test waitTransient hit, timeout branch, and input guards",
        code: `
          const caps = await tea.getCapabilities();
          const hit = await tea.waitTransient({ matchText: "已保存\\\\s+\\\\d+\\\\s+条", matchMode: "regex", timeoutMs: 2500 });
          const miss = await tea.waitTransient({ matchText: "绝不出现", matchMode: "exact", timeoutMs: 1200 });
          const errors: Record<string, string> = {};
          const badCases: Array<[string, () => Promise<unknown>]> = [
            ["unknown_key", () => tea.waitTransient({ matchText: "ok", intervalMs: 100 } as any)],
            ["timeout_too_high", () => tea.waitTransient({ matchText: "ok", timeoutMs: 6000 })],
            ["timeout_too_low", () => tea.waitTransient({ matchText: "ok", timeoutMs: 50 })],
            ["empty_text", () => tea.waitTransient({ matchText: "   " })],
            ["bad_mode", () => tea.waitTransient({ matchText: "ok", matchMode: "fuzzy" as any })],
            ["bad_regex", () => tea.waitTransient({ matchText: "(?=lookahead)", matchMode: "regex" })],
          ];
          for (const [name, fn] of badCases) {
            try {
              await fn();
              errors[name] = "DID_NOT_THROW";
            } catch (err) {
              errors[name] = (err as Error & { code?: string }).code ?? "NO_CODE";
            }
          }
          inspect({ hasMethod: caps.methods.includes("waitTransient"), hit, miss, errors });
        `,
      });
      expect(res.isError, textOf(res)).toBe(false);
      const out = textOf(res);
      expect(out).toContain("hasMethod: true");
      expect(out).toContain("matched: true");
      expect(out).toContain("timedOut: false");
      expect(out).toContain("kind: 'toast'");
      expect(out).toContain("text: '已保存 3 条'");
      expect(out).toContain("matched: false");
      expect(out).toContain("timedOut: true");
      expect(out).toContain("unknown_key: 'invalid_argument'");
      expect(out).toContain("timeout_too_high: 'invalid_argument'");
      expect(out).toContain("timeout_too_low: 'invalid_argument'");
      expect(out).toContain("empty_text: 'invalid_selector'");
      expect(out).toContain("bad_mode: 'invalid_selector'");
      expect(out).toContain("bad_regex: 'invalid_selector'");
      expect(out).toMatch(/waitTransient\s+matched toast "已保存 3 条"  \d+\.\ds/);
      expect(out).toMatch(/waitTransient\s+timed out  \d+\.\ds/);

      // portablePattern translates \s and \d to portable ASCII classes
      expect(harness.waitTransientCalls).toEqual([
        {
          text: "已保存[ \\t\\r\\n\\f\\x0B]+[0-9]+[ \\t\\r\\n\\f\\x0B]+条",
          match_mode: "regex",
          timeout_ms: 2500,
        },
        {
          text: "绝不出现",
          match_mode: "exact",
          timeout_ms: 1200,
        },
      ]);

      const traceLines = fs
        .readFileSync(path.join(tmp, traceFile), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(
        traceLines.some(
          (row) =>
            row.type === "observe" &&
            row.op === "waitTransient" &&
            row.ok === true &&
            (row.result as Record<string, unknown>)?.matched === true &&
            (row.result as Record<string, unknown>)?.timedOut === false,
        ),
      ).toBe(true);
      expect(
        traceLines.some(
          (row) =>
            row.type === "observe" &&
            row.op === "waitTransient" &&
            row.ok === true &&
            (row.result as Record<string, unknown>)?.matched === false &&
            (row.result as Record<string, unknown>)?.timedOut === true,
        ),
      ).toBe(true);

      const land = await tools.get("landing")!({ reason: "completed", note: "waitTransient verified" });
      expect(land.isError).not.toBe(true);
    } finally {
      await mcpConn.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("formats util.inspect objects (undefined/Map/Set/multi-line), interleaves nested Map/Set images, records uiTree 500ms delay in trace, and filters page window_changed while keeping dialogs and notifications", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-cua-align-"));
    const harness = createMockHarness();
    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Verify CUA-aligned inspect, 1s uiTree auto-delay, and window_changed filter",
        workspace_root: tmp,
      });
      const { runDir, traceFile } = extractPreflightPaths(pre);

      const now = Date.now();
      harness.pendingEvents.push(
        {
          epochMs: now + 10,
          kind: "window_changed",
          pkg: "com.demo",
          component: "com.demo/.MainActivity",
          pid: null,
          detail: 'com.demo.MainActivity ("DemoApp")',
        },
        {
          epochMs: now + 20,
          kind: "window_changed",
          pkg: "com.demo",
          component: "com.demo/com.demo.views.ConfirmDialog",
          pid: null,
          detail: 'com.demo.views.ConfirmDialog ("Confirm?")',
        },
        {
          epochMs: now + 30,
          kind: "notification",
          pkg: "com.third.vpn",
          component: null,
          pid: null,
          detail: '[com.third.vpn] "Updated"',
        },
      );

      const tStart = Date.now();
      const res = await tools.get("tea_run_code")!({
        description: "Check util.inspect, nested Map/Set images, 1s uiTree delay, and timeline events",
        code: `
          const t1 = await tea.uiTree();
          const t2 = await tea.uiTree();
          const s1 = await tea.screenshot();
          const s2 = await tea.screenshot();
          inspect({
            missing: undefined,
            multi: "line1\\nline2\\n" + "x".repeat(80),
            mapVal: new Map([["first", s1]]),
            setVal: new Set([s2]),
            errVal: new Error("nested-err"),
          });
          await tea.click({ matchText: "Welcome" });
        `,
      });
      const elapsedMs = Date.now() - tStart;
      expect(res.isError, textOf(res)).toBe(false);
      // Real 500ms spacing enforced between t1 return and t2 start
      expect(elapsedMs).toBeGreaterThanOrEqual(450);

      // Interleaved blocks: [text(up to inspect), image1, image2, text(click + device events + reminder)]
      expect(res.content.map((c) => c.type)).toEqual(["text", "image", "image", "text"]);
      const fullText = textOf(res);
      expect(fullText).toMatch(/^status: ok \(\d+\.\ds\)\n\ntimeline:/);
      expect(fullText).toContain("missing: undefined");
      expect(fullText).toContain("Map(1)");
      expect(fullText).toContain("Set(1)");
      expect(fullText).toContain("Error: nested-err");
      expect(fullText).toContain(`[image 1: ${runDir}/shots/0001-screenshot.png]`);
      expect(fullText).toContain(`[image 2: ${runDir}/shots/0002-screenshot.png]`);
      expect(fullText).toContain(`${runDir}/trees/0001-uitree.txt`);
      expect(fullText).toContain(`${runDir}/trees/0002-uitree.txt`);
      expect(fullText).toMatch(/delayed \d+\.\ds by uiTree throttle/);
      expect(fullText).toContain("<system-reminder>");
      expect(fullText).toMatch(/uiTree\(\) was throttled \(minimum interval 500ms, waited \d+ms\)/);
      expect(fullText).not.toContain('com.demo.MainActivity ("DemoApp")');
      expect(fullText).toContain('com.demo.views.ConfirmDialog ("Confirm?")');
      expect(fullText).toContain('[com.third.vpn] "Updated"');

      // trace.jsonl records delayed_ms at top level (not duplicated in result) and tree file path
      const traceRows = fs
        .readFileSync(path.join(tmp, traceFile), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const uiTreeRows = traceRows.filter((r) => r.op === "uiTree");
      expect(uiTreeRows).toHaveLength(2);
      expect(uiTreeRows[0]?.tree).toBe("trees/0001-uitree.txt");
      expect(uiTreeRows[0]?.delayed_ms).toBeUndefined();
      expect(uiTreeRows[1]?.tree).toBe("trees/0002-uitree.txt");
      expect(Number(uiTreeRows[1]?.delayed_ms)).toBeGreaterThan(0);
      expect((uiTreeRows[1]?.result as Record<string, unknown> | undefined)?.delayed_ms).toBeUndefined();
      // Filtered page window_changed MUST still be preserved in trace.jsonl
      const traceWindowEvents = traceRows.filter(
        (r) => r.type === "event" && r.kind === "window_changed",
      );
      expect(traceWindowEvents.some((r) => String(r.detail).includes("MainActivity"))).toBe(true);
      expect(traceWindowEvents.some((r) => String(r.detail).includes("ConfirmDialog"))).toBe(true);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("covers all 8 actions, all 5 observation errors, JS error names, idle worker crash reminder, ANR reminder, CUA util.inspect unlimited depth/array/string/circular, cross-page observedPages, cross-turn uiTree 500ms guard, and in-flight call preservation on timeout", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-audit-"));
    const harness = createMockHarness();
    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Comprehensive audit gap coverage",
        workspace_root: tmp,
      });
      const { traceFile } = extractPreflightPaths(pre);

      // 1. All 8 action methods render >>> timeline lines + ANR reminder
      harness.pendingAnrs.push({
        timestampMs: Date.now() + 20,
        app: "com.demo",
        pid: 4321,
        reason: "Input dispatching timed out",
        exitInfo: null,
        preAnrLogs: ["main tid=1 blocked"],
      });
      const allActionsRes = await tools.get("tea_run_code")!({
        description: "Exercise all 8 actions and trigger ANR reminder",
        code: `
          await tea.openApp("com.demo");
          await tea.openUrl("https://example.com");
          await tea.click({ matchText: "Welcome" });
          await tea.typeText("hi");
          await tea.setClipboard("clip");
          await tea.swipe({ direction: "up" });
          await tea.pressKey("back");
          await tea.closeApp("com.demo");
        `,
      });
      expect(allActionsRes.isError, textOf(allActionsRes)).toBe(false);
      const actOut = textOf(allActionsRes);
      expect(actOut).toContain(">>> openApp(com.demo)  ok");
      expect(actOut).toContain('>>> openUrl("https://example.com")  ok');
      expect(actOut).toContain(">>> click(");
      expect(actOut).toContain('>>> typeText("hi")');
      expect(actOut).toContain('>>> setClipboard("clip")  ok');
      expect(actOut).toContain(">>> swipe(up");
      expect(actOut).toContain(">>> pressKey(back)  ok");
      expect(actOut).toContain(">>> closeApp(com.demo)  ok");
      expect(actOut).toContain("anr                   ");
      expect(actOut).toContain("<system-reminder>");
      expect(actOut).toContain("ANR detected during run:");

      // 1b. Watchdog event triggers watchdog log + timeline + reminder without altering ANR text
      harness.pendingWatchdogs.push({
        timestampMs: Date.now() + 25,
        app: "com.ios.demo",
        pid: 888,
        terminationCode: "0x8badf00d",
        reason: "scene-update timed out",
        stack: ["0 CoreFoundation 0x1234"],
      });
      const wdRes = await tools.get("tea_run_code")!({
        description: "Trigger watchdog termination reminder",
        code: `await tea.uiTree();`,
      });
      expect(wdRes.isError, textOf(wdRes)).toBe(false);
      const wdOut = textOf(wdRes);
      expect(wdOut).toContain("watchdog              ");
      expect(wdOut).toContain("0x8badf00d");
      expect(wdOut).toContain("watchdog-0001.log");
      expect(wdOut).toContain("<system-reminder>");
      expect(wdOut).toContain("Watchdog termination detected during run:");
      expect(wdOut).not.toContain("ANR detected during run:");

      // 2. All 5 observation method error lines in timeline + excluded map.overview error omits timeline
      harness.failNextTree = true;
      harness.failNextShot = true;
      harness.failNextWaitTransient = true;
      harness.findResults = ["__ERR__:missing target"];
      harness.findIdx = 0;
      const obsErrRes = await tools.get("tea_run_code")!({
        description: "Collect error timeline rows for all 5 observation methods",
        code: `
          const shotOk = await tea.screenshot().catch(() => null);
          await tea.uiTree().catch(() => null);
          await tea.findElements({ matchText: "Missing" }).catch(() => null);
          await tea.waitTransient({ matchText: "Nope" }).catch(() => null);
          const realShot = await tea.screenshot();
          await tea.fastFindByImage(realShot, "Close").catch(() => null);
          inspect("obsErrorsDone", shotOk === null);
        `,
      });
      expect(obsErrRes.isError, textOf(obsErrRes)).toBe(false);
      const obsErrText = textOf(obsErrRes);
      expect(obsErrText).toContain("screenshot            error command_failed");
      expect(obsErrText).toContain("uiTree                error command_failed");
      expect(obsErrText).toContain("findElements          error command_failed");
      expect(obsErrText).toContain("waitTransient         error command_failed");
      expect(obsErrText).toContain("fastFindByImage       error vision_not_configured");

      // 2b. findElements returns { page, matches: "", count: 0 } cleanly on 0 matches,
      // while swipe({ within }) still throws element_not_found on empty find_elements response.
      harness.findResults = ["", "[1080x2400 rotation=0]", ""];
      harness.findIdx = 0;
      const zeroFindRes = await tools.get("tea_run_code")!({
        description: "Verify 0-match findElements returns empty without throwing and swipe within still errors",
        code: `
          const emptyHit = await tea.findElements({ matchText: "Missing" });
          const headerOnlyHit = await tea.findElements({ matchText: "HeaderOnly" });
          let swipeErrCode = null;
          try {
            await tea.swipe({ direction: "up", within: { matchText: "MissingBox" } });
          } catch (err) {
            swipeErrCode = (err && typeof err === "object" && "code" in err) ? err.code : String(err);
          }
          inspect(JSON.stringify({ emptyHit, headerOnlyHit, swipeErrCode }));
        `,
      });
      expect(zeroFindRes.isError, textOf(zeroFindRes)).toBe(false);
      const zeroFindText = textOf(zeroFindRes);
      expect(zeroFindText).toContain("-> 0 matched");
      const zeroMatchJson = zeroFindText.match(/\{"emptyHit":.*\}/);
      expect(zeroMatchJson).not.toBeNull();
      const parsedZero = JSON.parse(zeroMatchJson![0]) as {
        emptyHit: { page: string | null; matches: string; count: number };
        headerOnlyHit: { page: string | null; matches: string; count: number };
        swipeErrCode: string | null;
      };
      expect(parsedZero.emptyHit).toEqual({ page: "com.demo/.EntryActivity", matches: "", count: 0 });
      expect(parsedZero.headerOnlyHit).toEqual({ page: "com.demo/.EntryActivity", matches: "", count: 0 });
      expect(parsedZero.swipeErrCode).toBe("element_not_found");

      const excludedErrRes = await tools.get("tea_run_code")!({
        description: "Failing excluded map.overview omits timeline",
        code: `await tea.map.overview({ badKey: 1 } as never);`,
      });
      expect(excludedErrRes.isError).toBe(true);
      const excludedErrText = textOf(excludedErrRes);
      expect(excludedErrText).toMatch(/^status: error \(\d+\.\ds\)\nerror: /);
      expect(excludedErrText).not.toContain("timeline:");

      // 3. JS error name preservation (ReferenceError, empty TypeError) + transpile error format
      const refErrRes = await tools.get("tea_run_code")!({
        description: "ReferenceError preserves error name",
        code: `inspect((undeclaredVarForTest as unknown));`,
      });
      expect(refErrRes.isError).toBe(true);
      expect(textOf(refErrRes)).toMatch(/^status: error \(\d+\.\ds\)\nerror: ReferenceError:/);

      const emptyTypeErrRes = await tools.get("tea_run_code")!({
        description: "Empty-message TypeError preserves TypeError name",
        code: `throw new TypeError();`,
      });
      expect(emptyTypeErrRes.isError).toBe(true);
      expect(textOf(emptyTypeErrRes)).toMatch(/^status: error \(\d+\.\ds\)\nerror: TypeError$/);

      const transpileErrRes = await tools.get("tea_run_code")!({
        description: "Transpile error follows unified status/error format",
        code: `return 123;`,
      });
      expect(transpileErrRes.isError).toBe(true);
      const transpileText = textOf(transpileErrRes);
      expect(transpileText).toMatch(/^status: error \(\d+\.\ds\)\nerror: /);
      expect(transpileText).not.toContain("timeline:");

      // 4. CUA util.inspect: depth > 4, array > 100, string > 10000, no ANSI, circular, inspect(snap.tree) not intercepted
      const deepInspectRes = await tools.get("tea_run_code")!({
        description: "Verify unlimited util.inspect options, circular guard, and raw tree string",
        code: `
          const snap = await tea.uiTree();
          const deep = { a: { b: { c: { d: { e: { f: "deepest-leaf" } } } } } };
          const bigArr = Array.from({ length: 120 }, (_, i) => i);
          const longStr = "A".repeat(11_000) + "TAIL_MARKER";
          const circ: Record<string, unknown> = { name: "root" };
          circ.self = circ;
          inspect({ deep, bigArr, longStr, circ });
          inspect(snap.tree);
        `,
      });
      expect(deepInspectRes.isError, textOf(deepInspectRes)).toBe(false);
      const deepText = textOf(deepInspectRes);
      expect(deepText).toContain("f: 'deepest-leaf'");
      expect(deepText).not.toContain("[Object]");
      expect(deepText).toContain("119");
      expect(deepText).not.toContain("more items");
      expect(deepText).toContain("TAIL_MARKER");
      expect(deepText).not.toContain("more characters");
      expect(deepText).not.toContain("\u001b[");
      expect(deepText).toContain("[Circular *1]");
      expect(deepText).toContain('TextView text="Welcome"');

      // 5. Cross-turn 1s uiTree guard + return-to-start spacing + cross-page observedPages filtering
      //    Previous turn just called uiTree(); immediately calling uiTree() in a NEW turn must auto-delay!
      harness.currentPage = "com.demo/.DetailActivity";
      harness.pendingEvents.push(
        {
          epochMs: Date.now() + 10,
          kind: "window_changed",
          pkg: "com.demo",
          component: "com.demo/.MainActivity", // previously visited page in observedPages
          pid: null,
          detail: 'com.demo.MainActivity ("Demo")',
        },
        {
          epochMs: Date.now() + 20,
          kind: "window_changed",
          pkg: "com.demo",
          component: "com.demo/com.demo.dialog.MainActivity", // same simple name, different class!
          pid: null,
          detail: "com.demo.dialog.MainActivity",
        },
      );
      const tCrossTurn = Date.now();
      const crossTurnTreeRes = await tools.get("tea_run_code")!({
        description: "Verify cross-turn 500ms uiTree delay and observedPages filtering",
        code: `
          const s = await tea.uiTree();
          inspect(s.page);
        `,
      });
      expect(crossTurnTreeRes.isError, textOf(crossTurnTreeRes)).toBe(false);
      expect(Date.now() - tCrossTurn).toBeGreaterThanOrEqual(350);
      const crossTurnTreeText = textOf(crossTurnTreeRes);
      expect(crossTurnTreeText).toMatch(/delayed \d+\.\ds by uiTree throttle/);
      expect(crossTurnTreeText).toContain("<system-reminder>");
      expect(crossTurnTreeText).toContain("minimum interval 500ms");
      expect(crossTurnTreeText).not.toContain('com.demo.MainActivity ("Demo")');
      expect(crossTurnTreeText).toContain("com.demo.dialog.MainActivity");

      // 5b. UI-mutating actions reset the 500ms uiTree throttle, setClipboard does NOT, and 3 back-to-back uiTree() calls still throttle twice
      server.sessions.getActive()!.lastUiTreeFinishedAtMs = Date.now();
      const actionResetStart = Date.now();
      const actionResetRes = await tools.get("tea_run_code")!({
        description: "Verify UI-mutating action resets uiTree throttle",
        code: `
          await tea.click({ matchText: "Welcome" });
          await tea.uiTree();
        `,
      });
      expect(actionResetRes.isError, textOf(actionResetRes)).toBe(false);
      expect(Date.now() - actionResetStart).toBeLessThan(400);
      const actionResetText = textOf(actionResetRes);
      expect(actionResetText).not.toContain("uiTree throttle");
      expect(actionResetText).not.toContain("minimum interval 500ms");

      // setClipboard does NOT reset the 500ms throttle timer
      server.sessions.getActive()!.lastUiTreeFinishedAtMs = Date.now();
      const clipThrottleStart = Date.now();
      const clipThrottleRes = await tools.get("tea_run_code")!({
        description: "Verify setClipboard does not reset uiTree throttle",
        code: `
          await tea.setClipboard("keep-throttle");
          await tea.uiTree();
        `,
      });
      expect(clipThrottleRes.isError, textOf(clipThrottleRes)).toBe(false);
      expect(Date.now() - clipThrottleStart).toBeGreaterThanOrEqual(350);
      expect(textOf(clipThrottleRes)).toMatch(/delayed \d+\.\ds by uiTree throttle/);

      // Failed UI-mutating action does NOT reset the 500ms throttle timer
      const origPerform5b = harness.provider.perform.bind(harness.provider);
      let failOneClick = true;
      harness.provider.perform = async (c, op, body) => {
        if (op === "click_element" && failOneClick) {
          failOneClick = false;
          throw DeviceError.failure("element_not_found", "missing");
        }
        return origPerform5b(c, op, body);
      };
      server.sessions.getActive()!.lastUiTreeFinishedAtMs = Date.now();
      const failedActionThrottleStart = Date.now();
      const failedActionThrottleRes = await tools.get("tea_run_code")!({
        description: "Verify failed UI-mutating action does not reset uiTree throttle",
        code: `
          try { await tea.click({ matchText: "Missing" }); } catch {}
          await tea.uiTree();
        `,
      });
      harness.provider.perform = origPerform5b;
      expect(failedActionThrottleRes.isError, textOf(failedActionThrottleRes)).toBe(false);
      expect(Date.now() - failedActionThrottleStart).toBeGreaterThanOrEqual(350);
      expect(textOf(failedActionThrottleRes)).toMatch(/delayed \d+\.\ds by uiTree throttle/);

      // 3 back-to-back read-only uiTree() calls throttle twice and summarize cleanly
      server.sessions.getActive()!.lastUiTreeFinishedAtMs = null;
      const multiThrottleRes = await tools.get("tea_run_code")!({
        description: "Verify consecutive read-only uiTree calls throttle twice and summarize in reminder",
        code: `
          await tea.uiTree();
          await tea.uiTree();
          await tea.uiTree();
        `,
      });
      expect(multiThrottleRes.isError, textOf(multiThrottleRes)).toBe(false);
      const multiThrottleText = textOf(multiThrottleRes);
      expect(multiThrottleText).toMatch(/uiTree\(\) was throttled 2 times \(minimum interval 500ms, waited \d+\.\ds total\)/);

      // 6. Idle worker unexpected exit between runs triggers REPL-cleared <system-reminder> on next run
      const childProc = (server.repl as unknown as { child: { kill: (sig: string) => void } | null }).child;
      expect(childProc).not.toBeNull();
      childProc!.kill("SIGKILL");
      await new Promise((r) => setTimeout(r, 150));
      const afterIdleCrash = await tools.get("tea_run_code")!({
        description: "Verify idle worker crash triggers REPL cleared reminder",
        code: `inspect("recovered-after-idle-exit");`,
      });
      expect(afterIdleCrash.isError, textOf(afterIdleCrash)).toBe(false);
      const idleCrashText = textOf(afterIdleCrash);
      expect(idleCrashText).toContain("recovered-after-idle-exit");
      expect(idleCrashText).toContain("<system-reminder>");
      expect(idleCrashText).toContain("REPL runtime state was cleared");

      // 7. uiTree 500ms guard: return-to-start timing (slow first uiTree) AND cancellation during 500ms auto-wait sleep
      harness.treeDelayMs = 300;
      const tSlowStart = Date.now();
      const slowSpacingRes = await tools.get("tea_run_code")!({
        description: "Verify return-to-start spacing when first uiTree is slow",
        code: `
          await tea.uiTree();
          await tea.uiTree();
        `,
      });
      const slowSpacingElapsed = Date.now() - tSlowStart;
      harness.treeDelayMs = 0;
      expect(slowSpacingRes.isError, textOf(slowSpacingRes)).toBe(false);
      // 300ms (tree1) + 500ms (wait) + 300ms (tree2) >= 1000ms (start-to-start would only be ~800ms)
      expect(slowSpacingElapsed).toBeGreaterThanOrEqual(1000);

      // Immediately cancel next uiTree while it is inside the 500ms auto-wait sleep
      const acSleep = new AbortController();
      const cancelSleepStart = Date.now();
      setTimeout(() => acSleep.abort(), 180);
      const cancelSleepRes = await tools.get("tea_run_code")!(
        {
          description: "Cancel uiTree during 500ms auto-wait sleep",
          code: `await tea.uiTree();`,
        },
        acSleep.signal,
      );
      expect(Date.now() - cancelSleepStart).toBeLessThan(450);
      expect(cancelSleepRes.isError).toBe(true);
      const cancelSleepText = textOf(cancelSleepRes);
      expect(cancelSleepText).toMatch(/^status: error \(\d+\.\ds\)\nerror: \[timeout\]/);
      expect(cancelSleepText).toContain("uiTree                error timeout");

      // 8. Hung action on timeout is preserved in timeline: and trace.jsonl (before run_code_end)
      harness.hangNextClick = true;
      const hungClickRes = await tools.get("tea_run_code")!({
        description: "Timeout while click is in flight",
        timeout_ms: 250,
        code: `await tea.click({ matchText: "Welcome" });`,
      });
      expect(hungClickRes.isError).toBe(true);
      const hungClickText = textOf(hungClickRes);
      expect(hungClickText).toMatch(/^status: error \(\d+\.\ds\)\nerror: \[timeout\]/);
      expect(hungClickText).toContain("timeline:");
      expect(hungClickText).toContain('>>> click(text="Welcome")  error timeout');
      expect(hungClickText).toContain("<system-reminder>");
      const traceAll = fs
        .readFileSync(path.join(tmp, traceFile), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const lastEndIdx = traceAll.length - 1;
      expect(traceAll[lastEndIdx]?.type).toBe("run_code_end");
      const lastActionIdx = traceAll.findLastIndex(
        (r) => r.type === "action" && r.op === "click" && r.ok === false && r.error_code === "timeout",
      );
      expect(lastActionIdx).toBeGreaterThanOrEqual(0);
      expect(lastActionIdx).toBeLessThan(lastEndIdx);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("enforces Task 3 runtime contract: appId/matchLabel/matchType, dynamic capabilities, platform gates, action warnings, and unified notification", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-task3-"));
    const androidHarness = createMockHarness();
    let swipeWarningPayload: string | null = null;
    const origPerform = androidHarness.provider.perform.bind(androidHarness.provider);
    androidHarness.provider.perform = async (c, op, body) => {
      if (op === "swipe" && swipeWarningPayload !== null) {
        const res = swipeWarningPayload;
        swipeWarningPayload = null;
        return res;
      }
      return origPerform(c, op, body);
    };

    const iosHarness = createMockHarness();
    (iosHarness.provider as { platform: TargetPlatform }).platform = "ios-simulator";
    iosHarness.currentPage = "com.apple.Preferences";
    iosHarness.provider.capabilities = () => ({
      platform: "ios-simulator",
      supportedKeys: ["home", "enter", "backspace"],
      supportsAppEntry: false,
      supportsInputAppend: false,
      supportsElementRef: true,
    });
    iosHarness.provider.apps = async () => [
      { appId: "com.apple.Preferences", name: "Settings" },
    ];
    iosHarness.provider.launch = async (_c, appId) => {
      iosHarness.launches.push({ pkg: appId });
      iosHarness.currentPage = appId;
      return appId;
    };

    const server = new TeaServer({
      sessions: new SessionManager((platform) =>
        platform === "ios-simulator" ? iosHarness.provider : androidHarness.provider,
      ),
    });
    const tools = createDirectToolHandlers(server);

    try {
      // 1. Offline capabilities return platform: null and empty/false platform capability flags
      const offlineRes = await tools.get("tea_run_code")!({
        description: "Check offline getCapabilities defaults",
        code: `inspect(await tea.getCapabilities());`,
      });
      expect(offlineRes.isError).toBe(false);
      const offlineText = textOf(offlineRes);
      expect(offlineText).toContain("platform: null");
      expect(offlineText).toContain("activeSession: false");
      expect(offlineText).toContain("supportedKeys: []");
      expect(offlineText).toContain("supportsAppEntry: false");
      expect(offlineText).toContain("supportsInputAppend: false");
      expect(offlineText).toContain("supportsElementRef: false");

      // 2. Android session capabilities, appId/matchLabel/matchType, notification waitTransient, and action warnings
      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify Android Task 3 contract",
        workspace_root: tmp,
      });

      androidHarness.waitTransientResults = [
        { matched: true, timedOut: false, kind: "notification", text: "验证码 4321", elapsedMs: 32 },
      ];
      androidHarness.waitTransientIdx = 0;
      swipeWarningPayload = JSON.stringify({
        ok: true,
        detail: "swiped",
        warning: "Swipe clamped to safe area",
      });

      const androidRes = await tools.get("tea_run_code")!({
        description: "Verify Android capabilities, renamed selectors, listApps, waitTransient notification, and warning",
        code: `
          const caps = await tea.getCapabilities();
          const apps = await tea.listApps();
          const openRes = await tea.openApp({ appId: "com.demo", entry: ".MainActivity" });
          const clickRes = await tea.click({ matchLabel: "Close", matchType: "Button" });
          const findRes = await tea.findElements({ matchLabel: "Close", matchType: "Button" });
          const swipeRes = await tea.swipe({ direction: "up" });
          const closeRes = await tea.closeApp({ appId: "com.demo" });
          const notif = await tea.waitTransient({ matchText: "验证码" });
          inspect({ caps, apps: apps.apps, openRes, clickRes, findCount: findRes.count, swipeRes, closeRes, notif });
        `,
      });
      expect(androidRes.isError, textOf(androidRes)).toBe(false);
      const androidText = textOf(androidRes);
      expect(androidText).toContain("platform: 'android'");
      expect(androidText).toContain("supportsAppEntry: true");
      expect(androidText).toContain("supportsInputAppend: true");
      expect(androidText).toContain("supportsElementRef: false");
      expect(androidText).toContain("'notifications'");
      expect(androidText).toContain("appId: 'com.demo'");
      expect(androidText).toContain("appId: 'com.other'");
      expect(androidText).toContain("warning: 'Swipe clamped to safe area'");
      expect(androidText).toContain("detail: 'swiped'");
      expect(androidText).toContain("kind: 'notification'");
      expect(androidText).toContain("Swipe clamped to safe area");
      expect(androidText).toContain("matched notification");
      expect(androidText).not.toContain("announcement");

      const clickCall = androidHarness.performs.find((p) => p.op === "click_element");
      expect(clickCall?.body.selector).toMatchObject({
        label: "Close",
        element_type: "Button",
      });
      const findCall = androidHarness.performs.find((p) => p.op === "find_elements");
      expect(findCall?.body.selector).toMatchObject({
        label: "Close",
        element_type: "Button",
      });

      // 3. Mock iOS Simulator session: capabilities + platform gates on openApp(entry), typeText(append / empty), pressKey(unsupported_key)
      await server.sessions.start({
        platform: "ios-simulator",
        goal: "Verify iOS Task 3 capabilities and platform gates",
        workspace_root: tmp,
      });

      const iosRes = await tools.get("tea_run_code")!({
        description: "Verify iOS capabilities and platform gate rejections",
        code: `
          const caps = await tea.getCapabilities();
          const gateErrors: Record<string, string> = {};
          const gateMsgs: Record<string, string> = {};
          const capture = async (name: string, fn: () => Promise<unknown>) => {
            try {
              await fn();
              gateErrors[name] = "DID_NOT_THROW";
            } catch (err) {
              const e = err as Error & { code?: string };
              gateErrors[name] = e.code ?? "NO_CODE";
              gateMsgs[name] = e.message;
            }
          };
          await capture("openApp_entry_str", () => tea.openApp("com.apple.Preferences", { entry: "Main" }));
          await capture("openApp_entry_obj", () => tea.openApp({ appId: "com.apple.Preferences", entry: "Main" }));
          await capture("typeText_append_true", () => tea.typeText({ text: "hi", append: true } as any));
          await capture("typeText_append_false", () => tea.typeText({ text: "hi", append: false } as any));
          await capture("typeText_shorthand_append", () => (tea.typeText as any)("hi", { append: true }));
          await capture("typeText_empty_str", () => tea.typeText(""));
          await capture("typeText_empty_obj", () => tea.typeText({ text: "" }));
          await capture("typeText_selector_key", () => tea.typeText({ text: "hi", matchId: "f" } as any));
          await capture("pressKey_back", () => tea.pressKey("back"));
          await capture("pressKey_recents", () => tea.pressKey("recents"));
          await capture("pressKey_notifications", () => tea.pressKey("notifications"));
          const okOpen = await tea.openApp("com.apple.Preferences");
          const okTypeStr = await tea.typeText("hi");
          const okTypeObj = await tea.typeText({ text: "there" });
          const okKey = await tea.pressKey("home");
          inspect({
            caps,
            gateErrors,
            emptyHintOk:
              (gateMsgs.typeText_empty_str ?? "").includes("does not clear") &&
              (gateMsgs.typeText_empty_str ?? "").includes("backspace"),
            hasLegacyInputText: "inputText" in tea,
            okOpen,
            okTypeStr,
            okTypeObj,
            okKey,
          });
        `,
      });
      expect(iosRes.isError, textOf(iosRes)).toBe(false);
      const iosText = textOf(iosRes);
      expect(iosText).toContain("platform: 'ios-simulator'");
      expect(iosText).toContain("supportedKeys: [ 'home', 'enter', 'backspace' ]");
      expect(iosText).toContain("supportsAppEntry: false");
      expect(iosText).toContain("supportsInputAppend: false");
      expect(iosText).toContain("supportsElementRef: true");
      expect(iosText).toContain("openApp_entry_str: 'invalid_argument'");
      expect(iosText).toContain("openApp_entry_obj: 'invalid_argument'");
      expect(iosText).toContain("typeText_append_true: 'invalid_argument'");
      expect(iosText).toContain("typeText_append_false: 'invalid_argument'");
      expect(iosText).toContain("typeText_shorthand_append: 'invalid_argument'");
      expect(iosText).toContain("typeText_empty_str: 'invalid_argument'");
      expect(iosText).toContain("typeText_empty_obj: 'invalid_argument'");
      expect(iosText).toContain("typeText_selector_key: 'invalid_argument'");
      expect(iosText).toContain("emptyHintOk: true");
      expect(iosText).toContain("hasLegacyInputText: false");
      expect(iosText).toContain("pressKey_back: 'unsupported_key'");
      expect(iosText).toContain("pressKey_recents: 'unsupported_key'");
      expect(iosText).toContain("pressKey_notifications: 'unsupported_key'");
      expect(iosText).toContain("dispatched: true");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("ensures sandbox realm errors/arrays, null-prototype & Symbol throws, and swipe prep errorDetail wrapping without double-wrapping (P0-5 & P1-A1)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-p0p1-"));
    const prevJev = {
      JEV_PROVIDER: process.env.JEV_PROVIDER,
      JEV_API_KEY: process.env.JEV_API_KEY,
      JEV_BASE_URL: process.env.JEV_BASE_URL,
      JEV_MODEL: process.env.JEV_MODEL,
    };
    delete process.env.JEV_PROVIDER;
    delete process.env.JEV_API_KEY;
    delete process.env.JEV_BASE_URL;
    delete process.env.JEV_MODEL;

    const harness = createMockHarness();
    let failNextSwipePerform = false;
    const origPerform = harness.provider.perform.bind(harness.provider);
    harness.provider.perform = async (c, op, body) => {
      if (op === "swipe" && failNextSwipePerform) {
        failNextSwipePerform = false;
        throw DeviceError.command("gesture rejected by device");
      }
      return origPerform(c, op, body);
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify P0-5 realm checks and P1-A1 swipe error formatting",
        workspace_root: tmp,
      });

      // 1. P0-5: caught tea.* error is instanceof Error, parseTree().roots is instanceof Array,
      //    and throw Object.create(null) / Symbol does not crash worker!
      const realmRes = await tools.get("tea_run_code")!({
        description: "Verify sandbox Error/Array realm identity",
        code: `
          const sentinel = "worker-survived";
          const snap = await tea.uiTree();
          const parsed = parseTree(snap);
          let rpcIsError = false;
          let rpcCode = "";
          try {
            await tea.pressKey("not_a_real_key" as never);
          } catch (e) {
            rpcIsError = e instanceof Error;
            rpcCode = (e as Error & { code?: string }).code ?? "";
          }
          inspect(JSON.stringify({
            rootsIsArray: parsed.roots instanceof Array,
            rpcIsError,
            rpcCode,
          }));
        `,
      });
      expect(realmRes.isError, textOf(realmRes)).toBe(false);
      const realmText = textOf(realmRes);
      expect(realmText).toContain('"rootsIsArray":true');
      expect(realmText).toContain('"rpcIsError":true');
      expect(realmText).toContain('"rpcCode":"invalid_argument"');

      const nullProtoThrow = await tools.get("tea_run_code")!({
        description: "Throw Object.create(null) without crashing worker",
        code: `throw Object.create(null);`,
      });
      expect(nullProtoThrow.isError).toBe(true);
      expect(textOf(nullProtoThrow)).not.toContain("REPL worker exited");

      const symThrow = await tools.get("tea_run_code")!({
        description: "Throw Symbol without crashing worker",
        code: `throw Symbol("boom");`,
      });
      expect(symThrow.isError).toBe(true);
      expect(textOf(symThrow)).toContain("Symbol(boom)");
      expect(textOf(symThrow)).not.toContain("REPL worker exited");

      const surviveRes = await tools.get("tea_run_code")!({
        description: "Verify worker and bindings survived non-Error throws",
        code: `inspect(sentinel);`,
      });
      expect(surviveRes.isError).toBe(false);
      expect(textOf(surviveRes)).toContain("inspect               worker-survived");
      expect(textOf(surviveRes)).not.toContain("REPL runtime state was cleared");

      // 2. P1-A1: swipe prep DeviceErrors are wrapped with errorDetail ([code] op=swipe ... | next: ...),
      //    respecting visionConfigured=false, and runAction errors are NOT double-wrapped!
      harness.findResults = [""];
      harness.findIdx = 0;
      const swipeWithinMissing = await tools.get("tea_run_code")!({
        description: "Verify swipe within missing formats errorDetail without fastFindByImage",
        code: `await tea.swipe({ direction: "up", within: { matchText: "MissingBox" } });`,
      });
      expect(swipeWithinMissing.isError).toBe(true);
      const withinErrText = textOf(swipeWithinMissing);
      expect(withinErrText).toContain("[element_not_found] op=swipe");
      expect(withinErrText).toContain("next:");
      expect(withinErrText).not.toContain("fastFindByImage");

      // Fresh session with unavailable displayMetrics -> swipe prep throws display_metrics_unavailable with ZERO provider.tree() calls
      harness.displayMetrics = null;
      harness.treeCalls = 0;
      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify swipe display_metrics_unavailable prep error",
        workspace_root: tmp,
      });
      const swipeNoMetrics = await tools.get("tea_run_code")!({
        description: "Verify swipe prep display_metrics_unavailable wraps errorDetail",
        code: `await tea.swipe({ direction: "up" });`,
      });
      expect(swipeNoMetrics.isError).toBe(true);
      const noMetricsText = textOf(swipeNoMetrics);
      expect(noMetricsText).toContain("[display_metrics_unavailable] op=swipe");
      expect(noMetricsText).toContain("next:");
      expect(harness.treeCalls).toBe(0);

      // Mode 2 percent drag also wraps display_metrics_unavailable via errorDetail without calling provider.tree()
      const dragNoMetrics = await tools.get("tea_run_code")!({
        description: "Verify drag percent prep display_metrics_unavailable wraps errorDetail",
        code: `await tea.swipe({ from: [50, 80], to: [50, 20], unit: "percent" });`,
      });
      expect(dragNoMetrics.isError).toBe(true);
      expect(textOf(dragNoMetrics)).toContain("[display_metrics_unavailable] op=swipe");
      expect(textOf(dragNoMetrics)).toContain("next:");
      expect(harness.treeCalls).toBe(0);

      // runAction error during swipe must NOT be double-wrapped
      failNextSwipePerform = true;
      const swipeExecFail = await tools.get("tea_run_code")!({
        description: "Verify swipe runAction error is formatted once without double wrapping",
        code: `await tea.swipe({ from: [100, 500], to: [100, 200] });`,
      });
      expect(swipeExecFail.isError).toBe(true);
      const execFailText = textOf(swipeExecFail);
      expect(execFailText).toContain("[command_failed] op=swipe");
      expect(execFailText.match(/op=swipe/g)).toHaveLength(1);
    } finally {
      await server.dispose();
      for (const [k, v] of Object.entries(prevJev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("collects passive manual user_interaction events into timeline, trace.jsonl, and a single <system-reminder> on both device and pure-JS turns", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-user-interaction-"));
    const harness = createMockHarness();
    // Simulate a 60s device clock skew to verify hostEpochMs -> deviceEpochMs alignment
    harness.deviceNowOffsetMs = 60_000;
    const server = new TeaServer({ sessions: new SessionManager(() => harness.provider) });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Verify manual user interaction reminder pipeline",
        workspace_root: tmp,
      });
      expect(pre.isError).toBeFalsy();
      const runDir = server.sessions.getActive()!.runDir;

      // 1. Multiple manual interactions buffered before a device-touching turn ->
      //    timeline shows user_interaction aligned near 0.0s, trace.jsonl logs events, and 1 concise <system-reminder> fires.
      const tBefore = Date.now() - 2000;
      harness.pendingBufferedEvents.push(
        { hostEpochMs: tBefore, detail: "touch" },
        { hostEpochMs: tBefore + 1200, detail: "key (back)" },
      );
      const turn1 = await tools.get("tea_run_code")!({
        description: "Observe after manual user interactions",
        code: `const snap = await tea.uiTree(); inspect(snap.page);`,
      });
      expect(turn1.isError).toBe(false);
      const text1 = textOf(turn1);
      expect(text1).toContain("user_interaction      touch");
      expect(text1).toContain("user_interaction      key (back)");
      // Clock alignment check: must be around -2.0s / -0.8s, NOT -62.0s
      expect(text1).not.toMatch(/-\d{2}\.\ds\s+user_interaction/);
      expect(text1).toContain("<system-reminder>");
      const reminderMatches1 = text1.match(/Manual user interaction was detected on the device/g) ?? [];
      expect(reminderMatches1).toHaveLength(1);

      // 2. Next turn with NO new manual interaction does NOT repeat the reminder
      server.sessions.getActive()!.lastUiTreeFinishedAtMs = Date.now() - 1000;
      const turn2 = await tools.get("tea_run_code")!({
        description: "Untouched turn stays quiet",
        code: `const snap2 = await tea.uiTree(); inspect(snap2.page);`,
      });
      expect(turn2.isError).toBe(false);
      const text2 = textOf(turn2);
      expect(text2).not.toContain("user_interaction");
      expect(text2).not.toContain("<system-reminder>");

      // 3. Pure JS turn (no tea.* device call) still drains passive user interactions with zero pollSystemEvents I/O
      const pollCallsBefore = harness.pollSystemCalls.length;
      harness.pendingBufferedEvents.push({ hostEpochMs: Date.now() - 500, detail: "touch" });
      const turn3 = await tools.get("tea_run_code")!({
        description: "Pure JS inspection after manual touch",
        code: `inspect("reusing-cached-snap");`,
      });
      expect(turn3.isError).toBe(false);
      expect(harness.pollSystemCalls.length).toBe(pollCallsBefore);
      const text3 = textOf(turn3);
      expect(text3).toContain("user_interaction      touch");
      expect(text3).toContain("inspect               reusing-cached-snap");
      expect(text3).toContain("<system-reminder>");
      expect(text3).toContain("Manual user interaction was detected on the device");

      // 4. Trace records all 3 user_interaction events
      const traceLines = fs
        .readFileSync(runDir.tracePath(), "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const uiTraceEvents = traceLines.filter(
        (entry) => entry.type === "event" && entry.kind === "user_interaction",
      );
      expect(uiTraceEvents).toHaveLength(3);
      expect(uiTraceEvents.map((e) => e.detail)).toEqual(["touch", "key (back)", "touch"]);

      // 5. Platform-scoped API reference: Android documents user_interaction, iOS does not
      const androidRef = textOf(await tools.get("tea_get_api_reference")!({}));
      expect(androidRef).toContain("user_interaction");
      await tools.get("landing")!({ note: "done" });
      const iosRef = textOf(await tools.get("tea_get_api_reference")!({ platform: "ios-simulator" }));
      expect(iosRef).not.toContain("user_interaction");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it.each(["ios-simulator", "ios-device"] as const)(
    "returns app on %s uiTree/findElements/getCapabilities, omits app/page on screenshot without calling page(), keeps implicit parseTree(snap.tree) in iOS mode, and emits app_changed",
    async (iosVariant) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-ios-app-semantics-"));
    let activeBundle = "com.apple.Preferences";
    let pageCalls = 0;
    let pendingSignalEvents: Array<{ epochMs: number; kind: "notification"; pkg: string | null; component: null; pid: null; detail: string }> = [];
    let signalClockBiasMs = 0;
    const iosMock: DeviceProvider = {
      platform: iosVariant,
      capabilities: () => ({
        platform: iosVariant,
        supportedKeys: ["home", "enter", "backspace"],
        supportsAppEntry: false,
        supportsInputAppend: false,
        supportsElementRef: true,
      }),
      async prepare(requested?: string | null): Promise<PrepareResult> {
        return {
          connection: { serial: requested ?? "IOS-SIM-1", token: "tok-ios" },
          warnings: [],
        };
      },
      async deviceEpochMs(): Promise<number> {
        return Date.now();
      },
      async page(): Promise<string | null> {
        pageCalls += 1;
        return activeBundle;
      },
      async tree(): Promise<string> {
        return `[1179x2556 rotation=0]\n- Application app-id="${activeBundle}" [0,0][1179,2556]\n  - Button text="General" [60,300][1119,420]`;
      },
      async shot() {
        const bytes = await makePngBytes(120);
        return { bytes, meta: { width: 1179, height: 2556, format: "png" } };
      },
      async apps(): Promise<AppInfo[]> {
        return [{ appId: "com.apple.Preferences", name: "Settings" }];
      },
      async launch(_c: Connection, appId: string): Promise<string> {
        activeBundle = appId;
        return appId;
      },
      async stop(): Promise<void> {},
      async openUrl(_c: Connection, url: string): Promise<string> {
        return url;
      },
      async setClipboard(_c: Connection, text: string): Promise<string> {
        return `clipboard set (${text.length} chars)`;
      },
      async pressKey(_c: Connection, key: string): Promise<string> {
        return `key ${key}`;
      },
      async perform(_c: Connection, op: DeviceOp): Promise<string> {
        if (op === "find_elements") {
          return `[1179x2556 rotation=0]\n- Button text="General" [60,300][1119,420]`;
        }
        return JSON.stringify({ ok: true, detail: "ok" });
      },
      async waitTransient(): Promise<TransientWaitResult> {
        return { matched: false, timedOut: true, elapsedMs: 100 };
      },
      async uiSignals(): Promise<UiSignals> {
        const events = pendingSignalEvents.splice(0);
        return {
          nowEpochMs: Date.now() + signalClockBiasMs,
          keyboardVisible: false,
          activeApp: activeBundle,
          events,
        };
      },
      async pollCrashes() {
        return { reports: [], maxEpochMs: null };
      },
      async pollSystemEvents(_c, _since, _tracked, _baseline, envBaseline) {
        return {
          events: [],
          anrs: [],
          watchdogs: [],
          maxEpochMs: null,
          updatedEnv: envBaseline,
          discoveredPackages: [],
        };
      },
    };

    const server = new TeaServer({ sessions: new SessionManager(() => iosMock) });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: iosVariant,
        goal: "Verify iOS app and app_changed semantics",
        workspace_root: tmp,
      });
      expect(pre.isError).toBeFalsy();
      const preText = textOf(pre);
      expect(preText).toContain(`platform: ${iosVariant}`);
      expect(preText).toContain("app: com.apple.Preferences");
      expect(preText).not.toContain("\npage:");
      const { traceFile } = extractPreflightPaths(pre);

      const run1 = await tools.get("tea_run_code")!({
        description: "Verify iOS return shapes, implicit parseTree(snap.tree) omits Android flags, and app_changed emits on app switch",
        code: `
          const caps = await tea.getCapabilities();
          const snap = await tea.uiTree();
          const parsedFromRaw = parseTree(snap.tree);
          const btnFromRaw = parsedFromRaw.find((n) => n.text === "General");
          const parsed = parseTree(snap);
          const btn = parsed.find((n) => n.text === "General");
          const found = await tea.findElements({ matchText: "General" });
          const shot = await tea.screenshot();
          await tea.openApp("com.apple.mobilesafari");
          const afterSnap = await tea.uiTree();
          inspect({
            capsHasApp: "currentApp" in caps,
            capsHasPage: "currentPage" in caps,
            currentApp: caps.currentApp,
            snapApp: snap.app,
            snapHasPage: "page" in snap,
            foundApp: found.app,
            foundHasPage: "page" in found,
            shotHasApp: "app" in shot,
            shotHasPage: "page" in shot,
            shotKeys: Object.keys(shot).sort(),
            afterApp: afterSnap.app,
            btnHasClickable: btn ? ("clickable" in btn) : null,
            rawBtnHasClickable: btnFromRaw ? ("clickable" in btnFromRaw) : null,
          });
        `,
      });
      expect(run1.isError, textOf(run1)).toBe(false);
      const out1 = textOf(run1);
      expect(out1).toContain("capsHasApp: true");
      expect(out1).toContain("capsHasPage: false");
      expect(out1).toContain("currentApp: 'com.apple.Preferences'");
      expect(out1).toContain("snapApp: 'com.apple.Preferences'");
      expect(out1).toContain("snapHasPage: false");
      expect(out1).toContain("foundApp: 'com.apple.Preferences'");
      expect(out1).toContain("foundHasPage: false");
      expect(out1).toContain("shotHasApp: false");
      expect(out1).toContain("shotHasPage: false");
      expect(out1).toContain("[ 'format', 'height', 'savedPath', 'width' ]");
      expect(out1).toContain("afterApp: 'com.apple.mobilesafari'");
      expect(out1).toContain("btnHasClickable: false");
      expect(out1).toContain("rawBtnHasClickable: false");
      expect(out1).toContain("app_changed           com.apple.Preferences -> com.apple.mobilesafari");
      expect(out1).not.toContain("page_changed");
      // preflight refreshPage (1) + 2 uiTree calls (plain string fallback = 2) = 3; screenshot() did NOT call page()
      expect(pageCalls).toBe(3);

      // Verify dedicated screenshot-only run makes 0 provider.page() calls while trace still carries session.currentApp
      const pageCallsBeforeShot = pageCalls;
      const shotOnlyRun = await tools.get("tea_run_code")!({
        description: "Verify screenshot() makes zero provider.page() calls",
        code: `
          const s2 = await tea.screenshot();
          inspect({ hasApp: "app" in s2, hasPage: "page" in s2, w: s2.width, h: s2.height });
        `,
      });
      expect(shotOnlyRun.isError, textOf(shotOnlyRun)).toBe(false);
      expect(pageCalls).toBe(pageCallsBeforeShot);
      expect(textOf(shotOnlyRun)).toContain("hasApp: false, hasPage: false, w: 1179, h: 2556");
      const traceAfterShot = fs
        .readFileSync(path.join(tmp, traceFile), "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const shotTraceRows = traceAfterShot.filter((r) => r.op === "screenshot");
      expect(shotTraceRows.at(-1)?.app).toBe("com.apple.mobilesafari");

      // Mid-run app_changed observed via uiTree() must be stamped BEFORE a later notification (not at end-of-run nowEpochMs)
      const run2BaseMs = Date.now();
      signalClockBiasMs = 2000;
      pendingSignalEvents.push({
        epochMs: run2BaseMs + 1200,
        kind: "notification",
        pkg: "com.apple.mobilesafari",
        component: null,
        pid: null,
        detail: '[com.apple.mobilesafari] "Loaded"',
      });
      const run2 = await tools.get("tea_run_code")!({
        description: "Verify mid-run observed app_changed timestamp precedes later notification",
        code: `
          await tea.openApp("com.example.Notes");
          await tea.uiTree();
        `,
      });
      expect(run2.isError, textOf(run2)).toBe(false);
      const out2 = textOf(run2);
      const appChangedIdx = out2.indexOf("app_changed           com.apple.mobilesafari -> com.example.Notes");
      const notifIdx = out2.indexOf('notification          [com.apple.mobilesafari] "Loaded"');
      expect(appChangedIdx).toBeGreaterThan(-1);
      expect(notifIdx).toBeGreaterThan(appChangedIdx);

      // trace.jsonl method entries on iOS must emit `app` consistently (never `page`)
      const traceRows = fs
        .readFileSync(path.join(tmp, traceFile), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const methodRows = traceRows.filter(
        (r) => r.type === "action" || r.type === "observe" || r.type === "inspect",
      );
      expect(methodRows.length).toBeGreaterThan(0);
      for (const row of methodRows) {
        expect("app" in row, `iOS trace row for ${String(row.op)} must include app`).toBe(true);
        expect("page" in row, `iOS trace row for ${String(row.op)} must omit page`).toBe(false);
      }

      // Landing closing reminder must guide result.md to record OS family `platform=ios` and report `device:`
      const landRes = await tools.get("landing")!({ reason: "completed", note: "done" });
      expect(landRes.isError).not.toBe(true);
      expect(textOf(landRes)).toContain("device: IOS-SIM-1");
      expect(textOf(landRes)).toContain("platform=ios");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("uses atomic tree().page without calling provider.page(), records app_changed, and honors explicit null page", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-atomic-tree-"));
    let staleStateApp: string | null = "com.apple.mobilesafari";
    let atomicTreeApp: string | null | undefined = "com.apple.springboard";
    let pageCalls = 0;
    let treeCalls = 0;

    const iosMock: DeviceProvider = {
      platform: "ios-simulator",
      capabilities: () => ({
        platform: "ios-simulator",
        supportedKeys: ["home", "enter", "backspace"],
        supportsAppEntry: false,
        supportsInputAppend: false,
        supportsElementRef: true,
      }),
      async prepare(requested?: string | null): Promise<PrepareResult> {
        return {
          connection: { serial: requested ?? "IOS-SIM-ATOMIC", token: "tok-atomic" },
          warnings: [],
        };
      },
      async deviceEpochMs(): Promise<number> {
        return Date.now();
      },
      async page(): Promise<string | null> {
        pageCalls += 1;
        return staleStateApp;
      },
      async tree() {
        treeCalls += 1;
        const appAttr = atomicTreeApp ? ` app-id="${atomicTreeApp}"` : "";
        return {
          tree: `[1179x2556 rotation=0]\n- Application${appAttr} [0,0][1179,2556]\n  - Button text="Home" [60,300][400,420]`,
          ...(atomicTreeApp !== undefined ? { page: atomicTreeApp } : {}),
        };
      },
      async shot() {
        const bytes = await makePngBytes(120);
        return { bytes, meta: { width: 1179, height: 2556, format: "png" } };
      },
      async apps(): Promise<AppInfo[]> {
        return [{ appId: "com.apple.mobilesafari", name: "Safari" }];
      },
      async launch(_c: Connection, appId: string): Promise<string> {
        return appId;
      },
      async stop(): Promise<void> {},
      async openUrl(_c: Connection, url: string): Promise<string> {
        return url;
      },
      async setClipboard(_c: Connection, text: string): Promise<string> {
        return `clipboard set (${text.length} chars)`;
      },
      async pressKey(_c: Connection, key: string): Promise<string> {
        return `key ${key}`;
      },
      async perform(): Promise<string> {
        return JSON.stringify({ ok: true, detail: "ok" });
      },
      async waitTransient(): Promise<TransientWaitResult> {
        return { matched: false, timedOut: true, elapsedMs: 100 };
      },
      async uiSignals(): Promise<UiSignals> {
        return {
          nowEpochMs: Date.now(),
          keyboardVisible: false,
          activeApp: atomicTreeApp ?? staleStateApp,
          events: [],
        };
      },
      async pollCrashes() {
        return { reports: [], maxEpochMs: null };
      },
      async pollSystemEvents(_c, _since, _tracked, _baseline, envBaseline) {
        return {
          events: [],
          anrs: [],
          watchdogs: [],
          maxEpochMs: null,
          updatedEnv: envBaseline,
          discoveredPackages: [],
        };
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => iosMock),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify atomic tree().page skips redundant page()",
        workspace_root: tmp,
      });
      expect(pre.isError).toBeFalsy();
      const pageCallsAfterPreflight = pageCalls;
      expect(pageCallsAfterPreflight).toBe(1);

      // 1. tree() supplies page="com.apple.springboard" while stale page() would return "com.apple.mobilesafari"
      const run1 = await tools.get("tea_run_code")!({
        description: "Verify atomic tree().page avoids redundant page() and emits app_changed",
        code: `
          const snap = await tea.uiTree();
          inspect({ app: snap.app });
        `,
      });
      expect(run1.isError, textOf(run1)).toBe(false);
      const out1 = textOf(run1);
      expect(out1).toContain("app: 'com.apple.springboard'");
      expect(out1).toContain("app_changed           com.apple.mobilesafari -> com.apple.springboard");
      expect(treeCalls).toBe(1);
      expect(pageCalls).toBe(pageCallsAfterPreflight);

      // 2. Explicit page: null from tree() is authoritative and still skips provider.page()
      atomicTreeApp = null;
      const run2 = await tools.get("tea_run_code")!({
        description: "Verify explicit null page from tree() does not fall back to provider.page()",
        code: `
          const snap = await tea.uiTree();
          inspect({ app: snap.app });
        `,
      });
      expect(run2.isError, textOf(run2)).toBe(false);
      expect(textOf(run2)).toContain("app: null");
      expect(treeCalls).toBe(2);
      expect(pageCalls).toBe(pageCallsAfterPreflight);

      // 3. When tree() omits page (undefined), uiTree() falls back to provider.page()
      atomicTreeApp = undefined;
      staleStateApp = "com.example.FallbackApp";
      const run3 = await tools.get("tea_run_code")!({
        description: "Verify missing page in tree() falls back to provider.page()",
        code: `
          const snap = await tea.uiTree();
          inspect({ app: snap.app });
        `,
      });
      expect(run3.isError, textOf(run3)).toBe(false);
      expect(textOf(run3)).toContain("app: 'com.example.FallbackApp'");
      expect(treeCalls).toBe(3);
      expect(pageCalls).toBe(pageCallsAfterPreflight + 1);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it.each(["ios-simulator", "ios-device"] as const)(
    "enforces stateless iOS-only isAccessibilityReady(appIdOrOpts?), zero target_app smuggling, foreground app_not_ready propagation, and zero uiTree throttle interference (%s)",
    async (iosVariant) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-ios-readiness-"));
      let activeBundle = "com.apple.springboard";
      let appReady = false;
      const readinessCalls: Array<string | null | undefined> = [];
      let treeCallCount = 0;
      const performCalls: Array<{ op: DeviceOp; body: Record<string, unknown> }> = [];

      const makeMockProvider = (platform: TargetPlatform): DeviceProvider => {
        if (platform === "android") {
          return {
            platform: "android",
            capabilities: () => ({
              platform: "android",
              supportedKeys: ["home", "enter", "backspace", "paste", "back", "recents", "notifications"],
              supportsAppEntry: true,
              supportsInputAppend: true,
              supportsElementRef: false,
            }),
            async prepare(): Promise<PrepareResult> {
              return { connection: { serial: "AND-1", token: "tok-and" }, warnings: [] };
            },
            async deviceEpochMs() {
              return Date.now();
            },
            async page() {
              return "com.demo/.MainActivity";
            },
            async tree() {
              return '[1080x2400 rotation=0]\n- TextView text="Home" [0,0][100,100]';
            },
            async shot() {
              return { bytes: await makePngBytes(60), meta: { width: 1080, height: 2400, format: "png" } };
            },
            async apps() {
              return [];
            },
            async launch(_c, appId) {
              return appId;
            },
            async stop() {},
            async openUrl(_c, url) {
              return url;
            },
            async setClipboard(_c, text) {
              return `clipboard set (${text.length} chars)`;
            },
            async pressKey(_c, key) {
              return `key ${key}`;
            },
            async perform(_c, op, body) {
              performCalls.push({ op, body });
              return JSON.stringify({ ok: true, detail: "ok" });
            },
            async waitTransient() {
              return { matched: false, timedOut: true, elapsedMs: 10 };
            },
            async uiSignals() {
              return { nowEpochMs: Date.now(), keyboardVisible: false, events: [] };
            },
            async pollCrashes() {
              return { reports: [], maxEpochMs: null };
            },
            async pollSystemEvents(_c, _s, _t, _l, envBaseline) {
              return {
                events: [],
                anrs: [],
                watchdogs: [],
                maxEpochMs: null,
                updatedEnv: envBaseline,
                discoveredPackages: [],
              };
            },
          };
        }

        return {
          platform,
          capabilities: () => ({
            platform,
            supportedKeys: ["home", "enter", "backspace"],
            supportsAppEntry: false,
            supportsInputAppend: false,
            supportsElementRef: true,
          }),
          async prepare(): Promise<PrepareResult> {
            return { connection: { serial: "IOS-READY-1", token: "tok-ios" }, warnings: [] };
          },
          async deviceEpochMs() {
            return Date.now();
          },
          async page() {
            return activeBundle;
          },
          async isAccessibilityReady(_c, targetAppId) {
            readinessCalls.push(targetAppId);
            if (!appReady) {
              return {
                ready: false,
                app: null,
                detail: `Waiting for ${targetAppId ?? activeBundle} accessibility server.`,
              };
            }
            const resolvedApp = targetAppId ?? activeBundle;
            activeBundle = resolvedApp;
            return { ready: true, app: resolvedApp };
          },
          async tree() {
            treeCallCount += 1;
            if (!appReady) {
              throw DeviceError.failure(
                "app_not_ready",
                `Foreground app ${activeBundle} is still starting.`,
              );
            }
            return {
              tree: `[1179x2556 rotation=0]\n- Application app-id="${activeBundle}" [0,0][1179,2556]\n  - Button id="list" text="Ready" [40,200][1100,1200]`,
              page: activeBundle,
            };
          },
          async shot() {
            return { bytes: await makePngBytes(60), meta: { width: 1179, height: 2556, format: "png" } };
          },
          async apps() {
            return [];
          },
          async launch(_c, appId) {
            activeBundle = appId;
            return appId;
          },
          async stop() {},
          async openUrl(_c, url) {
            return url;
          },
          async setClipboard(_c, text) {
            return `clipboard set (${text.length} chars)`;
          },
          async pressKey(_c, key) {
            return `key ${key}`;
          },
          async perform(_c, op, body) {
            performCalls.push({ op, body });
            if (
              !appReady &&
              (op === "find_elements" ||
                op === "click_element" ||
                op === "long_press" ||
                op === "resolve_ref")
            ) {
              throw DeviceError.failure(
                "app_not_ready",
                `Foreground app ${activeBundle} is still starting.`,
              );
            }
            if (op === "find_elements") {
              return `[1179x2556 rotation=0]\n- Button id="list" text="Ready" [40,200][1100,1200]`;
            }
            if (op === "resolve_ref") {
              return JSON.stringify({
                ok: true,
                bounds: { left: 40, top: 200, right: 1100, bottom: 1200 },
              });
            }
            return JSON.stringify({ ok: true, detail: "ok" });
          },
          async waitTransient() {
            return { matched: false, timedOut: true, elapsedMs: 10 };
          },
          async uiSignals() {
            return {
              nowEpochMs: Date.now(),
              keyboardVisible: false,
              activeApp: activeBundle,
              events: [],
            };
          },
          async pollCrashes() {
            return { reports: [], maxEpochMs: null };
          },
          async pollSystemEvents(_c, _s, _t, _l, envBaseline) {
            return {
              events: [],
              anrs: [],
              watchdogs: [],
              maxEpochMs: null,
              updatedEnv: envBaseline,
              discoveredPackages: [],
            };
          },
        };
      };

      const server = new TeaServer({
        sessions: new SessionManager((platform) => makeMockProvider(platform)),
      });
      const tools = createDirectToolHandlers(server);

      try {
        // 1. Offline: getCapabilities omits isAccessibilityReady; calling it throws session_missing
        const offlineRes = await tools.get("tea_run_code")!({
          description: "Check offline capabilities and session_missing on isAccessibilityReady",
          code: `
            const caps = await tea.getCapabilities();
            let errCode = "";
            try { await tea.isAccessibilityReady(); } catch (e) { errCode = (e as { code?: string }).code ?? ""; }
            inspect({ hasMethod: caps.methods.includes("isAccessibilityReady"), errCode });
          `,
        });
        expect(offlineRes.isError, textOf(offlineRes)).toBe(false);
        expect(textOf(offlineRes)).toContain("hasMethod: false");
        expect(textOf(offlineRes)).toContain("errCode: 'session_missing'");

        // 2. Android: getCapabilities omits isAccessibilityReady; calling it throws invalid_argument
        await tools.get("preflight")!({
          platform: "android",
          goal: "Verify Android omits isAccessibilityReady",
          workspace_root: tmp,
        });
        const androidRes = await tools.get("tea_run_code")!({
          description: "Verify Android rejection and no pendingLaunchAppId on Session",
          code: `
            const caps = await tea.getCapabilities();
            let errMsg = "";
            let errCode = "";
            try {
              await tea.isAccessibilityReady();
            } catch (e) {
              errCode = (e as { code?: string }).code ?? "";
              errMsg = (e as Error).message;
            }
            await tea.openApp("com.demo");
            await tea.findElements({ matchText: "Home" });
            inspect({ hasMethod: caps.methods.includes("isAccessibilityReady"), errCode, errMsg });
          `,
        });
        expect(androidRes.isError, textOf(androidRes)).toBe(false);
        expect(textOf(androidRes)).toContain("hasMethod: false");
        expect(textOf(androidRes)).toContain("errCode: 'invalid_argument'");
        expect(textOf(androidRes)).toContain("is only supported on iOS platforms");
        expect("pendingLaunchAppId" in server.sessions.getActive()!).toBe(false);
        expect(performCalls.find((p) => p.op === "find_elements")?.body.target_app).toBeUndefined();
        performCalls.length = 0;

        // 3. iOS: capabilities include isAccessibilityReady, strict optional appId validation, zero target_app smuggling
        const iosPre = await tools.get("preflight")!({
          platform: iosVariant,
          goal: "Verify stateless iOS readiness and optional appId validation",
          workspace_root: tmp,
        });
        expect(iosPre.isError).toBeFalsy();
        expect("pendingLaunchAppId" in server.sessions.getActive()!).toBe(false);
        const { traceFile } = extractPreflightPaths(iosPre);

        const validationRun = await tools.get("tea_run_code")!({
          description: "Verify isAccessibilityReady optional appId forms and invalid argument rejections",
          code: `
            const caps = await tea.getCapabilities();
            const argErrors: Record<string, string> = {};
            const cap = async (k: string, fn: () => Promise<unknown>) => {
              try { await fn(); argErrors[k] = "OK"; } catch (e) { argErrors[k] = (e as { code?: string }).code ?? "ERR"; }
            };
            await cap("emptyStr", () => tea.isAccessibilityReady(""));
            await cap("blankStr", () => tea.isAccessibilityReady("   "));
            await cap("spaceStr", () => tea.isAccessibilityReady("com.example App"));
            await cap("emptyObjApp", () => tea.isAccessibilityReady({ appId: "" }));
            await cap("spaceObjApp", () => tea.isAccessibilityReady({ appId: "com.a b" }));
            await cap("numObjApp", () => (tea.isAccessibilityReady as (a?: unknown) => Promise<unknown>)({ appId: 123 }));
            await cap("unknownKey", () => (tea.isAccessibilityReady as (a?: unknown) => Promise<unknown>)({ target_app: "com.a" }));
            await cap("nullArg", () => (tea.isAccessibilityReady as (a?: unknown) => Promise<unknown>)(null));
            await cap("numArg", () => (tea.isAccessibilityReady as (a?: unknown) => Promise<unknown>)(42));
            await cap("boolArg", () => (tea.isAccessibilityReady as (a?: unknown) => Promise<unknown>)(true));
            await cap("arrArg", () => (tea.isAccessibilityReady as (a?: unknown) => Promise<unknown>)(["com.a"]));
            await cap("extraArg", () => (tea.isAccessibilityReady as (...a: unknown[]) => Promise<unknown>)(undefined, "x"));
            await cap("twoArgs", () => (tea.isAccessibilityReady as (...a: unknown[]) => Promise<unknown>)("com.a", "com.b"));

            const okZero = await tea.isAccessibilityReady();
            const okUndef = await (tea.isAccessibilityReady as (a?: unknown) => Promise<unknown>)(undefined);
            const okEmptyObj = await tea.isAccessibilityReady({});
            const okStr = await tea.isAccessibilityReady("  com.example.StrApp  ");
            const okObj = await tea.isAccessibilityReady({ appId: "com.example.ObjApp" });
            inspect({ hasMethod: caps.methods.includes("isAccessibilityReady"), argErrors, okZero, okUndef, okEmptyObj, okStr, okObj });
          `,
        });
        expect(validationRun.isError, textOf(validationRun)).toBe(false);
        const valOut = textOf(validationRun);
        expect(valOut).toContain("hasMethod: true");
        for (const key of [
          "emptyStr",
          "blankStr",
          "spaceStr",
          "emptyObjApp",
          "spaceObjApp",
          "numObjApp",
          "unknownKey",
          "nullArg",
          "numArg",
          "boolArg",
          "arrArg",
          "extraArg",
          "twoArgs",
        ]) {
          expect(valOut).toContain(`${key}: 'invalid_argument'`);
        }
        expect(readinessCalls).toEqual([
          null,
          null,
          null,
          "com.example.StrApp",
          "com.example.ObjApp",
        ]);

        // Cold launch: unready foreground fails fast with app_not_ready; zero target_app sent anywhere
        readinessCalls.length = 0;
        treeCallCount = 0;
        performCalls.length = 0;
        appReady = false;
        const coldStartBefore = Date.now();
        const coldRun = await tools.get("tea_run_code")!({
          description: "Verify cold-launch app_not_ready without target_app smuggling while screenshot/coords remain usable",
          code: `
            await tea.openApp("com.example.ColdApp");
            const r1 = await tea.isAccessibilityReady("com.example.ColdApp");
            const r2 = await tea.isAccessibilityReady({ appId: "com.example.ColdApp" });

            const notReadyCodes: Record<string, string> = {};
            const checkNotReady = async (name: string, fn: () => Promise<unknown>) => {
              try { await fn(); notReadyCodes[name] = "DID_NOT_THROW"; } catch (e) {
                const err = e as Error & { code?: string };
                notReadyCodes[name] = (err.code ?? "") + ":" + (err.message.includes("tea.isAccessibilityReady(appId?)") ? "hint" : "no-hint");
              }
            };
            await checkNotReady("uiTree", () => tea.uiTree());
            await checkNotReady("findElements", () => tea.findElements({ matchText: "Ready" }));
            await checkNotReady("clickSelector", () => tea.click({ matchText: "Ready" }));
            await checkNotReady("clickRef", () => tea.click({ ref: "@e1" }));
            await checkNotReady("longPressSelector", () => tea.click({ matchText: "Ready", longPress: true }));
            await checkNotReady("swipeWithinSelector", () => tea.swipe({ direction: "up", within: { matchId: "list" } }));
            await checkNotReady("swipeWithinRef", () => tea.swipe({ direction: "up", within: { ref: "@e1" } }));

            // Unblocked operations during cold launch
            const shot = await tea.screenshot();
            const coordClick = await tea.click([120, 240]);
            const rawInput = await tea.typeText("abc");
            const enterKey = await tea.pressKey("enter");
            inspect({ r1, r2, notReadyCodes, shotW: shot.width, coordOk: coordClick.dispatched, rawInputOk: rawInput.dispatched, enterOk: enterKey.dispatched });
          `,
        });
        const coldElapsedMs = Date.now() - coldStartBefore;
        expect(coldRun.isError, textOf(coldRun)).toBe(false);
        const coldOut = textOf(coldRun);
        expect(coldOut).toContain("ready: false");
        expect(coldOut).toContain("uiTree: 'app_not_ready:hint'");
        expect(coldOut).toContain("findElements: 'app_not_ready:hint'");
        expect(coldOut).toContain("clickSelector: 'app_not_ready:hint'");
        expect(coldOut).toContain("clickRef: 'app_not_ready:hint'");
        expect(coldOut).toContain("longPressSelector: 'app_not_ready:hint'");
        expect(coldOut).toContain("swipeWithinSelector: 'app_not_ready:hint'");
        expect(coldOut).toContain("swipeWithinRef: 'app_not_ready:hint'");
        expect(coldOut).toContain("shotW: 1179");
        expect(coldOut).toContain("coordOk: true");
        expect(coldOut).toContain("rawInputOk: true");
        expect(coldOut).toContain("enterOk: true");
        expect(coldOut).toMatch(/isAccessibilityReady x2 ready=false \(\d+\.\ds\)/);
        expect(coldOut).not.toContain("uiTree throttle");
        expect(readinessCalls).toEqual(["com.example.ColdApp", "com.example.ColdApp"]);
        expect(treeCallCount).toBe(1);
        expect(performCalls.every((p) => !("target_app" in p.body))).toBe(true);
        expect(performCalls.find((p) => p.op === "type_text")?.body).toEqual({ text: "abc" });
        expect(server.sessions.getActive()?.lastUiTreeFinishedAtMs).toBeNull();
        expect(coldElapsedMs).toBeLessThan(2000);

        // App becomes ready: isAccessibilityReady(appId) updates currentApp and immediate uiTree() has zero throttle delay
        appReady = true;
        readinessCalls.length = 0;
        treeCallCount = 0;
        const readyRun = await tools.get("tea_run_code")!({
          description: "Verify ready: true updates currentApp and uiTree runs without throttle",
          code: `
            const rReady = await tea.isAccessibilityReady("com.example.ColdApp");
            const t0 = Date.now();
            const snap = await tea.uiTree();
            const treeMs = Date.now() - t0;
            const pollStart = Date.now();
            const rAfterTree1 = await tea.isAccessibilityReady();
            const rAfterTree2 = await tea.isAccessibilityReady();
            const pollMs = Date.now() - pollStart;
            inspect({ rReady, snapApp: snap.app, treeMs, pollMs, rAfterTree1, rAfterTree2 });
          `,
        });
        expect(readyRun.isError, textOf(readyRun)).toBe(false);
        const readyOut = textOf(readyRun);
        expect(readyOut).toContain("ready: true");
        expect(readyOut).toContain("snapApp: 'com.example.ColdApp'");
        expect(readyOut).toContain("isAccessibilityReady  ready=true (com.example.ColdApp)");
        expect(readyOut).not.toContain("uiTree throttle");
        expect(readyOut).not.toContain("minimum interval 500ms");
        expect(readinessCalls).toEqual(["com.example.ColdApp", null, null]);
        expect(treeCallCount).toBe(1);

        // Verify trace.jsonl records isAccessibilityReady with `appId` (never `target_app`)
        const traceRows = fs
          .readFileSync(path.join(tmp, traceFile), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const readyTraceRows = traceRows.filter((row) => row.op === "isAccessibilityReady");
        expect(readyTraceRows.length).toBeGreaterThanOrEqual(8);
        expect(readyTraceRows.every((row) => row.type === "observe")).toBe(true);
        const okReadyRows = readyTraceRows.filter((row) => row.ok === true);
        expect(okReadyRows.length).toBeGreaterThanOrEqual(8);
        expect(
          okReadyRows.every(
            (row) =>
              typeof row.args === "object" &&
              row.args !== null &&
              !("target_app" in (row.args as Record<string, unknown>)),
          ),
        ).toBe(true);
        expect(
          readyTraceRows.some(
            (row) => (row.args as { appId?: string } | undefined)?.appId === "com.example.ColdApp",
          ),
        ).toBe(true);
        expect(
          readyTraceRows.some(
            (row) =>
              (row.result as { ready?: boolean } | undefined)?.ready === true &&
              row.app === "com.example.ColdApp",
          ),
        ).toBe(true);
      } finally {
        await server.dispose();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it("propagates helper warnings from click/longPress/swipe and ambiguous swipe({ within }) into ActionResult, trace.jsonl, and timeline:", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-warnings-"));
    const harness = createMockHarness();
    const clickWarning =
      'ambiguous: matched 2 elements (text="Submit"); acted on matchIndex=0 by default. Narrow selector or specify matchIndex if another target was intended.';
    const longPressWarning =
      'ambiguous: matched 3 elements (label="Item"); acted on matchIndex=0 by default. Narrow selector or specify matchIndex if another target was intended.';

    const basePerform = harness.provider.perform.bind(harness.provider);
    harness.provider.perform = async (c, op, body) => {
      if (op === "click_element") {
        harness.performs.push({ op, body });
        return JSON.stringify({ ok: true, detail: "clicked", warning: clickWarning });
      }
      if (op === "long_press") {
        harness.performs.push({ op, body });
        return JSON.stringify({ ok: true, detail: "long-pressed", warning: longPressWarning });
      }
      if (op === "find_elements") {
        harness.performs.push({ op, body });
        const sel = body.selector as { index?: number | null };
        if (sel?.index === 0) {
          return `[1080x2400 rotation=0]\n- RecyclerView id="list" [0,200][1080,1000]`;
        }
        return [
          "[1080x2400 rotation=0]",
          '- RecyclerView id="list" [0,200][1080,1000]',
          '- RecyclerView id="list" [0,1100][1080,1900]',
        ].join("\n");
      }
      return basePerform(c, op, body);
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => harness.provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Verify helper action warnings and swipe within ambiguity warning",
        workspace_root: tmp,
      });
      const traceMatch = /Trace log: ([^\n]+)/.exec(textOf(pre));
      expect(traceMatch).toBeTruthy();
      const traceFile = traceMatch![1]!.trim();

      const res = await tools.get("tea_run_code")!({
        description: "Verify warning propagation on click, longPress, and swipe within",
        code: `
          const cRes = await tea.click({ matchText: "Submit" });
          const lpRes = await tea.click({ matchLabel: "Item", longPress: true });
          const swAmbRes = await tea.swipe({ direction: "up", within: { matchId: "list" } });
          const swIdxRes = await tea.swipe({ direction: "up", within: { matchId: "list", matchIndex: 0 } });
          inspect({ cRes, lpRes, swAmbRes, swIdxRes });
        `,
      });
      expect(res.isError, textOf(res)).toBe(false);
      const out = textOf(res);

      // ActionResult.warning + timeline: [warning: ...]
      expect(out).toContain(`[warning: ${clickWarning}]`);
      expect(out).toContain(`[warning: ${longPressWarning}]`);
      expect(out).toContain(
        '[warning: ambiguous: matched 2 elements (id="list"); acted on matchIndex=0 by default. Narrow selector or specify matchIndex if another target was intended.]',
      );
      // Explicit matchIndex produces NO warning
      expect(out).toMatch(/swIdxRes: \{ dispatched: true, detail: 'ok' \}/);

      // Verify trace.jsonl captures top-level warning without truncating at 120 chars
      const traceRows = fs
        .readFileSync(path.join(tmp, traceFile), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const clickRow = traceRows.find((r) => r.op === "click" && r.warning === clickWarning);
      const longPressRow = traceRows.find((r) => r.op === "click" && r.warning === longPressWarning);
      const swipeAmbRow = traceRows.find(
        (r) => r.op === "swipe" && typeof r.warning === "string" && r.warning.includes("ambiguous: matched 2 elements"),
      );
      const swipeIdxRow = traceRows.find(
        (r) => r.op === "swipe" && r.warning === undefined,
      );
      expect(clickRow).toBeDefined();
      expect(longPressRow).toBeDefined();
      expect(swipeAmbRow).toBeDefined();
      expect(swipeIdxRow).toBeDefined();
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("enforces strict click timeoutMs 0..500ms validation + trace args logging, platform-aware typeText 2nd-arg error, and rejects stray 2nd args on openApp/pressKey", async () => {
    for (const platform of ["android", "ios-simulator"] as const) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `tea-repl-args-${platform}-`));
      const harness = createMockHarness();
      const provider: DeviceProvider =
        platform === "android"
          ? harness.provider
          : {
              ...harness.provider,
              platform,
              capabilities: () => ({
                platform,
                supportedKeys: ["home", "enter", "backspace"],
                supportsAppEntry: false,
                supportsInputAppend: false,
                supportsElementRef: true,
              }),
            };
      const server = new TeaServer({
        sessions: new SessionManager(() => provider),
      });
      const tools = createDirectToolHandlers(server);

      try {
        const pre = await tools.get("preflight")!({
          platform,
          goal: `Verify selector click timeout and stray 2nd-arg guards on ${platform}`,
          workspace_root: tmp,
        });
        const { traceFile } = extractPreflightPaths(pre);

        const res = await tools.get("tea_run_code")!({
          description: "Verify strict click timeout bounds, trace logging, and stray 2nd argument rejections",
          code: `
            await tea.click({ matchText: "Default" });
            await tea.click({ matchText: "ExplicitZero", timeoutMs: 0 });
            await tea.click({ matchText: "Explicit", timeoutMs: 300 });
            await tea.click({ matchText: "ExplicitMax", timeoutMs: 500, longPress: true });

            const capture = async (fn: () => Promise<unknown>) => {
              try {
                await fn();
                return { code: "NO_ERROR", message: "" };
              } catch (err) {
                const e = err as Error & { code?: string };
                return { code: e.code ?? "NONE", message: e.message };
              }
            };

            const timeoutTooHigh = await capture(() => tea.click({ matchText: "High", timeoutMs: 501 }));
            const timeoutWayHigh = await capture(() => tea.click({ matchText: "WayHigh", timeoutMs: 2500 }));
            const timeoutNegative = await capture(() => tea.click({ matchText: "Low", timeoutMs: -50 }));
            const timeoutFloat = await capture(() => tea.click({ matchText: "Float", timeoutMs: 12.5 }));
            const timeoutNaN = await capture(() => tea.click({ matchText: "NaN", timeoutMs: Number.NaN }));
            const longPressTimeoutHigh = await capture(() => tea.click({ matchText: "LPHigh", longPress: true, timeoutMs: 900 }));
            const typeTextObjSecond = await capture(() => (tea.typeText as any)({ text: "a" }, {}));
            const openAppObjSecond = await capture(() => (tea.openApp as any)({ appId: "com.example.demo" }, {}));
            const pressKeyObjSecond = await capture(() => (tea.pressKey as any)({ key: "home" }, {}));
            inspect({
              timeoutTooHigh,
              timeoutWayHigh,
              timeoutNegative,
              timeoutFloat,
              timeoutNaN,
              longPressTimeoutHigh,
              typeTextObjSecond,
              openAppObjSecond,
              pressKeyObjSecond,
            });
          `,
        });

        expect(res.isError, textOf(res)).toBe(false);
        const clickTimeouts = harness.performs
          .filter((c) => c.op === "click_element" || c.op === "long_press")
          .map((c) => c.body.timeout_ms);
        expect(clickTimeouts).toEqual([0, 0, 300, 500]);

        const traceRows = fs
          .readFileSync(path.join(tmp, traceFile), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        const okClicks = traceRows.filter((r) => r.op === "click" && r.ok === true);
        expect(okClicks).toHaveLength(4);
        expect("timeoutMs" in (okClicks[0]!.args as Record<string, unknown>)).toBe(false);
        expect((okClicks[1]!.args as Record<string, unknown>).timeoutMs).toBe(0);
        expect((okClicks[2]!.args as Record<string, unknown>).timeoutMs).toBe(300);
        expect((okClicks[3]!.args as Record<string, unknown>).timeoutMs).toBe(500);

        const out = textOf(res);
        expect(out).toContain("typeTextObjSecond: {");
        expect(out).toContain("openAppObjSecond: {");
        expect(out).toContain("pressKeyObjSecond: {");
        expect(out.match(/code: 'invalid_argument'/g) ?? []).toHaveLength(9);

        if (platform === "android") {
          expect(out).toContain("tea.typeText(text, { append })");
          expect(out).toContain("tea.openApp(appId, { entry })");
        } else {
          expect(out).not.toContain("{ append }");
          expect(out).not.toContain("{ entry }");
          expect(out).toContain("tea.typeText(text)");
          expect(out).toContain("tea.openApp(appId)");
        }
        expect(out).toContain("tea.pressKey(key, { count })");
      } finally {
        await server.dispose();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  }, 30_000);

  it("supports iOS @eN short-ref click/longPress, stale_element recovery, and strict platform/format/mutual-exclusivity validation", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-repl-ios-ref-"));
    const androidHarness = createMockHarness();
    const iosHarness = createMockHarness();
    const iosPerform = iosHarness.provider.perform.bind(iosHarness.provider);
    let staleNextRef = false;
    const iosProvider: DeviceProvider = {
      ...iosHarness.provider,
      platform: "ios-simulator",
      capabilities: () => ({
        platform: "ios-simulator",
        supportedKeys: ["home", "enter", "backspace"],
        supportsAppEntry: false,
        supportsInputAppend: false,
        supportsElementRef: true,
      }),
      tree: async () => ({
        tree: [
          "[1206x2622 rotation=0]",
          '- @e1 Application app-id="com.example.Wallet" [0,0][1206,2622]',
          '  - @e9 Link text="Diamonds" [798,315][1011,375]',
          '  - StaticText text="Plain" [40,400][200,450]',
        ].join("\n"),
        page: "com.example.Wallet",
      }),
      perform: async (c, op, body) => {
        if (staleNextRef && (op === "click_element" || op === "long_press" || op === "resolve_ref")) {
          staleNextRef = false;
          throw DeviceError.failure(
            "stale_element",
            `Element '${String(body.ref)}' is no longer present or visible in the current UI.`,
          );
        }
        if (op === "resolve_ref") {
          await iosPerform(c, op, body);
          return JSON.stringify({
            ok: true,
            ref: body.ref,
            bounds: { left: 0, top: 1000, right: 1200, bottom: 1300 },
            detail: `resolved ${String(body.ref)} type=ScrollView bounds=[0,1000][1200,1300]`,
          });
        }
        return iosPerform(c, op, body);
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager((platform) =>
        platform === "android" ? androidHarness.provider : iosProvider,
      ),
    });
    const tools = createDirectToolHandlers(server);

    try {
      // 1. Android strictly rejects ref targeting
      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify Android rejects ref targeting",
        workspace_root: tmp,
      });
      const androidRes = await tools.get("tea_run_code")!({
        description: "Verify Android rejects ref click and swipe within ref",
        code: `
          const cap = async (fn: () => Promise<unknown>) => {
            try {
              await fn();
              return { code: "", msg: "" };
            } catch (err) {
              const e = err as Error & { code?: string };
              return { code: e.code ?? "", msg: e.message };
            }
          };
          const clickErr = await cap(() => tea.click({ ref: "@e9" } as any));
          const swipeErr = await cap(() => tea.swipe({ direction: "left", within: { ref: "@e31" } } as any));
          inspect({ errCode: clickErr.code, errMsg: clickErr.msg, swipeCode: swipeErr.code, swipeMsg: swipeErr.msg });
        `,
      });
      expect(androidRes.isError, textOf(androidRes)).toBe(false);
      expect(textOf(androidRes)).toContain("errCode: 'invalid_argument'");
      expect(textOf(androidRes)).toContain("ref targeting is only supported on iOS platforms.");
      expect(textOf(androidRes)).toContain("swipeCode: 'invalid_argument'");
      expect(androidHarness.performs).toHaveLength(0);

      // 2. iOS supports parseTree node.ref + click({ ref }) + click({ ref, longPress: true }) + strict validation + stale_element
      const preIos = await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify iOS @eN ref click, longPress, validation, and stale_element",
        workspace_root: tmp,
      });
      const { traceFile } = extractPreflightPaths(preIos);

      const iosRes = await tools.get("tea_run_code")!({
        description: "Verify iOS @eN parseTree, ref click/longPress, and validation errors",
        code: `
          const snap = await tea.uiTree();
          const parsed = parseTree(snap);
          const diamonds = parsed.find((n) => n.tag === "Link" && n.text === "Diamonds");
          const plain = parsed.find((n) => n.text === "Plain");
          await tea.click({ ref: diamonds!.ref! });
          await tea.click({ ref: "@e9", longPress: true, timeoutMs: 250 });

          const capture = async (fn: () => Promise<unknown>) => {
            try {
              await fn();
              return { code: "NO_ERROR", message: "" };
            } catch (err) {
              const e = err as Error & { code?: string };
              return { code: e.code ?? "NONE", message: e.message };
            }
          };

          const badFormatNoAt = await capture(() => tea.click({ ref: "e9" } as any));
          const badFormatZero = await capture(() => tea.click({ ref: "@e0" } as any));
          const badFormatUpper = await capture(() => tea.click({ ref: "@E9" } as any));
          const badFormatNum = await capture(() => tea.click({ ref: 9 } as any));
          const mixSelector = await capture(() => tea.click({ ref: "@e9", matchText: "Diamonds" } as any));
          const mixMode = await capture(() => tea.click({ ref: "@e9", matchMode: "exact" } as any));
          const mixCoords = await capture(() => tea.click({ ref: "@e9", x: 10, y: 20 } as any));
          const mixIncludeSys = await capture(() => tea.click({ ref: "@e9", includeSystemUi: true } as any));
          const unknownKey = await capture(() => tea.click({ ref: "@e9", foo: 1 } as any));
          const straySecondArg = await capture(() => (tea.click as any)({ ref: "@e9" }, { longPress: true }));
          const refTimeoutTooHigh = await capture(() => tea.click({ ref: "@e9", timeoutMs: 501 }));

          inspect({
            diamondsRef: diamonds?.ref,
            plainHasRef: plain ? ("ref" in plain) : null,
            badFormatNoAt: badFormatNoAt.code,
            badFormatZero: badFormatZero.code,
            badFormatUpper: badFormatUpper.code,
            badFormatNum: badFormatNum.code,
            mixSelector: mixSelector.code,
            mixMode: mixMode.code,
            mixCoords: mixCoords.code,
            mixIncludeSys: mixIncludeSys.code,
            unknownKey: unknownKey.code,
            straySecondArg: straySecondArg.code,
            refTimeoutTooHigh: refTimeoutTooHigh.code,
          });
        `,
      });
      expect(iosRes.isError, textOf(iosRes)).toBe(false);
      const iosOut = textOf(iosRes);
      expect(iosOut).toContain("diamondsRef: '@e9'");
      expect(iosOut).toContain("plainHasRef: false");
      expect(iosOut).toMatch(/>>> click\(ref="@e9"\)\s+ok \d+\.\ds/);
      expect(iosOut).toMatch(/>>> longPress\(ref="@e9"\)\s+ok \d+\.\ds/);
      expect(iosOut).toMatch(/>>> click\(ref="@e9", text="Diamonds"\)\s+error invalid_argument \d+\.\ds/);
      expect(iosOut).toMatch(/>>> click\(ref="@e9", x=10, y=20\)\s+error invalid_argument \d+\.\ds/);
      expect(iosOut).toMatch(/uiTree\s+.*\(4 lines\)  \d+\.\ds/);
      for (const k of [
        "badFormatNoAt",
        "badFormatZero",
        "badFormatUpper",
        "badFormatNum",
        "mixSelector",
        "mixMode",
        "mixCoords",
        "mixIncludeSys",
        "unknownKey",
        "straySecondArg",
        "refTimeoutTooHigh",
      ]) {
        expect(iosOut).toContain(`${k}: 'invalid_argument'`);
      }

      expect(iosHarness.performs).toEqual([
        {
          op: "click_element",
          body: { ref: "@e9", timeout_ms: 0 },
        },
        {
          op: "long_press",
          body: { ref: "@e9", timeout_ms: 250, duration_ms: 700 },
        },
      ]);

      // Verify stale_element propagation + recovery guidance
      staleNextRef = true;
      const staleRes = await tools.get("tea_run_code")!({
        description: "Verify stale_element error propagation",
        code: `await tea.click({ ref: "@e9" });`,
      });
      expect(staleRes.isError).toBe(true);
      const staleOut = textOf(staleRes);
      expect(staleOut).toContain("[stale_element] op=click | target=@e9");
      expect(staleOut).toContain("Re-run `tea.uiTree()` to inspect the current UI and obtain fresh `@eN` refs before retrying.");
      expect(staleOut).toMatch(/>>> click\(ref="@e9"\)\s+error stale_element \d+\.\ds/);

      // Verify conflicting coords + selector and longPress fallback labels preserve all conflicting args
      const conflictRes = await tools.get("tea_run_code")!({
        description: "Verify conflicting click timeline fallback labels",
        code: `
          const catchErr = async (fn) => { try { await fn(); return null; } catch (e) { return e.code; } };
          inspect({
            coordsMix: await catchErr(() => tea.click({ x: 100, y: 200, matchText: "Wallet" })),
            longRefMix: await catchErr(() => tea.click({ ref: "@e1", matchText: "Wallet", longPress: true })),
          });
        `,
      });
      expect(conflictRes.isError, textOf(conflictRes)).toBe(false);
      const conflictOut = textOf(conflictRes);
      expect(conflictOut).toMatch(/>>> click\(x=100, y=200, text="Wallet"\)\s+error invalid_argument \d+\.\ds/);
      expect(conflictOut).toMatch(/>>> longPress\(ref="@e1", text="Wallet"\)\s+error invalid_argument \d+\.\ds/);

      // Verify swipe({ direction, within: { ref } }) resolves live bounds via POST /resolve_ref,
      // dispatches swipe within bounds, rejects invalid combinations, and propagates stale_element.
      const swipeRefRes = await tools.get("tea_run_code")!({
        description: "Verify iOS swipe within ref and relative savedPath",
        code: `
          const snap2 = await tea.uiTree();
          const shot2 = await tea.screenshot();
          await tea.swipe({ direction: "left", within: { ref: "@e31" }, distance: 60 });

          const catchCode = async (fn: () => Promise<unknown>) => {
            try { await fn(); return "NO_ERROR"; } catch (e: any) { return e.code ?? "NONE"; }
          };
          inspect({
            treeSavedRel: snap2.savedPath,
            shotSavedRel: shot2.savedPath,
            mixSys: await catchCode(() => tea.swipe({ direction: "left", within: { ref: "@e31" }, includeSystemUi: true } as any)),
            mixSel: await catchCode(() => tea.swipe({ direction: "left", within: { ref: "@e31", matchType: "ScrollView" } } as any)),
            badRef: await catchCode(() => tea.swipe({ direction: "left", within: { ref: "@e0" } } as any)),
          });
        `,
      });
      expect(swipeRefRes.isError, textOf(swipeRefRes)).toBe(false);
      const swipeRefOut = textOf(swipeRefRes);
      expect(swipeRefOut).toMatch(/>>> swipe\(left, within=ref="@e31"\)\s+ok \d+\.\ds/);
      expect(swipeRefOut).toContain("mixSys: 'invalid_argument'");
      expect(swipeRefOut).toContain("mixSel: 'invalid_argument'");
      expect(swipeRefOut).toContain("badRef: 'invalid_argument'");
      expect(swipeRefOut).toMatch(/treeSavedRel: 'runs\/[^/]+\/trees\/.*\.txt'/);
      expect(swipeRefOut).toMatch(/shotSavedRel: 'runs\/[^/]+\/shots\/.*\.(jpg|png)'/);
      expect(swipeRefOut).not.toContain(tmp);

      const swipeRefOps = iosHarness.performs.slice(2);
      expect(swipeRefOps).toHaveLength(2);
      expect(swipeRefOps[0]).toEqual({ op: "resolve_ref", body: { ref: "@e31" } });
      expect(swipeRefOps[1]!.op).toBe("swipe");
      expect(swipeRefOps[1]!.body).toMatchObject({
        x1: 960,
        y1: 1150,
        x2: 240,
        y2: 1150,
      });

      staleNextRef = true;
      const staleSwipeRes = await tools.get("tea_run_code")!({
        description: "Verify stale_element on swipe within ref",
        code: `await tea.swipe({ direction: "left", within: { ref: "@e31" } });`,
      });
      expect(staleSwipeRes.isError).toBe(true);
      const staleSwipeOut = textOf(staleSwipeRes);
      expect(staleSwipeOut).toContain("[stale_element] op=swipe | target=@e31");
      expect(staleSwipeOut).toMatch(/>>> swipe\(left, within=ref="@e31"\)\s+error stale_element \d+\.\ds/);

      // Verify trace.jsonl records ref and explicit vs omitted timeoutMs cleanly
      const traceRows = fs
        .readFileSync(path.join(tmp, traceFile), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const refClicks = traceRows.filter(
        (r) =>
          r.op === "click" &&
          (r.args as Record<string, unknown>)?.ref === "@e9" &&
          (r.ok === true || r.error_code === "stale_element"),
      );
      expect(refClicks).toHaveLength(3);
      expect(refClicks[0]!.args).toEqual({ ref: "@e9", longPress: false });
      expect(refClicks[1]!.args).toEqual({
        ref: "@e9",
        longPress: true,
        timeoutMs: 250,
      });
      expect(refClicks[2]!.ok).toBe(false);
      expect(refClicks[2]!.error_code).toBe("stale_element");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("writes timeline: and trace.jsonl verbatim without any string, array, or object truncation while omitting binary/tree blobs", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-no-trunc-"));
    const longReadyDetail =
      "Target app 'com.example.heavyapp' accessibility probe timed out after 0.35s; app main thread is still busy starting up with extra diagnostic tail " +
      "R".repeat(80) +
      "-END-READY";
    const longWarning = `ambiguous: matched 2 elements (${"W".repeat(380)}-END-WARN)`;
    const longActionDetail = `dispatched-detail-${"D".repeat(350)}-END-DETAIL`;
    const longErrorDetail = `device-error-message-${"E".repeat(420)}-END-ERR`;
    const longQuery = `query-${"Q".repeat(200)}-END-QUERY`;
    const longUrl = `https://example.com/path/${"u".repeat(220)}?end=1`;
    const longDesc = `coord-desc-${"C".repeat(220)}-END-DESC`;
    const longText = `typed-text-${"T".repeat(220)}-END-TEXT`;
    const longClip = `clip-text-${"K".repeat(220)}-END-CLIP`;
    const longSelectorText = `selector-text-${"S".repeat(160)}-END-SEL`;
    const longInvalidRef = `@bad_${"X".repeat(90)}-END-REF`;
    const longPolledEventDetail = `polled-event-${"P".repeat(420)}-END-POLLED`;
    const longPassiveEventDetail = `passive-event-${"M".repeat(420)}-END-PASSIVE`;
    const longLandingNote = `landing-note-${"N".repeat(650)}-END-NOTE`;
    const longInspectLineA = `inspect-line-a-${"A".repeat(700)}-END-A`;
    const longInspectLineB = `inspect-line-b-${"B".repeat(700)}-END-B`;
    const longInspectLineC = `inspect-line-c-${"C".repeat(700)}-END-C`;
    const longInspectLineD = `inspect-line-d-${"D".repeat(700)}-END-D`;
    const longCodePadding = `// ${"Z".repeat(4600)}-END-CODE`;

    const harness = createMockHarness();
    const basePerform = harness.provider.perform.bind(harness.provider);
    let failNextClickWithLongError = false;
    const iosProvider: DeviceProvider = {
      ...harness.provider,
      platform: "ios-simulator",
      capabilities: () => ({
        platform: "ios-simulator",
        supportedKeys: ["home", "enter", "backspace"],
        supportsAppEntry: false,
        supportsInputAppend: false,
        supportsElementRef: true,
      }),
      isAccessibilityReady: async () => ({
        ready: false,
        app: "com.example.heavyapp",
        detail: longReadyDetail,
      }),
      perform: async (c, op, body) => {
        if (op === "click_element" && failNextClickWithLongError) {
          failNextClickWithLongError = false;
          throw DeviceError.failure("element_not_found", longErrorDetail);
        }
        if (op === "click_screen") {
          harness.performs.push({ op, body });
          return JSON.stringify({ ok: true, detail: longActionDetail, warning: longWarning });
        }
        return basePerform(c, op, body);
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => iosProvider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify zero truncation in timeline and trace.jsonl",
        workspace_root: tmp,
      });
      expect(pre.isError, textOf(pre)).toBeFalsy();
      const traceMatch = /Trace log: ([^\n]+)/.exec(textOf(pre));
      expect(traceMatch).toBeTruthy();
      const traceFile = traceMatch![1]!.trim();

      // 1. Single isAccessibilityReady ready=false poll + long args/warning/code/inspected_text/polled event
      harness.pendingEvents.push({
        epochMs: Date.now(),
        kind: "notification",
        pkg: "com.example.heavyapp",
        component: null,
        pid: null,
        detail: longPolledEventDetail,
      });
      const mainCode = [
        longCodePadding,
        `await tea.isAccessibilityReady();`,
        `await tea.listApps({ query: ${JSON.stringify(longQuery)} });`,
        `await tea.openUrl(${JSON.stringify(longUrl)});`,
        `await tea.click([120, 240], { description: ${JSON.stringify(longDesc)} });`,
        `await tea.typeText(${JSON.stringify(longText)});`,
        `await tea.setClipboard(${JSON.stringify(longClip)});`,
        `await tea.findElements({ matchText: ${JSON.stringify(longSelectorText)} });`,
        `try { await tea.click({ ref: ${JSON.stringify(longInvalidRef)} }); } catch {}`,
        `try { await tea.click({ matchText: ${JSON.stringify(longSelectorText)}, unknownKey: 1 } as any); } catch {}`,
        `const bigObj: Record<string, unknown> = { tree: "SHOULD_SKIP_TREE", matches: "SHOULD_SKIP_MATCHES", bytes: new Uint8Array([1, 2, 3]), nested: { l1: { l2: { l3: { l4: "deep-value-preserved" } } } }, list: Array.from({ length: 15 }, (_, i) => "item-" + i) };`,
        `for (let i = 0; i < 25; i += 1) bigObj["k" + i] = "v" + i;`,
        `try { await tea.click(bigObj as any); } catch {}`,
        `inspect(${JSON.stringify(longInspectLineA)});`,
        `inspect(${JSON.stringify(longInspectLineB)});`,
        `inspect(${JSON.stringify(longInspectLineC)});`,
        `inspect(${JSON.stringify(longInspectLineD)});`,
      ].join("\n");

      const run1 = await tools.get("tea_run_code")!({
        description: "Exercise all trace fields without truncation",
        code: mainCode,
      });
      expect(run1.isError, textOf(run1)).toBe(false);
      const out1 = textOf(run1);

      // timeline: must render full isAccessibilityReady detail & full fallback action labels (never truncated!)
      expect(out1).toContain(`ready=false (${longReadyDetail})`);
      expect(out1).toContain(`click(ref=${JSON.stringify(longInvalidRef)})`);
      expect(out1).toContain(`click(text=${JSON.stringify(longSelectorText)})`);
      expect(out1).not.toContain("...(truncated, total");

      // 2. Long device error -> untruncated error_msg & run_code_end.error
      failNextClickWithLongError = true;
      const run2 = await tools.get("tea_run_code")!({
        description: "Verify long error verbatim in trace",
        code: `await tea.click({ matchText: ${JSON.stringify(longSelectorText)} });`,
      });
      expect(run2.isError).toBe(true);

      // 3. Passive buffered event (>300 chars) drained on pure-JS turn
      harness.pendingBufferedEvents.push({
        hostEpochMs: Date.now(),
        detail: longPassiveEventDetail,
      });
      const run3 = await tools.get("tea_run_code")!({
        description: "Drain long passive event verbatim",
        code: `inspect("passive-drain-turn");`,
      });
      expect(run3.isError, textOf(run3)).toBe(false);

      // 4. Long landing note (>500 chars)
      const land = await tools.get("landing")!({
        reason: "completed",
        note: longLandingNote,
      });
      expect(land.isError, textOf(land)).toBeFalsy();

      const rawTrace = fs.readFileSync(path.join(tmp, traceFile), "utf8");
      expect(rawTrace).not.toContain("...(truncated, total");
      const rows = rawTrace
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);

      // run_code_start.code (>4000 chars) verbatim
      const start1 = rows.find((r) => r.type === "run_code_start" && r.run_code_id === 1)!;
      expect(start1.code).toBe(mainCode);

      // run_code_end.inspected_text (>2000 total, >500 per line) verbatim
      const end1 = rows.find((r) => r.type === "run_code_end" && r.run_code_id === 1)!;
      expect(end1.inspected_text).toEqual([
        longInspectLineA,
        longInspectLineB,
        longInspectLineC,
        longInspectLineD,
      ]);

      // isAccessibilityReady trace result verbatim
      const readyRow = rows.find((r) => r.op === "isAccessibilityReady")!;
      expect((readyRow.result as { detail?: string }).detail).toBe(longReadyDetail);

      // Long args + warning + result.detail + result.warning verbatim
      const listRow = rows.find((r) => r.op === "listApps")!;
      expect((listRow.args as { query?: string }).query).toBe(longQuery);
      const urlRow = rows.find((r) => r.op === "openUrl")!;
      expect((urlRow.args as { url?: string }).url).toBe(longUrl);
      const coordClickRow = rows.find((r) => r.op === "click" && r.ok === true)!;
      expect((coordClickRow.args as { description?: string }).description).toBe(longDesc);
      expect(coordClickRow.warning).toBe(longWarning);
      expect((coordClickRow.result as { detail?: string; warning?: string }).detail).toBe(longActionDetail);
      expect((coordClickRow.result as { detail?: string; warning?: string }).warning).toBe(longWarning);
      const typeRow = rows.find((r) => r.op === "typeText")!;
      expect((typeRow.args as { text?: string }).text).toBe(longText);
      const clipRow = rows.find((r) => r.op === "setClipboard")!;
      expect((clipRow.args as { text?: string }).text).toBe(longClip);
      const findRow = rows.find((r) => r.op === "findElements")!;
      expect((findRow.args as { selector?: { matchText?: string } }).selector?.matchText).toBe(
        longSelectorText,
      );

      // Deep object / >10 array / >20 keys preserved while tree/matches/bytes are omitted
      const bigArgClick = rows.find(
        (r) =>
          r.op === "click" &&
          r.ok === false &&
          Boolean((r.args as Record<string, unknown> | undefined)?.k24),
      )!;
      const bigArgs = bigArgClick.args as Record<string, unknown>;
      expect("tree" in bigArgs).toBe(false);
      expect("matches" in bigArgs).toBe(false);
      expect("bytes" in bigArgs).toBe(false);
      expect(bigArgs.k24).toBe("v24");
      expect((bigArgs.list as string[])).toHaveLength(15);
      expect((bigArgs.list as string[])[14]).toBe("item-14");
      expect(
        ((((bigArgs.nested as Record<string, unknown>).l1 as Record<string, unknown>).l2 as Record<string, unknown>).l3 as Record<string, unknown>).l4,
      ).toBe("deep-value-preserved");

      // Long error_msg and run_code_end.error verbatim
      const failedClickRow = rows.find(
        (r) => r.op === "click" && r.error_code === "element_not_found",
      )!;
      expect(String(failedClickRow.error_msg)).toContain(longErrorDetail);
      const end2 = rows.find((r) => r.type === "run_code_end" && r.run_code_id === 2)!;
      expect(String(end2.error)).toContain(longErrorDetail);

      // Both polled and passively drained events (>300 chars) verbatim
      const polledEvRow = rows.find(
        (r) => r.type === "event" && r.kind === "notification",
      )!;
      expect(polledEvRow.detail).toBe(longPolledEventDetail);
      const passiveEvRow = rows.find(
        (r) => r.type === "event" && r.kind === "user_interaction",
      )!;
      expect(passiveEvRow.detail).toBe(longPassiveEventDetail);

      // session_end.note (>500 chars) verbatim
      const endSessionRow = rows.find((r) => r.type === "session_end")!;
      expect(endSessionRow.note).toBe(longLandingNote);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("sanitizeTraceValue preserves Error, Date, RegExp, Map, Set, BigInt, marks ArrayBuffer/SharedArrayBuffer/TypedArray as [Binary], and breaks cycles without truncating", () => {
    const customErr = Object.assign(new TypeError("invalid payload"), {
      code: "E_CUSTOM",
      cause: new Error("root cause"),
      bytes: Buffer.from([9, 8]),
    });
    const cyclicObj: Record<string, unknown> = { ok: true };
    cyclicObj.self = cyclicObj;
    const cyclicErr = new Error("loop") as Error & { cause?: unknown };
    cyclicErr.cause = cyclicErr;

    const input = {
      err: customErr,
      cyclicErr,
      cyclicObj,
      validDate: new Date("2026-12-13T05:30:00.000Z"),
      invalidDate: new Date(Number.NaN),
      regex: /hello-\d+/gi,
      arrBuf: new ArrayBuffer(8),
      sharedBuf: new SharedArrayBuffer(4),
      typedArr: new Uint8Array([1, 2, 3]),
      nodeBuf: Buffer.from("raw"),
      big: 9007199254740993n,
      map: new Map<unknown, unknown>([["k", new RegExp("abc")]]),
      set: new Set<unknown>(["a", 123n]),
      tree: "SKIP_ME",
      matches: "SKIP_ME",
      bytes: "SKIP_ME",
      longStr: "X".repeat(2000),
    };

    const sanitized = sanitizeTraceValue(input) as Record<string, unknown>;
    expect("tree" in sanitized).toBe(false);
    expect("matches" in sanitized).toBe(false);
    expect("bytes" in sanitized).toBe(false);
    expect(sanitized.err).toEqual({
      name: "TypeError",
      message: "invalid payload",
      code: "E_CUSTOM",
      cause: { name: "Error", message: "root cause" },
    });
    expect(sanitized.cyclicErr).toEqual({
      name: "Error",
      message: "loop",
      cause: "[Circular]",
    });
    expect(sanitized.cyclicObj).toEqual({ ok: true, self: "[Circular]" });
    expect(sanitized.validDate).toBe("2026-12-13T05:30:00.000Z");
    expect(sanitized.invalidDate).toBe("Invalid Date");
    expect(sanitized.regex).toBe("/hello-\\d+/gi");
    expect(sanitized.arrBuf).toBe("[Binary]");
    expect(sanitized.sharedBuf).toBe("[Binary]");
    expect(sanitized.typedArr).toBe("[Binary]");
    expect(sanitized.nodeBuf).toBe("[Binary]");
    expect(sanitized.big).toBe("9007199254740993");
    expect(sanitized.map).toEqual([["k", "/abc/"]]);
    expect(sanitized.set).toEqual(["a", "123"]);
    expect(sanitized.longStr).toBe("X".repeat(2000));
    expect(() => JSON.stringify(sanitized)).not.toThrow();
  });

  it("live-reads hardwareKeyboardConnected on ios-simulator getCapabilities() and omits it elsewhere (A1)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-caps-hwkb-"));
    let hwKbState: boolean | null = true;
    const makeProvider = (platform: TargetPlatform): DeviceProvider => {
      const h = createMockHarness();
      return {
        ...h.provider,
        platform,
        capabilities: () =>
          platform === "android"
            ? {
                platform: "android",
                supportedKeys: ["home", "enter", "backspace", "paste", "back", "recents", "notifications"],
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
        ...(platform === "ios-simulator"
          ? {
              runtimeInfo: async () => ({ hardwareKeyboardConnected: hwKbState }),
            }
          : {}),
      };
    };

    const server = new TeaServer({
      sessions: new SessionManager((platform) => makeProvider(platform)),
    });
    const tools = createDirectToolHandlers(server);

    try {
      // 1. Offline: hardwareKeyboardConnected key is omitted
      const offRes = await tools.get("tea_run_code")!({
        description: "Verify offline getCapabilities omits hardwareKeyboardConnected",
        code: `const c = await tea.getCapabilities(); inspect({ hasKey: "hardwareKeyboardConnected" in c });`,
      });
      expect(offRes.isError, textOf(offRes)).toBe(false);
      expect(textOf(offRes)).toContain("hasKey: false");

      // 2. Android: hardwareKeyboardConnected key is omitted
      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify Android getCapabilities omits hardwareKeyboardConnected",
        workspace_root: tmp,
      });
      const andRes = await tools.get("tea_run_code")!({
        description: "Verify Android getCapabilities omits hardwareKeyboardConnected",
        code: `const c = await tea.getCapabilities(); inspect({ hasKey: "hardwareKeyboardConnected" in c });`,
      });
      expect(andRes.isError, textOf(andRes)).toBe(false);
      expect(textOf(andRes)).toContain("hasKey: false");

      // 3. ios-device: hardwareKeyboardConnected key is omitted
      await server.sessions.start({
        platform: "ios-device",
        goal: "Verify ios-device getCapabilities omits hardwareKeyboardConnected",
        workspace_root: tmp,
      });
      const devRes = await tools.get("tea_run_code")!({
        description: "Verify ios-device getCapabilities omits hardwareKeyboardConnected",
        code: `const c = await tea.getCapabilities(); inspect({ hasKey: "hardwareKeyboardConnected" in c });`,
      });
      expect(devRes.isError, textOf(devRes)).toBe(false);
      expect(textOf(devRes)).toContain("hasKey: false");

      // 4. ios-simulator: live-reads true -> false -> null without restarting session
      await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify ios-simulator live hardwareKeyboardConnected in getCapabilities",
        workspace_root: tmp,
      });
      const simRes1 = await tools.get("tea_run_code")!({
        description: "Read true hardwareKeyboardConnected",
        code: `const c = await tea.getCapabilities(); inspect({ hasKey: "hardwareKeyboardConnected" in c, val: (c as any).hardwareKeyboardConnected });`,
      });
      expect(simRes1.isError, textOf(simRes1)).toBe(false);
      expect(textOf(simRes1)).toContain("hasKey: true");
      expect(textOf(simRes1)).toContain("val: true");

      hwKbState = false;
      const simRes2 = await tools.get("tea_run_code")!({
        description: "Read flipped false hardwareKeyboardConnected",
        code: `const c = await tea.getCapabilities(); inspect({ val: (c as any).hardwareKeyboardConnected });`,
      });
      expect(simRes2.isError, textOf(simRes2)).toBe(false);
      expect(textOf(simRes2)).toContain("val: false");

      hwKbState = null;
      const simRes3 = await tools.get("tea_run_code")!({
        description: "Read null hardwareKeyboardConnected when unreadable",
        code: `const c = await tea.getCapabilities(); inspect({ hasKey: "hardwareKeyboardConnected" in c, val: (c as any).hardwareKeyboardConnected });`,
      });
      expect(simRes3.isError, textOf(simRes3)).toBe(false);
      expect(textOf(simRes3)).toContain("hasKey: true");
      expect(textOf(simRes3)).toContain("val: null");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("decouples iOS trackedPackages while keeping Android openApp tracking and surfaces untracked iOS watchdogs (P0-3)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-p0-3-tracked-"));
    const androidHarness = createMockHarness();
    const iosHarness = createMockHarness();
    const iosProvider: DeviceProvider = {
      ...iosHarness.provider,
      platform: "ios-simulator",
      capabilities: () => ({
        platform: "ios-simulator",
        supportedKeys: ["home", "enter", "backspace"],
        supportsAppEntry: false,
        supportsInputAppend: false,
        supportsElementRef: true,
      }),
      page: async () => "com.example.InitialApp",
      tree: async () => ({
        tree: '[1179x2556 rotation=0]\n- Application app-id="com.example.TappedApp" [0,0][1179,2556]',
        page: "com.example.TappedApp",
      }),
      launch: async (_c, appId) => appId,
      uiSignals: async () => ({
        nowEpochMs: Date.now(),
        keyboardVisible: false,
        activeApp: "com.example.RedirectedApp",
        events: [],
      }),
    };

    const server = new TeaServer({
      sessions: new SessionManager((platform) =>
        platform === "android" ? androidHarness.provider : iosProvider,
      ),
    });
    const tools = createDirectToolHandlers(server);

    try {
      // Android openApp still records trackedPackages
      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify Android still tracks launched packages",
        workspace_root: tmp,
      });
      await tools.get("tea_run_code")!({
        description: "Launch Android app",
        code: `await tea.openApp("com.demo.android");`,
      });
      expect(server.sessions.getActive()!.trackedPackages.has("com.demo.android")).toBe(true);

      // iOS preflight + openApp + uiTree + pollDeviceEvents leave trackedPackages empty and surface watchdogs
      await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify iOS never populates trackedPackages",
        workspace_root: tmp,
      });
      iosHarness.pendingWatchdogs.push({
        timestampMs: Date.now(),
        app: "com.thirdparty.RedirectTarget",
        pid: 4242,
        terminationCode: "0x8badf00d",
        reason: "scene-create timeout",
        stack: ["0 UIKitCore 0x1"],
      });
      const iosRes = await tools.get("tea_run_code")!({
        description: "Open iOS app and read tree with watchdog event",
        code: `
          await tea.openApp("com.example.LaunchedApp");
          await tea.uiTree();
        `,
      });
      expect(iosRes.isError, textOf(iosRes)).toBe(false);
      expect(textOf(iosRes)).toContain("watchdog");
      expect(textOf(iosRes)).toContain("com.thirdparty.RedirectTarget");
      expect(server.sessions.getActive()!.trackedPackages.size).toBe(0);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("refreshes live displayMetrics on swipe without mutating observation.geometry, clears geometry on screen_geometry_changed, enforces visible_only on swipe({ within }), and updates geometry/page in findElements without calling provider.page() (P1-4, P1-5, P2-13)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-p14-p15-p213-"));
    const harness = createMockHarness();
    let failNextClickWithGeomChanged = false;
    let findElementsCapture: {
      matches: string;
      page?: string | null;
      geometry?: { width: number; height: number } | null;
    } = {
      matches: '[1179x2556 rotation=0]\n- Button text="Go" [10,20][100,80]',
      page: "com.example.FindApp",
      geometry: { width: 1179, height: 2556 },
    };
    const findElementsBodies: Array<Record<string, unknown>> = [];

    const origPerform = harness.provider.perform.bind(harness.provider);
    const iosProvider: DeviceProvider = {
      ...harness.provider,
      platform: "ios-simulator",
      capabilities: () => ({
        platform: "ios-simulator",
        supportedKeys: ["home", "enter", "backspace"],
        supportsAppEntry: false,
        supportsInputAppend: false,
        supportsElementRef: true,
      }),
      findElements: async (_c, body) => {
        findElementsBodies.push(body);
        return findElementsCapture;
      },
      perform: async (c, op, body) => {
        if (op === "click_screen" && failNextClickWithGeomChanged) {
          failNextClickWithGeomChanged = false;
          harness.performs.push({ op, body });
          throw DeviceError.failure("screen_geometry_changed", "Rotated from portrait to landscape");
        }
        return origPerform(c, op, body);
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => iosProvider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify live displayMetrics, geometry clearing, swipe visible_only, and findElements metadata",
        workspace_root: tmp,
      });

      // 1. Establish observation.geometry = 1080x2400 via uiTree(), then rotate displayMetrics to 2400x1080
      await tools.get("tea_run_code")!({
        description: "Capture initial portrait tree",
        code: `await tea.uiTree();`,
      });
      const session = server.sessions.getActive()!;
      expect(session.observation.geometry).toEqual({ width: 1080, height: 2400 });

      harness.displayMetrics = { width: 2400, height: 1080 };
      harness.treeCalls = 0;
      harness.performs.length = 0;
      failNextClickWithGeomChanged = true;

      // Swipe uses fresh 2400x1080 displayMetrics with ZERO provider.tree() calls and WITHOUT overwriting observation.geometry;
      // subsequent stale click([100, 200]) still carries expected 1080x2400 and clears observation.geometry on screen_geometry_changed!
      const rotRes = await tools.get("tea_run_code")!({
        description: "Swipe after rotation then verify stale coordinate click still sends old expected geometry",
        code: `
          await tea.swipe({ direction: "up" });
          let clickCode = "";
          try {
            await tea.click([100, 200]);
          } catch (e) {
            clickCode = (e as { code?: string }).code ?? "";
          }
          inspect({ clickCode });
        `,
      });
      expect(rotRes.isError, textOf(rotRes)).toBe(false);
      expect(textOf(rotRes)).toContain("clickCode: 'screen_geometry_changed'");
      expect(harness.treeCalls).toBe(0);
      const swipeCall = harness.performs.find((p) => p.op === "swipe");
      // x = 2400 * 0.6 = 1440 (proves live 2400x1080 was used, NOT stale 1080x2400 where x would be 648)
      expect(swipeCall?.body.x1).toBe(1440);
      const clickCall = harness.performs.find((p) => p.op === "click_screen");
      expect(clickCall?.body.expected_width).toBe(1080);
      expect(clickCall?.body.expected_height).toBe(2400);
      // Catching screen_geometry_changed cleared observation.geometry
      expect(session.observation.geometry).toBeNull();

      // 2. P1-5: swipe({ within: selector }) sends visible_only: true while tea.findElements() omits it
      harness.performs.length = 0;
      findElementsBodies.length = 0;
      harness.findResults = ['[2400x1080 rotation=90]\n- ScrollView id="feed" [0,100][2400,1000]'];
      harness.findIdx = 0;
      const withinRes = await tools.get("tea_run_code")!({
        description: "Verify swipe within selector passes visible_only: true",
        code: `await tea.swipe({ direction: "up", within: { matchId: "feed" } });`,
      });
      expect(withinRes.isError, textOf(withinRes)).toBe(false);
      const withinFindCall = harness.performs.find((p) => p.op === "find_elements");
      expect(withinFindCall?.body.visible_only).toBe(true);

      // 3. P2-13: tea.findElements() refreshes geometry + page from provider.findElements without calling provider.page()
      const pageCallsBefore = harness.pageCalls;
      const findRes1 = await tools.get("tea_run_code")!({
        description: "Verify findElements refreshes geometry and page without provider.page()",
        code: `
          const res = await tea.findElements({ matchText: "Go" });
          inspect({ app: res.app, count: res.count });
        `,
      });
      expect(findRes1.isError, textOf(findRes1)).toBe(false);
      expect(textOf(findRes1)).toContain("app: 'com.example.FindApp'");
      expect(textOf(findRes1)).toContain("count: 1");
      expect(harness.pageCalls).toBe(pageCallsBefore);
      expect(session.currentPage).toBe("com.example.FindApp");
      expect(session.observedPages.has("com.example.FindApp")).toBe(true);
      expect(session.observation.geometry).toEqual({ width: 1179, height: 2556 });
      expect(findElementsBodies[0]?.visible_only).toBeUndefined();

      // 0-match findElements with header geometry & undefined page preserves currentPage and still updates geometry
      findElementsCapture = {
        matches: "",
        page: undefined,
        geometry: { width: 2556, height: 1179 },
      };
      const findRes0 = await tools.get("tea_run_code")!({
        description: "Verify 0-match findElements updates geometry from headers and preserves page when undefined",
        code: `
          const res = await tea.findElements({ matchText: "Nope" });
          inspect({ app: res.app, count: res.count, empty: res.matches === "" });
        `,
      });
      expect(findRes0.isError, textOf(findRes0)).toBe(false);
      expect(textOf(findRes0)).toContain("app: 'com.example.FindApp'");
      expect(textOf(findRes0)).toContain("count: 0");
      expect(textOf(findRes0)).toContain("empty: true");
      expect(harness.pageCalls).toBe(pageCallsBefore);
      expect(session.observation.geometry).toEqual({ width: 2556, height: 1179 });
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("decouples finalizeRun crash/watchdog diagnostics from /state on script timeout without dropping buffered signals", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-finalize-decouple-"));
    const harness = createMockHarness();
    let uiSignalsCalls = 0;
    let bufferedDrains = 0;
    let nextTreeMode: "ok" | "helper_408" = "ok";
    let bufferedEvent: TimelineEvent | null = null;
    let crashDelayMs = 0;
    const pendingCrashes: CrashReport[] = [];
    const pendingWatchdogs: Array<{
      timestampMs: number;
      app: string;
      pid: number | null;
      terminationCode: string;
      reason: string;
      stack: string[];
    }> = [];

    const origTree = harness.provider.tree.bind(harness.provider);
    const customProvider: DeviceProvider = {
      ...harness.provider,
      platform: "ios-simulator",
      capabilities: () => ({
        platform: "ios-simulator",
        supportedKeys: ["home", "enter", "backspace"],
        supportsAppEntry: false,
        supportsInputAppend: false,
        supportsElementRef: true,
      }),
      tree: async (c, sys) => {
        if (nextTreeMode === "helper_408") {
          nextTreeMode = "ok";
          throw DeviceError.timeout("Target app did not respond within 4.0s (kAXErrorIPCTimeout).");
        }
        return origTree(c, sys);
      },
      uiSignals: async () => {
        uiSignalsCalls += 1;
        return { nowEpochMs: Date.now(), keyboardVisible: false, events: [] };
      },
      drainBufferedUiSignals: () => {
        bufferedDrains += 1;
        if (!bufferedEvent) return null;
        const ev = bufferedEvent;
        bufferedEvent = null;
        return { nowEpochMs: Date.now(), keyboardVisible: false, events: [ev] };
      },
      pollCrashes: async () => {
        if (crashDelayMs > 0) {
          await new Promise((r) => setTimeout(r, crashDelayMs));
        }
        const reports = pendingCrashes.splice(0);
        return { reports, maxEpochMs: reports.length > 0 ? reports[reports.length - 1]!.timestampMs : null };
      },
      pollSystemEvents: async (_c, _since, _tracked, _page, env) => {
        if (crashDelayMs > 0) {
          await new Promise((r) => setTimeout(r, crashDelayMs));
        }
        const watchdogs = pendingWatchdogs.splice(0);
        return {
          events: [],
          anrs: [],
          watchdogs,
          maxEpochMs: watchdogs.length > 0 ? watchdogs[watchdogs.length - 1]!.timestampMs : null,
          updatedEnv: env,
          discoveredPackages: [],
        };
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => customProvider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify finalizeRun crash/watchdog preservation on script timeout",
        workspace_root: tmp,
      });

      // 1. Non-timeout run errors (e.g. Helper HTTP 408) still run live /state and commit crashes cleanly
      uiSignalsCalls = 0;
      bufferedDrains = 0;
      nextTreeMode = "helper_408";
      pendingCrashes.push({
        timestampMs: Date.now(),
        app: "com.example.App",
        pid: 7001,
        summary: "EXC_BAD_ACCESS",
        stack: ["0 App 0x1"],
        preCrashLogs: [],
      });
      const helper408Res = await tools.get("tea_run_code")!({
        description: "Trigger helper 408 failure",
        code: `await tea.uiTree();`,
      });
      expect(helper408Res.isError).toBe(true);
      expect(uiSignalsCalls).toBe(1);
      expect(bufferedDrains).toBe(0);
      expect(textOf(helper408Res)).toContain("EXC_BAD_ACCESS");

      // 2. Whole-script timeout skips remote /state, drains buffered signals, and preserves slow crash + watchdog polling (>1500ms)
      uiSignalsCalls = 0;
      bufferedDrains = 0;
      crashDelayMs = 1700;
      bufferedEvent = {
        epochMs: Date.now(),
        kind: "notification",
        pkg: "com.apple.springboard",
        component: null,
        pid: null,
        detail: "script-timeout buffered banner",
      };
      pendingCrashes.push({
        timestampMs: Date.now(),
        app: "com.example.App",
        pid: 7002,
        summary: "SIGABRT after script timeout",
        stack: ["0 App 0x2"],
        preCrashLogs: [],
      });
      pendingWatchdogs.push({
        timestampMs: Date.now(),
        app: "com.example.App",
        pid: 7002,
        terminationCode: "0x8badf00d",
        reason: "Watchdog scene-update hang",
        stack: ["0 SpringBoard 0x1"],
      });
      const scriptTimeoutRes = await tools.get("tea_run_code")!({
        description: "Script timeout preserves crash and watchdog reports",
        timeout_ms: 1000,
        code: `
          await tea.uiTree();
          await new Promise((r) => setTimeout(r, 5000));
        `,
      });
      expect(scriptTimeoutRes.isError).toBe(true);
      expect(uiSignalsCalls).toBe(0);
      expect(bufferedDrains).toBe(1);
      expect(textOf(scriptTimeoutRes)).toContain("script-timeout buffered banner");
      expect(textOf(scriptTimeoutRes)).toContain("SIGABRT after script timeout");
      expect(textOf(scriptTimeoutRes)).toContain("Watchdog scene-update hang");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
