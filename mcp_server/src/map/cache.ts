import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeOsFamily, type OsFamily } from "../device/types.js";
import { parseFrontmatter } from "./frontmatter.js";
import { FsAuditContext, ProjectGraph, inferProjectPlatformFromName } from "./graph.js";
import { IMAGE_EXTS, ParsedDoc, parseMarkdownDoc } from "./parser.js";

interface CachedFile {
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  ino: bigint;
  doc: ParsedDoc;
}

export interface MapProjectSummary {
  project: string;
  project_dir: string;
  app_id?: string;
}

export type MapOverviewLoad =
  | { kind: "graph"; graph: ProjectGraph }
  | { kind: "uninitialized"; workspaceRoot: string }
  | { kind: "multiple"; workspaceRoot: string; projects: MapProjectSummary[] };

export function decodeFileUri(uri: string): string | null {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "file:") return null;
    if (parsed.hostname !== "" && parsed.hostname.toLowerCase() !== "localhost") {
      return null;
    }
    const decoded = fileURLToPath(parsed);
    return statSync(decoded).isDirectory() ? decoded : null;
  } catch {
    return null;
  }
}

export function resolveWorkspaceRoot(
  explicit?: string | null,
  active?: string | null,
  clientRoot?: string | null,
): string {
  const raw = explicit || active || clientRoot;
  if (!raw) {
    throw new Error(
      "workspaceRoot is required when no active TEA session exists and the client provides no single workspace root. Pass workspaceRoot (the absolute path of your current working directory) or call preflight first.",
    );
  }
  try {
    if (!statSync(raw).isDirectory()) {
      throw new Error(`workspaceRoot does not exist or is not a directory: ${raw}`);
    }
    return realpathSync(raw);
  } catch (err) {
    if (err instanceof Error && err.message.includes("workspaceRoot does not exist")) {
      throw err;
    }
    throw new Error(`workspaceRoot does not exist or is not a directory: ${raw}`);
  }
}

export function listProjectCandidates(projectsDir: string): string[] {
  const candidates: string[] = [];
  for (const name of readdirSync(projectsDir)) {
    if (name.startsWith(".")) continue;
    const p = path.join(projectsDir, name);
    try {
      const lst = lstatSync(p);
      if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
      candidates.push(p);
    } catch {
      continue;
    }
  }
  return candidates.sort();
}

function readIndexAppId(projectDir: string): string | null {
  try {
    const raw = readFileSync(path.join(projectDir, "index.md"), "utf8");
    const text = raw.startsWith("\ufeff") ? raw.slice(1) : raw;
    const { frontmatter } = parseFrontmatter(text.split("\n"), "index.md");
    return frontmatter.appId;
  } catch {
    return null;
  }
}

function inferProjectPlatform(projectDir: string): OsFamily | null {
  return inferProjectPlatformFromName(path.basename(projectDir), true);
}

function narrowByPlatform(
  matches: readonly string[],
  activePlatform?: string | null,
): string[] {
  const plat = normalizeOsFamily(activePlatform);
  if (!plat || matches.length === 0) return [...matches];
  const compatible = matches.filter((dir) => {
    const projPlat = inferProjectPlatform(dir);
    return projPlat === null || projPlat === plat;
  });
  if (compatible.length <= 1) return compatible;
  const exact = compatible.filter((dir) => inferProjectPlatform(dir) === plat);
  return exact.length > 0 ? exact : compatible;
}

function verifyInsideWorkspace(workspaceRoot: string, projectDir: string): string {
  const canonical = realpathSync(projectDir);
  if (
    canonical !== workspaceRoot &&
    !canonical.startsWith(`${workspaceRoot}${path.sep}`)
  ) {
    throw new Error(
      `project path escapes workspaceRoot: ${canonical} is outside ${workspaceRoot}.`,
    );
  }
  return canonical;
}

function matchProjectByCurrentPage(
  candidates: readonly string[],
  currentPageId?: string | null,
  activePlatform?: string | null,
): string | null {
  if (!currentPageId) return null;
  const appPrefix = currentPageId.split("/")[0] ?? currentPageId;
  const byApp: string[] = [];
  for (const dir of candidates) {
    const appId = readIndexAppId(dir);
    if (appId && (appId === appPrefix || currentPageId.startsWith(appId))) {
      byApp.push(dir);
    }
  }
  const narrowed = narrowByPlatform(byApp, activePlatform);
  return narrowed.length === 1 ? narrowed[0]! : null;
}

function summarizeProjects(
  workspaceRoot: string,
  candidates: readonly string[],
): MapProjectSummary[] {
  return candidates.map((dir) => {
    const canonical = verifyInsideWorkspace(workspaceRoot, dir);
    const name = path.basename(canonical).normalize("NFC");
    const appId = readIndexAppId(canonical);
    return {
      project: name,
      project_dir: `projects/${name}`,
      ...(appId ? { app_id: appId } : {}),
    };
  });
}

function resolveProjectDir(
  workspaceRoot: string,
  projectArg?: string | null,
  currentPageId?: string | null,
  activePlatform?: string | null,
): string {
  const projectsDir = path.join(workspaceRoot, "projects");
  if (!existsSync(projectsDir) || !statSync(projectsDir).isDirectory()) {
    throw new Error(`projects/ directory does not exist under workspace ${workspaceRoot}.`);
  }

  const candidates = listProjectCandidates(projectsDir);
  const trimmedProj = projectArg?.trim().normalize("NFC") || null;

  if (trimmedProj) {
    for (const dir of candidates) {
      if (path.basename(dir).normalize("NFC") === trimmedProj) {
        return verifyInsideWorkspace(workspaceRoot, dir);
      }
    }
    const appMatches: string[] = [];
    for (const dir of candidates) {
      if (readIndexAppId(dir)?.normalize("NFC") === trimmedProj) {
        appMatches.push(dir);
      }
    }
    const narrowed = narrowByPlatform(appMatches, activePlatform);
    if (narrowed.length === 1) {
      return verifyInsideWorkspace(workspaceRoot, narrowed[0]!);
    }
    if (narrowed.length > 1) {
      const matchedNames = narrowed
        .map((d) => path.basename(d).normalize("NFC"))
        .join(", ");
      throw new Error(
        `app_id \`${trimmedProj}\` matched multiple projects (${matchedNames}); pass the full project directory name to disambiguate.`,
      );
    }
    const available = candidates.map((d) => path.basename(d).normalize("NFC")).join(", ");
    throw new Error(
      `project \`${trimmedProj}\` not found; available projects under ${workspaceRoot}/projects/: ${available}`,
    );
  }

  const matched = matchProjectByCurrentPage(candidates, currentPageId, activePlatform);
  if (matched) {
    return verifyInsideWorkspace(workspaceRoot, matched);
  }

  if (candidates.length === 1) {
    return verifyInsideWorkspace(workspaceRoot, candidates[0]!);
  }
  if (candidates.length === 0) {
    throw new Error(`no project directories found under ${workspaceRoot}/projects/.`);
  }
  const available = candidates.map((d) => path.basename(d).normalize("NFC")).join(", ");
  throw new Error(`pass the project parameter to disambiguate; available projects: ${available}`);
}

const ALLOWED_PROJECT_TOP_FILES = new Set(["index.md"]);
const ALLOWED_PROJECT_TOP_DIRS = new Set(["pages", "features", "domain", "screenshots", "notes"]);
const MAX_UNEXPECTED_WARNINGS = 8;

function appendCappedWarnings(
  target: string[],
  items: readonly string[],
  overflowPrefix: string,
  overflowLabel: string,
): void {
  for (const item of items.slice(0, MAX_UNEXPECTED_WARNINGS)) {
    target.push(item);
  }
  const extra = items.length - MAX_UNEXPECTED_WARNINGS;
  if (extra > 0) {
    target.push(
      `${overflowPrefix} ... (+${extra} more ${overflowLabel}; inspect and archive in the proper location or remove)`,
    );
  }
}

export function scanProjectTree(projectDir: string): {
  mdFiles: string[];
  fsCtx: FsAuditContext;
} {
  const mdFiles: string[] = [];
  const existingImages = new Set<string>();
  const structureErrors: string[] = [];
  const structureWarnings: string[] = [];
  const projUnexpected: string[] = [];
  const nonMdUnexpected: string[] = [];
  const shotsUnexpected: string[] = [];

  const stack: string[] = [projectDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    const childDirs: string[] = [];
    const childMds: string[] = [];
    let hasNonHiddenFiles = false;
    const isRoot = dir === projectDir;
    const dirRelStr = isRoot
      ? ""
      : path
          .relative(projectDir, dir)
          .split(path.sep)
          .join("/")
          .normalize("NFC");
    const topDir = isRoot ? "" : (dirRelStr.split("/")[0] ?? "");

    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith(".")) continue;
      const p = path.join(dir, name);
      let lst;
      try {
        lst = lstatSync(p);
      } catch {
        continue;
      }
      const normName = name.normalize("NFC");
      if (isRoot && normName === "notes") {
        structureErrors.push(
          "notes/ deprecated notes/ directory; migrate domain terms to domain/glossary.md, cross-page rules/guardrails to domain/rules.md, single-page interaction contracts to `## Interaction Constraints` in pages/ or features/ (or app-wide UI contracts to `## Global Interaction Constraints` in index.md), then delete notes/",
        );
      }
      if (lst.isSymbolicLink()) continue;

      const rel = path
        .relative(projectDir, p)
        .split(path.sep)
        .join("/")
        .normalize("NFC");

      if (lst.isDirectory()) {
        if (isRoot) {
          if (ALLOWED_PROJECT_TOP_DIRS.has(normName)) {
            childDirs.push(p);
          } else {
            projUnexpected.push(
              `${normName}/ unexpected directory in project archive (suspected misplaced artifact; inspect and archive in the proper location or remove)`,
            );
          }
          continue;
        }
        if (topDir === "screenshots") {
          shotsUnexpected.push(
            `${rel}/ unexpected subdirectory in screenshots/ (suspected misplaced directory; inspect and move screenshots to screenshots/ or remove)`,
          );
        }
        childDirs.push(p);
      } else if (lst.isFile()) {
        hasNonHiddenFiles = true;
        const lower = name.toLowerCase();
        if (isRoot) {
          if (ALLOWED_PROJECT_TOP_FILES.has(normName)) {
            childMds.push(p);
            mdFiles.push(p);
          } else {
            projUnexpected.push(
              `${normName} unexpected file in project archive (suspected misplaced artifact; inspect and archive in the proper location or remove)`,
            );
          }
          continue;
        }
        if (topDir === "screenshots") {
          if (IMAGE_EXTS.some((ext) => lower.endsWith(ext))) {
            existingImages.add(rel);
          } else {
            shotsUnexpected.push(
              `${rel} unexpected non-image file in screenshots/ (suspected misplaced artifact; inspect and archive in the proper location or remove)`,
            );
          }
          continue;
        }
        if (lower.endsWith(".md")) {
          childMds.push(p);
          mdFiles.push(p);
        } else if (topDir === "pages" || topDir === "features" || topDir === "domain") {
          nonMdUnexpected.push(
            `${rel} unexpected non-markdown file in ${topDir}/ (suspected misplaced artifact; inspect and archive in the proper location or remove)`,
          );
        }
      }
    }

    if (!isRoot) {
      if (dirRelStr.startsWith("pages/")) {
        const dirName = path.basename(dir);
        const siblingMdRel = `${dirRelStr}.md`;
        const hasSiblingMd = existsSync(path.join(path.dirname(dir), `${dirName}.md`)) &&
          statSync(path.join(path.dirname(dir), `${dirName}.md`)).isFile();
        const hasContent =
          childMds.length > 0 || childDirs.length > 0 || hasNonHiddenFiles;
        const isSubpages = dirName === "subPages";

        if (!hasSiblingMd) {
          if (hasContent) {
            if (isSubpages) {
              structureErrors.push(
                `${dirRelStr}/ is missing sibling parent file ${siblingMdRel} (legacy subPages/ is deprecated; move child pages into the parent directory and remove subPages/)`,
              );
            } else {
              structureErrors.push(
                `${dirRelStr}/ non-empty subdirectory is missing sibling parent file ${siblingMdRel}`,
              );
            }
          } else if (isSubpages) {
            structureWarnings.push(
              `${dirRelStr}/ is an empty directory (legacy subPages/ is deprecated; remove it)`,
            );
          } else {
            structureWarnings.push(
              `${dirRelStr}/ is an empty subdirectory (and missing sibling parent file ${siblingMdRel}); remove it or add the parent page`,
            );
          }
        } else if (!hasContent) {
          structureWarnings.push(
            `${dirRelStr}/ is an empty subdirectory; remove it if no child pages exist`,
          );
        }
      } else if (dirRelStr === "features") {
        for (const sub of childDirs) {
          const subName = path.basename(sub).normalize("NFC");
          structureErrors.push(
            `features/${subName}/ nested subdirectories are not allowed under features/ (features/ must be flat)`,
          );
        }
      } else if (dirRelStr === "domain") {
        for (const sub of childDirs) {
          const subName = path.basename(sub).normalize("NFC");
          structureErrors.push(
            `domain/${subName}/ nested subdirectories are not allowed under domain/ (domain/ must be flat)`,
          );
        }
      }
    }

    stack.push(...childDirs);
  }

  appendCappedWarnings(
    structureWarnings,
    projUnexpected,
    path.basename(projectDir).normalize("NFC"),
    "unexpected top-level entries in project archive",
  );
  appendCappedWarnings(
    structureWarnings,
    nonMdUnexpected,
    path.basename(projectDir).normalize("NFC"),
    "unexpected non-markdown files",
  );
  appendCappedWarnings(
    structureWarnings,
    shotsUnexpected,
    "screenshots/",
    "unexpected entries in screenshots/",
  );

  mdFiles.sort();
  return {
    mdFiles,
    fsCtx: {
      structureErrors,
      structureWarnings,
      existingImages,
    },
  };
}

export class MapCache {
  private files = new Map<string, CachedFile>();

  loadOverview(
    workspaceRootArg?: string | null,
    projectArg?: string | null,
    activeWorkspace?: string | null,
    clientRoot?: string | null,
    currentPageId?: string | null,
    activePlatform?: string | null,
  ): MapOverviewLoad {
    const workspaceRoot = resolveWorkspaceRoot(
      workspaceRootArg,
      activeWorkspace,
      clientRoot,
    );
    if (!projectArg?.trim()) {
      const projectsDir = path.join(workspaceRoot, "projects");
      if (!existsSync(projectsDir) || !statSync(projectsDir).isDirectory()) {
        return { kind: "uninitialized", workspaceRoot };
      }
      const candidates = listProjectCandidates(projectsDir);
      if (candidates.length === 0) {
        return { kind: "uninitialized", workspaceRoot };
      }
      if (candidates.length === 1) {
        return {
          kind: "graph",
          graph: this.loadProjectDir(verifyInsideWorkspace(workspaceRoot, candidates[0]!)),
        };
      }
      const matched = matchProjectByCurrentPage(candidates, currentPageId, activePlatform);
      if (!matched) {
        return {
          kind: "multiple",
          workspaceRoot,
          projects: summarizeProjects(workspaceRoot, candidates),
        };
      }
      return {
        kind: "graph",
        graph: this.loadProjectDir(verifyInsideWorkspace(workspaceRoot, matched)),
      };
    }
    const projectDir = resolveProjectDir(workspaceRoot, projectArg, currentPageId, activePlatform);
    return { kind: "graph", graph: this.loadProjectDir(projectDir) };
  }

  loadProject(
    workspaceRootArg?: string | null,
    projectArg?: string | null,
    activeWorkspace?: string | null,
    clientRoot?: string | null,
    currentPageId?: string | null,
    activePlatform?: string | null,
  ): ProjectGraph {
    const workspaceRoot = resolveWorkspaceRoot(
      workspaceRootArg,
      activeWorkspace,
      clientRoot,
    );
    const projectDir = resolveProjectDir(
      workspaceRoot,
      projectArg,
      currentPageId,
      activePlatform,
    );
    return this.loadProjectDir(projectDir);
  }

  loadProjectDir(rawProjectDir: string): ProjectGraph {
    const projectDir = realpathSync(rawProjectDir);
    const fallbackName = (path.basename(projectDir) || "project").normalize("NFC");
    const { mdFiles, fsCtx } = scanProjectTree(projectDir);
    const activeSet = new Set(mdFiles);

    for (const key of this.files.keys()) {
      if (
        (key === projectDir || key.startsWith(`${projectDir}${path.sep}`)) &&
        !activeSet.has(key)
      ) {
        this.files.delete(key);
      }
    }

    const docs: ParsedDoc[] = [];
    for (const absPath of mdFiles) {
      const st = statSync(absPath, { bigint: true });
      const cached = this.files.get(absPath);
      if (
        cached &&
        cached.mtimeNs === st.mtimeNs &&
        cached.ctimeNs === st.ctimeNs &&
        cached.size === st.size &&
        cached.ino === st.ino
      ) {
        docs.push(cached.doc);
        continue;
      }
      const relPath = path
        .relative(projectDir, absPath)
        .split(path.sep)
        .join("/")
        .normalize("NFC");
      const content = readFileSync(absPath, "utf8");
      const doc = parseMarkdownDoc(relPath, content);
      this.files.set(absPath, {
        mtimeNs: st.mtimeNs,
        ctimeNs: st.ctimeNs,
        size: st.size,
        ino: st.ino,
        doc,
      });
      docs.push(doc);
    }

    return ProjectGraph.build(fallbackName, docs, fsCtx);
  }
}
