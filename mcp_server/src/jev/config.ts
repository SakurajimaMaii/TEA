export const JEV_PROVIDERS = ["typesafe", "openrouter"] as const;
export type JevProvider = (typeof JEV_PROVIDERS)[number];
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

const REQUIRED_ENV_KEYS = [
  "JEV_PROVIDER",
  "JEV_API_KEY",
  "JEV_BASE_URL",
  "JEV_MODEL",
] as const;

const MAX_DIAGNOSTIC_CHARS = 320;

export interface McpJevConfig {
  provider: JevProvider;
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  longContext: boolean;
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

export type JevConfigStatus =
  | { status: "configured"; config: McpJevConfig }
  | { status: "unconfigured"; missing: string[]; reason: string }
  | { status: "incomplete"; missing: string[]; invalid: string[]; reason: string };

export function redactSensitiveText(
  text: string,
  extraSecrets?: readonly string[],
): string {
  let cleaned = text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (extraSecrets) {
    for (const secret of extraSecrets) {
      if (typeof secret !== "string") continue;
      const trimmed = secret.trim();
      if (trimmed.length >= 4) cleaned = cleaned.split(trimmed).join("[REDACTED]");
    }
  }
  cleaned = cleaned
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]")
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^@\s/]+)@/g, "$1[REDACTED]@")
    .replace(/\b(?:sk|ts|or)[_-][A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/\b(api[_-]?key|token|secret)\s*([:=])\s*[^\s,;'"&)]+/gi, "$1$2[REDACTED]");

  return cleaned.length > MAX_DIAGNOSTIC_CHARS
    ? `${cleaned.slice(0, MAX_DIAGNOSTIC_CHARS)}…`
    : cleaned;
}

export function isValidBaseUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!/^https?:\/\/[^/\s]/i.test(trimmed) || /\s/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

export function isValidApiKey(raw: string): boolean {
  return /^[\x21-\x7e]+$/.test(raw);
}

export function normalizeTypeSafeBaseUrl(baseUrl: string): string {
  let trimmed = baseUrl.trim().replace(/\/+$/, "");
  for (const suffix of ["/v1/systemone", "/v1/models", "/v1"]) {
    if (trimmed.endsWith(suffix)) {
      trimmed = trimmed.slice(0, trimmed.length - suffix.length);
      break;
    }
  }
  return trimmed;
}

export function normalizeOpenRouterServerUrl(baseUrl: string): string {
  let trimmed = baseUrl.trim().replace(/\/+$/, "");
  for (const suffix of [
    "/api/alpha/decisions",
    "/api/v1/systemone",
    "/api/v1",
    "/api",
    "/v1",
  ]) {
    if (trimmed.endsWith(suffix)) {
      trimmed = trimmed.slice(0, trimmed.length - suffix.length);
      break;
    }
  }
  return trimmed;
}

export function inspectJevConfig(
  env: NodeJS.ProcessEnv = process.env,
): JevConfigStatus {
  const rawProvider = env.JEV_PROVIDER?.trim();
  const rawApiKeyInput = env.JEV_API_KEY;
  const rawApiKey = rawApiKeyInput?.trim();
  const rawBaseUrl = env.JEV_BASE_URL?.trim();
  const rawModel = env.JEV_MODEL?.trim();
  const rawTimeout = env.JEV_TIMEOUT_MS?.trim();
  const rawLongCtx = env.JEV_LONG_CONTEXT?.trim();

  const missing: string[] = [];
  if (!rawProvider) missing.push("JEV_PROVIDER");
  if (!rawApiKey) missing.push("JEV_API_KEY");
  if (!rawBaseUrl) missing.push("JEV_BASE_URL");
  if (!rawModel) missing.push("JEV_MODEL");

  if (!(rawProvider || rawApiKey || rawBaseUrl || rawModel || rawTimeout || rawLongCtx)) {
    return {
      status: "unconfigured",
      missing: [...REQUIRED_ENV_KEYS],
      reason: `Missing required environment variables: ${REQUIRED_ENV_KEYS.join(", ")}.`,
    };
  }

  const invalid: string[] = [];
  const invalidReasons: string[] = [];

  let provider: JevProvider | undefined;
  if (rawProvider) {
    const normalized = rawProvider.toLowerCase();
    if ((JEV_PROVIDERS as readonly string[]).includes(normalized)) {
      provider = normalized as JevProvider;
    } else {
      invalid.push("JEV_PROVIDER");
      invalidReasons.push(
        `Invalid JEV_PROVIDER value "${rawProvider}". Expected one of: ${JEV_PROVIDERS.join(", ")}.`,
      );
    }
  }

  if (rawApiKey && !isValidApiKey(rawApiKeyInput!)) {
    invalid.push("JEV_API_KEY");
    invalidReasons.push(
      "Invalid JEV_API_KEY. Expected printable ASCII characters without whitespace.",
    );
  }

  if (rawBaseUrl && !isValidBaseUrl(rawBaseUrl)) {
    invalid.push("JEV_BASE_URL");
    invalidReasons.push(
      `Invalid JEV_BASE_URL "${rawBaseUrl}". Expected valid http:// or https:// URL.`,
    );
  }

  let timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS;
  if (rawTimeout) {
    const parsed = /^\d+$/.test(rawTimeout) ? Number(rawTimeout) : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 500 || parsed > 120_000) {
      invalid.push("JEV_TIMEOUT_MS");
      invalidReasons.push(
        `Invalid JEV_TIMEOUT_MS="${rawTimeout}". Expected integer milliseconds in 500..120000.`,
      );
    } else {
      timeoutMs = parsed;
    }
  }

  if (missing.length > 0 || invalid.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) {
      parts.push(`Missing required environment variables: ${missing.join(", ")}.`);
    }
    if (invalidReasons.length > 0) parts.push(invalidReasons.join(" "));
    return {
      status: "incomplete",
      missing,
      invalid,
      reason: parts.join(" "),
    };
  }

  const normalizedLongCtx = rawLongCtx?.toLowerCase();
  const longContext =
    !normalizedLongCtx || (normalizedLongCtx !== "false" && normalizedLongCtx !== "0");

  return {
    status: "configured",
    config: {
      provider: provider!,
      apiKey: rawApiKey!,
      baseUrl: rawBaseUrl!,
      model: rawModel!,
      timeoutMs,
      longContext,
    },
  };
}

export function resolveJevConfig(env: NodeJS.ProcessEnv = process.env): McpJevConfig {
  const inspected = inspectJevConfig(env);
  if (inspected.status === "configured") return inspected.config;
  throw new Error(inspected.reason);
}
