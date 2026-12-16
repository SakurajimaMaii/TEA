import path from "node:path";
import type { OsFamily } from "../device/types.js";
import { ScalarField, isValidIsoDate, isValidSourceRun } from "./frontmatter.js";
import { FeatureKind, MapDirection, MapEdgeType, RouteKind } from "./params.js";
import { ParsedDoc, isImageTarget } from "./parser.js";

const REQUIRED_PAGE_SECTIONS = ["Reference Screenshots", "UI Layout", "Capabilities", "Navigation"] as const;
const ALLOWED_DOMAIN_IDS = new Set(["domain/glossary", "domain/rules"]);
const VALID_STATUSES = new Set(["verified", "stub", "broken"]);

export function inferProjectPlatformFromName(name: string, caseInsensitive = false): OsFamily | null {
  const n = caseInsensitive ? name.normalize("NFC").toLowerCase() : name;
  if (n.endsWith("-ios") && n.slice(0, -"-ios".length).trim().length > 0) return "ios";
  if (n.endsWith("-android") && n.slice(0, -"-android".length).trim().length > 0) return "android";
  return null;
}

export function isValidProjectDirName(name: string): boolean {
  return inferProjectPlatformFromName(name, false) !== null;
}

function validateScalarField(
  errors: string[],
  relPath: string,
  field: ScalarField,
  opts: {
    listMessage: string;
    emptyMessage?: string;
    requiredMessage?: string;
    checkValue?: (value: string, line: number) => string | null;
  },
): void {
  if (field.kind === "list") {
    errors.push(`${relPath}:${field.line ?? 1} ${opts.listMessage}`);
    return;
  }
  if (opts.requiredMessage && (field.kind !== "value" || field.value === null)) {
    const loc = field.line ? `${relPath}:${field.line}` : relPath;
    errors.push(`${loc} ${opts.requiredMessage}`);
    return;
  }
  if (opts.emptyMessage && field.kind === "empty") {
    errors.push(`${relPath}:${field.line ?? 1} ${opts.emptyMessage}`);
    return;
  }
  if (field.value !== null && opts.checkValue) {
    const err = opts.checkValue(field.value, field.line ?? 1);
    if (err) errors.push(err);
  }
}

export function projectDirNameError(name: string): string {
  const base = `project directory name must end with -android or -ios (e.g. projects/example-android); got: ${name}`;
  if (name.endsWith("-ios-simulator") || name.endsWith("-ios-device")) {
    return `${base} (archive directories use OS family -ios; ios-simulator and ios-device share projects/<project>-ios)`;
  }
  return base;
}

export type NodeGroup = "index" | "page" | "feature" | "domain";

export interface MapNode {
  id: string;
  group: NodeGroup;
  route: RouteKind;
  featureKind: FeatureKind | null;
  trigger: string | null;
  dismiss: string | null;
  status: string;
  updatedAt: string | null;
  sourceRun: string | null;
  title: string;
  parentId: string | null;
  backAction: string | null;
  aliases: string[];
  tags: string[];
  unexplored: string[];
  headings: Set<string>;
  summary: string | null;
}

export interface MapEdge {
  from: number;
  to: number;
  kind: MapEdgeType;
  label: string | null;
}

export interface AuditReport {
  errors: string[];
  warnings: string[];
  brokenLinks: string[];
  hierarchyMismatches: string[];
  orphanPages: string[];
  deadEndPages: string[];
  orphanFeatures: string[];
}

export interface StructuredRouteStep {
  from: string;
  to: string;
  kind: "nav" | "lateral" | "back";
  action?: string;
}

export interface StructuredRoutePath {
  hops: number;
  nodes: string[];
  steps: StructuredRouteStep[];
}

export interface StructuredRouteResult {
  from: string;
  to: string;
  found: boolean;
  already_at: boolean;
  routes: StructuredRoutePath[];
  report: string;
}

export interface FsAuditContext {
  structureErrors: string[];
  structureWarnings: string[];
  existingImages: Set<string>;
}

type ResolveOutcome =
  | { kind: "unique"; idx: number }
  | { kind: "ambiguous"; cands: number[] }
  | { kind: "not_found" };

export function normalizeId(raw: string): string {
  const slash = raw.trim().normalize("NFC").replace(/\\/g, "/");
  const noLeading = slash.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  return noLeading.endsWith(".md") ? noLeading.slice(0, -3) : noLeading;
}

function nodeGroup(id: string): NodeGroup | null {
  if (id === "index") return "index";
  if (id.startsWith("pages/")) return "page";
  if (id.startsWith("features/")) return "feature";
  if (id.startsWith("domain/") || id.startsWith("notes/")) return "domain";
  return null;
}

function deriveParentId(id: string): string | null {
  if (!id.startsWith("pages/")) return null;
  const slash = id.lastIndexOf("/");
  if (slash < 0) return null;
  const parent = id.slice(0, slash);
  return parent === "pages" ? null : parent;
}

function formatRouteSuffix(node: MapNode): string {
  if (node.group === "page" && node.route !== "page") {
    return ` (${node.route})`;
  }
  if (node.group === "feature" && node.featureKind) {
    return ` (${node.featureKind})`;
  }
  return "";
}

function formatTagsSuffix(node: MapNode, showNonPageGroup: boolean): string {
  if (node.tags.length > 0) {
    return ` [${node.tags.join(", ")}]`;
  }
  if (showNonPageGroup && node.group !== "page") {
    return ` [${node.group}]`;
  }
  return "";
}

function formatEdgeLabel(label: string | null): string {
  return label && label.length > 0 ? ` | ${label}` : "";
}

function appendAuditBucket(lines: string[], name: string, items: readonly string[]): void {
  if (items.length === 0) {
    lines.push(`- ${name}: 0`);
    return;
  }
  lines.push(`- ${name} (${items.length}):`);
  for (const item of items.slice(0, 20)) {
    lines.push(`  * ${item}`);
  }
  if (items.length > 20) {
    lines.push(`  * ... (+${items.length - 20} more)`);
  }
}

export class ProjectGraph {
  readonly projectName: string;
  readonly projectDirName: string;
  readonly appId: string | null;
  readonly nodes: MapNode[];
  readonly edges: MapEdge[];
  readonly outEdges: number[][];
  readonly inEdges: number[][];
  readonly byId: Map<string, number>;
  readonly audit: AuditReport;

  private constructor(data: {
    projectName: string;
    projectDirName: string;
    appId: string | null;
    nodes: MapNode[];
    edges: MapEdge[];
    outEdges: number[][];
    inEdges: number[][];
    byId: Map<string, number>;
    audit: AuditReport;
  }) {
    this.projectName = data.projectName;
    this.projectDirName = data.projectDirName;
    this.appId = data.appId;
    this.nodes = data.nodes;
    this.edges = data.edges;
    this.outEdges = data.outEdges;
    this.inEdges = data.inEdges;
    this.byId = data.byId;
    this.audit = data.audit;
  }

  static build(
    fallbackName: string,
    rawDocs: readonly ParsedDoc[],
    fsCtx: FsAuditContext,
  ): ProjectGraph {
    const audit: AuditReport = {
      errors: [],
      warnings: [...fsCtx.structureWarnings],
      brokenLinks: [],
      hierarchyMismatches: [...fsCtx.structureErrors],
      orphanPages: [],
      deadEndPages: [],
      orphanFeatures: [],
    };

    const docs: ParsedDoc[] = [];
    for (const doc of [...rawDocs].sort((a, b) => {
      const ia = normalizeId(a.id);
      const ib = normalizeId(b.id);
      return ia < ib ? -1 : ia > ib ? 1 : 0;
    })) {
      const idNorm = normalizeId(doc.id);
      if (nodeGroup(idNorm) === null) {
        audit.warnings.push(
          `${doc.relPath} unexpected markdown file outside standard archive directories (suspected misplaced artifact; inspect and archive in the proper location or remove)`,
        );
        continue;
      }
      docs.push(doc);
    }
    const existingImages = new Set(
      [...fsCtx.existingImages].map((img) => img.normalize("NFC")),
    );

    if (!isValidProjectDirName(fallbackName)) {
      audit.errors.push(projectDirNameError(fallbackName));
    }

    const nodes: MapNode[] = [];
    const byId = new Map<string, number>();
    const byStem = new Map<string, number[]>();

    let projectName = fallbackName;
    let appId: string | null = null;
    let hasIndex = false;

    for (let idx = 0; idx < docs.length; idx += 1) {
      const doc = docs[idx]!;
      const idNorm = normalizeId(doc.id);
      const group = nodeGroup(idNorm)!;
      if (idNorm === "index") {
        hasIndex = true;
        if (doc.frontmatter.name) projectName = doc.frontmatter.name;
        if (doc.frontmatter.appId) appId = doc.frontmatter.appId;
      }
      for (const err of doc.frontmatter.errors) {
        audit.errors.push(err);
      }
      if (doc.frontmatter.deprecatedParentLine !== null) {
        audit.errors.push(
          `${doc.relPath}:${doc.frontmatter.deprecatedParentLine} YAML \`parent:\` field is deprecated; express hierarchy via directory nesting (pages/<parent>/<child>.md)`,
        );
      }

      let route: RouteKind = "page";
      if (group === "page") {
        const ln = doc.frontmatter.routeLine ?? 1;
        switch (doc.frontmatter.route.kind) {
          case "omitted_or_empty":
            route = "page";
            break;
          case "kind":
            route = doc.frontmatter.route.route;
            break;
          case "explicit_page":
            audit.errors.push(
              `${doc.relPath}:${ln} regular pages must omit route instead of declaring route: page`,
            );
            route = "page";
            break;
          case "list":
            audit.errors.push(
              `${doc.relPath}:${ln} route must be a scalar string, not a list`,
            );
            route = "page";
            break;
          case "invalid":
            audit.errors.push(
              `${doc.relPath}:${ln} unsupported page route \`${doc.frontmatter.route.raw}\` (allowed: layout, branch, modal, external; omit for regular page)`,
            );
            route = "page";
            break;
        }
      } else if (doc.frontmatter.routeLine !== null) {
        audit.errors.push(
          `${doc.relPath}:${doc.frontmatter.routeLine} route field is only allowed in pages/ documents`,
        );
      }

      const status = doc.frontmatter.status.value ?? "verified";
      const aliases: string[] = [];
      for (const alias of doc.frontmatter.aliases) {
        const aliasNorm = alias.normalize("NFC");
        if (!aliases.includes(aliasNorm)) aliases.push(aliasNorm);
      }

      byId.set(idNorm, idx);
      const stem = path.posix.basename(idNorm) || idNorm;
      const stemList = byStem.get(stem);
      if (stemList) stemList.push(idx);
      else byStem.set(stem, [idx]);

      const parentId = group === "page" ? deriveParentId(idNorm) : null;
      const featureKind =
        group === "feature" && doc.frontmatter.kind.state === "valid"
          ? doc.frontmatter.kind.value
          : null;

      nodes.push({
        id: idNorm,
        group,
        route,
        featureKind,
        trigger: group === "feature" ? doc.frontmatter.trigger.value : null,
        dismiss: group === "feature" ? doc.frontmatter.dismiss.value : null,
        status,
        updatedAt: doc.frontmatter.updatedAt.value,
        sourceRun: doc.frontmatter.sourceRun.value,
        title: doc.title.normalize("NFC"),
        parentId,
        backAction: doc.frontmatter.backAction.value,
        aliases,
        tags: doc.frontmatter.tags.map((t) => t.normalize("NFC")),
        unexplored: doc.frontmatter.unexplored.map((u) => u.normalize("NFC")),
        headings: new Set([...doc.headings].map((h) => h.normalize("NFC"))),
        summary: doc.summary ? doc.summary.normalize("NFC") : null,
      });
    }

    if (!hasIndex) {
      audit.errors.push("missing project entry file index.md");
    }

    const edges: MapEdge[] = [];
    const parentOf: Array<number | null> = new Array(docs.length).fill(null);
    const referencedImages = new Set<string>();

    for (let srcIdx = 0; srcIdx < docs.length; srcIdx += 1) {
      const doc = docs[srcIdx]!;
      const node = nodes[srcIdx]!;
      const group = node.group;

      if (doc.id === "index") {
        if (!doc.frontmatter.present) {
          audit.errors.push("index.md must include YAML frontmatter (required: name, app_id)");
        } else if (
          doc.frontmatter.errors.length === 0 &&
          (!doc.frontmatter.name || !doc.frontmatter.appId)
        ) {
          audit.errors.push("index.md name and app_id cannot be empty");
        }
      }

      if (group === "page" || group === "feature") {
        validateScalarField(audit.errors, doc.relPath, doc.frontmatter.status, {
          listMessage: "status must be a scalar string, not a list",
          emptyMessage:
            "status cannot be an empty string (allowed: verified, stub, broken; omit for default)",
          checkValue: (v) =>
            VALID_STATUSES.has(v) ? null : `${doc.relPath} unsupported status \`${v}\``,
        });
        validateScalarField(audit.errors, doc.relPath, doc.frontmatter.updatedAt, {
          listMessage: "updated_at must be a YYYY-MM-DD scalar date, not a list",
          requiredMessage: "missing required field updated_at (format: YYYY-MM-DD)",
          checkValue: (v, ln) =>
            isValidIsoDate(v)
              ? null
              : `${doc.relPath}:${ln} updated_at \`${v}\` is not a valid calendar date (format: YYYY-MM-DD)`,
        });
        validateScalarField(audit.errors, doc.relPath, doc.frontmatter.sourceRun, {
          listMessage: "source_run must be a scalar string, not a list",
          requiredMessage:
            "missing required field source_run (format: runs/YYYY-MM-DD-<10 lowercase hex chars>)",
          checkValue: (v, ln) =>
            isValidSourceRun(v)
              ? null
              : `${doc.relPath}:${ln} invalid source_run \`${v}\` (expected runs/YYYY-MM-DD-<10 lowercase hex chars>)`,
        });
      }

      if (group === "page") {
        validateScalarField(audit.errors, doc.relPath, doc.frontmatter.backAction, {
          listMessage: "back_action must be a scalar string, not a list",
        });

        if (node.parentId) {
          const selfName = path.posix.basename(node.id);
          const parentName = path.posix.basename(node.parentId);
          if (selfName === parentName && byId.has(node.parentId)) {
            audit.warnings.push(
              `${doc.relPath} duplicates sibling parent file ${node.parentId}.md; place child pages directly under ${node.parentId}/`,
            );
          }
        }

        if (node.route === "branch") {
          if (node.parentId === null) {
            audit.hierarchyMismatches.push(
              `${doc.relPath} route: branch cannot be placed at top-level pages/; it must be a direct child of a route: layout directory`,
            );
          } else {
            const pIdx = byId.get(node.parentId);
            if (pIdx === undefined) {
              audit.hierarchyMismatches.push(
                `${doc.relPath} route: branch parent page [[${node.parentId}]] does not exist to verify route: layout`,
              );
            } else if (nodes[pIdx]!.route !== "layout") {
              audit.hierarchyMismatches.push(
                `${doc.relPath} route: branch direct parent page [[${nodes[pIdx]!.id}]] has route \`${nodes[pIdx]!.route}\`, expected \`layout\``,
              );
            }
          }
        }

        if (node.parentId !== null) {
          const parentIdx = byId.get(node.parentId);
          if (parentIdx !== undefined) {
            node.parentId = nodes[parentIdx]!.id;
            parentOf[srcIdx] = parentIdx;
            edges.push({
              from: parentIdx,
              to: srcIdx,
              kind: "parent",
              label: null,
            });
            if (node.backAction !== null) {
              edges.push({
                from: srcIdx,
                to: parentIdx,
                kind: "back",
                label: node.backAction,
              });
            }
          }
        } else if (
          node.backAction !== null &&
          node.route !== "modal" &&
          node.route !== "external"
        ) {
          audit.warnings.push(
            `${doc.relPath} top-level page/layout declares back_action with no fixed parent page, so tea.map.route() will not synthesize a back edge (declare route: modal / route: external, or remove back_action / move under a parent page)`,
          );
        }
      } else if (group === "feature") {
        if (node.id.split("/").length > 2) {
          audit.hierarchyMismatches.push(
            `${doc.relPath} features/ must be flat (features/<name>.md); nested subdirectories are not allowed`,
          );
        }
        if (doc.frontmatter.backAction.line !== null) {
          audit.errors.push(
            `${doc.relPath}:${doc.frontmatter.backAction.line} back_action field is forbidden in features/ documents`,
          );
        }
        const fmKind = doc.frontmatter.kind;
        if (fmKind.state === "list") {
          audit.errors.push(
            `${doc.relPath}:${fmKind.lineNo} kind must be a scalar string, not a list`,
          );
        } else if (fmKind.state === "empty_quoted") {
          audit.errors.push(
            `${doc.relPath}:${fmKind.lineNo} kind cannot be an empty string (allowed: panel, section, overlay; optional)`,
          );
        } else if (fmKind.state === "invalid") {
          audit.errors.push(
            `${doc.relPath}:${fmKind.lineNo} unsupported feature kind \`${fmKind.value}\` (allowed: panel, section, overlay)`,
          );
        }
        validateScalarField(audit.errors, doc.relPath, doc.frontmatter.trigger, {
          listMessage: "trigger must be a scalar string, not a list",
          emptyMessage: "trigger cannot be an empty string (omit when unused)",
        });
        validateScalarField(audit.errors, doc.relPath, doc.frontmatter.dismiss, {
          listMessage: "dismiss must be a scalar string, not a list",
          emptyMessage: "dismiss cannot be an empty string (omit when unused)",
        });
      }

      if (group !== "feature") {
        if (doc.frontmatter.kindLine !== null) {
          audit.errors.push(
            `${doc.relPath}:${doc.frontmatter.kindLine} kind field is only allowed in features/ documents`,
          );
        }
        if (doc.frontmatter.trigger.line !== null) {
          audit.errors.push(
            `${doc.relPath}:${doc.frontmatter.trigger.line} trigger field is only allowed in features/ documents`,
          );
        }
        if (doc.frontmatter.dismiss.line !== null) {
          audit.errors.push(
            `${doc.relPath}:${doc.frontmatter.dismiss.line} dismiss field is only allowed in features/ documents`,
          );
        }
      }

      if (group === "page" || group === "feature") {
        for (const ln of doc.fencedHtmlLines) {
          audit.errors.push(`${doc.relPath}:${ln} do not wrap UI layout HTML in code fences`);
        }
        for (const ln of doc.blankLinesInDiv) {
          audit.errors.push(`${doc.relPath}:${ln} blank lines are forbidden inside HTML layout <div> blocks`);
        }
        for (const ln of doc.wikilinksInDiv) {
          audit.errors.push(`${doc.relPath}:${ln} Wikilinks are not allowed inside HTML blocks`);
        }
        if (doc.unclosedDivLine !== null) {
          audit.errors.push(`${doc.relPath}:${doc.unclosedDivLine} unclosed HTML layout <div> tag`);
        }

        if (node.status !== "stub") {
          if (group === "page") {
            if (node.route !== "external") {
              for (const sec of REQUIRED_PAGE_SECTIONS) {
                if (!doc.h2Headings.has(sec)) {
                  audit.errors.push(`${doc.relPath} missing required section \`## ${sec}\``);
                }
              }
              if (doc.h2Headings.has("UI Layout") && !doc.uiHasBareDiv) {
                audit.errors.push(`${doc.relPath} \`## UI Layout\` is missing a bare <div> layout wireframe`);
              }
              if (doc.imageEmbedCount === 0) {
                audit.errors.push(`${doc.relPath} must embed at least 1 reference screenshot`);
              }
            }
            if (doc.imageEmbedCount > 3) {
              audit.warnings.push(
                `${doc.relPath} embeds ${doc.imageEmbedCount} reference screenshots (recommended <= 3); consider splitting subviews or panels into ${node.id}/ or features/ and deleting unused screenshot copies`,
              );
            }
          } else {
            if (doc.h2Headings.has("UI Layout") && !doc.uiHasBareDiv) {
              audit.errors.push(`${doc.relPath} \`## UI Layout\` is missing a bare <div> layout wireframe`);
            }
            if (doc.imageEmbedCount > 3) {
              audit.warnings.push(
                `${doc.relPath} embeds ${doc.imageEmbedCount} reference screenshots (recommended <= 3); consider splitting or trimming screenshots and deleting unused copies`,
              );
            }
          }
        }
      }

      if (group === "domain") {
        if (doc.id.startsWith("notes/")) {
          const alreadyReported =
            audit.errors.some((e) => e.includes("deprecated notes/ directory")) ||
            audit.hierarchyMismatches.some((e) => e.includes("deprecated notes/ directory"));
          if (!alreadyReported) {
            audit.errors.push(
              `${doc.relPath} deprecated notes/ directory; migrate domain terms to domain/glossary.md, cross-page rules/guardrails to domain/rules.md, single-page interaction contracts to \`## Interaction Constraints\` in pages/ or features/ (or app-wide UI contracts to \`## Global Interaction Constraints\` in index.md), then delete notes/`,
            );
          }
        } else if (doc.id.startsWith("domain/")) {
          const slashCount = doc.id.split("/").length - 1;
          if (slashCount === 1 && !ALLOWED_DOMAIN_IDS.has(doc.id)) {
            audit.errors.push(
              `${doc.relPath} domain/ only allows glossary.md and rules.md; unsupported file (group sub-domains with ## headings inside glossary.md or rules.md)`,
            );
          }
        }
        if (doc.frontmatter.backAction.line !== null) {
          audit.errors.push(
            `${doc.relPath}:${doc.frontmatter.backAction.line} back_action field is forbidden in domain/ documents`,
          );
        }
      }

      for (const ln of doc.emptyWikilinkLines) {
        audit.brokenLinks.push(`${doc.relPath}:${ln} empty Wikilink [[]]`);
      }

      for (const link of doc.links) {
        if (link.isEmbed && isImageTarget(link.filePart)) {
          const imgNorm = link.filePart
            .trim()
            .normalize("NFC")
            .replace(/\\/g, "/")
            .replace(/^(\.\/)+/, "");
          if (!imgNorm.startsWith("screenshots/")) {
            audit.errors.push(
              `${doc.relPath}:${link.lineNo} image embeds must use screenshots/ path; got ![[${imgNorm}]]`,
            );
          } else if (!existingImages.has(imgNorm)) {
            audit.brokenLinks.push(
              `${doc.relPath}:${link.lineNo} embedded image file not found: ![[${imgNorm}]]`,
            );
          } else {
            referencedImages.add(imgNorm);
          }
          continue;
        }

        const anchorNorm = link.anchorPart ? link.anchorPart.normalize("NFC") : null;
        if (!link.filePart) {
          if (
            anchorNorm &&
            !anchorNorm.startsWith("^") &&
            !node.headings.has(anchorNorm)
          ) {
            audit.brokenLinks.push(
              `${doc.relPath}:${link.lineNo} heading #${anchorNorm} does not exist in this document`,
            );
          }
          continue;
        }

        const targetNorm = normalizeId(link.filePart);
        if (!targetNorm.includes("/") && targetNorm !== "index") {
          const cands = byStem.get(targetNorm);
          if (cands && cands.length > 0) {
            const first = nodes[cands[0]!]!.id;
            audit.errors.push(
              `${doc.relPath}:${link.lineNo} directory prefix is required; rewrite [[${link.filePart}]] as [[${first}]]`,
            );
          } else {
            audit.brokenLinks.push(
              `${doc.relPath}:${link.lineNo} broken link [[${link.rawTarget}]]`,
            );
          }
          continue;
        }

        const dstIdx = byId.get(targetNorm);
        if (dstIdx === undefined) {
          audit.brokenLinks.push(
            `${doc.relPath}:${link.lineNo} broken link [[${link.rawTarget}]]`,
          );
          continue;
        }

        if (
          anchorNorm &&
          !anchorNorm.startsWith("^") &&
          !nodes[dstIdx]!.headings.has(anchorNorm)
        ) {
          audit.brokenLinks.push(
            `${doc.relPath}:${link.lineNo} heading anchor does not exist: [[${link.rawTarget}]]`,
          );
        }

        if (link.display) {
          const displayNorm = link.display.normalize("NFC");
          if (!nodes[dstIdx]!.aliases.includes(displayNorm)) {
            nodes[dstIdx]!.aliases.push(displayNorm);
          }
        }

        const dstGroup = nodes[dstIdx]!.group;
        if (group === "feature" && dstGroup === "page" && !link.isEmbed) {
          audit.errors.push(
            `${doc.relPath}:${link.lineNo} features/ cannot link back to pages/ (forbidden [[${link.rawTarget}]]); mount features one-way from the host page under \`## Capabilities\` and record cross-page transitions under \`## Navigation\``,
          );
          continue;
        }
        if (
          group === "page" &&
          dstGroup === "feature" &&
          !link.isEmbed &&
          link.inJumpsSection
        ) {
          audit.errors.push(
            `${doc.relPath}:${link.lineNo} \`## Navigation\` is strictly for Page -> Page transitions; do not link feature doc [[${link.rawTarget}]] here (link it under \`## Capabilities\`)`,
          );
        }
        if (
          group === "page" &&
          dstGroup === "domain" &&
          !link.isEmbed &&
          link.inJumpsSection
        ) {
          audit.errors.push(
            `${doc.relPath}:${link.lineNo} \`## Navigation\` is strictly for Page -> Page transitions; do not link domain doc [[${link.rawTarget}]] here (reference it under \`## Capabilities\` or \`## Interaction Constraints\`)`,
          );
        }
        let edgeKind: MapEdgeType | null = null;
        if (link.isEmbed) edgeKind = "embed";
        else if (group === "index") edgeKind = "index";
        else if (group === "domain" || dstGroup === "domain") edgeKind = "domain";
        else if (group === "feature" || dstGroup === "feature") edgeKind = "feature";
        else if (dstGroup === "page" && link.inJumpsSection) edgeKind = "nav";

        if (!edgeKind) continue;

        const label =
          link.triggerText ?? (anchorNorm ? `#${anchorNorm}` : null);
        edges.push({ from: srcIdx, to: dstIdx, kind: edgeKind, label });
      }
    }

    for (const img of [...existingImages].sort()) {
      if (!referencedImages.has(img)) {
        audit.warnings.push(
          `unreferenced orphan screenshot: ${img} (projects/.../screenshots/ holds reference copies only; originals remain in runs/<run_id>/shots/; delete or reference it)`,
        );
      }
    }

    for (let idx = 0; idx < nodes.length; idx += 1) {
      const node = nodes[idx]!;
      if (node.group !== "page" || node.status === "stub" || node.route !== "layout") {
        continue;
      }
      const hasLayoutChild = nodes.some(
        (child, cIdx) =>
          parentOf[cIdx] === idx &&
          (child.route === "branch" || child.route === "layout"),
      );
      if (!hasLayoutChild) {
        audit.warnings.push(
          `${docs[idx]!.relPath} declares route: layout (non-stub) but has no direct branch or nested layout child pages`,
        );
      }
    }

    // Synthesize Lateral edges across contiguous Layout ancestors
    const layoutChildren = new Map<number, number[]>();
    for (let childIdx = 0; childIdx < parentOf.length; childIdx += 1) {
      const pIdx = parentOf[childIdx];
      const childRoute = nodes[childIdx]!.route;
      if (pIdx !== null && (childRoute === "branch" || childRoute === "layout")) {
        const list = layoutChildren.get(pIdx);
        if (list) list.push(childIdx);
        else layoutChildren.set(pIdx, [childIdx]);
      }
    }
    for (const peers of layoutChildren.values()) {
      peers.sort((a, b) =>
        nodes[a]!.id < nodes[b]!.id ? -1 : nodes[a]!.id > nodes[b]!.id ? 1 : 0,
      );
    }

    const explicitNav = new Set<string>();
    const navTrigger = new Map<string, string>();
    for (const e of edges) {
      if (e.kind === "nav") {
        const key = `${e.from}->${e.to}`;
        explicitNav.add(key);
        if (e.label && !navTrigger.has(key)) {
          navTrigger.set(key, e.label);
        }
      }
    }

    for (let u = 0; u < nodes.length; u += 1) {
      const nodeU = nodes[u]!;
      if (
        nodeU.group !== "page" ||
        (nodeU.route !== "branch" && nodeU.route !== "layout")
      ) {
        continue;
      }
      const seenPeers = new Set<number>();
      let cur = u;
      while (parentOf[cur] !== null) {
        const layoutIdx = parentOf[cur]!;
        if (nodes[layoutIdx]!.route !== "layout") break;
        const peers = layoutChildren.get(layoutIdx) ?? [];
        for (const peer of peers) {
          if (peer === cur || peer === u || explicitNav.has(`${u}->${peer}`)) {
            continue;
          }
          if (seenPeers.has(peer)) continue;
          seenPeers.add(peer);
          const trig = navTrigger.get(`${layoutIdx}->${peer}`);
          const label = trig
            ? `${trig} (via ${nodes[layoutIdx]!.id})`
            : `via ${nodes[layoutIdx]!.id}`;
          edges.push({ from: u, to: peer, kind: "lateral", label });
        }
        cur = layoutIdx;
      }
    }

    const outEdges: number[][] = Array.from({ length: nodes.length }, () => []);
    const inEdges: number[][] = Array.from({ length: nodes.length }, () => []);
    for (let ei = 0; ei < edges.length; ei += 1) {
      const edge = edges[ei]!;
      outEdges[edge.from]!.push(ei);
      inEdges[edge.to]!.push(ei);
    }

    for (let idx = 0; idx < nodes.length; idx += 1) {
      const node = nodes[idx]!;
      if (node.group === "feature") {
        const hasHostPage = inEdges[idx]!.some((ei) => {
          const edge = edges[ei]!;
          return edge.kind === "feature" && nodes[edge.from]!.group === "page";
        });
        if (!hasHostPage) {
          audit.orphanFeatures.push(node.id);
        }
        continue;
      }
      if (node.group !== "page") continue;
      const hasKnownEntry = inEdges[idx]!.some((ei) => {
        const edge = edges[ei]!;
        return edge.from !== idx && (edge.kind === "nav" || edge.kind === "index");
      });
      if (!hasKnownEntry) {
        audit.orphanPages.push(node.id);
      }
      const hasOutRoute = outEdges[idx]!.some((ei) => {
        const edge = edges[ei]!;
        return (
          edge.to !== idx &&
          (edge.kind === "nav" || edge.kind === "back" || edge.kind === "lateral")
        );
      });
      const exemptDeadEnd =
        node.status === "stub" ||
        node.route === "external" ||
        (node.route === "modal" && node.parentId === null);
      if (!exemptDeadEnd && !hasOutRoute) {
        audit.deadEndPages.push(node.id);
      }
    }

    return new ProjectGraph({
      projectName,
      projectDirName: fallbackName,
      appId,
      nodes,
      edges,
      outEdges,
      inEdges,
      byId,
      audit,
    });
  }

  renderOverview(
    rootArg: string | null = null,
    maxDepth = 3,
    includeAudit = false,
  ): string {
    const clampedDepth = Math.min(8, Math.max(1, maxDepth));
    const lines: string[] = [];
    const appTag = this.appId ? ` (${this.appId})` : "";
    lines.push(`project: ${this.projectName}${appTag} [projects/${this.projectDirName}]`);

    const pages = this.nodes.filter((n) => n.group === "page");
    const plainPageCount = pages.filter((n) => n.route === "page").length;
    const layoutCount = pages.filter((n) => n.route === "layout").length;
    const branchCount = pages.filter((n) => n.route === "branch").length;
    const modalCount = pages.filter((n) => n.route === "modal").length;
    const externalCount = pages.filter((n) => n.route === "external").length;
    const stubCount = pages.filter((n) => n.status === "stub").length;
    const featureCount = this.nodes.filter((n) => n.group === "feature").length;
    const domainNodes = this.nodes.filter(
      (n) => n.group === "domain" && n.id.startsWith("domain/"),
    );
    const domainCount = domainNodes.length;
    const navCount = this.edges.filter((e) => e.kind === "nav").length;
    const lateralCount = this.edges.filter((e) => e.kind === "lateral").length;

    lines.push(
      `stats: ${pages.length} pages (page: ${plainPageCount}, layout: ${layoutCount}, branch: ${branchCount}, modal: ${modalCount}, external: ${externalCount}; ${stubCount} stub), ${featureCount} features, ${domainCount} domain, ${navCount} nav_edges, ${lateralCount} lateral_edges`,
    );

    if (domainCount > 0) {
      lines.push("", "domain:");
      for (const node of domainNodes) {
        const stem = path.posix.basename(node.id);
        const titleTag = node.title && node.title !== stem ? ` — ${node.title}` : "";
        lines.push(`- ${node.id}${titleTag}`);
      }
    }

    const childrenMap = new Map<number, number[]>();
    for (const edge of this.edges) {
      if (edge.kind === "parent") {
        const list = childrenMap.get(edge.from);
        if (list) list.push(edge.to);
        else childrenMap.set(edge.from, [edge.to]);
      }
    }
    for (const list of childrenMap.values()) {
      list.sort((a, b) =>
        this.nodes[a]!.id < this.nodes[b]!.id
          ? -1
          : this.nodes[a]!.id > this.nodes[b]!.id
            ? 1
            : 0,
      );
    }

    let roots: number[];
    if (rootArg) {
      const res = this.resolveNode(rootArg, "page");
      if (res.kind === "unique") roots = [res.idx];
      else if (res.kind === "ambiguous") {
        throw new Error(this.formatAmbiguous("root", rootArg, res.cands));
      } else {
        throw new Error(`root node not found: ${rootArg}`);
      }
    } else {
      const indexTargets = new Set<number>(
        this.edges.filter((e) => e.kind === "index").map((e) => e.to),
      );
      roots = this.nodes
        .map((n, i) => ({ n, i }))
        .filter(
          ({ n }) =>
            n.group === "page" &&
            (n.parentId === null || !this.byId.has(n.parentId)),
        )
        .sort((a, b) => {
          const rank = (x: { n: MapNode; i: number }): number => {
            if (indexTargets.has(x.i)) return 0;
            if (x.n.route === "layout" || childrenMap.has(x.i)) return 1;
            return 2;
          };
          const ra = rank(a);
          const rb = rank(b);
          if (ra !== rb) return ra - rb;
          return a.n.id < b.n.id ? -1 : a.n.id > b.n.id ? 1 : 0;
        })
        .map(({ i }) => i);
    }

    lines.push("", "tree:");
    if (roots.length === 0) {
      lines.push("- (empty)");
    } else {
      const visited = new Set<number>();
      for (const r of roots) {
        this.renderTreeNode(r, 0, clampedDepth, childrenMap, visited, lines);
      }
    }

    const frontier: string[] = [];
    for (const node of this.nodes) {
      if (node.group !== "page") continue;
      if (node.status === "stub") frontier.push(`- [stub] ${node.id}`);
      if (node.unexplored.length > 0) {
        frontier.push(`- ${node.id}: [${node.unexplored.join(", ")}]`);
      }
    }
    if (frontier.length > 0) {
      lines.push("", "frontier (unexplored):", ...frontier);
    }

    if (featureCount > 0) {
      lines.push("", "features:");
      for (const node of this.nodes.filter((n) => n.group === "feature")) {
        const kindTag = node.featureKind ? ` [${node.featureKind}]` : "";
        const dateTag = node.updatedAt ? ` [${node.updatedAt}]` : "";
        const sum = node.summary ? ` — ${node.summary}` : "";
        lines.push(`- ${node.id}${kindTag}${dateTag}${sum}`);
      }
    }

    if (includeAudit) {
      const a = this.audit;
      const counts = this.auditCounts();
      lines.push(
        "",
        "audit:",
        `- summary: ${counts.errors} errors, ${counts.warnings} warnings`,
      );
      appendAuditBucket(lines, "hierarchy_mismatches", a.hierarchyMismatches);
      appendAuditBucket(lines, "broken_links", a.brokenLinks);
      appendAuditBucket(lines, "errors", a.errors);
      appendAuditBucket(lines, "orphan_pages", a.orphanPages);
      appendAuditBucket(lines, "dead_end_pages", a.deadEndPages);
      appendAuditBucket(lines, "orphan_features", a.orphanFeatures);
      appendAuditBucket(lines, "warnings", a.warnings);
    }

    return lines.join("\n").trimEnd();
  }

  auditCounts(): { errors: number; warnings: number } {
    const a = this.audit;
    return {
      errors: a.errors.length + a.brokenLinks.length + a.hierarchyMismatches.length,
      warnings:
        a.warnings.length +
        a.orphanPages.length +
        a.deadEndPages.length +
        a.orphanFeatures.length,
    };
  }

  private renderTreeNode(
    idx: number,
    depth: number,
    maxDepth: number,
    childrenMap: ReadonlyMap<number, number[]>,
    visited: Set<number>,
    out: string[],
  ): void {
    const indent = "  ".repeat(depth);
    const node = this.nodes[idx]!;
    const routeTag = formatRouteSuffix(node);
    const tagSuffix = formatTagsSuffix(node, false);
    const statusTag = node.status !== "verified" ? ` (${node.status})` : "";
    const dateTag = node.updatedAt ? ` [${node.updatedAt}]` : "";

    const navInSources = new Set<number>();
    for (const ei of this.inEdges[idx]!) {
      const edge = this.edges[ei]!;
      if (edge.kind === "nav" && edge.from !== idx) {
        navInSources.add(edge.from);
      }
    }
    const entryTag =
      navInSources.size > 1 ? ` (multi_entry: ${navInSources.size})` : "";

    if (visited.has(idx)) {
      out.push(`${indent}- ${node.id}${routeTag}${tagSuffix}${dateTag} (cycle_ref)`);
      return;
    }
    visited.add(idx);

    const children = childrenMap.get(idx) ?? [];
    if (depth + 1 >= maxDepth && children.length > 0) {
      out.push(
        `${indent}- ${node.id}${routeTag}${tagSuffix}${statusTag}${entryTag}${dateTag} (+${children.length} children)`,
      );
    } else {
      out.push(
        `${indent}- ${node.id}${routeTag}${tagSuffix}${statusTag}${entryTag}${dateTag}`,
      );
      for (const child of children) {
        this.renderTreeNode(child, depth + 1, maxDepth, childrenMap, visited, out);
      }
    }
  }

  renderInspect(
    nodeArg: string | null = null,
    queryArg: string | null = null,
    routeArg: RouteKind | null = null,
    depth = 1,
    direction: MapDirection = "both",
    edgeTypes: readonly MapEdgeType[] | null = null,
    limit = 10,
    kindArg: FeatureKind | null = null,
  ): string {
    if (
      nodeArg !== null &&
      (queryArg !== null || routeArg !== null || kindArg !== null)
    ) {
      throw new Error(
        "node is mutually exclusive with query / route / kind; pass either node, or query / route / kind.",
      );
    }
    if (routeArg !== null && kindArg !== null) {
      throw new Error("route and kind are mutually exclusive; route filters pages and kind filters features.");
    }
    const clampedDepth = Math.min(3, Math.max(0, depth));
    const clampedLimit = Math.min(50, Math.max(1, limit));
    const allowedEdges = new Set<MapEdgeType>(
      edgeTypes && edgeTypes.length > 0
        ? edgeTypes
        : ["parent", "nav", "lateral", "back", "feature"],
    );

    if (queryArg !== null) {
      const trimmed = queryArg.trim();
      if (!trimmed) throw new Error("query cannot be empty.");
      const ranked = this.searchNodes(trimmed, routeArg, kindArg, clampedLimit);
      if (ranked.length === 0) {
        if (routeArg) return `query: ${trimmed}\nroute: ${routeArg}\nmatches: 0`;
        if (kindArg) return `query: ${trimmed}\nkind: ${kindArg}\nmatches: 0`;
        return `query: ${trimmed}\nmatches: 0`;
      }
      if (ranked.length === 1 && clampedDepth > 0) {
        return this.formatNeighborhood(
          ranked[0]!,
          clampedDepth,
          direction,
          allowedEdges,
          `matched_by: query (${trimmed})`,
        );
      }
      const lines = [`query: ${trimmed}`];
      if (routeArg) lines.push(`route: ${routeArg}`);
      if (kindArg) lines.push(`kind: ${kindArg}`);
      lines.push(`candidates (${ranked.length}):`);
      ranked.forEach((idx, i) => {
        lines.push(`${i + 1}. ${this.shortNodeLine(idx)}`);
      });
      return lines.join("\n").trimEnd();
    }

    if (routeArg !== null) {
      const matches: number[] = [];
      for (let i = 0; i < this.nodes.length; i += 1) {
        const n = this.nodes[i]!;
        if (n.group === "page" && n.route === routeArg) {
          matches.push(i);
          if (matches.length >= clampedLimit) break;
        }
      }
      if (matches.length === 0) {
        return `route: ${routeArg}\nmatches: 0`;
      }
      const lines = [`route: ${routeArg}`, `candidates (${matches.length}):`];
      matches.forEach((idx, i) => {
        lines.push(`${i + 1}. ${this.shortNodeLine(idx)}`);
      });
      return lines.join("\n").trimEnd();
    }

    if (kindArg !== null) {
      const matches: number[] = [];
      for (let i = 0; i < this.nodes.length; i += 1) {
        const n = this.nodes[i]!;
        if (n.group === "feature" && n.featureKind === kindArg) {
          matches.push(i);
          if (matches.length >= clampedLimit) break;
        }
      }
      if (matches.length === 0) {
        return `kind: ${kindArg}\nmatches: 0`;
      }
      const lines = [`kind: ${kindArg}`, `candidates (${matches.length}):`];
      matches.forEach((idx, i) => {
        lines.push(`${i + 1}. ${this.shortNodeLine(idx)}`);
      });
      return lines.join("\n").trimEnd();
    }

    if (nodeArg !== null) {
      const res = this.resolveNode(nodeArg);
      if (res.kind === "unique") {
        return this.formatNeighborhood(
          res.idx,
          clampedDepth,
          direction,
          allowedEdges,
          null,
        );
      }
      if (res.kind === "ambiguous") {
        throw new Error(this.formatAmbiguous("node", nodeArg, res.cands));
      }
      throw new Error(`node not found: ${nodeArg}`);
    }

    throw new Error("provide node, query, route, or kind to inspect a page, feature, keyword, or kind.");
  }

  private formatNeighborhood(
    centerIdx: number,
    depth: number,
    direction: MapDirection,
    allowed: ReadonlySet<MapEdgeType>,
    headerNote: string | null,
  ): string {
    const lines: string[] = [];
    if (headerNote) lines.push(headerNote);
    const node = this.nodes[centerIdx]!;
    const tagSuffix = formatTagsSuffix(node, true);
    const statusTag = node.status !== "verified" ? ` (${node.status})` : "";
    lines.push(`node: ${node.id}${tagSuffix}${statusTag}`);
    if (node.group === "page") lines.push(`route: ${node.route}`);
    if (node.group === "feature") {
      if (node.featureKind) lines.push(`kind: ${node.featureKind}`);
      if (node.trigger) lines.push(`trigger: ${node.trigger}`);
      if (node.dismiss) lines.push(`dismiss: ${node.dismiss}`);
    }
    if (node.parentId) lines.push(`parent: ${node.parentId}`);
    if (node.backAction) lines.push(`back_action: ${node.backAction}`);
    if (node.aliases.length > 0) lines.push(`aliases: [${node.aliases.join(", ")}]`);
    if (node.tags.length > 0) lines.push(`tags: [${node.tags.join(", ")}]`);
    if (node.updatedAt) lines.push(`updated_at: ${node.updatedAt}`);
    if (node.sourceRun) lines.push(`source_run: ${node.sourceRun}`);
    if (node.summary) lines.push(`summary: ${node.summary}`);
    if (node.unexplored.length > 0) {
      lines.push(`unexplored: [${node.unexplored.join(", ")}]`);
    }

    if (depth === 0) return lines.join("\n").trimEnd();

    const includeIn = direction === "both" || direction === "in";
    const includeOut = direction === "both" || direction === "out";

    if (includeIn) {
      const edgesIn = this.inEdges[centerIdx]!
        .map((ei) => this.edges[ei]!)
        .filter((e) => allowed.has(e.kind));
      if (edgesIn.length > 0) {
        lines.push("", `in (${edgesIn.length}):`);
        for (const e of edgesIn) {
          lines.push(
            `- <-[${e.kind}] ${this.nodes[e.from]!.id}${formatEdgeLabel(e.label)}`,
          );
        }
      }
    }

    if (includeOut) {
      const edgesOut = this.outEdges[centerIdx]!
        .map((ei) => this.edges[ei]!)
        .filter((e) => allowed.has(e.kind));
      if (edgesOut.length > 0) {
        lines.push("", `out (${edgesOut.length}):`);
        for (const e of edgesOut) {
          lines.push(
            `- ->[${e.kind}] ${this.nodes[e.to]!.id}${formatEdgeLabel(e.label)}`,
          );
        }
      }
    }

    if (depth > 1) {
      const visited = new Set<number>([centerIdx]);
      const queue: Array<[number, number]> = [];

      if (includeOut) {
        for (const ei of this.outEdges[centerIdx]!) {
          const e = this.edges[ei]!;
          if (allowed.has(e.kind) && !visited.has(e.to)) {
            visited.add(e.to);
            queue.push([e.to, 1]);
          }
        }
      }
      if (includeIn) {
        for (const ei of this.inEdges[centerIdx]!) {
          const e = this.edges[ei]!;
          if (allowed.has(e.kind) && !visited.has(e.from)) {
            visited.add(e.from);
            queue.push([e.from, 1]);
          }
        }
      }

      const deeperLines: string[] = [];
      let head = 0;
      while (head < queue.length) {
        const [cur, d] = queue[head]!;
        head += 1;
        if (d >= depth) continue;
        if (includeOut) {
          for (const ei of this.outEdges[cur]!) {
            const e = this.edges[ei]!;
            if (allowed.has(e.kind) && e.to !== centerIdx) {
              deeperLines.push(
                `- [hop ${d + 1}] ${this.nodes[cur]!.id} ->[${e.kind}] ${this.nodes[e.to]!.id}${formatEdgeLabel(e.label)}`,
              );
              if (!visited.has(e.to)) {
                visited.add(e.to);
                queue.push([e.to, d + 1]);
              }
            }
          }
        }
        if (includeIn) {
          for (const ei of this.inEdges[cur]!) {
            const e = this.edges[ei]!;
            if (allowed.has(e.kind) && e.from !== centerIdx) {
              deeperLines.push(
                `- [hop ${d + 1}] ${this.nodes[cur]!.id} <-[${e.kind}] ${this.nodes[e.from]!.id}${formatEdgeLabel(e.label)}`,
              );
              if (!visited.has(e.from)) {
                visited.add(e.from);
                queue.push([e.from, d + 1]);
              }
            }
          }
        }
      }

      if (deeperLines.length > 0) {
        lines.push("", `hops_2_to_${depth} (${deeperLines.length}):`);
        lines.push(...deeperLines.slice(0, 40));
      }
    }

    return lines.join("\n").trimEnd();
  }

  routeResult(
    fromArg: string,
    toArg: string,
    maxHops = 6,
    alternatives = 1,
    excludeArgs: readonly string[] = [],
  ): StructuredRouteResult {
    const clampedHops = Math.min(12, Math.max(1, maxHops));
    const clampedAlt = Math.min(3, Math.max(1, alternatives));

    const dstRes = this.resolveNode(toArg, "page");
    if (dstRes.kind === "ambiguous") {
      throw new Error(this.formatAmbiguous("to", toArg, dstRes.cands));
    }
    if (dstRes.kind === "not_found") {
      throw new Error(`target node not found: ${toArg}`);
    }
    const dstIdx = dstRes.idx;
    if (this.nodes[dstIdx]!.group !== "page") {
      throw new Error(
        `to node \`${this.nodes[dstIdx]!.id}\` is not a page (tea.map.route() only supports pages/, not features/, domain/, or index)`,
      );
    }

    const srcRes = this.resolveNode(fromArg, "page");
    if (srcRes.kind === "ambiguous") {
      throw new Error(this.formatAmbiguous("from", fromArg, srcRes.cands));
    }
    if (srcRes.kind === "not_found") {
      throw new Error(`source node not found: ${fromArg}`);
    }
    const srcIdx = srcRes.idx;
    if (this.nodes[srcIdx]!.group !== "page") {
      throw new Error(
        `from node \`${this.nodes[srcIdx]!.id}\` is not a page (tea.map.route() only supports pages/, not features/, domain/, or index)`,
      );
    }

    const fromId = this.nodes[srcIdx]!.id;
    const toId = this.nodes[dstIdx]!.id;

    if (srcIdx === dstIdx) {
      return {
        from: fromId,
        to: toId,
        found: true,
        already_at: true,
        routes: [],
        report: `already_at: ${fromId}\nhops: 0`,
      };
    }

    const excluded = new Set<number>();
    for (const ex of excludeArgs) {
      const r = this.resolveNode(ex, "page");
      if (r.kind === "unique" && r.idx !== srcIdx && r.idx !== dstIdx) {
        excluded.add(r.idx);
      } else if (r.kind === "ambiguous") {
        for (const idx of r.cands) {
          if (idx !== srcIdx && idx !== dstIdx) excluded.add(idx);
        }
      }
    }

    type PathStep = [number, number];
    const queue: Array<[number, PathStep[]]> = [[srcIdx, []]];
    const found: PathStep[][] = [];
    const seenNodeSequences = new Set<string>();
    const visits = new Map<number, number>([[srcIdx, clampedAlt]]);
    let expansions = 0;
    const MAX_EXPANSIONS = 4096;
    let head = 0;

    while (head < queue.length && expansions < MAX_EXPANSIONS && found.length < clampedAlt) {
      const [cur, pathSteps] = queue[head]!;
      head += 1;
      expansions += 1;
      if (pathSteps.length >= clampedHops) continue;

      const candidates: Array<[number, number, number]> = [];
      for (const ei of this.outEdges[cur]!) {
        const e = this.edges[ei]!;
        let pri = -1;
        if (e.kind === "nav") pri = 0;
        else if (e.kind === "lateral") pri = 1;
        else if (e.kind === "back") pri = 2;
        if (pri < 0) continue;
        if (this.nodes[e.to]!.group !== "page" || excluded.has(e.to)) continue;
        if (e.to === srcIdx || pathSteps.some(([, n]) => n === e.to)) continue;
        candidates.push([pri, e.to, ei]);
      }

      candidates.sort((a, b) => {
        if (a[0] !== b[0]) return a[0] - b[0];
        const ida = this.nodes[a[1]]!.id;
        const idb = this.nodes[b[1]]!.id;
        return ida < idb ? -1 : ida > idb ? 1 : 0;
      });

      const seenNext = new Set<number>();
      for (const [, nextNode, ei] of candidates) {
        if (seenNext.has(nextNode)) continue;
        seenNext.add(nextNode);
        const nextPath: PathStep[] = [...pathSteps, [ei, nextNode]];
        if (nextNode === dstIdx) {
          const sig = [srcIdx, ...nextPath.map(([, n]) => n)].join(",");
          if (!seenNodeSequences.has(sig)) {
            seenNodeSequences.add(sig);
            found.push(nextPath);
            if (found.length >= clampedAlt) break;
          }
        } else if (nextPath.length < clampedHops) {
          const count = visits.get(nextNode) ?? 0;
          if (count < clampedAlt) {
            visits.set(nextNode, count + 1);
            queue.push([nextNode, nextPath]);
          }
        }
      }
    }

    if (found.length === 0) {
      return {
        from: fromId,
        to: toId,
        found: false,
        already_at: false,
        routes: [],
        report: `no_route: ${fromId} -> ${toId} (within maxHops=${clampedHops})\nhint: routing traverses verified \`## Navigation\` edges, layout lateral edges, and explicit back_action edges; use tea.map.inspect() to check intermediate nodes for unrecorded transitions.`,
      };
    }

    const lines: string[] = [];
    const routes: StructuredRoutePath[] = [];
    for (let idx = 0; idx < found.length; idx += 1) {
      const p = found[idx]!;
      if (idx > 0) lines.push("");
      const chain = [fromId, ...p.map(([, n]) => this.nodes[n]!.id)];
      lines.push(`route ${idx + 1} (${p.length} hops): ${chain.join(" -> ")}`);
      const steps: StructuredRouteStep[] = [];
      let prev = srcIdx;
      for (let stepIdx = 0; stepIdx < p.length; stepIdx += 1) {
        const [ei, nextNode] = p[stepIdx]!;
        const edge = this.edges[ei]!;
        const stepKind =
          edge.kind === "lateral"
            ? "lateral"
            : edge.kind === "back"
              ? "back"
              : "nav";
        const kindNote =
          stepKind === "lateral"
            ? " [lateral]"
            : stepKind === "back"
              ? " [back]"
              : "";
        lines.push(
          `${stepIdx + 1}. ${this.nodes[prev]!.id} -> ${this.nodes[nextNode]!.id}${kindNote}`,
        );
        const actionDesc =
          edge.label ?? "(action not recorded; see source page doc)";
        lines.push(`   action: ${actionDesc}`);
        steps.push({
          from: this.nodes[prev]!.id,
          to: this.nodes[nextNode]!.id,
          kind: stepKind,
          ...(edge.label ? { action: edge.label } : {}),
        });
        prev = nextNode;
      }
      routes.push({
        hops: p.length,
        nodes: chain,
        steps,
      });
    }
    return {
      from: fromId,
      to: toId,
      found: true,
      already_at: false,
      routes,
      report: lines.join("\n").trimEnd(),
    };
  }

  resolveNode(raw: string, preferGroup?: NodeGroup): ResolveOutcome {
    const trimmed = raw.trim();
    const query = normalizeId(trimmed);
    if (!query) return { kind: "not_found" };

    const direct = this.byId.get(query);
    if (direct !== undefined) return { kind: "unique", idx: direct };

    const hasKnownPrefix =
      query.startsWith("pages/") ||
      query.startsWith("features/") ||
      query.startsWith("domain/");
    if (!hasKnownPrefix) {
      const prefixed: number[] = [];
      for (const prefix of ["pages/", "features/", "domain/"] as const) {
        const hit = this.byId.get(`${prefix}${query}`);
        if (hit !== undefined) prefixed.push(hit);
      }
      if (prefixed.length === 1) return { kind: "unique", idx: prefixed[0]! };
      if (prefixed.length > 1) {
        if (preferGroup) {
          const filtered = prefixed.filter((i) => this.nodes[i]!.group === preferGroup);
          if (filtered.length === 1) return { kind: "unique", idx: filtered[0]! };
        }
        return { kind: "ambiguous", cands: prefixed };
      }

      if (query.includes("/")) {
        const suffixLower = `/${query}`.toLowerCase();
        const suffixMatches: number[] = [];
        for (let idx = 0; idx < this.nodes.length; idx += 1) {
          if (this.nodes[idx]!.id.toLowerCase().endsWith(suffixLower)) {
            suffixMatches.push(idx);
          }
        }
        if (suffixMatches.length === 1) return { kind: "unique", idx: suffixMatches[0]! };
        if (suffixMatches.length > 1) {
          if (preferGroup) {
            const filtered = suffixMatches.filter((i) => this.nodes[i]!.group === preferGroup);
            if (filtered.length === 1) return { kind: "unique", idx: filtered[0]! };
          }
          return { kind: "ambiguous", cands: suffixMatches };
        }
      }
    }

    const qLower = query.toLowerCase();
    const exactMatches: number[] = [];
    for (let idx = 0; idx < this.nodes.length; idx += 1) {
      const node = this.nodes[idx]!;
      const fileStem = path.posix.basename(node.id);
      if (
        node.title.toLowerCase() === qLower ||
        fileStem.toLowerCase() === qLower ||
        node.aliases.some((a) => a.toLowerCase() === qLower)
      ) {
        exactMatches.push(idx);
      }
    }

    if (exactMatches.length === 0) return { kind: "not_found" };
    if (exactMatches.length === 1) return { kind: "unique", idx: exactMatches[0]! };
    if (preferGroup) {
      const filtered = exactMatches.filter((i) => this.nodes[i]!.group === preferGroup);
      if (filtered.length === 1) return { kind: "unique", idx: filtered[0]! };
    }
    return { kind: "ambiguous", cands: exactMatches };
  }

  private searchNodes(
    query: string,
    routeFilter: RouteKind | null,
    kindFilter: FeatureKind | null,
    limit: number,
  ): number[] {
    const q = query.trim().normalize("NFC").replace(/^#+/, "").trim().toLowerCase();
    if (!q) return [];
    const scored: Array<[number, number]> = [];
    for (let idx = 0; idx < this.nodes.length; idx += 1) {
      const node = this.nodes[idx]!;
      if (routeFilter && (node.group !== "page" || node.route !== routeFilter)) {
        continue;
      }
      if (
        kindFilter &&
        (node.group !== "feature" || node.featureKind !== kindFilter)
      ) {
        continue;
      }
      let score = 0;
      const idLow = node.id.toLowerCase();
      const titleLow = node.title.toLowerCase();
      if (idLow === q || titleLow === q) {
        score = 100;
      } else if (
        node.aliases.some((a) => a.toLowerCase() === q) ||
        node.tags.some((t) => t === q) ||
        (node.group === "page" && node.route === q) ||
        (node.group === "feature" && node.featureKind === q)
      ) {
        score = 85;
      } else if (idLow.includes(q) || titleLow.includes(q)) {
        score = 70;
      } else if (
        node.aliases.some((a) => a.toLowerCase().includes(q)) ||
        node.tags.some((t) => t.includes(q))
      ) {
        score = 60;
      } else if (node.unexplored.some((u) => u.toLowerCase().includes(q))) {
        score = 50;
      } else if ([...node.headings].some((h) => h.toLowerCase().includes(q))) {
        score = 40;
      } else if (node.summary?.toLowerCase().includes(q)) {
        score = 30;
      }
      if (score > 0) scored.push([score, idx]);
    }
    scored.sort((a, b) => {
      if (b[0] !== a[0]) return b[0] - a[0];
      const ida = this.nodes[a[1]]!.id;
      const idb = this.nodes[b[1]]!.id;
      return ida < idb ? -1 : ida > idb ? 1 : 0;
    });
    return scored.slice(0, limit).map(([, idx]) => idx);
  }

  private shortNodeLine(idx: number): string {
    const n = this.nodes[idx]!;
    const routeTag = formatRouteSuffix(n);
    const tagSuffix = formatTagsSuffix(n, true);
    const parentTag = n.parentId ? ` (parent: ${n.parentId})` : "";
    const sumTag = n.summary ? ` — ${n.summary}` : "";
    return `${n.id}${routeTag}${tagSuffix}${parentTag}${sumTag}`;
  }

  private formatAmbiguous(field: string, raw: string, cands: readonly number[]): string {
    const lines = [`${field} \`${raw}\` matched multiple candidate nodes; pass a full path:`];
    cands.slice(0, 10).forEach((idx, i) => {
      lines.push(`${i + 1}. ${this.shortNodeLine(idx)}`);
    });
    return lines.join("\n").trimEnd();
  }
}
