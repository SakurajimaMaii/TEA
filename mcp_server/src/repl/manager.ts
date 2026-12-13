import { ChildProcess, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isAbortLikeError, raceWithAbort } from "../abort.js";
import { DeviceError } from "../device/types.js";
import { TeaKernel, KernelRunScope, formatDelaySec } from "../kernel.js";
import { ImageContent, ToolCallResult, ToolContentBlock } from "../reply.js";
import { TeaServer } from "../server.js";
import {
  RunTimelineEntry,
  collapseRunTimelineEntries,
  formatDurationSec,
  formatRunTimelineEntry,
  formatTimelineDelta,
  resolveTimelineAnchorMs,
  sortRunTimelineEntries,
} from "../timeline.js";
import { transpileUserCode, TranspileError } from "./transpile.js";
import { WORKER_SOURCE } from "./worker-source.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_STDERR_CHARS = 2000;

interface WorkerRpcRequest {
  type: "rpc";
  rpcId: number;
  method: string;
  args: unknown[];
}

interface WorkerImageRef {
  id: string;
  num: number;
  relPath: string;
}

interface WorkerOutputMessage {
  type: "output";
  runId: number;
  hostEpochMs: number;
  text: string;
  images?: WorkerImageRef[];
}

interface WorkerRunResult {
  type: "result";
  runId: number;
  ok: boolean;
  error?: {
    name: string;
    message: string;
    code?: string;
  };
}

type WorkerInbound =
  | { type: "ready" }
  | WorkerRpcRequest
  | WorkerOutputMessage
  | WorkerRunResult;

interface StreamedOutputRecord {
  hostEpochMs: number;
  orderSeq: number;
  text: string;
  images: WorkerImageRef[];
}

function formatErrorWithCode(message: string, code?: string): string {
  const cleanCode = code?.trim();
  const prefix =
    cleanCode && !message.startsWith(`[${cleanCode}]`) ? `[${cleanCode}] ` : "";
  return `${prefix}${message}`;
}

function formatWorkerError(error: { name: string; message: string; code?: string }): string {
  const cleanCode = error.code?.trim();
  if (cleanCode) {
    return formatErrorWithCode(error.message, cleanCode);
  }
  const cleanName = error.name?.trim() || "Error";
  const cleanMsg = error.message ?? "";
  if (!cleanMsg) {
    return cleanName;
  }
  if (cleanName !== "Error" && !cleanMsg.startsWith(`${cleanName}:`)) {
    return `${cleanName}: ${cleanMsg}`;
  }
  return cleanMsg;
}

function isScreenshotWire(
  val: unknown,
): val is {
  __teaImageId: string;
  __teaRelPath?: string;
  page?: string | null;
  app?: string | null;
  width: number;
  height: number;
  format: string;
  savedPath?: string;
} {
  return (
    val !== null &&
    typeof val === "object" &&
    !Array.isArray(val) &&
    typeof (val as { __teaImageId?: unknown }).__teaImageId === "string" &&
    ((val as { __teaImageId: string }).__teaImageId).trim().length > 0
  );
}

function cancelledRunResult(message: string): ToolCallResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `status: error (0.0s)\nerror: ${formatErrorWithCode(message, "timeout")}`,
      },
    ],
  };
}

export interface RunCodeRequest {
  code: string;
  description: string;
  timeoutMs?: number;
}

export function formatSystemReminder(lines: readonly string[]): string {
  if (lines.length === 0) return "";
  return `<system-reminder>\n${lines.map((l) => `- ${l}`).join("\n")}\n</system-reminder>`;
}

export class ReplManager {
  private readonly server: TeaServer;
  private readonly kernel: TeaKernel;
  private child: ChildProcess | null = null;
  private childReady: Promise<void> | null = null;
  private stderrTail = "";
  private nextRunId = 1;
  private nextTraceRunCodeId = 1;
  private runChain: Promise<unknown> = Promise.resolve();
  private stateClearedSinceLastRun = false;
  private resetGeneration = 0;

  private activeRun: {
    runId: number;
    child: ChildProcess;
    scope: KernelRunScope;
    outputs: StreamedOutputRecord[];
    resolve: (res: WorkerRunResult) => void;
    reject: (err: Error, cancelled?: boolean) => void;
  } | null = null;

  constructor(server: TeaServer, kernel: TeaKernel) {
    this.server = server;
    this.kernel = kernel;
  }

  async runCode(req: RunCodeRequest, signal?: AbortSignal): Promise<ToolCallResult> {
    if (signal?.aborted) {
      return cancelledRunResult(
        `tea_run_code cancelled before execution started (${req.description}).`,
      );
    }
    let startedExecution = false;
    const run = this.runChain.then(
      () => {
        startedExecution = true;
        return this.executeSerialized(req, signal);
      },
      () => {
        startedExecution = true;
        return this.executeSerialized(req, signal);
      },
    );
    this.runChain = run.catch(() => {});
    if (!signal) {
      return run;
    }
    return new Promise<ToolCallResult>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        signal.removeEventListener("abort", onQueuedAbort);
      };
      const onQueuedAbort = () => {
        if (settled || startedExecution) return;
        settled = true;
        cleanup();
        resolve(
          cancelledRunResult(
            `tea_run_code cancelled while queued (${req.description}).`,
          ),
        );
      };

      signal.addEventListener("abort", onQueuedAbort, { once: true });
      run.then(
        (res) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(res);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      );
    });
  }

  async reset(signal?: AbortSignal): Promise<{ hadActiveWorker: boolean }> {
    this.resetGeneration += 1;
    const hadWorker = this.child !== null;
    if (this.activeRun) {
      const abortErr = DeviceError.timeout("REPL execution was aborted by tea_reset.");
      this.activeRun.scope.abort(abortErr);
      const pending = this.activeRun;
      this.activeRun = null;
      pending.reject(abortErr, true);
    }
    await this.killWorker();
    const session = this.server.sessions.getActive();
    if (session) {
      await session.serialize(async () => {}, signal).catch(() => {});
    }
    this.stateClearedSinceLastRun = false;
    return { hadActiveWorker: hadWorker };
  }

  async dispose(): Promise<void> {
    this.resetGeneration += 1;
    if (this.activeRun) {
      const abortErr = DeviceError.timeout("REPL shut down.");
      this.activeRun.scope.abort(abortErr);
      const pending = this.activeRun;
      this.activeRun = null;
      pending.reject(abortErr, true);
    }
    await this.killWorker();
  }

  private async ensureWorker(): Promise<ChildProcess> {
    if (this.child && this.child.connected && !this.child.killed) {
      if (this.childReady) await this.childReady;
      return this.child;
    }

    this.stderrTail = "";
    const child = spawn(
      process.execPath,
      ["--no-warnings=ExperimentalWarning", "-e", WORKER_SOURCE],
      {
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        env: {},
      },
    );

    let markReady!: () => void;
    let failReady!: (err: Error) => void;
    const readyPromise = new Promise<void>((res, rej) => {
      markReady = res;
      failReady = rej;
    });

    this.child = child;
    this.childReady = readyPromise;

    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(
        -MAX_STDERR_CHARS,
      );
    });

    child.on("message", (raw: unknown) => {
      const msg = raw as WorkerInbound;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "ready") {
        markReady();
        return;
      }
      if (msg.type === "rpc") {
        void this.handleRpc(child, msg);
        return;
      }
      if (msg.type === "output") {
        if (this.activeRun && this.activeRun.child === child && this.activeRun.runId === msg.runId) {
          const images = Array.isArray(msg.images)
            ? msg.images.filter(
                (item): item is WorkerImageRef =>
                  Boolean(item) &&
                  typeof item.id === "string" &&
                  typeof item.num === "number" &&
                  typeof item.relPath === "string",
              )
            : [];
          this.activeRun.outputs.push({
            hostEpochMs: msg.hostEpochMs,
            orderSeq: this.activeRun.scope.allocateOrderSeq(),
            text: msg.text,
            images,
          });
        }
        return;
      }
      if (msg.type === "result") {
        if (this.activeRun && this.activeRun.child === child && this.activeRun.runId === msg.runId) {
          const pending = this.activeRun;
          this.activeRun = null;
          pending.resolve(msg);
        }
      }
    });

    child.on("exit", (code, signal) => {
      const wasUnexpected = this.child === child;
      if (wasUnexpected) {
        this.child = null;
        this.childReady = null;
        this.stateClearedSinceLastRun = true;
      }
      const detail = this.stderrTail.trim();
      const reason = `REPL worker exited (code=${code ?? "null"}, signal=${signal ?? "null"})${detail ? `: ${detail}` : ""}`;
      failReady(new Error(reason));
      if (this.activeRun && this.activeRun.child === child) {
        this.stateClearedSinceLastRun = true;
        const pending = this.activeRun;
        this.activeRun = null;
        pending.reject(new Error(reason));
      }
    });

    child.on("error", (err) => {
      failReady(err);
      if (this.activeRun && this.activeRun.child === child) {
        this.stateClearedSinceLastRun = true;
        const pending = this.activeRun;
        this.activeRun = null;
        pending.reject(err);
      }
    });

    await readyPromise;
    return child;
  }

  private async killWorker(expectedChild?: ChildProcess): Promise<void> {
    if (expectedChild && this.child !== expectedChild) {
      return;
    }
    const child = this.child;
    this.child = null;
    this.childReady = null;
    if (!child) return;

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      child.once("exit", done);
      try {
        child.kill("SIGKILL");
      } catch {
        done();
      }
      setTimeout(done, 500).unref();
    });
  }

  private async handleRpc(child: ChildProcess, req: WorkerRpcRequest): Promise<void> {
    try {
      const value = await this.kernel.invoke(req.method, req.args);
      if (child.connected) {
        try {
          if (isScreenshotWire(value)) {
            const { __teaImageId, __teaRelPath, ...publicFields } = value;
            child.send(
              {
                type: "rpc_result",
                rpcId: req.rpcId,
                ok: true,
                value: publicFields,
                imageWire: {
                  id: __teaImageId,
                  relPath: __teaRelPath ?? publicFields.savedPath ?? "",
                },
              },
              () => {},
            );
          } else {
            child.send(
              {
                type: "rpc_result",
                rpcId: req.rpcId,
                ok: true,
                value,
              },
              () => {},
            );
          }
        } catch {
          // Ignore synchronous send errors if worker disconnected concurrently
        }
      }
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err && typeof err.code === "string"
          ? err.code
          : undefined;
      if (child.connected) {
        try {
          child.send(
            {
              type: "rpc_result",
              rpcId: req.rpcId,
              ok: false,
              error: {
                name: err instanceof Error ? err.name : "Error",
                message: err instanceof Error ? err.message : String(err),
                ...(code ? { code } : {}),
              },
            },
            () => {},
          );
        } catch {
          // Ignore synchronous send errors if worker disconnected concurrently
        }
      }
    }
  }

  private async executeSerialized(
    req: RunCodeRequest,
    signal?: AbortSignal,
  ): Promise<ToolCallResult> {
    if (signal?.aborted) {
      return cancelledRunResult(
        `tea_run_code cancelled before execution started (${req.description}).`,
      );
    }
    const startedAt = Date.now();
    const timeoutMs = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(100, Math.round(req.timeoutMs ?? DEFAULT_TIMEOUT_MS)),
    );
    const priorStateCleared = this.stateClearedSinceLastRun;
    this.stateClearedSinceLastRun = false;

    const sessionAtStart = this.server.sessions.getActive();
    const traceSession = sessionAtStart && !sessionAtStart.closed ? sessionAtStart : null;
    const traceRunCodeId = traceSession ? this.nextTraceRunCodeId++ : null;
    if (traceSession && traceRunCodeId !== null) {
      traceSession.runDir.appendTrace({
        type: "run_code_start",
        run_code_id: traceRunCodeId,
        description: req.description,
        timeout_ms: timeoutMs,
        code: req.code,
      });
    }

    let compiledJs: string;
    try {
      compiledJs = transpileUserCode(req.code);
    } catch (err) {
      const msg = err instanceof TranspileError || err instanceof Error ? err.message : String(err);
      const durationMs = Date.now() - startedAt;
      const reminders = priorStateCleared
        ? ["Prior REPL runtime state had been cleared; previously declared bindings no longer exist."]
        : [];
      if (traceSession && traceRunCodeId !== null) {
        traceSession.runDir.appendTrace({
          type: "run_code_end",
          run_code_id: traceRunCodeId,
          ok: false,
          duration_ms: durationMs,
          repl_state: priorStateCleared ? "cleared" : "preserved",
          ...(reminders.length > 0 ? { reminders } : {}),
          error: msg,
        });
      }
      const header = `status: error (${formatDurationSec(durationMs)})\nerror: ${msg}`;
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: reminders.length > 0 ? `${header}\n\n${formatSystemReminder(reminders)}` : header,
          },
        ],
      };
    }

    const myGen = this.resetGeneration;
    const scope = this.kernel.beginRun(traceRunCodeId, signal);
    const streamedOutputs: StreamedOutputRecord[] = [];
    let replState: "preserved" | "cleared" = "preserved";
    let cancelled = false;
    let timedOut = false;
    let startedChild: ChildProcess | undefined;

    try {
      const child = await raceWithAbort(this.ensureWorker(), signal, () =>
        DeviceError.timeout(
          `tea_run_code cancelled while starting REPL worker (${req.description}).`,
        ),
      );
      startedChild = child;
      if (this.resetGeneration !== myGen) {
        cancelled = true;
        replState = "cleared";
        const resetErr = DeviceError.timeout(
          `REPL execution was aborted by tea_reset (${req.description}).`,
        );
        scope.abort(resetErr);
        await this.killWorker(child);
        throw resetErr;
      }
      if (signal?.aborted) {
        cancelled = true;
        replState = "cleared";
        if (this.resetGeneration === myGen) {
          this.stateClearedSinceLastRun = true;
        }
        const cancelErr = DeviceError.timeout(
          `tea_run_code cancelled (${req.description}); worker terminated and REPL state cleared.`,
        );
        scope.abort(cancelErr);
        await this.killWorker(child);
        throw cancelErr;
      }
      const runId = this.nextRunId++;

      const result = await new Promise<WorkerRunResult>((resolve, reject) => {
        let settled = false;
        const cleanupWaiters = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onCancel);
        };
        const settleResolve = (res: WorkerRunResult) => {
          if (settled) return;
          settled = true;
          cleanupWaiters();
          resolve(res);
        };
        const settleReject = (err: Error, wasCancelled = false) => {
          if (settled) return;
          settled = true;
          cleanupWaiters();
          if (wasCancelled) cancelled = true;
          replState = "cleared";
          reject(err);
        };
        const onCancel = () => {
          cancelled = true;
          replState = "cleared";
          if (this.resetGeneration === myGen) {
            this.stateClearedSinceLastRun = true;
          }
          const cancelErr = DeviceError.timeout(
            `tea_run_code cancelled (${req.description}); worker terminated and REPL state cleared.`,
          );
          scope.abort(cancelErr);
          if (this.activeRun && this.activeRun.runId === runId) {
            this.activeRun = null;
          }
          void this.killWorker(child).finally(() => {
            settleReject(cancelErr, true);
          });
        };
        const timer = setTimeout(() => {
          timedOut = true;
          replState = "cleared";
          if (this.resetGeneration === myGen) {
            this.stateClearedSinceLastRun = true;
          }
          const timeoutErr = DeviceError.timeout(
            `tea_run_code timed out after ${timeoutMs}ms (${req.description}); worker terminated and REPL state cleared.`,
          );
          scope.abort(timeoutErr);
          if (this.activeRun && this.activeRun.runId === runId) {
            this.activeRun = null;
          }
          void this.killWorker(child).finally(() => {
            settleReject(timeoutErr, false);
          });
        }, timeoutMs);

        if (signal?.aborted) {
          onCancel();
          return;
        }
        signal?.addEventListener("abort", onCancel, { once: true });

        this.activeRun = {
          runId,
          child,
          scope,
          outputs: streamedOutputs,
          resolve: settleResolve,
          reject: settleReject,
        };

        const handleSendFailure = (sendErr: unknown) => {
          const err =
            sendErr instanceof Error
              ? sendErr
              : new Error(`Failed to dispatch run to REPL worker: ${String(sendErr)}`);
          if (this.resetGeneration === myGen) {
            this.stateClearedSinceLastRun = true;
          }
          scope.abort(err);
          if (this.activeRun && this.activeRun.runId === runId) {
            this.activeRun = null;
          }
          void this.killWorker(child).finally(() => {
            settleReject(err, false);
          });
        };

        if (!child.connected) {
          handleSendFailure(new Error("REPL worker IPC channel is not connected."));
          return;
        }
        try {
          child.send(
            { type: "run", runId, compiledJs, platform: traceSession?.platform ?? null },
            (sendErr) => {
              if (sendErr) {
                handleSendFailure(sendErr);
              }
            },
          );
        } catch (sendErr) {
          handleSendFailure(sendErr);
        }
      });

      await this.kernel.finalizeRun(scope);
      const formattedErr =
        !result.ok && result.error
          ? formatWorkerError(result.error)
          : undefined;
      return await this.buildRunResponse({
        ok: result.ok,
        formattedError: formattedErr,
        scope,
        outputs: streamedOutputs,
        replState,
        priorStateCleared,
        startedAt,
        traceSession,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isCancelled = cancelled || Boolean(signal?.aborted) || isAbortLikeError(err);
      if (isCancelled) {
        replState = "cleared";
        if (this.resetGeneration === myGen) {
          this.stateClearedSinceLastRun = true;
        }
        if (startedChild) {
          await this.killWorker(startedChild);
        } else if (this.resetGeneration === myGen) {
          await this.killWorker();
        }
      } else if (this.stateClearedSinceLastRun) {
        replState = "cleared";
      }
      const code =
        err && typeof err === "object" && "code" in err && typeof err.code === "string"
          ? err.code
          : isCancelled || timedOut
            ? "timeout"
            : undefined;
      const formattedErr = formatErrorWithCode(msg, code);
      const isTimedOut = !isCancelled && timedOut;
      this.kernel.flushInFlightAsAborted(scope, code ?? "timeout", formattedErr);
      await this.kernel
        .finalizeRun(scope, { timedOut: isTimedOut, cancelled: isCancelled })
        .catch(() => {});
      return await this.buildRunResponse({
        ok: false,
        formattedError: formattedErr,
        scope,
        outputs: streamedOutputs,
        replState,
        priorStateCleared,
        startedAt,
        traceSession,
      });
    } finally {
      this.kernel.endRun(scope);
    }
  }

  private async buildRunResponse(opts: {
    ok: boolean;
    formattedError?: string;
    scope: KernelRunScope;
    outputs: readonly StreamedOutputRecord[];
    replState: "preserved" | "cleared";
    priorStateCleared: boolean;
    startedAt: number;
    traceSession: ReturnType<TeaServer["sessions"]["getActive"]>;
  }): Promise<ToolCallResult> {
    const {
      ok,
      formattedError,
      scope,
      outputs,
      replState,
      priorStateCleared,
      startedAt,
      traceSession,
    } = opts;
    const durationMs = Date.now() - startedAt;
    const reminders = this.collectReminders(scope, replState, priorStateCleared);

    const clockOffsetMs = scope.session ? scope.session.clockOffsetMs : 0;
    const toDeviceEpoch = (hostMs: number): number =>
      scope.session ? Math.max(0, Math.round(hostMs + clockOffsetMs)) : hostMs;

    const entries: RunTimelineEntry[] = [];
    for (const call of scope.calls) {
      if (call.kind === "action") {
        entries.push({
          kind: "action",
          epochMs: toDeviceEpoch(call.hostEpochMs),
          orderSeq: call.orderSeq,
          label: call.label,
          ok: call.ok,
          ...(call.errorCode !== undefined ? { errorCode: call.errorCode } : {}),
          ...(call.warning !== undefined ? { warning: call.warning } : {}),
          durationMs: call.durationMs,
        });
      } else {
        entries.push({
          kind: "call",
          epochMs: toDeviceEpoch(call.hostEpochMs),
          orderSeq: call.orderSeq,
          op: call.op,
          detail: call.detail,
          ...(call.durationMs !== undefined ? { durationMs: call.durationMs } : {}),
        });
      }
    }
    const outputImagesBySeq = new Map<number, WorkerImageRef[]>();
    for (const out of outputs) {
      outputImagesBySeq.set(out.orderSeq, out.images);
      entries.push({
        kind: "inspect",
        epochMs: toDeviceEpoch(out.hostEpochMs),
        orderSeq: out.orderSeq,
        text: out.text,
      });
    }
    scope.deviceEvents.forEach((ev, idx) => {
      entries.push({
        kind: "device",
        epochMs: ev.epochMs,
        orderSeq: 1_000_000 + idx,
        event: ev,
      });
    });

    const sorted = collapseRunTimelineEntries(sortRunTimelineEntries(entries));
    const anchorMs = resolveTimelineAnchorMs(sorted, toDeviceEpoch(scope.runStartHostMs));

    const shotSession =
      scope.session && !scope.session.closed
        ? scope.session
        : this.server.sessions.getActive();
    const attachedImageIds = new Set<string>();
    const unavailableById = new Map<string, string>();
    const inspectedImagesRel: string[] = [];
    const inspectedTextLines: string[] = [];

    const content: ToolContentBlock[] = [];
    const currentLines: string[] = [
      `status: ${ok ? "ok" : "error"} (${formatDurationSec(durationMs)})`,
    ];
    if (!ok && formattedError !== undefined) {
      currentLines.push(`error: ${formattedError}`);
    }

    const flushLines = () => {
      if (currentLines.length === 0) return;
      content.push({ type: "text", text: currentLines.join("\n") });
      currentLines.length = 0;
    };

    if (sorted.length > 0) {
      currentLines.push("", "timeline:");
      for (const entry of sorted) {
        const ts = formatTimelineDelta(anchorMs, entry.epochMs);
        if (entry.kind === "inspect") {
          const entryImages: ImageContent[] = [];
          const refs = outputImagesBySeq.get(entry.orderSeq) ?? [];
          const resolvedText = await this.resolveInspectImages(
            entry.text,
            refs,
            shotSession,
            attachedImageIds,
            unavailableById,
            entryImages,
            inspectedImagesRel,
          );
          inspectedTextLines.push(resolvedText);
          currentLines.push(formatRunTimelineEntry(ts, { ...entry, text: resolvedText }));
          if (entryImages.length > 0) {
            flushLines();
            content.push(...entryImages);
          }
        } else {
          currentLines.push(formatRunTimelineEntry(ts, entry));
        }
      }
    }

    if (reminders.length > 0) {
      if (currentLines.length > 0) {
        currentLines.push("");
      }
      currentLines.push(formatSystemReminder(reminders));
    }

    flushLines();

    if (traceSession && !traceSession.closed && scope.runCodeId !== null) {
      traceSession.runDir.appendTrace({
        type: "run_code_end",
        run_code_id: scope.runCodeId,
        ok,
        duration_ms: durationMs,
        repl_state: replState,
        ...(inspectedTextLines.length > 0 ? { inspected_text: inspectedTextLines } : {}),
        ...(inspectedImagesRel.length > 0 ? { inspected_images: inspectedImagesRel } : {}),
        ...(reminders.length > 0 ? { reminders } : {}),
        ...(formattedError ? { error: formattedError } : {}),
      });
    }

    return {
      isError: !ok,
      content,
    };
  }

  private async resolveInspectImages(
    rawText: string,
    refs: readonly WorkerImageRef[],
    shotSession: ReturnType<TeaServer["sessions"]["getActive"]>,
    attachedImageIds: Set<string>,
    unavailableById: Map<string, string>,
    entryImages: ImageContent[],
    inspectedImagesRel: string[],
  ): Promise<string> {
    if (refs.length === 0) {
      return rawText;
    }
    let resolvedText = rawText;
    for (const ref of refs) {
      const token = `[image ${ref.num}: ${ref.relPath}]`;
      const prevUnavailable = unavailableById.get(ref.id);
      if (prevUnavailable !== undefined) {
        resolvedText = resolvedText.replaceAll(token, prevUnavailable);
        continue;
      }
      if (attachedImageIds.has(ref.id)) {
        continue;
      }
      const issued = shotSession?.getIssuedShot(ref.id);
      if (!issued) {
        const msg = `[image unavailable: unknown or expired screenshot handle (${ref.id})]`;
        unavailableById.set(ref.id, msg);
        resolvedText = resolvedText.replaceAll(token, msg);
        continue;
      }
      try {
        const bytes = await readFile(issued.savedPath);
        attachedImageIds.add(ref.id);
        entryImages.push({
          type: "image",
          data: bytes.toString("base64"),
          mimeType: issued.mimeType,
        });
        inspectedImagesRel.push(issued.runRelPath);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const msg = `[image unavailable: ${issued.relPath} (${errMsg})]`;
        unavailableById.set(ref.id, msg);
        resolvedText = resolvedText.replaceAll(token, msg);
      }
    }
    return resolvedText;
  }

  private collectReminders(
    scope: KernelRunScope,
    replState: "preserved" | "cleared",
    priorStateCleared: boolean,
  ): string[] {
    const reminders: string[] = [];

    for (const c of scope.crashes) {
      reminders.push(`Crash detected during run: ${c}`);
    }
    for (const a of scope.anrs) {
      reminders.push(`ANR detected during run: ${a}`);
    }
    for (const w of scope.watchdogs) {
      reminders.push(`Watchdog termination detected during run: ${w}`);
    }

    if (scope.userInteractionCount > 0) {
      reminders.push(
        "Manual user interaction was detected on the device; the UI or app state may have changed — verify the current state before relying on earlier observations.",
      );
    }

    if (scope.uiTreeThrottleCount > 0) {
      const minMs = scope.uiTreeThrottleMinIntervalMs;
      if (scope.uiTreeThrottleCount === 1) {
        reminders.push(
          `uiTree() was throttled (minimum interval ${minMs}ms, waited ${scope.uiTreeThrottleTotalMs}ms); avoid back-to-back uiTree() calls.`,
        );
      } else {
        reminders.push(
          `uiTree() was throttled ${scope.uiTreeThrottleCount} times (minimum interval ${minMs}ms, waited ${formatDelaySec(scope.uiTreeThrottleTotalMs)} total); avoid tight-polling uiTree().`,
        );
      }
    }

    if (replState === "cleared" || priorStateCleared) {
      reminders.push(
        "REPL runtime state was cleared (timeout or worker termination); re-declare variables needed for subsequent calls.",
      );
    }

    return reminders;
  }
}
