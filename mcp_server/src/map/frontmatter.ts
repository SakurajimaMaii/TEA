import { FeatureKind, RouteKind } from "./params.js";

export type YamlValue =
  | { kind: "scalar"; value: string }
  | { kind: "list"; items: string[] }
  | { kind: "null" };

export type FrontmatterRoute =
  | { kind: "omitted_or_empty" }
  | { kind: "explicit_page" }
  | { kind: "list" }
  | { kind: "kind"; route: RouteKind }
  | { kind: "invalid"; raw: string };

export type FrontmatterFeatureKind =
  | { state: "omitted_or_empty" }
  | { state: "list"; lineNo: number }
  | { state: "empty_quoted"; lineNo: number }
  | { state: "valid"; value: FeatureKind; lineNo: number }
  | { state: "invalid"; value: string; lineNo: number };

export interface MapFrontmatter {
  present: boolean;
  name: string | null;
  appId: string | null;
  deprecatedParentLine: number | null;
  route: FrontmatterRoute;
  routeLine: number | null;
  kind: FrontmatterFeatureKind;
  kindLine: number | null;
  trigger: string | null;
  triggerIsList: boolean;
  triggerIsEmptyScalar: boolean;
  triggerLine: number | null;
  dismiss: string | null;
  dismissIsList: boolean;
  dismissIsEmptyScalar: boolean;
  dismissLine: number | null;
  backAction: string | null;
  backActionLine: number | null;
  backActionIsList: boolean;
  status: string | null;
  statusIsList: boolean;
  statusIsEmptyScalar: boolean;
  statusLine: number | null;
  updatedAt: string | null;
  updatedAtIsList: boolean;
  updatedAtIsEmptyScalar: boolean;
  updatedAtLine: number | null;
  sourceRun: string | null;
  sourceRunIsList: boolean;
  sourceRunIsEmptyScalar: boolean;
  sourceRunLine: number | null;
  aliases: string[];
  tags: string[];
  unexplored: string[];
  errors: string[];
}

export function isValidIsoDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export function isValidSourceRun(s: string): boolean {
  const m = /^runs\/(\d{4}-\d{2}-\d{2})-[0-9a-f]{10}$/.exec(s);
  if (!m) return false;
  return isValidIsoDate(m[1]!);
}

function emptyFrontmatter(): MapFrontmatter {
  return {
    present: false,
    name: null,
    appId: null,
    deprecatedParentLine: null,
    route: { kind: "omitted_or_empty" },
    routeLine: null,
    kind: { state: "omitted_or_empty" },
    kindLine: null,
    trigger: null,
    triggerIsList: false,
    triggerIsEmptyScalar: false,
    triggerLine: null,
    dismiss: null,
    dismissIsList: false,
    dismissIsEmptyScalar: false,
    dismissLine: null,
    backAction: null,
    backActionLine: null,
    backActionIsList: false,
    status: null,
    statusIsList: false,
    statusIsEmptyScalar: false,
    statusLine: null,
    updatedAt: null,
    updatedAtIsList: false,
    updatedAtIsEmptyScalar: false,
    updatedAtLine: null,
    sourceRun: null,
    sourceRunIsList: false,
    sourceRunIsEmptyScalar: false,
    sourceRunLine: null,
    aliases: [],
    tags: [],
    unexplored: [],
    errors: [],
  };
}

function trimRightChars(s: string, chars: string): string {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1]!)) {
    end -= 1;
  }
  return s.slice(0, end);
}

export function stripUnquotedComment(input: string): string {
  let quote: string | null = null;
  let escaped = false;
  let atTokenStart = true;
  const n = input.length;
  let i = 0;
  while (i < n) {
    const ch = input[i]!;
    if (escaped) {
      escaped = false;
      i += 1;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      i += 1;
      continue;
    }
    if (quote === "'" && ch === "'") {
      if (i + 1 < n && input[i + 1] === "'") {
        i += 2;
        continue;
      }
      quote = null;
      atTokenStart = false;
      i += 1;
      continue;
    }
    if (quote === '"' && ch === '"') {
      quote = null;
      atTokenStart = false;
      i += 1;
      continue;
    }
    if (quote === null) {
      if ((ch === '"' || ch === "'") && atTokenStart) {
        quote = ch;
        atTokenStart = false;
        i += 1;
        continue;
      }
      if (ch === "#") {
        if (i === 0 || /\s/.test(input[i - 1]!)) {
          return input.slice(0, i).trimEnd();
        }
        atTokenStart = false;
        i += 1;
        continue;
      }
      if (/\s/.test(ch)) {
        i += 1;
        continue;
      }
      if (ch === "[" || ch === ",") {
        atTokenStart = true;
      } else if (ch === ":" && (i + 1 === n || /\s/.test(input[i + 1]!))) {
        atTokenStart = true;
      } else if (
        ch === "-" &&
        atTokenStart &&
        (i + 1 === n || /\s/.test(input[i + 1]!))
      ) {
        atTokenStart = true;
      } else {
        atTokenStart = false;
      }
    }
    i += 1;
  }
  return input.trimEnd();
}

export function unquoteScalar(raw: string): string {
  const val = raw.trim();
  if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
    return val.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (val.length >= 2 && val.startsWith("'") && val.endsWith("'")) {
    return val.slice(1, -1).replace(/''/g, "'");
  }
  return val;
}

export function parseInlineList(
  raw: string,
): { ok: true; items: string[] } | { ok: false; error: string } {
  const inner = raw.trim();
  if (!inner.startsWith("[") || !inner.endsWith("]")) {
    return { ok: false, error: "行内数组缺少闭合方括号 ]" };
  }
  const content = inner.slice(1, -1).trim();
  if (!content) return { ok: true, items: [] };

  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let escaped = false;
  let atTokenStart = true;
  const n = content.length;
  let i = 0;

  while (i < n) {
    const ch = content[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      i += 1;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      cur += ch;
      escaped = true;
      i += 1;
      continue;
    }
    if (quote === "'" && ch === "'") {
      if (i + 1 < n && content[i + 1] === "'") {
        cur += "''";
        i += 2;
        continue;
      }
      quote = null;
      cur += ch;
      i += 1;
      continue;
    }
    if (quote === '"' && ch === '"') {
      quote = null;
      cur += ch;
      i += 1;
      continue;
    }
    if (quote === null) {
      if ((ch === '"' || ch === "'") && atTokenStart) {
        quote = ch;
        atTokenStart = false;
        cur += ch;
        i += 1;
        continue;
      }
      if (ch === ",") {
        const item = unquoteScalar(cur);
        if (item) out.push(item);
        cur = "";
        atTokenStart = true;
        i += 1;
        continue;
      }
      if (!/\s/.test(ch)) {
        atTokenStart = false;
      }
      cur += ch;
      i += 1;
      continue;
    }
    cur += ch;
    i += 1;
  }

  if (quote !== null) {
    return { ok: false, error: "行内数组引号未闭合" };
  }
  const tail = unquoteScalar(cur);
  if (tail) out.push(tail);
  return { ok: true, items: out };
}

function scalarOpt(raw: Map<string, YamlValue>, key: string): string | null {
  const v = raw.get(key);
  if (v?.kind !== "scalar") return null;
  const trimmed = v.value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function stringList(raw: Map<string, YamlValue>, key: string): string[] {
  const v = raw.get(key);
  if (!v) return [];
  if (v.kind === "list") {
    return v.items.map((s) => s.trim()).filter((s) => s.length > 0);
  }
  if (v.kind === "scalar") {
    const trimmed = v.value.trim();
    return trimmed ? [trimmed] : [];
  }
  return [];
}

export function parseFrontmatter(
  lines: readonly string[],
  relPath: string,
): { frontmatter: MapFrontmatter; bodyStart: number } {
  const fm = emptyFrontmatter();
  if (lines.length === 0 || trimRightChars(lines[0]!, " \t\r") !== "---") {
    return { frontmatter: fm, bodyStart: 0 };
  }

  let endIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (trimRightChars(lines[i]!, " \t\r") === "---") {
      endIdx = i;
      break;
    }
  }

  if (endIdx < 0) {
    fm.present = true;
    fm.errors.push(`${relPath}:1 YAML 头部缺少结束行 ---`);
    return { frontmatter: fm, bodyStart: 0 };
  }

  fm.present = true;
  const raw = new Map<string, YamlValue>();
  const keyLines = new Map<string, number>();
  let currentListKey: string | null = null;

  for (let idx = 1; idx < endIdx; idx += 1) {
    const lineno = idx + 1;
    const line = lines[idx]!.replace(/\r$/, "");
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const leadingWsMatch = line.match(/^\s*/);
    const leadingWs = leadingWsMatch ? leadingWsMatch[0]! : "";
    if (leadingWs.includes("\t")) {
      fm.errors.push(`${relPath}:${lineno} YAML 头部缩进不能使用 Tab`);
      continue;
    }

    const afterIndent = line.replace(/^ +/, "");
    const indent = line.length - afterIndent.length;
    if (indent > 0 || afterIndent.startsWith("- ")) {
      if (afterIndent.startsWith("- ")) {
        if (!currentListKey) {
          fm.errors.push(`${relPath}:${lineno} 列表项 \`- ...\` 缺少所属的键`);
          continue;
        }
        const key = currentListKey;
        const itemRaw = stripUnquotedComment(afterIndent.slice(2).trim());
        const item = unquoteScalar(itemRaw);
        const existing = raw.get(key);
        if (existing?.kind === "list") {
          if (item) existing.items.push(item);
        } else if (!existing || existing.kind === "null") {
          raw.set(key, { kind: "list", items: item ? [item] : [] });
        } else {
          fm.errors.push(
            `${relPath}:${lineno} 键 \`${key}\` 既写了标量又写了列表项`,
          );
        }
      } else {
        fm.errors.push(
          `${relPath}:${lineno} 不支持的 YAML 缩进写法：${afterIndent}`,
        );
      }
      continue;
    }

    currentListKey = null;
    const colonIdx = line.indexOf(":");
    if (colonIdx < 0) {
      fm.errors.push(`${relPath}:${lineno} 无效的 YAML 键值对：${line}`);
      continue;
    }

    const key = line.slice(0, colonIdx).trim();
    const vRaw = line.slice(colonIdx + 1);
    if (!key || !/^[A-Za-z0-9_-]+$/.test(key)) {
      fm.errors.push(`${relPath}:${lineno} 无效的 YAML 键名：${key}`);
      continue;
    }

    keyLines.set(key, lineno);
    const rest = stripUnquotedComment(vRaw.trim());
    if (!rest) {
      raw.set(key, { kind: "null" });
      currentListKey = key;
    } else if (rest.startsWith("[")) {
      const parsedList = parseInlineList(rest);
      if (parsedList.ok) {
        raw.set(key, { kind: "list", items: parsedList.items });
      } else {
        fm.errors.push(`${relPath}:${lineno} ${parsedList.error}`);
      }
    } else {
      const val = unquoteScalar(rest);
      const isQuoted =
        (rest.startsWith('"') && rest.endsWith('"')) ||
        (rest.startsWith("'") && rest.endsWith("'"));
      if (!isQuoted && (val === "null" || val === "~")) {
        raw.set(key, { kind: "null" });
      } else {
        raw.set(key, { kind: "scalar", value: val });
        currentListKey = key;
      }
    }
  }

  fm.name = scalarOpt(raw, "name");
  fm.appId = scalarOpt(raw, "app_id");
  fm.deprecatedParentLine = keyLines.get("parent") ?? null;
  fm.routeLine = keyLines.get("route") ?? null;

  const routeVal = raw.get("route");
  if (!routeVal || routeVal.kind === "null") {
    fm.route = { kind: "omitted_or_empty" };
  } else if (routeVal.kind === "list") {
    fm.route = { kind: "list" };
  } else {
    const trimmed = routeVal.value.trim();
    if (trimmed === "") {
      fm.route = { kind: "omitted_or_empty" };
    } else if (trimmed === "page") {
      fm.route = { kind: "explicit_page" };
    } else if (
      trimmed === "layout" ||
      trimmed === "branch" ||
      trimmed === "modal" ||
      trimmed === "external"
    ) {
      fm.route = { kind: "kind", route: trimmed };
    } else {
      fm.route = { kind: "invalid", raw: trimmed };
    }
  }

  fm.backAction = scalarOpt(raw, "back_action");
  fm.backActionLine = keyLines.get("back_action") ?? null;
  fm.backActionIsList = raw.get("back_action")?.kind === "list";

  const kindLine = keyLines.get("kind") ?? null;
  fm.kindLine = kindLine;
  const kindVal = raw.get("kind");
  if (!kindVal || kindVal.kind === "null") {
    fm.kind = { state: "omitted_or_empty" };
  } else if (kindVal.kind === "list") {
    fm.kind = { state: "list", lineNo: kindLine ?? 1 };
  } else {
    const trimmed = kindVal.value.trim();
    if (trimmed === "") {
      fm.kind = { state: "empty_quoted", lineNo: kindLine ?? 1 };
    } else if (
      trimmed === "panel" ||
      trimmed === "section" ||
      trimmed === "overlay"
    ) {
      fm.kind = { state: "valid", value: trimmed, lineNo: kindLine ?? 1 };
    } else {
      fm.kind = { state: "invalid", value: trimmed, lineNo: kindLine ?? 1 };
    }
  }

  const triggerVal = raw.get("trigger");
  fm.trigger = scalarOpt(raw, "trigger");
  fm.triggerIsList = triggerVal?.kind === "list";
  fm.triggerIsEmptyScalar =
    triggerVal?.kind === "scalar" && triggerVal.value.trim().length === 0;
  fm.triggerLine = keyLines.get("trigger") ?? null;

  const dismissVal = raw.get("dismiss");
  fm.dismiss = scalarOpt(raw, "dismiss");
  fm.dismissIsList = dismissVal?.kind === "list";
  fm.dismissIsEmptyScalar =
    dismissVal?.kind === "scalar" && dismissVal.value.trim().length === 0;
  fm.dismissLine = keyLines.get("dismiss") ?? null;

  const statusVal = raw.get("status");
  fm.status = scalarOpt(raw, "status");
  fm.statusIsList = statusVal?.kind === "list";
  fm.statusIsEmptyScalar =
    statusVal?.kind === "scalar" && statusVal.value.trim().length === 0;
  fm.statusLine = keyLines.get("status") ?? null;

  const updatedAtVal = raw.get("updated_at");
  fm.updatedAt = scalarOpt(raw, "updated_at");
  fm.updatedAtIsList = updatedAtVal?.kind === "list";
  fm.updatedAtIsEmptyScalar =
    updatedAtVal?.kind === "scalar" && updatedAtVal.value.trim().length === 0;
  fm.updatedAtLine = keyLines.get("updated_at") ?? null;

  const sourceRunVal = raw.get("source_run");
  fm.sourceRun = scalarOpt(raw, "source_run");
  fm.sourceRunIsList = sourceRunVal?.kind === "list";
  fm.sourceRunIsEmptyScalar =
    sourceRunVal?.kind === "scalar" && sourceRunVal.value.trim().length === 0;
  fm.sourceRunLine = keyLines.get("source_run") ?? null;

  fm.aliases = stringList(raw, "aliases");
  for (const rawTag of stringList(raw, "tags")) {
    if (/\s/.test(rawTag) || rawTag.includes("#")) {
      fm.errors.push(`${relPath} tags 中的 \`${rawTag}\` 不能包含空白或 \`#\``);
      continue;
    }
    const norm = rawTag.toLowerCase();
    if (!fm.tags.includes(norm)) {
      fm.tags.push(norm);
    }
  }
  fm.unexplored = stringList(raw, "unexplored");

  return { frontmatter: fm, bodyStart: endIdx + 1 };
}
