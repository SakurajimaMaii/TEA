import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { combineAbortSignals } from "../../abort.js";
import {
  type ExecFileFn,
  defaultExecFile,
  execFailureDetail,
} from "../process.js";
import { DeviceError, redactHomePath } from "../types.js";

export const DEFAULT_GITHUB_RELEASE_BASE_URL_PREFIX =
  "https://github.com/cipherTing/TEA/releases/download";
export const SHA256SUMS_FILENAME = "SHA256SUMS.txt";

const DEFAULT_CHECKSUM_TIMEOUT_MS = 30_000;
const DEFAULT_ARCHIVE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_EXTRACT_TIMEOUT_MS = 120_000;

let cachedPackageVersion: string | null = null;

/**
 * Reads the package version dynamically from `mcp_server/package.json`
 * (single source of truth; zero hardcoded release versions).
 */
export function getTeaPackageVersion(): string {
  if (cachedPackageVersion) return cachedPackageVersion;
  const raw = readFileSync(new URL("../../../package.json", import.meta.url), "utf8");
  const parsed = JSON.parse(raw) as { version?: unknown };
  const version = typeof parsed.version === "string" ? parsed.version.trim() : "";
  if (!version) {
    throw DeviceError.command("Could not read package version from mcp_server/package.json.");
  }
  cachedPackageVersion = version;
  return version;
}

function normalizeReleaseVersion(version?: string): string {
  const raw = (version ?? getTeaPackageVersion()).trim().replace(/^v/i, "");
  if (!raw || /[/\\]/.test(raw) || raw === "." || raw === ".." || /\s/.test(raw)) {
    throw DeviceError.failure(
      "invalid_argument",
      `Invalid TEA release version: ${JSON.stringify(version ?? "")}`,
    );
  }
  return raw;
}

export function simulatorReleaseAssetName(version?: string): string {
  return `tea-ios-helper-simulator-v${normalizeReleaseVersion(version)}.zip`;
}

export function resolveReleaseBaseUrl(opts?: {
  version?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const override = (opts?.env ?? process.env).TEA_RELEASE_BASE_URL?.trim();
  if (override) return override.replace(/\/+$/, "");
  return `${DEFAULT_GITHUB_RELEASE_BASE_URL_PREFIX}/v${normalizeReleaseVersion(opts?.version)}`;
}

export function resolvePrebuiltSimulatorReleaseDir(homeDir: string, version?: string): string {
  return path.join(
    homeDir,
    ".TEA",
    "ios-helper",
    "releases",
    `v${normalizeReleaseVersion(version)}`,
    "simulator",
  );
}

/**
 * Parses a standard `sha256sum` / `shasum -a 256` manifest (`<64-hex>  <filename>`)
 * and returns the lowercase hex SHA-256 for `filename`, or `null` when missing,
 * malformed, or conflicting.
 */
export function parseSha256Sums(content: string, filename: string): string | null {
  let matched: string | null = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const hash = match[1]!.toLowerCase();
    const entryName = match[2]!.trim().replace(/^\.\//, "");
    if (entryName !== filename) continue;
    if (matched !== null && matched !== hash) return null;
    matched = hash;
  }
  return matched;
}

function redactInText(text: string, homeDir: string): string {
  const trimmedHome = homeDir.replace(/\/+$/, "");
  return trimmedHome ? text.split(trimmedHome).join("~") : text;
}

function formatFetchErrorDetail(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message && cause.message !== err.message) {
      return `${err.message} (${cause.message})`;
    }
    return err.message;
  }
  return String(err);
}

function classifyDownloadError(
  err: unknown,
  action: string,
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
  timeoutSignal?: AbortSignal,
): DeviceError {
  if (err instanceof DeviceError) return err;
  if (signal?.aborted) return DeviceError.timeout(`Cancelled while ${action} ${url}.`);
  if (timeoutSignal?.aborted || (err instanceof Error && err.name === "TimeoutError")) {
    return DeviceError.timeout(`Timed out after ${timeoutMs}ms while ${action} ${url}.`);
  }
  return DeviceError.unreachable(`Failed while ${action} ${url}: ${formatFetchErrorDetail(err)}`);
}

async function fetchWithTimeout(
  fetchFn: typeof globalThis.fetch,
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Response> {
  if (signal?.aborted) {
    throw DeviceError.timeout(`Cancelled while downloading ${url}.`);
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  let res: Response;
  try {
    res = await fetchFn(url, {
      redirect: "follow",
      signal: combineAbortSignals(timeoutSignal, signal),
    });
  } catch (err) {
    throw classifyDownloadError(err, "downloading", url, timeoutMs, signal, timeoutSignal);
  }

  if (!res.ok) {
    const statusSuffix = res.statusText ? ` ${res.statusText}` : "";
    await res.body?.cancel().catch(() => {});
    throw DeviceError.unreachable(`Failed to download ${url}: HTTP ${res.status}${statusSuffix}.`);
  }
  return res;
}

async function streamResponseToFileAndHash(
  res: Response,
  destPath: string,
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  const fh = await fsp.open(destPath, "w");
  try {
    if (res.body) {
      for await (const chunk of res.body) {
        if (signal?.aborted) {
          throw DeviceError.timeout(`Cancelled while downloading ${url}.`);
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buf.length === 0) continue;
        hash.update(buf);
        await fh.write(buf);
        bytes += buf.length;
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      hash.update(buf);
      await fh.write(buf);
      bytes = buf.length;
    }
  } catch (err) {
    throw classifyDownloadError(err, "reading", url, timeoutMs, signal);
  } finally {
    await fh.close().catch(() => {});
  }
  return { sha256: hash.digest("hex").toLowerCase(), bytes };
}

function isEnoentError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (err as NodeJS.ErrnoException).code === "ENOENT" || /\bENOENT\b/.test(err.message);
}

function isSafeZipEntryPath(entryName: string): boolean {
  if (!entryName || entryName.includes("\0") || entryName.includes("\\")) return false;
  if (entryName.startsWith("/") || /^[A-Za-z]:/.test(entryName)) return false;
  return !entryName.split("/").some((seg) => seg === "..");
}

interface ZipCentralDirectoryEntry {
  name: string;
  isSymlink: boolean;
}

function listZipCentralDirectoryEntries(zipBytes: Buffer): ZipCentralDirectoryEntry[] | null {
  const MIN_EOCD_LEN = 22;
  const MAX_COMMENT_LEN = 0xffff;
  if (zipBytes.length < MIN_EOCD_LEN) return null;

  const searchStart = Math.max(0, zipBytes.length - MIN_EOCD_LEN - MAX_COMMENT_LEN);
  let eocdOffset = -1;
  for (let i = zipBytes.length - MIN_EOCD_LEN; i >= searchStart; i -= 1) {
    if (
      zipBytes.readUInt32LE(i) === 0x06054b50 &&
      i + MIN_EOCD_LEN + zipBytes.readUInt16LE(i + 20) === zipBytes.length
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return null;

  const entryCount = zipBytes.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBytes.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBytes.readUInt32LE(eocdOffset + 16);
  if (
    entryCount === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff ||
    cdOffset + cdSize > eocdOffset
  ) {
    return null;
  }

  const entries: ZipCentralDirectoryEntry[] = [];
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let idx = 0; idx < entryCount; idx += 1) {
    if (pos + 46 > cdEnd || zipBytes.readUInt32LE(pos) !== 0x02014b50) return null;
    const versionMadeBy = zipBytes.readUInt16LE(pos + 4);
    const nameLen = zipBytes.readUInt16LE(pos + 28);
    const extraLen = zipBytes.readUInt16LE(pos + 30);
    const commentLen = zipBytes.readUInt16LE(pos + 32);
    const externalAttr = zipBytes.readUInt32LE(pos + 38);
    const headerEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdEnd) return null;
    const name = zipBytes.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    const madeByUnix = (versionMadeBy >>> 8) === 3;
    const unixMode = (externalAttr >>> 16) & 0o170000;
    const isSymlink = madeByUnix && unixMode === 0o120000;
    entries.push({ name, isSymlink });
    pos = headerEnd;
  }
  if (pos !== cdEnd) return null;
  return entries;
}

async function validateZipEntriesBeforeExtract(zipPath: string, homeDir: string): Promise<void> {
  const redactedZip = redactHomePath(zipPath, homeDir);
  const entries = listZipCentralDirectoryEntries(await fsp.readFile(zipPath));
  if (!entries) {
    throw DeviceError.command(`Downloaded archive ${redactedZip} is not a valid ZIP archive.`);
  }
  for (const entry of entries) {
    if (!isSafeZipEntryPath(entry.name)) {
      throw DeviceError.command(
        `Refusing to extract unsafe ZIP entry ${JSON.stringify(entry.name)} from ${redactedZip}.`,
      );
    }
    if (entry.isSymlink) {
      throw DeviceError.command(
        `Refusing to extract unsafe ZIP symlink entry ${JSON.stringify(entry.name)} from ${redactedZip}.`,
      );
    }
  }
}

function isPathContainedIn(rootReal: string, candidate: string): boolean {
  const rel = path.relative(rootReal, candidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

async function assertExtractedTreeContained(rootDir: string, homeDir: string): Promise<void> {
  const realRoot = await fsp.realpath(rootDir);
  const redactedRoot = redactHomePath(rootDir, homeDir);
  const queue: string[] = [realRoot];

  while (queue.length > 0) {
    const dir = queue.pop()!;
    for (const name of await fsp.readdir(dir)) {
      const full = path.join(dir, name);
      const st = await fsp.lstat(full);
      if (st.isSymbolicLink()) {
        const directResolved = path.resolve(dir, await fsp.readlink(full));
        if (!isPathContainedIn(realRoot, directResolved)) {
          throw DeviceError.command(
            `Refusing extracted archive in ${redactedRoot}: symlink escapes archive root (${name}).`,
          );
        }
        const finalReal = await fsp.realpath(full).catch(() => null);
        if (finalReal !== null && !isPathContainedIn(realRoot, finalReal)) {
          throw DeviceError.command(
            `Refusing extracted archive in ${redactedRoot}: symlink chain escapes archive root (${name}).`,
          );
        }
      } else if (st.isDirectory()) {
        queue.push(full);
      }
    }
  }
}

async function extractSimulatorZip(
  zipPath: string,
  destDir: string,
  homeDir: string,
  opts: {
    execFile: ExecFileFn;
    platform?: NodeJS.Platform;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<void> {
  await validateZipEntriesBeforeExtract(zipPath, homeDir);

  const timeout = opts.timeoutMs ?? DEFAULT_EXTRACT_TIMEOUT_MS;
  const redactedZip = redactHomePath(zipPath, homeDir);
  const redactedDest = redactHomePath(destDir, homeDir);
  const commands: Array<[string, string[]]> =
    (opts.platform ?? process.platform) === "darwin"
      ? [
          ["ditto", ["-x", "-k", zipPath, destDir]],
          ["unzip", ["-q", "-o", zipPath, "-d", destDir]],
        ]
      : [["unzip", ["-q", "-o", zipPath, "-d", destDir]]];

  for (let i = 0; i < commands.length; i += 1) {
    const [tool, args] = commands[i]!;
    try {
      const res = await opts.execFile(tool, args, { timeout, signal: opts.signal });
      if (!res.success) {
        throw DeviceError.command(
          `Failed to extract ${redactedZip} into ${redactedDest} via ${tool}: ${redactInText(execFailureDetail(res, `${tool} exited non-zero`), homeDir)}`,
        );
      }
      break;
    } catch (err) {
      if (err instanceof DeviceError) throw err;
      if (i + 1 < commands.length && isEnoentError(err)) continue;
      throw DeviceError.command(
        `Failed to extract ${redactedZip} via ${tool}: ${redactInText(err instanceof Error ? err.message : String(err), homeDir)}`,
      );
    }
  }

  await assertExtractedTreeContained(destDir, homeDir);
}

async function findExtractedXctestrun(rootDir: string): Promise<string | null> {
  const productsDir = path.join(rootDir, "Build", "Products");
  const entries = await fsp.readdir(productsDir).catch(() => [] as string[]);
  for (const name of [...entries].sort()) {
    if (!name.endsWith(".xctestrun")) continue;
    const st = await fsp.lstat(path.join(productsDir, name)).catch(() => null);
    if (st?.isFile()) return name;
  }
  return null;
}

export interface DownloadSimulatorReleaseOptions {
  homeDir?: string;
  version?: string;
  targetDir?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  execFile?: ExecFileFn;
  platform?: NodeJS.Platform;
  checksumTimeoutMs?: number;
  archiveTimeoutMs?: number;
  extractTimeoutMs?: number;
  signal?: AbortSignal;
  log?: (line: string) => void;
}

export interface DownloadedSimulatorRelease {
  xctestrunPath: string;
  cacheDir: string;
  productsDir: string;
  version: string;
  sha256: string;
  assetUrl: string;
}

/**
 * Downloads the prebuilt iOS Simulator helper archive from GitHub Releases
 * (or `TEA_RELEASE_BASE_URL`), enforces mandatory `SHA256SUMS.txt` verification,
 * extracts into a sibling temp directory, verifies `Build/Products/*.xctestrun`,
 * and swaps into the target cache directory.
 */
export async function downloadAndExtractSimulatorRelease(
  opts: DownloadSimulatorReleaseOptions = {},
): Promise<DownloadedSimulatorRelease> {
  const homeDir = opts.homeDir ?? os.homedir();
  const env = opts.env ?? process.env;
  const version = normalizeReleaseVersion(opts.version);
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const execFileFn = opts.execFile ?? defaultExecFile;
  const log = opts.log ?? (() => {});

  const baseUrl = resolveReleaseBaseUrl({ version, env });
  const assetName = simulatorReleaseAssetName(version);
  const checksumsUrl = `${baseUrl}/${SHA256SUMS_FILENAME}`;
  const assetUrl = `${baseUrl}/${assetName}`;
  const targetDir = opts.targetDir ?? resolvePrebuiltSimulatorReleaseDir(homeDir, version);
  const parentDir = path.dirname(targetDir);
  const redactedTarget = redactHomePath(targetDir, homeDir);

  const checksumTimeoutMs = opts.checksumTimeoutMs ?? DEFAULT_CHECKSUM_TIMEOUT_MS;
  log(`Downloading ${SHA256SUMS_FILENAME} from ${checksumsUrl}...`);
  const checksumsRes = await fetchWithTimeout(fetchFn, checksumsUrl, checksumTimeoutMs, opts.signal);
  let checksumsText: string;
  try {
    checksumsText = await checksumsRes.text();
  } catch (err) {
    throw classifyDownloadError(err, "reading", checksumsUrl, checksumTimeoutMs, opts.signal);
  }

  const expectedSha256 = parseSha256Sums(checksumsText, assetName);
  if (!expectedSha256) {
    throw DeviceError.command(
      `${SHA256SUMS_FILENAME} (${checksumsUrl}) does not contain a valid SHA-256 entry for ${assetName}.`,
    );
  }

  await fsp.mkdir(parentDir, { recursive: true });
  const tmpZipPath = path.join(parentDir, `${assetName}.tmp-${randomUUID()}`);
  const tmpExtractDir = path.join(parentDir, `.simulator.extract-${randomUUID()}`);
  let extractMovedToTarget = false;

  try {
    log(`Downloading ${assetName} from ${assetUrl}...`);
    const archiveTimeoutMs = opts.archiveTimeoutMs ?? DEFAULT_ARCHIVE_TIMEOUT_MS;
    const assetRes = await fetchWithTimeout(fetchFn, assetUrl, archiveTimeoutMs, opts.signal);
    const { sha256: actualSha256 } = await streamResponseToFileAndHash(
      assetRes,
      tmpZipPath,
      assetUrl,
      archiveTimeoutMs,
      opts.signal,
    );

    if (actualSha256 !== expectedSha256) {
      throw DeviceError.command(
        `SHA-256 mismatch for ${assetName} (${assetUrl}): expected ${expectedSha256}, got ${actualSha256}.`,
      );
    }
    log(`Verified SHA-256 (${actualSha256.slice(0, 16)}...) for ${assetName}.`);

    log(`Extracting ${assetName} to ${redactedTarget}...`);
    await fsp.mkdir(tmpExtractDir, { recursive: true });
    await extractSimulatorZip(tmpZipPath, tmpExtractDir, homeDir, {
      execFile: execFileFn,
      platform: opts.platform,
      signal: opts.signal,
      timeoutMs: opts.extractTimeoutMs,
    });

    const xctestrunFileName = await findExtractedXctestrun(tmpExtractDir);
    if (!xctestrunFileName) {
      throw DeviceError.command(
        `Downloaded archive ${assetName} (${assetUrl}) is missing Build/Products/*.xctestrun after extraction.`,
      );
    }

    try {
      await fsp.rm(targetDir, { recursive: true, force: true });
      await fsp.rename(tmpExtractDir, targetDir);
      extractMovedToTarget = true;
    } catch (err) {
      throw DeviceError.command(
        `Failed to install extracted simulator helper into ${redactedTarget}: ${redactInText(err instanceof Error ? err.message : String(err), homeDir)}`,
      );
    }

    const productsDir = path.join(targetDir, "Build", "Products");
    return {
      xctestrunPath: path.join(productsDir, xctestrunFileName),
      cacheDir: targetDir,
      productsDir,
      version,
      sha256: actualSha256,
      assetUrl,
    };
  } finally {
    await fsp.rm(tmpZipPath, { force: true }).catch(() => {});
    if (!extractMovedToTarget) {
      await fsp.rm(tmpExtractDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
