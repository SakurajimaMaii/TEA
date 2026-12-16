import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type ExecFileFn,
  type ExecFileResult,
  asRecord,
  defaultExecFile,
  execFailureDetail,
  nonEmptyString,
  parseJsonObject,
} from "../../process.js";
import { DeviceError } from "../../types.js";

export interface PhysicalIosDevice {
  identifier: string;
  udid: string;
  name: string;
  osVersion: string;
  osMajorVersion: number;
  tunnelState: string;
  pairingState: string;
  developerModeStatus: string;
}

export interface DeviceLockState {
  passcodeRequired: boolean;
  unlockedSinceBoot: boolean;
}

export interface DeviceCrashFile {
  name: string;
  relativePath: string;
  modifiedEpochMs?: number;
}

export interface DevicectlAppEntry {
  bundleIdentifier: string;
  name: string;
  isRemovable: boolean;
  isHidden: boolean;
  isDeveloper: boolean;
}

export interface DevicectlProcessEntry {
  pid: number;
  executable: string;
  name: string;
}

export interface LaunchProcessOptions {
  env?: Record<string, string>;
  activate?: boolean;
  terminateExisting?: boolean;
  timeoutMs?: number;
}

export interface DevicectlDeps {
  execFile: ExecFileFn;
  tempDir: () => string;
  readFile: (filePath: string, encoding: BufferEncoding) => Promise<string>;
  unlink: (filePath: string) => Promise<void>;
}

function extractDevicectlError(
  json: Record<string, unknown> | null,
  res: ExecFileResult,
): string {
  const errObj = asRecord(json?.error);
  const userInfo = asRecord(errObj?.userInfo);
  const userInfoDesc = asRecord(userInfo?.NSLocalizedDescription);
  const fromJson =
    nonEmptyString(errObj?.localizedDescription) ??
    nonEmptyString(userInfo?.NSLocalizedDescription) ??
    nonEmptyString(userInfoDesc?.string) ??
    nonEmptyString(errObj?.message);
  return fromJson ?? execFailureDetail(res, "xcrun devicectl exited with non-zero status");
}

function parseMajorVersion(osVersion: string): number {
  const m = /^(\d+)/.exec(osVersion.trim());
  return m ? Number.parseInt(m[1]!, 10) : 0;
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.trunc(raw) : Math.trunc(raw * 1000);
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function collectCrashEntries(entries: unknown[], out: DeviceCrashFile[]): void {
  for (const raw of entries) {
    const rec = asRecord(raw);
    if (!rec) continue;
    const resources = asRecord(rec.resources);
    if (Array.isArray(rec.files) && rec.files.length > 0) {
      collectCrashEntries(rec.files, out);
    }
    if (resources?.isDirectory === true || rec.isDirectory === true) continue;

    const relativePath = nonEmptyString(rec.relativePath) ?? nonEmptyString(rec.path);
    if (!relativePath) continue;
    const name = nonEmptyString(rec.name) ?? path.posix.basename(relativePath);
    const modifiedEpochMs = parseTimestampMs(
      resources?.lastModDate ??
        resources?.modificationDate ??
        rec.lastModDate ??
        rec.modificationDate,
    );
    out.push({
      name,
      relativePath,
      ...(modifiedEpochMs !== undefined ? { modifiedEpochMs } : {}),
    });
  }
}

function executableBasename(executable: string): string {
  let cleaned = executable.trim();
  if (cleaned.toLowerCase().startsWith("file://")) {
    try {
      cleaned = new URL(cleaned).pathname;
    } catch {
      cleaned = cleaned.slice("file://".length);
    }
  }
  return path.posix.basename(cleaned.replace(/\/+$/, ""));
}

export class DevicectlClient {
  private readonly deps: DevicectlDeps;

  constructor(deps?: Partial<DevicectlDeps>) {
    this.deps = {
      execFile: deps?.execFile ?? defaultExecFile,
      tempDir: deps?.tempDir ?? (() => os.tmpdir()),
      readFile: deps?.readFile ?? ((filePath, encoding) => fsp.readFile(filePath, encoding)),
      unlink: deps?.unlink ?? ((filePath) => fsp.unlink(filePath)),
    };
  }

  private async runJsonCommand(
    flagArgs: readonly string[],
    positionalArgs: readonly string[] = [],
    timeoutMs: number = 30_000,
  ): Promise<Record<string, unknown>> {
    const jsonPath = path.join(this.deps.tempDir(), `tea-devicectl-${randomUUID()}.json`);
    const fullArgs = ["devicectl", ...flagArgs, "--json-output", jsonPath, ...positionalArgs];

    try {
      const res = await this.deps.execFile("xcrun", fullArgs, { timeout: timeoutMs });
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = parseJsonObject(await this.deps.readFile(jsonPath, "utf8"));
      } catch {
        parsed = null;
      }

      const info = asRecord(parsed?.info);
      if (!res.success || info?.outcome === "failure" || Boolean(parsed?.error)) {
        throw DeviceError.command(
          `xcrun ${fullArgs.slice(0, 4).join(" ")} failed: ${extractDevicectlError(parsed, res)}`,
        );
      }
      if (!parsed) {
        throw DeviceError.command(
          `xcrun ${fullArgs.slice(0, 4).join(" ")} did not produce a valid JSON output file.`,
        );
      }
      return parsed;
    } finally {
      await this.deps.unlink(jsonPath).catch(() => {});
    }
  }

  async listDevices(): Promise<PhysicalIosDevice[]> {
    const json = await this.runJsonCommand(["list", "devices"]);
    const rawDevices = Array.isArray(asRecord(json.result)?.devices)
      ? (asRecord(json.result)!.devices as unknown[])
      : [];
    const devices: PhysicalIosDevice[] = [];

    for (const raw of rawDevices) {
      const entry = asRecord(raw);
      if (!entry) continue;
      const unifiedProps = asRecord(entry.properties);
      const hw = asRecord(entry.hardwareProperties) ?? unifiedProps;
      const dev = asRecord(entry.deviceProperties) ?? unifiedProps;
      const conn = asRecord(entry.connectionProperties) ?? unifiedProps;

      const reality = nonEmptyString(hw?.reality);
      if (reality && reality.toLowerCase() !== "physical") continue;
      if (nonEmptyString(hw?.platform)?.toLowerCase() !== "ios") continue;

      const identifier = nonEmptyString(entry.identifier);
      const udid = nonEmptyString(hw?.udid);
      if (!identifier || !udid) continue;

      const osVersion = nonEmptyString(dev?.osVersionNumber) ?? "";
      devices.push({
        identifier,
        udid,
        name: nonEmptyString(dev?.name) ?? udid,
        osVersion,
        osMajorVersion: parseMajorVersion(osVersion),
        tunnelState: nonEmptyString(conn?.tunnelState) ?? "unknown",
        pairingState: nonEmptyString(conn?.pairingState) ?? "unknown",
        developerModeStatus: nonEmptyString(dev?.developerModeStatus) ?? "unknown",
      });
    }

    return devices;
  }

  async getLockState(device: string): Promise<DeviceLockState> {
    const json = await this.runJsonCommand(["device", "info", "lockState", "--device", device]);
    const result = asRecord(json.result);
    const lockObj = asRecord(result?.lockState) ?? result;
    if (!lockObj || typeof lockObj.passcodeRequired !== "boolean") {
      throw DeviceError.command(
        `Unexpected devicectl lockState JSON response for device ${device}.`,
      );
    }
    return {
      passcodeRequired: lockObj.passcodeRequired,
      unlockedSinceBoot:
        typeof lockObj.unlockedSinceBoot === "boolean" ? lockObj.unlockedSinceBoot : true,
    };
  }

  async installApp(device: string, appPath: string): Promise<void> {
    await this.runJsonCommand(
      ["device", "install", "app", "--device", device],
      [appPath],
      120_000,
    );
  }

  async listApps(device: string): Promise<DevicectlAppEntry[]> {
    const json = await this.runJsonCommand([
      "device",
      "info",
      "apps",
      "--device",
      device,
      "--include-all-apps",
    ]);
    return this.parseAppsResponse(json);
  }

  async hasInstalledApp(device: string, bundleId: string): Promise<boolean> {
    const json = await this.runJsonCommand([
      "device",
      "info",
      "apps",
      "--device",
      device,
      "--bundle-id",
      bundleId,
    ]);
    return this.parseAppsResponse(json).some((a) => a.bundleIdentifier === bundleId);
  }

  private parseAppsResponse(json: Record<string, unknown>): DevicectlAppEntry[] {
    const rawApps = Array.isArray(asRecord(json.result)?.apps)
      ? (asRecord(json.result)!.apps as unknown[])
      : [];
    const apps: DevicectlAppEntry[] = [];
    for (const raw of rawApps) {
      const rec = asRecord(raw);
      if (!rec) continue;
      const bundleIdentifier = nonEmptyString(rec.bundleIdentifier);
      if (!bundleIdentifier) continue;
      apps.push({
        bundleIdentifier,
        name: nonEmptyString(rec.name) ?? bundleIdentifier,
        isRemovable:
          typeof rec.isRemovable === "boolean" ? rec.isRemovable : rec.removable === true,
        isHidden: typeof rec.isHidden === "boolean" ? rec.isHidden : rec.hidden === true,
        isDeveloper:
          typeof rec.isDeveloper === "boolean" ? rec.isDeveloper : rec.developer === true,
      });
    }
    return apps;
  }

  async launchProcess(
    device: string,
    bundleId: string,
    opts: LaunchProcessOptions = {},
  ): Promise<{ pid: number }> {
    const flags: string[] = ["device", "process", "launch", "--device", device];
    if (opts.terminateExisting) flags.push("--terminate-existing");
    if (opts.activate === false) flags.push("--no-activate");
    else if (opts.activate === true) flags.push("--activate");
    if (opts.env && Object.keys(opts.env).length > 0) {
      flags.push("--environment-variables", JSON.stringify(opts.env));
    }

    const json = await this.runJsonCommand(flags, [bundleId], opts.timeoutMs ?? 30_000);
    const pid = asRecord(asRecord(json.result)?.process)?.processIdentifier;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
      throw DeviceError.command(
        `devicectl launch succeeded for ${bundleId} but did not return a valid processIdentifier.`,
      );
    }
    return { pid };
  }

  async terminateProcess(device: string, pid: number, timeoutMs: number = 5_000): Promise<void> {
    try {
      await this.runJsonCommand(
        ["device", "process", "terminate", "--device", device, "--pid", String(pid), "--kill"],
        [],
        timeoutMs,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/unknown subcommand|unexpected argument/i.test(msg)) {
        await this.runJsonCommand(
          ["device", "process", "signal", "--device", device, "--pid", String(pid), "--signal", "SIGKILL"],
          [],
          timeoutMs,
        );
        return;
      }
      throw err;
    }
  }

  async listProcesses(device: string, timeoutMs: number = 10_000): Promise<DevicectlProcessEntry[]> {
    const json = await this.runJsonCommand(
      ["device", "info", "processes", "--device", device],
      [],
      timeoutMs,
    );
    const result = asRecord(json.result);
    const rawProcs = Array.isArray(result?.runningProcesses)
      ? result.runningProcesses
      : Array.isArray(result?.processes)
        ? result.processes
        : [];
    const processes: DevicectlProcessEntry[] = [];
    for (const raw of rawProcs) {
      const rec = asRecord(raw);
      if (!rec) continue;
      const pidRaw = rec.processIdentifier ?? rec.pid;
      const pid =
        typeof pidRaw === "number" && Number.isInteger(pidRaw) && pidRaw > 0
          ? pidRaw
          : typeof pidRaw === "string" && /^\d+$/.test(pidRaw.trim())
            ? Number.parseInt(pidRaw.trim(), 10)
            : 0;
      if (pid <= 0) continue;
      const execObj = asRecord(rec.executable);
      const executable =
        nonEmptyString(rec.executable) ??
        nonEmptyString(execObj?.path) ??
        nonEmptyString(execObj?.url) ??
        nonEmptyString(rec.executablePath) ??
        "";
      const name = nonEmptyString(rec.name) ?? (executable ? executableBasename(executable) : "");
      if (name || executable) processes.push({ pid, executable, name });
    }
    return processes;
  }

  async terminateProcessesByName(
    device: string,
    executableName: string,
    timeoutMs: number = 5_000,
  ): Promise<number> {
    const target = executableName.trim();
    if (!target) return 0;
    const processes = await this.listProcesses(device, timeoutMs).catch(() => []);
    const pids = Array.from(
      new Set(
        processes
          .filter(
            (p) =>
              p.name === target ||
              (p.executable.length > 0 && executableBasename(p.executable) === target),
          )
          .map((p) => p.pid),
      ),
    );
    let terminated = 0;
    for (const pid of pids) {
      try {
        await this.terminateProcess(device, pid, timeoutMs);
        terminated += 1;
      } catch {
        // Best-effort stale runner termination
      }
    }
    return terminated;
  }

  async listCrashFiles(device: string): Promise<DeviceCrashFile[]> {
    const json = await this.runJsonCommand([
      "device",
      "info",
      "files",
      "--device",
      device,
      "--domain-type",
      "systemCrashLogs",
    ]);
    const result = asRecord(json.result);
    const rawFiles = Array.isArray(result?.files)
      ? result.files
      : Array.isArray(result?.resources)
        ? result.resources
        : [];
    const files: DeviceCrashFile[] = [];
    collectCrashEntries(rawFiles, files);
    return files;
  }

  async copyCrashFile(device: string, relativePath: string, destPath: string): Promise<void> {
    await this.runJsonCommand(
      [
        "device",
        "copy",
        "from",
        "--device",
        device,
        "--domain-type",
        "systemCrashLogs",
        "--source",
        relativePath,
        "--destination",
        destPath,
      ],
      [],
      30_000,
    );
  }
}
