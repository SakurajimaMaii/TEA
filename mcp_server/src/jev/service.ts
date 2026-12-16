import { asRecord } from "../device/process.js";
import { DeviceError } from "../device/types.js";
import { type McpJevConfig, resolveJevConfig } from "./config.js";
import {
  type LocateAnswer,
  type LocateQuestion,
  type VisionLocateRunner,
  createVisionRunner,
  prepareVisionImage,
} from "./providers.js";

const DEFAULT_PRESENCE_PROBABILITY = 0.75;
const MAX_TARGETS = 8;

export interface FastLocateShot {
  ref: string;
  bytes: Uint8Array;
  width: number;
  height: number;
}

export interface FastLocateTargetSpec {
  target: string;
  minPresenceProbability?: number;
}

export interface FastLocateServiceRequest {
  shot: FastLocateShot;
  targets: Record<string, FastLocateTargetSpec>;
}

export interface FastPixelBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface FastPixelPoint {
  x: number;
  y: number;
}

export interface FastLocateRefused {
  ok: false;
  kind: "locate";
  refused: true;
  error: string;
}

export interface FastLocateSuccess {
  ok: true;
  kind: "locate";
  present: boolean;
  presenceProbability: number;
  confidence?: number;
  box?: FastPixelBox;
  center?: FastPixelPoint;
  expectedWidth?: number;
  expectedHeight?: number;
  description?: string;
}

export type FastFindResult = FastLocateSuccess | FastLocateRefused;
export type FastLocateBatchOutput = Record<string, FastFindResult>;

interface CompiledLocateTarget {
  userKey: string;
  presentInternalKey: string;
  boxInternalKey: string;
  threshold: number;
  targetDescription: string;
}

function clampPixel(value: number, max: number): number {
  return max <= 0 ? 0 : Math.min(max, Math.max(0, Math.round(value)));
}

function refusedResult(error: string): FastLocateRefused {
  return { ok: false, kind: "locate", refused: true, error };
}

function formatLocateAnswer(
  item: CompiledLocateTarget,
  shot: FastLocateShot,
  answers: Record<string, LocateAnswer>,
): FastFindResult {
  const presentRaw = answers[item.presentInternalKey];
  if (!presentRaw) return refusedResult("Presence check missing from visual localization response.");
  if (presentRaw.type === "refusal") return refusedResult("Visual localization refused by model.");
  if (presentRaw.type !== "noul") {
    return refusedResult(`Unexpected presence answer type "${presentRaw.type}".`);
  }

  const presenceProbability = presentRaw.probability;
  if (presenceProbability < item.threshold) {
    return {
      ok: true,
      kind: "locate",
      present: false,
      presenceProbability,
      expectedWidth: shot.width,
      expectedHeight: shot.height,
      description: item.targetDescription,
    };
  }

  const boxRaw = answers[item.boxInternalKey];
  if (!boxRaw) return refusedResult("Bounding box answer missing from visual localization response.");
  if (boxRaw.type === "refusal") return refusedResult("Bounding box localization refused by model.");
  if (boxRaw.type !== "box") {
    return refusedResult(`Unexpected box answer type "${boxRaw.type}".`);
  }

  const left = clampPixel(boxRaw.edges.left * shot.width, shot.width);
  const right = clampPixel(boxRaw.edges.right * shot.width, shot.width);
  const top = clampPixel(boxRaw.edges.top * shot.height, shot.height);
  const bottom = clampPixel(boxRaw.edges.bottom * shot.height, shot.height);

  return {
    ok: true,
    kind: "locate",
    present: true,
    presenceProbability,
    ...(boxRaw.confidence !== undefined ? { confidence: boxRaw.confidence } : {}),
    box: { left, top, right, bottom },
    center: { x: clampPixel((left + right) / 2, shot.width), y: clampPixel((top + bottom) / 2, shot.height) },
    expectedWidth: shot.width,
    expectedHeight: shot.height,
    description: item.targetDescription,
  };
}

export class JevService {
  readonly config: McpJevConfig;
  private readonly runner: VisionLocateRunner;

  constructor(config: McpJevConfig, runner?: VisionLocateRunner) {
    this.config = config;
    this.runner = runner ?? createVisionRunner(config);
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): JevService {
    return new JevService(resolveJevConfig(env));
  }

  async locate(
    request: FastLocateServiceRequest,
    signal?: AbortSignal,
  ): Promise<FastLocateBatchOutput> {
    if (!asRecord(request)) {
      throw DeviceError.failure("invalid_argument", "fastFindByImage requires a valid request object.");
    }
    const { shot, targets } = request;
    if (
      !shot ||
      typeof shot.ref !== "string" ||
      !shot.ref.trim() ||
      !(shot.bytes instanceof Uint8Array) ||
      shot.bytes.byteLength === 0
    ) {
      throw DeviceError.failure(
        "invalid_argument",
        "fastFindByImage requires a valid ScreenshotHandle from tea.screenshot().",
      );
    }
    if (!Number.isFinite(shot.width) || shot.width <= 0 || !Number.isFinite(shot.height) || shot.height <= 0) {
      throw DeviceError.failure(
        "invalid_argument",
        "fastFindByImage requires positive pixel dimensions on the screenshot.",
      );
    }
    if (!asRecord(targets)) {
      throw DeviceError.failure(
        "invalid_argument",
        "fastFindByImage requires a non-empty `target` or `targets` specification.",
      );
    }

    const entries = Object.entries(targets);
    if (entries.length === 0) {
      throw DeviceError.failure("invalid_argument", "fastFindByImage requires at least 1 target description.");
    }
    if (entries.length > MAX_TARGETS) {
      throw DeviceError.failure(
        "invalid_argument",
        `fastFindByImage accepts at most ${MAX_TARGETS} targets per call (received ${entries.length}).`,
      );
    }

    const cleanRef = shot.ref.trim();
    const questions: Record<string, LocateQuestion> = {};
    const compiled: CompiledLocateTarget[] = [];
    for (let i = 0; i < entries.length; i += 1) {
      const [userKey, spec] = entries[i]!;
      if (!userKey.trim()) {
        throw DeviceError.failure("invalid_argument", "fastFindByImage target keys must be non-empty.");
      }
      const rawTarget = typeof spec.target === "string" ? spec.target.trim() : "";
      if (!rawTarget) {
        throw DeviceError.failure(
          "invalid_argument",
          `target "${userKey}" must be a non-empty English description.`,
        );
      }
      let threshold = DEFAULT_PRESENCE_PROBABILITY;
      if (spec.minPresenceProbability !== undefined) {
        const p = spec.minPresenceProbability;
        if (typeof p !== "number" || !Number.isFinite(p) || p < 0.01 || p > 1.0) {
          throw DeviceError.failure(
            "invalid_argument",
            `${userKey}.minPresenceProbability must be a number in 0.01..=1.0.`,
          );
        }
        threshold = p;
      }
      const presentInternalKey = `t_${i}_present`;
      const boxInternalKey = `t_${i}_box`;
      questions[presentInternalKey] = {
        type: "noul",
        instructions: `Is the UI target "${rawTarget}" clearly visible in ${cleanRef}?`,
      };
      questions[boxInternalKey] = {
        type: "box",
        instructions: `Locate the bounding box of "${rawTarget}" in ${cleanRef}.`,
      };
      compiled.push({
        userKey,
        presentInternalKey,
        boxInternalKey,
        threshold,
        targetDescription: rawTarget,
      });
    }

    const image = await prepareVisionImage(shot.bytes);
    const answers = await this.runner({
      imageRef: cleanRef,
      image,
      questions,
      ...(signal ? { signal } : {}),
    });

    const output: FastLocateBatchOutput = {};
    for (const item of compiled) {
      output[item.userKey] = formatLocateAnswer(item, shot, answers);
    }
    return output;
  }
}
