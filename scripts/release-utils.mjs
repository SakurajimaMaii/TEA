import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/**
 * Deterministically maps a stable semver string (MAJOR.MINOR.PATCH) to an Android versionCode:
 *   versionCode = MAJOR * 10000 + MINOR * 100 + PATCH
 * Rejects prereleases, build metadata, 0.0.0, or MINOR/PATCH >= 100 to guarantee monotonicity.
 */
export function computeAndroidVersionCode(semver) {
  if (typeof semver !== "string") {
    throw new Error(`Invalid semver: expected string, got ${typeof semver}`);
  }
  const trimmed = semver.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid semver "${semver}": expected strict MAJOR.MINOR.PATCH without prerelease or v-prefix.`,
    );
  }
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  if (minor > 99 || patch > 99) {
    throw new Error(
      `Semver "${trimmed}" out of range for Android versionCode mapping (minor/patch must be 0..99).`,
    );
  }
  const code = major * 10_000 + minor * 100 + patch;
  if (code <= 0 || code > 2_100_000_000) {
    throw new Error(`Computed Android versionCode ${code} for "${trimmed}" must be a positive 32-bit int.`);
  }
  return code;
}

/**
 * Asserts that a Git release tag exactly equals `v${pkgVersion}` and returns `pkgVersion`.
 */
export function assertTagMatchesPackageVersion(tag, pkgVersion) {
  const expected = `v${pkgVersion}`;
  if (tag !== expected) {
    throw new Error(`Release tag mismatch: expected "${expected}" to match package.json version "${pkgVersion}", got "${tag}".`);
  }
  computeAndroidVersionCode(pkgVersion);
  return pkgVersion;
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

const GITHUB_REPO = "cipherTing/TEA";

function isRelativeTarget(target) {
  return !/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(target);
}

function rewriteReadmeForNpm(readmeText, ref) {
  const rawBase = `https://raw.githubusercontent.com/${GITHUB_REPO}/${ref}`;
  const blobBase = `https://github.com/${GITHUB_REPO}/blob/${ref}`;

  let out = readmeText.replace(
    /\b(srcset|src|href)="([^"]+)"/g,
    (full, attr, target) => {
      const trimmed = target.trim();
      if (!isRelativeTarget(trimmed)) return full;
      const clean = trimmed.replace(/^\.\//, "");
      const base = attr === "href" ? blobBase : rawBase;
      return `${attr}="${base}/${clean}"`;
    },
  );

  out = out.replace(/(!?\[[^\]]*\])\(([^)]+)\)/g, (full, label, target) => {
    const trimmed = target.trim();
    if (!isRelativeTarget(trimmed)) return full;
    const clean = trimmed.replace(/^\.\//, "");
    const base = label.startsWith("!") ? rawBase : blobBase;
    return `${label}(${base}/${clean})`;
  });

  return out;
}

/**
 * Stages the built Android Helper APK, its output-metadata.json, rewritten README.md, and LICENSE
 * into `mcp_server/` for `npm pack` / `npm publish`.
 */
export function stageNpmPackageAssets({
  repoRoot,
  apkPath,
  metadataPath,
  expectedVersion,
  expectedVersionCode,
}) {
  if (!existsSync(apkPath)) {
    throw new Error(`APK not found: ${apkPath}`);
  }
  if (!existsSync(metadataPath)) {
    throw new Error(`APK output-metadata.json not found: ${metadataPath}`);
  }
  let parsedMeta;
  try {
    parsedMeta = JSON.parse(readFileSync(metadataPath, "utf8"));
  } catch (err) {
    throw new Error(`Invalid output-metadata.json at ${metadataPath}: ${err.message}`);
  }
  const elem = parsedMeta?.elements?.[0];
  if (typeof elem?.versionCode !== "number" || !Number.isInteger(elem.versionCode) || elem.versionCode <= 0) {
    throw new Error(`output-metadata.json missing valid positive integer versionCode: ${metadataPath}`);
  }
  if (typeof elem?.versionName !== "string" || !elem.versionName.trim()) {
    throw new Error(`output-metadata.json missing valid non-empty versionName: ${metadataPath}`);
  }
  if (expectedVersionCode !== undefined && elem.versionCode !== expectedVersionCode) {
    throw new Error(
      `APK output-metadata.json versionCode mismatch: expected ${expectedVersionCode}, got ${elem.versionCode}. Rebuild Android Helper with -PteaVersionCode=${expectedVersionCode}.`,
    );
  }
  if (expectedVersion !== undefined && elem.versionName.trim() !== expectedVersion) {
    throw new Error(
      `APK output-metadata.json versionName mismatch: expected "${expectedVersion}", got "${elem.versionName.trim()}". Rebuild Android Helper with -PteaVersionName=${expectedVersion}.`,
    );
  }

  const readmeSrc = path.join(repoRoot, "README.md");
  const licenseSrc = path.join(repoRoot, "LICENSE");
  if (!existsSync(readmeSrc)) throw new Error(`Missing root README.md at ${readmeSrc}`);
  if (!existsSync(licenseSrc)) throw new Error(`Missing root LICENSE at ${licenseSrc}`);

  const mcpDir = path.join(repoRoot, "mcp_server");
  const apksDir = path.join(mcpDir, "apks");
  rmSync(apksDir, { recursive: true, force: true });
  mkdirSync(apksDir, { recursive: true });

  const stagedApk = path.join(apksDir, "app-release.apk");
  const stagedMetadata = path.join(apksDir, "output-metadata.json");
  const ref = expectedVersion ? `v${expectedVersion}` : "main";
  const rewrittenReadme = rewriteReadmeForNpm(readFileSync(readmeSrc, "utf8"), ref);

  copyFileSync(apkPath, stagedApk);
  copyFileSync(metadataPath, stagedMetadata);
  writeFileSync(path.join(mcpDir, "README.md"), rewrittenReadme, "utf8");
  copyFileSync(licenseSrc, path.join(mcpDir, "LICENSE"));

  return { stagedApk, stagedMetadata };
}

/**
 * Builds GitHub Release assets in `outDir`:
 *   - tea-android-helper-v<version>.apk
 *   - tea-ios-helper-simulator-v<version>.zip (when `iosSimulatorZipPath` is provided)
 *   - tea-skills-v<version>.zip (cleanly containing tea/ and tea-archive/ without __pycache__/.DS_Store/*.pyc)
 *   - SHA256SUMS.txt
 */
export function buildReleaseBundle({ repoRoot, version, apkPath, iosSimulatorZipPath, outDir }) {
  computeAndroidVersionCode(version);
  if (!existsSync(apkPath)) {
    throw new Error(`APK not found: ${apkPath}`);
  }
  const hasIosSimulatorZip = iosSimulatorZipPath !== undefined && iosSimulatorZipPath !== null;
  if (hasIosSimulatorZip) {
    if (typeof iosSimulatorZipPath !== "string" || !iosSimulatorZipPath.trim() || !existsSync(iosSimulatorZipPath)) {
      throw new Error(`iOS Simulator Helper zip not found: ${iosSimulatorZipPath}`);
    }
  }
  const skillsDir = path.join(repoRoot, "skills");
  for (const name of ["tea", "tea-archive"]) {
    if (!existsSync(path.join(skillsDir, name, "SKILL.md"))) {
      throw new Error(`Missing required skill directory: ${path.join(skillsDir, name)}`);
    }
  }

  mkdirSync(outDir, { recursive: true });
  const apkName = `tea-android-helper-v${version}.apk`;
  const iosSimulatorZipName = `tea-ios-helper-simulator-v${version}.zip`;
  const skillsZipName = `tea-skills-v${version}.zip`;
  const apkOut = path.join(outDir, apkName);
  const iosSimulatorZipOut = hasIosSimulatorZip ? path.join(outDir, iosSimulatorZipName) : undefined;
  const skillsZipOut = path.join(outDir, skillsZipName);
  const checksumsOut = path.join(outDir, "SHA256SUMS.txt");

  if (path.resolve(apkPath) !== path.resolve(apkOut)) {
    copyFileSync(apkPath, apkOut);
  }
  if (iosSimulatorZipOut && path.resolve(iosSimulatorZipPath) !== path.resolve(iosSimulatorZipOut)) {
    copyFileSync(iosSimulatorZipPath, iosSimulatorZipOut);
  }

  const pyScript = `
import os, pathlib, sys, zipfile
skills_root = pathlib.Path(sys.argv[1])
out_zip = pathlib.Path(sys.argv[2])
skip_dirs = {"__pycache__", ".git", ".DS_Store"}
skip_exts = {".pyc", ".pyo"}
with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for skill in ("tea", "tea-archive"):
        base = skills_root / skill
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = sorted(d for d in dirnames if d not in skip_dirs)
            for fname in sorted(filenames):
                if fname == ".DS_Store" or pathlib.Path(fname).suffix in skip_exts:
                    continue
                full = pathlib.Path(dirpath) / fname
                arcname = full.relative_to(skills_root).as_posix()
                zf.write(full, arcname)
`;
  execFileSync("python3", ["-B", "-c", pyScript, skillsDir, skillsZipOut], { stdio: "pipe" });

  const lines = [`${sha256File(apkOut)}  ${apkName}`];
  if (iosSimulatorZipOut) {
    lines.push(`${sha256File(iosSimulatorZipOut)}  ${iosSimulatorZipName}`);
  }
  lines.push(`${sha256File(skillsZipOut)}  ${skillsZipName}`);
  writeFileSync(checksumsOut, `${lines.join("\n")}\n`, "utf8");

  return {
    apkOut,
    ...(iosSimulatorZipOut ? { iosSimulatorZipOut } : {}),
    skillsZipOut,
    checksumsOut,
  };
}
