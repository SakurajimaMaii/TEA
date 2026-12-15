import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  abortableSleep,
  combineAbortSignals,
  currentAbortSignal,
  isAbortLikeError,
  runWithoutAbortSignal,
} from "../abort.js";
import { type ApkVersionInfo, apkVersionInfo, resolveAdb, resolveApk } from "../config.js";
import { Frame } from "../observation.js";
import { type PressKey, validateOpenUrl } from "../params.js";
import { AppInfo } from "../reply.js";
import { parseCompactTreeDimensions } from "../text.js";
import { TimelineEvent, formatPageTransition, simpleTimelineEvent } from "../timeline.js";
import {
  AndroidUserInputMonitor,
  type InputProcessSpawner,
} from "./android-input-monitor.js";
import {
  computePerformBudgetMs,
  parseScreenshotResponse,
  parseTransientWaitResult,
  requestError,
  responseError,
} from "./helper-http.js";
import {
  AnrReport,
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
  TransientWaitResult,
  UiSignals,
  basePackageName,
  emptyUiSignals,
  helperSetupRequiredError,
  pkgMatchesTracked,
} from "./types.js";

export { parseTransientWaitResult, responseError } from "./helper-http.js";
export {
  AndroidUserInputMonitor,
  parseGeteventLine,
  type BufferedUserInteraction,
  type InputProcessSpawner,
  type SpawnedInputProcess,
} from "./android-input-monitor.js";

export interface AndroidConnection extends Connection {
  token: string;
  port: number;
  sdkInt?: number | null;
  inputMonitor?: AndroidUserInputMonitor;
  refreshing?: Promise<void> | null;
}

export interface AndroidPrepareResult extends PrepareResult {
  connection: AndroidConnection;
}

export const DEVICE_HELPER_PORT = 18888;
export const HELPER_PKG = "dev.tea.androidhelper";
const XIAOMI_APP_LIST_OP = "10022";
export const HELPER_SERVICE =
  "dev.tea.androidhelper/dev.tea.androidhelper.helper.HelperAccessibilityService";

export function parseForwardedPort(stdout: string): number | null {
  const trimmed = stdout.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const port = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

export function parseDumpsysPackageVersion(out: string): ApkVersionInfo | null {
  let versionCode: number | null = null;
  let versionName: string | null = null;
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (versionCode === null) {
      const m = /\bversionCode=(\d+)/.exec(trimmed);
      if (m) {
        const parsed = Number.parseInt(m[1]!, 10);
        if (Number.isInteger(parsed) && parsed > 0) versionCode = parsed;
      }
    }
    if (versionName === null) {
      const m = /\bversionName=(\S+)/.exec(trimmed);
      if (m?.[1]) versionName = m[1].trim();
    }
    if (versionCode !== null && versionName !== null) break;
  }
  if (versionCode !== null || versionName !== null) {
    return { versionCode, versionName };
  }
  return null;
}

export function parseAdbDevicesList(stdout: string): string[] {
  const lines = stdout.split(/\r?\n/).slice(1);
  const serials: string[] = [];
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && parts[1] === "device" && parts[0]) {
      serials.push(parts[0]);
    }
  }
  return serials;
}

export function selectAndroidDevice(
  devices: readonly string[],
  requested?: string | null,
  flagHint = "Specify `device` (serial)",
): string {
  if (devices.length === 0) {
    throw DeviceError.unreachable(
      "No online Android device found via `adb devices`. Connect a device with USB debugging enabled or start an emulator.",
    );
  }
  const trimmedReq = requested?.trim() || null;
  if (trimmedReq) {
    if (!devices.includes(trimmedReq)) {
      throw DeviceError.failure(
        "invalid_argument",
        `Requested Android device ${JSON.stringify(trimmedReq)} is not online. Online devices: ${devices.join(", ")}.`,
      );
    }
    return trimmedReq;
  }
  if (devices.length === 1) {
    return devices[0]!;
  }
  throw DeviceError.failure(
    "invalid_argument",
    `Expected 1 online Android device; found ${devices.length}. ${flagHint}: ${devices.join(", ")}.`,
  );
}

export function parseAndroidPingMetrics(raw: string): DisplayMetrics | null {
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    parsed = value as Record<string, unknown>;
  } catch {
    return null;
  }
  if (parsed.ok !== true) return null;
  const { width, height } = parsed;
  if (
    typeof width !== "number" ||
    !Number.isSafeInteger(width) ||
    width <= 0 ||
    typeof height !== "number" ||
    !Number.isSafeInteger(height) ||
    height <= 0
  ) {
    return null;
  }
  return { width, height };
}

function parsePositiveIntHeader(response: Response, name: string): number | null {
  const raw = response.headers.get(name);
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function isAndroidApkVersionMismatch(
  installedVer: ApkVersionInfo | null,
  localVer: ApkVersionInfo | null,
): boolean {
  if (!installedVer || !localVer) return false;
  const codeMismatch =
    installedVer.versionCode !== null &&
    localVer.versionCode !== null &&
    installedVer.versionCode !== localVer.versionCode;
  const nameMismatch =
    installedVer.versionName !== null &&
    localVer.versionName !== null &&
    installedVer.versionName !== localVer.versionName;
  return codeMismatch || nameMismatch;
}
const PRE_CRASH_LOG_LINES = 200;
const CRASH_STACK_MAX_LINES = 80;
const MAX_CRASHES_PER_POLL = 3;
const MAX_ANRS_PER_POLL = 3;
const MAX_EXIT_INFO_PKGS_PER_POLL = 2;
const NATIVE_TOMBSTONE_GRACE_MS = 700;

const EVENT_LOG_TAGS = [
  "wm_set_resumed_activity",
  "wm_create_activity",
  "wm_new_intent",
  "wm_activity_launch_time",
  "input_focus",
  "am_anr",
  "am_proc_start",
  "am_proc_died",
  "am_kill",
  "wm_set_requested_orientation",
  "configuration_changed",
  "screen_toggled",
  "wm_set_keyguard_shown",
  "connectivity_state_changed",
  "wifi_state_changed",
  "sysui_heads_up_status",
] as const;

function opPath(op: DeviceOp): string {
  switch (op) {
    case "find_elements":
      return "/find_elements";
    case "resolve_ref":
      return "/resolve_ref";
    case "click_element":
      return "/click_element";
    case "click_screen":
      return "/click_screen";
    case "long_press":
      return "/long_press_element";
    case "type_text":
      return "/text";
    case "swipe":
      return "/swipe";
    case "press_key":
      return "/key";
    case "wait_transient":
      return "/wait_transient";
    case "landing":
      return "/landing";
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return abortableSleep(ms, signal, () => DeviceError.timeout("Device operation cancelled."));
}

interface ExecResult {
  success: boolean;
  stdout: string;
  stderr: string;
}

export interface AndroidProviderOptions {
  spawnInputProcess?: InputProcessSpawner;
}

export class AndroidProvider implements DeviceProvider {
  readonly platform = "android" as const;
  readonly adb: string;
  private readonly spawnInputProcess?: InputProcessSpawner;
  private readonly disposedConnections = new WeakSet<Connection>();
  private readonly landedConnections = new WeakSet<Connection>();

  constructor(adb?: string, opts?: AndroidProviderOptions) {
    this.adb = adb ?? resolveAdb();
    this.spawnInputProcess = opts?.spawnInputProcess;
  }

  private isValidPort(port: unknown): port is number {
    return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
  }

  private requireConnection(c: Connection): AndroidConnection {
    const conn = c as Partial<AndroidConnection>;
    if (typeof conn.token !== "string" || conn.token.length === 0) {
      throw DeviceError.authentication("Android helper connection is missing a session token.");
    }
    if (!this.isValidPort(conn.port)) {
      throw DeviceError.unreachable("Android helper connection is missing a valid forwarded port.");
    }
    return conn as AndroidConnection;
  }

  private async sendBestEffortLanding(conn: Partial<AndroidConnection>): Promise<void> {
    if (!this.isValidPort(conn.port) || typeof conn.token !== "string" || conn.token.length === 0) {
      return;
    }
    try {
      const res = await fetch(`http://127.0.0.1:${conn.port}/landing`, {
        method: "POST",
        headers: {
          "X-Tea-Token": conn.token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ reason: "disposed", note: "Session disposed" }),
        signal: AbortSignal.timeout(1500),
      });
      await res?.body?.cancel?.().catch(() => {});
    } catch {
      // Best-effort graceful helper shutdown (device may already be offline)
    }
  }

  private startUserInputMonitor(serial: string): AndroidUserInputMonitor {
    return new AndroidUserInputMonitor({
      adb: this.adb,
      serial,
      ...(this.spawnInputProcess ? { spawn: this.spawnInputProcess } : {}),
    });
  }

  async dispose(c: Connection): Promise<void> {
    if (!c || typeof c !== "object") return;
    if (this.disposedConnections.has(c)) return;
    this.disposedConnections.add(c);
    const conn = c as Partial<AndroidConnection>;
    if (conn.inputMonitor) {
      conn.inputMonitor.stop();
      conn.inputMonitor = undefined;
    }
    await runWithoutAbortSignal(async () => {
      if (!this.landedConnections.has(c)) {
        this.landedConnections.add(c);
        await this.sendBestEffortLanding(conn);
      }
      if (
        typeof conn.serial === "string" &&
        conn.serial.trim().length > 0 &&
        this.isValidPort(conn.port)
      ) {
        try {
          await this.adbCmdWithTimeout(
            ["-s", conn.serial, "forward", "--remove", `tcp:${conn.port}`],
            5,
          );
        } catch {
          // Best-effort port forward cleanup
        }
      }
    });
  }

  drainBufferedEvents(
    c: Connection,
    toDeviceEpochMs: (hostEpochMs: number) => number,
  ): TimelineEvent[] {
    if (!c || typeof c !== "object") return [];
    const monitor = (c as AndroidConnection).inputMonitor;
    if (!monitor) return [];
    return monitor
      .drain()
      .map((ev) =>
        simpleTimelineEvent(toDeviceEpochMs(ev.hostEpochMs), "user_interaction", ev.detail),
      );
  }

  capabilities(): PlatformCapabilities {
    return {
      platform: "android",
      supportedKeys: ["home", "enter", "backspace", "paste", "back", "recents", "notifications"],
      supportsAppEntry: true,
      supportsInputAppend: true,
      supportsElementRef: false,
    };
  }

  private async response(
    c: AndroidConnection,
    endpointPath: string,
    body: unknown | null,
    budgetMs: number,
  ): Promise<Response> {
    const extSignal = currentAbortSignal();
    let token = c.token;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (extSignal?.aborted) {
        throw DeviceError.timeout(
          `Request ${endpointPath} cancelled; the device session is retained.`,
        );
      }
      let res: Response;
      try {
        res = await fetch(`http://127.0.0.1:${c.port}${endpointPath}`, {
          method: body !== null ? "POST" : "GET",
          headers: {
            "X-Tea-Token": token,
            ...(body !== null ? { "Content-Type": "application/json" } : {}),
          },
          body: body !== null ? JSON.stringify(body) : undefined,
          signal: combineAbortSignals(AbortSignal.timeout(budgetMs), extSignal),
        });
      } catch (err) {
        throw requestError(err, endpointPath, budgetMs, extSignal);
      }

      if ((res.status === 401 || res.status === 403) && attempt === 0) {
        await res.body?.cancel?.().catch(() => {});
        if (!c.refreshing) {
          const observedToken = token;
          c.refreshing = (async () => {
            if (c.token === observedToken) {
              const fresh = randomUUID().replace(/-/g, "");
              try {
                await this.setToken(c.serial, fresh);
                c.token = fresh;
              } catch (err) {
                if (err instanceof DeviceError && err.kind === "timeout") {
                  throw err;
                }
                throw DeviceError.unreachable(err instanceof Error ? err.message : String(err));
              }
            }
          })().finally(() => {
            c.refreshing = null;
          });
        }
        await c.refreshing;
        token = c.token;
        continue;
      }

      return res;
    }
    throw DeviceError.unreachable("Bounded authentication retry exhausted");
  }

  async getText(c: Connection, endpointPath: string): Promise<string> {
    return this.requestText(c, endpointPath, null, 6000);
  }

  private async requestTextWithResponse(
    c: Connection,
    endpointPath: string,
    body: unknown | null,
    budgetMs: number,
  ): Promise<{ text: string; response: Response }> {
    const extSignal = currentAbortSignal();
    const response = await this.response(this.requireConnection(c), endpointPath, body, budgetMs);
    let text: string;
    try {
      text = await response.text();
    } catch (err) {
      throw requestError(err, endpointPath, budgetMs, extSignal);
    }
    const err = responseError(response.status, text);
    if (err) throw err;
    return { text, response };
  }

  private async requestText(
    c: Connection,
    endpointPath: string,
    body: unknown | null,
    budgetMs: number,
  ): Promise<string> {
    const { text } = await this.requestTextWithResponse(c, endpointPath, body, budgetMs);
    return text;
  }

  async displayMetrics(c: Connection): Promise<DisplayMetrics | null> {
    const raw = await this.requestText(c, "/ping", null, 2000);
    return parseAndroidPingMetrics(raw);
  }

  async markActionBoundary(c: Connection): Promise<void> {
    try {
      await this.requestText(c, "/action_boundary", {}, 1500);
    } catch (err) {
      if (currentAbortSignal()?.aborted) throw err;
      // Best-effort: never block host-dispatched adb actions if helper lacks route or blips
    }
  }

  async findElements(
    c: Connection,
    body: Record<string, unknown>,
  ): Promise<FindElementsCaptureResult> {
    const budgetMs = computePerformBudgetMs(body);
    const { text, response } = await this.requestTextWithResponse(
      c,
      opPath("find_elements"),
      body,
      budgetMs,
    );
    const headerWidth = parsePositiveIntHeader(response, "X-Tea-Width");
    const headerHeight = parsePositiveIntHeader(response, "X-Tea-Height");
    let geometry: DisplayMetrics | null = null;
    if (headerWidth !== null && headerHeight !== null) {
      geometry = { width: headerWidth, height: headerHeight };
    } else {
      const fallback = parseCompactTreeDimensions(text);
      if (fallback) {
        geometry = { width: fallback.width, height: fallback.height };
      }
    }
    return {
      matches: text,
      geometry,
    };
  }

  async tree(c: Connection, system = false): Promise<string> {
    return this.getText(c, system ? "/tree?system=1" : "/tree");
  }

  async shot(c: Connection | AndroidConnection): Promise<Frame> {
    const sdkInt = (c as AndroidConnection).sdkInt;
    if (typeof sdkInt === "number" && sdkInt > 0 && sdkInt < 30) {
      return this.adbScreencap(c.serial);
    }
    return this.helperShot(c);
  }

  private async helperShot(c: Connection): Promise<Frame> {
    const extSignal = currentAbortSignal();
    const endpointPath = "/screenshot?quality=80";
    const budgetMs = 6000;
    const res = await this.response(this.requireConnection(c), endpointPath, null, budgetMs);
    if (!res.ok) {
      let text = "";
      try {
        text = await res.text();
      } catch (err) {
        throw requestError(err, endpointPath, budgetMs, extSignal);
      }
      throw (
        responseError(res.status, text) ??
        DeviceError.failure("screenshot_failed", "Screenshot failed.")
      );
    }

    let buf: Buffer;
    try {
      buf = Buffer.from(await res.arrayBuffer());
    } catch (err) {
      throw requestError(err, endpointPath, budgetMs, extSignal);
    }

    return parseScreenshotResponse(res, buf);
  }

  async adbScreencap(serial: string): Promise<Frame> {
    const extSignal = currentAbortSignal();
    if (extSignal?.aborted) {
      throw DeviceError.timeout("Screenshot cancelled.");
    }
    const bytes = await new Promise<Buffer>((resolve, reject) => {
      execFile(
        this.adb,
        ["-s", serial, "exec-out", "screencap", "-p"],
        {
          encoding: "buffer",
          maxBuffer: 32 * 1024 * 1024,
          timeout: 10_000,
          killSignal: "SIGKILL",
          signal: extSignal,
        },
        (error, stdout, stderr) => {
          if (error) {
            if (extSignal?.aborted || isAbortLikeError(error)) {
              reject(DeviceError.timeout("Screenshot cancelled."));
              return;
            }
            const errAny = error as NodeJS.ErrnoException & {
              killed?: boolean;
              signal?: string;
            };
            if (errAny.killed && errAny.signal === "SIGKILL") {
              reject(DeviceError.timeout("ADB screencap timed out after 10 seconds."));
              return;
            }
            const errMsg =
              Buffer.isBuffer(stderr) && stderr.length > 0
                ? stderr.toString("utf8").trim()
                : error.message;
            reject(
              DeviceError.failure(
                "screenshot_failed",
                `ADB screencap failed: ${errMsg}`,
              ),
            );
            return;
          }
          if (!Buffer.isBuffer(stdout)) {
            reject(
              DeviceError.failure(
                "screenshot_failed",
                "ADB screencap did not return binary output.",
              ),
            );
            return;
          }
          resolve(stdout);
        },
      );
    });

    const dims = parsePngDimensions(bytes);
    if (!dims) {
      throw DeviceError.failure(
        "screenshot_failed",
        "ADB screencap did not return a valid PNG image.",
      );
    }
    return {
      bytes,
      meta: {
        width: dims.width,
        height: dims.height,
        format: "png",
      },
    };
  }

  async perform(
    c: Connection,
    op: DeviceOp,
    body: Record<string, unknown>,
  ): Promise<string> {
    if (op === "resolve_ref") {
      throw DeviceError.failure("invalid_argument", "ref targeting is only supported on iOS platforms.");
    }
    const budgetMs = computePerformBudgetMs(body);
    const raw = await this.requestText(c, opPath(op), body, budgetMs);
    if (op === "landing") {
      this.landedConnections.add(c);
    }
    return raw;
  }

  async waitTransient(
    c: Connection,
    body: { text: string; match_mode: string; timeout_ms: number },
  ): Promise<TransientWaitResult> {
    const raw = await this.perform(c, "wait_transient", body);
    return parseTransientWaitResult(raw);
  }

  async uiSignals(c: Connection): Promise<UiSignals> {
    try {
      const raw = await this.requestText(c, "/state", null, 1500);
      return parseUiSignals(raw);
    } catch {
      return emptyUiSignals();
    }
  }

  async deviceEpochMs(c: Connection): Promise<number | null> {
    try {
      const raw = await this.adbShellWithTimeout(c.serial, "date +%s.%3N", 3);
      const ms = parseEpochMs(raw);
      if (ms !== null) return ms;
    } catch {
      // Fallback below
    }
    try {
      const raw = await this.adbShellWithTimeout(c.serial, "date +%s", 3);
      return parseEpochMs(raw);
    } catch {
      return null;
    }
  }

  async pollCrashes(
    c: Connection,
    sinceEpochMs: number,
  ): Promise<{ reports: CrashReport[]; maxEpochMs: number | null }> {
    const raw = await this.readCrashLogcat(c.serial, sinceEpochMs);
    if (raw === null) return { reports: [], maxEpochMs: null };

    let parsed = parseCrashLogcat(raw, sinceEpochMs);
    if (parsed.hasUnpairedNativeSignal) {
      const extSignal = currentAbortSignal();
      try {
        await sleep(NATIVE_TOMBSTONE_GRACE_MS, extSignal);
      } catch {
        return {
          reports: parsed.reports,
          maxEpochMs: parsed.maxEpochMs,
        };
      }
      const retryRaw = await this.readCrashLogcat(c.serial, sinceEpochMs);
      if (retryRaw !== null) {
        const retry = parseCrashLogcat(retryRaw, sinceEpochMs);
        parsed = {
          reports: retry.reports,
          maxEpochMs:
            retry.maxEpochMs !== null
              ? parsed.maxEpochMs !== null
                ? Math.max(parsed.maxEpochMs, retry.maxEpochMs)
                : retry.maxEpochMs
              : parsed.maxEpochMs,
          hasUnpairedNativeSignal: retry.hasUnpairedNativeSignal,
        };
      }
    }

    for (const report of parsed.reports) {
      if (report.pid !== null) {
        report.preCrashLogs = await this.readPidPreCrashLogs(c.serial, report.pid);
      }
    }

    return {
      reports: parsed.reports,
      maxEpochMs: parsed.maxEpochMs,
    };
  }

  async pollSystemEvents(
    c: Connection,
    sinceEpochMs: number,
    trackedPackages: ReadonlySet<string>,
    prevPage: string | null,
    envBaseline: EnvBaseline,
  ): Promise<DeviceEventBatch> {
    const raw = await this.readEventLogcat(c.serial, sinceEpochMs);
    if (raw === null) {
      return {
        events: [],
        anrs: [],
        maxEpochMs: null,
        updatedEnv: envBaseline,
        discoveredPackages: [],
      };
    }

    const parsed = parseEventLogcat(
      raw,
      sinceEpochMs,
      trackedPackages,
      prevPage,
      envBaseline,
    );

    const exitPkgs: string[] = [];
    for (const rawName of [
      ...parsed.procDied.map((d) => basePackageName(d.proc)),
      ...parsed.anrCandidates.map((a) => basePackageName(a.app)),
    ]) {
      if (rawName && !exitPkgs.includes(rawName)) {
        exitPkgs.push(rawName);
        if (exitPkgs.length >= MAX_EXIT_INFO_PKGS_PER_POLL) break;
      }
    }

    const exitMap = new Map<number, ExitInfoEntry>();
    for (const pkg of exitPkgs) {
      const dump = await this.readExitInfo(c.serial, pkg);
      if (dump !== null) {
        for (const [pid, entry] of parseExitInfo(dump)) {
          exitMap.set(pid, entry);
        }
      }
    }

    for (const died of parsed.procDied) {
      const exit = exitMap.get(died.pid);
      if (exit?.isIsolatedCleanup) continue;
      const reason = exit?.reasonLabel ?? died.killReason;
      const detail = reason
        ? `${died.proc} (pid=${died.pid}, reason=${reason})`
        : `${died.proc} (pid=${died.pid})`;
      parsed.events.push({
        epochMs: died.ts,
        kind: "process_died",
        pkg: basePackageName(died.proc),
        component: null,
        pid: died.pid,
        detail,
      });
    }

    const anrStart = Math.max(0, parsed.anrCandidates.length - MAX_ANRS_PER_POLL);
    const anrs: AnrReport[] = [];
    for (const cand of parsed.anrCandidates.slice(anrStart)) {
      const preAnrLogs = await this.readPidPreCrashLogs(c.serial, cand.pid);
      const exitInfo = exitMap.get(cand.pid)?.rawSummary ?? null;
      anrs.push({
        timestampMs: cand.ts,
        app: cand.app,
        pid: cand.pid,
        reason: cand.reason,
        exitInfo,
        preAnrLogs,
      });
    }

    return {
      events: parsed.events,
      anrs,
      maxEpochMs: parsed.maxEpochMs,
      updatedEnv: parsed.updatedEnv,
      discoveredPackages: parsed.discoveredPackages,
    };
  }

  private async readEventLogcat(serial: string, sinceEpochMs: number): Promise<string | null> {
    const sec = Math.floor(sinceEpochMs / 1000);
    const ms = String(sinceEpochMs % 1000).padStart(3, "0");
    const args = [
      "-s",
      serial,
      "logcat",
      "-b",
      "events",
      "-v",
      "epoch",
      "-d",
      "-T",
      `${sec}.${ms}`,
      "-s",
      ...EVENT_LOG_TAGS,
    ];
    try {
      const out = await this.adbCmdWithTimeout(args, 5);
      return out.success ? out.stdout : null;
    } catch {
      return null;
    }
  }

  private async readExitInfo(serial: string, pkg: string): Promise<string | null> {
    if (!validAppId(pkg)) return null;
    try {
      return await this.adbShellWithTimeout(serial, `dumpsys activity exit-info ${pkg}`, 5);
    } catch {
      return null;
    }
  }

  private async readCrashLogcat(serial: string, sinceEpochMs: number): Promise<string | null> {
    const sec = Math.floor(sinceEpochMs / 1000);
    const ms = String(sinceEpochMs % 1000).padStart(3, "0");
    const args = [
      "-s",
      serial,
      "logcat",
      "-b",
      "crash",
      "-v",
      "epoch",
      "-d",
      "-T",
      `${sec}.${ms}`,
    ];
    try {
      const out = await this.adbCmdWithTimeout(args, 5);
      return out.success ? out.stdout : null;
    } catch {
      return null;
    }
  }

  private async readPidPreCrashLogs(serial: string, pid: number): Promise<string[]> {
    const args = [
      "-s",
      serial,
      "logcat",
      "-b",
      "main,system",
      "-v",
      "threadtime",
      "-d",
      `--pid=${pid}`,
      "-t",
      String(PRE_CRASH_LOG_LINES),
    ];
    try {
      const out = await this.adbCmdWithTimeout(args, 5);
      if (!out.success) return [];
      return collectPreCrashLogLines(out.stdout);
    } catch {
      return [];
    }
  }

  async page(c: Connection | AndroidConnection): Promise<string | null> {
    return this.pageOfSerial(c.serial, (c as AndroidConnection).sdkInt ?? null);
  }

  async launch(c: Connection, pkg: string, entry?: string): Promise<string> {
    try {
      return await this.launchPackage(c, pkg, entry);
    } catch (err) {
      if (err instanceof DeviceError) throw err;
      throw DeviceError.command(err instanceof Error ? err.message : String(err));
    }
  }

  async stop(c: Connection, pkg: string): Promise<void> {
    try {
      await this.stopPackage(c, pkg);
    } catch (err) {
      if (err instanceof DeviceError) throw err;
      throw DeviceError.command(err instanceof Error ? err.message : String(err));
    }
  }

  async openUrl(c: Connection, rawUrl: string): Promise<string> {
    const url = validateOpenUrl(rawUrl);
    const escaped = url.replace(/'/g, "'\\''");
    await this.markActionBoundary(c);
    let out: string;
    try {
      out = await this.adbShell(
        c.serial,
        `am start -W -a android.intent.action.VIEW -d '${escaped}'`,
      );
    } catch (err) {
      if (err instanceof DeviceError) throw err;
      throw DeviceError.command(err instanceof Error ? err.message : String(err));
    }
    const err = commandLineError(out);
    if (err) {
      throw DeviceError.command(`the device refused to open ${url}: ${err}`);
    }
    return url;
  }

  async setClipboard(c: Connection, text: string): Promise<string> {
    if (!text) {
      throw DeviceError.failure("invalid_argument", "Clipboard text must not be empty.");
    }
    await this.requestText(c, "/clipboard", { text }, 6000);
    return `clipboard set (${text.length} chars)`;
  }

  async pressKey(c: Connection, key: PressKey, count = 1): Promise<string> {
    const n = Math.min(200, Math.max(1, Math.trunc(count)));
    if (key === "enter" || key === "backspace" || key === "paste") {
      const keycode = key === "enter" ? 66 : key === "backspace" ? 67 : 279;
      await this.markActionBoundary(c);
      try {
        for (let remaining = n; remaining > 0; remaining -= 25) {
          const chunk = Math.min(25, remaining);
          const keys = Array(chunk).fill(String(keycode)).join(" ");
          await this.adbShell(c.serial, `input keyevent ${keys}`);
        }
      } catch (err) {
        if (err instanceof DeviceError && err.kind === "timeout") throw err;
        throw DeviceError.failure(
          "key_failed",
          err instanceof Error ? err.message : String(err),
        );
      }
      return n === 1 ? `key ${key}` : `key ${key} x${n}`;
    }

    for (let i = 0; i < n; i += 1) {
      await this.perform(c, "press_key", { key });
    }
    return n === 1 ? `key ${key}` : `key ${key} x${n}`;
  }

  private async setToken(serial: string, token: string): Promise<void> {
    const out = await this.adbShell(
      serial,
      `am broadcast -n ${HELPER_PKG}/.helper.TokenReceiver -a dev.tea.androidhelper.SET_TOKEN --es token ${token}`,
    );
    const err = commandLineError(out);
    if (err) {
      throw new Error(`Failed to push helper token: ${err}`);
    }
  }

  async prepare(requested?: string | null): Promise<AndroidPrepareResult> {
    const extSignal = currentAbortSignal();
    let devices: string[];
    try {
      devices = await this.listDevices();
    } catch (err) {
      if (err instanceof DeviceError && err.kind === "timeout") throw err;
      throw DeviceError.unreachable(err instanceof Error ? err.message : String(err));
    }

    const serial = selectAndroidDevice(devices, requested);

    let installed = false;
    try {
      const pkgOut = await this.adbShell(serial, `pm list packages ${HELPER_PKG}`);
      installed = pkgOut.includes(HELPER_PKG);
    } catch (err) {
      if (err instanceof DeviceError && err.kind === "timeout") throw err;
      throw DeviceError.unreachable(err instanceof Error ? err.message : String(err));
    }

    const apk = resolveApk();
    if (!installed) {
      throw helperSetupRequiredError(
        "android",
        `Helper ${HELPER_PKG} is not installed on Android device ${serial}.`,
        serial,
      );
    }

    if (apk) {
      const installedVer = await this.installedVersion(serial);
      if (extSignal?.aborted) {
        throw DeviceError.timeout("Device preparation cancelled.");
      }
      const localVer = apkVersionInfo(apk);
      if (isAndroidApkVersionMismatch(installedVer, localVer)) {
        const formatVer = (v: ApkVersionInfo | null) =>
          v
            ? `${v.versionName ?? "unknown"} (versionCode=${v.versionCode ?? "unknown"})`
            : "unknown";
        throw helperSetupRequiredError(
          "android",
          `Installed helper ${HELPER_PKG} on Android device ${serial} (${formatVer(installedVer)}) does not match local APK (${formatVer(localVer)}).`,
          serial,
        );
      }
    }

    let enabled = false;
    for (let i = 0; i < 10; i += 1) {
      if (extSignal?.aborted) {
        throw DeviceError.timeout("Device preparation cancelled.");
      }
      const currentRaw = await this.adbShell(
        serial,
        "settings get secure enabled_accessibility_services",
      ).catch((err) => {
        if (extSignal?.aborted || (err instanceof DeviceError && err.kind === "timeout")) {
          throw err;
        }
        return "";
      });
      const current = currentRaw.trim();
      const value =
        !current || current === "null"
          ? HELPER_SERVICE
          : current.includes(HELPER_PKG)
            ? current
            : `${current}:${HELPER_SERVICE}`;

      try {
        await this.adbShell(
          serial,
          `settings put secure enabled_accessibility_services ${value}`,
        );
        await this.adbShell(serial, "settings put secure accessibility_enabled 1");
      } catch (err) {
        if (err instanceof DeviceError && err.kind === "timeout") throw err;
        throw DeviceError.unreachable(err instanceof Error ? err.message : String(err));
      }

      await sleep(500, extSignal);
      const check = await this.adbShell(
        serial,
        "settings get secure enabled_accessibility_services",
      ).catch((err) => {
        if (extSignal?.aborted || (err instanceof DeviceError && err.kind === "timeout")) {
          throw err;
        }
        return "";
      });
      if (check.includes(HELPER_PKG)) {
        enabled = true;
        break;
      }
    }

    if (!enabled) {
      throw DeviceError.command("Accessibility service could not be enabled.");
    }

    let forwarded: ExecResult;
    try {
      forwarded = await this.adbCmd([
        "-s",
        serial,
        "forward",
        "tcp:0",
        `tcp:${DEVICE_HELPER_PORT}`,
      ]);
    } catch (err) {
      if (err instanceof DeviceError && err.kind === "timeout") throw err;
      throw DeviceError.unreachable(err instanceof Error ? err.message : String(err));
    }
    if (!forwarded.success) {
      throw DeviceError.unreachable("Cannot forward the helper channel.");
    }
    const port = parseForwardedPort(forwarded.stdout);
    if (port === null) {
      throw DeviceError.unreachable(
        `Cannot forward the helper channel: invalid host port ${JSON.stringify(forwarded.stdout.trim())}.`,
      );
    }

    const cleanupForward = async () => {
      await runWithoutAbortSignal(async () => {
        try {
          await this.adbCmdWithTimeout(["-s", serial, "forward", "--remove", `tcp:${port}`], 5);
        } catch {
          // Best-effort port forward cleanup on prepare failure
        }
      });
    };

    try {
      const token = randomUUID().replace(/-/g, "");
      try {
        await this.setToken(serial, token);
      } catch (err) {
        if (err instanceof DeviceError && err.kind === "timeout") throw err;
        throw DeviceError.unreachable(err instanceof Error ? err.message : String(err));
      }

      const connection: AndroidConnection = { serial, token, port };
      let ready = false;
      let sdkInt: number | null = null;
      let tokenSetFalseCount = 0;
      for (let i = 0; i < 60; i += 1) {
        if (extSignal?.aborted) {
          throw DeviceError.timeout("Device preparation cancelled.");
        }
        try {
          const s = await this.getText(connection, "/ping");
          const parsed = JSON.parse(s) as { tokenSet?: boolean; sdk_int?: unknown } | null;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            if (parsed.tokenSet === true) {
              ready = true;
              if (
                typeof parsed.sdk_int === "number" &&
                Number.isFinite(parsed.sdk_int) &&
                parsed.sdk_int > 0
              ) {
                sdkInt = Math.trunc(parsed.sdk_int);
              }
              break;
            }
            tokenSetFalseCount += 1;
            if (tokenSetFalseCount % 4 === 1) {
              try {
                await this.setToken(serial, token);
              } catch (err) {
                if (extSignal?.aborted) {
                  throw err;
                }
              }
            }
          }
        } catch (err) {
          if (extSignal?.aborted) {
            throw err;
          }
          // Retry until ready
        }
        await sleep(500, extSignal);
      }

      if (!ready) {
        throw DeviceError.unreachable("Helper command channel is not reachable.");
      }
      if (sdkInt === null) {
        const sdkRaw = await this.adbShell(serial, "getprop ro.build.version.sdk").catch(() => "");
        const trimmed = sdkRaw.trim();
        if (/^\d+$/.test(trimmed)) {
          const parsedSdk = Number.parseInt(trimmed, 10);
          if (parsedSdk > 0) sdkInt = parsedSdk;
        }
      }
      connection.sdkInt = sdkInt;
      const warnings: string[] = [];
      await this.ensureAppListPermission(connection, warnings);
      if (extSignal?.aborted) {
        throw DeviceError.timeout("Device preparation cancelled.");
      }
      connection.inputMonitor = this.startUserInputMonitor(serial);
      return { connection, warnings };
    } catch (err) {
      await cleanupForward();
      throw err;
    }
  }

  private async ensureAppListPermission(
    c: AndroidConnection,
    warnings: string[],
  ): Promise<void> {
    const extSignal = currentAbortSignal();
    try {
      const permissions = await this.adbShell(c.serial, "pm list permissions -f -d");
      if (hasXiaomiAppListPermission(permissions)) {
        const getCmd = `cmd appops get --user current ${HELPER_PKG} ${XIAOMI_APP_LIST_OP}`;
        if (xiaomiAppListAllowed(await this.adbShell(c.serial, getCmd))) return;

        await this.adbShell(
          c.serial,
          `cmd appops set --user current ${HELPER_PKG} ${XIAOMI_APP_LIST_OP} allow`,
        );
        if (!xiaomiAppListAllowed(await this.adbShell(c.serial, getCmd))) {
          throw new Error(
            "The device did not apply the application-list permission to TEA Helper.",
          );
        }
        return;
      }

      if (!hasAppListPermission(permissions)) {
        return;
      }

      const genericCmds = [
        `pm grant --user current ${HELPER_PKG} com.android.permission.GET_INSTALLED_APPS`,
        `cmd appops set --user current ${HELPER_PKG} GET_INSTALLED_APPS allow`,
        `cmd appops set --user current ${HELPER_PKG} android:get_installed_apps allow`,
      ];
      let anyGranted = false;
      let lastErr: string | null = null;
      for (const cmd of genericCmds) {
        try {
          const out = await this.adbShell(c.serial, cmd);
          const cmdErr =
            commandLineError(out) ??
            (/unknown operation|operation not allowed|permission denied/i.test(out)
              ? out.trim()
              : null);
          if (cmdErr) {
            lastErr = cmdErr;
          } else {
            anyGranted = true;
          }
        } catch (err) {
          if (extSignal?.aborted) {
            throw err;
          }
          lastErr = err instanceof Error ? err.message : String(err);
        }
      }
      if (!anyGranted) {
        warnings.push(
          `Application names may be unavailable in listApps: ${lastErr ?? "could not grant com.android.permission.GET_INSTALLED_APPS"}`,
        );
      }
    } catch (err) {
      if (extSignal?.aborted) {
        throw err;
      }
      warnings.push(
        `Application names may be unavailable in listApps: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async apps(c: Connection, includeSystemApps: boolean): Promise<AppInfo[]> {
    const extSignal = currentAbortSignal();
    const pkgCmd = includeSystemApps
      ? "pm list packages --user current"
      : "pm list packages -3 --user current";
    const launcherCmd =
      "cmd package query-activities --brief --user current -a android.intent.action.MAIN -c android.intent.category.LAUNCHER";
    const [raw, labels, launcherRaw] = await Promise.all([
      this.adbShell(c.serial, pkgCmd).catch((err) => {
        if (err instanceof DeviceError && err.kind === "timeout") throw err;
        throw DeviceError.command(err instanceof Error ? err.message : String(err));
      }),
      this.appLabels(c),
      this.adbShell(c.serial, launcherCmd).catch((err) => {
        if (extSignal?.aborted) throw err;
        return "";
      }),
    ]);
    const entriesByPkg = parseQueriedLaunchers(launcherRaw);
    return installedApps(raw, labels, entriesByPkg);
  }

  private async pageOfSerial(
    serial: string,
    sdkInt?: number | null,
  ): Promise<string | null> {
    const cmd =
      sdkInt != null && sdkInt < 29
        ? "dumpsys window windows | grep -E 'mFocusedApp|mCurrentFocus' || true"
        : "dumpsys window displays | grep -E 'mFocusedApp|mCurrentFocus' || true";
    let out: string;
    try {
      out = await this.adbShell(serial, cmd);
    } catch (err) {
      if (err instanceof DeviceError) throw err;
      throw DeviceError.command(err instanceof Error ? err.message : String(err));
    }
    return parseFocusedActivity(out);
  }

  private async adbCmd(args: string[]): Promise<ExecResult> {
    const seconds = args.includes("install") ? 60 : 10;
    return this.adbCmdWithTimeout(args, seconds);
  }

  private adbCmdWithTimeout(args: string[], seconds: number): Promise<ExecResult> {
    const extSignal = currentAbortSignal();
    if (extSignal?.aborted) {
      return Promise.reject(DeviceError.timeout("Device command cancelled."));
    }
    return new Promise((resolve, reject) => {
      execFile(
        this.adb,
        args,
        {
          timeout: seconds * 1000,
          killSignal: "SIGKILL",
          maxBuffer: 32 * 1024 * 1024,
          encoding: "utf8",
          signal: extSignal,
        },
        (error, stdout, stderr) => {
          if (error) {
            if (extSignal?.aborted || isAbortLikeError(error)) {
              reject(DeviceError.timeout("Device command cancelled."));
              return;
            }
            const errAny = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
            if (errAny.killed && errAny.signal === "SIGKILL") {
              reject(DeviceError.timeout(`Device command timed out after ${seconds} seconds.`));
              return;
            }
            if (typeof errAny.code === "number") {
              resolve({ success: false, stdout: stdout ?? "", stderr: stderr ?? "" });
              return;
            }
            reject(new Error(error.message));
            return;
          }
          resolve({ success: true, stdout: stdout ?? "", stderr: stderr ?? "" });
        },
      );
    });
  }

  private async adbShell(serial: string, cmd: string): Promise<string> {
    return this.adbShellWithTimeout(serial, cmd, 10);
  }

  private async adbShellWithTimeout(
    serial: string,
    cmd: string,
    seconds: number,
  ): Promise<string> {
    const out = await this.adbCmdWithTimeout(["-s", serial, "shell", cmd], seconds);
    if (!out.success) {
      throw new Error(`Device command failed: ${out.stderr.trim()}`);
    }
    return out.stdout;
  }

  private async installedVersion(serial: string): Promise<ApkVersionInfo | null> {
    try {
      const out = await this.adbShell(serial, `dumpsys package ${HELPER_PKG}`);
      return parseDumpsysPackageVersion(out);
    } catch {
      // Ignore
    }
    return null;
  }

  private async listDevices(): Promise<string[]> {
    const out = await this.adbCmd(["devices"]);
    if (!out.success) {
      throw new Error(out.stderr.trim() || "adb devices failed");
    }
    return parseAdbDevicesList(out.stdout);
  }

  private async launchPackage(
    c: Connection,
    pkg: string,
    entry?: string,
  ): Promise<string> {
    if (!validAppId(pkg)) {
      throw DeviceError.failure(
        "invalid_argument",
        `Invalid Android application ID ${JSON.stringify(pkg)}.`,
      );
    }
    if (entry !== undefined) {
      const component = resolveExplicitEntryComponent(pkg, entry);
      await this.markActionBoundary(c);
      const out = await this.adbShell(c.serial, `am start -W -n '${component}'`);
      const err = commandLineError(out);
      if (err) {
        throw new Error(`the device refused to start ${component}: ${err}`);
      }
      return component;
    }

    const infoRaw = await this.adbShell(
      c.serial,
      `cmd package query-activities --brief --user current -a android.intent.action.MAIN -c android.intent.category.INFO -p ${pkg}`,
    ).catch(() => "");
    let component = parseQueriedLaunchers(infoRaw, pkg).get(pkg)?.[0];

    if (!component) {
      const launcherRaw = await this.adbShell(
        c.serial,
        `cmd package query-activities --brief --user current -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -p ${pkg}`,
      ).catch(() => "");
      component = parseQueriedLaunchers(launcherRaw, pkg).get(pkg)?.[0];
    }

    await this.markActionBoundary(c);

    if (component) {
      const out = await this.adbShell(c.serial, `am start -W -n '${component}'`);
      const err = commandLineError(out);
      if (err) {
        throw new Error(`the device refused to start ${component}: ${err}`);
      }
      return component;
    }

    const out = await this.adbShell(
      c.serial,
      `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`,
    );
    const err = commandLineError(out);
    if (err) {
      throw new Error(`cannot open ${pkg}: ${err} (check the identifier with tea.listApps())`);
    }
    return pkg;
  }

  private async stopPackage(c: Connection, pkg: string): Promise<void> {
    if (!validAppId(pkg)) {
      throw DeviceError.failure(
        "invalid_argument",
        `Invalid Android application ID ${JSON.stringify(pkg)}.`,
      );
    }
    await this.markActionBoundary(c);
    const out = await this.adbShell(c.serial, `am force-stop ${pkg}`);
    const err = commandLineError(out);
    if (err) {
      throw new Error(`cannot close ${pkg}: ${err}`);
    }
  }

  private async appLabels(c: Connection): Promise<Map<string, string>> {
    const labels = new Map<string, string>();
    try {
      const body = await this.getText(c, "/apps");
      const parsed = JSON.parse(body) as { apps?: Array<{ package?: unknown; label?: unknown }> };
      if (!Array.isArray(parsed.apps)) return labels;
      for (const entry of parsed.apps) {
        if (typeof entry.package === "string" && typeof entry.label === "string") {
          if (entry.label.trim().length > 0) {
            labels.set(entry.package, entry.label);
          }
        }
      }
    } catch {
      // Best-effort
    }
    return labels;
  }
}

export function normalizeComponent(raw: string): [string, string] | null {
  const trimmed = raw
    .trim()
    .replace(/^\{+/, "")
    .replace(/\}+$/, "")
    .replace(/\]+$/, "");
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return null;
  const pkg = trimmed.slice(0, slash);
  const activity = trimmed.slice(slash + 1);
  if (!pkg || !activity || /\s/.test(pkg)) return null;
  const normalizedAct = activity.startsWith(".") ? `${pkg}${activity}` : activity;
  return [pkg, `${pkg}/${normalizedAct}`];
}

export function parseUiSignals(raw: string): UiSignals {
  let parsed: Record<string, unknown>;
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) return emptyUiSignals();
    parsed = v as Record<string, unknown>;
  } catch {
    return emptyUiSignals();
  }

  if (parsed.ok !== true) return emptyUiSignals();

  const nowEpochMs =
    typeof parsed.now_epoch_ms === "number" && parsed.now_epoch_ms > 0
      ? Math.trunc(parsed.now_epoch_ms)
      : null;
  const keyboardVisible =
    typeof parsed.keyboard_visible === "boolean" ? parsed.keyboard_visible : null;
  const events: TimelineEvent[] = [];

  if (Array.isArray(parsed.events)) {
    for (const item of parsed.events) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      if (typeof obj.kind !== "string") continue;
      const rawEpoch =
        typeof obj.epoch_ms === "number" && obj.epoch_ms > 0
          ? Math.trunc(obj.epoch_ms)
          : (nowEpochMs ?? 0);
      const rawPkg = typeof obj.pkg === "string" ? obj.pkg.trim() : "";
      if (rawPkg === HELPER_PKG) continue;
      const pkg = rawPkg || null;
      const text = typeof obj.text === "string" ? obj.text.trim() : "";

      switch (obj.kind) {
        case "toast":
          if (text) {
            events.push({
              epochMs: rawEpoch,
              kind: "toast",
              pkg,
              component: null,
              pid: null,
              detail: `"${text}"`,
            });
          }
          break;
        case "notification":
          if (text) {
            events.push({
              epochMs: rawEpoch,
              kind: "notification",
              pkg,
              component: null,
              pid: null,
              detail: pkg ? `[${pkg}] "${text}"` : `"${text}"`,
            });
          }
          break;
        case "window_changed":
          if (text) {
            const rawCls = (text.split(' ("')[0] ?? text).trim();
            const norm = pkg ? normalizeComponent(`${pkg}/${rawCls}`) : null;
            const component = norm ? norm[1] : rawCls;
            events.push({
              epochMs: rawEpoch,
              kind: "window_changed",
              pkg,
              component,
              pid: null,
              detail: text,
            });
          }
          break;
        case "keyboard_shown":
          events.push({
            epochMs: rawEpoch,
            kind: "keyboard_shown",
            pkg: null,
            component: null,
            pid: null,
            detail: "",
          });
          break;
        case "keyboard_hidden":
          events.push({
            epochMs: rawEpoch,
            kind: "keyboard_hidden",
            pkg: null,
            component: null,
            pid: null,
            detail: "",
          });
          break;
      }
    }
  }

  return { nowEpochMs, keyboardVisible, events };
}

function parseEventTuple(msg: string): string[] {
  const trimmed = msg.trim();
  const inner =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;
  return inner.split(",").map((s) => s.trim());
}

interface ProcDiedCandidate {
  ts: number;
  pid: number;
  proc: string;
  killReason: string | null;
}

interface AnrCandidate {
  ts: number;
  pid: number;
  app: string;
  reason: string;
}

interface ProcStartCandidate {
  ts: number;
  proc: string;
  kind: string;
}

export interface ParsedEventLog {
  events: TimelineEvent[];
  procDied: ProcDiedCandidate[];
  anrCandidates: AnrCandidate[];
  maxEpochMs: number | null;
  updatedEnv: EnvBaseline;
  discoveredPackages: string[];
}

function parseInputFocusWindow(msg: string): string | null {
  const marker = "Focus entering ";
  const idx = msg.indexOf(marker);
  if (idx < 0) return null;
  const after = msg.slice(idx + marker.length).trimStart();
  const afterReason = after.split(",reason=")[0] ?? after;
  const candidate = afterReason.trim().replace(/\]+$/, "").trim();
  const wsMatch = candidate.match(/^(\S+)\s+(.+)$/);
  const first = wsMatch ? wsMatch[1]! : candidate;
  const win =
    !first.includes("/") && !first.startsWith("<") && wsMatch
      ? wsMatch[2]!.trim()
      : candidate;
  if (
    !win ||
    win.includes("<null>") ||
    win.includes("InputMethod") ||
    win.includes("StatusBar") ||
    win.includes("NavigationBar") ||
    win.includes("NotificationShade") ||
    win.includes("ShellDropTarget") ||
    win.includes("EdgeBackGestureHandler") ||
    win.includes(HELPER_PKG)
  ) {
    return null;
  }
  return win;
}

function mapRequestedOrientation(raw: string): string | null {
  switch (raw.trim()) {
    case "0":
    case "6":
    case "8":
    case "11":
      return "landscape";
    case "1":
    case "7":
    case "9":
    case "12":
      return "portrait";
    default:
      return null;
  }
}

function mapScreenStateToggled(raw: string): string | null {
  switch (raw.trim()) {
    case "0":
      return "screen_off";
    case "1":
      return "screen_on";
    case "2":
      return "unlocked";
    default:
      return null;
  }
}

function mapConnectivityEvent(fields: readonly string[]): string | null {
  if (fields.length < 3) return null;
  const netType = (() => {
    switch (fields[0]) {
      case "0":
        return "cellular";
      case "1":
        return "wifi";
      case "9":
        return "ethernet";
      case "17":
        return "vpn";
      default:
        return null;
    }
  })();
  if (!netType) return null;
  const state =
    fields[2] === "1" ? "connected" : fields[2] === "4" ? "disconnected" : null;
  return state ? `${netType}_${state}` : null;
}

function mapWifiStateEvent(raw: string): string | null {
  const upper = raw.trim().toUpperCase();
  if (upper.includes("DISABLED")) return "wifi_disabled";
  if (upper.includes("ENABLED")) return "wifi_enabled";
  return null;
}

function updateEnvState(
  env: EnvBaseline,
  key: keyof EnvBaseline,
  next: string,
): boolean {
  if (env[key] === next) return false;
  env[key] = next;
  return true;
}

function recordDiscoveredPkg(
  set: Set<string>,
  list: string[],
  pkg: string,
): void {
  const base = basePackageName(pkg);
  if (base && base !== HELPER_PKG && !set.has(base)) {
    set.add(base);
    list.push(base);
  }
}

export function parseEventLogcat(
  raw: string,
  sinceEpochMs: number,
  trackedPackages: ReadonlySet<string>,
  prevPage: string | null,
  envBaseline: EnvBaseline,
): ParsedEventLog {
  const env: EnvBaseline = { ...envBaseline };
  let maxEpochMs: number | null = null;
  const events: TimelineEvent[] = [];

  let runningPage: string | null = prevPage
    ? (normalizeComponent(prevPage)?.[1] ?? prevPage)
    : null;

  const discoveredSet = new Set<string>();
  const discoveredPackages: string[] = [];

  const pendingUris = new Map<string, [number, string]>();
  const lastPageIdx = new Map<string, [number, number]>();
  const killReasons = new Map<number, string>();
  const rawDied: ProcDiedCandidate[] = [];
  const rawAnrs: AnrCandidate[] = [];
  const rawStarts: ProcStartCandidate[] = [];
  let lastOrientTs: number | null = null;

  for (const line of raw.split(/\r?\n/)) {
    const entry = parseEpochLogLine(line);
    if (!entry) continue;
    if (entry.epochMs <= sinceEpochMs) continue;
    maxEpochMs = maxEpochMs === null ? entry.epochMs : Math.max(maxEpochMs, entry.epochMs);

    switch (entry.tag) {
      case "wm_create_activity":
      case "wm_new_intent": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 7) {
          const norm = normalizeComponent(fields[3]!);
          if (norm) {
            const [pkg, comp] = norm;
            if (pkg === HELPER_PKG) continue;
            recordDiscoveredPkg(discoveredSet, discoveredPackages, pkg);
            const uri = fields[6]!;
            if (uri && uri.toLowerCase() !== "null") {
              pendingUris.set(comp, [entry.epochMs, uri]);
              if (entry.tag === "wm_new_intent" && runningPage === comp) {
                const withoutPkgPrefix = comp.startsWith(`${pkg}/`)
                  ? comp.slice(pkg.length + 1)
                  : comp;
                const short = withoutPkgPrefix.startsWith(pkg)
                  ? withoutPkgPrefix.slice(pkg.length)
                  : withoutPkgPrefix;
                events.push({
                  epochMs: entry.epochMs,
                  kind: "page_changed",
                  pkg,
                  component: comp,
                  pid: null,
                  detail: `${short} (uri=${uri})`,
                });
              }
            }
          }
        }
        break;
      }
      case "wm_set_resumed_activity": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 2) {
          const norm = normalizeComponent(fields[1]!);
          if (norm) {
            const [pkg, comp] = norm;
            if (pkg === HELPER_PKG) continue;
            recordDiscoveredPkg(discoveredSet, discoveredPackages, pkg);
            if (runningPage !== comp) {
              let detail = formatPageTransition(runningPage, comp);
              const uriEntry = pendingUris.get(comp);
              if (uriEntry) {
                pendingUris.delete(comp);
                const [uTs, uri] = uriEntry;
                if (entry.epochMs - uTs <= 5000) {
                  detail += ` (uri=${uri})`;
                }
              }
              const idx = events.length;
              events.push({
                epochMs: entry.epochMs,
                kind: "page_changed",
                pkg,
                component: comp,
                pid: null,
                detail,
              });
              lastPageIdx.set(comp, [entry.epochMs, idx]);
              runningPage = comp;
            }
          }
        }
        break;
      }
      case "wm_activity_launch_time": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 4) {
          const norm = normalizeComponent(fields[2]!);
          const ms = /^\d+$/.test(fields[3]!) ? Number.parseInt(fields[3]!, 10) : 0;
          if (norm && ms > 0) {
            const pageHit = lastPageIdx.get(norm[1]);
            if (pageHit && entry.epochMs - pageHit[0] <= 5000) {
              const ev = events[pageHit[1]];
              if (ev) {
                ev.detail += ` (launch=${ms}ms)`;
              }
            }
          }
        }
        break;
      }
      case "input_focus": {
        const win = parseInputFocusWindow(entry.msg);
        if (win) {
          const norm = normalizeComponent(win);
          if (norm) {
            const [pkg, comp] = norm;
            recordDiscoveredPkg(discoveredSet, discoveredPackages, pkg);
            events.push({
              epochMs: entry.epochMs,
              kind: "window_changed",
              pkg,
              component: comp,
              pid: null,
              detail: comp,
            });
          } else {
            let pkg: string | null = null;
            if (win.startsWith("Application Not Responding: ")) {
              pkg = basePackageName(win.slice("Application Not Responding: ".length));
            } else if (win.startsWith("Application Error: ")) {
              pkg = basePackageName(win.slice("Application Error: ".length));
            }
            events.push({
              epochMs: entry.epochMs,
              kind: "window_changed",
              pkg,
              component: null,
              pid: null,
              detail: win,
            });
          }
        }
        break;
      }
      case "am_anr": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 5 && /^\d+$/.test(fields[1]!)) {
          const pid = Number.parseInt(fields[1]!, 10);
          const app = fields[2]!;
          if (basePackageName(app) !== HELPER_PKG) {
            rawAnrs.push({
              ts: entry.epochMs,
              pid,
              app,
              reason: fields.slice(4).join(", "),
            });
          }
        }
        break;
      }
      case "am_kill": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 5 && /^\d+$/.test(fields[1]!)) {
          const pid = Number.parseInt(fields[1]!, 10);
          const reason = fields[4]!.trim();
          if (reason) killReasons.set(pid, reason);
        }
        break;
      }
      case "am_proc_died": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 3 && /^\d+$/.test(fields[1]!)) {
          const pid = Number.parseInt(fields[1]!, 10);
          const proc = fields[2]!;
          if (basePackageName(proc) !== HELPER_PKG) {
            rawDied.push({
              ts: entry.epochMs,
              pid,
              proc,
              killReason: killReasons.get(pid) ?? null,
            });
          }
        }
        break;
      }
      case "am_proc_start": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 6) {
          const proc = fields[3]!;
          const kind = fields[4]!;
          if (
            (kind === "activity" ||
              kind === "top-activity" ||
              kind === "next-top-activity") &&
            basePackageName(proc) !== HELPER_PKG
          ) {
            rawStarts.push({ ts: entry.epochMs, proc, kind });
          }
        }
        break;
      }
      case "wm_set_requested_orientation": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 2) {
          const orient = mapRequestedOrientation(fields[0]!);
          if (orient) {
            const pkg = basePackageName(fields[1]!);
            if (
              trackedPackages.size === 0 ||
              trackedPackages.has(pkg) ||
              discoveredSet.has(pkg)
            ) {
              if (updateEnvState(env, "orientation", orient)) {
                lastOrientTs = entry.epochMs;
                events.push(
                  simpleTimelineEvent(entry.epochMs, "orientation_changed", orient),
                );
              }
            }
          }
        }
        break;
      }
      case "configuration_changed": {
        const fields = parseEventTuple(entry.msg);
        if (fields[0] && /^\d+$/.test(fields[0])) {
          const mask = Number.parseInt(fields[0], 10);
          if (
            (mask & 0x80) !== 0 &&
            (lastOrientTs === null || entry.epochMs - lastOrientTs > 1000)
          ) {
            lastOrientTs = entry.epochMs;
            events.push(
              simpleTimelineEvent(
                entry.epochMs,
                "orientation_changed",
                "orientation_changed",
              ),
            );
          }
        }
        break;
      }
      case "screen_toggled": {
        const fields = parseEventTuple(entry.msg);
        if (fields[0]) {
          const nextState = mapScreenStateToggled(fields[0]);
          if (nextState && updateEnvState(env, "screenState", nextState)) {
            events.push(
              simpleTimelineEvent(entry.epochMs, "screen_state_changed", nextState),
            );
          }
        }
        break;
      }
      case "wm_set_keyguard_shown": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 4) {
          const showing = fields[1] === "1";
          const goingAway = fields[3] === "1";
          const mapped = showing
            ? "lockscreen_shown"
            : goingAway
              ? "unlocked"
              : null;
          if (mapped && updateEnvState(env, "screenState", mapped)) {
            events.push(
              simpleTimelineEvent(entry.epochMs, "screen_state_changed", mapped),
            );
          }
        }
        break;
      }
      case "connectivity_state_changed": {
        const fields = parseEventTuple(entry.msg);
        const nextNet = mapConnectivityEvent(fields);
        if (nextNet && updateEnvState(env, "networkState", nextNet)) {
          events.push(simpleTimelineEvent(entry.epochMs, "network_changed", nextNet));
        }
        break;
      }
      case "wifi_state_changed": {
        const fields = parseEventTuple(entry.msg);
        if (fields[0]) {
          const nextNet = mapWifiStateEvent(fields[0]);
          if (nextNet && updateEnvState(env, "networkState", nextNet)) {
            events.push(simpleTimelineEvent(entry.epochMs, "network_changed", nextNet));
          }
        }
        break;
      }
      case "sysui_heads_up_status": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 2 && fields[1] === "1") {
          const pkg = (fields[0]!.split("|")[1] ?? "").trim();
          if (pkg && pkg !== HELPER_PKG) {
            events.push({
              epochMs: entry.epochMs,
              kind: "heads_up_shown",
              pkg,
              component: null,
              pid: null,
              detail: `[${pkg}]`,
            });
          }
        }
        break;
      }
    }
  }

  const effectiveTracked = new Set<string>(trackedPackages);
  for (const pkg of discoveredSet) effectiveTracked.add(pkg);

  const procDied = rawDied.filter((d) =>
    pkgMatchesTracked(d.proc, effectiveTracked),
  );
  const anrCandidates = rawAnrs.filter((a) =>
    pkgMatchesTracked(a.app, effectiveTracked),
  );
  for (const start of rawStarts) {
    if (pkgMatchesTracked(start.proc, effectiveTracked)) {
      events.push({
        epochMs: start.ts,
        kind: "process_started",
        pkg: basePackageName(start.proc),
        component: null,
        pid: null,
        detail: `${start.proc} (${start.kind})`,
      });
    }
  }

  return {
    events,
    procDied,
    anrCandidates,
    maxEpochMs,
    updatedEnv: env,
    discoveredPackages,
  };
}

export interface ExitInfoEntry {
  reasonLabel: string | null;
  isIsolatedCleanup: boolean;
  rawSummary: string;
}

function mapExitReasonCode(code: number, rawLine: string): [string, boolean] {
  const lower = rawLine.toLowerCase();
  if (lower.includes("isolated not needed") || lower.includes("isolated_not_needed")) {
    return ["system_kill", true];
  }
  switch (code) {
    case 1:
      return ["self_exit", false];
    case 2:
      return ["signaled", false];
    case 3:
      return ["low_memory", false];
    case 4:
      return ["crash", false];
    case 5:
      return ["native_crash", false];
    case 6:
      return ["anr", false];
    case 7:
      return ["initialization_failure", false];
    case 8:
      return ["permission_change", false];
    case 9:
      return ["excessive_resource", false];
    case 10:
      return ["force_stop", false];
    case 11:
    case 12:
    case 13:
      return [
        lower.includes("mem_pressure") ||
        lower.includes("low memory") ||
        lower.includes("lmk")
          ? "low_memory"
          : "system_kill",
        false,
      ];
    default:
      return ["system_kill", false];
  }
}

export function parseExitInfo(raw: string): Map<number, ExitInfoEntry> {
  const map = new Map<number, ExitInfoEntry>();
  let curPid: number | null = null;
  let curLines: string[] = [];
  let curReason: string | null = null;
  let curIsolated = false;

  const flush = (): void => {
    if (curPid !== null && !map.has(curPid)) {
      map.set(curPid, {
        reasonLabel: curReason,
        isIsolatedCleanup: curIsolated,
        rawSummary: curLines.join("\n"),
      });
    }
    curPid = null;
    curLines = [];
    curReason = null;
    curIsolated = false;
  };

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("ApplicationExitInfo #")) {
      flush();
      continue;
    }
    if (!trimmed) continue;
    if (
      trimmed.startsWith("timestamp=") ||
      trimmed.startsWith("process=") ||
      trimmed.startsWith("importance=")
    ) {
      curLines.push(trimmed);
    }
    const pidMatch = trimmed.match(/\bpid=(\d+)\b/);
    if (pidMatch) {
      curPid = Number.parseInt(pidMatch[1]!, 10);
    }
    const reasonMatch = trimmed.match(/\breason=(\d+)\b/);
    if (reasonMatch) {
      const code = Number.parseInt(reasonMatch[1]!, 10);
      const [label, iso] = mapExitReasonCode(code, trimmed);
      curReason = label;
      curIsolated = curIsolated || iso;
    }
    if (trimmed.toLowerCase().includes("isolated not needed")) {
      curIsolated = true;
    }
  }
  flush();
  return map;
}

export function parseEpochMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const dot = trimmed.indexOf(".");
  if (dot >= 0) {
    const secStr = trimmed.slice(0, dot);
    const fracStr = trimmed.slice(dot + 1);
    if (!/^\d+$/.test(secStr) || !/^\d+$/.test(fracStr)) return null;
    const sec = Number.parseInt(secStr, 10);
    if (!Number.isSafeInteger(sec)) return null;
    const d1 = Number(fracStr[0] ?? "0");
    const d2 = Number(fracStr[1] ?? "0");
    const d3 = Number(fracStr[2] ?? "0");
    const ms = d1 * 100 + d2 * 10 + d3;
    const total = sec * 1000 + ms;
    return Number.isSafeInteger(total) ? total : null;
  }
  if (/^\d+$/.test(trimmed)) {
    const sec = Number.parseInt(trimmed, 10);
    const total = sec * 1000;
    return Number.isSafeInteger(total) ? total : null;
  }
  return null;
}

interface EpochLogLine {
  epochMs: number;
  pid: number;
  level: string;
  tag: string;
  msg: string;
}

function nextWsToken(s: string): [string, string] | null {
  const trimmed = s.trimStart();
  if (!trimmed) return null;
  const match = trimmed.search(/\s/);
  if (match < 0) return [trimmed, ""];
  return [trimmed.slice(0, match), trimmed.slice(match)];
}

function parseEpochLogLine(line: string): EpochLogLine | null {
  const trimmed = line.trimStart();
  if (!trimmed || trimmed.startsWith("---------")) return null;
  const t1 = nextWsToken(trimmed);
  if (!t1) return null;
  const epochMs = parseEpochMs(t1[0]);
  if (epochMs === null) return null;

  const t2 = nextWsToken(t1[1]);
  if (!t2 || !/^\d+$/.test(t2[0])) return null;
  const pid = Number.parseInt(t2[0], 10);

  const t3 = nextWsToken(t2[1]);
  if (!t3) return null;

  const t4 = nextWsToken(t3[1]);
  if (!t4 || t4[0].length !== 1) return null;
  const level = t4[0];

  const rest = t4[1].trimStart();
  const colonIdx = rest.indexOf(":");
  if (colonIdx < 0) return null;
  const tag = rest.slice(0, colonIdx).trim();
  if (!tag) return null;

  const afterColon = rest.slice(colonIdx + 1);
  const msg = (afterColon.startsWith(" ") ? afterColon.slice(1) : afterColon).trimEnd();
  return { epochMs, pid, level, tag, msg };
}

type RawCrashBlock =
  | { kind: "java"; ts: number; pid: number; lines: string[] }
  | { kind: "native_tombstone"; ts: number; lines: string[] }
  | { kind: "native_signal"; ts: number; pid: number; msg: string };

function isNativeRegisterLine(trimmed: string): boolean {
  const parts = trimmed.split(/\s+/);
  if (parts.length < 2) return false;
  const first = parts[0]!;
  const second = parts[1]!;
  const isRegName =
    first.startsWith("x") ||
    first.startsWith("r") ||
    first.startsWith("v") ||
    first === "ip" ||
    first === "lr" ||
    first === "sp" ||
    first === "pc" ||
    first === "pst" ||
    first === "cpsr" ||
    first === "esr" ||
    first === "fp";
  const isHex = second.length >= 8 && /^[0-9a-fA-F]+$/.test(second);
  return isRegName && isHex;
}

function shouldSkipNativeMeta(trimmed: string): boolean {
  return (
    !trimmed ||
    trimmed.startsWith("*** *** ***") ||
    trimmed.startsWith("Build fingerprint:") ||
    trimmed.startsWith("Revision:") ||
    trimmed.startsWith("ABI:") ||
    trimmed.startsWith("Timestamp:") ||
    trimmed.startsWith("Process uptime:") ||
    trimmed.startsWith("Cmdline:") ||
    trimmed.startsWith("pid: ") ||
    trimmed.startsWith("uid:") ||
    trimmed.startsWith("tagged_addr_ctrl:") ||
    trimmed.startsWith("pac_enabled_keys:") ||
    trimmed.startsWith("backtrace:") ||
    trimmed.endsWith("total frames") ||
    isNativeRegisterLine(trimmed)
  );
}

function finalizeJavaBlock(
  ts: number,
  fallbackPid: number,
  lines: readonly string[],
): CrashReport | null {
  if (lines.length === 0) return null;
  let app = "";
  let pid: number | null = fallbackPid;
  let summary = "";
  const stack: string[] = [];
  let seenProcess = false;

  for (const raw of lines) {
    const trimmed = raw.trimStart();
    if (!trimmed) continue;
    if (trimmed.startsWith("Process: ")) {
      seenProcess = true;
      const after = trimmed.slice("Process: ".length);
      const pidIdx = after.indexOf(", PID:");
      if (pidIdx >= 0) {
        const pkg = after.slice(0, pidIdx).trim();
        if (pkg) app = pkg;
        const pidTok = after
          .slice(pidIdx + ", PID:".length)
          .trimStart()
          .split(/\s+/)[0];
        if (pidTok && /^\d+$/.test(pidTok)) {
          pid = Number.parseInt(pidTok, 10);
        }
      } else if (after.trim()) {
        app = after.trim();
      }
    } else if (seenProcess && !summary) {
      summary = trimmed;
    }
    if (stack.length < CRASH_STACK_MAX_LINES) {
      stack.push(raw.trimEnd());
    }
  }

  if (!summary) {
    summary = lines[0]?.trim() || "Uncaught Java exception";
  }
  if (!app) app = "unknown";

  return {
    timestampMs: ts,
    app,
    pid,
    summary,
    stack,
    preCrashLogs: [],
  };
}

function finalizeNativeTombstone(
  ts: number,
  lines: readonly string[],
): CrashReport | null {
  if (lines.length === 0) return null;
  let app = "";
  let pid: number | null = null;
  let signalShort = "";
  const abortParts: string[] = [];
  let inAbort = false;
  const stack: string[] = [];

  for (const raw of lines) {
    const trimmed = raw.trimStart();
    if (trimmed.startsWith("Cmdline:")) {
      const candidate = trimmed.slice("Cmdline:".length).trim();
      if (candidate) app = candidate;
    }
    if (trimmed.startsWith("pid: ")) {
      const afterPid = trimmed.slice("pid: ".length);
      const pidTok = afterPid.split(/[,\s]+/).find((s) => s.length > 0);
      if (pidTok && /^\d+$/.test(pidTok)) {
        pid = Number.parseInt(pidTok, 10);
      }
      if (!app) {
        const arrowStart = afterPid.indexOf(">>> ");
        if (arrowStart >= 0) {
          const tail = afterPid.slice(arrowStart + 4);
          const arrowEnd = tail.indexOf(" <<<");
          if (arrowEnd >= 0) {
            const pkg = tail.slice(0, arrowEnd).trim();
            if (pkg) app = pkg;
          }
        }
      }
    }

    if (trimmed.startsWith("signal ")) {
      inAbort = false;
      signalShort = (trimmed.split(",")[0] ?? trimmed).trim();
    } else if (trimmed.startsWith("Abort message:")) {
      const afterAbort = trimmed.slice("Abort message:".length).trim();
      const piece = afterAbort.startsWith("'") ? afterAbort.slice(1) : afterAbort;
      const closed = piece.endsWith("'");
      const clean = (closed ? piece.slice(0, -1) : piece).trim();
      if (clean) abortParts.push(clean);
      inAbort = !closed;
    } else if (inAbort) {
      if (raw.startsWith("    ") && !isNativeRegisterLine(trimmed)) {
        const closed = trimmed.endsWith("'");
        const clean = (closed ? trimmed.slice(0, -1) : trimmed).trim();
        if (clean) abortParts.push(clean);
        if (closed) inAbort = false;
      } else {
        inAbort = false;
      }
    }

    if (!shouldSkipNativeMeta(trimmed) && stack.length < CRASH_STACK_MAX_LINES) {
      stack.push(trimmed);
    }
  }

  if (!app && pid === null && !signalShort && abortParts.length === 0) {
    return null;
  }

  const abortSummary = abortParts.join("; ");
  let summary = "Native crash";
  if (abortSummary && signalShort) {
    summary = `${abortSummary} (${signalShort})`;
  } else if (abortSummary) {
    summary = abortSummary;
  } else if (signalShort) {
    summary = signalShort;
  }

  if (!app) app = "unknown";

  return {
    timestampMs: ts,
    app,
    pid,
    summary,
    stack,
    preCrashLogs: [],
  };
}

function finalizeNativeSignal(
  ts: number,
  entryPid: number,
  msg: string,
): CrashReport {
  let pid: number | null = entryPid;
  const pidMatch = msg.match(/\bpid\s+(\d+)/);
  if (pidMatch) {
    pid = Number.parseInt(pidMatch[1]!, 10);
  }
  const openParen = msg.lastIndexOf("(");
  let app = "unknown";
  if (openParen >= 0 && msg.endsWith(")")) {
    const inner = msg.slice(openParen + 1, -1).trim();
    if (inner) app = inner;
  }
  return {
    timestampMs: ts,
    app,
    pid,
    summary: msg,
    stack: [],
    preCrashLogs: [],
  };
}

export function parseCrashLogcat(
  raw: string,
  sinceEpochMs: number,
): {
  reports: CrashReport[];
  maxEpochMs: number | null;
  hasUnpairedNativeSignal: boolean;
} {
  let maxEpochMs: number | null = null;
  const blocks: RawCrashBlock[] = [];
  const activeJava = new Map<number, number>();
  const activeNative = new Map<number, number>();

  for (const line of raw.split(/\r?\n/)) {
    const entry = parseEpochLogLine(line);
    if (!entry) continue;
    if (entry.epochMs <= sinceEpochMs) continue;
    maxEpochMs = maxEpochMs === null ? entry.epochMs : Math.max(maxEpochMs, entry.epochMs);
    const trimmed = entry.msg.trimStart();

    if (entry.level === "E" && entry.tag === "AndroidRuntime") {
      if (trimmed.startsWith("FATAL EXCEPTION:")) {
        const idx = blocks.length;
        blocks.push({ kind: "java", ts: entry.epochMs, pid: entry.pid, lines: [trimmed] });
        activeJava.set(entry.pid, idx);
      } else if (activeJava.has(entry.pid)) {
        const block = blocks[activeJava.get(entry.pid)!];
        if (block?.kind === "java") block.lines.push(entry.msg);
      } else if (trimmed.startsWith("Process: ")) {
        const idx = blocks.length;
        blocks.push({ kind: "java", ts: entry.epochMs, pid: entry.pid, lines: [trimmed] });
        activeJava.set(entry.pid, idx);
      }
    } else if (entry.level === "F" && entry.tag === "DEBUG") {
      if (trimmed.startsWith("*** *** ***")) {
        const idx = blocks.length;
        blocks.push({ kind: "native_tombstone", ts: entry.epochMs, lines: [entry.msg] });
        activeNative.set(entry.pid, idx);
      } else if (activeNative.has(entry.pid)) {
        const block = blocks[activeNative.get(entry.pid)!];
        if (block?.kind === "native_tombstone") block.lines.push(entry.msg);
      } else if (
        trimmed.startsWith("Build fingerprint:") ||
        trimmed.startsWith("Cmdline:") ||
        trimmed.startsWith("pid: ")
      ) {
        const idx = blocks.length;
        blocks.push({ kind: "native_tombstone", ts: entry.epochMs, lines: [entry.msg] });
        activeNative.set(entry.pid, idx);
      }
    } else if (
      entry.level === "F" &&
      entry.tag === "libc" &&
      trimmed.startsWith("Fatal signal")
    ) {
      blocks.push({
        kind: "native_signal",
        ts: entry.epochMs,
        pid: entry.pid,
        msg: trimmed,
      });
    }
  }

  const tombstonePids = new Set<number>();
  const finalized: Array<{ kind: "primary" | "signal"; report: CrashReport }> = [];

  for (const block of blocks) {
    if (block.kind === "java") {
      const r = finalizeJavaBlock(block.ts, block.pid, block.lines);
      if (r) finalized.push({ kind: "primary", report: r });
    } else if (block.kind === "native_tombstone") {
      const r = finalizeNativeTombstone(block.ts, block.lines);
      if (r) {
        if (r.pid !== null) tombstonePids.add(r.pid);
        finalized.push({ kind: "primary", report: r });
      }
    } else {
      finalized.push({
        kind: "signal",
        report: finalizeNativeSignal(block.ts, block.pid, block.msg),
      });
    }
  }

  let hasUnpairedNativeSignal = false;
  let reports: CrashReport[] = [];
  for (const item of finalized) {
    if (item.kind === "primary") {
      reports.push(item.report);
    } else {
      if (item.report.pid !== null && tombstonePids.has(item.report.pid)) {
        continue;
      }
      hasUnpairedNativeSignal = true;
      reports.push(item.report);
    }
  }

  if (reports.length > MAX_CRASHES_PER_POLL) {
    reports = reports.slice(reports.length - MAX_CRASHES_PER_POLL);
  }

  return { reports, maxEpochMs, hasUnpairedNativeSignal };
}

export function collectPreCrashLogLines(raw: string): string[] {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => {
      const t = l.trimStart();
      return t.length > 0 && !t.startsWith("---------");
    });
  if (lines.length > PRE_CRASH_LOG_LINES) {
    return lines.slice(lines.length - PRE_CRASH_LOG_LINES);
  }
  return lines;
}

export function hasAppListPermission(dump: string): boolean {
  return dump
    .split(/\r?\n/)
    .some((l) => l.trim() === "+ permission:com.android.permission.GET_INSTALLED_APPS");
}

export function hasXiaomiAppListPermission(dump: string): boolean {
  const lines = dump.split(/\r?\n/).map((l) => l.trim());
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i] === "+ permission:com.android.permission.GET_INSTALLED_APPS") {
      return lines[i + 1] === "package:com.lbe.security.miui";
    }
  }
  return false;
}

export function xiaomiAppListAllowed(output: string): boolean {
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const op = line.startsWith("Uid mode: ")
      ? line.slice("Uid mode: ".length)
      : line;
    let value: string | null = null;
    if (op.startsWith("MIUIOP(10022):")) {
      value = op.slice("MIUIOP(10022):".length);
    } else if (op.startsWith("Default mode:")) {
      value = op.slice("Default mode:".length);
    }
    if (value !== null) {
      const policy = (value.split(";")[0] ?? "").trim();
      if (policy === "allow") return true;
      if (
        policy === "ask" ||
        policy === "ignore" ||
        policy === "deny" ||
        policy === "errored" ||
        policy === "default" ||
        policy === "foreground"
      ) {
        return false;
      }
      break;
    }
  }
  throw new Error(
    `Could not read TEA Helper's application-list permission: ${output.trim()}`,
  );
}

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export function parsePngDimensions(
  buf: Buffer,
): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (
    buf[12] !== 0x49 ||
    buf[13] !== 0x48 ||
    buf[14] !== 0x44 ||
    buf[15] !== 0x52
  ) {
    return null;
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

const RECORD_PKG_RE = /^[A-Za-z0-9._-]+$/;
const RECORD_ACT_RE = /^[A-Za-z0-9._$-]+$/;
const RESUMED_ACTIVITY_MARKER_RE =
  /\b(?:topResumedActivity|mResumedActivity|ResumedActivity)\b/;

function extractComponentFromBracedRecord(
  line: string,
  marker: string,
  boundedBySingleClose = true,
): string | null {
  const start = line.indexOf(marker);
  if (start < 0) return null;
  const tail = line.slice(start + marker.length);
  const close = boundedBySingleClose ? tail.indexOf("}") : -1;
  const scope = close >= 0 ? tail.slice(0, close) : tail;
  for (const rawField of scope.split(/\s+/)) {
    const field = rawField.replace(/^[{\[]+/, "").replace(/[}\]]+$/, "");
    const slash = field.indexOf("/");
    if (slash <= 0) continue;
    const pkg = field.slice(0, slash);
    const act = field.slice(slash + 1);
    if (!RECORD_PKG_RE.test(pkg) || !RECORD_ACT_RE.test(act) || act === ".") {
      continue;
    }
    const normAct = act.startsWith(".") ? `${pkg}${act}` : act;
    return `${pkg}/${normAct}`;
  }
  return null;
}

export function parseFocusedActivity(dump: string): string | null {
  const lines = dump.split(/\r?\n/);

  for (const rawLine of lines) {
    if (!rawLine.includes("mFocusedApp=")) continue;
    const match =
      extractComponentFromBracedRecord(rawLine, "ActivityRecord{") ??
      extractComponentFromBracedRecord(rawLine, "AppWindowToken{", false);
    if (match) return match;
  }

  for (const rawLine of lines) {
    if (!/\btopResumedActivity\b/.test(rawLine)) continue;
    const match = extractComponentFromBracedRecord(rawLine, "ActivityRecord{");
    if (match) return match;
  }

  for (const rawLine of lines) {
    if (!RESUMED_ACTIVITY_MARKER_RE.test(rawLine)) continue;
    const match = extractComponentFromBracedRecord(rawLine, "ActivityRecord{");
    if (match) return match;
  }

  for (const rawLine of lines) {
    if (!rawLine.includes("mCurrentFocus=")) continue;
    const match = extractComponentFromBracedRecord(rawLine, "Window{");
    if (match) return match;
  }

  return null;
}

const COMPONENT_LINE_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._$-]+$/;

export function parseQueriedLaunchers(
  raw: string,
  filterPkg?: string,
): Map<string, string[]> {
  const byPkg = new Map<string, string[]>();
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!COMPONENT_LINE_RE.test(line)) continue;
    const slash = line.indexOf("/");
    const pkg = line.slice(0, slash);
    if (filterPkg !== undefined && pkg !== filterPkg) continue;
    const list = byPkg.get(pkg) ?? [];
    if (!list.includes(line)) {
      list.push(line);
      byPkg.set(pkg, list);
    }
  }
  return byPkg;
}

export function resolveExplicitEntryComponent(pkg: string, rawEntry: string): string {
  const trimmed = rawEntry.trim();
  if (!trimmed) {
    throw new Error("entry must not be empty.");
  }
  const slash = trimmed.indexOf("/");
  if (slash >= 0) {
    const entryPkg = trimmed.slice(0, slash);
    const entryClass = trimmed.slice(slash + 1);
    if (entryPkg !== pkg) {
      throw new Error(
        `entry ${JSON.stringify(trimmed)} does not belong to package ${JSON.stringify(pkg)}.`,
      );
    }
    if (!/^[A-Za-z0-9._$-]+$/.test(entryClass)) {
      throw new Error(`Invalid entry component ${JSON.stringify(trimmed)}.`);
    }
    return `${pkg}/${entryClass}`;
  }
  if (!/^[A-Za-z0-9._$-]+$/.test(trimmed)) {
    throw new Error(`Invalid entry component ${JSON.stringify(trimmed)}.`);
  }
  return `${pkg}/${trimmed}`;
}

export function installedApps(
  raw: string,
  labels: ReadonlyMap<string, string>,
  entriesByPkg?: ReadonlyMap<string, string[]>,
): AppInfo[] {
  const packages = new Set<string>();
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!line.startsWith("package:")) {
      throw DeviceError.command("Device returned an invalid application inventory.");
    }
    const pkg = line.slice("package:".length).trim();
    if (!pkg || /\s/.test(pkg)) {
      throw DeviceError.command("Device returned an invalid application inventory.");
    }
    packages.add(pkg);
  }
  return [...packages]
    .sort()
    .map((pkg) => {
      const entries = entriesByPkg?.get(pkg);
      return {
        appId: pkg,
        name: labels.get(pkg) ?? null,
        ...(entries && entries.length >= 2 ? { entries } : {}),
      };
    });
}

export function validAppId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 200 &&
    (value === "android" || value.includes(".")) &&
    /^[A-Za-z][A-Za-z0-9._-]*$/.test(value)
  );
}

export function commandLineError(output: string): string | null {
  const text = output.trim();
  if (!text) return null;
  const markers = [
    "Error:",
    "Error type",
    "Exception",
    "No activities found",
    "monkey aborted",
    "Monkey aborted",
    "does not exist",
    "Unable to resolve",
  ];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (markers.some((m) => line.includes(m))) return line;
  }
  return null;
}
