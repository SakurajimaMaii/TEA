import { randomUUID } from "node:crypto";
import {
  combineAbortSignals,
  currentAbortSignal,
  raceWithAbort,
  runWithAbortSignal,
  runWithoutAbortSignal,
} from "./abort.js";
import { AndroidProvider } from "./device/android.js";
import { IosDeviceProvider, IosSimulatorProvider } from "./device/ios/index.js";
import {
  Connection,
  DeviceError,
  DeviceProvider,
  EnvBaseline,
  TargetPlatform,
  basePackageName,
  emptyEnvBaseline,
  formatAnrDetail,
  formatAnrLogFile,
  formatCrashDetail,
  formatCrashLogFile,
  formatWatchdogDetail,
  formatWatchdogLogFile,
  isIosPlatform,
} from "./device/types.js";
import { ObservationState } from "./observation.js";
import { PreflightParams } from "./params.js";
import { RunDir } from "./run-dir.js";
import { formatPageTransition, TimelineBuffer, TimelineEvent } from "./timeline.js";

export interface IssuedShotMeta {
  savedPath: string;
  relPath: string;
  runRelPath: string;
  mimeType: string;
  width: number;
  height: number;
  format: string;
}

export class Session {
  readonly id: string;
  readonly platform: TargetPlatform;
  readonly provider: DeviceProvider;
  readonly connection: Connection;
  readonly runDir: RunDir;
  readonly workspaceDir: string;
  readonly goal: string;
  readonly timeline: TimelineBuffer;
  readonly observation: ObservationState;
  readonly trackedPackages: Set<string>;
  readonly observedPages = new Set<string>();
  readonly warnings: string[];

  currentPage: string | null = null;
  eventBaselinePage: string | null = null;
  private pageObservedEpochMs = 0;
  envBaseline: EnvBaseline = emptyEnvBaseline();
  crashWatermarkMs: number;
  eventWatermarkMs: number;
  clockOffsetMs: number;
  lastUiTreeFinishedAtMs: number | null = null;
  activeRunCodeId: number | null = null;
  closed = false;

  private readonly closeController = new AbortController();
  private readonly issuedShots = new Map<string, IssuedShotMeta>();
  private chain: Promise<unknown> = Promise.resolve();
  private disposePromise: Promise<void> | null = null;

  get currentApp(): string | null {
    return isIosPlatform(this.platform) ? this.currentPage : null;
  }

  constructor(opts: {
    id: string;
    platform: TargetPlatform;
    provider: DeviceProvider;
    connection: Connection;
    runDir: RunDir;
    goal: string;
    trackedPackages: Set<string>;
    epochMs: number;
    warnings: string[];
  }) {
    this.id = opts.id;
    this.platform = opts.platform;
    this.provider = opts.provider;
    this.connection = opts.connection;
    this.runDir = opts.runDir;
    this.workspaceDir = opts.runDir.workspaceRoot;
    this.goal = opts.goal;
    this.trackedPackages = opts.trackedPackages;
    this.warnings = opts.warnings;
    this.timeline = new TimelineBuffer();
    this.observation = new ObservationState();
    this.crashWatermarkMs = opts.epochMs;
    this.eventWatermarkMs = opts.epochMs;
    this.clockOffsetMs = opts.epochMs - Date.now();
  }

  toDeviceEpochMs(hostEpochMs: number): number {
    return Math.max(0, Math.round(hostEpochMs + this.clockOffsetMs));
  }

  estimateDeviceEpochMs(): number {
    return this.toDeviceEpochMs(Date.now());
  }

  private drainProviderBufferedEvents(): TimelineEvent[] {
    if (!this.provider.drainBufferedEvents) return [];
    try {
      return this.provider.drainBufferedEvents(this.connection, (hostMs) =>
        this.toDeviceEpochMs(hostMs),
      );
    } catch {
      return [];
    }
  }

  drainPassiveEvents(runCodeId?: number | null): TimelineEvent[] {
    if (this.closed) return [];
    const events = this.drainProviderBufferedEvents();
    if (events.length === 0) return [];
    events.sort((a, b) => a.epochMs - b.epochMs);
    this.timeline.pushAll(events);
    const traceRunCodeId = runCodeId !== undefined ? runCodeId : this.activeRunCodeId;
    for (const ev of events) {
      this.runDir.appendTrace({
        type: "event",
        ...(traceRunCodeId !== null ? { run_code_id: traceRunCodeId } : {}),
        event_epoch_ms: ev.epochMs,
        kind: ev.kind,
        pkg: ev.pkg,
        component: ev.component,
        detail: ev.detail,
      });
    }
    return events;
  }

  get closeSignal(): AbortSignal {
    return this.closeController.signal;
  }

  recordIssuedShot(imageId: string, meta: IssuedShotMeta): void {
    if (this.closed) return;
    this.issuedShots.set(imageId, meta);
  }

  getIssuedShot(imageId: string): IssuedShotMeta | undefined {
    if (this.closed) return undefined;
    return this.issuedShots.get(imageId);
  }

  close(): Promise<void> {
    if (this.closed) return this.disposePromise ?? Promise.resolve();
    this.closed = true;
    this.issuedShots.clear();
    this.closeController.abort(new Error("Session closed"));
    try {
      const p = runWithoutAbortSignal(() =>
        Promise.resolve(this.provider.dispose?.(this.connection)),
      );
      this.disposePromise = p.catch(() => {});
    } catch {
      this.disposePromise = Promise.resolve();
    }
    return this.disposePromise;
  }

  serialize<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(
        DeviceError.timeout("Operation cancelled before entering device queue."),
      );
    }
    const effectiveSignal = combineAbortSignals(this.closeSignal, signal);
    const runTurn = async (): Promise<T> => {
      if (signal?.aborted) {
        throw DeviceError.timeout("Operation cancelled while waiting in device queue.");
      }
      if (this.closed) {
        throw DeviceError.timeout("Operation cancelled because session closed.");
      }
      return runWithAbortSignal(effectiveSignal, fn);
    };
    const slot = this.chain.then(runTurn, runTurn);
    this.chain = slot.catch(() => {});
    return raceWithAbort(slot, signal, () =>
      DeviceError.timeout("Operation cancelled while waiting in device queue."),
    );
  }

  trackPackage(pkg: string | null | undefined): void {
    if (!pkg) return;
    const base = basePackageName(pkg);
    if (base) {
      this.trackedPackages.add(base);
    }
  }

  /** Update live observed foreground page (Android) or app (iOS) without mutating the transition baseline. */
  observePage(page: string | null | undefined): string | null {
    const normalized = page && page.length > 0 ? page : null;
    this.currentPage = normalized;
    if (normalized !== null) {
      this.observedPages.add(normalized);
      this.pageObservedEpochMs = this.estimateDeviceEpochMs();
    }
    return normalized;
  }

  async refreshPage(): Promise<string | null> {
    const page = await this.provider.page(this.connection);
    const normalized = this.observePage(page);
    if (normalized !== null) {
      this.eventBaselinePage = normalized;
      this.pageObservedEpochMs = 0;
    }
    return normalized;
  }

  async pollDeviceEvents(
    observedLivePage?: string | null,
    runCodeId?: number | null,
    opts?: { skipUiSignals?: boolean },
  ): Promise<{
    newEvents: TimelineEvent[];
    crashes: number;
    anrs: number;
    watchdogs: number;
  }> {
    if (this.closed || currentAbortSignal()?.aborted) {
      return { newEvents: [], crashes: 0, anrs: 0, watchdogs: 0 };
    }
    const prevBaseline = this.eventBaselinePage;
    const signalsPromise = opts?.skipUiSignals
      ? Promise.resolve().then(
          () =>
            this.provider.drainBufferedUiSignals?.(this.connection) ?? {
              nowEpochMs: null,
              keyboardVisible: null,
              events: [],
            },
        )
      : this.provider.uiSignals(this.connection);
    const [crashSettled, sysSettled, signalsSettled] = await Promise.allSettled([
      this.provider.pollCrashes(this.connection, this.crashWatermarkMs),
      this.provider.pollSystemEvents(
        this.connection,
        this.eventWatermarkMs,
        this.trackedPackages,
        prevBaseline,
        this.envBaseline,
      ),
      signalsPromise,
    ]);
    if (this.closed || currentAbortSignal()?.aborted) {
      return { newEvents: [], crashes: 0, anrs: 0, watchdogs: 0 };
    }

    const crashResult =
      crashSettled.status === "fulfilled"
        ? crashSettled.value
        : { reports: [], maxEpochMs: null };
    const sysBatch =
      sysSettled.status === "fulfilled"
        ? sysSettled.value
        : {
            events: [],
            anrs: [],
            watchdogs: [],
            maxEpochMs: null,
            updatedEnv: this.envBaseline,
            discoveredPackages: [],
          };
    const signals =
      signalsSettled.status === "fulfilled"
        ? signalsSettled.value
        : { nowEpochMs: null, keyboardVisible: null, events: [] };

    if (signals.nowEpochMs !== null && Number.isFinite(signals.nowEpochMs)) {
      this.clockOffsetMs = signals.nowEpochMs - Date.now();
    }

    if (crashResult.maxEpochMs !== null && crashResult.maxEpochMs > this.crashWatermarkMs) {
      this.crashWatermarkMs = crashResult.maxEpochMs;
    }
    if (sysBatch.maxEpochMs !== null && sysBatch.maxEpochMs > this.eventWatermarkMs) {
      this.eventWatermarkMs = sysBatch.maxEpochMs;
    }

    const prevOrientation = this.envBaseline.orientation;
    this.envBaseline = sysBatch.updatedEnv;
    if (!isIosPlatform(this.platform)) {
      for (const pkg of sysBatch.discoveredPackages) {
        this.trackPackage(pkg);
      }
    }

    const collected: TimelineEvent[] = [];
    const logByEvent = new WeakMap<TimelineEvent, string>();

    for (const crash of crashResult.reports) {
      const { relPath, runRelPath } = this.runDir.saveCrashLog(formatCrashLogFile(crash));
      const ev: TimelineEvent = {
        epochMs: crash.timestampMs,
        kind: "crash",
        pkg: basePackageName(crash.app),
        component: null,
        pid: crash.pid,
        detail: `${crash.summary} (${formatCrashDetail(crash, relPath)})`,
      };
      logByEvent.set(ev, runRelPath);
      collected.push(ev);
    }

    for (const anr of sysBatch.anrs) {
      const { relPath, runRelPath } = this.runDir.saveAnrLog(formatAnrLogFile(anr));
      const ev: TimelineEvent = {
        epochMs: anr.timestampMs,
        kind: "anr",
        pkg: basePackageName(anr.app),
        component: null,
        pid: anr.pid,
        detail: formatAnrDetail(anr, relPath),
      };
      logByEvent.set(ev, runRelPath);
      collected.push(ev);
    }

    const watchdogs = sysBatch.watchdogs ?? [];
    for (const wd of watchdogs) {
      const { relPath, runRelPath } = this.runDir.saveWatchdogLog(formatWatchdogLogFile(wd));
      const ev: TimelineEvent = {
        epochMs: wd.timestampMs,
        kind: "watchdog",
        pkg: basePackageName(wd.app),
        component: null,
        pid: wd.pid,
        detail: formatWatchdogDetail(wd, relPath),
      };
      logByEvent.set(ev, runRelPath);
      collected.push(ev);
    }

    const bufferedEvents = this.drainProviderBufferedEvents();
    collected.push(...sysBatch.events, ...signals.events, ...bufferedEvents);
    collected.sort((a, b) => a.epochMs - b.epochMs);

    if (
      (prevOrientation !== null &&
        sysBatch.updatedEnv.orientation !== null &&
        sysBatch.updatedEnv.orientation !== prevOrientation) ||
      collected.some((ev) => ev.kind === "orientation_changed")
    ) {
      this.observation.clearGeometry();
    }

    if (isIosPlatform(this.platform)) {
      const signalApp =
        typeof signals.activeApp === "string" && signals.activeApp.trim().length > 0
          ? signals.activeApp.trim()
          : null;
      const liveApp =
        signalApp ??
        (observedLivePage && observedLivePage.length > 0
          ? observedLivePage
          : this.currentPage && this.currentPage.length > 0
            ? this.currentPage
            : null);

      if (liveApp) {
        this.observedPages.add(liveApp);
      }

      let lastApp = prevBaseline;
      let lastAppEventEpochMs = 0;
      for (const ev of collected) {
        if (ev.kind === "app_changed" && ev.component) {
          this.observedPages.add(ev.component);
          lastApp = ev.component;
          if (ev.epochMs > lastAppEventEpochMs) {
            lastAppEventEpochMs = ev.epochMs;
          }
        }
      }

      if (liveApp && prevBaseline !== null && liveApp !== lastApp) {
        const synthesizedEpochMs =
          this.pageObservedEpochMs > lastAppEventEpochMs
            ? this.pageObservedEpochMs
            : (signals.nowEpochMs ?? this.estimateDeviceEpochMs());
        collected.push({
          epochMs: synthesizedEpochMs,
          kind: "app_changed",
          pkg: basePackageName(liveApp),
          component: liveApp,
          pid: null,
          detail: formatPageTransition(lastApp, liveApp),
        });
        lastApp = liveApp;
        collected.sort((a, b) => a.epochMs - b.epochMs);
      }

      if (liveApp) {
        this.eventBaselinePage = liveApp;
        this.currentPage = liveApp;
      } else if (lastApp) {
        this.eventBaselinePage = lastApp;
        this.currentPage = lastApp;
      }
      this.pageObservedEpochMs = 0;
    } else {
      let lastKnownEventPage = prevBaseline;
      let lastPageEventEpochMs = 0;
      for (const ev of collected) {
        if (ev.kind === "page_changed" && ev.component) {
          this.observedPages.add(ev.component);
          lastKnownEventPage = ev.component;
          if (ev.epochMs > lastPageEventEpochMs) {
            lastPageEventEpochMs = ev.epochMs;
          }
        }
      }

      const liveTarget =
        observedLivePage && observedLivePage.length > 0
          ? observedLivePage
          : this.currentPage && this.currentPage.length > 0
            ? this.currentPage
            : null;
      if (
        liveTarget &&
        prevBaseline !== null &&
        liveTarget !== lastKnownEventPage &&
        this.pageObservedEpochMs > lastPageEventEpochMs
      ) {
        const slashIdx = liveTarget.indexOf("/");
        const rawPkg = slashIdx > 0 ? liveTarget.slice(0, slashIdx) : liveTarget;
        collected.push({
          epochMs: this.pageObservedEpochMs,
          kind: "page_changed",
          pkg: basePackageName(rawPkg),
          component: liveTarget,
          pid: null,
          detail: formatPageTransition(lastKnownEventPage, liveTarget),
        });
        this.observedPages.add(liveTarget);
        lastKnownEventPage = liveTarget;
        collected.sort((a, b) => a.epochMs - b.epochMs);
      }

      if (lastKnownEventPage) {
        this.eventBaselinePage = lastKnownEventPage;
        this.currentPage = lastKnownEventPage;
      } else if (this.eventBaselinePage === null && liveTarget) {
        this.eventBaselinePage = liveTarget;
      }
      this.pageObservedEpochMs = 0;
    }

    this.timeline.pushAll(collected);
    const traceRunCodeId = runCodeId !== undefined ? runCodeId : this.activeRunCodeId;
    for (const ev of collected) {
      const log = logByEvent.get(ev);
      this.runDir.appendTrace({
        type: "event",
        ...(traceRunCodeId !== null ? { run_code_id: traceRunCodeId } : {}),
        event_epoch_ms: ev.epochMs,
        kind: ev.kind,
        pkg: ev.pkg,
        component: ev.component,
        detail: ev.detail,
        ...(log ? { log } : {}),
      });
    }
    return {
      newEvents: collected,
      crashes: crashResult.reports.length,
      anrs: sysBatch.anrs.length,
      watchdogs: watchdogs.length,
    };
  }
}

export function createDefaultProvider(platform: TargetPlatform): DeviceProvider {
  switch (platform) {
    case "android":
      return new AndroidProvider();
    case "ios-simulator":
      return new IosSimulatorProvider();
    case "ios-device":
      return new IosDeviceProvider();
    default:
      throw DeviceError.failure(
        "invalid_argument",
        `Unsupported target platform: ${String(platform)}`,
      );
  }
}

export class SessionManager {
  private active: Session | null = null;
  private pendingReplacedRunDir: string | null = null;
  private startChain: Promise<void> = Promise.resolve();
  private readonly providerFactory: (platform: TargetPlatform) => DeviceProvider;

  constructor(
    providerFactory: (platform: TargetPlatform) => DeviceProvider = (platform) =>
      createDefaultProvider(platform),
  ) {
    this.providerFactory = providerFactory;
  }

  async start(
    params: Omit<PreflightParams, "platform"> & { platform: TargetPlatform },
    signal?: AbortSignal,
    hooks?: {
      onReplaced?: (replacedRunDir: string, signal?: AbortSignal) => Promise<void> | void;
    },
  ): Promise<{
    session: Session;
    replacedRunDir: string | null;
  }> {
    if (signal?.aborted) {
      throw DeviceError.timeout("Preflight cancelled before starting session.");
    }
    const runTurn = async (): Promise<{
      session: Session;
      replacedRunDir: string | null;
    }> => {
      if (signal?.aborted) {
        throw DeviceError.timeout("Preflight cancelled before starting session.");
      }
      const platform: TargetPlatform = params.platform;
      RunDir.resolveRoot(params.workspace_root);
      const provider = this.providerFactory(platform);

      let replacedRunDir: string | null = this.pendingReplacedRunDir;
      if (this.active && !this.active.closed) {
        const prev = this.active;
        this.active = null;
        replacedRunDir = prev.runDir.relative;
        this.pendingReplacedRunDir = replacedRunDir;
        prev.runDir.appendTrace({
          type: "session_end",
          reason: "replaced",
        });
        await prev.close();
        await hooks?.onReplaced?.(replacedRunDir, signal);
      }
      if (signal?.aborted) {
        throw DeviceError.timeout("Preflight cancelled before starting session.");
      }

      return runWithAbortSignal(signal, async () => {
        const prepareResult = await provider.prepare(params.device ?? null);
        const connection = prepareResult.connection;
        const disposePrepared = async () => {
          try {
            await runWithoutAbortSignal(() =>
              Promise.resolve(provider.dispose?.(connection)),
            );
          } catch {
            // Best-effort cleanup
          }
        };

        if (signal?.aborted) {
          await disposePrepared();
          throw DeviceError.timeout("Preflight cancelled.");
        }

        const warnings = [...prepareResult.warnings];

        let epochMs: number;
        try {
          epochMs = (await provider.deviceEpochMs(connection)) ?? Date.now();
        } catch (err) {
          await disposePrepared();
          throw err;
        }
        if (signal?.aborted) {
          await disposePrepared();
          throw DeviceError.timeout("Preflight cancelled.");
        }
        let runDir: RunDir;
        try {
          runDir = RunDir.create(params.workspace_root);
        } catch (err) {
          await disposePrepared();
          throw err;
        }
        const session = new Session({
          id: randomUUID(),
          platform,
          provider,
          connection,
          runDir,
          goal: params.goal,
          trackedPackages: new Set<string>(),
          epochMs,
          warnings,
        });

        try {
          await session.refreshPage();
        } catch (err) {
          if (signal?.aborted) {
            await session.close();
            throw DeviceError.timeout("Preflight cancelled.");
          }
          // Non-fatal at startup
        }

        if (signal?.aborted) {
          await session.close();
          throw DeviceError.timeout("Preflight cancelled.");
        }
        this.active = session;
        this.pendingReplacedRunDir = null;
        return { session, replacedRunDir };
      });
    };

    const slot = this.startChain.then(runTurn, runTurn);
    this.startChain = slot.then(
      () => {},
      () => {},
    );
    return raceWithAbort(slot, signal, () =>
      DeviceError.timeout("Preflight cancelled."),
    );
  }

  getActive(): Session | null {
    if (!this.active || this.active.closed) return null;
    return this.active;
  }

  requireActive(): Session {
    const s = this.getActive();
    if (!s) {
      throw new DeviceError(
        "command",
        "session_missing",
        "No active device session. Call preflight first.",
      );
    }
    return s;
  }

  stop(): boolean {
    this.pendingReplacedRunDir = null;
    if (!this.active || this.active.closed) {
      this.active = null;
      return false;
    }
    void this.active.close();
    this.active = null;
    return true;
  }

  async stopAsync(): Promise<boolean> {
    this.pendingReplacedRunDir = null;
    if (!this.active || this.active.closed) {
      this.active = null;
      return false;
    }
    const target = this.active;
    this.active = null;
    await target.close();
    return true;
  }
}
