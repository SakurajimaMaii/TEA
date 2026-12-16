import path from "node:path";
import { truncateChars } from "../text.js";
import { MapFrontmatter, parseFrontmatter } from "./frontmatter.js";

export interface ParsedLink {
  lineNo: number;
  isEmbed: boolean;
  rawTarget: string;
  filePart: string;
  anchorPart: string | null;
  display: string | null;
  inJumpsSection: boolean;
  triggerText: string | null;
}

export interface ParsedDoc {
  relPath: string;
  id: string;
  frontmatter: MapFrontmatter;
  title: string;
  summary: string | null;
  headings: Set<string>;
  h2Headings: Set<string>;
  links: ParsedLink[];
  imageEmbedCount: number;
  uiHasBareDiv: boolean;
  fencedHtmlLines: number[];
  blankLinesInDiv: number[];
  wikilinksInDiv: number[];
  unclosedDivLine: number | null;
  emptyWikilinkLines: number[];
}

export const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".webp", ".gif"] as const;

export function isImageTarget(filePart: string): boolean {
  const lower = filePart.toLowerCase();
  return IMAGE_EXTS.some((ext) => lower.endsWith(ext));
}

function matchFenceOpen(line: string): [string, number, string] | null {
  const trimmed = line.replace(/^[ \t]+/, "");
  const first = trimmed[0];
  if (first !== "`" && first !== "~") return null;
  let count = 0;
  while (count < trimmed.length && trimmed[count] === first) count += 1;
  if (count < 3) return null;
  const rest = trimmed.slice(count);
  if (first === "`" && rest.includes("`")) return null;
  const info = rest.trim().toLowerCase();
  return [first, count, info];
}

function parseHeading(line: string): [number, string] | null {
  let level = 0;
  while (level < line.length && line[level] === "#") level += 1;
  if (level < 1 || level > 6) return null;
  const rest = line.slice(level);
  if (!rest.startsWith(" ") && !rest.startsWith("\t")) return null;
  const text = rest.trim();
  return text ? [level, text] : null;
}

function countDivOpens(line: string): number {
  const lower = line.toLowerCase();
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = lower.indexOf("<div", pos);
    if (idx < 0) break;
    const after = idx + 4;
    if (
      after === lower.length ||
      /\s/.test(lower[after]!) ||
      lower[after] === ">"
    ) {
      count += 1;
    }
    pos = after;
  }
  return count;
}

function countDivCloses(line: string): number {
  const lower = line.toLowerCase();
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = lower.indexOf("</div", pos);
    if (idx < 0) break;
    const after = lower.slice(idx + 5).replace(/^\s+/, "");
    if (after.startsWith(">")) {
      count += 1;
    }
    pos = idx + 5;
  }
  return count;
}

function stripInlineCode(line: string): string {
  if (!line.includes("`")) return line;
  const n = line.length;
  let out = "";
  let i = 0;
  let plainStart = 0;
  while (i < n) {
    if (line[i] === "`") {
      let j = i;
      while (j < n && line[j] === "`") j += 1;
      const ticks = j - i;
      const marker = line.slice(i, j);
      let k = j;
      let closePos = -1;
      while (true) {
        const pos = line.indexOf(marker, k);
        if (pos < 0) break;
        let endPos = pos + ticks;
        if (
          (pos === j || line[pos - 1] !== "`") &&
          (endPos === n || line[endPos] !== "`")
        ) {
          closePos = pos;
          break;
        }
        while (endPos < n && line[endPos] === "`") endPos += 1;
        k = endPos;
      }
      if (closePos >= 0) {
        if (i > plainStart) out += line.slice(plainStart, i);
        i = closePos + ticks;
        plainStart = i;
        continue;
      }
      i = j;
    } else {
      i += 1;
    }
  }
  if (plainStart < n) out += line.slice(plainStart);
  return out;
}

interface ScannedLink {
  isEmbed: boolean;
  rawMatch: string;
  rawTarget: string;
  filePart: string;
  anchorPart: string | null;
  display: string | null;
}

function scanWikilinks(text: string): ScannedLink[] {
  const out: ScannedLink[] = [];
  let pos = 0;
  while (true) {
    const open = text.indexOf("[[", pos);
    if (open < 0) break;
    const isEmbed = open > 0 && text[open - 1] === "!";
    const matchStart = isEmbed ? open - 1 : open;
    const innerStart = open + 2;
    const close = text.indexOf("]]", innerStart);
    if (close < 0) break;

    const inner = text.slice(innerStart, close);
    if (inner.includes("[") || inner.includes("\n")) {
      pos = open + 2;
      continue;
    }
    const replaced = inner.replace(/\\\|/g, "|");
    const pipeIdx = replaced.indexOf("|");
    let targetSide: string;
    let displaySide: string | null;
    if (pipeIdx >= 0) {
      targetSide = replaced.slice(0, pipeIdx).trim();
      const d = replaced.slice(pipeIdx + 1).trim();
      displaySide = d.length > 0 ? d : null;
    } else {
      targetSide = replaced.trim();
      displaySide = null;
    }

    const hashIdx = targetSide.indexOf("#");
    const [filePart, anchorPart]: [string, string | null] =
      hashIdx >= 0
        ? [targetSide.slice(0, hashIdx).trim(), targetSide.slice(hashIdx + 1).trim()]
        : [targetSide, null];

    out.push({
      isEmbed,
      rawMatch: text.slice(matchStart, close + 2),
      rawTarget: targetSide,
      filePart,
      anchorPart,
      display: displaySide,
    });
    pos = close + 2;
  }
  return out;
}

function cleanJumpTrigger(line: string, rawMatch: string): string | null {
  let s = line.trim();
  for (const prefix of ["- ", "* ", "+ "]) {
    if (s.startsWith(prefix)) {
      s = s.slice(prefix.length).trim();
      break;
    }
  }
  let cleaned: string;
  if (s.startsWith(rawMatch)) {
    cleaned = s
      .slice(rawMatch.length)
      .trim()
      .replace(/^[:：\-—]+/, "")
      .trim();
  } else {
    cleaned = s
      .replace(rawMatch, "")
      .replace(/  /g, " ")
      .trim()
      .replace(/[。，,]+$/, "")
      .trim();
  }
  return cleaned.length > 0 ? cleaned : null;
}

export function parseMarkdownDoc(relPath: string, content: string): ParsedDoc {
  const text = content.startsWith("\ufeff") ? content.slice(1) : content;
  const lines = text.split("\n");
  const { frontmatter, bodyStart } = parseFrontmatter(lines, relPath);

  const id = relPath.endsWith(".md") ? relPath.slice(0, -3) : relPath;
  const fallbackTitle = path.posix.basename(id) || id;

  const headings = new Set<string>();
  const h2Headings = new Set<string>();
  let title: string | null = null;
  const links: ParsedLink[] = [];
  let imageEmbedCount = 0;
  let uiHasBareDiv = false;
  const fencedHtmlLines: number[] = [];
  const blankLinesInDiv: number[] = [];
  const wikilinksInDiv: number[] = [];
  const emptyWikilinkLines: number[] = [];

  const summaryBuf: string[] = [];
  let summaryDone = false;
  let seenFirstH2 = false;

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceInfo = "";
  let fenceReported = false;

  let currentH2 = "";
  let divDepth = 0;
  let divOpenLine: number | null = null;

  for (let idx = bodyStart; idx < lines.length; idx += 1) {
    const lineno = idx + 1;
    const line = lines[idx]!.replace(/\r$/, "");

    if (!inFence) {
      const openFence = matchFenceOpen(line);
      if (openFence) {
        inFence = true;
        [fenceChar, fenceLen, fenceInfo] = openFence;
        fenceReported = false;
        const firstTok = fenceInfo.split(/\s+/)[0] ?? "";
        if (
          firstTok === "html" ||
          firstTok === "htm" ||
          firstTok === "xml" ||
          line.toLowerCase().includes("<div")
        ) {
          fencedHtmlLines.push(lineno);
          fenceReported = true;
        }
        continue;
      }
    } else {
      const stripped = line.trim();
      if (
        stripped.length >= fenceLen &&
        Array.from(stripped).every((c) => c === fenceChar)
      ) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
        fenceInfo = "";
        fenceReported = false;
        continue;
      }
      if (!fenceReported && line.toLowerCase().includes("<div")) {
        fencedHtmlLines.push(lineno);
        fenceReported = true;
      }
      continue;
    }

    if (divDepth === 0) {
      const heading = parseHeading(line);
      if (heading) {
        const [level, headingText] = heading;
        headings.add(headingText);
        if (level === 1 && title === null) {
          title = headingText;
        } else if (level === 2) {
          currentH2 = headingText;
          h2Headings.add(currentH2);
          if (summaryBuf.length > 0) summaryDone = true;
          seenFirstH2 = true;
        } else if (summaryBuf.length > 0) {
          summaryDone = true;
        }
        continue;
      }
    }

    const opens = countDivOpens(line);
    const closes = countDivCloses(line);
    if (opens > 0 && divDepth === 0) {
      divOpenLine = lineno;
      if (currentH2 === "UI Layout") {
        uiHasBareDiv = true;
      }
    }
    if (divDepth > 0 && !line.trim()) {
      blankLinesInDiv.push(lineno);
    }

    const cleaned = stripInlineCode(line);
    if ((divDepth > 0 || opens > 0) && scanWikilinks(cleaned).length > 0) {
      wikilinksInDiv.push(lineno);
    }

    const prevDivDepth = divDepth;
    divDepth = Math.max(0, divDepth + opens - closes);
    if (divDepth === 0) {
      divOpenLine = null;
    }

    if (prevDivDepth === 0 && opens === 0) {
      if (!summaryDone && !seenFirstH2) {
        const trimmed = line.trim();
        if (!trimmed) {
          if (summaryBuf.length > 0) summaryDone = true;
        } else if (
          !trimmed.startsWith("![[") &&
          !trimmed.startsWith("--- ") &&
          trimmed !== "---"
        ) {
          summaryBuf.push(trimmed);
        }
      }

      const inJumpsSection = currentH2 === "Navigation";
      for (const found of scanWikilinks(cleaned)) {
        if (!found.rawTarget) {
          emptyWikilinkLines.push(lineno);
          continue;
        }
        if (found.isEmbed && isImageTarget(found.filePart)) {
          imageEmbedCount += 1;
        }
        const triggerText = inJumpsSection
          ? cleanJumpTrigger(line, found.rawMatch)
          : null;
        links.push({
          lineNo: lineno,
          isEmbed: found.isEmbed,
          rawTarget: found.rawTarget,
          filePart: found.filePart,
          anchorPart: found.anchorPart,
          display: found.display,
          inJumpsSection,
          triggerText,
        });
      }
    }
  }

  const summary =
    summaryBuf.length === 0 ? null : truncateChars(summaryBuf.join(" "), 120);

  return {
    relPath,
    id,
    frontmatter,
    title: title ?? fallbackTitle,
    summary,
    headings,
    h2Headings,
    links,
    imageEmbedCount,
    uiHasBareDiv,
    fencedHtmlLines,
    blankLinesInDiv,
    wikilinksInDiv,
    unclosedDivLine: divDepth > 0 ? divOpenLine : null,
    emptyWikilinkLines,
  };
}
