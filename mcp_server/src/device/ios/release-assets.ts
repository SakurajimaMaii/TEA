import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DeviceError, redactHomePath } from "../types.js";
import {
  type ExecFileOptions,
  type ExecFileResult,
  defaultExecFile,
  execFailureDetail,
} from "./process.js";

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
  const env = opts?.env ?? process.env;
  const override = env.TEA_RELEASE_BASE_URL?.trim();
  if (override) {
    return override.replace(/\/+$/, "");
  }
  const ver = normalizeReleaseVersion(opts?.version);
  return `${DEFAULT_GITHUB_RELEASE_BASE_URL_PREFIX}/v${ver}`;
}

export function resolvePrebuiltSimulatorReleaseDir(
  homeDir: string,
  version?: string,
): string {
  const ver = normalizeReleaseVersion(version);
  return path.join(homeDir, ".TEA", "ios-helper", "releases", `v${ver}`, "simulator");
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
    if (matched !== null && matched !== hash) {
      return null;
    }
    matched = hash;
  }
  return matched;
}

function redactHomeInText(text: string, homeDir: string): string {
  const trimmedHome = homeDir.replace(/\/+$/, "");
  if (!trimmedHome) return text;
  return text.split(trimmedHome).join("~");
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
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  let res: Response;
  try {
    res = await fetchFn(url, {
      redirect: "follow",
      signal: combinedSignal,
    });
  } catch (err) {
    if (signal?.aborted) {
      throw DeviceError.timeout(`Cancelled while downloading ${url}.`);
    }
    if (timeoutSignal.aborted) {
      throw DeviceError.timeout(`Timed out after ${timeoutMs}ms while downloading ${url}.`);
    }
    throw DeviceError.unreachable(
      `Failed to download ${url}: ${formatFetchErrorDetail(err)}`,
    );
  }

  if (!res.ok) {
    const statusSuffix = res.statusText ? ` ${res.statusText}` : "";
    // Drain body best-effort to avoid holding sockets open
    await res.body?.cancel().catch(() => {});
    throw DeviceError.unreachable(
      `Failed to download ${url}: HTTP ${res.status}${statusSuffix}.`,
    );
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
    if (err instanceof DeviceError) throw err;
    if (signal?.aborted) {
      throw DeviceError.timeout(`Cancelled while downloading ${url}.`);
    }
    if (err instanceof Error && err.name === "TimeoutError") {
      throw DeviceError.timeout(`Timed out after ${timeoutMs}ms while downloading ${url}.`);
    }
    throw DeviceError.unreachable(
      `Failed while reading ${url}: ${formatFetchErrorDetail(err)}`,
    );
  } finally {
    await fh.close().catch(() => {});
  }
  return { sha256: hash.digest("hex").toLowerCase(), bytes };
}

function isEnoentError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === "ENOENT" || /\bENOENT\b/.test(err.message);
}

function isSafeZipEntryPath(entryName: string): boolean {
  if (!entryName || entryName.includes("\0") || entryName.includes("\\")) {
    return false;
  }
  if (entryName.startsWith("/") || /^[A-Za-z]:/.test(entryName)) {
    return false;
  }
  const segments = entryName.split("/");
  return !segments.some((seg) => seg === "..");
}

function listZipCentralDirectoryEntries(zipBytes: Buffer): string[] | null {
  const MIN_EOCD_LEN = 22;
  const MAX_COMMENT_LEN = 0xffff;
  if (zipBytes.length < MIN_EOCD_LEN) return null;

  const searchStart = Math.max(0, zipBytes.length - MIN_EOCD_LEN - MAX_COMMENT_LEN);
  let eocdOffset = -1;
  for (let i = zipBytes.length - MIN_EOCD_LEN; i >= searchStart; i -= 1) {
    if (zipBytes.readUInt32LE(i) === 0x06054b50) {
      const commentLen = zipBytes.readUInt16LE(i + 20);
      if (i + MIN_EOCD_LEN + commentLen === zipBytes.length) {
        eocdOffset = i;
        break;
      }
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

  const entries: string[] = [];
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let idx = 0; idx < entryCount; idx += 1) {
    if (pos + 46 > cdEnd || zipBytes.readUInt32LE(pos) !== 0x02014b50) {
      return null;
    }
    const nameLen = zipBytes.readUInt16LE(pos + 28);
    const extraLen = zipBytes.readUInt16LE(pos + 30);
    const commentLen = zipBytes.readUInt16LE(pos + 32);
    const headerEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdEnd) return null;
    const name = zipBytes.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    entries.push(name);
    pos = headerEnd;
  }
  return entries;
}

async function validateZipEntriesBeforeExtract(
  zipPath: string,
  homeDir: string,
): Promise<void> {
  const redactedZip = redactHomePath(zipPath, homeDir);
  const zipBytes = await fsp.readFile(zipPath);
  const entries = listZipCentralDirectoryEntries(zipBytes);
  if (!entries) {
    throw DeviceError.command(
      `Downloaded archive ${redactedZip} is not a valid ZIP archive.`,
    );
  }
  for (const entryName of entries) {
    if (!isSafeZipEntryPath(entryName)) {
      throw DeviceError.command(
        `Refusing to extract unsafe ZIP entry ${JSON.stringify(entryName)} from ${redactedZip}.`,
      );
    }
  }
}

function isPathContainedIn(rootReal: string, candidate: string): boolean {
  const rel = path.relative(rootReal, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function assertExtractedTreeContained(
  rootDir: string,
  homeDir: string,
): Promise<void> {
  const realRoot = await fsp.realpath(rootDir);
  const redactedRoot = redactHomePath(rootDir, homeDir);
  const queue: string[] = [realRoot];

  while (queue.length > 0) {
    const dir = queue.pop()!;
    const names = await fsp.readdir(dir);
    for (const name of names) {
      const full = path.join(dir, name);
      const st = await fsp.lstat(full);
      if (st.isSymbolicLink()) {
        const linkTarget = await fsp.readlink(full);
        const directResolved = path.resolve(dir, linkTarget);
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
    execFile: (
      file: string,
      args: readonly string[],
      execOpts?: ExecFileOptions,
    ) => Promise<ExecFileResult>;
    platform?: NodeJS.Platform;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<void> {
  await validateZipEntriesBeforeExtract(zipPath, homeDir);

  const platform = opts.platform ?? process.platform;
  const timeout = opts.timeoutMs ?? DEFAULT_EXTRACT_TIMEOUT_MS;
  const redactedZip = redactHomePath(zipPath, homeDir);
  const redactedDest = redactHomePath(destDir, homeDir);

  let extracted = false;
  if (platform === "darwin") {
    try {
      const dittoOut = await opts.execFile("ditto", ["-x", "-k", zipPath, destDir], {
        timeout,
        signal: opts.signal,
      });
      if (dittoOut.success) {
        extracted = true;
      } else {
        throw DeviceError.command(
          `Failed to extract ${redactedZip} into ${redactedDest} via ditto: ${redactHomeInText(execFailureDetail(dittoOut, "ditto exited non-zero"), homeDir)}`,
        );
      }
    } catch (err) {
      if (err instanceof DeviceError) throw err;
      if (!isEnoentError(err)) {
        throw DeviceError.command(
          `Failed to extract ${redactedZip} via ditto: ${redactHomeInText(err instanceof Error ? err.message : String(err), homeDir)}`,
        );
      }
      // Fall through to unzip when ditto is unavailable
    }
  }

  if (!extracted) {
    let unzipOut: ExecFileResult;
    try {
      unzipOut = await opts.execFile("unzip", ["-q", "-o", zipPath, "-d", destDir], {
        timeout,
        signal: opts.signal,
      });
    } catch (err) {
      if (err instanceof DeviceError) throw err;
      throw DeviceError.command(
        `Failed to extract ${redactedZip} via unzip: ${redactHomeInText(err instanceof Error ? err.message : String(err), homeDir)}`,
      );
    }
    if (!unzipOut.success) {
      throw DeviceError.command(
        `Failed to extract ${redactedZip} into ${redactedDest} via unzip: ${redactHomeInText(execFailureDetail(unzipOut, "unzip exited non-zero"), homeDir)}`,
      );
    }
  }

  await assertExtractedTreeContained(destDir, homeDir);
}

async function findExtractedXctestrun(rootDir: string): Promise<string | null> {
  const productsDir = path.join(rootDir, "Build", "Products");
  let entries: string[];
  try {
    entries = await fsp.readdir(productsDir);
  } catch {
    return null;
  }
  for (const name of [...entries].sort()) {
    if (!name.endsWith(".xctestrun")) continue;
    const candidate = path.join(productsDir, name);
    try {
      const st = await fsp.lstat(candidate);
      if (st.isFile()) return name;
    } catch {
      // Ignore unreadable entry
    }
  }
  return null;
}

export interface DownloadSimulatorReleaseOptions {
  homeDir?: string;
  version?: string;
  targetDir?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  execFile?: (
    file: string,
    args: readonly string[],
    opts?: ExecFileOptions,
  ) => Promise<ExecFileResult>;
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
 * and atomically swaps into the target cache directory.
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
  const checksumsRes = await fetchWithTimeout(
    fetchFn,
    checksumsUrl,
    checksumTimeoutMs,
    opts.signal,
  );
  let checksumsText: string;
  try {
    checksumsText = await checksumsRes.text();
  } catch (err) {
    if (opts.signal?.aborted) {
      throw DeviceError.timeout(`Cancelled while reading ${checksumsUrl}.`);
    }
    if (err instanceof Error && err.name === "TimeoutError") {
      throw DeviceError.timeout(`Timed out after ${checksumTimeoutMs}ms while reading ${checksumsUrl}.`);
    }
    throw DeviceError.unreachable(
      `Failed to read ${checksumsUrl}: ${formatFetchErrorDetail(err)}`,
    );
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
  const backupDir = path.join(parentDir, `.simulator.old-${randomUUID()}`);
  let extractMovedToTarget = false;
  let backupCreated = false;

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

    // Atomically swap extracted directory into targetDir on the same filesystem.
    try {
      await fsp.stat(targetDir);
      await fsp.rename(targetDir, backupDir);
      backupCreated = true;
    } catch (err) {
      if (!isEnoentError(err)) {
        throw DeviceError.command(
          `Failed to prepare target directory ${redactedTarget}: ${redactHomeInText(err instanceof Error ? err.message : String(err), homeDir)}`,
        );
      }
    }

    try {
      await fsp.rename(tmpExtractDir, targetDir);
      extractMovedToTarget = true;
    } catch (err) {
      if (backupCreated) {
        await fsp.rename(backupDir, targetDir).catch(() => {});
        backupCreated = false;
      }
      throw DeviceError.command(
        `Failed to install extracted simulator helper into ${redactedTarget}: ${redactHomeInText(err instanceof Error ? err.message : String(err), homeDir)}`,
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
    if (backupCreated) {
      await fsp.rm(backupDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
