import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertTagMatchesPackageVersion,
  buildReleaseBundle,
  computeAndroidVersionCode,
  stageNpmPackageAssets,
} from "../../scripts/release-utils.mjs";

describe("release-utils.mjs release invariants", () => {
  it("computeAndroidVersionCode maps semver deterministically and rejects prereleases or overflows", () => {
    expect(computeAndroidVersionCode("0.1.0")).toBe(100);
    expect(computeAndroidVersionCode("0.1.1")).toBe(101);
    expect(computeAndroidVersionCode("0.2.0")).toBe(200);
    expect(computeAndroidVersionCode("1.0.0")).toBe(10000);
    expect(computeAndroidVersionCode("2.15.9")).toBe(21509);

    expect(() => computeAndroidVersionCode("0.0.0")).toThrow(/positive|0\.0\.0/i);
    expect(() => computeAndroidVersionCode("0.100.0")).toThrow(/range|overflow|99/i);
    expect(() => computeAndroidVersionCode("0.1.100")).toThrow(/range|overflow|99/i);
    expect(() => computeAndroidVersionCode("0.1.0-beta.1")).toThrow(/semver/i);
    expect(() => computeAndroidVersionCode("v0.1.0")).toThrow(/semver/i);
  });

  it("assertTagMatchesPackageVersion enforces exact v<version> match", () => {
    expect(assertTagMatchesPackageVersion("v0.1.0", "0.1.0")).toBe("0.1.0");
    expect(() => assertTagMatchesPackageVersion("v0.1.1", "0.1.0")).toThrow(/mismatch/i);
    expect(() => assertTagMatchesPackageVersion("0.1.0", "0.1.0")).toThrow(/v0\.1\.0/);
  });

  it("buildReleaseBundle packages clean tea-skills zip excluding __pycache__/.DS_Store and writes SHA256SUMS.txt", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-release-bundle-"));
    try {
      const repoDir = path.join(tmp, "repo");
      const outDir = path.join(tmp, "out");
      fs.mkdirSync(path.join(repoDir, "skills", "tea", "references"), { recursive: true });
      fs.mkdirSync(path.join(repoDir, "skills", "tea-archive", "scripts", "__pycache__"), {
        recursive: true,
      });
      fs.writeFileSync(path.join(repoDir, "skills", "tea", "SKILL.md"), "# tea\n");
      fs.writeFileSync(path.join(repoDir, "skills", "tea", ".DS_Store"), "junk");
      fs.writeFileSync(path.join(repoDir, "skills", "tea-archive", "SKILL.md"), "# archive\n");
      fs.writeFileSync(
        path.join(repoDir, "skills", "tea-archive", "scripts", "check_archive.py"),
        "print('ok')\n",
      );
      fs.writeFileSync(
        path.join(repoDir, "skills", "tea-archive", "scripts", "__pycache__", "check_archive.cpython-312.pyc"),
        "bytecode",
      );
      fs.writeFileSync(
        path.join(repoDir, "skills", "tea-archive", "scripts", "stale.pyc"),
        "bytecode",
      );

      const apkPath = path.join(tmp, "app-release.apk");
      fs.writeFileSync(apkPath, "fake-signed-apk-bytes");

      const { apkOut, iosSimulatorZipOut, skillsZipOut, checksumsOut } = buildReleaseBundle({
        repoRoot: repoDir,
        version: "0.1.0",
        apkPath,
        outDir,
      });

      expect(path.basename(apkOut)).toBe("tea-android-helper-v0.1.0.apk");
      expect(iosSimulatorZipOut).toBeUndefined();
      expect(path.basename(skillsZipOut)).toBe("tea-skills-v0.1.0.zip");
      expect(path.basename(checksumsOut)).toBe("SHA256SUMS.txt");

      const zipEntries = execFileSync(
        "python3",
        ["-c", "import sys, zipfile; print('\\n'.join(sorted(zipfile.ZipFile(sys.argv[1]).namelist())))", skillsZipOut],
        { encoding: "utf8" },
      )
        .trim()
        .split("\n");

      expect(zipEntries).toContain("tea/SKILL.md");
      expect(zipEntries).toContain("tea-archive/SKILL.md");
      expect(zipEntries).toContain("tea-archive/scripts/check_archive.py");
      expect(zipEntries.some((e) => e.includes("__pycache__") || e.endsWith(".pyc") || e.includes(".DS_Store"))).toBe(
        false,
      );

      const apkSha = createHash("sha256").update(fs.readFileSync(apkOut)).digest("hex");
      const zipSha = createHash("sha256").update(fs.readFileSync(skillsZipOut)).digest("hex");
      const checksums = fs.readFileSync(checksumsOut, "utf8");
      const checksumLines = checksums.trim().split("\n");
      expect(checksumLines).toHaveLength(2);
      expect(checksums).toContain(`${apkSha}  tea-android-helper-v0.1.0.apk`);
      expect(checksums).toContain(`${zipSha}  tea-skills-v0.1.0.zip`);
      expect(checksums).not.toContain("tea-ios-helper-simulator-");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("buildReleaseBundle copies iosSimulatorZipPath and records its SHA-256 in SHA256SUMS.txt", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-release-ios-bundle-"));
    try {
      const repoDir = path.join(tmp, "repo");
      const outDir = path.join(tmp, "out");
      fs.mkdirSync(path.join(repoDir, "skills", "tea"), { recursive: true });
      fs.mkdirSync(path.join(repoDir, "skills", "tea-archive"), { recursive: true });
      fs.writeFileSync(path.join(repoDir, "skills", "tea", "SKILL.md"), "# tea\n");
      fs.writeFileSync(path.join(repoDir, "skills", "tea-archive", "SKILL.md"), "# archive\n");

      const apkPath = path.join(tmp, "app-release.apk");
      const iosZipSrc = path.join(tmp, "built-ios-sim.zip");
      const iosZipBytes = Buffer.from("PK\x03\x04fake-ios-simulator-helper-zip-payload");
      fs.writeFileSync(apkPath, "fake-signed-apk-bytes");
      fs.writeFileSync(iosZipSrc, iosZipBytes);

      const res = buildReleaseBundle({
        repoRoot: repoDir,
        version: "0.1.2",
        apkPath,
        iosSimulatorZipPath: iosZipSrc,
        outDir,
      });

      expect(path.basename(res.apkOut)).toBe("tea-android-helper-v0.1.2.apk");
      expect(res.iosSimulatorZipOut).toBeDefined();
      expect(path.basename(res.iosSimulatorZipOut!)).toBe("tea-ios-helper-simulator-v0.1.2.zip");
      expect(path.basename(res.skillsZipOut)).toBe("tea-skills-v0.1.2.zip");
      expect(fs.readFileSync(res.iosSimulatorZipOut!).equals(iosZipBytes)).toBe(true);

      const apkSha = createHash("sha256").update(fs.readFileSync(res.apkOut)).digest("hex");
      const iosSha = createHash("sha256").update(iosZipBytes).digest("hex");
      const skillsSha = createHash("sha256").update(fs.readFileSync(res.skillsZipOut)).digest("hex");
      const checksums = fs.readFileSync(res.checksumsOut, "utf8");
      const checksumLines = checksums.trim().split("\n");
      expect(checksumLines).toHaveLength(3);
      expect(checksums).toContain(`${apkSha}  tea-android-helper-v0.1.2.apk`);
      expect(checksums).toContain(`${iosSha}  tea-ios-helper-simulator-v0.1.2.zip`);
      expect(checksums).toContain(`${skillsSha}  tea-skills-v0.1.2.zip`);

      // Re-running when iosSimulatorZipPath already points to the destination file preserves payload intact
      const inPlace = buildReleaseBundle({
        repoRoot: repoDir,
        version: "0.1.2",
        apkPath: res.apkOut,
        iosSimulatorZipPath: res.iosSimulatorZipOut,
        outDir,
      });
      expect(fs.readFileSync(inPlace.iosSimulatorZipOut!).equals(iosZipBytes)).toBe(true);

      // Rejects missing or empty iosSimulatorZipPath
      expect(() =>
        buildReleaseBundle({
          repoRoot: repoDir,
          version: "0.1.2",
          apkPath,
          iosSimulatorZipPath: path.join(tmp, "missing-ios-sim.zip"),
          outDir: path.join(tmp, "out-missing"),
        }),
      ).toThrow(/iOS Simulator Helper zip not found/i);
      expect(() =>
        buildReleaseBundle({
          repoRoot: repoDir,
          version: "0.1.2",
          apkPath,
          iosSimulatorZipPath: "",
          outDir: path.join(tmp, "out-empty"),
        }),
      ).toThrow(/iOS Simulator Helper zip not found/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("stageNpmPackageAssets stages APK, output-metadata.json, README.md, and LICENSE and rejects missing metadata", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tea-stage-npm-"));
    try {
      const repoDir = path.join(tmp, "repo");
      fs.mkdirSync(path.join(repoDir, "mcp_server"), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, "README.md"),
        [
          '<source srcset="docs/assets/banner-zh-dark.svg" />',
          '<img src="docs/assets/banner-zh-light.svg" />',
          '<a href="README_EN.md">English</a>',
          '<a href="#安装与上手">安装与上手</a>',
          '<a href="LICENSE">Apache</a>',
          "[`skills/tea`](skills/tea/SKILL.md)",
          "[GitHub](https://github.com/cipherTing/TEA/releases)",
          "[Apache License 2.0](LICENSE)",
        ].join("\n") + "\n",
      );
      fs.writeFileSync(path.join(repoDir, "LICENSE"), "Apache-2.0\n");

      const apkPath = path.join(tmp, "app-release.apk");
      const metadataPath = path.join(tmp, "output-metadata.json");
      const iosZipPath = path.join(tmp, "tea-ios-helper-simulator-v0.1.0.zip");
      fs.writeFileSync(apkPath, "apk-data");
      fs.writeFileSync(iosZipPath, "PK\x03\x04ios-sim-zip-must-stay-out-of-npm");
      fs.writeFileSync(
        metadataPath,
        JSON.stringify({ elements: [{ versionCode: 100, versionName: "0.1.0" }] }),
      );

      const res = stageNpmPackageAssets({
        repoRoot: repoDir,
        apkPath,
        metadataPath,
        expectedVersion: "0.1.0",
        expectedVersionCode: 100,
      });
      expect(fs.existsSync(res.stagedApk)).toBe(true);
      expect(fs.existsSync(res.stagedMetadata)).toBe(true);
      expect(fs.readFileSync(path.join(repoDir, "mcp_server", "LICENSE"), "utf8")).toBe("Apache-2.0\n");

      // stageNpmPackageAssets must never copy any iOS .zip/.ipa artifacts into mcp_server/
      const collectFiles = (dir: string, base = dir): string[] => {
        const out: string[] = [];
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            out.push(...collectFiles(full, base));
          } else {
            out.push(path.relative(base, full).split(path.sep).join("/"));
          }
        }
        return out.sort();
      };
      const stagedMcpFiles = collectFiles(path.join(repoDir, "mcp_server"));
      expect(stagedMcpFiles).toEqual([
        "LICENSE",
        "README.md",
        "apks/app-release.apk",
        "apks/output-metadata.json",
      ]);
      expect(stagedMcpFiles.some((f) => f.endsWith(".zip") || f.endsWith(".ipa"))).toBe(false);

      // Staged npm README rewrites repo-relative assets/links to raw/blob GitHub URLs without mutating root README
      const stagedReadme = fs.readFileSync(path.join(repoDir, "mcp_server", "README.md"), "utf8");
      expect(stagedReadme).toContain(
        'srcset="https://raw.githubusercontent.com/cipherTing/TEA/v0.1.0/docs/assets/banner-zh-dark.svg"',
      );
      expect(stagedReadme).toContain(
        'src="https://raw.githubusercontent.com/cipherTing/TEA/v0.1.0/docs/assets/banner-zh-light.svg"',
      );
      expect(stagedReadme).toContain(
        'href="https://github.com/cipherTing/TEA/blob/v0.1.0/README_EN.md"',
      );
      expect(stagedReadme).toContain('href="#安装与上手"');
      expect(stagedReadme).toContain('href="https://github.com/cipherTing/TEA/blob/v0.1.0/LICENSE"');
      expect(stagedReadme).toContain(
        "[`skills/tea`](https://github.com/cipherTing/TEA/blob/v0.1.0/skills/tea/SKILL.md)",
      );
      expect(stagedReadme).toContain("[GitHub](https://github.com/cipherTing/TEA/releases)");
      expect(stagedReadme).toContain(
        "[Apache License 2.0](https://github.com/cipherTing/TEA/blob/v0.1.0/LICENSE)",
      );
      expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toContain(
        'src="docs/assets/banner-zh-light.svg"',
      );

      // Rejects APK metadata version mismatch against target release version/versionCode
      expect(() =>
        stageNpmPackageAssets({
          repoRoot: repoDir,
          apkPath,
          metadataPath,
          expectedVersion: "0.2.0",
          expectedVersionCode: 200,
        }),
      ).toThrow(/mismatch|versionCode|versionName/i);

      const wrongCodeMeta = path.join(tmp, "wrong-code.json");
      fs.writeFileSync(
        wrongCodeMeta,
        JSON.stringify({ elements: [{ versionCode: 1, versionName: "0.1.0" }] }),
      );
      expect(() =>
        stageNpmPackageAssets({
          repoRoot: repoDir,
          apkPath,
          metadataPath: wrongCodeMeta,
          expectedVersion: "0.1.0",
          expectedVersionCode: 100,
        }),
      ).toThrow(/versionCode/i);

      // Rejects missing metadata
      expect(() =>
        stageNpmPackageAssets({
          repoRoot: repoDir,
          apkPath,
          metadataPath: path.join(tmp, "missing.json"),
        }),
      ).toThrow(/metadata/i);

      // Rejects malformed metadata lacking versionCode/versionName
      const badMeta = path.join(tmp, "bad-metadata.json");
      fs.writeFileSync(badMeta, JSON.stringify({ elements: [{}] }));
      expect(() =>
        stageNpmPackageAssets({ repoRoot: repoDir, apkPath, metadataPath: badMeta }),
      ).toThrow(/versionCode|versionName/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
