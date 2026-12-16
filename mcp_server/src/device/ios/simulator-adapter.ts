import {
  readFile as nodeReadFile,
  readdir as nodeReadDir,
  stat as nodeStat,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { abortableSleep, currentAbortSignal } from "../../abort.js";
import type { AppInfo } from "../../reply.js";
import {
  type ExecFileFn,
  type ExecFileResult,
  type FsOps,
  type SpawnFn,
  asRecord,
  asTextOutput,
  defaultAllocatePort,
  defaultExecFile,
  defaultSpawn,
  execFailureDetail,
  nonEmptyString,
  parseJsonObject,
  terminateRunner,
} from "../process.js";
import {
  DeviceError,
  PrepareResult,
  ProviderRuntimeInfo,
  helperSetupRequiredError,
} from "../types.js";
import {
  type BootedSimulator,
  type IosHostAdapter,
  type IosHostConnection,
  type WaitForPingFn,
  selectBootedSimulator,
  spawnXctestrunRunner,
} from "./host-adapter.js";
import { IosProvider } from "./ios-provider.js";
import { isTeaHelperAppId } from "./ips.js";
import { parsePlistXml } from "./plist.js";
import { SIMULATOR_RUNNER_BUNDLE_ID, findReadySimulatorXctestrun } from "./simulator-build.js";

export type { BootedSimulator };
export type IosSimulatorConnection = IosHostConnection;

export interface IosPrepareResult extends PrepareResult {
  connection: IosSimulatorConnection;
}

export interface IosSimDeps extends FsOps {
  execFile: ExecFileFn;
  spawn: SpawnFn;
  fetch: typeof globalThis.fetch;
  allocatePort: () => Promise<number>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  nowMs?: () => number;
  homeDir?: () => string;
  arch?: () => string;
  env?: () => NodeJS.ProcessEnv;
  helperRootDir?: () => string;
}

function createDefaultSimDeps(): IosSimDeps {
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
      if (!udid || state.toLowerCase() !== "booted" || !isAvailable || seen.has(udid)) continue;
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
    if (!includeSystemApps && appType?.toLowerCase() === "system") continue;
    const appId = nonEmptyString(rec.CFBundleIdentifier) ?? nonEmptyString(key);
    if (!appId || /\s/.test(appId) || isTeaHelperAppId(appId) || seen.has(appId)) continue;
    seen.add(appId);
    apps.push({
      appId,
      name: nonEmptyString(rec.CFBundleDisplayName) ?? nonEmptyString(rec.CFBundleName) ?? null,
    });
  }
  apps.sort((a, b) => (a.appId < b.appId ? -1 : a.appId > b.appId ? 1 : 0));
  return apps;
}

function parsePlistBool(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value !== 0;
  return null;
}

export function resolveHardwareKeyboardConnected(
  prefs: Record<string, unknown>,
  udid: string,
): boolean | null {
  if (Object.keys(prefs).length === 0) return null;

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
  return topLevel !== null ? topLevel : true;
}

export class SimulatorHostAdapter implements IosHostAdapter {
  readonly platform = "ios-simulator" as const;
  readonly platformLabel = "iOS Simulator";
  readonly ipsPlatformCode = 7 as const;
  readonly fetchImpl: typeof globalThis.fetch;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly fsOps: FsOps;
  readonly nowMs?: () => number;
  private readonly deps: IosSimDeps;

  constructor(deps?: Partial<IosSimDeps>) {
    this.deps = { ...createDefaultSimDeps(), ...deps };
    this.fetchImpl = this.deps.fetch;
    this.sleepImpl = this.deps.sleep;
    this.nowMs = this.deps.nowMs;
    this.fsOps = {
      readDir: this.deps.readDir,
      readFile: this.deps.readFile,
      stat: this.deps.stat,
    };
  }

  async runtimeInfo(c: IosHostConnection): Promise<ProviderRuntimeInfo> {
    const extSignal = currentAbortSignal();
    if (extSignal?.aborted) throw DeviceError.timeout("Device command cancelled.");
    try {
      const exportOut = await this.deps.execFile(
        "defaults",
        ["export", "com.apple.iphonesimulator", "-"],
        { encoding: "buffer", timeout: 3_000, signal: extSignal },
      );
      if (extSignal?.aborted) throw DeviceError.timeout("Device command cancelled.");
      const rawText = asTextOutput(exportOut.stdout);
      if (!exportOut.success || rawText.trim().length === 0) {
        return { hardwareKeyboardConnected: null };
      }
      const prefs = asRecord(parsePlistXml(rawText));
      return {
        hardwareKeyboardConnected: prefs ? resolveHardwareKeyboardConnected(prefs, c.serial) : null,
      };
    } catch (err) {
      if (extSignal?.aborted) {
        throw err instanceof DeviceError ? err : DeviceError.timeout("Device command cancelled.");
      }
      return { hardwareKeyboardConnected: null };
    }
  }

  async prepareHost(
    requested: string | null | undefined,
    waitForPing: WaitForPingFn,
  ): Promise<IosPrepareResult> {
    const extSignal = currentAbortSignal();
    let listOut: ExecFileResult;
    try {
      listOut = await this.deps.execFile("xcrun", ["simctl", "list", "devices", "booted", "--json"], {
        timeout: 20_000,
        signal: extSignal,
      });
    } catch (err) {
      if (err instanceof DeviceError && err.kind === "timeout") throw err;
      throw DeviceError.unreachable(err instanceof Error ? err.message : String(err));
    }
    if (!listOut.success) {
      throw DeviceError.unreachable(
        `xcrun simctl list failed: ${execFailureDetail(listOut, "command failed")}`,
      );
    }

    const selected = selectBootedSimulator(parseBootedSimulators(asTextOutput(listOut.stdout)), requested);
    const readyBuild = await findReadySimulatorXctestrun(this.deps, extSignal);
    if (extSignal?.aborted) throw DeviceError.timeout("iOS Simulator preparation cancelled.");
    if (!readyBuild) {
      throw helperSetupRequiredError(
        "ios-simulator",
        "iOS Simulator helper bundle (.xctestrun) is not ready or cached locally.",
        selected.udid,
      );
    }

    let containerOut: ExecFileResult;
    try {
      containerOut = await this.deps.execFile(
        "xcrun",
        ["simctl", "get_app_container", selected.udid, SIMULATOR_RUNNER_BUNDLE_ID, "app"],
        { timeout: 20_000, signal: extSignal },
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
    }

    const port = await this.deps.allocatePort();
    const runner = spawnXctestrunRunner({
      spawn: this.deps.spawn,
      xctestrunPath: readyBuild.xctestrunPath,
      destination: `platform=iOS Simulator,id=${selected.udid}`,
      env: {
        ...(this.deps.env?.() ?? process.env),
        TEST_RUNNER_TEA_HELPER_PORT: String(port),
      },
    });

    try {
      const ping = await waitForPing(port, {
        signal: extSignal,
        label: this.platformLabel,
        checkAbortReason: runner.getExitDetail,
        formatTimeoutDetail: runner.getOutputTail,
      });

      const connection: IosSimulatorConnection = {
        serial: selected.udid,
        port,
        scale: ping.scale,
        widthPx: ping.widthPx,
        heightPx: ping.heightPx,
        ...(ping.nowEpochMs !== null ? { deviceEpochMs: ping.nowEpochMs } : {}),
        runnerProcess: runner.process,
        runnerExitDetail: runner.getExitDetail,
        stopRunnerMonitor: runner.stopMonitor,
        name: selected.name,
      };
      return { connection, warnings: [] };
    } catch (err) {
      runner.stopMonitor();
      await terminateRunner(runner.process);
      throw err;
    }
  }

  async disposeHost(c: IosHostConnection): Promise<void> {
    await terminateRunner(c.runnerProcess);
  }

  async listRawApps(c: IosHostConnection, includeSystemApps: boolean): Promise<AppInfo[]> {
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

    // `simctl listapps` emits OpenStep ASCII plist, which requires `plutil -convert json`.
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

  async launchApp(c: IosHostConnection, bundleId: string): Promise<void> {
    const extSignal = currentAbortSignal();
    const out = await this.deps
      .execFile("xcrun", ["simctl", "launch", c.serial, bundleId], {
        timeout: 15_000,
        signal: extSignal,
      })
      .catch((err) => {
        if (err instanceof DeviceError) throw err;
        throw DeviceError.command(err instanceof Error ? err.message : String(err));
      });
    if (!out.success) {
      throw DeviceError.command(
        `cannot open ${bundleId}: ${execFailureDetail(out, "simctl launch failed")}`,
      );
    }
  }

  resolveReportsDir(): string {
    return path.join(this.deps.homeDir?.() ?? os.homedir(), "Library", "Logs", "DiagnosticReports");
  }

  matchesDiagnostic(diag: { simulatorUdid: string | null }, c: IosHostConnection): boolean {
    return diag.simulatorUdid === null || diag.simulatorUdid === c.serial;
  }
}

export class IosSimulatorProvider extends IosProvider<IosSimulatorConnection> {
  override readonly platform = "ios-simulator" as const;

  constructor(deps?: Partial<IosSimDeps>) {
    super(new SimulatorHostAdapter(deps));
  }
}
