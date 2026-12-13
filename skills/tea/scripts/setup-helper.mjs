#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readdirSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const VALID_PLATFORMS = ["android", "ios-simulator"];

function printHelp() {
  console.log(`Usage: node setup-helper.mjs --platform <android|ios-simulator> [options]

Prepare (download / build / install / upgrade) the TEA on-device helper with live progress.
Run this script whenever TEA \`preflight\` reports \`helper_setup_required\`, or when you
want to reinstall/upgrade the helper explicitly.

Options:
  -p, --platform <name>  Target platform: android | ios-simulator (required)
  -d, --device <id>      Target device serial (Android) or UDID (iOS Simulator)
  -f, --force            Force redownload/rebuild/reinstall (Android: auto-uninstall on signature/downgrade conflict)
  --apk <path>           Android: explicit helper APK path (overrides TEA_HELPER_APK)
  --from-release         iOS Simulator: download prebuilt GitHub Release bundle instead of building from local source
  --helper-dir <dir>     iOS Simulator: explicit apps/ios-helper directory (overrides TEA_IOS_HELPER_DIR)
  --mcp-dist <dir>       Explicit path to tea-mcp dist/ directory (overrides TEA_MCP_DIST)
  -h, --help             Show this help message
`);
}

function expandEqualsArgs(rawArgv) {
  const expanded = [];
  for (const token of rawArgv) {
    if (token.startsWith("--") && token.includes("=")) {
      const eqIdx = token.indexOf("=");
      expanded.push(token.slice(0, eqIdx), token.slice(eqIdx + 1));
    } else {
      expanded.push(token);
    }
  }
  return expanded;
}

function parseArgs(rawArgv) {
  const argv = expandEqualsArgs(rawArgv);
  const opts = {
    platform: null,
    device: null,
    force: false,
    fromRelease: false,
    apkPath: null,
    helperDir: null,
    mcpDist: null,
    help: false,
  };

  const requireValue = (flag, idx) => {
    const val = argv[idx + 1];
    if (val === undefined || val === "" || val.startsWith("-")) {
      throw new Error(`Missing value for ${flag}. Run with --help for usage.`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "-h":
      case "--help":
        opts.help = true;
        return opts;
      case "--platform":
      case "-p":
        opts.platform = requireValue(arg, i).trim().toLowerCase();
        i += 1;
        break;
      case "--device":
      case "-d":
        opts.device = requireValue(arg, i);
        i += 1;
        break;
      case "--force":
      case "-f":
        opts.force = true;
        break;
      case "--apk":
        opts.apkPath = requireValue(arg, i);
        i += 1;
        break;
      case "--from-release":
        opts.fromRelease = true;
        break;
      case "--helper-dir":
        opts.helperDir = requireValue(arg, i);
        i += 1;
        break;
      case "--mcp-dist":
        opts.mcpDist = requireValue(arg, i);
        i += 1;
        break;
      default:
        throw new Error(`Unknown option: ${arg}. Run with --help for usage.`);
    }
  }

  if (!opts.platform || !VALID_PLATFORMS.includes(opts.platform)) {
    throw new Error(
      `--platform must be one of: ${VALID_PLATFORMS.join(", ")}. Run with --help for usage.`,
    );
  }
  return opts;
}

function isRegularJsFile(filePath) {
  if (!filePath.endsWith(".js")) return false;
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveExplicitOverride(rawPath, sourceLabel) {
  const resolved = path.resolve(rawPath);
  const candidates = [path.join(resolved, "device", "setup.js"), resolved];
  for (const candidate of candidates) {
    if (isRegularJsFile(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `${sourceLabel} points to "${rawPath}", where compiled setup engine (device/setup.js) was not found.`,
  );
}

function findNpxCachedSetupModules() {
  const npxRoots = [path.join(os.homedir(), ".npm", "_npx")];
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    npxRoots.push(path.join(process.env.LOCALAPPDATA, "npm-cache", "_npx"));
  }
  const found = [];
  for (const root of npxRoots) {
    let hashes;
    try {
      hashes = readdirSync(root);
    } catch {
      continue;
    }
    for (const hash of hashes) {
      const candidate = path.join(root, hash, "node_modules", "tea-mcp", "dist", "device", "setup.js");
      try {
        const st = statSync(candidate);
        if (st.isFile()) {
          found.push({ filePath: candidate, mtimeMs: st.mtimeMs });
        }
      } catch {
        // Ignore missing entries
      }
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.map((entry) => entry.filePath);
}

function resolveSetupModulePath(explicitDist) {
  if (explicitDist) {
    return resolveExplicitOverride(explicitDist, "--mcp-dist");
  }
  if (process.env.TEA_MCP_DIST?.trim()) {
    return resolveExplicitOverride(process.env.TEA_MCP_DIST.trim(), "TEA_MCP_DIST");
  }

  const candidates = [];
  const push = (p) => {
    if (!p) return;
    const resolved = path.resolve(p);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  push(path.resolve(scriptDir, "..", "..", "..", "mcp_server", "dist", "device", "setup.js"));
  push(path.resolve(process.cwd(), "mcp_server", "dist", "device", "setup.js"));
  push(path.resolve(process.cwd(), "node_modules", "tea-mcp", "dist", "device", "setup.js"));

  // Check `tea-mcp` on PATH (handles symlinks, Homebrew/nvm, Volta/mise/asdf shims, and Windows .cmd wrappers)
  try {
    const locator = process.platform === "win32" ? "where" : "which";
    const lines = execFileSync(locator, ["tea-mcp"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (const binPath of lines) {
      const binDir = path.dirname(binPath);
      push(path.resolve(binDir, "node_modules", "tea-mcp", "dist", "device", "setup.js"));
      push(path.resolve(binDir, "..", "lib", "node_modules", "tea-mcp", "dist", "device", "setup.js"));
      try {
        const realBin = realpathSync(binPath);
        const realDir = path.dirname(realBin);
        push(path.resolve(realDir, "device", "setup.js"));
        push(path.resolve(realDir, "..", "lib", "node_modules", "tea-mcp", "dist", "device", "setup.js"));
      } catch {
        // Ignore broken symlink
      }
    }
  } catch {
    // tea-mcp not on PATH
  }

  // Check global npm root (`npm install -g tea-mcp`)
  try {
    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    const globalRoot = execFileSync(npmCmd, ["root", "-g"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (globalRoot) {
      push(path.join(globalRoot, "tea-mcp", "dist", "device", "setup.js"));
    }
  } catch {
    // npm unavailable
  }

  // Check npx cache (`npx -y tea-mcp`)
  for (const npxCandidate of findNpxCachedSetupModules()) {
    push(npxCandidate);
  }

  for (const candidate of candidates) {
    if (isRegularJsFile(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `Could not locate compiled tea-mcp setup engine (dist/device/setup.js). ` +
      `Searched: ${candidates.join(", ")}. ` +
      `Build mcp_server (\`cd mcp_server && npm run build\`), install \`tea-mcp\`, or pass \`--mcp-dist <path-to-dist>\`.`,
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const setupModulePath = resolveSetupModulePath(opts.mcpDist);
  const mod = await import(pathToFileURL(setupModulePath).href);
  if (typeof mod.runHelperSetup !== "function") {
    throw new Error(`Invalid tea-mcp setup module at ${setupModulePath}: missing runHelperSetup export.`);
  }

  await mod.runHelperSetup({
    platform: opts.platform,
    device: opts.device,
    force: opts.force,
    fromRelease: opts.fromRelease,
    apkPath: opts.apkPath,
    helperDir: opts.helperDir,
  });
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`\n[setup-helper] ERROR: ${msg}`);
  process.exit(1);
});
