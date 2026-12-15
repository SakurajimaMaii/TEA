import {
  abortableSleep,
  combineAbortSignals,
  currentAbortSignal,
} from "../../abort.js";
import type { Frame } from "../../observation.js";
import { type PressKey, validateOpenUrl } from "../../params.js";
import { parseCompactTreeDimensions } from "../../text.js";
import type { TimelineEvent } from "../../timeline.js";
import {
  computePerformBudgetMs,
  parseScreenshotResponse,
  parseTransientWaitResult,
  requestError,
  responseError,
} from "../helper-http.js";
import {
  AccessibilityReadinessResult,
  Connection,
  DeviceError,
  DeviceOp,
  DisplayMetrics,
  FindElementsCaptureResult,
  PlatformCapabilities,
  TransientWaitResult,
  TreeCaptureResult,
  UiSignals,
} from "../types.js";
import { parseJpegDimensions } from "./jpeg.js";
import { asRecord, nonEmptyString, parseJsonObject } from "./process.js";

const MAX_BUFFERED_SIGNALS = 500;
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

export type IosTargetPlatform = "ios-simulator" | "ios-device";

export interface IosHelperConnection extends Connection {
  port: number;
  scale: number;
  widthPx: number;
  heightPx: number;
  deviceEpochMs?: number;
  name?: string;
}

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

export interface IosHelperClientDeps {
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  platformLabel?: string;
}

interface BufferedUiState {
  nowEpochMs: number | null;
  keyboardVisible: boolean | null;
  activeApp?: string | null;
  events: TimelineEvent[];
}

export function iosCapabilities(platform: IosTargetPlatform): PlatformCapabilities {
  return {
    platform,
    supportedKeys: ["home", "enter", "backspace"],
    supportsAppEntry: false,
    supportsInputAppend: false,
    supportsElementRef: true,
  };
}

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

export function parsePingPayload(raw: string): PingInfo | null {
  const parsed = parseJsonObject(raw);
  if (!parsed || parsed.ok !== true) {
    return null;
  }
  if (parsed.service !== undefined && parsed.service !== "tea-helper") {
    return null;
  }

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
        case "window_changed":
          if (text) {
            events.push({
              epochMs: rawEpoch,
              kind: "window_changed",
              pkg,
              component: null,
              pid: null,
              detail: text,
            });
          }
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
        case "page_changed":
          if (text) {
            events.push({
              epochMs: rawEpoch,
              kind: "page_changed",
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

function parsePositiveIntHeader(response: Response, name: string): number | null {
  const raw = response.headers.get(name);
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseDisplayMetricsHeaders(response: Response): DisplayMetrics | null {
  const width = parsePositiveIntHeader(response, "X-Tea-Width");
  const height = parsePositiveIntHeader(response, "X-Tea-Height");
  if (width === null || height === null) {
    return null;
  }
  return { width, height };
}

export class IosHelperClient {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly platformLabel: string;
  private readonly bufferedSignals = new WeakMap<Connection, BufferedUiState>();
  private readonly landedConnections = new WeakSet<Connection>();

  constructor(deps: IosHelperClientDeps = {}) {
    this.fetchImpl = deps.fetch ?? globalThis.fetch;
    this.sleepImpl = deps.sleep ?? defaultSleep;
    this.platformLabel = deps.platformLabel ?? "iOS";
  }

  capabilities(platform: IosTargetPlatform): PlatformCapabilities {
    return iosCapabilities(platform);
  }

  private requireConnection(c: Connection): IosHelperConnection {
    const iosConn = c as Partial<IosHelperConnection>;
    if (
      typeof iosConn.port !== "number" ||
      !Number.isInteger(iosConn.port) ||
      iosConn.port <= 0
    ) {
      throw DeviceError.unreachable(
        `${this.platformLabel} helper connection is missing a valid loopback port.`,
      );
    }
    return iosConn as IosHelperConnection;
  }

  private bufferUiSignals(c: Connection, signals: UiSignals): void {
    const existing = this.bufferedSignals.get(c);
    if (!existing) {
      if (
        signals.events.length === 0 &&
        signals.nowEpochMs === null &&
        signals.keyboardVisible === null &&
        (signals.activeApp === undefined || signals.activeApp === null)
      ) {
        return;
      }
      this.bufferedSignals.set(c, {
        nowEpochMs: signals.nowEpochMs,
        keyboardVisible: signals.keyboardVisible,
        ...(signals.activeApp !== undefined ? { activeApp: signals.activeApp } : {}),
        events: signals.events.slice(-MAX_BUFFERED_SIGNALS),
      });
      return;
    }
    if (signals.nowEpochMs !== null) {
      existing.nowEpochMs = signals.nowEpochMs;
    }
    if (signals.keyboardVisible !== null) {
      existing.keyboardVisible = signals.keyboardVisible;
    }
    if (signals.activeApp !== undefined) {
      existing.activeApp = signals.activeApp;
    }
    if (signals.events.length > 0) {
      existing.events.push(...signals.events);
      if (existing.events.length > MAX_BUFFERED_SIGNALS) {
        existing.events.splice(0, existing.events.length - MAX_BUFFERED_SIGNALS);
      }
    }
  }

  private consumeBufferedUiSignals(c: Connection): BufferedUiState | null {
    const buffered = this.bufferedSignals.get(c) ?? null;
    if (buffered) {
      this.bufferedSignals.delete(c);
    }
    return buffered;
  }

  clearBufferedSignals(c: Connection): void {
    this.bufferedSignals.delete(c);
  }

  hasLanded(c: Connection): boolean {
    return this.landedConnections.has(c);
  }

  private async requestResponse(
    c: Connection,
    endpointPath: string,
    body: unknown | null,
    budgetMs: number,
  ): Promise<Response> {
    const conn = this.requireConnection(c);
    const extSignal = currentAbortSignal();
    if (extSignal?.aborted) {
      throw DeviceError.timeout(
        `Request ${endpointPath} cancelled; the device session is retained.`,
      );
    }

    try {
      return await this.fetchImpl(`http://127.0.0.1:${conn.port}${endpointPath}`, {
        method: body !== null ? "POST" : "GET",
        ...(body !== null ? { headers: { "Content-Type": "application/json" } } : {}),
        body: body !== null ? JSON.stringify(body) : undefined,
        signal: combineAbortSignals(AbortSignal.timeout(budgetMs), extSignal),
      });
    } catch (err) {
      throw requestError(err, endpointPath, budgetMs, extSignal);
    }
  }

  private async requestTextWithResponse(
    c: Connection,
    endpointPath: string,
    body: unknown | null,
    budgetMs: number,
  ): Promise<{ text: string; response: Response }> {
    const extSignal = currentAbortSignal();
    const response = await this.requestResponse(c, endpointPath, body, budgetMs);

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

  async waitForPing(
    port: number,
    opts?: WaitForPingOptions,
  ): Promise<PingInfo> {
    const attempts = opts?.attempts ?? PING_POLL_ATTEMPTS;
    const intervalMs = opts?.intervalMs ?? PING_POLL_INTERVAL_MS;
    const extSignal = opts?.signal ?? currentAbortSignal();
    const label = opts?.label ?? this.platformLabel;

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (extSignal?.aborted) {
        throw DeviceError.timeout(`${label} preparation cancelled.`);
      }
      const abortReason = opts?.checkAbortReason?.();
      if (abortReason) {
        throw DeviceError.unreachable(abortReason);
      }
      try {
        const res = await this.fetchImpl(`http://127.0.0.1:${port}/ping`, {
          method: "GET",
          signal: combineAbortSignals(AbortSignal.timeout(2000), extSignal),
        });
        if (res.ok) {
          const pingText = await res.text();
          const parsed = parsePingPayload(pingText);
          if (parsed) {
            return parsed;
          }
        } else {
          await res.body?.cancel?.().catch(() => {});
        }
      } catch (err) {
        if (extSignal?.aborted) {
          throw DeviceError.timeout(`${label} preparation cancelled.`);
        }
        if (err instanceof DeviceError && err.kind === "timeout") {
          throw err;
        }
        // Retry until helper starts listening
      }
      await this.sleepImpl(intervalMs, extSignal);
    }

    const tail = opts?.formatTimeoutDetail?.() ?? "";
    const tailNote = tail.trim() ? ` Output: ${tail.trim()}` : "";
    throw DeviceError.unreachable(
      `${label} helper failed to become ready on 127.0.0.1:${port}.${tailNote}`,
    );
  }

  async page(c: Connection): Promise<string | null> {
    const conn = this.requireConnection(c);
    const raw = await this.requestText(conn, "/state", null, STATE_REQUEST_TIMEOUT_MS);
    const parsed = parseJsonObject(raw);
    if (!parsed || parsed.ok !== true) {
      throw DeviceError.command("iOS helper returned an invalid /state response.");
    }
    const signals = parseIosUiSignals(raw);
    if (signals.nowEpochMs !== null) {
      conn.deviceEpochMs = signals.nowEpochMs;
    }
    this.bufferUiSignals(conn, signals);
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
    const app = nonEmptyString(parsed.app);
    const detail = nonEmptyString(parsed.detail);
    return {
      ready: parsed.ready,
      app,
      ...(detail !== null ? { detail } : {}),
    };
  }

  async displayMetrics(c: Connection): Promise<DisplayMetrics | null> {
    const raw = await this.requestText(c, "/ping", null, READINESS_REQUEST_TIMEOUT_MS);
    const ping = parsePingPayload(raw);
    if (!ping || ping.widthPx <= 0 || ping.heightPx <= 0) {
      return null;
    }
    const conn = this.requireConnection(c);
    conn.widthPx = ping.widthPx;
    conn.heightPx = ping.heightPx;
    conn.scale = ping.scale;
    return { width: ping.widthPx, height: ping.heightPx };
  }

  async markActionBoundary(c: Connection): Promise<void> {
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
      // Best-effort: swallow non-abort errors (e.g., HTTP 404 on older helpers)
    }
  }

  async tree(c: Connection, system = false): Promise<TreeCaptureResult> {
    const endpoint = system ? "/tree?system=1" : "/tree";
    const { text, response } = await this.requestTextWithResponse(
      c,
      endpoint,
      null,
      IOS_TREE_REQUEST_TIMEOUT_MS,
    );
    const rawActiveApp = response.headers.get("X-Tea-Active-App");
    if (rawActiveApp !== null) {
      const trimmed = rawActiveApp.trim();
      return { tree: text, page: trimmed.length > 0 ? trimmed : null };
    }
    return { tree: text };
  }

  async findElements(
    c: Connection,
    body: Record<string, unknown>,
  ): Promise<FindElementsCaptureResult> {
    const budgetMs = computePerformBudgetMs(body, IOS_SELECTOR_MIN_BUDGET_MS);
    const { text, response } = await this.requestTextWithResponse(
      c,
      opPath("find_elements"),
      body,
      budgetMs,
    );
    const rawActiveApp = response.headers.get("X-Tea-Active-App");
    let geometry = parseDisplayMetricsHeaders(response);
    if (!geometry) {
      const fallback = parseCompactTreeDimensions(text);
      if (fallback) {
        geometry = { width: fallback.width, height: fallback.height };
      }
    }
    return {
      matches: text,
      ...(rawActiveApp !== null ? { page: rawActiveApp.trim() || null } : {}),
      geometry,
    };
  }

  async shot(c: Connection, opts?: { quality?: number }): Promise<Frame> {
    const extSignal = currentAbortSignal();
    const rawQuality = opts?.quality ?? 80;
    const quality = Math.min(100, Math.max(1, Math.round(rawQuality)));
    const endpointPath = `/screenshot?quality=${quality}`;
    const budgetMs = 10_000;
    const res = await this.requestResponse(c, endpointPath, null, budgetMs);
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

    let bytes: Buffer;
    try {
      bytes = Buffer.from(await res.arrayBuffer());
    } catch (err) {
      throw requestError(err, endpointPath, budgetMs, extSignal);
    }

    const frame = parseScreenshotResponse(res, bytes);
    if (frame.meta.width <= 0 || frame.meta.height <= 0) {
      const fmt = frame.meta.format.toLowerCase();
      if (fmt === "jpeg" || fmt === "jpg") {
        const dims = parseJpegDimensions(bytes);
        if (dims) {
          return {
            bytes,
            meta: {
              width: dims.width,
              height: dims.height,
              format: frame.meta.format,
            },
          };
        }
      }
      throw DeviceError.failure(
        "screenshot_failed",
        "Helper /screenshot response is missing valid image dimensions.",
      );
    }
    return frame;
  }

  async setClipboard(c: Connection, text: string): Promise<string> {
    if (!text) {
      throw DeviceError.failure("invalid_argument", "Clipboard text must not be empty.");
    }
    const raw = await this.requestText(c, "/clipboard", { text }, 6000);
    const parsed = parseJsonObject(raw);
    const detail = nonEmptyString(parsed?.detail);
    return detail ?? `clipboard dispatched (${text.length} chars)`;
  }

  async openUrl(c: Connection, rawUrl: string): Promise<string> {
    const url = validateOpenUrl(rawUrl);
    await this.requestText(c, "/open_url", { url }, 15_000);
    return url;
  }

  async terminateApp(c: Connection, appId: string): Promise<void> {
    const trimmed = appId.trim();
    if (!trimmed || /\s/.test(trimmed)) {
      throw DeviceError.failure(
        "invalid_argument",
        "closeApp requires a valid non-empty iOS bundle ID.",
      );
    }
    await this.requestText(c, "/terminate_app", { app_id: trimmed }, 15_000);
  }

  async pressKey(
    c: Connection,
    key: PressKey,
    count = 1,
    platform: IosTargetPlatform = "ios-simulator",
  ): Promise<string> {
    if (!IOS_SUPPORTED_KEYS.has(key)) {
      throw DeviceError.failure(
        "unsupported_key",
        `Key ${JSON.stringify(key)} is not supported on ${platform}. Supported keys: home, enter, backspace.`,
      );
    }
    const n = Math.min(200, Math.max(1, Math.trunc(count)));
    const budgetMs = Math.max(6000, n * 50 + 3000);
    await this.requestText(c, "/key", { key, count: n }, budgetMs);
    return n === 1 ? `key ${key}` : `key ${key} x${n}`;
  }

  async perform(
    c: Connection,
    op: DeviceOp,
    body: Record<string, unknown>,
    platform: IosTargetPlatform = "ios-simulator",
  ): Promise<string> {
    const endpoint = opPath(op);
    if (op === "type_text") {
      if (body.append !== undefined) {
        throw DeviceError.failure(
          "invalid_argument",
          `typeText \`append\` is not supported on ${platform}; ${platform} typeText dispatches keyboard input to the focused field without an \`append\` option.`,
        );
      }
      if (typeof body.text === "string" && body.text.length === 0) {
        throw DeviceError.failure(
          "invalid_argument",
          `typeText requires a non-empty \`text\` string on ${platform}; an empty string does not clear existing text on iOS. Tap a clear button or call \`tea.pressKey("backspace", { count })\` instead.`,
        );
      }
    }

    const budgetMs = (() => {
      if (op === "type_text") {
        const textLen = typeof body.text === "string" ? body.text.length : 0;
        const typingMs = Math.ceil(textLen / IOS_TEXT_TYPING_CHARS_PER_SEC) * 1000;
        return Math.max(IOS_TEXT_MIN_BUDGET_MS, typingMs + IOS_TEXT_BUDGET_OVERHEAD_MS);
      }
      if (IOS_SELECTOR_OR_GESTURE_OPS.has(op)) {
        return computePerformBudgetMs(body, IOS_SELECTOR_MIN_BUDGET_MS);
      }
      return computePerformBudgetMs(body);
    })();
    const raw = await this.requestText(c, endpoint, body, budgetMs);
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
    const parsed = parseTransientWaitResult(raw);
    if (parsed.matched && parsed.kind !== "notification") {
      throw DeviceError.command(
        `iOS helper /wait_transient returned unexpected kind ${JSON.stringify(parsed.kind ?? null)}; expected "notification".`,
      );
    }
    return parsed;
  }

  drainBufferedUiSignals(c: Connection): UiSignals | null {
    const conn = this.requireConnection(c);
    const buffered = this.consumeBufferedUiSignals(conn);
    if (!buffered) return null;
    return {
      nowEpochMs: buffered.nowEpochMs,
      keyboardVisible: buffered.keyboardVisible,
      ...(buffered.activeApp !== undefined ? { activeApp: buffered.activeApp } : {}),
      events: [...buffered.events],
    };
  }

  async uiSignals(c: Connection): Promise<UiSignals> {
    const conn = this.requireConnection(c);
    const buffered = this.consumeBufferedUiSignals(conn);
    try {
      const raw = await this.requestText(conn, "/state", null, STATE_REQUEST_TIMEOUT_MS);
      const live = parseIosUiSignals(raw);
      if (live.nowEpochMs !== null) {
        conn.deviceEpochMs = live.nowEpochMs;
      }
      if (!buffered) return live;
      return {
        nowEpochMs: live.nowEpochMs ?? buffered.nowEpochMs,
        keyboardVisible: live.keyboardVisible ?? buffered.keyboardVisible,
        activeApp: live.activeApp ?? null,
        events: [...buffered.events, ...live.events],
      };
    } catch (err) {
      if (buffered) {
        this.bufferUiSignals(conn, buffered);
      }
      throw err;
    }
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
      const raw = await this.requestText(conn, "/state", null, STATE_REQUEST_TIMEOUT_MS);
      const signals = parseIosUiSignals(raw);
      this.bufferUiSignals(conn, signals);
      if (signals.nowEpochMs !== null) {
        conn.deviceEpochMs = signals.nowEpochMs;
        return signals.nowEpochMs;
      }
    } catch {
      // Best-effort real device clock probe
    }
    return null;
  }

  async sendBestEffortLanding(c: Connection): Promise<void> {
    if (!c || typeof c !== "object") return;
    this.bufferedSignals.delete(c);
    if (this.landedConnections.has(c)) {
      return;
    }
    this.landedConnections.add(c);
    const conn = c as Partial<IosHelperConnection>;
    if (typeof conn.port !== "number" || conn.port <= 0) {
      return;
    }
    try {
      const res = await this.fetchImpl(`http://127.0.0.1:${conn.port}/landing`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ reason: "disposed", note: "Session disposed" }),
        signal: AbortSignal.timeout(400),
      });
      await res?.body?.cancel?.().catch(() => {});
    } catch {
      // Best-effort graceful helper exit
    }
  }
}
