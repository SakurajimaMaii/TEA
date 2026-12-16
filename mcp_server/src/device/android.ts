import { randomUUID } from "node:crypto";
import {
  abortableSleep,
  currentAbortSignal,
  runWithoutAbortSignal,
} from "../abort.js";
import { type ApkVersionInfo, apkVersionInfo, resolveAdb, resolveApk } from "./android-config.js";
import { type PressKey, validateOpenUrl } from "../params.js";
import { AppInfo } from "../reply.js";
import { parseCompactTreeDimensions } from "../text.js";
import { TimelineEvent, simpleTimelineEvent } from "../timeline.js";
import {
  AndroidUserInputMonitor,
  type InputProcessSpawner,
} from "./android-input-monitor.js";
import {
  EVENT_LOG_TAGS,
  type ExitInfoEntry,
  HELPER_PKG,
  MAX_ANRS_PER_POLL,
  MAX_EXIT_INFO_PKGS_PER_POLL,
  NATIVE_TOMBSTONE_GRACE_MS,
  PRE_CRASH_LOG_LINES,
  collectPreCrashLogLines,
  normalizeComponent,
  parseCrashLogcat,
  parseEpochMs,
  parseEventLogcat,
  parseExitInfo,
} from "./android-logcat.js";
import {
  computePerformBudgetMs,
  opPath,
  parseDisplayMetricsHeaders,
  parseScreenshotResponse,
  parseTransientWaitResult,
  requestError,
  requestHelperResponse,
  requestHelperTextWithResponse,
  responseError,
  sendBestEffortLanding,
} from "./helper-http.js";
import { defaultExecFile } from "./process.js";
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
  Frame,
  PlatformCapabilities,
  PrepareResult,
  TransientWaitResult,
  TreeCaptureResult,
  UiSignals,
  basePackageName,
  emptyUiSignals,
  helperSetupRequiredError,
} from "./types.js";

export { parseTransientWaitResult, responseError } from "./helper-http.js";
export {
  HELPER_PKG,
  collectPreCrashLogLines,
  normalizeComponent,
  parseCrashLogcat,
  parseEpochMs,
  parseEventLogcat,
  parseExitInfo,
  type ExitInfoEntry,
  type ParsedEventLog,
} from "./android-logcat.js";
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
        if (this.isValidPort(conn.port) && typeof conn.token === "string" && conn.token.length > 0) {
          await sendBestEffortLanding({
            baseUrl: `http://127.0.0.1:${conn.port}`,
            headers: { "X-Tea-Token": conn.token },
          });
        }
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

  private helperRequestOptions(
    c: AndroidConnection,
    endpointPath: string,
    body: unknown | null,
    budgetMs: number,
  ) {
    const observedToken = c.token;
    return {
      baseUrl: `http://127.0.0.1:${c.port}`,
      endpointPath,
      body,
      budgetMs,
      getHeaders: () => ({ "X-Tea-Token": c.token }),
      onUnauthorizedRetry: async () => {
        if (!c.refreshing) {
          c.refreshing = (async () => {
            if (c.token === observedToken) {
              const fresh = randomUUID().replace(/-/g, "");
              try {
                await this.setToken(c.serial, fresh);
                c.token = fresh;
              } catch (err) {
                if (err instanceof DeviceError && err.kind === "timeout") throw err;
                throw DeviceError.unreachable(err instanceof Error ? err.message : String(err));
              }
            }
          })().finally(() => {
            c.refreshing = null;
          });
        }
        await c.refreshing;
        return true;
      },
    };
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
    return requestHelperTextWithResponse(
      this.helperRequestOptions(this.requireConnection(c), endpointPath, body, budgetMs),
    );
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
    const geometry =
      parseDisplayMetricsHeaders(response) ??
      (() => {
        const fallback = parseCompactTreeDimensions(text);
        return fallback ? { width: fallback.width, height: fallback.height } : null;
      })();
    return {
      matches: text,
      geometry,
    };
  }

  async tree(c: Connection, system = false): Promise<TreeCaptureResult> {
    return { tree: await this.getText(c, system ? "/tree?system=1" : "/tree") };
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
    const res = await requestHelperResponse(
      this.helperRequestOptions(this.requireConnection(c), endpointPath, null, budgetMs),
    );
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
    let result: { success: boolean; stdout: string | Buffer; stderr: string };
    try {
      result = await defaultExecFile(this.adb, ["-s", serial, "exec-out", "screencap", "-p"], {
        encoding: "buffer",
        timeout: 10_000,
        signal: extSignal,
      });
    } catch (err) {
      if (err instanceof DeviceError && err.kind === "timeout") {
        throw DeviceError.timeout(
          extSignal?.aborted ? "Screenshot cancelled." : "ADB screencap timed out after 10 seconds.",
        );
      }
      throw DeviceError.failure(
        "screenshot_failed",
        `ADB screencap failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!result.success) {
      throw DeviceError.failure(
        "screenshot_failed",
        `ADB screencap failed: ${result.stderr.trim() || "non-zero exit"}`,
      );
    }
    if (!Buffer.isBuffer(result.stdout)) {
      throw DeviceError.failure(
        "screenshot_failed",
        "ADB screencap did not return binary output.",
      );
    }
    const bytes = result.stdout;
    const dims = parsePngDimensions(bytes);
    if (!dims) {
      throw DeviceError.failure(
        "screenshot_failed",
        "ADB screencap did not return a valid PNG image.",
      );
    }
    return {
      bytes,
      meta: { width: dims.width, height: dims.height, format: "png" },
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
    const conn = c as Partial<AndroidConnection>;
    if (this.isValidPort(conn.port) && typeof conn.token === "string" && conn.token.length > 0) {
      try {
        const raw = await this.getText(c, "/ping");
        const parsed = JSON.parse(raw) as { now_epoch_ms?: unknown } | null;
        if (
          parsed &&
          typeof parsed === "object" &&
          typeof parsed.now_epoch_ms === "number" &&
          Number.isFinite(parsed.now_epoch_ms) &&
          parsed.now_epoch_ms > 0
        ) {
          return Math.trunc(parsed.now_epoch_ms);
        }
      } catch {
        // Fall through to adb date
      }
    }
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
    const sdkInt = (c as AndroidConnection).sdkInt ?? null;
    const cmd =
      sdkInt != null && sdkInt < 29
        ? "dumpsys window windows | grep -E 'Display: mDisplayId=|mFocusedApp=|mCurrentFocus=' || true"
        : "dumpsys window displays | grep -E 'Display: mDisplayId=|mFocusedApp=|mCurrentFocus=' || true";
    let out: string;
    try {
      out = await this.adbShell(c.serial, cmd);
    } catch (err) {
      if (err instanceof DeviceError) throw err;
      throw DeviceError.command(err instanceof Error ? err.message : String(err));
    }
    return parseFocusedActivity(out);
  }

  async launch(c: Connection, pkg: string, entry?: string): Promise<string> {
    if (!validAppId(pkg)) {
      throw DeviceError.failure(
        "invalid_argument",
        `Invalid Android application ID ${JSON.stringify(pkg)}.`,
      );
    }
    try {
      if (entry !== undefined) {
        const component = resolveExplicitEntryComponent(pkg, entry);
        await this.markActionBoundary(c);
        const out = await this.adbShell(c.serial, `am start -W -n '${component}'`);
        const err = commandLineError(out);
        if (err) throw new Error(`the device refused to start ${component}: ${err}`);
        return component;
      }

      const launcherRaw = await this.adbShell(
        c.serial,
        `cmd package query-activities --brief --user current -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -p ${pkg}`,
      ).catch(() => "");
      let component = parseQueriedLaunchers(launcherRaw, pkg).get(pkg)?.[0];

      if (!component) {
        const infoRaw = await this.adbShell(
          c.serial,
          `cmd package query-activities --brief --user current -a android.intent.action.MAIN -c android.intent.category.INFO -p ${pkg}`,
        ).catch(() => "");
        component = parseQueriedLaunchers(infoRaw, pkg).get(pkg)?.[0];
      }

      await this.markActionBoundary(c);

      if (component) {
        const out = await this.adbShell(c.serial, `am start -W -n '${component}'`);
        const err = commandLineError(out);
        if (err) throw new Error(`the device refused to start ${component}: ${err}`);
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
    } catch (err) {
      if (err instanceof DeviceError) throw err;
      throw DeviceError.command(err instanceof Error ? err.message : String(err));
    }
  }

  async stop(c: Connection, pkg: string): Promise<void> {
    if (!validAppId(pkg)) {
      throw DeviceError.failure(
        "invalid_argument",
        `Invalid Android application ID ${JSON.stringify(pkg)}.`,
      );
    }
    try {
      await this.markActionBoundary(c);
      const out = await this.adbShell(c.serial, `am force-stop ${pkg}`);
      const err = commandLineError(out);
      if (err) throw new Error(`cannot close ${pkg}: ${err}`);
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

    await this.perform(c, "press_key", n > 1 ? { key, count: n } : { key });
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
      if (current.includes(HELPER_PKG)) {
        const masterRaw = await this.adbShell(
          serial,
          "settings get secure accessibility_enabled",
        ).catch((err) => {
          if (extSignal?.aborted || (err instanceof DeviceError && err.kind === "timeout")) {
            throw err;
          }
          return "";
        });
        if (masterRaw.trim() === "1") {
          enabled = true;
          break;
        }
      }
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

  private async adbCmd(args: string[]): Promise<ExecResult> {
    return this.adbCmdWithTimeout(args, 10);
  }

  private async adbCmdWithTimeout(args: string[], seconds: number): Promise<ExecResult> {
    const extSignal = currentAbortSignal();
    const res = await defaultExecFile(this.adb, args, {
      timeout: seconds * 1000,
      encoding: "utf8",
      signal: extSignal,
    });
    return {
      success: res.success,
      stdout: typeof res.stdout === "string" ? res.stdout : res.stdout.toString("utf8"),
      stderr: res.stderr,
    };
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

function extractFocusedActivityFromLines(lines: readonly string[]): string | null {
  for (const rawLine of lines) {
    if (!rawLine.includes("mFocusedApp=")) continue;
    const match =
      extractComponentFromBracedRecord(rawLine, "ActivityRecord{") ??
      extractComponentFromBracedRecord(rawLine, "AppWindowToken{", false);
    if (match) return match;
  }

  for (const rawLine of lines) {
    if (!rawLine.includes("mCurrentFocus=")) continue;
    const match = extractComponentFromBracedRecord(rawLine, "Window{");
    if (match) return match;
  }

  return null;
}

export function parseFocusedActivity(dump: string): string | null {
  const lines = dump.split(/\r?\n/);

  let currentDisplayId: number | null = null;
  let hasDisplaySections = false;
  let mainDisplayLines: string[] | null = null;
  const displayMarkerRe = /Display:\s*mDisplayId=(\d+)\b/g;
  const pushMainDisplayLine = (text: string): void => {
    if (currentDisplayId === 0 && mainDisplayLines !== null && text.trim().length > 0) {
      mainDisplayLines.push(text);
    }
  };

  for (const rawLine of lines) {
    displayMarkerRe.lastIndex = 0;
    let cursor = 0;
    let foundMarker = false;
    let match: RegExpExecArray | null;
    while ((match = displayMarkerRe.exec(rawLine)) !== null) {
      foundMarker = true;
      hasDisplaySections = true;
      // Some dumps omit the newline before the next display header, so a line may contain
      // both the previous display's field text and the next "Display: mDisplayId=..." marker.
      pushMainDisplayLine(rawLine.slice(cursor, match.index));
      currentDisplayId = Number.parseInt(match[1]!, 10);
      if (currentDisplayId === 0 && mainDisplayLines === null) {
        mainDisplayLines = [];
      }
      cursor = match.index + match[0].length;
    }
    if (foundMarker) {
      pushMainDisplayLine(rawLine.slice(cursor));
    } else {
      pushMainDisplayLine(rawLine);
    }
  }

  if (hasDisplaySections) {
    return mainDisplayLines === null
      ? null
      : extractFocusedActivityFromLines(mainDisplayLines);
  }
  return extractFocusedActivityFromLines(lines);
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
