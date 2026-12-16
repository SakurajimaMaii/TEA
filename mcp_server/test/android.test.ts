import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { runWithAbortSignal } from "../src/abort.js";
import type { ApkVersionInfo } from "../src/device/android-config.js";
import {
  AndroidConnection,
  AndroidProvider,
  AndroidUserInputMonitor,
  DEVICE_HELPER_PORT,
  type SpawnedInputProcess,
  hasAppListPermission,
  hasXiaomiAppListPermission,
  installedApps,
  parseAndroidPingMetrics,
  parseCrashLogcat,
  parseEpochMs,
  parseEventLogcat,
  parseExitInfo,
  parseFocusedActivity,
  parseForwardedPort,
  parseGeteventLine,
  parsePngDimensions,
  parseQueriedLaunchers,
  parseTransientWaitResult,
  parseUiSignals,
  resolveExplicitEntryComponent,
  responseError,
  selectAndroidDevice,
  validAppId,
  xiaomiAppListAllowed,
  collectPreCrashLogLines,
} from "../src/device/android.js";
import type { DevicectlClient, PhysicalIosDevice } from "../src/device/ios/device/devicectl.js";
import { setupAndroidHelper, setupIosDeviceHelper } from "../src/device/setup.js";
import {
  DeviceError,
  emptyEnvBaseline,
  formatCrashDetail,
  formatCrashLogFile,
} from "../src/device/types.js";
import { errorDetail } from "../src/failure.js";

function makeFakeInputProc(): SpawnedInputProcess {
  const ee = new EventEmitter();
  const stdout = new PassThrough();
  const proc: SpawnedInputProcess = {
    exitCode: null,
    signalCode: null,
    killed: false,
    stdout,
    kill: vi.fn((signal?: NodeJS.Signals | number) => {
      proc.killed = true;
      proc.signalCode = typeof signal === "string" ? signal : "SIGTERM";
      ee.emit("exit", null, proc.signalCode);
      return true;
    }),
    unref: vi.fn(),
    on: (event, listener) => {
      ee.on(event, listener);
      return proc;
    },
    once: (event, listener) => {
      ee.once(event, listener);
      return proc;
    },
  };
  return proc;
}

describe("Android adapter parsers and guards", () => {
  it("app_list_permission_requires_the_xiaomi_provider", () => {
    const permission = "+ permission:com.android.permission.GET_INSTALLED_APPS";
    expect(
      hasXiaomiAppListPermission(
        `${permission}\n  package:com.lbe.security.miui\n  label:获取应用列表`,
      ),
    ).toBe(true);
    expect(
      hasXiaomiAppListPermission(
        `${permission}\n  package:other.vendor\n+ permission:another.permission\n  package:com.lbe.security.miui`,
      ),
    ).toBe(false);
    expect(
      hasXiaomiAppListPermission("+ permission:android.permission.QUERY_ALL_PACKAGES"),
    ).toBe(false);
  });

  it("app_list_mode_uses_current_policy_not_access_history", () => {
    expect(xiaomiAppListAllowed("MIUIOP(10022): allow; rejectTime=+6m")).toBe(true);
    expect(xiaomiAppListAllowed("MIUIOP(10022): ignore; time=+2m")).toBe(false);
    expect(xiaomiAppListAllowed("MIUIOP(10022): ask")).toBe(false);
    expect(xiaomiAppListAllowed("No operations.\nDefault mode: default")).toBe(false);
    expect(() => xiaomiAppListAllowed("Error: Unknown operation string: 10022")).toThrow();
    expect(() => xiaomiAppListAllowed("MIUIOP(10021): allow")).toThrow();
  });

  it("activity_identity_ignores_keyboard_focus_and_normalizes_component_names", () => {
    const before = parseFocusedActivity(
      "mCurrentFocus=Window{123 u0 app/.Editor}\n  mFocusedApp=ActivityRecord{456 u0 app/.Editor t7}",
    );
    const keyboard = parseFocusedActivity(
      "mCurrentFocus=Window{789 u0 InputMethod}\n  mFocusedApp=ActivityRecord{456 u0 app/app.Editor t7}",
    );
    expect(before).toBe("app/app.Editor");
    expect(before).toBe(keyboard);
    expect(before).not.toBe(
      parseFocusedActivity("mFocusedApp=ActivityRecord{456 u0 app/.Next t7}"),
    );
  });

  it("resilient_activity_parsing_handles_android_8_to_16_multi_display_and_null", () => {
    expect(parseFocusedActivity("mCurrentFocus=Window{123 u0 app/.Editor}")).toBe(
      "app/app.Editor",
    );
    expect(parseFocusedActivity("mFocusedApp=null")).toBeNull();
    expect(parseFocusedActivity("")).toBeNull();
    expect(
      parseFocusedActivity(
        "mFocusedApp=ActivityRecord{1 u0 a/.Main t1}\nmFocusedApp=ActivityRecord{2 u0 b/.Main t2}",
      ),
    ).toBe("a/a.Main");
    expect(
      parseFocusedActivity(
        "mFocusedApp=null\nmFocusedApp=ActivityRecord{2 u0 b/.Main t2}",
      ),
    ).toBe("b/b.Main");
    expect(
      parseFocusedActivity(
        "  mFocusedApp=AppWindowToken{abc123 token=Token{def456 ActivityRecord{789 u0 com.demo/.HomeActivity t5}}}",
      ),
    ).toBe("com.demo/com.demo.HomeActivity");
    expect(
      parseFocusedActivity(
        "  mCurrentFocus=Window{555 u0 StatusBar}\n  mCurrentFocus=Window{666 u0 PopupWindow:1a2b}\n  mCurrentFocus=Window{777 u0 InputMethod}",
      ),
    ).toBeNull();
  });

  it("display_sections_select_default_display_0_over_secondary_screen", () => {
    const dualScreenDump = [
      "  Display: mDisplayId=1 (organized)",
      "  mCurrentFocus=null",
      "  mFocusedApp=ActivityRecord{1001 u0 com.example.secondary/.SecondaryLauncher t1}",
      "  Display: mDisplayId=0 (organized)",
      "  mCurrentFocus=Window{1002 u0 com.example.focus/com.example.focus.MainActivity}",
      "  mFocusedApp=ActivityRecord{1003 u0 com.example.focus/.MainActivity t2}",
    ].join("\n");
    expect(parseFocusedActivity(dualScreenDump)).toBe(
      "com.example.focus/com.example.focus.MainActivity",
    );

    expect(
      parseFocusedActivity(
        [
          "  Display: mDisplayId=1 (organized)",
          "  mCurrentFocus=null",
          "  mFocusedApp=ActivityRecord{1004 u0 com.example.secondary/.SecondaryLauncher t3}",
          "  mImeWindow=null  Display: mDisplayId=0 (organized)",
          "  mCurrentFocus=Window{1005 u0 com.example.focus/com.example.focus.view.PlayerActivity}",
          "  mFocusedApp=ActivityRecord{1006 u0 com.example.focus/.view.PlayerActivity t4}",
        ].join("\n"),
      ),
    ).toBe(
      "com.example.focus/com.example.focus.view.PlayerActivity",
    );

    expect(
      parseFocusedActivity(
        [
          "Display: mDisplayId=0",
          "mCurrentFocus=null",
          "mFocusedApp=ActivityRecord{1 u0 com.demo/.Main t1}",
          "Display: mDisplayId=1",
          "mCurrentFocus=null",
          "mFocusedApp=ActivityRecord{2 u0 com.other/.Other t2}",
        ].join("\n"),
      ),
    ).toBe("com.demo/com.demo.Main");

    expect(
      parseFocusedActivity(
        [
          "Display: mDisplayId=1",
          "mCurrentFocus=Window{1 u0 com.other/.Other}",
          "mFocusedApp=ActivityRecord{2 u0 com.other/.Other t2}",
          "Display: mDisplayId=0",
          "mCurrentFocus=null",
          "mFocusedApp=null",
        ].join("\n"),
      ),
    ).toBeNull();

    expect(
      parseFocusedActivity(
        [
          "Display: mDisplayId=1",
          "mFocusedApp=ActivityRecord{2 u0 com.other/.Other t2}",
        ].join("\n"),
      ),
    ).toBeNull();
  });

  it("inventory_keeps_all_apps_even_when_names_are_unavailable", () => {
    let raw = "package:android\npackage:com.example.app000\n";
    for (let i = 600; i >= 0; i -= 1) {
      raw += `package:com.example.app${String(i).padStart(3, "0")}\n`;
    }
    const labels = new Map<string, string>([
      ["com.example.app600", "嗨唱"],
      ["com.other.user", "Other user"],
    ]);
    const apps = installedApps(raw, labels);
    expect(apps).toHaveLength(602);
    expect(apps[0]!.appId).toBe("android");
    expect(apps[0]!.name).toBeNull();
    expect(apps[601]!.appId).toBe("com.example.app600");
    expect(apps[601]!.name).toBe("嗨唱");
    for (let i = 1; i < apps.length; i += 1) {
      expect(apps[i - 1]!.appId < apps[i]!.appId).toBe(true);
    }
    expect(apps[0]!.name).toBeNull();
  });

  it("parses same-package launcher entries, omits single-entry apps, and validates explicit entry", () => {
    const queryOut = `4 activities found:
  Activity #0:
    priority=0 preferredOrder=0 match=0x0 specificIndex=-1 isDefault=false
    com.android.intentresolver/.ResolverActivity
  Activity #1:
    priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false
    com.demo.music/com.demo.music.activity.StartActivity
  Activity #2:
    priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false
    com.demo.music/leakcanary.internal.activity.LeakLauncherActivity
  Activity #3:
    priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false
    com.single.app/.MainActivity
`;
    const allMap = parseQueriedLaunchers(queryOut);
    expect(allMap.get("com.android.intentresolver")).toEqual([
      "com.android.intentresolver/.ResolverActivity",
    ]);
    expect(allMap.get("com.demo.music")).toEqual([
      "com.demo.music/com.demo.music.activity.StartActivity",
      "com.demo.music/leakcanary.internal.activity.LeakLauncherActivity",
    ]);

    const filtered = parseQueriedLaunchers(queryOut, "com.demo.music");
    expect([...filtered.keys()]).toEqual(["com.demo.music"]);

    const apps = installedApps(
      "package:com.demo.music\npackage:com.single.app\npackage:com.no.launcher",
      new Map([["com.demo.music", "樂唱"]]),
      allMap,
    );
    expect(apps).toEqual([
      { appId: "com.demo.music", name: "樂唱", entries: [
        "com.demo.music/com.demo.music.activity.StartActivity",
        "com.demo.music/leakcanary.internal.activity.LeakLauncherActivity",
      ] },
      { appId: "com.no.launcher", name: null },
      { appId: "com.single.app", name: null },
    ]);

    expect(
      resolveExplicitEntryComponent(
        "com.demo.music",
        "com.demo.music/com.demo.music.activity.StartActivity",
      ),
    ).toBe("com.demo.music/com.demo.music.activity.StartActivity");
    expect(resolveExplicitEntryComponent("com.demo.music", ".MainActivity")).toBe(
      "com.demo.music/.MainActivity",
    );
    expect(() =>
      resolveExplicitEntryComponent("com.demo.music", "com.other/.Main"),
    ).toThrow(/does not belong/);
    expect(() => resolveExplicitEntryComponent("com.demo.music", "   ")).toThrow(/empty/);
  });

  it("invalid_inventory_is_not_reported_as_an_empty_or_partial_list", () => {
    const empty = new Map<string, string>();
    for (const raw of [
      "Error: cannot list packages",
      "package:",
      "package:com.example\ninvalid",
    ]) {
      expect(() => installedApps(raw, empty)).toThrow();
    }
    expect(installedApps("\n", empty)).toEqual([]);
  });

  it("helper_rejection_and_connection_loss_are_distinct", () => {
    expect(responseError(401, "{}")?.kind).toBe("authentication");
    expect(
      responseError(200, '{"ok":false,"error":{"message":"No element"}}')?.kind,
    ).toBe("failure");
    expect(responseError(502, "{}")?.kind).toBe("unreachable");
    expect(responseError(200, "<hierarchy/>")).toBeNull();
  });

  it("ui_signals_parses_clock_keyboard_and_typed_events", () => {
    const parsed = parseUiSignals(
      JSON.stringify({
        ok: true,
        now_epoch_ms: 1700000005000,
        keyboard_visible: true,
        events: [
          { kind: "toast", epoch_ms: 1700000004100, pkg: "com.demo", text: " 保存成功 " },
          { kind: "notification", epoch_ms: 1700000004200, pkg: "com.sms", text: "验证码 1234" },
          { kind: "window_changed", epoch_ms: 1700000004300, pkg: "com.perm", text: 'com.perm.GrantDialog ("允许录音？")' },
          { kind: "keyboard_shown", epoch_ms: 1700000004400, text: "" },
          { kind: "toast", epoch_ms: 1700000004500, pkg: "dev.tea.androidhelper", text: "ignored" },
          { kind: "announcement", epoch_ms: 1700000004600, pkg: "com.demo", text: "retired" },
        ],
      }),
    );
    expect(parsed.nowEpochMs).toBe(1_700_000_005_000);
    expect(parsed.keyboardVisible).toBe(true);
    expect(parsed.events).toHaveLength(4);
    expect(parsed.events[0]!.kind).toBe("toast");
    expect(parsed.events[0]!.detail).toBe('"保存成功"');
    expect(parsed.events[1]!.kind).toBe("notification");
    expect(parsed.events[1]!.detail).toBe('[com.sms] "验证码 1234"');
    expect(parsed.events[2]!.kind).toBe("window_changed");
    expect(parsed.events[2]!.component).toBe("com.perm/com.perm.GrantDialog");
    expect(parsed.events[3]!.kind).toBe("keyboard_shown");
    expect(parseUiSignals("invalid").events).toEqual([]);
  });

  it("helper_codes_survive_translation_without_matching_english_messages", () => {
    for (const code of [
      "element_not_found",
      "element_index_out_of_range",
      "target_occluded",
      "no_focus",
    ]) {
      const body = JSON.stringify({ ok: false, error: { code, message: "设备报告的本地化消息" } });
      const err = responseError(200, body)!;
      expect(err).toBeInstanceOf(DeviceError);
      expect(err.code).toBe(code);
      expect(err.message).toBe("设备报告的本地化消息");
      expect(errorDetail(err, "click", null)).toContain("next:");
    }
    const shotErr = responseError(500, '{"ok":false,"error":{"code":"screenshot_failed"}}')!;
    expect(shotErr.code).toBe("screenshot_failed");
    expect(errorDetail(shotErr, "screenshot", null)).toContain("uiTree");
  });

  it("parses_native_jni_crash_deduplicates_libc_and_strips_registers", () => {
    const raw = `--------- beginning of crash
         1795502547.205  7147 27923 F libc    : Fatal signal 6 (SIGABRT), code -1 (SI_QUEUE) in tid 27923 (Thread-44), pid 7147 (com.demo.media)
         1795502547.809 27936 27936 F DEBUG   : *** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***
         1795502547.809 27936 27936 F DEBUG   : Build fingerprint: 'Generic/demo/demo:16/DEMO.000000.001/1.0:user/release-keys'
         1795502547.809 27936 27936 F DEBUG   : Revision: '0'
         1795502547.809 27936 27936 F DEBUG   : ABI: 'arm64'
         1795502547.809 27936 27936 F DEBUG   : Timestamp: 2026-11-24 14:42:27.413300681+0800
         1795502547.809 27936 27936 F DEBUG   : Process uptime: 1954s
         1795502547.809 27936 27936 F DEBUG   : Cmdline: com.demo.media
         1795502547.809 27936 27936 F DEBUG   : pid: 7147, tid: 27923, name: Thread-44  >>> com.demo.media <<<
         1795502547.809 27936 27936 F DEBUG   : uid: 10533
         1795502547.809 27936 27936 F DEBUG   : tagged_addr_ctrl: 0000000000000001 (PR_TAGGED_ADDR_ENABLE)
         1795502547.809 27936 27936 F DEBUG   : pac_enabled_keys: 000000000000000f (PR_PAC_APIAKEY, PR_PAC_APIBKEY, PR_PAC_APDAKEY, PR_PAC_APDBKEY)
         1795502547.809 27936 27936 F DEBUG   : signal 6 (SIGABRT), code -1 (SI_QUEUE), fault addr --------
         1795502547.809 27936 27936 F DEBUG   : Abort message: 'JNI DETECTED ERROR IN APPLICATION: fid == null
         1795502547.809 27936 27936 F DEBUG   :     in call to SetLongField
         1795502547.809 27936 27936 F DEBUG   :     from void com.demo.media.jni.DemoDecoder.decodeFrame(int, int)'
         1795502547.809 27936 27936 F DEBUG   :     x0  0000000000000000  x1  0000000000006d13  x2  0000000000000006  x3  0000006ea8834990
         1795502547.809 27936 27936 F DEBUG   :     lr  000000723af30f58  sp  0000006ea8834990  pc  000000723af30f7c  pst 0000000000001000
         1795502547.809 27936 27936 F DEBUG   : 19 total frames
         1795502547.809 27936 27936 F DEBUG   : backtrace:
         1795502547.809 27936 27936 F DEBUG   :       #00 pc 0000000000072f7c  /apex/com.android.runtime/lib64/bionic/libc.so (abort+156)
         1795502547.809 27936 27936 F DEBUG   :       #05 pc 0000000000047d90  /data/app/com.demo.media/lib/arm64/libdemodecoder.so (Java_com_demo_media_jni_DemoDecoder_decodeFrame+272)
`;
    const { reports, maxEpochMs, hasUnpairedNativeSignal } = parseCrashLogcat(
      raw,
      1795502540000,
    );
    expect(hasUnpairedNativeSignal).toBe(false);
    expect(maxEpochMs).toBe(1795502547809);
    expect(reports).toHaveLength(1);
    const r = reports[0]!;
    expect(r.app).toBe("com.demo.media");
    expect(r.pid).toBe(7147);
    expect(r.summary).toContain("JNI DETECTED ERROR IN APPLICATION: fid == null");
    expect(r.summary).toContain("DemoDecoder.decodeFrame");
    expect(r.summary).toContain("signal 6 (SIGABRT)");
    const joined = r.stack.join("\n");
    expect(joined).toContain("#05 pc");
    expect(joined).not.toContain("x0  0000");
    expect(joined).not.toContain("Build fingerprint");
  });

  it("parses_java_android_runtime_crash_and_enforces_strict_cursor", () => {
    const raw = `         1795503000.000  1111  1111 E AndroidRuntime: FATAL EXCEPTION: main
         1795503000.000  1111  1111 E AndroidRuntime: Process: com.demo.app, PID: 1111
         1795503000.000  1111  1111 E AndroidRuntime: java.lang.NullPointerException: Attempt to invoke virtual method
         1795503000.000  1111  1111 E AndroidRuntime: \tat com.demo.app.MainActivity.onClick(MainActivity.kt:42)
`;
    const exact = parseCrashLogcat(raw, 1795503000000);
    expect(exact.reports).toEqual([]);
    expect(exact.maxEpochMs).toBeNull();

    const parsed = parseCrashLogcat(raw, 1795502999999);
    expect(parsed.hasUnpairedNativeSignal).toBe(false);
    expect(parsed.maxEpochMs).toBe(1795503000000);
    expect(parsed.reports).toHaveLength(1);
    expect(parsed.reports[0]!.app).toBe("com.demo.app");
    expect(parsed.reports[0]!.pid).toBe(1111);
    expect(parsed.reports[0]!.summary).toBe(
      "java.lang.NullPointerException: Attempt to invoke virtual method",
    );
    expect(parsed.reports[0]!.stack).toHaveLength(4);
  });

  it("unpaired_native_signal_flags_grace_wait_and_formats_pre_crash_logs", () => {
    const raw =
      "         1795504000.123  8888  8899 F libc    : Fatal signal 11 (SIGSEGV), code 1, tid 8899 (Worker), pid 8888 (com.demo.player)\n";
    const parsed = parseCrashLogcat(raw, 1795503999000);
    expect(parsed.hasUnpairedNativeSignal).toBe(true);
    expect(parsed.maxEpochMs).toBe(1795504000123);
    expect(parsed.reports).toHaveLength(1);
    const report = parsed.reports[0]!;
    expect(report.pid).toBe(8888);
    expect(report.app).toBe("com.demo.player");

    report.preCrashLogs = collectPreCrashLogLines(
      "--------- beginning of main\n11-24 14:42:26.900 8888 8899 W Player: underrun\n",
    );
    const body = formatCrashLogFile(report);
    expect(body).toContain("app: com.demo.player\npid: 8888");
    expect(body).toContain(
      "=== pre_crash_logs ===\n11-24 14:42:26.900 8888 8899 W Player: underrun",
    );
    expect(formatCrashDetail(report, "/ws/runs/r1/tmp/crash.log")).toBe(
      "com.demo.player (pid=8888) log_path: /ws/runs/r1/tmp/crash.log",
    );
  });

  it("preserves full >500-char Android crash, native signal, and pre-crash/ANR log lines without truncation", () => {
    const longJavaMsg = `java.lang.IllegalStateException: ${"J".repeat(620)}-END-JAVA`;
    const longStackFrame = `\tat com.demo.app.DeepService.process(${"F".repeat(600)}.kt:123)`;
    const javaRaw = [
      "         1795503100.000  2222  2222 E AndroidRuntime: FATAL EXCEPTION: main",
      "         1795503100.000  2222  2222 E AndroidRuntime: Process: com.demo.app, PID: 2222",
      `         1795503100.000  2222  2222 E AndroidRuntime: ${longJavaMsg}`,
      `         1795503100.000  2222  2222 E AndroidRuntime: ${longStackFrame}`,
    ].join("\n");
    const javaParsed = parseCrashLogcat(javaRaw, 1795503000000);
    expect(javaParsed.reports).toHaveLength(1);
    expect(javaParsed.reports[0]!.summary).toBe(longJavaMsg);
    expect(javaParsed.reports[0]!.stack).toContain(longStackFrame);

    const longAbort = `JNI_ERROR_${"A".repeat(640)}-END-ABORT`;
    const longBt = `#00 pc 0000000000047d90 /data/app/com.demo.native/lib/arm64/${"L".repeat(600)}.so (crash+16)`;
    const nativeRaw = [
      "         1795503200.000  3333  3333 F DEBUG   : *** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***",
      "         1795503200.000  3333  3333 F DEBUG   : pid: 4444, tid: 4445, name: Worker  >>> com.demo.native <<<",
      "         1795503200.000  3333  3333 F DEBUG   : signal 6 (SIGABRT), code -1 (SI_QUEUE)",
      `         1795503200.000  3333  3333 F DEBUG   : Abort message: '${longAbort}'`,
      `         1795503200.000  3333  3333 F DEBUG   :       ${longBt}`,
    ].join("\n");
    const nativeParsed = parseCrashLogcat(nativeRaw, 1795503100000);
    expect(nativeParsed.reports).toHaveLength(1);
    expect(nativeParsed.reports[0]!.summary).toBe(`${longAbort} (signal 6 (SIGABRT))`);
    expect(nativeParsed.reports[0]!.stack).toContain(longBt);

    const longSignal = `Fatal signal 11 (SIGSEGV), code 1, detail=${"S".repeat(620)}, pid 5555 (com.demo.sig)`;
    const sigRaw = `         1795503300.000  5555  5556 F libc    : ${longSignal}\n`;
    const sigParsed = parseCrashLogcat(sigRaw, 1795503200000);
    expect(sigParsed.reports).toHaveLength(1);
    expect(sigParsed.reports[0]!.summary).toBe(longSignal);

    const longPreLine = `11-24 14:42:26.900 8888 8899 E AnrOrCrashTag: ${"P".repeat(750)}-TAIL`;
    const preLines = collectPreCrashLogLines(
      `--------- beginning of main\n${longPreLine}\n`,
    );
    expect(preLines).toEqual([longPreLine]);
  });

  it("parse_epoch_ms_validates_digits_and_rejects_unexpanded_format", () => {
    expect(parseEpochMs("1795507734.992\n")).toBe(1795507734992);
    expect(parseEpochMs("1795507734.2")).toBe(1795507734200);
    expect(parseEpochMs("1795507734")).toBe(1795507734000);
    expect(parseEpochMs("1795507734.%3N")).toBeNull();
    expect(parseEpochMs("1795507734.N")).toBeNull();
  });

  it("parse_event_logcat_captures_transitions_filters_noise_and_tracks_env", () => {
    const raw = `--------- beginning of events
         1795509143.340  2106  2143 I wm_create_activity: [0,181,109,tv.danmaku.bili/.DetailActivity,android.intent.action.VIEW,NULL,https://b23.tv/abc,268435456]
         1795509143.350  2106  5784 I wm_set_resumed_activity: [0,tv.danmaku.bili/.DetailActivity,realStartActivityLocked]
         1795509143.475  2106  2143 I wm_activity_launch_time: [0,181,tv.danmaku.bili/.DetailActivity,134]
         1795509143.489  2106  2747 I input_focus: [Focus entering 54920a1 tv.danmaku.bili/.DetailActivity,reason=Window became focusable]
         1795509143.495  2106  2140 I input_focus: [At display 0,ignore set focus to <null>,because NO_WINDOW]
         1795509143.510  2106  2203 I am_proc_start: [0,18291,10157,com.miui.screenshot,content provider,{com.miui.screenshot/com.miui.screenshot.Prov}]
         1795509143.520  2106  2221 I am_kill : [0,16531,com.xiaomi.aicr:agentProvider,700,normal_mem_pressure,114868]
         1795509143.530  2106  4874 I am_proc_died: [0,16531,com.xiaomi.aicr:agentProvider,700,15]
         1795509143.600  2106  2202 I am_kill : [0,7147,com.demo.media:push,700,normal_mem_pressure,110000]
         1795509143.620  2106  4870 I am_proc_died: [0,7147,com.demo.media:push,700,15]
         1795509143.700  2106  2106 I am_anr  : [0,8888,com.demo.media,9500,Input dispatching timed out]
         1795509143.800  2106  2106 I screen_toggled: 0
         1795509143.850  2106  2106 I screen_toggled: 0
         1795509143.900  2106  2106 I connectivity_state_changed: [1,0,4]
         1795509143.950  2106  2106 I sysui_heads_up_status: [0|com.sms|12|null|10100,1]
`;
    const tracked = new Set(["com.demo.media"]);
    const parsed = parseEventLogcat(
      raw,
      1795509143000,
      tracked,
      "tv.danmaku.bili/tv.danmaku.bili.HomeActivity",
      emptyEnvBaseline(),
    );
    expect(parsed.maxEpochMs).toBe(1795509143950);
    expect(parsed.discoveredPackages).toContain("tv.danmaku.bili");
    expect(parsed.procDied).toHaveLength(1);
    expect(parsed.procDied[0]!.pid).toBe(7147);
    expect(parsed.procDied[0]!.killReason).toBe("normal_mem_pressure");
    expect(parsed.anrCandidates).toHaveLength(1);
    expect(parsed.anrCandidates[0]!.pid).toBe(8888);
    expect(parsed.anrCandidates[0]!.reason).toBe("Input dispatching timed out");

    const pageEv = parsed.events.find((e) => e.kind === "page_changed")!;
    expect(pageEv.detail).toBe(
      ".HomeActivity -> .DetailActivity (uri=https://b23.tv/abc) (launch=134ms)",
    );
    const screenEvents = parsed.events.filter((e) => e.kind === "screen_state_changed");
    expect(screenEvents).toHaveLength(1);
    expect(screenEvents[0]!.detail).toBe("screen_off");
    expect(
      parsed.events.some((e) => e.kind === "network_changed" && e.detail === "wifi_disconnected"),
    ).toBe(true);
    expect(
      parsed.events.some((e) => e.kind === "heads_up_shown" && e.pkg === "com.sms"),
    ).toBe(true);
  });

  it("parse_exit_info_extracts_reason_and_filters_webview_isolated_cleanup", () => {
    const raw = `ACTIVITY MANAGER PROCESS EXIT INFO (dumpsys activity exit-info)
  package: com.demo.media
    Historical Process Exit for uid=10533
      ApplicationExitInfo #0:
        timestamp=2026-11-24 14:42:28.054 pid=26534 realUid=99471 packageUid=10533 definingUid=10180 user=0
        process=com.google.android.webview:sandboxed_process0 reason=13 (OTHER KILLS BY SYSTEM) subreason=17 (ISOLATED NOT NEEDED) status=0
        importance=400 pss=50MB rss=182MB description=isolated not needed state=empty trace=null
      ApplicationExitInfo #1:
        timestamp=2026-11-24 14:42:27.891 pid=7147 realUid=10533 packageUid=10533 definingUid=10533 user=0
        process=com.demo.media reason=3 (LOW MEMORY) subreason=0 (UNKNOWN) status=0
        importance=100 pss=498MB rss=722MB description=lmk state=empty trace=null
`;
    const map = parseExitInfo(raw);
    expect(map.get(26534)?.isIsolatedCleanup).toBe(true);
    expect(map.get(7147)?.isIsolatedCleanup).toBe(false);
    expect(map.get(7147)?.reasonLabel).toBe("low_memory");
  });

  it("parsePngDimensions_validates_signature_ihdr_and_positive_bounds", () => {
    const valid = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(valid, 0);
    valid.writeUInt32BE(13, 8);
    valid.write("IHDR", 12, "ascii");
    valid.writeUInt32BE(1080, 16);
    valid.writeUInt32BE(2400, 20);
    expect(parsePngDimensions(valid)).toEqual({ width: 1080, height: 2400 });

    expect(parsePngDimensions(valid.subarray(0, 23))).toBeNull();

    const badSig = Buffer.from(valid);
    badSig[0] = 0xff;
    expect(parsePngDimensions(badSig)).toBeNull();

    const badChunk = Buffer.from(valid);
    badChunk.write("PLTE", 12, "ascii");
    expect(parsePngDimensions(badChunk)).toBeNull();

    const zeroDim = Buffer.from(valid);
    zeroDim.writeUInt32BE(0, 16);
    expect(parsePngDimensions(zeroDim)).toBeNull();
  });

  it("openUrl_validates_schemes_escapes_posix_single_quotes_and_checks_errors", async () => {
    const provider = new AndroidProvider("adb");
    const conn: AndroidConnection = { serial: "SER1", token: "TOK", port: 41888, sdkInt: 33 };
    const calls: string[] = [];
    const boundarySpy = vi.spyOn(provider, "markActionBoundary").mockResolvedValue();
    vi.spyOn(provider as unknown as { adbShell: (s: string, c: string) => Promise<string> }, "adbShell")
      .mockImplementation(async (_serial, cmd) => {
        calls.push(cmd);
        return "Status: ok\nLaunchState: COLD\n";
      });

    const opened = await provider.openUrl(conn, "  https://example.com/a?b=it's&c=1  ");
    expect(opened).toBe("https://example.com/a?b=it's&c=1");
    expect(calls[0]).toBe(
      "am start -W -a android.intent.action.VIEW -d 'https://example.com/a?b=it'\\''s&c=1'",
    );
    expect(boundarySpy).toHaveBeenCalledTimes(1);

    for (const bad of ["", "   ", "example.com", "https://a b", "https://a\nb", "https://a\rb", "https://a\0b"]) {
      await expect(provider.openUrl(conn, bad)).rejects.toThrow(DeviceError);
    }
    expect(boundarySpy).toHaveBeenCalledTimes(1);

    vi.spyOn(provider as unknown as { adbShell: (s: string, c: string) => Promise<string> }, "adbShell")
      .mockResolvedValueOnce("Error: Activity not started, unable to resolve Intent");
    await expect(provider.openUrl(conn, "myapp://missing")).rejects.toThrow(/refused to open/);
    expect(boundarySpy).toHaveBeenCalledTimes(2);
  });

  it("perform_propagates_set_text_rejected_without_adb_fallback", async () => {
    const provider = new AndroidProvider("adb");
    const conn33: AndroidConnection = { serial: "S33", token: "T", port: 41888, sdkInt: 33 };
    vi.spyOn(
      provider as unknown as { requestText: () => Promise<string> },
      "requestText",
    ).mockRejectedValueOnce(DeviceError.failure("set_text_rejected", "target rejected ACTION_SET_TEXT"));
    const adbSpy = vi.spyOn(
      provider as unknown as { adbShell: (s: string, c: string) => Promise<string> },
      "adbShell",
    );

    await expect(
      provider.perform(conn33, "type_text", { text: "hi there", append: false }),
    ).rejects.toMatchObject({
      code: "set_text_rejected",
    });
    expect(adbSpy).not.toHaveBeenCalled();
  });

  it("setClipboard_stages_clipboard_only_and_pressKey_paste_sends_adb_keyevent_279", async () => {
    const provider = new AndroidProvider("adb");
    const conn33: AndroidConnection = { serial: "S33", token: "T", port: 41888, sdkInt: 33 };
    const boundarySpy = vi.spyOn(provider, "markActionBoundary").mockResolvedValue();
    const reqSpy = vi
      .spyOn(
        provider as unknown as {
          requestText: (c: AndroidConnection, p: string, b: unknown, budget: number) => Promise<string>;
        },
        "requestText",
      )
      .mockResolvedValue('{"ok":true}');
    const shellSpy = vi
      .spyOn(provider as unknown as { adbShell: (s: string, c: string) => Promise<string> }, "adbShell")
      .mockResolvedValue("");

    await expect(provider.setClipboard(conn33, "")).rejects.toMatchObject({ code: "invalid_argument" });

    expect(await provider.setClipboard(conn33, "你好 TEA")).toBe("clipboard set (6 chars)");
    expect(reqSpy).toHaveBeenCalledWith(conn33, "/clipboard", { text: "你好 TEA" }, 6000);
    expect(shellSpy).not.toHaveBeenCalled();

    reqSpy.mockRejectedValueOnce(DeviceError.failure("clipboard_failed", "denied"));
    await expect(provider.setClipboard(conn33, "abc")).rejects.toMatchObject({ code: "clipboard_failed" });
    expect(boundarySpy).not.toHaveBeenCalled();

    expect(await provider.pressKey(conn33, "paste")).toBe("key paste");
    expect(shellSpy).toHaveBeenCalledWith("S33", "input keyevent 279");
    expect(boundarySpy).toHaveBeenCalledTimes(1);

    shellSpy.mockRejectedValueOnce(new Error("adb offline"));
    await expect(provider.pressKey(conn33, "paste")).rejects.toMatchObject({ code: "key_failed" });
    expect(boundarySpy).toHaveBeenCalledTimes(2);
  });

  it("pressKey_routes_explicitly_by_key_without_cross_channel_fallback", async () => {
    const provider = new AndroidProvider("adb");
    const conn33: AndroidConnection = { serial: "S33", token: "T", port: 41888, sdkInt: 33 };
    const boundarySpy = vi.spyOn(provider, "markActionBoundary").mockResolvedValue();
    const performSpy = vi.spyOn(provider, "perform").mockResolvedValue('{"ok":true}');
    const shellCalls: string[] = [];
    const shellSpy = vi
      .spyOn(provider as unknown as { adbShell: (s: string, c: string) => Promise<string> }, "adbShell")
      .mockImplementation(async (_s, cmd) => {
        shellCalls.push(cmd);
        return "";
      });

    expect(await provider.pressKey(conn33, "home")).toBe("key home");
    expect(performSpy).toHaveBeenCalledWith(conn33, "press_key", { key: "home" });
    expect(shellSpy).not.toHaveBeenCalled();

    performSpy.mockRejectedValueOnce(DeviceError.failure("key_failed", "helper rejected key"));
    await expect(provider.pressKey(conn33, "back")).rejects.toMatchObject({ code: "key_failed" });
    expect(shellSpy).not.toHaveBeenCalled();
    expect(boundarySpy).not.toHaveBeenCalled();

    expect(await provider.pressKey(conn33, "enter")).toBe("key enter");
    expect(await provider.pressKey(conn33, "backspace", 30)).toBe("key backspace x30");
    expect(shellCalls).toEqual([
      "input keyevent 66",
      `input keyevent ${Array(25).fill("67").join(" ")}`,
      `input keyevent ${Array(5).fill("67").join(" ")}`,
    ]);
    expect(performSpy).toHaveBeenCalledTimes(2);
    expect(boundarySpy).toHaveBeenCalledTimes(2);

    shellSpy.mockRejectedValueOnce(new Error("adb offline"));
    await expect(provider.pressKey(conn33, "enter")).rejects.toMatchObject({ code: "key_failed" });
    expect(boundarySpy).toHaveBeenCalledTimes(3);
  });

  it("shot_and_page_respect_sdkInt_without_runtime_fallback", async () => {
    const provider = new AndroidProvider("adb");
    const pngFrame = {
      bytes: Buffer.from([1, 2, 3]),
      meta: { width: 1080, height: 1920, format: "png" },
    };
    const screencapSpy = vi
      .spyOn(provider, "adbScreencap")
      .mockResolvedValue(pngFrame);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      // API < 30 uses adbScreencap directly without calling helper
      const shot28 = await provider.shot({ serial: "S28", token: "T", port: 41888, sdkInt: 28 });
      expect(shot28).toEqual(pngFrame);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(screencapSpy).toHaveBeenCalledTimes(1);

      // API >= 30 calls helper and fails honestly on 501 screenshot_unsupported without fallback
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: false, error: { code: "screenshot_unsupported", message: "unsupported" } }),
          { status: 501 },
        ),
      );
      await expect(provider.shot({ serial: "S33", token: "T", port: 41888, sdkInt: 33 })).rejects.toMatchObject({
        code: "screenshot_unsupported",
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(screencapSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }

    // page runs ONE filtered dumpsys command with zero fallback and returns null when empty
    const pageShellCalls: string[] = [];
    const pageShellSpy = vi
      .spyOn(provider as unknown as { adbShell: (s: string, c: string) => Promise<string> }, "adbShell")
      .mockImplementation(async (_s, cmd) => {
        pageShellCalls.push(cmd);
        if (cmd.includes("dumpsys window windows")) {
          return "mFocusedApp=AppWindowToken{1 ActivityRecord{2 u0 com.demo/.Main t3}}";
        }
        return "";
      });
    expect(await provider.page({ serial: "S28", token: "T", port: 41888, sdkInt: 28 })).toBe(
      "com.demo/com.demo.Main",
    );
    expect(pageShellCalls).toEqual([
      "dumpsys window windows | grep -E 'Display: mDisplayId=|mFocusedApp=|mCurrentFocus=' || true",
    ]);

    pageShellCalls.length = 0;
    expect(await provider.page({ serial: "S33", token: "T", port: 41888, sdkInt: 33 })).toBeNull();
    expect(pageShellCalls).toEqual([
      "dumpsys window displays | grep -E 'Display: mDisplayId=|mFocusedApp=|mCurrentFocus=' || true",
    ]);

    pageShellSpy.mockRejectedValueOnce(new Error("device offline"));
    await expect(provider.page({ serial: "S33", token: "T", port: 41888, sdkInt: 33 })).rejects.toThrow(
      DeviceError,
    );
  });

  it("prepare_reads_sdk_int_from_ping_or_falls_back_to_getprop", async () => {
    const setupProvider = (pingJson: string, getpropOut: string) => {
      const provider = new AndroidProvider("adb", { spawnInputProcess: () => makeFakeInputProc() });
      vi.spyOn(
        provider as unknown as { listDevices: () => Promise<string[]> },
        "listDevices",
      ).mockResolvedValue(["SER1"]);
      vi.spyOn(
        provider as unknown as { adbCmd: (args: string[]) => Promise<{ success: boolean; stdout: string; stderr: string }> },
        "adbCmd",
      ).mockResolvedValue({ success: true, stdout: "41888\n", stderr: "" });
      vi.spyOn(
        provider as unknown as { installedVersion: () => Promise<ApkVersionInfo | null> },
        "installedVersion",
      ).mockResolvedValue(null);
      vi.spyOn(
        provider as unknown as { setToken: () => Promise<void> },
        "setToken",
      ).mockResolvedValue();
      const shellSpy = vi
        .spyOn(
          provider as unknown as { adbShell: (s: string, c: string) => Promise<string> },
          "adbShell",
        )
        .mockImplementation(async (_s, cmd) => {
          if (cmd.startsWith("pm list packages")) return "package:dev.tea.androidhelper\n";
          if (cmd.startsWith("settings get secure")) return "dev.tea.androidhelper/.Svc\n";
          if (cmd === "getprop ro.build.version.sdk") return getpropOut;
          return "";
        });
      vi.spyOn(provider, "getText").mockResolvedValue(pingJson);
      return { provider, shellSpy };
    };

    const withPingSdk = setupProvider(
      JSON.stringify({ ok: true, tokenSet: true, sdk_int: 34 }),
      "29\n",
    );
    const prepPing = await withPingSdk.provider.prepare("SER1");
    expect(prepPing.warnings).toEqual([]);
    expect(prepPing.connection.sdkInt).toBe(34);
    expect(withPingSdk.shellSpy).not.toHaveBeenCalledWith("SER1", "getprop ro.build.version.sdk");
    await withPingSdk.provider.dispose(prepPing.connection);

    const withFallbackSdk = setupProvider(
      JSON.stringify({ ok: true, tokenSet: true }),
      "28\n",
    );
    const prepFallback = await withFallbackSdk.provider.prepare("SER1");
    expect(prepFallback.warnings).toEqual([]);
    expect(prepFallback.connection.sdkInt).toBe(28);
    expect(withFallbackSdk.shellSpy).toHaveBeenCalledWith("SER1", "getprop ro.build.version.sdk");
    await withFallbackSdk.provider.dispose(prepFallback.connection);
    expect(hasAppListPermission("+ permission:com.android.permission.GET_INSTALLED_APPS\n  package:other")).toBe(true);
    expect(hasAppListPermission("+ permission:android.permission.CAMERA\n  package:android")).toBe(false);
  });

  it("parseTransientWaitResult parses matched, timed_out, and rejects malformed wire bodies", () => {
    expect(
      parseTransientWaitResult(
        JSON.stringify({
          ok: true,
          matched: true,
          timed_out: false,
          kind: "toast",
          text: "保存成功",
          elapsed_ms: 88,
        }),
      ),
    ).toEqual({
      matched: true,
      timedOut: false,
      kind: "toast",
      text: "保存成功",
      elapsedMs: 88,
    });

    expect(
      parseTransientWaitResult(
        JSON.stringify({
          ok: true,
          matched: true,
          timed_out: false,
          kind: "notification",
          text: "已复制",
          elapsed_ms: 44,
        }),
      ),
    ).toEqual({
      matched: true,
      timedOut: false,
      kind: "notification",
      text: "已复制",
      elapsedMs: 44,
    });

    const retiredKindRes = parseTransientWaitResult(
      JSON.stringify({
        ok: true,
        matched: true,
        timed_out: false,
        kind: "announcement",
        text: "legacy",
        elapsed_ms: 15,
      }),
    );
    expect(retiredKindRes.kind).toBeUndefined();

    expect(
      parseTransientWaitResult(
        JSON.stringify({
          ok: true,
          matched: false,
          timed_out: true,
          elapsed_ms: 3000,
        }),
      ),
    ).toEqual({
      matched: false,
      timedOut: true,
      elapsedMs: 3000,
    });

    expect(() => parseTransientWaitResult("not-json")).toThrow(DeviceError);
    expect(() => parseTransientWaitResult(JSON.stringify({ ok: true }))).toThrow(DeviceError);
  });

  it("exposes android platform capabilities", () => {
    const provider = new AndroidProvider("adb");
    expect(provider.platform).toBe("android");
    expect(provider.capabilities()).toEqual({
      platform: "android",
      supportedKeys: ["home", "enter", "backspace", "paste", "back", "recents", "notifications"],
      supportsAppEntry: true,
      supportsInputAppend: true,
      supportsElementRef: false,
    });
  });

  it("prepare handles AOSP no-op, MIUI 10022, and generic non-MIUI GET_INSTALLED_APPS branches", async () => {
    const runPrepareWithPermissions = async (
      permDump: string,
      shellHandler?: (cmd: string) => Promise<string>,
    ) => {
      const provider = new AndroidProvider("adb", { spawnInputProcess: () => makeFakeInputProc() });
      const shellCalls: string[] = [];
      vi.spyOn(
        provider as unknown as { listDevices: () => Promise<string[]> },
        "listDevices",
      ).mockResolvedValue(["SER1"]);
      vi.spyOn(
        provider as unknown as {
          adbCmd: (args: string[]) => Promise<{ success: boolean; stdout: string; stderr: string }>;
        },
        "adbCmd",
      ).mockResolvedValue({ success: true, stdout: "41889\n", stderr: "" });
      vi.spyOn(
        provider as unknown as { installedVersion: () => Promise<ApkVersionInfo | null> },
        "installedVersion",
      ).mockResolvedValue(null);
      vi.spyOn(
        provider as unknown as { setToken: () => Promise<void> },
        "setToken",
      ).mockResolvedValue();
      vi.spyOn(provider, "getText").mockResolvedValue(
        JSON.stringify({ ok: true, tokenSet: true, sdk_int: 34 }),
      );
      vi.spyOn(
        provider as unknown as { adbShell: (s: string, c: string) => Promise<string> },
        "adbShell",
      ).mockImplementation(async (_s, cmd) => {
        shellCalls.push(cmd);
        if (cmd.startsWith("pm list packages")) return "package:dev.tea.androidhelper\n";
        if (cmd.startsWith("settings get secure")) return "dev.tea.androidhelper/.Svc\n";
        if (cmd === "pm list permissions -f -d") return permDump;
        if (shellHandler) return shellHandler(cmd);
        return "";
      });
      const res = await provider.prepare("SER1");
      await provider.dispose(res.connection);
      return { res, shellCalls };
    };

    // 1. Standard AOSP: no GET_INSTALLED_APPS dangerous permission -> no-op
    const aosp = await runPrepareWithPermissions("+ permission:android.permission.CAMERA\n  package:android\n");
    expect(aosp.res.warnings).toEqual([]);
    expect(aosp.shellCalls.some((c) => c.includes("GET_INSTALLED_APPS") || c.includes("10022"))).toBe(false);

    // 2. MIUI: 10022 get/set check
    let miuiMode = "ask";
    const miuiOk = await runPrepareWithPermissions(
      "+ permission:com.android.permission.GET_INSTALLED_APPS\n  package:com.lbe.security.miui\n",
      async (cmd) => {
        if (cmd === "cmd appops get --user current dev.tea.androidhelper 10022") {
          return `MIUIOP(10022): ${miuiMode}`;
        }
        if (cmd === "cmd appops set --user current dev.tea.androidhelper 10022 allow") {
          miuiMode = "allow";
          return "";
        }
        return "";
      },
    );
    expect(miuiOk.res.warnings).toEqual([]);
    expect(miuiOk.shellCalls).toContain(
      "cmd appops set --user current dev.tea.androidhelper 10022 allow",
    );

    const miuiDenied = await runPrepareWithPermissions(
      "+ permission:com.android.permission.GET_INSTALLED_APPS\n  package:com.lbe.security.miui\n",
      async (cmd) => {
        if (cmd === "cmd appops get --user current dev.tea.androidhelper 10022") {
          return "MIUIOP(10022): ignore";
        }
        return "";
      },
    );
    expect(miuiDenied.res.warnings).toHaveLength(1);
    expect(miuiDenied.res.warnings[0]).toContain("Application names may be unavailable in listApps");

    // 3. Generic non-MIUI OEM (e.g. ColorOS / OriginOS / MagicOS / HarmonyOS)
    const genericOk = await runPrepareWithPermissions(
      "+ permission:com.android.permission.GET_INSTALLED_APPS\n  package:com.coloros.securitypermission\n",
      async (cmd) => {
        if (cmd.includes("cmd appops set")) {
          throw new Error("Device command failed: Unknown operation");
        }
        return "";
      },
    );
    expect(genericOk.res.warnings).toEqual([]);
    expect(genericOk.shellCalls).toContain(
      "pm grant --user current dev.tea.androidhelper com.android.permission.GET_INSTALLED_APPS",
    );
    expect(genericOk.shellCalls).toContain(
      "cmd appops set --user current dev.tea.androidhelper GET_INSTALLED_APPS allow",
    );
    expect(genericOk.shellCalls).toContain(
      "cmd appops set --user current dev.tea.androidhelper android:get_installed_apps allow",
    );

    // Generic non-MIUI where pm grant and both appops fail -> records warning without aborting prepare()
    const genericFail = await runPrepareWithPermissions(
      "+ permission:com.android.permission.GET_INSTALLED_APPS\n  package:com.vivo.permissionmanager\n",
      async (cmd) => {
        if (cmd.startsWith("pm grant --user current")) {
          return "SecurityException: grantRuntimePermission denied";
        }
        if (cmd.includes("GET_INSTALLED_APPS allow") || cmd.includes("get_installed_apps allow")) {
          throw new Error("Unknown operation string");
        }
        return "";
      },
    );
    expect(genericFail.res.connection.serial).toBe("SER1");
    expect(genericFail.res.warnings).toHaveLength(1);
    expect(genericFail.res.warnings[0]).toContain("Application names may be unavailable in listApps");
  });

  it("prepare re-broadcasts token on tokenSet:false cadence, tolerates non-abort errors, and stops on tokenSet:true", async () => {
    vi.useFakeTimers();
    try {
      const provider = new AndroidProvider("adb", { spawnInputProcess: () => makeFakeInputProc() });
      vi.spyOn(
        provider as unknown as { listDevices: () => Promise<string[]> },
        "listDevices",
      ).mockResolvedValue(["SER1"]);
      vi.spyOn(
        provider as unknown as {
          adbCmd: (args: string[]) => Promise<{ success: boolean; stdout: string; stderr: string }>;
        },
        "adbCmd",
      ).mockResolvedValue({ success: true, stdout: "41890\n", stderr: "" });
      vi.spyOn(
        provider as unknown as { installedVersion: () => Promise<ApkVersionInfo | null> },
        "installedVersion",
      ).mockResolvedValue(null);
      vi.spyOn(
        provider as unknown as { adbShell: (s: string, c: string) => Promise<string> },
        "adbShell",
      ).mockImplementation(async (_s, cmd) => {
        if (cmd.startsWith("pm list packages")) return "package:dev.tea.androidhelper\n";
        if (cmd.startsWith("settings get secure")) return "dev.tea.androidhelper/.Svc\n";
        return "";
      });

      const tokenCalls: string[] = [];
      let setTokenAttempt = 0;
      vi.spyOn(
        provider as unknown as { setToken: (s: string, t: string) => Promise<void> },
        "setToken",
      ).mockImplementation(async (_serial, tok) => {
        setTokenAttempt += 1;
        tokenCalls.push(tok);
        // Transient error on the 1st re-broadcast (call #2) must be swallowed inside /ping loop
        if (setTokenAttempt === 2) {
          throw new Error("transient broadcast hiccup");
        }
      });

      // 5x tokenSet:false -> re-broadcast on count 1 (call #2, swallowed) and count 5 (call #3), then tokenSet:true
      let pingCalls = 0;
      vi.spyOn(provider, "getText").mockImplementation(async () => {
        pingCalls += 1;
        if (pingCalls <= 5) {
          return JSON.stringify({ ok: true, tokenSet: false, sdk_int: 34 });
        }
        return JSON.stringify({ ok: true, tokenSet: true, sdk_int: 34 });
      });

      const prepPromise = provider.prepare("SER1");
      await vi.runAllTimersAsync();
      const prep = await prepPromise;

      expect(prep.connection.sdkInt).toBe(34);
      expect(pingCalls).toBe(6);
      // 1 initial + 2 re-broadcasts (at tokenSetFalseCount = 1 and 5), all using the same token
      expect(tokenCalls).toHaveLength(3);
      expect(new Set(tokenCalls)).toEqual(new Set([prep.connection.token]));
      await provider.dispose(prep.connection);
    } finally {
      vi.useRealTimers();
    }
  });

  it("setToken accepts result=0 / empty output and throws on commandLineError", async () => {
    const provider = new AndroidProvider("adb");
    const setToken = (
      provider as unknown as { setToken: (serial: string, token: string) => Promise<void> }
    ).setToken.bind(provider);
    const shellSpy = vi.spyOn(
      provider as unknown as { adbShell: (s: string, c: string) => Promise<string> },
      "adbShell",
    );

    shellSpy.mockResolvedValueOnce(
      "Broadcasting: Intent { act=dev.tea.androidhelper.SET_TOKEN }\nBroadcast completed: result=0\n",
    );
    await expect(setToken("SER1", "deadbeef")).resolves.toBeUndefined();

    shellSpy.mockResolvedValueOnce("");
    await expect(setToken("SER1", "deadbeef")).resolves.toBeUndefined();

    shellSpy.mockResolvedValueOnce(
      "java.lang.SecurityException: Permission Denial: broadcasting Intent",
    );
    await expect(setToken("SER1", "deadbeef")).rejects.toThrow(
      /Failed to push helper token:.*SecurityException/,
    );

    shellSpy.mockResolvedValueOnce("Error: Can't find service: activity");
    await expect(setToken("SER1", "deadbeef")).rejects.toThrow(
      /Failed to push helper token:.*Error:/,
    );
  });

  it("adbCmdWithTimeout rejects with DeviceError.timeout while optional permission & launcher queries degrade non-fatally", async () => {
    // Real subprocess timeout via node -e verifies DeviceError(kind="timeout")
    const nodeProvider = new AndroidProvider(process.execPath);
    const adbCmdWithTimeout = (
      nodeProvider as unknown as {
        adbCmdWithTimeout: (args: string[], seconds: number) => Promise<unknown>;
      }
    ).adbCmdWithTimeout.bind(nodeProvider);
    await expect(
      adbCmdWithTimeout(["-e", "setTimeout(() => {}, 10_000)"], 0.15),
    ).rejects.toMatchObject({
      name: "DeviceError",
      kind: "timeout",
      code: "timeout",
    });

    // ensureAppListPermission degrades internal timeout to warning instead of aborting prepare()
    const runPrepWithTimeout = async (mode: "outer" | "inner") => {
      const provider = new AndroidProvider("adb", { spawnInputProcess: () => makeFakeInputProc() });
      vi.spyOn(
        provider as unknown as { listDevices: () => Promise<string[]> },
        "listDevices",
      ).mockResolvedValue(["SER1"]);
      vi.spyOn(
        provider as unknown as {
          adbCmd: (args: string[]) => Promise<{ success: boolean; stdout: string; stderr: string }>;
        },
        "adbCmd",
      ).mockResolvedValue({ success: true, stdout: "41891\n", stderr: "" });
      vi.spyOn(
        provider as unknown as { installedVersion: () => Promise<ApkVersionInfo | null> },
        "installedVersion",
      ).mockResolvedValue(null);
      vi.spyOn(
        provider as unknown as { setToken: () => Promise<void> },
        "setToken",
      ).mockResolvedValue();
      vi.spyOn(provider, "getText").mockResolvedValue(
        JSON.stringify({ ok: true, tokenSet: true, sdk_int: 34 }),
      );
      vi.spyOn(
        provider as unknown as { adbShell: (s: string, c: string) => Promise<string> },
        "adbShell",
      ).mockImplementation(async (_s, cmd) => {
        if (cmd.startsWith("pm list packages")) return "package:dev.tea.androidhelper\n";
        if (cmd.startsWith("settings get secure")) return "dev.tea.androidhelper/.Svc\n";
        if (cmd === "pm list permissions -f -d") {
          if (mode === "outer") {
            throw DeviceError.timeout("Device command timed out after 10 seconds.");
          }
          return "+ permission:com.android.permission.GET_INSTALLED_APPS\n  package:com.vendor.perm\n";
        }
        if (
          mode === "inner" &&
          (cmd.startsWith("pm grant ") || cmd.startsWith("cmd appops set "))
        ) {
          throw DeviceError.timeout("Device command timed out after 10 seconds.");
        }
        return "";
      });
      const res = await provider.prepare("SER1");
      await provider.dispose(res.connection);
      return res;
    };

    const outerRes = await runPrepWithTimeout("outer");
    expect(outerRes.connection.serial).toBe("SER1");
    expect(outerRes.warnings).toHaveLength(1);
    expect(outerRes.warnings[0]).toContain("Application names may be unavailable in listApps");

    const innerRes = await runPrepWithTimeout("inner");
    expect(innerRes.connection.serial).toBe("SER1");
    expect(innerRes.warnings).toHaveLength(1);
    expect(innerRes.warnings[0]).toContain("Application names may be unavailable in listApps");

    // apps() degrades launcherCmd internal timeout to "" instead of failing listApps
    const appsProvider = new AndroidProvider("adb");
    const conn: AndroidConnection = { serial: "SER1", token: "TOK", port: 41888, sdkInt: 34 };
    vi.spyOn(appsProvider, "getText").mockResolvedValue(
      JSON.stringify({ ok: true, apps: [{ package: "com.demo.app", label: "Demo" }] }),
    );
    vi.spyOn(
      appsProvider as unknown as { adbShell: (s: string, c: string) => Promise<string> },
      "adbShell",
    ).mockImplementation(async (_s, cmd) => {
      if (cmd.startsWith("pm list packages")) return "package:com.demo.app\n";
      if (cmd.startsWith("cmd package query-activities")) {
        throw DeviceError.timeout("Device command timed out after 10 seconds.");
      }
      return "";
    });
    const list = await appsProvider.apps(conn, false);
    expect(list).toEqual([{ appId: "com.demo.app", name: "Demo" }]);

    // External abort still cancels apps() cleanly
    const ac = new AbortController();
    ac.abort();
    await expect(
      runWithAbortSignal(ac.signal, () => appsProvider.apps(conn, false)),
    ).rejects.toMatchObject({ kind: "timeout" });

    // pollCrashes aborts early during NATIVE_TOMBSTONE_GRACE_MS without running a second logcat
    const crashProvider = new AndroidProvider("adb");
    const nativeSig =
      "         1795504000.123  8888  8899 F libc    : Fatal signal 11 (SIGSEGV), code 1, tid 8899 (Worker), pid 8888 (com.demo.player)\n";
    const acCrash = new AbortController();
    let crashReadCount = 0;
    vi.spyOn(
      crashProvider as unknown as { readCrashLogcat: (s: string, t: number) => Promise<string | null> },
      "readCrashLogcat",
    ).mockImplementation(async () => {
      crashReadCount += 1;
      acCrash.abort();
      return nativeSig;
    });
    const crashRes = await runWithAbortSignal(acCrash.signal, () =>
      crashProvider.pollCrashes(conn, 1795503999000),
    );
    expect(crashReadCount).toBe(1);
    expect(crashRes.reports).toHaveLength(1);
    expect(crashRes.maxEpochMs).toBe(1795504000123);
  });

  it("validAppId tightens package validation and launchPackage single-quotes $ inner-class activities", async () => {
    expect(validAppId("android")).toBe(true);
    expect(validAppId("com.demo.app_1")).toBe(true);
    expect(validAppId("com.demo.app-2")).toBe(true);
    expect(validAppId("-a.b")).toBe(false);
    expect(validAppId("com.a; rm -rf /")).toBe(false);
    expect(validAppId("")).toBe(false);
    expect(validAppId("nodot")).toBe(false);
    expect(validAppId(".com.demo")).toBe(false);

    const provider = new AndroidProvider("adb");
    const conn: AndroidConnection = { serial: "SER1", token: "TOK", port: 41888, sdkInt: 34 };
    const boundarySpy = vi.spyOn(provider, "markActionBoundary").mockResolvedValue();
    const shellCalls: string[] = [];
    const shellSpy = vi
      .spyOn(provider as unknown as { adbShell: (s: string, c: string) => Promise<string> }, "adbShell")
      .mockImplementation(async (_s, cmd) => {
        shellCalls.push(cmd);
        if (cmd.includes("query-activities") && cmd.includes("LAUNCHER")) {
          return "com.demo/com.demo.Main$Inner\n";
        }
        return "Status: ok\n";
      });

    for (const badPkg of ["-a.b", "com.a; rm -rf /", ""]) {
      await expect(provider.launch(conn, badPkg)).rejects.toMatchObject({
        kind: "failure",
        code: "invalid_argument",
      });
      await expect(provider.stop(conn, badPkg)).rejects.toMatchObject({
        kind: "failure",
        code: "invalid_argument",
      });
    }
    expect(shellSpy).not.toHaveBeenCalled();
    expect(boundarySpy).not.toHaveBeenCalled();

    // Explicit inner-class entry is single-quoted so /system/bin/sh does not expand $Inner
    const explicit = await provider.launch(conn, "com.demo", ".Main$Inner");
    expect(explicit).toBe("com.demo/.Main$Inner");
    expect(shellCalls).toContain("am start -W -n 'com.demo/.Main$Inner'");
    expect(boundarySpy).toHaveBeenCalledTimes(1);

    // Resolved inner-class launcher activity is also single-quoted
    shellCalls.length = 0;
    const resolved = await provider.launch(conn, "com.demo");
    expect(resolved).toBe("com.demo/com.demo.Main$Inner");
    expect(shellCalls).toContain("am start -W -n 'com.demo/com.demo.Main$Inner'");
    expect(boundarySpy).toHaveBeenCalledTimes(2);
  });

  it("AndroidProvider.response refreshes token once on 401, coalesces concurrent refreshes, and bounds exhaustion", async () => {
    const provider = new AndroidProvider("adb");
    const setTokenSpy = vi
      .spyOn(
        provider as unknown as { setToken: (s: string, t: string) => Promise<void> },
        "setToken",
      )
      .mockResolvedValue();

    // 1. Single 401 -> refreshes token once -> retries with new token -> succeeds
    const conn1: AndroidConnection = { serial: "SER1", token: "oldtoken1111", port: 41888 };
    const seenTokens1: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenTokens1.push(headers["X-Tea-Token"] ?? "");
      if (seenTokens1.length === 1) {
        return new Response(
          JSON.stringify({ ok: false, error: { code: "unauthorized", message: "bad token" } }),
          { status: 401 },
        );
      }
      return new Response("ok-body", { status: 200 });
    });

    try {
      expect(await provider.getText(conn1, "/tree")).toBe("ok-body");
      expect(seenTokens1).toHaveLength(2);
      expect(seenTokens1[0]).toBe("oldtoken1111");
      expect(seenTokens1[1]).toBe(conn1.token);
      expect(conn1.token).not.toBe("oldtoken1111");
      expect(setTokenSpy).toHaveBeenCalledTimes(1);

      // 2. Concurrent 401s coalesce onto a single setToken() refresh
      setTokenSpy.mockClear();
      const conn2: AndroidConnection = { serial: "SER1", token: "stale2222", port: 41888 };
      fetchSpy.mockImplementation(async (_url, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (headers["X-Tea-Token"] === "stale2222") {
          return new Response(
            JSON.stringify({ ok: false, error: { code: "unauthorized", message: "expired" } }),
            { status: 401 },
          );
        }
        return new Response("coalesced-ok", { status: 200 });
      });
      const [r1, r2] = await Promise.all([
        provider.getText(conn2, "/tree"),
        provider.getText(conn2, "/state"),
      ]);
      expect([r1, r2]).toEqual(["coalesced-ok", "coalesced-ok"]);
      expect(setTokenSpy).toHaveBeenCalledTimes(1);

      // 3. Persistent 401 -> bounded to 1 refresh + 2 fetches total, surfaces authentication error
      setTokenSpy.mockClear();
      const conn3: AndroidConnection = { serial: "SER1", token: "stale3333", port: 41888 };
      let persistentFetches = 0;
      fetchSpy.mockImplementation(async () => {
        persistentFetches += 1;
        return new Response(
          JSON.stringify({ ok: false, error: { code: "unauthorized", message: "still denied" } }),
          { status: 401 },
        );
      });
      await expect(provider.getText(conn3, "/tree")).rejects.toMatchObject({
        kind: "authentication",
        code: "authentication_failed",
      });
      expect(setTokenSpy).toHaveBeenCalledTimes(1);
      expect(persistentFetches).toBe(2);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("prepare compares both versionCode and versionName and surfaces clear guidance on signature mismatch or downgrade", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-apk-upgrade-"));
    const prevApk = process.env.TEA_HELPER_APK;
    try {
      const apkPath = path.join(tmp, "app-release.apk");
      fs.writeFileSync(apkPath, "apk-bytes");
      fs.writeFileSync(
        path.join(tmp, "output-metadata.json"),
        JSON.stringify({ elements: [{ versionCode: 100, versionName: "0.1.0" }] }),
      );
      process.env.TEA_HELPER_APK = apkPath;

      // 1. installedVersion parses both versionCode and versionName from dumpsys package
      const pParse = new AndroidProvider("adb");
      vi.spyOn(
        pParse as unknown as { adbShell: (s: string, c: string) => Promise<string> },
        "adbShell",
      ).mockResolvedValue("    versionCode=100 minSdk=26 targetSdk=36\n    versionName=0.1.0\n");
      const parsed = await (
        pParse as unknown as { installedVersion: (s: string) => Promise<ApkVersionInfo | null> }
      ).installedVersion("SER1");
      expect(parsed).toEqual({ versionCode: 100, versionName: "0.1.0" });

      // 2. Helper missing or version mismatch fails gently with helper_setup_required (never runs adb install inside preflight)
      const makePrepareProvider = (
        installed: ApkVersionInfo | null,
        isPkgInstalled = true,
      ) => {
        const spawnedProcs: SpawnedInputProcess[] = [];
        const provider = new AndroidProvider("adb", {
          spawnInputProcess: () => {
            const proc = makeFakeInputProc();
            spawnedProcs.push(proc);
            return proc;
          },
        });
        vi.spyOn(
          provider as unknown as { listDevices: () => Promise<string[]> },
          "listDevices",
        ).mockResolvedValue(["SER1"]);
        vi.spyOn(
          provider as unknown as { installedVersion: () => Promise<ApkVersionInfo | null> },
          "installedVersion",
        ).mockResolvedValue(installed);
        const adbCmdSpy = vi
          .spyOn(
            provider as unknown as {
              adbCmd: (args: string[]) => Promise<{ success: boolean; stdout: string; stderr: string }>;
            },
            "adbCmd",
          )
          .mockResolvedValue({ success: true, stdout: "41892\n", stderr: "" });
        vi.spyOn(
          provider as unknown as { adbShell: (s: string, c: string) => Promise<string> },
          "adbShell",
        ).mockImplementation(async (_s, cmd) => {
          if (cmd.startsWith("pm list packages")) {
            return isPkgInstalled ? "package:dev.tea.androidhelper\n" : "";
          }
          if (cmd.startsWith("settings get secure")) return "dev.tea.androidhelper/.Svc\n";
          return "";
        });
        vi.spyOn(provider as unknown as { setToken: () => Promise<void> }, "setToken").mockResolvedValue();
        vi.spyOn(provider, "getText").mockResolvedValue(
          JSON.stringify({ ok: true, tokenSet: true, sdk_int: 34 }),
        );
        return { provider, adbCmdSpy, spawnedProcs };
      };

      // 2a. Missing package -> helper_setup_required pointing to setup-helper.mjs without duplicate terminal prose, zero adb install
      const { provider: pMissing, adbCmdSpy: missingSpy } = makePrepareProvider(null, false);
      const missingErr = await pMissing.prepare("SER1").catch((e: unknown) => e);
      expect(missingErr).toMatchObject({
        code: "helper_setup_required",
        message: expect.stringMatching(/not installed[\s\S]*setup-helper\.mjs --platform android --device SER1/),
      });
      expect((missingErr as Error).message).not.toContain("in a terminal");
      expect((missingErr as Error).message).not.toContain("prepare/install");
      expect(missingSpy).not.toHaveBeenCalledWith(expect.arrayContaining(["install"]));

      // 2b. Mismatched versionCode -> helper_setup_required even when versionName matches
      const { provider: pMismatch, adbCmdSpy: mismatchSpy } = makePrepareProvider(
        { versionCode: 1, versionName: "0.1.0" },
        true,
      );
      await expect(pMismatch.prepare("SER1")).rejects.toMatchObject({
        code: "helper_setup_required",
        message: expect.stringMatching(/does not match local APK[\s\S]*setup-helper\.mjs --platform android --device SER1/),
      });
      expect(mismatchSpy).not.toHaveBeenCalledWith(expect.arrayContaining(["install"]));

      // 3. Matching versionCode AND versionName attaches cleanly without install
      const { provider: pSame, adbCmdSpy: sameSpy, spawnedProcs: sameProcs } = makePrepareProvider(
        { versionCode: 100, versionName: "0.1.0" },
        true,
      );
      const sameRes = await pSame.prepare("SER1");
      expect(sameSpy).not.toHaveBeenCalledWith(expect.arrayContaining(["install"]));
      expect(sameProcs).toHaveLength(1);
      await pSame.dispose(sameRes.connection);
      expect(sameProcs[0]!.kill).toHaveBeenCalledWith("SIGTERM");
    } finally {
      if (prevApk === undefined) delete process.env.TEA_HELPER_APK;
      else process.env.TEA_HELPER_APK = prevApk;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("parseGeteventLine, AndroidUserInputMonitor, and AndroidProvider drain/dispose passive manual input cleanly", async () => {
    // 1. Positive touch & physical key parses across getevent -l formats
    expect(parseGeteventLine("/dev/input/event5: EV_KEY       BTN_TOUCH            DOWN")).toBe("touch");
    expect(
      parseGeteventLine("[  1234.567890] /dev/input/event5: EV_KEY       BTN_TOUCH            DOWN"),
    ).toBe("touch");
    expect(parseGeteventLine("EV_KEY       BTN_TOUCH            00000001")).toBe("touch");
    expect(parseGeteventLine("/dev/input/event5: EV_ABS       ABS_MT_TRACKING_ID   00000005")).toBe(
      "touch",
    );
    expect(parseGeteventLine("/dev/input/event6: EV_KEY       BTN_LEFT             DOWN")).toBe("touch");
    expect(parseGeteventLine("/dev/input/event6: EV_KEY       BTN_STYLUS           DOWN")).toBe("touch");
    expect(parseGeteventLine("/dev/input/event1: EV_KEY       KEY_BACK             DOWN")).toBe(
      "key (back)",
    );
    expect(parseGeteventLine("/dev/input/event1: EV_KEY       KEY_HOMEPAGE         DOWN")).toBe(
      "key (home)",
    );
    expect(parseGeteventLine("/dev/input/event1: EV_KEY       KEY_APPSELECT        DOWN")).toBe(
      "key (recents)",
    );
    expect(parseGeteventLine("/dev/input/event0: EV_KEY       KEY_VOLUMEUP         DOWN")).toBe(
      "key (volume_up)",
    );
    expect(parseGeteventLine("/dev/input/event0: EV_KEY       KEY_VOLUMEDOWN       DOWN")).toBe(
      "key (volume_down)",
    );
    expect(parseGeteventLine("/dev/input/event0: EV_KEY       KEY_POWER            DOWN")).toBe(
      "key (power)",
    );
    expect(parseGeteventLine("/dev/input/event7: EV_KEY       KEY_A                DOWN")).toBe(
      "key (a)",
    );

    // 2. Ignores release/move/sync/switch/haptics/headers/unknown vendor keys
    const ignored = [
      "add device 1: /dev/input/event5",
      '  name:     "VirtualTouchScreen"',
      "/dev/input/event5: EV_KEY       BTN_TOUCH            UP",
      "/dev/input/event5: EV_ABS       ABS_MT_TRACKING_ID   ffffffff",
      "/dev/input/event5: EV_ABS       ABS_MT_TRACKING_ID   -1",
      "/dev/input/event5: EV_ABS       ABS_MT_POSITION_X    00000210",
      "/dev/input/event5: EV_SYN       SYN_REPORT           00000000",
      "/dev/input/event5: EV_KEY       BTN_TOOL_FINGER      DOWN",
      "/dev/input/event1: EV_KEY       KEY_BACK             UP",
      "/dev/input/event1: EV_KEY       KEY_BACK             REPEAT",
      "/dev/input/event2: EV_SW        SW_HEADPHONE_INSERT  00000001",
      "/dev/input/event4: EV_FF        FF_RUMBLE            00000001",
      "/dev/input/event2: EV_KEY       KEY_MEDIA            DOWN",
      "/dev/input/event9: EV_KEY       KEY_F12              DOWN",
      "",
    ];
    for (const line of ignored) {
      expect(parseGeteventLine(line)).toBeNull();
    }

    // 3. Monitor handles split chunks, coalescing, buffer cap, clock alignment, and clean stop
    let fakeNow = 10_000;
    const ee = new EventEmitter();
    const stdout = new PassThrough();
    const killFn = vi.fn(() => {
      fakeProc.killed = true;
      fakeProc.exitCode = 0;
      ee.emit("exit", 0, "SIGTERM");
      return true;
    });
    const fakeProc: SpawnedInputProcess = {
      exitCode: null,
      killed: false,
      stdout,
      kill: killFn,
      unref: vi.fn(),
      on: (event, listener) => {
        ee.on(event, listener);
        return fakeProc;
      },
      once: (event, listener) => {
        ee.once(event, listener);
        return fakeProc;
      },
    };
    const spawnCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const monitor = new AndroidUserInputMonitor({
      adb: "adb",
      serial: "SER1",
      nowMs: () => fakeNow,
      debounceMs: 1000,
      maxBuffered: 3,
      spawn: (cmd, args) => {
        spawnCalls.push({ cmd, args });
        return fakeProc;
      },
    });
    expect(spawnCalls).toEqual([{ cmd: "adb", args: ["-s", "SER1", "shell", "getevent", "-l"] }]);
    expect(fakeProc.unref).toHaveBeenCalledTimes(1);

    // Split chunk across line boundary + same-frame ABS_MT_TRACKING_ID & BTN_TOUCH coalesce into 1 touch
    stdout.write("/dev/input/event5: EV_ABS ABS_MT_TRACKING_ID 00000001\n/dev/input/event5: EV_KEY BTN_");
    fakeNow = 10_005;
    stdout.write("TOUCH DOWN\n/dev/input/event5: EV_ABS ABS_MT_POSITION_X 00000123\n");
    // Distinct key within debounce window still records
    fakeNow = 10_300;
    stdout.write("/dev/input/event1: EV_KEY KEY_BACK DOWN\n");
    // Repeated same key within 1000ms is coalesced
    fakeNow = 10_700;
    stdout.write("/dev/input/event1: EV_KEY KEY_BACK DOWN\n");
    // New touch after debounce window records; 4th event evicts oldest when maxBuffered=3
    fakeNow = 12_000;
    stdout.write("/dev/input/event5: EV_KEY BTN_TOUCH DOWN\n");
    fakeNow = 13_500;
    stdout.write("/dev/input/event0: EV_KEY KEY_POWER DOWN\n");

    const provider = new AndroidProvider("adb");
    const order: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      order.push(`fetch:${String(input)}`);
      return new Response(JSON.stringify({ ok: true, detail: "landed" }), { status: 200 });
    });
    const adbCmdSpy = vi
      .spyOn(
        provider as unknown as {
          adbCmdWithTimeout: (args: string[], seconds: number) => Promise<{ success: boolean; stdout: string; stderr: string }>;
        },
        "adbCmdWithTimeout",
      )
      .mockImplementation(async (args) => {
        order.push(`adb:${args.join(" ")}`);
        return { success: true, stdout: "", stderr: "" };
      });
    const conn: AndroidConnection = { serial: "SER1", token: "TOK", port: 43210, inputMonitor: monitor };
    try {
      const drained = provider.drainBufferedEvents(conn, (hostMs) => hostMs + 5000);
      expect(drained).toEqual([
        {
          epochMs: 15_300,
          kind: "user_interaction",
          pkg: null,
          component: null,
          pid: null,
          detail: "key (back)",
        },
        {
          epochMs: 17_000,
          kind: "user_interaction",
          pkg: null,
          component: null,
          pid: null,
          detail: "touch",
        },
        {
          epochMs: 18_500,
          kind: "user_interaction",
          pkg: null,
          component: null,
          pid: null,
          detail: "key (power)",
        },
      ]);
      // Second drain is empty
      expect(provider.drainBufferedEvents(conn, (hostMs) => hostMs + 5000)).toEqual([]);

      // Dispose terminates process idempotently, sends best-effort /landing BEFORE removing dynamic adb forward, and ignores subsequent chunks
      await provider.dispose(conn);
      expect(killFn).toHaveBeenCalledTimes(1);
      expect(killFn).toHaveBeenCalledWith("SIGTERM");
      expect(conn.inputMonitor).toBeUndefined();
      expect(order).toEqual([
        "fetch:http://127.0.0.1:43210/landing",
        "adb:-s SER1 forward --remove tcp:43210",
      ]);
      expect(adbCmdSpy).toHaveBeenCalledTimes(1);
      expect(adbCmdSpy).toHaveBeenCalledWith(["-s", "SER1", "forward", "--remove", "tcp:43210"], 5);
      stdout.write("/dev/input/event5: EV_KEY BTN_TOUCH DOWN\n");
      expect(monitor.drain()).toEqual([]);
      await provider.dispose(conn);
      expect(killFn).toHaveBeenCalledTimes(1);
      expect(adbCmdSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }

    // 4. Spawn failure & async "error" event degrade gracefully without calling kill on stop
    const degraded = new AndroidUserInputMonitor({
      adb: "adb",
      serial: "SER1",
      spawn: () => {
        throw new Error("ENOENT");
      },
    });
    expect(degraded.drain()).toEqual([]);
    degraded.stop();

    const errEe = new EventEmitter();
    const errKill = vi.fn(() => true);
    const errStdout = Object.assign(new PassThrough(), { unref: vi.fn() });
    const errProc: SpawnedInputProcess = {
      exitCode: null,
      signalCode: null,
      stdout: errStdout,
      kill: errKill,
      unref: vi.fn(),
      on: (event, listener) => {
        errEe.on(event, listener);
        return errProc;
      },
      once: (event, listener) => {
        errEe.once(event, listener);
        return errProc;
      },
    };
    const asyncErrMonitor = new AndroidUserInputMonitor({
      adb: "adb",
      serial: "SER1",
      spawn: () => errProc,
    });
    expect(errStdout.unref).toHaveBeenCalledTimes(1);
    errEe.emit("error", new Error("spawn ENOENT"));
    asyncErrMonitor.stop();
    expect(errKill).not.toHaveBeenCalled();

    // 5. Stubborn child that ignores SIGTERM receives SIGKILL after grace timeout
    vi.useFakeTimers();
    try {
      const stubbornEe = new EventEmitter();
      const stubbornSignals: Array<NodeJS.Signals | number | undefined> = [];
      const stubbornStdout = new PassThrough();
      const stubbornDestroy = vi.spyOn(stubbornStdout, "destroy");
      const stubbornProc: SpawnedInputProcess = {
        exitCode: null,
        signalCode: null,
        stdout: stubbornStdout,
        kill: vi.fn((sig?: NodeJS.Signals | number) => {
          stubbornSignals.push(sig);
          if (sig === "SIGKILL") {
            stubbornProc.signalCode = "SIGKILL";
            stubbornEe.emit("exit", null, "SIGKILL");
          }
          return true;
        }),
        unref: vi.fn(),
        on: (event, listener) => {
          stubbornEe.on(event, listener);
          return stubbornProc;
        },
        once: (event, listener) => {
          stubbornEe.once(event, listener);
          return stubbornProc;
        },
      };
      const stubbornMonitor = new AndroidUserInputMonitor({
        adb: "adb",
        serial: "SER1",
        spawn: () => stubbornProc,
      });
      stubbornMonitor.stop();
      expect(stubbornDestroy).toHaveBeenCalledTimes(1);
      expect(stubbornSignals).toEqual(["SIGTERM"]);
      await vi.advanceTimersByTimeAsync(600);
      expect(stubbornSignals).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispose() sends best-effort /landing then removes dynamic adb forward (even when offline), skips redundant /landing after perform('landing'), and getText rejects invalid connections", async () => {
    const provider = new AndroidProvider("adb");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const setTokenSpy = vi.spyOn(
      provider as unknown as { setToken: (s: string, t: string) => Promise<void> },
      "setToken",
    );
    const spy = vi
      .spyOn(
        provider as unknown as {
          adbCmdWithTimeout: (args: string[], seconds: number) => Promise<{ success: boolean; stdout: string; stderr: string }>;
        },
        "adbCmdWithTimeout",
      )
      .mockRejectedValue(new Error("device offline"));

    try {
      // 1. Offline device: /landing rejects, dispose() swallows it and still attempts forward --remove tcp:<port>
      fetchSpy.mockRejectedValueOnce(new TypeError("connect ECONNREFUSED"));
      const conn: AndroidConnection = { serial: "SER-OFFLINE", token: "TOK", port: 44111 };
      await expect(provider.dispose(conn)).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledWith(
        "http://127.0.0.1:44111/landing",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({ "X-Tea-Token": "TOK" }),
        }),
      );
      expect(spy).toHaveBeenCalledWith(["-s", "SER-OFFLINE", "forward", "--remove", "tcp:44111"], 5);

      // 2. 401 on dispose() /landing NEVER triggers setToken() refresh (would resurrect helper)
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, error: { code: "no_token_set" } }), { status: 401 }),
      );
      const conn401: AndroidConnection = { serial: "SER-401", token: "TOK", port: 44112 };
      await expect(provider.dispose(conn401)).resolves.toBeUndefined();
      expect(setTokenSpy).not.toHaveBeenCalled();
      expect(spy).toHaveBeenCalledWith(["-s", "SER-401", "forward", "--remove", "tcp:44112"], 5);

      // 3. After successful perform("landing"), dispose() skips redundant /landing and directly removes forward
      fetchSpy.mockClear();
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, detail: "landed" }), { status: 200 }),
      );
      const connLanded: AndroidConnection = { serial: "SER-LANDED", token: "TOK", port: 44113 };
      await provider.perform(connLanded, "landing", { reason: "done", note: "finished" });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      await provider.dispose(connLanded);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(["-s", "SER-LANDED", "forward", "--remove", "tcp:44113"], 5);

      // 4. Tokenless and portless connections fail with proper errors
      await expect(provider.getText({ serial: "SER-NO-TOK" }, "/tree")).rejects.toMatchObject({
        kind: "authentication",
        code: "authentication_failed",
      });
      await expect(provider.getText({ serial: "SER-NO-PORT", token: "TOK" }, "/tree")).rejects.toMatchObject({
        kind: "unreachable",
        code: "device_unreachable",
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("allocates dynamic host ports via adb forward tcp:0 tcp:18888, isolates multi-device ports, and cleans up forward on failed prepare", async () => {
    expect(DEVICE_HELPER_PORT).toBe(18888);
    expect(parseForwardedPort("45123\n")).toBe(45123);
    expect(parseForwardedPort("  1  ")).toBe(1);
    expect(parseForwardedPort("65535\r\n")).toBe(65535);
    for (const bad of ["", "   ", "0", "65536", "-1", "abc", "45123 extra", "45123\n45124"]) {
      expect(parseForwardedPort(bad)).toBeNull();
    }

    const makeDynamicProvider = (serial: string, assignedPortStdout: string, failPing = false) => {
      const provider = new AndroidProvider("adb", { spawnInputProcess: () => makeFakeInputProc() });
      vi.spyOn(
        provider as unknown as { listDevices: () => Promise<string[]> },
        "listDevices",
      ).mockResolvedValue([serial]);
      vi.spyOn(
        provider as unknown as { installedVersion: () => Promise<ApkVersionInfo | null> },
        "installedVersion",
      ).mockResolvedValue(null);
      const adbCmdSpy = vi
        .spyOn(
          provider as unknown as {
            adbCmd: (args: string[]) => Promise<{ success: boolean; stdout: string; stderr: string }>;
          },
          "adbCmd",
        )
        .mockResolvedValue({ success: true, stdout: assignedPortStdout, stderr: "" });
      const adbCmdTimeoutSpy = vi
        .spyOn(
          provider as unknown as {
            adbCmdWithTimeout: (args: string[], seconds: number) => Promise<{ success: boolean; stdout: string; stderr: string }>;
          },
          "adbCmdWithTimeout",
        )
        .mockResolvedValue({ success: true, stdout: "", stderr: "" });
      vi.spyOn(
        provider as unknown as { adbShell: (s: string, c: string) => Promise<string> },
        "adbShell",
      ).mockImplementation(async (_s, cmd) => {
        if (cmd.startsWith("pm list packages")) return "package:dev.tea.androidhelper\n";
        if (cmd.startsWith("settings get secure")) return "dev.tea.androidhelper/.Svc\n";
        return "";
      });
      const setTokenSpy = vi
        .spyOn(provider as unknown as { setToken: () => Promise<void> }, "setToken")
        .mockImplementation(async () => {
          if (failPing) throw new Error("broadcast failed");
        });
      vi.spyOn(provider, "getText").mockResolvedValue(
        JSON.stringify({ ok: true, tokenSet: true, sdk_int: 34 }),
      );
      return { provider, adbCmdSpy, adbCmdTimeoutSpy, setTokenSpy };
    };

    // 1. Two devices get distinct dynamic host ports and route HTTP requests independently
    const devA = makeDynamicProvider("DEV-A", "51001\n");
    const devB = makeDynamicProvider("DEV-B", "51002\n");
    const prepA = await devA.provider.prepare("DEV-A");
    const prepB = await devB.provider.prepare("DEV-B");

    expect(devA.adbCmdSpy).toHaveBeenCalledWith(["-s", "DEV-A", "forward", "tcp:0", "tcp:18888"]);
    expect(devB.adbCmdSpy).toHaveBeenCalledWith(["-s", "DEV-B", "forward", "tcp:0", "tcp:18888"]);
    expect(prepA.connection.port).toBe(51001);
    expect(prepB.connection.port).toBe(51002);

    const seenUrls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      seenUrls.push(String(input));
      return new Response(JSON.stringify({ ok: true, detail: "ok" }), { status: 200 });
    });
    try {
      await devA.provider.perform(prepA.connection, "click_screen", { x: 10, y: 20 });
      await devB.provider.perform(prepB.connection, "click_screen", { x: 30, y: 40 });
      expect(seenUrls).toEqual([
        "http://127.0.0.1:51001/click_screen",
        "http://127.0.0.1:51002/click_screen",
      ]);

      await devA.provider.dispose(prepA.connection);
      await devB.provider.dispose(prepB.connection);
      expect(devA.adbCmdTimeoutSpy).toHaveBeenCalledWith(
        ["-s", "DEV-A", "forward", "--remove", "tcp:51001"],
        5,
      );
      expect(devB.adbCmdTimeoutSpy).toHaveBeenCalledWith(
        ["-s", "DEV-B", "forward", "--remove", "tcp:51002"],
        5,
      );
    } finally {
      fetchSpy.mockRestore();
    }

    // 2. Invalid forward stdout fails honestly with DeviceError.unreachable
    const devBadPort = makeDynamicProvider("DEV-BAD", "not-a-port\n");
    await expect(devBadPort.provider.prepare("DEV-BAD")).rejects.toMatchObject({
      kind: "unreachable",
      code: "device_unreachable",
      message: expect.stringContaining("invalid host port"),
    });

    // 3. Failure after forward cleans up allocated dynamic forward best-effort
    const devFailAfterFwd = makeDynamicProvider("DEV-FAIL", "51099\n", true);
    await expect(devFailAfterFwd.provider.prepare("DEV-FAIL")).rejects.toMatchObject({
      kind: "unreachable",
      code: "device_unreachable",
    });
    expect(devFailAfterFwd.adbCmdTimeoutSpy).toHaveBeenCalledWith(
      ["-s", "DEV-FAIL", "forward", "--remove", "tcp:51099"],
      5,
    );
  });

  it("parseAndroidPingMetrics validates ok flag and positive finite integer dimensions", () => {
    expect(
      parseAndroidPingMetrics(
        JSON.stringify({
          ok: true,
          service: "tea-helper",
          tokenSet: true,
          sdk_int: 34,
          width: 1080,
          height: 2400,
          rotation: 0,
        }),
      ),
    ).toEqual({ width: 1080, height: 2400 });

    expect(
      parseAndroidPingMetrics(
        JSON.stringify({ ok: true, tokenSet: true, width: 2400, height: 1080, rotation: 90 }),
      ),
    ).toEqual({ width: 2400, height: 1080 });

    // Older APK without width/height -> null
    expect(
      parseAndroidPingMetrics(JSON.stringify({ ok: true, tokenSet: true, sdk_int: 34 })),
    ).toBeNull();

    for (const invalid of [
      "",
      "not-json",
      "null",
      "[]",
      JSON.stringify({ ok: false, width: 1080, height: 2400 }),
      JSON.stringify({ width: 1080, height: 2400 }),
      JSON.stringify({ ok: true, width: 0, height: 2400 }),
      JSON.stringify({ ok: true, width: 1080, height: -1 }),
      JSON.stringify({ ok: true, width: 1080.5, height: 2400 }),
      JSON.stringify({ ok: true, width: "1080", height: 2400 }),
      JSON.stringify({ ok: true, width: 1080 }),
      JSON.stringify({ ok: true, width: Number.MAX_SAFE_INTEGER + 10, height: 2400 }),
    ]) {
      expect(parseAndroidPingMetrics(invalid)).toBeNull();
    }
  });

  it("AndroidProvider.displayMetrics queries GET /ping, returns null when dims omitted, and propagates errors/abort", async () => {
    const provider = new AndroidProvider("adb");
    const conn: AndroidConnection = { serial: "SER1", token: "TOK", port: 41888, sdkInt: 34 };
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    try {
      // Portrait & landscape
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: true, tokenSet: true, sdk_int: 34, width: 1080, height: 2400, rotation: 0 }),
          { status: 200 },
        ),
      );
      expect(await provider.displayMetrics(conn)).toEqual({ width: 1080, height: 2400 });
      expect(fetchSpy).toHaveBeenLastCalledWith(
        "http://127.0.0.1:41888/ping",
        expect.objectContaining({
          method: "GET",
          headers: expect.objectContaining({ "X-Tea-Token": "TOK" }),
        }),
      );

      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: true, tokenSet: true, sdk_int: 34, width: 2400, height: 1080, rotation: 90 }),
          { status: 200 },
        ),
      );
      expect(await provider.displayMetrics(conn)).toEqual({ width: 2400, height: 1080 });

      // Older APK missing dimensions -> returns null
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, tokenSet: true, sdk_int: 34 }), { status: 200 }),
      );
      expect(await provider.displayMetrics(conn)).toBeNull();

      // Network failure propagates as DeviceError.unreachable
      fetchSpy.mockRejectedValueOnce(new TypeError("fetch failed"));
      await expect(provider.displayMetrics(conn)).rejects.toMatchObject({
        kind: "unreachable",
        code: "device_unreachable",
      });

      // Internal timeout propagates as DeviceError.timeout
      const timeoutErr = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      fetchSpy.mockRejectedValueOnce(timeoutErr);
      await expect(provider.displayMetrics(conn)).rejects.toMatchObject({
        kind: "timeout",
        code: "timeout",
      });

      // External abort propagates immediately without calling fetch
      const callsBeforeAbort = fetchSpy.mock.calls.length;
      const ac = new AbortController();
      ac.abort();
      await expect(
        runWithAbortSignal(ac.signal, () => provider.displayMetrics(conn)),
      ).rejects.toMatchObject({
        kind: "timeout",
        code: "timeout",
      });
      expect(fetchSpy.mock.calls.length).toBe(callsBeforeAbort);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("AndroidProvider.markActionBoundary posts {} to /action_boundary best-effort and rethrows only on abort", async () => {
    const provider = new AndroidProvider("adb");
    const conn: AndroidConnection = { serial: "SER1", token: "TOK", port: 41888, sdkInt: 34 };
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    try {
      // 1. Happy path: POST /action_boundary with {} JSON body
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, detail: "action boundary marked" }), { status: 200 }),
      );
      await expect(provider.markActionBoundary(conn)).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenLastCalledWith(
        "http://127.0.0.1:41888/action_boundary",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            "X-Tea-Token": "TOK",
            "Content-Type": "application/json",
          }),
          body: "{}",
        }),
      );

      // 2. Best-effort swallows 404 (older APK), network failure, and non-abort timeout
      fetchSpy.mockResolvedValueOnce(new Response("Not Found", { status: 404 }));
      await expect(provider.markActionBoundary(conn)).resolves.toBeUndefined();

      fetchSpy.mockRejectedValueOnce(new TypeError("connect ECONNREFUSED"));
      await expect(provider.markActionBoundary(conn)).resolves.toBeUndefined();

      fetchSpy.mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
      await expect(provider.markActionBoundary(conn)).resolves.toBeUndefined();

      // 3. Rethrows when pre-aborted
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        runWithAbortSignal(preAborted.signal, () => provider.markActionBoundary(conn)),
      ).rejects.toMatchObject({ kind: "timeout", code: "timeout" });

      // 4. Rethrows when aborted mid-flight
      const midAborted = new AbortController();
      fetchSpy.mockImplementationOnce(async () => {
        midAborted.abort();
        throw new DOMException("aborted", "AbortError");
      });
      await expect(
        runWithAbortSignal(midAborted.signal, () => provider.markActionBoundary(conn)),
      ).rejects.toMatchObject({ kind: "timeout", code: "timeout" });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("AndroidProvider calls markActionBoundary after validation and before adb shell only on host-dispatched actions", async () => {
    const provider = new AndroidProvider("adb");
    const conn: AndroidConnection = { serial: "SER1", token: "TOK", port: 41888, sdkInt: 34 };
    const events: string[] = [];

    const boundarySpy = vi.spyOn(provider, "markActionBoundary").mockImplementation(async () => {
      events.push("boundary");
    });
    vi.spyOn(provider, "perform").mockImplementation(async (_c, op, body) => {
      events.push(`perform:${op}:${String(body.key ?? "")}`);
      return '{"ok":true}';
    });
    vi.spyOn(
      provider as unknown as {
        requestText: (c: AndroidConnection, p: string, b: unknown, budget: number) => Promise<string>;
      },
      "requestText",
    ).mockImplementation(async (_c, p) => {
      events.push(`request:${p}`);
      return '{"ok":true}';
    });
    vi.spyOn(
      provider as unknown as { adbShell: (s: string, c: string) => Promise<string> },
      "adbShell",
    ).mockImplementation(async (_s, cmd) => {
      events.push(`adb:${cmd}`);
      if (cmd.includes("query-activities") && cmd.includes("LAUNCHER")) {
        return "com.demo/com.demo.MainActivity\n";
      }
      return "Status: ok\n";
    });

    // 1. launch with explicit entry: boundary immediately before am start
    events.length = 0;
    await provider.launch(conn, "com.demo", ".MainActivity");
    expect(events).toEqual(["boundary", "adb:am start -W -n 'com.demo/.MainActivity'"]);

    // 2. launch with invalid entry: validation fails before boundary
    events.length = 0;
    await expect(provider.launch(conn, "com.demo", "com.other/.Main")).rejects.toThrow(DeviceError);
    expect(events).toEqual([]);

    // 3. launch without entry (resolved launcher): boundary after query-activities, before am start
    events.length = 0;
    await provider.launch(conn, "com.demo");
    expect(events.slice(-2)).toEqual([
      "boundary",
      "adb:am start -W -n 'com.demo/com.demo.MainActivity'",
    ]);
    expect(events.filter((e) => e === "boundary")).toHaveLength(1);

    // 4. launch without entry (monkey fallback): boundary right before monkey
    events.length = 0;
    await provider.launch(conn, "com.noentry.app");
    expect(events.slice(-2)).toEqual([
      "boundary",
      "adb:monkey -p com.noentry.app -c android.intent.category.LAUNCHER 1",
    ]);

    // 5. stop: boundary after validAppId, before am force-stop
    events.length = 0;
    await provider.stop(conn, "com.demo");
    expect(events).toEqual(["boundary", "adb:am force-stop com.demo"]);

    events.length = 0;
    await expect(provider.stop(conn, "bad pkg")).rejects.toMatchObject({ code: "invalid_argument" });
    expect(events).toEqual([]);

    // 6. openUrl: boundary after validateOpenUrl, before am start -W -a VIEW
    events.length = 0;
    await provider.openUrl(conn, "https://example.com");
    expect(events).toEqual([
      "boundary",
      "adb:am start -W -a android.intent.action.VIEW -d 'https://example.com'",
    ]);

    events.length = 0;
    await expect(provider.openUrl(conn, "not-a-url")).rejects.toMatchObject({
      code: "invalid_argument",
    });
    expect(events).toEqual([]);

    // 7. pressKey adb-routed keys (enter, backspace, paste): 1 boundary call before keyevent chunks
    for (const [key, code] of [
      ["enter", "66"],
      ["backspace", "67"],
      ["paste", "279"],
    ] as const) {
      events.length = 0;
      await provider.pressKey(conn, key, 2);
      expect(events).toEqual(["boundary", `adb:input keyevent ${code} ${code}`]);
    }

    // 8. pressKey helper-routed keys & setClipboard: NO markActionBoundary call
    for (const navKey of ["home", "back", "recents", "notifications"] as const) {
      events.length = 0;
      await provider.pressKey(conn, navKey);
      expect(events).toEqual([`perform:press_key:${navKey}`]);
    }
    events.length = 0;
    await provider.setClipboard(conn, "hello");
    expect(events).toEqual(["request:/clipboard"]);

    // 9. Abort raised by markActionBoundary prevents adb shell dispatch
    boundarySpy.mockRejectedValueOnce(DeviceError.timeout("Request /action_boundary cancelled."));
    events.length = 0;
    await expect(provider.stop(conn, "com.demo")).rejects.toMatchObject({
      kind: "timeout",
      code: "timeout",
    });
    expect(events).toEqual([]);

    boundarySpy.mockRejectedValueOnce(DeviceError.timeout("Request /action_boundary cancelled."));
    events.length = 0;
    await expect(provider.pressKey(conn, "enter")).rejects.toMatchObject({
      kind: "timeout",
      code: "timeout",
    });
    expect(events).toEqual([]);
  });

  it("AndroidProvider.findElements parses X-Tea-Width/Height headers, falls back to [WxH], and leaves page undefined", async () => {
    const provider = new AndroidProvider("adb");
    const conn: AndroidConnection = { serial: "SER1", token: "TOK", port: 41888, sdkInt: 34 };
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    try {
      // 1. N-match response with X-Tea-Width / X-Tea-Height headers
      fetchSpy.mockResolvedValueOnce(
        new Response('[1080x2400 rotation=0]\n- TextView text="Login" [10,20][300,80]', {
          status: 200,
          headers: {
            "X-Tea-Width": "1080",
            "X-Tea-Height": "2400",
          },
        }),
      );
      const nMatch = await provider.findElements(conn, { text: "Login", visible_only: true });
      expect(nMatch).toEqual({
        matches: '[1080x2400 rotation=0]\n- TextView text="Login" [10,20][300,80]',
        geometry: { width: 1080, height: 2400 },
      });
      expect(nMatch.page).toBeUndefined();
      expect("page" in nMatch).toBe(false);
      expect(fetchSpy).toHaveBeenLastCalledWith(
        "http://127.0.0.1:41888/find_elements",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ text: "Login", visible_only: true }),
        }),
      );

      // 2. 0-match empty body "" with X-Tea-Width / X-Tea-Height headers (landscape)
      fetchSpy.mockResolvedValueOnce(
        new Response("", {
          status: 200,
          headers: {
            "X-Tea-Width": "2400",
            "X-Tea-Height": "1080",
          },
        }),
      );
      const zeroWithHeaders = await provider.findElements(conn, { text: "Missing" });
      expect(zeroWithHeaders).toEqual({
        matches: "",
        geometry: { width: 2400, height: 1080 },
      });
      expect(zeroWithHeaders.page).toBeUndefined();

      // 3. Older APK without headers falls back to parseCompactTreeDimensions(text)
      fetchSpy.mockResolvedValueOnce(
        new Response('[1440x3200 rotation=0]\n- Button text="Go" [0,0][100,100]', {
          status: 200,
        }),
      );
      const fallbackDims = await provider.findElements(conn, { text: "Go" });
      expect(fallbackDims).toEqual({
        matches: '[1440x3200 rotation=0]\n- Button text="Go" [0,0][100,100]',
        geometry: { width: 1440, height: 3200 },
      });
      expect(fallbackDims.page).toBeUndefined();

      // 4. Malformed / partial headers also fall back cleanly to [WxH]
      fetchSpy.mockResolvedValueOnce(
        new Response('[720x1280]\n- Button text="Ok" [0,0][50,50]', {
          status: 200,
          headers: {
            "X-Tea-Width": "720px",
            "X-Tea-Height": "1280",
          },
        }),
      );
      const malformedHeaderFallback = await provider.findElements(conn, { text: "Ok" });
      expect(malformedHeaderFallback).toEqual({
        matches: '[720x1280]\n- Button text="Ok" [0,0][50,50]',
        geometry: { width: 720, height: 1280 },
      });

      // 5. Older APK 0-match "" without headers -> geometry: null
      fetchSpy.mockResolvedValueOnce(new Response("", { status: 200 }));
      const zeroNoHeaders = await provider.findElements(conn, { text: "Absent" });
      expect(zeroNoHeaders).toEqual({
        matches: "",
        geometry: null,
      });
      expect(zeroNoHeaders.page).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("selectAndroidDevice, listDevices, prepare, and setupAndroidHelper enforce unified device-discovery error codes", async () => {
    // 1. Direct selectAndroidDevice matrix
    expect(() => selectAndroidDevice([])).toThrowError(DeviceError);
    try {
      selectAndroidDevice([]);
    } catch (err) {
      expect(err).toMatchObject({ kind: "unreachable", code: "device_unreachable" });
    }
    try {
      selectAndroidDevice([], "SER1");
    } catch (err) {
      expect(err).toMatchObject({ kind: "unreachable", code: "device_unreachable" });
    }

    expect(selectAndroidDevice(["SER1"])).toBe("SER1");
    expect(selectAndroidDevice(["SER1"], "   ")).toBe("SER1");
    expect(selectAndroidDevice(["SER1", "SER2"], "  SER2  ")).toBe("SER2");

    try {
      selectAndroidDevice(["SER1", "SER2"], "SER9");
      expect.unreachable("should have thrown for unknown serial");
    } catch (err) {
      expect(err).toMatchObject({
        kind: "failure",
        code: "invalid_argument",
        message: expect.stringContaining('"SER9"'),
      });
      expect((err as Error).message).toContain("SER1, SER2");
    }

    try {
      selectAndroidDevice(["SER1", "SER2"], null, "Pass --device <serial>");
      expect.unreachable("should have thrown for multiple unspecified devices");
    } catch (err) {
      expect(err).toMatchObject({
        kind: "failure",
        code: "invalid_argument",
        message: expect.stringContaining("Pass --device <serial>: SER1, SER2."),
      });
    }

    // 2. AndroidProvider.listDevices throws on non-zero adb exit -> prepare() surfaces unreachable with stderr
    const provider = new AndroidProvider("adb");
    const adbCmdSpy = vi.spyOn(
      provider as unknown as {
        adbCmd: (args: string[]) => Promise<{ success: boolean; stdout: string; stderr: string }>;
      },
      "adbCmd",
    );

    adbCmdSpy.mockResolvedValueOnce({
      success: false,
      stdout: "",
      stderr: "adb server version mismatch\n",
    });
    await expect(provider.prepare()).rejects.toMatchObject({
      kind: "unreachable",
      code: "device_unreachable",
      message: "adb server version mismatch",
    });

    adbCmdSpy.mockResolvedValueOnce({ success: false, stdout: "", stderr: "   " });
    await expect(provider.prepare()).rejects.toMatchObject({
      kind: "unreachable",
      code: "device_unreachable",
      message: "adb devices failed",
    });

    // 3. prepare() discovery errors when adb devices succeeds
    adbCmdSpy.mockResolvedValueOnce({
      success: true,
      stdout: "List of devices attached\n\n",
      stderr: "",
    });
    await expect(provider.prepare("SER1")).rejects.toMatchObject({
      kind: "unreachable",
      code: "device_unreachable",
    });

    adbCmdSpy.mockResolvedValueOnce({
      success: true,
      stdout: "List of devices attached\nSER1\tdevice\nSER2\tdevice\n",
      stderr: "",
    });
    await expect(provider.prepare()).rejects.toMatchObject({
      kind: "failure",
      code: "invalid_argument",
      message: expect.stringContaining("Specify `device` (serial): SER1, SER2."),
    });

    adbCmdSpy.mockResolvedValueOnce({
      success: true,
      stdout: "List of devices attached\nSER1\tdevice\n",
      stderr: "",
    });
    await expect(provider.prepare("SER-UNKNOWN")).rejects.toMatchObject({
      kind: "failure",
      code: "invalid_argument",
      message: expect.stringContaining('"SER-UNKNOWN"'),
    });

    // 4. setupAndroidHelper shares selectAndroidDevice SSOT
    await expect(
      setupAndroidHelper(
        { log: () => {} },
        {
          resolveAdb: () => "adb",
          execFile: async () => ({
            success: true,
            stdout: "List of devices attached\n",
            stderr: "",
          }),
        },
      ),
    ).rejects.toMatchObject({
      kind: "unreachable",
      code: "device_unreachable",
    });

    await expect(
      setupAndroidHelper(
        { log: () => {} },
        {
          resolveAdb: () => "adb",
          execFile: async () => ({
            success: true,
            stdout: "List of devices attached\nSER1\tdevice\nSER2\tdevice\n",
            stderr: "",
          }),
        },
      ),
    ).rejects.toMatchObject({
      kind: "failure",
      code: "invalid_argument",
      message: expect.stringContaining("Pass --device <serial>: SER1, SER2."),
    });
  });

  it("setupIosDeviceHelper missing unsigned IPA error points to runHelperSetup ipaPath without stale --ipa CLI flag", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-setup-noipa-"));
    try {
      const device: PhysicalIosDevice = {
        identifier: "CORE-1",
        udid: "00008130-0011223344556677",
        name: "Test iPhone",
        osVersion: "26.0",
        osMajorVersion: 26,
        tunnelState: "connected",
        pairingState: "paired",
        developerModeStatus: "enabled",
      };
      const devicectl = {
        listDevices: vi.fn(async () => [device]),
        getLockState: vi.fn(async () => ({ passcodeRequired: false, unlockedSinceBoot: true })),
      } as unknown as DevicectlClient;

      const err = await setupIosDeviceHelper(
        { log: () => {} },
        {
          cwd: () => tmp,
          homeDir: () => path.join(tmp, "home"),
          env: () => ({}),
          devicectl,
          stat: async () => {
            throw new Error("ENOENT");
          },
          readDir: async () => [],
        },
      ).catch((e: unknown) => e);

      expect(err).toMatchObject({
        kind: "failure",
        code: "unsigned_ipa_missing",
        message: expect.stringContaining("Pass ipaPath to runHelperSetup, set TEA_IOS_HELPER_IPA"),
      });
      expect((err as Error).message).not.toContain("--ipa");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("AndroidProvider uses /ping.now_epoch_ms before adb date fallback and batches helper /key count > 1", async () => {
    const provider = new AndroidProvider("adb");
    const conn: AndroidConnection = { serial: "SER-EPOCH", token: "TOK", port: 41899, sdkInt: 34 };
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const adbSpy = vi.spyOn(
      provider as unknown as { adbShellWithTimeout: (s: string, c: string, t: number) => Promise<string> },
      "adbShellWithTimeout",
    );

    try {
      // 1. deviceEpochMs reads /ping.now_epoch_ms without calling adb shell date
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: true, tokenSet: true, sdk_int: 34, now_epoch_ms: 1730000123456 }),
          { status: 200 },
        ),
      );
      expect(await provider.deviceEpochMs(conn)).toBe(1730000123456);
      expect(adbSpy).not.toHaveBeenCalled();

      // 2. Falls back to adb shell date when /ping omits now_epoch_ms
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, tokenSet: true, sdk_int: 34 }), { status: 200 }),
      );
      adbSpy.mockResolvedValueOnce("1730000200.456\n");
      expect(await provider.deviceEpochMs(conn)).toBe(1730000200456);
      expect(adbSpy).toHaveBeenCalledWith("SER-EPOCH", "date +%s.%3N", 3);

      // 3. pressKey("back", 3) sends single /key request with { key: "back", count: 3 }
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, detail: "key back x3" }), { status: 200 }),
      );
      const detail = await provider.pressKey(conn, "back", 3);
      expect(detail).toBe("key back x3");
      const lastCall = fetchSpy.mock.calls[fetchSpy.mock.calls.length - 1]!;
      expect(lastCall[0]).toBe("http://127.0.0.1:41899/key");
      expect(JSON.parse(String((lastCall[1] as RequestInit).body))).toEqual({ key: "back", count: 3 });
    } finally {
      fetchSpy.mockRestore();
      adbSpy.mockRestore();
    }
  });
});
