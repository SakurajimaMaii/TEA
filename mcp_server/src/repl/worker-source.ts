import { TREE_PARSER_JS_SOURCE } from "../tree-parser.js";

/**
 * Self-contained source for the isolated persistent tea REPL worker child process.
 * Spawned via `spawn(process.execPath, ["--no-warnings=ExperimentalWarning", "-e", WORKER_SOURCE], { env: {} })`
 * so the worker has zero access to host environment variables or secrets.
 */
export const WORKER_SOURCE = String.raw`
"use strict";
const vm = require("node:vm");
const util = require("node:util");

const sandbox = Object.create(null);
const context = vm.createContext(sandbox, {
  name: "tea-repl-sandbox",
  codeGeneration: { strings: false, wasm: false },
});
const SandboxTypeError = vm.runInContext("TypeError", context);
const SandboxError = vm.runInContext("Error", context);
const SandboxEvalError = vm.runInContext("EvalError", context);

// Defense in depth on top of codeGeneration: { strings: false }.
Object.defineProperty(sandbox, "eval", {
  value: function blockedEval() {
    throw new SandboxEvalError("eval() is disabled in tea_run_code");
  },
  writable: false,
  configurable: false,
  enumerable: false,
});

const pendingRpc = new Map();
const screenshotRegistry = new WeakMap();
let nextRpcId = 1;
let nextTimerId = 1;
let currentRun = null;

class ScreenshotHandle {
  constructor(data) {
    this.width = data.width;
    this.height = data.height;
    this.format = data.format;
    this.savedPath = data.savedPath;
    Object.freeze(this);
  }

  [util.inspect.custom](_depth, options) {
    const meta = screenshotRegistry.get(this);
    if (meta && options && typeof options._teaCollectImage === "function") {
      return options._teaCollectImage(meta);
    }
    return {
      width: this.width,
      height: this.height,
      format: this.format,
      savedPath: this.savedPath,
    };
  }
}

function encodeScreenshotForRpc(handle, meta) {
  return {
    __teaImageId: meta.id,
    width: handle.width,
    height: handle.height,
    format: handle.format,
    savedPath: handle.savedPath,
  };
}

function encodeRpcArgs(args) {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) {
    end -= 1;
  }
  return args.slice(0, end).map((arg) => {
    if (!arg || typeof arg !== "object") return arg;
    const directMeta = screenshotRegistry.get(arg);
    if (directMeta) {
      return encodeScreenshotForRpc(arg, directMeta);
    }
    if (!Array.isArray(arg) && "shot" in arg && arg.shot && typeof arg.shot === "object") {
      const shotMeta = screenshotRegistry.get(arg.shot);
      if (shotMeta) {
        return { ...arg, shot: encodeScreenshotForRpc(arg.shot, shotMeta) };
      }
    }
    return arg;
  });
}

function safeString(v) {
  try {
    return String(v);
  } catch {
    try {
      return util.inspect(v);
    } catch {
      return "[Unprintable error]";
    }
  }
}

function rpcCall(method, args) {
  return new Promise((resolve, reject) => {
    if (!process.connected) {
      reject(new SandboxError("REPL IPC channel closed"));
      return;
    }
    const rpcId = nextRpcId++;
    pendingRpc.set(rpcId, { resolve, reject });
    try {
      process.send({ type: "rpc", rpcId, method, args: encodeRpcArgs(args) });
    } catch (sendErr) {
      pendingRpc.delete(rpcId);
      reject(new SandboxError(safeString(sendErr)));
    }
  });
}

const parseCompactTree = vm.runInContext(
  "(function(){\n" + ${JSON.stringify(TREE_PARSER_JS_SOURCE)} + "\nreturn parseCompactTree;\n})()",
  context,
);

function normalizeWorkerPlatform(raw) {
  if (raw === "ios" || raw === "ios-simulator" || raw === "ios-device" || raw === "android") {
    return raw;
  }
  return null;
}

function sandboxParseTree(input, opts) {
  if (opts !== undefined) {
    return parseCompactTree(input, opts);
  }
  const activePlatform = currentRun && normalizeWorkerPlatform(currentRun.platform);
  if (activePlatform !== null) {
    return parseCompactTree(input, { platform: activePlatform });
  }
  return parseCompactTree(input);
}

function makeTeaNamespace() {
  const topMethods = [
    "getCapabilities",
    "listApps",
    "openApp",
    "closeApp",
    "openUrl",
    "isAccessibilityReady",
    "uiTree",
    "findElements",
    "screenshot",
    "click",
    "typeText",
    "setClipboard",
    "swipe",
    "pressKey",
    "fastFindByImage",
    "waitTransient",
  ];
  const mapMethods = ["overview", "inspect", "route"];
  const api = Object.create(null);
  for (const m of topMethods) {
    api[m] = function (...args) {
      return rpcCall(m, args);
    };
  }
  const mapApi = Object.create(null);
  for (const m of mapMethods) {
    mapApi[m] = function (...args) {
      return rpcCall("map." + m, args);
    };
  }
  api.map = Object.freeze(mapApi);
  return Object.freeze(api);
}

const teaApi = makeTeaNamespace();

function formatValueForOutput(val, collectImage) {
  if (typeof val === "string") return val;
  if (collectImage && val && typeof val === "object") {
    const directMeta = screenshotRegistry.get(val);
    if (directMeta) {
      return collectImage(directMeta);
    }
  }
  return util.inspect(val, {
    depth: null,
    maxArrayLength: null,
    maxStringLength: null,
    colors: false,
    compact: true,
    breakLength: 100,
    ...(collectImage ? { _teaCollectImage: collectImage } : {}),
  });
}

function emitOutput(values, allowImages) {
  if (!currentRun) return;
  if (values.length === 0) return;
  const collectedImages = [];
  const collectImage = allowImages
    ? (meta) => {
        let num = currentRun.assignedImageNums.get(meta.id);
        if (num === undefined) {
          num = currentRun.nextImageNum++;
          currentRun.assignedImageNums.set(meta.id, num);
        }
        collectedImages.push({ id: meta.id, num, relPath: meta.relPath });
        return "[image " + num + ": " + meta.relPath + "]";
      }
    : null;
  const text = values.map((v) => formatValueForOutput(v, collectImage)).join(" ");
  if (process.connected) {
    process.send({
      type: "output",
      runId: currentRun.runId,
      hostEpochMs: Date.now(),
      text,
      images: collectedImages,
    });
  }
}

function inspectFn(...values) {
  emitOutput(values, true);
}

const teaConsole = Object.freeze({
  log: (...args) => emitOutput(args, false),
  info: (...args) => emitOutput(args, false),
  debug: (...args) => emitOutput(args, false),
  dir: (...args) => emitOutput(args, false),
  table: (...args) => emitOutput(args, false),
  warn: (...args) => emitOutput(args, false),
  error: (...args) => emitOutput(args, false),
  trace: (...args) => {
    if (!currentRun) return;
    const label = args.map((a) => formatValueForOutput(a, null)).join(" ");
    const stack = new Error(label || "Trace").stack || "";
    const stackLines = stack.split("\n").slice(1).join("\n");
    const body = label ? label + (stackLines ? "\n" + stackLines : "") : (stackLines || "Trace");
    emitOutput([body], false);
  },
});

function sandboxSetTimeout(fn, delay, ...args) {
  if (typeof fn !== "function") {
    throw new SandboxTypeError("setTimeout requires a function callback.");
  }
  const ownerRun = currentRun;
  if (!ownerRun) {
    throw new SandboxError("setTimeout cannot be called outside an active tea_run_code run.");
  }
  const ms =
    typeof delay === "number" && Number.isFinite(delay)
      ? Math.min(600_000, Math.max(0, Math.trunc(delay)))
      : 0;
  const id = nextTimerId++;
  const handle = setTimeout(() => {
    ownerRun.timers.delete(id);
    fn(...args);
  }, ms);
  ownerRun.timers.set(id, handle);
  return id;
}

function sandboxClearTimeout(id) {
  if (typeof id !== "number") return;
  if (!currentRun) return;
  const handle = currentRun.timers.get(id);
  if (handle !== undefined) {
    clearTimeout(handle);
    currentRun.timers.delete(id);
  }
}

Object.defineProperty(sandbox, "tea", {
  value: teaApi,
  writable: false,
  configurable: false,
  enumerable: true,
});
Object.defineProperty(sandbox, "inspect", {
  value: inspectFn,
  writable: false,
  configurable: false,
  enumerable: true,
});
Object.defineProperty(sandbox, "parseTree", {
  value: sandboxParseTree,
  writable: false,
  configurable: false,
  enumerable: true,
});
Object.defineProperty(sandbox, "setTimeout", {
  value: sandboxSetTimeout,
  writable: false,
  configurable: false,
  enumerable: true,
});
Object.defineProperty(sandbox, "clearTimeout", {
  value: sandboxClearTimeout,
  writable: false,
  configurable: false,
  enumerable: true,
});
Object.defineProperty(sandbox, "console", {
  value: teaConsole,
  writable: false,
  configurable: false,
  enumerable: true,
});

function serializeError(err) {
  if (err && typeof err === "object") {
    let name = "Error";
    let message;
    let code;
    try {
      if (typeof err.name === "string") name = err.name;
    } catch {
      // Ignore getter failure
    }
    try {
      message = typeof err.message === "string" ? err.message : safeString(err);
    } catch {
      message = safeString(err);
    }
    try {
      if (typeof err.code === "string") code = err.code;
    } catch {
      // Ignore getter failure
    }
    return { name, message, code };
  }
  return { name: "Error", message: safeString(err) };
}

function clearRunTimers(run) {
  if (!run || !run.timers) return;
  for (const handle of run.timers.values()) {
    clearTimeout(handle);
  }
  run.timers.clear();
}

async function handleRun(msg) {
  const { runId, compiledJs, platform } = msg;
  const runState = {
    runId,
    platform: normalizeWorkerPlatform(platform),
    timers: new Map(),
    assignedImageNums: new Map(),
    nextImageNum: 1,
  };
  currentRun = runState;

  try {
    const fn = vm.runInContext(compiledJs, context, {
      filename: "tea_run_code.js",
      displayErrors: true,
    });
    await fn(sandbox, teaApi, inspectFn);
    if (process.connected) {
      process.send({
        type: "result",
        runId,
        ok: true,
      });
    }
  } catch (err) {
    if (process.connected) {
      process.send({
        type: "result",
        runId,
        ok: false,
        error: serializeError(err),
      });
    }
  } finally {
    clearRunTimers(runState);
    if (currentRun === runState) {
      currentRun = null;
    }
  }
}

process.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "rpc_result") {
    const entry = pendingRpc.get(msg.rpcId);
    if (!entry) return;
    pendingRpc.delete(msg.rpcId);
    if (msg.ok) {
      if (msg.imageWire && msg.value && typeof msg.value === "object") {
        const handle = new ScreenshotHandle(msg.value);
        screenshotRegistry.set(handle, {
          id: String(msg.imageWire.id),
          relPath: String(msg.imageWire.relPath),
        });
        entry.resolve(handle);
      } else {
        entry.resolve(msg.value);
      }
    } else {
      const err = new SandboxError((msg.error && msg.error.message) || "RPC error");
      if (msg.error && msg.error.name) err.name = msg.error.name;
      if (msg.error && msg.error.code) err.code = msg.error.code;
      entry.reject(err);
    }
    return;
  }
  if (msg.type === "run") {
    void handleRun(msg);
  }
});

process.on("disconnect", () => {
  clearRunTimers(currentRun);
  currentRun = null;
  for (const entry of pendingRpc.values()) {
    entry.reject(new SandboxError("REPL IPC channel disconnected"));
  }
  pendingRpc.clear();
  process.exit(0);
});

if (process.connected && process.send) {
  process.send({ type: "ready" });
}
`;
