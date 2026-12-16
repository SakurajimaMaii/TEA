import vm from "node:vm";
import type { OsFamily, TargetPlatform } from "./device/types.js";

export interface ParsedBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
  center: [number, number];
}

export interface ParsedUiWindow {
  type: string;
  layer: number | null;
  bounds: ParsedBounds | null;
  focused: boolean;
  roots: ParsedUiNode[];
  find(predicate: (node: ParsedUiNode) => unknown): ParsedUiNode | null;
  filter(predicate: (node: ParsedUiNode) => unknown): ParsedUiNode[];
  some(predicate: (node: ParsedUiNode) => unknown): boolean;
  every(predicate: (node: ParsedUiNode) => unknown): boolean;
}

export interface ParsedUiNode {
  ref?: string;
  tag: string;
  depth: number;
  appId?: string;
  text?: string;
  label?: string;
  value?: string;
  id?: string;
  hint?: string;
  inputType?: number;
  checkable?: boolean;
  checked: boolean;
  clickable?: boolean;
  disabled: boolean;
  focusable?: boolean;
  focused: boolean;
  longClickable?: boolean;
  password: boolean;
  selected: boolean;
  clipped: boolean;
  clippedEdges: string[];
  bounds: ParsedBounds | null;
  visible: boolean;
  children: ParsedUiNode[];
  readonly parent: ParsedUiNode | null;
  readonly window: ParsedUiWindow | null;
  find(predicate: (node: ParsedUiNode) => unknown): ParsedUiNode | null;
  filter(predicate: (node: ParsedUiNode) => unknown): ParsedUiNode[];
  some(predicate: (node: ParsedUiNode) => unknown): boolean;
  every(predicate: (node: ParsedUiNode) => unknown): boolean;
}

export interface ParseCompactTreeOptions {
  platform?: TargetPlatform | OsFamily;
}

export interface ParsedUiTree {
  width: number | null;
  height: number | null;
  rotation?: number;
  windows: ParsedUiWindow[];
  roots: ParsedUiNode[];
  find(predicate: (node: ParsedUiNode) => unknown): ParsedUiNode | null;
  filter(predicate: (node: ParsedUiNode) => unknown): ParsedUiNode[];
  some(predicate: (node: ParsedUiNode) => unknown): boolean;
  every(predicate: (node: ParsedUiNode) => unknown): boolean;
}

/**
 * Pure ES2020 self-contained source for `parseCompactTree`, shared as the single source of truth
 * between the Node host (`parseCompactTree`) and the isolated REPL worker (`parseTree`).
 */
export const TREE_PARSER_JS_SOURCE: string = String.raw`
const parseCompactTree = (function () {
  function unescapeCompactString(raw) {
    let out = "";
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      if (ch !== "\\" || i + 1 >= raw.length) {
        out += ch;
        continue;
      }
      i += 1;
      const next = raw[i];
      switch (next) {
        case "\\":
          out += "\\";
          break;
        case '"':
          out += '"';
          break;
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        default:
          out += next;
          break;
      }
    }
    return out;
  }

  function scanCompactTokens(rest) {
    let unquoted = "";
    const attrs = Object.create(null);
    let i = 0;

    while (i < rest.length) {
      const ch = rest[i];
      if (ch === '"') {
        const keyMatch = /([A-Za-z0-9_-]+)=$/.exec(unquoted);
        let j = i + 1;
        let escaped = false;
        while (j < rest.length) {
          const qch = rest[j];
          if (escaped) {
            escaped = false;
          } else if (qch === "\\") {
            escaped = true;
          } else if (qch === '"') {
            break;
          }
          j += 1;
        }
        const rawVal = rest.slice(i + 1, j);
        if (keyMatch) {
          attrs[keyMatch[1]] = unescapeCompactString(rawVal);
        }
        unquoted += '""';
        i = j < rest.length ? j + 1 : rest.length;
      } else {
        unquoted += ch;
        i += 1;
      }
    }

    return { unquoted, attrs };
  }

  function walkRoots(roots, predicate, mode) {
    if (typeof predicate !== "function") {
      throw new TypeError("predicate must be a function");
    }
    const out = mode === "filter" ? [] : null;
    for (let r = 0; r < roots.length; r += 1) {
      const stack = [roots[r]];
      while (stack.length > 0) {
        const cur = stack.pop();
        const hit = Boolean(predicate(cur));
        if (mode === "find" && hit) return cur;
        if (mode === "every" && !hit) return false;
        if (out !== null && hit) out.push(cur);
        const children = cur.children;
        for (let i = children.length - 1; i >= 0; i -= 1) {
          stack.push(children[i]);
        }
      }
    }
    if (mode === "every") return true;
    return out !== null ? out : null;
  }

  function UiNode() {}
  UiNode.prototype.find = function find(predicate) {
    return walkRoots([this], predicate, "find");
  };
  UiNode.prototype.filter = function filter(predicate) {
    return walkRoots([this], predicate, "filter");
  };
  UiNode.prototype.some = function some(predicate) {
    return walkRoots([this], predicate, "find") !== null;
  };
  UiNode.prototype.every = function every(predicate) {
    return walkRoots([this], predicate, "every");
  };

  function UiWindow() {}
  UiWindow.prototype.find = function find(predicate) {
    return walkRoots(this.roots, predicate, "find");
  };
  UiWindow.prototype.filter = function filter(predicate) {
    return walkRoots(this.roots, predicate, "filter");
  };
  UiWindow.prototype.some = function some(predicate) {
    return walkRoots(this.roots, predicate, "find") !== null;
  };
  UiWindow.prototype.every = function every(predicate) {
    return walkRoots(this.roots, predicate, "every");
  };

  function UiTree() {}
  UiTree.prototype.find = function find(predicate) {
    return walkRoots(this.roots, predicate, "find");
  };
  UiTree.prototype.filter = function filter(predicate) {
    return walkRoots(this.roots, predicate, "filter");
  };
  UiTree.prototype.some = function some(predicate) {
    return walkRoots(this.roots, predicate, "find") !== null;
  };
  UiTree.prototype.every = function every(predicate) {
    return walkRoots(this.roots, predicate, "every");
  };

  function makeBounds(left, top, right, bottom) {
    const width = right - left;
    const height = bottom - top;
    const cx = Math.round((left + right) / 2);
    const cy = Math.round((top + bottom) / 2);
    return {
      left,
      top,
      right,
      bottom,
      width,
      height,
      center: [cx === 0 ? 0 : cx, cy === 0 ? 0 : cy],
    };
  }

  function parseBounds(unquoted) {
    const boundsMatch = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]\s*$/.exec(unquoted);
    if (!boundsMatch) {
      return { bounds: null, remaining: unquoted };
    }
    const left = Number.parseInt(boundsMatch[1], 10);
    const top = Number.parseInt(boundsMatch[2], 10);
    const right = Number.parseInt(boundsMatch[3], 10);
    const bottom = Number.parseInt(boundsMatch[4], 10);
    return {
      bounds: makeBounds(left, top, right, bottom),
      remaining: unquoted.slice(0, boundsMatch.index),
    };
  }

  function parseWindowHeader(trimmed) {
    if (!trimmed.startsWith("[window ") || !trimmed.endsWith("]")) return null;
    const inner = trimmed.slice("[window ".length, -1).trim();
    const typeMatch = /(?:^|\s)type=([A-Za-z0-9_-]+)/.exec(inner);
    const layerMatch = /(?:^|\s)layer=(-?\d+)/.exec(inner);
    const boundsMatch = /(?:^|\s)bounds=\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(inner);
    const win = new UiWindow();
    win.type = typeMatch ? typeMatch[1] : "other";
    win.layer = layerMatch ? Number.parseInt(layerMatch[1], 10) : null;
    win.bounds = boundsMatch
      ? makeBounds(
          Number.parseInt(boundsMatch[1], 10),
          Number.parseInt(boundsMatch[2], 10),
          Number.parseInt(boundsMatch[3], 10),
          Number.parseInt(boundsMatch[4], 10)
        )
      : null;
    win.focused = /(?:^|\s)focused(?:\s|$)/.test(inner);
    win.roots = [];
    return win;
  }

  function parseCompactTree(input, opts) {
    let rawTree;
    let inferredPlatform;
    if (typeof input === "string") {
      rawTree = input;
    } else if (input !== null && typeof input === "object" && typeof input.tree === "string") {
      rawTree = input.tree;
      if ("app" in input && !("page" in input)) {
        inferredPlatform = "ios";
      } else if ("page" in input) {
        inferredPlatform = "android";
      }
    } else {
      throw new TypeError(
        "parseCompactTree expects a compact tree string or an object with a string 'tree' property"
      );
    }

    const normalizePlatformFamily = (raw) => {
      if (raw === "ios" || raw === "ios-simulator" || raw === "ios-device") {
        return "ios";
      }
      if (raw === "android") {
        return "android";
      }
      return null;
    };
    const explicitPlatform =
      opts && typeof opts === "object" ? normalizePlatformFamily(opts.platform) : null;
    const resolvedPlatform = explicitPlatform || inferredPlatform || "android";
    const isIos = resolvedPlatform === "ios";

    const tree = new UiTree();
    tree.width = null;
    tree.height = null;
    tree.windows = [];
    tree.roots = [];

    const stack = [];
    let currentWindow = null;
    const lines = rawTree.split(/\r?\n/);

    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li];
      const trimmed = line.trim();
      if (!trimmed) continue;

      if (trimmed.startsWith("[window ") && trimmed.endsWith("]")) {
        const win = parseWindowHeader(trimmed);
        if (win) {
          tree.windows.push(win);
          currentWindow = win;
          stack.length = 0;
        }
        continue;
      }

      if (trimmed.startsWith("[")) {
        if (tree.width === null) {
          const headerMatch = /^\[(\d+)x(\d+)(?:\s+rotation=(-?\d+))?\]$/.exec(trimmed);
          if (headerMatch) {
            tree.width = Number.parseInt(headerMatch[1], 10);
            tree.height = Number.parseInt(headerMatch[2], 10);
            if (headerMatch[3] !== undefined) {
              tree.rotation = Number.parseInt(headerMatch[3], 10);
            }
          }
        }
        continue;
      }

      if (trimmed.startsWith("... off-screen") || trimmed.startsWith("... truncated")) {
        continue;
      }

      const nodeMatch = /^( *)-\s+(?:(@e[1-9]\d*)\s+)?(\S+)(?:\s+(.*))?$/.exec(line);
      if (!nodeMatch) continue;

      const depth = Math.floor(nodeMatch[1].length / 2);
      const ref = nodeMatch[2];
      const tag = nodeMatch[3];
      const rest = nodeMatch[4] || "";

      const scanned = scanCompactTokens(rest);
      const attrs = scanned.attrs;
      const parsedBounds = parseBounds(scanned.unquoted);
      const bounds = parsedBounds.bounds;
      const remaining = parsedBounds.remaining.trim();

      const flags = Object.create(null);
      const clippedEdges = [];
      let inputType;

      if (remaining.length > 0) {
        const tokens = remaining.split(/\s+/);
        for (let ti = 0; ti < tokens.length; ti += 1) {
          const tok = tokens[ti];
          if (!tok) continue;
          const eqIdx = tok.indexOf("=");
          if (eqIdx === -1) {
            flags[tok] = true;
          } else {
            const key = tok.slice(0, eqIdx);
            const val = tok.slice(eqIdx + 1);
            if (key === "input-type") {
              if (/^-?\d+$/.test(val)) {
                inputType = Number.parseInt(val, 10);
              }
            } else if (key === "clipped") {
              const parts = val.split(",");
              for (let pi = 0; pi < parts.length; pi += 1) {
                if (parts[pi]) clippedEdges.push(parts[pi]);
              }
            }
          }
        }
      }

      while (stack.length > 0 && stack[stack.length - 1].depth >= depth) {
        stack.pop();
      }
      const parentNode = stack.length > 0 ? stack[stack.length - 1] : null;

      const node = new UiNode();
      if (ref !== undefined) node.ref = ref;
      node.tag = tag;
      node.depth = depth;
      if (attrs["app-id"] !== undefined) node.appId = attrs["app-id"];
      if (attrs["text"] !== undefined) node.text = attrs["text"];
      if (attrs["label"] !== undefined) node.label = attrs["label"];
      if (attrs["value"] !== undefined) node.value = attrs["value"];
      if (attrs["id"] !== undefined) node.id = attrs["id"];
      if (attrs["hint"] !== undefined) node.hint = attrs["hint"];
      node.checked = Boolean(flags["checked"]);
      node.disabled = Boolean(flags["disabled"]);
      node.focused = Boolean(flags["focused"]);
      node.password = Boolean(flags["password"]);
      node.selected = Boolean(flags["selected"]);
      if (!isIos) {
        if (inputType !== undefined) node.inputType = inputType;
        node.checkable = Boolean(flags["checkable"]);
        node.clickable = Boolean(flags["clickable"]);
        node.focusable = Boolean(flags["focusable"]);
        node.longClickable = Boolean(flags["long-clickable"]);
      }
      node.clipped = Boolean(flags["clipped"]) || clippedEdges.length > 0;
      node.clippedEdges = clippedEdges;
      node.bounds = bounds;
      node.visible = bounds !== null && bounds.width > 0 && bounds.height > 0;
      node.children = [];

      // Keep parent and window non-enumerable so JSON.stringify / inspect() never recurse circularly.
      Object.defineProperty(node, "parent", {
        value: parentNode,
        enumerable: false,
        configurable: true,
      });
      Object.defineProperty(node, "window", {
        value: currentWindow,
        enumerable: false,
        configurable: true,
      });

      if (parentNode !== null) {
        parentNode.children.push(node);
      } else {
        tree.roots.push(node);
        if (currentWindow !== null) {
          currentWindow.roots.push(node);
        }
      }
      stack.push(node);
    }

    return tree;
  }

  return parseCompactTree;
})();
`;

const compiledParseCompactTree = vm.runInThisContext(
  `(function(){\n"use strict";\n${TREE_PARSER_JS_SOURCE}\nreturn parseCompactTree;\n})()`,
  { filename: "tree-parser-runtime.js" },
) as (
  input: string | { tree: string; page?: string | null; app?: string | null },
  opts?: ParseCompactTreeOptions,
) => ParsedUiTree;

/** Parses a compact UI tree string (or `{ tree }` result) into a hierarchical `ParsedUiTree`. */
export function parseCompactTree(
  input: string | { tree: string; page?: string | null; app?: string | null },
  opts?: ParseCompactTreeOptions,
): ParsedUiTree {
  return compiledParseCompactTree(input, opts);
}
