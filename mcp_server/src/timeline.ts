export type EventKind =
  | "user_interaction"
  | "page_changed"
  | "app_changed"
  | "window_changed"
  | "toast"
  | "notification"
  | "keyboard_shown"
  | "keyboard_hidden"
  | "process_started"
  | "process_died"
  | "crash"
  | "anr"
  | "watchdog"
  | "orientation_changed"
  | "screen_state_changed"
  | "network_changed"
  | "heads_up_shown";

export interface TimelineEvent {
  epochMs: number;
  kind: EventKind;
  pkg: string | null;
  component: string | null;
  pid: number | null;
  detail: string;
}

export interface SequencedEvent extends TimelineEvent {
  seq: number;
}

export type TimelineCallOp =
  | "isAccessibilityReady"
  | "uiTree"
  | "screenshot"
  | "findElements"
  | "waitTransient"
  | "fastFindByImage";

export type RunTimelineEntry =
  | {
      kind: "action";
      epochMs: number;
      orderSeq: number;
      label: string;
      ok: boolean;
      errorCode?: string;
      warning?: string;
      durationMs: number;
    }
  | {
      kind: "call";
      epochMs: number;
      orderSeq: number;
      op: TimelineCallOp;
      detail: string;
      durationMs?: number;
      collapsedCount?: number;
    }
  | {
      kind: "inspect";
      epochMs: number;
      orderSeq: number;
      text: string;
    }
  | {
      kind: "device";
      epochMs: number;
      orderSeq: number;
      event: TimelineEvent;
    };

export function simpleTimelineEvent(
  epochMs: number,
  kind: EventKind,
  detail: string,
): TimelineEvent {
  return {
    epochMs,
    kind,
    pkg: null,
    component: null,
    pid: null,
    detail,
  };
}

function splitComponent(raw: string): { pkg: string; act: string } | null {
  const slash = raw.indexOf("/");
  if (slash <= 0) return null;
  const pkg = raw.slice(0, slash).trim();
  const act = raw.slice(slash + 1).trim();
  if (!pkg || !act) return null;
  return { pkg, act };
}

export function shortenActivityName(component: string, contextPkg?: string): string {
  const parts = splitComponent(component);
  if (!parts) return component;
  const act = parts.act.startsWith(`${parts.pkg}.`)
    ? `.${parts.act.slice(parts.pkg.length + 1)}`
    : parts.act;
  if (contextPkg && parts.pkg === contextPkg) {
    return act;
  }
  return `${parts.pkg}/${act}`;
}

export function formatPageTransition(
  prevPage: string | null | undefined,
  nextComp: string,
): string {
  const nextParts = splitComponent(nextComp);
  if (!prevPage) {
    return nextParts
      ? shortenActivityName(nextComp, nextParts.pkg)
      : nextComp;
  }
  const prevParts = splitComponent(prevPage);
  if (prevParts && nextParts && prevParts.pkg === nextParts.pkg) {
    const from = shortenActivityName(prevPage, prevParts.pkg);
    const to = shortenActivityName(nextComp, nextParts.pkg);
    return `${from} -> ${to}`;
  }
  return `${shortenActivityName(prevPage)} -> ${shortenActivityName(nextComp)}`;
}

function canonicalizeActivity(act: string, pkg: string | null): string {
  const trimmed = act.trim();
  if (trimmed.startsWith(".") && pkg) {
    return `${pkg}${trimmed}`;
  }
  return trimmed;
}

interface KnownPageIdentity {
  full: string;
  pkg: string | null;
  canonicalAct: string;
}

function buildKnownPageIdentities(
  rawEvents: readonly TimelineEvent[],
  currentPage?: string | null,
  knownPages?: Iterable<string>,
): KnownPageIdentity[] {
  const seen = new Set<string>();
  const out: KnownPageIdentity[] = [];
  const add = (raw: string | null | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    const parts = splitComponent(trimmed);
    const pkg = parts ? parts.pkg : null;
    const rawAct = parts ? parts.act : trimmed;
    out.push({
      full: trimmed,
      pkg,
      canonicalAct: canonicalizeActivity(rawAct, pkg),
    });
  };

  add(currentPage);
  if (knownPages) {
    for (const p of knownPages) add(p);
  }
  for (const ev of rawEvents) {
    if (ev.kind === "page_changed") {
      add(ev.component);
    }
  }
  return out;
}

function windowMatchesKnownPage(
  ev: TimelineEvent,
  knownPages: readonly KnownPageIdentity[],
): boolean {
  if (knownPages.length === 0) return false;
  const rawComp = ev.component?.trim() || (ev.detail.split(' ("')[0] ?? "").trim();
  if (!rawComp) return false;
  const winParts = splitComponent(rawComp);
  const winPkg = ev.pkg ?? (winParts ? winParts.pkg : null);
  const winCanonicalAct = canonicalizeActivity(
    winParts ? winParts.act : rawComp,
    winPkg,
  );

  for (const kp of knownPages) {
    if (rawComp === kp.full) return true;
    if (
      winCanonicalAct === kp.canonicalAct &&
      (winPkg === null || kp.pkg === null || winPkg === kp.pkg)
    ) {
      return true;
    }
  }
  return false;
}

function eventTieOrder(kind: EventKind): number {
  switch (kind) {
    case "user_interaction":
      return 0;
    case "process_started":
      return 1;
    case "page_changed":
    case "app_changed":
      return 2;
    case "window_changed":
      return 3;
    case "orientation_changed":
      return 4;
    case "screen_state_changed":
      return 5;
    case "network_changed":
      return 6;
    case "keyboard_shown":
    case "keyboard_hidden":
      return 7;
    case "notification":
    case "heads_up_shown":
    case "toast":
      return 8;
    case "anr":
    case "watchdog":
      return 9;
    case "crash":
      return 10;
    case "process_died":
      return 11;
    default:
      return 12;
  }
}

function stateFamily(kind: EventKind): string | null {
  switch (kind) {
    case "page_changed":
      return "page";
    case "app_changed":
      return "app";
    case "keyboard_shown":
    case "keyboard_hidden":
      return "keyboard";
    case "orientation_changed":
      return "orientation";
    case "screen_state_changed":
      return "screen";
    case "network_changed":
      return "network";
    default:
      return null;
  }
}

/** Sort chronologically, suppress page-window echoes and cross-channel duplicates, without capping count. */
export function mergeAndDedupe(
  rawEvents: readonly TimelineEvent[],
  currentPage?: string | null,
  knownPages?: Iterable<string>,
): { events: TimelineEvent[] } {
  const events: TimelineEvent[] = rawEvents.map((e) => ({ ...e }));
  events.sort((a, b) => {
    if (a.epochMs !== b.epochMs) return a.epochMs - b.epochMs;
    return eventTieOrder(a.kind) - eventTieOrder(b.kind);
  });

  const crashPids: Array<[number, number]> = [];
  for (const e of events) {
    if (e.kind === "crash" && e.pid !== null) {
      crashPids.push([e.pid, e.epochMs]);
    }
  }

  // 1. Merge HeadsUpShown into nearby same-package Notification.
  const consumedHeadsUp = new Array<boolean>(events.length).fill(false);
  for (let hIdx = 0; hIdx < events.length; hIdx += 1) {
    const hEv = events[hIdx]!;
    if (hEv.kind !== "heads_up_shown" || !hEv.pkg) continue;
    const matchIdx = events.findIndex(
      (e) =>
        e.kind === "notification" &&
        e.pkg === hEv.pkg &&
        Math.abs(e.epochMs - hEv.epochMs) <= 1500,
    );
    if (matchIdx >= 0) {
      const target = events[matchIdx]!;
      if (!target.detail.includes("(heads_up)")) {
        target.detail = target.detail
          ? `${target.detail} (heads_up)`
          : "(heads_up)";
      }
      consumedHeadsUp[hIdx] = true;
    }
  }

  const pageIdentities = buildKnownPageIdentities(events, currentPage, knownPages);

  const filtered: TimelineEvent[] = [];
  for (let idx = 0; idx < events.length; idx += 1) {
    const ev = events[idx]!;
    if (consumedHeadsUp[idx]) continue;

    if (
      ev.kind === "process_died" &&
      ev.pid !== null &&
      crashPids.some(([cpid, cms]) => cpid === ev.pid && Math.abs(ev.epochMs - cms) <= 5000)
    ) {
      continue;
    }

    if (ev.kind === "window_changed" && windowMatchesKnownPage(ev, pageIdentities)) {
      continue;
    }

    filtered.push(ev);
  }

  // 2. Sequential burst dedupe for identical events within 1500ms, preserving state transitions.
  const deduped: TimelineEvent[] = [];
  for (const ev of filtered) {
    const evFamily = stateFamily(ev.kind);
    let isDup = false;
    for (let j = deduped.length - 1; j >= 0; j -= 1) {
      const prev = deduped[j]!;
      if (ev.epochMs - prev.epochMs > 1500) {
        break;
      }
      if (
        prev.kind === ev.kind &&
        prev.pkg === ev.pkg &&
        prev.component === ev.component &&
        prev.detail === ev.detail
      ) {
        isDup = true;
        break;
      }
      if (evFamily !== null && stateFamily(prev.kind) === evFamily) {
        break;
      }
    }
    if (!isDup) {
      deduped.push(ev);
    }
  }

  return { events: deduped };
}

export function formatDurationSec(durationMs: number): string {
  return `${(Math.max(0, durationMs) / 1000).toFixed(1)}s`;
}

export function formatTimelineDelta(anchorMs: number, eventMs: number): string {
  const diffMs = eventMs - anchorMs;
  if (diffMs < -50) {
    return `-${(Math.abs(diffMs) / 1000).toFixed(1)}s`;
  }
  return `+${(Math.max(0, diffMs) / 1000).toFixed(1)}s`;
}

export const TIMELINE_CONTENT_INDENT = " ".repeat(32);

export function formatDeviceEventLine(tsLabel: string, e: TimelineEvent): string {
  const paddedTs = tsLabel.padStart(6, " ");
  if (!e.detail) {
    return `  ${paddedTs}  ${e.kind}`;
  }
  return `  ${paddedTs}  ${e.kind.padEnd(20, " ")}  ${e.detail}`;
}

export function formatRunTimelineEntry(
  tsLabel: string,
  entry: RunTimelineEntry,
): string {
  const paddedTs = tsLabel.padStart(6, " ");
  switch (entry.kind) {
    case "action": {
      const outcome = entry.ok
        ? `ok ${formatDurationSec(entry.durationMs)}`
        : `error ${entry.errorCode ?? "error"} ${formatDurationSec(entry.durationMs)}`;
      const warningPart = entry.warning ? `  [warning: ${entry.warning}]` : "";
      return `  ${paddedTs}  >>> ${entry.label}  ${outcome}${warningPart}`;
    }
    case "call": {
      if (entry.collapsedCount !== undefined && entry.collapsedCount > 1) {
        return `  ${paddedTs}  ${entry.op} x${entry.collapsedCount} ${entry.detail}`;
      }
      const durationPart =
        entry.durationMs !== undefined && !entry.detail.startsWith("error ")
          ? `  ${formatDurationSec(entry.durationMs)}`
          : "";
      return `  ${paddedTs}  ${entry.op.padEnd(20, " ")}  ${entry.detail}${durationPart}`;
    }
    case "inspect": {
      const lines = entry.text.split(/\r?\n/);
      const first = lines[0] ?? "";
      if (lines.length <= 1) {
        return first
          ? `  ${paddedTs}  ${"inspect".padEnd(20, " ")}  ${first}`
          : `  ${paddedTs}  inspect`;
      }
      const head = `  ${paddedTs}  ${"inspect".padEnd(20, " ")}  ${first}`;
      const rest = lines.slice(1).map((line) => `${TIMELINE_CONTENT_INDENT}${line}`);
      return [head, ...rest].join("\n");
    }
    case "device":
      return formatDeviceEventLine(tsLabel, entry.event);
  }
}

function entrySortRank(entry: RunTimelineEntry): number {
  switch (entry.kind) {
    case "action":
      return 0;
    case "call":
      return 1;
    case "inspect":
      return 2;
    case "device":
      return 3;
  }
}

export function sortRunTimelineEntries(
  entries: readonly RunTimelineEntry[],
): RunTimelineEntry[] {
  return [...entries].sort((a, b) => {
    if (a.epochMs !== b.epochMs) return a.epochMs - b.epochMs;
    if (a.kind === "device" && b.kind === "device") {
      const tie = eventTieOrder(a.event.kind) - eventTieOrder(b.event.kind);
      if (tie !== 0) return tie;
      return a.orderSeq - b.orderSeq;
    }
    if (a.kind !== "device" && b.kind !== "device") {
      return a.orderSeq - b.orderSeq;
    }
    const rankDiff = entrySortRank(a) - entrySortRank(b);
    if (rankDiff !== 0) return rankDiff;
    return a.orderSeq - b.orderSeq;
  });
}

export function resolveTimelineAnchorMs(
  _sortedEntries: readonly RunTimelineEntry[],
  runStartEpochMs: number,
): number {
  return runStartEpochMs;
}

function isNotReadyAccessibilityPoll(
  entry: RunTimelineEntry,
): entry is Extract<RunTimelineEntry, { kind: "call" }> {
  return (
    entry.kind === "call" &&
    entry.op === "isAccessibilityReady" &&
    (entry.detail === "ready=false" || entry.detail.startsWith("ready=false "))
  );
}

/**
 * Collapses consecutive `isAccessibilityReady` polls where `ready=false` into a single
 * summarized timeline entry (e.g. `isAccessibilityReady x14 ready=false (7.2s)`), while
 * preserving single polls, `ready=true`, error lines, and chronological ordering.
 * Raw `trace.jsonl` records are unaffected.
 */
export function collapseRunTimelineEntries(
  sortedEntries: readonly RunTimelineEntry[],
): RunTimelineEntry[] {
  const out: RunTimelineEntry[] = [];
  let i = 0;
  while (i < sortedEntries.length) {
    const entry = sortedEntries[i]!;
    if (!isNotReadyAccessibilityPoll(entry)) {
      out.push(entry);
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < sortedEntries.length && isNotReadyAccessibilityPoll(sortedEntries[j]!)) {
      j += 1;
    }
    const count = j - i;
    if (count === 1) {
      out.push(entry);
    } else {
      const last = sortedEntries[j - 1] as Extract<RunTimelineEntry, { kind: "call" }>;
      const spanMs = Math.max(0, last.epochMs + (last.durationMs ?? 0) - entry.epochMs);
      out.push({
        kind: "call",
        epochMs: entry.epochMs,
        orderSeq: entry.orderSeq,
        op: "isAccessibilityReady",
        detail: `ready=false (${formatDurationSec(spanMs)})`,
        durationMs: spanMs,
        collapsedCount: count,
      });
    }
    i = j;
  }
  return out;
}

const DEFAULT_MAX_EVENTS = 10_000;

export class TimelineBuffer {
  private events: SequencedEvent[] = [];
  private nextSeq = 1;
  private readonly maxEvents: number;

  constructor(maxEvents = DEFAULT_MAX_EVENTS) {
    this.maxEvents = Math.max(100, maxEvents);
  }

  push(event: TimelineEvent): SequencedEvent {
    const seq = this.nextSeq;
    this.nextSeq += 1;
    const item: SequencedEvent = { ...event, seq };
    this.events.push(item);
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
    }
    return item;
  }

  pushAll(events: readonly TimelineEvent[]): SequencedEvent[] {
    return events.map((e) => this.push(e));
  }

  latestSeq(): number {
    return this.nextSeq - 1;
  }

  since(cursorSeq = 0): {
    events: SequencedEvent[];
    nextCursor: number;
  } {
    const filtered = this.events.filter((e) => e.seq > cursorSeq);
    return {
      events: filtered,
      nextCursor: this.latestSeq(),
    };
  }
}
