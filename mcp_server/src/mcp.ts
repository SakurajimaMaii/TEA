import { readFileSync } from "node:fs";
import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { SERVER_INSTRUCTIONS } from "./guidance.js";
import { decodeFileUri } from "./map/cache.js";
import { TeaServer } from "./server.js";
import { registerTeaTools } from "./tools.js";

const PACKAGE_META = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { name?: string; version?: string };

export const SERVER_INFO = {
  name: PACKAGE_META.name?.trim() || "tea-mcp",
  version: PACKAGE_META.version?.trim() || "0.0.0",
  title: "TEA Mobile UI Testing Server",
} as const;

/**
 * Legacy (2025-era) roots fallback for `tea.map.*` workspace discovery
 * scoped exclusively to `tea_run_code`. Modern 2026-07-28 requests carry
 * `ctx.mcpReq.envelope` and short-circuit immediately across both stdio and
 * HTTP transports, while explicit `workspace_root` / `workspaceRoot` tool
 * parameters remain the primary contract across all protocol eras.
 */
async function refreshClientRoot(
  mcpServer: McpServer,
  tea: TeaServer,
  ctx: ServerContext,
): Promise<void> {
  if (ctx.mcpReq.envelope) return;
  try {
    const caps = mcpServer.server.getClientCapabilities();
    if (!caps?.roots) return;
    const res = await ctx.mcpReq.send(
      { method: "roots/list" },
      { timeout: 2000, signal: ctx.mcpReq.signal },
    );
    const dirs = res.roots
      .map((r) => decodeFileUri(r.uri))
      .filter((p): p is string => p !== null);
    if (dirs.length === 1) {
      tea.clientRoot = dirs[0]!;
    }
  } catch {
    // Client may not support roots/list, timed out, or the call was aborted
  }
}

/** Creates an official MCP SDK v2 `McpServer` wired to TEA's 5 tools, cancellation signals, and close hooks. */
export function createTeaMcpServer(tea: TeaServer = new TeaServer()): {
  server: McpServer;
  tea: TeaServer;
} {
  const server = new McpServer(SERVER_INFO, {
    capabilities: {
      tools: {
        listChanged: false,
      },
    },
    cacheHints: {
      "tools/list": { ttlMs: 300_000, cacheScope: "public" },
      "server/discover": { ttlMs: 300_000, cacheScope: "public" },
    },
    instructions: SERVER_INSTRUCTIONS,
  });

  let rootsProbed = false;
  registerTeaTools(server, tea, async (ctx) => {
    if (ctx.mcpReq.envelope) return;
    if (rootsProbed || tea.clientRoot || tea.sessions.getActive() || ctx.mcpReq.signal.aborted) {
      return;
    }
    try {
      await refreshClientRoot(server, tea, ctx);
    } finally {
      if (!ctx.mcpReq.signal.aborted) {
        rootsProbed = true;
      }
    }
  });

  server.server.onclose = () => {
    void tea.dispose().catch(() => {});
  };

  return { server, tea };
}
