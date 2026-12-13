import { DeviceError } from "./device/types.js";
import { ToolError } from "./jev/error.js";
import type {
  FastFindResult,
  FastLocateBatchOutput,
  FastLocateTargetSpec,
} from "./jev/service.js";
import { assertAllowedKeys } from "./params.js";
import type { TeaServer } from "./server.js";

export interface ScreenshotHandleLike {
  __teaImageId: string;
  page?: string | null;
  app?: string | null;
  width?: number;
  height?: number;
  format?: string;
  savedPath?: string;
}

export interface ResolvedShotInput {
  bytes: Uint8Array;
  width: number;
  height: number;
  runRelPath?: string;
}

export interface LocateClickTarget {
  x: number;
  y: number;
  expectedWidth?: number;
  expectedHeight?: number;
  description?: string;
}

export interface FastFindExecutionMetadata {
  mode: "single" | "batch";
  targetKeys: string[];
  shotRelPath?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isScreenshotHandleValue(value: unknown): value is ScreenshotHandleLike {
  return (
    isPlainRecord(value) &&
    typeof value.__teaImageId === "string" &&
    value.__teaImageId.trim().length > 0
  );
}

export function extractLocateClickTarget(raw: Record<string, unknown>): LocateClickTarget | null {
  if (raw.kind !== "locate") {
    return null;
  }
  if (raw.ok === false || raw.refused === true) {
    throw DeviceError.failure(
      "vision_target_not_found",
      "Cannot click visual target because localization was refused.",
    );
  }
  const center = isPlainRecord(raw.center) ? raw.center : null;
  const cx =
    center && typeof center.x === "number" && Number.isFinite(center.x) ? center.x : undefined;
  const cy =
    center && typeof center.y === "number" && Number.isFinite(center.y) ? center.y : undefined;
  if (raw.present !== true || cx === undefined || cy === undefined) {
    const prob =
      typeof raw.presenceProbability === "number" && Number.isFinite(raw.presenceProbability)
        ? ` (presenceProbability=${raw.presenceProbability.toFixed(3)})`
        : "";
    throw DeviceError.failure(
      "vision_target_not_found",
      `Cannot click visual target because it was not confidently present${prob}.`,
    );
  }
  const expW =
    typeof raw.expectedWidth === "number" &&
    Number.isFinite(raw.expectedWidth) &&
    raw.expectedWidth > 0
      ? Math.round(raw.expectedWidth)
      : undefined;
  const expH =
    typeof raw.expectedHeight === "number" &&
    Number.isFinite(raw.expectedHeight) &&
    raw.expectedHeight > 0
      ? Math.round(raw.expectedHeight)
      : undefined;
  const desc =
    typeof raw.description === "string" && raw.description.trim().length > 0
      ? raw.description.trim()
      : undefined;

  return {
    x: cx,
    y: cy,
    ...(expW !== undefined && expH !== undefined
      ? { expectedWidth: expW, expectedHeight: expH }
      : {}),
    ...(desc ? { description: desc } : {}),
  };
}

function readMinPresence(raw: Record<string, unknown>, opLabel: string): number | undefined {
  if (raw.minPresenceProbability === undefined) return undefined;
  if (
    typeof raw.minPresenceProbability !== "number" ||
    !Number.isFinite(raw.minPresenceProbability)
  ) {
    throw DeviceError.failure(
      "invalid_argument",
      `${opLabel} minPresenceProbability must be a finite number.`,
    );
  }
  return raw.minPresenceProbability;
}

export async function executeFastFindByImage(
  server: TeaServer,
  rawArg1: unknown,
  rawArg2: unknown,
  rawArg3: unknown,
  resolveHandle: (handle: ScreenshotHandleLike) => Promise<ResolvedShotInput>,
  signal?: AbortSignal,
): Promise<{ output: FastFindResult | FastLocateBatchOutput; meta: FastFindExecutionMetadata }> {
  const svc = server.getJevService();

  let shotHandle: ScreenshotHandleLike | null = null;
  let mode: "single" | "batch" = "single";
  const targets: Record<string, FastLocateTargetSpec> = {};

  if (isScreenshotHandleValue(rawArg1)) {
    // Positional shorthand: fastFindByImage(shot, "target", { minPresenceProbability? })
    shotHandle = rawArg1;
    if (typeof rawArg2 !== "string" || !rawArg2.trim()) {
      throw DeviceError.failure(
        "invalid_argument",
        "fastFindByImage(shot, target) requires a non-empty English target description.",
      );
    }
    const extra = rawArg3 === undefined ? {} : isPlainRecord(rawArg3) ? rawArg3 : null;
    if (extra === null) {
      throw DeviceError.failure(
        "invalid_argument",
        "fastFindByImage third argument must be an options object.",
      );
    }
    assertAllowedKeys(extra, ["minPresenceProbability"], "fastFindByImage");
    const minProb = readMinPresence(extra, "fastFindByImage");
    targets.target = {
      target: rawArg2.trim(),
      ...(minProb !== undefined ? { minPresenceProbability: minProb } : {}),
    };
  } else if (isPlainRecord(rawArg1)) {
    // Options-object form: { shot, target } OR { shot, targets: { k: "..." } }
    assertAllowedKeys(
      rawArg1,
      ["shot", "target", "targets", "minPresenceProbability"],
      "fastFindByImage",
    );
    if (!isScreenshotHandleValue(rawArg1.shot)) {
      throw DeviceError.failure(
        "invalid_argument",
        "fastFindByImage requires `shot` to be a ScreenshotHandle returned by tea.screenshot().",
      );
    }
    shotHandle = rawArg1.shot;
    const defaultMinProb = readMinPresence(rawArg1, "fastFindByImage");
    const hasSingle = rawArg1.target !== undefined;
    const hasBatch = rawArg1.targets !== undefined;
    if (hasSingle && hasBatch) {
      throw DeviceError.failure(
        "invalid_argument",
        "fastFindByImage accepts either `target` or `targets`, not both.",
      );
    }
    if (!hasSingle && !hasBatch) {
      throw DeviceError.failure(
        "invalid_argument",
        "fastFindByImage requires either `target` (string) or `targets` (Record<string, string>).",
      );
    }
    if (hasSingle) {
      if (typeof rawArg1.target !== "string" || !rawArg1.target.trim()) {
        throw DeviceError.failure(
          "invalid_argument",
          "fastFindByImage `target` must be a non-empty English description.",
        );
      }
      mode = "single";
      targets.target = {
        target: rawArg1.target.trim(),
        ...(defaultMinProb !== undefined ? { minPresenceProbability: defaultMinProb } : {}),
      };
    } else {
      if (!isPlainRecord(rawArg1.targets)) {
        throw DeviceError.failure(
          "invalid_argument",
          "fastFindByImage `targets` must be an object mapping names to English target descriptions.",
        );
      }
      mode = "batch";
      for (const [key, val] of Object.entries(rawArg1.targets)) {
        if (typeof val === "string") {
          targets[key] = {
            target: val.trim(),
            ...(defaultMinProb !== undefined ? { minPresenceProbability: defaultMinProb } : {}),
          };
        } else if (isPlainRecord(val)) {
          assertAllowedKeys(
            val,
            ["target", "minPresenceProbability"],
            `fastFindByImage.targets.${key}`,
          );
          if (typeof val.target !== "string" || !val.target.trim()) {
            throw DeviceError.failure(
              "invalid_argument",
              `fastFindByImage targets.${key}.target must be a non-empty English description.`,
            );
          }
          const itemMinProb =
            readMinPresence(val, `fastFindByImage.targets.${key}`) ?? defaultMinProb;
          targets[key] = {
            target: val.target.trim(),
            ...(itemMinProb !== undefined ? { minPresenceProbability: itemMinProb } : {}),
          };
        } else {
          throw DeviceError.failure(
            "invalid_argument",
            `fastFindByImage targets.${key} must be a non-empty string description.`,
          );
        }
      }
    }
  } else {
    throw DeviceError.failure(
      "invalid_argument",
      "fastFindByImage expects (shot, target, opts?) or ({ shot, target | targets, minPresenceProbability? }).",
    );
  }

  const resolved = await resolveHandle(shotHandle);

  try {
    const batchOut = await svc.locate(
      {
        shot: {
          ref: "screen",
          bytes: resolved.bytes,
          width: resolved.width,
          height: resolved.height,
        },
        targets,
      },
      signal,
    );
    const targetKeys = Object.keys(targets);
    return {
      output: mode === "single" ? batchOut.target! : batchOut,
      meta: {
        mode,
        targetKeys,
        ...(resolved.runRelPath ? { shotRelPath: resolved.runRelPath } : {}),
      },
    };
  } catch (err) {
    if (err instanceof ToolError) {
      throw err.toDeviceError();
    }
    if (err instanceof DeviceError) {
      throw err;
    }
    throw DeviceError.failure(
      "vision_error",
      err instanceof Error ? err.message : String(err),
    );
  }
}
