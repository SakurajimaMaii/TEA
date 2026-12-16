import {
  type ExecFileFn,
  type FsOps,
  type SpawnFn,
  type SpawnedProcess,
} from "../process.js";
import {
  Connection,
  DeviceError,
  ProviderRuntimeInfo,
} from "../types.js";
import type { AppInfo } from "../../reply.js";
import type { DevicectlClient, PhysicalIosDevice } from "./device/devicectl.js";
import type { ParsedIpsDiagnostic } from "./ips.js";
import { normalizeIosUdid } from "./plist.js";

export type IosTargetPlatform = "ios-simulator" | "ios-device";

export interface PingInfo {
  scale: number;
  widthPx: number;
  heightPx: number;
  nowEpochMs: number | null;
}

export interface WaitForPingOptions {
  attempts?: number;
  intervalMs?: number;
  signal?: AbortSignal;
  checkAbortReason?: () => string | null;
  formatTimeoutDetail?: () => string;
  label?: string;
}

export type WaitForPingFn = (port: number, opts?: WaitForPingOptions) => Promise<PingInfo>;

export interface IosHostConnection extends Connection {
  port: number;
  scale: number;
  widthPx: number;
  heightPx: number;
  deviceEpochMs?: number;
  name?: string;
  runnerProcess?: SpawnedProcess;
  runnerExitDetail?: () => string | null;
  stopRunnerMonitor?: () => void;
}

export interface IosHostAdapter<TConn extends IosHostConnection = IosHostConnection> {
  readonly platform: IosTargetPlatform;
  readonly platformLabel: string;
  readonly ipsPlatformCode: 7 | 2;
  readonly fetchImpl: typeof globalThis.fetch;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly fsOps?: Partial<FsOps>;
  readonly nowMs?: () => number;
  prepareHost(
    requested: string | null | undefined,
    waitForPing: WaitForPingFn,
  ): Promise<{ connection: TConn; warnings: string[] }>;
  disposeHost(c: IosHostConnection): Promise<void>;
  listRawApps(c: IosHostConnection, includeSystemApps: boolean): Promise<AppInfo[]>;
  launchApp(c: IosHostConnection, bundleId: string): Promise<void>;
  resolveReportsDir(c: IosHostConnection): string;
  matchesDiagnostic?(diag: ParsedIpsDiagnostic, c: IosHostConnection): boolean;
  excludedDiagnosticApps?(c: IosHostConnection): ReadonlySet<string> | undefined;
  syncDiagnostics?(c: IosHostConnection, sinceEpochMs: number): Promise<void>;
  runtimeInfo?(c: IosHostConnection): Promise<ProviderRuntimeInfo | null>;
}

export interface BootedSimulator {
  udid: string;
  name: string;
  runtime: string;
  state: string;
  isAvailable: boolean;
}

export function selectBootedSimulator(
  booted: BootedSimulator[],
  requested?: string | null,
  flagHint = "Specify `device` (UDID)",
): BootedSimulator {
  if (booted.length === 0) {
    throw DeviceError.unreachable(
      "No booted iOS Simulator found. Boot a simulator first (TEA never auto-boots simulators).",
    );
  }
  const trimmed = requested?.trim() || null;
  if (trimmed) {
    const hit = booted.find((s) => s.udid === trimmed);
    if (!hit) {
      const candidates = booted.map((s) => `${s.name} (${s.udid})`).join(", ");
      throw DeviceError.failure(
        "invalid_argument",
        `Requested iOS Simulator ${JSON.stringify(trimmed)} is not booted. Booted simulators: ${candidates}.`,
      );
    }
    return hit;
  }
  if (booted.length === 1) return booted[0]!;
  const candidates = booted.map((s) => `${s.name} (${s.udid})`).join(", ");
  throw DeviceError.failure(
    "invalid_argument",
    `Expected 1 booted iOS Simulator; found ${booted.length}. ${flagHint}: ${candidates}.`,
  );
}

export function selectPhysicalDevice(
  devices: PhysicalIosDevice[],
  requested?: string | null,
  flagHint = "Specify `device` (UDID)",
): PhysicalIosDevice {
  if (devices.length === 0) {
    throw DeviceError.unreachable(
      "No physical iOS device found via xcrun devicectl. Connect an iOS device via USB, unlock it, and trust this Mac.",
    );
  }
  const trimmed = requested?.trim() || null;
  if (trimmed) {
    const norm = normalizeIosUdid(trimmed);
    const hit = devices.find(
      (d) =>
        normalizeIosUdid(d.udid) === norm ||
        d.identifier.toLowerCase() === trimmed.toLowerCase(),
    );
    if (!hit) {
      const candidates = devices
        .map((d) => `${d.name} (udid=${d.udid}, id=${d.identifier}, tunnel=${d.tunnelState})`)
        .join(", ");
      throw DeviceError.failure(
        "invalid_argument",
        `Requested physical iOS device ${JSON.stringify(trimmed)} was not found. Known devices: ${candidates}.`,
      );
    }
    return hit;
  }
  const connected = devices.filter((d) => d.tunnelState.toLowerCase() === "connected");
  if (connected.length === 1) return connected[0]!;
  if (connected.length > 1) {
    const candidates = connected.map((d) => `${d.name} (${d.udid})`).join(", ");
    throw DeviceError.failure(
      "invalid_argument",
      `Expected 1 connected physical iOS device; found ${connected.length}. ${flagHint}: ${candidates}.`,
    );
  }
  if (devices.length === 1) return devices[0]!;
  const candidates = devices
    .map((d) => `${d.name} (${d.udid}, tunnel=${d.tunnelState})`)
    .join(", ");
  throw DeviceError.failure(
    "invalid_argument",
    `Expected 1 connected physical iOS device; found ${devices.length} devices with none connected. ${flagHint}: ${candidates}.`,
  );
}

export async function assertPhysicalDeviceReady(
  devicectl: Pick<DevicectlClient, "getLockState">,
  selected: PhysicalIosDevice,
): Promise<void> {
  if (selected.pairingState.toLowerCase() !== "paired") {
    throw DeviceError.failure(
      "device_not_paired",
      `iOS device "${selected.name}" (${selected.udid}) is not paired (pairingState=${selected.pairingState}). Unlock the device and tap "Trust This Computer".`,
    );
  }
  if (selected.developerModeStatus.toLowerCase() !== "enabled") {
    throw DeviceError.failure(
      "developer_mode_disabled",
      `Developer Mode is not enabled on "${selected.name}" (${selected.udid}) (developerModeStatus=${selected.developerModeStatus}). Enable Settings -> Privacy & Security -> Developer Mode and reboot.`,
    );
  }
  if (selected.tunnelState.toLowerCase() !== "connected") {
    throw DeviceError.unreachable(
      `CoreDevice tunnel is not connected for "${selected.name}" (${selected.udid}) (tunnelState=${selected.tunnelState}). Connect via USB cable and unlock the device.`,
    );
  }
  const lockState = await devicectl.getLockState(selected.identifier);
  if (lockState.passcodeRequired || !lockState.unlockedSinceBoot) {
    throw DeviceError.failure(
      "device_locked",
      `iOS device "${selected.name}" (${selected.udid}) is locked (passcodeRequired=${lockState.passcodeRequired}, unlockedSinceBoot=${lockState.unlockedSinceBoot}). Unlock the device screen and retry.`,
    );
  }
}

export interface MonitoredRunnerProcess {
  process: SpawnedProcess;
  getExitDetail: () => string | null;
  getOutputTail: () => string;
  stopMonitor: () => void;
}

/**
 * Spawns `xcodebuild test-without-building` and keeps exit status + a rolling 4KB
 * stdout/stderr tail attached for the full lifetime of the connection (fixing post-prepare
 * runner crash observability).
 */
export function spawnXctestrunRunner(opts: {
  spawn: SpawnFn;
  xctestrunPath: string;
  destination: string;
  env: NodeJS.ProcessEnv;
}): MonitoredRunnerProcess {
  const proc = opts.spawn(
    "xcodebuild",
    [
      "test-without-building",
      "-xctestrun",
      opts.xctestrunPath,
      "-destination",
      opts.destination,
      "-only-testing:TeaHelperUITests/TeaHelperUITests/testRunner",
    ],
    {
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let exitedDetail: string | null = null;
  let outputTail = "";
  const appendTail = (chunk: unknown) => {
    const str = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk ?? "");
    outputTail = (outputTail + str).slice(-4000);
  };
  const onExit = (code: unknown, sig: unknown) => {
    exitedDetail = `xcodebuild test-without-building exited early (code=${String(code)}, signal=${String(sig)})`;
  };
  const onError = (err: unknown) => {
    if (!exitedDetail) {
      exitedDetail = `xcodebuild test-without-building failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  };
  proc.stdout?.on("data", appendTail);
  proc.stderr?.on("data", appendTail);
  proc.once?.("exit", onExit);
  proc.on?.("error", onError);

  const getExitDetail = (): string | null => {
    if (!exitedDetail) return null;
    const tail = outputTail.trim();
    return tail ? `${exitedDetail}: ${tail}` : exitedDetail;
  };

  const stopMonitor = () => {
    proc.on?.("error", () => {});
    proc.removeListener?.("error", onError);
    proc.removeListener?.("exit", onExit);
    proc.stdout?.removeListener?.("data", appendTail);
    proc.stderr?.removeListener?.("data", appendTail);
    proc.stdout?.resume?.();
    proc.stderr?.resume?.();
  };

  return {
    process: proc,
    getExitDetail,
    getOutputTail: () => outputTail,
    stopMonitor,
  };
}

export type { ExecFileFn };
