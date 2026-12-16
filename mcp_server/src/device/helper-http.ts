import { combineAbortSignals, currentAbortSignal, isAbortLikeError } from "../abort.js";
import { failureSummary } from "../failure.js";
import { parseJsonObject } from "./process.js";
import { DeviceError, DeviceOp, DisplayMetrics, Frame, TransientWaitResult } from "./types.js";

const BEST_EFFORT_LANDING_TIMEOUT_MS = 2_000;

export function opPath(op: DeviceOp): string {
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

export function parsePositiveIntHeader(response: Response, name: string): number | null {
  const raw = response.headers.get(name);
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function parseDisplayMetricsHeaders(response: Response): DisplayMetrics | null {
  const width = parsePositiveIntHeader(response, "X-Tea-Width");
  const height = parsePositiveIntHeader(response, "X-Tea-Height");
  return width !== null && height !== null ? { width, height } : null;
}

export function computePerformBudgetMs(
  body: Record<string, unknown>,
  minBudgetMs = 6000,
): number {
  const rawWait =
    typeof body.timeout_ms === "number" && Number.isFinite(body.timeout_ms)
      ? Math.max(0, body.timeout_ms)
      : 0;
  const wait = Math.min(rawWait, 30_000);
  const rawDuration =
    typeof body.duration_ms === "number" && Number.isFinite(body.duration_ms)
      ? Math.max(0, body.duration_ms)
      : typeof body.duration === "number" && Number.isFinite(body.duration)
        ? Math.max(0, body.duration)
        : 0;
  const duration = Math.min(rawDuration, 10_000);
  return Math.max(wait + duration + 3000, minBudgetMs);
}

export function parseScreenshotResponse(
  res: Response,
  bytes: Buffer,
  opts?: { requireDimensions?: boolean },
): Frame {
  if (bytes.length === 0) {
    throw DeviceError.failure("screenshot_failed", "Helper returned an empty screenshot response.");
  }
  const numHeader = (name: string): number => {
    const raw = res.headers.get(name);
    if (!raw) return 0;
    const n = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };
  const width = numHeader("X-Tea-Width");
  const height = numHeader("X-Tea-Height");
  if (opts?.requireDimensions && (width <= 0 || height <= 0)) {
    throw DeviceError.failure(
      "screenshot_failed",
      "Helper /screenshot response is missing valid image dimensions.",
    );
  }
  const format = res.headers.get("X-Tea-Format")?.trim() || "jpeg";
  return {
    bytes,
    meta: { width, height, format },
  };
}

export function requestError(
  err: unknown,
  endpointPath: string,
  budgetMs: number,
  externalSignal?: AbortSignal,
  extraDetail?: string | null,
): DeviceError {
  if (externalSignal?.aborted) {
    return DeviceError.timeout(
      `Request ${endpointPath} cancelled; the device session is retained.`,
    );
  }
  if (isAbortLikeError(err)) {
    return DeviceError.timeout(
      `Request ${endpointPath} timed out after ${budgetMs} ms; the device session is retained.`,
    );
  }
  const msg = err instanceof Error ? err.message : String(err);
  const suffix = extraDetail?.trim() ? ` (${extraDetail.trim()})` : "";
  return DeviceError.unreachable(`Request ${endpointPath} failed: ${msg}${suffix}`);
}

export function responseError(status: number, text: string): DeviceError | null {
  const parsed = parseJsonObject(text);
  const errObj =
    parsed?.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
      ? (parsed.error as Record<string, unknown>)
      : null;

  const code =
    typeof errObj?.code === "string" && errObj.code.length > 0
      ? errObj.code
      : "command_failed";

  const message =
    typeof errObj?.message === "string"
      ? errObj.message
      : failureSummary(code, "The device reported a command failure.");

  if (status === 401 || status === 403) {
    return DeviceError.authentication(message);
  }
  if (status === 408 || status === 504 || code === "timeout") {
    const timeoutMsg =
      typeof errObj?.message === "string"
        ? errObj.message
        : failureSummary("timeout", "The device operation timed out.");
    return DeviceError.timeout(timeoutMsg);
  }
  if (status === 404 || status === 502 || status === 503) {
    return DeviceError.unreachable(message);
  }
  if (status < 200 || status >= 300 || parsed?.ok === false) {
    return DeviceError.failure(code, message);
  }
  return null;
}

export function parseTransientWaitResult(raw: string): TransientWaitResult {
  const parsed = parseJsonObject(raw);
  if (
    !parsed ||
    typeof parsed.matched !== "boolean" ||
    typeof parsed.timed_out !== "boolean"
  ) {
    throw DeviceError.command("Helper returned an invalid /wait_transient response.");
  }
  const elapsedMs =
    typeof parsed.elapsed_ms === "number" && Number.isFinite(parsed.elapsed_ms)
      ? Math.max(0, Math.round(parsed.elapsed_ms))
      : 0;
  if (parsed.matched) {
    const kind =
      parsed.kind === "toast" || parsed.kind === "notification"
        ? parsed.kind
        : undefined;
    const text = typeof parsed.text === "string" ? parsed.text : undefined;
    return {
      matched: true,
      timedOut: false,
      ...(kind ? { kind } : {}),
      ...(text !== undefined ? { text } : {}),
      elapsedMs,
    };
  }
  return {
    matched: false,
    timedOut: parsed.timed_out,
    elapsedMs,
  };
}

export interface HelperHttpRequestOptions {
  baseUrl: string;
  endpointPath: string;
  body: unknown | null;
  budgetMs: number;
  fetchImpl?: typeof globalThis.fetch;
  getHeaders?: () => Record<string, string>;
  onUnauthorizedRetry?: () => Promise<boolean>;
  getFailureDetail?: () => string | null;
}

export async function requestHelperResponse(
  opts: HelperHttpRequestOptions,
): Promise<Response> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const extSignal = currentAbortSignal();
  if (extSignal?.aborted) {
    throw DeviceError.timeout(
      `Request ${opts.endpointPath} cancelled; the device session is retained.`,
    );
  }

  const executeOnce = async (): Promise<Response> => {
    const headers: Record<string, string> = { ...(opts.getHeaders?.() ?? {}) };
    if (opts.body !== null) {
      headers["Content-Type"] = "application/json";
    }
    try {
      return await fetchFn(`${opts.baseUrl}${opts.endpointPath}`, {
        method: opts.body !== null ? "POST" : "GET",
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        body: opts.body !== null ? JSON.stringify(opts.body) : undefined,
        signal: combineAbortSignals(AbortSignal.timeout(opts.budgetMs), extSignal),
      });
    } catch (err) {
      throw requestError(err, opts.endpointPath, opts.budgetMs, extSignal, opts.getFailureDetail?.());
    }
  };

  let response = await executeOnce();
  if ((response.status === 401 || response.status === 403) && opts.onUnauthorizedRetry) {
    if (await opts.onUnauthorizedRetry()) {
      await response.body?.cancel?.().catch(() => {});
      if (extSignal?.aborted) {
        throw DeviceError.timeout(
          `Request ${opts.endpointPath} cancelled; the device session is retained.`,
        );
      }
      response = await executeOnce();
    }
  }
  return response;
}

export async function requestHelperTextWithResponse(
  opts: HelperHttpRequestOptions,
): Promise<{ text: string; response: Response }> {
  const extSignal = currentAbortSignal();
  const response = await requestHelperResponse(opts);

  let text: string;
  try {
    text = await response.text();
  } catch (err) {
    throw requestError(err, opts.endpointPath, opts.budgetMs, extSignal, opts.getFailureDetail?.());
  }

  const err = responseError(response.status, text);
  if (err) throw err;
  return { text, response };
}

export async function sendBestEffortLanding(opts: {
  baseUrl: string;
  fetchImpl?: typeof globalThis.fetch;
  headers?: Record<string, string>;
}): Promise<void> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(opts.headers ?? {}),
    };
    const res = await fetchFn(`${opts.baseUrl}/landing`, {
      method: "POST",
      headers,
      body: "{}",
      signal: AbortSignal.timeout(BEST_EFFORT_LANDING_TIMEOUT_MS),
    });
    await res.body?.cancel?.().catch(() => {});
  } catch {
    // Best-effort cleanup
  }
}
