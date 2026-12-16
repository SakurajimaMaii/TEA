import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { apkVersionInfo, resolveAdb, resolveApk } from "../src/device/android-config.js";
import { errorDetail } from "../src/failure.js";
import {
  computePerformBudgetMs,
  requestHelperTextWithResponse,
  responseError,
} from "../src/device/helper-http.js";
import { SERVER_INSTRUCTIONS, buildApiReference } from "../src/guidance.js";
import { formatDelaySec } from "../src/kernel.js";
import { TeaServer } from "../src/server.js";
import {
  OpenUrlParamsSchema,
  PressKeyParamsSchema,
  SELECTOR_KEYS,
  SetClipboardParamsSchema,
  assertAllowedKeys,
  extractSelector,
  wireCriteria,
} from "../src/params.js";
import { RunDir } from "../src/run-dir.js";
import { AndroidProvider } from "../src/device/android.js";
import { IosDeviceProvider, IosSimulatorProvider } from "../src/device/ios/index.js";
import { Session, SessionManager, createDefaultProvider } from "../src/session.js";
import {
  DeviceProvider,
  EXPOSED_PLATFORMS,
  TARGET_PLATFORMS,
  TargetPlatform,
  emptyEnvBaseline,
  emptyUiSignals,
  foregroundHeader,
  helperSetupRequiredError,
  isIosPlatform,
  normalizeOsFamily,
  platformOsFamily,
} from "../src/device/types.js";
import {
  parseCompactTreeDimensions,
  portablePattern,
  truncateChars,
} from "../src/text.js";
import {
  RunTimelineEntry,
  TIMELINE_CONTENT_INDENT,
  TimelineBuffer,
  collapseRunTimelineEntries,
  formatPageTransition,
  formatRunTimelineEntry,
  formatTimelineDelta,
  mergeAndDedupe,
  shortenActivityName,
  sortRunTimelineEntries,
} from "../src/timeline.js";

describe("core stateless utilities", () => {
  it("creates workspace-relative run directories with shots, trees, logs, and trace.jsonl", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-workspace-"));
    try {
      const root = RunDir.resolveRoot(tmp);
      const date = new Date(2026, 10, 19);
      const run = RunDir.create(root, date);
      expect(run.relative).toMatch(/^runs\/2026-11-19-[0-9a-f]{10}$/);
      expect(fs.existsSync(run.shotsPath())).toBe(true);
      expect(fs.existsSync(run.treesPath())).toBe(true);
      expect(fs.existsSync(run.logsPath())).toBe(true);
      expect(fs.existsSync(path.join(run.absPath(), "tmp"))).toBe(false);
      expect(run.notice()).not.toContain(root);
      expect(run.notice()).toContain(run.traceRelPath());
      expect(run.notice()).toContain(run.shotsRelPath());
      expect(run.notice()).toContain(run.treesRelPath());
      expect(run.notice()).toContain(run.logsRelPath());
      expect(run.notice()).toContain("diagnostic logs");
      expect(run.notice()).not.toContain("crash/ANR");

      const shot = run.saveShot(new Uint8Array([1, 2, 3]), "jpeg", "screenshot");
      expect(shot.absPath.endsWith("-screenshot.jpg")).toBe(true);
      expect(shot.runRelPath).toBe("shots/0001-screenshot.jpg");
      expect(path.join(root, shot.relPath)).toBe(shot.absPath);
      expect(fs.existsSync(shot.absPath)).toBe(true);

      const savedTree = run.saveTree("[1080x2400 rotation=0]\n- TextView text=\"Hi\"\n");
      expect(savedTree.absPath.endsWith("0001-uitree.txt")).toBe(true);
      expect(savedTree.runRelPath).toBe("trees/0001-uitree.txt");
      expect(savedTree.relPath).toBe(`${run.relative}/trees/0001-uitree.txt`);
      expect(path.join(root, savedTree.relPath)).toBe(savedTree.absPath);
      expect(fs.readFileSync(savedTree.absPath, "utf8")).toContain("TextView");

      const crash = run.saveCrashLog("app: com.demo\n");
      expect(crash.absPath.endsWith(".log")).toBe(true);
      expect(crash.runRelPath).toBe("logs/crash-0001.log");
      const anr = run.saveAnrLog("app: com.demo\n");
      expect(anr.absPath.endsWith(".log")).toBe(true);
      expect(anr.runRelPath).toBe("logs/anr-0001.log");
      const wd = run.saveWatchdogLog("app: com.demo\n");
      expect(wd.absPath.endsWith(".log")).toBe(true);
      expect(wd.runRelPath).toBe("logs/watchdog-0001.log");

      run.appendTrace({ type: "session_start", session_id: "s-1", goal: "verify" });
      run.appendTrace({ type: "tool", op: "tea_reset", ok: true });
      const lines = fs
        .readFileSync(run.tracePath(), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatchObject({ seq: 1, type: "session_start", session_id: "s-1" });
      expect(run.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
      expect(lines[0]?.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}$/);
      expect(typeof lines[0]?.elapsed_ms).toBe("number");
      expect(lines[1]).toMatchObject({ seq: 2, type: "tool", op: "tea_reset", ok: true });

      // Collision handling preserves earlier directory
      let idx = 0;
      const seq = ["0000000000", "ababababab"];
      const colliding = RunDir.create(root, date, () => seq[0]!);
      const second = RunDir.create(root, date, () => seq[Math.min(idx++, 1)]!);
      expect(colliding.relative).not.toBe(second.relative);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("truncates Unicode strings cleanly", () => {
    expect(truncateChars("你好世界abc", 4)).toBe("你好世…");
    expect(truncateChars("abc", 3)).toBe("abc");
  });

  it("formats actionable platform-neutral error details", () => {
    const notFound = errorDetail(
      { code: "element_not_found", message: "missing" },
      "click",
      "text=Submit",
    );
    expect(notFound).toContain("[element_not_found]");
    expect(notFound).toContain("target=text=Submit");
    expect(notFound).toContain("next:");
    expect(notFound).toContain("unfocused system bars");
    expect(notFound).not.toContain("partial overlay");

    const occluded = errorDetail({ code: "target_occluded", message: "blocked" }, "click");
    expect(occluded).toContain("tea.uiTree()");
    expect(occluded).toContain("inspect(await tea.screenshot())");
    expect(occluded).toContain("dismiss");
    expect(occluded).not.toContain("includeSystemUi");

    const locked = errorDetail({ code: "device_locked", message: "Device is locked." }, "uiTree");
    expect(locked).toContain("[device_locked] op=uiTree");
    expect(locked).toContain("detail: Device is locked.");
    expect(locked).toContain("next: Unlock the device screen");

    const httpLockedFallback = responseError(
      409,
      JSON.stringify({ ok: false, error: { code: "device_locked" } }),
    );
    expect(httpLockedFallback?.code).toBe("device_locked");
    expect(httpLockedFallback?.message).toBe("The device screen is locked.");

    const actionTimedOut = errorDetail({ code: "timeout", message: "too slow" }, "click");
    expect(actionTimedOut).toContain("timeline:");
    expect(actionTimedOut).not.toContain("readTimeline");

    const preflightTimedOut = errorDetail(
      { code: "timeout", message: "Command xcrun simctl list timed out after 20000 ms." },
      "preflight",
    );
    expect(preflightTimedOut).toContain("retry `preflight`");
    expect(preflightTimedOut).not.toContain("tea.uiTree()");

    const readTimedOut = errorDetail({ code: "timeout", message: "too slow" }, "uiTree");
    expect(readTimedOut).toContain("retry this read in the same script");
    expect(readTimedOut).not.toContain("before repeating any action");

    const httpTimeout = responseError(
      408,
      JSON.stringify({ ok: false, error: { code: "timeout", message: "AX snapshot timed out" } }),
    );
    expect(httpTimeout?.kind).toBe("timeout");
    expect(httpTimeout?.code).toBe("timeout");
    expect(httpTimeout?.message).toBe("AX snapshot timed out");

    const httpTimeoutEmpty = responseError(408, "");
    expect(httpTimeoutEmpty?.kind).toBe("timeout");
    expect(httpTimeoutEmpty?.code).toBe("timeout");
    expect(httpTimeoutEmpty?.message).toContain("timed out");

    const http504Timeout = responseError(
      504,
      JSON.stringify({ ok: false, error: { code: "timeout", message: "gateway snapshot timed out" } }),
    );
    expect(http504Timeout?.kind).toBe("timeout");
    expect(http504Timeout?.code).toBe("timeout");
    expect(http504Timeout?.message).toBe("gateway snapshot timed out");

    const http504Empty = responseError(504, "");
    expect(http504Empty?.kind).toBe("timeout");
    expect(http504Empty?.code).toBe("timeout");

    const bodyTimeout = responseError(
      200,
      JSON.stringify({ ok: false, error: { code: "timeout", message: "timed out" } }),
    );
    expect(bodyTimeout?.kind).toBe("timeout");
    expect(bodyTimeout?.code).toBe("timeout");

    const internalErr = errorDetail({ code: "internal", message: "unexpected boom" }, "uiTree");
    expect(internalErr).toContain("[internal] op=uiTree");
    expect(internalErr).toContain("unexpected boom");
    expect(internalErr).toContain("preflight");

    const unsupportedKey = errorDetail({ code: "unsupported_key", message: "back not supported" }, "pressKey");
    expect(unsupportedKey).toContain("[unsupported_key]");
    expect(unsupportedKey).toContain("supportedKeys");

    // When vision is unconfigured, element_not_found omits fastFindByImage
    const notFoundNoVision = errorDetail(
      { code: "element_not_found", message: "missing" },
      "click",
      "text=Submit",
      { visionConfigured: false },
    );
    expect(notFoundNoVision).not.toContain("fastFindByImage");
    expect(notFoundNoVision).toContain("inspect(await tea.screenshot())");
    expect(notFoundNoVision).toContain("tea.click([x, y])");

    // Platform-neutral wording for text entry & screenshot errors
    const noFocus = errorDetail({ code: "no_focus", message: "" }, "typeText");
    expect(noFocus).toContain("tea.click(...)");
    expect(noFocus).toContain(">= 200ms");
    expect(noFocus).toContain("tea.typeText(...)");
    expect(noFocus).not.toContain("inputText");

    const notEditable = errorDetail({ code: "not_editable", message: "" }, "typeText");
    expect(notEditable).toContain("direct text entry");
    expect(notEditable).toContain("tea.click(...)");
    expect(notEditable).toContain(">= 200ms");
    expect(notEditable).toContain("tea.typeText(...)");
    expect(notEditable.toLowerCase()).not.toContain("accessibility");

    const setTextRejected = errorDetail({ code: "set_text_rejected", message: "" }, "typeText");
    expect(setTextRejected).toContain("direct text entry");
    expect(setTextRejected.toLowerCase()).not.toContain("accessibility");

    const clipboardFailed = errorDetail({ code: "clipboard_failed", message: "" }, "setClipboard");
    expect(clipboardFailed).toContain("tea.typeText(...)");
    expect(clipboardFailed).not.toContain("inputText");

    const screenshotUnsupported = errorDetail({ code: "screenshot_unsupported", message: "" }, "screenshot");
    expect(screenshotUnsupported).toContain("Direct helper screenshots");
    expect(screenshotUnsupported.toLowerCase()).not.toContain("accessibility");

    const setTextFailed = errorDetail({ code: "set_text_failed", message: "" }, "typeText");
    expect(setTextFailed).toContain("Text entry could not be delivered");
    expect(setTextFailed).toContain("tea.click(...)");
    expect(setTextFailed).toContain(">= 200ms");
    expect(setTextFailed).toContain("tea.typeText(...)");
    expect(setTextFailed).toContain("tea.setClipboard(text)");
    expect(setTextFailed).not.toContain("inputText");
    expect(setTextFailed).not.toContain("tea.paste(");

    const appNotReady = errorDetail({ code: "app_not_ready", message: "" }, "uiTree");
    expect(appNotReady).toContain("[app_not_ready] op=uiTree");
    expect(appNotReady).toContain("accessibility service is not ready yet");
    expect(appNotReady).toContain("tea.isAccessibilityReady(appId?)");

    const staleDefault = errorDetail({ code: "stale_element", message: "" }, "click", "@e9");
    expect(staleDefault).toContain(
      "The referenced element is no longer present, visible, or of the same type in the current UI.",
    );
    expect(staleDefault).not.toContain("unchanged");

    const httpNotReadyFallback = responseError(
      409,
      JSON.stringify({ ok: false, error: { code: "app_not_ready" } }),
    );
    expect(httpNotReadyFallback?.code).toBe("app_not_ready");
    expect(httpNotReadyFallback?.message).toContain("accessibility service is not ready yet");

    const httpNotReadyCustom = responseError(
      409,
      JSON.stringify({
        ok: false,
        error: { code: "app_not_ready", message: "com.example.App is still booting" },
      }),
    );
    expect(httpNotReadyCustom?.code).toBe("app_not_ready");
    expect(httpNotReadyCustom?.message).toBe("com.example.App is still booting");

    expect(formatDelaySec(1)).toBe("0.1s");
    expect(formatDelaySec(49)).toBe("0.1s");
    expect(formatDelaySec(149)).toBe("0.1s");
    expect(formatDelaySec(150)).toBe("0.2s");
    expect(formatDelaySec(999)).toBe("1.0s");
    expect(formatDelaySec(1005)).toBe("1.0s");
    expect(formatDelaySec(1050)).toBe("1.1s");
  });

  it("shortens same-package transitions and maintains timeline cursor", () => {
    expect(
      formatPageTransition(
        "tv.danmaku.bili/tv.danmaku.bili.HomeActivity",
        "tv.danmaku.bili/tv.danmaku.bili.DetailActivity",
      ),
    ).toBe(".HomeActivity -> .DetailActivity");
    expect(shortenActivityName("com.apple.Preferences")).toBe("com.apple.Preferences");
    expect(formatPageTransition(null, "com.apple.Preferences")).toBe("com.apple.Preferences");
    expect(formatPageTransition("com.apple.Preferences", "com.example.Demo")).toBe(
      "com.apple.Preferences -> com.example.Demo",
    );

    const buf = new TimelineBuffer(500);
    for (let i = 0; i < 250; i += 1) {
      buf.push({
        epochMs: 100 + i * 2000,
        kind: "toast",
        pkg: "com.demo",
        component: null,
        pid: null,
        detail: `"Saved ${i}"`,
      });
    }
    buf.push({ epochMs: 999_999, kind: "crash", pkg: "com.demo", component: null, pid: 42, detail: "NPE" });

    const all = buf.since(0);
    expect(all.events).toHaveLength(251);
    expect(all.events[250]!.pid).toBe(42);
    expect(all.nextCursor).toBe(251);
    expect(buf.since(251).events).toHaveLength(0);
  });

  it("tracks display geometry from compact tree headers", () => {
    expect(parseCompactTreeDimensions("[1080x2400 rotation=0]\n- TextView text=\"Ok\"")).toEqual({
      width: 1080,
      height: 2400,
      rotation: 0,
    });
    const noRotDims = parseCompactTreeDimensions("[1179x2556]\n- Button text=\"Go\"");
    expect(noRotDims).toEqual({ width: 1179, height: 2556 });
    expect(noRotDims && "rotation" in noRotDims).toBe(false);
    expect(parseCompactTreeDimensions("invalid")).toBeNull();
  });

  it("validates portable regex subset, strict camelCase selectors, and unknown option rejection", () => {
    expect(portablePattern("^\\d{2}_\\w+\\s*$")).toBe("^[0-9]{2}_[a-zA-Z0-9_]+[ \\t\\r\\n\\f\\x0B]*$");
    expect(() => portablePattern("(?=abc)foo")).toThrow(/Unsupported regex syntax/);
    expect(() => portablePattern("(foo)\\1")).toThrow(/Unsupported regex syntax/);
    expect(() => portablePattern("[a-z&&[d-f]]")).toThrow(/Unsupported regex syntax/);
    expect(() => portablePattern("a++")).toThrow(/Unsupported regex syntax/);
    expect(() => portablePattern("[]")).toThrow(/Unsupported regex syntax/);
    expect(() => portablePattern("[^]")).toThrow(/Unsupported regex syntax/);
    expect(() => portablePattern("[]a]")).toThrow(/Unsupported regex syntax/);
    expect(() => portablePattern("[^]a]")).toThrow(/Unsupported regex syntax/);
    expect(portablePattern("[\\]]")).toBe("[\\]]");
    expect(portablePattern("[^\\]]")).toBe("[^\\]]");
    expect(portablePattern("[^^]")).toBe("[^^]");

    const wired = wireCriteria({ matchId: "login_btn", matchLabel: "Sign In", matchType: "Button" });
    expect(wired.match_mode).toBe("contains");
    expect(wired.id).toBe("login_btn");
    expect(wired.label).toBe("Sign In");
    expect(wired.element_type).toBe("Button");
    expect(() => wireCriteria({ anchorText: "Row 1" })).toThrow(/anchorText/);

    expect(SELECTOR_KEYS).toEqual([
      "matchText",
      "matchLabel",
      "matchType",
      "matchId",
      "anchorText",
      "matchIndex",
      "matchMode",
    ]);
    expect(
      extractSelector({
        matchText: "Save",
        matchLabel: "Save Icon",
        matchType: "Button",
        matchIndex: 0,
        matchMode: "exact",
      }),
    ).toEqual({
      matchText: "Save",
      matchLabel: "Save Icon",
      matchType: "Button",
      matchIndex: 0,
      matchMode: "exact",
    });
    expect(() => extractSelector({ matchIndex: -1 })).toThrow(/non-negative integer/);
    expect(() => extractSelector({ matchMode: "fuzzy" })).toThrow(/matchMode/);
    expect(() => assertAllowedKeys({ include_system_ui: true }, ["includeSystemUi"], "uiTree")).toThrow(
      /Unknown option\(s\) for uiTree: include_system_ui\. Allowed keys: includeSystemUi\./,
    );
  });

  it("dedupes cross-channel events, filters page window_changed without capping count, formats unified timeline entries, and isolates eventBaselinePage", async () => {
    const anchor = 1_700_000_100_000;
    const raw = [
      {
        epochMs: anchor - 300,
        kind: "heads_up_shown" as const,
        pkg: "com.chat",
        component: null,
        pid: null,
        detail: "heads_up",
      },
      {
        epochMs: anchor - 200,
        kind: "notification" as const,
        pkg: "com.chat",
        component: null,
        pid: null,
        detail: '"Hi"',
      },
      {
        epochMs: anchor + 100,
        kind: "page_changed" as const,
        pkg: "com.demo",
        component: "com.demo/.HomeActivity",
        pid: null,
        detail: "com.demo/.LoginActivity -> com.demo/.HomeActivity",
      },
      {
        epochMs: anchor + 150,
        kind: "window_changed" as const,
        pkg: "com.demo",
        component: "com.demo/.HomeActivity",
        pid: null,
        detail: 'com.demo.HomeActivity ("DemoApp")',
      },
      {
        // Leading-dot known page matched even when window_changed omits pkg and has full class name
        epochMs: anchor + 180,
        kind: "window_changed" as const,
        pkg: null,
        component: null,
        pid: null,
        detail: 'com.demo.HomeActivity ("DemoApp")',
      },
      {
        // Same-package obfuscated/subpackage dialog with same simple class name ("a") MUST be kept
        epochMs: anchor + 200,
        kind: "window_changed" as const,
        pkg: "com.app",
        component: "com.app/com.app.dialog.a",
        pid: null,
        detail: "com.app.dialog.a",
      },
      {
        epochMs: anchor + 2500,
        kind: "window_changed" as const,
        pkg: "com.demo",
        component: "com.demo/com.demo.ClanSpaceActivity",
        pid: null,
        detail: 'com.demo.ClanSpaceActivity ("DemoApp")',
      },
      {
        epochMs: anchor + 2600,
        kind: "window_changed" as const,
        pkg: "com.demo",
        component: "com.demo/com.demo.views.LoadingDialog",
        pid: null,
        detail: "com.demo.views.LoadingDialog",
      },
      {
        epochMs: anchor + 2700,
        kind: "notification" as const,
        pkg: "com.third.party",
        component: null,
        pid: null,
        detail: '[com.third.party] "Updated"',
      },
      {
        // Duplicate notification within 1500ms -> deduped
        epochMs: anchor + 3500,
        kind: "notification" as const,
        pkg: "com.third.party",
        component: null,
        pid: null,
        detail: '[com.third.party] "Updated"',
      },
      {
        // Same notification > 1500ms later -> kept as separate occurrence
        epochMs: anchor + 5000,
        kind: "notification" as const,
        pkg: "com.third.party",
        component: null,
        pid: null,
        detail: '[com.third.party] "Updated"',
      },
    ];

    const { events } = mergeAndDedupe(raw, "com.demo/.HomeActivity", [
      "com.demo/com.demo.ClanSpaceActivity",
      "com.app/com.app.page.a",
    ]);
    // HeadsUp merged into notification; page-own window_changed dropped (both full and pkg-less expanded);
    // same-simple-name dialog in same package, real dialog, and >1.5s repeated third-party notifications kept.
    expect(events.map((e) => e.kind)).toEqual([
      "notification",
      "page_changed",
      "window_changed",
      "window_changed",
      "notification",
      "notification",
    ]);
    expect(events[0]!.detail).toContain("(heads_up)");
    expect(events[2]!.detail).toBe("com.app.dialog.a");
    expect(events[3]!.detail).toBe("com.demo.views.LoadingDialog");
    expect(events[4]!.pkg).toBe("com.third.party");
    expect(events[5]!.pkg).toBe("com.third.party");

    // Verify multiline inspect entry uses compact TIMELINE_CONTENT_INDENT (2 spaces) on continuation lines
    expect(TIMELINE_CONTENT_INDENT).toBe("  ");
    const multiRendered = formatRunTimelineEntry("+0.5s", {
      kind: "inspect",
      epochMs: anchor + 500,
      orderSeq: 5,
      text: "line1\nline2\nline3",
    });
    expect(multiRendered).toBe(
      `   +0.5s  inspect               line1\n  line2\n  line3`,
    );

    // Verify no 40-event cap
    const many = Array.from({ length: 65 }, (_, i) => ({
      epochMs: anchor + i * 2000,
      kind: "toast" as const,
      pkg: "com.demo",
      component: null,
      pid: null,
      detail: `"Msg ${i}"`,
    }));
    expect(mergeAndDedupe(many).events).toHaveLength(65);

    const unified: RunTimelineEntry[] = sortRunTimelineEntries([
      { kind: "device", epochMs: events[0]!.epochMs, orderSeq: 100, event: events[0]! },
      { kind: "call", epochMs: anchor, orderSeq: 1, op: "findElements", detail: '(text="Login") -> 1 match', durationMs: 240 },
      { kind: "call", epochMs: anchor + 50, orderSeq: 2, op: "uiTree", detail: "runs/r1/trees/0001-uitree.txt (42 lines)", durationMs: 1240 },
      { kind: "call", epochMs: anchor + 80, orderSeq: 3, op: "screenshot", detail: "runs/r1/shots/0001-screenshot.jpg (1080x2400)" },
      { kind: "action", epochMs: anchor + 200, orderSeq: 4, label: 'click(text="Login")', ok: true, durationMs: 200 },
      { kind: "device", epochMs: events[1]!.epochMs, orderSeq: 101, event: events[1]! },
      { kind: "action", epochMs: anchor + 400, orderSeq: 5, label: 'click(text="Missing")', ok: false, errorCode: "element_not_found", durationMs: 1500 },
    ]);
    const rendered = unified
      .map((e) => formatRunTimelineEntry(formatTimelineDelta(anchor, e.epochMs), e))
      .join("\n");
    expect(rendered).toContain("-0.2s  notification");
    expect(rendered).toContain("(heads_up)");
    expect(rendered).toContain('+0.0s  findElements          (text="Login") -> 1 match  0.2s');
    expect(rendered).toContain("+0.1s  uiTree                runs/r1/trees/0001-uitree.txt (42 lines)  1.2s");
    expect(rendered).toContain("+0.1s  screenshot            runs/r1/shots/0001-screenshot.jpg (1080x2400)\n");
    expect(rendered).toContain('+0.2s  >>> click(text="Login")  ok 0.2s');
    expect(rendered).toContain("+0.1s  page_changed");
    expect(rendered).toContain('+0.4s  >>> click(text="Missing")  error element_not_found 1.5s');

    const warnedActionLine = formatRunTimelineEntry("+0.1s", {
      kind: "action",
      epochMs: anchor + 100,
      orderSeq: 3,
      label: "swipe(up)",
      ok: true,
      warning: "Swipe clamped to safe area",
      durationMs: 250,
    });
    expect(warnedActionLine).toContain(">>> swipe(up)  ok 0.3s");
    expect(warnedActionLine).toContain("[warning: Swipe clamped to safe area]");

    // Collapsing consecutive isAccessibilityReady ready=false polls preserves single polls, ready=true, errors, and events
    const pollAnchor = 2_000_000;
    const rawPolls: RunTimelineEntry[] = [
      { kind: "action", epochMs: pollAnchor, orderSeq: 1, label: "openApp(com.demo.App)", ok: true, durationMs: 20 },
      // Single ready=false followed by device event -> stays uncollapsed
      { kind: "call", epochMs: pollAnchor + 100, orderSeq: 2, op: "isAccessibilityReady", detail: "ready=false (booting)", durationMs: 30 },
      {
        kind: "device",
        epochMs: pollAnchor + 200,
        orderSeq: 100,
        event: { epochMs: pollAnchor + 200, kind: "app_changed", pkg: "com.demo.App", component: "com.demo.App", pid: null, detail: "com.demo.App" },
      },
      // 14 consecutive ready=false polls spanning 7.2s -> collapsed into one summary line
      ...Array.from({ length: 14 }, (_, idx): RunTimelineEntry => ({
        kind: "call",
        epochMs: pollAnchor + 300 + idx * 550,
        orderSeq: 3 + idx,
        op: "isAccessibilityReady",
        detail: "ready=false (com.demo.App)",
        durationMs: 50,
      })),
      // Error line breaks any run and stays intact
      { kind: "call", epochMs: pollAnchor + 8000, orderSeq: 17, op: "isAccessibilityReady", detail: "error timeout 3.0s", durationMs: 3000 },
      // 2 more ready=false polls followed by ready=true
      { kind: "call", epochMs: pollAnchor + 11100, orderSeq: 18, op: "isAccessibilityReady", detail: "ready=false", durationMs: 20 },
      { kind: "call", epochMs: pollAnchor + 11600, orderSeq: 19, op: "isAccessibilityReady", detail: "ready=false", durationMs: 100 },
      { kind: "call", epochMs: pollAnchor + 12100, orderSeq: 20, op: "isAccessibilityReady", detail: "ready=true (com.demo.App)", durationMs: 20 },
    ];
    const collapsedPolls = collapseRunTimelineEntries(rawPolls);
    const renderedPolls = collapsedPolls
      .map((e) => formatRunTimelineEntry(formatTimelineDelta(pollAnchor, e.epochMs), e))
      .join("\n");
    expect(collapsedPolls).toHaveLength(7);
    expect(renderedPolls).toContain("+0.1s  isAccessibilityReady  ready=false (booting)  0.0s");
    expect(renderedPolls).toContain("+0.2s  app_changed           com.demo.App");
    expect(renderedPolls).toContain("+0.3s  isAccessibilityReady x14 ready=false (7.2s)\n");
    expect(renderedPolls).toContain("+8.0s  isAccessibilityReady  error timeout 3.0s\n");
    expect(renderedPolls).toContain("+11.1s  isAccessibilityReady x2 ready=false (0.6s)\n");
    expect(renderedPolls).toContain("+12.1s  isAccessibilityReady  ready=true (com.demo.App)  0.0s");

    const watchdogLine = formatRunTimelineEntry("+0.2s", {
      kind: "device",
      epochMs: anchor + 200,
      orderSeq: 102,
      event: {
        epochMs: anchor + 200,
        kind: "watchdog",
        pkg: "com.ios.demo",
        component: null,
        pid: 77,
        detail: "com.ios.demo (pid=77) code=0x8badf00d reason: timeout log_path: logs/watchdog-0001.log",
      },
    });
    expect(watchdogLine).toContain("  +0.2s  watchdog              com.ios.demo (pid=77) code=0x8badf00d");

    const seenBaselines: Array<string | null> = [];
    const session = new Session({
      id: "s1",
      platform: "android",
      provider: {
        async pollCrashes() {
          return { reports: [], maxEpochMs: null };
        },
        async pollSystemEvents(
          _c: unknown,
          _since: number,
          _tracked: ReadonlySet<string>,
          baselinePage: string | null,
          envBaseline: unknown,
        ) {
          seenBaselines.push(baselinePage);
          return {
            events: [],
            anrs: [],
            maxEpochMs: null,
            updatedEnv: envBaseline,
            discoveredPackages: [],
          };
        },
        async uiSignals() {
          return { nowEpochMs: Date.now() + 5000, keyboardVisible: false, events: [] };
        },
      } as unknown as DeviceProvider,
      connection: { serial: "D1", token: "T1" },
      runDir: {
        workspaceRoot: "/tmp/ws",
        saveCrashLog: () => ({ absPath: "", relPath: "", runRelPath: "" }),
        saveAnrLog: () => ({ absPath: "", relPath: "", runRelPath: "" }),
        saveWatchdogLog: () => ({ absPath: "", relPath: "", runRelPath: "" }),
        appendTrace: () => {},
      } as unknown as RunDir,
      goal: "clock",
      trackedPackages: new Set(),
      epochMs: Date.now() + 5000,
      warnings: [],
    });
    expect(session.clockOffsetMs).toBeGreaterThan(4000);
    expect(session.estimateDeviceEpochMs()).toBeGreaterThan(Date.now() + 3500);

    session.eventBaselinePage = "com.demo/.PageA";
    session.observePage("com.demo/.PageB");
    expect(session.currentPage).toBe("com.demo/.PageB");
    expect(session.eventBaselinePage).toBe("com.demo/.PageA");

    const polled = await session.pollDeviceEvents(session.currentPage);
    expect(seenBaselines).toEqual(["com.demo/.PageA"]);
    expect(polled.newEvents.some((e) => e.kind === "page_changed" && e.detail.includes(".PageA -> .PageB"))).toBe(true);
    expect(session.eventBaselinePage).toBe("com.demo/.PageB");
  });

  it("validates OpenUrlParamsSchema, SetClipboardParamsSchema, and PressKeyParamsSchema", () => {
    expect(OpenUrlParamsSchema.parse({ url: "https://example.com" })).toEqual({
      url: "https://example.com",
    });
    expect(OpenUrlParamsSchema.safeParse({ url: "" }).success).toBe(false);

    expect(SetClipboardParamsSchema.parse({ text: "hello" })).toEqual({ text: "hello" });
    expect(SetClipboardParamsSchema.safeParse({ text: "" }).success).toBe(false);

    expect(PressKeyParamsSchema.parse({ key: "home" })).toEqual({ key: "home" });
    expect(PressKeyParamsSchema.parse({ key: "paste" })).toEqual({ key: "paste" });
    expect(PressKeyParamsSchema.parse({ key: "backspace", count: 3 })).toEqual({
      key: "backspace",
      count: 3,
    });
    expect(PressKeyParamsSchema.safeParse({ key: "backspace", count: 0 }).success).toBe(false);
    expect(PressKeyParamsSchema.safeParse({ key: "backspace", count: 201 }).success).toBe(false);
  });

  it("SessionManager routes via providerFactory(platform) and collects prepare() warnings without calling ensureAppListPermission", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tea-sm-provider-"));
    try {
      const seenPlatforms: string[] = [];
      let disposedConn: unknown = null;
      const fakeProvider: DeviceProvider = {
        platform: "android",
        capabilities: () => ({
          platform: "android",
          supportedKeys: ["home", "enter", "backspace", "back", "recents", "notifications"],
          supportsAppEntry: true,
          supportsInputAppend: true,
          supportsElementRef: false,
        }),
        prepare: async () => ({
          connection: { serial: "emu-1", token: "tok" },
          warnings: ["Application names may be unavailable in listApps: denied"],
        }),
        dispose: async (c) => {
          disposedConn = c;
        },
        deviceEpochMs: async () => Date.now(),
        page: async () => "com.demo/.MainActivity",
        tree: async () => ({ tree: "[1080x2400 rotation=0]" }),
        shot: async () => ({
          bytes: Buffer.from([1]),
          meta: { width: 1, height: 1, format: "png" },
        }),
        apps: async () => [],
        launch: async () => "com.demo/.MainActivity",
        stop: async () => {},
        openUrl: async (_c, u) => u,
        setClipboard: async (_c, t) => t,
        pressKey: async (_c, k) => k,
        perform: async () => "ok",
        waitTransient: async () => ({ matched: false, timedOut: true, elapsedMs: 10 }),
        uiSignals: async () => emptyUiSignals(),
        pollCrashes: async () => ({ reports: [], maxEpochMs: null }),
        pollSystemEvents: async (_c, _since, _tracked, _page, env) => ({
          events: [],
          anrs: [],
          watchdogs: [
            {
              timestampMs: 1_700_000_000_500,
              app: "com.ios.demo",
              pid: 99,
              terminationCode: "0x8badf00d",
              reason: "failed to scene-update in time",
              stack: ["0 CoreFoundation 0x100"],
            },
          ],
          maxEpochMs: 1_700_000_000_500,
          updatedEnv: env,
          discoveredPackages: [],
        }),
      };

      const sm = new SessionManager((platform) => {
        seenPlatforms.push(platform);
        return fakeProvider;
      });
      const { session } = await sm.start({
        platform: "android",
        goal: "test",
        workspace_root: tmpDir,
      });
      expect(seenPlatforms).toEqual(["android"]);
      expect(session.warnings).toContain("Application names may be unavailable in listApps: denied");
      expect("ensureAppListPermission" in fakeProvider).toBe(false);

      const polled = await session.pollDeviceEvents(session.currentPage);
      const wdEv = polled.newEvents.find((e) => e.kind === "watchdog");
      expect(wdEv).toBeDefined();
      expect(wdEv?.pkg).toBe("com.ios.demo");
      expect(wdEv?.pid).toBe(99);
      expect(wdEv?.detail).toContain("0x8badf00d");
      expect(wdEv?.detail).toContain("watchdog-0001.log");

      const traceRows = fs
        .readFileSync(session.runDir.tracePath(), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(
        traceRows.some(
          (r) => r.type === "event" && r.kind === "watchdog" && r.log === "logs/watchdog-0001.log",
        ),
      ).toBe(true);

      // Internal SessionManager.start supports platform: "ios-simulator" via providerFactory
      await sm.start({
        platform: "ios-simulator",
        goal: "test ios routing",
        workspace_root: tmpDir,
      });
      expect(seenPlatforms).toEqual(["android", "ios-simulator"]);
      expect(disposedConn).toEqual({ serial: "emu-1", token: "tok" });

      await sm.stopAsync();

      // Default providerFactory resolves Android, iOS Simulator & iOS Device providers and rejects unsupported platforms without leaving orphan runs/
      expect(createDefaultProvider("android")).toBeInstanceOf(AndroidProvider);
      expect(createDefaultProvider("ios-simulator")).toBeInstanceOf(IosSimulatorProvider);
      expect(createDefaultProvider("ios-device")).toBeInstanceOf(IosDeviceProvider);
      const unsupportedTmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-sm-unsupported-"));
      try {
        const defaultSm = new SessionManager();
        await expect(
          defaultSm.start({
            platform: "unknown" as TargetPlatform,
            goal: "unsupported",
            workspace_root: unsupportedTmp,
          }),
        ).rejects.toMatchObject({ code: "invalid_argument" });
        expect(fs.existsSync(path.join(unsupportedTmp, "runs"))).toBe(false);
      } finally {
        fs.rmSync(unsupportedTmp, { recursive: true, force: true });
      }
      expect(emptyEnvBaseline()).toEqual({
        orientation: null,
        screenState: null,
        networkState: null,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("builds platform-isolated API references and mismatch notices for Android and iOS", () => {
    const server = new TeaServer();
    expect(SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(600);

    const iosRef = buildApiReference(server, "ios-simulator");
    expect(iosRef).toContain("appId");
    expect(iosRef).toContain("bundle ID");
    expect(iosRef).toContain('"home" | "enter" | "backspace"');
    expect(iosRef).toContain("tea.setClipboard(");
    expect(iosRef).toContain("Paste");
    expect(iosRef).toContain("Allow Paste");
    expect(iosRef).toContain("app_changed");
    expect(iosRef).toContain("currentApp");
    expect(iosRef).toContain("value");
    expect(iosRef).toContain("SpringBoard");
    expect(iosRef).toContain("target_occluded");
    expect(iosRef).toContain("bundleId");
    expect(iosRef).toContain(".ips");
    expect(iosRef).toContain("Watchdog");
    expect(iosRef).toContain("truncated");
    for (const forbidden of [
      "tea.paste(",
      "ACTION_SET_TEXT",
      "recents",
      "notifications",
      "entries",
      "ANR",
      "Android",
      "android",
      "clickable",
      "inputType",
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
    ]) {
      expect(iosRef, `iOS API reference leaked forbidden term ${forbidden}`).not.toContain(
        forbidden,
      );
    }

    const androidWithMismatch = buildApiReference(server, "android", {
      requestedPlatform: "ios-simulator",
    });
    expect(androidWithMismatch).toContain("ios-simulator");
    expect(androidWithMismatch).toContain("android");
    expect(androidWithMismatch).toContain("ACTION_SET_TEXT");
    expect(androidWithMismatch).toContain("package name");
    expect(androidWithMismatch).toContain("clickable");
    expect(androidWithMismatch).toContain("tea.setClipboard(");
    expect(androidWithMismatch).toContain('tea.pressKey("paste")');
    expect(androidWithMismatch).toContain("page_changed");
    expect(androidWithMismatch).not.toContain("tea.paste(");
  });

  it("preserves rapid state-family toggling in mergeAndDedupe while deduping bursts across >6 intervening events and respecting component", () => {
    const t0 = 1_700_000_200_000;

    // Keyboard toggling within 1.5s MUST be preserved
    const kbEvents = mergeAndDedupe([
      { epochMs: t0, kind: "keyboard_shown", pkg: null, component: null, pid: null, detail: "" },
      { epochMs: t0 + 200, kind: "keyboard_hidden", pkg: null, component: null, pid: null, detail: "" },
      { epochMs: t0 + 400, kind: "keyboard_shown", pkg: null, component: null, pid: null, detail: "" },
    ]).events;
    expect(kbEvents.map((e) => e.kind)).toEqual([
      "keyboard_shown",
      "keyboard_hidden",
      "keyboard_shown",
    ]);

    // Page toggling A -> B -> A -> B within 1.5s MUST be preserved
    const pageToggle = mergeAndDedupe([
      { epochMs: t0, kind: "page_changed", pkg: "com.demo", component: "com.demo/.B", pid: null, detail: ".A -> .B" },
      { epochMs: t0 + 300, kind: "page_changed", pkg: "com.demo", component: "com.demo/.A", pid: null, detail: ".B -> .A" },
      { epochMs: t0 + 600, kind: "page_changed", pkg: "com.demo", component: "com.demo/.B", pid: null, detail: ".A -> .B" },
    ]).events;
    expect(pageToggle.map((e) => e.detail)).toEqual([".A -> .B", ".B -> .A", ".A -> .B"]);

    // Duplicate notification separated by >6 unrelated events within 1.5s IS deduped
    const burst = [
      { epochMs: t0, kind: "notification" as const, pkg: "com.app", component: null, pid: null, detail: '"Ping"' },
      ...Array.from({ length: 8 }, (_, i) => ({
        epochMs: t0 + 50 * (i + 1),
        kind: "toast" as const,
        pkg: "com.other",
        component: null,
        pid: null,
        detail: `"T${i}"`,
      })),
      { epochMs: t0 + 500, kind: "notification" as const, pkg: "com.app", component: null, pid: null, detail: '"Ping"' },
    ];
    const dedupedBurst = mergeAndDedupe(burst).events;
    expect(dedupedBurst.filter((e) => e.kind === "notification")).toHaveLength(1);

    // Same kind/pkg/detail but distinct component within 1.5s is NOT deduped
    const diffComp = mergeAndDedupe([
      { epochMs: t0, kind: "window_changed", pkg: "com.app", component: "com.app/.DialogA", pid: null, detail: "Popup" },
      { epochMs: t0 + 100, kind: "window_changed", pkg: "com.app", component: "com.app/.DialogB", pid: null, detail: "Popup" },
    ]).events;
    expect(diffComp).toHaveLength(2);
  });

  it("recovers eventBaselinePage in pollDeviceEvents after null startup refreshPage and survives partial telemetry rejection", async () => {
    let crashShouldReject = false;
    const session = new Session({
      id: "s-recover",
      platform: "android",
      provider: {
        async page() {
          return null;
        },
        async pollCrashes() {
          if (crashShouldReject) throw new Error("logcat transient failure");
          return { reports: [], maxEpochMs: null };
        },
        async pollSystemEvents(
          _c: unknown,
          _since: number,
          _tracked: ReadonlySet<string>,
          _baseline: string | null,
          envBaseline: unknown,
        ) {
          return {
            events: [
              {
                epochMs: Date.now(),
                kind: "toast" as const,
                pkg: "com.demo",
                component: null,
                pid: null,
                detail: '"Still received"',
              },
            ],
            anrs: [],
            watchdogs: [],
            maxEpochMs: null,
            updatedEnv: envBaseline,
            discoveredPackages: [],
          };
        },
        async uiSignals() {
          return { nowEpochMs: Date.now(), keyboardVisible: false, events: [] };
        },
      } as unknown as DeviceProvider,
      connection: { serial: "D1", token: "T1" },
      runDir: {
        workspaceRoot: "/tmp/ws",
        saveCrashLog: () => ({ absPath: "", relPath: "", runRelPath: "" }),
        saveAnrLog: () => ({ absPath: "", relPath: "", runRelPath: "" }),
        saveWatchdogLog: () => ({ absPath: "", relPath: "", runRelPath: "" }),
        appendTrace: () => {},
      } as unknown as RunDir,
      goal: "baseline recovery",
      trackedPackages: new Set(),
      epochMs: Date.now(),
      warnings: [],
    });

    // Startup refreshPage returned null -> baseline starts null
    await session.refreshPage();
    expect(session.currentPage).toBeNull();
    expect(session.eventBaselinePage).toBeNull();

    // Observe PageA (must NOT mutate eventBaselinePage)
    session.observePage("com.demo/.PageA");
    expect(session.eventBaselinePage).toBeNull();

    // First pollDeviceEvents recovers baseline to PageA without synthesizing null->PageA,
    // and still collects events from pollSystemEvents even if pollCrashes rejects!
    crashShouldReject = true;
    const poll1 = await session.pollDeviceEvents(session.currentPage);
    expect(session.eventBaselinePage).toBe("com.demo/.PageA");
    expect(poll1.newEvents.some((e) => e.kind === "page_changed")).toBe(false);
    expect(poll1.newEvents.some((e) => e.kind === "toast" && e.detail === '"Still received"')).toBe(true);

    // Subsequent navigation to PageB now emits synthetic page_changed .PageA -> .PageB
    crashShouldReject = false;
    session.observePage("com.demo/.PageB");
    const poll2 = await session.pollDeviceEvents(session.currentPage);
    expect(
      poll2.newEvents.some(
        (e) => e.kind === "page_changed" && e.detail.includes(".PageA -> .PageB"),
      ),
    ).toBe(true);
    expect(session.eventBaselinePage).toBe("com.demo/.PageB");
  });

  it("resolves adb, helper apk, and apkVersion via config.ts env overrides and metadata files", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-config-test-"));
    const prevEnv = {
      TEA_ADB: process.env.TEA_ADB,
      ADB: process.env.ADB,
      ANDROID_HOME: process.env.ANDROID_HOME,
      ANDROID_SDK_ROOT: process.env.ANDROID_SDK_ROOT,
      TEA_HELPER_APK: process.env.TEA_HELPER_APK,
    };
    try {
      // resolveAdb respects TEA_ADB > ADB > ANDROID_HOME/platform-tools/adb
      process.env.TEA_ADB = "/custom/tea-adb";
      process.env.ADB = "/custom/adb";
      expect(resolveAdb()).toBe("/custom/tea-adb");

      delete process.env.TEA_ADB;
      expect(resolveAdb()).toBe("/custom/adb");

      delete process.env.ADB;
      const fakeSdk = path.join(tmp, "sdk");
      const exe = process.platform === "win32" ? "adb.exe" : "adb";
      const fakeAdb = path.join(fakeSdk, "platform-tools", exe);
      fs.mkdirSync(path.dirname(fakeAdb), { recursive: true });
      fs.writeFileSync(fakeAdb, "#!/bin/sh\n");
      process.env.ANDROID_HOME = fakeSdk;
      delete process.env.ANDROID_SDK_ROOT;
      expect(resolveAdb()).toBe(fakeAdb);

      // resolveApk respects TEA_HELPER_APK when file exists and returns null when missing
      const apkDir = path.join(tmp, "apk-out");
      fs.mkdirSync(apkDir, { recursive: true });
      const apkPath = path.join(apkDir, "app-debug.apk");
      fs.writeFileSync(apkPath, "apk-bytes");

      process.env.TEA_HELPER_APK = apkPath;
      expect(resolveApk()).toBe(apkPath);

      process.env.TEA_HELPER_APK = path.join(tmp, "does-not-exist.apk");
      expect(resolveApk()).toBeNull();

      // apkVersionInfo reads sibling output-metadata.json
      expect(apkVersionInfo(apkPath)).toBeNull();
      fs.writeFileSync(
        path.join(apkDir, "output-metadata.json"),
        JSON.stringify({ elements: [{ versionCode: 100, versionName: "1.2.3" }] }),
      );
      expect(apkVersionInfo(apkPath)).toEqual({ versionCode: 100, versionName: "1.2.3" });

      fs.writeFileSync(
        path.join(apkDir, "output-metadata.json"),
        JSON.stringify({ elements: [{ versionName: "1.2.4" }] }),
      );
      expect(apkVersionInfo(apkPath)).toEqual({ versionCode: null, versionName: "1.2.4" });

      fs.writeFileSync(path.join(apkDir, "output-metadata.json"), "{ invalid json");
      expect(apkVersionInfo(apkPath)).toBeNull();

      // resolveApk falls back to bundled <packageDir>/apks/app-release.apk when workspace builds are absent
      delete process.env.TEA_HELPER_APK;
      const emptyDir = path.join(tmp, "empty-workspace");
      const fakePkg = path.join(tmp, "fake-pkg");
      fs.mkdirSync(emptyDir, { recursive: true });
      fs.mkdirSync(path.join(fakePkg, "apks"), { recursive: true });
      const bundledApk = path.join(fakePkg, "apks", "app-release.apk");
      fs.writeFileSync(bundledApk, "bundled-apk");
      expect(resolveApk({ cwd: emptyDir, repoDir: emptyDir, packageDir: fakePkg })).toBe(bundledApk);

      // Workspace build overrides bundled APK when present
      const wsApk = path.join(
        emptyDir,
        "apps",
        "android-helper",
        "app",
        "build",
        "outputs",
        "apk",
        "release",
        "app-release.apk",
      );
      fs.mkdirSync(path.dirname(wsApk), { recursive: true });
      fs.writeFileSync(wsApk, "workspace-apk");
      expect(resolveApk({ cwd: emptyDir, repoDir: emptyDir, packageDir: fakePkg })).toBe(wsApk);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("maps runtime TargetPlatform values to archive OsFamily cleanly via platformOsFamily/isIosPlatform/normalizeOsFamily", () => {
    expect(TARGET_PLATFORMS).toEqual(["android", "ios-simulator", "ios-device"]);
    expect(EXPOSED_PLATFORMS).toEqual(["android", "ios-simulator"]);
    expect(platformOsFamily("android")).toBe("android");
    expect(platformOsFamily("ios")).toBe("ios");
    expect(platformOsFamily("ios-simulator")).toBe("ios");
    expect(platformOsFamily("ios-device")).toBe("ios");

    expect(isIosPlatform("android")).toBe(false);
    expect(isIosPlatform("ios")).toBe(true);
    expect(isIosPlatform("ios-simulator")).toBe(true);
    expect(isIosPlatform("ios-device")).toBe(true);
    expect(isIosPlatform(null)).toBe(false);
    expect(isIosPlatform(undefined)).toBe(false);

    expect(normalizeOsFamily("android")).toBe("android");
    expect(normalizeOsFamily(" ANDROID ")).toBe("android");
    expect(normalizeOsFamily("ios")).toBe("ios");
    expect(normalizeOsFamily("ios-simulator")).toBe("ios");
    expect(normalizeOsFamily("IOS-DEVICE")).toBe("ios");
    expect(normalizeOsFamily("web")).toBeNull();
    expect(normalizeOsFamily("")).toBeNull();
    expect(normalizeOsFamily(null)).toBeNull();
    expect(normalizeOsFamily(undefined)).toBeNull();
  });

  it("SessionManager.start awaits previous session dispose() before calling next provider.prepare()", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tea-sm-dispose-order-"));
    try {
      const order: string[] = [];
      let callIdx = 0;
      const makeProvider = (platform: TargetPlatform): DeviceProvider => ({
        platform,
        capabilities: () => ({
          platform,
          supportedKeys: ["home", "enter", "backspace"],
          supportsAppEntry: false,
          supportsInputAppend: false,
          supportsElementRef: true,
        }),
        prepare: async () => {
          callIdx += 1;
          if (callIdx === 2) {
            order.push("prepare:start");
          }
          return {
            connection: { serial: `dev-${callIdx}` },
            warnings: [],
          };
        },
        dispose: async () => {
          order.push("dispose:start");
          await new Promise((r) => setTimeout(r, 30));
          order.push("dispose:end");
        },
        deviceEpochMs: async () => Date.now(),
        page: async () => "com.example.App",
        tree: async () => ({ tree: "[1179x2556]" }),
        shot: async () => ({
          bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
          meta: { width: 1, height: 1, format: "jpeg" },
        }),
        apps: async () => [],
        launch: async (_c, appId) => appId,
        stop: async () => {},
        openUrl: async (_c, url) => url,
        setClipboard: async (_c, t) => t,
        pressKey: async (_c, k) => k,
        perform: async () => "ok",
        waitTransient: async () => ({ matched: false, timedOut: true, elapsedMs: 10 }),
        uiSignals: async () => emptyUiSignals(),
        pollCrashes: async () => ({ reports: [], maxEpochMs: null }),
        pollSystemEvents: async (_c, _since, _tracked, _page, env) => ({
          events: [],
          anrs: [],
          maxEpochMs: null,
          updatedEnv: env,
          discoveredPackages: [],
        }),
      });

      const sm = new SessionManager((platform) => makeProvider(platform));
      await sm.start({
        platform: "ios-device",
        goal: "first session",
        workspace_root: tmpDir,
      });
      const { session: second } = await sm.start({
        platform: "ios-device",
        goal: "second session",
        workspace_root: tmpDir,
      });

      expect(order).toEqual(["dispose:start", "dispose:end", "prepare:start"]);
      expect(second.warnings).toEqual([]);
      expect("setupNotes" in second).toBe(false);
      await sm.stopAsync();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("computePerformBudgetMs defaults wait to 0, honors custom minBudgetMs, and failure catalog covers bad_request and interrupted", () => {
    expect(computePerformBudgetMs({})).toBe(6000);
    expect(computePerformBudgetMs({}, 10_000)).toBe(10_000);
    expect(computePerformBudgetMs({ timeout_ms: 500 }, 10_000)).toBe(10_000);
    expect(computePerformBudgetMs({ timeout_ms: 5000 })).toBe(8000);
    expect(computePerformBudgetMs({ timeout_ms: 8000 }, 10_000)).toBe(11_000);
    expect(computePerformBudgetMs({ duration: 4000 })).toBe(7000);
    expect(computePerformBudgetMs({ duration_ms: 5000 }, 10_000)).toBe(10_000);

    const badReq = errorDetail({ code: "bad_request", message: "" }, "click");
    expect(badReq).toContain("[bad_request] op=click");
    expect(badReq).toContain("parameters or bounds");
    expect(badReq).toContain("tea_get_api_reference");

    const interrupted = errorDetail({ code: "interrupted", message: "" }, "swipe");
    expect(interrupted).toContain("[interrupted] op=swipe");
    expect(interrupted).toContain("interrupted by the system");
    expect(interrupted).toContain("tea.uiTree()");

    const staleErr = responseError(
      409,
      JSON.stringify({
        ok: false,
        error: { code: "stale_element", message: "Element '@e9' is stale." },
      }),
    );
    expect(staleErr?.code).toBe("stale_element");
    const staleDetail = errorDetail(staleErr!, "click", "@e9");
    expect(staleDetail).toContain("[stale_element] op=click | target=@e9");
    expect(staleDetail).toContain("Re-run `tea.uiTree()` to inspect the current UI and obtain fresh `@eN` refs before retrying.");

    const setupErr = helperSetupRequiredError("ios-simulator", "Helper is not installed.", "SIM-1");
    expect(setupErr.code).toBe("helper_setup_required");
    expect(setupErr.message).toContain("Helper is not installed.");
    expect(setupErr.message).toContain("setup-helper.mjs --platform ios-simulator --device SIM-1");
    expect(setupErr.message).not.toContain("in a terminal");
    expect(setupErr.message).not.toContain("retry `preflight`");
    const setupRendered = errorDetail(setupErr, "preflight");
    expect(setupRendered.match(/in a terminal/g) ?? []).toHaveLength(1);
    expect(setupRendered.match(/retry `preflight`/g) ?? []).toHaveLength(1);
  });

  it("preserves true event_epoch_ms on trace.jsonl event records and consumes/dedups iOS helper app_changed events without duplicates", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-event-epoch-"));
    try {
      const runDir = RunDir.create(tmp);
      const trueEventEpoch1 = 1_700_000_001_234;
      const trueEventEpoch2 = 1_700_000_003_456;
      const passiveEventEpoch = 1_700_000_000_777;
      let passiveQueue = [
        {
          epochMs: passiveEventEpoch,
          kind: "user_interaction" as const,
          pkg: null,
          component: null,
          pid: null,
          detail: "tap [10,20]",
        },
      ];
      let activeApp = "com.example.AppB";
      let signalEvents = [
        {
          epochMs: trueEventEpoch1,
          kind: "app_changed" as const,
          pkg: "com.example.AppB",
          component: "com.example.AppB",
          pid: null,
          detail: "com.example.AppA -> com.example.AppB",
        },
        // Duplicate echo within 1500ms should dedup in mergeAndDedupe
        {
          epochMs: trueEventEpoch1 + 200,
          kind: "app_changed" as const,
          pkg: "com.example.AppB",
          component: "com.example.AppB",
          pid: null,
          detail: "com.example.AppA -> com.example.AppB",
        },
      ];

      const session = new Session({
        id: "ios-ev-1",
        platform: "ios-simulator",
        provider: {
          platform: "ios-simulator",
          capabilities: () => ({
            platform: "ios-simulator",
            supportedKeys: ["home", "enter", "backspace"],
            supportsAppEntry: false,
            supportsInputAppend: false,
            supportsElementRef: true,
          }),
          drainBufferedEvents: () => passiveQueue.splice(0),
          pollCrashes: async () => ({ reports: [], maxEpochMs: null }),
          pollSystemEvents: (async (_c, _s, _t, _l, env) => ({
            events: [],
            anrs: [],
            watchdogs: [],
            maxEpochMs: null,
            updatedEnv: env,
            discoveredPackages: [],
          })) as DeviceProvider["pollSystemEvents"],
          uiSignals: async () => ({
            nowEpochMs: Date.now(),
            keyboardVisible: false,
            activeApp,
            events: signalEvents.splice(0),
          }),
        } as unknown as DeviceProvider,
        connection: { serial: "SIM-EV" },
        runDir,
        goal: "Verify event_epoch_ms and iOS app_changed dedup",
        trackedPackages: new Set(),
        epochMs: Date.now(),
        warnings: [],
      });

      session.eventBaselinePage = "com.example.AppA";
      session.currentPage = "com.example.AppA";

      // 1. Passive drain records true event_epoch_ms
      session.drainPassiveEvents(1);

      // 2. Poll with helper-emitted app_changed A -> B (does NOT synthesize a duplicate A -> B)
      const polled1 = await session.pollDeviceEvents(null, 2);
      expect(polled1.newEvents.filter((e) => e.kind === "app_changed")).toHaveLength(2);
      const deduped1 = mergeAndDedupe(polled1.newEvents, session.currentPage, session.observedPages).events;
      expect(deduped1.filter((e) => e.kind === "app_changed")).toHaveLength(1);
      expect(deduped1[0]!.epochMs).toBe(trueEventEpoch1);

      // 3. Round-trip B -> A -> B preserves both real transitions
      activeApp = "com.example.AppB";
      signalEvents = [
        {
          epochMs: trueEventEpoch2,
          kind: "app_changed",
          pkg: "com.example.AppA",
          component: "com.example.AppA",
          pid: null,
          detail: "com.example.AppB -> com.example.AppA",
        },
        {
          epochMs: trueEventEpoch2 + 500,
          kind: "app_changed",
          pkg: "com.example.AppB",
          component: "com.example.AppB",
          pid: null,
          detail: "com.example.AppA -> com.example.AppB",
        },
      ];
      const polled2 = await session.pollDeviceEvents(null, 3);
      const deduped2 = mergeAndDedupe(polled2.newEvents, session.currentPage, session.observedPages).events;
      expect(deduped2.map((e) => e.detail)).toEqual([
        "com.example.AppB -> com.example.AppA",
        "com.example.AppA -> com.example.AppB",
      ]);

      const rows = fs
        .readFileSync(runDir.tracePath(), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const eventRows = rows.filter((r) => r.type === "event");
      expect(eventRows.map((r) => r.event_epoch_ms)).toEqual([
        passiveEventEpoch,
        trueEventEpoch1,
        trueEventEpoch1 + 200,
        trueEventEpoch2,
        trueEventEpoch2 + 500,
      ]);
      // Append elapsed_ms stays monotonic even though event_epoch_ms is in the past
      for (let i = 1; i < rows.length; i += 1) {
        expect(Number(rows[i]!.elapsed_ms)).toBeGreaterThanOrEqual(Number(rows[i - 1]!.elapsed_ms));
      }
      // True event_epoch_ms differs from drain wall-clock timestamp
      expect(Date.parse(String(eventRows[0]!.ts))).not.toBe(passiveEventEpoch);
      // P0-3: iOS observePage and pollDeviceEvents never populate trackedPackages
      session.observePage("com.example.AppC");
      expect(session.trackedPackages.size).toBe(0);
      expect(session.observedPages.has("com.example.AppB")).toBe(true);
      expect(session.observedPages.has("com.example.AppC")).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("clears Session.observation.geometry on orientation changes in pollDeviceEvents (P1-4)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-orient-clear-"));
    try {
      let nextOrientation: string | null = "portrait";
      let emitOrientationEvent = false;
      const runDir = RunDir.create(tmp);
      const session = new Session({
        id: "s-orient",
        platform: "android",
        provider: {
          pollCrashes: async () => ({ reports: [], maxEpochMs: null }),
          pollSystemEvents: (async (_c, _s, _t, _l, env) => ({
            events: emitOrientationEvent
              ? [
                  {
                    epochMs: Date.now(),
                    kind: "orientation_changed" as const,
                    pkg: null,
                    component: null,
                    pid: null,
                    detail: "portrait -> landscape",
                  },
                ]
              : [],
            anrs: [],
            watchdogs: [],
            maxEpochMs: null,
            updatedEnv: { ...env, orientation: nextOrientation },
            discoveredPackages: [],
          })) as DeviceProvider["pollSystemEvents"],
          uiSignals: async () => emptyUiSignals(),
        } as unknown as DeviceProvider,
        connection: { serial: "D-ORIENT", token: "tok" },
        runDir,
        goal: "Verify geometry invalidation on orientation change",
        trackedPackages: new Set(),
        epochMs: Date.now(),
        warnings: [],
      });

      // Establish baseline orientation ("portrait") and record geometry
      await session.pollDeviceEvents();
      session.recordGeometry(1080, 2400);
      expect(session.geometry).toEqual({ width: 1080, height: 2400 });
      session.recordGeometry(0, 100);
      expect(session.geometry).toEqual({ width: 1080, height: 2400 });

      // Same orientation keeps cached geometry
      await session.pollDeviceEvents();
      expect(session.geometry).toEqual({ width: 1080, height: 2400 });

      // 1. updatedEnv.orientation transition clears cached geometry even without an explicit event
      nextOrientation = "landscape";
      await session.pollDeviceEvents();
      expect(session.geometry).toBeNull();

      // 2. Explicit orientation_changed event also clears cached geometry
      session.recordGeometry(2400, 1080);
      emitOrientationEvent = true;
      await session.pollDeviceEvents();
      expect(session.geometry).toBeNull();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("foregroundHeader renders null for empty/null/undefined and requestHelperTextWithResponse preserves 401 body when onUnauthorizedRetry returns false", async () => {
    expect(foregroundHeader("android", null)).toBe("page: null");
    expect(foregroundHeader("android", undefined)).toBe("page: null");
    expect(foregroundHeader("android", "")).toBe("page: null");
    expect(foregroundHeader("android", "com.demo/.Main")).toBe("page: com.demo/.Main");
    expect(foregroundHeader("ios-simulator", null)).toBe("app: null");
    expect(foregroundHeader("ios-simulator", "")).toBe("app: null");
    expect(foregroundHeader("ios-simulator", "com.example.App")).toBe("app: com.example.App");

    // When onUnauthorizedRetry returns false, the original 401 response body must remain readable
    let calls = 0;
    const noRetryErr = await requestHelperTextWithResponse({
      baseUrl: "http://127.0.0.1:18888",
      endpointPath: "/tree",
      body: null,
      budgetMs: 2_000,
      fetchImpl: async () => {
        calls += 1;
        return new Response(
          JSON.stringify({ ok: false, error: { code: "unauthorized", message: "token mismatch" } }),
          { status: 401 },
        );
      },
      onUnauthorizedRetry: async () => false,
    }).catch((e: unknown) => e);
    expect(calls).toBe(1);
    expect(noRetryErr).toMatchObject({ kind: "authentication", code: "authentication_failed" });

    // When onUnauthorizedRetry returns true, stale body is cancelled and request retries once
    let retryCalls = 0;
    const retried = await requestHelperTextWithResponse({
      baseUrl: "http://127.0.0.1:18888",
      endpointPath: "/tree",
      body: null,
      budgetMs: 2_000,
      fetchImpl: async () => {
        retryCalls += 1;
        if (retryCalls === 1) {
          return new Response(
            JSON.stringify({ ok: false, error: { code: "unauthorized", message: "stale" } }),
            { status: 401 },
          );
        }
        return new Response("[1080x2400]", { status: 200 });
      },
      onUnauthorizedRetry: async () => true,
    });
    expect(retryCalls).toBe(2);
    expect(retried.text).toBe("[1080x2400]");
  });
});
