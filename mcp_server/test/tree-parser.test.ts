import { spawn } from "node:child_process";
import util from "node:util";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { KernelRunScope, TeaKernel } from "../src/kernel.js";
import { ReplManager } from "../src/repl/manager.js";
import { transpileUserCode } from "../src/repl/transpile.js";
import { WORKER_SOURCE } from "../src/repl/worker-source.js";
import { TeaServer } from "../src/server.js";
import {
  parseCompactTree,
  TREE_PARSER_JS_SOURCE,
} from "../src/tree-parser.js";

describe("parseCompactTree", () => {
  it("parses empty and header-only trees cleanly", () => {
    const empty = parseCompactTree("");
    expect(empty.width).toBeNull();
    expect(empty.height).toBeNull();
    expect("rotation" in empty).toBe(false);
    expect("transients" in empty).toBe(false);
    expect(empty.roots).toEqual([]);
    expect(empty.find(() => true)).toBeNull();
    expect(empty.filter(() => true)).toEqual([]);

    const headerOnly = parseCompactTree("[1080x2400 rotation=90]\n\n");
    expect(headerOnly.width).toBe(1080);
    expect(headerOnly.height).toBe(2400);
    expect(headerOnly.rotation).toBe(90);
    expect(headerOnly.roots).toEqual([]);

    const noRotation = parseCompactTree("[1179x2556]\n- Button text=\"OK\" [0,0][100,50]", {
      platform: "ios",
    });
    expect(noRotation.width).toBe(1179);
    expect(noRotation.height).toBe(2556);
    expect("rotation" in noRotation).toBe(false);
    expect(noRotation.roots).toHaveLength(1);
  });

  it("preserves nested parent/child hierarchy with non-enumerable parent and same-realm Array/Object", () => {
    const tree = [
      "[1080x2400 rotation=0]",
      '- FrameLayout app-id="com.demo" [0,0][1080,2400]',
      '  - LinearLayout [0,100][1080,2200]',
      '    - TextView text="Title" clickable [40,120][400,220]',
      '    - Button text="Go" [420,120][620,220]',
      '  - FrameLayout [0,2200][1080,2400]',
      '- FrameLayout app-id="com.overlay" [100,100][980,500]',
    ].join("\n");

    const parsed = parseCompactTree(tree);
    expect(Array.isArray(parsed.roots)).toBe(true);
    expect(parsed.roots instanceof Array).toBe(true);
    expect(Array.isArray(parsed.windows)).toBe(true);
    expect(parsed.windows instanceof Array).toBe(true);

    expect(parsed.roots).toHaveLength(2);
    const root0 = parsed.roots[0]!;
    const root1 = parsed.roots[1]!;
    expect(root0.tag).toBe("FrameLayout");
    expect(root0.depth).toBe(0);
    expect(root0.appId).toBe("com.demo");
    expect("package" in root0).toBe(false);
    expect(root0.parent).toBeNull();
    expect(root0 instanceof Object).toBe(true);

    expect(root1.depth).toBe(0);
    expect(root1.appId).toBe("com.overlay");
    expect("package" in root1).toBe(false);
    expect(root1.parent).toBeNull();

    expect(Array.isArray(root0.children)).toBe(true);
    expect(root0.children instanceof Array).toBe(true);
    expect(root0.children).toHaveLength(2);

    const linear = root0.children[0]!;
    const footer = root0.children[1]!;
    expect(linear.tag).toBe("LinearLayout");
    expect(linear.depth).toBe(1);
    expect(linear.parent).toBe(root0);
    expect(footer.depth).toBe(1);
    expect(footer.parent).toBe(root0);

    expect(linear.children).toHaveLength(2);
    const title = linear.children[0]!;
    const go = linear.children[1]!;
    expect(title.depth).toBe(2);
    expect(title.text).toBe("Title");
    expect(title.parent).toBe(linear);
    expect(go.depth).toBe(2);
    expect(go.text).toBe("Go");
    expect(go.parent).toBe(linear);

    const parentDesc = Object.getOwnPropertyDescriptor(title, "parent");
    expect(parentDesc?.enumerable).toBe(false);
    expect(parentDesc?.configurable).toBe(true);
    const windowDesc = Object.getOwnPropertyDescriptor(title, "window");
    expect(windowDesc?.enumerable).toBe(false);
    expect(windowDesc?.configurable).toBe(true);
    expect(parsed.windows).toEqual([]);
    expect(root0.window).toBeNull();
    expect(title.window).toBeNull();
    expect(Object.keys(title)).not.toContain("parent");
    expect(Object.keys(title)).not.toContain("window");
    expect(Object.keys(title)).not.toContain("find");
    expect(Object.keys(title)).not.toContain("filter");

    // JSON.stringify succeeds cleanly with zero [Circular] references
    const json = JSON.stringify(parsed);
    expect(json).not.toContain("[Circular]");
    const roundTrip = JSON.parse(json) as {
      roots: Array<{ children: Array<{ children: Array<{ text?: string }> }> }>;
    };
    expect(roundTrip.roots[0]!.children[0]!.children[0]!.text).toBe("Title");
  });

  it("decodes quoted attributes and ignores bracket sequences inside quotes", () => {
    const tree = [
      "[1080x2400 rotation=0]",
      '- TextView text="item [1,2][3,4] clickable disabled" label="a \\"q\\"\\nline2\\\\end\\t`tick`" id="com.demo:id/msg" hint="Enter [text]"',
      '- TextView text="real bounds [9,9][9,9]" [10,20][110,80]',
    ].join("\n");

    const parsed = parseCompactTree(tree);
    expect(parsed.roots).toHaveLength(2);

    const noBounds = parsed.roots[0]!;
    expect(noBounds.text).toBe("item [1,2][3,4] clickable disabled");
    expect(noBounds.label).toBe('a "q"\nline2\\end\t`tick`');
    expect("contentDesc" in noBounds).toBe(false);
    expect(noBounds.id).toBe("com.demo:id/msg");
    expect(noBounds.hint).toBe("Enter [text]");
    expect(noBounds.clickable).toBe(false);
    expect(noBounds.disabled).toBe(false);
    expect("enabled" in noBounds).toBe(false);
    expect(noBounds.bounds).toBeNull();
    expect(noBounds.visible).toBe(false);

    const withBounds = parsed.roots[1]!;
    expect(withBounds.text).toBe("real bounds [9,9][9,9]");
    expect(withBounds.bounds).toEqual({
      left: 10,
      top: 20,
      right: 110,
      bottom: 80,
      width: 100,
      height: 60,
      center: [60, 50],
    });
    expect(Array.isArray(withBounds.bounds?.center)).toBe(true);
    expect(withBounds.bounds?.center instanceof Array).toBe(true);
    expect(withBounds.visible).toBe(true);
  });

  it("parses all node flags, disabled=true, input-type, directional clippedEdges, and objective window headers", () => {
    const tree = [
      "[1080x2400 rotation=0]",
      "[window type=app layer=5 bounds=[80,1400][1000,2200] focused]",
      '- EditText app-id="com.demo" text="pwd" input-type=129 checkable checked clickable disabled focusable focused long-clickable password selected clipped=bottom,right [-10,10][90,110]',
      "- ScrollView clipped [0,0][0,0]",
      "- View [5,10][8,15]",
    ].join("\n");

    const parsed = parseCompactTree(tree);
    expect(parsed.windows).toHaveLength(1);
    const win0 = parsed.windows[0]!;
    expect(win0).toMatchObject({
      type: "app",
      layer: 5,
      bounds: {
        left: 80,
        top: 1400,
        right: 1000,
        bottom: 2200,
        width: 920,
        height: 800,
        center: [540, 1800],
      },
      focused: true,
    });
    expect("overlay" in win0).toBe(false);
    expect(Object.keys(win0)).not.toContain("find");
    expect(Object.keys(win0)).not.toContain("filter");

    expect(parsed.roots).toHaveLength(3);
    expect(win0.roots).toHaveLength(3);
    for (let i = 0; i < parsed.roots.length; i += 1) {
      expect(win0.roots[i]).toBe(parsed.roots[i]);
      expect(parsed.roots[i]!.window).toBe(win0);
    }

    const n0 = parsed.roots[0]!;
    expect(n0.appId).toBe("com.demo");
    expect("hittable" in n0).toBe(false);
    expect(n0.inputType).toBe(129);
    expect(n0.checkable).toBe(true);
    expect(n0.checked).toBe(true);
    expect(n0.clickable).toBe(true);
    expect(n0.disabled).toBe(true);
    expect("enabled" in n0).toBe(false);
    expect(n0.focusable).toBe(true);
    expect(n0.focused).toBe(true);
    expect(n0.longClickable).toBe(true);
    expect(n0.password).toBe(true);
    expect("scrollable" in n0).toBe(false);
    expect("scrollDirections" in n0).toBe(false);
    expect(n0.selected).toBe(true);
    expect(n0.clipped).toBe(true);
    expect(n0.clippedEdges).toEqual(["bottom", "right"]);
    expect(Array.isArray(n0.clippedEdges)).toBe(true);
    expect(n0.clippedEdges instanceof Array).toBe(true);
    expect(n0.bounds).toEqual({
      left: -10,
      top: 10,
      right: 90,
      bottom: 110,
      width: 100,
      height: 100,
      center: [40, 60],
    });
    expect(n0.visible).toBe(true);

    const n1 = parsed.roots[1]!;
    expect(n1.disabled).toBe(false);
    expect(n1.clipped).toBe(true);
    expect(n1.clippedEdges).toEqual([]);
    expect(n1.bounds).toEqual({
      left: 0,
      top: 0,
      right: 0,
      bottom: 0,
      width: 0,
      height: 0,
      center: [0, 0],
    });
    expect(n1.visible).toBe(false);

    const n2 = parsed.roots[2]!;
    expect(n2.bounds).toEqual({
      left: 5,
      top: 10,
      right: 8,
      bottom: 15,
      width: 3,
      height: 5,
      center: [7, 13],
    });
    expect(n2.visible).toBe(true);
  });

  it("parses cross-platform app-id, label, and value while dropping legacy package/contentDesc and retired hittable", () => {
    const tree = [
      "[390x844 rotation=0]",
      '- Button app-id="com.demo" label="Close" value="50%" hittable [10,20][110,70]',
      '- TextView package="com.legacy" content-desc="Legacy" text="Plain" [10,80][110,120]',
    ].join("\n");

    const parsed = parseCompactTree(tree, { platform: "ios" });
    expect(parsed.roots).toHaveLength(2);

    const iosBtn = parsed.roots[0]!;
    expect(iosBtn.appId).toBe("com.demo");
    expect(iosBtn.label).toBe("Close");
    expect(iosBtn.value).toBe("50%");
    expect("hittable" in iosBtn).toBe(false);
    expect("package" in iosBtn).toBe(false);
    expect("contentDesc" in iosBtn).toBe(false);

    const legacyNode = parsed.roots[1]!;
    expect(legacyNode.text).toBe("Plain");
    expect("package" in legacyNode).toBe(false);
    expect("contentDesc" in legacyNode).toBe(false);
    expect("appId" in legacyNode).toBe(false);
    expect("label" in legacyNode).toBe(false);
    expect("value" in legacyNode).toBe(false);
    expect("hittable" in legacyNode).toBe(false);
  });

  it("ignores unknown bracket headers and directional ... off-screen summaries without corrupting indentation stack", () => {
    const tree = [
      "[1080x2400 rotation=0]",
      '[transient: "Saved"]',
      "[custom foo=bar]",
      "- RecyclerView [0,100][1080,2200]",
      '  - LinearLayout [0,100][1080,500]',
      '    - TextView text="Visible Item" [20,120][300,200]',
      '    ... off-screen below (4): "A", "B"',
      '  - LinearLayout [0,500][1080,900]',
      '    - TextView text="Second Group" [20,520][300,600]',
      '... off-screen right (2): "Footer"',
      '- Button text="Outside" [0,2200][1080,2350]',
    ].join("\n");

    const parsed = parseCompactTree(tree);
    expect(parsed.roots).toHaveLength(2);

    const list = parsed.roots[0]!;
    expect(list.tag).toBe("RecyclerView");
    expect(list.children).toHaveLength(2);

    const g1 = list.children[0]!;
    const g2 = list.children[1]!;
    expect(g1.parent).toBe(list);
    expect(g2.parent).toBe(list);
    expect(g1.children).toHaveLength(1);
    expect(g1.children[0]!.text).toBe("Visible Item");
    expect(g2.children).toHaveLength(1);
    expect(g2.children[0]!.text).toBe("Second Group");

    const outside = parsed.roots[1]!;
    expect(outside.tag).toBe("Button");
    expect(outside.text).toBe("Outside");
    expect(outside.depth).toBe(0);
    expect(outside.parent).toBeNull();
  });

  it("supports pre-order DFS .find() and .filter() on both ParsedUiTree and ParsedUiNode", () => {
    const tree = [
      "[1080x2400 rotation=0]",
      '- FrameLayout id="rootA" [0,0][1080,1000]',
      '  - LinearLayout id="group1" clickable [0,0][500,500]',
      '    - TextView id="item1" text="Alpha" clickable [10,10][100,50]',
      '    - TextView id="item2" text="Beta" [10,60][100,100]',
      '  - LinearLayout id="group2" [500,0][1080,500]',
      '    - TextView id="item3" text="Gamma" clickable [510,10][600,50]',
      '- FrameLayout id="rootB" clickable [0,1000][1080,2000]',
    ].join("\n");

    const parsed = parseCompactTree(tree);

    const allClickable = parsed.filter((n) => n.clickable);
    expect(allClickable.map((n) => n.id)).toEqual(["group1", "item1", "item3", "rootB"]);

    const firstClickable = parsed.find((n) => n.clickable);
    expect(firstClickable?.id).toBe("group1");
    expect(parsed.find((n) => n.text === "Missing")).toBeNull();

    const group1 = parsed.find((n) => n.id === "group1")!;
    expect(group1.find((n) => n.clickable)?.id).toBe("group1");
    expect(group1.find((n) => n.tag === "TextView" && n.clickable)?.id).toBe("item1");
    expect(group1.find((n) => n.id === "item3")).toBeNull();
    expect(group1.filter((n) => n.clickable).map((n) => n.id)).toEqual(["group1", "item1"]);
  });

  it("accepts both string and { tree: string } inputs and validates bad input", () => {
    const raw = '[1080x2400 rotation=0]\n- TextView text="Hello" [0,0][100,50]';
    const fromStr = parseCompactTree(raw);
    const fromObj = parseCompactTree({ tree: raw });

    expect(fromObj.width).toBe(1080);
    expect(fromObj.roots[0]?.text).toBe("Hello");
    expect(JSON.stringify(fromObj)).toBe(JSON.stringify(fromStr));

    expect(() => parseCompactTree(null as unknown as string)).toThrow(TypeError);
    expect(() => parseCompactTree({} as unknown as { tree: string })).toThrow(TypeError);
  });

  it("embeds TREE_PARSER_JS_SOURCE cleanly into WORKER_SOURCE with valid JS syntax", () => {
    expect(WORKER_SOURCE).toContain(JSON.stringify(TREE_PARSER_JS_SOURCE));
    expect(() => new vm.Script(WORKER_SOURCE, { filename: "worker-source.js" })).not.toThrow();
  });

  it("runs parseTree in the sandbox realm so Array/Object/TypeError/EvalError instanceof checks succeed", async () => {
    const child = spawn(
      process.execPath,
      ["--no-warnings=ExperimentalWarning", "-e", WORKER_SOURCE],
      { stdio: ["ignore", "ignore", "pipe", "ipc"], env: {} },
    );

    const outputs: string[] = [];
    const runResult = await new Promise<{ ok: boolean }>((resolve, reject) => {
      child.on("error", reject);
      child.on("message", (raw: unknown) => {
        const msg = raw as Record<string, unknown>;
        if (msg.type === "ready") {
          const compiledJs = transpileUserCode(`
            const parsed = parseTree('[1080x2400 rotation=0]\\n[window type=app layer=1 bounds=[0,0][1080,2400] focused]\\n- FrameLayout [0,0][1080,2400]\\n  - TextView text="Hi" [10,20][110,80]');
            const win = parsed.windows[0];
            const root = parsed.roots[0];
            const child = root.children[0];
            let badInputTypeErr = false;
            let badInputErr = false;
            try {
              parseTree(null as unknown as string);
            } catch (err) {
              badInputTypeErr = err instanceof TypeError;
              badInputErr = err instanceof Error;
            }
            let winPredTypeErr = false;
            let winPredErr = false;
            try {
              win.find(null as unknown as (n: unknown) => boolean);
            } catch (err) {
              winPredTypeErr = err instanceof TypeError;
              winPredErr = err instanceof Error;
            }
            let evalErr = false;
            let evalIsError = false;
            try {
              eval("1+1");
            } catch (err) {
              evalErr = err instanceof EvalError;
              evalIsError = err instanceof Error;
            }
            const winHits = win.filter((n) => n.tag === "TextView");
            const serialized = JSON.stringify(parsed);
            inspect(JSON.stringify({
              treeObj: parsed instanceof Object,
              rootsArr: parsed.roots instanceof Array,
              windowsArr: parsed.windows instanceof Array,
              winObj: win instanceof Object,
              winRootsArr: win.roots instanceof Array,
              winHitsArr: winHits instanceof Array,
              winOwnsRoot: win.roots[0] === root,
              rootWinMatch: root.window === win,
              childWinMatch: child.window === win,
              winFindMatch: win.find((n) => n.text === "Hi") === child,
              jsonCycleFree: !serialized.includes("[Circular]"),
              rootObj: root instanceof Object,
              childrenArr: root.children instanceof Array,
              clippedArr: root.clippedEdges instanceof Array,
              centerArr: root.bounds.center instanceof Array,
              badInputTypeErr,
              badInputErr,
              winPredTypeErr,
              winPredErr,
              evalErr,
              evalIsError,
            }));
          `);
          child.send({ type: "run", runId: 1, compiledJs });
          return;
        }
        if (msg.type === "output") {
          outputs.push(String(msg.text));
          return;
        }
        if (msg.type === "result") {
          resolve({ ok: Boolean(msg.ok) });
        }
      });
    });

    try {
      expect(runResult.ok).toBe(true);
      expect(outputs).toHaveLength(1);
      expect(JSON.parse(outputs[0]!)).toEqual({
        treeObj: true,
        rootsArr: true,
        windowsArr: true,
        winObj: true,
        winRootsArr: true,
        winHitsArr: true,
        winOwnsRoot: true,
        rootWinMatch: true,
        childWinMatch: true,
        winFindMatch: true,
        jsonCycleFree: true,
        rootObj: true,
        childrenArr: true,
        clippedArr: true,
        centerArr: true,
        badInputTypeErr: true,
        badInputErr: true,
        winPredTypeErr: true,
        winPredErr: true,
        evalErr: true,
        evalIsError: true,
      });
    } finally {
      child.kill("SIGKILL");
    }
  }, 15_000);

  it("runs global parseTree, setTimeout/clearTimeout, openUrl/paste/pressKey RPCs, and CUA-aligned inspect/console streaming inside the isolated worker", async () => {
    const child = spawn(
      process.execPath,
      ["--no-warnings=ExperimentalWarning", "-e", WORKER_SOURCE],
      { stdio: ["ignore", "ignore", "pipe", "ipc"], env: {} },
    );

    const rpcs: Array<{ method: string; args: unknown[] }> = [];
    const outputs: Array<{
      hostEpochMs: number;
      text: string;
      images: Array<{ id: string; num: number; relPath: string }>;
    }> = [];
    const runResult = await new Promise<{ ok: boolean }>((resolve, reject) => {
      child.on("error", reject);
      child.on("message", (raw: unknown) => {
        const msg = raw as Record<string, unknown>;
        if (msg.type === "ready") {
          const compiledJs = transpileUserCode(`
            const parsed = parseTree({
              tree: '[1080x2400 rotation=0]\\n- FrameLayout [0,0][1080,2400]\\n  - TextView text="Pay" clickable [10,20][110,80]',
            });
            const pay = parsed.find((n) => n.clickable);
            let cancelledFired = false;
            const cancelledId = setTimeout(() => { cancelledFired = true; }, 15);
            clearTimeout(cancelledId);
            let fired = false;
            await new Promise<void>((resolve) => {
              setTimeout(() => {
                fired = true;
                resolve();
              }, 20);
            });
            let nonFnThrew = false;
            try {
              (setTimeout as unknown as (fn: unknown) => void)("not a fn");
            } catch (err) {
              nonFnThrew = err instanceof TypeError;
            }
            console.log("frozen", Object.isFrozen(tea), Object.isFrozen(console), typeof (tea as unknown as { parseTree?: unknown }).parseTree, typeof (tea as unknown as { readTimeline?: unknown }).readTimeline);
            console.log();
            console.info("payCenter", pay?.bounds?.center);
            console.debug("dbg", 1);
            console.dir({ dirOk: true, missing: undefined });
            console.table([{ k: "v" }]);
            console.warn("slow", 42);
            console.error("failed", "timeout");
            console.trace("checkpoint");
            const shot = await tea.screenshot();
            inspect("shotMeta", Object.isFrozen(shot), "__teaImageId" in shot);
            inspect({ nested: shot });
            console.log({ consoleNested: shot });
            inspect({ copy: { ...shot }, forged: { __teaImageId: "fake" } });
            await tea.fastFindByImage(shot, "Pay");
            await tea.fastFindByImage({ shot, target: "Pay" });
            console.log(JSON.parse(JSON.stringify(parsed)).roots[0].children[0].text);
            console.log("timerChecks", fired, cancelledFired, nonFnThrew);
            await tea.openUrl("https://example.com");
            await tea.setClipboard("hello");
            await tea.pressKey("backspace", { count: 3 });
          `);
          child.send({ type: "run", runId: 1, compiledJs });
          return;
        }
        if (msg.type === "rpc") {
          rpcs.push({ method: String(msg.method), args: msg.args as unknown[] });
          if (msg.method === "screenshot") {
            child.send({
              type: "rpc_result",
              rpcId: msg.rpcId,
              ok: true,
              value: {
                width: 1080,
                height: 2400,
                format: "png",
                savedPath: "/tmp/runs/r1/shots/0001-screenshot.png",
              },
              imageWire: { id: "img-1", relPath: "runs/r1/shots/0001-screenshot.png" },
            });
            return;
          }
          child.send({ type: "rpc_result", rpcId: msg.rpcId, ok: true, value: { dispatched: true } });
          return;
        }
        if (msg.type === "output") {
          outputs.push({
            hostEpochMs: Number(msg.hostEpochMs),
            text: String(msg.text),
            images: (msg.images as Array<{ id: string; num: number; relPath: string }>) ?? [],
          });
          return;
        }
        if (msg.type === "result") {
          resolve({ ok: Boolean(msg.ok) });
        }
      });
    });

    try {
      expect(runResult.ok).toBe(true);
      expect(rpcs.map((r) => r.method)).toEqual([
        "screenshot",
        "fastFindByImage",
        "fastFindByImage",
        "openUrl",
        "setClipboard",
        "pressKey",
      ]);
      expect((rpcs[1]!.args[0] as { __teaImageId?: string }).__teaImageId).toBe("img-1");
      expect("page" in (rpcs[1]!.args[0] as Record<string, unknown>)).toBe(false);
      expect("app" in (rpcs[1]!.args[0] as Record<string, unknown>)).toBe(false);
      expect(((rpcs[2]!.args[0] as { shot?: { __teaImageId?: string } }).shot)?.__teaImageId).toBe("img-1");
      expect(rpcs[3]).toEqual({ method: "openUrl", args: ["https://example.com"] });
      expect(rpcs[4]).toEqual({ method: "setClipboard", args: ["hello"] });
      expect(rpcs[5]).toEqual({ method: "pressKey", args: ["backspace", { count: 3 }] });
      const lines = outputs.map((o) => o.text);
      expect(lines[0]).toBe("frozen true true undefined undefined");
      expect(lines[1]).toContain("payCenter");
      expect(lines[1]).toContain("60");
      expect(lines[2]).toBe("dbg 1");
      expect(lines[3]).toContain("dirOk: true");
      expect(lines[3]).toContain("missing: undefined");
      expect(lines[4]).toContain("k: 'v'");
      expect(lines[5]).toBe("slow 42");
      expect(lines[6]).toBe("failed timeout");
      expect(lines[7]).toContain("checkpoint");
      expect(lines[8]).toBe("shotMeta true false");
      expect(lines[9]).toContain("[image 1: runs/r1/shots/0001-screenshot.png]");
      expect(outputs[9]!.images).toEqual([
        { id: "img-1", num: 1, relPath: "runs/r1/shots/0001-screenshot.png" },
      ]);
      expect(lines[10]).toContain("width: 1080");
      expect(lines[10]).toContain("height: 2400");
      expect(lines[10]).toContain("format: 'png'");
      expect(lines[10]).not.toContain("page:");
      expect(lines[10]).not.toContain("app:");
      expect(outputs[10]!.images).toEqual([]);
      expect(lines[11]).toContain("forged: { __teaImageId: 'fake' }");
      expect(outputs[11]!.images).toEqual([]);
      expect(lines[12]).toBe("Pay");
      expect(lines[13]).toBe("timerChecks true false true");
    } finally {
      child.kill("SIGKILL");
    }
  }, 15_000);

  it("auto-clears pending setTimeout timers when a run finishes or errors", async () => {
    const child = spawn(
      process.execPath,
      ["--no-warnings=ExperimentalWarning", "-e", WORKER_SOURCE],
      { stdio: ["ignore", "ignore", "pipe", "ipc"], env: {} },
    );

    const runOutputs = new Map<number, string[]>();
    const runMessages = new Map<number, { ok: boolean; textLines: string[] }>();
    const waitRun = (runId: number) =>
      new Promise<{ ok: boolean; textLines: string[] }>((resolve, reject) => {
        const check = () => {
          const hit = runMessages.get(runId);
          if (hit) resolve(hit);
          else setTimeout(check, 10);
        };
        child.once("error", reject);
        check();
      });

    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.on("message", (raw: unknown) => {
        const msg = raw as Record<string, unknown>;
        if (msg.type === "ready") resolve();
        if (msg.type === "output") {
          const id = Number(msg.runId);
          const list = runOutputs.get(id) ?? [];
          list.push(String(msg.text));
          runOutputs.set(id, list);
        }
        if (msg.type === "result") {
          const id = Number(msg.runId);
          runMessages.set(id, {
            ok: Boolean(msg.ok),
            textLines: runOutputs.get(id) ?? [],
          });
        }
      });
    });

    try {
      child.send({
        type: "run",
        runId: 1,
        compiledJs: transpileUserCode(`
          setTimeout(() => { console.log("leaked-on-finish"); }, 30);
          inspect("run1-done");
        `),
      });
      const r1 = await waitRun(1);
      expect(r1.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 60));

      child.send({
        type: "run",
        runId: 2,
        compiledJs: transpileUserCode(`
          setTimeout(() => { console.log("leaked-on-error"); }, 30);
          throw new Error("boom");
        `),
      });
      const r2 = await waitRun(2);
      expect(r2.ok).toBe(false);
      await new Promise((r) => setTimeout(r, 60));

      child.send({
        type: "run",
        runId: 3,
        compiledJs: transpileUserCode(`inspect("clean-after-cleanup");`),
      });
      const r3 = await waitRun(3);
      expect(r3.ok).toBe(true);
      expect(r3.textLines).toEqual(["clean-after-cleanup"]);
    } finally {
      child.kill("SIGKILL");
    }
  }, 15_000);

  it("treats console.* identically to inspect in timeline and omits timeline when nothing happened", async () => {
    const mockServer = {
      sessions: {
        getActive: () => null,
      },
    } as unknown as TeaServer;
    const mockKernel = {
      beginRun: () => new KernelRunScope(),
      invoke: async () => ({ ok: true }),
      finalizeRun: async () => {},
      endRun: () => {},
    } as unknown as TeaKernel;

    const mgr = new ReplManager(mockServer, mockKernel);
    try {
      const consoleRes = await mgr.runCode({
        description: "Test console output without inspect",
        code: `
          console.log("hello", 123);
          console.warn("careful");
        `,
      });
      expect(consoleRes.isError).toBe(false);
      const consoleText = (consoleRes.content[0] as { text: string }).text;
      expect(consoleText).toMatch(/^status: ok \(\d+\.\ds\)\n\ntimeline:/);
      expect(consoleText).toContain("inspect               hello 123");
      expect(consoleText).toContain("inspect               careful");
      expect(consoleText).not.toContain("[warn]");
      expect(consoleText).not.toContain("inspected:");
      expect(consoleText).not.toContain("<system-reminder>");

      const emptyRes = await mgr.runCode({
        description: "Test empty run omits timeline",
        code: `const x = 1 + 1;`,
      });
      expect(emptyRes.isError).toBe(false);
      const emptyText = (emptyRes.content[0] as { text: string }).text;
      expect(emptyText).toMatch(/^status: ok \(\d+\.\ds\)$/);
      expect(emptyText).not.toContain("timeline:");
      expect(emptyText).not.toContain("inspected:");
    } finally {
      await mgr.dispose();
    }
  }, 15_000);

  it("omits Android-only boolean flags when parsing iOS trees", () => {
    const iosTree = [
      "[1179x2556 rotation=0]",
      '- Application app-id="com.apple.Preferences" [0,0][1179,2556]',
      '  - Button text="Wi-Fi" id="wifi_cell" selected [60,300][1119,420]',
      '  - Switch text="Airplane Mode" value="1" checked [60,440][1119,540]',
      '  - SecureTextField hint="Passcode" focused password disabled [60,560][1119,660]',
      "... truncated (reason=nodes nodes=4000)",
    ].join("\n");

    const parsed = parseCompactTree(
      { app: "com.apple.Preferences", tree: iosTree },
      { platform: "ios" },
    );
    expect(parsed.roots).toHaveLength(1);
    const app = parsed.roots[0]!;
    expect(app.children).toHaveLength(3);

    const [btn, sw, pwd] = app.children;
    for (const node of [app, btn!, sw!, pwd!]) {
      expect("clickable" in node).toBe(false);
      expect("focusable" in node).toBe(false);
      expect("checkable" in node).toBe(false);
      expect("longClickable" in node).toBe(false);
      expect("inputType" in node).toBe(false);
    }

    expect(btn!.selected).toBe(true);
    expect(btn!.disabled).toBe(false);
    expect(sw!.value).toBe("1");
    expect(sw!.checked).toBe(true);
    expect(pwd!.focused).toBe(true);
    expect(pwd!.password).toBe(true);
    expect(pwd!.disabled).toBe(true);

    // Passing { app, tree } without explicit opts also auto-detects iOS branching
    const autoDetected = parseCompactTree({ app: "com.apple.Preferences", tree: iosTree });
    expect("clickable" in autoDetected.roots[0]!.children[0]!).toBe(false);

    // Explicit ios-simulator and ios-device runtime platform tokens both map to iOS mode
    for (const iosVariant of ["ios-simulator", "ios-device"] as const) {
      const variantParsed = parseCompactTree(iosTree, { platform: iosVariant });
      expect(variantParsed.roots).toHaveLength(1);
      const vApp = variantParsed.roots[0]!;
      const [vBtn, vSw, vPwd] = vApp.children;
      for (const node of [vApp, vBtn!, vSw!, vPwd!]) {
        expect("clickable" in node).toBe(false);
        expect("focusable" in node).toBe(false);
        expect("checkable" in node).toBe(false);
        expect("longClickable" in node).toBe(false);
        expect("inputType" in node).toBe(false);
      }
      expect(vSw!.value).toBe("1");
    }

    // Android default branch keeps existing boolean flags untouched
    const androidParsed = parseCompactTree(
      '[1080x2400 rotation=0]\n- TextView text="OK" clickable [10,20][110,80]',
    );
    const tv = androidParsed.roots[0]!;
    expect(tv.clickable).toBe(true);
    expect(tv.focusable).toBe(false);
    expect(tv.checkable).toBe(false);
    expect(tv.longClickable).toBe(false);
    expect("ref" in tv).toBe(false);
  });

  it("parses optional leading @eN short refs without altering tag or other fields and omits ref when absent", () => {
    const iosRefTree = [
      "[1206x2622 rotation=0]",
      '- @e1 Application app-id="com.example.App" [0,0][1206,2622]',
      '  - @e9 Link text="Diamonds" id="wallet_diamonds" [798,315][1011,375]',
      '  - StaticText text="NoUidNode" [40,400][300,450]',
      '  - @e102 Button label="Buy" disabled [100,500][500,600]',
      '  - @e0 InvalidZeroRef text="KeepTag" [0,0][10,10]',
    ].join("\n");

    const parsed = parseCompactTree(iosRefTree, { platform: "ios" });
    expect(parsed.roots).toHaveLength(1);
    const app = parsed.roots[0]!;
    expect(app.ref).toBe("@e1");
    expect(app.tag).toBe("Application");
    expect(app.appId).toBe("com.example.App");
    expect(app.children).toHaveLength(4);

    const [link, noUid, btn, badZero] = app.children;
    expect(link!.ref).toBe("@e9");
    expect(link!.tag).toBe("Link");
    expect(link!.text).toBe("Diamonds");
    expect(link!.id).toBe("wallet_diamonds");
    expect(link!.bounds).toEqual({
      left: 798,
      top: 315,
      right: 1011,
      bottom: 375,
      width: 213,
      height: 60,
      center: [905, 345],
    });

    expect("ref" in noUid!).toBe(false);
    expect(noUid!.ref).toBeUndefined();
    expect(noUid!.tag).toBe("StaticText");
    expect(noUid!.text).toBe("NoUidNode");

    expect(btn!.ref).toBe("@e102");
    expect(btn!.tag).toBe("Button");
    expect(btn!.label).toBe("Buy");
    expect(btn!.disabled).toBe(true);

    // @e0 is not a positive-integer ref, so it stays as tag and ref is omitted
    expect("ref" in badZero!).toBe(false);
    expect(badZero!.tag).toBe("@e0");
  });

  it("parses multiple Z-ordered iOS [window type=app layer=N] and [window type=system] blocks cleanly", () => {
    const multiWindowIosTree = [
      "[1179x2556 rotation=0]",
      "[window type=system layer=100 bounds=[0,0][1179,2556] focused]",
      '- @e1 Application app-id="com.apple.springboard" [0,0][1179,2556]',
      '  - @e2 Alert text="Allow Notifications" [120,900][1059,1500]',
      '    - @e3 Button text="Allow" [600,1360][1020,1480]',
      "[window type=app layer=2 bounds=[0,1650][1179,2556]]",
      '- @e4 Application app-id="com.example.App" [0,0][1179,2556]',
      '  - @e5 Keyboard [0,1650][1179,2556]',
      '    - @e6 Key label="A" [10,1700][120,1850]',
      "[window type=app layer=1 bounds=[0,0][1179,2556]]",
      '- @e7 Application app-id="com.example.App" [0,0][1179,2556]',
      '  - @e8 StaticText text="Voice Room Overlay" [40,200][500,280]',
      '  - @e9 Button text="Close Room" [900,200][1140,280]',
      "[window type=app layer=0 bounds=[0,0][1179,2556] focused]",
      '- @e10 Application app-id="com.example.App" [0,0][1179,2556]',
      '  - @e11 StaticText text="Home Feed" [40,120][400,200]',
      '  - @e12 Button text="Allow" [100,2100][400,2220]',
    ].join("\n");

    const parsed = parseCompactTree(multiWindowIosTree, { platform: "ios" });
    expect(parsed.width).toBe(1179);
    expect(parsed.height).toBe(2556);
    expect(parsed.rotation).toBe(0);
    expect(parsed.windows).toHaveLength(4);
    expect(parsed.windows.map((w) => ({ type: w.type, layer: w.layer, focused: w.focused }))).toEqual([
      { type: "system", layer: 100, focused: true },
      { type: "app", layer: 2, focused: false },
      { type: "app", layer: 1, focused: false },
      { type: "app", layer: 0, focused: true },
    ]);
    expect(parsed.windows[1]!.bounds).toEqual({
      left: 0,
      top: 1650,
      right: 1179,
      bottom: 2556,
      width: 1179,
      height: 906,
      center: [590, 2103],
    });

    // Each window starts a fresh root hierarchy with parent === null
    expect(parsed.roots).toHaveLength(4);
    for (const root of parsed.roots) {
      expect(root.parent).toBeNull();
      expect(root.depth).toBe(0);
    }
    expect(parsed.roots[0]!.ref).toBe("@e1");
    expect(parsed.roots[1]!.ref).toBe("@e4");
    expect(parsed.roots[2]!.ref).toBe("@e7");
    expect(parsed.roots[3]!.ref).toBe("@e10");

    // Pre-order DFS across roots respects descending Z-order (system alert button before underlying app button)
    const allowButtons = parsed.filter((n) => n.tag === "Button" && n.text === "Allow");
    expect(allowButtons.map((n) => n.ref)).toEqual(["@e3", "@e12"]);
    expect(parsed.find((n) => n.tag === "Button" && n.text === "Allow")?.ref).toBe("@e3");
    expect(parsed.find((n) => n.tag === "Key" && n.label === "A")?.ref).toBe("@e6");
    expect(parsed.find((n) => n.text === "Voice Room Overlay")?.parent?.ref).toBe("@e7");
    expect(parsed.find((n) => n.text === "Home Feed")?.parent?.ref).toBe("@e10");

    // Window ownership: each window owns its roots, every descendant points back via non-enumerable .window,
    // and win.find() / win.filter() scope DFS strictly to that window.
    const [sysWin, kbWin, overlayWin, appWin] = parsed.windows;
    expect(sysWin!.roots).toEqual([parsed.roots[0]]);
    expect(kbWin!.roots).toEqual([parsed.roots[1]]);
    expect(overlayWin!.roots).toEqual([parsed.roots[2]]);
    expect(appWin!.roots).toEqual([parsed.roots[3]]);

    expect(sysWin!.find((n) => n.tag === "Button" && n.text === "Allow")?.ref).toBe("@e3");
    expect(appWin!.find((n) => n.tag === "Button" && n.text === "Allow")?.ref).toBe("@e12");
    expect(overlayWin!.find((n) => n.tag === "Button" && n.text === "Allow")).toBeNull();
    expect(overlayWin!.filter((n) => n.tag === "Button").map((n) => n.ref)).toEqual(["@e9"]);
    expect(kbWin!.find((n) => n.tag === "Key")?.ref).toBe("@e6");
    expect(kbWin!.filter((n) => Boolean(n.ref)).map((n) => n.ref)).toEqual(["@e4", "@e5", "@e6"]);

    expect(allowButtons[0]!.window).toBe(sysWin);
    expect(allowButtons[1]!.window).toBe(appWin);
    expect(parsed.find((n) => n.ref === "@e6")?.window).toBe(kbWin);
    expect(parsed.find((n) => n.ref === "@e9")?.window).toBe(overlayWin);
    expect(Object.keys(allowButtons[0]!)).not.toContain("window");
    expect(Object.getOwnPropertyDescriptor(allowButtons[0]!, "window")?.enumerable).toBe(false);

    // JSON.stringify and util.inspect remain cycle-free (DAG diamond only)
    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain("[Circular]");
    const inspected = util.inspect(parsed, { depth: 6 });
    expect(inspected).not.toContain("[Circular");
  });

  it("handles multiple roots within one window, empty window blocks, and single-window null ownership", () => {
    const tree = [
      "[1080x2400 rotation=0]",
      "[window type=system layer=200 bounds=[0,0][1080,100]]",
      "[window type=app layer=10 bounds=[0,0][1080,2400] focused]",
      '- FrameLayout id="winRoot1" [0,0][1080,1200]',
      '  - TextView id="child1" text="First" [10,10][200,80]',
      '- FrameLayout id="winRoot2" [0,1200][1080,2400]',
      '  - TextView id="child2" text="Second" [10,1210][200,1280]',
      "[window type=ime layer=50 bounds=[0,1600][1080,2400]]",
    ].join("\n");

    const parsed = parseCompactTree(tree);
    expect(parsed.windows).toHaveLength(3);
    const [emptyTopWin, multiRootWin, emptyBottomWin] = parsed.windows;

    expect(emptyTopWin!.roots).toEqual([]);
    expect(emptyTopWin!.find(() => true)).toBeNull();
    expect(emptyTopWin!.filter(() => true)).toEqual([]);
    expect(() => emptyTopWin!.find(null as unknown as () => boolean)).toThrow(TypeError);
    expect(() => emptyTopWin!.filter(null as unknown as () => boolean)).toThrow(TypeError);

    expect(multiRootWin!.roots).toHaveLength(2);
    expect(multiRootWin!.roots.map((r) => r.id)).toEqual(["winRoot1", "winRoot2"]);
    expect(multiRootWin!.filter((n) => n.tag === "TextView").map((n) => n.id)).toEqual([
      "child1",
      "child2",
    ]);
    expect(multiRootWin!.find((n) => n.text === "Second")?.window).toBe(multiRootWin);
    for (const root of multiRootWin!.roots) {
      expect(root.window).toBe(multiRootWin);
      for (const child of root.children) {
        expect(child.window).toBe(multiRootWin);
      }
    }

    expect(emptyBottomWin!.roots).toEqual([]);
    expect(emptyBottomWin!.find(() => true)).toBeNull();

    // Single-window tree without [window ...] headers preserves empty windows and null node.window
    const single = parseCompactTree(
      '[1080x2400 rotation=0]\n- FrameLayout [0,0][1080,2400]\n  - Button text="Only" [10,20][100,80]',
    );
    expect(single.windows).toEqual([]);
    expect(single.roots[0]!.window).toBeNull();
    expect(single.roots[0]!.children[0]!.window).toBeNull();

    // .some() and .every() on UiTree, UiWindow, and UiNode (short-circuiting & TypeError validation)
    expect(parsed.some((n) => n.text === "Second")).toBe(true);
    expect(parsed.some((n) => n.text === "Missing")).toBe(false);
    expect(parsed.every((n) => n.bounds !== null)).toBe(true);
    expect(parsed.every((n) => n.tag === "TextView")).toBe(false);
    expect(multiRootWin!.some((n) => n.id === "child2")).toBe(true);
    expect(multiRootWin!.every((n) => n.window === multiRootWin)).toBe(true);
    expect(emptyTopWin!.some(() => true)).toBe(false);
    expect(emptyTopWin!.every(() => false)).toBe(true);
    expect(single.roots[0]!.some((n) => n.tag === "Button")).toBe(true);
    expect(single.roots[0]!.every((n) => n.visible)).toBe(true);
    expect(Object.keys(multiRootWin!)).not.toContain("some");
    expect(Object.keys(multiRootWin!)).not.toContain("every");
    expect(() => parsed.some(null as unknown as () => boolean)).toThrow(TypeError);
    expect(() => parsed.every(null as unknown as () => boolean)).toThrow(TypeError);
    expect(() => multiRootWin!.some(null as unknown as () => boolean)).toThrow(TypeError);
    expect(() => single.roots[0]!.every(null as unknown as () => boolean)).toThrow(TypeError);
  });
});
