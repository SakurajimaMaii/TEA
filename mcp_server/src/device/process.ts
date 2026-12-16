import { execFile as nodeExecFile, spawn as nodeSpawn } from "node:child_process";
import net from "node:net";
import { currentAbortSignal, isAbortLikeError } from "../abort.js";
import { DeviceError } from "./types.js";

const RUNNER_SIGKILL_GRACE_MS = 2000;
const RUNNER_SIGKILL_FALLBACK_MS = 1000;

export interface SpawnedProcess {
  pid?: number;
  killed?: boolean;
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on?(event: "exit" | "error", listener: (...args: unknown[]) => void): this;
  once?(event: "exit" | "error", listener: (...args: unknown[]) => void): this;
  removeListener?(event: "exit" | "error", listener: (...args: unknown[]) => void): this;
  stdout?: NodeJS.ReadableStream | null;
  stderr?: NodeJS.ReadableStream | null;
}

export type IosSpawnedProcess = SpawnedProcess;

export interface ExecFileOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
  input?: string | Buffer;
  encoding?: "utf8" | "buffer";
  signal?: AbortSignal;
}

export interface ExecFileResult {
  success: boolean;
  stdout: string | Buffer;
  stderr: string;
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  opts?: ExecFileOptions,
) => Promise<ExecFileResult>;

export interface SpawnOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: "ignore" | "pipe" | Array<"ignore" | "pipe">;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  opts?: SpawnOptions,
) => SpawnedProcess;

export interface FsStatLike {
  isFile(): boolean;
  isDirectory(): boolean;
  mtimeMs: number;
}

export interface FsOps {
  readDir: (dirPath: string) => Promise<string[]>;
  readFile: (filePath: string, encoding?: BufferEncoding) => Promise<string | Buffer>;
  stat: (filePath: string) => Promise<FsStatLike>;
}

export function defaultExecFile(
  file: string,
  args: readonly string[],
  opts: ExecFileOptions = {},
): Promise<ExecFileResult> {
  const signal = opts.signal ?? currentAbortSignal();
  if (signal?.aborted) {
    return Promise.reject(DeviceError.timeout("Device command cancelled."));
  }
  const timeoutMs = opts.timeout ?? 15_000;
  const encoding = opts.encoding ?? "utf8";
  return new Promise<ExecFileResult>((resolve, reject) => {
    const child = nodeExecFile(
      file,
      [...args],
      {
        cwd: opts.cwd,
        env: opts.env,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
        encoding: encoding === "buffer" ? "buffer" : "utf8",
        signal,
      },
      (error, stdout, stderr) => {
        const stderrText = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : (stderr ?? "");
        if (error) {
          if (signal?.aborted || isAbortLikeError(error)) {
            reject(DeviceError.timeout("Device command cancelled."));
            return;
          }
          const errAny = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
          if (errAny.killed && errAny.signal === "SIGKILL") {
            const subcmd = args
              .slice(0, 2)
              .filter((arg) => /^[A-Za-z0-9_.-]+$/.test(arg))
              .join(" ");
            reject(
              DeviceError.timeout(
                `Command ${subcmd ? `${file} ${subcmd}` : file} timed out after ${timeoutMs} ms.`,
              ),
            );
            return;
          }
          if (typeof errAny.code === "number") {
            resolve({
              success: false,
              stdout: stdout ?? (encoding === "buffer" ? Buffer.alloc(0) : ""),
              stderr: stderrText,
            });
            return;
          }
          reject(new Error(error.message));
          return;
        }
        resolve({
          success: true,
          stdout: stdout ?? (encoding === "buffer" ? Buffer.alloc(0) : ""),
          stderr: stderrText,
        });
      },
    );
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(opts.input);
    }
  });
}

export function defaultSpawn(
  command: string,
  args: readonly string[],
  opts?: SpawnOptions,
): SpawnedProcess {
  return nodeSpawn(command, [...args], {
    cwd: opts?.cwd,
    env: opts?.env,
    stdio: opts?.stdio ?? ["ignore", "pipe", "pipe"],
  }) as SpawnedProcess;
}

export async function defaultAllocatePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate loopback TCP port.")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function hasProcessExited(proc: SpawnedProcess): boolean {
  return (
    (proc.exitCode !== null && proc.exitCode !== undefined) ||
    (proc.signalCode !== null && proc.signalCode !== undefined)
  );
}

export async function terminateRunner(proc: SpawnedProcess | undefined): Promise<void> {
  if (!proc || hasProcessExited(proc)) return;

  let exited = false;
  let wake: (() => void) | null = null;
  const onExit = () => {
    exited = true;
    wake?.();
  };
  proc.once?.("exit", onExit);

  const signalAndWait = (signal: NodeJS.Signals, timeoutMs: number): Promise<boolean> => {
    try {
      proc.kill(signal);
    } catch {
      // Best-effort cleanup
    }
    if (exited || hasProcessExited(proc)) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (didExit: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (wake === onWake) wake = null;
        resolve(didExit);
      };
      const onWake = () => finish(true);
      wake = onWake;
      const timer = setTimeout(() => finish(exited || hasProcessExited(proc)), timeoutMs);
      timer.unref?.();
    });
  };

  try {
    if (await signalAndWait("SIGTERM", RUNNER_SIGKILL_GRACE_MS)) return;
    await signalAndWait("SIGKILL", RUNNER_SIGKILL_FALLBACK_MS);
  } finally {
    wake = null;
    proc.removeListener?.("exit", onExit);
  }
}

export function asTextOutput(val: string | Buffer): string {
  return Buffer.isBuffer(val) ? val.toString("utf8") : val;
}

export function asRecord(val: unknown): Record<string, unknown> | null {
  if (!val || typeof val !== "object" || Array.isArray(val)) return null;
  return val as Record<string, unknown>;
}

export function nonEmptyString(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function execFailureDetail(out: ExecFileResult, fallback: string): string {
  const err = out.stderr.trim();
  if (err) return err;
  const std = asTextOutput(out.stdout).trim();
  return std || fallback;
}
