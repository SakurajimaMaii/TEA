import {
  readFile as nodeReadFile,
  readdir as nodeReadDir,
  stat as nodeStat,
} from "node:fs/promises";
import path from "node:path";
import {
  Connection,
  CrashReport,
  WatchdogReport,
} from "../types.js";
import { asRecord, asTextOutput, nonEmptyString, parseJsonObject } from "./process.js";

const CRASH_STACK_MAX_LINES = 80;
const MAX_REPORTS_PER_POLL = 3;
const MAX_IPS_FILES_PER_SCAN = 50;
const MAX_IPS_PARSE_CACHE_ENTRIES = 200;
const WATCHDOG_CODE_DECIMAL = 0x8badf00d; // 2343432205

export type ParsedIpsDiagnostic =
  | {
      kind: "crash";
      simulatorUdid: string | null;
      platform: number | null;
      osVersion: string | null;
      report: CrashReport;
    }
  | {
      kind: "watchdog";
      simulatorUdid: string | null;
      platform: number | null;
      osVersion: string | null;
      report: WatchdogReport;
    };

export type ParsedIpsReport = ParsedIpsDiagnostic;

export interface IpsDiagnosticsScannerOptions {
  expectedPlatformCode: 7 | 2;
  fallbackCrashSummary?: string;
  resolveReportsDir: (c: Connection) => string | Promise<string>;
  matchesConnection?: (diag: ParsedIpsReport, c: Connection) => boolean;
  excludedApps?: (c: Connection) => ReadonlySet<string> | undefined;
  readDir?: (dirPath: string) => Promise<string[]>;
  readFile?: (filePath: string, encoding?: BufferEncoding) => Promise<string | Buffer>;
  stat?: (filePath: string) => Promise<{
    isFile(): boolean;
    isDirectory(): boolean;
    mtimeMs: number;
  }>;
}

/**
 * Returns true if `app` belongs to TEA's own iOS helper / XCTest runner (or any
 * caller-supplied helper bundle IDs), so helper diagnostics never masquerade as
 * target-app crashes or watchdogs.
 */
export function isTeaHelperAppId(
  app: string,
  extraExcluded?: ReadonlySet<string>,
): boolean {
  const normalized = app.trim().toLowerCase();
  if (!normalized) return false;
  if (
    normalized === "dev.tea.helper" ||
    normalized.startsWith("dev.tea.helper.") ||
    normalized === "dev.tea.ioshelper" ||
    normalized.startsWith("dev.tea.ioshelper.") ||
    normalized.endsWith(".xctrunner")
  ) {
    return true;
  }
  if (extraExcluded && extraExcluded.size > 0) {
    if (extraExcluded.has(app.trim())) return true;
    for (const item of extraExcluded) {
      if (item.trim().toLowerCase() === normalized) {
        return true;
      }
    }
  }
  return false;
}

function parseIpsTimestampMs(raw: unknown): number | null {
  const str = nonEmptyString(raw);
  if (!str) return null;

  const appleMatch =
    /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:\s*([+-]\d{2}):?(\d{2})|Z)?$/i.exec(
      str,
    );
  if (appleMatch) {
    const datePart = appleMatch[1]!;
    const timePart = appleMatch[2]!;
    const rawFrac = appleMatch[3] ?? "";
    const msPart = rawFrac ? rawFrac.slice(0, 3).padEnd(3, "0") : "000";
    const tz =
      appleMatch[4] && appleMatch[5]
        ? `${appleMatch[4]}:${appleMatch[5]}`
        : "Z";
    const iso = `${datePart}T${timePart}.${msPart}${tz}`;
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }

  const direct = Date.parse(str);
  return Number.isFinite(direct) ? Math.trunc(direct) : null;
}

function containsWatchdogCode(val: unknown): boolean {
  if (typeof val === "number") {
    return val === WATCHDOG_CODE_DECIMAL;
  }
  if (typeof val === "string") {
    return val.toLowerCase().includes("8badf00d");
  }
  if (Array.isArray(val)) {
    return val.some((item) => containsWatchdogCode(item));
  }
  return false;
}

function formatIpsFrames(
  frames: unknown,
  usedImages: readonly (Record<string, unknown> | null)[],
  prefix?: string,
): string[] {
  if (!Array.isArray(frames)) return [];
  const lines: string[] = [];
  if (prefix && frames.length > 0) {
    lines.push(prefix);
  }
  for (let i = 0; i < frames.length && lines.length < CRASH_STACK_MAX_LINES; i += 1) {
    const f = asRecord(frames[i]);
    if (!f) continue;
    const imgIdx =
      typeof f.imageIndex === "number" && Number.isInteger(f.imageIndex)
        ? f.imageIndex
        : -1;
    const imgRec = imgIdx >= 0 ? (usedImages[imgIdx] ?? undefined) : undefined;
    const imgName =
      nonEmptyString(imgRec?.name) ??
      (nonEmptyString(imgRec?.path) ? path.basename(String(imgRec!.path)) : null) ??
      `image#${imgIdx >= 0 ? imgIdx : "?"}`;
    const sym =
      nonEmptyString(f.symbol) ??
      (typeof f.imageOffset === "number" ? `0x${f.imageOffset.toString(16)}` : "?");
    const loc = typeof f.symbolLocation === "number" ? ` + ${f.symbolLocation}` : "";
    lines.push(`${i} ${imgName} ${sym}${loc}`);
  }
  return lines;
}

function extractIpsStack(payload: Record<string, unknown>): string[] {
  const usedImages: readonly (Record<string, unknown> | null)[] = Array.isArray(payload.usedImages)
    ? payload.usedImages.map((item) => asRecord(item))
    : [];

  const out: string[] = [];
  const lastEx = formatIpsFrames(
    payload.lastExceptionBacktrace,
    usedImages,
    "--- Last Exception Backtrace ---",
  );
  out.push(...lastEx);

  if (Array.isArray(payload.threads) && out.length < CRASH_STACK_MAX_LINES) {
    const threads = payload.threads
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => item !== null);
    const faultingIdx =
      typeof payload.faultingThread === "number" && Number.isInteger(payload.faultingThread)
        ? payload.faultingThread
        : -1;
    const targetThread =
      threads.find((t) => t.triggered === true) ??
      (faultingIdx >= 0 ? threads[faultingIdx] : undefined) ??
      threads[0];
    if (targetThread) {
      const threadHeader =
        typeof targetThread.queue === "string" && targetThread.queue
          ? `--- Triggered Thread (${targetThread.queue}) ---`
          : "--- Triggered Thread ---";
      const remaining = CRASH_STACK_MAX_LINES - out.length;
      out.push(
        ...formatIpsFrames(targetThread.frames, usedImages, threadHeader).slice(0, remaining),
      );
    }
  }
  return out;
}

function extractIpsAsiLines(payload: Record<string, unknown>): string[] {
  const asi = asRecord(payload.asi);
  if (!asi) return [];
  const lines: string[] = [];
  for (const [lib, msgs] of Object.entries(asi)) {
    if (!Array.isArray(msgs)) continue;
    for (const msg of msgs) {
      const text = nonEmptyString(msg);
      if (text) {
        lines.push(`[${lib}] ${text}`);
      }
    }
  }
  return lines;
}

/**
 * Parses an Apple `.ips` diagnostic file (standard 2-part header+payload JSON, or
 * single JSON payload) into either a normal `CrashReport` or a `0x8badf00d`
 * `WatchdogReport`, preventing double-reporting.
 */
export function parseIpsDiagnosticReport(
  rawContent: string,
  opts?: number | { fallbackEpochMs?: number; fallbackSummary?: string },
): ParsedIpsReport | null {
  const fallbackEpochMs = typeof opts === "number" ? opts : opts?.fallbackEpochMs;
  const fallbackSummary =
    (typeof opts === "object" && opts !== null ? opts.fallbackSummary : undefined) ??
    "iOS crash";

  const trimmed = rawContent.trim();
  if (!trimmed) return null;

  let header: Record<string, unknown> = {};
  let payload: Record<string, unknown> | null = null;

  const firstNewline = trimmed.indexOf("\n");
  if (firstNewline >= 0) {
    const firstLine = trimmed.slice(0, firstNewline).trim();
    const rest = trimmed.slice(firstNewline + 1).trim();
    const parsedHeader = parseJsonObject(firstLine);
    const parsedPayload = parseJsonObject(rest);
    if (parsedHeader && parsedPayload) {
      header = parsedHeader;
      payload = parsedPayload;
    }
  }

  if (!payload) {
    const single = parseJsonObject(trimmed);
    if (!single) return null;
    payload = single;
    header = single;
  }

  const timestampMs =
    parseIpsTimestampMs(payload.captureTime) ??
    parseIpsTimestampMs(header.timestamp) ??
    parseIpsTimestampMs(payload.timestamp) ??
    (typeof fallbackEpochMs === "number" && Number.isFinite(fallbackEpochMs) && fallbackEpochMs > 0
      ? Math.trunc(fallbackEpochMs)
      : null);
  if (timestampMs === null) return null;

  const bundleInfo = asRecord(payload.bundleInfo);
  const app =
    nonEmptyString(bundleInfo?.CFBundleIdentifier) ??
    nonEmptyString(header.bundleID) ??
    nonEmptyString(header.app_name) ??
    nonEmptyString(payload.procName) ??
    nonEmptyString(header.name) ??
    "unknown";

  const pid =
    typeof payload.pid === "number" && Number.isFinite(payload.pid)
      ? Math.trunc(payload.pid)
      : null;

  const procPath = nonEmptyString(payload.procPath);
  const udidMatch = procPath ? /\/CoreSimulator\/Devices\/([A-Za-z0-9-]+)\//.exec(procPath) : null;
  const simulatorUdid = udidMatch?.[1] ?? null;

  const platform =
    typeof header.platform === "number"
      ? header.platform
      : typeof payload.platform === "number"
        ? payload.platform
        : null;
  const osVersion =
    nonEmptyString(header.os_version) ?? nonEmptyString(payload.os_version) ?? null;

  const termination = asRecord(payload.termination);
  const exception = asRecord(payload.exception);
  const stack = extractIpsStack(payload);
  const asiLines = extractIpsAsiLines(payload);

  const isWatchdog =
    containsWatchdogCode(termination?.code) ||
    containsWatchdogCode(termination?.codes) ||
    containsWatchdogCode(termination?.reason) ||
    containsWatchdogCode(termination?.reasons) ||
    containsWatchdogCode(exception?.codes) ||
    containsWatchdogCode(exception?.rawCodes);

  if (isWatchdog) {
    const reasonParts: string[] = [];
    if (Array.isArray(termination?.reasons)) {
      for (const r of termination.reasons) {
        const s = nonEmptyString(r);
        if (s) reasonParts.push(s);
      }
    }
    const termReason = nonEmptyString(termination?.reason);
    if (termReason && !reasonParts.includes(termReason)) {
      reasonParts.push(termReason);
    }
    const indicator = nonEmptyString(termination?.indicator);
    if (indicator && !reasonParts.includes(indicator)) {
      reasonParts.push(indicator);
    }
    const reason =
      reasonParts.join("; ") ||
      nonEmptyString(exception?.type) ||
      "Watchdog termination (0x8badf00d)";

    return {
      kind: "watchdog",
      simulatorUdid,
      platform,
      osVersion,
      report: {
        timestampMs,
        app,
        pid,
        terminationCode: "0x8badf00d",
        reason,
        stack,
      },
    };
  }

  const exType = nonEmptyString(exception?.type);
  const exSig = nonEmptyString(exception?.signal);
  const termInd = nonEmptyString(termination?.indicator);
  const summaryParts = [
    exType && exSig ? `${exType} (${exSig})` : (exType ?? exSig ?? null),
    termInd,
    asiLines[0] ?? null,
  ].filter((part): part is string => Boolean(part));
  const summary = summaryParts.join(" — ") || fallbackSummary;

  return {
    kind: "crash",
    simulatorUdid,
    platform,
    osVersion,
    report: {
      timestampMs,
      app,
      pid,
      summary,
      stack,
      preCrashLogs: asiLines,
    },
  };
}

export class IpsDiagnosticsScanner {
  private readonly opts: IpsDiagnosticsScannerOptions;
  private readonly readDirImpl: (dirPath: string) => Promise<string[]>;
  private readonly readFileImpl: (
    filePath: string,
    encoding?: BufferEncoding,
  ) => Promise<string | Buffer>;
  private readonly statImpl: (filePath: string) => Promise<{
    isFile(): boolean;
    isDirectory(): boolean;
    mtimeMs: number;
  }>;
  private readonly fallbackCrashSummary: string;
  private readonly inFlightScans = new WeakMap<Connection, Promise<ParsedIpsReport[]>>();
  private readonly parseCache = new Map<
    string,
    { mtimeMs: number; diag: ParsedIpsReport | null }
  >();

  constructor(opts: IpsDiagnosticsScannerOptions) {
    this.opts = opts;
    this.readDirImpl = opts.readDir ?? ((dirPath) => nodeReadDir(dirPath));
    this.readFileImpl =
      opts.readFile ??
      ((filePath, encoding) =>
        encoding ? nodeReadFile(filePath, encoding) : nodeReadFile(filePath));
    this.statImpl = opts.stat ?? ((filePath) => nodeStat(filePath));
    this.fallbackCrashSummary =
      opts.fallbackCrashSummary ??
      (opts.expectedPlatformCode === 7 ? "iOS Simulator crash" : "iOS Device crash");
  }

  private matchesExpectedPlatform(diag: ParsedIpsReport, c: Connection): boolean {
    if (this.opts.matchesConnection && !this.opts.matchesConnection(diag, c)) {
      return false;
    }
    if (this.opts.expectedPlatformCode === 2) {
      if (diag.simulatorUdid !== null) return false;
      if (diag.platform !== null) {
        return diag.platform === 2;
      }
      if (diag.osVersion !== null && /^macOS\b/i.test(diag.osVersion)) {
        return false;
      }
      return true;
    }
    // expectedPlatformCode === 7 (iOS Simulator)
    if (diag.simulatorUdid !== null) {
      return diag.platform === null || diag.platform === 7;
    }
    if (diag.platform !== null) {
      return diag.platform === 7;
    }
    if (diag.osVersion !== null && /^macOS\b/i.test(diag.osVersion)) {
      return false;
    }
    return true;
  }

  private scan(c: Connection): Promise<ParsedIpsReport[]> {
    const existing = this.inFlightScans.get(c);
    if (existing) {
      return existing;
    }
    const promise = this.performScan(c).finally(() => {
      if (this.inFlightScans.get(c) === promise) {
        this.inFlightScans.delete(c);
      }
    });
    this.inFlightScans.set(c, promise);
    return promise;
  }

  private async performScan(c: Connection): Promise<ParsedIpsReport[]> {
    const diagDir = await this.opts.resolveReportsDir(c);
    let files: string[];
    try {
      files = await this.readDirImpl(diagDir);
    } catch {
      return [];
    }

    const ipsNames = files.filter((name) => name.toLowerCase().endsWith(".ips"));
    const statted: Array<{ fileName: string; fullPath: string; mtimeMs: number }> = [];
    for (const fileName of ipsNames) {
      const fullPath = path.join(diagDir, fileName);
      try {
        const st = await this.statImpl(fullPath);
        if (!st.isFile()) continue;
        statted.push({ fileName, fullPath, mtimeMs: st.mtimeMs });
      } catch {
        continue;
      }
    }
    statted.sort((a, b) =>
      a.mtimeMs !== b.mtimeMs ? a.mtimeMs - b.mtimeMs : a.fileName.localeCompare(b.fileName),
    );
    const recent = statted.slice(-MAX_IPS_FILES_PER_SCAN);

    const excludedApps = this.opts.excludedApps?.(c);
    const parsedList: ParsedIpsReport[] = [];
    for (const { fullPath, mtimeMs } of recent) {
      let diag: ParsedIpsReport | null;
      const cached = this.parseCache.get(fullPath);
      if (cached && cached.mtimeMs === mtimeMs) {
        this.parseCache.delete(fullPath);
        this.parseCache.set(fullPath, cached);
        diag = cached.diag;
      } else {
        let raw: string;
        try {
          raw = asTextOutput(await this.readFileImpl(fullPath, "utf8"));
        } catch {
          continue;
        }
        diag = parseIpsDiagnosticReport(raw, {
          fallbackEpochMs: mtimeMs,
          fallbackSummary: this.fallbackCrashSummary,
        });
        this.parseCache.delete(fullPath);
        this.parseCache.set(fullPath, { mtimeMs, diag });
        if (this.parseCache.size > MAX_IPS_PARSE_CACHE_ENTRIES) {
          const oldest = this.parseCache.keys().next().value;
          if (oldest !== undefined) {
            this.parseCache.delete(oldest);
          }
        }
      }

      if (!diag) continue;
      if (!this.matchesExpectedPlatform(diag, c)) continue;
      if (isTeaHelperAppId(diag.report.app, excludedApps)) continue;
      parsedList.push(diag);
    }

    parsedList.sort((a, b) => a.report.timestampMs - b.report.timestampMs);
    return parsedList;
  }

  async pollCrashes(
    c: Connection,
    sinceEpochMs: number,
  ): Promise<{ reports: CrashReport[]; maxEpochMs: number | null }> {
    const diagnostics = await this.scan(c);
    const crashes = diagnostics
      .filter(
        (d): d is Extract<ParsedIpsReport, { kind: "crash" }> =>
          d.kind === "crash" && d.report.timestampMs > sinceEpochMs,
      )
      .map((d) => d.report);

    if (crashes.length === 0) {
      return { reports: [], maxEpochMs: null };
    }
    const maxEpochMs = crashes.reduce(
      (max, r) => Math.max(max, r.timestampMs),
      crashes[0]!.timestampMs,
    );
    const bounded =
      crashes.length > MAX_REPORTS_PER_POLL
        ? crashes.slice(crashes.length - MAX_REPORTS_PER_POLL)
        : crashes;
    return { reports: bounded, maxEpochMs };
  }

  async pollWatchdogs(
    c: Connection,
    sinceEpochMs: number,
  ): Promise<{ reports: WatchdogReport[]; maxEpochMs: number | null }> {
    const diagnostics = await this.scan(c);
    const watchdogs = diagnostics
      .filter(
        (d): d is Extract<ParsedIpsReport, { kind: "watchdog" }> =>
          d.kind === "watchdog" && d.report.timestampMs > sinceEpochMs,
      )
      .map((d) => d.report);

    if (watchdogs.length === 0) {
      return { reports: [], maxEpochMs: null };
    }
    const maxEpochMs = watchdogs.reduce(
      (max, w) => Math.max(max, w.timestampMs),
      watchdogs[0]!.timestampMs,
    );
    const bounded =
      watchdogs.length > MAX_REPORTS_PER_POLL
        ? watchdogs.slice(watchdogs.length - MAX_REPORTS_PER_POLL)
        : watchdogs;
    return { reports: bounded, maxEpochMs };
  }
}
