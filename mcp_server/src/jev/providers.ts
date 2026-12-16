import { HTTPClient, OpenRouter, type Fetcher } from "@openrouter/sdk";
import type {
  DecisionsImageAsset,
  DecisionsRequest,
  Questions as OrQuestion,
} from "@openrouter/sdk/models";
import {
  TypeSafeClient,
  image as toTsImage,
  type Fetch as TsFetch,
  type Questions as TsQuestions,
  type SystemOneRequest as TsSystemOneRequest,
} from "@typesafe-ai/sdk";
import sharp from "sharp";
import { asRecord } from "../device/process.js";
import { DeviceError } from "../device/types.js";
import {
  type McpJevConfig,
  normalizeOpenRouterServerUrl,
  normalizeTypeSafeBaseUrl,
  redactSensitiveText,
} from "./config.js";

export type ImageFormat = "png" | "jpeg" | "unknown";

export const MIN_IMAGE_SIDE = 280;
export const MAX_IMAGE_SIDE = 1568;
export const MAX_IMAGE_PIXELS = 2_458_624;
export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const RESAMPLE_JPEG_QUALITY = 90;
const MAX_ERROR_BODY = 200;

export interface PreparedVisionImage {
  data: Uint8Array;
  format: ImageFormat;
}

export type LocateQuestion =
  | { type: "noul"; instructions: string }
  | { type: "box"; instructions: string };

export type LocateAnswer =
  | { type: "noul"; probability: number }
  | {
      type: "box";
      edges: { left: number; top: number; right: number; bottom: number };
      confidence?: number;
    }
  | { type: "refusal" };

export interface VisionLocateRequest {
  imageRef: string;
  image: PreparedVisionImage;
  questions: Record<string, LocateQuestion>;
  signal?: AbortSignal;
}

export type VisionLocateRunner = (
  request: VisionLocateRequest,
) => Promise<Record<string, LocateAnswer>>;

export function detectImageFormat(bytes: Uint8Array): ImageFormat {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpeg";
  }
  return "unknown";
}

export function fitScale(width: number, height: number): number {
  const bySide = MAX_IMAGE_SIDE / Math.max(width, height);
  const byArea = Math.sqrt(MAX_IMAGE_PIXELS / (width * height));
  return Math.min(bySide, byArea, 1.0);
}

/**
 * Fits an image inside upstream vision API bounds in one pass without altering in-range bytes.
 */
export async function prepareVisionImage(bytes: Uint8Array): Promise<PreparedVisionImage> {
  const format = detectImageFormat(bytes);
  if (bytes.byteLength > MAX_IMAGE_BYTES) {
    throw DeviceError.failure(
      "invalid_argument",
      `image is ${bytes.byteLength} bytes; the API limit is ${MAX_IMAGE_BYTES} bytes`,
    );
  }
  let width: number | undefined;
  let height: number | undefined;
  try {
    const meta = await sharp(bytes).metadata();
    width = meta.width;
    height = meta.height;
  } catch {
    return { data: bytes, format };
  }
  if (!width || !height) return { data: bytes, format };
  if (width < MIN_IMAGE_SIDE || height < MIN_IMAGE_SIDE) {
    throw DeviceError.failure(
      "invalid_argument",
      `image is ${width}x${height}; the API requires at least ${MIN_IMAGE_SIDE} pixels on every side`,
    );
  }
  const scale = fitScale(width, height);
  if (scale >= 1.0) return { data: bytes, format };

  const targetWidth = Math.round(width * scale);
  const targetHeight = Math.round(height * scale);
  if (targetWidth < MIN_IMAGE_SIDE || targetHeight < MIN_IMAGE_SIDE) {
    throw DeviceError.failure(
      "invalid_argument",
      `image is ${width}x${height}; fitting it under the ${MAX_IMAGE_SIDE}-pixel limit would make it ${targetWidth}x${targetHeight}, below the ${MIN_IMAGE_SIDE}-pixel minimum on every side`,
    );
  }

  let outBuf: Buffer;
  try {
    outBuf = await sharp(bytes)
      .resize(targetWidth, targetHeight, { fit: "fill", kernel: sharp.kernel.lanczos3 })
      .jpeg({ quality: RESAMPLE_JPEG_QUALITY })
      .toBuffer();
  } catch (err) {
    throw DeviceError.failure(
      "invalid_argument",
      `image cannot be resized: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (outBuf.byteLength > MAX_IMAGE_BYTES) {
    throw DeviceError.failure(
      "invalid_argument",
      `image is ${outBuf.byteLength} bytes after fitting it to ${targetWidth}x${targetHeight}; the API limit is ${MAX_IMAGE_BYTES} bytes`,
    );
  }
  return { data: new Uint8Array(outBuf), format: "jpeg" };
}

function getHeader(
  headers: Headers | Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

export function parseRetryAfterMs(
  headers: Headers | Record<string, string> | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  const msRaw = getHeader(headers, "retry-after-ms");
  if (msRaw !== undefined) {
    const parsed = Number(msRaw.trim());
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  }
  const raw = getHeader(headers, "retry-after")?.trim();
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (!Number.isNaN(seconds)) {
    return Number.isFinite(seconds) && seconds >= 0 ? Math.floor(seconds * 1000) : undefined;
  }
  const dateMs = Date.parse(raw);
  return Number.isNaN(dateMs) ? undefined : Math.max(0, dateMs - nowMs);
}

export function extractErrorMessage(body: unknown): string | undefined {
  if (typeof body === "string") return body.length > 0 ? body : undefined;
  const obj = asRecord(body);
  if (!obj) return undefined;
  if (typeof obj.error === "string") return obj.error;
  const errRec = asRecord(obj.error);
  if (typeof errRec?.message === "string") return errRec.message;
  if (typeof obj.message === "string") return obj.message;
  if (typeof obj.detail === "string") return obj.detail;
  const detailRec = asRecord(obj.detail);
  if (typeof detailRec?.message === "string") return detailRec.message;
  if (Array.isArray(obj.detail)) {
    const parts = obj.detail
      .map((entry) => {
        const rec = asRecord(entry);
        if (!rec || typeof rec.msg !== "string") return null;
        const loc = Array.isArray(rec.loc)
          ? rec.loc
              .filter(
                (item): item is string | number =>
                  (typeof item === "string" && item !== "body") || typeof item === "number",
              )
              .map(String)
              .join(".")
          : "";
        return loc ? `${loc}: ${rec.msg}` : rec.msg;
      })
      .filter((s): s is string => Boolean(s));
    if (parts.length > 0) return parts.join("; ");
  }
  return undefined;
}

function extractCauseDetail(err: unknown, maxDepth = 4): string | undefined {
  if (typeof err === "string") return err.trim() || undefined;
  if (!err || typeof err !== "object") return undefined;
  const seen = new WeakSet<object>();
  const parts: string[] = [];
  let cursor: unknown = err;
  for (let depth = 0; depth < maxDepth && cursor && typeof cursor === "object"; depth += 1) {
    if (seen.has(cursor)) break;
    seen.add(cursor);
    const rec = cursor as Record<string, unknown>;
    const code = typeof rec.code === "string" ? rec.code.trim() : "";
    const msg = typeof rec.message === "string" ? rec.message.trim() : "";
    const entry = code && msg ? (msg.includes(code) ? msg : `${code}: ${msg}`) : msg || code;
    if (entry && !parts.some((existing) => existing === entry || existing.includes(entry))) {
      parts.push(entry);
    }
    cursor = rec.cause;
  }
  return parts.length > 0 ? parts.join(" <- ") : undefined;
}

function tryParseJson(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

export function formatApiDeviceError(opts: {
  status: number;
  body: unknown;
  requestId?: string;
  retryAfterMs?: number;
  secrets?: readonly string[];
}): DeviceError {
  const rawMsg =
    extractErrorMessage(opts.body) ??
    (opts.body === null || opts.body === undefined
      ? "status code (no body)"
      : (() => {
          const text = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
          return text.length > MAX_ERROR_BODY ? `${text.slice(0, MAX_ERROR_BODY)}…` : text;
        })());
  const detail = redactSensitiveText(rawMsg, opts.secrets);
  const metaText = [
    `HTTP ${opts.status}${detail ? `: ${detail}` : ""}`,
    ...(opts.requestId ? [`request_id=${opts.requestId}`] : []),
    ...(opts.retryAfterMs !== undefined ? [`retry_after_ms=${opts.retryAfterMs}`] : []),
  ].join(", ");

  if (opts.status === 400 || opts.status === 422) {
    return DeviceError.failure("invalid_argument", `Vision service rejected the request (${metaText})`);
  }
  if (opts.status === 401) {
    return DeviceError.failure(
      "vision_error",
      `[AUTHENTICATION_ERROR] Vision service authentication failed (${metaText})`,
    );
  }
  if (opts.status === 403) {
    return DeviceError.failure(
      "vision_error",
      `[ACCESS_DENIED] Vision service denied access (${metaText}; check region, account policy, or key permissions)`,
    );
  }
  if (opts.status === 429) {
    return DeviceError.failure(
      "vision_error",
      `[RATE_LIMITED] Vision service rate limited the request (${metaText})`,
    );
  }
  if (opts.status === 529) {
    return DeviceError.failure(
      "vision_error",
      `[UPSTREAM_OVERLOADED] Vision service temporarily overloaded (${metaText})`,
    );
  }
  return DeviceError.failure(
    "vision_error",
    `[UPSTREAM_ERROR] Vision service returned an error (${metaText})`,
  );
}

export function normalizeVisionSdkError(
  err: unknown,
  secrets?: readonly string[],
): DeviceError {
  if (err instanceof DeviceError) return err;
  const rec = asRecord(err);
  const name = typeof rec?.name === "string" ? rec.name : "";
  const causeText = redactSensitiveText(extractCauseDetail(err) ?? String(err), secrets);

  if (
    name === "APITimeoutError" ||
    name === "APIUserAbortError" ||
    name === "RequestTimeoutError" ||
    name === "RequestAbortedError" ||
    name === "AbortError" ||
    name === "TimeoutError"
  ) {
    return DeviceError.timeout(
      causeText ? `Vision service request timed out: ${causeText}` : "Vision service request timed out.",
    );
  }
  if (name === "APIConnectionError" || name === "ConnectionError" || name === "UnexpectedClientError") {
    return DeviceError.failure(
      "vision_error",
      `[UPSTREAM_ERROR] Could not connect to vision service${causeText ? `: ${causeText}` : "."}`,
    );
  }
  if (name === "TypeSafeError" || name === "InvalidRequestError" || name === "SDKValidationError") {
    return DeviceError.failure("invalid_argument", causeText);
  }
  if (name === "ResponseValidationError") {
    return DeviceError.failure(
      "vision_error",
      `[INVALID_RESPONSE] Vision service returned an invalid response${causeText ? `: ${causeText}` : "."}`,
    );
  }
  const status =
    typeof rec?.status === "number"
      ? rec.status
      : typeof rec?.statusCode === "number"
        ? rec.statusCode
        : undefined;
  if (status !== undefined) {
    const headers = rec?.headers instanceof Headers ? rec.headers : undefined;
    const body =
      rec?.body !== undefined
        ? tryParseJson(rec.body)
        : rec?.error !== undefined
          ? { error: rec.error }
          : null;
    const requestId =
      typeof rec?.requestId === "string"
        ? rec.requestId
        : getHeader(headers, "x-request-id") ?? getHeader(headers, "x-typesafe-request-id");
    const retryAfterMs =
      typeof rec?.retryAfterMs === "number" ? rec.retryAfterMs : parseRetryAfterMs(headers);
    return formatApiDeviceError({ status, body, requestId, retryAfterMs, secrets });
  }
  return DeviceError.failure(
    "vision_error",
    `[UPSTREAM_ERROR] Could not connect to vision service${causeText ? `: ${causeText}` : "."}`,
  );
}

function parseLocateAnswers(raw: Record<string, unknown> | null): Record<string, LocateAnswer> {
  if (!raw) {
    throw DeviceError.failure(
      "vision_error",
      "[INVALID_RESPONSE] Vision service returned an invalid response: missing answers object.",
    );
  }
  const out: Record<string, LocateAnswer> = {};
  for (const [id, value] of Object.entries(raw)) {
    const item = asRecord(value);
    if (!item || typeof item.type !== "string") {
      throw DeviceError.failure(
        "vision_error",
        `[INVALID_RESPONSE] Vision answer "${id}" has an unexpected shape.`,
      );
    }
    if (item.type === "refusal") {
      out[id] = { type: "refusal" };
      continue;
    }
    if (item.type === "noul") {
      const prob = typeof item.noul === "number" ? item.noul : item.probability;
      if (typeof prob !== "number" || !Number.isFinite(prob) || prob < 0 || prob > 1) {
        throw DeviceError.failure(
          "vision_error",
          `[INVALID_RESPONSE] Vision noul answer "${id}" has invalid probability.`,
        );
      }
      out[id] = { type: "noul", probability: prob };
      continue;
    }
    if (item.type === "box") {
      const box = asRecord(item.box) ?? asRecord(item.edges);
      const left = box?.left;
      const top = box?.top;
      const right = box?.right;
      const bottom = box?.bottom;
      if (
        typeof left !== "number" ||
        typeof top !== "number" ||
        typeof right !== "number" ||
        typeof bottom !== "number" ||
        !Number.isFinite(left) ||
        !Number.isFinite(top) ||
        !Number.isFinite(right) ||
        !Number.isFinite(bottom) ||
        left < 0 ||
        top < 0 ||
        right > 1 ||
        bottom > 1 ||
        left >= right ||
        top >= bottom
      ) {
        throw DeviceError.failure(
          "vision_error",
          `[INVALID_RESPONSE] Vision box answer "${id}" has invalid normalized edges.`,
        );
      }
      const conf =
        typeof item.confidence === "number" && Number.isFinite(item.confidence)
          ? item.confidence
          : undefined;
      out[id] = {
        type: "box",
        edges: { left, top, right, bottom },
        ...(conf !== undefined ? { confidence: conf } : {}),
      };
      continue;
    }
    throw DeviceError.failure(
      "vision_error",
      `[INVALID_RESPONSE] Vision answer "${id}" has unsupported type "${item.type}".`,
    );
  }
  return out;
}

export function createVisionRunner(config: McpJevConfig): VisionLocateRunner {
  const secrets = [config.apiKey];
  const dangerHeaders: Record<string, string> = {
    "TypeSafe-Danger-Zone-Images": "true",
    ...(config.longContext ? { "TypeSafe-Danger-Zone-Long-Context": "true" } : {}),
  };

  if (config.provider === "typesafe") {
    const client = new TypeSafeClient({
      apiKey: config.apiKey,
      baseURL: normalizeTypeSafeBaseUrl(config.baseUrl),
      defaultModel: config.model,
      timeout: config.timeoutMs,
      retry: { maxRetries: 0 },
      defaultHeaders: dangerHeaders,
      logLevel: "off",
      ...(config.fetch ? { fetch: config.fetch as unknown as TsFetch } : {}),
    });

    return async (request) => {
      const tsQuestions: TsQuestions = {};
      for (const [id, q] of Object.entries(request.questions)) {
        tsQuestions[id] = { type: q.type, instructions: q.instructions };
      }
      const tsReq: TsSystemOneRequest = {
        state: { image: request.imageRef },
        questions: tsQuestions,
        model: config.model,
        assets: { [request.imageRef]: toTsImage(new Uint8Array(request.image.data)) },
      };
      try {
        const res = await client.systemOne(tsReq, {
          ...(request.signal ? { signal: request.signal } : {}),
        });
        return parseLocateAnswers(asRecord(res.answers));
      } catch (err) {
        throw normalizeVisionSdkError(err, secrets);
      }
    };
  }

  const client = new OpenRouter({
    apiKey: config.apiKey,
    serverURL: normalizeOpenRouterServerUrl(config.baseUrl),
    timeoutMs: config.timeoutMs,
    retryConfig: { strategy: "none" },
    ...(config.fetch ? { httpClient: new HTTPClient({ fetcher: config.fetch as unknown as Fetcher }) } : {}),
  });

  return async (request) => {
    const apiFormat =
      request.image.format === "png" ? "png" : request.image.format === "jpeg" ? "jpg" : undefined;
    if (!apiFormat) {
      throw DeviceError.failure(
        "invalid_argument",
        `image asset ${JSON.stringify(request.imageRef)} has unsupported format; expected PNG or JPEG.`,
      );
    }
    const assets: Record<string, DecisionsImageAsset> = {
      [request.imageRef]: {
        type: "image",
        dataBase64: Buffer.from(request.image.data).toString("base64"),
        format: apiFormat,
      },
    };
    const questions: Record<string, OrQuestion> = {};
    for (const [id, q] of Object.entries(request.questions)) {
      questions[id] = { type: q.type, instructions: q.instructions } as OrQuestion;
    }
    const decisionsRequest: DecisionsRequest = {
      model: config.model,
      state: { image: request.imageRef },
      questions,
      assets,
    };

    const timeoutSignal = AbortSignal.timeout(config.timeoutMs);
    const signal = request.signal
      ? AbortSignal.any([request.signal, timeoutSignal])
      : timeoutSignal;

    try {
      const res = await client.alpha.decisions.create(
        { decisionsRequest },
        {
          timeoutMs: config.timeoutMs,
          fetchOptions: { headers: dangerHeaders, signal },
        },
      );
      return parseLocateAnswers(asRecord(res.answers));
    } catch (err) {
      if (timeoutSignal.aborted) {
        throw DeviceError.timeout(`Vision service request timed out after ${config.timeoutMs}ms.`);
      }
      if (request.signal?.aborted) {
        const reason = redactSensitiveText(
          extractCauseDetail(request.signal.reason) ?? "Request aborted.",
          secrets,
        );
        throw DeviceError.timeout(`Vision service request timed out: ${reason}`);
      }
      throw normalizeVisionSdkError(err, secrets);
    }
  };
}
