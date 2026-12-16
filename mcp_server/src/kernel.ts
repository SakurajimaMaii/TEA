import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { types as utilTypes } from "node:util";
import { z } from "zod/v4";
import { abortableSleep, combineAbortSignals, raceWithAbort, runWithAbortSignal } from "./abort.js";
import {
  DeviceError,
  FindElementsCaptureResult,
  HOLD_MS,
  ProviderRuntimeInfo,
  currentForegroundField,
  foregroundField,
  isIosPlatform,
} from "./device/types.js";
import { errorDetail } from "./failure.js";
import { handleMapInspect, handleMapOverview, handleMapRoute } from "./map/index.js";
import {
  MapInspectOptionsSchema,
  MapOverviewOptionsSchema,
  MapRouteOptionsSchema,
} from "./map/params.js";
import {
  CloseAppParamsSchema,
  ListAppsOptionsSchema,
  MATCH_MODES,
  MatchCriteria,
  MatchMode,
  OpenUrlParamsSchema,
  PressKey,
  PressKeyParamsSchema,
  SELECTOR_KEYS,
  SetClipboardParamsSchema,
  SwipeDirection,
  SwipeDirectionSchema,
  UiTreeOptionsSchema,
  assertAllowedKeys,
  describeCriteria,
  extractSelector,
  isCriteriaEmpty,
  translatePattern,
  validateOpenUrl,
  wireCriteria,
} from "./params.js";
import { filterAppsByQuery } from "./reply.js";
import { RunTraceEntry, RunTraceEntryType } from "./run-dir.js";
import { TeaServer } from "./server.js";
import { Session } from "./session.js";
import { CompactBounds, parseCompactTreeDimensions } from "./text.js";
import {
  TimelineCallOp,
  TimelineEvent,
  formatDurationSec,
  mergeAndDedupe,
} from "./timeline.js";
import { parseCompactTree } from "./tree-parser.js";
import {
  executeFastFindByImage,
  extractLocateClickTarget,
  ResolvedShotInput,
  ScreenshotHandleLike,
} from "./vision.js";

export interface ScreenshotHandle extends ScreenshotHandleLike {
  width: number;
  height: number;
  format: string;
}

export interface InFlightCallRecord {
  orderSeq: number;
  method: string;
  hostEpochMs: number;
  args: readonly unknown[];
  traceCtx: TraceCallContext;
  boundSession: Session | null;
}

export type RunCallRecord =
  | {
      kind: "action";
      hostEpochMs: number;
      orderSeq: number;
      label: string;
      ok: boolean;
      errorCode?: string;
      warning?: string;
      durationMs: number;
    }
  | {
      kind: "call";
      hostEpochMs: number;
      orderSeq: number;
      op: TimelineCallOp;
      detail: string;
      durationMs?: number;
    };

export class KernelRunScope {
  readonly crashes: string[] = [];
  readonly anrs: string[] = [];
  readonly watchdogs: string[] = [];
  userInteractionCount = 0;
  uiTreeThrottleCount = 0;
  uiTreeThrottleTotalMs = 0;
  uiTreeThrottleMinIntervalMs = 0;
  readonly runStartHostMs: number;
  readonly runCodeId: number | null;
  readonly session: Session | null;
  readonly externalCancelSignal: AbortSignal | undefined;
  readonly signal: AbortSignal;
  private readonly abortController = new AbortController();
  startCursor: number;
  touchedDevice = false;
  aborted = false;
  ended = false;
  readonly calls: RunCallRecord[] = [];
  readonly inFlightCalls = new Map<number, InFlightCallRecord>();
  deviceEvents: TimelineEvent[] = [];
  private nextOrderSeq = 1;

  constructor(opts?: {
    runStartHostMs?: number;
    startCursor?: number;
    runCodeId?: number | null;
    session?: Session | null;
    externalSignal?: AbortSignal;
  }) {
    this.runStartHostMs = opts?.runStartHostMs ?? Date.now();
    this.startCursor = opts?.startCursor ?? 0;
    this.runCodeId = opts?.runCodeId ?? null;
    this.session = opts?.session ?? null;
    this.externalCancelSignal = combineAbortSignals(
      this.session?.closeSignal,
      opts?.externalSignal,
    );
    this.signal =
      combineAbortSignals(this.abortController.signal, this.externalCancelSignal) ??
      this.abortController.signal;
  }

  allocateOrderSeq(): number {
    const seq = this.nextOrderSeq;
    this.nextOrderSeq += 1;
    return seq;
  }

  abort(reason?: unknown): void {
    this.aborted = true;
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(reason ?? new Error("Run cancelled"));
    }
  }

  recordUiTreeThrottle(delayedMs: number, minIntervalMs: number): void {
    this.uiTreeThrottleCount += 1;
    this.uiTreeThrottleTotalMs += delayedMs;
    this.uiTreeThrottleMinIntervalMs = minIntervalMs;
  }

  collectCriticalFrom(events: readonly TimelineEvent[]): void {
    for (const ev of events) {
      if (ev.kind === "crash") {
        if (!this.crashes.includes(ev.detail)) this.crashes.push(ev.detail);
      } else if (ev.kind === "anr") {
        if (!this.anrs.includes(ev.detail)) this.anrs.push(ev.detail);
      } else if (ev.kind === "watchdog") {
        if (!this.watchdogs.includes(ev.detail)) this.watchdogs.push(ev.detail);
      } else if (ev.kind === "user_interaction") {
        this.userInteractionCount += 1;
      }
    }
  }
}

export const TEA_METHOD_NAMES: readonly string[] = [
  "getCapabilities",
  "listApps",
  "openApp",
  "closeApp",
  "openUrl",
  "uiTree",
  "findElements",
  "screenshot",
  "click",
  "typeText",
  "setClipboard",
  "swipe",
  "pressKey",
  "fastFindByImage",
  "waitTransient",
  "map.overview",
  "map.inspect",
  "map.route",
];

const TIMELINE_EXCLUDED_METHODS = new Set([
  "getCapabilities",
  "listApps",
  "map.overview",
  "map.inspect",
  "map.route",
]);

const ACTION_METHODS = new Set([
  "openApp",
  "closeApp",
  "openUrl",
  "click",
  "typeText",
  "setClipboard",
  "swipe",
  "pressKey",
]);

export const DEFAULT_UI_TREE_MIN_INTERVAL_MS = 500;

export function formatDelaySec(delayMs: number): string {
  const tenths = Math.max(1, Math.round(delayMs / 100));
  return `${(tenths / 10).toFixed(1)}s`;
}

export function formatUiTreeThrottleDelay(delayMs: number): string {
  return `delayed ${formatDelaySec(delayMs)} by uiTree throttle`;
}

const RAW_SELECTOR_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["matchText", "text"],
  ["matchLabel", "label"],
  ["matchType", "type"],
  ["matchId", "id"],
  ["anchorText", "anchor"],
];

function describeRawSelectorFallback(rec: Record<string, unknown>): string {
  try {
    const desc = describeCriteria(extractSelector(rec));
    if (desc) return desc;
  } catch {
    // Fall back to direct formatting when one selector field has an invalid type.
  }
  const parts: string[] = [];
  for (const [key, label] of RAW_SELECTOR_LABELS) {
    const val = rec[key];
    if (val !== undefined) {
      parts.push(`${label}=${typeof val === "string" ? JSON.stringify(val) : String(val)}`);
    }
  }
  if (rec.matchIndex !== undefined) parts.push(`index=${String(rec.matchIndex)}`);
  if (rec.matchMode !== undefined && rec.matchMode !== "contains") {
    parts.push(`mode=${String(rec.matchMode)}`);
  }
  return parts.join(", ");
}

function buildFallbackActionLabel(method: string, args: readonly unknown[]): string {
  const first = args[0];
  if (method === "click") {
    const second = args[1];
    const isLongPress =
      (first && typeof first === "object" && !Array.isArray(first) && (first as Record<string, unknown>).longPress === true) ||
      (second && typeof second === "object" && !Array.isArray(second) && (second as Record<string, unknown>).longPress === true);
    const actionName = isLongPress ? "longPress" : "click";
    if (Array.isArray(first) && first.length === 2) {
      return `${actionName}(${String(first[0])}, ${String(first[1])})`;
    }
    if (first && typeof first === "object") {
      const rec = first as Record<string, unknown>;
      const hasRef = rec.ref !== undefined;
      const hasCoords = rec.x !== undefined || rec.y !== undefined;
      const selectorDesc = describeRawSelectorFallback(rec);
      if (hasCoords && !hasRef && !selectorDesc) {
        return `${actionName}(${String(rec.x)}, ${String(rec.y)})`;
      }
      const parts: string[] = [];
      if (hasRef) {
        parts.push(`ref=${typeof rec.ref === "string" ? JSON.stringify(rec.ref) : String(rec.ref)}`);
      }
      if (hasCoords) {
        if (rec.x !== undefined) parts.push(`x=${String(rec.x)}`);
        if (rec.y !== undefined) parts.push(`y=${String(rec.y)}`);
      }
      if (selectorDesc) parts.push(selectorDesc);
      if (parts.length > 0) return `${actionName}(${parts.join(", ")})`;
    }
    return `${actionName}()`;
  }
  if (typeof first === "string") return `${method}(${first})`;
  if (Array.isArray(first) && first.length === 2) {
    return `${method}(${String(first[0])},${String(first[1])})`;
  }
  if (first && typeof first === "object") {
    const rec = first as Record<string, unknown>;
    const selectorDesc = describeRawSelectorFallback(rec);
    if (selectorDesc) return `${method}(${selectorDesc})`;
    if (typeof rec.ref === "string") return `${method}(ref=${JSON.stringify(rec.ref)})`;
    if (typeof rec.direction === "string") {
      if (rec.within && typeof rec.within === "object" && !Array.isArray(rec.within)) {
        const w = rec.within as Record<string, unknown>;
        if (w.ref !== undefined) {
          const refPart = typeof w.ref === "string" ? JSON.stringify(w.ref) : String(w.ref);
          return `${method}(${rec.direction}, within=ref=${refPart})`;
        }
      }
      return `${method}(${rec.direction})`;
    }
    if (typeof rec.appId === "string") return `${method}(${rec.appId})`;
    if (typeof rec.url === "string") return `${method}(${JSON.stringify(rec.url)})`;
    if (typeof rec.text === "string") return `${method}(${JSON.stringify(rec.text)})`;
    if (typeof rec.key === "string") return `${method}(${rec.key})`;
  }
  return `${method}()`;
}

function summarizeSingleLocateResult(res: unknown, compactCoords = false): string {
  if (!res || typeof res !== "object") return "absent";
  const r = res as Record<string, unknown>;
  if (r.ok === false || r.refused === true) return "refused";
  if (r.present === true) {
    const c = r.center as { x?: number; y?: number } | undefined;
    if (c && typeof c.x === "number" && typeof c.y === "number") {
      return compactCoords ? `(${c.x},${c.y})` : `present (${c.x},${c.y})`;
    }
    return "present";
  }
  return "absent";
}

function summarizeFastFindForTimeline(output: unknown, mode: string): string {
  if (mode === "batch" && output && typeof output === "object" && !Array.isArray(output)) {
    return Object.entries(output as Record<string, unknown>)
      .map(([k, v]) => `${k}=${summarizeSingleLocateResult(v, true)}`)
      .join(", ");
  }
  return summarizeSingleLocateResult(output);
}

function adaptiveSwipeDurationMs(pixelDistance: number): number {
  if (pixelDistance <= 300) return 350;
  if (pixelDistance <= 600) return 550;
  if (pixelDistance <= 1000) return 800;
  return 900;
}

function clampCoord(value: number, min: number, max: number): number {
  return min <= max ? Math.min(max, Math.max(min, Math.round(value))) : Math.round(value);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

const ELEMENT_REF_PATTERN = /^@e[1-9]\d*$/;
const REF_CLICK_OPT_KEYS = ["ref", "longPress", "timeoutMs"] as const;
const COORD_OPT_KEYS = [
  "unit",
  "description",
  "longPress",
  "durationMs",
  "expectedWidth",
  "expectedHeight",
] as const;
const SWIPE_DIRECTION_KEYS = [
  "direction",
  "within",
  "distance",
  "durationMs",
  "includeSystemUi",
] as const;
const SWIPE_DRAG_KEYS = ["from", "to", "unit", "durationMs"] as const;
const ALL_SWIPE_KEYS = [
  ...SWIPE_DIRECTION_KEYS,
  "from",
  "to",
  "unit",
] as const;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return abortableSleep(ms, signal, () =>
    DeviceError.failure("timeout", "Operation cancelled because the run or session ended."),
  );
}

function throwIfCancelled(signal: AbortSignal | undefined, session: Session): void {
  if (signal?.aborted || session.closed) {
    throw DeviceError.failure("timeout", "Operation cancelled because the run or session ended.");
  }
}

function mimeForFormat(format: string): string {
  const f = format.toLowerCase();
  if (f === "jpeg" || f === "jpg") return "image/jpeg";
  if (f === "webp") return "image/webp";
  return "image/png";
}

function countTopLevelMatches(matchesTree: string): number {
  return parseCompactTree(matchesTree).roots.filter((n) => n.depth === 0).length;
}

function resolveWithinMatchBounds(
  matchesTree: string,
): { bounds: CompactBounds; totalMatches: number; pickedIndex: number } | null {
  const topLevel = parseCompactTree(matchesTree).roots.filter((n) => n.depth === 0);
  const pickedIndex = topLevel.findIndex((n) => n.visible && n.bounds !== null);
  if (pickedIndex < 0) return null;
  const picked = topLevel[pickedIndex]!;
  if (!picked.bounds) return null;
  return {
    bounds: {
      left: picked.bounds.left,
      top: picked.bounds.top,
      right: picked.bounds.right,
      bottom: picked.bounds.bottom,
    },
    totalMatches: topLevel.length,
    pickedIndex,
  };
}

const TRACE_SKIP_KEYS = new Set(["tree", "matches", "bytes"]);

interface TraceCallContext {
  args?: unknown;
  page?: string | null;
  shot?: string;
  tree?: string;
  delayedMs?: number;
  result?: unknown;
  actionLabel?: string;
  actionWarning?: string;
  callSummary?: string;
}

export function sanitizeTraceValue(val: unknown, seen = new WeakSet<object>()): unknown {
  if (val === null || val === undefined) return val;
  if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
    return val;
  }
  if (typeof val === "bigint") return String(val);
  if (Buffer.isBuffer(val) || ArrayBuffer.isView(val) || utilTypes.isAnyArrayBuffer(val)) {
    return "[Binary]";
  }
  if (val instanceof Date || utilTypes.isDate(val)) {
    const ms = val.getTime();
    return Number.isFinite(ms) ? val.toISOString() : String(val);
  }
  if (val instanceof RegExp || utilTypes.isRegExp(val)) {
    return String(val);
  }
  if (Array.isArray(val)) {
    if (seen.has(val)) return "[Circular]";
    seen.add(val);
    const out = val.map((item) => sanitizeTraceValue(item, seen));
    seen.delete(val);
    return out;
  }
  if (val instanceof Error || utilTypes.isNativeError(val)) {
    if (seen.has(val)) return "[Circular]";
    seen.add(val);
    const out: Record<string, unknown> = {
      name: val.name,
      message: val.message,
    };
    const errWithCause = val as Error & { cause?: unknown };
    if (errWithCause.cause !== undefined) {
      out.cause = sanitizeTraceValue(errWithCause.cause, seen);
    }
    for (const [k, v] of Object.entries(val as unknown as Record<string, unknown>)) {
      if (v === undefined || TRACE_SKIP_KEYS.has(k)) continue;
      out[k] = sanitizeTraceValue(v, seen);
    }
    seen.delete(val);
    return out;
  }
  if (val instanceof Map || utilTypes.isMap(val)) {
    if (seen.has(val)) return "[Circular]";
    seen.add(val);
    const out = Array.from(val.entries(), ([k, v]) => [
      sanitizeTraceValue(k, seen),
      sanitizeTraceValue(v, seen),
    ]);
    seen.delete(val);
    return out;
  }
  if (val instanceof Set || utilTypes.isSet(val)) {
    if (seen.has(val)) return "[Circular]";
    seen.add(val);
    const out = Array.from(val.values(), (v) => sanitizeTraceValue(v, seen));
    seen.delete(val);
    return out;
  }
  if (typeof val === "object") {
    if (seen.has(val)) return "[Circular]";
    seen.add(val);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v === undefined || TRACE_SKIP_KEYS.has(k)) continue;
      out[k] = sanitizeTraceValue(v, seen);
    }
    seen.delete(val);
    return out;
  }
  return String(val);
}

function traceTypeForMethod(method: string): RunTraceEntryType {
  switch (method) {
    case "getCapabilities":
    case "listApps":
    case "isAccessibilityReady":
    case "uiTree":
    case "findElements":
    case "screenshot":
    case "waitTransient":
      return "observe";
    case "fastFindByImage":
      return "vision";
    case "map.overview":
    case "map.inspect":
    case "map.route":
      return "map";
    default:
      return "action";
  }
}

function extractLeadingBracketCode(msg: string): string | undefined {
  if (!msg.startsWith("[")) return undefined;
  const close = msg.indexOf("]");
  return close > 1 ? msg.slice(1, close) : undefined;
}

function summarizeMapResult(
  op: "map.overview" | "map.inspect" | "map.route",
  sc: Record<string, unknown>,
): Record<string, unknown> {
  const reportLen = typeof sc.report === "string" ? sc.report.length : 0;
  if (op === "map.overview") {
    return {
      ...(sc.initialized !== undefined ? { initialized: sc.initialized } : {}),
      ...(sc.multiple !== undefined ? { multiple: sc.multiple } : {}),
      ...(Array.isArray(sc.projects) ? { project_count: sc.projects.length } : {}),
      ...(sc.project !== undefined ? { project: sc.project } : {}),
      ...(sc.page_count !== undefined ? { page_count: sc.page_count } : {}),
      ...(sc.feature_count !== undefined ? { feature_count: sc.feature_count } : {}),
      ...(sc.domain_count !== undefined ? { domain_count: sc.domain_count } : {}),
      ...(sc.audit_errors !== undefined ? { audit_errors: sc.audit_errors } : {}),
      ...(sc.audit_warnings !== undefined ? { audit_warnings: sc.audit_warnings } : {}),
    };
  }
  if (op === "map.inspect") {
    return {
      ...(sc.project !== undefined ? { project: sc.project } : {}),
      report_chars: reportLen,
    };
  }
  const routes = Array.isArray(sc.routes) ? (sc.routes as Array<Record<string, unknown>>) : [];
  const first = routes[0];
  return {
    ...(sc.project !== undefined ? { project: sc.project } : {}),
    ...(sc.found !== undefined ? { found: sc.found } : {}),
    ...(sc.already_at !== undefined ? { already_at: sc.already_at } : {}),
    ...(first && first.hops !== undefined ? { hops: first.hops } : {}),
    ...(first && Array.isArray(first.nodes) ? { nodes: first.nodes } : {}),
  };
}

export class TeaKernel {
  private readonly server: TeaServer;
  private activeScope: KernelRunScope | null = null;
  uiTreeMinIntervalMs: number;

  constructor(server: TeaServer, opts?: { uiTreeMinIntervalMs?: number }) {
    this.server = server;
    this.uiTreeMinIntervalMs = opts?.uiTreeMinIntervalMs ?? DEFAULT_UI_TREE_MIN_INTERVAL_MS;
  }

  beginRun(runCodeId: number | null = null, externalSignal?: AbortSignal): KernelRunScope {
    const active = this.server.sessions.getActive();
    const boundSession = active && !active.closed ? active : null;
    const resolvedRunCodeId = boundSession ? runCodeId : null;
    const scope = new KernelRunScope({
      runStartHostMs: Date.now(),
      startCursor: boundSession ? boundSession.timeline.latestSeq() : 0,
      runCodeId: resolvedRunCodeId,
      session: boundSession,
      externalSignal,
    });
    if (boundSession) {
      boundSession.activeRunCodeId = resolvedRunCodeId;
    }
    this.activeScope = scope;
    return scope;
  }

  private kernelError(devErr: DeviceError, opName: string, selectorNote?: string): Error {
    const err = new Error(
      errorDetail(devErr, opName, selectorNote, {
        visionConfigured: this.server.hasJevService(),
      }),
    ) as Error & { code?: string };
    err.code = devErr.code ?? devErr.kind;
    return err;
  }

  private invalidArg(opName: string, message: string): Error {
    return this.kernelError(DeviceError.failure("invalid_argument", message), opName);
  }

  private asObject(val: unknown, opName: string, label = opName): Record<string, unknown> {
    if (val === undefined || val === null) return {};
    if (typeof val !== "object" || Array.isArray(val)) {
      throw this.invalidArg(opName, `${label} expected an options object.`);
    }
    return val as Record<string, unknown>;
  }

  private validateAllowedKeys(
    obj: Record<string, unknown>,
    allowed: readonly string[],
    opName: string,
    label = opName,
  ): void {
    try {
      assertAllowedKeys(obj, allowed, label);
    } catch (err) {
      const devErr =
        err instanceof DeviceError
          ? err
          : DeviceError.failure("invalid_argument", err instanceof Error ? err.message : String(err));
      throw this.kernelError(devErr, opName);
    }
  }

  private parseWithSchema<T extends z.ZodType>(schema: T, value: unknown, opName: string): z.infer<T> {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
        .join("; ");
      throw this.invalidArg(opName, issues);
    }
    return parsed.data;
  }

  private parseObjectWithSchema<T extends z.ZodObject<z.ZodRawShape>>(
    schema: T,
    rawVal: unknown,
    opName: string,
  ): z.infer<T> {
    const obj = this.asObject(rawVal, opName);
    this.validateAllowedKeys(obj, Object.keys(schema.shape), opName);
    return this.parseWithSchema(schema, obj, opName);
  }

  private readOptionalBoolean(
    obj: Record<string, unknown>,
    key: string,
    opName: string,
  ): boolean | undefined {
    const val = obj[key];
    if (val === undefined) return undefined;
    if (typeof val !== "boolean") {
      throw this.invalidArg(opName, `${opName} \`${key}\` must be a boolean.`);
    }
    return val;
  }

  private readOptionalString(
    obj: Record<string, unknown>,
    key: string,
    opName: string,
  ): string | undefined {
    const val = obj[key];
    if (val === undefined) return undefined;
    if (typeof val !== "string") {
      throw this.invalidArg(opName, `${opName} \`${key}\` must be a string.`);
    }
    return val;
  }

  private readOptionalNumber(
    obj: Record<string, unknown>,
    key: string,
    opName: string,
  ): number | undefined {
    const val = obj[key];
    if (val === undefined) return undefined;
    if (!isFiniteNumber(val)) {
      throw this.invalidArg(opName, `${opName} \`${key}\` must be a finite number.`);
    }
    return val;
  }

  private parseCoordUnit(
    obj: Record<string, unknown>,
    opName: string,
    invalidMsg: string,
  ): "px" | "percent" | undefined {
    const rawUnit = this.readOptionalString(obj, "unit", opName);
    if (rawUnit === undefined) return undefined;
    const normalized = rawUnit.trim().toLowerCase();
    if (normalized !== "px" && normalized !== "percent") {
      throw this.invalidArg(opName, invalidMsg);
    }
    return normalized;
  }

  private assertCoordRange(
    values: readonly number[],
    unit: "px" | "percent" | undefined,
    opName: string,
    percentMsg: string,
    pixelMsg: string,
  ): void {
    if (unit === "percent") {
      if (values.some((v) => v < 0 || v > 100)) {
        throw this.invalidArg(opName, percentMsg);
      }
    } else if (values.some((v) => v < 0)) {
      throw this.invalidArg(opName, pixelMsg);
    }
  }

  private parseElementRef(
    session: Session,
    rawRef: unknown,
    opName: string,
    invalidMsg: string,
  ): string {
    if (!session.provider.capabilities().supportsElementRef) {
      throw this.invalidArg(opName, "ref targeting is only supported on iOS platforms.");
    }
    if (typeof rawRef !== "string" || !ELEMENT_REF_PATTERN.test(rawRef)) {
      throw this.invalidArg(opName, invalidMsg);
    }
    return rawRef;
  }

  private parseAndWireSelector(
    obj: Record<string, unknown>,
    opName: string,
    emptyMessage: string,
    includeSelectorNoteOnWireError = false,
  ): { criteria: MatchCriteria; wired: Record<string, unknown>; desc: string } {
    let criteria: MatchCriteria;
    try {
      criteria = extractSelector(obj);
    } catch (err) {
      const devErr =
        err instanceof DeviceError
          ? err
          : new DeviceError("command", "invalid_selector", err instanceof Error ? err.message : String(err));
      throw this.kernelError(devErr, opName);
    }
    if (isCriteriaEmpty(criteria)) {
      throw this.kernelError(new DeviceError("command", "invalid_selector", emptyMessage), opName);
    }
    const desc = describeCriteria(criteria);
    try {
      return { criteria, wired: wireCriteria(criteria), desc };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw this.kernelError(
        new DeviceError("command", "invalid_selector", msg),
        opName,
        includeSelectorNoteOnWireError ? desc : undefined,
      );
    }
  }

  private readStrictClickTimeoutMs(obj: Record<string, unknown>): {
    explicit: boolean;
    timeoutMs: number;
  } {
    const rawTimeout = this.readOptionalNumber(obj, "timeoutMs", "click");
    if (rawTimeout === undefined) {
      return { explicit: false, timeoutMs: 0 };
    }
    if (!Number.isInteger(rawTimeout) || rawTimeout < 0 || rawTimeout > 500) {
      throw this.invalidArg("click", "click timeoutMs must be an integer between 0 and 500.");
    }
    return { explicit: true, timeoutMs: rawTimeout };
  }

  private async wrapDeviceCall<T>(
    opName: string,
    fn: () => Promise<T>,
    opts?: {
      selectorNote?: string;
      defaultError?: (msg: string) => DeviceError;
      onError?: (devErr: DeviceError) => void;
    },
  ): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const devErr =
        err instanceof DeviceError
          ? err
          : (opts?.defaultError ?? DeviceError.command)(
              err instanceof Error ? err.message : String(err),
            );
      opts?.onError?.(devErr);
      throw this.kernelError(devErr, opName, opts?.selectorNote);
    }
  }

  private async queryElements(
    session: Session,
    body: {
      selector: Record<string, unknown>;
      include_system_ui: boolean;
      limit: number;
      visible_only?: boolean;
    },
  ): Promise<FindElementsCaptureResult> {
    if (session.provider.findElements) {
      return session.provider.findElements(session.connection, body);
    }
    return {
      matches: await session.provider.perform(session.connection, "find_elements", body),
    };
  }

  private serializeSession<T>(session: Session, fn: () => Promise<T>): Promise<T> {
    return session.serialize(fn, this.activeScope?.signal);
  }

  endRun(scope: KernelRunScope): void {
    scope.ended = true;
    if (this.activeScope === scope) {
      this.activeScope = null;
    }
    const boundSession = scope.session;
    if (boundSession && boundSession.activeRunCodeId === scope.runCodeId) {
      boundSession.activeRunCodeId = null;
    }
  }

  private markTouched(): void {
    if (this.activeScope) {
      this.activeScope.touchedDevice = true;
    }
  }

  private appendMethodTrace(
    session: Session | null,
    scope: KernelRunScope | null,
    entry: RunTraceEntry,
  ): void {
    if (!session || session.closed) return;
    if (scope && scope.ended) return;
    const runCodeId = scope ? scope.runCodeId : session.activeRunCodeId;
    session.runDir.appendTrace({
      ...entry,
      ...(runCodeId !== null ? { run_code_id: runCodeId } : {}),
    });
  }

  private recordCallOutcome(opts: {
    scope: KernelRunScope | null;
    boundSession: Session | null;
    method: string;
    args: readonly unknown[];
    traceCtx: TraceCallContext;
    hostEpochMs: number;
    orderSeq: number;
    durationMs: number;
    ok: boolean;
    errorCode?: string;
    errorMsg?: string;
  }): void {
    const {
      scope,
      boundSession,
      method,
      args,
      traceCtx,
      hostEpochMs,
      orderSeq,
      durationMs,
      ok,
      errorCode,
      errorMsg,
    } = opts;
    if (boundSession && !boundSession.closed) {
      this.appendMethodTrace(boundSession, scope, {
        type: traceTypeForMethod(method),
        op: method,
        args:
          traceCtx.args !== undefined
            ? traceCtx.args
            : sanitizeTraceValue(args.length <= 1 ? (args[0] ?? {}) : args),
        ...foregroundField(
          boundSession.platform,
          traceCtx.page !== undefined ? traceCtx.page : boundSession.currentPage,
        ),
        ok,
        duration_ms: durationMs,
        ...(traceCtx.shot ? { shot: traceCtx.shot } : {}),
        ...(traceCtx.tree ? { tree: traceCtx.tree } : {}),
        ...(traceCtx.delayedMs && traceCtx.delayedMs > 0 ? { delayed_ms: traceCtx.delayedMs } : {}),
        ...(ok && traceCtx.actionWarning !== undefined ? { warning: traceCtx.actionWarning } : {}),
        ...(ok && traceCtx.result !== undefined ? { result: traceCtx.result } : {}),
        ...(!ok && errorCode ? { error_code: errorCode } : {}),
        ...(!ok && errorMsg !== undefined ? { error_msg: errorMsg } : {}),
      });
    }
    if (scope && !TIMELINE_EXCLUDED_METHODS.has(method)) {
      if (ACTION_METHODS.has(method)) {
        scope.calls.push({
          kind: "action",
          hostEpochMs,
          orderSeq,
          label: traceCtx.actionLabel ?? buildFallbackActionLabel(method, args),
          ok,
          ...(ok
            ? traceCtx.actionWarning !== undefined
              ? { warning: traceCtx.actionWarning }
              : {}
            : { errorCode: errorCode ?? "error" }),
          durationMs,
        });
      } else {
        const delaySuffix =
          !ok && traceCtx.delayedMs && traceCtx.delayedMs > 0
            ? ` (${formatUiTreeThrottleDelay(traceCtx.delayedMs)})`
            : "";
        scope.calls.push({
          kind: "call",
          hostEpochMs,
          orderSeq,
          op: method as TimelineCallOp,
          detail: ok
            ? (traceCtx.callSummary ?? "ok")
            : `error ${errorCode ?? "error"} ${formatDurationSec(durationMs)}${delaySuffix}`,
          durationMs,
        });
      }
    }
  }

  async finalizeRun(
    scope: KernelRunScope,
    opts?: { timedOut?: boolean; cancelled?: boolean },
  ): Promise<void> {
    const session = scope.session;
    if (!session || session.closed) return;

    const collect = () => {
      const { events: rawSince } = session.timeline.since(scope.startCursor);
      const { events } = mergeAndDedupe(rawSince, session.currentPage, session.observedPages);
      scope.collectCriticalFrom(events);
      scope.deviceEvents = events;
    };

    if (!scope.touchedDevice) {
      if (!opts?.cancelled && !scope.externalCancelSignal?.aborted) {
        session.drainPassiveEvents(scope.runCodeId);
      }
      collect();
      return;
    }

    if (opts?.cancelled || scope.externalCancelSignal?.aborted) {
      collect();
      return;
    }

    const skipUiSignals = Boolean(opts?.timedOut);
    await session.serialize(async () => {
      if (session.closed || scope.externalCancelSignal?.aborted) return;
      await session
        .pollDeviceEvents(session.currentPage, scope.runCodeId, { skipUiSignals })
        .catch(() => {});
      collect();
    }, scope.externalCancelSignal);
  }

  flushInFlightAsAborted(
    scope: KernelRunScope,
    errorCode = "timeout",
    errorMsg = "Run aborted while operation was in flight.",
  ): void {
    if (scope.ended || scope.inFlightCalls.size === 0) return;
    const now = Date.now();
    const pending = [...scope.inFlightCalls.values()];
    scope.inFlightCalls.clear();
    for (const rec of pending) {
      this.recordCallOutcome({
        scope,
        boundSession: rec.boundSession,
        method: rec.method,
        args: rec.args,
        traceCtx: rec.traceCtx,
        hostEpochMs: rec.hostEpochMs,
        orderSeq: rec.orderSeq,
        durationMs: Math.max(0, now - rec.hostEpochMs),
        ok: false,
        errorCode,
        errorMsg,
      });
    }
  }

  async invoke(method: string, args: readonly unknown[]): Promise<unknown> {
    const scope = this.activeScope;
    if (scope && (scope.ended || scope.aborted)) {
      throw DeviceError.timeout("Run already aborted.");
    }
    const started = Date.now();
    const orderSeq = scope ? scope.allocateOrderSeq() : 0;
    const boundSession = scope ? scope.session : this.server.sessions.getActive();
    const traceCtx: TraceCallContext = {};
    if (scope) {
      scope.inFlightCalls.set(orderSeq, {
        orderSeq,
        method,
        hostEpochMs: started,
        args,
        traceCtx,
        boundSession,
      });
    }
    try {
      const result = await this.dispatch(method, args, traceCtx);
      const shouldRecord = !scope || (scope.inFlightCalls.delete(orderSeq) && !scope.ended);
      if (shouldRecord) {
        this.recordCallOutcome({
          scope,
          boundSession,
          method,
          args,
          traceCtx,
          hostEpochMs: started,
          orderSeq,
          durationMs: Date.now() - started,
          ok: true,
        });
      }
      return result;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const rawCode =
        err && typeof err === "object" && "code" in err && typeof err.code === "string"
          ? err.code
          : extractLeadingBracketCode(errMsg);
      const shouldRecord = !scope || (scope.inFlightCalls.delete(orderSeq) && !scope.ended);
      if (shouldRecord) {
        this.recordCallOutcome({
          scope,
          boundSession,
          method,
          args,
          traceCtx,
          hostEpochMs: started,
          orderSeq,
          durationMs: Date.now() - started,
          ok: false,
          errorCode: rawCode,
          errorMsg: errMsg,
        });
      }
      throw err;
    }
  }

  private requireSession(): Session {
    return this.server.sessions.requireActive();
  }

  private async dispatch(
    method: string,
    args: readonly unknown[],
    traceCtx: TraceCallContext,
  ): Promise<unknown> {
    switch (method) {
      case "getCapabilities":
        return this.getCapabilities(traceCtx);
      case "listApps":
        return this.listApps(args[0], traceCtx);
      case "openApp":
        return this.openApp(args[0], args[1], traceCtx);
      case "closeApp":
        return this.closeApp(args[0], traceCtx);
      case "openUrl":
        return this.openUrl(args[0], traceCtx);
      case "isAccessibilityReady":
        return this.isAccessibilityReady(args, traceCtx);
      case "uiTree":
        return this.uiTree(args[0], traceCtx);
      case "findElements":
        return this.findElements(args[0], traceCtx);
      case "screenshot":
        return this.screenshot(args[0], traceCtx);
      case "click":
        return this.click(args[0], args[1], traceCtx);
      case "typeText":
        return this.typeText(args[0], args[1], traceCtx);
      case "setClipboard":
        return this.setClipboard(args[0], traceCtx);
      case "swipe":
        return this.swipe(args[0], traceCtx);
      case "pressKey":
        return this.pressKey(args[0], args[1], traceCtx);
      case "fastFindByImage":
        return this.fastFindByImage(args[0], args[1], args[2], traceCtx);
      case "waitTransient":
        return this.waitTransient(args[0], traceCtx);
      case "map.overview":
        return this.mapOverview(args[0], traceCtx);
      case "map.inspect":
        return this.mapInspect(args[0], traceCtx);
      case "map.route":
        return this.mapRoute(args[0], traceCtx);
      default:
        throw new Error(`Unknown tea method: ${method}`);
    }
  }

  async getCapabilities(traceCtx?: TraceCallContext) {
    const active = this.server.sessions.getActive();
    const caps = active ? active.provider.capabilities() : null;
    const fgField = active
      ? currentForegroundField(active.platform, active.currentPage)
      : { currentPage: null };
    const uiTreeIdx = TEA_METHOD_NAMES.indexOf("uiTree");
    const methods =
      active && isIosPlatform(active.platform)
        ? [
            ...TEA_METHOD_NAMES.slice(0, uiTreeIdx),
            "isAccessibilityReady",
            ...TEA_METHOD_NAMES.slice(uiTreeIdx),
          ]
        : [...TEA_METHOD_NAMES];
    const activeSignal = this.activeScope?.signal;
    let runtimeInfo: ProviderRuntimeInfo | null = null;
    if (active && !active.closed && active.provider.runtimeInfo) {
      try {
        runtimeInfo = await raceWithAbort(
          runWithAbortSignal(activeSignal, () => active.provider.runtimeInfo!(active.connection)),
          activeSignal,
          () => DeviceError.timeout("Operation cancelled because the run or session ended."),
        );
      } catch (err) {
        if (activeSignal?.aborted || active.closed) {
          throw this.kernelError(
            err instanceof DeviceError
              ? err
              : DeviceError.timeout("Operation cancelled because the run or session ended."),
            "getCapabilities",
          );
        }
        runtimeInfo = null;
      }
    }
    const hasHardwareKeyboardConnected = runtimeInfo?.hardwareKeyboardConnected !== undefined;
    const out = {
      platform: active?.platform ?? null,
      activeSession: active !== null,
      ...fgField,
      runDir: active?.runDir.relative ?? null,
      visionConfigured: this.server.hasJevService(),
      supportedKeys: caps ? [...caps.supportedKeys] : ([] as PressKey[]),
      supportsAppEntry: caps ? caps.supportsAppEntry : false,
      supportsInputAppend: caps ? caps.supportsInputAppend : false,
      supportsElementRef: caps ? caps.supportsElementRef : false,
      ...(hasHardwareKeyboardConnected
        ? { hardwareKeyboardConnected: runtimeInfo!.hardwareKeyboardConnected }
        : {}),
      methods,
    };
    if (traceCtx) {
      traceCtx.args = {};
      traceCtx.result = {
        platform: out.platform,
        activeSession: out.activeSession,
        visionConfigured: out.visionConfigured,
        supportedKeys: out.supportedKeys,
        supportsAppEntry: out.supportsAppEntry,
        supportsInputAppend: out.supportsInputAppend,
        supportsElementRef: out.supportsElementRef,
        ...(hasHardwareKeyboardConnected
          ? { hardwareKeyboardConnected: runtimeInfo!.hardwareKeyboardConnected }
          : {}),
      };
    }
    return out;
  }

  async listApps(rawOpts?: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();
    const parsed = this.parseObjectWithSchema(ListAppsOptionsSchema, rawOpts, "listApps");
    const includeSystem = parsed.includeSystemApps ?? false;
    const query = parsed.query;
    if (traceCtx) {
      traceCtx.args = { includeSystem, ...(query ? { query } : {}) };
    }

    return this.serializeSession(session, () =>
      this.wrapDeviceCall("listApps", async () => {
        const raw = await session.provider.apps(session.connection, includeSystem);
        const filtered = query ? filterAppsByQuery(raw, query) : raw;
        if (traceCtx) {
          traceCtx.result = { total: raw.length, matched: filtered.length };
        }
        return {
          total: raw.length,
          matched: filtered.length,
          ...(query ? { query } : {}),
          apps: filtered,
        };
      }),
    );
  }

  async openApp(rawAppIdOrOpts: unknown, rawOpts?: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();
    let appId: string | undefined;
    let entry: string | undefined;
    if (typeof rawAppIdOrOpts === "string") {
      appId = rawAppIdOrOpts;
      const opts = this.asObject(rawOpts, "openApp");
      this.validateAllowedKeys(opts, ["entry"], "openApp");
      entry = this.readOptionalString(opts, "entry", "openApp");
    } else {
      if (rawOpts !== undefined) {
        throw this.invalidArg(
          "openApp",
          session.provider.capabilities().supportsAppEntry
            ? "openApp accepts a second options argument only with the string shorthand `tea.openApp(appId, { entry })`."
            : `openApp does not accept a second options argument on ${session.platform}; call \`tea.openApp(appId)\` or \`tea.openApp({ appId })\`.`,
        );
      }
      const opts = this.asObject(rawAppIdOrOpts, "openApp");
      this.validateAllowedKeys(opts, ["appId", "entry"], "openApp");
      appId = this.readOptionalString(opts, "appId", "openApp");
      entry = this.readOptionalString(opts, "entry", "openApp");
    }
    if (!appId || !appId.trim()) {
      throw this.invalidArg("openApp", "openApp requires a non-empty `appId` identifier.");
    }
    if (entry !== undefined && !session.provider.capabilities().supportsAppEntry) {
      throw this.invalidArg(
        "openApp",
        `openApp \`entry\` is not supported on ${session.platform} (supportsAppEntry=false).`,
      );
    }
    const trimmedAppId = appId.trim();
    if (traceCtx) {
      traceCtx.args = { appId: trimmedAppId, ...(entry ? { entry } : {}) };
    }

    return this.serializeSession(session, async () => {
      const out = await this.runAction(
        session,
        "openApp",
        `openApp(${trimmedAppId})`,
        { kind: "launch", appId: trimmedAppId, ...(entry ? { entry } : {}) },
        undefined,
        traceCtx,
      );
      if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
      return out;
    });
  }

  async closeApp(rawAppIdOrOpts: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();
    const rawObj = typeof rawAppIdOrOpts === "string" ? { appId: rawAppIdOrOpts } : rawAppIdOrOpts;
    const obj = this.asObject(rawObj, "closeApp");
    this.validateAllowedKeys(obj, Object.keys(CloseAppParamsSchema.shape), "closeApp");
    const normalizedAppId = typeof obj.appId === "string" ? obj.appId.trim() : obj.appId;
    const parsed = this.parseWithSchema(CloseAppParamsSchema, { appId: normalizedAppId }, "closeApp");
    if (traceCtx) traceCtx.args = { appId: parsed.appId };

    return this.serializeSession(session, async () => {
      const out = await this.runAction(
        session,
        "closeApp",
        `closeApp(${parsed.appId})`,
        { kind: "stop", appId: parsed.appId },
        undefined,
        traceCtx,
      );
      if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
      return out;
    });
  }

  async openUrl(rawOpts: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();
    const rawObj = typeof rawOpts === "string" ? { url: rawOpts } : rawOpts;
    const parsed = this.parseObjectWithSchema(OpenUrlParamsSchema, rawObj, "openUrl");
    let validatedUrl: string;
    try {
      validatedUrl = validateOpenUrl(parsed.url);
    } catch (err) {
      throw this.kernelError(
        err instanceof DeviceError
          ? err
          : DeviceError.failure("invalid_argument", err instanceof Error ? err.message : String(err)),
        "openUrl",
      );
    }
    if (traceCtx) traceCtx.args = { url: validatedUrl };

    return this.serializeSession(session, async () => {
      const out = await this.runAction(
        session,
        "openUrl",
        `openUrl(${JSON.stringify(validatedUrl)})`,
        { kind: "open_url", url: validatedUrl },
        undefined,
        traceCtx,
      );
      if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
      return out;
    });
  }

  async isAccessibilityReady(args: readonly unknown[], traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    if (!isIosPlatform(session.platform)) {
      throw this.invalidArg(
        "isAccessibilityReady",
        "`isAccessibilityReady()` is only supported on iOS platforms.",
      );
    }
    if (args.slice(1).some((arg) => arg !== undefined)) {
      throw this.invalidArg(
        "isAccessibilityReady",
        "`isAccessibilityReady()` accepts at most one optional argument: `appId` string or `{ appId?: string }`.",
      );
    }
    const rawArg = args[0];
    let targetApp: string | null = null;
    if (rawArg !== undefined) {
      let rawAppId: unknown;
      if (typeof rawArg === "string") {
        rawAppId = rawArg;
      } else if (rawArg !== null && typeof rawArg === "object" && !Array.isArray(rawArg)) {
        const obj = rawArg as Record<string, unknown>;
        this.validateAllowedKeys(obj, ["appId"], "isAccessibilityReady");
        rawAppId = obj.appId;
      } else {
        throw this.invalidArg(
          "isAccessibilityReady",
          "`isAccessibilityReady()` expects an optional `appId` string or `{ appId?: string }` object.",
        );
      }
      if (rawAppId !== undefined) {
        const trimmed = typeof rawAppId === "string" ? rawAppId.trim() : "";
        if (typeof rawAppId !== "string" || trimmed.length === 0 || /\s/.test(trimmed)) {
          throw this.invalidArg(
            "isAccessibilityReady",
            "isAccessibilityReady `appId` must be a non-empty string without whitespace.",
          );
        }
        targetApp = trimmed;
      }
    }
    const providerFn = session.provider.isAccessibilityReady;
    if (!providerFn) {
      throw this.kernelError(
        DeviceError.command("isAccessibilityReady() is not supported by the active device provider."),
        "isAccessibilityReady",
      );
    }
    this.markTouched();

    return this.serializeSession(session, () => {
      if (traceCtx) traceCtx.args = targetApp !== null ? { appId: targetApp } : {};
      return this.wrapDeviceCall("isAccessibilityReady", async () => {
        const result = await providerFn.call(session.provider, session.connection, targetApp);
        if (result.ready && result.app !== null) {
          session.observePage(result.app);
        }
        const out = {
          ready: result.ready,
          app: result.app,
          ...(result.detail !== undefined ? { detail: result.detail } : {}),
        };
        if (traceCtx) {
          traceCtx.page = result.app ?? session.currentPage;
          traceCtx.result = out;
          traceCtx.callSummary = result.ready
            ? result.app
              ? `ready=true (${result.app})`
              : "ready=true"
            : result.detail
              ? `ready=false (${result.detail})`
              : result.app
                ? `ready=false (${result.app})`
                : "ready=false";
        }
        return out;
      });
    });
  }

  async uiTree(rawOpts?: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();
    const parsed = this.parseObjectWithSchema(UiTreeOptionsSchema, rawOpts, "uiTree");
    const includeSystemUi = parsed.includeSystemUi ?? false;
    if (traceCtx) traceCtx.args = { includeSystemUi };

    return this.serializeSession(session, () =>
      this.wrapDeviceCall("uiTree", async () => {
        let delayedMs = 0;
        if (this.uiTreeMinIntervalMs > 0 && session.lastUiTreeFinishedAtMs !== null) {
          const remaining = this.uiTreeMinIntervalMs - (Date.now() - session.lastUiTreeFinishedAtMs);
          if (remaining > 0) {
            const waitStart = Date.now();
            await sleep(remaining, this.activeScope?.signal);
            delayedMs = Math.max(1, Date.now() - waitStart);
            if (traceCtx) traceCtx.delayedMs = delayedMs;
            this.activeScope?.recordUiTreeThrottle(delayedMs, this.uiTreeMinIntervalMs);
          }
        }
        const treeCapture = await session.provider.tree(session.connection, includeSystemUi);
        const tree = treeCapture.tree;
        const page = session.observePage(
          treeCapture.page !== undefined
            ? treeCapture.page
            : await session.provider.page(session.connection),
        );
        const dims = parseCompactTreeDimensions(tree);
        if (dims) session.recordGeometry(dims.width, dims.height);
        const saved = session.runDir.saveTree(tree, "uitree");
        session.lastUiTreeFinishedAtMs = Date.now();
        const treeLines = tree ? tree.split(/\r?\n/).length : 0;
        if (traceCtx) {
          traceCtx.page = page;
          traceCtx.tree = saved.runRelPath;
          traceCtx.result = { tree_lines: treeLines };
          const delaySuffix = delayedMs > 0 ? `, ${formatUiTreeThrottleDelay(delayedMs)}` : "";
          traceCtx.callSummary = `${saved.relPath} (${treeLines} lines${delaySuffix})`;
        }
        return {
          ...foregroundField(session.platform, page),
          tree,
          savedPath: saved.relPath,
        };
      }),
    );
  }

  async findElements(rawSelector: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();
    const obj = this.asObject(rawSelector, "findElements");
    this.validateAllowedKeys(obj, [...SELECTOR_KEYS, "includeSystemUi", "limit"], "findElements");
    const { criteria, wired, desc } = this.parseAndWireSelector(
      obj,
      "findElements",
      "Provide at least one matchText, matchLabel, matchType, or matchId field.",
      true,
    );

    const includeSystemUi = this.readOptionalBoolean(obj, "includeSystemUi", "findElements") ?? false;
    const rawLimit = this.readOptionalNumber(obj, "limit", "findElements") ?? 20;
    const limit = Math.min(100, Math.max(1, Math.round(rawLimit)));
    if (traceCtx) {
      traceCtx.args = { selector: sanitizeTraceValue(criteria), includeSystemUi, limit };
    }

    return this.serializeSession(session, () =>
      this.wrapDeviceCall(
        "findElements",
        async () => {
          const capture = await this.queryElements(session, {
            selector: wired,
            include_system_ui: includeSystemUi,
            limit,
          });
          const dims = capture.geometry ?? parseCompactTreeDimensions(capture.matches);
          if (dims && dims.width > 0 && dims.height > 0) {
            session.recordGeometry(dims.width, dims.height);
          }
          const page =
            capture.page !== undefined
              ? session.observePage(capture.page)
              : session.currentPage;
          const count = countTopLevelMatches(capture.matches);
          const matches = count === 0 ? "" : capture.matches;
          if (traceCtx) {
            traceCtx.page = page;
            traceCtx.result = { count };
            traceCtx.callSummary = `${desc} -> ${count} matched`;
          }
          return {
            ...foregroundField(session.platform, page),
            matches,
            count,
          };
        },
        { selectorNote: desc },
      ),
    );
  }

  async screenshot(rawOpts?: unknown, traceCtx?: TraceCallContext): Promise<ScreenshotHandle> {
    const session = this.requireSession();
    this.markTouched();
    if (rawOpts !== undefined) {
      const opts = this.asObject(rawOpts, "screenshot");
      this.validateAllowedKeys(opts, [], "screenshot");
    }
    if (traceCtx) traceCtx.args = {};

    return this.serializeSession(session, () =>
      this.wrapDeviceCall("screenshot", async () => {
        const frame = await session.provider.shot(session.connection);
        session.recordGeometry(frame.meta.width, frame.meta.height);
        const saved = session.runDir.saveShot(frame.bytes, frame.meta.format, "screenshot");
        const imageId = randomUUID();
        session.recordIssuedShot(imageId, {
          mimeType: mimeForFormat(frame.meta.format),
          width: frame.meta.width,
          height: frame.meta.height,
          format: frame.meta.format,
          savedPath: saved.absPath,
          relPath: saved.relPath,
          runRelPath: saved.runRelPath,
        });
        if (traceCtx) {
          traceCtx.shot = saved.runRelPath;
          traceCtx.result = {
            width: frame.meta.width,
            height: frame.meta.height,
            format: frame.meta.format,
          };
          traceCtx.callSummary = `${saved.relPath} (${frame.meta.width}x${frame.meta.height})`;
        }
        return {
          __teaImageId: imageId,
          __teaRelPath: saved.relPath,
          width: frame.meta.width,
          height: frame.meta.height,
          format: frame.meta.format,
          savedPath: saved.relPath,
        };
      }),
    );
  }

  async click(rawTarget: unknown, rawOpts?: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();

    if (Array.isArray(rawTarget)) {
      if (rawTarget.length !== 2) {
        throw this.invalidArg("click", "Coordinate tuple must be [x, y].");
      }
      const [x, y] = rawTarget as [unknown, unknown];
      if (!isFiniteNumber(x) || !isFiniteNumber(y)) {
        throw this.invalidArg("click", "Coordinate tuple [x, y] requires finite numbers.");
      }
      const opts = this.asObject(rawOpts, "click");
      this.validateAllowedKeys(opts, COORD_OPT_KEYS, "click");
      return this.dispatchCoordinateClick(session, x, y, opts, traceCtx);
    }

    const obj = this.asObject(rawTarget, "click");
    let locatedTarget: ReturnType<typeof extractLocateClickTarget> = null;
    try {
      locatedTarget = extractLocateClickTarget(obj);
    } catch (err) {
      const devErr =
        err instanceof DeviceError
          ? err
          : DeviceError.failure("vision_target_not_found", err instanceof Error ? err.message : String(err));
      throw this.kernelError(devErr, "click");
    }
    if (locatedTarget) {
      const extraOpts = this.asObject(rawOpts, "click");
      this.validateAllowedKeys(extraOpts, COORD_OPT_KEYS, "click");
      return this.dispatchCoordinateClick(
        session,
        locatedTarget.x,
        locatedTarget.y,
        {
          ...(locatedTarget.description ? { description: locatedTarget.description } : {}),
          ...(locatedTarget.expectedWidth !== undefined && locatedTarget.expectedHeight !== undefined
            ? {
                expectedWidth: locatedTarget.expectedWidth,
                expectedHeight: locatedTarget.expectedHeight,
              }
            : {}),
          ...extraOpts,
        },
        traceCtx,
      );
    }

    const rawX = obj.x;
    const rawY = obj.y;

    if (obj.ref !== undefined) {
      if (!session.provider.capabilities().supportsElementRef) {
        throw this.invalidArg("click", "ref targeting is only supported on iOS platforms.");
      }
      if (rawX !== undefined || rawY !== undefined) {
        throw this.invalidArg("click", "Provide either ref or coordinates (x, y), not both.");
      }
      if (SELECTOR_KEYS.some((k) => obj[k] !== undefined)) {
        throw this.invalidArg(
          "click",
          "ref cannot be combined with selector fields (matchText, matchLabel, matchType, matchId, anchorText, matchIndex, matchMode).",
        );
      }
      if (rawOpts !== undefined) {
        throw this.invalidArg(
          "click",
          "Element ref click options (longPress, timeoutMs) belong on the target object; the second argument is only for coordinate/located clicks.",
        );
      }
      this.validateAllowedKeys(obj, REF_CLICK_OPT_KEYS, "click");
      const ref = this.parseElementRef(
        session,
        obj.ref,
        "click",
        'ref must be a string matching "@e<positive-int>" (e.g. "@e9").',
      );
      const longPress = this.readOptionalBoolean(obj, "longPress", "click") ?? false;
      const { explicit: explicitTimeout, timeoutMs } = this.readStrictClickTimeoutMs(obj);
      const op = longPress ? "long_press" : "click_element";
      const label = `${longPress ? "longPress" : "click"}(ref=${JSON.stringify(ref)})`;
      if (traceCtx) {
        traceCtx.args = { ref, longPress, ...(explicitTimeout ? { timeoutMs } : {}) };
      }

      return this.serializeSession(session, async () => {
        const out = await this.runAction(
          session,
          "click",
          label,
          {
            kind: "device",
            op,
            body: { ref, timeout_ms: timeoutMs, ...(longPress ? { duration_ms: HOLD_MS } : {}) },
          },
          ref,
          traceCtx,
        );
        if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
        return out;
      });
    }

    if (rawX !== undefined || rawY !== undefined) {
      if (SELECTOR_KEYS.some((k) => obj[k] !== undefined)) {
        throw this.invalidArg(
          "click",
          "Provide either coordinates (x, y) or a selector (matchText/...), not both.",
        );
      }
      this.validateAllowedKeys(obj, ["x", "y", ...COORD_OPT_KEYS], "click");
      if (!isFiniteNumber(rawX) || !isFiniteNumber(rawY)) {
        throw this.invalidArg("click", "Coordinate click requires finite numeric x and y.");
      }
      const extraOpts = this.asObject(rawOpts, "click");
      this.validateAllowedKeys(extraOpts, COORD_OPT_KEYS, "click");
      return this.dispatchCoordinateClick(session, rawX, rawY, { ...extraOpts, ...obj }, traceCtx);
    }

    if (rawOpts !== undefined) {
      throw this.invalidArg(
        "click",
        "Selector click options (includeSystemUi, longPress, timeoutMs) belong on the selector object; the second argument is only for coordinate/located clicks.",
      );
    }
    this.validateAllowedKeys(obj, [...SELECTOR_KEYS, "includeSystemUi", "longPress", "timeoutMs"], "click");
    const { criteria, wired, desc } = this.parseAndWireSelector(
      obj,
      "click",
      "click requires coordinates ([x, y] / { x, y }) or at least one matchText, matchLabel, matchType, or matchId field.",
    );

    const includeSystemUi = this.readOptionalBoolean(obj, "includeSystemUi", "click") ?? false;
    const longPress = this.readOptionalBoolean(obj, "longPress", "click") ?? false;
    const { explicit: explicitTimeout, timeoutMs } = this.readStrictClickTimeoutMs(obj);
    const op = longPress ? "long_press" : "click_element";
    const label = `${longPress ? "longPress" : "click"}(${desc})`;
    if (traceCtx) {
      traceCtx.args = {
        selector: sanitizeTraceValue(criteria),
        includeSystemUi,
        longPress,
        ...(explicitTimeout ? { timeoutMs } : {}),
      };
    }

    return this.serializeSession(session, async () => {
      const out = await this.runAction(
        session,
        "click",
        label,
        {
          kind: "device",
          op,
          body: {
            selector: { ...wired, include_system_ui: includeSystemUi },
            timeout_ms: timeoutMs,
            ...(longPress ? { duration_ms: HOLD_MS } : {}),
          },
        },
        desc,
        traceCtx,
      );
      if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
      return out;
    });
  }

  private dispatchCoordinateClick(
    session: Session,
    x: number,
    y: number,
    opts: Record<string, unknown>,
    traceCtx?: TraceCallContext,
  ) {
    const unit = this.parseCoordUnit(opts, "click", 'unit must be "px" or "percent".');
    this.assertCoordRange(
      [x, y],
      unit,
      "click",
      "Percent coordinates x and y must be within 0..100.",
      "Pixel coordinates x and y must be non-negative.",
    );

    const longPress = this.readOptionalBoolean(opts, "longPress", "click") ?? false;
    const rawDuration = this.readOptionalNumber(opts, "durationMs", "click");
    let resolvedDurationMs: number | undefined;
    if (rawDuration !== undefined) {
      if (rawDuration < 40 || rawDuration > 10_000) {
        throw this.invalidArg("click", "durationMs must be between 40 and 10000 ms.");
      }
      resolvedDurationMs = Math.round(rawDuration);
    } else if (longPress) {
      resolvedDurationMs = HOLD_MS;
    }

    const expW = this.readOptionalNumber(opts, "expectedWidth", "click");
    const expH = this.readOptionalNumber(opts, "expectedHeight", "click");
    if ((expW !== undefined) !== (expH !== undefined)) {
      throw this.invalidArg("click", "Provide both expectedWidth and expectedHeight together.");
    }
    let expectedWidth = expW !== undefined ? Math.round(expW) : session.geometry?.width;
    let expectedHeight = expH !== undefined ? Math.round(expH) : session.geometry?.height;
    if (expectedWidth !== undefined && expectedHeight !== undefined) {
      if (!isFiniteNumber(expectedWidth) || !isFiniteNumber(expectedHeight) || expectedWidth <= 0 || expectedHeight <= 0) {
        throw this.invalidArg("click", "expectedWidth and expectedHeight must be positive integers.");
      }
    } else {
      expectedWidth = undefined;
      expectedHeight = undefined;
    }

    const coordText = `${Math.round(x * 100) / 100},${Math.round(y * 100) / 100}${unit === "percent" ? "%" : ""}`;
    const rawDesc = this.readOptionalString(opts, "description", "click");
    const description = rawDesc && rawDesc.trim().length > 0 ? rawDesc.trim() : `point (${coordText})`;
    const label = `${longPress ? "longPress" : "click"}(${coordText})`;
    if (traceCtx) {
      traceCtx.args = {
        coords: [x, y],
        ...(unit ? { unit } : {}),
        ...(resolvedDurationMs !== undefined ? { durationMs: resolvedDurationMs } : {}),
        description,
      };
    }

    return this.serializeSession(session, async () => {
      const out = await this.runAction(
        session,
        "click",
        label,
        {
          kind: "device",
          op: "click_screen",
          body: {
            x,
            y,
            ...(unit ? { unit } : {}),
            description,
            ...(resolvedDurationMs !== undefined ? { duration_ms: resolvedDurationMs } : {}),
            ...(expectedWidth !== undefined && expectedHeight !== undefined
              ? { expected_width: expectedWidth, expected_height: expectedHeight }
              : {}),
          },
        },
        description,
        traceCtx,
      );
      if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
      return out;
    });
  }

  async typeText(rawTextOrOpts: unknown, rawOpts?: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();
    const caps = session.provider.capabilities();

    let textInput: unknown;
    let optsObj: Record<string, unknown> | undefined;
    let allowedKeys: readonly string[];

    if (typeof rawTextOrOpts === "string") {
      textInput = rawTextOrOpts;
      if (rawOpts !== undefined) {
        optsObj = this.asObject(rawOpts, "typeText");
      }
      allowedKeys = caps.supportsInputAppend ? ["append"] : [];
    } else {
      if (rawOpts !== undefined) {
        throw this.invalidArg(
          "typeText",
          caps.supportsInputAppend
            ? "typeText accepts a second options argument only with the string shorthand `tea.typeText(text, { append })`."
            : `typeText does not accept a second options argument on ${session.platform}; call \`tea.typeText(text)\` or \`tea.typeText({ text })\`.`,
        );
      }
      optsObj = this.asObject(rawTextOrOpts, "typeText");
      textInput = optsObj.text;
      allowedKeys = caps.supportsInputAppend ? ["text", "append"] : ["text"];
    }

    if (optsObj) {
      if (!caps.supportsInputAppend && optsObj.append !== undefined) {
        throw this.invalidArg(
          "typeText",
          `typeText \`append\` is not supported on ${session.platform}; ${session.platform} typeText dispatches keyboard input to the focused field without an \`append\` option.`,
        );
      }
      this.validateAllowedKeys(optsObj, allowedKeys, "typeText");
    }
    const rawAppend = optsObj ? this.readOptionalBoolean(optsObj, "append", "typeText") : undefined;

    if (typeof textInput !== "string") {
      throw this.invalidArg("typeText", "typeText requires a string `text`.");
    }
    if (textInput.length === 0 && isIosPlatform(session.platform)) {
      throw this.invalidArg(
        "typeText",
        `typeText requires a non-empty \`text\` string on ${session.platform}; an empty string does not clear existing text on iOS. Tap a clear button or call \`tea.pressKey("backspace", { count })\` instead.`,
      );
    }

    const append = rawAppend ?? false;
    if (traceCtx) {
      traceCtx.args = { text: textInput, ...(caps.supportsInputAppend ? { append } : {}) };
    }

    return this.serializeSession(session, async () => {
      const out = await this.runAction(
        session,
        "typeText",
        `typeText(${JSON.stringify(textInput)})`,
        {
          kind: "device",
          op: "type_text",
          body: { text: textInput, ...(caps.supportsInputAppend ? { append } : {}) },
        },
        undefined,
        traceCtx,
      );
      if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
      return out;
    });
  }

  async setClipboard(rawOpts: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();
    const rawObj = typeof rawOpts === "string" ? { text: rawOpts } : rawOpts;
    const parsed = this.parseObjectWithSchema(SetClipboardParamsSchema, rawObj, "setClipboard");
    if (traceCtx) traceCtx.args = { text: parsed.text };

    return this.serializeSession(session, async () => {
      const out = await this.runAction(
        session,
        "setClipboard",
        `setClipboard(${JSON.stringify(parsed.text)})`,
        { kind: "set_clipboard", text: parsed.text },
        undefined,
        traceCtx,
      );
      if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
      return out;
    });
  }

  private async ensureDisplayGeometry(
    session: Session,
  ): Promise<{ width: number; height: number }> {
    if (session.provider.displayMetrics) {
      const metrics = await session.provider.displayMetrics(session.connection);
      if (metrics && metrics.width > 0 && metrics.height > 0) {
        return { width: metrics.width, height: metrics.height };
      }
    }
    const cached = session.geometry;
    if (cached && cached.width > 0 && cached.height > 0) {
      return cached;
    }
    throw DeviceError.failure(
      "display_metrics_unavailable",
      "Display dimensions are unavailable; ensure the screen is active or call tea.uiTree() / tea.screenshot() first.",
    );
  }

  async swipe(rawOpts: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();
    const obj = this.asObject(rawOpts, "swipe");
    this.validateAllowedKeys(obj, ALL_SWIPE_KEYS, "swipe");

    const rawDuration = this.readOptionalNumber(obj, "durationMs", "swipe");
    let explicitDurationMs: number | undefined;
    if (rawDuration !== undefined) {
      if (rawDuration < 50 || rawDuration > 5000) {
        throw this.invalidArg("swipe", "swipe durationMs must be between 50 and 5000.");
      }
      explicitDurationMs = Math.round(rawDuration);
    }

    const hasDirection = obj.direction !== undefined;
    const hasFrom = obj.from !== undefined;
    const hasTo = obj.to !== undefined;

    if (hasDirection && (hasFrom || hasTo)) {
      throw this.invalidArg(
        "swipe",
        "Provide either `direction` (directional swipe) OR `from` and `to` (explicit drag), not both.",
      );
    }
    if (!hasDirection && !hasFrom && !hasTo) {
      throw this.invalidArg(
        "swipe",
        'swipe requires either `direction` ("up" | "down" | "left" | "right") or `from: [x1, y1]` and `to: [x2, y2]`.',
      );
    }

    // Mode 2: explicit drag ({ from: [x1, y1], to: [x2, y2], unit?, durationMs? })
    if (hasFrom || hasTo) {
      if (obj.within !== undefined || obj.distance !== undefined) {
        throw this.invalidArg(
          "swipe",
          "`within` and `distance` only apply to directional `swipe({ direction, ... })`.",
        );
      }
      this.validateAllowedKeys(obj, SWIPE_DRAG_KEYS, "swipe", "swipe (explicit drag)");
      if (!Array.isArray(obj.from) || obj.from.length !== 2 || !Array.isArray(obj.to) || obj.to.length !== 2) {
        throw this.invalidArg("swipe", "swipe `from` and `to` must both be [x, y] coordinate tuples.");
      }
      const [fx, fy] = obj.from as [unknown, unknown];
      const [tx, ty] = obj.to as [unknown, unknown];
      if (!isFiniteNumber(fx) || !isFiniteNumber(fy) || !isFiniteNumber(tx) || !isFiniteNumber(ty)) {
        throw this.invalidArg("swipe", "swipe `from` and `to` coordinates must be finite numbers.");
      }
      const unit = this.parseCoordUnit(obj, "swipe", 'swipe `unit` must be "px" or "percent".') ?? "px";
      this.assertCoordRange(
        [fx, fy, tx, ty],
        unit,
        "swipe",
        "Percent swipe coordinates must be within 0..100.",
        "Pixel swipe coordinates must be non-negative.",
      );
      if (traceCtx) {
        traceCtx.args = {
          from: [fx, fy],
          to: [tx, ty],
          unit,
          ...(explicitDurationMs !== undefined ? { durationMs: explicitDurationMs } : {}),
        };
      }

      const signal = this.activeScope?.signal;
      return this.serializeSession(session, async () => {
        const coords = await this.wrapDeviceCall("swipe", async () => {
          throwIfCancelled(signal, session);
          let [x1, y1, x2, y2] = [fx, fy, tx, ty];
          if (unit === "percent") {
            const dims = await this.ensureDisplayGeometry(session);
            x1 = (fx / 100) * dims.width;
            y1 = (fy / 100) * dims.height;
            x2 = (tx / 100) * dims.width;
            y2 = (ty / 100) * dims.height;
          }
          const rx1 = Math.round(x1);
          const ry1 = Math.round(y1);
          const rx2 = Math.round(x2);
          const ry2 = Math.round(y2);
          const duration = explicitDurationMs ?? adaptiveSwipeDurationMs(Math.hypot(rx2 - rx1, ry2 - ry1));
          throwIfCancelled(signal, session);
          return { rx1, ry1, rx2, ry2, duration };
        });
        const out = await this.runAction(
          session,
          "swipe",
          `swipe(${coords.rx1},${coords.ry1}->${coords.rx2},${coords.ry2})`,
          {
            kind: "device",
            op: "swipe",
            body: {
              x1: coords.rx1,
              y1: coords.ry1,
              x2: coords.rx2,
              y2: coords.ry2,
              duration: coords.duration,
            },
          },
          undefined,
          traceCtx,
        );
        if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
        return out;
      });
    }

    // Mode 1: directional swipe ({ direction, within?, distance?, durationMs?, includeSystemUi? })
    this.validateAllowedKeys(obj, SWIPE_DIRECTION_KEYS, "swipe", "swipe (directional)");
    let direction: SwipeDirection;
    try {
      direction = SwipeDirectionSchema.parse(obj.direction);
    } catch {
      throw this.invalidArg("swipe", 'swipe `direction` must be "up", "down", "left", or "right".');
    }

    const rawDistance = this.readOptionalNumber(obj, "distance", "swipe");
    let distance = 50;
    if (rawDistance !== undefined) {
      if (rawDistance < 10 || rawDistance > 90) {
        throw this.invalidArg("swipe", "swipe `distance` must be a percentage between 10 and 90.");
      }
      distance = rawDistance;
    }

    const includeSystemUiExplicit = obj.includeSystemUi !== undefined;
    const includeSystemUi = this.readOptionalBoolean(obj, "includeSystemUi", "swipe") ?? false;

    type ParsedWithin =
      | { kind: "fullscreen" }
      | { kind: "rect"; rect: CompactBounds; unit: "px" | "percent" }
      | { kind: "ref"; ref: string }
      | { kind: "selector"; wired: Record<string, unknown>; desc: string; hasExplicitIndex: boolean };

    let parsedWithin: ParsedWithin = { kind: "fullscreen" };
    if (obj.within !== undefined) {
      const withinObj = this.asObject(obj.within, "swipe", "swipe.within");
      const hasRefKey = withinObj.ref !== undefined;
      const hasRectKeys =
        withinObj.left !== undefined ||
        withinObj.top !== undefined ||
        withinObj.right !== undefined ||
        withinObj.bottom !== undefined;
      const hasSelectorKeys = SELECTOR_KEYS.some((k) => withinObj[k] !== undefined);

      if (hasRefKey) {
        if (!session.provider.capabilities().supportsElementRef) {
          throw this.invalidArg("swipe", "ref targeting is only supported on iOS platforms.");
        }
        if (hasRectKeys || hasSelectorKeys) {
          throw this.invalidArg(
            "swipe",
            "swipe `within` ref cannot be combined with selector fields or rect coordinates.",
          );
        }
        if (includeSystemUiExplicit) {
          throw this.invalidArg(
            "swipe",
            "includeSystemUi is not supported with swipe `within.ref`; ref uses the window scope of the latest uiTree snapshot.",
          );
        }
        this.validateAllowedKeys(withinObj, ["ref"], "swipe", "swipe.within (ref)");
        const ref = this.parseElementRef(
          session,
          withinObj.ref,
          "swipe",
          'swipe `within.ref` must be a string matching "@e<positive-int>" (e.g. "@e31").',
        );
        parsedWithin = { kind: "ref", ref };
      } else if (hasRectKeys && hasSelectorKeys) {
        throw this.invalidArg(
          "swipe",
          "swipe `within` must be either a container Selector, { ref }, or a { left, top, right, bottom, unit? } rect, not a mix.",
        );
      } else if (hasRectKeys) {
        this.validateAllowedKeys(
          withinObj,
          ["left", "top", "right", "bottom", "unit"],
          "swipe",
          "swipe.within (rect)",
        );
        const { left, top, right, bottom } = withinObj;
        if (!isFiniteNumber(left) || !isFiniteNumber(top) || !isFiniteNumber(right) || !isFiniteNumber(bottom)) {
          throw this.invalidArg(
            "swipe",
            "swipe `within` rect requires finite numeric left, top, right, and bottom.",
          );
        }
        const unit =
          this.parseCoordUnit(withinObj, "swipe", 'swipe `within.unit` must be "px" or "percent".') ?? "px";
        if (left >= right || top >= bottom) {
          throw this.invalidArg(
            "swipe",
            "swipe `within` rect must satisfy left < right and top < bottom.",
          );
        }
        this.assertCoordRange(
          [left, top, right, bottom],
          unit,
          "swipe",
          "swipe `within` percent rect must be within 0..100.",
          "swipe `within` pixel rect must be non-negative.",
        );
        parsedWithin = { kind: "rect", rect: { left, top, right, bottom }, unit };
      } else {
        this.validateAllowedKeys(withinObj, SELECTOR_KEYS, "swipe", "swipe.within (selector)");
        const { criteria, wired, desc } = this.parseAndWireSelector(
          withinObj,
          "swipe",
          "swipe `within` selector requires at least one matchText, matchLabel, matchType, or matchId field.",
        );
        parsedWithin = {
          kind: "selector",
          wired,
          desc,
          hasExplicitIndex: criteria.matchIndex !== undefined,
        };
      }
    }

    if (traceCtx) {
      traceCtx.args = {
        direction,
        distance,
        ...(explicitDurationMs !== undefined ? { durationMs: explicitDurationMs } : {}),
        ...(parsedWithin.kind === "rect"
          ? { within: { ...parsedWithin.rect, unit: parsedWithin.unit } }
          : parsedWithin.kind === "ref"
            ? { within: { ref: parsedWithin.ref } }
            : parsedWithin.kind === "selector"
              ? { within: parsedWithin.desc, includeSystemUi }
              : {}),
      };
    }

    const signal = this.activeScope?.signal;
    const selectorNote =
      parsedWithin.kind === "ref"
        ? parsedWithin.ref
        : parsedWithin.kind === "selector"
          ? parsedWithin.desc
          : undefined;

    return this.serializeSession(session, async () => {
      const plan = await this.wrapDeviceCall(
        "swipe",
        async () => {
          throwIfCancelled(signal, session);
          let box: CompactBounds;
          let withinWarning: string | undefined;
          if (parsedWithin.kind === "fullscreen") {
            const dims = await this.ensureDisplayGeometry(session);
            box = { left: 0, top: 0, right: dims.width, bottom: dims.height };
          } else if (parsedWithin.kind === "rect") {
            if (parsedWithin.unit === "percent") {
              const dims = await this.ensureDisplayGeometry(session);
              box = {
                left: (parsedWithin.rect.left / 100) * dims.width,
                top: (parsedWithin.rect.top / 100) * dims.height,
                right: (parsedWithin.rect.right / 100) * dims.width,
                bottom: (parsedWithin.rect.bottom / 100) * dims.height,
              };
            } else {
              box = parsedWithin.rect;
            }
          } else if (parsedWithin.kind === "ref") {
            const rawResolved = await session.provider.perform(session.connection, "resolve_ref", {
              ref: parsedWithin.ref,
            });
            let b: Record<string, unknown> | null = null;
            try {
              const payload = JSON.parse(rawResolved) as { bounds?: unknown };
              if (payload?.bounds && typeof payload.bounds === "object") {
                b = payload.bounds as Record<string, unknown>;
              }
            } catch {
              b = null;
            }
            if (
              !b ||
              !isFiniteNumber(b.left) ||
              !isFiniteNumber(b.top) ||
              !isFiniteNumber(b.right) ||
              !isFiniteNumber(b.bottom)
            ) {
              throw DeviceError.command(
                `Helper /resolve_ref returned invalid bounds for ${parsedWithin.ref}.`,
              );
            }
            box = { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
          } else {
            const capture = await this.queryElements(session, {
              selector: parsedWithin.wired,
              include_system_ui: includeSystemUi,
              limit: parsedWithin.hasExplicitIndex ? 1 : 100,
              visible_only: true,
            });
            const resolved = resolveWithinMatchBounds(capture.matches);
            if (!resolved) {
              throw DeviceError.failure(
                "element_not_found",
                `swipe within selector (${parsedWithin.desc}) matched no visible container bounds.`,
              );
            }
            if (!parsedWithin.hasExplicitIndex && resolved.totalMatches > 1) {
              withinWarning =
                `ambiguous: matched ${resolved.totalMatches} elements (${parsedWithin.desc}); ` +
                `acted on matchIndex=${resolved.pickedIndex} by default. ` +
                `Narrow selector or specify matchIndex if another target was intended.`;
            }
            box = resolved.bounds;
          }

          const w = box.right - box.left;
          const h = box.bottom - box.top;
          if (w < 2 || h < 2) {
            throw DeviceError.failure(
              "invalid_argument",
              `swipe container is too small to swipe (${Math.round(w)}x${Math.round(h)}px).`,
            );
          }

          const frac = distance / 100;
          const [minX, maxX, minY, maxY] = [
            Math.ceil(box.left),
            Math.floor(box.right),
            Math.ceil(box.top),
            Math.floor(box.bottom),
          ];
          let x1: number;
          let y1: number;
          let x2: number;
          let y2: number;

          if (direction === "up" || direction === "down") {
            const x = clampCoord(box.left + w * 0.6, minX, maxX);
            const cy = box.top + h * 0.5;
            const halfSpan = (h * frac) / 2;
            x1 = x;
            x2 = x;
            y1 = clampCoord(direction === "up" ? cy + halfSpan : cy - halfSpan, minY, maxY);
            y2 = clampCoord(direction === "up" ? cy - halfSpan : cy + halfSpan, minY, maxY);
          } else {
            const y = clampCoord(box.top + h * 0.5, minY, maxY);
            const cx = box.left + w * 0.5;
            const halfSpan = (w * frac) / 2;
            y1 = y;
            y2 = y;
            x1 = clampCoord(direction === "left" ? cx + halfSpan : cx - halfSpan, minX, maxX);
            x2 = clampCoord(direction === "left" ? cx - halfSpan : cx + halfSpan, minX, maxX);
          }

          const duration = explicitDurationMs ?? adaptiveSwipeDurationMs(Math.hypot(x2 - x1, y2 - y1));
          throwIfCancelled(signal, session);
          const label =
            parsedWithin.kind === "ref"
              ? `swipe(${direction}, within=ref=${JSON.stringify(parsedWithin.ref)})`
              : parsedWithin.kind === "selector"
                ? `swipe(${direction}, within=${parsedWithin.desc})`
                : parsedWithin.kind === "rect"
                  ? `swipe(${direction}, ${x1},${y1}->${x2},${y2})`
                  : `swipe(${direction})`;
          return { x1, y1, x2, y2, duration, label, withinWarning };
        },
        { selectorNote },
      );

      const out = await this.runAction(
        session,
        "swipe",
        plan.label,
        {
          kind: "device",
          op: "swipe",
          body: { x1: plan.x1, y1: plan.y1, x2: plan.x2, y2: plan.y2, duration: plan.duration },
        },
        parsedWithin.kind === "selector" ? parsedWithin.desc : undefined,
        traceCtx,
        plan.withinWarning,
      );
      if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
      return out;
    });
  }

  async pressKey(rawKey: unknown, rawOpts?: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();
    let payload: Record<string, unknown>;
    if (typeof rawKey === "string") {
      const opts = this.asObject(rawOpts, "pressKey");
      this.validateAllowedKeys(opts, ["count"], "pressKey");
      payload = { key: rawKey, ...(opts.count !== undefined ? { count: opts.count } : {}) };
    } else {
      if (rawOpts !== undefined) {
        throw this.invalidArg(
          "pressKey",
          "pressKey accepts a second options argument only with the string shorthand `tea.pressKey(key, { count })`.",
        );
      }
      const obj = this.asObject(rawKey, "pressKey");
      this.validateAllowedKeys(obj, Object.keys(PressKeyParamsSchema.shape), "pressKey");
      payload = obj;
    }
    const parsed = this.parseWithSchema(PressKeyParamsSchema, payload, "pressKey");
    const key: PressKey = parsed.key;
    const count = parsed.count ?? 1;
    const label = count > 1 ? `pressKey(${key}, count=${count})` : `pressKey(${key})`;
    if (traceCtx) traceCtx.args = { key, count };

    const supportedKeys = session.provider.capabilities().supportedKeys;
    if (!supportedKeys.includes(key)) {
      throw this.kernelError(
        DeviceError.failure(
          "unsupported_key",
          `Key ${JSON.stringify(key)} is not supported on ${session.platform}. Supported keys: ${supportedKeys.join(", ") || "(none)"}.`,
        ),
        "pressKey",
      );
    }

    return this.serializeSession(session, async () => {
      const out = await this.runAction(
        session,
        "pressKey",
        label,
        { kind: "press_key", key, count },
        undefined,
        traceCtx,
      );
      if (traceCtx) traceCtx.result = sanitizeTraceValue(out);
      return out;
    });
  }

  private async resolveShotHandle(handle: ScreenshotHandleLike): Promise<ResolvedShotInput> {
    const id = handle.__teaImageId.trim();
    const active =
      this.activeScope?.session && !this.activeScope.session.closed
        ? this.activeScope.session
        : this.server.sessions.getActive();
    const issued = active?.getIssuedShot(id);
    if (!issued) {
      throw DeviceError.failure(
        "invalid_argument",
        "Unknown or expired ScreenshotHandle; capture a fresh screenshot via tea.screenshot() in the active session.",
      );
    }
    try {
      const bytes = await readFile(issued.savedPath);
      return {
        bytes,
        width: issued.width,
        height: issued.height,
        runRelPath: issued.runRelPath,
      };
    } catch (err) {
      throw DeviceError.failure(
        "invalid_argument",
        `Failed to reload issued screenshot: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async fastFindByImage(
    rawArg1: unknown,
    rawArg2?: unknown,
    rawArg3?: unknown,
    traceCtx?: TraceCallContext,
  ) {
    return this.wrapDeviceCall(
      "fastFindByImage",
      async () => {
        const { output, meta } = await executeFastFindByImage(
          this.server,
          rawArg1,
          rawArg2,
          rawArg3,
          (handle) => this.resolveShotHandle(handle),
          this.activeScope?.signal,
        );
        if (traceCtx) {
          traceCtx.args = {
            mode: meta.mode,
            targetKeys: meta.targetKeys,
            ...(meta.shotRelPath ? { shot: meta.shotRelPath } : {}),
          };
          if (meta.shotRelPath) traceCtx.shot = meta.shotRelPath;
          traceCtx.result = sanitizeTraceValue(output);
          traceCtx.callSummary = summarizeFastFindForTimeline(output, meta.mode);
        }
        return output;
      },
      { defaultError: (msg) => DeviceError.failure("vision_error", msg) },
    );
  }

  async waitTransient(rawOpts: unknown, traceCtx?: TraceCallContext) {
    const session = this.requireSession();
    this.markTouched();

    if (!rawOpts || typeof rawOpts !== "object" || Array.isArray(rawOpts)) {
      throw this.invalidArg("waitTransient", "waitTransient expected an options object with `matchText`.");
    }
    const obj = rawOpts as Record<string, unknown>;
    this.validateAllowedKeys(obj, ["matchText", "matchMode", "timeoutMs"], "waitTransient");

    if (typeof obj.matchText !== "string" || obj.matchText.trim().length === 0) {
      throw this.kernelError(
        new DeviceError("command", "invalid_selector", "waitTransient requires a non-empty matchText string."),
        "waitTransient",
      );
    }
    const matchText = obj.matchText;

    let matchMode: MatchMode = "contains";
    if (obj.matchMode !== undefined) {
      if (typeof obj.matchMode !== "string" || !(MATCH_MODES as readonly string[]).includes(obj.matchMode)) {
        throw this.kernelError(
          new DeviceError(
            "command",
            "invalid_selector",
            'waitTransient matchMode must be "contains", "exact", or "regex".',
          ),
          "waitTransient",
        );
      }
      matchMode = obj.matchMode as MatchMode;
    }

    const timeoutMs = this.readOptionalNumber(obj, "timeoutMs", "waitTransient") ?? 3000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 5000) {
      throw this.invalidArg("waitTransient", "waitTransient timeoutMs must be an integer between 100 and 5000.");
    }

    let wiredPattern: string;
    try {
      const translated = translatePattern(matchText, matchMode);
      if (translated === null) {
        throw new Error("waitTransient requires a non-empty matchText string.");
      }
      wiredPattern = translated;
    } catch (err) {
      throw this.kernelError(
        new DeviceError("command", "invalid_selector", err instanceof Error ? err.message : String(err)),
        "waitTransient",
      );
    }

    if (traceCtx) traceCtx.args = { matchText, matchMode, timeoutMs };

    return this.serializeSession(session, () =>
      this.wrapDeviceCall("waitTransient", async () => {
        const res = await session.provider.waitTransient(session.connection, {
          text: wiredPattern,
          match_mode: matchMode,
          timeout_ms: timeoutMs,
        });
        if (traceCtx) {
          traceCtx.page = session.currentPage;
          traceCtx.result = {
            matched: res.matched,
            timedOut: res.timedOut,
            ...(res.kind ? { kind: res.kind } : {}),
            ...(res.text !== undefined ? { text: res.text } : {}),
            elapsedMs: res.elapsedMs,
          };
          traceCtx.callSummary = res.matched
            ? `matched ${res.kind ?? "transient"} ${JSON.stringify(res.text ?? "")}`
            : "timed out";
        }
        return res;
      }),
    );
  }

  private runMapQuery<T extends z.ZodObject<z.ZodRawShape>>(
    op: "map.overview" | "map.inspect" | "map.route",
    schema: T,
    rawOpts: unknown,
    runner: (parsed: z.infer<T>) => Record<string, unknown>,
    traceCtx?: TraceCallContext,
  ): Record<string, unknown> {
    const parsed = this.parseObjectWithSchema(schema, rawOpts, op);
    if (traceCtx) traceCtx.args = sanitizeTraceValue(parsed);
    let data: Record<string, unknown>;
    try {
      data = runner(parsed);
    } catch (err) {
      throw this.invalidArg(op, err instanceof Error ? err.message : String(err));
    }
    if (traceCtx) traceCtx.result = summarizeMapResult(op, data);
    return data;
  }

  mapOverview(rawOpts?: unknown, traceCtx?: TraceCallContext) {
    return this.runMapQuery(
      "map.overview",
      MapOverviewOptionsSchema,
      rawOpts,
      (parsed) => handleMapOverview(this.server.maps, parsed, this.server.mapContext()),
      traceCtx,
    );
  }

  mapInspect(rawOpts: unknown, traceCtx?: TraceCallContext) {
    return this.runMapQuery(
      "map.inspect",
      MapInspectOptionsSchema,
      rawOpts,
      (parsed) => handleMapInspect(this.server.maps, parsed, this.server.mapContext()),
      traceCtx,
    );
  }

  mapRoute(rawOpts: unknown, traceCtx?: TraceCallContext) {
    return this.runMapQuery(
      "map.route",
      MapRouteOptionsSchema,
      rawOpts,
      (parsed) => handleMapRoute(this.server.maps, parsed, this.server.mapContext()),
      traceCtx,
    );
  }

  private async runAction(
    session: Session,
    opName: string,
    actionLabel: string,
    action:
      | { kind: "device"; op: Parameters<Session["provider"]["perform"]>[1]; body: Record<string, unknown> }
      | { kind: "set_clipboard"; text: string }
      | { kind: "press_key"; key: PressKey; count: number }
      | { kind: "launch"; appId: string; entry?: string }
      | { kind: "stop"; appId: string }
      | { kind: "open_url"; url: string },
    selectorNote?: string,
    traceCtx?: TraceCallContext,
    extraWarning?: string,
  ) {
    if (traceCtx) traceCtx.actionLabel = actionLabel;

    return this.wrapDeviceCall(
      opName,
      async () => {
        let rawResult: string;
        if (action.kind === "device") {
          rawResult = await session.provider.perform(session.connection, action.op, action.body);
        } else if (action.kind === "set_clipboard") {
          rawResult = await session.provider.setClipboard(session.connection, action.text);
        } else if (action.kind === "press_key") {
          rawResult = await session.provider.pressKey(session.connection, action.key, action.count);
        } else if (action.kind === "launch") {
          if (!isIosPlatform(session.platform)) {
            session.trackPackage(action.appId);
          }
          const started = await session.provider.launch(session.connection, action.appId, action.entry);
          rawResult = `launched: ${started}`;
        } else if (action.kind === "stop") {
          await session.provider.stop(session.connection, action.appId);
          rawResult = `stopped: ${action.appId}`;
        } else {
          const opened = await session.provider.openUrl(session.connection, action.url);
          rawResult = `opened: ${opened}`;
        }

        if (action.kind !== "set_clipboard") {
          session.lastUiTreeFinishedAtMs = null;
        }

        const trimmed = rawResult.trim();
        let detail: string | undefined;
        let warning: string | undefined;
        if (trimmed.startsWith("{")) {
          try {
            const parsed = JSON.parse(trimmed) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              const rec = parsed as Record<string, unknown>;
              if (typeof rec.detail === "string" && rec.detail.trim().length > 0) {
                detail = rec.detail.trim();
              }
              if (typeof rec.warning === "string" && rec.warning.trim().length > 0) {
                warning = rec.warning.trim();
              }
            }
          } catch {
            // Ignore malformed JSON response body
          }
        } else if (trimmed.length > 0) {
          detail = trimmed;
        }

        const mergedWarnings = [extraWarning?.trim(), warning].filter(
          (w): w is string => typeof w === "string" && w.length > 0,
        );
        const finalWarning = mergedWarnings.length > 0 ? mergedWarnings.join(" | ") : undefined;
        if (traceCtx && finalWarning !== undefined) {
          traceCtx.actionWarning = finalWarning;
        }

        return {
          dispatched: true as const,
          ...(detail !== undefined ? { detail } : {}),
          ...(finalWarning !== undefined ? { warning: finalWarning } : {}),
        };
      },
      {
        selectorNote,
        onError: (devErr) => {
          if (devErr.code === "screen_geometry_changed") {
            session.clearGeometry();
          }
        },
      },
    );
  }
}
