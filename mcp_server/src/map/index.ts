import type { TargetPlatform } from "../device/types.js";
import { MapCache } from "./cache.js";
import { MapInspectOptions, MapOverviewOptions, MapRouteOptions } from "./params.js";

export { MapCache } from "./cache.js";
export * from "./params.js";
export * from "./frontmatter.js";
export * from "./parser.js";
export * from "./graph.js";

export interface MapRuntimeContext {
  activeWorkspace?: string | null;
  clientRoot?: string | null;
  activePlatform?: TargetPlatform | null;
  currentForeground?: string | null;
}

export function handleMapOverview(
  cache: MapCache,
  p: MapOverviewOptions,
  ctx: MapRuntimeContext,
): Record<string, unknown> {
  const loaded = cache.loadOverview(
    p.workspaceRoot,
    p.project,
    ctx.activeWorkspace,
    ctx.clientRoot,
    ctx.currentForeground,
    ctx.activePlatform,
  );
  if (loaded.kind === "uninitialized") {
    const report = `App Map is not initialized under ${loaded.workspaceRoot}/projects/.\nCreate projects/<project>-<platform>/index.md and pages/*.md following the App Map guide before running tea.map.overview().`;
    return {
      initialized: false,
      workspace_root: loaded.workspaceRoot,
      report,
    };
  }
  if (loaded.kind === "multiple") {
    const projectLines = loaded.projects.map((item) =>
      item.app_id
        ? `- ${item.project} (${item.app_id}) [${item.project_dir}]`
        : `- ${item.project} [${item.project_dir}]`,
    );
    const report = [
      `Multiple App Map projects found under ${loaded.workspaceRoot}/projects/ (${loaded.projects.length}):`,
      ...projectLines,
      'Pass { project: "<name-or-app-id>" } to tea.map.overview() / tea.map.inspect() / tea.map.route() to select one.',
    ].join("\n");
    return {
      initialized: true,
      multiple: true,
      workspace_root: loaded.workspaceRoot,
      projects: loaded.projects,
      report,
    };
  }
  const report = loaded.graph.renderOverview(
    p.root ?? null,
    p.maxDepth ?? 3,
    p.includeAudit ?? false,
  );
  const pageCount = loaded.graph.nodes.filter((n) => n.group === "page").length;
  const featureCount = loaded.graph.nodes.filter((n) => n.group === "feature").length;
  const domainCount = loaded.graph.nodes.filter(
    (n) => n.group === "domain" && n.id.startsWith("domain/"),
  ).length;
  const audit = p.includeAudit ? loaded.graph.auditCounts() : null;
  return {
    initialized: true,
    project: loaded.graph.projectName,
    project_dir: `projects/${loaded.graph.projectDirName}`,
    ...(loaded.graph.appId ? { app_id: loaded.graph.appId } : {}),
    page_count: pageCount,
    feature_count: featureCount,
    domain_count: domainCount,
    ...(audit ? { audit_errors: audit.errors, audit_warnings: audit.warnings } : {}),
    report,
  };
}

export function handleMapInspect(
  cache: MapCache,
  p: MapInspectOptions,
  ctx: MapRuntimeContext,
): Record<string, unknown> {
  const graph = cache.loadProject(
    p.workspaceRoot,
    p.project,
    ctx.activeWorkspace,
    ctx.clientRoot,
    ctx.currentForeground,
    ctx.activePlatform,
  );
  const report = graph.renderInspect(
    p.node ?? null,
    p.query ?? null,
    p.route ?? null,
    p.depth ?? 1,
    p.direction ?? "both",
    p.edgeTypes ?? null,
    p.limit ?? 10,
    p.kind ?? null,
  );
  return {
    project: graph.projectName,
    ...(graph.appId ? { app_id: graph.appId } : {}),
    report,
  };
}

export function handleMapRoute(
  cache: MapCache,
  p: MapRouteOptions,
  ctx: MapRuntimeContext,
): Record<string, unknown> {
  const graph = cache.loadProject(
    p.workspaceRoot,
    p.project,
    ctx.activeWorkspace,
    ctx.clientRoot,
    ctx.currentForeground,
    ctx.activePlatform,
  );
  const res = graph.routeResult(
    p.from,
    p.to,
    p.maxHops ?? 6,
    p.alternatives ?? 1,
    p.exclude ?? [],
  );
  return {
    project: graph.projectName,
    ...res,
  };
}
