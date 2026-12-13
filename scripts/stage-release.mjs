#!/usr/bin/env node
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertTagMatchesPackageVersion,
  buildReleaseBundle,
  computeAndroidVersionCode,
  stageNpmPackageAssets,
} from "./release-utils.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--print-version-code") {
      args.printVersionCode = true;
    } else if (token.startsWith("--")) {
      const key = token.slice(2);
      const val = argv[i + 1];
      if (!val || val.startsWith("--")) {
        throw new Error(`Missing value for flag --${key}`);
      }
      args[key] = val;
      i += 1;
    } else {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const pkg = JSON.parse(
  readFileSync(path.join(repoRoot, "mcp_server", "package.json"), "utf8"),
);
const pkgVersion = String(pkg.version ?? "").trim();

const version = args.tag
  ? assertTagMatchesPackageVersion(args.tag, pkgVersion)
  : (args.version ?? pkgVersion);

if (args.version && args.version !== pkgVersion) {
  throw new Error(`--version "${args.version}" does not match mcp_server/package.json version "${pkgVersion}".`);
}

const versionCode = computeAndroidVersionCode(version);

if (args.printVersionCode) {
  process.stdout.write(`${versionCode}\n`);
  process.exit(0);
}

if (!args.apk || !args.metadata) {
  throw new Error("Staging mode requires both --apk <path> and --metadata <path>.");
}

if (args["ios-simulator-zip"] && !args["out-dir"]) {
  throw new Error(
    "--ios-simulator-zip requires --out-dir <path> (iOS Simulator Helper is only included in GitHub Release assets, never in the npm package).",
  );
}

const apkPath = path.resolve(args.apk);
const metadataPath = path.resolve(args.metadata);

const staged = stageNpmPackageAssets({
  repoRoot,
  apkPath,
  metadataPath,
  expectedVersion: version,
  expectedVersionCode: versionCode,
});
process.stdout.write(`Staged npm package assets: ${staged.stagedApk}\n`);

if (args["out-dir"]) {
  const outDir = path.resolve(args["out-dir"]);
  const iosSimulatorZipPath = args["ios-simulator-zip"]
    ? path.resolve(args["ios-simulator-zip"])
    : undefined;
  const bundle = buildReleaseBundle({
    repoRoot,
    version,
    apkPath,
    ...(iosSimulatorZipPath ? { iosSimulatorZipPath } : {}),
    outDir,
  });
  const builtPaths = [
    bundle.apkOut,
    ...(bundle.iosSimulatorZipOut ? [bundle.iosSimulatorZipOut] : []),
    bundle.skillsZipOut,
    bundle.checksumsOut,
  ];
  process.stdout.write(
    `Built release assets:\n${builtPaths.map((p) => `  ${p}`).join("\n")}\n`,
  );
}
