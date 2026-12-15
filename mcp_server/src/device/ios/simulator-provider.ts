import {
  readFile as nodeReadFile,
  readdir as nodeReadDir,
  stat as nodeStat,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { abortableSleep, currentAbortSignal } from "../../abort.js";
import type { Frame } from "../../observation.js";
import { type PressKey, validateOpenUrl } from "../../params.js";
import type { AppInfo } from "../../reply.js";
import {
  AccessibilityReadinessResult,
  Connection,
  CrashReport,
  DeviceError,
  DeviceEventBatch,
  DeviceOp,
  DeviceProvider,
  DisplayMetrics,
  EnvBaseline,
  FindElementsCaptureResult,
  PlatformCapabilities,
  PrepareResult,
  ProviderRuntimeInfo,
  TransientWaitResult,
  TreeCaptureResult,
  UiSignals,
  helperSetupRequiredError,
} from "../types.js";
import { parsePlistXml } from "./device/resigner.js";
import {
  IosHelperClient,
  IosHelperConnection,
  iosCapabilities,
} from "./helper-client.js";
import { IpsDiagnosticsScanner } from "./ips.js";
import {
  ExecFileOptions,
  ExecFileResult,
  IosSpawnedProcess,
  SpawnOptions,
  asRecord,
  asTextOutput,
  defaultAllocatePort,
  defaultExecFile,
  defaultSpawn,
  execFailureDetail,
  nonEmptyString,
  parseJsonObject,
  terminateRunner,
} from "./process.js";
import {
  SIMULATOR_RUNNER_BUNDLE_ID,
  findReadySimulatorXctestrun,
} from "./simulator-build.js";

export interface IosSimulatorConnection extends IosHelperConnection {
  runnerProcess?: IosSpawnedProcess;
}

export interface IosPrepareResult extends PrepareResult {
  connection: IosSimulatorConnection;
}

export interface IosSimDeps {
  execFile: (
    file: string,
    args: readonly string[],
    opts?: ExecFileOptions,
  ) => Promise<ExecFileResult>;
  spawn: (
    command: string,
    args: readonly string[],
    opts?: SpawnOptions,
  ) => IosSpawnedProcess;
  fetch: typeof globalThis.fetch;
  readDir: (dirPath: string) => Promise<string[]>;
  readFile: (filePath: string, encoding?: BufferEncoding) => Promise<string | Buffer>;
  stat: (filePath: string) => Promise<{
    isFile(): boolean;
    isDirectory(): boolean;
    mtimeMs: number;
  }>;
  allocatePort: () => Promise<number>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  nowMs?: () => number;
  homeDir?: () => string;
  arch?: () => string;
  env?: () => NodeJS.ProcessEnv;
  helperRootDir?: () => string;
}

export interface BootedSimulator {
  udid: string;
  name: string;
  runtime: string;
  state: string;
  isAvailable: boolean;
}

function createDefaultDeps(): IosSimDeps {
  return {
    execFile: defaultExecFile,
    spawn: defaultSpawn,
    fetch: globalThis.fetch,
    readDir: (dirPath) => nodeReadDir(dirPath),
    readFile: (filePath, encoding) =>
      encoding ? nodeReadFile(filePath, encoding) : nodeReadFile(filePath),
    stat: (filePath) => nodeStat(filePath),
    allocatePort: defaultAllocatePort,
    sleep: (ms, signal) =>
      abortableSleep(ms, signal, () => DeviceError.timeout("Device operation cancelled.")),
    nowMs: () => Date.now(),
    homeDir: () => os.homedir(),
    arch: () => process.arch,
    env: () => process.env,
  };
}

/**
 * Parses `xcrun simctl list devices booted --json` output into booted, available simulators.
 */
export function parseBootedSimulators(rawJson: string): BootedSimulator[] {
  const parsed = parseJsonObject(rawJson);
  const devicesObj = parsed ? asRecord(parsed.devices) : null;
  if (!devicesObj) {
    throw DeviceError.command("xcrun simctl returned invalid device JSON.");
  }

  const seen = new Set<string>();
  const out: BootedSimulator[] = [];
  for (const [runtime, entries] of Object.entries(devicesObj)) {
    if (!Array.isArray(entries)) continue;
    for (const item of entries) {
      const rec = asRecord(item);
      if (!rec) continue;
      const udid = nonEmptyString(rec.udid);
      const state = nonEmptyString(rec.state) ?? "";
      const isAvailable = rec.isAvailable !== false;
      if (!udid || state.toLowerCase() !== "booted" || !isAvailable) continue;
      if (seen.has(udid)) continue;
      seen.add(udid);
      out.push({
        udid,
        name: nonEmptyString(rec.name) ?? "Simulator",
        runtime,
        state,
        isAvailable,
      });
    }
  }
  return out;
}

/**
 * Parses JSON produced by `xcrun simctl listapps <udid> | plutil -convert json -o - -`
 * into platform-neutral `{ appId, name }` records (never populating `entries`).
 */
export function parseSimctlAppsPlistJson(
  rawJson: string,
  includeSystemApps: boolean,
): AppInfo[] {
  const parsed = parseJsonObject(rawJson);
  if (!parsed) {
    throw DeviceError.command(
      "xcrun simctl listapps returned invalid application inventory JSON.",
    );
  }

  const apps: AppInfo[] = [];
  const seen = new Set<string>();

  for (const [key, val] of Object.entries(parsed)) {
    const rec = asRecord(val);
    if (!rec) continue;
    const appType = nonEmptyString(rec.ApplicationType);
    if (!includeSystemApps && appType?.toLowerCase() === "system") {
      continue;
    }
    const appId = nonEmptyString(rec.CFBundleIdentifier) ?? nonEmptyString(key);
    if (
      !appId ||
      /\s/.test(appId) ||
      appId === "dev.tea.helper" ||
      appId.startsWith("dev.tea.helper.") ||
      appId === "dev.tea.ioshelper" ||
      appId.startsWith("dev.tea.ioshelper.") ||
      seen.has(appId)
    ) {
      continue;
    }
    seen.add(appId);

    const name =
      nonEmptyString(rec.CFBundleDisplayName) ??
      nonEmptyString(rec.CFBundleName) ??
      null;
    apps.push({ appId, name });
  }

  apps.sort((a, b) => (a.appId < b.appId ? -1 : a.appId > b.appId ? 1 : 0));
  return apps;
}

function parsePlistBool(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value !== 0;
  return null;
}

/**
 * Resolves the Simulator's `ConnectHardwareKeyboard` preference for a specific
 * simulator UDID from parsed `com.apple.iphonesimulator` preferences.
 *
 * Returns `null` when the preference dictionary is empty (domain absent or
 * sandboxed), checks `DevicePreferences[udid].ConnectHardwareKeyboard` (exact
 * key first, then case-insensitive UDID), falls back to top-level
 * `ConnectHardwareKeyboard`, and defaults to `true` when absent on a non-empty
 * preference dictionary (Simulator's native default).
 */
export function resolveHardwareKeyboardConnected(
  prefs: Record<string, unknown>,
  udid: string,
): boolean | null {
  if (Object.keys(prefs).length === 0) {
    return null;
  }

  const trimmedUdid = udid.trim();
  const devicePrefs = asRecord(prefs.DevicePreferences);
  if (trimmedUdid && devicePrefs) {
    let entry = Object.prototype.hasOwnProperty.call(devicePrefs, trimmedUdid)
      ? asRecord(devicePrefs[trimmedUdid])
      : null;
    if (!entry) {
      const lowerUdid = trimmedUdid.toLowerCase();
      for (const [key, val] of Object.entries(devicePrefs)) {
        if (key.toLowerCase() === lowerUdid) {
          entry = asRecord(val);
          if (entry) break;
        }
      }
    }
    if (entry) {
      const perDevice = parsePlistBool(entry.ConnectHardwareKeyboard);
      if (perDevice !== null) return perDevice;
    }
  }

  const topLevel = parsePlistBool(prefs.ConnectHardwareKeyboard);
  if (topLevel !== null) return topLevel;

  return true;
}

export class IosSimulatorProvider implements DeviceProvider {
  readonly platform = "ios-simulator" as const;
  private readonly deps: IosSimDeps;
  private readonly helperClient: IosHelperClient;
  private readonly ipsScanner: IpsDiagnosticsScanner;
  private readonly disposedConnections = new WeakSet<Connection>();

  constructor(deps?: Partial<IosSimDeps>) {
    const defaults = createDefaultDeps();
    this.deps = {
      ...defaults,
      ...deps,
    };
    this.helperClient = new IosHelperClient({
      fetch: this.deps.fetch,
      sleep: this.deps.sleep,
      platformLabel: "iOS Simulator",
    });
    this.ipsScanner = new IpsDiagnosticsScanner({
      expectedPlatformCode: 7,
      fallbackCrashSummary: "iOS Simulator crash",
      resolveReportsDir: () =>
        path.join(this.deps.homeDir?.() ?? os.homedir(), "Library", "Logs", "DiagnosticReports"),
      matchesConnection: (diag, c) =>
        diag.simulatorUdid === null || diag.simulatorUdid === c.serial,
      readDir: this.deps.readDir,
      readFile: this.deps.readFile,
      stat: this.deps.stat,
    });
  }

  capabilities(): PlatformCapabilities {
    return iosCapabilities("ios-simulator");
  }

  private async readHardwareKeyboardConnected(udid: string): Promise<boolean | null> {
    const extSignal = currentAbortSignal();
    if (extSignal?.aborted) {
      throw DeviceError.timeout("Device command cancelled.");
    }
    try {
      const exportOut = await this.deps.execFile(
        "defaults",
        ["export", "com.apple.iphonesimulator", "-"],
        { encoding: "buffer", timeout: 3_000, signal: extSignal },
      );
      if (extSignal?.aborted) {
        throw DeviceError.timeout("Device command cancelled.");
      }
      const isEmpty = Buffer.isBuffer(exportOut.stdout)
        ? exportOut.stdout.length === 0
        : exportOut.stdout.trim().length === 0;
      if (!exportOut.success || isEmpty) {
        return null;
      }

      let prefs: Record<string, unknown> | null = null;
      try {
        const jsonOut = await this.deps.execFile(
          "plutil",
          ["-convert", "json", "-o", "-", "-"],
          { input: exportOut.stdout, timeout: 3_000, signal: extSignal },
        );
        if (extSignal?.aborted) {
          throw DeviceError.timeout("Device command cancelled.");
        }
        if (jsonOut.success) {
          prefs = parseJsonObject(asTextOutput(jsonOut.stdout));
        }
      } catch (err) {
        if (extSignal?.aborted) {
          throw err instanceof DeviceError
            ? err
            : DeviceError.timeout("Device command cancelled.");
        }
        // Fall through to XML plist parser fallback below
      }

      if (!prefs) {
        try {
          prefs = asRecord(parsePlistXml(asTextOutput(exportOut.stdout)));
        } catch {
          return null;
        }
      }

      if (!prefs) {
        return null;
      }
      return resolveHardwareKeyboardConnected(prefs, udid);
    } catch (err) {
      if (extSignal?.aborted) {
        throw err instanceof DeviceError
          ? err
          : DeviceError.timeout("Device command cancelled.");
      }
      return null;
    }
  }

  async runtimeInfo(c: Connection): Promise<ProviderRuntimeInfo> {
    const hardwareKeyboardConnected = await this.readHardwareKeyboardConnected(c.serial);
    return { hardwareKeyboardConnected };
  }

  displayMetrics(c: Connection): Promise<DisplayMetrics | null> {
    return this.helperClient.displayMetrics(c);
  }

  async prepare(requested?: string | null): Promise<IosPrepareResult> {
    const extSignal = currentAbortSignal();
    let listOut: ExecFileResult;
    try {
      listOut = await this.deps.execFile(
        "xcrun",
        ["simctl", "list", "devices", "booted", "--json"],
        { timeout: 10_000, signal: extSignal },
      );
    } catch (err) {
      if (err instanceof DeviceError && err.kind === "timeout") throw err;
      throw DeviceError.unreachable(err instanceof Error ? err.message : String(err));
    }
    if (!listOut.success) {
      throw DeviceError.unreachable(
        `xcrun simctl list failed: ${execFailureDetail(listOut, "command failed")}`,
      );
    }

    const booted = parseBootedSimulators(asTextOutput(listOut.stdout));
    if (booted.length === 0) {
      throw DeviceError.unreachable(
        "No booted iOS Simulator found. Boot a simulator first (TEA never auto-boots simulators).",
      );
    }

    const trimmedReq = requested?.trim() || null;
    let selected: BootedSimulator;
    if (trimmedReq) {
      const hit = booted.find((s) => s.udid === trimmedReq);
      if (!hit) {
        const candidates = booted.map((s) => `${s.name} (${s.udid})`).join(", ");
        throw DeviceError.failure(
          "invalid_argument",
          `Requested iOS Simulator ${JSON.stringify(trimmedReq)} is not booted. Booted simulators: ${candidates}.`,
        );
      }
      selected = hit;
    } else if (booted.length === 1) {
      selected = booted[0]!;
    } else {
      const candidates = booted.map((s) => `${s.name} (${s.udid})`).join(", ");
      throw DeviceError.failure(
        "invalid_argument",
        `Expected 1 booted iOS Simulator; found ${booted.length}. Specify \`device\` (UDID): ${candidates}.`,
      );
    }

    const readyBuild = await findReadySimulatorXctestrun(this.deps, extSignal);
    if (extSignal?.aborted) {
      throw DeviceError.timeout("iOS Simulator preparation cancelled.");
    }
    if (!readyBuild) {
      throw helperSetupRequiredError(
        "ios-simulator",
        `iOS Simulator helper bundle (.xctestrun) is not ready or cached locally.`,
        selected.udid,
      );
    }

    let containerOut: ExecFileResult;
    try {
      containerOut = await this.deps.execFile(
        "xcrun",
        ["simctl", "get_app_container", selected.udid, SIMULATOR_RUNNER_BUNDLE_ID, "app"],
        { timeout: 10_000, signal: extSignal },
      );
    } catch (err) {
      if (err instanceof DeviceError && err.kind === "timeout") throw err;
      throw DeviceError.unreachable(err instanceof Error ? err.message : String(err));
    }
    if (!containerOut.success) {
      throw helperSetupRequiredError(
        "ios-simulator",
        `iOS Simulator helper runner (${SIMULATOR_RUNNER_BUNDLE_ID}) is not installed on "${selected.name}" (${selected.udid}).`,
        selected.udid,
      );
    }

    const xctestrunPath = readyBuild.xctestrunPath;

    // Best-effort cleanup of any stale Runner process left from an interrupted session
    try {
      await this.deps.execFile(
        "xcrun",
        ["simctl", "terminate", selected.udid, SIMULATOR_RUNNER_BUNDLE_ID],
        { timeout: 5_000, signal: extSignal },
      );
    } catch (err) {
      if (extSignal?.aborted) {
        throw err instanceof DeviceError
          ? err
          : DeviceError.timeout("iOS Simulator preparation cancelled.");
      }
      // Best-effort stale runner cleanup
    }

    const port = await this.deps.allocatePort();
    const env: NodeJS.ProcessEnv = {
      ...(this.deps.env?.() ?? process.env),
      TEST_RUNNER_TEA_HELPER_PORT: String(port),
    };

    const runnerProcess = this.deps.spawn(
      "xcodebuild",
      [
        "test-without-building",
        "-xctestrun",
        xctestrunPath,
        "-destination",
        `platform=iOS Simulator,id=${selected.udid}`,
        "-only-testing:TeaHelperUITests/TeaHelperUITests/testRunner",
      ],
      {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let runnerExitedDetail: string | null = null;
    let outputTail = "";
    const appendTail = (chunk: unknown) => {
      const str = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk ?? "");
      outputTail = (outputTail + str).slice(-4000);
    };
    const onExit = (code: unknown, sig: unknown) => {
      runnerExitedDetail = `xcodebuild test-without-building exited early (code=${String(code)}, signal=${String(sig)})`;
    };
    const onError = (err: unknown) => {
      runnerExitedDetail = `xcodebuild test-without-building failed: ${err instanceof Error ? err.message : String(err)}`;
    };
    runnerProcess.stdout?.on("data", appendTail);
    runnerProcess.stderr?.on("data", appendTail);
    runnerProcess.once?.("exit", onExit);
    runnerProcess.once?.("error", onError);

    try {
      const ping = await this.helperClient.waitForPing(port, {
        signal: extSignal,
        label: "iOS Simulator",
        checkAbortReason: () => {
          if (!runnerExitedDetail) return null;
          const tailNote = outputTail.trim() ? `: ${outputTail.trim()}` : "";
          return `${runnerExitedDetail}${tailNote}`;
        },
        formatTimeoutDetail: () => outputTail,
      });

      const connection: IosSimulatorConnection = {
        serial: selected.udid,
        port,
        scale: ping.scale,
        widthPx: ping.widthPx,
        heightPx: ping.heightPx,
        ...(ping.nowEpochMs !== null ? { deviceEpochMs: ping.nowEpochMs } : {}),
        runnerProcess,
        name: selected.name,
      };
      return { connection, warnings: [] };
    } catch (err) {
      await terminateRunner(runnerProcess);
      throw err;
    } finally {
      runnerProcess.on?.("error", () => {});
      runnerProcess.removeListener?.("error", onError);
      runnerProcess.removeListener?.("exit", onExit);
      runnerProcess.stdout?.removeListener?.("data", appendTail);
      runnerProcess.stderr?.removeListener?.("data", appendTail);
      runnerProcess.stdout?.resume?.();
      runnerProcess.stderr?.resume?.();
    }
  }

  async dispose(c: Connection): Promise<void> {
    if (!c || typeof c !== "object") {
      return;
    }
    if (this.disposedConnections.has(c)) {
      return;
    }
    this.disposedConnections.add(c);
    this.helperClient.clearBufferedSignals(c);
    const conn = c as Partial<IosSimulatorConnection>;
    if (this.helperClient.hasLanded(c)) {
      await terminateRunner(conn.runnerProcess);
      return;
    }
    try {
      await this.helperClient.sendBestEffortLanding(c);
    } finally {
      await terminateRunner(conn.runnerProcess);
    }
  }

  async deviceEpochMs(_c: Connection): Promise<number | null> {
    return this.deps.nowMs ? this.deps.nowMs() : Date.now();
  }

  page(c: Connection): Promise<string | null> {
    return this.helperClient.page(c);
  }

  isAccessibilityReady(
    c: Connection,
    targetAppId?: string | null,
  ): Promise<AccessibilityReadinessResult> {
    return this.helperClient.isAccessibilityReady(c, targetAppId);
  }

  tree(c: Connection, system = false): Promise<TreeCaptureResult> {
    return this.helperClient.tree(c, system);
  }

  findElements(
    c: Connection,
    body: Record<string, unknown>,
  ): Promise<FindElementsCaptureResult> {
    return this.helperClient.findElements(c, body);
  }

  shot(c: Connection): Promise<Frame> {
    return this.helperClient.shot(c);
  }

  async apps(c: Connection, includeSystemApps: boolean): Promise<AppInfo[]> {
    const extSignal = currentAbortSignal();
    const listOut = await this.deps
      .execFile("xcrun", ["simctl", "listapps", c.serial], {
        timeout: 15_000,
        maxBuffer: 32 * 1024 * 1024,
        signal: extSignal,
      })
      .catch((err) => {
        if (err instanceof DeviceError) throw err;
        throw DeviceError.command(err instanceof Error ? err.message : String(err));
      });
    if (!listOut.success) {
      throw DeviceError.command(
        `xcrun simctl listapps failed: ${execFailureDetail(listOut, "command failed")}`,
      );
    }

    const jsonOut = await this.deps
      .execFile("plutil", ["-convert", "json", "-o", "-", "-"], {
        input: asTextOutput(listOut.stdout),
        timeout: 10_000,
        maxBuffer: 32 * 1024 * 1024,
        signal: extSignal,
      })
      .catch((err) => {
        if (err instanceof DeviceError) throw err;
        throw DeviceError.command(err instanceof Error ? err.message : String(err));
      });
    if (!jsonOut.success) {
      throw DeviceError.command(
        `Failed to parse simctl listapps plist output: ${execFailureDetail(jsonOut, "plutil failed")}`,
      );
    }

    return parseSimctlAppsPlistJson(asTextOutput(jsonOut.stdout), includeSystemApps);
  }

  async launch(c: Connection, appId: string, entry?: string): Promise<string> {
    if (entry !== undefined) {
      throw DeviceError.failure(
        "invalid_argument",
        "openApp `entry` is not supported on ios-simulator (supportsAppEntry=false).",
      );
    }
    const trimmed = appId.trim();
    if (!trimmed || /\s/.test(trimmed)) {
      throw DeviceError.failure(
        "invalid_argument",
        "openApp requires a valid non-empty iOS bundle ID.",
      );
    }
    await this.helperClient.markActionBoundary(c);
    const extSignal = currentAbortSignal();
    const out = await this.deps
      .execFile("xcrun", ["simctl", "launch", c.serial, trimmed], {
        timeout: 15_000,
        signal: extSignal,
      })
      .catch((err) => {
        if (err instanceof DeviceError) throw err;
        throw DeviceError.command(err instanceof Error ? err.message : String(err));
      });
    if (!out.success) {
      throw DeviceError.command(
        `cannot open ${trimmed}: ${execFailureDetail(out, "simctl launch failed")}`,
      );
    }
    return trimmed;
  }

  async stop(c: Connection, appId: string): Promise<void> {
    const trimmed = appId.trim();
    if (!trimmed || /\s/.test(trimmed)) {
      throw DeviceError.failure(
        "invalid_argument",
        "closeApp requires a valid non-empty iOS bundle ID.",
      );
    }
    await this.helperClient.markActionBoundary(c);
    const extSignal = currentAbortSignal();
    const out = await this.deps
      .execFile("xcrun", ["simctl", "terminate", c.serial, trimmed], {
        timeout: 15_000,
        signal: extSignal,
      })
      .catch((err) => {
        if (err instanceof DeviceError) throw err;
        throw DeviceError.command(err instanceof Error ? err.message : String(err));
      });
    if (!out.success) {
      const detail = execFailureDetail(out, "simctl terminate failed");
      if (/found nothing to terminate|no such process|\bcode=3\b/i.test(detail)) {
        return;
      }
      throw DeviceError.command(`cannot close ${trimmed}: ${detail}`);
    }
  }

  async openUrl(c: Connection, rawUrl: string): Promise<string> {
    const url = validateOpenUrl(rawUrl);
    await this.helperClient.markActionBoundary(c);
    const extSignal = currentAbortSignal();
    const out = await this.deps
      .execFile("xcrun", ["simctl", "openurl", c.serial, url], {
        timeout: 15_000,
        signal: extSignal,
      })
      .catch((err) => {
        if (err instanceof DeviceError) throw err;
        throw DeviceError.command(err instanceof Error ? err.message : String(err));
      });
    if (!out.success) {
      throw DeviceError.command(
        `the simulator refused to open ${url}: ${execFailureDetail(out, "simctl openurl failed")}`,
      );
    }
    return url;
  }

  async setClipboard(c: Connection, text: string): Promise<string> {
    if (!text) {
      throw DeviceError.failure("invalid_argument", "Clipboard text must not be empty.");
    }
    await this.helperClient.markActionBoundary(c);
    const extSignal = currentAbortSignal();
    const pbOut = await this.deps
      .execFile("xcrun", ["simctl", "pbcopy", c.serial], {
        input: text,
        encoding: "utf8",
        timeout: 10_000,
        signal: extSignal,
      })
      .catch((err) => {
        if (err instanceof DeviceError && err.kind === "timeout") throw err;
        throw DeviceError.failure(
          "clipboard_failed",
          err instanceof Error ? err.message : String(err),
        );
      });
    if (!pbOut.success) {
      throw DeviceError.failure(
        "clipboard_failed",
        `xcrun simctl pbcopy failed: ${execFailureDetail(pbOut, "pbcopy failed")}`,
      );
    }

    return `clipboard set (${text.length} chars)`;
  }

  pressKey(c: Connection, key: PressKey, count = 1): Promise<string> {
    return this.helperClient.pressKey(c, key, count, "ios-simulator");
  }

  perform(
    c: Connection,
    op: DeviceOp,
    body: Record<string, unknown>,
  ): Promise<string> {
    return this.helperClient.perform(c, op, body, "ios-simulator");
  }

  waitTransient(
    c: Connection,
    body: { text: string; match_mode: string; timeout_ms: number },
  ): Promise<TransientWaitResult> {
    return this.helperClient.waitTransient(c, body);
  }

  uiSignals(c: Connection): Promise<UiSignals> {
    return this.helperClient.uiSignals(c);
  }

  drainBufferedUiSignals(c: Connection): UiSignals | null {
    return this.helperClient.drainBufferedUiSignals(c);
  }

  pollCrashes(
    c: Connection,
    sinceEpochMs: number,
  ): Promise<{ reports: CrashReport[]; maxEpochMs: number | null }> {
    return this.ipsScanner.pollCrashes(c, sinceEpochMs);
  }

  async pollSystemEvents(
    c: Connection,
    sinceEpochMs: number,
    _trackedPackages: ReadonlySet<string>,
    _lastKnownPage: string | null,
    envBaseline: EnvBaseline,
  ): Promise<DeviceEventBatch> {
    const { reports: watchdogs, maxEpochMs } = await this.ipsScanner.pollWatchdogs(
      c,
      sinceEpochMs,
    );
    return {
      events: [],
      anrs: [],
      watchdogs,
      maxEpochMs,
      updatedEnv: envBaseline,
      discoveredPackages: [],
    };
  }
}
