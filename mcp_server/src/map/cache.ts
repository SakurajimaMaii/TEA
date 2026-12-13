import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { normalizeOsFamily, type OsFamily } from "../device/types.js";
import { parseFrontmatter } from "./frontmatter.js";
import { FsAuditContext, ProjectGraph } from "./graph.js";
import { ParsedDoc, parseMarkdownDoc } from "./parser.js";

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
  if (!uri.startsWith("file://")) return null;
  const rest = uri.slice("file://".length);
  let rawPath: string;
  if (rest.startsWith("localhost/")) {
    rawPath = `/${rest.slice("localhost/".length)}`;
  } else if (rest.startsWith("/")) {
    rawPath = rest;
  } else {
    return null;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  try {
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
      throw new Error(`workspaceRoot 不存在或不是目录：${raw}`);
    }
    return realpathSync(raw);
  } catch (err) {
    if (err instanceof Error && err.message.includes("workspaceRoot 不存在")) {
      throw err;
    }
    throw new Error(`workspaceRoot 不存在或不是目录：${raw}`);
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
  const base = path.basename(projectDir).normalize("NFC").toLowerCase();
  if (base.endsWith("-ios") && base.slice(0, -"-ios".length).trim().length > 0) return "ios";
  if (base.endsWith("-android") && base.slice(0, -"-android".length).trim().length > 0) {
    return "android";
  }
  return null;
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
      `项目路径越界：${canonical} 不在工作区 ${workspaceRoot} 内。`,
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
    throw new Error(`工作区 ${workspaceRoot} 下不存在 projects/ 目录。`);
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
        `app_id \`${trimmedProj}\` 匹配到多个项目（${matchedNames}），请传入完整项目目录名以消歧。`,
      );
    }
    const available = candidates.map((d) => path.basename(d).normalize("NFC")).join(", ");
    throw new Error(
      `找不到项目 \`${trimmedProj}\`；${workspaceRoot}/projects/ 下可用项目：${available}`,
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
    throw new Error(`${workspaceRoot}/projects/ 下暂无任何项目目录。`);
  }
  const available = candidates.map((d) => path.basename(d).normalize("NFC")).join(", ");
  throw new Error(`请传入 project 参数以消歧；当前可用项目：${available}`);
}

const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".webp", ".gif"];

export function scanProjectTree(projectDir: string): {
  mdFiles: string[];
  fsCtx: FsAuditContext;
} {
  const mdFiles: string[] = [];
  const existingImages = new Set<string>();
  const structureErrors: string[] = [];
  const structureWarnings: string[] = [];

  const stack: string[] = [projectDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    const childDirs: string[] = [];
    const childMds: string[] = [];
    let hasNonHiddenFiles = false;

    for (const name of readdirSync(dir)) {
      if (name.startsWith(".")) continue;
      const p = path.join(dir, name);
      let lst;
      try {
        lst = lstatSync(p);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;

      if (lst.isDirectory()) {
        childDirs.push(p);
      } else if (lst.isFile()) {
        hasNonHiddenFiles = true;
        const lower = name.toLowerCase();
        if (lower.endsWith(".md")) {
          childMds.push(p);
          mdFiles.push(p);
        } else if (IMAGE_EXTS.some((ext) => lower.endsWith(ext))) {
          const rel = path
            .relative(projectDir, p)
            .split(path.sep)
            .join("/")
            .normalize("NFC");
          if (rel.startsWith("screenshots/")) {
            existingImages.add(rel);
          }
        }
      }
    }

    if (dir !== projectDir) {
      const relStr = path
        .relative(projectDir, dir)
        .split(path.sep)
        .join("/")
        .normalize("NFC");
      if (relStr.startsWith("pages/")) {
        const dirName = path.basename(dir);
        const siblingMdRel = `${relStr}.md`;
        const hasSiblingMd = existsSync(path.join(path.dirname(dir), `${dirName}.md`)) &&
          statSync(path.join(path.dirname(dir), `${dirName}.md`)).isFile();
        const hasContent =
          childMds.length > 0 || childDirs.length > 0 || hasNonHiddenFiles;
        const isSubpages = dirName === "subPages";

        if (!hasSiblingMd) {
          if (hasContent) {
            if (isSubpages) {
              structureErrors.push(
                `${relStr}/ 缺少同级父页面 ${siblingMdRel}（旧版 subPages/ 目录已废弃，请将子页直接迁入上级同名目录并移除 subPages/）`,
              );
            } else {
              structureErrors.push(
                `${relStr}/ 非空子目录缺少同级父页面 ${siblingMdRel}`,
              );
            }
          } else if (isSubpages) {
            structureWarnings.push(
              `${relStr}/ 是空目录（旧版 subPages/ 目录已废弃，建议删除）`,
            );
          } else {
            structureWarnings.push(
              `${relStr}/ 是空子目录（且缺少同级父页面 ${siblingMdRel}），建议删除或补充父页面`,
            );
          }
        } else if (!hasContent) {
          structureWarnings.push(
            `${relStr}/ 是空子目录，如暂无子页面建议删除`,
          );
        }
      } else if (relStr === "features") {
        for (const sub of childDirs) {
          const subName = path.basename(sub).normalize("NFC");
          structureErrors.push(
            `features/${subName}/ 不允许在 features/ 下创建子目录（features/ 仅支持单层平铺）`,
          );
        }
      }
    }

    stack.push(...childDirs);
  }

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
      if (
        candidates.length > 1 &&
        !matchProjectByCurrentPage(candidates, currentPageId, activePlatform)
      ) {
        return {
          kind: "multiple",
          workspaceRoot,
          projects: summarizeProjects(workspaceRoot, candidates),
        };
      }
    }
    return {
      kind: "graph",
      graph: this.loadProject(
        workspaceRoot,
        projectArg,
        activeWorkspace,
        clientRoot,
        currentPageId,
        activePlatform,
      ),
    };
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
