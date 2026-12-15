import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runWithAbortSignal } from "../src/abort.js";
import {
  IosHelperClient,
  IosHelperConnection,
  IosSimDeps,
  IosSimulatorConnection,
  IosSimulatorProvider,
  IosSpawnedProcess,
  IpsDiagnosticsScanner,
  iosCapabilities,
  isTeaHelperAppId,
  parseBootedSimulators,
  parseIpsDiagnosticReport,
  parseJpegDimensions,
  parsePingPayload,
  parseSimctlAppsPlistJson,
  resolveHardwareKeyboardConnected,
  terminateRunner,
} from "../src/device/ios/index.js";
import {
  findReadySimulatorXctestrun,
  resolvePrebuiltSimulatorReleaseDir,
  resolveSimulatorCacheDir,
} from "../src/device/ios/simulator-build.js";
import { getTeaPackageVersion } from "../src/device/ios/release-assets.js";
import { DeviceError, emptyEnvBaseline } from "../src/device/types.js";
import { TeaServer } from "../src/server.js";
import { SessionManager } from "../src/session.js";
import { createDirectToolHandlers } from "./helpers/tea-tools.js";

function buildJpegWithMarkers(opts: {
  sofMarker?: number;
  width: number;
  height: number;
  includeApp0?: boolean;
  includeExifThumbSof?: boolean;
  extraFfPadding?: boolean;
}): Buffer {
  const chunks: Buffer[] = [Buffer.from([0xff, 0xd8])]; // SOI
  if (opts.includeApp0) {
    // APP0 JFIF (length 16)
    chunks.push(
      Buffer.from([
        0xff, 0xe0, 0x00, 0x10,
        0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
      ]),
    );
  }
  if (opts.includeExifThumbSof) {
    // Embedded APP1 segment whose payload happens to contain a tiny 120x80 SOF0 thumbnail
    const exifPayload = Buffer.from([
      0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
      0xff, 0xd8, // thumbnail SOI
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x50, 0x00, 0x78, 0x01, 0x01, 0x11, 0x00,
      0xff, 0xd9, // thumbnail EOI
    ]);
    const app1Len = Buffer.alloc(2);
    app1Len.writeUInt16BE(exifPayload.length + 2, 0);
    chunks.push(Buffer.from([0xff, 0xe1]), app1Len, exifPayload);
  }
  if (opts.extraFfPadding) {
    chunks.push(Buffer.from([0xff, 0xff]));
  }
  const sofMarker = opts.sofMarker ?? 0xc0;
  const sof = Buffer.alloc(13);
  sof[0] = 0xff;
  sof[1] = sofMarker;
  sof.writeUInt16BE(11, 2); // segment length (1 component)
  sof[4] = 8; // precision
  sof.writeUInt16BE(opts.height, 5);
  sof.writeUInt16BE(opts.width, 7);
  sof[9] = 1;
  sof[10] = 1;
  sof[11] = 0x11;
  sof[12] = 0;
  chunks.push(sof);
  chunks.push(Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00])); // SOS
  chunks.push(Buffer.from([0xff, 0xd9])); // EOI
  return Buffer.concat(chunks);
}

function makeIpsCrashFixture(opts: {
  bundleId: string;
  pid: number;
  captureTime: string;
  udid?: string;
  platform?: number;
  osVersion?: string;
  watchdog?: boolean;
  numericWatchdogCode?: boolean;
}): string {
  const header = {
    app_name: "DemoApp",
    timestamp: opts.captureTime,
    app_version: "1.0",
    build_version: "1",
    platform: opts.platform ?? 7,
    bundleID: opts.bundleId,
    bug_type: "309",
    os_version: opts.osVersion ?? "iPhone OS 18.2 (22C150)",
    name: "DemoApp",
    incident_id: "11111111-2222-3333-4444-555555555555",
  };

  const payload: Record<string, unknown> = {
    version: 2,
    pid: opts.pid,
    procName: "DemoApp",
    procPath: opts.udid
      ? `/Users/dev/Library/Developer/CoreSimulator/Devices/${opts.udid}/data/Containers/Bundle/Application/APP/DemoApp.app/DemoApp`
      : "/Applications/DemoApp.app/DemoApp",
    bundleInfo: {
      CFBundleIdentifier: opts.bundleId,
      CFBundleShortVersionString: "1.0",
    },
    captureTime: opts.captureTime,
    bug_type: "309",
    faultingThread: 0,
    usedImages: [
      { name: "libsystem_kernel.dylib", base: 4300000000 },
      { name: "DemoApp", base: 4301000000 },
    ],
    threads: [
      {
        triggered: true,
        queue: "com.apple.main-thread",
        frames: [
          { imageIndex: 0, symbol: "mach_msg2_trap", symbolLocation: 8, imageOffset: 16 },
          { imageIndex: 1, symbol: "-[AppDelegate triggerFault]", symbolLocation: 44, imageOffset: 256 },
        ],
      },
    ],
  };

  if (opts.watchdog) {
    payload.exception = {
      type: "EXC_CRASH",
      signal: "SIGKILL",
      codes: "0x0000000000000000, 0x0000000000000000",
    };
    payload.termination = {
      namespace: "FRONTBOARD",
      code: opts.numericWatchdogCode ? 2343432205 : "0x8badf00d",
      indicator: "scene-update failed to complete in time",
      reasons: ["<RBSTerminateContext| domain:10 code:0x8BADF00D explanation:scene-update timed out>"],
    };
  } else {
    payload.exception = {
      type: "EXC_CRASH",
      signal: "SIGABRT",
      codes: "0x0000000000000000, 0x0000000000000000",
    };
    payload.termination = {
      namespace: "SIGNAL",
      code: 6,
      indicator: "Abort trap: 6",
    };
    payload.asi = {
      "libsystem_c.dylib": ["abort() called"],
    };
    payload.lastExceptionBacktrace = [
      { imageIndex: 1, symbol: "+[NSException raise:format:]", symbolLocation: 120, imageOffset: 64 },
    ];
  }

  return `${JSON.stringify(header)}\n${JSON.stringify(payload, null, 2)}\n`;
}

function createFakeRunnerProcess(): IosSpawnedProcess & {
  killSignals: string[];
  emitExit: (code: number | null) => void;
} {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const proc: IosSpawnedProcess & {
    killSignals: string[];
    emitExit: (code: number | null) => void;
  } = {
    pid: 4242,
    killed: false,
    exitCode: null,
    killSignals: [],
    kill(signal = "SIGTERM") {
      this.killSignals.push(String(signal));
      this.killed = true;
      this.exitCode = 0;
      return true;
    },
    on(event, listener) {
      const arr = listeners.get(event) ?? [];
      arr.push(listener);
      listeners.set(event, arr);
      return this;
    },
    once(event, listener) {
      return this.on!(event, listener);
    },
    removeListener(event, listener) {
      const arr = listeners.get(event) ?? [];
      listeners.set(
        event,
        arr.filter((fn) => fn !== listener),
      );
      return this;
    },
    emitExit(code) {
      this.exitCode = code;
      for (const fn of listeners.get("exit") ?? []) {
        fn(code, null);
      }
    },
  };
  return proc;
}

function createMockSimHarness(opts?: {
  bootedJson?: string;
  cachedXctestrun?: boolean;
  runnerInstalled?: boolean;
  pingSequence?: Array<Record<string, unknown> | Error>;
  appsPlistJson?: string;
  jpegBytes?: Buffer;
  ipsFiles?: Record<string, { content: string; mtimeMs: number }>;
  helperSwipeWarning?: string;
}) {
  const execCalls: Array<{
    file: string;
    args: string[];
    input?: string | Buffer;
  }> = [];
  const spawnCalls: Array<{
    command: string;
    args: string[];
    env?: NodeJS.ProcessEnv;
  }> = [];
  const fetchCalls: Array<{
    url: string;
    method: string;
    headers: Record<string, string>;
    body?: unknown;
  }> = [];

  const runnerProcess = createFakeRunnerProcess();
  let pingIdx = 0;
  const pingSequence = opts?.pingSequence ?? [
    {
      ok: true,
      service: "tea-helper",
      width_pt: 393,
      height_pt: 852,
      scale: 3,
      rotation: 0,
    },
  ];
  let cachedXctestrun = opts?.cachedXctestrun ?? true;
  const ipsFiles = opts?.ipsFiles ?? {};
  const home = "/Users/testuser";
  const cacheProductsDir = path.join(
    home,
    ".TEA",
    "ios-helper",
    "0.1.0-arm64-26.0-17A324-e3b0c44298fc",
    "Build",
    "Products",
  );
  const diagDir = path.join(home, "Library", "Logs", "DiagnosticReports");

  const defaultBooted = JSON.stringify({
    devices: {
      "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [
        {
          udid: "SIM-UDID-1",
          name: "iPhone 16 Pro",
          state: "Booted",
          isAvailable: true,
        },
      ],
    },
  });

  const defaultAppsJson = JSON.stringify({
    "com.apple.Preferences": {
      ApplicationType: "System",
      CFBundleDisplayName: "Settings",
      CFBundleIdentifier: "com.apple.Preferences",
      CFBundleName: "Preferences",
    },
    "com.example.Demo": {
      ApplicationType: "User",
      CFBundleDisplayName: "Demo App",
      CFBundleIdentifier: "com.example.Demo",
      CFBundleName: "Demo",
    },
  });

  const defaultJpeg = buildJpegWithMarkers({ width: 1179, height: 2556, includeApp0: true });

  const statePayload = {
    ok: true,
    now_epoch_ms: 1_765_000_000_000,
    keyboard_visible: false,
    active_app: "com.example.Demo",
    events: [] as Array<Record<string, unknown>>,
  };

  const deps: IosSimDeps = {
    homeDir: () => home,
    arch: () => "arm64",
    env: () => ({}),
    helperRootDir: () => "/repo/apps/ios-helper",
    sleep: async () => {},
    nowMs: () => 1_765_000_000_123,
    allocatePort: async () => 19123,
    stat: async (p) => {
      if (p.endsWith("build-simulator.sh")) {
        return { isFile: () => true, isDirectory: () => false, mtimeMs: 1000 };
      }
      const base = path.basename(p);
      if (p.startsWith(diagDir) && ipsFiles[base]) {
        return { isFile: () => true, isDirectory: () => false, mtimeMs: ipsFiles[base]!.mtimeMs };
      }
      const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    },
    readDir: async (dirPath) => {
      if (dirPath === cacheProductsDir) {
        return cachedXctestrun ? ["TeaHelperUITests_iphonesimulator26.0-arm64.xctestrun"] : [];
      }
      if (dirPath === diagDir) {
        return Object.keys(ipsFiles);
      }
      const err = new Error(`ENOENT: ${dirPath}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    },
    readFile: async (filePath) => {
      if (filePath.endsWith("Host/Info.plist")) {
        return `<?xml version="1.0"?><plist><dict><key>CFBundleShortVersionString</key><string>0.1.0</string></dict></plist>`;
      }
      const base = path.basename(filePath);
      if (filePath.startsWith(diagDir) && ipsFiles[base]) {
        return ipsFiles[base]!.content;
      }
      const err = new Error(`ENOENT: ${filePath}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    },
    execFile: async (file, args, execOpts) => {
      execCalls.push({ file, args: [...args], input: execOpts?.input });
      if (file === "xcodebuild" && args[0] === "-version") {
        return { success: true, stdout: "Xcode 26.0\nBuild version 17A324\n", stderr: "" };
      }
      if (file === "bash" && args[0]?.endsWith("build-simulator.sh")) {
        cachedXctestrun = true;
        return { success: true, stdout: "Built iOS helper bundle\n", stderr: "" };
      }
      if (file === "xcrun" && args[0] === "simctl" && args[1] === "list") {
        return { success: true, stdout: opts?.bootedJson ?? defaultBooted, stderr: "" };
      }
      if (file === "xcrun" && args[0] === "simctl" && args[1] === "listapps") {
        return { success: true, stdout: "{\n  \"com.example.Demo\" = { ApplicationType = User; };\n}\n", stderr: "" };
      }
      if (file === "plutil" && args[0] === "-convert" && args[1] === "json") {
        return { success: true, stdout: opts?.appsPlistJson ?? defaultAppsJson, stderr: "" };
      }
      if (file === "xcrun" && args[0] === "simctl" && args[1] === "get_app_container") {
        if (opts?.runnerInstalled === false) {
          return { success: false, stdout: "", stderr: "No such file or directory" };
        }
        return {
          success: true,
          stdout: "/Users/test/Library/Developer/CoreSimulator/Devices/SIM-UDID-1/data/Containers/Bundle/Application/Runner.app\n",
          stderr: "",
        };
      }
      if (file === "xcrun" && args[0] === "simctl") {
        return { success: true, stdout: "", stderr: "" };
      }
      return { success: false, stdout: "", stderr: `unexpected command: ${file} ${args.join(" ")}` };
    },
    spawn: (command, args, spawnOpts) => {
      spawnCalls.push({ command, args: [...args], env: spawnOpts?.env });
      return runnerProcess;
    },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const parsedBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      fetchCalls.push({ url, method, headers, body: parsedBody });

      const pathname = new URL(url).pathname;
      if (pathname === "/ping") {
        const next = pingSequence[Math.min(pingIdx, pingSequence.length - 1)]!;
        pingIdx += 1;
        if (next instanceof Error) {
          throw next;
        }
        return new Response(JSON.stringify(next), { status: 200 });
      }
      if (pathname === "/screenshot") {
        const bytes = opts?.jpegBytes ?? defaultJpeg;
        const dims = parseJpegDimensions(bytes);
        return new Response(new Uint8Array(bytes), {
          status: 200,
          headers: {
            "Content-Type": "image/jpeg",
            ...(dims
              ? {
                  "X-Tea-Width": String(dims.width),
                  "X-Tea-Height": String(dims.height),
                  "X-Tea-Format": "jpeg",
                }
              : {}),
          },
        });
      }
      if (pathname === "/tree") {
        return new Response(
          '[1179x2556 rotation=0]\n[window type=app layer=1 bounds=[0,0][1179,2556] focused]\n- Application app-id="com.example.Demo" [0,0][1179,2556]\n  - TextField id="email_field" text="alice@example.com" hint="Email" focused [60,300][1119,420]\n  - Switch id="opt_in" value="1" checked [60,460][200,540]\n  - Button label="Continue" [60,600][1119,720]',
          { status: 200 },
        );
      }
      if (pathname === "/find_elements") {
        return new Response(
          '[1179x2556 rotation=0]\n- Button label="Continue" [60,600][1119,720]',
          { status: 200 },
        );
      }
      if (pathname === "/state") {
        return new Response(JSON.stringify(statePayload), { status: 200 });
      }
      if (pathname === "/wait_transient") {
        return new Response(
          JSON.stringify({
            ok: true,
            matched: true,
            timed_out: false,
            kind: "notification",
            text: "Hello from push",
            elapsed_ms: 85,
          }),
          { status: 200 },
        );
      }
      if (pathname === "/swipe") {
        const body = (parsedBody ?? {}) as { x1: number; y1: number; x2: number; y2: number };
        const resp: Record<string, unknown> = {
          ok: true,
          detail: `swipe ${body.x1},${body.y1} -> ${body.x2},${body.y2}`,
        };
        if (opts?.helperSwipeWarning) {
          resp.warning = opts.helperSwipeWarning;
        }
        return new Response(JSON.stringify(resp), { status: 200 });
      }
      if (pathname === "/landing") {
        return new Response(JSON.stringify({ ok: true, detail: "landed" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, detail: `handled ${pathname}` }), { status: 200 });
    }) as typeof globalThis.fetch,
  };

  return {
    deps,
    execCalls,
    spawnCalls,
    fetchCalls,
    runnerProcess,
    statePayload,
    ipsFiles,
    cacheProductsDir,
  };
}

describe("IosSimulatorProvider helpers and provider", () => {
  it("parseBootedSimulators handles 0, 1, and multiple booted simulators across runtimes", () => {
    expect(parseBootedSimulators(JSON.stringify({ devices: {} }))).toEqual([]);
    expect(
      parseBootedSimulators(
        JSON.stringify({
          devices: {
            "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [
              { udid: "U1", name: "iPhone 16", state: "Shutdown", isAvailable: true },
              { udid: "U2", name: "iPhone 15", state: "Booted", isAvailable: false },
            ],
          },
        }),
      ),
    ).toEqual([]);

    expect(
      parseBootedSimulators(
        JSON.stringify({
          devices: {
            "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [
              { udid: "U1", name: "iPhone 16", state: "Booted", isAvailable: true },
              { udid: "U2", name: "iPhone 16 Pro", state: "Shutdown", isAvailable: true },
            ],
            "com.apple.CoreSimulator.SimRuntime.iOS-17-5": [
              { udid: "U3", name: "iPad Air", state: "Booted", isAvailable: true },
            ],
          },
        }),
      ),
    ).toEqual([
      {
        udid: "U1",
        name: "iPhone 16",
        runtime: "com.apple.CoreSimulator.SimRuntime.iOS-18-2",
        state: "Booted",
        isAvailable: true,
      },
      {
        udid: "U3",
        name: "iPad Air",
        runtime: "com.apple.CoreSimulator.SimRuntime.iOS-17-5",
        state: "Booted",
        isAvailable: true,
      },
    ]);

    expect(() => parseBootedSimulators("not-json")).toThrow(DeviceError);
  });

  it("prepare enforces 0/1/2+/explicit UDID rules, never auto-boots, builds cache on miss, and polls /ping", async () => {
    // 0 booted -> unreachable, never executes simctl boot
    const emptyHarness = createMockSimHarness({
      bootedJson: JSON.stringify({ devices: {} }),
    });
    const emptyProvider = new IosSimulatorProvider(emptyHarness.deps);
    await expect(emptyProvider.prepare()).rejects.toMatchObject({
      kind: "unreachable",
    });
    expect(
      emptyHarness.execCalls.some((c) => c.args.includes("boot")),
    ).toBe(false);

    // 2+ booted without device -> invalid_argument listing candidate UDIDs & names
    const twoBootedJson = JSON.stringify({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-18-2": [
          { udid: "UDID-AAA", name: "iPhone 16", state: "Booted", isAvailable: true },
          { udid: "UDID-BBB", name: "iPhone 16 Pro", state: "Booted", isAvailable: true },
        ],
      },
    });
    const multiHarness = createMockSimHarness({ bootedJson: twoBootedJson });
    const multiProvider = new IosSimulatorProvider(multiHarness.deps);
    await expect(multiProvider.prepare()).rejects.toThrow(/UDID-AAA[\s\S]*UDID-BBB/);
    await expect(multiProvider.prepare("MISSING-UDID")).rejects.toThrow(
      /UDID-AAA[\s\S]*UDID-BBB/,
    );

    // Explicit UDID selects exact simulator; cache miss -> helper_setup_required (never compiles inside preflight)
    const missHarness = createMockSimHarness({
      bootedJson: twoBootedJson,
      cachedXctestrun: false,
    });
    const missProvider = new IosSimulatorProvider(missHarness.deps);
    await expect(missProvider.prepare("UDID-BBB")).rejects.toMatchObject({
      code: "helper_setup_required",
      message: expect.stringMatching(/setup-helper\.mjs --platform ios-simulator --device UDID-BBB/),
    });
    expect(missHarness.execCalls.some((c) => c.file === "bash" && c.args[0]?.endsWith("build-simulator.sh"))).toBe(false);

    // Cached build present but runner not installed on target simulator -> helper_setup_required
    const uninstalledHarness = createMockSimHarness({
      bootedJson: twoBootedJson,
      cachedXctestrun: true,
      runnerInstalled: false,
    });
    const uninstalledProvider = new IosSimulatorProvider(uninstalledHarness.deps);
    await expect(uninstalledProvider.prepare("UDID-BBB")).rejects.toMatchObject({
      code: "helper_setup_required",
      message: expect.stringMatching(/not installed[\s\S]*setup-helper\.mjs --platform ios-simulator --device UDID-BBB/),
    });

    // Cached build + installed runner -> cleans stale runner, spawns xcodebuild test-without-building without token, and waits for /ping
    const readyHarness = createMockSimHarness({
      bootedJson: twoBootedJson,
      cachedXctestrun: true,
      pingSequence: [
        new Error("ECONNREFUSED"),
        { ok: false, service: "tea-helper" },
        { ok: true, service: "tea-helper", width_pt: 393, height_pt: 852, scale: 3, rotation: 0 },
      ],
    });
    const readyProvider = new IosSimulatorProvider(readyHarness.deps);
    const prep = await readyProvider.prepare("UDID-BBB");
    expect(prep.connection.serial).toBe("UDID-BBB");
    expect(prep.connection.token).toBeUndefined();
    const conn = prep.connection as IosSimulatorConnection;
    expect(conn.port).toBe(19123);
    expect(conn.scale).toBe(3);
    expect(conn.widthPx).toBe(1179);
    expect(conn.heightPx).toBe(2556);
    expect("safeArea" in conn).toBe(false);
    expect(readyHarness.execCalls.some((c) => c.file === "bash" && c.args[0]?.endsWith("build-simulator.sh"))).toBe(false);
    expect(
      readyHarness.execCalls.some(
        (c) =>
          c.file === "xcrun" &&
          c.args[0] === "simctl" &&
          c.args[1] === "terminate" &&
          c.args[2] === "UDID-BBB" &&
          c.args[3] === "dev.tea.helper.uitests.xctrunner",
      ),
    ).toBe(true);
    expect(readyHarness.spawnCalls).toHaveLength(1);
    expect(readyHarness.spawnCalls[0]!.command).toBe("xcodebuild");
    expect(readyHarness.spawnCalls[0]!.args).toContain("test-without-building");
    expect(readyHarness.spawnCalls[0]!.args).toContain("platform=iOS Simulator,id=UDID-BBB");
    expect(readyHarness.spawnCalls[0]!.args).toContain(
      "-only-testing:TeaHelperUITests/TeaHelperUITests/testRunner",
    );
    expect(readyHarness.spawnCalls[0]!.env?.TEST_RUNNER_TEA_HELPER_PORT).toBe("19123");
    expect(readyHarness.spawnCalls[0]!.env?.TEST_RUNNER_TEA_HELPER_TOKEN).toBeUndefined();

    await readyProvider.dispose(conn);
    expect(readyHarness.fetchCalls.some((f) => f.url.endsWith("/landing"))).toBe(true);
    expect(readyHarness.fetchCalls.every((f) => !("X-Tea-Token" in f.headers))).toBe(true);
    expect(readyHarness.runnerProcess.killSignals).toContain("SIGTERM");
  });

  it("apps() excludes System apps by default, omits entries, and falls back display names", async () => {
    const appsJson = JSON.stringify({
      "com.apple.mobilesafari": {
        ApplicationType: "System",
        CFBundleDisplayName: "Safari",
        CFBundleIdentifier: "com.apple.mobilesafari",
      },
      "com.example.Alpha": {
        ApplicationType: "User",
        CFBundleDisplayName: "Alpha App",
        CFBundleName: "AlphaShort",
        CFBundleIdentifier: "com.example.Alpha",
      },
      "com.example.Beta": {
        ApplicationType: "User",
        CFBundleName: "BetaName",
      },
      "com.example.Gamma": {
        ApplicationType: "User",
      },
    });
    expect(parseSimctlAppsPlistJson(appsJson, false)).toEqual([
      { appId: "com.example.Alpha", name: "Alpha App" },
      { appId: "com.example.Beta", name: "BetaName" },
      { appId: "com.example.Gamma", name: null },
    ]);
    const withSystem = parseSimctlAppsPlistJson(appsJson, true);
    expect(withSystem.map((a) => a.appId)).toEqual([
      "com.apple.mobilesafari",
      "com.example.Alpha",
      "com.example.Beta",
      "com.example.Gamma",
    ]);
    for (const app of withSystem) {
      expect("entries" in app).toBe(false);
    }

    const harness = createMockSimHarness({ appsPlistJson: appsJson });
    const provider = new IosSimulatorProvider(harness.deps);
    const { connection } = await provider.prepare();
    const list = await provider.apps(connection, false);
    expect(list).toHaveLength(3);
    expect(harness.execCalls.some((c) => c.file === "xcrun" && c.args.join(" ") === "simctl listapps SIM-UDID-1")).toBe(true);
    expect(harness.execCalls.some((c) => c.file === "plutil" && c.args.join(" ") === "-convert json -o - -")).toBe(true);
  });

  it("launch(), stop(), and openUrl() invoke simctl and reject invalid entry or URI", async () => {
    const harness = createMockSimHarness();
    const provider = new IosSimulatorProvider(harness.deps);
    const { connection } = await provider.prepare();

    await expect(provider.launch(connection, "com.example.Demo", ".Main")).rejects.toMatchObject({
      code: "invalid_argument",
    });
    expect(await provider.launch(connection, "com.example.Demo")).toBe("com.example.Demo");
    expect(
      harness.execCalls.some((c) => c.args.join(" ") === "simctl launch SIM-UDID-1 com.example.Demo"),
    ).toBe(true);

    await provider.stop(connection, "com.example.Demo");
    expect(
      harness.execCalls.some((c) => c.args.join(" ") === "simctl terminate SIM-UDID-1 com.example.Demo"),
    ).toBe(true);

    expect(await provider.openUrl(connection, "  myapp://item/42?a=1  ")).toBe("myapp://item/42?a=1");
    expect(
      harness.execCalls.some(
        (c) => c.args.join(" ") === "simctl openurl SIM-UDID-1 myapp://item/42?a=1",
      ),
    ).toBe(true);
    for (const bad of ["", "   ", "example.com/no-scheme", "https://bad url", "https://a\nb"]) {
      await expect(provider.openUrl(connection, bad)).rejects.toThrow(DeviceError);
    }
  });

  it("parseJpegDimensions & shot() parse SOF0/SOF2 physical dimensions while skipping EXIF APP1 thumbnails", async () => {
    const sof0WithExif = buildJpegWithMarkers({
      sofMarker: 0xc0,
      width: 1179,
      height: 2556,
      includeApp0: true,
      includeExifThumbSof: true,
      extraFfPadding: true,
    });
    expect(parseJpegDimensions(sof0WithExif)).toEqual({ width: 1179, height: 2556 });

    const sof2Progressive = buildJpegWithMarkers({
      sofMarker: 0xc2,
      width: 1290,
      height: 2796,
      includeApp0: true,
    });
    expect(parseJpegDimensions(sof2Progressive)).toEqual({ width: 1290, height: 2796 });

    expect(parseJpegDimensions(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBeNull();
    expect(parseJpegDimensions(Buffer.from([0xff, 0xd8]))).toBeNull();

    const harness = createMockSimHarness({ jpegBytes: sof2Progressive });
    const provider = new IosSimulatorProvider(harness.deps);
    const { connection } = await provider.prepare();
    const frame = await provider.shot(connection);
    expect(frame.meta).toEqual({ width: 1290, height: 2796, format: "jpeg" });
    expect(frame.bytes.equals(sof2Progressive)).toBe(true);
    expect(
      harness.fetchCalls.some((f) => f.url.includes("/screenshot?quality=80")),
    ).toBe(true);
    expect(
      harness.execCalls.some(
        (c) => c.args.includes("screenshot"),
      ),
    ).toBe(false);
  });

  it("setClipboard() pipes UTF-8 text to simctl pbcopy without dispatching /key", async () => {
    const harness = createMockSimHarness();
    const provider = new IosSimulatorProvider(harness.deps);
    const { connection } = await provider.prepare();

    const text = "中文输入测试 🚀";
    const res = await provider.setClipboard(connection, text);
    expect(res).toContain("clipboard set");

    const pbCall = harness.execCalls.find((c) => c.args[1] === "pbcopy");
    expect(pbCall?.args).toEqual(["simctl", "pbcopy", "SIM-UDID-1"]);
    expect(pbCall?.input).toBe(text);

    const keyCall = harness.fetchCalls.find((f) => f.url.endsWith("/key"));
    expect(keyCall).toBeUndefined();
  });

  it("pressKey() forwards home/enter/backspace and rejects paste/back/recents/notifications with unsupported_key", async () => {
    const harness = createMockSimHarness();
    const provider = new IosSimulatorProvider(harness.deps);
    const { connection } = await provider.prepare();

    await provider.pressKey(connection, "home");
    await provider.pressKey(connection, "enter", 2);
    await provider.pressKey(connection, "backspace", 5);
    const keyBodies = harness.fetchCalls
      .filter((f) => f.url.endsWith("/key"))
      .map((f) => f.body);
    expect(keyBodies).toEqual([
      { key: "home", count: 1 },
      { key: "enter", count: 2 },
      { key: "backspace", count: 5 },
    ]);

    for (const unsupported of ["paste", "back", "recents", "notifications"] as const) {
      await expect(provider.pressKey(connection, unsupported)).rejects.toMatchObject({
        code: "unsupported_key",
      });
    }
  });

  it("perform('swipe') forwards raw coordinates unmodified to Swift Helper and surfaces helper warning verbatim", async () => {
    // Without helper warning -> raw coordinates sent, no warning synthesized on host
    const harness = createMockSimHarness();
    const provider = new IosSimulatorProvider(harness.deps);
    const { connection } = await provider.prepare();

    const inBounds = JSON.parse(
      await provider.perform(connection, "swipe", { x1: 500, y1: 2000, x2: 500, y2: 800, duration: 400 }),
    ) as Record<string, unknown>;
    expect(inBounds.warning).toBeUndefined();
    expect(harness.fetchCalls.filter((f) => f.url.endsWith("/swipe")).at(-1)?.body).toEqual({
      x1: 500,
      y1: 2000,
      x2: 500,
      y2: 800,
      duration: 400,
    });

    // Edge coordinates are forwarded raw without host-side clamping
    const edgeRes = JSON.parse(
      await provider.perform(connection, "swipe", { x1: 500, y1: 10, x2: 500, y2: 2520, duration: 400 }),
    ) as Record<string, unknown>;
    expect(harness.fetchCalls.filter((f) => f.url.endsWith("/swipe")).at(-1)?.body).toEqual({
      x1: 500,
      y1: 10,
      x2: 500,
      y2: 2520,
      duration: 400,
    });
    expect(edgeRes.warning).toBeUndefined();

    // Helper-generated warning is returned verbatim without duplication or mutation
    const helperWarning = "Helper gesture notice: synthetic warning on swipe.";
    const warnHarness = createMockSimHarness({
      helperSwipeWarning: helperWarning,
    });
    const warnProvider = new IosSimulatorProvider(warnHarness.deps);
    const { connection: warnConn } = await warnProvider.prepare();
    const warnRes = JSON.parse(
      await warnProvider.perform(warnConn, "swipe", { x1: 500, y1: 10, x2: 500, y2: 2520, duration: 400 }),
    ) as Record<string, unknown>;
    expect(warnHarness.fetchCalls.filter((f) => f.url.endsWith("/swipe")).at(-1)?.body).toEqual({
      x1: 500,
      y1: 10,
      x2: 500,
      y2: 2520,
      duration: 400,
    });
    expect(warnRes.warning).toBe(helperWarning);
  });

  it("parseIpsDiagnosticReport, pollCrashes, and pollSystemEvents separate normal crashes from 0x8badf00d watchdogs without double-reporting", async () => {
    const crashTs = "2026-12-06 10:00:00.250 +0000";
    const wdTs = "2026-12-06 10:01:00.500 +0000";
    const oldTs = "2026-12-06 09:50:00.000 +0000";
    const crashEpoch = Date.parse("2026-12-06T10:00:00.250Z");
    const wdEpoch = Date.parse("2026-12-06T10:01:00.500Z");

    const crashIps = makeIpsCrashFixture({
      bundleId: "com.example.Demo",
      pid: 701,
      captureTime: crashTs,
      udid: "SIM-UDID-1",
      watchdog: false,
    });
    const wdIpsNumeric = makeIpsCrashFixture({
      bundleId: "com.example.Demo",
      pid: 702,
      captureTime: wdTs,
      udid: "SIM-UDID-1",
      watchdog: true,
      numericWatchdogCode: true,
    });
    const otherSimIps = makeIpsCrashFixture({
      bundleId: "com.example.Demo",
      pid: 703,
      captureTime: wdTs,
      udid: "OTHER-UDID-999",
      watchdog: false,
    });
    const macHostIps = makeIpsCrashFixture({
      bundleId: "com.apple.Finder",
      pid: 704,
      captureTime: wdTs,
      platform: 1,
      osVersion: "macOS 15.2",
      watchdog: false,
    });
    const untrackedWdIps = makeIpsCrashFixture({
      bundleId: "com.other.Unrelated",
      pid: 705,
      captureTime: wdTs,
      udid: "SIM-UDID-1",
      watchdog: true,
    });
    const helperWdIps = makeIpsCrashFixture({
      bundleId: "dev.tea.helper.uitests.xctrunner",
      pid: 706,
      captureTime: wdTs,
      udid: "SIM-UDID-1",
      watchdog: true,
    });
    const helperCrashIps = makeIpsCrashFixture({
      bundleId: "dev.tea.helper.host",
      pid: 707,
      captureTime: crashTs,
      udid: "SIM-UDID-1",
      watchdog: false,
    });
    const staleCrashIps = makeIpsCrashFixture({
      bundleId: "com.example.Demo",
      pid: 700,
      captureTime: oldTs,
      udid: "SIM-UDID-1",
      watchdog: false,
    });

    const parsedCrash = parseIpsDiagnosticReport(crashIps);
    expect(parsedCrash?.kind).toBe("crash");
    if (parsedCrash?.kind === "crash") {
      expect(parsedCrash.report.app).toBe("com.example.Demo");
      expect(parsedCrash.report.pid).toBe(701);
      expect(parsedCrash.report.timestampMs).toBe(crashEpoch);
      expect(parsedCrash.report.summary).toContain("EXC_CRASH");
      expect(parsedCrash.report.summary).toContain("SIGABRT");
      expect(parsedCrash.report.stack.length).toBeGreaterThan(0);
    }

    const parsedWd = parseIpsDiagnosticReport(wdIpsNumeric);
    expect(parsedWd?.kind).toBe("watchdog");
    if (parsedWd?.kind === "watchdog") {
      expect(parsedWd.report.terminationCode).toBe("0x8badf00d");
      expect(parsedWd.report.app).toBe("com.example.Demo");
      expect(parsedWd.report.pid).toBe(702);
      expect(parsedWd.report.timestampMs).toBe(wdEpoch);
      expect(parsedWd.report.reason).toContain("scene-update");
    }

    const watermark = Date.parse("2026-12-06T09:59:00.000Z");
    const harness = createMockSimHarness({
      ipsFiles: {
        "DemoApp-stale.ips": { content: staleCrashIps, mtimeMs: watermark - 1000 },
        "DemoApp-crash.ips": { content: crashIps, mtimeMs: crashEpoch },
        "DemoApp-watchdog.ips": { content: wdIpsNumeric, mtimeMs: wdEpoch },
        "DemoApp-other-sim.ips": { content: otherSimIps, mtimeMs: wdEpoch },
        "Finder-mac.ips": { content: macHostIps, mtimeMs: wdEpoch },
        "Unrelated-wd.ips": { content: untrackedWdIps, mtimeMs: wdEpoch },
        "TeaHelper-wd.ips": { content: helperWdIps, mtimeMs: wdEpoch },
        "TeaHelper-crash.ips": { content: helperCrashIps, mtimeMs: crashEpoch },
      },
    });
    const provider = new IosSimulatorProvider(harness.deps);
    const { connection } = await provider.prepare();

    const crashes = await provider.pollCrashes(connection, watermark);
    expect(crashes.reports).toHaveLength(1);
    expect(crashes.reports[0]!.pid).toBe(701);
    expect(crashes.maxEpochMs).toBe(crashEpoch);

    const sysBatch = await provider.pollSystemEvents(
      connection,
      watermark,
      new Set(["com.example.Demo"]),
      "com.example.Demo",
      emptyEnvBaseline(),
    );
    expect(sysBatch.watchdogs).toHaveLength(2);
    expect(
      sysBatch.watchdogs!.map((w) => w.pid).sort((a, b) => (a ?? 0) - (b ?? 0)),
    ).toEqual([702, 705]);
    expect(sysBatch.watchdogs!.every((w) => w.terminationCode === "0x8badf00d")).toBe(true);
    expect(sysBatch.maxEpochMs).toBe(wdEpoch);

    // Subsequent poll at updated watermarks reports nothing
    expect(await provider.pollCrashes(connection, crashEpoch)).toEqual({
      reports: [],
      maxEpochMs: null,
    });
    const nextSys = await provider.pollSystemEvents(
      connection,
      wdEpoch,
      new Set(["com.example.Demo"]),
      "com.example.Demo",
      emptyEnvBaseline(),
    );
    expect(nextSys.watchdogs).toEqual([]);
  });

  it("capabilities, uiSignals, page, tree, 401 auth error, and early runner exit behave cleanly", async () => {
    const harness = createMockSimHarness();
    const provider = new IosSimulatorProvider(harness.deps);
    expect(provider.platform).toBe("ios-simulator");
    expect(provider.capabilities()).toEqual({
      platform: "ios-simulator",
      supportedKeys: ["home", "enter", "backspace"],
      supportsAppEntry: false,
      supportsInputAppend: false,
      supportsElementRef: true,
    });
    expect(iosCapabilities("ios-device")).toEqual({
      platform: "ios-device",
      supportedKeys: ["home", "enter", "backspace"],
      supportsAppEntry: false,
      supportsInputAppend: false,
      supportsElementRef: true,
    });

    const { connection } = await provider.prepare();
    expect(await provider.page(connection)).toBe("com.example.Demo");

    await provider.tree(connection, false);
    await provider.tree(connection, true);
    expect(harness.fetchCalls.some((f) => new URL(f.url).pathname + new URL(f.url).search === "/tree")).toBe(true);
    expect(harness.fetchCalls.some((f) => new URL(f.url).pathname + new URL(f.url).search === "/tree?system=1")).toBe(true);

    harness.statePayload.keyboard_visible = true;
    harness.statePayload.events = [
      { kind: "notification", epoch_ms: 1000, pkg: null, text: "Alert banner" },
      { kind: "keyboard_shown", epoch_ms: 1010, pkg: "com.example.Demo", text: "" },
      { kind: "keyboard_hidden", epoch_ms: 1020, pkg: "com.example.Demo", text: "" },
      { kind: "window_changed", epoch_ms: 1030, pkg: "com.apple.springboard", text: "System Alert" },
      { kind: "app_changed", epoch_ms: 1035, pkg: "com.example.Demo", text: "com.apple.springboard -> com.example.Demo" },
      { kind: "page_changed", epoch_ms: 1040, pkg: "com.example.Demo", text: "com.example.Demo" },
    ];
    const signals = await provider.uiSignals(connection);
    expect(signals.keyboardVisible).toBe(true);
    expect(
      signals.events.some(
        (e) =>
          e.kind === "app_changed" &&
          e.epochMs === 1035 &&
          e.pkg === "com.example.Demo" &&
          e.component === "com.example.Demo" &&
          e.detail === "com.apple.springboard -> com.example.Demo",
      ),
    ).toBe(true);
    expect(signals.nowEpochMs).toBe(1_765_000_000_000);
    expect(signals.events.map((e) => e.kind)).toEqual([
      "notification",
      "keyboard_shown",
      "keyboard_hidden",
      "window_changed",
      "app_changed",
      "page_changed",
    ]);

    // 401 maps to authentication error without retry; uiSignals surfaces errors honestly instead of returning fake empty signals
    const failingDeps: IosSimDeps = {
      ...harness.deps,
      fetch: async () =>
        new Response(
          JSON.stringify({ ok: false, error: { code: "unauthorized", message: "token mismatch" } }),
          { status: 401 },
        ),
    };
    const authProvider = new IosSimulatorProvider(failingDeps);
    await expect(authProvider.perform(connection, "click_screen", { x: 10, y: 10, description: "tap" })).rejects.toMatchObject({
      kind: "authentication",
      code: "authentication_failed",
    });
    await expect(authProvider.uiSignals(connection)).rejects.toMatchObject({
      kind: "authentication",
      code: "authentication_failed",
    });

    // Malformed /state JSON and unexpected waitTransient kind throw explicit command errors
    const malformedDeps: IosSimDeps = {
      ...harness.deps,
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (new URL(url).pathname === "/state") {
          return new Response("not-json", { status: 200 });
        }
        if (new URL(url).pathname === "/wait_transient") {
          return new Response(
            JSON.stringify({ ok: true, matched: true, timed_out: false, kind: "toast", text: "Oops", elapsed_ms: 10 }),
            { status: 200 },
          );
        }
        return harness.deps.fetch(input);
      },
    };
    const malformedProvider = new IosSimulatorProvider(malformedDeps);
    await expect(malformedProvider.uiSignals(connection)).rejects.toMatchObject({
      code: "command_failed",
    });
    await expect(
      malformedProvider.waitTransient(connection, { text: "Oops", match_mode: "contains", timeout_ms: 1000 }),
    ).rejects.toMatchObject({
      code: "command_failed",
    });

    // Early runner exit during /ping stops polling promptly without spinning 60 attempts
    const earlyExitHarness = createMockSimHarness({
      pingSequence: [new Error("ECONNREFUSED")],
    });
    const earlyDeps: IosSimDeps = {
      ...earlyExitHarness.deps,
      spawn: (...args) => {
        const proc = earlyExitHarness.deps.spawn(...args);
        queueMicrotask(() => earlyExitHarness.runnerProcess.emitExit(65));
        return proc;
      },
    };
    const earlyProvider = new IosSimulatorProvider(earlyDeps);
    await expect(earlyProvider.prepare()).rejects.toMatchObject({
      kind: "unreachable",
    });
    expect(earlyExitHarness.fetchCalls.filter((f) => f.url.endsWith("/ping")).length).toBeLessThanOrEqual(2);

    // Timeout when runner never becomes ready terminates the still-running runner process with SIGTERM
    const hangHarness = createMockSimHarness({
      pingSequence: [new Error("ECONNREFUSED")],
    });
    const hangProvider = new IosSimulatorProvider(hangHarness.deps);
    await expect(hangProvider.prepare()).rejects.toMatchObject({
      kind: "unreachable",
    });
    expect(hangHarness.runnerProcess.killSignals).toContain("SIGTERM");
  });

  it("page() buffers drained /state events so subsequent uiSignals() preserves them without loss or duplication", async () => {
    const harness = createMockSimHarness();
    // Simulate destructive XCTestDriver GET /state drain semantics: each GET /state drains and clears helper events.
    let helperEvents: Array<Record<string, unknown>> = [
      { kind: "keyboard_shown", epoch_ms: 1_765_000_000_100, pkg: "com.example.Demo", text: "" },
      { kind: "notification", epoch_ms: 1_765_000_000_200, pkg: null, text: "Saved draft" },
    ];
    let failState = false;
    const drainingDeps: IosSimDeps = {
      ...harness.deps,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (new URL(url).pathname === "/state") {
          if (failState) {
            throw new Error("transient /state failure");
          }
          const drained = helperEvents;
          helperEvents = [];
          return new Response(
            JSON.stringify({
              ok: true,
              now_epoch_ms: 1_765_000_000_500,
              keyboard_visible: true,
              active_app: "com.example.Demo",
              events: drained,
            }),
            { status: 200 },
          );
        }
        return harness.deps.fetch(input, init);
      }) as typeof globalThis.fetch,
    };

    const provider = new IosSimulatorProvider(drainingDeps);
    const { connection } = await provider.prepare();

    // page() drains helper /state (getting keyboard_shown + notification)
    expect(await provider.page(connection)).toBe("com.example.Demo");
    expect(helperEvents).toEqual([]);

    // New event arrives before finalizeRun() calls uiSignals()
    helperEvents.push({
      kind: "keyboard_hidden",
      epoch_ms: 1_765_000_000_300,
      pkg: "com.example.Demo",
      text: "",
    });

    const firstSignals = await provider.uiSignals(connection);
    expect(firstSignals.keyboardVisible).toBe(true);
    expect(firstSignals.nowEpochMs).toBe(1_765_000_000_500);
    expect(firstSignals.events.map((e) => e.kind)).toEqual([
      "keyboard_shown",
      "notification",
      "keyboard_hidden",
    ]);

    // Second uiSignals() must NOT duplicate already-drained buffered events
    const secondSignals = await provider.uiSignals(connection);
    expect(secondSignals.events).toEqual([]);

    // If /state fails inside uiSignals(), the error propagates while previously drained events stay buffered until recovery
    helperEvents.push({
      kind: "notification",
      epoch_ms: 1_765_000_000_600,
      pkg: null,
      text: "Preserved on /state error",
    });
    expect(await provider.page(connection)).toBe("com.example.Demo");
    failState = true;
    await expect(provider.uiSignals(connection)).rejects.toThrow();
    failState = false;
    const recoveredSignals = await provider.uiSignals(connection);
    expect(recoveredSignals.events).toHaveLength(1);
    expect(recoveredSignals.events[0]!.detail).toContain("Preserved on /state error");
    expect((await provider.uiSignals(connection)).events).toEqual([]);
  });

  it("perform('swipe') forwards raw coordinates after rotation without redundant /ping refreshes and preserves helper warning", async () => {
    const landscapeWarning = "Helper gesture notice: landscape swipe warning.";
    const portraitWarning = "Helper gesture notice: portrait swipe warning.";
    const harness = createMockSimHarness();

    let currentTree = "[1179x2556 rotation=0]\n- Button label=\"Go\" [0,0][100,100]";
    let currentJpeg = buildJpegWithMarkers({ width: 1179, height: 2556, includeApp0: true });
    let nextSwipeWarning = landscapeWarning;

    const rotatingDeps: IosSimDeps = {
      ...harness.deps,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const pathname = new URL(url).pathname;
        if (pathname === "/screenshot") {
          const dims = parseJpegDimensions(currentJpeg)!;
          return new Response(new Uint8Array(currentJpeg), {
            status: 200,
            headers: {
              "Content-Type": "image/jpeg",
              "X-Tea-Width": String(dims.width),
              "X-Tea-Height": String(dims.height),
              "X-Tea-Format": "jpeg",
            },
          });
        }
        if (pathname === "/tree") {
          harness.fetchCalls.push({
            url,
            method: init?.method ?? "GET",
            headers: (init?.headers ?? {}) as Record<string, string>,
          });
          return new Response(currentTree, { status: 200 });
        }
        if (pathname === "/swipe") {
          const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
          harness.fetchCalls.push({
            url,
            method: init?.method ?? "POST",
            headers: (init?.headers ?? {}) as Record<string, string>,
            body,
          });
          return new Response(
            JSON.stringify({ ok: true, detail: "swiped", warning: nextSwipeWarning }),
            { status: 200 },
          );
        }
        return harness.deps.fetch(input, init);
      }) as typeof globalThis.fetch,
    };

    const provider = new IosSimulatorProvider(rotatingDeps);
    const { connection } = await provider.prepare();
    expect(connection.widthPx).toBe(1179);
    expect(connection.heightPx).toBe(2556);
    const pingCountAfterPrepare = harness.fetchCalls.filter((f) => f.url.endsWith("/ping")).length;

    // 1. Rotate to landscape observed via shot() -> swipe forwards raw coordinates with zero extra /ping calls
    currentJpeg = buildJpegWithMarkers({ width: 2556, height: 1179, includeApp0: true });
    const frame = await provider.shot(connection);
    expect(frame.meta).toEqual({ width: 2556, height: 1179, format: "jpeg" });

    const landscapeSwipe = JSON.parse(
      await provider.perform(connection, "swipe", {
        x1: 50,
        y1: 600,
        x2: 2500,
        y2: 600,
        duration: 400,
      }),
    ) as Record<string, unknown>;
    expect(harness.fetchCalls.filter((f) => f.url.endsWith("/ping")).length).toBe(
      pingCountAfterPrepare,
    );
    expect(harness.fetchCalls.filter((f) => f.url.endsWith("/swipe")).at(-1)?.body).toEqual({
      x1: 50,
      y1: 600,
      x2: 2500,
      y2: 600,
      duration: 400,
    });
    expect(landscapeSwipe.warning).toBe(landscapeWarning);

    // 2. Rotate back to portrait observed via tree() -> swipe still forwards raw coordinates directly
    currentTree = "[1179x2556 rotation=0]\n- Button label=\"Go\" [0,0][100,100]";
    nextSwipeWarning = portraitWarning;
    await provider.tree(connection);

    const portraitSwipe = JSON.parse(
      await provider.perform(connection, "swipe", {
        x1: 500,
        y1: 10,
        x2: 500,
        y2: 2520,
        duration: 400,
      }),
    ) as Record<string, unknown>;
    expect(harness.fetchCalls.filter((f) => f.url.endsWith("/ping")).length).toBe(
      pingCountAfterPrepare,
    );
    expect(harness.fetchCalls.filter((f) => f.url.endsWith("/swipe")).at(-1)?.body).toEqual({
      x1: 500,
      y1: 10,
      x2: 500,
      y2: 2520,
      duration: 400,
    });
    expect(portraitSwipe.warning).toBe(portraitWarning);
  });

  it("integrates end-to-end through SessionManager, TeaKernel, ReplManager, and tools.ts for iOS", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-ios-e2e-"));
    const harness = createMockSimHarness({
      helperSwipeWarning: "Helper gesture notice: synthetic warning on swipe.",
    });
    const server = new TeaServer({
      sessions: new SessionManager(() => new IosSimulatorProvider(harness.deps)),
    });
    const tools = createDirectToolHandlers(server);
    const textOf = (res: { content: Array<{ type: string; text?: string }> }) =>
      res.content
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("\n");

    try {
      await server.sessions.start({
        platform: "ios-simulator",
        goal: "Verify full iOS Simulator kernel & tool integration",
        workspace_root: tmp,
      });

      // tea_get_api_reference({ platform: "android" }) during active iOS session returns iOS docs + mismatch notice
      const refRes = await tools.get("tea_get_api_reference")!({ platform: "android" });
      expect(refRes.isError).not.toBe(true);
      const refText = textOf(refRes);
      expect(refText).toContain("Platform Mismatch Notice");
      expect(refText).toContain("iOS bundle ID");
      expect(refText).not.toContain("ACTION_SET_TEXT");

      // Capabilities, parseTree extra fields, typeText append/empty rejection, pressKey rejection, openApp entry rejection, swipe warning, paste, waitTransient
      const run1 = await tools.get("tea_run_code")!({
        description: "Verify iOS capabilities, rejections, parseTree fields, paste, swipe warning, and waitTransient",
        code: `
          const caps = await tea.getCapabilities();
          const snap = await tea.uiTree();
          const parsed = parseTree(snap);
          const btn = parsed.find((n) => n.label === "Continue");
          const sw = parsed.find((n) => n.id === "opt_in");

          let appendErr = "";
          try {
            await tea.typeText({ text: "hi", append: true });
          } catch (e) {
            appendErr = String(e);
          }

          let emptyTextErr = "";
          try {
            await tea.typeText("");
          } catch (e) {
            emptyTextErr = String(e);
          }

          let backErr = "";
          try {
            await tea.pressKey("back");
          } catch (e) {
            backErr = String(e);
          }

          let entryErr = "";
          try {
            await tea.openApp("com.example.Demo", { entry: ".Main" });
          } catch (e) {
            entryErr = String(e);
          }

          let pasteKeyErr = "";
          try {
            await tea.pressKey("paste");
          } catch (e) {
            pasteKeyErr = String(e);
          }

          await tea.openApp("com.example.Demo");
          const typedRes = await tea.typeText("hello");
          const clipRes = await tea.setClipboard("中文测试");
          const swipeRes = await tea.swipe({ from: [300, 10], to: [300, 2500] });
          const notif = await tea.waitTransient({ matchText: "Hello" });

          inspect({
            platform: caps.platform,
            supportedKeys: caps.supportedKeys,
            supportsAppEntry: caps.supportsAppEntry,
            supportsInputAppend: caps.supportsInputAppend,
            supportsElementRef: caps.supportsElementRef,
            hasPasteMethod: "paste" in tea,
            hasInputTextMethod: "inputText" in tea,
            hasTypeTextMethod: "typeText" in tea,
            hasSetClipboardMethod: "setClipboard" in tea,
            btnHasHittable: btn ? ("hittable" in btn) : null,
            btnHasClickable: btn ? ("clickable" in btn) : null,
            swValue: sw?.value,
            appendErr,
            emptyTextErr,
            backErr,
            entryErr,
            pasteKeyErr,
            typedRes,
            clipRes,
            swipeRes,
            notif,
          });
        `,
      });
      expect(run1.isError, textOf(run1)).toBe(false);
      const out1 = textOf(run1);
      expect(out1).toContain("platform: 'ios-simulator'");
      expect(out1).toContain("supportsAppEntry: false");
      expect(out1).toContain("supportsInputAppend: false");
      expect(out1).toContain("supportsElementRef: true");
      expect(out1).toContain("hasPasteMethod: false");
      expect(out1).toContain("hasInputTextMethod: false");
      expect(out1).toContain("hasTypeTextMethod: true");
      expect(out1).toContain("hasSetClipboardMethod: true");
      expect(out1).toContain("btnHasHittable: false");
      expect(out1).toContain("btnHasClickable: false");
      expect(out1).toContain("swValue: '1'");
      expect(out1).toContain("[invalid_argument]");
      expect(out1).toContain("does not clear existing text on iOS");
      expect(out1).toContain("[unsupported_key]");
      expect(out1).toContain("clipboard set (4 chars)");
      expect(out1).toContain("warning: 'Helper gesture notice: synthetic warning on swipe.'");
      expect(out1).toContain("[warning: Helper gesture notice: synthetic warning on swipe.]");
      expect(out1).toContain("kind: 'notification'");
      const e2eTextCall = harness.fetchCalls.find((f) => f.url.endsWith("/text"));
      expect(e2eTextCall?.body).toEqual({ text: "hello" });
      const e2eSwipeCall = harness.fetchCalls.find((f) => f.url.endsWith("/swipe"));
      expect(e2eSwipeCall?.body).toMatchObject({ x1: 300, y1: 10, x2: 300, y2: 2500 });

      // Watchdog .ips generated during the session -> surfaces watchdog log, timeline row, and <system-reminder>
      const wdFutureMs = Date.now() + 5000;
      const wdDate = new Date(wdFutureMs).toISOString().replace("T", " ").replace("Z", " +0000");
      harness.ipsFiles["DemoApp-wd-live.ips"] = {
        content: makeIpsCrashFixture({
          bundleId: "com.example.Demo",
          pid: 901,
          captureTime: wdDate,
          udid: "SIM-UDID-1",
          watchdog: true,
        }),
        mtimeMs: wdFutureMs,
      };
      const run2 = await tools.get("tea_run_code")!({
        description: "Trigger iOS watchdog diagnostic detection",
        code: `await tea.screenshot();`,
      });
      expect(run2.isError, textOf(run2)).toBe(false);
      const out2 = textOf(run2);
      expect(out2).toContain("watchdog              ");
      expect(out2).toContain("0x8badf00d");
      expect(out2).toContain("watchdog-0001.log");
      expect(out2).toContain("<system-reminder>");
      expect(out2).toContain("Watchdog termination detected during run:");

      const landRes = await tools.get("landing")!({
        reason: "completed",
        note: "iOS E2E verified",
      });
      expect(landRes.isError).not.toBe(true);
      expect(harness.runnerProcess.killSignals).toContain("SIGTERM");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("parseIpsDiagnosticReport preserves usedImages indices when null or invalid entries precede real binaries", () => {
    const header = {
      app_name: "DemoApp",
      timestamp: "2026-12-06 10:02:00.000 +0000",
      platform: 7,
      bundleID: "com.example.Demo",
      bug_type: "309",
      os_version: "iPhone OS 18.2 (22C150)",
    };
    const payload = {
      version: 2,
      pid: 808,
      procName: "DemoApp",
      procPath:
        "/Users/dev/Library/Developer/CoreSimulator/Devices/SIM-UDID-1/data/Containers/Bundle/Application/APP/DemoApp.app/DemoApp",
      bundleInfo: { CFBundleIdentifier: "com.example.Demo" },
      captureTime: "2026-12-06 10:02:00.000 +0000",
      bug_type: "309",
      faultingThread: 0,
      exception: { type: "EXC_CRASH", signal: "SIGABRT" },
      usedImages: [
        null,
        { name: "DemoApp", base: 4301000000 },
        "corrupt-entry",
        { path: "/usr/lib/system/libsystem_c.dylib", base: 4302000000 },
      ],
      threads: [
        {
          triggered: true,
          frames: [
            { imageIndex: 0, symbol: "unknown_null_slot", symbolLocation: 4 },
            { imageIndex: 1, symbol: "-[AppDelegate triggerFault]", symbolLocation: 44 },
            { imageIndex: 3, symbol: "abort", symbolLocation: 12 },
          ],
        },
      ],
    };
    const raw = `${JSON.stringify(header)}\n${JSON.stringify(payload)}\n`;
    const parsed = parseIpsDiagnosticReport(raw);
    expect(parsed?.kind).toBe("crash");
    if (parsed?.kind === "crash") {
      expect(parsed.report.stack).toContain("0 image#0 unknown_null_slot + 4");
      expect(parsed.report.stack).toContain("1 DemoApp -[AppDelegate triggerFault] + 44");
      expect(parsed.report.stack).toContain("2 libsystem_c.dylib abort + 12");
    }
  });

  it("dispose() skips redundant /landing and sends SIGTERM immediately after perform('landing'), and still terminates on failed /landing", async () => {
    // 1. After successful perform(conn, "landing"), dispose(conn) skips /landing and terminates synchronously
    const landedHarness = createMockSimHarness();
    const landedProvider = new IosSimulatorProvider(landedHarness.deps);
    const { connection: landedConn } = await landedProvider.prepare();

    await landedProvider.perform(landedConn, "landing", { reason: "completed", note: "done" });
    const landingCountAfterPerform = landedHarness.fetchCalls.filter((f) =>
      f.url.endsWith("/landing"),
    ).length;
    expect(landingCountAfterPerform).toBe(1);
    expect(landedHarness.runnerProcess.killSignals).toEqual([]);

    const disposePromise = landedProvider.dispose(landedConn);
    // SIGTERM must be dispatched synchronously before awaiting dispose()
    expect(landedHarness.runnerProcess.killSignals).toEqual(["SIGTERM"]);
    await disposePromise;
    expect(landedHarness.fetchCalls.filter((f) => f.url.endsWith("/landing"))).toHaveLength(1);

    // 2. Without prior landing, dispose(conn) attempts /landing once and still sends SIGTERM in finally when /landing rejects
    const failHarness = createMockSimHarness();
    let landingAttempts = 0;
    const failingLandingDeps: IosSimDeps = {
      ...failHarness.deps,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (new URL(url).pathname === "/landing") {
          landingAttempts += 1;
          throw new Error("ECONNREFUSED /landing");
        }
        return failHarness.deps.fetch(input, init);
      }) as typeof globalThis.fetch,
    };
    const failProvider = new IosSimulatorProvider(failingLandingDeps);
    const { connection: failConn } = await failProvider.prepare();

    await expect(failProvider.dispose(failConn)).resolves.toBeUndefined();
    expect(landingAttempts).toBe(1);
    expect(failHarness.runnerProcess.killSignals).toEqual(["SIGTERM"]);

    // Repeated dispose() does not retry /landing
    await expect(failProvider.dispose(failConn)).resolves.toBeUndefined();
    expect(landingAttempts).toBe(1);
  });

  it("prepare() resumes stdout/stderr pipes and keeps a fallback error listener after returning", async () => {
    const makeStreamSpy = () => {
      const dataListeners: Array<(...args: unknown[]) => void> = [];
      const stream = {
        on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
          if (event === "data") dataListeners.push(fn);
          return stream;
        }),
        removeListener: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
          if (event === "data") {
            const idx = dataListeners.indexOf(fn);
            if (idx >= 0) dataListeners.splice(idx, 1);
          }
          return stream;
        }),
        resume: vi.fn(() => stream),
        destroy: vi.fn(() => stream),
        get listenerCount() {
          return dataListeners.length;
        },
      };
      return stream;
    };

    const stdoutSpy = makeStreamSpy();
    const stderrSpy = makeStreamSpy();
    const eventMap = new Map<string, Array<(...args: unknown[]) => void>>();
    const proc: IosSpawnedProcess & { emit: (event: string, ...args: unknown[]) => void } = {
      pid: 7777,
      killed: false,
      exitCode: null,
      stdout: stdoutSpy as unknown as NodeJS.ReadableStream,
      stderr: stderrSpy as unknown as NodeJS.ReadableStream,
      kill() {
        this.killed = true;
        this.exitCode = 0;
        return true;
      },
      on(event, listener) {
        const list = eventMap.get(event) ?? [];
        list.push(listener);
        eventMap.set(event, list);
        return this;
      },
      once(event, listener) {
        return this.on!(event, listener);
      },
      removeListener(event, listener) {
        const list = eventMap.get(event) ?? [];
        eventMap.set(
          event,
          list.filter((fn) => fn !== listener),
        );
        return this;
      },
      emit(event, ...args) {
        const list = eventMap.get(event) ?? [];
        if (event === "error" && list.length === 0) {
          throw args[0] instanceof Error ? args[0] : new Error(String(args[0]));
        }
        for (const fn of [...list]) {
          fn(...args);
        }
      },
    };

    const harness = createMockSimHarness();
    const provider = new IosSimulatorProvider({
      ...harness.deps,
      spawn: () => proc,
    });
    const { connection } = await provider.prepare();
    expect(connection.serial).toBe("SIM-UDID-1");

    // Pipes were unsubscribed from appendTail and switched to flowing discard mode via .resume() (never .destroy())
    expect(stdoutSpy.removeListener).toHaveBeenCalledTimes(1);
    expect(stderrSpy.removeListener).toHaveBeenCalledTimes(1);
    expect(stdoutSpy.listenerCount).toBe(0);
    expect(stderrSpy.listenerCount).toBe(0);
    expect(stdoutSpy.resume).toHaveBeenCalledTimes(1);
    expect(stderrSpy.resume).toHaveBeenCalledTimes(1);
    expect(stdoutSpy.destroy).not.toHaveBeenCalled();
    expect(stderrSpy.destroy).not.toHaveBeenCalled();

    // Post-prepare error event must be safely absorbed by the fallback error listener
    expect(() => proc.emit("error", new Error("late EPIPE"))).not.toThrow();
  });

  it("pollCrashes & pollSystemEvents exclude physical iOS platform=2 .ips files while retaining simulator platform=7", async () => {
    const ts = "2026-12-06 10:05:00.000 +0000";
    const epoch = Date.parse("2026-12-06T10:05:00.000Z");
    const watermark = epoch - 10_000;

    const physicalIphoneCrash = makeIpsCrashFixture({
      bundleId: "com.example.Demo",
      pid: 601,
      captureTime: ts,
      platform: 2,
      osVersion: "iPhone OS 18.2 (22C150)",
      watchdog: false,
    });
    const physicalIphoneWatchdog = makeIpsCrashFixture({
      bundleId: "com.example.Demo",
      pid: 602,
      captureTime: ts,
      platform: 2,
      osVersion: "iPhone OS 18.2 (22C150)",
      watchdog: true,
    });
    const simCrashNoUdidPath = makeIpsCrashFixture({
      bundleId: "com.example.Demo",
      pid: 603,
      captureTime: ts,
      platform: 7,
      osVersion: "iPhone OS 18.2 (22C150)",
      watchdog: false,
    });
    const simWatchdogNoUdidPath = makeIpsCrashFixture({
      bundleId: "com.example.Demo",
      pid: 604,
      captureTime: ts,
      platform: 7,
      osVersion: "iPhone OS 18.2 (22C150)",
      watchdog: true,
    });

    const harness = createMockSimHarness({
      ipsFiles: {
        "iphone-crash.ips": { content: physicalIphoneCrash, mtimeMs: epoch },
        "iphone-wd.ips": { content: physicalIphoneWatchdog, mtimeMs: epoch + 1 },
        "sim-crash.ips": { content: simCrashNoUdidPath, mtimeMs: epoch + 2 },
        "sim-wd.ips": { content: simWatchdogNoUdidPath, mtimeMs: epoch + 3 },
      },
    });
    const provider = new IosSimulatorProvider(harness.deps);
    const { connection } = await provider.prepare();

    const crashes = await provider.pollCrashes(connection, watermark);
    expect(crashes.reports.map((r) => r.pid)).toEqual([603]);

    const sys = await provider.pollSystemEvents(
      connection,
      watermark,
      new Set(["com.example.Demo"]),
      "com.example.Demo",
      emptyEnvBaseline(),
    );
    expect(sys.watchdogs?.map((w) => w.pid)).toEqual([604]);
  });

  it("coalesces concurrent pollCrashes + pollSystemEvents into 1 readDir scan and caches parsed entries by (fullPath, mtimeMs)", async () => {
    const t1 = "2026-12-06 10:10:00.000 +0000";
    const t2 = "2026-12-06 10:11:00.000 +0000";
    const t3 = "2026-12-06 10:12:00.000 +0000";
    const e1 = Date.parse("2026-12-06T10:10:00.000Z");
    const e2 = Date.parse("2026-12-06T10:11:00.000Z");
    const e3 = Date.parse("2026-12-06T10:12:00.000Z");

    const crash1 = makeIpsCrashFixture({
      bundleId: "com.example.Demo",
      pid: 811,
      captureTime: t1,
      udid: "SIM-UDID-1",
      watchdog: false,
    });
    const wd2 = makeIpsCrashFixture({
      bundleId: "com.example.Demo",
      pid: 812,
      captureTime: t2,
      udid: "SIM-UDID-1",
      watchdog: true,
    });

    const harness = createMockSimHarness({
      ipsFiles: {
        "c1.ips": { content: crash1, mtimeMs: e1 },
        "w2.ips": { content: wd2, mtimeMs: e2 },
      },
    });

    let diagReadDirCount = 0;
    let diagReadFileCount = 0;
    const provider = new IosSimulatorProvider({
      ...harness.deps,
      readDir: async (dirPath) => {
        if (dirPath.endsWith("DiagnosticReports")) {
          diagReadDirCount += 1;
          // Yield a microtask so concurrent callers observe the in-flight scan
          await Promise.resolve();
        }
        return harness.deps.readDir(dirPath);
      },
      readFile: async (filePath, enc) => {
        if (filePath.includes("DiagnosticReports")) {
          diagReadFileCount += 1;
        }
        return harness.deps.readFile(filePath, enc);
      },
    });
    const { connection } = await provider.prepare();

    // Concurrent pollCrashes + pollSystemEvents with distinct watermarks share ONE readDir scan
    const [crashes, sys] = await Promise.all([
      provider.pollCrashes(connection, e1 - 1000),
      provider.pollSystemEvents(
        connection,
        e1,
        new Set(["com.example.Demo"]),
        "com.example.Demo",
        emptyEnvBaseline(),
      ),
    ]);
    expect(diagReadDirCount).toBe(1);
    expect(diagReadFileCount).toBe(2);
    expect(crashes.reports.map((r) => r.pid)).toEqual([811]);
    expect(sys.watchdogs?.map((w) => w.pid)).toEqual([812]);

    // Subsequent sequential poll calls readDir again (no TTL), but skips readFile for unchanged mtimeMs
    await provider.pollCrashes(connection, e1 - 1000);
    expect(diagReadDirCount).toBe(2);
    expect(diagReadFileCount).toBe(2);

    // Adding a new .ips file is discovered immediately on next poll and only the new file is read
    harness.ipsFiles["c3.ips"] = {
      content: makeIpsCrashFixture({
        bundleId: "com.example.Demo",
        pid: 813,
        captureTime: t3,
        udid: "SIM-UDID-1",
        watchdog: false,
      }),
      mtimeMs: e3,
    };
    const nextCrashes = await provider.pollCrashes(connection, e1);
    expect(diagReadDirCount).toBe(3);
    expect(diagReadFileCount).toBe(3);
    expect(nextCrashes.reports.map((r) => r.pid)).toEqual([813]);
  });

  it("dispose() escalates to SIGKILL after 2000ms if runner ignores SIGTERM, and cancels timer on clean exit", async () => {
    const createStubbornRunner = () => {
      const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
      const proc: IosSpawnedProcess & {
        killSignals: string[];
        emitExit: (code: number) => void;
      } = {
        pid: 9090,
        killed: false,
        exitCode: null,
        killSignals: [],
        kill(signal = "SIGTERM") {
          this.killSignals.push(String(signal));
          if (signal === "SIGKILL") {
            this.killed = true;
            this.exitCode = 137;
          }
          return true;
        },
        on(event, listener) {
          const arr = listeners.get(event) ?? [];
          arr.push(listener);
          listeners.set(event, arr);
          return this;
        },
        once(event, listener) {
          return this.on!(event, listener);
        },
        removeListener(event, listener) {
          const arr = listeners.get(event) ?? [];
          listeners.set(
            event,
            arr.filter((fn) => fn !== listener),
          );
          return this;
        },
        emitExit(code) {
          this.exitCode = code;
          for (const fn of [...(listeners.get("exit") ?? [])]) {
            fn(code, null);
          }
        },
      };
      return proc;
    };

    // 1. Runner ignores SIGTERM -> escalates to SIGKILL after 2000ms
    const stubborn1 = createStubbornRunner();
    const h1 = createMockSimHarness();
    const p1 = new IosSimulatorProvider({ ...h1.deps, spawn: () => stubborn1 });
    const { connection: c1 } = await p1.prepare();
    await p1.perform(c1, "landing", { reason: "done" });

    // 2. Runner exits cleanly before 2000ms -> timer cleared, no SIGKILL
    const stubborn2 = createStubbornRunner();
    const h2 = createMockSimHarness();
    const p2 = new IosSimulatorProvider({ ...h2.deps, spawn: () => stubborn2 });
    const { connection: c2 } = await p2.prepare();
    await p2.perform(c2, "landing", { reason: "done" });

    vi.useFakeTimers();
    try {
      let dispose1Resolved = false;
      const dispose1 = p1.dispose(c1).then(() => {
        dispose1Resolved = true;
      });
      expect(stubborn1.killSignals).toEqual(["SIGTERM"]);
      await vi.advanceTimersByTimeAsync(1999);
      expect(stubborn1.killSignals).toEqual(["SIGTERM"]);
      expect(dispose1Resolved).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await dispose1;
      expect(dispose1Resolved).toBe(true);
      expect(stubborn1.killSignals).toEqual(["SIGTERM", "SIGKILL"]);

      let dispose2Resolved = false;
      const dispose2 = p2.dispose(c2).then(() => {
        dispose2Resolved = true;
      });
      expect(stubborn2.killSignals).toEqual(["SIGTERM"]);
      await vi.advanceTimersByTimeAsync(500);
      expect(dispose2Resolved).toBe(false);
      stubborn2.emitExit(0);
      await dispose2;
      expect(dispose2Resolved).toBe(true);
      await vi.advanceTimersByTimeAsync(3000);
      expect(stubborn2.killSignals).toEqual(["SIGTERM"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains Simulator system app .ips crashes when platform === 7 even if header os_version starts with macOS", async () => {
    const ts = "2026-12-09 10:05:00.000 +0000";
    const epoch = Date.parse("2026-12-09T10:05:00.000Z");
    const watermark = epoch - 10_000;

    // Simulator system apps (e.g. Preferences / SpringBoard) live under RuntimeRoot (no device UDID in procPath)
    // and often carry host macOS os_version in line 1 while payload/header has platform: 7 (PLATFORM_IOSSIMULATOR).
    const simSystemCrash = makeIpsCrashFixture({
      bundleId: "com.apple.Preferences",
      pid: 701,
      captureTime: ts,
      platform: 7,
      osVersion: "macOS 15.3 (24D60)",
      watchdog: false,
    });
    const hostMacCrash = makeIpsCrashFixture({
      bundleId: "com.apple.finder",
      pid: 702,
      captureTime: ts,
      platform: 1,
      osVersion: "macOS 15.3 (24D60)",
      watchdog: false,
    });

    const harness = createMockSimHarness({
      ipsFiles: {
        "Preferences-sim.ips": { content: simSystemCrash, mtimeMs: epoch },
        "Finder-host.ips": { content: hostMacCrash, mtimeMs: epoch + 1 },
      },
    });
    const provider = new IosSimulatorProvider(harness.deps);
    const { connection } = await provider.prepare();

    const crashes = await provider.pollCrashes(connection, watermark);
    expect(crashes.reports.map((r) => ({ app: r.app, pid: r.pid }))).toEqual([
      { app: "com.apple.Preferences", pid: 701 },
    ]);
  });

  it("returns activeApp from uiSignals and excludes dev.tea.helper.* and legacy dev.tea.ioshelper.* from listApps", async () => {
    const appsWithHelpers = JSON.stringify({
      "com.example.Demo": {
        ApplicationType: "User",
        CFBundleDisplayName: "Demo App",
        CFBundleIdentifier: "com.example.Demo",
      },
      "dev.tea.helper.host": {
        ApplicationType: "User",
        CFBundleDisplayName: "TEA Helper",
        CFBundleIdentifier: "dev.tea.helper.host",
      },
      "dev.tea.helper.uitests.xctrunner": {
        ApplicationType: "User",
        CFBundleDisplayName: "TeaHelperUITests-Runner",
        CFBundleIdentifier: "dev.tea.helper.uitests.xctrunner",
      },
      "dev.tea.ioshelper.host": {
        ApplicationType: "User",
        CFBundleDisplayName: "LegacyHost",
        CFBundleIdentifier: "dev.tea.ioshelper.host",
      },
      "dev.tea.ioshelper.uitests.xctrunner": {
        ApplicationType: "User",
        CFBundleDisplayName: "LegacyRunner",
        CFBundleIdentifier: "dev.tea.ioshelper.uitests.xctrunner",
      },
    });
    const harness = createMockSimHarness({ appsPlistJson: appsWithHelpers });
    harness.statePayload.active_app = "com.apple.Preferences";
    const provider = new IosSimulatorProvider(harness.deps);
    const { connection } = await provider.prepare();

    const signals = await provider.uiSignals(connection);
    expect(signals.activeApp).toBe("com.apple.Preferences");

    const apps = await provider.apps(connection, true);
    expect(apps.map((a) => a.appId)).toEqual(["com.example.Demo"]);
    expect(parseSimctlAppsPlistJson(appsWithHelpers, true).map((a) => a.appId)).toEqual([
      "com.example.Demo",
    ]);
  });

  it("treats simctl terminate on non-running app as idempotent and invalidates cache on source hash change", async () => {
    // 1. simctl terminate returning "found nothing to terminate" is idempotent
    const termHarness = createMockSimHarness();
    const termProvider = new IosSimulatorProvider({
      ...termHarness.deps,
      execFile: async (file, args, execOpts) => {
        if (file === "xcrun" && args[0] === "simctl" && args[1] === "terminate") {
          return {
            success: false,
            stdout: "",
            stderr: "An error was encountered processing the command (domain=NSPOSIXErrorDomain, code=3):\nApplication termination failed.\nfound nothing to terminate",
          };
        }
        return termHarness.deps.execFile(file, args, execOpts);
      },
    });
    const { connection } = await termProvider.prepare();
    await expect(termProvider.stop(connection, "com.example.Demo")).resolves.toBeUndefined();

    // 2. Source hash in cache dir changes whenever local Swift sources change
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-ios-cache-hash-"));
    try {
      const helperRoot = path.join(tmp, "apps/ios-helper");
      fs.mkdirSync(path.join(helperRoot, "Host"), { recursive: true });
      fs.mkdirSync(path.join(helperRoot, "Runner"), { recursive: true });
      fs.mkdirSync(path.join(helperRoot, "scripts"), { recursive: true });
      fs.writeFileSync(
        path.join(helperRoot, "Host/Info.plist"),
        `<plist><dict><key>CFBundleShortVersionString</key><string>0.1.0</string></dict></plist>`,
      );
      fs.writeFileSync(path.join(helperRoot, "Runner/XCTestDriver.swift"), "let version = 1\n");
      fs.writeFileSync(path.join(helperRoot, "scripts/build-simulator.sh"), "#!/usr/bin/env bash\n");

      const makeBuildDeps = () => {
        const h = createMockSimHarness();
        return {
          ...h.deps,
          helperRootDir: () => helperRoot,
          homeDir: () => path.join(tmp, "home"),
          readDir: (p: string) => fs.promises.readdir(p),
          readFile: (p: string, enc?: BufferEncoding) =>
            enc ? fs.promises.readFile(p, enc) : fs.promises.readFile(p),
          stat: (p: string) => fs.promises.stat(p),
        };
      };

      const cacheDir1 = await resolveSimulatorCacheDir(makeBuildDeps(), helperRoot);
      const prodDir1 = path.join(cacheDir1, "Build", "Products");
      fs.mkdirSync(prodDir1, { recursive: true });
      fs.writeFileSync(path.join(prodDir1, "TeaHelperUITests.xctestrun"), "plist");

      await new IosSimulatorProvider(makeBuildDeps()).prepare();

      // Edit Swift file -> source hash changes -> cache key changes -> preflight reports helper_setup_required
      fs.writeFileSync(path.join(helperRoot, "Runner/XCTestDriver.swift"), "let version = 2\n");
      const cacheDir2 = await resolveSimulatorCacheDir(makeBuildDeps(), helperRoot);
      await expect(new IosSimulatorProvider(makeBuildDeps()).prepare()).rejects.toMatchObject({
        code: "helper_setup_required",
      });

      expect(cacheDir1).not.toBe(cacheDir2);
      expect(path.basename(cacheDir1)).toMatch(/^0\.1\.0-arm64-26\.0-17A324-[0-9a-f]{12}$/);
      expect(path.basename(cacheDir2)).toMatch(/^0\.1\.0-arm64-26\.0-17A324-[0-9a-f]{12}$/);

      // Edit ObjC WDA bridge (.h/.m) -> source hash changes
      fs.writeFileSync(path.join(helperRoot, "Runner/WDABridge.h"), "// bridge v1\n");
      fs.writeFileSync(path.join(helperRoot, "Runner/WDABridge.m"), "// impl v1\n");
      const cacheDir3 = await resolveSimulatorCacheDir(makeBuildDeps(), helperRoot);
      expect(cacheDir3).not.toBe(cacheDir2);

      // Edit ensure-wda.sh (pinned WDA version/script) -> source hash changes
      fs.writeFileSync(path.join(helperRoot, "scripts/ensure-wda.sh"), "#!/usr/bin/env bash\nWDA_REF=v16.15.3\n");
      const cacheDir4 = await resolveSimulatorCacheDir(makeBuildDeps(), helperRoot);
      expect(cacheDir4).not.toBe(cacheDir3);

      fs.writeFileSync(path.join(helperRoot, "scripts/ensure-wda.sh"), "#!/usr/bin/env bash\nWDA_REF=v16.16.0\n");
      const cacheDir5 = await resolveSimulatorCacheDir(makeBuildDeps(), helperRoot);
      expect(cacheDir5).not.toBe(cacheDir4);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("throws DeviceError.command on malformed /state, invalid event epoch_ms, or unexpected waitTransient kind, and preserves buffered events on /state failure", async () => {
    const harness = createMockSimHarness();
    let stateMode: "seed" | "bad_json" | "not_ok" | "bad_epoch" | "ok" = "seed";
    let waitTransientKind = "toast";

    const provider = new IosSimulatorProvider({
      ...harness.deps,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const pathname = new URL(url).pathname;
        if (pathname === "/state") {
          if (stateMode === "seed") {
            return new Response(
              JSON.stringify({
                ok: true,
                now_epoch_ms: 1_765_000_000_000,
                keyboard_visible: false,
                active_app: "com.example.Demo",
                events: [{ kind: "notification", epoch_ms: 1_765_000_000_001, pkg: "com.example.Demo", text: "Queued" }],
              }),
              { status: 200 },
            );
          }
          if (stateMode === "bad_json") {
            return new Response("{broken", { status: 200 });
          }
          if (stateMode === "not_ok") {
            return new Response(JSON.stringify({ ok: false }), { status: 200 });
          }
          if (stateMode === "bad_epoch") {
            return new Response(
              JSON.stringify({
                ok: true,
                now_epoch_ms: 1_765_000_000_100,
                keyboard_visible: false,
                active_app: "com.example.Demo",
                events: [{ kind: "notification", pkg: "com.example.Demo", text: "MissingEpoch" }],
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              ok: true,
              now_epoch_ms: 1_765_000_000_200,
              keyboard_visible: false,
              active_app: null,
              events: [],
            }),
            { status: 200 },
          );
        }
        if (pathname === "/wait_transient") {
          return new Response(
            JSON.stringify({
              ok: true,
              matched: true,
              timed_out: false,
              kind: waitTransientKind,
              text: "Banner",
              elapsed_ms: 25,
            }),
            { status: 200 },
          );
        }
        return harness.deps.fetch(input, init);
      }) as typeof globalThis.fetch,
    });

    const { connection } = await provider.prepare();

    // Seed buffered event via page()
    expect(await provider.page(connection)).toBe("com.example.Demo");

    // Malformed JSON / ok:false / missing ok:true / missing epoch_ms must throw instead of returning empty signals
    stateMode = "bad_json";
    await expect(provider.uiSignals(connection)).rejects.toMatchObject({ kind: "command" });

    stateMode = "not_ok";
    await expect(provider.uiSignals(connection)).rejects.toMatchObject({ kind: "failure" });

    stateMode = "bad_epoch";
    await expect(provider.uiSignals(connection)).rejects.toMatchObject({ kind: "command" });

    // Previously buffered event must still be intact once /state recovers,
    // AND live active_app: null must NOT be masked by stale buffered active_app
    stateMode = "ok";
    const recovered = await provider.uiSignals(connection);
    expect(recovered.events.map((e) => e.detail)).toEqual(['[com.example.Demo] "Queued"']);
    expect(recovered.activeApp).toBeNull();

    // waitTransient must reject non-"notification" kind rather than coercing it
    waitTransientKind = "toast";
    await expect(
      provider.waitTransient(connection, { text: "Banner", match_mode: "contains", timeout_ms: 1000 }),
    ).rejects.toMatchObject({ kind: "command" });
  });

  it("IosHelperClient supports /screenshot, /clipboard, /open_url, /terminate_app, real device clock, and error propagation", async () => {
    const jpeg = buildJpegWithMarkers({ width: 1179, height: 2556, includeApp0: true });
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    let nextShotMode: "ok_headers" | "ok_no_headers" | "failed" | "device_locked" | "timeout" = "ok_headers";
    let nextClipboardMode: "ok" | "clipboard_failed" | "device_locked" = "ok";
    let nextOpenUrlMode: "ok" | "device_locked" = "ok";
    let pingAttempt = 0;
    let cancelledPingBody = false;

    const client = new IosHelperClient({
      sleep: async () => {},
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ url, method, body });
        const pathname = new URL(url).pathname;

        if (pathname === "/ping") {
          pingAttempt += 1;
          if (pingAttempt === 1) {
            const nonOk = new Response("starting", { status: 503 });
            const origCancel = nonOk.body!.cancel.bind(nonOk.body);
            vi.spyOn(nonOk.body!, "cancel").mockImplementation(async (reason?: unknown) => {
              cancelledPingBody = true;
              return origCancel(reason);
            });
            return nonOk;
          }
          return new Response(
            JSON.stringify({
              ok: true,
              service: "tea-helper",
              scale: 3,
              width_pt: 393,
              height_pt: 852,
              now_epoch_ms: 1_770_000_000_123,
            }),
            { status: 200 },
          );
        }
        if (pathname === "/state") {
          return new Response(
            JSON.stringify({
              ok: true,
              now_epoch_ms: 1_770_000_005_456,
              keyboard_visible: false,
              active_app: "com.example.App",
              events: [
                {
                  kind: "notification",
                  epoch_ms: 1_770_000_005_100,
                  pkg: "com.example.App",
                  text: "Clock sync event",
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (pathname === "/screenshot") {
          if (nextShotMode === "failed") {
            return new Response(
              JSON.stringify({ ok: false, error: { code: "screenshot_failed", message: "capture failed" } }),
              { status: 500 },
            );
          }
          if (nextShotMode === "device_locked") {
            return new Response(
              JSON.stringify({ ok: false, error: { code: "device_locked", message: "Device is locked." } }),
              { status: 409, headers: { "Content-Type": "application/json" } },
            );
          }
          if (nextShotMode === "timeout") {
            return new Response(
              JSON.stringify({ ok: false, error: { code: "timeout", message: "Screenshot timed out after 5.0s." } }),
              { status: 408, headers: { "Content-Type": "application/json" } },
            );
          }
          if (nextShotMode === "ok_no_headers") {
            return new Response(jpeg, {
              status: 200,
              headers: { "Content-Type": "image/jpeg", "X-Tea-Format": "jpeg" },
            });
          }
          return new Response(jpeg, {
            status: 200,
            headers: {
              "Content-Type": "image/jpeg",
              "X-Tea-Width": "1179",
              "X-Tea-Height": "2556",
              "X-Tea-Format": "jpeg",
            },
          });
        }
        if (pathname === "/clipboard") {
          if (nextClipboardMode === "clipboard_failed") {
            return new Response(
              JSON.stringify({ ok: false, error: { code: "clipboard_failed", message: "pasteboard denied" } }),
              { status: 500 },
            );
          }
          if (nextClipboardMode === "device_locked") {
            return new Response(
              JSON.stringify({ ok: false, error: { code: "device_locked", message: "device is locked" } }),
              { status: 409 },
            );
          }
          return new Response(
            JSON.stringify({ ok: true, detail: `clipboard dispatched (${String(body?.text ?? "").length} chars)` }),
            { status: 200 },
          );
        }
        if (pathname === "/open_url") {
          if (nextOpenUrlMode === "device_locked") {
            return new Response(
              JSON.stringify({ ok: false, error: { code: "device_locked", message: "device is locked" } }),
              { status: 409 },
            );
          }
          return new Response(JSON.stringify({ ok: true, detail: "opened" }), { status: 200 });
        }
        if (pathname === "/terminate_app") {
          return new Response(JSON.stringify({ ok: true, detail: "terminated" }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof globalThis.fetch,
    });

    const ping = await client.waitForPing(19200);
    expect(cancelledPingBody).toBe(true);
    expect(ping).toEqual({
      scale: 3,
      widthPx: 1179,
      heightPx: 2556,
      nowEpochMs: 1_770_000_000_123,
    });

    const connWithClock: IosHelperConnection = {
      serial: "00008030-0000000000000001",
      port: 19200,
      scale: ping.scale,
      widthPx: ping.widthPx,
      heightPx: ping.heightPx,
      deviceEpochMs: ping.nowEpochMs ?? undefined,
    };
    expect(await client.deviceEpochMs(connWithClock)).toBe(1_770_000_000_123);

    // Without ping clock, deviceEpochMs reads /state and preserves drained events for subsequent uiSignals
    const connWithoutClock: IosHelperConnection = {
      serial: "00008030-0000000000000002",
      port: 19200,
      scale: 3,
      widthPx: 1179,
      heightPx: 2556,
    };
    expect(await client.deviceEpochMs(connWithoutClock)).toBe(1_770_000_005_456);
    const drained = await client.uiSignals(connWithoutClock);
    expect(drained.events.some((e) => e.detail.includes("Clock sync event"))).toBe(true);

    // shot() with headers, fallback to JPEG dimensions, and screenshot_failed error
    const frame1 = await client.shot(connWithClock);
    expect(frame1.meta).toEqual({ width: 1179, height: 2556, format: "jpeg" });
    expect(frame1.bytes.equals(jpeg)).toBe(true);
    expect(calls.at(-1)?.url).toBe("http://127.0.0.1:19200/screenshot?quality=80");

    nextShotMode = "ok_no_headers";
    const frame2 = await client.shot(connWithClock, { quality: 90 });
    expect(frame2.meta).toEqual({ width: 1179, height: 2556, format: "jpeg" });
    expect(calls.at(-1)?.url).toBe("http://127.0.0.1:19200/screenshot?quality=90");

    nextShotMode = "failed";
    await expect(client.shot(connWithClock)).rejects.toMatchObject({ code: "screenshot_failed" });

    // HTTP 409 device_locked propagates as device_locked (not image-dimension failure)
    nextShotMode = "device_locked";
    await expect(client.shot(connWithClock)).rejects.toMatchObject({
      kind: "failure",
      code: "device_locked",
      message: "Device is locked.",
    });

    // HTTP 408 timeout propagates as DeviceError.kind === "timeout"
    nextShotMode = "timeout";
    await expect(client.shot(connWithClock)).rejects.toMatchObject({
      kind: "timeout",
      code: "timeout",
      message: "Screenshot timed out after 5.0s.",
    });

    // setClipboard(), openUrl(), terminateApp() happy paths and error propagation
    expect(await client.setClipboard(connWithClock, "hello")).toBe("clipboard dispatched (5 chars)");
    expect(calls.at(-1)).toMatchObject({ method: "POST", body: { text: "hello" } });
    await expect(client.setClipboard(connWithClock, "")).rejects.toMatchObject({ code: "invalid_argument" });

    nextClipboardMode = "clipboard_failed";
    await expect(client.setClipboard(connWithClock, "x")).rejects.toMatchObject({ code: "clipboard_failed" });
    nextClipboardMode = "device_locked";
    await expect(client.setClipboard(connWithClock, "x")).rejects.toMatchObject({ code: "device_locked" });

    expect(await client.openUrl(connWithClock, "  myapp://home  ")).toBe("myapp://home");
    expect(calls.at(-1)).toMatchObject({ method: "POST", body: { url: "myapp://home" } });
    await expect(client.openUrl(connWithClock, "not a url")).rejects.toMatchObject({ code: "invalid_argument" });
    nextOpenUrlMode = "device_locked";
    await expect(client.openUrl(connWithClock, "https://example.com")).rejects.toMatchObject({
      code: "device_locked",
    });

    await expect(client.terminateApp(connWithClock, " com.example.App ")).resolves.toBeUndefined();
    expect(calls.at(-1)).toMatchObject({ method: "POST", body: { app_id: "com.example.App" } });
    await expect(client.terminateApp(connWithClock, "bad bundle")).rejects.toMatchObject({
      code: "invalid_argument",
    });
  });

  it("IpsDiagnosticsScanner with expectedPlatformCode=2 admits physical iOS .ips and rejects macOS (1) & simulator (7)", async () => {
    const ts = "2026-12-09 12:00:00.000 +0000";
    const epoch = Date.parse("2026-12-09T12:00:00.000Z");
    const watermark = epoch - 10_000;
    const files: Record<string, { content: string; mtimeMs: number }> = {
      "device-crash.ips": {
        content: makeIpsCrashFixture({
          bundleId: "com.example.Demo",
          pid: 301,
          captureTime: ts,
          platform: 2,
          osVersion: "iPhone OS 18.2 (22C150)",
          watchdog: false,
        }),
        mtimeMs: epoch,
      },
      "device-wd.ips": {
        content: makeIpsCrashFixture({
          bundleId: "com.example.Demo",
          pid: 302,
          captureTime: ts,
          platform: 2,
          osVersion: "iPhone OS 18.2 (22C150)",
          watchdog: true,
        }),
        mtimeMs: epoch + 1,
      },
      "mac-crash.ips": {
        content: makeIpsCrashFixture({
          bundleId: "com.apple.Finder",
          pid: 303,
          captureTime: ts,
          platform: 1,
          osVersion: "macOS 15.3 (24D60)",
          watchdog: false,
        }),
        mtimeMs: epoch + 2,
      },
      "sim-crash.ips": {
        content: makeIpsCrashFixture({
          bundleId: "com.example.Demo",
          pid: 304,
          captureTime: ts,
          platform: 7,
          osVersion: "iPhone OS 18.2 (22C150)",
          watchdog: false,
        }),
        mtimeMs: epoch + 3,
      },
      "sim-path-crash.ips": {
        content: makeIpsCrashFixture({
          bundleId: "com.example.Demo",
          pid: 305,
          captureTime: ts,
          udid: "SIM-UDID-1",
          platform: 2,
          osVersion: "iPhone OS 18.2 (22C150)",
          watchdog: false,
        }),
        mtimeMs: epoch + 4,
      },
    };

    const scanner = new IpsDiagnosticsScanner({
      expectedPlatformCode: 2,
      fallbackCrashSummary: "iOS device crash",
      resolveReportsDir: () => "/tmp/device-crashes",
      readDir: async () => Object.keys(files),
      readFile: async (p) => files[path.basename(p)]!.content,
      stat: async (p) => ({
        isFile: () => true,
        isDirectory: () => false,
        mtimeMs: files[path.basename(p)]!.mtimeMs,
      }),
    });

    const conn = { serial: "00008030-0000000000000001" };
    const crashes = await scanner.pollCrashes(conn, watermark);
    expect(crashes.reports.map((r) => r.pid)).toEqual([301]);
    expect(crashes.maxEpochMs).toBe(epoch);

    const watchdogs = await scanner.pollWatchdogs(conn, watermark);
    expect(watchdogs.reports.map((w) => w.pid)).toEqual([302]);
    expect(watchdogs.maxEpochMs).toBe(epoch);
  });

  it("extracts X-Tea-Active-App atomically from GET /tree without redundant /state calls in TeaKernel.uiTree()", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-ios-atomic-tree-"));
    const harness = createMockSimHarness();
    let treeHeaderValue: string | null = "com.apple.springboard";
    let treeBody =
      '[1179x2556 rotation=0]\n- Application app-id="com.apple.springboard" [0,0][1179,2556]\n  - Icon text="Safari" [60,200][220,360]';
    let stateCalls = 0;
    let treeCalls = 0;
    const baseFetch = harness.deps.fetch;

    const customDeps: IosSimDeps = {
      ...harness.deps,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const pathname = new URL(url).pathname;
        if (pathname === "/tree") {
          treeCalls += 1;
          const headers: Record<string, string> = {
            "Content-Type": "text/plain; charset=utf-8",
          };
          if (treeHeaderValue !== null) {
            headers["X-Tea-Active-App"] = treeHeaderValue;
          }
          return new Response(treeBody, { status: 200, headers });
        }
        if (pathname === "/state") {
          stateCalls += 1;
          return new Response(
            JSON.stringify({
              ok: true,
              now_epoch_ms: 1_765_000_000_000,
              keyboard_visible: false,
              active_app: "com.apple.mobilesafari",
              events: [],
            }),
            { status: 200 },
          );
        }
        return baseFetch(input, init);
      }) as typeof globalThis.fetch,
    };

    // 1. Direct provider.tree() header parsing cases
    const directProvider = new IosSimulatorProvider(customDeps);
    const { connection } = await directProvider.prepare();
    try {
      const withHeader = await directProvider.tree(connection);
      expect(withHeader).toEqual({ tree: treeBody, page: "com.apple.springboard" });

      treeHeaderValue = "   ";
      const withEmptyHeader = await directProvider.tree(connection);
      expect(withEmptyHeader).toEqual({ tree: treeBody, page: null });

      treeHeaderValue = null;
      const withoutHeader = await directProvider.tree(connection);
      expect(withoutHeader).toEqual({ tree: treeBody });
      expect("page" in withoutHeader).toBe(false);
    } finally {
      await directProvider.dispose(connection);
    }

    // 2. End-to-end TeaKernel.uiTree(): zero pre-/tree /state call when X-Tea-Active-App is returned
    stateCalls = 0;
    treeCalls = 0;
    treeHeaderValue = "com.apple.springboard";
    const server = new TeaServer({
      sessions: new SessionManager(() => new IosSimulatorProvider(customDeps)),
    });
    const tools = createDirectToolHandlers(server);
    const textOf = (res: { content: Array<{ type: string; text?: string }> }) =>
      res.content
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("\n");

    try {
      const pre = await tools.get("preflight")!({
        platform: "ios-simulator",
        goal: "Verify atomic GET /tree X-Tea-Active-App header",
        workspace_root: tmp,
      });
      expect(pre.isError).toBeFalsy();
      expect(textOf(pre)).toContain("app: com.apple.mobilesafari");

      const stateCallsBeforeRun = stateCalls;
      const run1 = await tools.get("tea_run_code")!({
        description: "Call uiTree twice and assert single GET /tree per call without pre-/tree /state",
        code: `
          const snap1 = await tea.uiTree();
          const snap2 = await tea.uiTree();
          inspect({ app1: snap1.app, app2: snap2.app });
        `,
      });
      expect(run1.isError, textOf(run1)).toBe(false);
      expect(textOf(run1)).toContain("app1: 'com.apple.springboard'");
      expect(textOf(run1)).toContain("app2: 'com.apple.springboard'");
      expect(treeCalls).toBe(2);
      // Only the single end-of-turn pollDeviceEvents() /state call should happen (NOT 2 extra pre-/tree calls)
      expect(stateCalls - stateCallsBeforeRun).toBe(1);

      // 3. Fallback: when X-Tea-Active-App is absent, uiTree() falls back to GET /state
      treeHeaderValue = null;
      const stateCallsBeforeFallback = stateCalls;
      const run2 = await tools.get("tea_run_code")!({
        description: "Verify fallback to /state when X-Tea-Active-App header is omitted",
        code: `
          const snap = await tea.uiTree();
          inspect({ app: snap.app });
        `,
      });
      expect(run2.isError, textOf(run2)).toBe(false);
      expect(textOf(run2)).toContain("app: 'com.apple.mobilesafari'");
      // 1 fallback /state during uiTree() + 1 end-of-turn pollDeviceEvents() /state = 2
      expect(stateCalls - stateCallsBeforeFallback).toBe(2);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports GET /accessibility_ready and GET /tree (without target_app) with strict validation and HTTP 409 app_not_ready propagation", async () => {
    const harness = createMockSimHarness();
    const recordedUrls: string[] = [];
    let readinessResponse: Response = new Response(
      JSON.stringify({
        ok: true,
        ready: false,
        app: null,
        detail: "Waiting for com.example.ColdApp accessibility server.",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
    let treeNotReady = false;
    const baseFetch = harness.deps.fetch;

    const customDeps: IosSimDeps = {
      ...harness.deps,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const parsed = new URL(url);
        if (parsed.pathname === "/accessibility_ready") {
          recordedUrls.push(`${parsed.pathname}${parsed.search}`);
          return readinessResponse.clone();
        }
        if (parsed.pathname === "/tree") {
          recordedUrls.push(`${parsed.pathname}${parsed.search}`);
          if (treeNotReady) {
            return new Response(
              JSON.stringify({
                ok: false,
                error: {
                  code: "app_not_ready",
                  message: "Target app com.example.ColdApp is still launching.",
                },
              }),
              { status: 409, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response('[1179x2556 rotation=0]\n- Application app-id="com.example.ColdApp" [0,0][1179,2556]', {
            status: 200,
            headers: {
              "Content-Type": "text/plain; charset=utf-8",
              "X-Tea-Active-App": "com.example.ColdApp",
            },
          });
        }
        return baseFetch(input, init);
      }) as typeof globalThis.fetch,
    };

    const provider = new IosSimulatorProvider(customDeps);
    const { connection } = await provider.prepare();
    try {
      // 1. With pending target app -> ?app_id=... and ready: false + detail
      const notReady = await provider.isAccessibilityReady(connection, "com.example.ColdApp");
      expect(notReady).toEqual({
        ready: false,
        app: null,
        detail: "Waiting for com.example.ColdApp accessibility server.",
      });

      // 2. Without target app -> /accessibility_ready (no query), ready: true omits empty/null detail
      readinessResponse = new Response(
        JSON.stringify({ ok: true, ready: true, app: "com.example.ColdApp", detail: null }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
      const ready = await provider.isAccessibilityReady(connection);
      expect(ready).toEqual({ ready: true, app: "com.example.ColdApp" });
      expect("detail" in ready).toBe(false);

      // 3. Structured error (device_locked) propagates cleanly
      readinessResponse = new Response(
        JSON.stringify({ ok: false, error: { code: "device_locked", message: "Device is locked." } }),
        { status: 423, headers: { "Content-Type": "application/json" } },
      );
      await expect(provider.isAccessibilityReady(connection)).rejects.toMatchObject({
        code: "device_locked",
      });

      // 4. Malformed payload throws DeviceError.command
      readinessResponse = new Response(JSON.stringify({ ok: true, ready: "yes", app: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
      await expect(provider.isAccessibilityReady(connection)).rejects.toMatchObject({
        code: "command_failed",
      });

      // 5. GET /tree forwards optional system=1 (never target_app) and propagates HTTP 409 app_not_ready
      treeNotReady = true;
      await expect(provider.tree(connection, false)).rejects.toMatchObject({
        code: "app_not_ready",
      });
      treeNotReady = false;
      await provider.tree(connection, true);
      await provider.tree(connection, false);

      expect(recordedUrls).toEqual([
        "/accessibility_ready?app_id=com.example.ColdApp",
        "/accessibility_ready",
        "/accessibility_ready",
        "/accessibility_ready",
        "/tree",
        "/tree?system=1",
        "/tree",
      ]);
    } finally {
      await provider.dispose(connection);
    }
  });

  it("parsePingPayload accepts tea-helper without tokenSet, IosHelperClient uses 10s selector budget, and terminateRunner handles signalCode & bounded SIGKILL fallback", async () => {
    // 1. parsePingPayload contract
    expect(
      parsePingPayload(JSON.stringify({ ok: true, service: "tea-helper", width_pt: 393, height_pt: 852, scale: 3 })),
    ).toEqual({ scale: 3, widthPx: 1179, heightPx: 2556, nowEpochMs: null });
    expect(
      parsePingPayload(JSON.stringify({ ok: true, service: "tea-ios-helper", width_pt: 393, height_pt: 852, scale: 3 })),
    ).toBeNull();

    // 2. IosHelperClient.perform uses 30_000ms minBudgetMs for selector/swipe ops and dynamic length scaling for type_text
    const abortingClient = new IosHelperClient({
      fetch: (async () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }) as typeof globalThis.fetch,
    });
    const conn: IosHelperConnection = {
      serial: "SIM-1",
      port: 19500,
      scale: 3,
      widthPx: 1179,
      heightPx: 2556,
    };
    await expect(abortingClient.tree(conn)).rejects.toMatchObject({
      code: "timeout",
      message: expect.stringContaining("30000 ms"),
    });
    await expect(abortingClient.isAccessibilityReady(conn)).rejects.toMatchObject({
      code: "timeout",
      message: expect.stringContaining("6000 ms"),
    });
    await expect(abortingClient.uiSignals(conn)).rejects.toMatchObject({
      code: "timeout",
      message: expect.stringContaining("5000 ms"),
    });
    for (const op of ["find_elements", "click_element", "long_press", "swipe"] as const) {
      await expect(abortingClient.perform(conn, op, {})).rejects.toMatchObject({
        code: "timeout",
        message: expect.stringContaining("30000 ms"),
      });
    }
    await expect(abortingClient.perform(conn, "type_text", { text: "hi" })).rejects.toMatchObject({
      code: "timeout",
      message: expect.stringContaining("10000 ms"),
    });
    // Long text (300 chars @ 30 chars/s = 10_000ms + 8_000ms overhead = 18_000ms)
    await expect(
      abortingClient.perform(conn, "type_text", { text: "a".repeat(300) }),
    ).rejects.toMatchObject({
      code: "timeout",
      message: expect.stringContaining("18000 ms"),
    });

    // 2b. IosHelperClient maps HTTP 409 stale_element directly without flattening to command_failed/internal
    const staleClient = new IosHelperClient({
      fetch: (async (_url, init) => {
        const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        expect(payload.ref).toBe("@e9");
        expect(payload.selector).toBeUndefined();
        return new Response(
          JSON.stringify({
            ok: false,
            error: {
              code: "stale_element",
              message: "Element '@e9' is no longer present or visible in the current UI.",
            },
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof globalThis.fetch,
    });
    for (const op of ["click_element", "long_press"] as const) {
      const err = await staleClient
        .perform(conn, op, { ref: "@e9", timeout_ms: 0 })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DeviceError);
      expect((err as DeviceError).code).toBe("stale_element");
      expect((err as DeviceError).message).toContain("@e9");
    }

    // 3. terminateRunner skips already-exited signalCode process and bounds unkillable process fallback
    const killSignalOnly = vi.fn(() => true);
    await terminateRunner({
      exitCode: null,
      signalCode: "SIGTERM",
      kill: killSignalOnly,
    });
    expect(killSignalOnly).not.toHaveBeenCalled();

    vi.useFakeTimers();
    try {
      const hungSignals: string[] = [];
      const hungListeners = new Map<string, Array<(...args: unknown[]) => void>>();
      const hungProc: IosSpawnedProcess = {
        exitCode: null,
        signalCode: null,
        kill(sig = "SIGTERM") {
          hungSignals.push(String(sig));
          return true;
        },
        once(event, listener) {
          const arr = hungListeners.get(event) ?? [];
          arr.push(listener);
          hungListeners.set(event, arr);
          return this;
        },
        removeListener(event, listener) {
          hungListeners.set(
            event,
            (hungListeners.get(event) ?? []).filter((fn) => fn !== listener),
          );
          return this;
        },
      };
      let done = false;
      const promise = terminateRunner(hungProc).then(() => {
        done = true;
      });
      expect(hungSignals).toEqual(["SIGTERM"]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(hungSignals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      await promise;
      expect(done).toBe(true);
      expect(hungListeners.get("exit") ?? []).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("findReadySimulatorXctestrun locates prebuilt Release dir for zero-source users, prioritizes TEA_RELEASE_BASE_URL, and honors explicit TEA_IOS_HELPER_CACHE_DIR", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-sim-release-lookup-"));
    try {
      const homeDir = path.join(tmp, "home");
      const version = getTeaPackageVersion();
      const releaseDir = resolvePrebuiltSimulatorReleaseDir(homeDir, version);
      const releaseProducts = path.join(releaseDir, "Build", "Products");
      fs.mkdirSync(releaseProducts, { recursive: true });
      const releaseXctestrun = path.join(releaseProducts, "TeaHelperUITests_iphonesimulator.xctestrun");
      fs.writeFileSync(releaseXctestrun, "<plist>release</plist>");

      // 1. Zero-source user (apps/ios-helper/scripts/build-simulator.sh does NOT exist):
      // finds ~/.TEA/ios-helper/releases/v<ver>/simulator directly without invoking xcodebuild -version
      const execCalls: Array<{ file: string; args: string[] }> = [];
      const zeroSourceDeps = {
        homeDir: () => homeDir,
        cwd: () => path.join(tmp, "empty-cwd"),
        arch: () => "arm64",
        env: () => ({}),
        readDir: (p: string) => fs.promises.readdir(p),
        readFile: (p: string, enc?: BufferEncoding) =>
          enc ? fs.promises.readFile(p, enc) : fs.promises.readFile(p),
        stat: async (p: string) => {
          if (p.endsWith("build-simulator.sh")) {
            const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
            err.code = "ENOENT";
            throw err;
          }
          return fs.promises.stat(p);
        },
        execFile: async (file: string, args: readonly string[]) => {
          execCalls.push({ file, args: [...args] });
          return { success: true, stdout: "Xcode 26.0\nBuild version 17A400\n", stderr: "" };
        },
      };

      const zeroSourceHit = await findReadySimulatorXctestrun(zeroSourceDeps);
      expect(zeroSourceHit).toEqual({
        xctestrunPath: releaseXctestrun,
        cacheDir: releaseDir,
        productsDir: releaseProducts,
      });
      expect(execCalls).toHaveLength(0);

      // Zero-source IosSimulatorProvider.prepare() also launches using the prebuilt release .xctestrun
      const h = createMockSimHarness();
      const zeroSourceProvider = new IosSimulatorProvider({
        ...h.deps,
        helperRootDir: undefined,
        homeDir: () => homeDir,
        env: () => ({}),
        readDir: (p) => fs.promises.readdir(p),
        readFile: (p, enc) => (enc ? fs.promises.readFile(p, enc) : fs.promises.readFile(p)),
        stat: async (p) => {
          if (p.endsWith("build-simulator.sh")) {
            const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
            err.code = "ENOENT";
            throw err;
          }
          return fs.promises.stat(p);
        },
      });
      await zeroSourceProvider.prepare();
      expect(h.spawnCalls[0]?.args).toContain(releaseXctestrun);

      // 2. Inside a TEA source checkout:
      // - When local source-hash cache is missing, falls back to prebuilt release dir
      const helperRoot = path.join(tmp, "apps", "ios-helper");
      fs.mkdirSync(path.join(helperRoot, "Host"), { recursive: true });
      fs.mkdirSync(path.join(helperRoot, "scripts"), { recursive: true });
      fs.writeFileSync(
        path.join(helperRoot, "Host", "Info.plist"),
        `<plist><dict><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`,
      );
      fs.writeFileSync(path.join(helperRoot, "scripts", "build-simulator.sh"), "#!/usr/bin/env bash\n");

      const repoDeps = {
        ...zeroSourceDeps,
        helperRootDir: () => helperRoot,
        stat: (p: string) => fs.promises.stat(p),
      };
      const repoFallbackHit = await findReadySimulatorXctestrun(repoDeps);
      expect(repoFallbackHit?.cacheDir).toBe(releaseDir);

      // - Once local source-hash cache exists, repo checkout prefers local cache unless TEA_RELEASE_BASE_URL is set
      const localCacheDir = await resolveSimulatorCacheDir(repoDeps, helperRoot);
      const localProducts = path.join(localCacheDir, "Build", "Products");
      fs.mkdirSync(localProducts, { recursive: true });
      const localXctestrun = path.join(localProducts, "LocalBuild.xctestrun");
      fs.writeFileSync(localXctestrun, "<plist>local</plist>");

      const repoLocalHit = await findReadySimulatorXctestrun(repoDeps);
      expect(repoLocalHit?.xctestrunPath).toBe(localXctestrun);

      execCalls.length = 0;
      const releaseEnvHit = await findReadySimulatorXctestrun({
        ...repoDeps,
        env: () => ({ TEA_RELEASE_BASE_URL: "http://127.0.0.1:9999/release" }),
      });
      expect(releaseEnvHit?.xctestrunPath).toBe(releaseXctestrun);
      expect(execCalls).toHaveLength(0);

      // 3. Explicit TEA_IOS_HELPER_CACHE_DIR checks ONLY that directory (never falls back to release dir)
      const emptyExplicit = path.join(tmp, "empty-explicit");
      fs.mkdirSync(emptyExplicit, { recursive: true });
      const explicitMiss = await findReadySimulatorXctestrun({
        ...repoDeps,
        env: () => ({ TEA_IOS_HELPER_CACHE_DIR: emptyExplicit }),
      });
      expect(explicitMiss).toBeNull();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("resolveHardwareKeyboardConnected and live runtimeInfo() detect ConnectHardwareKeyboard with XML fallback and abort propagation", async () => {
    // 1. Pure parser coverage
    expect(resolveHardwareKeyboardConnected({}, "SIM-UDID-1")).toBeNull();
    expect(
      resolveHardwareKeyboardConnected(
        { DevicePreferences: { "SIM-UDID-1": { ConnectHardwareKeyboard: false } } },
        "SIM-UDID-1",
      ),
    ).toBe(false);
    expect(
      resolveHardwareKeyboardConnected(
        { DevicePreferences: { "SIM-UDID-1": { ConnectHardwareKeyboard: true } } },
        "SIM-UDID-1",
      ),
    ).toBe(true);
    expect(
      resolveHardwareKeyboardConnected(
        { DevicePreferences: { "SIM-UDID-1": { ConnectHardwareKeyboard: 0 } } },
        "SIM-UDID-1",
      ),
    ).toBe(false);
    expect(
      resolveHardwareKeyboardConnected(
        { DevicePreferences: { "SIM-UDID-1": { ConnectHardwareKeyboard: 1 } } },
        "SIM-UDID-1",
      ),
    ).toBe(true);
    // Case-insensitive UDID lookup
    expect(
      resolveHardwareKeyboardConnected(
        { DevicePreferences: { "sim-udid-1": { ConnectHardwareKeyboard: false } } },
        "SIM-UDID-1",
      ),
    ).toBe(false);
    // Exact UDID takes precedence over case-variant key
    expect(
      resolveHardwareKeyboardConnected(
        {
          DevicePreferences: {
            "sim-udid-1": { ConnectHardwareKeyboard: true },
            "SIM-UDID-1": { ConnectHardwareKeyboard: false },
          },
        },
        "SIM-UDID-1",
      ),
    ).toBe(false);
    // Per-device entry without ConnectHardwareKeyboard falls back to top-level key
    expect(
      resolveHardwareKeyboardConnected(
        {
          ConnectHardwareKeyboard: false,
          DevicePreferences: { "SIM-UDID-1": { SimulatorWindowOrientation: "Portrait" } },
        },
        "SIM-UDID-1",
      ),
    ).toBe(false);
    // Top-level fallback when DevicePreferences absent
    expect(
      resolveHardwareKeyboardConnected({ ConnectHardwareKeyboard: false }, "SIM-UDID-1"),
    ).toBe(false);
    // Absent key on non-empty dict -> true (Simulator default)
    expect(
      resolveHardwareKeyboardConnected({ PasteboardAutomaticSync: true }, "SIM-UDID-1"),
    ).toBe(true);

    // 2. Live runtimeInfo() with mid-session flip true -> false (never cached on Connection)
    let mode:
      | "json_true"
      | "json_false"
      | "defaults_fail"
      | "defaults_empty"
      | "xml_fallback_false"
      | "malformed" = "json_true";
    const plutilCalls: number[] = [];
    const h = createMockSimHarness();
    const xmlWithDateAndData = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>LastUpdated</key>
  <date>2026-12-01T00:00:00Z</date>
  <key>OpaqueBlob</key>
  <data>AQIDBA==</data>
  <key>DevicePreferences</key>
  <dict>
    <key>sim-udid-1</key>
    <dict>
      <key>ConnectHardwareKeyboard</key>
      <false/>
    </dict>
  </dict>
</dict>
</plist>`;

    const provider = new IosSimulatorProvider({
      ...h.deps,
      execFile: async (file, args, execOpts) => {
        if (file === "defaults" && args[0] === "export" && args[1] === "com.apple.iphonesimulator") {
          expect(args).toEqual(["export", "com.apple.iphonesimulator", "-"]);
          expect(execOpts?.encoding).toBe("buffer");
          expect(execOpts?.timeout).toBe(3_000);
          if (mode === "defaults_fail") {
            return { success: false, stdout: Buffer.alloc(0), stderr: "domain does not exist" };
          }
          if (mode === "defaults_empty") {
            return { success: true, stdout: Buffer.alloc(0), stderr: "" };
          }
          if (mode === "xml_fallback_false") {
            return { success: true, stdout: Buffer.from(xmlWithDateAndData, "utf8"), stderr: "" };
          }
          if (mode === "malformed") {
            return { success: true, stdout: Buffer.from("<<<not-a-plist>>>", "utf8"), stderr: "" };
          }
          return { success: true, stdout: Buffer.from("<plist><dict/></plist>", "utf8"), stderr: "" };
        }
        if (file === "plutil" && args[0] === "-convert" && args[1] === "json") {
          plutilCalls.push(1);
          if (mode === "json_true") {
            return {
              success: true,
              stdout: JSON.stringify({
                DevicePreferences: { "SIM-UDID-1": { ConnectHardwareKeyboard: true } },
              }),
              stderr: "",
            };
          }
          if (mode === "json_false") {
            return {
              success: true,
              stdout: JSON.stringify({
                DevicePreferences: { "SIM-UDID-1": { ConnectHardwareKeyboard: false } },
              }),
              stderr: "",
            };
          }
          return {
            success: false,
            stdout: "",
            stderr: "invalid object in plist for destination format",
          };
        }
        return h.deps.execFile(file, args, execOpts);
      },
    });

    const { connection } = await provider.prepare();
    try {
      expect(await provider.runtimeInfo(connection)).toEqual({ hardwareKeyboardConnected: true });
      mode = "json_false";
      expect(await provider.runtimeInfo(connection)).toEqual({ hardwareKeyboardConnected: false });

      // plutil fails on <date>/<data> -> falls back to parsePlistXml
      mode = "xml_fallback_false";
      expect(await provider.runtimeInfo(connection)).toEqual({ hardwareKeyboardConnected: false });

      // defaults failure / empty output returns null WITHOUT calling plutil
      const plutilBefore = plutilCalls.length;
      mode = "defaults_fail";
      expect(await provider.runtimeInfo(connection)).toEqual({ hardwareKeyboardConnected: null });
      mode = "defaults_empty";
      expect(await provider.runtimeInfo(connection)).toEqual({ hardwareKeyboardConnected: null });
      expect(plutilCalls.length).toBe(plutilBefore);

      // malformed output returns null
      mode = "malformed";
      expect(await provider.runtimeInfo(connection)).toEqual({ hardwareKeyboardConnected: null });

      // aborted AbortSignal rethrows DeviceError timeout
      const ac = new AbortController();
      ac.abort(new Error("cancelled"));
      await expect(
        runWithAbortSignal(ac.signal, () => provider.runtimeInfo(connection)),
      ).rejects.toMatchObject({ kind: "timeout" });
    } finally {
      await provider.dispose(connection);
    }
  });

  it("isTeaHelperAppId identifies TEA helper and XCTest runner bundle IDs case-insensitively", () => {
    expect(isTeaHelperAppId("dev.tea.helper")).toBe(true);
    expect(isTeaHelperAppId("dev.tea.helper.uitests.xctrunner")).toBe(true);
    expect(isTeaHelperAppId("DEV.TEA.IOSHELPER.HOST")).toBe(true);
    expect(isTeaHelperAppId("com.acme.CustomRunner.xctrunner")).toBe(true);
    expect(
      isTeaHelperAppId("com.acme.custom.helper", new Set(["com.acme.Custom.Helper"])),
    ).toBe(true);
    expect(isTeaHelperAppId("com.example.Demo")).toBe(false);
    expect(isTeaHelperAppId("   ")).toBe(false);
  });

  it("displayMetrics() queries GET /ping (never /tree), updates connection dims, and returns null on invalid payload", async () => {
    const h = createMockSimHarness({
      pingSequence: [
        { ok: true, service: "tea-helper", width_pt: 393, height_pt: 852, scale: 3, rotation: 0 },
        { ok: true, service: "tea-helper", width_pt: 852, height_pt: 393, scale: 3, rotation: 90 },
        { ok: true, service: "tea-helper", width_pt: 0, height_pt: 0, scale: 3 },
      ],
    });
    const baseFetch = h.deps.fetch;
    let returnMalformedText = false;
    const provider = new IosSimulatorProvider({
      ...h.deps,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        if (returnMalformedText && new URL(String(input)).pathname === "/ping") {
          return new Response("not-json", { status: 200 });
        }
        return baseFetch(input, init);
      }) as typeof globalThis.fetch,
    });
    const { connection } = await provider.prepare();
    try {
      const treeBefore = h.fetchCalls.filter((f) => new URL(f.url).pathname === "/tree").length;
      const metrics = await provider.displayMetrics(connection);
      expect(metrics).toEqual({ width: 2556, height: 1179 });
      expect(connection.widthPx).toBe(2556);
      expect(connection.heightPx).toBe(1179);
      expect(connection.scale).toBe(3);
      expect(h.fetchCalls.filter((f) => new URL(f.url).pathname === "/tree").length).toBe(
        treeBefore,
      );

      // Zero dimensions in /ping returns null without clobbering existing connection metrics
      expect(await provider.displayMetrics(connection)).toBeNull();
      expect(connection.widthPx).toBe(2556);

      // Malformed non-JSON HTTP 200 /ping returns null
      returnMalformedText = true;
      expect(await provider.displayMetrics(connection)).toBeNull();
    } finally {
      await provider.dispose(connection);
    }
  });

  it("calls best-effort POST /action_boundary before host simctl actions (launch, stop, openUrl, setClipboard) only after validation, never on pressKey, and degrades on 404", async () => {
    const timeline: string[] = [];
    let boundaryStatus = 200;
    const h = createMockSimHarness();
    const baseFetch = h.deps.fetch;
    const baseExec = h.deps.execFile;

    const provider = new IosSimulatorProvider({
      ...h.deps,
      execFile: async (file, args, execOpts) => {
        if (file === "xcrun" && args[0] === "simctl" && ["launch", "terminate", "openurl", "pbcopy"].includes(args[1] ?? "")) {
          timeline.push(`simctl:${args[1]}`);
        }
        return baseExec(file, args, execOpts);
      },
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const pathname = new URL(String(input)).pathname;
        if (pathname === "/action_boundary") {
          timeline.push(`http:${init?.method ?? "GET"}:${pathname}`);
          if (boundaryStatus !== 200) {
            return new Response(JSON.stringify({ ok: false, error: { code: "not_found", message: "404" } }), {
              status: boundaryStatus,
            });
          }
          return new Response(JSON.stringify({ ok: true, detail: "action boundary marked" }), {
            status: 200,
          });
        }
        if (pathname === "/key") {
          timeline.push(`http:${init?.method ?? "GET"}:${pathname}`);
        }
        return baseFetch(input, init);
      }) as typeof globalThis.fetch,
    });

    const { connection } = await provider.prepare();
    try {
      timeline.length = 0;

      // Validation errors must NOT call /action_boundary
      await expect(provider.launch(connection, "com.example.Demo", ".Main")).rejects.toMatchObject({
        code: "invalid_argument",
      });
      await expect(provider.launch(connection, "   ")).rejects.toMatchObject({
        code: "invalid_argument",
      });
      await expect(provider.stop(connection, "   ")).rejects.toMatchObject({
        code: "invalid_argument",
      });
      await expect(provider.openUrl(connection, "no-scheme")).rejects.toThrow(DeviceError);
      await expect(provider.setClipboard(connection, "")).rejects.toMatchObject({
        code: "invalid_argument",
      });
      expect(timeline).toEqual([]);

      // Valid host actions call POST /action_boundary BEFORE simctl
      await provider.launch(connection, "com.example.Demo");
      await provider.stop(connection, "com.example.Demo");
      await provider.openUrl(connection, "myapp://open");
      await provider.setClipboard(connection, "hello");
      // pressKey goes directly to helper /key (no extra /action_boundary)
      await provider.pressKey(connection, "home");

      expect(timeline).toEqual([
        "http:POST:/action_boundary",
        "simctl:launch",
        "http:POST:/action_boundary",
        "simctl:terminate",
        "http:POST:/action_boundary",
        "simctl:openurl",
        "http:POST:/action_boundary",
        "simctl:pbcopy",
        "http:POST:/key",
      ]);

      // HTTP 404 on older helper is swallowed gracefully
      timeline.length = 0;
      boundaryStatus = 404;
      await expect(provider.launch(connection, "com.example.Demo")).resolves.toBe(
        "com.example.Demo",
      );
      expect(timeline).toEqual(["http:POST:/action_boundary", "simctl:launch"]);

      // Aborted AbortSignal rethrows timeout and does NOT run simctl
      timeline.length = 0;
      boundaryStatus = 200;
      const ac = new AbortController();
      ac.abort(new Error("cancelled"));
      await expect(
        runWithAbortSignal(ac.signal, () => provider.launch(connection, "com.example.Demo")),
      ).rejects.toMatchObject({ kind: "timeout" });
      expect(timeline).toEqual([]);
    } finally {
      await provider.dispose(connection);
    }
  });

  it("findElements() parses X-Tea-Active-App and X-Tea-Width/X-Tea-Height headers on matched & 0-match responses, with compact header fallback", async () => {
    const h = createMockSimHarness();
    const baseFetch = h.deps.fetch;
    let mode:
      | "headers_match"
      | "headers_empty"
      | "partial_headers_fallback"
      | "fallback_match"
      | "fallback_empty" = "headers_match";
    const seenBodies: unknown[] = [];

    const provider = new IosSimulatorProvider({
      ...h.deps,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const pathname = new URL(String(input)).pathname;
        if (pathname === "/find_elements") {
          seenBodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
          if (mode === "headers_match") {
            return new Response(
              '[2556x1179 rotation=90]\n- Button label="Continue" [60,600][1119,720]',
              {
                status: 200,
                headers: {
                  "Content-Type": "text/plain; charset=utf-8",
                  "X-Tea-Active-App": "com.example.Demo",
                  "X-Tea-Width": "2556",
                  "X-Tea-Height": "1179",
                },
              },
            );
          }
          if (mode === "headers_empty") {
            return new Response("", {
              status: 200,
              headers: {
                "Content-Type": "text/plain; charset=utf-8",
                "X-Tea-Active-App": "com.example.Demo",
                "X-Tea-Width": "1179",
                "X-Tea-Height": "2556",
              },
            });
          }
          if (mode === "partial_headers_fallback") {
            return new Response(
              '[1179x2556 rotation=0]\n- Button label="Continue" [60,600][1119,720]',
              {
                status: 200,
                headers: {
                  "X-Tea-Active-App": "   ",
                  "X-Tea-Width": "1179",
                },
              },
            );
          }
          if (mode === "fallback_match") {
            return new Response(
              '[1179x2556 rotation=0]\n- Button label="Continue" [60,600][1119,720]',
              { status: 200 },
            );
          }
          return new Response("", { status: 200 });
        }
        return baseFetch(input, init);
      }) as typeof globalThis.fetch,
    });

    const { connection } = await provider.prepare();
    try {
      const matched = await provider.findElements(connection, {
        selector: { label: "Continue" },
        visible_only: true,
      });
      expect(matched).toEqual({
        matches: '[2556x1179 rotation=90]\n- Button label="Continue" [60,600][1119,720]',
        page: "com.example.Demo",
        geometry: { width: 2556, height: 1179 },
      });
      expect(seenBodies[0]).toEqual({ selector: { label: "Continue" }, visible_only: true });

      mode = "headers_empty";
      const zeroWithHeaders = await provider.findElements(connection, {
        selector: { label: "Missing" },
      });
      expect(zeroWithHeaders).toEqual({
        matches: "",
        page: "com.example.Demo",
        geometry: { width: 1179, height: 2556 },
      });

      mode = "partial_headers_fallback";
      const partialFallback = await provider.findElements(connection, {
        selector: { label: "Continue" },
      });
      expect(partialFallback).toEqual({
        matches: '[1179x2556 rotation=0]\n- Button label="Continue" [60,600][1119,720]',
        page: null,
        geometry: { width: 1179, height: 2556 },
      });

      mode = "fallback_match";
      const fallbackMatch = await provider.findElements(connection, {
        selector: { label: "Continue" },
      });
      expect(fallbackMatch).toEqual({
        matches: '[1179x2556 rotation=0]\n- Button label="Continue" [60,600][1119,720]',
        geometry: { width: 1179, height: 2556 },
      });
      expect("page" in fallbackMatch).toBe(false);

      mode = "fallback_empty";
      const fallbackEmpty = await provider.findElements(connection, {
        selector: { label: "Missing" },
      });
      expect(fallbackEmpty).toEqual({
        matches: "",
        geometry: null,
      });
      expect("page" in fallbackEmpty).toBe(false);
    } finally {
      await provider.dispose(connection);
    }
  });

  it("drainBufferedUiSignals drains buffered /state events with zero HTTP fetches and returns null once empty", async () => {
    let stateCalls = 0;
    const harness = createMockSimHarness();
    const baseFetch = harness.deps.fetch;
    const provider = new IosSimulatorProvider({
      ...harness.deps,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const pathname = new URL(String(input)).pathname;
        if (pathname === "/state") {
          stateCalls += 1;
          return new Response(
            JSON.stringify({
              ok: true,
              now_epoch_ms: 1700000001234,
              keyboard_visible: true,
              active_app: "com.example.Demo",
              events: [
                {
                  epoch_ms: 1700000001200,
                  kind: "notification",
                  text: "Buffered banner",
                  pkg: "com.apple.MobileSMS",
                },
              ],
            }),
            { status: 200 },
          );
        }
        return baseFetch(input, init);
      }) as typeof globalThis.fetch,
    });
    const { connection } = await provider.prepare();
    try {
      // Initially empty
      expect(provider.drainBufferedUiSignals(connection)).toBeNull();
      expect(stateCalls).toBe(0);

      // page() triggers GET /state and buffers its drained events
      const activeApp = await provider.page(connection);
      expect(activeApp).toBe("com.example.Demo");
      expect(stateCalls).toBe(1);

      // drainBufferedUiSignals() returns buffered events with zero extra HTTP calls
      const drained = provider.drainBufferedUiSignals(connection);
      expect(stateCalls).toBe(1);
      expect(drained).not.toBeNull();
      expect(drained?.nowEpochMs).toBe(1700000001234);
      expect(drained?.keyboardVisible).toBe(true);
      expect(drained?.activeApp).toBe("com.example.Demo");
      expect(drained?.events).toHaveLength(1);
      expect(drained?.events[0]?.detail).toBe('[com.apple.MobileSMS] "Buffered banner"');

      // Second drain is empty (no duplicate replay)
      expect(provider.drainBufferedUiSignals(connection)).toBeNull();
      expect(stateCalls).toBe(1);
    } finally {
      await provider.dispose(connection);
    }
  });
});
