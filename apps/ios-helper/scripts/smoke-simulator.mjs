#!/usr/bin/env node
/**
 * Read-only end-to-end smoke check for the iOS Simulator TeaHelper + WDA + testmanagerd XPC bridge.
 *
 * Exercises the real production `IosSimulatorProvider` against any booted iOS Simulator
 * (zero third-party app dependency, zero UI mutations):
 *   prepare (/ping) -> /accessibility_ready -> /tree (real NSXPCDecoder) ->
 *   /screenshot (real FBScreenshot) -> /state -> dispose (/landing + zero lingering Runner).
 *
 * Usage:
 *   node apps/ios-helper/scripts/smoke-simulator.mjs [--device <udid>] [--build]
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const SETUP_SCRIPT = path.join(REPO_ROOT, "skills", "tea", "scripts", "setup-helper.mjs");
const SIM_PROVIDER_MODULE = path.join(
  REPO_ROOT,
  "mcp_server",
  "dist",
  "device",
  "ios",
  "simulator-provider.js",
);

function printHelp() {
  console.log(`Usage: node apps/ios-helper/scripts/smoke-simulator.mjs [options]

Run a fast (~10s), read-only smoke test against a booted iOS Simulator to verify
the real TeaHelper <-> WebDriverAgentLib <-> testmanagerd XPC bridge.

Options:
  -d, --device <udid>  Target booted iOS Simulator UDID (optional when 1 simulator is booted)
  -b, --build          Force rebuild & reinstall the Simulator Helper first via setup-helper.mjs
  -h, --help           Show this help message
`);
}

function parseArgs(rawArgv) {
  const opts = { device: null, build: false, help: false };
  for (let i = 0; i < rawArgv.length; i += 1) {
    const arg = rawArgv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      return opts;
    }
    if (arg === "-b" || arg === "--build") {
      opts.build = true;
      continue;
    }
    if (arg === "-d" || arg === "--device") {
      const val = rawArgv[i + 1];
      if (!val || val.startsWith("-")) {
        throw new Error(`Missing value for ${arg}.`);
      }
      opts.device = val;
      i += 1;
      continue;
    }
    if (arg.startsWith("--device=")) {
      const val = arg.slice("--device=".length).trim();
      if (!val) throw new Error("Missing value for --device=.");
      opts.device = val;
      continue;
    }
    throw new Error(`Unknown option: ${arg}. Run with --help for usage.`);
  }
  return opts;
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Smoke assertion failed: ${message}`);
  }
}

async function runStep(label, fn) {
  const t0 = Date.now();
  const value = await fn();
  const ms = Date.now() - t0;
  return { value, ms, label };
}

function listLingeringRunners(udid) {
  try {
    const out = execFileSync("ps", ["-eo", "pid,args"], { encoding: "utf8" });
    return out
      .split("\n")
      .map((line) => line.trim())
      .filter(
        (line) =>
          line.includes("TeaHelperUITests-Runner") &&
          (!udid || line.includes(udid)),
      );
  } catch {
    return [];
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  if (!existsSync(SIM_PROVIDER_MODULE)) {
    throw new Error(
      `Missing compiled MCP server (${SIM_PROVIDER_MODULE}). Run \`cd mcp_server && npm run build\` first.`,
    );
  }

  if (opts.build) {
    console.log("[0/6] Rebuilding & installing iOS Simulator Helper...");
    const setupArgs = [SETUP_SCRIPT, "--platform", "ios-simulator", "--force"];
    if (opts.device) setupArgs.push("--device", opts.device);
    execFileSync(process.execPath, setupArgs, { stdio: "inherit" });
  }

  const { IosSimulatorProvider } = await import(pathToFileURL(SIM_PROVIDER_MODULE).href);
  const provider = new IosSimulatorProvider();
  let conn = null;

  try {
    const prep = await runStep("prepare (/ping)", () => provider.prepare(opts.device));
    conn = prep.value.connection;
    assert(conn.widthPx > 0 && conn.heightPx > 0 && conn.scale > 0, `invalid display metrics: ${JSON.stringify(conn)}`);
    console.log(
      `[1/6] prepare (/ping)         ok (${prep.ms}ms)  device=${conn.serial} ${conn.widthPx}x${conn.heightPx} @${conn.scale}x port=${conn.port}`,
    );

    const readyStep = await runStep("GET /accessibility_ready", async () => {
      let res = await provider.isAccessibilityReady(conn);
      for (let i = 0; i < 10 && !res.ready; i += 1) {
        await new Promise((r) => setTimeout(r, 400));
        res = await provider.isAccessibilityReady(conn);
      }
      return res;
    });
    assert(typeof readyStep.value.ready === "boolean", "ready must be boolean");
    assert(readyStep.value.ready === true, `accessibility not ready: ${JSON.stringify(readyStep.value)}`);
    console.log(
      `[2/6] GET /accessibility_ready ok (${readyStep.ms}ms)  ready=${readyStep.value.ready} app=${readyStep.value.app ?? "null"}`,
    );

    const treeStep = await runStep("GET /tree", () => provider.tree(conn, false));
    const treeText = treeStep.value.tree;
    const lineCount = treeText.split("\n").length;
    assert(/^\[[1-9]\d*x[1-9]\d*( rotation=(?:0|90|180|270))?\]/.test(treeText), `unexpected tree header: ${treeText.slice(0, 120)}`);
    assert(lineCount >= 2, `tree unexpectedly empty (${lineCount} lines)`);
    assert(!treeText.includes("/Users/"), "tree leaked host /Users/ path");
    console.log(
      `[3/6] GET /tree               ok (${treeStep.ms}ms)  app=${treeStep.value.page ?? "null"} lines=${lineCount}`,
    );

    const shotStep = await runStep("GET /screenshot", () => provider.shot(conn));
    const frame = shotStep.value;
    assert(frame.meta.format === "jpeg", `expected jpeg screenshot, got ${frame.meta.format}`);
    assert(
      frame.meta.width > 0 && frame.meta.height > 0,
      `invalid screenshot dimensions ${frame.meta.width}x${frame.meta.height}`,
    );
    assert(
      frame.bytes.length >= 2 && frame.bytes[0] === 0xff && frame.bytes[1] === 0xd8,
      `screenshot bytes do not start with JPEG SOI header (len=${frame.bytes.length})`,
    );
    console.log(
      `[4/6] GET /screenshot         ok (${shotStep.ms}ms)  ${frame.meta.width}x${frame.meta.height} jpeg (${frame.bytes.length} bytes)`,
    );

    const stateStep = await runStep("GET /state", () => provider.uiSignals(conn));
    assert(Array.isArray(stateStep.value.events), "uiSignals must return events array");
    console.log(
      `[5/6] GET /state              ok (${stateStep.ms}ms)  activeApp=${stateStep.value.activeApp ?? "null"} events=${stateStep.value.events.length}`,
    );

    const udid = conn.serial;
    const disposeStep = await runStep("POST /landing + dispose", async () => {
      const c = conn;
      conn = null;
      await provider.dispose(c);
    });
    const lingering = listLingeringRunners(udid);
    assert(lingering.length === 0, `lingering TeaHelperUITests-Runner process(es): ${lingering.join("; ")}`);
    console.log(`[6/6] POST /landing + cleanup ok (${disposeStep.ms}ms)  0 lingering runners`);
    console.log("PASS: iOS Simulator TeaHelper XPC bridge smoke test succeeded.");
  } finally {
    if (conn) {
      try {
        await provider.dispose(conn);
      } catch {
        // best-effort cleanup on failure
      }
    }
  }
}

main().catch((err) => {
  console.error(`FAIL: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
