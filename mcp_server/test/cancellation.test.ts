import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  Client,
  InMemoryTransport,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/client";
import { currentAbortSignal, runWithAbortSignal } from "../src/abort.js";
import { AndroidConnection, AndroidProvider } from "../src/device/android.js";
import {
  AnrReport,
  Connection,
  CrashReport,
  DeviceError,
  DeviceProvider,
  EnvBaseline,
  PrepareResult,
  UiSignals,
} from "../src/device/types.js";
import { SERVER_INSTRUCTIONS } from "../src/guidance.js";
import { createTeaMcpServer } from "../src/mcp.js";
import { RunDir } from "../src/run-dir.js";
import { TeaServer } from "../src/server.js";
import { Session, SessionManager } from "../src/session.js";
import { createDirectToolHandlers } from "./helpers/tea-tools.js";
import { TimelineEvent } from "../src/timeline.js";

function createTestWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tea-cancel-test-"));
}

async function waitForFile(filePath: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for sentinel file: ${filePath}`);
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (val: T) => void;
} {
  let resolve!: (val: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createAbortAwareProvider(opts?: {
  onPrepare?: (signal: AbortSignal | undefined) => Promise<void>;
  onTree?: (signal: AbortSignal | undefined) => Promise<string>;
  onPerform?: (signal: AbortSignal | undefined) => Promise<string>;
}): DeviceProvider {
  const conn: Connection = { serial: "CANCEL-DEV", token: "tok" };
  return {
    platform: "android",
    capabilities: () => ({
      platform: "android",
      supportedKeys: ["home", "enter", "backspace", "paste", "back", "recents", "notifications"],
      supportsAppEntry: true,
      supportsInputAppend: true,
      supportsElementRef: false,
    }),
    async prepare(): Promise<PrepareResult> {
      const sig = currentAbortSignal();
      if (sig?.aborted) throw DeviceError.timeout("Preflight cancelled.");
      if (opts?.onPrepare) {
        await opts.onPrepare(sig);
      }
      if (sig?.aborted) throw DeviceError.timeout("Preflight cancelled.");
      return { connection: conn, warnings: [] };
    },
    async deviceEpochMs(): Promise<number> {
      return Date.now();
    },
    async page(): Promise<string | null> {
      return "com.demo/.MainActivity";
    },
    async tree(): Promise<{ tree: string }> {
      const sig = currentAbortSignal();
      if (sig?.aborted) throw DeviceError.timeout("Request /tree cancelled.");
      if (opts?.onTree) return { tree: await opts.onTree(sig) };
      return { tree: '[1080x2400 rotation=0]\n- TextView text="Ready" [0,0][100,100]' };
    },
    async perform(): Promise<string> {
      const sig = currentAbortSignal();
      if (sig?.aborted) throw DeviceError.timeout("Request cancelled.");
      if (opts?.onPerform) return opts.onPerform(sig);
      return "dispatched";
    },
    async shot() {
      return {
        bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        meta: { width: 1080, height: 2400, format: "png" },
      };
    },
    async launch(): Promise<string> {
      return "com.demo/.MainActivity";
    },
    async stop(): Promise<void> {},
    async openUrl(_c: Connection, url: string): Promise<string> {
      return url;
    },
    async setClipboard(_c: Connection, t: string): Promise<string> {
      return t;
    },
    async pressKey(_c: Connection, k: string): Promise<string> {
      return k;
    },
    async apps() {
      return [{ name: "Demo", appId: "com.demo" }];
    },
    async pollCrashes() {
      return { reports: [] as CrashReport[], maxEpochMs: null };
    },
    async pollSystemEvents(_c: Connection, _since: number, _tracked: Set<string>, _page: string | null, env: EnvBaseline) {
      return {
        events: [] as TimelineEvent[],
        anrs: [] as AnrReport[],
        maxEpochMs: null,
        updatedEnv: env,
        discoveredPackages: [],
      };
    },
    async waitTransient() {
      return { matched: false, timedOut: true, elapsedMs: 10 };
    },
    async uiSignals(): Promise<UiSignals> {
      return {
        nowEpochMs: Date.now(),
        keyboardVisible: false,
        events: [],
      };
    },
  };
}

function readTraceRows(traceAbsPath: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(traceAbsPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function textOf(res: unknown): string {
  const content =
    res && typeof res === "object" && "content" in res
      ? (res as { content?: unknown }).content
      : undefined;
  const blocks = (Array.isArray(content) ? content : []) as Array<{ type: string; text?: string }>;
  return blocks
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("\n");
}

function extractTraceRel(preflightRes: { content?: unknown }): string {
  const m = textOf(preflightRes).match(/^Trace log: (.+)$/m);
  if (!m?.[1]) throw new Error(`Trace log line not found in preflight output:\n${textOf(preflightRes)}`);
  return m[1].trim();
}

describe("end-to-end cancellation, queuing, and error formatting", () => {
  it("aborts in-flight AndroidProvider HTTP fetch promptly via AbortSignal", async () => {
    const provider = new AndroidProvider("adb");
    const conn: AndroidConnection = { serial: "SER1", token: "TOK", port: 41888, sdkInt: 34 };
    const originalFetch = globalThis.fetch;
    let seenSignal: AbortSignal | undefined;
    const fetchEntered = createDeferred();

    vi.stubGlobal("fetch", (_input: string | URL | Request, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;
      fetchEntered.resolve();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })),
          { once: true },
        );
      });
    });

    try {
      const ac = new AbortController();
      const pending = runWithAbortSignal(ac.signal, () => provider.tree(conn));
      await fetchEntered.promise;
      const cancelAt = Date.now();
      ac.abort(new Error("user cancelled"));

      await expect(pending).rejects.toMatchObject({
        name: "DeviceError",
        kind: "timeout",
        code: "timeout",
      });
      expect(Date.now() - cancelAt).toBeLessThan(500);
      expect(seenSignal?.aborted).toBe(true);
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("kills hanging adb subprocesses immediately on AbortSignal in openUrl and adbScreencap", async () => {
    const tmp = createTestWorkspace();
    try {
      const sentinel1 = path.join(tmp, "adb1.started");
      const adbScript = path.join(tmp, "fake-adb.sh");
      fs.writeFileSync(
        adbScript,
        `#!/bin/sh\ntouch "$TEA_SENTINEL"\nsleep 30\n`,
        { mode: 0o755 },
      );
      const prevSentinel = process.env.TEA_SENTINEL;
      process.env.TEA_SENTINEL = sentinel1;
      const provider = new AndroidProvider(adbScript);
      const conn: AndroidConnection = { serial: "SER1", token: "TOK", port: 41888, sdkInt: 28 };

      try {
        const ac1 = new AbortController();
        const openUrlPromise = runWithAbortSignal(ac1.signal, () =>
          provider.openUrl(conn, "https://example.com"),
        );
        openUrlPromise.catch(() => {});
        await waitForFile(sentinel1);
        const t1 = Date.now();
        ac1.abort();
        await expect(openUrlPromise).rejects.toMatchObject({
          name: "DeviceError",
          kind: "timeout",
          code: "timeout",
        });
        expect(Date.now() - t1).toBeLessThan(1500);

        const sentinel2 = path.join(tmp, "adb2.started");
        process.env.TEA_SENTINEL = sentinel2;
        const ac2 = new AbortController();
        const shotPromise = runWithAbortSignal(ac2.signal, () =>
          provider.adbScreencap(conn.serial),
        );
        shotPromise.catch(() => {});
        await waitForFile(sentinel2);
        const t2 = Date.now();
        ac2.abort();
        await expect(shotPromise).rejects.toMatchObject({
          name: "DeviceError",
          kind: "timeout",
          code: "timeout",
        });
        expect(Date.now() - t2).toBeLessThan(1500);
      } finally {
        if (prevSentinel === undefined) delete process.env.TEA_SENTINEL;
        else process.env.TEA_SENTINEL = prevSentinel;
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("aborts preflight both before start and mid-prepare without leaving an active session", async () => {
    const tmp = createTestWorkspace();
    let prepareEntered = createDeferred();
    const provider = createAbortAwareProvider({
      onPrepare: (sig) => {
        prepareEntered.resolve();
        return new Promise<void>((_resolve, reject) => {
          sig?.addEventListener("abort", () => reject(DeviceError.timeout("Preflight cancelled.")), {
            once: true,
          });
        });
      },
    });
    const server = new TeaServer({
      sessions: new SessionManager(() => provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const preAborted = new AbortController();
      preAborted.abort();
      const preRes = await tools.get("preflight")!(
        { platform: "android", goal: "Cancelled before start", workspace_root: tmp },
        preAborted.signal,
      );
      expect(preRes.isError).toBe(true);
      expect((preRes.content[0] as { text: string }).text).toContain("[timeout]");
      expect(server.sessions.getActive()).toBeNull();

      prepareEntered = createDeferred();
      const midAc = new AbortController();
      const midPromise = tools.get("preflight")!(
        { platform: "android", goal: "Cancelled mid-prepare", workspace_root: tmp },
        midAc.signal,
      );
      await prepareEntered.promise;
      const cancelAt = Date.now();
      midAc.abort();
      const midRes = await midPromise;
      expect(Date.now() - cancelAt).toBeLessThan(500);
      expect(midRes.isError).toBe(true);
      expect((midRes.content[0] as { text: string }).text).toContain("[timeout]");
      expect(server.sessions.getActive()).toBeNull();
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("cancels queued Session.serialize waiters immediately without dropping mutex ordering for subsequent callers", async () => {
    const tmp = createTestWorkspace();
    try {
      const provider = createAbortAwareProvider();
      const runDir = RunDir.create(tmp);
      const session = new Session({
        id: "s1",
        platform: "android",
        provider,
        connection: { serial: "SER1", token: "tok" },
        runDir,
        goal: "queue cancel",
        trackedPackages: new Set(),
        epochMs: Date.now(),
        warnings: [],
      });

      const order: string[] = [];
      const releaseFirst = createDeferred();
      const op1Started = createDeferred();
      void session.serialize(async () => {
        order.push("op1:start");
        op1Started.resolve();
        await releaseFirst.promise;
        order.push("op1:end");
        return "op1";
      });
      await op1Started.promise;

      const ac2 = new AbortController();
      let op2Ran = false;
      const op2Promise = session.serialize(async () => {
        op2Ran = true;
        order.push("op2");
        return "op2";
      }, ac2.signal);

      const op3Promise = session.serialize(async () => {
        order.push("op3");
        return "op3";
      });

      const cancelAt = Date.now();
      ac2.abort();
      await expect(op2Promise).rejects.toMatchObject({ kind: "timeout" });
      expect(Date.now() - cancelAt).toBeLessThan(100);
      expect(op2Ran).toBe(false);

      releaseFirst.resolve();
      await expect(op3Promise).resolves.toBe("op3");
      expect(op2Ran).toBe(false);
      expect(order).toEqual(["op1:start", "op1:end", "op3"]);
      session.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("cancels queued tea_run_code without killing the running worker, preserves REPL state, and keeps trace clean", async () => {
    const tmp = createTestWorkspace();
    const enteredTree = createDeferred();
    const releaseTree = createDeferred<string>();
    const provider = createAbortAwareProvider({
      onTree: async () => {
        enteredTree.resolve();
        return releaseTree.promise;
      },
    });
    const server = new TeaServer({
      sessions: new SessionManager(() => provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Queued cancellation preserves active worker",
        workspace_root: tmp,
      });
      const traceAbs = path.join(tmp, extractTraceRel(pre));

      await tools.get("tea_run_code")!({
        description: "Bind persisted state",
        code: `const survived = "intact"; inspect(survived);`,
      });

      const acQueued = new AbortController();
      const slowRun = tools.get("tea_run_code")!({
        description: "Active run holding device",
        code: `await tea.uiTree(); inspect(survived);`,
      });
      await enteredTree.promise;

      const queuedStarted = Date.now();
      const queuedRun = tools.get("tea_run_code")!(
        {
          description: "Queued run to cancel",
          code: `const shouldNeverExist = 42; inspect(shouldNeverExist);`,
        },
        acQueued.signal,
      );

      acQueued.abort();
      const queuedRes = await queuedRun;
      expect(Date.now() - queuedStarted).toBeLessThan(150);
      expect(queuedRes.isError).toBe(true);
      expect((queuedRes.content[0] as { text: string }).text).toMatch(
        /^status: error \(\d+\.\ds\)\nerror: \[timeout\]/,
      );

      releaseTree.resolve('[1080x2400 rotation=0]\n- TextView text="OK" [0,0][100,100]');
      const slowRes = await slowRun;
      expect(slowRes.isError).toBe(false);
      expect(textOf(slowRes)).toContain("inspect               intact");

      const afterRes = await tools.get("tea_run_code")!({
        description: "Confirm queued code never ran and state is preserved",
        code: `inspect({ survived, qType: typeof shouldNeverExist });`,
      });
      expect(afterRes.isError).toBe(false);
      expect("structuredContent" in afterRes).toBe(false);
      const outStr = textOf(afterRes);
      expect(outStr).not.toContain("cleared");
      expect(outStr).toContain("survived: 'intact'");
      expect(outStr).toContain("qType: 'undefined'");

      const traceRows = readTraceRows(traceAbs);
      expect(
        traceRows.some((r) => r.description === "Queued run to cancel"),
      ).toBe(false);
    } finally {
      releaseTree.resolve('[1080x2400 rotation=0]');
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("aborts in-flight tea_run_code awaiting hung device RPC immediately, clears REPL cleanly, and unblocks tea_reset", async () => {
    const tmp = createTestWorkspace();
    let treeAbortCount = 0;
    let enteredTree = createDeferred();
    const provider = createAbortAwareProvider({
      onTree: (sig) => {
        enteredTree.resolve();
        return new Promise<string>((_resolve, reject) => {
          sig?.addEventListener(
            "abort",
            () => {
              treeAbortCount += 1;
              reject(DeviceError.timeout("Request /tree cancelled."));
            },
            { once: true },
          );
        });
      },
    });
    const server = new TeaServer({
      sessions: new SessionManager(() => provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Mid-flight RPC abort and reset",
        workspace_root: tmp,
      });
      const traceAbs = path.join(tmp, extractTraceRel(pre));

      await tools.get("tea_run_code")!({
        description: "Set variable before abort",
        code: `const beforeAbort = "hello"; inspect(beforeAbort);`,
      });

      // 1. Mid-flight MCP AbortSignal cancels hung tea.uiTree()
      enteredTree = createDeferred();
      const ac = new AbortController();
      const midRun = tools.get("tea_run_code")!(
        {
          description: "Hung uiTree waiting on device",
          timeout_ms: 10_000,
          code: `await tea.uiTree(); inspect("unreachable");`,
        },
        ac.signal,
      );
      await enteredTree.promise;
      const cancelAt = Date.now();
      ac.abort();
      const midRes = await midRun;
      expect(Date.now() - cancelAt).toBeLessThan(1000);
      expect(midRes.isError).toBe(true);
      const midText = (midRes.content[0] as { text: string }).text;
      expect(midText).toMatch(/^status: error \(\d+\.\ds\)\nerror: \[timeout\]/);
      expect(midText).not.toContain("[timeout] [timeout]");
      expect(midText).toContain("timeline:");
      expect(midText).toContain("uiTree                error timeout");
      expect(midText).toContain("cleared");
      expect(treeAbortCount).toBe(1);
      const traceAfterMid = readTraceRows(traceAbs);
      const midTreeIdx = traceAfterMid.findIndex(
        (r) => r.type === "observe" && r.op === "uiTree" && r.ok === false && r.error_code === "timeout",
      );
      const midEndIdx = traceAfterMid.findIndex(
        (r) => r.type === "run_code_end" && r.ok === false,
      );
      expect(midTreeIdx).toBeGreaterThanOrEqual(0);
      expect(midEndIdx).toBeGreaterThan(midTreeIdx);

      const postCancel = await tools.get("tea_run_code")!({
        description: "Verify prior_state_cleared reminder and recovery",
        code: `inspect(typeof beforeAbort);`,
      });
      expect(postCancel.isError).toBe(false);
      const postCancelText = textOf(postCancel);
      expect(postCancelText).toContain("inspect               undefined");
      expect(postCancelText).toContain("<system-reminder>");
      expect(postCancelText).toContain("cleared");

      // 2. tea_reset while another tea_run_code is hung in provider.tree()
      enteredTree = createDeferred();
      const hungRun = tools.get("tea_run_code")!({
        description: "Hung uiTree unblocked by tea_reset",
        timeout_ms: 10_000,
        code: `await tea.uiTree();`,
      });
      await enteredTree.promise;
      const tReset = Date.now();
      const [resetRes, hungRes] = await Promise.all([
        tools.get("tea_reset")!({}),
        hungRun,
      ]);
      expect(Date.now() - tReset).toBeLessThan(1200);
      expect(resetRes.isError).not.toBe(true);
      expect("structuredContent" in resetRes).toBe(false);
      expect(textOf(resetRes)).toContain("status: reset");
      expect(textOf(resetRes)).toContain("active_session_preserved: true");
      expect(textOf(resetRes)).toContain("had_active_worker: true");
      expect(hungRes.isError).toBe(true);
      expect(treeAbortCount).toBe(2);

      // P1-A4: Next run after explicit tea_reset MUST NOT emit spurious REPL-cleared reminder
      const afterExplicitReset = await tools.get("tea_run_code")!({
        description: "Verify no spurious cleared reminder after explicit tea_reset",
        code: `inspect("clean-after-reset");`,
      });
      expect(afterExplicitReset.isError).toBe(false);
      const afterResetText = textOf(afterExplicitReset);
      expect(afterResetText).toContain("inspect               clean-after-reset");
      expect(afterResetText).not.toContain("REPL runtime state was cleared");
      expect(afterResetText).not.toContain("<system-reminder>");

      const traceRows = readTraceRows(traceAbs);
      const ended = traceRows.filter((r) => r.type === "run_code_end" && r.ok === false);
      expect(ended.length).toBeGreaterThanOrEqual(2);
      for (const endRow of ended) {
        expect(endRow.repl_state).toBe("cleared");
        expect(
          traceRows.some(
            (r) =>
              Number(r.seq) > Number(endRow.seq) &&
              r.run_code_id === endRow.run_code_id &&
              r.type === "observe",
          ),
        ).toBe(false);
      }
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("cancels landing during slow device teardown without closing session or clearing REPL", async () => {
    const tmp = createTestWorkspace();
    const landingStarted = createDeferred<void>();

    const provider = createAbortAwareProvider({
      onPerform: async (sig) => {
        landingStarted.resolve();
        await new Promise<void>((_, reject) => {
          if (sig?.aborted) {
            reject(DeviceError.timeout("landing cancelled."));
            return;
          }
          sig?.addEventListener(
            "abort",
            () => reject(DeviceError.timeout("landing cancelled.")),
            { once: true },
          );
        });
        return "dispatched";
      },
    });
    const server = new TeaServer({
      sessions: new SessionManager(() => provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      await tools.get("preflight")!({
        platform: "android",
        goal: "Landing teardown cancel keeps session alive",
        workspace_root: tmp,
      });

      await tools.get("tea_run_code")!({
        description: "Set variable before cancelled landing",
        code: `const stillHere = "kept"; inspect(stillHere);`,
      });

      const ac = new AbortController();
      const landPromise = tools.get("landing")!(
        { reason: "completed", note: "Try landing" },
        ac.signal,
      );
      await landingStarted.promise;
      const cancelAt = Date.now();
      ac.abort();
      const landRes = await landPromise;
      expect(Date.now() - cancelAt).toBeLessThan(1500);
      expect(landRes.isError).toBe(true);
      expect((landRes.content[0] as { text: string }).text).toContain("[timeout]");

      expect(server.sessions.getActive()).not.toBeNull();
      const checkRepl = await tools.get("tea_run_code")!({
        description: "Verify REPL intact after cancelled landing",
        code: `inspect(stillHere);`,
      });
      expect(checkRepl.isError).toBe(false);
      expect(textOf(checkRepl)).toContain("inspect               kept");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("never duplicates [code] prefix in error text or trace.jsonl when kernel throws coded DeviceErrors", async () => {
    const tmp = createTestWorkspace();
    const provider = createAbortAwareProvider({
      onPerform: async () => {
        throw DeviceError.failure("element_not_found", 'No element matches match_text="Missing".');
      },
    });
    const server = new TeaServer({
      sessions: new SessionManager(() => provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre = await tools.get("preflight")!({
        platform: "android",
        goal: "Verify single [code] prefix",
        workspace_root: tmp,
      });
      const traceAbs = path.join(tmp, extractTraceRel(pre));

      const res = await tools.get("tea_run_code")!({
        description: "Uncaught kernel error preserves single bracketed code",
        code: `await tea.click({ matchText: "Missing" });`,
      });
      expect(res.isError).toBe(true);
      const errText = (res.content[0] as { text: string }).text;
      expect(errText).toMatch(/^status: error \(\d+\.\ds\)\nerror: \[element_not_found\] op=click/);
      expect(errText).not.toContain("[element_not_found] [element_not_found]");
      expect(errText).toContain('>>> click(text="Missing")  error element_not_found');

      const rows = readTraceRows(traceAbs);
      const endRow = rows.findLast((r) => r.type === "run_code_end") as
        | Record<string, unknown>
        | undefined;
      expect(endRow).toBeDefined();
      expect(String(endRow!.error)).toMatch(/^\[element_not_found\] op=click/);
      expect(String(endRow!.error)).not.toContain("[element_not_found] [element_not_found]");
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles real MCP notifications/cancelled, listTools platform-neutrality check, and transport close via InMemoryTransport", async () => {
    const tmp = createTestWorkspace();
    const enteredTree = createDeferred();
    const provider = createAbortAwareProvider({
      onTree: (sig) => {
        enteredTree.resolve();
        return new Promise<string>((_resolve, reject) => {
          sig?.addEventListener("abort", () => reject(DeviceError.timeout("cancelled")), {
            once: true,
          });
        });
      },
    });
    const tea = new TeaServer({
      sessions: new SessionManager(() => provider),
    });
    const { server } = createTeaMcpServer(tea);
    const client = new Client({ name: "cancel-test-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    try {
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);

      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual([
        "preflight",
        "landing",
        "tea_get_api_reference",
        "tea_run_code",
        "tea_reset",
      ]);
      expect(SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(600);
      for (const t of listed.tools) {
        const schemaJson = JSON.stringify({ description: t.description, inputSchema: t.inputSchema });
        expect(schemaJson).not.toMatch(/\badb\b|uiautomator|accessibilityservice/i);
        expect(schemaJson).not.toMatch(/waitForDelay|waitForText/);
      }

      const preRes = await client.callTool({
        name: "preflight",
        arguments: {
          platform: "android",
          goal: "Protocol cancellation and close",
          workspace_root: tmp,
        },
      });
      expect(preRes.isError).not.toBe(true);
      expect(tea.sessions.getActive()).not.toBeNull();

      const ac = new AbortController();
      const hangPromise = client.callTool(
        {
          name: "tea_run_code",
          arguments: {
            description: "Hang on uiTree until MCP notification cancels",
            timeout_ms: 10_000,
            code: `const marker = 1; await tea.uiTree();`,
          },
        },
        { signal: ac.signal },
      );
      await enteredTree.promise;
      const cancelAt = Date.now();
      ac.abort("stop now");
      await expect(hangPromise).rejects.toThrow();
      expect(Date.now() - cancelAt).toBeLessThan(1000);

      const nextRes = await client.callTool({
        name: "tea_run_code",
        arguments: {
          description: "Verify worker restarted cleanly after MCP cancel",
          code: `inspect(typeof marker);`,
        },
      });
      expect(nextRes.isError).not.toBe(true);
      expect(nextRes.structuredContent).toBeUndefined();
      const nextText = textOf(nextRes);
      expect(nextText).toContain("inspect               undefined");
      expect(nextText).toContain("<system-reminder>");
      expect(nextText).toContain("cleared");

      // Unknown tool name rejects with ProtocolError(-32602 InvalidParams) in SDK v2
      let unknownErr: unknown;
      try {
        await client.callTool({
          name: "nonexistent_tea_tool",
          arguments: {},
        });
      } catch (err) {
        unknownErr = err;
      }
      expect(unknownErr).toBeInstanceOf(ProtocolError);
      expect((unknownErr as ProtocolError).code).toBe(ProtocolErrorCode.InvalidParams);
      expect((unknownErr as ProtocolError).message).toMatch(/not found/i);

      await client.close();
      await new Promise((r) => setTimeout(r, 50));
      expect(tea.sessions.getActive()).toBeNull();
    } finally {
      await Promise.allSettled([client.close(), server.close(), tea.dispose()]);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("aborts an in-flight tea.fastFindByImage() call immediately when tea_run_code times out", async () => {
    const tmp = createTestWorkspace();
    let fastAborted = false;
    const enteredFast = createDeferred();
    const provider = createAbortAwareProvider({});
    const fakeJev = {
      config: {
        provider: "typesafe",
        apiKey: "k",
        baseUrl: "https://api.typesafe.ai",
        model: "jev-latest",
        timeoutMs: 30_000,
        longContext: true,
      },
      async locate(_req: unknown, signal?: AbortSignal) {
        enteredFast.resolve();
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            fastAborted = true;
            reject(new Error("aborted"));
          };
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => provider),
      jevService: fakeJev as never,
    });
    const tools = createDirectToolHandlers(server);

    try {
      await tools.get("preflight")!({
        platform: "android",
        goal: "Abort hung tea.fastFindByImage",
        workspace_root: tmp,
      });

      const startedAt = Date.now();
      const res = await tools.get("tea_run_code")!({
        description: "Hang on tea.fastFindByImage until timeout",
        timeout_ms: 250,
        code: `const shot = await tea.screenshot();\nawait tea.fastFindByImage(shot, "Ready button");`,
      });
      await enteredFast.promise;
      expect(res.isError).toBe(true);
      expect(fastAborted).toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(2000);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("runs pollDeviceEvents before perform('landing') and skips perform('landing') if cancelled during poll (P0-1)", async () => {
    const tmp = createTestWorkspace();
    const callOrder: string[] = [];
    let holdUiSignals = false;
    const uiSignalsEntered = createDeferred<void>();

    const baseProvider = createAbortAwareProvider({
      onPerform: async () => {
        callOrder.push("perform:landing");
        return "ok";
      },
    });
    const provider: DeviceProvider = {
      ...baseProvider,
      async uiSignals(): Promise<UiSignals> {
        callOrder.push("uiSignals");
        if (holdUiSignals) {
          const sig = currentAbortSignal();
          uiSignalsEntered.resolve();
          await new Promise<void>((_, reject) => {
            if (sig?.aborted) {
              reject(DeviceError.timeout("uiSignals cancelled"));
              return;
            }
            sig?.addEventListener("abort", () => reject(DeviceError.timeout("uiSignals cancelled")), {
              once: true,
            });
          });
        }
        return { nowEpochMs: Date.now(), keyboardVisible: false, events: [] };
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      await tools.get("preflight")!({
        platform: "android",
        goal: "Verify landing event poll order",
        workspace_root: tmp,
      });

      // 1. Cancel during pollDeviceEvents -> perform("landing") MUST NOT be called
      holdUiSignals = true;
      callOrder.length = 0;
      const ac = new AbortController();
      const cancelledLanding = tools.get("landing")!(
        { reason: "completed", note: "Cancel mid-poll" },
        ac.signal,
      );
      await uiSignalsEntered.promise;
      ac.abort();
      const cancelRes = await cancelledLanding;
      expect(cancelRes.isError).toBe(true);
      expect(textOf(cancelRes)).toContain("[timeout]");
      expect(callOrder).toEqual(["uiSignals"]);
      expect(server.sessions.getActive()).not.toBeNull();

      // 2. Normal landing -> uiSignals runs strictly BEFORE perform("landing")
      holdUiSignals = false;
      callOrder.length = 0;
      const okRes = await tools.get("landing")!({
        reason: "completed",
        note: "Finished",
      });
      expect(okRes.isError).not.toBe(true);
      expect(callOrder).toEqual(["uiSignals", "perform:landing"]);
      expect(server.sessions.getActive()).toBeNull();
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preserves existing session when preflight fails validation and cleans up if cancelled during repl.reset (P1-A8)", async () => {
    const tmp = createTestWorkspace();
    const provider = createAbortAwareProvider();
    const server = new TeaServer({
      sessions: new SessionManager(() => provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const pre1 = await tools.get("preflight")!({
        platform: "android",
        goal: "Initial valid session",
        workspace_root: tmp,
      });
      expect(pre1.isError).not.toBe(true);
      const originalSession = server.sessions.getActive();
      expect(originalSession).not.toBeNull();

      // Invalid workspace_root MUST fail without closing existing active session
      const badPre = await tools.get("preflight")!({
        platform: "android",
        goal: "Bad workspace",
        workspace_root: path.join(tmp, "does-not-exist-dir"),
      });
      expect(badPre.isError).toBe(true);
      expect(server.sessions.getActive()).toBe(originalSession);
      expect(originalSession!.closed).toBe(false);

      // Cancelling preflight during repl.reset when replacing an active session cleans up and returns timeout error
      const resetEntered = createDeferred<void>();
      const origReset = server.repl.reset.bind(server.repl);
      server.repl.reset = async (sig?: AbortSignal) => {
        resetEntered.resolve();
        await new Promise<void>((resolve) => {
          if (sig?.aborted) {
            resolve();
            return;
          }
          sig?.addEventListener("abort", () => resolve(), { once: true });
        });
        return origReset(sig);
      };

      const ac = new AbortController();
      const replacePromise = tools.get("preflight")!(
        {
          platform: "android",
          goal: "Cancelled during repl.reset",
          workspace_root: tmp,
        },
        ac.signal,
      );
      await resetEntered.promise;
      ac.abort();
      const replaceRes = await replacePromise;
      expect(replaceRes.isError).toBe(true);
      expect(textOf(replaceRes)).toContain("[timeout]");
      expect(server.sessions.getActive()).toBeNull();
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("cleans up newly started session if preflight is aborted during provider.runtimeInfo() (A1 Ruling #6)", async () => {
    const tmp = createTestWorkspace();
    const runtimeEntered = createDeferred<void>();
    const baseProvider = createAbortAwareProvider();
    const provider: DeviceProvider = {
      ...baseProvider,
      platform: "ios-simulator",
      async runtimeInfo() {
        const sig = currentAbortSignal();
        runtimeEntered.resolve();
        await new Promise<void>((_, reject) => {
          if (sig?.aborted) {
            reject(DeviceError.timeout("runtimeInfo cancelled"));
            return;
          }
          sig?.addEventListener("abort", () => reject(DeviceError.timeout("runtimeInfo cancelled")), {
            once: true,
          });
        });
        return { hardwareKeyboardConnected: true };
      },
    };

    const server = new TeaServer({
      sessions: new SessionManager(() => provider),
    });
    const tools = createDirectToolHandlers(server);

    try {
      const ac = new AbortController();
      const prePromise = tools.get("preflight")!(
        {
          platform: "ios-simulator",
          goal: "Cancel preflight during runtimeInfo",
          workspace_root: tmp,
        },
        ac.signal,
      );
      await runtimeEntered.promise;
      const startedSession = server.sessions.getActive();
      expect(startedSession).not.toBeNull();

      ac.abort();
      const res = await prePromise;
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain("[timeout]");
      expect(server.sessions.getActive()).toBeNull();
      expect(startedSession!.closed).toBe(true);
    } finally {
      await server.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
