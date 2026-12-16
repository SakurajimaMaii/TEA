import type { PressKey } from "../params.js";
import type { AppInfo } from "../reply.js";
import { TimelineEvent } from "../timeline.js";

export interface FrameMeta {
  width: number;
  height: number;
  format: string;
}

export interface Frame {
  bytes: Buffer;
  meta: FrameMeta;
}

export const HOLD_MS = 700;

export const TARGET_PLATFORMS = ["android", "ios-simulator", "ios-device"] as const;
export type TargetPlatform = (typeof TARGET_PLATFORMS)[number];
export const EXPOSED_PLATFORMS = ["android", "ios-simulator"] as const;
export type ExposedPlatform = (typeof EXPOSED_PLATFORMS)[number];
export type OsFamily = "android" | "ios";

export function platformOsFamily(platform: TargetPlatform | OsFamily): OsFamily {
  return platform === "android" ? "android" : "ios";
}

export function isIosPlatform(
  platform: TargetPlatform | OsFamily | null | undefined,
): boolean {
  return platform === "ios" || platform === "ios-simulator" || platform === "ios-device";
}

export function foregroundHeader(
  platform: TargetPlatform,
  value: string | null | undefined,
): string {
  const label = isIosPlatform(platform) ? "app" : "page";
  return `${label}: ${value && value.length > 0 ? value : "null"}`;
}

export function foregroundField(
  platform: TargetPlatform,
  value: string | null,
): { app: string | null } | { page: string | null } {
  return isIosPlatform(platform) ? { app: value } : { page: value };
}

export function currentForegroundField(
  platform: TargetPlatform,
  value: string | null,
): { currentApp: string | null } | { currentPage: string | null } {
  return isIosPlatform(platform) ? { currentApp: value } : { currentPage: value };
}

export function normalizeOsFamily(raw: string | null | undefined): OsFamily | null {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === "android") return "android";
  if (trimmed === "ios" || trimmed === "ios-simulator" || trimmed === "ios-device") {
    return "ios";
  }
  return null;
}

export interface PlatformCapabilities {
  readonly platform: TargetPlatform;
  readonly supportedKeys: readonly PressKey[];
  readonly supportsAppEntry: boolean;
  readonly supportsInputAppend: boolean;
  readonly supportsElementRef: boolean;
}

export interface PrepareResult {
  connection: Connection;
  warnings: string[];
}

export type DeviceOp =
  | "find_elements"
  | "resolve_ref"
  | "click_element"
  | "click_screen"
  | "long_press"
  | "type_text"
  | "swipe"
  | "press_key"
  | "wait_transient"
  | "landing";

/**
 * Replaces a leading host `homeDir` prefix with `"~"` so MCP-facing diagnostics
 * and traces never expose the local OS username.
 */
export function redactHomePath(rawPath: string, homeDir: string): string {
  const trimmedHome = homeDir.replace(/\/+$/, "");
  if (!trimmedHome) return rawPath;
  if (rawPath === trimmedHome) return "~";
  if (rawPath.startsWith(`${trimmedHome}/`)) {
    return `~${rawPath.slice(trimmedHome.length)}`;
  }
  return rawPath;
}

export interface TransientWaitResult {
  matched: boolean;
  timedOut: boolean;
  kind?: "toast" | "notification";
  text?: string;
  elapsedMs: number;
}

export type DeviceErrorKind =
  | "command"
  | "unreachable"
  | "authentication"
  | "timeout"
  | "failure";

export class DeviceError extends Error {
  readonly kind: DeviceErrorKind;
  readonly code: string;

  constructor(kind: DeviceErrorKind, code: string, message: string) {
    super(message);
    this.name = "DeviceError";
    this.kind = kind;
    this.code = code;
  }

  static command(message: string): DeviceError {
    return new DeviceError("command", "command_failed", message);
  }

  static unreachable(message: string): DeviceError {
    return new DeviceError("unreachable", "device_unreachable", message);
  }

  static authentication(message: string): DeviceError {
    return new DeviceError("authentication", "authentication_failed", message);
  }

  static timeout(message: string): DeviceError {
    return new DeviceError("timeout", "timeout", message);
  }

  static failure(code: string, message: string): DeviceError {
    return new DeviceError("failure", code, message);
  }
}

export const HELPER_SETUP_SCRIPT_REL_PATH = "<tea_skill_dir>/scripts/setup-helper.mjs";

export function formatHelperSetupCommand(
  platform: ExposedPlatform,
  deviceId?: string | null,
): string {
  const trimmedDevice = deviceId?.trim();
  const deviceArg = trimmedDevice
    ? ` --device ${/\s/.test(trimmedDevice) ? JSON.stringify(trimmedDevice) : trimmedDevice}`
    : "";
  return `node ${HELPER_SETUP_SCRIPT_REL_PATH} --platform ${platform}${deviceArg}`;
}

export function helperSetupRequiredError(
  platform: TargetPlatform,
  reason: string,
  deviceId?: string | null,
): DeviceError {
  if (platform === "ios-device") {
    const trimmedDevice = deviceId?.trim();
    const deviceArg = trimmedDevice ? `, device: ${JSON.stringify(trimmedDevice)}` : "";
    return DeviceError.failure(
      "helper_setup_required",
      `${reason} Build the unsigned device helper via \`apps/ios-helper/scripts/build-device-unsigned.sh\` and run internal \`runHelperSetup({ platform: "ios-device"${deviceArg} })\` in \`mcp_server/src/device/setup.ts\` (\`ios-device\` is not exposed in \`setup-helper.mjs\`).`,
    );
  }
  const cmd = formatHelperSetupCommand(platform, deviceId);
  return DeviceError.failure(
    "helper_setup_required",
    `${reason} Setup command: \`${cmd}\``,
  );
}

export interface EnvBaseline {
  orientation: string | null;
  screenState: string | null;
  networkState: string | null;
}

export function emptyEnvBaseline(): EnvBaseline {
  return {
    orientation: null,
    screenState: null,
    networkState: null,
  };
}

export interface UiSignals {
  nowEpochMs: number | null;
  keyboardVisible: boolean | null;
  activeApp?: string | null;
  events: TimelineEvent[];
}

export function emptyUiSignals(): UiSignals {
  return {
    nowEpochMs: null,
    keyboardVisible: null,
    events: [],
  };
}

export interface CrashReport {
  timestampMs: number;
  app: string;
  pid: number | null;
  summary: string;
  stack: string[];
  preCrashLogs: string[];
}

export function formatCrashLogFile(report: CrashReport): string {
  const lines = [
    `timestamp_ms: ${report.timestampMs}`,
    `app: ${report.app}`,
    `pid: ${report.pid ?? "unknown"}`,
    `summary: ${report.summary}`,
    "",
    "=== stack ===",
    ...report.stack,
  ];
  if (report.preCrashLogs.length > 0) {
    lines.push("", "=== pre_crash_logs ===", ...report.preCrashLogs);
  }
  return `${lines.join("\n")}\n`;
}

export function formatCrashDetail(report: CrashReport, logPath: string): string {
  const pidPart = report.pid !== null ? ` (pid=${report.pid})` : "";
  return `${report.app}${pidPart} log_path: ${logPath}`;
}

export interface AnrReport {
  timestampMs: number;
  app: string;
  pid: number | null;
  reason: string;
  exitInfo: string | null;
  preAnrLogs: string[];
}

export function formatAnrLogFile(report: AnrReport): string {
  const lines = [
    `timestamp_ms: ${report.timestampMs}`,
    `app: ${report.app}`,
    `pid: ${report.pid ?? "unknown"}`,
    `reason: ${report.reason}`,
  ];
  if (report.exitInfo) {
    lines.push("", "=== exit_info ===", report.exitInfo);
  }
  if (report.preAnrLogs.length > 0) {
    lines.push("", "=== pre_anr_logs ===", ...report.preAnrLogs);
  }
  return `${lines.join("\n")}\n`;
}

export function formatAnrDetail(report: AnrReport, logPath: string): string {
  const pidPart = report.pid !== null ? ` (pid=${report.pid})` : "";
  return `${report.app}${pidPart} reason: ${report.reason} log_path: ${logPath}`;
}

export interface WatchdogReport {
  timestampMs: number;
  app: string;
  pid: number | null;
  terminationCode: string;
  reason: string;
  stack: string[];
}

export function formatWatchdogLogFile(report: WatchdogReport): string {
  const lines = [
    `timestamp_ms: ${report.timestampMs}`,
    `app: ${report.app}`,
    `pid: ${report.pid ?? "unknown"}`,
    `termination_code: ${report.terminationCode}`,
    `reason: ${report.reason}`,
  ];
  if (report.stack.length > 0) {
    lines.push("", "=== stack ===", ...report.stack);
  }
  return `${lines.join("\n")}\n`;
}

export function formatWatchdogDetail(report: WatchdogReport, logPath: string): string {
  const pidPart = report.pid !== null ? ` (pid=${report.pid})` : "";
  return `${report.app}${pidPart} code=${report.terminationCode} reason: ${report.reason} log_path: ${logPath}`;
}

export interface DeviceEventBatch {
  events: TimelineEvent[];
  anrs: AnrReport[];
  watchdogs?: WatchdogReport[];
  maxEpochMs: number | null;
  updatedEnv: EnvBaseline;
  discoveredPackages: string[];
}

export interface Connection {
  serial: string;
  token?: string;
}

export interface ProviderRuntimeInfo {
  hardwareKeyboardConnected?: boolean | null;
}

export interface DisplayMetrics {
  width: number;
  height: number;
}

export interface FindElementsCaptureResult {
  matches: string;
  /** Foreground page/app identifier captured atomically with `matches`, if supplied by the provider. */
  page?: string | null;
  /** Display dimensions captured atomically with `matches`, if supplied by the provider. */
  geometry?: DisplayMetrics | null;
}

export interface AccessibilityReadinessResult {
  ready: boolean;
  app: string | null;
  detail?: string;
}

export interface TreeCaptureResult {
  tree: string;
  /** Foreground page/app identifier captured atomically with `tree`, if supplied by the provider. */
  page?: string | null;
}

export interface DeviceProvider {
  readonly platform: TargetPlatform;
  capabilities(): PlatformCapabilities;
  prepare(requested?: string | null): Promise<PrepareResult>;
  dispose?(c: Connection): Promise<void>;
  runtimeInfo?(c: Connection): Promise<ProviderRuntimeInfo | null>;
  displayMetrics?(c: Connection): Promise<DisplayMetrics | null>;
  findElements?(
    c: Connection,
    body: Record<string, unknown>,
  ): Promise<FindElementsCaptureResult>;
  drainBufferedEvents?(
    c: Connection,
    toDeviceEpochMs: (hostEpochMs: number) => number,
  ): TimelineEvent[];
  deviceEpochMs(c: Connection): Promise<number | null>;
  page(c: Connection): Promise<string | null>;
  isAccessibilityReady?(
    c: Connection,
    targetAppId?: string | null,
  ): Promise<AccessibilityReadinessResult>;
  tree(c: Connection, system?: boolean): Promise<TreeCaptureResult>;
  shot(c: Connection): Promise<Frame>;
  apps(c: Connection, includeSystemApps: boolean): Promise<AppInfo[]>;
  launch(c: Connection, appId: string, entry?: string): Promise<string>;
  stop(c: Connection, appId: string): Promise<void>;
  openUrl(c: Connection, rawUrl: string): Promise<string>;
  setClipboard(c: Connection, text: string): Promise<string>;
  pressKey(c: Connection, key: PressKey, count?: number): Promise<string>;
  perform(c: Connection, op: DeviceOp, body: Record<string, unknown>): Promise<string>;
  waitTransient(
    c: Connection,
    body: { text: string; match_mode: string; timeout_ms: number },
  ): Promise<TransientWaitResult>;
  uiSignals(c: Connection): Promise<UiSignals>;
  pollCrashes(
    c: Connection,
    sinceEpochMs: number,
  ): Promise<{ reports: CrashReport[]; maxEpochMs: number | null }>;
  pollSystemEvents(
    c: Connection,
    sinceEpochMs: number,
    trackedPackages: ReadonlySet<string>,
    lastKnownPage: string | null,
    envBaseline: EnvBaseline,
  ): Promise<DeviceEventBatch>;
}

export function basePackageName(procOrPkg: string): string {
  return (procOrPkg.split("/")[0] ?? procOrPkg).split(":")[0]!.trim();
}
