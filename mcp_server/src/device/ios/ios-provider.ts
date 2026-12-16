import {
  abortableSleep,
  combineAbortSignals,
  currentAbortSignal,
  runWithoutAbortSignal,
} from "../../abort.js";
import { type PressKey, validateOpenUrl } from "../../params.js";
import type { AppInfo } from "../../reply.js";
import { parseCompactTreeDimensions } from "../../text.js";
import type { TimelineEvent } from "../../timeline.js";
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
} from "../helper-http.js";
import { asRecord, nonEmptyString, parseJsonObject } from "../process.js";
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
  Frame,
  PlatformCapabilities,
  PrepareResult,
  ProviderRuntimeInfo,
  TransientWaitResult,
  TreeCaptureResult,
  UiSignals,
} from "../types.js";
import {
  type IosHostAdapter,
  type IosHostConnection,
  type IosTargetPlatform,
  type PingInfo,
  type WaitForPingOptions,
} from "./host-adapter.js";
import { IpsDiagnosticsScanner, isTeaHelperAppId } from "./ips.js";

const PING_POLL_ATTEMPTS = 120;
const PING_POLL_INTERVAL_MS = 500;
const STATE_REQUEST_TIMEOUT_MS = 5_000;
const READINESS_REQUEST_TIMEOUT_MS = 6_000;
const ACTION_BOUNDARY_REQUEST_TIMEOUT_MS = 2_000;
const IOS_TREE_REQUEST_TIMEOUT_MS = 30_000;
const IOS_SELECTOR_MIN_BUDGET_MS = 30_000;
const IOS_TEXT_TYPING_CHARS_PER_SEC = 30;
const IOS_TEXT_MIN_BUDGET_MS = 10_000;
const IOS_TEXT_BUDGET_OVERHEAD_MS = 8_000;
const IOS_SELECTOR_OR_GESTURE_OPS = new Set<DeviceOp>([
  "find_elements",
  "resolve_ref",
  "click_element",
  "long_press",
  "swipe",
]);
const IOS_SUPPORTED_KEYS = new Set<PressKey>(["home", "enter", "backspace"]);

export type IosHelperConnection = IosHostConnection;
export type { IosTargetPlatform, PingInfo, WaitForPingOptions };

export function iosCapabilities(platform: IosTargetPlatform): PlatformCapabilities {
  return {
    platform,
    supportedKeys: ["home", "enter", "backspace"],
    supportsAppEntry: false,
    supportsInputAppend: false,
    supportsElementRef: true,
  };
}

export function parsePingPayload(raw: string): PingInfo | null {
  const parsed = parseJsonObject(raw);
  if (!parsed || parsed.ok !== true) return null;
  if (parsed.service !== undefined && parsed.service !== "tea-helper") return null;

  const rawScale =
    typeof parsed.scale === "number" && Number.isFinite(parsed.scale) && parsed.scale > 0
      ? parsed.scale
      : 1;
  const widthPt =
    typeof parsed.width_pt === "number" && Number.isFinite(parsed.width_pt) && parsed.width_pt > 0
      ? parsed.width_pt
      : 0;
  const heightPt =
    typeof parsed.height_pt === "number" && Number.isFinite(parsed.height_pt) && parsed.height_pt > 0
      ? parsed.height_pt
      : 0;
  const nowEpochMs =
    typeof parsed.now_epoch_ms === "number" &&
    Number.isFinite(parsed.now_epoch_ms) &&
    parsed.now_epoch_ms > 0
      ? Math.trunc(parsed.now_epoch_ms)
      : null;

  return {
    scale: rawScale,
    widthPx: Math.max(0, Math.round(widthPt * rawScale)),
    heightPx: Math.max(0, Math.round(heightPt * rawScale)),
    nowEpochMs,
  };
}

export function parseIosUiSignals(raw: string): UiSignals {
  const parsed = parseJsonObject(raw);
  if (!parsed || parsed.ok !== true) {
    throw DeviceError.command("iOS helper returned an invalid /state response.");
  }

  const nowEpochMs =
    typeof parsed.now_epoch_ms === "number" && parsed.now_epoch_ms > 0
      ? Math.trunc(parsed.now_epoch_ms)
      : null;
  const keyboardVisible =
    typeof parsed.keyboard_visible === "boolean" ? parsed.keyboard_visible : null;
  const activeApp = nonEmptyString(parsed.active_app);
  const events: TimelineEvent[] = [];

  if (Array.isArray(parsed.events)) {
    for (const item of parsed.events) {
      const obj = asRecord(item);
      if (!obj || typeof obj.kind !== "string") continue;
      const rawEpoch =
        typeof obj.epoch_ms === "number" && Number.isFinite(obj.epoch_ms) && obj.epoch_ms > 0
          ? Math.trunc(obj.epoch_ms)
          : null;
      if (rawEpoch === null) {
        throw DeviceError.command(
          "iOS helper /state event is missing a valid positive epoch_ms timestamp.",
        );
      }
      const pkg = nonEmptyString(obj.pkg);
      const text = nonEmptyString(obj.text) ?? "";

      switch (obj.kind) {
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
        case "keyboard_shown":
        case "keyboard_hidden":
          events.push({
            epochMs: rawEpoch,
            kind: obj.kind,
            pkg: null,
            component: null,
            pid: null,
            detail: "",
          });
          break;
        case "app_changed":
          if (text) {
            events.push({
              epochMs: rawEpoch,
              kind: "app_changed",
              pkg,
              component: pkg,
              pid: null,
              detail: text,
            });
          }
          break;
      }
    }
  }

  return { nowEpochMs, keyboardVisible, activeApp, events };
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return abortableSleep(ms, signal, () => DeviceError.timeout("Device operation cancelled."));
}

export class IosProvider<TConn extends IosHostConnection = IosHostConnection>
  implements DeviceProvider
{
  readonly platform: IosTargetPlatform;
  protected readonly adapter: IosHostAdapter<TConn>;
  private readonly ipsScanner: IpsDiagnosticsScanner;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly landedConnections = new WeakSet<Connection>();
  private readonly disposedConnections = new WeakSet<Connection>();
  readonly runtimeInfo?: (c: Connection) => Promise<ProviderRuntimeInfo | null>;

  constructor(adapter: IosHostAdapter<TConn>) {
    this.adapter = adapter;
    this.platform = adapter.platform;
    this.sleepImpl = adapter.sleepImpl ?? defaultSleep;
    this.ipsScanner = new IpsDiagnosticsScanner({
      expectedPlatformCode: adapter.ipsPlatformCode,
      resolveReportsDir: (c) => adapter.resolveReportsDir(this.requireConnection(c)),
      matchesConnection: adapter.matchesDiagnostic
        ? (diag, c) => adapter.matchesDiagnostic!(diag, this.requireConnection(c))
        : undefined,
      excludedApps: adapter.excludedDiagnosticApps
        ? (c) => adapter.excludedDiagnosticApps!(this.requireConnection(c))
        : undefined,
      ...adapter.fsOps,
    });
    if (adapter.runtimeInfo) {
      const hook = adapter.runtimeInfo.bind(adapter);
      this.runtimeInfo = (c: Connection) => hook(this.requireConnection(c));
    }
  }

  capabilities(): PlatformCapabilities {
    return iosCapabilities(this.platform);
  }

  private requireConnection(c: Connection): IosHostConnection {
    const conn = c as Partial<IosHostConnection>;
    if (typeof conn.port !== "number" || !Number.isInteger(conn.port) || conn.port <= 0) {
      throw DeviceError.unreachable(
        `${this.adapter.platformLabel} helper connection is missing a valid loopback port.`,
      );
    }
    return conn as IosHostConnection;
  }

  private baseUrl(conn: IosHostConnection): string {
    return `http://127.0.0.1:${conn.port}`;
  }

  private requestTextWithResponse(
    c: Connection,
    endpointPath: string,
    body: unknown | null,
    budgetMs: number,
  ): Promise<{ text: string; response: Response }> {
    const conn = this.requireConnection(c);
    return requestHelperTextWithResponse({
      baseUrl: this.baseUrl(conn),
      endpointPath,
      body,
      budgetMs,
      fetchImpl: this.adapter.fetchImpl,
      getFailureDetail: conn.runnerExitDetail,
    });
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

  async waitForPing(port: number, opts?: WaitForPingOptions): Promise<PingInfo> {
    const attempts = opts?.attempts ?? PING_POLL_ATTEMPTS;
    const intervalMs = opts?.intervalMs ?? PING_POLL_INTERVAL_MS;
    const extSignal = opts?.signal ?? currentAbortSignal();
    const label = opts?.label ?? this.adapter.platformLabel;

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (extSignal?.aborted) {
        throw DeviceError.timeout(`${label} preparation cancelled.`);
      }
      const abortReason = opts?.checkAbortReason?.();
      if (abortReason) {
        throw DeviceError.unreachable(abortReason);
      }
      try {
        const res = await this.adapter.fetchImpl(`http://127.0.0.1:${port}/ping`, {
          method: "GET",
          signal: combineAbortSignals(AbortSignal.timeout(2000), extSignal),
        });
        if (res.ok) {
          const parsed = parsePingPayload(await res.text());
          if (parsed) return parsed;
        } else {
          await res.body?.cancel?.().catch(() => {});
        }
      } catch (err) {
        if (extSignal?.aborted) {
          throw DeviceError.timeout(`${label} preparation cancelled.`);
        }
        if (err instanceof DeviceError && err.kind === "timeout") throw err;
      }
      await this.sleepImpl(intervalMs, extSignal);
    }

    const tail = opts?.formatTimeoutDetail?.() ?? "";
    const tailNote = tail.trim() ? ` Output: ${tail.trim()}` : "";
    throw DeviceError.unreachable(
      `${label} helper failed to become ready on 127.0.0.1:${port}.${tailNote}`,
    );
  }

  prepare(requested?: string | null): Promise<PrepareResult & { connection: TConn }> {
    return this.adapter.prepareHost(requested, (port, opts) => this.waitForPing(port, opts));
  }

  async dispose(c: Connection): Promise<void> {
    if (!c || typeof c !== "object" || this.disposedConnections.has(c)) return;
    this.disposedConnections.add(c);
    const conn = c as IosHostConnection;

    await runWithoutAbortSignal(async () => {
      try {
        if (
          !this.landedConnections.has(c) &&
          typeof conn.port === "number" &&
          Number.isInteger(conn.port) &&
          conn.port > 0
        ) {
          await sendBestEffortLanding({
            baseUrl: this.baseUrl(conn),
            fetchImpl: this.adapter.fetchImpl,
          });
        }
      } finally {
        try {
          await this.adapter.disposeHost(conn);
        } finally {
          conn.stopRunnerMonitor?.();
        }
      }
    });
  }

  async deviceEpochMs(c: Connection): Promise<number | null> {
    const conn = this.requireConnection(c);
    if (
      typeof conn.deviceEpochMs === "number" &&
      Number.isFinite(conn.deviceEpochMs) &&
      conn.deviceEpochMs > 0
    ) {
      return Math.trunc(conn.deviceEpochMs);
    }
    try {
      const raw = await this.requestText(conn, "/ping", null, READINESS_REQUEST_TIMEOUT_MS);
      const ping = parsePingPayload(raw);
      if (ping?.nowEpochMs !== null && ping?.nowEpochMs !== undefined) {
        conn.deviceEpochMs = ping.nowEpochMs;
        return ping.nowEpochMs;
      }
    } catch {
      // Non-fatal fallback
    }
    return this.adapter.nowMs ? this.adapter.nowMs() : null;
  }

  async page(c: Connection): Promise<string | null> {
    const conn = this.requireConnection(c);
    const raw = await this.requestText(conn, "/state?peek=1", null, STATE_REQUEST_TIMEOUT_MS);
    const parsed = parseJsonObject(raw);
    if (!parsed || parsed.ok !== true) {
      throw DeviceError.command("iOS helper returned an invalid /state response.");
    }
    if (typeof parsed.now_epoch_ms === "number" && parsed.now_epoch_ms > 0) {
      conn.deviceEpochMs = Math.trunc(parsed.now_epoch_ms);
    }
    return nonEmptyString(parsed.active_app);
  }

  async isAccessibilityReady(
    c: Connection,
    targetAppId?: string | null,
  ): Promise<AccessibilityReadinessResult> {
    const trimmed = targetAppId?.trim();
    const endpoint = trimmed
      ? `/accessibility_ready?app_id=${encodeURIComponent(trimmed)}`
      : "/accessibility_ready";
    const raw = await this.requestText(c, endpoint, null, READINESS_REQUEST_TIMEOUT_MS);
    const parsed = parseJsonObject(raw);
    if (
      !parsed ||
      parsed.ok !== true ||
      typeof parsed.ready !== "boolean" ||
      (parsed.app !== undefined && parsed.app !== null && typeof parsed.app !== "string") ||
      (parsed.detail !== undefined && parsed.detail !== null && typeof parsed.detail !== "string")
    ) {
      throw DeviceError.command("iOS helper returned an invalid /accessibility_ready response.");
    }
    const detail = nonEmptyString(parsed.detail);
    return {
      ready: parsed.ready,
      app: nonEmptyString(parsed.app),
      ...(detail !== null ? { detail } : {}),
    };
  }

  async displayMetrics(c: Connection): Promise<DisplayMetrics | null> {
    const raw = await this.requestText(c, "/ping", null, READINESS_REQUEST_TIMEOUT_MS);
    const ping = parsePingPayload(raw);
    if (!ping || ping.widthPx <= 0 || ping.heightPx <= 0) return null;
    const conn = this.requireConnection(c);
    conn.widthPx = ping.widthPx;
    conn.heightPx = ping.heightPx;
    conn.scale = ping.scale;
    return { width: ping.widthPx, height: ping.heightPx };
  }

  private async markActionBoundary(c: Connection): Promise<void> {
    const extSignal = currentAbortSignal();
    if (extSignal?.aborted) {
      throw DeviceError.timeout(
        "Request /action_boundary cancelled; the device session is retained.",
      );
    }
    try {
      await this.requestText(c, "/action_boundary", {}, ACTION_BOUNDARY_REQUEST_TIMEOUT_MS);
    } catch (err) {
      if (extSignal?.aborted) {
        throw err instanceof DeviceError
          ? err
          : DeviceError.timeout(
              "Request /action_boundary cancelled; the device session is retained.",
            );
      }
      // Best-effort
    }
  }

  async tree(c: Connection, system = false): Promise<TreeCaptureResult> {
    const { text, response } = await this.requestTextWithResponse(
      c,
      system ? "/tree?system=1" : "/tree",
      null,
      IOS_TREE_REQUEST_TIMEOUT_MS,
    );
    const rawActiveApp = response.headers.get("X-Tea-Active-App");
    return rawActiveApp !== null
      ? { tree: text, page: rawActiveApp.trim() || null }
      : { tree: text };
  }

  async findElements(
    c: Connection,
    body: Record<string, unknown>,
  ): Promise<FindElementsCaptureResult> {
    const { text, response } = await this.requestTextWithResponse(
      c,
      opPath("find_elements"),
      body,
      computePerformBudgetMs(body, IOS_SELECTOR_MIN_BUDGET_MS),
    );
    const rawActiveApp = response.headers.get("X-Tea-Active-App");
    let geometry = parseDisplayMetricsHeaders(response);
    if (!geometry) {
      const fallback = parseCompactTreeDimensions(text);
      if (fallback) geometry = { width: fallback.width, height: fallback.height };
    }
    return {
      matches: text,
      ...(rawActiveApp !== null ? { page: rawActiveApp.trim() || null } : {}),
      geometry,
    };
  }

  async shot(c: Connection, opts?: { quality?: number }): Promise<Frame> {
    const conn = this.requireConnection(c);
    const extSignal = currentAbortSignal();
    const quality = Math.min(100, Math.max(1, Math.round(opts?.quality ?? 80)));
    const endpointPath = `/screenshot?quality=${quality}`;
    const budgetMs = 10_000;

    const res = await requestHelperResponse({
      baseUrl: this.baseUrl(conn),
      endpointPath,
      body: null,
      budgetMs,
      fetchImpl: this.adapter.fetchImpl,
      getFailureDetail: conn.runnerExitDetail,
    });
    if (!res.ok) {
      let text = "";
      try {
        text = await res.text();
      } catch (err) {
        throw requestError(err, endpointPath, budgetMs, extSignal, conn.runnerExitDetail?.());
      }
      throw (
        responseError(res.status, text) ??
        DeviceError.failure("screenshot_failed", "Screenshot failed.")
      );
    }

    let bytes: Buffer;
    try {
      bytes = Buffer.from(await res.arrayBuffer());
    } catch (err) {
      throw requestError(err, endpointPath, budgetMs, extSignal, conn.runnerExitDetail?.());
    }
    return parseScreenshotResponse(res, bytes, { requireDimensions: true });
  }

  async apps(c: Connection, includeSystemApps: boolean): Promise<AppInfo[]> {
    const conn = this.requireConnection(c);
    const raw = await this.adapter.listRawApps(conn, includeSystemApps);
    const excluded = this.adapter.excludedDiagnosticApps?.(conn);
    const seen = new Set<string>();
    const out: AppInfo[] = [];
    for (const item of raw) {
      const appId = item.appId.trim();
      if (!appId || /\s/.test(appId) || seen.has(appId) || isTeaHelperAppId(appId, excluded)) {
        continue;
      }
      seen.add(appId);
      out.push({ appId, name: item.name });
    }
    out.sort((a, b) => (a.appId < b.appId ? -1 : a.appId > b.appId ? 1 : 0));
    return out;
  }

  async launch(c: Connection, appId: string, entry?: string): Promise<string> {
    if (entry !== undefined) {
      throw DeviceError.failure(
        "invalid_argument",
        `openApp \`entry\` is not supported on ${this.platform} (supportsAppEntry=false).`,
      );
    }
    const trimmed = appId.trim();
    if (!trimmed || /\s/.test(trimmed)) {
      throw DeviceError.failure(
        "invalid_argument",
        "openApp requires a valid non-empty iOS bundle ID.",
      );
    }
    const conn = this.requireConnection(c);
    await this.markActionBoundary(conn);
    await this.adapter.launchApp(conn, trimmed);
    return trimmed;
  }

  async stop(c: Connection, appId: string): Promise<void> {
    const trimmed = appId.trim();
    if (!trimmed || /\s/.test(trimmed)) {
      throw DeviceError.failure(
        "invalid_argument",
        "closeApp requires a valid non-empty iOS bundle ID.",
      );
    }
    await this.requestText(c, "/terminate_app", { app_id: trimmed }, 15_000);
  }

  async openUrl(c: Connection, rawUrl: string): Promise<string> {
    const url = validateOpenUrl(rawUrl);
    await this.requestText(c, "/open_url", { url }, 15_000);
    return url;
  }

  async setClipboard(c: Connection, text: string): Promise<string> {
    if (!text) {
      throw DeviceError.failure("invalid_argument", "Clipboard text must not be empty.");
    }
    const raw = await this.requestText(c, "/clipboard", { text }, 6000);
    const parsed = parseJsonObject(raw);
    return nonEmptyString(parsed?.detail) ?? `clipboard dispatched (${text.length} chars)`;
  }

  async pressKey(c: Connection, key: PressKey, count = 1): Promise<string> {
    if (!IOS_SUPPORTED_KEYS.has(key)) {
      throw DeviceError.failure(
        "unsupported_key",
        `Key ${JSON.stringify(key)} is not supported on ${this.platform}. Supported keys: home, enter, backspace.`,
      );
    }
    const n = Math.min(200, Math.max(1, Math.trunc(count)));
    await this.requestText(c, "/key", { key, count: n }, Math.max(6000, n * 50 + 3000));
    return n === 1 ? `key ${key}` : `key ${key} x${n}`;
  }

  async perform(c: Connection, op: DeviceOp, body: Record<string, unknown>): Promise<string> {
    if (op === "type_text") {
      if (body.append !== undefined) {
        throw DeviceError.failure(
          "invalid_argument",
          `typeText \`append\` is not supported on ${this.platform}; iOS typeText dispatches keyboard input to the focused field without an \`append\` option.`,
        );
      }
      if (typeof body.text === "string" && body.text.length === 0) {
        throw DeviceError.failure(
          "invalid_argument",
          `typeText requires a non-empty \`text\` string on ${this.platform}; an empty string does not clear existing text on iOS. Tap a clear button or call \`tea.pressKey("backspace", { count })\` instead.`,
        );
      }
    }

    const budgetMs =
      op === "type_text"
        ? Math.max(
            IOS_TEXT_MIN_BUDGET_MS,
            Math.ceil((typeof body.text === "string" ? body.text.length : 0) / IOS_TEXT_TYPING_CHARS_PER_SEC) * 1000 +
              IOS_TEXT_BUDGET_OVERHEAD_MS,
          )
        : IOS_SELECTOR_OR_GESTURE_OPS.has(op)
          ? computePerformBudgetMs(body, IOS_SELECTOR_MIN_BUDGET_MS)
          : computePerformBudgetMs(body);

    const raw = await this.requestText(c, opPath(op), body, budgetMs);
    if (op === "landing") this.landedConnections.add(c);
    return raw;
  }

  async waitTransient(
    c: Connection,
    body: { text: string; match_mode: string; timeout_ms: number },
  ): Promise<TransientWaitResult> {
    const parsed = parseTransientWaitResult(await this.perform(c, "wait_transient", body));
    if (parsed.matched && parsed.kind !== "notification") {
      throw DeviceError.command(
        `iOS helper /wait_transient returned unexpected kind ${JSON.stringify(parsed.kind ?? null)}; expected "notification".`,
      );
    }
    return parsed;
  }

  async uiSignals(c: Connection): Promise<UiSignals> {
    const conn = this.requireConnection(c);
    const live = parseIosUiSignals(
      await this.requestText(conn, "/state", null, STATE_REQUEST_TIMEOUT_MS),
    );
    if (live.nowEpochMs !== null) conn.deviceEpochMs = live.nowEpochMs;
    return live;
  }

  async pollCrashes(
    c: Connection,
    sinceEpochMs: number,
  ): Promise<{ reports: CrashReport[]; maxEpochMs: number | null }> {
    const conn = this.requireConnection(c);
    await this.adapter.syncDiagnostics?.(conn, sinceEpochMs);
    return this.ipsScanner.pollCrashes(conn, sinceEpochMs);
  }

  async pollSystemEvents(
    c: Connection,
    sinceEpochMs: number,
    _trackedPackages: ReadonlySet<string>,
    _lastKnownPage: string | null,
    envBaseline: EnvBaseline,
  ): Promise<DeviceEventBatch> {
    const conn = this.requireConnection(c);
    await this.adapter.syncDiagnostics?.(conn, sinceEpochMs);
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
