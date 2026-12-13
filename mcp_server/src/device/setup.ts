import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { apkVersionInfo, resolveAdb, resolveApk } from "../config.js";
import {
  HELPER_PKG,
  isAndroidApkVersionMismatch,
  parseAdbDevicesList,
  parseDumpsysPackageVersion,
  selectAndroidDevice,
} from "./android.js";
import { DevicectlClient, type PhysicalIosDevice } from "./ios/device/devicectl.js";
import {
  UNSIGNED_IPA_FILENAME,
  locateUnsignedDeviceIpa,
} from "./ios/device/device-provider.js";
import {
  ensureResignedDeviceRunner,
  normalizeIosUdid,
} from "./ios/device/resigner.js";
import {
  type ExecFileOptions,
  type ExecFileResult,
  asTextOutput,
  defaultExecFile,
  execFailureDetail,
} from "./ios/process.js";
import {
  downloadAndExtractSimulatorRelease,
  resolvePrebuiltSimulatorReleaseDir,
} from "./ios/release-assets.js";
import {
  type ReadySimulatorBuild,
  SIMULATOR_HOST_BUNDLE_ID,
  SIMULATOR_RUNNER_BUNDLE_ID,
  type SimulatorBuildDeps,
  findCachedXctestrun,
  resolveHelperRootDir,
  resolveSimulatorCacheDir,
} from "./ios/simulator-build.js";
import { type BootedSimulator, parseBootedSimulators } from "./ios/simulator-provider.js";
import { DeviceError, type TargetPlatform } from "./types.js";

export interface HelperSetupOptions {
  platform: TargetPlatform;
  device?: string | null;
  force?: boolean;
  fromRelease?: boolean;
  apkPath?: string | null;
  ipaPath?: string | null;
  profilePath?: string | null;
  helperDir?: string | null;
  log?: (line: string) => void;
}

export interface HelperSetupResult {
  platform: TargetPlatform;
  device: string;
  summary: string;
  steps: string[];
}

export interface StreamingCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface StreamingCommandResult {
  success: boolean;
  code: number | null;
  output: string;
}

export interface HelperSetupDeps {
  execFile: (
    file: string,
    args: readonly string[],
    opts?: ExecFileOptions,
  ) => Promise<ExecFileResult>;
  runStreaming: (
    command: string,
    args: readonly string[],
    opts?: StreamingCommandOptions,
  ) => Promise<StreamingCommandResult>;
  devicectl: DevicectlClient;
  resignRunner: typeof ensureResignedDeviceRunner;
  downloadSimulatorRelease: typeof downloadAndExtractSimulatorRelease;
  fetch?: typeof globalThis.fetch;
  readDir: (dirPath: string) => Promise<string[]>;
  readFile: (filePath: string, encoding?: BufferEncoding) => Promise<string | Buffer>;
  stat: (filePath: string) => Promise<{
    isFile(): boolean;
    isDirectory(): boolean;
    mtimeMs: number;
  }>;
  exists: (filePath: string) => boolean;
  homeDir: () => string;
  cwd: () => string;
  arch: () => string;
  env: () => NodeJS.ProcessEnv;
  resolveAdb: () => string;
  resolveApk: (opts?: { cwd?: string }) => string | null;
  apkVersionInfo: typeof apkVersionInfo;
}

export function defaultRunStreaming(
  command: string,
  args: readonly string[],
  opts?: StreamingCommandOptions,
): Promise<StreamingCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: opts?.cwd,
      env: opts?.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const onData = (chunk: Buffer, target: NodeJS.WriteStream) => {
      target.write(chunk);
      output = (output + chunk.toString("utf8")).slice(-16_000);
    };
    child.stdout?.on("data", (chunk: Buffer) => onData(chunk, process.stdout));
    child.stderr?.on("data", (chunk: Buffer) => onData(chunk, process.stderr));
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({
        success: code === 0,
        code,
        output,
      });
    });
  });
}

function createDefaultSetupDeps(): HelperSetupDeps {
  return {
    execFile: defaultExecFile,
    runStreaming: defaultRunStreaming,
    devicectl: new DevicectlClient(),
    resignRunner: ensureResignedDeviceRunner,
    downloadSimulatorRelease: downloadAndExtractSimulatorRelease,
    readDir: (dirPath) => fsp.readdir(dirPath),
    readFile: (filePath, encoding) =>
      encoding ? fsp.readFile(filePath, encoding) : fsp.readFile(filePath),
    stat: (filePath) => fsp.stat(filePath),
    exists: (filePath) => existsSync(filePath),
    homeDir: () => os.homedir(),
    cwd: () => process.cwd(),
    arch: () => process.arch,
    env: () => process.env,
    resolveAdb,
    resolveApk,
    apkVersionInfo,
  };
}

function createLogger(
  customLog?: (line: string) => void,
): { log: (msg: string) => void; steps: string[] } {
  const steps: string[] = [];
  const sink = customLog ?? ((line: string) => console.log(line));
  return {
    steps,
    log: (msg: string) => {
      steps.push(msg);
      sink(msg);
    },
  };
}

function selectBootedSimulator(
  booted: BootedSimulator[],
  requested?: string | null,
): BootedSimulator {
  if (booted.length === 0) {
    throw DeviceError.unreachable(
      "No booted iOS Simulator found. Boot a simulator first (TEA never auto-boots simulators).",
    );
  }
  const trimmed = requested?.trim() || null;
  if (trimmed) {
    const hit = booted.find((s) => s.udid === trimmed);
    if (!hit) {
      const candidates = booted.map((s) => `${s.name} (${s.udid})`).join(", ");
      throw DeviceError.failure(
        "invalid_argument",
        `Requested iOS Simulator ${JSON.stringify(trimmed)} is not booted. Booted simulators: ${candidates}.`,
      );
    }
    return hit;
  }
  if (booted.length === 1) {
    return booted[0]!;
  }
  const candidates = booted.map((s) => `${s.name} (${s.udid})`).join(", ");
  throw DeviceError.failure(
    "invalid_argument",
    `Expected 1 booted iOS Simulator; found ${booted.length}. Pass --device <UDID>: ${candidates}.`,
  );
}

function selectPhysicalDevice(
  devices: PhysicalIosDevice[],
  requested?: string | null,
): PhysicalIosDevice {
  if (devices.length === 0) {
    throw DeviceError.unreachable(
      "No physical iOS device found via xcrun devicectl. Connect an iOS device via USB, unlock it, and trust this Mac.",
    );
  }
  const trimmed = requested?.trim() || null;
  if (trimmed) {
    const norm = normalizeIosUdid(trimmed);
    const hit = devices.find(
      (d) =>
        normalizeIosUdid(d.udid) === norm ||
        d.identifier.toLowerCase() === trimmed.toLowerCase(),
    );
    if (!hit) {
      const candidates = devices
        .map((d) => `${d.name} (udid=${d.udid}, id=${d.identifier}, tunnel=${d.tunnelState})`)
        .join(", ");
      throw DeviceError.failure(
        "invalid_argument",
        `Requested physical iOS device ${JSON.stringify(trimmed)} was not found. Known devices: ${candidates}.`,
      );
    }
    return hit;
  }
  const connected = devices.filter((d) => d.tunnelState.toLowerCase() === "connected");
  if (connected.length === 1) {
    return connected[0]!;
  }
  if (connected.length > 1) {
    const candidates = connected.map((d) => `${d.name} (${d.udid})`).join(", ");
    throw DeviceError.failure(
      "invalid_argument",
      `Expected 1 connected physical iOS device; found ${connected.length}. Pass --device <UDID>: ${candidates}.`,
    );
  }
  if (devices.length === 1) {
    return devices[0]!;
  }
  const candidates = devices
    .map((d) => `${d.name} (${d.udid}, tunnel=${d.tunnelState})`)
    .join(", ");
  throw DeviceError.failure(
    "invalid_argument",
    `Expected 1 connected physical iOS device; found ${devices.length} with none connected. Pass --device <UDID>: ${candidates}.`,
  );
}

export async function setupAndroidHelper(
  opts: Omit<HelperSetupOptions, "platform">,
  depOverrides?: Partial<HelperSetupDeps>,
): Promise<HelperSetupResult> {
  const deps = { ...createDefaultSetupDeps(), ...depOverrides };
  const { log, steps } = createLogger(opts.log);
  const adb = deps.resolveAdb();

  log(`[1/4] Checking online Android devices via ${adb}...`);
  const devicesRes = await deps.execFile(adb, ["devices"], { timeout: 15_000 });
  if (!devicesRes.success) {
    throw DeviceError.unreachable(
      `Failed to list Android devices: ${execFailureDetail(devicesRes, "adb devices failed")}`,
    );
  }
  const devices = parseAdbDevicesList(asTextOutput(devicesRes.stdout));
  const serial = selectAndroidDevice(devices, opts.device, "Pass --device <serial>");
  log(`      Selected device: ${serial}`);

  log(`[2/4] Locating Android helper APK...`);
  let apk: string | null = null;
  if (opts.apkPath?.trim()) {
    const resolvedExplicit = path.resolve(opts.apkPath.trim());
    if (!deps.exists(resolvedExplicit)) {
      throw DeviceError.command(`Specified APK not found: ${resolvedExplicit}`);
    }
    apk = resolvedExplicit;
  } else {
    apk = deps.resolveApk({ cwd: deps.cwd() });
  }
  if (!apk) {
    throw DeviceError.command(
      "Android helper APK not found. Pass --apk <path>, set TEA_HELPER_APK, build apps/android-helper, or reinstall tea-mcp.",
    );
  }
  const localVer = deps.apkVersionInfo(apk);
  log(
    `      APK: ${apk}${localVer ? ` (versionName=${localVer.versionName ?? "?"}, versionCode=${localVer.versionCode ?? "?"})` : ""}`,
  );

  log(`[3/4] Checking installed helper on ${serial}...`);
  const pkgOut = await deps.execFile(
    adb,
    ["-s", serial, "shell", "pm", "list", "packages", HELPER_PKG],
    { timeout: 15_000 },
  );
  if (!pkgOut.success) {
    throw DeviceError.unreachable(
      `Failed to inspect installed packages on ${serial}: ${execFailureDetail(pkgOut, "pm list packages failed")}`,
    );
  }
  const installed = asTextOutput(pkgOut.stdout).includes(HELPER_PKG);
  let installedVer = null;
  if (installed) {
    const dumpOut = await deps.execFile(
      adb,
      ["-s", serial, "shell", "dumpsys", "package", HELPER_PKG],
      { timeout: 15_000 },
    );
    if (dumpOut.success) {
      installedVer = parseDumpsysPackageVersion(asTextOutput(dumpOut.stdout));
    }
  }

  const explicitApk = Boolean(opts.apkPath?.trim());
  const versionsComparable =
    installedVer !== null &&
    localVer !== null &&
    ((installedVer.versionCode !== null && localVer.versionCode !== null) ||
      (installedVer.versionName !== null && localVer.versionName !== null));
  const mismatch = isAndroidApkVersionMismatch(installedVer, localVer);
  if (installed && !explicitApk && versionsComparable && !mismatch && !opts.force) {
    log(
      `[4/4] Helper ${HELPER_PKG} is already installed and up to date on ${serial}. Pass --force to reinstall.`,
    );
    return {
      platform: "android",
      device: serial,
      summary: `Android helper ${HELPER_PKG} is ready on ${serial} (already up to date).`,
      steps,
    };
  }

  log(`[4/4] Installing ${HELPER_PKG} onto ${serial}...`);
  let installRes = await deps.runStreaming(adb, ["-s", serial, "install", "-r", "-t", "-g", apk]);
  if (!installRes.success) {
    const combined = installRes.output.trim();
    const isSigMismatch = combined.includes("INSTALL_FAILED_UPDATE_INCOMPATIBLE");
    const isDowngrade = combined.includes("INSTALL_FAILED_VERSION_DOWNGRADE");
    if ((isSigMismatch || isDowngrade) && opts.force) {
      log(
        `      Existing ${HELPER_PKG} conflicts (${isSigMismatch ? "signature mismatch" : "version downgrade"}); uninstalling because --force was passed...`,
      );
      const uninstallRes = await deps.runStreaming(adb, ["-s", serial, "uninstall", HELPER_PKG]);
      if (!uninstallRes.success) {
        throw DeviceError.command(
          `Failed to uninstall existing ${HELPER_PKG} on ${serial}: ${uninstallRes.output.trim() || "unknown error"}`,
        );
      }
      installRes = await deps.runStreaming(adb, ["-s", serial, "install", "-t", "-g", apk]);
    }
    if (!installRes.success) {
      const retryOutput = installRes.output.trim();
      if (retryOutput.includes("INSTALL_FAILED_UPDATE_INCOMPATIBLE")) {
        throw DeviceError.command(
          `Helper installation failed because the existing ${HELPER_PKG} on device ${serial} was signed with a different signing key. Re-run with --force (or run \`${adb} -s ${serial} uninstall ${HELPER_PKG}\`) once, then retry.`,
        );
      }
      if (retryOutput.includes("INSTALL_FAILED_VERSION_DOWNGRADE")) {
        throw DeviceError.command(
          `Helper installation failed because a newer helper version is already installed on device ${serial}. Upgrade tea-mcp or re-run with --force (or run \`${adb} -s ${serial} uninstall ${HELPER_PKG}\`), then retry.`,
        );
      }
      throw DeviceError.command(`Helper installation failed: ${retryOutput || "unknown error"}`);
    }
  }

  log(`Done! Android helper ${HELPER_PKG} is installed on ${serial}. You can now run preflight.`);
  return {
    platform: "android",
    device: serial,
    summary: `Android helper ${HELPER_PKG} installed on ${serial}.`,
    steps,
  };
}

async function findSimulatorAppBundles(
  deps: Pick<HelperSetupDeps, "readDir" | "stat">,
  productsDir: string,
): Promise<{ hostAppPath: string | null; runnerAppPath: string | null }> {
  let entries: string[];
  try {
    entries = await deps.readDir(productsDir);
  } catch {
    return { hostAppPath: null, runnerAppPath: null };
  }

  const candidateSubdirs = [
    "Release-iphonesimulator",
    "Debug-iphonesimulator",
    ...entries.filter((name) => name.endsWith("-iphonesimulator")),
  ];
  const seen = new Set<string>();
  for (const sub of candidateSubdirs) {
    if (seen.has(sub)) continue;
    seen.add(sub);
    const subPath = path.join(productsDir, sub);
    let subEntries: string[];
    try {
      subEntries = await deps.readDir(subPath);
    } catch {
      continue;
    }
    const runnerName = subEntries.find((n) => n === "TeaHelperUITests-Runner.app");
    if (!runnerName) continue;
    const hostName = subEntries.find((n) => n === "TeaHelperHost.app") ?? null;
    return {
      hostAppPath: hostName ? path.join(subPath, hostName) : null,
      runnerAppPath: path.join(subPath, runnerName),
    };
  }
  return { hostAppPath: null, runnerAppPath: null };
}

export async function setupIosSimulatorHelper(
  opts: Omit<HelperSetupOptions, "platform">,
  depOverrides?: Partial<HelperSetupDeps>,
): Promise<HelperSetupResult> {
  const deps = { ...createDefaultSetupDeps(), ...depOverrides };
  const { log, steps } = createLogger(opts.log);
  const env = deps.env();

  log("[1/4] Checking booted iOS Simulators...");
  const listOut = await deps.execFile("xcrun", ["simctl", "list", "devices", "booted", "--json"], {
    timeout: 15_000,
  });
  if (!listOut.success) {
    throw DeviceError.unreachable(
      `xcrun simctl list failed: ${execFailureDetail(listOut, "command failed")}`,
    );
  }
  const selected = selectBootedSimulator(
    parseBootedSimulators(asTextOutput(listOut.stdout)),
    opts.device,
  );
  log(`      Selected simulator: ${selected.name} (${selected.udid})`);

  const buildDeps: SimulatorBuildDeps = {
    execFile: deps.execFile,
    readDir: deps.readDir,
    readFile: deps.readFile,
    stat: deps.stat,
    homeDir: deps.homeDir,
    cwd: deps.cwd,
    arch: deps.arch,
    env: () => env,
    ...(opts.helperDir?.trim()
      ? { helperRootDir: () => path.resolve(opts.helperDir!.trim()) }
      : {}),
  };

  log("[2/4] Checking cached iOS Simulator helper (.xctestrun)...");
  const explicitCacheDir = env.TEA_IOS_HELPER_CACHE_DIR?.trim() || null;
  let ready: ReadySimulatorBuild | null = null;
  if (explicitCacheDir && !opts.force) {
    const productsDir = path.join(explicitCacheDir, "Build", "Products");
    const cached = await findCachedXctestrun(buildDeps, productsDir);
    if (cached) {
      ready = { xctestrunPath: cached, cacheDir: explicitCacheDir, productsDir };
      log(`      Using cached build: ${ready.xctestrunPath}`);
    }
  }

  if (!ready) {
    const explicitReleaseRequested = Boolean(
      opts.fromRelease || env.TEA_RELEASE_BASE_URL?.trim(),
    );
    const explicitLocalSourceRequested = Boolean(
      opts.helperDir?.trim() || env.TEA_IOS_HELPER_DIR?.trim(),
    );

    let localHelperRoot: string | null = null;
    if (!explicitReleaseRequested) {
      try {
        localHelperRoot = await resolveHelperRootDir(buildDeps);
      } catch {
        localHelperRoot = null;
      }
    }

    const useReleaseFlow =
      explicitReleaseRequested || (!explicitLocalSourceRequested && localHelperRoot === null);

    if (useReleaseFlow) {
      const releaseDir = explicitCacheDir ?? resolvePrebuiltSimulatorReleaseDir(deps.homeDir());
      const releaseProductsDir = path.join(releaseDir, "Build", "Products");
      const cachedRelease = opts.force
        ? null
        : await findCachedXctestrun(buildDeps, releaseProductsDir);
      if (cachedRelease) {
        ready = {
          xctestrunPath: cachedRelease,
          cacheDir: releaseDir,
          productsDir: releaseProductsDir,
        };
        log(`      Using cached prebuilt release: ${ready.xctestrunPath}`);
      } else {
        ready = await deps.downloadSimulatorRelease({
          homeDir: deps.homeDir(),
          targetDir: releaseDir,
          env,
          ...(deps.fetch ? { fetch: deps.fetch } : {}),
          log: (line) => log(`      ${line}`),
        });
      }
    } else {
      const helperRoot = localHelperRoot ?? (await resolveHelperRootDir(buildDeps));
      const cacheDir = await resolveSimulatorCacheDir(buildDeps, helperRoot);
      const productsDir = path.join(cacheDir, "Build", "Products");
      const cachedLocal = opts.force
        ? null
        : await findCachedXctestrun(buildDeps, productsDir);
      if (cachedLocal) {
        ready = { xctestrunPath: cachedLocal, cacheDir, productsDir };
        log(`      Using cached build: ${ready.xctestrunPath}`);
      } else {
        const buildScript = path.join(helperRoot, "scripts", "build-simulator.sh");
        try {
          const st = await deps.stat(buildScript);
          if (!st.isFile()) throw new Error("not a file");
        } catch {
          throw DeviceError.command(`Missing iOS Simulator helper build script at ${buildScript}.`);
        }

        log(`      Building TeaHelperUITests -> ${cacheDir} (streaming xcodebuild output)...`);
        const scriptArgs = opts.force ? [buildScript, "--force"] : [buildScript];
        const buildRes = await deps.runStreaming("bash", scriptArgs, {
          cwd: helperRoot,
          env: { ...env, TEA_IOS_HELPER_CACHE_DIR: cacheDir },
        });
        if (!buildRes.success) {
          throw DeviceError.command(
            `Failed to build iOS Simulator helper (exit=${String(buildRes.code)}). Inspect the xcodebuild output above.`,
          );
        }
        const builtXctestrun = await findCachedXctestrun(buildDeps, productsDir);
        if (!builtXctestrun) {
          throw DeviceError.command(
            `iOS Simulator helper build succeeded but no .xctestrun file was found under ${productsDir}.`,
          );
        }
        ready = { xctestrunPath: builtXctestrun, cacheDir, productsDir };
      }
    }
  }

  log(`[3/4] Installing helper bundles onto simulator "${selected.name}" (${selected.udid})...`);
  const { hostAppPath, runnerAppPath } = await findSimulatorAppBundles(deps, ready.productsDir);
  if (!runnerAppPath) {
    throw DeviceError.command(
      `Built simulator products under ${ready.productsDir} are missing TeaHelperUITests-Runner.app. Re-run with --force.`,
    );
  }
  if (hostAppPath) {
    log(`      Installing ${SIMULATOR_HOST_BUNDLE_ID} (${path.basename(hostAppPath)})...`);
    const hostInstall = await deps.runStreaming("xcrun", [
      "simctl",
      "install",
      selected.udid,
      hostAppPath,
    ]);
    if (!hostInstall.success) {
      throw DeviceError.command(
        `Failed to install ${path.basename(hostAppPath)} onto simulator ${selected.udid}: ${hostInstall.output.trim() || "simctl install failed"}`,
      );
    }
  }
  log(`      Installing ${SIMULATOR_RUNNER_BUNDLE_ID} (${path.basename(runnerAppPath)})...`);
  const runnerInstall = await deps.runStreaming("xcrun", [
    "simctl",
    "install",
    selected.udid,
    runnerAppPath,
  ]);
  if (!runnerInstall.success) {
    throw DeviceError.command(
      `Failed to install ${path.basename(runnerAppPath)} onto simulator ${selected.udid}: ${runnerInstall.output.trim() || "simctl install failed"}`,
    );
  }

  log(`[4/4] Verifying runner installation on ${selected.udid}...`);
  const verifyOut = await deps.execFile(
    "xcrun",
    ["simctl", "get_app_container", selected.udid, SIMULATOR_RUNNER_BUNDLE_ID, "app"],
    { timeout: 10_000 },
  );
  if (!verifyOut.success) {
    throw DeviceError.command(
      `Verification failed: ${SIMULATOR_RUNNER_BUNDLE_ID} was not found on simulator ${selected.udid} after installation.`,
    );
  }

  log(
    `Done! iOS Simulator helper is ready and installed on "${selected.name}" (${selected.udid}). You can now run preflight.`,
  );
  return {
    platform: "ios-simulator",
    device: selected.udid,
    summary: `iOS Simulator helper installed on "${selected.name}" (${selected.udid}).`,
    steps,
  };
}

export async function setupIosDeviceHelper(
  opts: Omit<HelperSetupOptions, "platform">,
  depOverrides?: Partial<HelperSetupDeps>,
): Promise<HelperSetupResult> {
  const deps = { ...createDefaultSetupDeps(), ...depOverrides };
  const { log, steps } = createLogger(opts.log);
  const env = deps.env();
  const homeDir = deps.homeDir();

  log("[1/5] Checking connected physical iOS devices via xcrun devicectl...");
  const devices = await deps.devicectl.listDevices();
  const selected = selectPhysicalDevice(devices, opts.device);
  if (selected.pairingState.toLowerCase() !== "paired") {
    throw DeviceError.failure(
      "device_not_paired",
      `iOS device "${selected.name}" (${selected.udid}) is not paired (pairingState=${selected.pairingState}). Unlock the device and tap "Trust This Computer".`,
    );
  }
  if (selected.developerModeStatus.toLowerCase() !== "enabled") {
    throw DeviceError.failure(
      "developer_mode_disabled",
      `Developer Mode is not enabled on "${selected.name}" (${selected.udid}). Enable Settings -> Privacy & Security -> Developer Mode and reboot.`,
    );
  }
  if (selected.tunnelState.toLowerCase() !== "connected") {
    throw DeviceError.unreachable(
      `CoreDevice tunnel is not connected for "${selected.name}" (${selected.udid}) (tunnelState=${selected.tunnelState}). Connect via USB cable and unlock the device.`,
    );
  }
  const lockState = await deps.devicectl.getLockState(selected.identifier);
  if (lockState.passcodeRequired || !lockState.unlockedSinceBoot) {
    throw DeviceError.failure(
      "device_locked",
      `iOS device "${selected.name}" (${selected.udid}) is locked. Unlock the device screen and retry.`,
    );
  }
  log(
    `      Selected device: ${selected.name} (udid=${selected.udid}, os=iOS ${selected.osVersion || selected.osMajorVersion})`,
  );

  log(`[2/5] Locating unsigned arm64 helper .ipa (${UNSIGNED_IPA_FILENAME})...`);
  const effectiveEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(opts.ipaPath?.trim() ? { TEA_IOS_HELPER_IPA: path.resolve(opts.ipaPath.trim()) } : {}),
  };
  const explicitHelperRoot = opts.helperDir?.trim()
    ? path.resolve(opts.helperDir.trim())
    : undefined;

  const hasExplicitIpa = Boolean(opts.ipaPath?.trim() || env.TEA_IOS_HELPER_IPA?.trim());
  const findLocalBuildScript = async (): Promise<string | null> => {
    try {
      const helperRoot = await resolveHelperRootDir({
        execFile: deps.execFile,
        readDir: deps.readDir,
        readFile: deps.readFile,
        stat: deps.stat,
        cwd: deps.cwd,
        env: () => env,
        ...(explicitHelperRoot ? { helperRootDir: () => explicitHelperRoot } : {}),
      });
      const candidate = path.join(helperRoot, "scripts", "build-device-unsigned.sh");
      const st = await deps.stat(candidate);
      return st.isFile() ? candidate : null;
    } catch {
      return null;
    }
  };

  let rebuiltFromSource = false;
  if (opts.force && !hasExplicitIpa) {
    const buildScript = await findLocalBuildScript();
    if (buildScript) {
      log(
        `      Rebuilding unsigned .ipa from source via ${buildScript} --force (streaming xcodebuild output)...`,
      );
      const buildRes = await deps.runStreaming("bash", [buildScript, "--force"], {
        cwd: path.dirname(path.dirname(buildScript)),
        env,
      });
      if (!buildRes.success) {
        throw DeviceError.command(
          `Failed to build unsigned arm64 device helper .ipa (exit=${String(buildRes.code)}). Inspect the xcodebuild output above.`,
        );
      }
      rebuiltFromSource = true;
    }
  }

  let found = await locateUnsignedDeviceIpa({
    env: effectiveEnv,
    homeDir,
    cwd: deps.cwd(),
    helperRootDir: explicitHelperRoot,
    readDir: deps.readDir,
    stat: deps.stat,
  });

  if (found.ipaPath === null && !found.explicitMissing && !rebuiltFromSource) {
    const buildScript = await findLocalBuildScript();
    if (buildScript) {
      log(
        `      Unsigned .ipa not found locally; building from source via ${buildScript} (streaming xcodebuild output)...`,
      );
      const buildRes = await deps.runStreaming(
        "bash",
        opts.force ? [buildScript, "--force"] : [buildScript],
        { cwd: path.dirname(path.dirname(buildScript)), env },
      );
      if (!buildRes.success) {
        throw DeviceError.command(
          `Failed to build unsigned arm64 device helper .ipa (exit=${String(buildRes.code)}). Inspect the xcodebuild output above.`,
        );
      }
      found = await locateUnsignedDeviceIpa({
        env: effectiveEnv,
        homeDir,
        cwd: deps.cwd(),
        helperRootDir: explicitHelperRoot,
        readDir: deps.readDir,
        stat: deps.stat,
      });
    }
  }

  if (found.ipaPath === null) {
    if (found.explicitMissing) {
      throw DeviceError.failure(
        "unsigned_ipa_missing",
        `Specified unsigned iOS device helper .ipa does not exist: ${found.explicitMissing}`,
      );
    }
    throw DeviceError.failure(
      "unsigned_ipa_missing",
      `Prebuilt unsigned arm64 helper .ipa (${UNSIGNED_IPA_FILENAME}) not found (searched: ${found.searched.join(", ")}). Pass ipaPath to runHelperSetup, set TEA_IOS_HELPER_IPA, or run from a TEA checkout with apps/ios-helper/scripts/build-device-unsigned.sh.`,
    );
  }
  log(`      IPA: ${found.ipaPath} (${found.source})`);

  log("[3/5] Resolving provisioning profile & resigning helper .app...");
  const resignCacheRoot = path.join(homeDir, ".TEA", "ios-helper", "device", "resigned");
  const resigned = await deps.resignRunner({
    udid: selected.udid,
    ipaPath: found.ipaPath,
    cacheRootDir: resignCacheRoot,
    explicitProfilePath: opts.profilePath?.trim() || env.TEA_IOS_PROVISIONING_PROFILE,
    force: Boolean(opts.force),
    homeDir,
    execFile: deps.execFile,
  });
  log(
    `      Profile: "${resigned.profile.name}" (uuid=${resigned.profile.uuid}, source=${resigned.discoverySource})`,
  );
  log(
    `      Signed: bundle_id=${resigned.runnerBundleId}, cert="${resigned.certName}", status=${resigned.reusedCache ? "cache_hit" : "freshly_resigned"}`,
  );

  log(`[4/5] Checking installation of ${resigned.runnerBundleId} on "${selected.name}"...`);
  let alreadyInstalled = false;
  if (resigned.reusedCache && !opts.force) {
    try {
      alreadyInstalled = await deps.devicectl.hasInstalledApp(
        selected.identifier,
        resigned.runnerBundleId,
      );
    } catch {
      alreadyInstalled = false;
    }
  }

  if (alreadyInstalled) {
    log(
      `[5/5] Helper ${resigned.runnerBundleId} is already installed and matches the cached resign. Pass --force to reinstall.`,
    );
  } else {
    log(`[5/5] Installing ${resigned.runnerBundleId} onto "${selected.name}" via xcrun devicectl...`);
    await deps.devicectl.installApp(selected.identifier, resigned.signedAppPath);
    log(
      `      Installed! Note: if this is your first install with this signing identity, trust it under Settings -> General -> VPN & Device Management on the device.`,
    );
  }

  log(
    `Done! iOS Device helper (${resigned.runnerBundleId}) is ready on "${selected.name}" (${selected.udid}). You can now run preflight.`,
  );
  return {
    platform: "ios-device",
    device: selected.udid,
    summary: `iOS Device helper ${resigned.runnerBundleId} ready on "${selected.name}" (${selected.udid}).`,
    steps,
  };
}

export async function runHelperSetup(
  opts: HelperSetupOptions,
  depOverrides?: Partial<HelperSetupDeps>,
): Promise<HelperSetupResult> {
  switch (opts.platform) {
    case "android":
      return setupAndroidHelper(opts, depOverrides);
    case "ios-simulator":
      return setupIosSimulatorHelper(opts, depOverrides);
    case "ios-device":
      return setupIosDeviceHelper(opts, depOverrides);
  }
}
