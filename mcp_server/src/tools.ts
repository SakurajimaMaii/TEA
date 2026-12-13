import { existsSync } from "node:fs";
import path from "node:path";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { raceWithAbort, runWithAbortSignal } from "./abort.js";
import { DeviceError, TargetPlatform, platformOsFamily } from "./device/types.js";
import { foregroundField, foregroundHeader } from "./execution.js";
import { errorDetail } from "./failure.js";
import { buildApiReference } from "./guidance.js";
import {
  LandingParams,
  LandingParamsSchema,
  PreflightParams,
  PreflightParamsSchema,
  TeaGetApiReferenceParams,
  TeaGetApiReferenceParamsSchema,
  TeaRunCodeParams,
  TeaRunCodeParamsSchema,
  toPortableMcpSchema,
} from "./params.js";
import { formatSystemReminder } from "./repl/manager.js";
import { ToolCallResult, errorReply, okReply } from "./reply.js";
import { formatLocalIsoTimestamp } from "./run-dir.js";
import { TeaServer } from "./server.js";

const VISION_UNAVAILABLE_REMINDER =
  "Visual localization is not configured for this session; do not call tea.fastFindByImage().";

const IOS_SIMULATOR_HARDWARE_KEYBOARD_REMINDER =
  'iOS Simulator has "Connect Hardware Keyboard" enabled (hardwareKeyboardConnected=true). STOP before operating the device and inform the user: while enabled, tapping input fields suppresses the on-screen software keyboard, so keyboard-driven floating inputs, accessory toolbars, and layout-avoidance behaviors may never appear—risking false App bug reports. Ask the user to disable it in Simulator via Shift+Cmd+K (I/O -> Keyboard -> Connect Hardware Keyboard) before proceeding, or confirm if they want to continue with it enabled.';

export async function executePreflight(
  server: TeaServer,
  params: PreflightParams,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  if (signal?.aborted) {
    return errorReply(errorDetail(DeviceError.timeout("preflight cancelled."), "preflight"));
  }
  try {
    const { session, replacedRunDir } = await server.sessions.start(params, signal, {
      onReplaced: async (_replacedRunDir, sig) => {
        await server.repl.reset(sig);
      },
    });
    if (signal?.aborted) {
      if (server.sessions.getActive() === session) {
        await server.sessions.stopAsync();
      }
      return errorReply(errorDetail(DeviceError.timeout("preflight cancelled."), "preflight"));
    }
    if (replacedRunDir !== null) {
      await server.repl.reset(signal);
      if (signal?.aborted) {
        if (server.sessions.getActive() === session) {
          await server.sessions.stopAsync();
        }
        return errorReply(errorDetail(DeviceError.timeout("preflight cancelled."), "preflight"));
      }
    }

    const runtimeInfo = session.provider.runtimeInfo
      ? await raceWithAbort(
          runWithAbortSignal(signal, () => session.provider.runtimeInfo!(session.connection)),
          signal,
          () => DeviceError.timeout("preflight cancelled."),
        ).catch(() => null)
      : null;
    if (signal?.aborted) {
      if (server.sessions.getActive() === session) {
        await server.sessions.stopAsync();
      }
      return errorReply(errorDetail(DeviceError.timeout("preflight cancelled."), "preflight"));
    }

    const visionConfigStatus = server.getJevConfigStatus();
    const preflightWarnings = [...session.warnings];
    const preflightReminders: string[] = [];
    if (replacedRunDir !== null) {
      preflightReminders.push(
        `Replaced unclosed prior session (${replacedRunDir}), preserved its run records, and cleared persistent REPL variables.`,
      );
    }
    if (visionConfigStatus.status !== "configured") {
      preflightWarnings.push(VISION_UNAVAILABLE_REMINDER);
      preflightReminders.push(VISION_UNAVAILABLE_REMINDER);
    }
    if (runtimeInfo?.hardwareKeyboardConnected === true) {
      preflightWarnings.push(IOS_SIMULATOR_HARDWARE_KEYBOARD_REMINDER);
      preflightReminders.push(IOS_SIMULATOR_HARDWARE_KEYBOARD_REMINDER);
    }

    session.runDir.appendTrace({
      type: "session_start",
      session_id: session.id,
      goal: params.goal,
      platform: session.platform,
      device: session.connection.serial,
      ...foregroundField(session.platform, session.currentPage),
      vision_config_status: visionConfigStatus.status,
      ...(visionConfigStatus.status === "incomplete"
        ? {
            vision_config_missing: visionConfigStatus.missing,
            vision_config_invalid: visionConfigStatus.invalid,
          }
        : {}),
      ...(runtimeInfo?.hardwareKeyboardConnected !== undefined
        ? { hardware_keyboard_connected: runtimeInfo.hardwareKeyboardConnected }
        : {}),
      ...(replacedRunDir !== null ? { replaced_run_dir: replacedRunDir } : {}),
      ...(preflightWarnings.length > 0 ? { warnings: preflightWarnings } : {}),
    });

    const lines = [
      `session_id: ${session.id}`,
      `run_id: ${session.runDir.runId}`,
      `started_at: ${session.runDir.startedAt}`,
      `platform: ${session.platform}`,
      `device: ${session.connection.serial}`,
      foregroundHeader(session.platform, session.currentPage),
      session.runDir.notice(),
    ];
    if (session.warnings.length > 0) {
      lines.push(...session.warnings);
    }
    if (preflightReminders.length > 0) {
      lines.push("", formatSystemReminder(preflightReminders));
    }

    return okReply(lines.join("\n"));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return errorReply(
      errorDetail(err instanceof DeviceError ? err : DeviceError.command(msg), "preflight"),
    );
  }
}

export async function executeLanding(
  server: TeaServer,
  params: LandingParams,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  if (signal?.aborted) {
    return errorReply(errorDetail(DeviceError.timeout("landing cancelled."), "landing"));
  }

  let session;
  try {
    session = server.sessions.requireActive();
  } catch (err) {
    return errorReply(errorDetail(err as DeviceError, "landing"));
  }

  try {
    await session.serialize(async () => {
      if (!signal?.aborted && !session.closed) {
        await session.pollDeviceEvents().catch(() => {});
      }
      if (!signal?.aborted && !session.closed) {
        await session.provider
          .perform(session.connection, "landing", { reason: params.reason, note: params.note })
          .catch(() => "");
      }
    }, signal);
  } catch (err) {
    if (signal?.aborted || (err instanceof DeviceError && err.kind === "timeout")) {
      return errorReply(
        errorDetail(
          err instanceof DeviceError ? err : DeviceError.timeout("landing cancelled."),
          "landing",
        ),
      );
    }
  }

  if (signal?.aborted) {
    return errorReply(errorDetail(DeviceError.timeout("landing cancelled."), "landing"));
  }

  session.runDir.appendTrace({
    type: "session_end",
    reason: params.reason,
    note: params.note,
  });

  await server.sessions.stopAsync();
  await server.repl.reset();

  const endedAtMs = Date.now();
  const endedAt = formatLocalIsoTimestamp(new Date(endedAtMs));
  const durationS = session.runDir.elapsedSeconds(endedAtMs);
  const traceFile = session.runDir.traceRelPath();
  const shotsDir = session.runDir.shotsRelPath();
  const treesDir = session.runDir.treesRelPath();
  const logsDir = session.runDir.logsRelPath();
  const resultRel = `${session.runDir.relative}/result.md`;
  const hasResultMd = existsSync(path.join(session.runDir.absPath(), "result.md"));
  const closingReminders = [
    `Session closed for goal ("${session.goal}"). Follow the TEA Skill closing workflow to finalize ${resultRel} and any App Map updates, reconciling facts against ${traceFile}, ${shotsDir}, ${treesDir}, and ${logsDir}.`,
    ...(!hasResultMd
      ? [
          `${resultRel} is not present yet; write it using run_id=${session.runDir.runId}, platform=${platformOsFamily(session.platform)}, started_at=${session.runDir.startedAt}, ended_at=${endedAt}.`,
        ]
      : []),
  ];
  const lines = [
    "status: closed",
    `run_id: ${session.runDir.runId}`,
    `device: ${session.connection.serial}`,
    `started_at: ${session.runDir.startedAt}`,
    `ended_at: ${endedAt}`,
    `duration_s: ${durationS}`,
    `goal: ${session.goal}`,
    `reason: ${params.reason}`,
    `note: ${params.note}`,
    `run_dir: ${session.runDir.relative}`,
    `trace_file: ${traceFile}`,
    `shots_dir: ${shotsDir}`,
    `trees_dir: ${treesDir}`,
    `logs_dir: ${logsDir}`,
    "",
    formatSystemReminder(closingReminders),
  ];
  return okReply(lines.join("\n"));
}

export async function executeGetApiReference(
  server: TeaServer,
  params: TeaGetApiReferenceParams,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  if (signal?.aborted) {
    return errorReply(
      errorDetail(
        DeviceError.timeout("tea_get_api_reference cancelled."),
        "tea_get_api_reference",
      ),
    );
  }

  const active = server.sessions.getActive();
  let targetPlatform: TargetPlatform;
  let requestedPlatform: TargetPlatform | undefined;

  if (active && !active.closed) {
    targetPlatform = active.platform;
    if (params.platform && params.platform !== active.platform) {
      requestedPlatform = params.platform;
    }
    active.runDir.appendTrace({
      type: "tool",
      op: "tea_get_api_reference",
      ok: true,
      platform: targetPlatform,
      ...(requestedPlatform ? { requested_platform: requestedPlatform } : {}),
    });
  } else if (params.platform) {
    targetPlatform = params.platform;
  } else {
    return errorReply(
      errorDetail(
        DeviceError.failure(
          "invalid_argument",
          "tea_get_api_reference requires `platform` when no device session is active (call `preflight` first, then call `tea_get_api_reference({})`; offline `tea.map.*` queries do not require `tea_get_api_reference`).",
        ),
        "tea_get_api_reference",
      ),
    );
  }

  return okReply(
    buildApiReference(
      server,
      targetPlatform,
      requestedPlatform ? { requestedPlatform } : undefined,
    ),
  );
}

export async function executeRunCode(
  server: TeaServer,
  params: TeaRunCodeParams,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  return server.repl.runCode(
    {
      code: params.code,
      description: params.description,
      timeoutMs: params.timeout_ms,
    },
    signal,
  );
}

export async function executeReset(
  server: TeaServer,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  if (signal?.aborted) {
    return errorReply(errorDetail(DeviceError.timeout("tea_reset cancelled."), "tea_reset"));
  }
  const { hadActiveWorker } = await server.repl.reset(signal);
  const active = server.sessions.getActive();
  const activeSession = active !== null;
  if (active && !active.closed) {
    active.runDir.appendTrace({
      type: "tool",
      op: "tea_reset",
      ok: true,
      detail: { had_active_worker: hadActiveWorker },
    });
  }
  return okReply(
    `status: reset\nactive_session_preserved: ${activeSession}\nhad_active_worker: ${hadActiveWorker}`,
  );
}

/**
 * Registers all 5 TEA tools on an official MCP SDK v2 `McpServer` in canonical
 * order using Zod v4 Standard Schemas and pure `content[]` results (no
 * `outputSchema` / `structuredContent`).
 */
export function registerTeaTools(
  mcpServer: McpServer,
  server: TeaServer,
  beforeRunCode?: (ctx: ServerContext) => Promise<void>,
): void {
  mcpServer.registerTool(
    "preflight",
    {
      title: "Start Test Session",
      description:
        "Start a device testing session and workspace run directory (call after confirming the test plan with the user). Pass the caller's current workspace path as `workspace_root` (or a user-specified directory created first; never scan parent or home folders) plus a verifiable `goal`. Replaces any unclosed prior session (preserving the prior run directory and resetting runtime REPL variables if one was replaced), binds the session until `landing`, and returns the session metadata (`run_id`, `started_at`, `platform`, `device`, current foreground), run paths, warnings, and any environment reminders. Call `tea_get_api_reference` separately whenever you need the `tea.*` runtime API reference.",
      inputSchema: toPortableMcpSchema(PreflightParamsSchema),
      annotations: {
        title: "Start Test Session",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, ctx) => executePreflight(server, args, ctx.mcpReq.signal),
  );

  mcpServer.registerTool(
    "landing",
    {
      title: "End Test Session",
      description:
        "Close the active device testing session once testing or exploration is completed or blocked. Preserves `runs/<run_id>/` (`trace.jsonl`, `shots/`, `trees/`, `logs/`), ends the session, resets REPL memory, and returns `run_id`, `device`, timestamps (`started_at`, `ended_at`, `duration_s`), `goal`, run paths, and a closing `<system-reminder>`.",
      inputSchema: toPortableMcpSchema(LandingParamsSchema),
      annotations: {
        title: "End Test Session",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, ctx) => executeLanding(server, args, ctx.mcpReq.signal),
  );

  mcpServer.registerTool(
    "tea_get_api_reference",
    {
      title: "Get TEA Runtime API Reference",
      description:
        "Return the complete `tea.*` runtime API reference for `tea_run_code`: signatures, return types, parameter bounds, runtime invariants (timing and wait rules, `waitTransient`, `parseTree`, visual localization, `inspect`), idiomatic orchestration patterns, and error-code recovery rules for the active session's platform (or the requested `platform` when offline). Offline `tea.map.*` queries do not require calling this first; call `tea_get_api_reference({})` after `preflight` before your first device-driving `tea_run_code` program, after switching platforms, and whenever it is no longer in context.",
      inputSchema: toPortableMcpSchema(TeaGetApiReferenceParamsSchema),
      annotations: {
        title: "Get TEA Runtime API Reference",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, ctx) => executeGetApiReference(server, args, ctx.mcpReq.signal),
  );

  mcpServer.registerTool(
    "tea_run_code",
    {
      title: "Run TEA Orchestration Code",
      description:
        "Execute persistent async TS/JS using pre-injected `tea.*`, sync `parseTree(...)`, `setTimeout`, and `inspect(...values)` (for selected text/images). Top-level bindings persist across calls. Offline `tea.map.*` and `tea.getCapabilities()` work before `preflight` without calling `tea_get_api_reference` first; call `tea_get_api_reference({})` after `preflight` (and on platform switch) before device-driving code for exact signatures, return types, and runtime rules.",
      inputSchema: toPortableMcpSchema(TeaRunCodeParamsSchema),
      annotations: {
        title: "Run TEA Orchestration Code",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, ctx) => {
      await beforeRunCode?.(ctx);
      return executeRunCode(server, args, ctx.mcpReq.signal);
    },
  );

  mcpServer.registerTool(
    "tea_reset",
    {
      title: "Reset TEA REPL Runtime",
      description:
        "Abort any running script, terminate the persistent REPL worker, drain pending device operations, and clear all REPL variables while keeping any active device session open.",
      annotations: {
        title: "Reset TEA REPL Runtime",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (ctx) => executeReset(server, ctx.mcpReq.signal),
  );
}
