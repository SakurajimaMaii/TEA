import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentAbortSignal, runWithAbortSignal } from "../src/abort.js";
import {
  type DevicectlAppEntry,
  DevicectlClient,
  type DeviceCrashFile,
  type DeviceLockState,
  type PhysicalIosDevice,
} from "../src/device/ios/device/devicectl.js";
import {
  type IosDeviceConnection,
  IosDeviceProvider,
  type IosDeviceProviderDeps,
} from "../src/device/ios/device/device-provider.js";
import {
  type ResignedRunnerResult,
  parsePlistXml,
} from "../src/device/ios/device/resigner.js";
import { UsbmuxForwarder } from "../src/device/ios/device/usbmuxd.js";
import type { IosSpawnedProcess } from "../src/device/ios/process.js";
import { DeviceError, emptyEnvBaseline } from "../src/device/types.js";
import { errorDetail } from "../src/failure.js";

const SYNTHETIC_CORE_ID = "11111111-2222-3333-4444-555555555555";
const SYNTHETIC_UDID = "00008030-0000000000000001";
const SYNTHETIC_CORE_ID_2 = "66666666-7777-8888-9999-000000000002";
const SYNTHETIC_UDID_2 = "00008030-0000000000000002";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

function makeDevice(overrides?: Partial<PhysicalIosDevice>): PhysicalIosDevice {
  return {
    identifier: SYNTHETIC_CORE_ID,
    udid: SYNTHETIC_UDID,
    name: "Lab iPhone",
    osVersion: "26.1",
    osMajorVersion: 26,
    tunnelState: "connected",
    pairingState: "paired",
    developerModeStatus: "enabled",
    ddiServicesAvailable: true,
    transportType: "wired",
    ...overrides,
  };
}

function makeResignedResult(signedAppPath: string, overrides?: Partial<ResignedRunnerResult>): ResignedRunnerResult {
  return {
    signedAppPath,
    runnerBundleId: "com.acme.tea-helper.xctrunner",
    helperBundleIds: [
      "com.acme.tea-helper.xctrunner",
      "dev.tea.helper.uitests",
      "dev.tea.helper.uitests.xctrunner",
      "dev.tea.helper.host",
      "dev.tea.ioshelper.uitests",
      "dev.tea.ioshelper.uitests.xctrunner",
      "dev.tea.ioshelper.host",
    ],
    cacheKey: "abc1234567890def01234567",
    reusedCache: false,
    ipaSha256: "deadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567",
    profile: {
      uuid: "aaaa1111-2222-3333-4444-555555555555",
      name: "Acme Dev Wildcard",
      appIdPrefix: "TEAM123456",
      bundlePattern: "com.acme.*",
      teamId: "TEAM123456",
      getTaskAllow: true,
      developerCertSha1s: ["0123456789ABCDEF0123456789ABCDEF01234567"],
      provisionedDevices: [SYNTHETIC_UDID],
      provisionsAllDevices: false,
      expirationEpochMs: Date.parse("2030-01-01T00:00:00Z"),
      filePath: "/Users/dev/Library/Developer/Xcode/UserData/Provisioning Profiles/acme.mobileprovision",
    },
    certSha1: "0123456789ABCDEF0123456789ABCDEF01234567",
    certName: "Apple Development: Dev User (TEAM123456)",
    discoverySource: "auto-scanned",
    scannedDirectories: [
      "/Users/dev/Library/Developer/Xcode/UserData/Provisioning Profiles",
    ],
    totalCandidateFiles: 3,
    skippedProfiles: {
      expired: 1,
      udidMismatch: 1,
      noMatchingCert: 0,
      appStoreOrNoDevices: 0,
      parseFailed: 0,
      duplicateUuid: 0,
    },
    applicationIdentifier: "TEAM123456.com.acme.tea-helper.xctrunner",
    ...overrides,
  };
}

class FakeSpawnedProcess extends EventEmitter implements IosSpawnedProcess {
  pid = 7777;
  killed = false;
  exitCode: number | null = null;
  stdout = new EventEmitter() as unknown as NodeJS.ReadableStream;
  stderr = new EventEmitter() as unknown as NodeJS.ReadableStream;
  readonly killSignals: Array<NodeJS.Signals | number | undefined> = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killSignals.push(signal);
    this.exitCode = 0;
    this.emit("exit", 0, signal ?? null);
    return true;
  }
}

function makeFakeJpeg(): Buffer {
  // Minimal valid JPEG SOI + SOF0 (1179 x 2556) + EOI
  const sof = Buffer.alloc(13);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(11, 2);
  sof[4] = 8;
  sof.writeUInt16BE(2556, 5);
  sof.writeUInt16BE(1179, 7);
  sof[9] = 1;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([0xff, 0xd9])]);
}

function makeDeviceIpsFixture(opts: {
  bundleId: string;
  pid: number;
  captureTime: string;
  platform: number;
  watchdog?: boolean;
}): string {
  const header = {
    app_name: "ShopApp",
    timestamp: opts.captureTime,
    platform: opts.platform,
    bundleID: opts.bundleId,
    bug_type: "309",
    os_version: "iPhone OS 26.1 (23B100)",
    name: "ShopApp",
  };
  const payload: Record<string, unknown> = {
    version: 2,
    pid: opts.pid,
    procName: "ShopApp",
    procPath: "/private/var/containers/Bundle/Application/APP/ShopApp.app/ShopApp",
    bundleInfo: { CFBundleIdentifier: opts.bundleId },
    captureTime: opts.captureTime,
    faultingThread: 0,
    usedImages: [{ name: "ShopApp", base: 4300000000 }],
    threads: [
      {
        triggered: true,
        frames: [{ imageIndex: 0, symbol: "-[ShopVC crash]", symbolLocation: 12 }],
      },
    ],
    ...(opts.watchdog
      ? {
          termination: {
            code: 0x8badf00d,
            reasons: ["scene-update watchdog transgression"],
          },
        }
      : {
          exception: { type: "EXC_BAD_ACCESS", signal: "SIGSEGV" },
        }),
  };
  return `${JSON.stringify(header)}\n${JSON.stringify(payload)}\n`;
}

function createHarness(opts?: {
  devices?: PhysicalIosDevice[];
  lockState?: DeviceLockState;
  apps?: DevicectlAppEntry[];
  crashFiles?: DeviceCrashFile[];
  crashFileBodies?: Map<string, string>;
  env?: NodeJS.ProcessEnv;
  createIpa?: boolean;
  resignCacheHit?: boolean;
  resignOverrides?: Partial<ResignedRunnerResult>;
  pingEpochMs?: number;
  pingSucceeds?: boolean;
  hasInstalledApp?: boolean;
}) {
  const root = makeTempDir("tea-ios-device-test-");
  const homeDir = path.join(root, "home");
  const tempDir = path.join(root, "tmp");
  const cwd = path.join(root, "repo");
  const signedAppPath = path.join(root, "resigned", "TeaHelperUITests-Runner.app");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  fs.mkdirSync(path.join(signedAppPath, "PlugIns", "TeaHelperUITests.xctest"), {
    recursive: true,
  });

  const defaultIpaPath = path.join(
    cwd,
    "apps",
    "ios-helper",
    "build",
    "device",
    "TeaHelper-unsigned-arm64.ipa",
  );
  if (opts?.createIpa !== false) {
    fs.mkdirSync(path.dirname(defaultIpaPath), { recursive: true });
    fs.writeFileSync(defaultIpaPath, "UNSIGNED-IPA-BYTES");
  }

  const events: string[] = [];
  const fetchCalls: Array<{ url: string; method: string; body?: string; token?: string | null }> = [];
  const launchedProcesses: Array<{ device: string; bundleId: string; opts: unknown }> = [];
  const terminatedPids: number[] = [];
  const terminatedByNameCalls: Array<{ device: string; executableName: string }> = [];
  const copiedCrashSources: string[] = [];
  const installedApps: string[] = [];
  const spawnedCmds: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv; xctestrunXml?: string }> = [];
  let forwarderClosed = false;

  const devicectl = {
    listDevices: vi.fn(async () => opts?.devices ?? [makeDevice()]),
    getLockState: vi.fn(async () => opts?.lockState ?? { passcodeRequired: false, unlockedSinceBoot: true }),
    installApp: vi.fn(async (_device: string, appPath: string) => {
      installedApps.push(appPath);
    }),
    hasInstalledApp: vi.fn(async () => opts?.hasInstalledApp ?? true),
    listApps: vi.fn(async () => opts?.apps ?? []),
    launchProcess: vi.fn(async (device: string, bundleId: string, launchOpts?: unknown) => {
      launchedProcesses.push({ device, bundleId, opts: launchOpts });
      return { pid: 5511 };
    }),
    terminateProcess: vi.fn(async (_device: string, pid: number) => {
      events.push("terminate-runner");
      terminatedPids.push(pid);
    }),
    terminateProcessesByName: vi.fn(async (device: string, executableName: string) => {
      events.push(`cleanup-stale:${executableName}`);
      terminatedByNameCalls.push({ device, executableName });
      return 0;
    }),
    listCrashFiles: vi.fn(async () => opts?.crashFiles ?? []),
    copyCrashFile: vi.fn(async (_device: string, relativePath: string, destPath: string) => {
      copiedCrashSources.push(relativePath);
      const body = opts?.crashFileBodies?.get(relativePath) ?? "";
      await fsp.mkdir(path.dirname(destPath), { recursive: true });
      await fsp.writeFile(destPath, body, "utf8");
    }),
  } as unknown as DevicectlClient;

  const usbmux = {
    start: vi.fn(async (_udid: string, _devicePort: number) => ({
      localPort: 45123,
      deviceId: 42,
      close: async () => {
        events.push("usbmux-close");
        forwarderClosed = true;
      },
    })),
  } as unknown as UsbmuxForwarder;

  const checkResignedRunner = vi.fn(async () => {
    const res = makeResignedResult(signedAppPath, { reusedCache: true, ...opts?.resignOverrides });
    if (opts?.resignCacheHit === false) {
      return {
        hit: false as const,
        cacheKey: res.cacheKey,
        cacheDir: path.dirname(signedAppPath),
        metaPath: path.join(path.dirname(signedAppPath), "resign-meta.json"),
        ipaSha256: res.ipaSha256,
        resolved: {
          profile: res.profile,
          certSha1: res.certSha1,
          certName: res.certName,
          discoverySource: res.discoverySource,
          scannedDirectories: res.scannedDirectories,
          totalCandidateFiles: res.totalCandidateFiles,
          skipped: res.skippedProfiles,
        },
        derived: {
          bundleId: res.runnerBundleId,
          applicationIdentifier: res.applicationIdentifier,
          entitlementsXml: "<plist/>",
        },
      };
    }
    return {
      hit: true as const,
      result: res,
    };
  });

  const fakeProcess = new FakeSpawnedProcess();
  const origKill = fakeProcess.kill.bind(fakeProcess);
  fakeProcess.kill = (sig) => {
    events.push("terminate-runner");
    return origKill(sig);
  };

  const spawn = vi.fn((command: string, args: readonly string[], spawnOpts?: { env?: NodeJS.ProcessEnv }) => {
    const xctestrunIdx = args.indexOf("-xctestrun");
    let xctestrunXml: string | undefined;
    if (xctestrunIdx >= 0 && args[xctestrunIdx + 1]) {
      xctestrunXml = fs.readFileSync(args[xctestrunIdx + 1]!, "utf8");
    }
    events.push("spawn-xcodebuild");
    spawnedCmds.push({ command, args: [...args], env: spawnOpts?.env, xctestrunXml });
    return fakeProcess;
  });

  const pingEpochMs = opts?.pingEpochMs ?? 1_700_000_099_999;
  const pingSucceeds = opts?.pingSucceeds ?? true;
  const jpegBytes = makeFakeJpeg();

  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : undefined;
    fetchCalls.push({ url, method, body, token: headers.get("X-Tea-Token") });

    const pathname = new URL(url).pathname;
    if (pathname === "/ping") {
      if (!pingSucceeds) {
        return new Response("not ready", { status: 503 });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          service: "tea-helper",
          scale: 3,
          width_pt: 393,
          height_pt: 852,
          now_epoch_ms: pingEpochMs,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (pathname === "/screenshot") {
      return new Response(jpegBytes, {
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
      const parsed = JSON.parse(body ?? "{}") as { text?: string };
      return new Response(
        JSON.stringify({
          ok: true,
          detail: `clipboard dispatched (${(parsed.text ?? "").length} chars)`,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (pathname === "/open_url" || pathname === "/terminate_app") {
      return new Response(JSON.stringify({ ok: true, detail: "ok" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (pathname === "/landing") {
      events.push("http:/landing");
      return new Response(JSON.stringify({ ok: true, detail: "landing" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (pathname === "/tree") {
      return new Response(
        '[1179x2556 rotation=0]\n- Application app-id="com.example.shop" [0,0][1179,2556]',
        {
          status: 200,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "X-Tea-Active-App": "com.example.shop",
          },
        },
      );
    }
    if (pathname === "/state") {
      return new Response(
        JSON.stringify({
          ok: true,
          active_app: "com.example.shop",
          now_epoch_ms: pingEpochMs + 500,
          keyboard_visible: false,
          events: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as unknown as typeof globalThis.fetch;

  const deps: Partial<IosDeviceProviderDeps> = {
    devicectl,
    usbmux,
    checkResignedRunner,
    spawn,
    fetch: fetchImpl,
    sleep: async () => {},
    homeDir: () => homeDir,
    tempDir: () => tempDir,
    cwd: () => cwd,
    helperRootDir: () => path.join(cwd, "apps", "ios-helper"),
    env: () => opts?.env ?? {},
    pingAttempts: 2,
    pingIntervalMs: 1,
  };

  const provider = new IosDeviceProvider(deps);
  return {
    provider,
    root,
    homeDir,
    tempDir,
    cwd,
    signedAppPath,
    defaultIpaPath,
    devicectl,
    usbmux,
    checkResignedRunner,
    spawn,
    fakeProcess,
    events,
    fetchCalls,
    launchedProcesses,
    terminatedPids,
    terminatedByNameCalls,
    copiedCrashSources,
    installedApps,
    spawnedCmds,
    isForwarderClosed: () => forwarderClosed,
  };
}

describe("IosDeviceProvider", () => {
  it("prepares iOS 26 device via devicectl launch without token or setupNotes and captures real device clock", async () => {
    const h = createHarness({ pingEpochMs: 1_700_000_099_999 });
    expect(h.provider.platform).toBe("ios-device");
    expect(h.provider.capabilities()).toEqual({
      platform: "ios-device",
      supportedKeys: ["home", "enter", "backspace"],
      supportsAppEntry: false,
      supportsInputAppend: false,
      supportsElementRef: true,
    });

    const prepared = await h.provider.prepare();
    const conn = prepared.connection as IosDeviceConnection;

    expect(conn.serial).toBe(SYNTHETIC_UDID);
    expect(conn.udid).toBe(SYNTHETIC_UDID);
    expect(conn.coreDeviceId).toBe(SYNTHETIC_CORE_ID);
    expect(conn.token).toBeUndefined();
    expect(conn.port).toBe(45123);
    expect(conn.runnerBundleId).toBe("com.acme.tea-helper.xctrunner");
    expect(conn.runnerPid).toBe(5511);
    expect("setupNotes" in prepared).toBe(false);

    // Real device clock from /ping now_epoch_ms, NOT host Date.now()
    expect(await h.provider.deviceEpochMs(conn)).toBe(1_700_000_099_999);

    // Atomic tree() captures foreground app directly from X-Tea-Active-App header without X-Tea-Token
    expect(await h.provider.tree(conn)).toEqual({
      tree: '[1179x2556 rotation=0]\n- Application app-id="com.example.shop" [0,0][1179,2556]',
      page: "com.example.shop",
    });
    expect(h.fetchCalls.every((c) => c.token === null)).toBe(true);

    // Launched via devicectl --no-activate without token env vars, zero xcodebuild spawn
    expect(h.spawnedCmds).toHaveLength(0);
    expect(h.installedApps).toHaveLength(0);
    expect(h.launchedProcesses).toHaveLength(1);
    expect(h.launchedProcesses[0]!.bundleId).toBe("com.acme.tea-helper.xctrunner");
    expect(h.launchedProcesses[0]!.opts).toEqual({
      terminateExisting: true,
      activate: false,
      env: {
        TEA_HELPER_PORT: "18889",
        TEST_RUNNER_TEA_HELPER_PORT: "18889",
      },
    });

    await h.provider.dispose(conn);
  });

  it("auto-dispatches iOS 27+ to zero-compile .xctestrun with keepNever, no token, and stale runner cleanup", async () => {
    const h = createHarness({
      devices: [makeDevice({ osVersion: "27.0", osMajorVersion: 27 })],
    });

    const prepared = await h.provider.prepare();
    const conn = prepared.connection as IosDeviceConnection;

    // Must clean up stale runner BEFORE spawning xcodebuild
    expect(h.terminatedByNameCalls).toEqual([
      { device: SYNTHETIC_CORE_ID, executableName: "TeaHelperUITests-Runner" },
    ]);
    expect(h.events.indexOf("cleanup-stale:TeaHelperUITests-Runner")).toBeLessThan(
      h.events.indexOf("spawn-xcodebuild"),
    );

    // Must NOT use devicectl process launch on iOS 27+
    expect(h.launchedProcesses).toHaveLength(0);
    expect(h.spawnedCmds).toHaveLength(1);
    const spawnCall = h.spawnedCmds[0]!;
    expect(spawnCall.command).toBe("xcodebuild");
    expect(spawnCall.args).toContain("test-without-building");
    expect(spawnCall.args).toContain(`platform=iOS,id=${SYNTHETIC_UDID}`);
    expect(spawnCall.args).toContain("-only-testing:TeaHelperUITests/TeaHelperUITests/testRunner");
    expect(spawnCall.env?.TEST_RUNNER_TEA_HELPER_PORT).toBe("18889");
    expect(spawnCall.env?.TEST_RUNNER_TEA_HELPER_TOKEN).toBeUndefined();

    // Generated .xctestrun points directly at resigned .app and PlugIns/*.xctest, sets both keepNever, and omits token env vars
    expect(spawnCall.xctestrunXml).toBeDefined();
    expect(spawnCall.xctestrunXml).not.toContain("TeaIosHelper");
    expect(spawnCall.xctestrunXml).not.toContain("TeaHelperHost");
    expect(spawnCall.xctestrunXml).not.toContain("UITargetAppPath");
    expect(spawnCall.xctestrunXml).not.toContain("TEA_HELPER_TOKEN");

    const parsed = parsePlistXml(spawnCall.xctestrunXml!) as Record<string, unknown>;
    const configs = parsed.TestConfigurations as Array<Record<string, unknown>>;
    const targets = configs[0]!.TestTargets as Array<Record<string, unknown>>;
    expect(targets[0]!.BlueprintName).toBe("TeaHelperUITests");
    expect(targets[0]!.ProductModuleName).toBe("TeaHelperUITests");
    expect(targets[0]!.SystemAttachmentLifetime).toBe("keepNever");
    expect(targets[0]!.UserAttachmentLifetime).toBe("keepNever");
    expect(targets[0]!.OnlyTestIdentifiers).toEqual(["TeaHelperUITests/testRunner"]);
    expect(targets[0]!.TestHostPath).toBe(h.signedAppPath);
    expect(targets[0]!.TestBundlePath).toBe(
      path.join(h.signedAppPath, "PlugIns", "TeaHelperUITests.xctest"),
    );
    expect(targets[0]!.TestHostBundleIdentifier).toBe("com.acme.tea-helper.xctrunner");
    expect(targets[0]!.IsXCTRunnerHostedTestBundle).toBe(true);
    expect(targets[0]!.TestTimeoutsEnabled).toBe(false);
    expect(targets[0]!.EnvironmentVariables).toEqual({
      TEA_HELPER_PORT: "18889",
      TEST_RUNNER_TEA_HELPER_PORT: "18889",
    });

    // Verify xctestrun temp dir exists before dispose and dispose awaits runner exit BEFORE closing forwarder and removing temp dir
    expect(conn.xctestrunTempDir).toBeDefined();
    expect(fs.existsSync(conn.xctestrunTempDir!)).toBe(true);
    h.events.length = 0;
    h.fakeProcess.kill = (sig) => {
      h.fakeProcess.killed = true;
      h.fakeProcess.killSignals.push(sig);
      h.events.push("sigterm-sent");
      setTimeout(() => {
        h.events.push("runner-exited");
        h.fakeProcess.exitCode = 0;
        h.fakeProcess.emit("exit", 0, sig ?? null);
      }, 25);
      return true;
    };
    await h.provider.dispose(conn);
    expect(h.events).toEqual(["http:/landing", "sigterm-sent", "runner-exited", "usbmux-close"]);
    expect(fs.existsSync(conn.xctestrunTempDir!)).toBe(false);
  });

  it("enforces preflight guards (missing/multi device, pairing, developer mode, locked, missing .ipa) and rolls back on ping failure", async () => {
    // 1. No devices
    await expect(createHarness({ devices: [] }).provider.prepare()).rejects.toThrow(
      /No physical iOS device/i,
    );

    // 2. Multiple connected devices -> lists candidates
    await expect(
      createHarness({
        devices: [
          makeDevice({ name: "Phone A", udid: SYNTHETIC_UDID, identifier: SYNTHETIC_CORE_ID }),
          makeDevice({ name: "Phone B", udid: SYNTHETIC_UDID_2, identifier: SYNTHETIC_CORE_ID_2 }),
        ],
      }).provider.prepare(),
    ).rejects.toThrow(/Phone A.*Phone B/s);

    // 3. Unpaired device
    await expect(
      createHarness({ devices: [makeDevice({ pairingState: "unpaired" })] }).provider.prepare(),
    ).rejects.toThrow(/paired|Trust/i);

    // 4. Developer Mode disabled
    await expect(
      createHarness({
        devices: [makeDevice({ developerModeStatus: "disabled" })],
      }).provider.prepare(),
    ).rejects.toThrow(/Developer Mode/i);

    // 5. Device locked (passcodeRequired) -> device_locked error before resign check
    const lockedHarness = createHarness({
      lockState: { passcodeRequired: true, unlockedSinceBoot: true },
    });
    await expect(lockedHarness.provider.prepare()).rejects.toMatchObject({
      code: "device_locked",
    });
    expect(lockedHarness.checkResignedRunner).not.toHaveBeenCalled();

    // 6. Not unlocked since boot -> device_locked error
    const bootLockedHarness = createHarness({
      lockState: { passcodeRequired: false, unlockedSinceBoot: false },
    });
    await expect(bootLockedHarness.provider.prepare()).rejects.toMatchObject({
      code: "device_locked",
    });

    // 7. Missing unsigned .ipa -> helper_setup_required (NEVER compiles or installs inside preflight)
    const noIpaHarness = createHarness({ createIpa: false });
    await expect(noIpaHarness.provider.prepare()).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(DeviceError);
      const de = err as DeviceError;
      expect(de.code).toBe("helper_setup_required");
      expect(de.message).toContain("build-device-unsigned.sh");
      expect(de.message).toContain('runHelperSetup({ platform: "ios-device"');
      expect(de.message).not.toContain("setup-helper.mjs --platform ios-device");
      return true;
    });
    expect(noIpaHarness.spawnedCmds).toHaveLength(0);
    expect(noIpaHarness.installedApps).toHaveLength(0);

    // 7b. Uncached resign -> helper_setup_required (never codesigns inside preflight)
    const uncachedHarness = createHarness({ resignCacheHit: false });
    await expect(uncachedHarness.provider.prepare()).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(DeviceError);
      const de = err as DeviceError;
      expect(de.code).toBe("helper_setup_required");
      expect(de.message).toMatch(/not cached yet/);
      expect(de.message).toContain('runHelperSetup({ platform: "ios-device"');
      expect(de.message).not.toContain("setup-helper.mjs --platform ios-device");
      return true;
    });
    expect(uncachedHarness.installedApps).toHaveLength(0);

    // 7c. Cached resign but not installed on device -> helper_setup_required (never installs inside preflight)
    const notInstalledHarness = createHarness({ hasInstalledApp: false });
    await expect(notInstalledHarness.provider.prepare()).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(DeviceError);
      const de = err as DeviceError;
      expect(de.code).toBe("helper_setup_required");
      expect(de.message).toMatch(/not installed/);
      expect(de.message).toContain('runHelperSetup({ platform: "ios-device"');
      expect(de.message).not.toContain("setup-helper.mjs --platform ios-device");
      return true;
    });
    expect(notInstalledHarness.installedApps).toHaveLength(0);

    // 8. /ping failure -> full rollback (close usbmuxd forwarder + terminate Runner)
    const pingFailHarness = createHarness({ pingSucceeds: false });
    await expect(pingFailHarness.provider.prepare()).rejects.toBeInstanceOf(DeviceError);
    expect(pingFailHarness.isForwarderClosed()).toBe(true);
    expect(pingFailHarness.terminatedPids).toEqual([5511]);
  });

  it("routes shot, setClipboard, apps filtering, launch, stop, and openUrl properly", async () => {
    const h = createHarness({
      apps: [
        {
          bundleIdentifier: "com.acme.tea-helper.xctrunner",
          name: "Runner",
          isRemovable: true,
          isHidden: false,
          isAppClip: false,
          isDeveloper: true,
        },
        {
          bundleIdentifier: "dev.tea.helper.uitests",
          name: "TeaHelper",
          isRemovable: true,
          isHidden: false,
          isAppClip: false,
          isDeveloper: true,
        },
        {
          bundleIdentifier: "dev.tea.ioshelper.uitests",
          name: "LegacyHelper",
          isRemovable: true,
          isHidden: false,
          isAppClip: false,
          isDeveloper: true,
        },
        {
          bundleIdentifier: "com.example.shop",
          name: "Shop",
          isRemovable: true,
          isHidden: false,
          isAppClip: false,
          isDeveloper: true,
        },
        {
          bundleIdentifier: "com.apple.Preferences",
          name: "Settings",
          isRemovable: false,
          isHidden: false,
          isAppClip: false,
          isDeveloper: false,
        },
      ],
    });

    const { connection } = await h.provider.prepare();

    const frame = await h.provider.shot(connection);
    expect(frame.meta).toEqual({ width: 1179, height: 2556, format: "jpeg" });
    expect(h.fetchCalls.some((c) => c.url.includes("/screenshot?quality=80"))).toBe(true);

    const clip = await h.provider.setClipboard(connection, "secret-token");
    expect(clip).toBe("clipboard dispatched (12 chars)");
    const clipReq = h.fetchCalls.find((c) => c.url.endsWith("/clipboard"));
    expect(clipReq?.method).toBe("POST");
    expect(JSON.parse(clipReq?.body ?? "{}")).toEqual({ text: "secret-token" });

    // apps(false): filters out dynamically resigned runner, dev.tea.helper.*, legacy dev.tea.ioshelper.*, and com.apple.*
    const userApps = await h.provider.apps(connection, false);
    expect(userApps).toEqual([{ appId: "com.example.shop", name: "Shop" }]);

    // apps(true): includes system apps, still filters out helper/runner bundle IDs
    const allApps = await h.provider.apps(connection, true);
    expect(allApps).toEqual([
      { appId: "com.apple.Preferences", name: "Settings" },
      { appId: "com.example.shop", name: "Shop" },
    ]);

    // launch routes through devicectl with activate: true
    expect(await h.provider.launch(connection, "com.example.shop")).toBe("com.example.shop");
    expect(h.launchedProcesses.at(-1)).toEqual({
      device: SYNTHETIC_CORE_ID,
      bundleId: "com.example.shop",
      opts: { activate: true },
    });
    await expect(
      h.provider.launch(connection, "com.example.shop", "MainActivity"),
    ).rejects.toThrow(/entry/i);

    // stop routes through POST /terminate_app
    await h.provider.stop(connection, "com.example.shop");
    const stopReq = h.fetchCalls.find((c) => c.url.endsWith("/terminate_app"));
    expect(JSON.parse(stopReq?.body ?? "{}")).toEqual({ app_id: "com.example.shop" });

    // openUrl routes through POST /open_url
    expect(await h.provider.openUrl(connection, "https://example.com/cart")).toBe(
      "https://example.com/cart",
    );
    const urlReq = h.fetchCalls.find((c) => c.url.endsWith("/open_url"));
    expect(JSON.parse(urlReq?.body ?? "{}")).toEqual({ url: "https://example.com/cart" });

    await h.provider.dispose(connection);
  });

  it("incrementally copies new .ips files and parses platform=2 crashes & watchdogs using device clock", async () => {
    // Deliberately set device clock in 2020 to prove zero dependence on host Date.now()
    const deviceWatermarkMs = Date.parse("2020-05-01T10:00:00Z");
    const crashTime = "2020-05-01 10:00:05.00 +0000";
    const watchdogTime = "2020-05-01 10:00:08.00 +0000";

    const crashBodies = new Map<string, string>([
      [
        "ShopApp-crash.ips",
        makeDeviceIpsFixture({
          bundleId: "com.example.shop",
          pid: 301,
          captureTime: crashTime,
          platform: 2,
        }),
      ],
      [
        "ShopApp-watchdog.ips",
        makeDeviceIpsFixture({
          bundleId: "com.example.shop",
          pid: 302,
          captureTime: watchdogTime,
          platform: 2,
          watchdog: true,
        }),
      ],
      [
        "Sim-ignored.ips",
        makeDeviceIpsFixture({
          bundleId: "com.example.shop",
          pid: 303,
          captureTime: crashTime,
          platform: 7,
        }),
      ],
    ]);

    const h = createHarness({
      pingEpochMs: deviceWatermarkMs,
      crashFiles: [
        {
          name: "Old-before-session.ips",
          relativePath: "Old-before-session.ips",
          modifiedEpochMs: deviceWatermarkMs - 120_000,
        },
        {
          name: "ShopApp-crash.ips",
          relativePath: "ShopApp-crash.ips",
          modifiedEpochMs: deviceWatermarkMs + 5_000,
        },
        {
          name: "ShopApp-watchdog.ips",
          relativePath: "ShopApp-watchdog.ips",
          modifiedEpochMs: deviceWatermarkMs + 8_000,
        },
        {
          name: "Sim-ignored.ips",
          relativePath: "Sim-ignored.ips",
          modifiedEpochMs: deviceWatermarkMs + 6_000,
        },
      ],
      crashFileBodies: crashBodies,
    });

    const { connection } = await h.provider.prepare();

    const crashes = await h.provider.pollCrashes(connection, deviceWatermarkMs);
    expect(crashes.reports).toHaveLength(1);
    expect(crashes.reports[0]!.app).toBe("com.example.shop");
    expect(crashes.reports[0]!.pid).toBe(301);

    const sysEvents = await h.provider.pollSystemEvents(
      connection,
      deviceWatermarkMs,
      new Set(["com.example.shop"]),
      "com.example.shop",
      emptyEnvBaseline(),
    );
    expect(sysEvents.watchdogs).toHaveLength(1);
    expect(sysEvents.watchdogs![0]!.terminationCode).toBe("0x8badf00d");
    expect(sysEvents.watchdogs![0]!.pid).toBe(302);

    // Only new files were copied (not the pre-session file), and a repeat poll does not re-copy them
    expect(h.copiedCrashSources).toEqual([
      "ShopApp-crash.ips",
      "Sim-ignored.ips",
      "ShopApp-watchdog.ips",
    ]);
    await h.provider.pollCrashes(connection, deviceWatermarkMs);
    expect(h.copiedCrashSources).toHaveLength(3);

    await h.provider.dispose(connection);
  });

  it("disposes strictly in order: /landing -> terminate runner -> close usbmuxd -> remove temp dirs", async () => {
    const h = createHarness();
    const { connection } = await h.provider.prepare();
    const conn = connection as IosDeviceConnection;

    // Seed crashStagingDir so we can verify cleanup
    await fsp.mkdir(conn.crashStagingDir, { recursive: true });
    await fsp.writeFile(path.join(conn.crashStagingDir, "sample.ips"), "dummy");
    expect(fs.existsSync(conn.crashStagingDir)).toBe(true);

    await h.provider.dispose(conn);

    expect(h.events).toEqual(["http:/landing", "terminate-runner", "usbmux-close"]);
    expect(fs.existsSync(conn.crashStagingDir)).toBe(false);

    // Second dispose call must be an idempotent no-op
    await h.provider.dispose(conn);
    expect(h.events).toEqual(["http:/landing", "terminate-runner", "usbmux-close"]);
  });

  it("supports TEA_IOS_HELPER_IPA, skips reinstall on cache_hit + installed, and rolls back xctestrun temp dir on ping failure", async () => {
    const tmpIpaDir = makeTempDir("tea-explicit-ipa-");
    const explicitIpa = path.join(tmpIpaDir, "custom.ipa");
    await fsp.writeFile(explicitIpa, "EXPLICIT-IPA-BYTES");

    // 1. Explicit IPA + cache hit + already installed -> attaches cleanly without devicectl.installApp
    const cachedHarness = createHarness({
      createIpa: false,
      env: { TEA_IOS_HELPER_IPA: explicitIpa },
      resignOverrides: { reusedCache: true, discoverySource: "explicit" },
      hasInstalledApp: true,
    });
    const prepared = await cachedHarness.provider.prepare();
    expect(cachedHarness.installedApps).toHaveLength(0);
    expect(cachedHarness.checkResignedRunner).toHaveBeenCalledWith(
      expect.objectContaining({ ipaPath: explicitIpa }),
    );
    await cachedHarness.provider.dispose(prepared.connection);

    // 2. Explicit xctestrun mode + ping failure -> terminates spawned process, closes usbmuxd, removes temp xctestrun dir
    const failXctestrun = createHarness({
      env: { TEA_IOS_DEVICE_LAUNCH_MODE: "xctestrun" },
      pingSucceeds: false,
    });
    await expect(failXctestrun.provider.prepare()).rejects.toBeInstanceOf(DeviceError);
    expect(failXctestrun.fakeProcess.killed).toBe(true);
    expect(failXctestrun.isForwarderClosed()).toBe(true);
    const remainingTmp = await fsp.readdir(failXctestrun.tempDir);
    expect(remainingTmp.filter((name) => name.startsWith("tea-ios-xctestrun-"))).toEqual([]);

    // 3. Invalid TEA_IOS_DEVICE_LAUNCH_MODE -> invalid_argument
    const badMode = createHarness({ env: { TEA_IOS_DEVICE_LAUNCH_MODE: "bogus" } });
    await expect(badMode.provider.prepare()).rejects.toMatchObject({
      code: "invalid_argument",
    });

    // 4. Disconnected tunnel -> device_unreachable
    const disconnected = createHarness({
      devices: [makeDevice({ tunnelState: "disconnected" })],
    });
    await expect(disconnected.provider.prepare()).rejects.toMatchObject({
      code: "device_unreachable",
    });
  });

  it("does not lose earlier-watermark crash files when concurrent syncs have different watermarks", async () => {
    const earlierWatermark = Date.parse("2020-05-01T10:00:00Z");
    const laterWatermark = Date.parse("2020-05-01T10:05:00Z");

    const crashBodies = new Map<string, string>([
      [
        "EarlierCrash.ips",
        makeDeviceIpsFixture({
          bundleId: "com.example.shop",
          pid: 401,
          captureTime: "2020-05-01 10:01:00.00 +0000",
          platform: 2,
        }),
      ],
      [
        "LaterWatchdog.ips",
        makeDeviceIpsFixture({
          bundleId: "com.example.shop",
          pid: 402,
          captureTime: "2020-05-01 10:06:00.00 +0000",
          platform: 2,
          watchdog: true,
        }),
      ],
    ]);

    const h = createHarness({
      pingEpochMs: earlierWatermark,
      crashFiles: [
        {
          name: "EarlierCrash.ips",
          relativePath: "EarlierCrash.ips",
          modifiedEpochMs: earlierWatermark + 60_000,
        },
        {
          name: "LaterWatchdog.ips",
          relativePath: "LaterWatchdog.ips",
          modifiedEpochMs: laterWatermark + 60_000,
        },
      ],
      crashFileBodies: crashBodies,
    });

    // Make listCrashFiles async-delayed so the two polls truly overlap in flight
    const origList = h.devicectl.listCrashFiles;
    h.devicectl.listCrashFiles = vi.fn(async (dev: string) => {
      await new Promise((r) => setTimeout(r, 15));
      return origList(dev);
    });

    const { connection } = await h.provider.prepare();

    // Launch larger-watermark pollSystemEvents FIRST, and overlapping smaller-watermark pollCrashes SECOND
    const [sysEvents, crashes] = await Promise.all([
      h.provider.pollSystemEvents(
        connection,
        laterWatermark,
        new Set(["com.example.shop"]),
        "com.example.shop",
        emptyEnvBaseline(),
      ),
      h.provider.pollCrashes(connection, earlierWatermark),
    ]);

    expect(sysEvents.watchdogs).toHaveLength(1);
    expect(sysEvents.watchdogs![0]!.pid).toBe(402);
    expect(crashes.reports).toHaveLength(1);
    expect(crashes.reports[0]!.pid).toBe(401);

    await h.provider.dispose(connection);
  });

  it("detaches AbortSignal during rollback/dispose, prevents crashStagingDir leak on dispose race, honors TEA_IOS_HELPER_DIR, and formats preflight failure codes cleanly", async () => {
    // 1. Aborted AbortSignal during prepare() rollback still executes terminateProcess without seeing an aborted signal
    const observedTerminateSignals: Array<boolean | undefined> = [];
    const ac = new AbortController();
    const rollbackHarness = createHarness({ pingSucceeds: false });
    const origTerminate = rollbackHarness.devicectl.terminateProcess;
    rollbackHarness.devicectl.terminateProcess = vi.fn(async (dev: string, pid: number) => {
      observedTerminateSignals.push(currentAbortSignal()?.aborted);
      return origTerminate(dev, pid);
    });
    const origStart = rollbackHarness.usbmux.start;
    rollbackHarness.usbmux.start = vi.fn(async (udid: string, port: number) => {
      const handle = await origStart(udid, port);
      ac.abort(new Error("cancelled"));
      return handle;
    });
    await expect(
      runWithAbortSignal(ac.signal, () => rollbackHarness.provider.prepare()),
    ).rejects.toBeInstanceOf(DeviceError);
    expect(rollbackHarness.terminatedPids).toEqual([5511]);
    expect(observedTerminateSignals).toEqual([undefined]);

    // 2. Concurrent crash sync + dispose never recreates crashStagingDir after dispose() finishes
    let releaseList!: () => void;
    const listGate = new Promise<void>((r) => {
      releaseList = r;
    });
    const raceHarness = createHarness({
      crashFiles: [
        {
          name: "RaceCrash.ips",
          relativePath: "RaceCrash.ips",
          modifiedEpochMs: Date.now(),
        },
      ],
      crashFileBodies: new Map([
        [
          "RaceCrash.ips",
          makeDeviceIpsFixture({
            bundleId: "com.example.shop",
            pid: 901,
            captureTime: "2020-05-01 10:01:00.00 +0000",
            platform: 2,
          }),
        ],
      ]),
    });
    const origListFiles = raceHarness.devicectl.listCrashFiles;
    raceHarness.devicectl.listCrashFiles = vi.fn(async (dev: string) => {
      await listGate;
      return origListFiles(dev);
    });
    const { connection: raceConn } = await raceHarness.provider.prepare();
    const pollPromise = raceHarness.provider.pollCrashes(raceConn, 0);
    const disposePromise = raceHarness.provider.dispose(raceConn);
    releaseList();
    await Promise.all([pollPromise, disposePromise]);
    expect(fs.existsSync(raceConn.crashStagingDir)).toBe(false);
    expect(raceHarness.copiedCrashSources).toHaveLength(0);

    // 3. TEA_IOS_HELPER_DIR locates unsigned .ipa outside cwd
    const extHelperDir = makeTempDir("tea-ext-helper-");
    const extIpa = path.join(extHelperDir, "build", "device", "TeaHelper-unsigned-arm64.ipa");
    fs.mkdirSync(path.dirname(extIpa), { recursive: true });
    fs.writeFileSync(extIpa, "EXT-IPA");
    const envHarness = createHarness({
      createIpa: false,
      env: { TEA_IOS_HELPER_DIR: extHelperDir },
    });
    const envProvider = new IosDeviceProvider({
      devicectl: envHarness.devicectl,
      usbmux: envHarness.usbmux,
      checkResignedRunner: envHarness.checkResignedRunner,
      spawn: envHarness.spawn,
      fetch: vi.fn(async () => new Response("no", { status: 503 })) as unknown as typeof globalThis.fetch,
      sleep: async () => {},
      homeDir: () => envHarness.homeDir,
      tempDir: () => envHarness.tempDir,
      cwd: () => envHarness.cwd,
      env: () => ({ TEA_IOS_HELPER_DIR: extHelperDir }),
      pingAttempts: 1,
      pingIntervalMs: 1,
    });
    const envRes = await envProvider.prepare().catch((e) => e);
    expect(envRes).toBeInstanceOf(DeviceError);
    expect((envRes as DeviceError).code).not.toBe("helper_setup_required");
    expect(envHarness.checkResignedRunner).toHaveBeenCalledWith(
      expect.objectContaining({ ipaPath: extIpa }),
    );

    // 4. All preflight error codes have concrete non-uiTree recovery hints in failure.ts
    for (const code of [
      "helper_setup_required",
      "device_locked",
      "device_not_paired",
      "developer_mode_disabled",
      "signing_identity_missing",
    ] as const) {
      const formatted = errorDetail(DeviceError.failure(code, "example detail"), "preflight");
      expect(formatted).toContain(`[${code}] op=preflight`);
      expect(formatted).not.toContain("tea.uiTree()");
    }
  });

  it("forwards isAccessibilityReady and tree (without target_app) over usbmuxd loopback and propagates HTTP 409 app_not_ready", async () => {
    const h = createHarness();
    const seenPaths: string[] = [];
    let readyFlag = false;
    const origFetch = h.provider["helperClient"]["fetchImpl"];
    const customFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/accessibility_ready") {
        seenPaths.push(`${parsed.pathname}${parsed.search}`);
        return new Response(
          JSON.stringify(
            readyFlag
              ? { ok: true, ready: true, app: "com.example.shop" }
              : {
                  ok: true,
                  ready: false,
                  app: null,
                  detail: "com.example.shop is still starting.",
                },
          ),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (parsed.pathname === "/tree") {
        seenPaths.push(`${parsed.pathname}${parsed.search}`);
        if (!readyFlag) {
          return new Response(
            JSON.stringify({
              ok: false,
              error: { code: "app_not_ready", message: "com.example.shop not ready." },
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          );
        }
      }
      return origFetch(input, init);
    }) as unknown as typeof globalThis.fetch;

    const provider = new IosDeviceProvider({
      devicectl: h.devicectl,
      usbmux: h.usbmux,
      checkResignedRunner: h.checkResignedRunner,
      spawn: h.spawn,
      fetch: customFetch,
      sleep: async () => {},
      homeDir: () => h.homeDir,
      tempDir: () => h.tempDir,
      cwd: () => h.cwd,
      helperRootDir: () => path.join(h.cwd, "apps", "ios-helper"),
      env: () => ({}),
      pingAttempts: 2,
      pingIntervalMs: 1,
    });

    const { connection } = await provider.prepare();
    try {
      expect(await provider.isAccessibilityReady(connection, "com.example.shop")).toEqual({
        ready: false,
        app: null,
        detail: "com.example.shop is still starting.",
      });
      await expect(provider.tree(connection, false)).rejects.toMatchObject({
        code: "app_not_ready",
      });

      readyFlag = true;
      expect(await provider.isAccessibilityReady(connection)).toEqual({
        ready: true,
        app: "com.example.shop",
      });
      const treeRes = await provider.tree(connection, true);
      expect(treeRes.page).toBe("com.example.shop");

      expect(seenPaths).toEqual([
        "/accessibility_ready?app_id=com.example.shop",
        "/tree",
        "/accessibility_ready",
        "/tree?system=1",
      ]);
    } finally {
      await provider.dispose(connection);
    }
  });

  it("redacts host homeDir in missing unsigned .ipa preflight errors", async () => {
    const h = createHarness({ createIpa: false });
    await expect(h.provider.prepare()).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(DeviceError);
      const de = err as DeviceError;
      expect(de.code).toBe("helper_setup_required");
      expect(de.message).not.toContain(h.homeDir);
      expect(de.message).toContain("cache (~/.TEA/ios-helper/device)");
      return true;
    });
  });

  it("reports untracked app 0x8badf00d watchdogs while excluding resigned runnerBundleId and helperBundleIds from crashes and watchdogs", async () => {
    const deviceWatermarkMs = Date.parse("2020-05-01T10:00:00Z");
    const wdTime = "2020-05-01 10:00:08.00 +0000";
    const crashTime = "2020-05-01 10:00:05.00 +0000";

    const crashBodies = new Map<string, string>([
      [
        "Untracked-watchdog.ips",
        makeDeviceIpsFixture({
          bundleId: "com.other.Unrelated",
          pid: 501,
          captureTime: wdTime,
          platform: 2,
          watchdog: true,
        }),
      ],
      [
        "Runner-watchdog.ips",
        makeDeviceIpsFixture({
          bundleId: "com.acme.tea-helper.xctrunner",
          pid: 502,
          captureTime: wdTime,
          platform: 2,
          watchdog: true,
        }),
      ],
      [
        "CustomHelper-watchdog.ips",
        makeDeviceIpsFixture({
          bundleId: "com.acme.custom-helper.host",
          pid: 503,
          captureTime: wdTime,
          platform: 2,
          watchdog: true,
        }),
      ],
      [
        "CustomHelper-crash.ips",
        makeDeviceIpsFixture({
          bundleId: "com.acme.custom-helper.host",
          pid: 504,
          captureTime: crashTime,
          platform: 2,
          watchdog: false,
        }),
      ],
    ]);

    const h = createHarness({
      pingEpochMs: deviceWatermarkMs,
      resignOverrides: {
        runnerBundleId: "com.acme.tea-helper.xctrunner",
        helperBundleIds: [
          "com.acme.tea-helper.xctrunner",
          "com.acme.custom-helper.host",
          "dev.tea.helper.uitests",
        ],
      },
      crashFiles: [
        {
          name: "Untracked-watchdog.ips",
          relativePath: "Untracked-watchdog.ips",
          modifiedEpochMs: deviceWatermarkMs + 8_000,
        },
        {
          name: "Runner-watchdog.ips",
          relativePath: "Runner-watchdog.ips",
          modifiedEpochMs: deviceWatermarkMs + 8_000,
        },
        {
          name: "CustomHelper-watchdog.ips",
          relativePath: "CustomHelper-watchdog.ips",
          modifiedEpochMs: deviceWatermarkMs + 8_000,
        },
        {
          name: "CustomHelper-crash.ips",
          relativePath: "CustomHelper-crash.ips",
          modifiedEpochMs: deviceWatermarkMs + 5_000,
        },
      ],
      crashFileBodies: crashBodies,
    });

    const { connection } = await h.provider.prepare();
    try {
      // IosDeviceProvider intentionally omits runtimeInfo (Simulator-only A1 hook)
      expect((h.provider as { runtimeInfo?: unknown }).runtimeInfo).toBeUndefined();

      const crashes = await h.provider.pollCrashes(connection, deviceWatermarkMs);
      expect(crashes.reports).toEqual([]);

      const sysEvents = await h.provider.pollSystemEvents(
        connection,
        deviceWatermarkMs,
        new Set(["com.example.shop"]),
        "com.example.shop",
        emptyEnvBaseline(),
      );
      expect(sysEvents.watchdogs).toHaveLength(1);
      expect(sysEvents.watchdogs![0]!.app).toBe("com.other.Unrelated");
      expect(sysEvents.watchdogs![0]!.pid).toBe(501);
    } finally {
      await h.provider.dispose(connection);
    }
  });

  it("supports displayMetrics() via GET /ping, provider-owned markActionBoundary on launch() only, and findElements() headers + fallback", async () => {
    const h = createHarness();
    const timeline: string[] = [];
    let pingCount = 0;
    let boundaryStatus = 200;
    let findMode: "headers_match" | "headers_empty" | "fallback_match" = "headers_match";

    const origFetch = h.provider["helperClient"]["fetchImpl"];
    const customFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const parsed = new URL(String(input));
      if (parsed.pathname === "/ping") {
        pingCount += 1;
        if (pingCount >= 2) {
          return new Response(
            JSON.stringify({
              ok: true,
              service: "tea-helper",
              scale: 3,
              width_pt: 852,
              height_pt: 393,
              rotation: 90,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
      }
      if (parsed.pathname === "/action_boundary") {
        timeline.push("http:POST:/action_boundary");
        if (boundaryStatus !== 200) {
          return new Response(JSON.stringify({ ok: false, error: { code: "not_found", message: "404" } }), {
            status: boundaryStatus,
          });
        }
        return new Response(JSON.stringify({ ok: true, detail: "action boundary marked" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (
        parsed.pathname === "/terminate_app" ||
        parsed.pathname === "/open_url" ||
        parsed.pathname === "/clipboard" ||
        parsed.pathname === "/key"
      ) {
        timeline.push(`http:POST:${parsed.pathname}`);
      }
      if (parsed.pathname === "/find_elements") {
        if (findMode === "headers_match") {
          return new Response(
            '[2556x1179 rotation=90]\n- Button label="Buy" [60,600][1119,720]',
            {
              status: 200,
              headers: {
                "Content-Type": "text/plain; charset=utf-8",
                "X-Tea-Active-App": "com.example.shop",
                "X-Tea-Width": "2556",
                "X-Tea-Height": "1179",
              },
            },
          );
        }
        if (findMode === "headers_empty") {
          return new Response("", {
            status: 200,
            headers: {
              "Content-Type": "text/plain; charset=utf-8",
              "X-Tea-Active-App": "com.example.shop",
              "X-Tea-Width": "1179",
              "X-Tea-Height": "2556",
            },
          });
        }
        return new Response(
          '[1179x2556 rotation=0]\n- Button label="Buy" [60,600][1119,720]',
          { status: 200 },
        );
      }
      return origFetch(input, init);
    }) as unknown as typeof globalThis.fetch;

    const origLaunch = h.devicectl.launchProcess;
    h.devicectl.launchProcess = vi.fn(
      async (
        device: string,
        bundleId: string,
        opts?: Parameters<DevicectlClient["launchProcess"]>[2],
      ) => {
        timeline.push(`devicectl:launch:${bundleId}`);
        return origLaunch(device, bundleId, opts);
      },
    );

    const provider = new IosDeviceProvider({
      devicectl: h.devicectl,
      usbmux: h.usbmux,
      checkResignedRunner: h.checkResignedRunner,
      spawn: h.spawn,
      fetch: customFetch,
      sleep: async () => {},
      homeDir: () => h.homeDir,
      tempDir: () => h.tempDir,
      cwd: () => h.cwd,
      helperRootDir: () => path.join(h.cwd, "apps", "ios-helper"),
      env: () => ({}),
      pingAttempts: 2,
      pingIntervalMs: 1,
    });

    const { connection } = await provider.prepare();
    try {
      // 1. displayMetrics() hits GET /ping and updates connection dimensions
      const metrics = await provider.displayMetrics(connection);
      expect(metrics).toEqual({ width: 2556, height: 1179 });
      expect(connection.widthPx).toBe(2556);
      expect(connection.heightPx).toBe(1179);

      // 2. markActionBoundary: launch() only (not stop/openUrl/setClipboard/pressKey), after validation
      timeline.length = 0;
      await expect(provider.launch(connection, "com.example.shop", ".Main")).rejects.toMatchObject({
        code: "invalid_argument",
      });
      expect(timeline).toEqual([]);

      await provider.launch(connection, "com.example.shop");
      await provider.stop(connection, "com.example.shop");
      await provider.openUrl(connection, "https://example.com");
      await provider.setClipboard(connection, "abc");
      await provider.pressKey(connection, "home");

      expect(timeline).toEqual([
        "http:POST:/action_boundary",
        "devicectl:launch:com.example.shop",
        "http:POST:/terminate_app",
        "http:POST:/open_url",
        "http:POST:/clipboard",
        "http:POST:/key",
      ]);

      // 404 degradation on older helper
      timeline.length = 0;
      boundaryStatus = 404;
      await expect(provider.launch(connection, "com.example.shop")).resolves.toBe(
        "com.example.shop",
      );
      expect(timeline).toEqual([
        "http:POST:/action_boundary",
        "devicectl:launch:com.example.shop",
      ]);

      // Aborted signal stops before devicectl.launchProcess
      timeline.length = 0;
      boundaryStatus = 200;
      const ac = new AbortController();
      ac.abort(new Error("cancelled"));
      await expect(
        runWithAbortSignal(ac.signal, () => provider.launch(connection, "com.example.shop")),
      ).rejects.toMatchObject({ kind: "timeout" });
      expect(timeline).toEqual([]);

      // 3. findElements() headers + 0-match empty body + fallback
      expect(await provider.findElements(connection, { selector: { label: "Buy" } })).toEqual({
        matches: '[2556x1179 rotation=90]\n- Button label="Buy" [60,600][1119,720]',
        page: "com.example.shop",
        geometry: { width: 2556, height: 1179 },
      });

      findMode = "headers_empty";
      expect(await provider.findElements(connection, { selector: { label: "Missing" } })).toEqual({
        matches: "",
        page: "com.example.shop",
        geometry: { width: 1179, height: 2556 },
      });

      findMode = "fallback_match";
      const fallback = await provider.findElements(connection, { selector: { label: "Buy" } });
      expect(fallback).toEqual({
        matches: '[1179x2556 rotation=0]\n- Button label="Buy" [60,600][1119,720]',
        geometry: { width: 1179, height: 2556 },
      });
      expect("page" in fallback).toBe(false);
    } finally {
      await provider.dispose(connection);
    }
  });
});
