import { asRecord } from "./device/process.js";
import { DeviceError } from "./device/types.js";
import type {
  FastFindResult,
  FastLocateBatchOutput,
  FastLocateTargetSpec,
} from "./jev/service.js";
import { assertAllowedKeys } from "./params.js";
import type { TeaServer } from "./server.js";

export interface ScreenshotHandleLike {
  __teaImageId: string;
  __teaRelPath?: string;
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

export function isScreenshotHandleValue(value: unknown): value is ScreenshotHandleLike {
  const rec = asRecord(value);
  return Boolean(rec && typeof rec.__teaImageId === "string" && rec.__teaImageId.trim().length > 0);
}

export function extractLocateClickTarget(raw: Record<string, unknown>): LocateClickTarget | null {
  if (raw.kind !== "locate") return null;
  if (raw.ok === false || raw.refused === true) {
    throw DeviceError.failure(
      "vision_target_not_found",
      "Cannot click visual target because localization was refused.",
    );
  }
  const center = asRecord(raw.center);
  const cx = center && typeof center.x === "number" && Number.isFinite(center.x) ? center.x : undefined;
  const cy = center && typeof center.y === "number" && Number.isFinite(center.y) ? center.y : undefined;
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
    typeof raw.expectedWidth === "number" && Number.isFinite(raw.expectedWidth) && raw.expectedWidth > 0
      ? Math.round(raw.expectedWidth)
      : undefined;
  const expH =
    typeof raw.expectedHeight === "number" && Number.isFinite(raw.expectedHeight) && raw.expectedHeight > 0
      ? Math.round(raw.expectedHeight)
      : undefined;
  const desc = typeof raw.description === "string" && raw.description.trim() ? raw.description.trim() : undefined;

  return {
    x: cx,
    y: cy,
    ...(expW !== undefined && expH !== undefined ? { expectedWidth: expW, expectedHeight: expH } : {}),
    ...(desc ? { description: desc } : {}),
  };
}

function readMinPresence(raw: Record<string, unknown>, opLabel: string): number | undefined {
  if (raw.minPresenceProbability === undefined) return undefined;
  if (typeof raw.minPresenceProbability !== "number" || !Number.isFinite(raw.minPresenceProbability)) {
    throw DeviceError.failure("invalid_argument", `${opLabel} minPresenceProbability must be a finite number.`);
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

  let shotHandle: ScreenshotHandleLike;
  let mode: "single" | "batch" = "single";
  const targets: Record<string, FastLocateTargetSpec> = {};

  if (isScreenshotHandleValue(rawArg1)) {
    shotHandle = rawArg1;
    if (asRecord(rawArg2)) {
      throw DeviceError.failure(
        "invalid_argument",
        'fastFindByImage positional form expects a string target as the second argument: use fastFindByImage(shot, "target") or the object form fastFindByImage({ shot, targets: { ... } }).',
      );
    }
    if (typeof rawArg2 !== "string" || !rawArg2.trim()) {
      throw DeviceError.failure(
        "invalid_argument",
        "fastFindByImage(shot, target) requires a non-empty target description string.",
      );
    }
    const extra = rawArg3 === undefined ? {} : asRecord(rawArg3);
    if (!extra) {
      throw DeviceError.failure("invalid_argument", "fastFindByImage third argument must be an options object.");
    }
    assertAllowedKeys(extra, ["minPresenceProbability"], "fastFindByImage");
    const minProb = readMinPresence(extra, "fastFindByImage");
    targets.target = {
      target: rawArg2.trim(),
      ...(minProb !== undefined ? { minPresenceProbability: minProb } : {}),
    };
  } else {
    const obj = asRecord(rawArg1);
    if (!obj) {
      throw DeviceError.failure(
        "invalid_argument",
        "fastFindByImage expects (shot, target, opts?) or ({ shot, target | targets, minPresenceProbability? }).",
      );
    }
    assertAllowedKeys(obj, ["shot", "target", "targets", "minPresenceProbability"], "fastFindByImage");
    if (!isScreenshotHandleValue(obj.shot)) {
      throw DeviceError.failure(
        "invalid_argument",
        "fastFindByImage requires `shot` to be a ScreenshotHandle returned by tea.screenshot().",
      );
    }
    shotHandle = obj.shot;
    const defaultMinProb = readMinPresence(obj, "fastFindByImage");
    const hasSingle = obj.target !== undefined;
    const hasBatch = obj.targets !== undefined;
    if (hasSingle === hasBatch) {
      throw DeviceError.failure(
        "invalid_argument",
        hasSingle
          ? "fastFindByImage accepts either `target` or `targets`, not both."
          : "fastFindByImage requires either `target` (string) or `targets` (Record<string, string>).",
      );
    }
    if (hasSingle) {
      if (typeof obj.target !== "string" || !obj.target.trim()) {
        throw DeviceError.failure(
          "invalid_argument",
          "fastFindByImage `target` must be a non-empty English description.",
        );
      }
      targets.target = {
        target: obj.target.trim(),
        ...(defaultMinProb !== undefined ? { minPresenceProbability: defaultMinProb } : {}),
      };
    } else {
      const targetMap = asRecord(obj.targets);
      if (!targetMap) {
        throw DeviceError.failure(
          "invalid_argument",
          "fastFindByImage `targets` must be an object mapping names to English target descriptions.",
        );
      }
      mode = "batch";
      for (const [key, val] of Object.entries(targetMap)) {
        if (typeof val === "string") {
          targets[key] = {
            target: val.trim(),
            ...(defaultMinProb !== undefined ? { minPresenceProbability: defaultMinProb } : {}),
          };
          continue;
        }
        const entryObj = asRecord(val);
        if (!entryObj) {
          throw DeviceError.failure(
            "invalid_argument",
            `fastFindByImage targets.${key} must be a non-empty string description.`,
          );
        }
        assertAllowedKeys(entryObj, ["target", "minPresenceProbability"], `fastFindByImage.targets.${key}`);
        if (typeof entryObj.target !== "string" || !entryObj.target.trim()) {
          throw DeviceError.failure(
            "invalid_argument",
            `fastFindByImage targets.${key}.target must be a non-empty English description.`,
          );
        }
        const itemMinProb = readMinPresence(entryObj, `fastFindByImage.targets.${key}`) ?? defaultMinProb;
        targets[key] = {
          target: entryObj.target.trim(),
          ...(itemMinProb !== undefined ? { minPresenceProbability: itemMinProb } : {}),
        };
      }
    }
  }

  const resolved = await resolveHandle(shotHandle);
  const batchOut = await svc.locate(
    {
      shot: { ref: "screen", bytes: resolved.bytes, width: resolved.width, height: resolved.height },
      targets,
    },
    signal,
  );
  return {
    output: mode === "single" ? batchOut.target! : batchOut,
    meta: {
      mode,
      targetKeys: Object.keys(targets),
      ...(resolved.runRelPath ? { shotRelPath: resolved.runRelPath } : {}),
    },
  };
}
