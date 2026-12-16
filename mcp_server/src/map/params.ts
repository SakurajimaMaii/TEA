import { z } from "zod/v4";

export const RouteKindSchema = z.enum([
  "page",
  "layout",
  "branch",
  "modal",
  "external",
]);
export type RouteKind = z.infer<typeof RouteKindSchema>;

export const FeatureKindSchema = z.enum(["panel", "section", "overlay"]);
export type FeatureKind = z.infer<typeof FeatureKindSchema>;

export const MapDirectionSchema = z.enum(["both", "in", "out"]);
export type MapDirection = z.infer<typeof MapDirectionSchema>;

export const MapEdgeTypeSchema = z.enum([
  "parent",
  "nav",
  "lateral",
  "back",
  "feature",
  "domain",
  "embed",
  "index",
]);
export type MapEdgeType = z.infer<typeof MapEdgeTypeSchema>;

export const MapOverviewOptionsSchema = z
  .object({
    workspaceRoot: z.string().optional(),
    project: z.string().optional(),
    root: z.string().optional(),
    maxDepth: z.number().int().min(1).max(8).optional(),
    includeAudit: z.boolean().optional(),
  })
  .strict();
export type MapOverviewOptions = z.infer<typeof MapOverviewOptionsSchema>;

export const MapInspectOptionsSchema = z
  .object({
    workspaceRoot: z.string().optional(),
    project: z.string().optional(),
    node: z.string().optional(),
    query: z.string().optional(),
    route: RouteKindSchema.optional(),
    kind: FeatureKindSchema.optional(),
    depth: z.number().int().min(0).max(3).optional(),
    direction: MapDirectionSchema.optional(),
    edgeTypes: z.array(MapEdgeTypeSchema).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .strict();
export type MapInspectOptions = z.infer<typeof MapInspectOptionsSchema>;

export const MapRouteOptionsSchema = z
  .object({
    workspaceRoot: z.string().optional(),
    project: z.string().optional(),
    from: z.string().min(1),
    to: z.string().min(1),
    maxHops: z.number().int().min(1).max(12).optional(),
    alternatives: z.number().int().min(1).max(3).optional(),
    exclude: z.array(z.string()).optional(),
  })
  .strict();
export type MapRouteOptions = z.infer<typeof MapRouteOptionsSchema>;
