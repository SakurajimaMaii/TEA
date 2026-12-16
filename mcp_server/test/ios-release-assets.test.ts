import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_GITHUB_RELEASE_BASE_URL_PREFIX,
  SHA256SUMS_FILENAME,
  downloadAndExtractSimulatorRelease,
  getTeaPackageVersion,
  parseSha256Sums,
  resolvePrebuiltSimulatorReleaseDir,
  resolveReleaseBaseUrl,
  simulatorReleaseAssetName,
} from "../src/device/ios/release-assets.js";
import { defaultExecFile } from "../src/device/process.js";
import { buildStoreZip } from "./helpers/zip-fixture.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function startFixtureServer(
  handler: http.RequestListener,
): Promise<{ baseUrl: string; server: http.Server }> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind local test HTTP server");
  }
  return { baseUrl: `http://127.0.0.1:${addr.port}`, server };
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("iOS Simulator GitHub Release asset downloader & SHA256SUMS verification", () => {
  it("reads version dynamically from package.json and builds canonical URLs & cache paths", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf8"),
    ) as { version: string };
    const version = getTeaPackageVersion();
    expect(version).toBe(pkg.version);
    expect(simulatorReleaseAssetName()).toBe(`tea-ios-helper-simulator-v${version}.zip`);
    expect(resolveReleaseBaseUrl({ env: {} })).toBe(
      `${DEFAULT_GITHUB_RELEASE_BASE_URL_PREFIX}/v${version}`,
    );
    expect(
      resolveReleaseBaseUrl({
        env: { TEA_RELEASE_BASE_URL: "  https://mirror.example.com/tea/v0.1.2///  " },
      }),
    ).toBe("https://mirror.example.com/tea/v0.1.2");
    expect(resolvePrebuiltSimulatorReleaseDir("/Users/demo")).toBe(
      path.join("/Users/demo", ".TEA", "ios-helper", "releases", `v${version}`, "simulator"),
    );
    expect(resolvePrebuiltSimulatorReleaseDir("/Users/demo", "v9.8.7")).toBe(
      path.join("/Users/demo", ".TEA", "ios-helper", "releases", "v9.8.7", "simulator"),
    );
  });

  it("parses SHA256SUMS.txt across standard formats and rejects missing, malformed, or conflicting entries", () => {
    const h1 = "a".repeat(64);
    const h2 = "B".repeat(64);
    const h3 = "c".repeat(64);
    const manifest = [
      "# Release checksums",
      "",
      `${h1}  tea-android-helper-v0.1.2.apk`,
      `${h2} *tea-ios-helper-simulator-v0.1.2.zip`,
      `${h3}  ./tea-skills-v0.1.2.zip`,
    ].join("\r\n");

    expect(parseSha256Sums(manifest, "tea-android-helper-v0.1.2.apk")).toBe(h1);
    expect(parseSha256Sums(manifest, "tea-ios-helper-simulator-v0.1.2.zip")).toBe(h2.toLowerCase());
    expect(parseSha256Sums(manifest, "tea-skills-v0.1.2.zip")).toBe(h3);
    expect(parseSha256Sums(manifest, "missing.zip")).toBeNull();
    expect(parseSha256Sums("not-a-valid-hash  tea-ios-helper-simulator-v0.1.2.zip\n", "tea-ios-helper-simulator-v0.1.2.zip")).toBeNull();

    // Conflicting duplicate lines for the same file must fail closed
    const conflicting = `${h1}  tea-ios-helper-simulator-v0.1.2.zip\n${h3}  tea-ios-helper-simulator-v0.1.2.zip\n`;
    expect(parseSha256Sums(conflicting, "tea-ios-helper-simulator-v0.1.2.zip")).toBeNull();
  });

  it("downloads over HTTP (following redirects), verifies SHA256SUMS.txt, extracts atomically, and cleans up temp files", async () => {
    const version = getTeaPackageVersion();
    const assetName = simulatorReleaseAssetName(version);
    const zipBytes = buildStoreZip({
      "Build/Products/TeaHelperUITests_iphonesimulator.xctestrun": "<plist>ok</plist>\n",
      "Build/Products/Release-iphonesimulator/TeaHelperUITests-Runner.app/Info.plist": "<plist>runner</plist>\n",
      "Build/Products/Release-iphonesimulator/TeaHelperUITests-Runner.app/zh-Hans.lproj/InfoPlist.strings":
        `"CFBundleDisplayName" = "TEA 助手";\n`,
    });
    const zipHash = sha256Hex(zipBytes);
    const checksums = `${"0".repeat(64)}  tea-skills-v${version}.zip\n${zipHash}  ${assetName}\n`;

    const requestedPaths: string[] = [];
    const { baseUrl } = await startFixtureServer((req, res) => {
      requestedPaths.push(req.url ?? "");
      if (req.url === `/releases/${SHA256SUMS_FILENAME}`) {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(checksums);
        return;
      }
      if (req.url === `/releases/${assetName}`) {
        // Mimic GitHub Release redirect to asset CDN
        res.writeHead(302, { Location: `/cdn/${assetName}` });
        res.end();
        return;
      }
      if (req.url === `/cdn/${assetName}`) {
        res.writeHead(200, { "Content-Type": "application/zip" });
        res.end(zipBytes);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    const homeDir = makeTempDir("tea-release-home-");
    const logs: string[] = [];
    const result = await downloadAndExtractSimulatorRelease({
      homeDir,
      env: { TEA_RELEASE_BASE_URL: `${baseUrl}/releases/` },
      log: (line) => logs.push(line),
    });

    const expectedCacheDir = resolvePrebuiltSimulatorReleaseDir(homeDir, version);
    expect(result.cacheDir).toBe(expectedCacheDir);
    expect(result.productsDir).toBe(path.join(expectedCacheDir, "Build", "Products"));
    expect(result.xctestrunPath).toBe(
      path.join(expectedCacheDir, "Build", "Products", "TeaHelperUITests_iphonesimulator.xctestrun"),
    );
    expect(result.sha256).toBe(zipHash);
    expect(fs.existsSync(result.xctestrunPath)).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          result.productsDir,
          "Release-iphonesimulator",
          "TeaHelperUITests-Runner.app",
          "Info.plist",
        ),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          result.productsDir,
          "Release-iphonesimulator",
          "TeaHelperUITests-Runner.app",
          "zh-Hans.lproj",
          "InfoPlist.strings",
        ),
      ),
    ).toBe(true);
    expect(requestedPaths).toEqual([
      `/releases/${SHA256SUMS_FILENAME}`,
      `/releases/${assetName}`,
      `/cdn/${assetName}`,
    ]);
    expect(logs.some((l) => l.includes("Downloading SHA256SUMS.txt"))).toBe(true);
    expect(logs.some((l) => l.includes(`Downloading ${assetName}`))).toBe(true);
    expect(logs.some((l) => l.includes("Verified SHA-256"))).toBe(true);
    expect(logs.some((l) => l.includes("Extracting"))).toBe(true);

    // Zero leftover temp zip or extract dirs in parent dir
    expect(fs.readdirSync(path.dirname(expectedCacheDir))).toEqual(["simulator"]);

    // Atomic replacement when targetDir already exists removes stale files cleanly
    const staleFile = path.join(expectedCacheDir, "stale-old-file.txt");
    fs.writeFileSync(staleFile, "stale");
    await downloadAndExtractSimulatorRelease({
      homeDir,
      env: { TEA_RELEASE_BASE_URL: `${baseUrl}/releases` },
    });
    expect(fs.existsSync(staleFile)).toBe(false);
    expect(fs.existsSync(result.xctestrunPath)).toBe(true);
    expect(fs.readdirSync(path.dirname(expectedCacheDir))).toEqual(["simulator"]);
  });

  it("fails honestly with URL and HTTP 404 when SHA256SUMS.txt or the zip asset is missing", async () => {
    const version = getTeaPackageVersion();
    const assetName = simulatorReleaseAssetName(version);
    const fakeHash = "d".repeat(64);
    let serveChecksums = false;

    const { baseUrl } = await startFixtureServer((req, res) => {
      if (serveChecksums && req.url === `/${SHA256SUMS_FILENAME}`) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(`${fakeHash}  ${assetName}\n`);
        return;
      }
      res.writeHead(404, "Not Found");
      res.end("404");
    });

    const homeDir = makeTempDir("tea-release-404-");
    await expect(
      downloadAndExtractSimulatorRelease({
        homeDir,
        env: { TEA_RELEASE_BASE_URL: baseUrl },
      }),
    ).rejects.toThrow(new RegExp(`${baseUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/${SHA256SUMS_FILENAME}[\\s\\S]*HTTP 404`));

    serveChecksums = true;
    await expect(
      downloadAndExtractSimulatorRelease({
        homeDir,
        env: { TEA_RELEASE_BASE_URL: baseUrl },
      }),
    ).rejects.toThrow(new RegExp(`${baseUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/${assetName}[\\s\\S]*HTTP 404`));
  });

  it("rejects missing SHA256SUMS.txt entry and SHA-256 mismatch while cleaning up temp files and preserving prior cache", async () => {
    const version = getTeaPackageVersion();
    const assetName = simulatorReleaseAssetName(version);
    const zipBytes = buildStoreZip({
      "Build/Products/TeaHelper.xctestrun": "<plist>tampered</plist>\n",
    });
    const actualHash = sha256Hex(zipBytes);
    const wrongHash = "f".repeat(64);
    let mode: "missing-entry" | "wrong-hash" = "missing-entry";
    let zipRequested = false;

    const { baseUrl } = await startFixtureServer((req, res) => {
      if (req.url === `/${SHA256SUMS_FILENAME}`) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(
          mode === "missing-entry"
            ? `${wrongHash}  tea-skills-v${version}.zip\n`
            : `${wrongHash}  ${assetName}\n`,
        );
        return;
      }
      if (req.url === `/${assetName}`) {
        zipRequested = true;
        res.writeHead(200, { "Content-Type": "application/zip" });
        res.end(zipBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const homeDir = makeTempDir("tea-release-sha-");
    const targetDir = resolvePrebuiltSimulatorReleaseDir(homeDir, version);
    fs.mkdirSync(targetDir, { recursive: true });
    const preservedMarker = path.join(targetDir, "existing-good.txt");
    fs.writeFileSync(preservedMarker, "keep-me");

    // 1. Missing entry in SHA256SUMS.txt fails before even requesting the zip
    await expect(
      downloadAndExtractSimulatorRelease({
        homeDir,
        env: { TEA_RELEASE_BASE_URL: baseUrl },
      }),
    ).rejects.toThrow(new RegExp(`does not contain a valid SHA-256 entry for ${assetName}`));
    expect(zipRequested).toBe(false);

    // 2. SHA-256 mismatch rejects, reports both hashes + URL, cleans up temp file, and preserves targetDir
    mode = "wrong-hash";
    await expect(
      downloadAndExtractSimulatorRelease({
        homeDir,
        env: { TEA_RELEASE_BASE_URL: baseUrl },
      }),
    ).rejects.toThrow(new RegExp(`SHA-256 mismatch[\\s\\S]*${wrongHash}[\\s\\S]*${actualHash}`));
    expect(zipRequested).toBe(true);
    expect(fs.readdirSync(path.dirname(targetDir))).toEqual(["simulator"]);
    expect(fs.readFileSync(preservedMarker, "utf8")).toBe("keep-me");
  });

  it("rejects archives missing Build/Products/*.xctestrun, supports unzip fallback, and redacts home paths on extraction failure", async () => {
    const version = getTeaPackageVersion();
    const assetName = simulatorReleaseAssetName(version);
    const badZip = buildStoreZip({
      "README.txt": "not a simulator bundle\n",
    });
    const goodZip = buildStoreZip({
      "Build/Products/TeaHelper.xctestrun": "<plist>fallback</plist>\n",
    });
    let currentZip = badZip;

    const { baseUrl } = await startFixtureServer((req, res) => {
      if (req.url === `/${SHA256SUMS_FILENAME}`) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(`${sha256Hex(currentZip)}  ${assetName}\n`);
        return;
      }
      if (req.url === `/${assetName}`) {
        res.writeHead(200, { "Content-Type": "application/zip" });
        res.end(currentZip);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const homeDir = makeTempDir("tea-release-extract-");
    // 1. Missing .xctestrun fails cleanly and leaves no temp artifacts
    await expect(
      downloadAndExtractSimulatorRelease({
        homeDir,
        env: { TEA_RELEASE_BASE_URL: baseUrl },
      }),
    ).rejects.toThrow(/missing Build\/Products\/\*\.xctestrun/);
    const parentDir = path.dirname(resolvePrebuiltSimulatorReleaseDir(homeDir, version));
    expect(fs.readdirSync(parentDir)).toEqual([]);

    // 2. Falls back to real `unzip` when `ditto` is missing (ENOENT)
    currentZip = goodZip;
    const seenTools: string[] = [];
    const fallbackRes = await downloadAndExtractSimulatorRelease({
      homeDir,
      env: { TEA_RELEASE_BASE_URL: baseUrl },
      platform: "darwin",
      execFile: async (file, args, opts) => {
        seenTools.push(file);
        if (file === "ditto") {
          const err = new Error("spawn ditto ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        return defaultExecFile(file, args, opts);
      },
    });
    expect(seenTools).toEqual(["ditto", "unzip"]);
    expect(fs.existsSync(fallbackRes.xctestrunPath)).toBe(true);

    // 3. Extraction error redacts raw homeDir to "~"
    let caughtMsg = "";
    try {
      await downloadAndExtractSimulatorRelease({
        homeDir,
        env: { TEA_RELEASE_BASE_URL: baseUrl },
        platform: "darwin",
        execFile: async (_file, _args) => ({
          success: false,
          stdout: "",
          stderr: `ditto: corrupt archive at ${homeDir}/.TEA/ios-helper/releases/bad.zip`,
        }),
      });
    } catch (err) {
      caughtMsg = err instanceof Error ? err.message : String(err);
    }
    expect(caughtMsg).toContain("ditto");
    expect(caughtMsg).toContain("~/.TEA/");
    expect(caughtMsg).not.toContain(homeDir);
  });

  it("rejects zip-slip traversal entries before invoking extractor and rejects escaping symlinks after extraction", async () => {
    const version = getTeaPackageVersion();
    const assetName = simulatorReleaseAssetName(version);
    const traversalZip = buildStoreZip({
      "../escape.txt": "pwned\n",
      "Build/Products/TeaHelper.xctestrun": "<plist/>\n",
    });
    const cleanZip = buildStoreZip({
      "Build/Products/TeaHelper.xctestrun": "<plist/>\n",
    });
    let activeZip = traversalZip;

    const { baseUrl } = await startFixtureServer((req, res) => {
      if (req.url === `/${SHA256SUMS_FILENAME}`) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(`${sha256Hex(activeZip)}  ${assetName}\n`);
        return;
      }
      if (req.url === `/${assetName}`) {
        res.writeHead(200, { "Content-Type": "application/zip" });
        res.end(activeZip);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const homeDir = makeTempDir("tea-release-sec-");
    let extractorCalls = 0;
    await expect(
      downloadAndExtractSimulatorRelease({
        homeDir,
        env: { TEA_RELEASE_BASE_URL: baseUrl },
        execFile: async () => {
          extractorCalls += 1;
          return { success: true, stdout: "", stderr: "" };
        },
      }),
    ).rejects.toThrow(/unsafe ZIP entry/);
    expect(extractorCalls).toBe(0);

    // Escaping symlink created during extraction must be rejected and cleaned up
    activeZip = cleanZip;
    await expect(
      downloadAndExtractSimulatorRelease({
        homeDir,
        env: { TEA_RELEASE_BASE_URL: baseUrl },
        platform: "darwin",
        execFile: async (_file, args) => {
          const destDir = args[args.length - 1]!;
          fs.mkdirSync(path.join(destDir, "Build", "Products"), { recursive: true });
          fs.writeFileSync(path.join(destDir, "Build", "Products", "TeaHelper.xctestrun"), "<plist/>");
          fs.symlinkSync("/etc/hosts", path.join(destDir, "Build", "Products", "evil-link"));
          return { success: true, stdout: "", stderr: "" };
        },
      }),
    ).rejects.toThrow(/symlink escapes archive root/);
    const parentDir = path.dirname(resolvePrebuiltSimulatorReleaseDir(homeDir, version));
    expect(fs.readdirSync(parentDir)).toEqual([]);
  });
});
