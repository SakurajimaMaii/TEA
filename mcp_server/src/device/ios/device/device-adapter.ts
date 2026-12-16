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
import type { AppInfo } from "../../../reply.js";
import {
  type ExecFileFn,
  type FsOps,
  type SpawnFn,
  defaultExecFile,
  defaultSpawn,
  terminateRunner,
} from "../../process.js";
import {
  DeviceError,
  PrepareResult,
  helperSetupRequiredError,
  redactHomePath,
} from "../../types.js";
import {
  type IosHostAdapter,
  type IosHostConnection,
  type MonitoredRunnerProcess,
  type WaitForPingFn,
  assertPhysicalDeviceReady,
  selectPhysicalDevice,
  spawnXctestrunRunner,
} from "../host-adapter.js";
import { IosProvider } from "../ios-provider.js";
import { serializePlistXml } from "../plist.js";
import { DevicectlClient, type PhysicalIosDevice } from "./devicectl.js";
import { checkCachedResignedDeviceRunner } from "./resigner.js";
import { UsbmuxForwarder, type UsbmuxForwarderHandle } from "./usbmuxd.js";

const DEFAULT_DEVICE_HELPER_PORT = 18889;
export const UNSIGNED_IPA_FILENAME = "TeaHelper-unsigned-arm64.ipa";
const DEFAULT_XCTEST_BUNDLE_NAME = "TeaHelperUITests.xctest";
const MAX_CRASH_FILES_COPIED_PER_POLL = 20;
const CRASH_MTIME_SKEW_MARGIN_MS = 1_000;

export type IosDeviceLaunchMode = "devicectl" | "xctestrun";

export interface IosDeviceConnection extends IosHostConnection {
  udid: string;
  coreDeviceId: string;
  osMajorVersion: number;
  helperBundleIds: ReadonlySet<string>;
  runnerBundleId: string;
  runnerPid?: number;
  forwarderClose: () => Promise<void>;
  crashStagingDir: string;
  copiedCrashFiles: Set<string>;
  xctestrunTempDir?: string;
}

export interface IosDevicePrepareResult extends PrepareResult {
  connection: IosDeviceConnection;
}

export interface IosDeviceProviderDeps extends Partial<FsOps> {
  devicectl: DevicectlClient;
  usbmux: UsbmuxForwarder;
  checkResignedRunner: typeof checkCachedResignedDeviceRunner;
  execFile: ExecFileFn;
  spawn: SpawnFn;
  fetch: typeof globalThis.fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  homeDir: () => string;
  tempDir: () => string;
  env: () => NodeJS.ProcessEnv;
  cwd: () => string;
  helperRootDir?: () => string;
  devicePort?: number;
  pingAttempts?: number;
  pingIntervalMs?: number;
}

function createDefaultDeviceDeps(): IosDeviceProviderDeps {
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

function resolveLaunchMode(device: PhysicalIosDevice, env: NodeJS.ProcessEnv): IosDeviceLaunchMode {
  const raw = env.TEA_IOS_DEVICE_LAUNCH_MODE?.trim().toLowerCase();
  if (raw) {
    if (raw === "devicectl" || raw === "xctestrun") return raw;
    throw DeviceError.failure(
      "invalid_argument",
      `Invalid TEA_IOS_DEVICE_LAUNCH_MODE=${JSON.stringify(env.TEA_IOS_DEVICE_LAUNCH_MODE)}. Expected "devicectl" or "xctestrun".`,
    );
  }
  return device.osMajorVersion >= 27 ? "xctestrun" : "devicectl";
}

export function buildDeviceXctestrunPlist(opts: {
  signedAppPath: string;
  runnerBundleId: string;
  xctestBundleName?: string;
  devicePort: number;
}): string {
  const xctestName = opts.xctestBundleName ?? DEFAULT_XCTEST_BUNDLE_NAME;
  const envVars = {
    TEA_HELPER_PORT: String(opts.devicePort),
    TEST_RUNNER_TEA_HELPER_PORT: String(opts.devicePort),
  };
  return serializePlistXml({
    __xctestrun_metadata__: { FormatVersion: 2 },
    TestPlan: { Name: "TeaIosDevice", IsDefault: true },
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
            TestBundlePath: path.join(opts.signedAppPath, "PlugIns", xctestName),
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
    return (
      entries.filter((name) => name.endsWith(".xctest")).sort((a, b) => a.localeCompare(b))[0] ??
      DEFAULT_XCTEST_BUNDLE_NAME
    );
  } catch {
    return DEFAULT_XCTEST_BUNDLE_NAME;
  }
}

function sanitizeCrashLocalFilename(relativePath: string): string {
  const base =
    relativePath
      .replace(/\\/g, "/")
      .replace(/^\/+/, "")
      .replace(/\.\./g, "_")
      .replace(/\//g, "__")
      .replace(/[^A-Za-z0-9._-]/g, "_") || "crash.ips";
  return base.toLowerCase().endsWith(".ips") ? base : `${base}.ips`;
}

export async function locateUnsignedDeviceIpa(opts: {
  env: NodeJS.ProcessEnv;
  homeDir: string;
  cwd: string;
  helperRootDir?: string;
  readDir?: FsOps["readDir"];
  stat?: FsOps["stat"];
}): Promise<
  | { ipaPath: string; source: string }
  | { ipaPath: null; searched: string[]; searchedSources: string[]; explicitMissing?: string }
> {
  const isRegularFile = async (filePath: string): Promise<boolean> => {
    try {
      return (opts.stat ? await opts.stat(filePath) : await fsp.stat(filePath)).isFile();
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
      : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..", "apps", "ios-helper"));

  pushCandidate(
    path.join(effectiveHelperRoot, "build", "device", UNSIGNED_IPA_FILENAME),
    !opts.helperRootDir && opts.env.TEA_IOS_HELPER_DIR?.trim()
      ? "explicit helper dir (TEA_IOS_HELPER_DIR)"
      : "bundled (apps/ios-helper/build/device)",
  );

  const deviceCacheRoot = path.join(opts.homeDir, ".TEA", "ios-helper", "device");
  try {
    const entries = opts.readDir ? await opts.readDir(deviceCacheRoot) : await fsp.readdir(deviceCacheRoot);
    for (const ver of entries
      .filter((name) => name !== "resigned" && !name.startsWith("."))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) {
      pushCandidate(
        path.join(deviceCacheRoot, ver, UNSIGNED_IPA_FILENAME),
        `cache (~/.TEA/ios-helper/device/${ver})`,
      );
    }
  } catch {
    // Cache dir may not exist yet
  }
  pushCandidate(path.join(deviceCacheRoot, UNSIGNED_IPA_FILENAME), "cache (~/.TEA/ios-helper/device)");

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

export class DeviceHostAdapter implements IosHostAdapter<IosDeviceConnection> {
  readonly platform = "ios-device" as const;
  readonly platformLabel = "iOS Device";
  readonly ipsPlatformCode = 2 as const;
  readonly fetchImpl: typeof globalThis.fetch;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly fsOps?: Partial<FsOps>;
  private readonly deps: IosDeviceProviderDeps;
  private readonly disposed = new WeakSet<IosHostConnection>();
  private readonly inFlightCrashSyncs = new WeakMap<
    IosHostConnection,
    { sinceEpochMs: number; promise: Promise<void> }
  >();

  constructor(deps?: Partial<IosDeviceProviderDeps>) {
    this.deps = { ...createDefaultDeviceDeps(), ...deps };
    this.fetchImpl = this.deps.fetch;
    this.sleepImpl = this.deps.sleep;
    this.fsOps = {
      ...(this.deps.readDir ? { readDir: this.deps.readDir } : {}),
      ...(this.deps.readFile ? { readFile: this.deps.readFile } : {}),
      ...(this.deps.stat ? { stat: this.deps.stat } : {}),
    };
  }

  private requireDeviceConnection(c: IosHostConnection): IosDeviceConnection {
    const conn = c as Partial<IosDeviceConnection>;
    if (!conn.coreDeviceId || !conn.udid) {
      throw DeviceError.unreachable("iOS Device connection metadata is missing.");
    }
    return conn as IosDeviceConnection;
  }

  async prepareHost(
    requested: string | null | undefined,
    waitForPing: WaitForPingFn,
  ): Promise<IosDevicePrepareResult> {
    const extSignal = currentAbortSignal();
    const env = this.deps.env();
    const homeDir = this.deps.homeDir();
    const tempDir = this.deps.tempDir();

    const selected = selectPhysicalDevice(await this.deps.devicectl.listDevices(), requested);
    await assertPhysicalDeviceReady(this.deps.devicectl, selected);

    const foundIpa = await locateUnsignedDeviceIpa({
      env,
      homeDir,
      cwd: this.deps.cwd(),
      helperRootDir: this.deps.helperRootDir?.(),
      readDir: this.deps.readDir,
      stat: this.deps.stat,
    });
    if (foundIpa.ipaPath === null) {
      const reason = foundIpa.explicitMissing
        ? `TEA_IOS_HELPER_IPA points to "${redactHomePath(foundIpa.explicitMissing, homeDir)}", which does not exist or is not a file.`
        : `Prebuilt unsigned iOS Device helper .ipa (${UNSIGNED_IPA_FILENAME}) not found (searched: ${foundIpa.searchedSources.join(", ")}).`;
      throw helperSetupRequiredError("ios-device", reason, selected.udid);
    }

    let checked;
    try {
      checked = await this.deps.checkResignedRunner({
        udid: selected.udid,
        ipaPath: foundIpa.ipaPath,
        cacheRootDir: path.join(homeDir, ".TEA", "ios-helper", "device", "resigned"),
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

    if (extSignal?.aborted) throw DeviceError.timeout("iOS Device preparation cancelled.");
    if (!checked.hit) {
      throw helperSetupRequiredError(
        "ios-device",
        `Resigned iOS Device helper (${checked.derived.bundleId}) is not cached yet for "${selected.name}" (${selected.udid}).`,
        selected.udid,
      );
    }
    const resigned = checked.result;

    if (!(await this.deps.devicectl.hasInstalledApp(selected.identifier, resigned.runnerBundleId))) {
      throw helperSetupRequiredError(
        "ios-device",
        `Resigned iOS Device helper (${resigned.runnerBundleId}) is not installed on "${selected.name}" (${selected.udid}).`,
        selected.udid,
      );
    }

    const launchMode = resolveLaunchMode(selected, env);
    const devicePort = this.deps.devicePort ?? DEFAULT_DEVICE_HELPER_PORT;

    let runnerPid: number | undefined;
    let monitoredRunner: MonitoredRunnerProcess | undefined;
    let xctestrunTempDir: string | undefined;
    let forwarderHandle: UsbmuxForwarderHandle | undefined;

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
        const runnerExecutableName =
          path.basename(resigned.signedAppPath, ".app") || "TeaHelperUITests-Runner";
        if (typeof this.deps.devicectl.terminateProcessesByName === "function") {
          await this.deps.devicectl
            .terminateProcessesByName(selected.identifier, runnerExecutableName)
            .catch(() => {});
        }
        if (extSignal?.aborted) throw DeviceError.timeout("iOS Device preparation cancelled.");

        xctestrunTempDir = path.join(tempDir, `tea-ios-xctestrun-${randomUUID()}`);
        await fsp.mkdir(xctestrunTempDir, { recursive: true });
        const xctestrunPath = path.join(xctestrunTempDir, "TeaIosDevice.xctestrun");
        const plistXml = buildDeviceXctestrunPlist({
          signedAppPath: resigned.signedAppPath,
          runnerBundleId: resigned.runnerBundleId,
          xctestBundleName: await detectXctestBundleName(resigned.signedAppPath),
          devicePort,
        });
        await fsp.writeFile(xctestrunPath, plistXml, "utf8");

        monitoredRunner = spawnXctestrunRunner({
          spawn: this.deps.spawn,
          xctestrunPath,
          destination: `platform=iOS,id=${selected.udid}`,
          env: { ...env, TEST_RUNNER_TEA_HELPER_PORT: String(devicePort) },
        });
      }

      forwarderHandle = await this.deps.usbmux.start(selected.udid, devicePort);

      const ping = await waitForPing(forwarderHandle.localPort, {
        attempts: this.deps.pingAttempts,
        intervalMs: this.deps.pingIntervalMs,
        signal: extSignal,
        label: this.platformLabel,
        checkAbortReason: monitoredRunner?.getExitDetail,
        formatTimeoutDetail: monitoredRunner?.getOutputTail,
      });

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
        ...(monitoredRunner
          ? {
              runnerProcess: monitoredRunner.process,
              runnerExitDetail: monitoredRunner.getExitDetail,
              stopRunnerMonitor: monitoredRunner.stopMonitor,
            }
          : {}),
        forwarderClose: forwarderHandle.close,
        crashStagingDir: path.join(tempDir, `tea-ios-device-crashes-${randomUUID()}`),
        copiedCrashFiles: new Set<string>(),
        ...(xctestrunTempDir ? { xctestrunTempDir } : {}),
      };

      return { connection, warnings: [] };
    } catch (err) {
      await runWithoutAbortSignal(async () => {
        if (monitoredRunner) {
          monitoredRunner.stopMonitor();
          await terminateRunner(monitoredRunner.process);
        }
        if (runnerPid !== undefined) {
          await this.deps.devicectl.terminateProcess(selected.identifier, runnerPid).catch(() => {});
        }
        await forwarderHandle?.close().catch(() => {});
        if (xctestrunTempDir) {
          await fsp.rm(xctestrunTempDir, { recursive: true, force: true }).catch(() => {});
        }
      });
      throw err;
    }
  }

  async disposeHost(c: IosHostConnection): Promise<void> {
    this.disposed.add(c);
    const conn = c as Partial<IosDeviceConnection>;
    try {
      if (conn.runnerProcess) await terminateRunner(conn.runnerProcess);
      if (typeof conn.runnerPid === "number" && conn.runnerPid > 0 && conn.coreDeviceId) {
        await this.deps.devicectl.terminateProcess(conn.coreDeviceId, conn.runnerPid).catch(() => {});
      }
    } catch {
      // Best-effort runner termination
    }

    await conn.forwarderClose?.().catch(() => {});

    const inflight = this.inFlightCrashSyncs.get(c);
    if (inflight) await inflight.promise.catch(() => {});

    if (conn.crashStagingDir) {
      await fsp.rm(conn.crashStagingDir, { recursive: true, force: true }).catch(() => {});
    }
    if (conn.xctestrunTempDir) {
      await fsp.rm(conn.xctestrunTempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async listRawApps(c: IosHostConnection, includeSystemApps: boolean): Promise<AppInfo[]> {
    const conn = this.requireDeviceConnection(c);
    const entries = await this.deps.devicectl.listApps(conn.coreDeviceId);
    const out: AppInfo[] = [];
    for (const entry of entries) {
      const appId = entry.bundleIdentifier.trim();
      if (!appId) continue;
      if (!includeSystemApps) {
        if (entry.isHidden || (!entry.isRemovable && !entry.isDeveloper) || appId.startsWith("com.apple.")) {
          continue;
        }
      }
      out.push({ appId, name: entry.name || null });
    }
    return out;
  }

  async launchApp(c: IosHostConnection, bundleId: string): Promise<void> {
    const conn = this.requireDeviceConnection(c);
    await this.deps.devicectl.launchProcess(conn.coreDeviceId, bundleId, { activate: true });
  }

  resolveReportsDir(c: IosHostConnection): string {
    return this.requireDeviceConnection(c).crashStagingDir;
  }

  excludedDiagnosticApps(c: IosHostConnection): ReadonlySet<string> {
    const conn = this.requireDeviceConnection(c);
    if (!conn.runnerBundleId || conn.helperBundleIds.has(conn.runnerBundleId)) {
      return conn.helperBundleIds;
    }
    return new Set([...conn.helperBundleIds, conn.runnerBundleId]);
  }

  async syncDiagnostics(c: IosHostConnection, sinceEpochMs: number): Promise<void> {
    const conn = this.requireDeviceConnection(c);
    const existing = this.inFlightCrashSyncs.get(conn);
    if (existing) {
      await existing.promise;
      if (sinceEpochMs >= existing.sinceEpochMs) return;
      return this.syncDiagnostics(conn, sinceEpochMs);
    }
    const entry = { sinceEpochMs, promise: Promise.resolve() };
    entry.promise = this.performCrashSync(conn, sinceEpochMs).finally(() => {
      if (this.inFlightCrashSyncs.get(conn) === entry) this.inFlightCrashSyncs.delete(conn);
    });
    this.inFlightCrashSyncs.set(conn, entry);
    return entry.promise;
  }

  private async performCrashSync(conn: IosDeviceConnection, sinceEpochMs: number): Promise<void> {
    if (this.disposed.has(conn)) return;
    const remoteFiles = await this.deps.devicectl.listCrashFiles(conn.coreDeviceId).catch(() => null);
    if (!remoteFiles || this.disposed.has(conn)) return;

    const candidates = remoteFiles
      .filter((f) => {
        if (!f.name.toLowerCase().endsWith(".ips") && !f.relativePath.toLowerCase().endsWith(".ips")) {
          return false;
        }
        if (conn.copiedCrashFiles.has(f.relativePath)) return false;
        if (
          typeof f.modifiedEpochMs === "number" &&
          f.modifiedEpochMs < sinceEpochMs - CRASH_MTIME_SKEW_MARGIN_MS
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) =>
        (a.modifiedEpochMs ?? 0) !== (b.modifiedEpochMs ?? 0)
          ? (a.modifiedEpochMs ?? 0) - (b.modifiedEpochMs ?? 0)
          : a.relativePath.localeCompare(b.relativePath),
      )
      .slice(-MAX_CRASH_FILES_COPIED_PER_POLL);

    if (candidates.length === 0 || this.disposed.has(conn)) return;
    await fsp.mkdir(conn.crashStagingDir, { recursive: true });
    for (const file of candidates) {
      if (this.disposed.has(conn)) return;
      const destPath = path.join(conn.crashStagingDir, sanitizeCrashLocalFilename(file.relativePath));
      try {
        await this.deps.devicectl.copyCrashFile(conn.coreDeviceId, file.relativePath, destPath);
        conn.copiedCrashFiles.add(file.relativePath);
      } catch {
        // Best-effort copy; retryable on next poll if transient
      }
    }
  }
}

export class IosDeviceProvider extends IosProvider<IosDeviceConnection> {
  override readonly platform = "ios-device" as const;

  constructor(deps?: Partial<IosDeviceProviderDeps>) {
    super(new DeviceHostAdapter(deps));
  }
}
