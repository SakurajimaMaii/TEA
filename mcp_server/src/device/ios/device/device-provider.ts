import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  abortableSleep,
  currentAbortSignal,
  runWithoutAbortSignal,
} from "../../../abort.js";
import type { Frame } from "../../../observation.js";
import type { PressKey } from "../../../params.js";
import type { AppInfo } from "../../../reply.js";
import {
  AccessibilityReadinessResult,
  Connection,
  CrashReport,
  DeviceError,
  DeviceEventBatch,
  DeviceOp,
  DeviceProvider,
  DisplayMetrics,
  EnvBaseline,
  FindElementsCaptureResult,
  PlatformCapabilities,
  PrepareResult,
  redactHomePath,
  TransientWaitResult,
  TreeCaptureResult,
  UiSignals,
  helperSetupRequiredError,
} from "../../types.js";
import {
  IosHelperClient,
  type IosHelperConnection,
  iosCapabilities,
} from "../helper-client.js";
import { IpsDiagnosticsScanner } from "../ips.js";
import {
  type ExecFileOptions,
  type ExecFileResult,
  type IosSpawnedProcess,
  type SpawnOptions,
  defaultExecFile,
  defaultSpawn,
  terminateRunner,
} from "../process.js";
import { DevicectlClient, type PhysicalIosDevice } from "./devicectl.js";
import {
  checkCachedResignedDeviceRunner,
  normalizeIosUdid,
  serializePlistXml,
} from "./resigner.js";
import { UsbmuxForwarder, type UsbmuxForwarderHandle } from "./usbmuxd.js";

const DEFAULT_DEVICE_HELPER_PORT = 18889;
export const UNSIGNED_IPA_FILENAME = "TeaHelper-unsigned-arm64.ipa";
const DEFAULT_XCTEST_BUNDLE_NAME = "TeaHelperUITests.xctest";
const MAX_CRASH_FILES_COPIED_PER_POLL = 20;
const CRASH_MTIME_SKEW_MARGIN_MS = 1_000;

export type IosDeviceLaunchMode = "devicectl" | "xctestrun";

export interface IosDeviceConnection extends IosHelperConnection {
  udid: string;
  coreDeviceId: string;
  osMajorVersion: number;
  helperBundleIds: ReadonlySet<string>;
  runnerBundleId: string;
  runnerPid?: number;
  runnerProcess?: IosSpawnedProcess;
  forwarderClose: () => Promise<void>;
  crashStagingDir: string;
  copiedCrashFiles: Set<string>;
  xctestrunTempDir?: string;
}

export interface IosDevicePrepareResult extends PrepareResult {
  connection: IosDeviceConnection;
}

export interface IosDeviceProviderDeps {
  devicectl: DevicectlClient;
  usbmux: UsbmuxForwarder;
  checkResignedRunner: typeof checkCachedResignedDeviceRunner;
  execFile: (
    file: string,
    args: readonly string[],
    opts?: ExecFileOptions,
  ) => Promise<ExecFileResult>;
  spawn: (
    command: string,
    args: readonly string[],
    opts?: SpawnOptions,
  ) => IosSpawnedProcess;
  fetch: typeof globalThis.fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  homeDir: () => string;
  tempDir: () => string;
  env: () => NodeJS.ProcessEnv;
  cwd: () => string;
  helperRootDir?: () => string;
  readDir?: (dirPath: string) => Promise<string[]>;
  readFile?: (filePath: string, encoding?: BufferEncoding) => Promise<string | Buffer>;
  stat?: (filePath: string) => Promise<{
    isFile(): boolean;
    isDirectory(): boolean;
    mtimeMs: number;
  }>;
  devicePort?: number;
  pingAttempts?: number;
  pingIntervalMs?: number;
}

function createDefaultDeps(): IosDeviceProviderDeps {
  return {
    devicectl: new DevicectlClient(),
    usbmux: new UsbmuxForwarder(),
    checkResignedRunner: checkCachedResignedDeviceRunner,
    execFile: defaultExecFile,
    spawn: defaultSpawn,
    fetch: globalThis.fetch,
    sleep: (ms, signal) =>
      abortableSleep(ms, signal, () => DeviceError.timeout("Device operation cancelled.")),
    homeDir: () => os.homedir(),
    tempDir: () => os.tmpdir(),
    env: () => process.env,
    cwd: () => process.cwd(),
  };
}

function resolveLaunchMode(
  device: PhysicalIosDevice,
  env: NodeJS.ProcessEnv,
): IosDeviceLaunchMode {
  const raw = env.TEA_IOS_DEVICE_LAUNCH_MODE?.trim().toLowerCase();
  if (raw) {
    if (raw === "devicectl" || raw === "xctestrun") {
      return raw;
    }
    throw DeviceError.failure(
      "invalid_argument",
      `Invalid TEA_IOS_DEVICE_LAUNCH_MODE=${JSON.stringify(env.TEA_IOS_DEVICE_LAUNCH_MODE)}. Expected "devicectl" or "xctestrun".`,
    );
  }
  if (device.osMajorVersion >= 27) {
    return "xctestrun";
  }
  return "devicectl";
}

export function buildDeviceXctestrunPlist(opts: {
  signedAppPath: string;
  runnerBundleId: string;
  xctestBundleName?: string;
  devicePort: number;
}): string {
  const xctestName = opts.xctestBundleName ?? DEFAULT_XCTEST_BUNDLE_NAME;
  const testBundlePath = path.join(opts.signedAppPath, "PlugIns", xctestName);
  const envVars = {
    TEA_HELPER_PORT: String(opts.devicePort),
    TEST_RUNNER_TEA_HELPER_PORT: String(opts.devicePort),
  };
  return serializePlistXml({
    __xctestrun_metadata__: {
      FormatVersion: 2,
    },
    TestPlan: {
      Name: "TeaIosDevice",
      IsDefault: true,
    },
    TestConfigurations: [
      {
        Name: "TeaIosDevice",
        IsEnabled: true,
        TestTargets: [
          {
            BlueprintName: "TeaHelperUITests",
            IsUITestBundle: true,
            IsXCTRunnerHostedTestBundle: true,
            ProductModuleName: "TeaHelperUITests",
            SystemAttachmentLifetime: "keepNever",
            UserAttachmentLifetime: "keepNever",
            TestTimeoutsEnabled: false,
            TestHostPath: opts.signedAppPath,
            TestHostBundleIdentifier: opts.runnerBundleId,
            TestBundlePath: testBundlePath,
            OnlyTestIdentifiers: ["TeaHelperUITests/testRunner"],
            EnvironmentVariables: envVars,
            TestingEnvironmentVariables: {
              ...envVars,
              DYLD_FRAMEWORK_PATH:
                "__TESTROOT__:__PLATFORMS__/iPhoneOS.platform/Developer/Library/Frameworks",
              DYLD_LIBRARY_PATH:
                "__TESTROOT__:__PLATFORMS__/iPhoneOS.platform/Developer/Library/Frameworks",
            },
          },
        ],
      },
    ],
  });
}

async function detectXctestBundleName(signedAppPath: string): Promise<string> {
  try {
    const entries = await fsp.readdir(path.join(signedAppPath, "PlugIns"));
    const match = entries
      .filter((name) => name.endsWith(".xctest"))
      .sort((a, b) => a.localeCompare(b))[0];
    return match ?? DEFAULT_XCTEST_BUNDLE_NAME;
  } catch {
    return DEFAULT_XCTEST_BUNDLE_NAME;
  }
}

function sanitizeCrashLocalFilename(relativePath: string): string {
  const normalized = relativePath
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\.\./g, "_")
    .replace(/\//g, "__")
    .replace(/[^A-Za-z0-9._-]/g, "_");
  const base = normalized || "crash.ips";
  return base.toLowerCase().endsWith(".ips") ? base : `${base}.ips`;
}

export async function locateUnsignedDeviceIpa(opts: {
  env: NodeJS.ProcessEnv;
  homeDir: string;
  cwd: string;
  helperRootDir?: string;
  readDir?: (dirPath: string) => Promise<string[]>;
  stat?: (filePath: string) => Promise<{
    isFile(): boolean;
    isDirectory(): boolean;
    mtimeMs: number;
  }>;
}): Promise<
  | { ipaPath: string; source: string }
  | { ipaPath: null; searched: string[]; searchedSources: string[]; explicitMissing?: string }
> {
  const isRegularFile = async (filePath: string): Promise<boolean> => {
    try {
      const st = opts.stat ? await opts.stat(filePath) : await fsp.stat(filePath);
      return st.isFile();
    } catch {
      return false;
    }
  };

  const explicit = opts.env.TEA_IOS_HELPER_IPA?.trim();
  if (explicit) {
    if (await isRegularFile(explicit)) {
      return { ipaPath: explicit, source: "explicit (TEA_IOS_HELPER_IPA)" };
    }
    return {
      ipaPath: null,
      searched: [explicit],
      searchedSources: ["explicit (TEA_IOS_HELPER_IPA)"],
      explicitMissing: explicit,
    };
  }

  const candidates: Array<{ filePath: string; source: string }> = [];
  const seen = new Set<string>();
  const pushCandidate = (filePath: string, source: string) => {
    const resolved = path.resolve(filePath);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    candidates.push({ filePath: resolved, source });
  };

  pushCandidate(
    path.join(opts.cwd, "apps", "ios-helper", "build", "device", UNSIGNED_IPA_FILENAME),
    "workspace (apps/ios-helper/build/device)",
  );

  const effectiveHelperRoot =
    opts.helperRootDir ??
    (opts.env.TEA_IOS_HELPER_DIR?.trim()
      ? path.resolve(opts.env.TEA_IOS_HELPER_DIR.trim())
      : undefined);

  if (effectiveHelperRoot) {
    pushCandidate(
      path.join(effectiveHelperRoot, "build", "device", UNSIGNED_IPA_FILENAME),
      opts.helperRootDir
        ? "bundled (apps/ios-helper/build/device)"
        : "explicit helper dir (TEA_IOS_HELPER_DIR)",
    );
  } else {
    const here = path.dirname(fileURLToPath(import.meta.url));
    pushCandidate(
      path.resolve(
        here,
        "..",
        "..",
        "..",
        "..",
        "..",
        "apps",
        "ios-helper",
        "build",
        "device",
        UNSIGNED_IPA_FILENAME,
      ),
      "bundled (apps/ios-helper/build/device)",
    );
  }

  const deviceCacheRoot = path.join(opts.homeDir, ".TEA", "ios-helper", "device");
  try {
    const entries = opts.readDir
      ? await opts.readDir(deviceCacheRoot)
      : await fsp.readdir(deviceCacheRoot);
    const versionDirs = entries
      .filter((name) => name !== "resigned" && !name.startsWith("."))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const ver of versionDirs) {
      pushCandidate(
        path.join(deviceCacheRoot, ver, UNSIGNED_IPA_FILENAME),
        `cache (~/.TEA/ios-helper/device/${ver})`,
      );
    }
  } catch {
    // Cache dir may not exist yet
  }
  pushCandidate(
    path.join(deviceCacheRoot, UNSIGNED_IPA_FILENAME),
    "cache (~/.TEA/ios-helper/device)",
  );

  for (const candidate of candidates) {
    if (await isRegularFile(candidate.filePath)) {
      return { ipaPath: candidate.filePath, source: candidate.source };
    }
  }

  return {
    ipaPath: null,
    searched: candidates.map((c) => c.filePath),
    searchedSources: candidates.map((c) => c.source),
  };
}

export class IosDeviceProvider implements DeviceProvider {
  readonly platform = "ios-device" as const;
  private readonly deps: IosDeviceProviderDeps;
  private readonly helperClient: IosHelperClient;
  private readonly ipsScanner: IpsDiagnosticsScanner;
  private readonly inFlightCrashSyncs = new WeakMap<
    Connection,
    { sinceEpochMs: number; promise: Promise<void> }
  >();
  private readonly disposedConnections = new WeakSet<Connection>();

  constructor(deps?: Partial<IosDeviceProviderDeps>) {
    const defaults = createDefaultDeps();
    this.deps = {
      ...defaults,
      ...deps,
    };
    this.helperClient = new IosHelperClient({
      fetch: this.deps.fetch,
      sleep: this.deps.sleep,
      platformLabel: "iOS Device",
    });
    this.ipsScanner = new IpsDiagnosticsScanner({
      expectedPlatformCode: 2,
      fallbackCrashSummary: "iOS Device crash",
      resolveReportsDir: (c) => this.requireDeviceConnection(c).crashStagingDir,
      excludedApps: (c) => {
        const conn = this.requireDeviceConnection(c);
        if (!conn.runnerBundleId || conn.helperBundleIds.has(conn.runnerBundleId)) {
          return conn.helperBundleIds;
        }
        return new Set([...conn.helperBundleIds, conn.runnerBundleId]);
      },
      readDir: this.deps.readDir,
      readFile: this.deps.readFile,
      stat: this.deps.stat,
    });
  }

  capabilities(): PlatformCapabilities {
    return iosCapabilities("ios-device");
  }

  private requireDeviceConnection(c: Connection): IosDeviceConnection {
    const conn = c as Partial<IosDeviceConnection>;
    if (
      !conn ||
      typeof conn.coreDeviceId !== "string" ||
      !conn.coreDeviceId ||
      typeof conn.udid !== "string" ||
      !conn.udid
    ) {
      throw DeviceError.unreachable("iOS Device connection metadata is missing.");
    }
    return conn as IosDeviceConnection;
  }

  private async locateUnsignedIpa(
    env: NodeJS.ProcessEnv,
    homeDir: string,
    deviceUdid: string,
  ): Promise<{ ipaPath: string; source: string }> {
    const found = await locateUnsignedDeviceIpa({
      env,
      homeDir,
      cwd: this.deps.cwd(),
      helperRootDir: this.deps.helperRootDir?.(),
      readDir: this.deps.readDir,
      stat: this.deps.stat,
    });
    if (found.ipaPath !== null) {
      return { ipaPath: found.ipaPath, source: found.source };
    }
    if (found.explicitMissing) {
      throw helperSetupRequiredError(
        "ios-device",
        `TEA_IOS_HELPER_IPA points to "${redactHomePath(found.explicitMissing, homeDir)}", which does not exist or is not a file.`,
        deviceUdid,
      );
    }
    throw helperSetupRequiredError(
      "ios-device",
      `Prebuilt unsigned iOS Device helper .ipa (${UNSIGNED_IPA_FILENAME}) not found (searched: ${found.searchedSources.join(", ")}).`,
      deviceUdid,
    );
  }

  private selectPhysicalDevice(
    devices: PhysicalIosDevice[],
    requested?: string | null,
  ): PhysicalIosDevice {
    if (devices.length === 0) {
      throw DeviceError.unreachable(
        "No physical iOS device found via xcrun devicectl. Connect an iOS device via USB, unlock it, and trust this Mac.",
      );
    }

    const trimmedReq = requested?.trim() || null;
    if (trimmedReq) {
      const normReq = normalizeIosUdid(trimmedReq);
      const hit = devices.find(
        (d) =>
          normalizeIosUdid(d.udid) === normReq ||
          d.identifier.toLowerCase() === trimmedReq.toLowerCase(),
      );
      if (!hit) {
        const candidates = devices
          .map((d) => `${d.name} (udid=${d.udid}, id=${d.identifier}, tunnel=${d.tunnelState})`)
          .join(", ");
        throw DeviceError.failure(
          "invalid_argument",
          `Requested physical iOS device ${JSON.stringify(trimmedReq)} was not found. Known devices: ${candidates}.`,
        );
      }
      return hit;
    }

    const connected = devices.filter((d) => d.tunnelState.toLowerCase() === "connected");
    if (connected.length === 1) {
      return connected[0]!;
    }
    if (connected.length > 1) {
      const candidates = connected.map((d) => `${d.name} (${d.udid})`).join(", ");
      throw DeviceError.failure(
        "invalid_argument",
        `Expected 1 connected physical iOS device; found ${connected.length}. Specify \`device\` (UDID): ${candidates}.`,
      );
    }

    if (devices.length === 1) {
      return devices[0]!;
    }
    const candidates = devices
      .map((d) => `${d.name} (${d.udid}, tunnel=${d.tunnelState})`)
      .join(", ");
    throw DeviceError.failure(
      "invalid_argument",
      `Expected 1 connected physical iOS device; found ${devices.length} devices with none connected. Specify \`device\` (UDID): ${candidates}.`,
    );
  }

  async prepare(requested?: string | null): Promise<IosDevicePrepareResult> {
    const extSignal = currentAbortSignal();
    const env = this.deps.env();
    const homeDir = this.deps.homeDir();
    const tempDir = this.deps.tempDir();

    // 1. Discover & validate physical device readiness
    const devices = await this.deps.devicectl.listDevices();
    const selected = this.selectPhysicalDevice(devices, requested);

    if (selected.pairingState.toLowerCase() !== "paired") {
      throw DeviceError.failure(
        "device_not_paired",
        `iOS device "${selected.name}" (${selected.udid}) is not paired (pairingState=${selected.pairingState}).`,
      );
    }
    if (selected.developerModeStatus.toLowerCase() !== "enabled") {
      throw DeviceError.failure(
        "developer_mode_disabled",
        `Developer Mode is not enabled on "${selected.name}" (${selected.udid}) (developerModeStatus=${selected.developerModeStatus}).`,
      );
    }
    if (selected.tunnelState.toLowerCase() !== "connected") {
      throw DeviceError.unreachable(
        `CoreDevice tunnel is not connected for "${selected.name}" (${selected.udid}) (tunnelState=${selected.tunnelState}). ` +
          `Connect via USB cable and unlock the device.`,
      );
    }

    // 2. Lock-state preflight guard (fail fast before resign/install)
    const lockState = await this.deps.devicectl.getLockState(selected.identifier);
    if (lockState.passcodeRequired || !lockState.unlockedSinceBoot) {
      throw DeviceError.failure(
        "device_locked",
        `iOS device "${selected.name}" (${selected.udid}) is locked ` +
          `(passcodeRequired=${lockState.passcodeRequired}, unlockedSinceBoot=${lockState.unlockedSinceBoot}).`,
      );
    }

    // 3. Locate prebuilt unsigned .ipa (read-only; strictly zero compilation in preflight)
    const { ipaPath } = await this.locateUnsignedIpa(env, homeDir, selected.udid);

    // 4. Verify resigned Runner .app cache (read-only; never unpacks or codesigns in preflight)
    const resignCacheRoot = path.join(homeDir, ".TEA", "ios-helper", "device", "resigned");
    let checked;
    try {
      checked = await this.deps.checkResignedRunner({
        udid: selected.udid,
        ipaPath,
        cacheRootDir: resignCacheRoot,
        explicitProfilePath: env.TEA_IOS_PROVISIONING_PROFILE,
        homeDir,
        execFile: this.deps.execFile,
      });
    } catch (err) {
      if (
        err instanceof DeviceError &&
        (err.code === "unsigned_ipa_missing" ||
          err.code === "signing_profile_missing" ||
          err.code === "signing_profile_invalid")
      ) {
        throw helperSetupRequiredError("ios-device", err.message, selected.udid);
      }
      throw err;
    }

    if (extSignal?.aborted) {
      throw DeviceError.timeout("iOS Device preparation cancelled.");
    }

    if (!checked.hit) {
      throw helperSetupRequiredError(
        "ios-device",
        `Resigned iOS Device helper (${checked.derived.bundleId}) is not cached yet for "${selected.name}" (${selected.udid}).`,
        selected.udid,
      );
    }

    const resigned = checked.result;

    // 5. Verify resigned Runner .app is installed on device (never installs inside preflight)
    const isInstalled = await this.deps.devicectl.hasInstalledApp(
      selected.identifier,
      resigned.runnerBundleId,
    );
    if (!isInstalled) {
      throw helperSetupRequiredError(
        "ios-device",
        `Resigned iOS Device helper (${resigned.runnerBundleId}) is not installed on "${selected.name}" (${selected.udid}).`,
        selected.udid,
      );
    }

    // 6. Launch Runner (deterministic by OS version or TEA_IOS_DEVICE_LAUNCH_MODE),
    //    open usbmuxd forwarder, and wait for /ping — with full rollback on failure.
    const launchMode = resolveLaunchMode(selected, env);
    const devicePort = this.deps.devicePort ?? DEFAULT_DEVICE_HELPER_PORT;

    let runnerPid: number | undefined;
    let runnerProcess: IosSpawnedProcess | undefined;
    let xctestrunTempDir: string | undefined;
    let forwarderHandle: UsbmuxForwarderHandle | undefined;
    let runnerExitedDetail: string | null = null;
    let outputTail = "";

    const appendTail = (chunk: unknown) => {
      const str = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk ?? "");
      outputTail = (outputTail + str).slice(-4000);
    };
    const onExit = (code: unknown, sig: unknown) => {
      runnerExitedDetail = `xcodebuild test-without-building exited early (code=${String(code)}, signal=${String(sig)})`;
    };
    const onError = (err: unknown) => {
      runnerExitedDetail = `xcodebuild test-without-building failed: ${err instanceof Error ? err.message : String(err)}`;
    };

    try {
      if (launchMode === "devicectl") {
        const launched = await this.deps.devicectl.launchProcess(
          selected.identifier,
          resigned.runnerBundleId,
          {
            terminateExisting: true,
            activate: false,
            env: {
              TEA_HELPER_PORT: String(devicePort),
              TEST_RUNNER_TEA_HELPER_PORT: String(devicePort),
            },
          },
        );
        runnerPid = launched.pid;
      } else {
        // Best-effort cleanup of any stale Runner process left on-device before launching via xctestrun
        const runnerExecutableName =
          path.basename(resigned.signedAppPath, ".app") || "TeaHelperUITests-Runner";
        if (typeof this.deps.devicectl.terminateProcessesByName === "function") {
          await this.deps.devicectl
            .terminateProcessesByName(selected.identifier, runnerExecutableName)
            .catch(() => {});
        }
        if (extSignal?.aborted) {
          throw DeviceError.timeout("iOS Device preparation cancelled.");
        }

        xctestrunTempDir = path.join(tempDir, `tea-ios-xctestrun-${randomUUID()}`);
        await fsp.mkdir(xctestrunTempDir, { recursive: true });
        const xctestBundleName = await detectXctestBundleName(resigned.signedAppPath);
        const xctestrunPath = path.join(xctestrunTempDir, "TeaIosDevice.xctestrun");
        const plistXml = buildDeviceXctestrunPlist({
          signedAppPath: resigned.signedAppPath,
          runnerBundleId: resigned.runnerBundleId,
          xctestBundleName,
          devicePort,
        });
        await fsp.writeFile(xctestrunPath, plistXml, "utf8");

        runnerProcess = this.deps.spawn(
          "xcodebuild",
          [
            "test-without-building",
            "-xctestrun",
            xctestrunPath,
            "-destination",
            `platform=iOS,id=${selected.udid}`,
            "-only-testing:TeaHelperUITests/TeaHelperUITests/testRunner",
          ],
          {
            env: {
              ...env,
              TEST_RUNNER_TEA_HELPER_PORT: String(devicePort),
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        runnerProcess.stdout?.on("data", appendTail);
        runnerProcess.stderr?.on("data", appendTail);
        runnerProcess.once?.("exit", onExit);
        runnerProcess.once?.("error", onError);
      }

      forwarderHandle = await this.deps.usbmux.start(selected.udid, devicePort);

      const ping = await this.helperClient.waitForPing(forwarderHandle.localPort, {
        attempts: this.deps.pingAttempts,
        intervalMs: this.deps.pingIntervalMs,
        signal: extSignal,
        label: "iOS Device",
        checkAbortReason: () => {
          if (!runnerExitedDetail) return null;
          const tailNote = outputTail.trim() ? `: ${outputTail.trim()}` : "";
          return `${runnerExitedDetail}${tailNote}`;
        },
        formatTimeoutDetail: () => outputTail,
      });

      const crashStagingDir = path.join(tempDir, `tea-ios-device-crashes-${randomUUID()}`);
      const connection: IosDeviceConnection = {
        serial: selected.udid,
        udid: selected.udid,
        coreDeviceId: selected.identifier,
        osMajorVersion: selected.osMajorVersion,
        port: forwarderHandle.localPort,
        scale: ping.scale,
        widthPx: ping.widthPx,
        heightPx: ping.heightPx,
        ...(ping.nowEpochMs !== null ? { deviceEpochMs: ping.nowEpochMs } : {}),
        name: selected.name,
        helperBundleIds: new Set(resigned.helperBundleIds),
        runnerBundleId: resigned.runnerBundleId,
        ...(runnerPid !== undefined ? { runnerPid } : {}),
        ...(runnerProcess ? { runnerProcess } : {}),
        forwarderClose: forwarderHandle.close,
        crashStagingDir,
        copiedCrashFiles: new Set<string>(),
        ...(xctestrunTempDir ? { xctestrunTempDir } : {}),
      };

      return {
        connection,
        warnings: [],
      };
    } catch (err) {
      await runWithoutAbortSignal(async () => {
        if (runnerProcess) {
          await terminateRunner(runnerProcess);
        }
        if (runnerPid !== undefined) {
          await this.deps.devicectl.terminateProcess(selected.identifier, runnerPid).catch(() => {});
        }
        if (forwarderHandle) {
          await forwarderHandle.close().catch(() => {});
        }
        if (xctestrunTempDir) {
          await fsp.rm(xctestrunTempDir, { recursive: true, force: true }).catch(() => {});
        }
      });
      throw err;
    } finally {
      if (runnerProcess) {
        runnerProcess.on?.("error", () => {});
        runnerProcess.removeListener?.("error", onError);
        runnerProcess.removeListener?.("exit", onExit);
        runnerProcess.stdout?.removeListener?.("data", appendTail);
        runnerProcess.stderr?.removeListener?.("data", appendTail);
        runnerProcess.stdout?.resume?.();
        runnerProcess.stderr?.resume?.();
      }
    }
  }

  async dispose(c: Connection): Promise<void> {
    if (!c || typeof c !== "object") return;
    if (this.disposedConnections.has(c)) return;
    this.disposedConnections.add(c);
    this.helperClient.clearBufferedSignals(c);
    const conn = c as Partial<IosDeviceConnection>;

    await runWithoutAbortSignal(async () => {
      // Strict teardown order:
      // 1. Best-effort /landing (while usbmuxd forwarder is still open)
      try {
        if (!this.helperClient.hasLanded(c)) {
          await this.helperClient.sendBestEffortLanding(c);
        }
      } catch {
        // Best-effort landing
      }

      // 2. Terminate Runner process
      try {
        if (conn.runnerProcess) {
          await terminateRunner(conn.runnerProcess);
        }
        if (
          typeof conn.runnerPid === "number" &&
          conn.runnerPid > 0 &&
          typeof conn.coreDeviceId === "string" &&
          conn.coreDeviceId
        ) {
          await this.deps.devicectl.terminateProcess(conn.coreDeviceId, conn.runnerPid).catch(() => {});
        }
      } catch {
        // Best-effort runner termination
      }

      // 3. Close usbmuxd local forwarder
      try {
        await conn.forwarderClose?.();
      } catch {
        // Best-effort forwarder close
      }

      // 4. Wait for any in-flight crash sync so it cannot recreate crashStagingDir after rm
      const inflight = this.inFlightCrashSyncs.get(c);
      if (inflight) {
        await inflight.promise.catch(() => {});
      }

      // 5. Clean up temporary directories
      if (conn.crashStagingDir) {
        await fsp.rm(conn.crashStagingDir, { recursive: true, force: true }).catch(() => {});
      }
      if (conn.xctestrunTempDir) {
        await fsp.rm(conn.xctestrunTempDir, { recursive: true, force: true }).catch(() => {});
      }
    });
  }

  deviceEpochMs(c: Connection): Promise<number | null> {
    return this.helperClient.deviceEpochMs(c);
  }

  page(c: Connection): Promise<string | null> {
    return this.helperClient.page(c);
  }

  isAccessibilityReady(
    c: Connection,
    targetAppId?: string | null,
  ): Promise<AccessibilityReadinessResult> {
    return this.helperClient.isAccessibilityReady(c, targetAppId);
  }

  displayMetrics(c: Connection): Promise<DisplayMetrics | null> {
    return this.helperClient.displayMetrics(c);
  }

  tree(c: Connection, system = false): Promise<TreeCaptureResult> {
    return this.helperClient.tree(c, system);
  }

  findElements(
    c: Connection,
    body: Record<string, unknown>,
  ): Promise<FindElementsCaptureResult> {
    return this.helperClient.findElements(c, body);
  }

  shot(c: Connection): Promise<Frame> {
    return this.helperClient.shot(c);
  }

  async apps(c: Connection, includeSystemApps: boolean): Promise<AppInfo[]> {
    const conn = this.requireDeviceConnection(c);
    const entries = await this.deps.devicectl.listApps(conn.coreDeviceId);

    const out: AppInfo[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      const appId = entry.bundleIdentifier.trim();
      if (!appId || /\s/.test(appId) || seen.has(appId)) continue;
      if (
        appId === conn.runnerBundleId ||
        conn.helperBundleIds.has(appId) ||
        appId === "dev.tea.helper" ||
        appId.startsWith("dev.tea.helper.") ||
        appId === "dev.tea.ioshelper" ||
        appId.startsWith("dev.tea.ioshelper.")
      ) {
        continue;
      }
      if (!includeSystemApps) {
        if (entry.isHidden) continue;
        if (!entry.isRemovable && !entry.isDeveloper) continue;
        if (appId.startsWith("com.apple.")) continue;
      }
      seen.add(appId);
      out.push({ appId, name: entry.name || null });
    }
    out.sort((a, b) => (a.appId < b.appId ? -1 : a.appId > b.appId ? 1 : 0));
    return out;
  }

  async launch(c: Connection, appId: string, entry?: string): Promise<string> {
    if (entry !== undefined) {
      throw DeviceError.failure(
        "invalid_argument",
        "openApp `entry` is not supported on ios-device (supportsAppEntry=false).",
      );
    }
    const trimmed = appId.trim();
    if (!trimmed || /\s/.test(trimmed)) {
      throw DeviceError.failure(
        "invalid_argument",
        "openApp requires a valid non-empty iOS bundle ID.",
      );
    }
    const conn = this.requireDeviceConnection(c);
    await this.helperClient.markActionBoundary(conn);
    await this.deps.devicectl.launchProcess(conn.coreDeviceId, trimmed, { activate: true });
    return trimmed;
  }

  stop(c: Connection, appId: string): Promise<void> {
    return this.helperClient.terminateApp(c, appId);
  }

  openUrl(c: Connection, rawUrl: string): Promise<string> {
    return this.helperClient.openUrl(c, rawUrl);
  }

  setClipboard(c: Connection, text: string): Promise<string> {
    return this.helperClient.setClipboard(c, text);
  }

  pressKey(c: Connection, key: PressKey, count = 1): Promise<string> {
    return this.helperClient.pressKey(c, key, count, "ios-device");
  }

  perform(c: Connection, op: DeviceOp, body: Record<string, unknown>): Promise<string> {
    return this.helperClient.perform(c, op, body, "ios-device");
  }

  waitTransient(
    c: Connection,
    body: { text: string; match_mode: string; timeout_ms: number },
  ): Promise<TransientWaitResult> {
    return this.helperClient.waitTransient(c, body);
  }

  uiSignals(c: Connection): Promise<UiSignals> {
    return this.helperClient.uiSignals(c);
  }

  drainBufferedUiSignals(c: Connection): UiSignals | null {
    return this.helperClient.drainBufferedUiSignals(c);
  }

  private async syncCrashFilesFromDevice(
    conn: IosDeviceConnection,
    sinceEpochMs: number,
  ): Promise<void> {
    const existing = this.inFlightCrashSyncs.get(conn);
    if (existing) {
      await existing.promise;
      if (sinceEpochMs >= existing.sinceEpochMs) {
        return;
      }
      return this.syncCrashFilesFromDevice(conn, sinceEpochMs);
    }
    const entry = {
      sinceEpochMs,
      promise: Promise.resolve(),
    };
    entry.promise = this.performCrashSync(conn, sinceEpochMs).finally(() => {
      if (this.inFlightCrashSyncs.get(conn) === entry) {
        this.inFlightCrashSyncs.delete(conn);
      }
    });
    this.inFlightCrashSyncs.set(conn, entry);
    return entry.promise;
  }

  private async performCrashSync(
    conn: IosDeviceConnection,
    sinceEpochMs: number,
  ): Promise<void> {
    if (this.disposedConnections.has(conn)) return;
    let remoteFiles;
    try {
      remoteFiles = await this.deps.devicectl.listCrashFiles(conn.coreDeviceId);
    } catch {
      return;
    }
    if (this.disposedConnections.has(conn)) return;

    const candidates = remoteFiles
      .filter((f) => {
        const lowerName = f.name.toLowerCase();
        const lowerRel = f.relativePath.toLowerCase();
        if (!lowerName.endsWith(".ips") && !lowerRel.endsWith(".ips")) return false;
        if (conn.copiedCrashFiles.has(f.relativePath)) return false;
        if (
          typeof f.modifiedEpochMs === "number" &&
          f.modifiedEpochMs < sinceEpochMs - CRASH_MTIME_SKEW_MARGIN_MS
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const ma = a.modifiedEpochMs ?? 0;
        const mb = b.modifiedEpochMs ?? 0;
        return ma !== mb ? ma - mb : a.relativePath.localeCompare(b.relativePath);
      })
      .slice(-MAX_CRASH_FILES_COPIED_PER_POLL);

    if (candidates.length === 0 || this.disposedConnections.has(conn)) return;

    await fsp.mkdir(conn.crashStagingDir, { recursive: true });
    for (const file of candidates) {
      if (this.disposedConnections.has(conn)) return;
      const destPath = path.join(conn.crashStagingDir, sanitizeCrashLocalFilename(file.relativePath));
      try {
        await this.deps.devicectl.copyCrashFile(conn.coreDeviceId, file.relativePath, destPath);
        conn.copiedCrashFiles.add(file.relativePath);
      } catch {
        // Best-effort copy; retryable on next poll if transient
      }
    }
  }

  async pollCrashes(
    c: Connection,
    sinceEpochMs: number,
  ): Promise<{ reports: CrashReport[]; maxEpochMs: number | null }> {
    const conn = this.requireDeviceConnection(c);
    await this.syncCrashFilesFromDevice(conn, sinceEpochMs);
    return this.ipsScanner.pollCrashes(conn, sinceEpochMs);
  }

  async pollSystemEvents(
    c: Connection,
    sinceEpochMs: number,
    _trackedPackages: ReadonlySet<string>,
    _lastKnownPage: string | null,
    envBaseline: EnvBaseline,
  ): Promise<DeviceEventBatch> {
    const conn = this.requireDeviceConnection(c);
    await this.syncCrashFilesFromDevice(conn, sinceEpochMs);
    const { reports: watchdogs, maxEpochMs } = await this.ipsScanner.pollWatchdogs(
      conn,
      sinceEpochMs,
    );
    return {
      events: [],
      anrs: [],
      watchdogs,
      maxEpochMs,
      updatedEnv: envBaseline,
      discoveredPackages: [],
    };
  }
}
