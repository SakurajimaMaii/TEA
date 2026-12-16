import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { DeviceError } from "../src/device/types.js";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  inspectJevConfig,
  normalizeOpenRouterServerUrl,
  normalizeTypeSafeBaseUrl,
  redactSensitiveText,
  resolveJevConfig,
} from "../src/jev/config.js";
import {
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_SIDE,
  detectImageFormat,
  fitScale,
  formatApiDeviceError,
  normalizeVisionSdkError,
  parseRetryAfterMs,
  prepareVisionImage,
} from "../src/jev/providers.js";
import { JevService } from "../src/jev/service.js";
import { createSolidPng } from "./png-fixture.js";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

async function makeSharpPng(width: number, height: number): Promise<Uint8Array> {
  const buf = await sharp({
    create: { width, height, channels: 3, background: { r: 120, g: 180, b: 220 } },
  })
    .png()
    .toBuffer();
  return new Uint8Array(buf);
}

describe("JEV multi-provider configuration, image prep, wire adapters, and error mapping", () => {
  it("resolves explicit typesafe and openrouter configs, URL normalizers, and rejects missing/invalid env", () => {
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(10_000);
    expect(normalizeTypeSafeBaseUrl("https://api.typesafe.ai/v1/systemone/")).toBe(
      "https://api.typesafe.ai",
    );
    expect(normalizeOpenRouterServerUrl("https://openrouter.ai/api/v1/")).toBe(
      "https://openrouter.ai",
    );
    expect(normalizeOpenRouterServerUrl("https://openrouter.ai/api/alpha/decisions")).toBe(
      "https://openrouter.ai",
    );

    const tsCfg = resolveJevConfig({
      JEV_PROVIDER: "typesafe",
      JEV_API_KEY: "test-key",
      JEV_BASE_URL: "https://api.typesafe.ai",
      JEV_MODEL: "jev-latest",
    });
    expect(tsCfg).toMatchObject({
      provider: "typesafe",
      baseUrl: "https://api.typesafe.ai",
      model: "jev-latest",
      timeoutMs: 10_000,
      longContext: true,
    });

    const noLongCtx = resolveJevConfig({
      JEV_PROVIDER: "openrouter",
      JEV_API_KEY: "or-key",
      JEV_BASE_URL: "https://openrouter.ai",
      JEV_MODEL: "typesafe/jev-latest",
      JEV_LONG_CONTEXT: "false",
    });
    expect(noLongCtx.longContext).toBe(false);

    // Missing required env vars (no implicit fallback to OPENROUTER_API_KEY / TYPESAFE_API_KEY)
    expect(() =>
      resolveJevConfig({
        JEV_BASE_URL: "https://openrouter.ai/api",
        JEV_MODEL: "typesafe/jev-latest",
        OPENROUTER_API_KEY: "or-fallback",
      }),
    ).toThrow(/JEV_PROVIDER.*JEV_API_KEY/);

    expect(() =>
      resolveJevConfig({
        JEV_PROVIDER: "other",
        JEV_API_KEY: "k",
        JEV_BASE_URL: "https://api.typesafe.ai",
        JEV_MODEL: "jev-latest",
      }),
    ).toThrow(/JEV_PROVIDER/);

    const unconfigured = inspectJevConfig({});
    expect(unconfigured.status).toBe("unconfigured");
    if (unconfigured.status === "unconfigured") {
      expect(unconfigured.missing).toEqual([
        "JEV_PROVIDER",
        "JEV_API_KEY",
        "JEV_BASE_URL",
        "JEV_MODEL",
      ]);
    }

    const wsSecret = "secret key with space 9911";
    const incomplete = inspectJevConfig({
      JEV_PROVIDER: "openrouter",
      JEV_API_KEY: wsSecret,
      JEV_BASE_URL: "ftp://bad-host",
      JEV_TIMEOUT_MS: "1000ms",
    });
    expect(incomplete.status).toBe("incomplete");
    if (incomplete.status === "incomplete") {
      expect(incomplete.missing).toContain("JEV_MODEL");
      expect(incomplete.invalid).toEqual(["JEV_API_KEY", "JEV_BASE_URL", "JEV_TIMEOUT_MS"]);
      expect(incomplete.reason).not.toContain(wsSecret);
    }

    const nonAscii = inspectJevConfig({
      JEV_PROVIDER: "openrouter",
      JEV_API_KEY: "密钥-proxy-token-9911",
      JEV_BASE_URL: "https://",
      JEV_MODEL: "typesafe/jev-latest",
    });
    expect(nonAscii.status).toBe("incomplete");
    if (nonAscii.status === "incomplete") {
      expect(nonAscii.invalid).toEqual(["JEV_API_KEY", "JEV_BASE_URL"]);
    }
  });

  it("prepares vision images via sharp: downscales oversized shots, preserves in-range bytes, rejects tiny/extreme ratios", async () => {
    expect(detectImageFormat(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("png");
    expect(detectImageFormat(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpeg");
    expect(detectImageFormat(Buffer.from("GIF89a"))).toBe("unknown");
    expect(fitScale(1268, 2756)).toBeCloseTo(1568 / 2756, 9);
    expect(fitScale(1568, 1568)).toBe(1.0);

    await expect(prepareVisionImage(await makeSharpPng(10, 10))).rejects.toMatchObject({
      code: "invalid_argument",
      message: expect.stringMatching(/10x10.*at least 280/),
    });

    await expect(prepareVisionImage(await makeSharpPng(300, 3000))).rejects.toMatchObject({
      code: "invalid_argument",
      message: expect.stringMatching(/300x3000.*below the 280-pixel minimum/),
    });

    const inRange = await makeSharpPng(800, 600);
    const untouched = await prepareVisionImage(inRange);
    expect(untouched.format).toBe("png");
    expect(Buffer.from(untouched.data).equals(Buffer.from(inRange))).toBe(true);

    const oversized = await makeSharpPng(1268, 2756);
    const resized = await prepareVisionImage(oversized);
    expect(resized.format).toBe("jpeg");
    const meta = await sharp(resized.data).metadata();
    expect(meta.width).toBeLessThanOrEqual(MAX_IMAGE_SIDE);
    expect(meta.height).toBeLessThanOrEqual(MAX_IMAGE_SIDE);
    expect((meta.width ?? 0) * (meta.height ?? 0)).toBeLessThanOrEqual(MAX_IMAGE_PIXELS);
  });

  it("maps API/SDK/timeout/connection errors directly to DeviceError with secret redaction and 401 vs 403 distinction", () => {
    const secretKey = "ts_live_very_secret_987654321";

    expect(parseRetryAfterMs({ "retry-after-ms": "1500" })).toBe(1500);
    expect(parseRetryAfterMs({ "retry-after": "3" })).toBe(3000);

    const connErr = normalizeVisionSdkError(
      Object.assign(new Error(`Connection error`), {
        name: "APIConnectionError",
        cause: new Error(`getaddrinfo ENOTFOUND api.example.test (Bearer ${secretKey})`),
      }),
      [secretKey],
    );
    expect(connErr).toBeInstanceOf(DeviceError);
    expect(connErr.code).toBe("vision_error");
    expect(connErr.message).toContain("[UPSTREAM_ERROR]");
    expect(connErr.message).toContain("ENOTFOUND api.example.test");
    expect(connErr.message).not.toContain(secretKey);
    expect(connErr.message).toContain("[REDACTED]");

    const timeoutErr = normalizeVisionSdkError(
      Object.assign(new Error("Request timed out after 30000ms"), { name: "APITimeoutError" }),
    );
    expect(timeoutErr.kind).toBe("timeout");
    expect(timeoutErr.code).toBe("timeout");
    expect(timeoutErr.message).toContain("30000ms");

    const badReq = formatApiDeviceError({
      status: 400,
      body: { error: "unused asset key 'foo'" },
      requestId: "req_400",
    });
    expect(badReq.code).toBe("invalid_argument");
    expect(badReq.message).toContain("HTTP 400");
    expect(badReq.message).toContain("request_id=req_400");

    const authErr = formatApiDeviceError({
      status: 401,
      body: { error: "invalid token sk-abcdefghijklmnop via https://user:pw@proxy.local" },
      requestId: "req_401",
    });
    expect(authErr.code).toBe("vision_error");
    expect(authErr.message).toContain("[AUTHENTICATION_ERROR]");
    expect(authErr.message).not.toContain("sk-abcdefghijklmnop");
    expect(authErr.message).not.toContain("user:pw");
    expect(authErr.message).toContain("[REDACTED]");

    const forbiddenErr = formatApiDeviceError({
      status: 403,
      body: { error: "region blocked by upstream policy" },
      requestId: "req_403",
    });
    expect(forbiddenErr.code).toBe("vision_error");
    expect(forbiddenErr.message).toContain("[ACCESS_DENIED]");
    expect(forbiddenErr.message).toContain("HTTP 403");
    expect(forbiddenErr.message).toContain("denied access");

    const rateErr = formatApiDeviceError({
      status: 429,
      body: { error: "rate limit exceeded" },
      retryAfterMs: 2500,
    });
    expect(rateErr.message).toContain("[RATE_LIMITED]");
    expect(rateErr.message).toContain("retry_after_ms=2500");

    const overloadErr = formatApiDeviceError({ status: 529, body: { error: "overloaded" } });
    expect(overloadErr.message).toContain("[UPSTREAM_OVERLOADED]");

    const e500 = formatApiDeviceError({
      status: 500,
      body: { error: `upstream crash using ${secretKey}` },
      requestId: "req_500",
      secrets: [secretKey],
    });
    expect(e500.message).toContain("[UPSTREAM_ERROR]");
    expect(e500.message).toContain("HTTP 500");
    expect(e500.message).not.toContain(secretKey);

    expect(
      redactSensitiveText(
        "failed with my-custom-secret-55",
        [undefined, null, "my-custom-secret-55"] as unknown as readonly string[],
      ),
    ).toBe("failed with [REDACTED]");
  });

  it("JevService.locate batches targets over OpenRouter, honors 0.75 threshold, isolates refusals, and enforces timeoutMs + AbortSignal", async () => {
    const png = createSolidPng(320, 320, 20, 30, 40);
    const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];

    const svc = new JevService({
      ...resolveJevConfig({
        JEV_PROVIDER: "openrouter",
        JEV_API_KEY: "or-secret-key-999999",
        JEV_BASE_URL: "https://openrouter.ai/api/v1/",
        JEV_MODEL: "typesafe/jev-latest",
      }),
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const body = JSON.parse(await req.clone().text()) as Record<string, unknown>;
        calls.push({ url: req.url, headers: req.headers, body });
        return jsonResponse({
          model: "typesafe/jev-latest",
          answers: {
            t_0_present: { type: "noul", noul: 0.95 },
            t_0_box: { type: "box", box: { left: 0.25, top: 0.5, right: 0.75, bottom: 0.7 }, confidence: 0.88 },
            t_1_present: { type: "noul", noul: 0.75 },
            t_1_box: { type: "box", box: { left: 0.1, top: 0.2, right: 0.3, bottom: 0.4 }, confidence: 0.8 },
            t_2_present: { type: "noul", noul: 0.74 },
            t_2_box: { type: "box", box: { left: 0.1, top: 0.1, right: 0.2, bottom: 0.2 } },
            t_3_present: { type: "refusal" },
            t_3_box: { type: "refusal" },
          },
          usage: { input_tokens: 120, output_tokens: 0 },
        });
      },
    });

    const res = await svc.locate({
      shot: { ref: "screen", bytes: png, width: 1000, height: 2000 },
      targets: {
        primaryBtn: { target: "the primary button" },
        atThreshold: { target: "button at threshold" },
        belowThreshold: { target: "button below threshold" },
        refusedBtn: { target: "ambiguous visual" },
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://openrouter.ai/api/alpha/decisions");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer or-secret-key-999999");
    expect(calls[0]!.headers.get("typesafe-danger-zone-images")).toBe("true");
    expect(calls[0]!.headers.get("typesafe-danger-zone-long-context")).toBe("true");
    const assets = calls[0]!.body.assets as Record<string, Record<string, unknown>>;
    expect(assets.screen).toMatchObject({ type: "image", format: "png" });

    expect(res.primaryBtn).toEqual({
      ok: true,
      kind: "locate",
      present: true,
      presenceProbability: 0.95,
      confidence: 0.88,
      box: { left: 250, top: 1000, right: 750, bottom: 1400 },
      center: { x: 500, y: 1200 },
      expectedWidth: 1000,
      expectedHeight: 2000,
      description: "the primary button",
    });
    expect(res.atThreshold).toMatchObject({ ok: true, present: true, center: { x: 200, y: 600 } });
    expect(res.belowThreshold).toEqual({
      ok: true,
      kind: "locate",
      present: false,
      presenceProbability: 0.74,
      expectedWidth: 1000,
      expectedHeight: 2000,
      description: "button below threshold",
    });
    expect(res.refusedBtn).toMatchObject({ ok: false, kind: "locate", refused: true });

    // Input validation (> 8 targets, empty target)
    const tooMany: Record<string, { target: string }> = {};
    for (let i = 0; i < 9; i += 1) tooMany[`k${i}`] = { target: `button ${i}` };
    await expect(
      svc.locate({ shot: { ref: "screen", bytes: png, width: 1000, height: 2000 }, targets: tooMany }),
    ).rejects.toThrow(/at most 8/);
    await expect(
      svc.locate({ shot: { ref: "screen", bytes: png, width: 1000, height: 2000 }, targets: { empty: { target: "   " } } }),
    ).rejects.toThrow(/non-empty/);

    // Enforces timeoutMs even when caller passes a separate AbortSignal (no hanging OpenRouter fetch)
    const callerAc = new AbortController();
    const timeoutSvc = new JevService({
      provider: "openrouter",
      apiKey: "or-key",
      baseUrl: "https://openrouter.ai",
      model: "typesafe/jev-latest",
      timeoutMs: 40,
      longContext: true,
      fetch: async (input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const sig = input instanceof Request ? input.signal : init?.signal;
          const onAbort = () => reject(sig?.reason ?? new Error("aborted"));
          if (sig?.aborted) onAbort();
          else sig?.addEventListener("abort", onAbort, { once: true });
        }),
    });
    await expect(
      timeoutSvc.locate(
        { shot: { ref: "screen", bytes: png, width: 320, height: 320 }, targets: { btn: { target: "ok" } } },
        callerAc.signal,
      ),
    ).rejects.toMatchObject({ kind: "timeout", code: "timeout", message: expect.stringContaining("40ms") });
    expect(callerAc.signal.aborted).toBe(false);

    // Caller abort reason propagates as DeviceError.timeout
    const abortAc = new AbortController();
    setTimeout(() => abortAc.abort(new Error("Session closed")), 15);
    await expect(
      timeoutSvc.locate(
        { shot: { ref: "screen", bytes: png, width: 320, height: 320 }, targets: { btn: { target: "ok" } } },
        abortAc.signal,
      ),
    ).rejects.toMatchObject({ kind: "timeout", code: "timeout", message: expect.stringContaining("Session closed") });

    // Custom secret redacted on HTTP 500 with zero retries (attempts === 1)
    const customSecret = "my-custom-proxy-secret-8842";
    let attempts = 0;
    const errSvc = new JevService({
      provider: "openrouter",
      apiKey: customSecret,
      baseUrl: "https://openrouter.ai",
      model: "typesafe/jev-latest",
      timeoutMs: 5_000,
      longContext: true,
      fetch: async () => {
        attempts += 1;
        return jsonResponse({ error: { message: `proxy rejected ${customSecret}`, code: 500 } }, 500);
      },
    });
    const caught = await errSvc
      .locate({ shot: { ref: "screen", bytes: png, width: 320, height: 320 }, targets: { btn: { target: "ok" } } })
      .catch((e: unknown) => e);
    expect(attempts).toBe(1);
    expect(caught).toBeInstanceOf(DeviceError);
    expect((caught as DeviceError).code).toBe("vision_error");
    expect((caught as DeviceError).message).toContain("[UPSTREAM_ERROR]");
    expect((caught as DeviceError).message).not.toContain(customSecret);
    expect((caught as DeviceError).message).toContain("[REDACTED]");
  });

  it("supports TypeSafe provider multipart wire format, auth headers, error mapping, and AbortSignal", async () => {
    const png = createSolidPng(320, 320);
    const calls: Array<{ url: string; headers: Headers }> = [];
    const tsSvc = new JevService({
      provider: "typesafe",
      apiKey: "ts-test-key",
      baseUrl: "https://api.typesafe.ai/v1/",
      model: "jev-latest",
      timeoutMs: 5_000,
      longContext: true,
      fetch: async (input, init = {}) => {
        calls.push({ url: String(input), headers: new Headers(init.headers) });
        return jsonResponse({
          model: "jev-latest",
          answers: {
            t_0_present: { type: "noul", noul: 0.94 },
            t_0_box: { type: "box", box: { top: 0.1, bottom: 0.5, left: 0.2, right: 0.7 }, confidence: null },
          },
          usage: { input_tokens: 42, output_tokens: 7 },
        });
      },
    });

    const res = await tsSvc.locate({
      shot: { ref: "screen", bytes: png, width: 1000, height: 1000 },
      targets: { ok: { target: "the OK button" } },
    });
    expect(res.ok).toMatchObject({
      ok: true,
      present: true,
      presenceProbability: 0.94,
      box: { left: 200, top: 100, right: 700, bottom: 500 },
      center: { x: 450, y: 300 },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.typesafe.ai/v1/systemone");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer ts-test-key");
    expect(calls[0]!.headers.get("typesafe-danger-zone-images")).toBe("true");
    expect(calls[0]!.headers.get("typesafe-danger-zone-long-context")).toBe("true");

    // TypeSafe HTTP 401 -> DeviceError vision_error [AUTHENTICATION_ERROR] with request_id
    const unauthSvc = new JevService({
      provider: "typesafe",
      apiKey: "bad-key",
      baseUrl: "https://api.typesafe.ai",
      model: "jev-latest",
      timeoutMs: 5_000,
      longContext: true,
      fetch: async () =>
        jsonResponse({ error: "invalid api key" }, 401, { "x-typesafe-request-id": "req-ts-401" }),
    });
    await expect(
      unauthSvc.locate({ shot: { ref: "screen", bytes: png, width: 320, height: 320 }, targets: { ok: { target: "ok" } } }),
    ).rejects.toMatchObject({
      code: "vision_error",
      message: expect.stringMatching(/AUTHENTICATION_ERROR.*HTTP 401.*req-ts-401/),
    });

    // TypeSafe HTTP 500 must NOT auto-retry (retry: { maxRetries: 0 })
    let ts500Attempts = 0;
    const ts500Svc = new JevService({
      provider: "typesafe",
      apiKey: "ts-secret-500",
      baseUrl: "https://api.typesafe.ai",
      model: "jev-latest",
      timeoutMs: 5_000,
      longContext: true,
      fetch: async () => {
        ts500Attempts += 1;
        return jsonResponse({ error: { message: "upstream boom ts-secret-500" } }, 500);
      },
    });
    const ts500Err = await ts500Svc
      .locate({ shot: { ref: "screen", bytes: png, width: 320, height: 320 }, targets: { ok: { target: "ok" } } })
      .catch((e: unknown) => e);
    expect(ts500Attempts).toBe(1);
    expect(ts500Err).toBeInstanceOf(DeviceError);
    expect((ts500Err as DeviceError).code).toBe("vision_error");
    expect((ts500Err as DeviceError).message).not.toContain("ts-secret-500");

    // TypeSafe AbortSignal forwarding
    const ac = new AbortController();
    const abortSvc = new JevService({
      provider: "typesafe",
      apiKey: "ts-test-key",
      baseUrl: "https://api.typesafe.ai",
      model: "jev-latest",
      timeoutMs: 5_000,
      longContext: true,
      fetch: async (_input, init = {}) =>
        new Promise<Response>((_resolve, reject) => {
          const onAbort = () =>
            reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
          if (init.signal?.aborted) onAbort();
          else init.signal?.addEventListener("abort", onAbort, { once: true });
        }),
    });
    setTimeout(() => ac.abort(), 15);
    await expect(
      abortSvc.locate(
        { shot: { ref: "screen", bytes: png, width: 320, height: 320 }, targets: { ok: { target: "ok" } } },
        ac.signal,
      ),
    ).rejects.toMatchObject({ kind: "timeout", code: "timeout" });

    // JevService.fromEnv()
    const envSvc = JevService.fromEnv({
      JEV_PROVIDER: "openrouter",
      JEV_API_KEY: "valid-env-key-1234",
      JEV_BASE_URL: "https://openrouter.ai",
      JEV_MODEL: "typesafe/jev-latest",
    });
    expect(envSvc).toBeInstanceOf(JevService);
    expect(envSvc.config.timeoutMs).toBe(10_000);
    expect(() => JevService.fromEnv({})).toThrow(/JEV_PROVIDER/);
  });
});
