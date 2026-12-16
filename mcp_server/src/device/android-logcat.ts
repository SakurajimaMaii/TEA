import { TimelineEvent, formatPageTransition, simpleTimelineEvent } from "../timeline.js";
import { CrashReport, EnvBaseline, basePackageName } from "./types.js";

export const HELPER_PKG = "dev.tea.androidhelper";
export const PRE_CRASH_LOG_LINES = 200;
export const CRASH_STACK_MAX_LINES = 80;
export const MAX_CRASHES_PER_POLL = 3;
export const MAX_ANRS_PER_POLL = 3;
export const MAX_EXIT_INFO_PKGS_PER_POLL = 2;
export const NATIVE_TOMBSTONE_GRACE_MS = 700;

export const EVENT_LOG_TAGS = [
  "wm_set_resumed_activity",
  "wm_create_activity",
  "wm_new_intent",
  "wm_activity_launch_time",
  "input_focus",
  "am_anr",
  "am_proc_start",
  "am_proc_died",
  "am_kill",
  "wm_set_requested_orientation",
  "configuration_changed",
  "screen_toggled",
  "wm_set_keyguard_shown",
  "connectivity_state_changed",
  "wifi_state_changed",
  "sysui_heads_up_status",
] as const;

export function pkgMatchesTracked(procOrPkg: string, tracked: ReadonlySet<string>): boolean {
  if (tracked.size === 0) return true;
  return tracked.has(basePackageName(procOrPkg));
}

export function normalizeComponent(raw: string): [string, string] | null {
  const trimmed = raw
    .trim()
    .replace(/^\{+/, "")
    .replace(/\}+$/, "")
    .replace(/\]+$/, "");
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return null;
  const pkg = trimmed.slice(0, slash);
  const activity = trimmed.slice(slash + 1);
  if (!pkg || !activity || /\s/.test(pkg)) return null;
  const normalizedAct = activity.startsWith(".") ? `${pkg}${activity}` : activity;
  return [pkg, `${pkg}/${normalizedAct}`];
}

function parseEventTuple(msg: string): string[] {
  const trimmed = msg.trim();
  const inner =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;
  return inner.split(",").map((s) => s.trim());
}

export interface ProcDiedCandidate {
  ts: number;
  pid: number;
  proc: string;
  killReason: string | null;
}

export interface AnrCandidate {
  ts: number;
  pid: number;
  app: string;
  reason: string;
}

interface ProcStartCandidate {
  ts: number;
  proc: string;
  kind: string;
}

export interface ParsedEventLog {
  events: TimelineEvent[];
  procDied: ProcDiedCandidate[];
  anrCandidates: AnrCandidate[];
  maxEpochMs: number | null;
  updatedEnv: EnvBaseline;
  discoveredPackages: string[];
}

function parseInputFocusWindow(msg: string): string | null {
  const marker = "Focus entering ";
  const idx = msg.indexOf(marker);
  if (idx < 0) return null;
  const after = msg.slice(idx + marker.length).trimStart();
  const afterReason = after.split(",reason=")[0] ?? after;
  const candidate = afterReason.trim().replace(/\]+$/, "").trim();
  const wsMatch = candidate.match(/^(\S+)\s+(.+)$/);
  const first = wsMatch ? wsMatch[1]! : candidate;
  const win =
    !first.includes("/") && !first.startsWith("<") && wsMatch
      ? wsMatch[2]!.trim()
      : candidate;
  if (
    !win ||
    win.includes("<null>") ||
    win.includes("InputMethod") ||
    win.includes("StatusBar") ||
    win.includes("NavigationBar") ||
    win.includes("NotificationShade") ||
    win.includes("ShellDropTarget") ||
    win.includes("EdgeBackGestureHandler") ||
    win.includes(HELPER_PKG)
  ) {
    return null;
  }
  return win;
}

function mapRequestedOrientation(raw: string): string | null {
  switch (raw.trim()) {
    case "0":
    case "6":
    case "8":
    case "11":
      return "landscape";
    case "1":
    case "7":
    case "9":
    case "12":
      return "portrait";
    default:
      return null;
  }
}

function mapScreenStateToggled(raw: string): string | null {
  switch (raw.trim()) {
    case "0":
      return "screen_off";
    case "1":
      return "screen_on";
    case "2":
      return "unlocked";
    default:
      return null;
  }
}

function mapConnectivityEvent(fields: readonly string[]): string | null {
  if (fields.length < 3) return null;
  const netType = (() => {
    switch (fields[0]) {
      case "0":
        return "cellular";
      case "1":
        return "wifi";
      case "9":
        return "ethernet";
      case "17":
        return "vpn";
      default:
        return null;
    }
  })();
  if (!netType) return null;
  const state =
    fields[2] === "1" ? "connected" : fields[2] === "4" ? "disconnected" : null;
  return state ? `${netType}_${state}` : null;
}

function mapWifiStateEvent(raw: string): string | null {
  const upper = raw.trim().toUpperCase();
  if (upper.includes("DISABLED")) return "wifi_disabled";
  if (upper.includes("ENABLED")) return "wifi_enabled";
  return null;
}

function updateEnvState(
  env: EnvBaseline,
  key: keyof EnvBaseline,
  next: string,
): boolean {
  if (env[key] === next) return false;
  env[key] = next;
  return true;
}

function recordDiscoveredPkg(
  set: Set<string>,
  list: string[],
  pkg: string,
): void {
  const base = basePackageName(pkg);
  if (base && base !== HELPER_PKG && !set.has(base)) {
    set.add(base);
    list.push(base);
  }
}

export function parseEventLogcat(
  raw: string,
  sinceEpochMs: number,
  trackedPackages: ReadonlySet<string>,
  prevPage: string | null,
  envBaseline: EnvBaseline,
): ParsedEventLog {
  const env: EnvBaseline = { ...envBaseline };
  let maxEpochMs: number | null = null;
  const events: TimelineEvent[] = [];

  let runningPage: string | null = prevPage
    ? (normalizeComponent(prevPage)?.[1] ?? prevPage)
    : null;

  const discoveredSet = new Set<string>();
  const discoveredPackages: string[] = [];

  const pendingUris = new Map<string, [number, string]>();
  const lastPageIdx = new Map<string, [number, number]>();
  const killReasons = new Map<number, string>();
  const rawDied: ProcDiedCandidate[] = [];
  const rawAnrs: AnrCandidate[] = [];
  const rawStarts: ProcStartCandidate[] = [];
  let lastOrientTs: number | null = null;

  for (const line of raw.split(/\r?\n/)) {
    const entry = parseEpochLogLine(line);
    if (!entry) continue;
    if (entry.epochMs <= sinceEpochMs) continue;
    maxEpochMs = maxEpochMs === null ? entry.epochMs : Math.max(maxEpochMs, entry.epochMs);

    switch (entry.tag) {
      case "wm_create_activity":
      case "wm_new_intent": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 7) {
          const norm = normalizeComponent(fields[3]!);
          if (norm) {
            const [pkg, comp] = norm;
            if (pkg === HELPER_PKG) continue;
            recordDiscoveredPkg(discoveredSet, discoveredPackages, pkg);
            const uri = fields[6]!;
            if (uri && uri.toLowerCase() !== "null") {
              pendingUris.set(comp, [entry.epochMs, uri]);
              if (entry.tag === "wm_new_intent" && runningPage === comp) {
                const withoutPkgPrefix = comp.startsWith(`${pkg}/`)
                  ? comp.slice(pkg.length + 1)
                  : comp;
                const short = withoutPkgPrefix.startsWith(pkg)
                  ? withoutPkgPrefix.slice(pkg.length)
                  : withoutPkgPrefix;
                events.push({
                  epochMs: entry.epochMs,
                  kind: "page_changed",
                  pkg,
                  component: comp,
                  pid: null,
                  detail: `${short} (uri=${uri})`,
                });
              }
            }
          }
        }
        break;
      }
      case "wm_set_resumed_activity": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 2) {
          const norm = normalizeComponent(fields[1]!);
          if (norm) {
            const [pkg, comp] = norm;
            if (pkg === HELPER_PKG) continue;
            recordDiscoveredPkg(discoveredSet, discoveredPackages, pkg);
            if (runningPage !== comp) {
              let detail = formatPageTransition(runningPage, comp);
              const uriEntry = pendingUris.get(comp);
              if (uriEntry) {
                pendingUris.delete(comp);
                const [uTs, uri] = uriEntry;
                if (entry.epochMs - uTs <= 5000) {
                  detail += ` (uri=${uri})`;
                }
              }
              const idx = events.length;
              events.push({
                epochMs: entry.epochMs,
                kind: "page_changed",
                pkg,
                component: comp,
                pid: null,
                detail,
              });
              lastPageIdx.set(comp, [entry.epochMs, idx]);
              runningPage = comp;
            }
          }
        }
        break;
      }
      case "wm_activity_launch_time": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 4) {
          const norm = normalizeComponent(fields[2]!);
          const ms = /^\d+$/.test(fields[3]!) ? Number.parseInt(fields[3]!, 10) : 0;
          if (norm && ms > 0) {
            const pageHit = lastPageIdx.get(norm[1]);
            if (pageHit && entry.epochMs - pageHit[0] <= 5000) {
              const ev = events[pageHit[1]];
              if (ev) {
                ev.detail += ` (launch=${ms}ms)`;
              }
            }
          }
        }
        break;
      }
      case "input_focus": {
        const win = parseInputFocusWindow(entry.msg);
        if (win) {
          const norm = normalizeComponent(win);
          if (norm) {
            const [pkg, comp] = norm;
            recordDiscoveredPkg(discoveredSet, discoveredPackages, pkg);
            events.push({
              epochMs: entry.epochMs,
              kind: "window_changed",
              pkg,
              component: comp,
              pid: null,
              detail: comp,
            });
          } else {
            let pkg: string | null = null;
            if (win.startsWith("Application Not Responding: ")) {
              pkg = basePackageName(win.slice("Application Not Responding: ".length));
            } else if (win.startsWith("Application Error: ")) {
              pkg = basePackageName(win.slice("Application Error: ".length));
            }
            events.push({
              epochMs: entry.epochMs,
              kind: "window_changed",
              pkg,
              component: null,
              pid: null,
              detail: win,
            });
          }
        }
        break;
      }
      case "am_anr": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 5 && /^\d+$/.test(fields[1]!)) {
          const pid = Number.parseInt(fields[1]!, 10);
          const app = fields[2]!;
          if (basePackageName(app) !== HELPER_PKG) {
            rawAnrs.push({
              ts: entry.epochMs,
              pid,
              app,
              reason: fields.slice(4).join(", "),
            });
          }
        }
        break;
      }
      case "am_kill": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 5 && /^\d+$/.test(fields[1]!)) {
          const pid = Number.parseInt(fields[1]!, 10);
          const reason = fields[4]!.trim();
          if (reason) killReasons.set(pid, reason);
        }
        break;
      }
      case "am_proc_died": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 3 && /^\d+$/.test(fields[1]!)) {
          const pid = Number.parseInt(fields[1]!, 10);
          const proc = fields[2]!;
          if (basePackageName(proc) !== HELPER_PKG) {
            rawDied.push({
              ts: entry.epochMs,
              pid,
              proc,
              killReason: killReasons.get(pid) ?? null,
            });
          }
        }
        break;
      }
      case "am_proc_start": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 6) {
          const proc = fields[3]!;
          const kind = fields[4]!;
          if (
            (kind === "activity" ||
              kind === "top-activity" ||
              kind === "next-top-activity") &&
            basePackageName(proc) !== HELPER_PKG
          ) {
            rawStarts.push({ ts: entry.epochMs, proc, kind });
          }
        }
        break;
      }
      case "wm_set_requested_orientation": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 2) {
          const orient = mapRequestedOrientation(fields[0]!);
          if (orient) {
            const pkg = basePackageName(fields[1]!);
            if (
              trackedPackages.size === 0 ||
              trackedPackages.has(pkg) ||
              discoveredSet.has(pkg)
            ) {
              if (updateEnvState(env, "orientation", orient)) {
                lastOrientTs = entry.epochMs;
                events.push(
                  simpleTimelineEvent(entry.epochMs, "orientation_changed", orient),
                );
              }
            }
          }
        }
        break;
      }
      case "configuration_changed": {
        const fields = parseEventTuple(entry.msg);
        if (fields[0] && /^\d+$/.test(fields[0])) {
          const mask = Number.parseInt(fields[0], 10);
          if (
            (mask & 0x80) !== 0 &&
            (lastOrientTs === null || entry.epochMs - lastOrientTs > 1000)
          ) {
            lastOrientTs = entry.epochMs;
            events.push(
              simpleTimelineEvent(
                entry.epochMs,
                "orientation_changed",
                "orientation_changed",
              ),
            );
          }
        }
        break;
      }
      case "screen_toggled": {
        const fields = parseEventTuple(entry.msg);
        if (fields[0]) {
          const nextState = mapScreenStateToggled(fields[0]);
          if (nextState && updateEnvState(env, "screenState", nextState)) {
            events.push(
              simpleTimelineEvent(entry.epochMs, "screen_state_changed", nextState),
            );
          }
        }
        break;
      }
      case "wm_set_keyguard_shown": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 4) {
          const showing = fields[1] === "1";
          const goingAway = fields[3] === "1";
          const mapped = showing
            ? "lockscreen_shown"
            : goingAway
              ? "unlocked"
              : null;
          if (mapped && updateEnvState(env, "screenState", mapped)) {
            events.push(
              simpleTimelineEvent(entry.epochMs, "screen_state_changed", mapped),
            );
          }
        }
        break;
      }
      case "connectivity_state_changed": {
        const fields = parseEventTuple(entry.msg);
        const nextNet = mapConnectivityEvent(fields);
        if (nextNet && updateEnvState(env, "networkState", nextNet)) {
          events.push(simpleTimelineEvent(entry.epochMs, "network_changed", nextNet));
        }
        break;
      }
      case "wifi_state_changed": {
        const fields = parseEventTuple(entry.msg);
        if (fields[0]) {
          const nextNet = mapWifiStateEvent(fields[0]);
          if (nextNet && updateEnvState(env, "networkState", nextNet)) {
            events.push(simpleTimelineEvent(entry.epochMs, "network_changed", nextNet));
          }
        }
        break;
      }
      case "sysui_heads_up_status": {
        const fields = parseEventTuple(entry.msg);
        if (fields.length >= 2 && fields[1] === "1") {
          const pkg = (fields[0]!.split("|")[1] ?? "").trim();
          if (pkg && pkg !== HELPER_PKG) {
            events.push({
              epochMs: entry.epochMs,
              kind: "heads_up_shown",
              pkg,
              component: null,
              pid: null,
              detail: `[${pkg}]`,
            });
          }
        }
        break;
      }
    }
  }

  const effectiveTracked = new Set<string>(trackedPackages);
  for (const pkg of discoveredSet) effectiveTracked.add(pkg);

  const procDied = rawDied.filter((d) =>
    pkgMatchesTracked(d.proc, effectiveTracked),
  );
  const anrCandidates = rawAnrs.filter((a) =>
    pkgMatchesTracked(a.app, effectiveTracked),
  );
  for (const start of rawStarts) {
    if (pkgMatchesTracked(start.proc, effectiveTracked)) {
      events.push({
        epochMs: start.ts,
        kind: "process_started",
        pkg: basePackageName(start.proc),
        component: null,
        pid: null,
        detail: `${start.proc} (${start.kind})`,
      });
    }
  }

  return {
    events,
    procDied,
    anrCandidates,
    maxEpochMs,
    updatedEnv: env,
    discoveredPackages,
  };
}

export interface ExitInfoEntry {
  reasonLabel: string | null;
  isIsolatedCleanup: boolean;
  rawSummary: string;
}

function mapExitReasonCode(code: number, rawLine: string): [string, boolean] {
  const lower = rawLine.toLowerCase();
  if (lower.includes("isolated not needed") || lower.includes("isolated_not_needed")) {
    return ["system_kill", true];
  }
  switch (code) {
    case 1:
      return ["self_exit", false];
    case 2:
      return ["signaled", false];
    case 3:
      return ["low_memory", false];
    case 4:
      return ["crash", false];
    case 5:
      return ["native_crash", false];
    case 6:
      return ["anr", false];
    case 7:
      return ["initialization_failure", false];
    case 8:
      return ["permission_change", false];
    case 9:
      return ["excessive_resource", false];
    case 10:
      return ["force_stop", false];
    case 11:
    case 12:
    case 13:
      return [
        lower.includes("mem_pressure") ||
        lower.includes("low memory") ||
        lower.includes("lmk")
          ? "low_memory"
          : "system_kill",
        false,
      ];
    default:
      return ["system_kill", false];
  }
}

export function parseExitInfo(raw: string): Map<number, ExitInfoEntry> {
  const map = new Map<number, ExitInfoEntry>();
  let curPid: number | null = null;
  let curLines: string[] = [];
  let curReason: string | null = null;
  let curIsolated = false;

  const flush = (): void => {
    if (curPid !== null && !map.has(curPid)) {
      map.set(curPid, {
        reasonLabel: curReason,
        isIsolatedCleanup: curIsolated,
        rawSummary: curLines.join("\n"),
      });
    }
    curPid = null;
    curLines = [];
    curReason = null;
    curIsolated = false;
  };

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("ApplicationExitInfo #")) {
      flush();
      continue;
    }
    if (!trimmed) continue;
    if (
      trimmed.startsWith("timestamp=") ||
      trimmed.startsWith("process=") ||
      trimmed.startsWith("importance=")
    ) {
      curLines.push(trimmed);
    }
    const pidMatch = trimmed.match(/\bpid=(\d+)\b/);
    if (pidMatch) {
      curPid = Number.parseInt(pidMatch[1]!, 10);
    }
    const reasonMatch = trimmed.match(/\breason=(\d+)\b/);
    if (reasonMatch) {
      const code = Number.parseInt(reasonMatch[1]!, 10);
      const [label, iso] = mapExitReasonCode(code, trimmed);
      curReason = label;
      curIsolated = curIsolated || iso;
    }
    if (trimmed.toLowerCase().includes("isolated not needed")) {
      curIsolated = true;
    }
  }
  flush();
  return map;
}

export function parseEpochMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const dot = trimmed.indexOf(".");
  if (dot >= 0) {
    const secStr = trimmed.slice(0, dot);
    const fracStr = trimmed.slice(dot + 1);
    if (!/^\d+$/.test(secStr) || !/^\d+$/.test(fracStr)) return null;
    const sec = Number.parseInt(secStr, 10);
    if (!Number.isSafeInteger(sec)) return null;
    const d1 = Number(fracStr[0] ?? "0");
    const d2 = Number(fracStr[1] ?? "0");
    const d3 = Number(fracStr[2] ?? "0");
    const ms = d1 * 100 + d2 * 10 + d3;
    const total = sec * 1000 + ms;
    return Number.isSafeInteger(total) ? total : null;
  }
  if (/^\d+$/.test(trimmed)) {
    const sec = Number.parseInt(trimmed, 10);
    const total = sec * 1000;
    return Number.isSafeInteger(total) ? total : null;
  }
  return null;
}

interface EpochLogLine {
  epochMs: number;
  pid: number;
  level: string;
  tag: string;
  msg: string;
}

function nextWsToken(s: string): [string, string] | null {
  const trimmed = s.trimStart();
  if (!trimmed) return null;
  const match = trimmed.search(/\s/);
  if (match < 0) return [trimmed, ""];
  return [trimmed.slice(0, match), trimmed.slice(match)];
}

function parseEpochLogLine(line: string): EpochLogLine | null {
  const trimmed = line.trimStart();
  if (!trimmed || trimmed.startsWith("---------")) return null;
  const t1 = nextWsToken(trimmed);
  if (!t1) return null;
  const epochMs = parseEpochMs(t1[0]);
  if (epochMs === null) return null;

  const t2 = nextWsToken(t1[1]);
  if (!t2 || !/^\d+$/.test(t2[0])) return null;
  const pid = Number.parseInt(t2[0], 10);

  const t3 = nextWsToken(t2[1]);
  if (!t3) return null;

  const t4 = nextWsToken(t3[1]);
  if (!t4 || t4[0].length !== 1) return null;
  const level = t4[0];

  const rest = t4[1].trimStart();
  const colonIdx = rest.indexOf(":");
  if (colonIdx < 0) return null;
  const tag = rest.slice(0, colonIdx).trim();
  if (!tag) return null;

  const afterColon = rest.slice(colonIdx + 1);
  const msg = (afterColon.startsWith(" ") ? afterColon.slice(1) : afterColon).trimEnd();
  return { epochMs, pid, level, tag, msg };
}

type RawCrashBlock =
  | { kind: "java"; ts: number; pid: number; lines: string[] }
  | { kind: "native_tombstone"; ts: number; lines: string[] }
  | { kind: "native_signal"; ts: number; pid: number; msg: string };

function isNativeRegisterLine(trimmed: string): boolean {
  const parts = trimmed.split(/\s+/);
  if (parts.length < 2) return false;
  const first = parts[0]!;
  const second = parts[1]!;
  const isRegName =
    first.startsWith("x") ||
    first.startsWith("r") ||
    first.startsWith("v") ||
    first === "ip" ||
    first === "lr" ||
    first === "sp" ||
    first === "pc" ||
    first === "pst" ||
    first === "cpsr" ||
    first === "esr" ||
    first === "fp";
  const isHex = second.length >= 8 && /^[0-9a-fA-F]+$/.test(second);
  return isRegName && isHex;
}

function shouldSkipNativeMeta(trimmed: string): boolean {
  return (
    !trimmed ||
    trimmed.startsWith("*** *** ***") ||
    trimmed.startsWith("Build fingerprint:") ||
    trimmed.startsWith("Revision:") ||
    trimmed.startsWith("ABI:") ||
    trimmed.startsWith("Timestamp:") ||
    trimmed.startsWith("Process uptime:") ||
    trimmed.startsWith("Cmdline:") ||
    trimmed.startsWith("pid: ") ||
    trimmed.startsWith("uid:") ||
    trimmed.startsWith("tagged_addr_ctrl:") ||
    trimmed.startsWith("pac_enabled_keys:") ||
    trimmed.startsWith("backtrace:") ||
    trimmed.endsWith("total frames") ||
    isNativeRegisterLine(trimmed)
  );
}

function finalizeJavaBlock(
  ts: number,
  fallbackPid: number,
  lines: readonly string[],
): CrashReport | null {
  if (lines.length === 0) return null;
  let app = "";
  let pid: number | null = fallbackPid;
  let summary = "";
  const stack: string[] = [];
  let seenProcess = false;

  for (const raw of lines) {
    const trimmed = raw.trimStart();
    if (!trimmed) continue;
    if (trimmed.startsWith("Process: ")) {
      seenProcess = true;
      const after = trimmed.slice("Process: ".length);
      const pidIdx = after.indexOf(", PID:");
      if (pidIdx >= 0) {
        const pkg = after.slice(0, pidIdx).trim();
        if (pkg) app = pkg;
        const pidTok = after
          .slice(pidIdx + ", PID:".length)
          .trimStart()
          .split(/\s+/)[0];
        if (pidTok && /^\d+$/.test(pidTok)) {
          pid = Number.parseInt(pidTok, 10);
        }
      } else if (after.trim()) {
        app = after.trim();
      }
    } else if (seenProcess && !summary) {
      summary = trimmed;
    }
    if (stack.length < CRASH_STACK_MAX_LINES) {
      stack.push(raw.trimEnd());
    }
  }

  if (!summary) {
    summary = lines[0]?.trim() || "Uncaught Java exception";
  }
  if (!app) app = "unknown";

  return {
    timestampMs: ts,
    app,
    pid,
    summary,
    stack,
    preCrashLogs: [],
  };
}

function finalizeNativeTombstone(
  ts: number,
  lines: readonly string[],
): CrashReport | null {
  if (lines.length === 0) return null;
  let app = "";
  let pid: number | null = null;
  let signalShort = "";
  const abortParts: string[] = [];
  let inAbort = false;
  const stack: string[] = [];

  for (const raw of lines) {
    const trimmed = raw.trimStart();
    if (trimmed.startsWith("Cmdline:")) {
      const candidate = trimmed.slice("Cmdline:".length).trim();
      if (candidate) app = candidate;
    }
    if (trimmed.startsWith("pid: ")) {
      const afterPid = trimmed.slice("pid: ".length);
      const pidTok = afterPid.split(/[,\s]+/).find((s) => s.length > 0);
      if (pidTok && /^\d+$/.test(pidTok)) {
        pid = Number.parseInt(pidTok, 10);
      }
      if (!app) {
        const arrowStart = afterPid.indexOf(">>> ");
        if (arrowStart >= 0) {
          const tail = afterPid.slice(arrowStart + 4);
          const arrowEnd = tail.indexOf(" <<<");
          if (arrowEnd >= 0) {
            const pkg = tail.slice(0, arrowEnd).trim();
            if (pkg) app = pkg;
          }
        }
      }
    }

    if (trimmed.startsWith("signal ")) {
      inAbort = false;
      signalShort = (trimmed.split(",")[0] ?? trimmed).trim();
    } else if (trimmed.startsWith("Abort message:")) {
      const afterAbort = trimmed.slice("Abort message:".length).trim();
      const piece = afterAbort.startsWith("'") ? afterAbort.slice(1) : afterAbort;
      const closed = piece.endsWith("'");
      const clean = (closed ? piece.slice(0, -1) : piece).trim();
      if (clean) abortParts.push(clean);
      inAbort = !closed;
    } else if (inAbort) {
      if (raw.startsWith("    ") && !isNativeRegisterLine(trimmed)) {
        const closed = trimmed.endsWith("'");
        const clean = (closed ? trimmed.slice(0, -1) : trimmed).trim();
        if (clean) abortParts.push(clean);
        if (closed) inAbort = false;
      } else {
        inAbort = false;
      }
    }

    if (!shouldSkipNativeMeta(trimmed) && stack.length < CRASH_STACK_MAX_LINES) {
      stack.push(trimmed);
    }
  }

  if (!app && pid === null && !signalShort && abortParts.length === 0) {
    return null;
  }

  const abortSummary = abortParts.join("; ");
  let summary = "Native crash";
  if (abortSummary && signalShort) {
    summary = `${abortSummary} (${signalShort})`;
  } else if (abortSummary) {
    summary = abortSummary;
  } else if (signalShort) {
    summary = signalShort;
  }

  if (!app) app = "unknown";

  return {
    timestampMs: ts,
    app,
    pid,
    summary,
    stack,
    preCrashLogs: [],
  };
}

function finalizeNativeSignal(
  ts: number,
  entryPid: number,
  msg: string,
): CrashReport {
  let pid: number | null = entryPid;
  const pidMatch = msg.match(/\bpid\s+(\d+)/);
  if (pidMatch) {
    pid = Number.parseInt(pidMatch[1]!, 10);
  }
  const openParen = msg.lastIndexOf("(");
  let app = "unknown";
  if (openParen >= 0 && msg.endsWith(")")) {
    const inner = msg.slice(openParen + 1, -1).trim();
    if (inner) app = inner;
  }
  return {
    timestampMs: ts,
    app,
    pid,
    summary: msg,
    stack: [],
    preCrashLogs: [],
  };
}

export function parseCrashLogcat(
  raw: string,
  sinceEpochMs: number,
): {
  reports: CrashReport[];
  maxEpochMs: number | null;
  hasUnpairedNativeSignal: boolean;
} {
  let maxEpochMs: number | null = null;
  const blocks: RawCrashBlock[] = [];
  const activeJava = new Map<number, number>();
  const activeNative = new Map<number, number>();

  for (const line of raw.split(/\r?\n/)) {
    const entry = parseEpochLogLine(line);
    if (!entry) continue;
    if (entry.epochMs <= sinceEpochMs) continue;
    maxEpochMs = maxEpochMs === null ? entry.epochMs : Math.max(maxEpochMs, entry.epochMs);
    const trimmed = entry.msg.trimStart();

    if (entry.level === "E" && entry.tag === "AndroidRuntime") {
      if (trimmed.startsWith("FATAL EXCEPTION:")) {
        const idx = blocks.length;
        blocks.push({ kind: "java", ts: entry.epochMs, pid: entry.pid, lines: [trimmed] });
        activeJava.set(entry.pid, idx);
      } else if (activeJava.has(entry.pid)) {
        const block = blocks[activeJava.get(entry.pid)!];
        if (block?.kind === "java") block.lines.push(entry.msg);
      } else if (trimmed.startsWith("Process: ")) {
        const idx = blocks.length;
        blocks.push({ kind: "java", ts: entry.epochMs, pid: entry.pid, lines: [trimmed] });
        activeJava.set(entry.pid, idx);
      }
    } else if (entry.level === "F" && entry.tag === "DEBUG") {
      if (trimmed.startsWith("*** *** ***")) {
        const idx = blocks.length;
        blocks.push({ kind: "native_tombstone", ts: entry.epochMs, lines: [entry.msg] });
        activeNative.set(entry.pid, idx);
      } else if (activeNative.has(entry.pid)) {
        const block = blocks[activeNative.get(entry.pid)!];
        if (block?.kind === "native_tombstone") block.lines.push(entry.msg);
      } else if (
        trimmed.startsWith("Build fingerprint:") ||
        trimmed.startsWith("Cmdline:") ||
        trimmed.startsWith("pid: ")
      ) {
        const idx = blocks.length;
        blocks.push({ kind: "native_tombstone", ts: entry.epochMs, lines: [entry.msg] });
        activeNative.set(entry.pid, idx);
      }
    } else if (
      entry.level === "F" &&
      entry.tag === "libc" &&
      trimmed.startsWith("Fatal signal")
    ) {
      blocks.push({
        kind: "native_signal",
        ts: entry.epochMs,
        pid: entry.pid,
        msg: trimmed,
      });
    }
  }

  const tombstonePids = new Set<number>();
  const finalized: Array<{ kind: "primary" | "signal"; report: CrashReport }> = [];

  for (const block of blocks) {
    if (block.kind === "java") {
      const r = finalizeJavaBlock(block.ts, block.pid, block.lines);
      if (r) finalized.push({ kind: "primary", report: r });
    } else if (block.kind === "native_tombstone") {
      const r = finalizeNativeTombstone(block.ts, block.lines);
      if (r) {
        if (r.pid !== null) tombstonePids.add(r.pid);
        finalized.push({ kind: "primary", report: r });
      }
    } else {
      finalized.push({
        kind: "signal",
        report: finalizeNativeSignal(block.ts, block.pid, block.msg),
      });
    }
  }

  let hasUnpairedNativeSignal = false;
  let reports: CrashReport[] = [];
  for (const item of finalized) {
    if (item.kind === "primary") {
      reports.push(item.report);
    } else {
      if (item.report.pid !== null && tombstonePids.has(item.report.pid)) {
        continue;
      }
      hasUnpairedNativeSignal = true;
      reports.push(item.report);
    }
  }

  if (reports.length > MAX_CRASHES_PER_POLL) {
    reports = reports.slice(reports.length - MAX_CRASHES_PER_POLL);
  }

  return { reports, maxEpochMs, hasUnpairedNativeSignal };
}

export function collectPreCrashLogLines(raw: string): string[] {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => {
      const t = l.trimStart();
      return t.length > 0 && !t.startsWith("---------");
    });
  if (lines.length > PRE_CRASH_LOG_LINES) {
    return lines.slice(lines.length - PRE_CRASH_LOG_LINES);
  }
  return lines;
}
