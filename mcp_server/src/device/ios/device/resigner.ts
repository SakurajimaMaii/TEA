import { createHash, randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type ExecFileFn,
  asTextOutput,
  defaultExecFile,
  execFailureDetail,
} from "../../process.js";
import { DeviceError, redactHomePath } from "../../types.js";
import {
  type PlistValue,
  isPlistDict,
  normalizeIosUdid,
  parsePlistXml,
  serializePlistXml,
} from "../plist.js";
import { SIMULATOR_RUNNER_BUNDLE_ID } from "../simulator-build.js";

export const DEFAULT_DEVICE_RUNNER_BUNDLE_ID = SIMULATOR_RUNNER_BUNDLE_ID;

const FORBIDDEN_EMBEDDED_FRAMEWORK_PATTERNS: readonly RegExp[] = [
  /^XC.*\.framework$/i,
  /^Testing\.framework$/i,
  /^_Testing_Foundation\.framework$/i,
  /^libXCTestSwiftSupport\.dylib$/i,
];

const SIGNABLE_FRAMEWORK_EXTS = new Set([".framework", ".dylib"]);
const VALID_IDENTITY_LINE_RE = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"\s*$/;

export interface ParsedProvisioningProfile {
  uuid: string;
  name: string;
  appIdPrefix: string;
  bundlePattern: string;
  teamId: string;
  getTaskAllow: boolean;
  developerCertSha1s: string[];
  provisionedDevices: string[];
  provisionsAllDevices: boolean;
  expirationEpochMs: number;
  filePath: string;
  rawEntitlements?: Record<string, PlistValue>;
}

export function parseProvisioningProfilePlist(
  xml: string,
  filePath: string,
  displayPath: string = filePath,
): ParsedProvisioningProfile {
  const root = parsePlistXml(xml);
  if (!isPlistDict(root)) {
    throw DeviceError.failure(
      "signing_profile_invalid",
      `Provisioning profile ${displayPath} root plist must be a dictionary.`,
    );
  }

  const uuid = typeof root.UUID === "string" ? root.UUID.trim() : "";
  if (!uuid) {
    throw DeviceError.failure(
      "signing_profile_invalid",
      `Provisioning profile ${displayPath} is missing UUID.`,
    );
  }

  const name =
    typeof root.Name === "string" && root.Name.trim() ? root.Name.trim() : path.basename(filePath);

  const entitlements = isPlistDict(root.Entitlements) ? root.Entitlements : null;
  if (!entitlements) {
    throw DeviceError.failure(
      "signing_profile_invalid",
      `Provisioning profile ${name} (${uuid}) is missing Entitlements.`,
    );
  }

  const appIdRaw =
    typeof entitlements["application-identifier"] === "string"
      ? entitlements["application-identifier"].trim()
      : "";
  if (!appIdRaw || !appIdRaw.includes(".")) {
    throw DeviceError.failure(
      "signing_profile_invalid",
      `Provisioning profile ${name} (${uuid}) has invalid application-identifier "${appIdRaw}".`,
    );
  }

  const nonEmptyStrings = (arr: unknown): string[] =>
    Array.isArray(arr)
      ? arr
          .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          .map((x) => x.trim())
      : [];

  const teamIdentifiers = nonEmptyStrings(root.TeamIdentifier);
  const appIdPrefixes = nonEmptyStrings(root.ApplicationIdentifierPrefix);
  const appIdPrefix = appIdPrefixes[0] || appIdRaw.slice(0, appIdRaw.indexOf("."));
  if (!appIdRaw.startsWith(`${appIdPrefix}.`)) {
    throw DeviceError.failure(
      "signing_profile_invalid",
      `Provisioning profile ${name} (${uuid}) application-identifier "${appIdRaw}" does not match prefix "${appIdPrefix}".`,
    );
  }
  const bundlePattern = appIdRaw.slice(appIdPrefix.length + 1);
  if (!bundlePattern) {
    throw DeviceError.failure(
      "signing_profile_invalid",
      `Provisioning profile ${name} (${uuid}) has an empty bundle identifier pattern.`,
    );
  }

  const entTeamId =
    typeof entitlements["com.apple.developer.team-identifier"] === "string"
      ? entitlements["com.apple.developer.team-identifier"].trim()
      : "";
  const teamId = teamIdentifiers[0] || entTeamId || appIdPrefix;
  const developerCertSha1s = Array.isArray(root.DeveloperCertificates)
    ? root.DeveloperCertificates.filter((item): item is Buffer => Buffer.isBuffer(item) && item.length > 0)
        .map((item) => createHash("sha1").update(item).digest("hex").toUpperCase())
    : [];

  let expirationEpochMs: number;
  if (root.ExpirationDate instanceof Date) {
    expirationEpochMs = root.ExpirationDate.getTime();
  } else if (typeof root.ExpirationDate === "string") {
    expirationEpochMs = Date.parse(root.ExpirationDate);
  } else {
    throw DeviceError.failure(
      "signing_profile_invalid",
      `Provisioning profile ${name} (${uuid}) is missing ExpirationDate.`,
    );
  }
  if (!Number.isFinite(expirationEpochMs)) {
    throw DeviceError.failure(
      "signing_profile_invalid",
      `Provisioning profile ${name} (${uuid}) has an invalid ExpirationDate.`,
    );
  }

  return {
    uuid,
    name,
    appIdPrefix,
    bundlePattern,
    teamId,
    getTaskAllow: entitlements["get-task-allow"] === true,
    developerCertSha1s,
    provisionedDevices: nonEmptyStrings(root.ProvisionedDevices),
    provisionsAllDevices: root.ProvisionsAllDevices === true,
    expirationEpochMs,
    filePath,
    rawEntitlements: entitlements,
  };
}

export function deriveConcreteBundleIdAndEntitlements(
  profile: ParsedProvisioningProfile,
  defaultRunnerBundleId: string = DEFAULT_DEVICE_RUNNER_BUNDLE_ID,
): {
  bundleId: string;
  applicationIdentifier: string;
  entitlementsXml: string;
} {
  const pattern = profile.bundlePattern.trim();
  const fallbackRunner = defaultRunnerBundleId.trim();
  if (!fallbackRunner || fallbackRunner.includes("*")) {
    throw DeviceError.failure(
      "signing_profile_invalid",
      `Default runner bundle ID must be a concrete identifier without '*', got "${defaultRunnerBundleId}".`,
    );
  }

  let bundleId: string;
  if (!pattern.includes("*")) {
    bundleId = pattern;
  } else if (pattern === "*") {
    bundleId = fallbackRunner;
  } else if (pattern.endsWith(".*") && !pattern.slice(0, -1).includes("*")) {
    const prefix = pattern.slice(0, -1); // retains trailing dot, e.g. "com.acme."
    bundleId =
      fallbackRunner.startsWith(prefix) && fallbackRunner.length > prefix.length
        ? fallbackRunner
        : `${prefix}tea-helper.xctrunner`;
  } else {
    throw DeviceError.failure(
      "signing_profile_invalid",
      `Unsupported wildcard application-identifier pattern "${profile.appIdPrefix}.${pattern}".`,
    );
  }

  const applicationIdentifier = `${profile.appIdPrefix}.${bundleId}`;
  if (!bundleId || applicationIdentifier.includes("*")) {
    throw DeviceError.failure(
      "signing_profile_invalid",
      `Derived application-identifier must be concrete without '*', got "${applicationIdentifier}".`,
    );
  }

  const entitlements: { [key: string]: PlistValue } = {
    "application-identifier": applicationIdentifier,
    "com.apple.developer.team-identifier": profile.teamId,
    "get-task-allow": profile.getTaskAllow,
  };

  const rawKeychainGroups = profile.rawEntitlements?.["keychain-access-groups"];
  if (Array.isArray(rawKeychainGroups)) {
    const resolvedGroups = rawKeychainGroups
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .map((entry) => {
        const trimmed = entry.trim();
        if (
          trimmed === `${profile.appIdPrefix}.*` ||
          (trimmed.endsWith(".*") && applicationIdentifier.startsWith(trimmed.slice(0, -1)))
        ) {
          return applicationIdentifier;
        }
        return trimmed;
      });
    if (resolvedGroups.length > 0) {
      entitlements["keychain-access-groups"] = Array.from(new Set(resolvedGroups));
    }
  }

  return {
    bundleId,
    applicationIdentifier,
    entitlementsXml: serializePlistXml(entitlements),
  };
}

export interface CodesignIdentity {
  sha1: string;
  name: string;
}

export function parseValidCodesignIdentities(stdout: string): CodesignIdentity[] {
  const seen = new Set<string>();
  const result: CodesignIdentity[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = VALID_IDENTITY_LINE_RE.exec(line);
    if (!match) continue;
    const sha1 = match[1]!.toUpperCase();
    if (seen.has(sha1)) continue;
    seen.add(sha1);
    result.push({ sha1, name: match[2]! });
  }
  return result;
}

export interface ProfileSkipSummary {
  expired: number;
  udidMismatch: number;
  noMatchingCert: number;
  appStoreOrNoDevices: number;
  parseFailed: number;
  duplicateUuid: number;
}

export interface ResolveProfileOptions {
  udid: string;
  explicitProfilePath?: string;
  homeDir?: string;
  nowMs?: number;
  execFile?: ExecFileFn;
  readDir?: (dirPath: string) => Promise<string[]>;
}

export interface ResolvedSigningIdentity {
  profile: ParsedProvisioningProfile;
  certSha1: string;
  certName: string;
  discoverySource: "explicit" | "auto-scanned";
  skipped: ProfileSkipSummary;
}

function patternPriority(bundlePattern: string): number {
  if (bundlePattern.startsWith("dev.tea.helper")) return 3;
  if (bundlePattern === "*" || bundlePattern.endsWith(".*")) return 2;
  return 1;
}

export async function resolveProvisioningProfileAndIdentity(
  opts: ResolveProfileOptions,
): Promise<ResolvedSigningIdentity> {
  const execFile = opts.execFile ?? defaultExecFile;
  const readDir = opts.readDir ?? ((dirPath: string) => fsp.readdir(dirPath));
  const homeDir = opts.homeDir ?? os.homedir();
  const nowMs = opts.nowMs ?? Date.now();
  const targetUdidNorm = normalizeIosUdid(opts.udid);

  const idRes = await execFile("security", ["find-identity", "-v", "-p", "codesigning"], {
    timeout: 15_000,
  });
  if (!idRes.success) {
    throw DeviceError.command(
      `Failed to query macOS Keychain code-signing identities: ${execFailureDetail(idRes, "security find-identity failed")}`,
    );
  }
  const validIdentities = parseValidCodesignIdentities(asTextOutput(idRes.stdout));
  if (validIdentities.length === 0) {
    throw DeviceError.failure(
      "signing_identity_missing",
      "No valid (non-revoked, non-expired) Apple code-signing identity found in macOS Keychain. Sign in to Xcode or install a valid Apple Development certificate first.",
    );
  }
  const identityBySha1 = new Map(validIdentities.map((id) => [id.sha1, id.name]));

  const explicitPath = opts.explicitProfilePath?.trim();
  const skipped: ProfileSkipSummary = {
    expired: 0,
    udidMismatch: 0,
    noMatchingCert: 0,
    appStoreOrNoDevices: 0,
    parseFailed: 0,
    duplicateUuid: 0,
  };
  const scannedDirectories: string[] = [];
  const candidateFiles: Array<{ filePath: string; dirRank: number }> = [];
  const discoverySource: "explicit" | "auto-scanned" = explicitPath ? "explicit" : "auto-scanned";

  if (explicitPath) {
    candidateFiles.push({ filePath: explicitPath, dirRank: 0 });
  } else {
    const profileDirs = [
      path.join(homeDir, "Library", "Developer", "Xcode", "UserData", "Provisioning Profiles"),
      path.join(homeDir, "Library", "MobileDevice", "Provisioning Profiles"),
    ];
    for (let dirRank = 0; dirRank < profileDirs.length; dirRank++) {
      const dir = profileDirs[dirRank]!;
      scannedDirectories.push(dir);
      let entries: string[];
      try {
        entries = await readDir(dir);
      } catch {
        continue;
      }
      for (const fileName of entries
        .filter((name) => name.endsWith(".mobileprovision"))
        .sort((a, b) => a.localeCompare(b))) {
        candidateFiles.push({ filePath: path.join(dir, fileName), dirRank });
      }
    }
  }

  const seenUuids = new Set<string>();
  const matches: Array<{
    profile: ParsedProvisioningProfile;
    certSha1: string;
    certName: string;
    dirRank: number;
  }> = [];
  let explicitFailureReason: string | null = null;

  for (const candidate of candidateFiles) {
    const safeCandidatePath = redactHomePath(candidate.filePath, homeDir);
    const cmsRes = await execFile("security", ["cms", "-D", "-i", candidate.filePath], {
      timeout: 15_000,
    });
    if (!cmsRes.success) {
      skipped.parseFailed++;
      explicitFailureReason = `Failed to decode provisioning profile "${safeCandidatePath}": ${execFailureDetail(cmsRes, "security cms failed")}`;
      continue;
    }

    let profile: ParsedProvisioningProfile;
    try {
      profile = parseProvisioningProfilePlist(
        asTextOutput(cmsRes.stdout),
        candidate.filePath,
        safeCandidatePath,
      );
    } catch (err) {
      skipped.parseFailed++;
      explicitFailureReason =
        err instanceof Error ? err.message : `Failed to parse provisioning profile "${safeCandidatePath}".`;
      continue;
    }

    if (seenUuids.has(profile.uuid)) {
      skipped.duplicateUuid++;
      continue;
    }
    seenUuids.add(profile.uuid);

    if (profile.expirationEpochMs <= nowMs) {
      skipped.expired++;
      explicitFailureReason = `Provisioning profile "${profile.name}" (${profile.uuid}) has expired (${new Date(profile.expirationEpochMs).toISOString()}).`;
      continue;
    }

    if (!profile.provisionsAllDevices) {
      if (profile.provisionedDevices.length === 0) {
        skipped.appStoreOrNoDevices++;
        explicitFailureReason = `Provisioning profile "${profile.name}" (${profile.uuid}) has no ProvisionedDevices (App Store distribution profiles cannot be installed directly).`;
        continue;
      }
      if (!profile.provisionedDevices.some((u) => normalizeIosUdid(u) === targetUdidNorm)) {
        skipped.udidMismatch++;
        explicitFailureReason = `Provisioning profile "${profile.name}" (${profile.uuid}) does not include target device UDID ${opts.udid} in ProvisionedDevices.`;
        continue;
      }
    }

    const matchedSha1 = profile.developerCertSha1s.find((sha1) => identityBySha1.has(sha1));
    if (!matchedSha1) {
      skipped.noMatchingCert++;
      explicitFailureReason = `Provisioning profile "${profile.name}" (${profile.uuid}) has no matching valid (non-revoked, non-expired) certificate in macOS Keychain.`;
      continue;
    }

    matches.push({
      profile,
      certSha1: matchedSha1,
      certName: identityBySha1.get(matchedSha1)!,
      dirRank: candidate.dirRank,
    });
  }

  if (matches.length === 0) {
    if (discoverySource === "explicit") {
      const safeExplicitPath = explicitPath ? redactHomePath(explicitPath, homeDir) : "";
      throw DeviceError.failure(
        "signing_profile_invalid",
        explicitFailureReason ?? `Explicit provisioning profile "${safeExplicitPath}" is not usable.`,
      );
    }
    const safeScannedDirs = scannedDirectories.map((dir) => redactHomePath(dir, homeDir));
    throw DeviceError.failure(
      "signing_profile_missing",
      `No matching provisioning profile found for device UDID ${opts.udid} ` +
        `(scanned ${candidateFiles.length} file(s) in ${safeScannedDirs.join(", ")}; ` +
        `skipped: expired=${skipped.expired}, udidMismatch=${skipped.udidMismatch}, ` +
        `noMatchingCert=${skipped.noMatchingCert}, appStoreOrNoDevices=${skipped.appStoreOrNoDevices}, ` +
        `parseFailed=${skipped.parseFailed}, duplicateUuid=${skipped.duplicateUuid}). ` +
        `Register this device in an Apple Development provisioning profile or set TEA_IOS_PROVISIONING_PROFILE.`,
    );
  }

  matches.sort((a, b) => {
    if (a.profile.getTaskAllow !== b.profile.getTaskAllow) return a.profile.getTaskAllow ? -1 : 1;
    const prioDiff = patternPriority(b.profile.bundlePattern) - patternPriority(a.profile.bundlePattern);
    if (prioDiff !== 0) return prioDiff;
    if (b.profile.expirationEpochMs !== a.profile.expirationEpochMs) {
      return b.profile.expirationEpochMs - a.profile.expirationEpochMs;
    }
    if (a.dirRank !== b.dirRank) return a.dirRank - b.dirRank;
    return a.profile.uuid.localeCompare(b.profile.uuid);
  });

  const best = matches[0]!;
  return {
    profile: best.profile,
    certSha1: best.certSha1,
    certName: best.certName,
    discoverySource,
    skipped,
  };
}

export interface EnsureResignedRunnerOptions {
  udid: string;
  ipaPath: string;
  cacheRootDir: string;
  explicitProfilePath?: string;
  defaultRunnerBundleId?: string;
  force?: boolean;
  homeDir?: string;
  nowMs?: number;
  execFile?: ExecFileFn;
  readDir?: (dirPath: string) => Promise<string[]>;
}

export interface ResignedRunnerResult {
  signedAppPath: string;
  runnerBundleId: string;
  helperBundleIds: string[];
  cacheKey: string;
  reusedCache: boolean;
  ipaSha256: string;
  profile: ParsedProvisioningProfile;
  certSha1: string;
  certName: string;
  discoverySource: "explicit" | "auto-scanned";
  applicationIdentifier: string;
}

interface ResignCacheMeta {
  signedAppName: string;
  runnerBundleId: string;
  helperBundleIds: string[];
  ipaSha256: string;
  profileUuid: string;
  certSha1: string;
  applicationIdentifier: string;
}

async function listDirSafe(dirPath: string): Promise<string[]> {
  try {
    return await fsp.readdir(dirPath);
  } catch {
    return [];
  }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fsp.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function assertNoForbiddenFrameworks(frameworksDir: string): Promise<void> {
  for (const name of await listDirSafe(frameworksDir)) {
    if (FORBIDDEN_EMBEDDED_FRAMEWORK_PATTERNS.some((re) => re.test(name))) {
      throw DeviceError.failure(
        "unsigned_ipa_invalid",
        `Unsigned iOS helper .ipa contains forbidden embedded test framework "${name}" under ${frameworksDir}. ` +
          `Rebuild with apps/ios-helper/scripts/build-device-unsigned.sh so XC*.framework/Testing.framework are stripped.`,
      );
    }
  }
}

async function runCodesign(
  execFile: ExecFileFn,
  certSha1: string,
  targetPath: string,
  entitlementsPath?: string,
): Promise<void> {
  const args = ["--force", "--sign", certSha1];
  if (entitlementsPath) args.push("--entitlements", entitlementsPath, "--generate-entitlement-der");
  args.push("--timestamp=none", targetPath);
  const res = await execFile("codesign", args, { timeout: 60_000 });
  if (!res.success) {
    throw DeviceError.command(
      `codesign failed for "${path.basename(targetPath)}": ${execFailureDetail(res, "codesign failed")}`,
    );
  }
}

async function removeStaleCodeSignatures(bundleRoot: string): Promise<void> {
  await fsp.rm(path.join(bundleRoot, "_CodeSignature"), { recursive: true, force: true });
}

export type CachedResignedRunnerCheck =
  | { hit: true; result: ResignedRunnerResult }
  | {
      hit: false;
      cacheKey: string;
      cacheDir: string;
      metaPath: string;
      ipaSha256: string;
      resolved: ResolvedSigningIdentity;
      derived: ReturnType<typeof deriveConcreteBundleIdAndEntitlements>;
    };

/**
 * Pure read-only check for an existing valid resigned iOS Device Runner in cache.
 * Computes `.ipa` SHA-256 and resolves provisioning/signing identity, but NEVER unpacks
 * or runs `codesign`.
 */
export async function checkCachedResignedDeviceRunner(
  opts: EnsureResignedRunnerOptions,
): Promise<CachedResignedRunnerCheck> {
  const execFile = opts.execFile ?? defaultExecFile;

  let ipaBytes: Buffer;
  try {
    ipaBytes = await fsp.readFile(opts.ipaPath);
  } catch (err) {
    throw DeviceError.failure(
      "unsigned_ipa_missing",
      `Unable to read unsigned iOS helper .ipa at "${opts.ipaPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const ipaSha256 = createHash("sha256").update(ipaBytes).digest("hex");

  const resolved = await resolveProvisioningProfileAndIdentity({
    udid: opts.udid,
    explicitProfilePath: opts.explicitProfilePath,
    homeDir: opts.homeDir,
    nowMs: opts.nowMs,
    execFile,
    readDir: opts.readDir,
  });

  const derived = deriveConcreteBundleIdAndEntitlements(
    resolved.profile,
    opts.defaultRunnerBundleId ?? DEFAULT_DEVICE_RUNNER_BUNDLE_ID,
  );

  const cacheKey = createHash("sha256")
    .update(
      [
        normalizeIosUdid(opts.udid),
        ipaSha256,
        resolved.profile.uuid,
        resolved.certSha1,
        derived.bundleId,
      ].join(":"),
    )
    .digest("hex")
    .slice(0, 24);

  const cacheDir = path.join(opts.cacheRootDir, cacheKey);
  const metaPath = path.join(cacheDir, "resign-meta.json");

  if (!opts.force && (await pathExists(metaPath))) {
    try {
      const meta = JSON.parse(await fsp.readFile(metaPath, "utf8")) as Partial<ResignCacheMeta>;
      const cachedAppPath =
        typeof meta.signedAppName === "string" ? path.join(cacheDir, meta.signedAppName) : "";
      if (
        meta.ipaSha256 === ipaSha256 &&
        meta.profileUuid === resolved.profile.uuid &&
        meta.certSha1 === resolved.certSha1 &&
        meta.runnerBundleId === derived.bundleId &&
        meta.applicationIdentifier === derived.applicationIdentifier &&
        cachedAppPath &&
        (await pathExists(path.join(cachedAppPath, "Info.plist")))
      ) {
        return {
          hit: true,
          result: {
            signedAppPath: cachedAppPath,
            runnerBundleId: derived.bundleId,
            helperBundleIds: Array.isArray(meta.helperBundleIds)
              ? meta.helperBundleIds
              : [derived.bundleId],
            cacheKey,
            reusedCache: true,
            ipaSha256,
            profile: resolved.profile,
            certSha1: resolved.certSha1,
            certName: resolved.certName,
            discoverySource: resolved.discoverySource,
            applicationIdentifier: derived.applicationIdentifier,
          },
        };
      }
    } catch {
      // Cache metadata corrupted; treat as cache miss
    }
  }

  return { hit: false, cacheKey, cacheDir, metaPath, ipaSha256, resolved, derived };
}

export async function ensureResignedDeviceRunner(
  opts: EnsureResignedRunnerOptions,
): Promise<ResignedRunnerResult> {
  const execFile = opts.execFile ?? defaultExecFile;
  const checked = await checkCachedResignedDeviceRunner(opts);
  if (checked.hit) return checked.result;

  const { cacheKey, cacheDir, metaPath, ipaSha256, resolved, derived } = checked;

  await fsp.mkdir(opts.cacheRootDir, { recursive: true });
  const stagingDir = path.join(opts.cacheRootDir, `.staging-${cacheKey}-${randomUUID()}`);
  await fsp.mkdir(stagingDir, { recursive: true });

  try {
    const unzipRes = await execFile("unzip", ["-q", "-o", opts.ipaPath, "-d", stagingDir], {
      timeout: 60_000,
    });
    if (!unzipRes.success) {
      throw DeviceError.command(
        `Failed to unpack unsigned iOS helper .ipa "${opts.ipaPath}": ${execFailureDetail(unzipRes, "unzip failed")}`,
      );
    }

    const payloadDir = path.join(stagingDir, "Payload");
    const payloadEntries = (await listDirSafe(payloadDir))
      .filter((entry) => entry.endsWith(".app"))
      .sort((a, b) => a.localeCompare(b));
    const appDirName =
      payloadEntries.find((entry) => entry.endsWith("-Runner.app")) ?? payloadEntries[0];
    if (!appDirName) {
      throw DeviceError.failure(
        "unsigned_ipa_invalid",
        `No .app bundle found under Payload/ inside "${opts.ipaPath}".`,
      );
    }

    const stagedAppPath = path.join(payloadDir, appDirName);
    const infoPlistPath = path.join(stagedAppPath, "Info.plist");
    if (!(await pathExists(infoPlistPath))) {
      throw DeviceError.failure(
        "unsigned_ipa_invalid",
        `Missing Info.plist inside "${appDirName}" unpacked from "${opts.ipaPath}".`,
      );
    }

    // Verify no embedded XC*.framework / Testing.framework exist
    const appFrameworksDir = path.join(stagedAppPath, "Frameworks");
    await assertNoForbiddenFrameworks(appFrameworksDir);

    const plugInsDir = path.join(stagedAppPath, "PlugIns");
    const pluginEntries = (await listDirSafe(plugInsDir))
      .filter((name) => name.endsWith(".xctest"))
      .sort((a, b) => a.localeCompare(b));
    for (const pluginName of pluginEntries) {
      await assertNoForbiddenFrameworks(path.join(plugInsDir, pluginName, "Frameworks"));
    }

    // Patch CFBundleIdentifier in outer Info.plist (compiled binary plist requires plutil)
    const plutilRes = await execFile(
      "plutil",
      ["-replace", "CFBundleIdentifier", "-string", derived.bundleId, infoPlistPath],
      { timeout: 15_000 },
    );
    if (!plutilRes.success) {
      throw DeviceError.command(
        `Failed to update CFBundleIdentifier in Info.plist: ${execFailureDetail(plutilRes, "plutil failed")}`,
      );
    }

    await fsp.copyFile(resolved.profile.filePath, path.join(stagedAppPath, "embedded.mobileprovision"));
    await removeStaleCodeSignatures(stagedAppPath);

    const entitlementsPath = path.join(stagingDir, "entitlements.plist");
    await fsp.writeFile(entitlementsPath, derived.entitlementsXml, "utf8");

    const signFrameworksIn = async (frameworksDir: string) => {
      const entries = (await listDirSafe(frameworksDir))
        .filter((name) => SIGNABLE_FRAMEWORK_EXTS.has(path.extname(name)))
        .sort((a, b) => a.localeCompare(b));
      for (const fw of entries) {
        const fwPath = path.join(frameworksDir, fw);
        await removeStaleCodeSignatures(fwPath);
        await runCodesign(execFile, resolved.certSha1, fwPath);
      }
    };

    // Inside-out signing: PlugIns/*.xctest/Frameworks -> Frameworks -> PlugIns/*.xctest -> outer .app
    for (const pluginName of pluginEntries) {
      const pluginPath = path.join(plugInsDir, pluginName);
      await removeStaleCodeSignatures(pluginPath);
      await signFrameworksIn(path.join(pluginPath, "Frameworks"));
    }
    await signFrameworksIn(appFrameworksDir);
    for (const pluginName of pluginEntries) {
      await runCodesign(execFile, resolved.certSha1, path.join(plugInsDir, pluginName));
    }
    await runCodesign(execFile, resolved.certSha1, stagedAppPath, entitlementsPath);

    await fsp.rm(cacheDir, { recursive: true, force: true });
    await fsp.mkdir(cacheDir, { recursive: true });
    const finalAppPath = path.join(cacheDir, appDirName);
    await fsp.rename(stagedAppPath, finalAppPath);

    const helperBundleIds = [derived.bundleId];
    const meta: ResignCacheMeta = {
      signedAppName: appDirName,
      runnerBundleId: derived.bundleId,
      helperBundleIds,
      ipaSha256,
      profileUuid: resolved.profile.uuid,
      certSha1: resolved.certSha1,
      applicationIdentifier: derived.applicationIdentifier,
    };
    await fsp.writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");

    return {
      signedAppPath: finalAppPath,
      runnerBundleId: derived.bundleId,
      helperBundleIds,
      cacheKey,
      reusedCache: false,
      ipaSha256,
      profile: resolved.profile,
      certSha1: resolved.certSha1,
      certName: resolved.certName,
      discoverySource: resolved.discoverySource,
      applicationIdentifier: derived.applicationIdentifier,
    };
  } finally {
    await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}
