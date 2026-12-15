import { isAbortLikeError } from "../abort.js";
import type { Frame } from "../observation.js";
import { DeviceError, TransientWaitResult } from "./types.js";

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

export function parseScreenshotResponse(res: Response, bytes: Buffer): Frame {
  if (bytes.length === 0) {
    throw DeviceError.failure("screenshot_failed", "Helper returned an empty screenshot response.");
  }
  const numHeader = (name: string): number => {
    const raw = res.headers.get(name);
    if (!raw) return 0;
    const n = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };
  const format = res.headers.get("X-Tea-Format")?.trim() || "jpeg";
  return {
    bytes,
    meta: {
      width: numHeader("X-Tea-Width"),
      height: numHeader("X-Tea-Height"),
      format,
    },
  };
}

export function requestError(
  err: unknown,
  endpointPath: string,
  budgetMs: number,
  externalSignal?: AbortSignal,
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
  return DeviceError.unreachable(`Request ${endpointPath} failed: ${msg}`);
}

export function responseError(status: number, text: string): DeviceError | null {
  let parsed: Record<string, unknown> | null = null;
  try {
    const v = JSON.parse(text);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      parsed = v as Record<string, unknown>;
    }
  } catch {
    parsed = null;
  }

  const errObj =
    parsed?.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
      ? (parsed.error as Record<string, unknown>)
      : null;

  const code =
    typeof errObj?.code === "string" && errObj.code.length > 0
      ? errObj.code
      : "command_failed";

  const fallbackMsg = (() => {
    switch (code) {
      case "screenshot_failed":
        return "The device could not capture a screenshot.";
      case "clipboard_failed":
        return "Could not write text to the device clipboard.";
      case "device_locked":
        return "The device screen is locked.";
      case "app_not_ready":
        return "The target application is still starting and its accessibility service is not ready yet.";
      case "no_focus":
        return "No editable field has input focus.";
      case "not_editable":
        return "The focused field is not editable.";
      case "target_occluded":
        return "The matched element is covered by the soft keyboard or an upper overlay window.";
      case "stale_element":
        return "The referenced element is no longer present or changed in the current UI.";
      case "timeout":
        return "The device operation timed out.";
      default:
        return "The device reported a command failure.";
    }
  })();

  const message =
    typeof errObj?.message === "string" ? errObj.message : fallbackMsg;

  if (status === 401 || status === 403) {
    return DeviceError.authentication(message);
  }
  if (status === 404 || status === 502 || status === 503 || status === 504) {
    return DeviceError.unreachable(message);
  }
  if (status === 408 || code === "timeout") {
    const timeoutMsg =
      typeof errObj?.message === "string"
        ? errObj.message
        : "The device operation timed out.";
    return DeviceError.timeout(timeoutMsg);
  }
  if (status < 200 || status >= 300 || parsed?.ok === false) {
    return DeviceError.failure(code, message);
  }
  return null;
}

export function parseTransientWaitResult(raw: string): TransientWaitResult {
  let parsed: Record<string, unknown> | null = null;
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      parsed = value as Record<string, unknown>;
    }
  } catch {
    parsed = null;
  }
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
