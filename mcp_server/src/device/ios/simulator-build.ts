import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DeviceError } from "../types.js";
import {
  ExecFileOptions,
  ExecFileResult,
  asTextOutput,
} from "./process.js";
import {
  getTeaPackageVersion,
  resolvePrebuiltSimulatorReleaseDir,
} from "./release-assets.js";

export { resolvePrebuiltSimulatorReleaseDir };

export const SIMULATOR_HOST_BUNDLE_ID = "dev.tea.helper.host";
export const SIMULATOR_RUNNER_BUNDLE_ID = "dev.tea.helper.uitests.xctrunner";

export interface SimulatorBuildDeps {
  execFile: (
    file: string,
    args: readonly string[],
    opts?: ExecFileOptions,
  ) => Promise<ExecFileResult>;
  readDir: (dirPath: string) => Promise<string[]>;
  readFile: (filePath: string, encoding?: BufferEncoding) => Promise<string | Buffer>;
  stat: (filePath: string) => Promise<{
    isFile(): boolean;
    isDirectory(): boolean;
    mtimeMs: number;
  }>;
  homeDir?: () => string;
  cwd?: () => string;
  arch?: () => string;
  env?: () => NodeJS.ProcessEnv;
  helperRootDir?: () => string;
}

export function parseXcodeVersionTag(stdout: string): string {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const line0 = lines[0]?.split(/\s+/) ?? [];
  const line1 = lines[1]?.split(/\s+/) ?? [];
  const ver = line0[1] ?? "";
  const bld = line1[line1.length - 1] ?? "";
  const raw = ver && bld ? `${ver}-${bld}` : ver || bld;
  const sanitized = raw
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return sanitized || "unknown";
}

export function parsePlistShortVersion(xml: string): string | null {
  const match =
    /<key>\s*CFBundleShortVersionString\s*<\/key>\s*<string>\s*([^<]+?)\s*<\/string>/i.exec(
      xml,
    );
  return match?.[1]?.trim() || null;
}

function getArch(deps: SimulatorBuildDeps): string {
  const raw = deps.arch?.() ?? process.arch;
  return raw === "x64" ? "x86_64" : raw;
}

export async function resolveHelperRootDir(deps: SimulatorBuildDeps): Promise<string> {
  if (deps.helperRootDir) {
    return deps.helperRootDir();
  }
  const envDir = (deps.env?.() ?? process.env).TEA_IOS_HELPER_DIR?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(deps.cwd?.() ?? process.cwd(), "apps", "ios-helper"),
    path.resolve(here, "..", "..", "..", "..", "apps", "ios-helper"),
  ];
  for (const candidate of candidates) {
    try {
      const st = await deps.stat(path.join(candidate, "scripts", "build-simulator.sh"));
      if (st.isFile()) return candidate;
    } catch {
      // Continue searching
    }
  }
  throw DeviceError.command(
    "Could not locate apps/ios-helper/scripts/build-simulator.sh.",
  );
}

async function collectTrackedHelperSourceFiles(
  deps: SimulatorBuildDeps,
  helperRoot: string,
): Promise<string[]> {
  const trackedExts = [".swift", ".h", ".m", ".plist", ".pbxproj"];
  const relSet = new Set<string>();

  const walkDir = async (dirPath: string): Promise<void> => {
    let entries: string[];
    try {
      entries = await deps.readDir(dirPath);
    } catch {
      return;
    }
    entries = [...entries].sort();
    for (const name of entries) {
      const full = path.join(dirPath, name);
      let st;
      try {
        st = await deps.stat(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        await walkDir(full);
      } else if (st.isFile() && trackedExts.some((ext) => name.endsWith(ext))) {
        relSet.add(path.relative(helperRoot, full).split(path.sep).join("/"));
      }
    }
  };

  await walkDir(path.join(helperRoot, "Host"));
  await walkDir(path.join(helperRoot, "Runner"));
  await walkDir(path.join(helperRoot, "Packages", "TeaIosCore", "Sources"));

  const fixedFiles = [
    path.join(helperRoot, "Packages", "TeaIosCore", "Package.swift"),
    path.join(helperRoot, "TeaHelper.xcodeproj", "project.pbxproj"),
    path.join(
      helperRoot,
      "TeaHelper.xcodeproj",
      "xcshareddata",
      "xcschemes",
      "TeaHelperUITests.xcscheme",
    ),
    path.join(helperRoot, "scripts", "ensure-wda.sh"),
  ];
  for (const full of fixedFiles) {
    try {
      const st = await deps.stat(full);
      if (st.isFile()) {
        relSet.add(path.relative(helperRoot, full).split(path.sep).join("/"));
      }
    } catch {
      // File optional in mock harnesses
    }
  }

  return [...relSet].sort();
}

async function computeHelperSourceHash(
  deps: SimulatorBuildDeps,
  helperRoot: string,
): Promise<string> {
  const relFiles = await collectTrackedHelperSourceFiles(deps, helperRoot);
  const hash = createHash("sha256");
  for (const rel of relFiles) {
    hash.update(rel, "utf8");
    hash.update("\0");
    try {
      const content = await deps.readFile(path.join(helperRoot, rel));
      hash.update(Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8"));
    } catch {
      // Ignore transient unreadable file in mock harnesses
    }
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}

export async function resolveSimulatorCacheDir(
  deps: SimulatorBuildDeps,
  helperRoot: string,
  signal?: AbortSignal,
): Promise<string> {
  const env = deps.env?.() ?? process.env;
  const explicit = env.TEA_IOS_HELPER_CACHE_DIR?.trim();
  if (explicit) return explicit;

  const defaultVersion = getTeaPackageVersion();
  let version = defaultVersion;
  try {
    const plistRaw = asTextOutput(
      await deps.readFile(path.join(helperRoot, "Host", "Info.plist"), "utf8"),
    );
    version = parsePlistShortVersion(plistRaw) ?? defaultVersion;
  } catch {
    // Fall back to package version
  }

  let xcodeTag = "unknown";
  try {
    const verOut = await deps.execFile("xcodebuild", ["-version"], {
      timeout: 10_000,
      signal,
    });
    if (verOut.success) {
      xcodeTag = parseXcodeVersionTag(asTextOutput(verOut.stdout));
    }
  } catch (err) {
    if (err instanceof DeviceError && err.kind === "timeout") throw err;
  }

  const sourceHash = await computeHelperSourceHash(deps, helperRoot);
  const homeDir = deps.homeDir?.() ?? os.homedir();

  return path.join(
    homeDir,
    ".TEA",
    "ios-helper",
    `${version}-${getArch(deps)}-${xcodeTag}-${sourceHash}`,
  );
}

export async function findCachedXctestrun(
  deps: SimulatorBuildDeps,
  productsDir: string,
): Promise<string | null> {
  try {
    const entries = await deps.readDir(productsDir);
    const match = entries.find((name) => name.endsWith(".xctestrun"));
    return match ? path.join(productsDir, match) : null;
  } catch {
    return null;
  }
}

export interface ReadySimulatorBuild {
  xctestrunPath: string;
  cacheDir: string;
  productsDir: string;
}

async function findReadyInDir(
  deps: SimulatorBuildDeps,
  cacheDir: string,
): Promise<ReadySimulatorBuild | null> {
  const productsDir = path.join(cacheDir, "Build", "Products");
  const cached = await findCachedXctestrun(deps, productsDir);
  return cached ? { xctestrunPath: cached, cacheDir, productsDir } : null;
}

/**
 * Pure read-only lookup for an already-ready iOS Simulator helper `.xctestrun`.
 * Never invokes `xcodebuild` or `build-simulator.sh` and never downloads over the network.
 */
export async function findReadySimulatorXctestrun(
  deps: SimulatorBuildDeps,
  signal?: AbortSignal,
): Promise<ReadySimulatorBuild | null> {
  const env = deps.env?.() ?? process.env;
  const explicitCacheDir = env.TEA_IOS_HELPER_CACHE_DIR?.trim();
  if (explicitCacheDir) {
    return findReadyInDir(deps, explicitCacheDir);
  }

  const homeDir = deps.homeDir?.() ?? os.homedir();
  const releaseDir = resolvePrebuiltSimulatorReleaseDir(homeDir);
  let checkedReleaseDir = false;

  if (env.TEA_RELEASE_BASE_URL?.trim()) {
    checkedReleaseDir = true;
    const releaseHit = await findReadyInDir(deps, releaseDir);
    if (releaseHit) return releaseHit;
  }

  let helperRoot: string | null = null;
  try {
    helperRoot = await resolveHelperRootDir(deps);
  } catch {
    helperRoot = null;
  }

  if (helperRoot) {
    const cacheDir = await resolveSimulatorCacheDir(deps, helperRoot, signal);
    const localHit = await findReadyInDir(deps, cacheDir);
    if (localHit) return localHit;
  }

  if (!checkedReleaseDir) {
    return findReadyInDir(deps, releaseDir);
  }
  return null;
}
