import { isIosPlatform, type TargetPlatform } from "./device/types.js";
import { listReferenceRecoveryEntries } from "./failure.js";
import type { TeaServer } from "./server.js";

/**
 * Compact top-level instructions returned during MCP initialization.
 * Strictly capped at <= 600 characters and kept platform-neutral.
 */
export const SERVER_INSTRUCTIONS =
  "Mobile UI testing server with 5 tools. " +
  "Query local archives offline via `tea.map.*` in `tea_run_code`, confirm the test plan, then call `preflight` to bind a device and create `runs/<id>/` (`trace.jsonl`, `shots/`, `trees/`, `logs/`). " +
  "Call `tea_get_api_reference({})` after `preflight` (or `{ platform }` offline when known; re-call on platform switch) before device-driving `tea_run_code`. " +
  "Run persistent async TS/JS in `tea_run_code` with `tea.*`, `parseTree`, `setTimeout`, and `inspect(...)`. " +
  "Use `tea_reset` to reset REPL and `landing` to close.";

function buildCoreSection(platform: TargetPlatform, visionConfigured: boolean): string {
  const isIos = isIosPlatform(platform);
  const fgField = isIos ? "app" : "page";
  const currentFgField = isIos ? "currentApp" : "currentPage";
  const observationCalls = visionConfigured
    ? "(`uiTree`, `findElements`, `waitTransient`, `screenshot`, `fastFindByImage`, `map.*`)"
    : "(`uiTree`, `findElements`, `waitTransient`, `screenshot`, `map.*`)";
  const clickRefBranch = isIos
    ? "\n    | { ref: string; longPress?: boolean; timeoutMs?: number }"
    : "";
  const swipeWithinRefBranch = isIos ? " | { ref: string }" : "";
  const parseTreePreferTarget = isIos
    ? "`tea.click(selector)` or `tea.click({ ref: node.ref })` when `node.ref` is present"
    : "`tea.click(selector)`";
  const clickTargetTail = visionConfigured
    ? "\n    | FastFindResult,"
    : ",";
  const windowTypeList = isIos ? "<app|system|...>" : "<app|ime|system|...>";
  const transientScope = isIos
    ? "OS-level transient system notification banners"
    : "OS-level transient system toasts and notifications";
  const selectorAutoWaitNote =
    "Selector actions (`tea.click(selector)` defaults to `0ms` with no retry, extendable up to `500ms` via `timeoutMs`; out-of-range values fail with `invalid_argument`; `swipe({ within })` resolves the container before dispatching) and `openApp` / `openUrl` / `typeText` wait for dispatch completion (`typeText` never polls for focus).";
  return `# TEA Runtime API Reference

## Runtime Invariants
1. **Single-route execution, zero implicit fallback**: Selector actions, coordinate/located clicks, text input (\`typeText\`), clipboard write (\`setClipboard\`), key presses (\`pressKey\`), swipe gestures (\`swipe\`), and screenshots each stay on one explicit mechanism without implicit cross-channel fallback or hidden multi-step macros. \`tea.typeText\` operates **only** on the currently focused input field, with zero implicit element lookup, click, focus polling, or clipboard fallback; focus the input explicitly via \`tea.click(...)\`, and call \`tea.setClipboard(text)\` or \`tea.pressKey(...)\` explicitly when needed (see platform rules below).
2. **Pure observations, no auto-retry, no rollback**: Observation calls ${observationCalls} and local \`parseTree(...)\` never mutate UI state and never poll device events. All \`tea.*\` methods are async and never auto-retry. Earlier device actions are **not** rolled back on mid-script error or timeout; inspect current state before retrying.
3. **Dispatched != Completed (wait >= 200ms before \`uiTree()\` or \`typeText()\`)**: Actions (\`openApp\`, \`openUrl\`, \`closeApp\`, \`click\`, \`typeText\`, \`setClipboard\`, \`swipe\`, \`pressKey\`) return \`{ dispatched: true, detail?, warning? }\` before UI updates and transition animations finish. Wait at least \`200ms\` (\`await new Promise((r) => setTimeout(r, 200))\`, or define a local \`settle\` helper as shown in the patterns below—\`settle\` is not a built-in global) after any action before calling \`uiTree()\` so you do not capture stale or mid-transition frames—and likewise wait \`>= 200ms\` after \`tea.click(...)\` on an input field before calling \`tea.typeText(...)\` so focus and keyboard state settle; if the tree still shows a heavily \`clipped\` root or full-screen \`off-screen\`, wait briefly and re-read. Each \`tea_run_code\` call returns \`status\` (plus \`error\` on failure), a chronological \`timeline:\` merging device calls, \`inspect\` output, and device events, and a trailing \`<system-reminder>\` only on critical runtime events (see platform notes below), \`uiTree()\` throttling, or REPL reset.
4. **Maximize safe multi-step execution & disciplined waits**: Inside a single \`tea_run_code\` call, batch as many consecutive actions, local branches, and observations as current information safely permits—return to the model only on unknown branches, unexpected state, errors, or confirmation gates. ${selectorAutoWaitNote} \`uiTree()\` reads the full hierarchy from the device and is expensive. Consecutive \`uiTree()\` calls without an intervening UI-mutating action are spaced at least 500ms apart, measured from the previous \`uiTree()\` call's return; an earlier call waits automatically before reading, \`timeline:\` labels the throttle delay, and a \`<system-reminder>\` notes the throttle event. Any successful UI-mutating action (every action except \`setClipboard\`) resets this timer so a post-action \`200ms\` \`setTimeout\` pause followed by \`uiTree()\` runs without penalty. Treat the 500ms throttle as a safety guardrail—never treat it as an implicit \`sleep\`. Avoid tight-polling \`uiTree()\`: after an action, wait \`>= 200ms\` for UI settle, then read the tree once to confirm the result; selector \`timeoutMs\` defaults to \`0ms\` and caps at \`500ms\` for brief micro-settle only. Keep waiting mechanisms strictly separated: use \`waitTransient(...)\` **only** for ${transientScope} (returns \`{ matched, timedOut, ... }\` without throwing on timeout so scripts can branch cleanly); for in-app async loading, transitions, or state convergence, use a deadline-based bounded conditional poll (e.g. \`5–15s\` total budget with explicit \`500–800ms\` \`setTimeout\` pauses between \`uiTree()\` checks), breaking immediately once the expected target, an error/empty state, or a blocking dialog appears. App windows, dialogs, permission prompts, the on-screen keyboard, and focused system panels are always included; pass \`{ includeSystemUi: true }\` only when you also need unfocused system bars/overlays (such as the status bar or navigation bar).

## Worker Globals & Output (\`tea_run_code\`)
- Top-level TS types are erased and top-level \`const\` / \`let\` / \`function\` / \`class\` bindings persist across calls (safe to re-declare; variables assigned before a mid-script error remain preserved). \`eval\`, \`new Function\`, \`import\`, \`export\`, \`enum\`, \`namespace\`, and top-level \`return\` are rejected. \`setTimeout\` / \`clearTimeout\` are available for bounded pauses when genuinely needed (active timers are cleared when a run ends).
- Observation methods (\`uiTree\`, \`findElements\`, \`screenshot\`, ...) return results to the program only. Call \`inspect(...values)\` to display selected values; each call appears in \`timeline:\` at the moment it runs. \`inspect\` dispatches by runtime value type: \`string\` displays as-is (e.g. \`inspect(snap.tree)\` prints the compact tree directly); \`ScreenshotHandle\` objects (passed directly or nested in arrays, objects, Maps, or Sets) attach inline as images (handles work across turns in the same session) — passing \`shot.savedPath\` prints only a plain path string and does **not** attach an image; other JS values display as formatted data. Both \`uiTree()\` and \`screenshot()\` automatically save to \`runs/<id>/trees/\` and \`runs/<id>/shots/\` and log their paths in \`timeline:\` (zero pixel context cost for screenshots until inspected), so do not redundantly pass \`.savedPath\` to \`inspect\`. Use \`inspect(snap.tree)\` when you want to read the hierarchy, or \`parseTree(snap)\` when extracting specific fields. \`console.*\` output is shown the same way as text passed to \`inspect\`.
- Synchronous \`parseTree(treeOrResult)\` parses a compact tree string or \`{ tree }\` into structured nested nodes (**\`.parent\`/\`.children\`/\`.depth\`/\`.window\` preserved**, \`.parent\` and \`.window\` non-enumerable): exposes \`.width\`, \`.height\`, \`.rotation\` (omitted when unknown), \`.windows\` (\`{ type, layer, bounds, focused, roots, find(pred), filter(pred) }\`, empty when no \`[window ...]\` headers exist), \`.roots\`, node \`.window\` (owning window or \`null\` in single-window trees), \`.bounds\` (\`.left/.top/.right/.bottom/.width/.height\` and tuple \`.center: [x, y]\`), \`.visible\`, \`.clipped\`, \`.clippedEdges\`, common booleans (\`.disabled\`, \`.checked\`, \`.focused\`, \`.selected\`, \`.password\`), common metadata (\`.tag\`, \`.appId\`, \`.label\`, \`.text\`, \`.id\`, \`.hint\`), and \`.find(pred)\` / \`.filter(pred)\` on both the tree and each window (plus platform-specific node fields documented below). \`.find()\` and \`.filter()\` traverse in **pre-order DFS**, so text-bearing document or wrapper containers match before inner controls; raw \`tea.click(node.bounds.center)\` also bypasses \`tea.click(selector)\`'s \`ambiguous\` multi-match warning and cross-window \`target_occluded\` guard—prefer ${parseTreePreferTarget}, or constrain \`tag\`/\`bounds\` (or inspect \`.filter(...)\`) before tapping raw coordinates.

## UI Tree Annotations & Windows
- \`uiTree()\` lines begin with \`[WxH rotation=R]\` (or \`[WxH]\` when orientation is unknown) in physical pixels (1:1 with \`screenshot()\` dimensions; \`R\` is clockwise rotation in degrees: \`0\` / \`90\` / \`180\` / \`270\`). Partially cropped controls carry directional \`clipped=bottom\` (or \`clipped=bottom,right\`, etc.); fully off-screen siblings fold directionally as \`... off-screen below (N): "..."\` / \`... off-screen right (N): "..."\`. Compact trees omit \`scrollable\` attributes on all nodes; test with \`tea.swipe(...)\` when content is clipped or extends past the viewport.
- When multiple windows exist, \`uiTree()\` emits \`[window type=${windowTypeList} layer=N bounds=[x1,y1][x2,y2] focused]\` headers in descending Z-order.
- Pass \`snap.tree\` directly to \`inspect(snap.tree)\` when reading the full hierarchy, or use \`parseTree(snap)\` when extracting specific fields (avoid text-only filters that strip unlabeled interactive icons). Every \`uiTree()\` snapshot is also saved to the file path logged in \`timeline:\`.

## Core \`tea.*\` Signatures (All \`tea.*\` methods are async)
\`\`\`ts
// Shared return types
type ActionResult = { dispatched: true; detail?: string; warning?: string };
type ScreenshotHandle = { width: number; height: number; format: string; savedPath: string; };

// Introspection (works before preflight without an active device session)
tea.getCapabilities(): Promise<{
  platform: string | null; activeSession: boolean; ${currentFgField}: string | null;
  runDir: string | null; visionConfigured: boolean; supportedKeys: string[];
  supportsAppEntry: boolean; supportsInputAppend: boolean; supportsElementRef: boolean; methods: string[];
}>

// Applications & Navigation (common methods; see platform section for listApps/openApp)
tea.openUrl(url: string | { url: string }): Promise<ActionResult> // wait >= 200ms before uiTree() so UI updates settle
tea.closeApp(appId: string | { appId: string }): Promise<ActionResult> // wait >= 200ms before uiTree() so UI updates settle

// Observation (pure reads; see platform section for waitTransient)
tea.uiTree(opts?: { includeSystemUi?: boolean }): Promise<{ ${fgField}: string | null; tree: string; savedPath: string }> // saved to runs/<id>/trees/; consecutive reads without an intervening UI-mutating action are spaced >= 500ms apart (auto-delayed)
tea.findElements(selector: Selector & { includeSystemUi?: boolean; limit?: number }): Promise<{
  ${fgField}: string | null; matches: string; count: number;
}> // returns { ${fgField}, matches: "", count: 0 } when 0 elements match without throwing element_not_found (still throws invalid_selector or element_index_out_of_range)
tea.screenshot(): Promise<ScreenshotHandle> // saved to runs/<id>/shots/ (path auto-logged in timeline); pass the handle itself to inspect(shot) to attach the image, never shot.savedPath

// Actions (see platform section for typeText and pressKey; wait >= 200ms after any action before uiTree())
tea.click(
  target:
    | (Selector & { includeSystemUi?: boolean; longPress?: boolean; timeoutMs?: number })${clickRefBranch}
    | [x: number, y: number]
    | { x: number; y: number; unit?: "px" | "percent"; description?: string; longPress?: boolean; durationMs?: number; expectedWidth?: number; expectedHeight?: number }${clickTargetTail}
  coordOpts?: { unit?: "px" | "percent"; description?: string; longPress?: boolean; durationMs?: number; expectedWidth?: number; expectedHeight?: number },
): Promise<ActionResult> // wait >= 200ms before uiTree() so UI updates settle
tea.setClipboard(textOrOpts: string | { text: string }): Promise<ActionResult> // writes text to the device clipboard only (no UI interaction); see platform section for pasting
tea.swipe(
  opts:
    | {
        direction: "up" | "down" | "left" | "right"; // finger movement direction ("up" reveals content below)
        within?: Selector${swipeWithinRefBranch} | { left: number; top: number; right: number; bottom: number; unit?: "px" | "percent" };
        distance?: number;   // 10..90 (% of container span, default 50)
        durationMs?: number; // 50..5000 (default adaptive 350/550/800/900ms by pixel distance)
        includeSystemUi?: boolean;
      }
    | {
        from: [number, number];
        to: [number, number];
        unit?: "px" | "percent"; // default "px" ("percent" is 0..100)
        durationMs?: number;     // 50..5000 (default adaptive by pixel distance)
      },
): Promise<ActionResult> // wait >= 200ms before uiTree() so UI updates settle

// App Map Queries (work before preflight; silent in timeline unless passed to inspect(res.report))
tea.map.overview(opts?: { workspaceRoot?: string; project?: string; root?: string; maxDepth?: number; includeAudit?: boolean }): Promise<{ initialized: boolean; multiple?: boolean; projects?: Array<{ project: string; project_dir: string; app_id?: string }>; report: string; project?: string; project_dir?: string; page_count?: number; feature_count?: number; note_count?: number; audit_errors?: number; audit_warnings?: number }>
// map.inspect requires at least one of node | query | route | kind (\`node\` excludes query/route/kind; \`route\` excludes kind)
tea.map.inspect(opts: { workspaceRoot?: string; project?: string; node?: string; query?: string; route?: "page" | "layout" | "branch" | "modal" | "external"; kind?: "panel" | "section" | "overlay"; depth?: number; direction?: "in" | "out" | "both"; edgeTypes?: Array<"parent" | "nav" | "lateral" | "back" | "feature" | "note" | "embed" | "index">; limit?: number }): Promise<{ project: string; app_id?: string; report: string }>
tea.map.route(opts: { workspaceRoot?: string; project?: string; from: string; to: string; maxHops?: number; alternatives?: number; exclude?: string[] }): Promise<{ project: string; found?: boolean; already_at?: boolean; routes?: unknown[]; report: string }>
\`\`\`

### Selector Rules
- \`Selector\`: \`matchText\`, \`matchLabel\`, \`matchType\`, \`matchId\`, \`anchorText\` (pairs with another \`match*\` field to scope repeated rows/buttons without guessing \`matchIndex\`), \`matchIndex\` (0-based), \`matchMode?: "contains" | "exact" | "regex"\` (default \`"contains"\`).
- Portable regex subset (\`matchMode: "regex"\`): literals, \`[]\`, \`()\`, \`|\`, quantifiers, \`^\`/\`$\`, ASCII \`\\d\`/\`\\w\`/\`\\s\`; lookarounds, backreferences, nested classes, \`&&\`, and possessive quantifiers are rejected.
- **Deduplication & multi-match behavior**: Duplicate ghost nodes in the same window with identical element type, semantic text/label/id, and exact pixel bounds are deduplicated automatically. When a selector action (\`click\`, \`click({ ..., longPress: true })\`, or \`swipe({ within })\`) still matches multiple distinct elements and \`matchIndex\` is omitted, TEA acts on \`matchIndex=0\` by default and surfaces an \`ambiguous\` warning in \`ActionResult.warning\` and \`timeline:\` instead of throwing; when warned, narrow the selector (\`anchorText\`, \`matchId\`, \`matchLabel\`, \`matchType\`, \`matchMode: "exact"\`) or pass \`matchIndex\` if another target was intended (an explicit out-of-range \`matchIndex\` still throws \`element_index_out_of_range\`).
`;
}

const ANDROID_PLATFORM_SECTION = `
## Platform Specification: Android (\`platform: "android"\`)
- **Identifiers & \`page\` format**: \`appId\` is the **Android package name** (e.g. \`"com.example.app"\`). \`matchType\` matches the Android widget class name (e.g. \`"android.widget.Button"\` or \`"Button"\`). \`page\` reports expanded \`pkg/FullActivity\` (e.g. \`"com.example.app/com.example.app.MainActivity"\`), and Activity transitions emit shortened \`page_changed\` events in \`timeline:\`.
- **Android \`parseTree\` extra node fields**: In addition to common node fields, Android nodes expose \`.clickable\` (boolean), \`.longClickable\` (boolean), \`.checkable\` (boolean), \`.focusable\` (boolean), and \`.inputType\` (optional number).
- **Android \`typeText\` semantics (focused-only)**: Performs a single immediate probe of the currently focused input and writes directly via Android accessibility \`ACTION_SET_TEXT\`—no selector lookup, no hidden click, and no focus polling. Default (\`append: false\`) replaces existing text (so \`tea.typeText("")\` clears atomically); \`{ append: true }\` appends to existing non-hint text. Fails immediately with \`no_focus\`, \`not_editable\`, or \`set_text_rejected\` without falling back to clipboard or host keys: click the field and wait \`>= 200ms\` before calling \`tea.typeText(...)\`, or when direct entry is rejected, focus the field, stage text via \`tea.setClipboard(text)\`, and chain \`tea.pressKey("paste")\`.
- **Android clipboard paste**: \`tea.setClipboard(text)\` writes text to the device clipboard; while the target input is focused, chain \`tea.pressKey("paste")\` to paste.
- **Android Diagnostics & Manual Input**: App Crash and ANR events automatically write \`crash-*.log\` / \`anr-*.log\` under \`runs/<id>/logs/\`, appear in \`timeline:\`, and emit a trailing \`<system-reminder>\`. Manual physical user interactions on the Android device (\`user_interaction\`) are passively collected during the session, recorded in \`timeline:\`, and emit a trailing \`<system-reminder>\` on the next \`tea_run_code\` return so you can re-verify potentially changed screen or app state.

\`\`\`ts
// Android-specific tea.* signatures
tea.listApps(opts?: { includeSystemApps?: boolean; query?: string }): Promise<{
  total: number; matched: number; query?: string;
  apps: Array<{ appId: string; name: string | null; entries?: string[] }>;
}>
tea.openApp(appIdOrOpts: string | { appId: string; entry?: string }, opts?: { entry?: string }): Promise<ActionResult> // wait >= 200ms before uiTree() so UI updates settle
tea.typeText(
  textOrOpts: string | { text: string; append?: boolean },
  opts?: { append?: boolean },
): Promise<ActionResult> // focused input only (no selector/click/polling); default replaces ("" clears atomically), append: true appends; wait >= 200ms before uiTree() so UI updates settle
tea.pressKey(
  key: "home" | "enter" | "backspace" | "paste" | "back" | "recents" | "notifications" | { key: "home" | "enter" | "backspace" | "paste" | "back" | "recents" | "notifications"; count?: number },
  opts?: { count?: number },
): Promise<ActionResult> // wait >= 200ms before uiTree() so UI updates settle
tea.waitTransient(opts: {
  matchText: string;
  matchMode?: "contains" | "exact" | "regex"; // default "contains"
  timeoutMs?: number; // 100..5000, default 3000
}): Promise<
  | { matched: true; timedOut: false; kind: "toast" | "notification"; text: string; elapsedMs: number }
  | { matched: false; timedOut: true; elapsedMs: number }
> // waits for system toast or notification events
\`\`\`
`;

type IosPlatformVariant = "ios-simulator" | "ios-device";

interface IosVariantNotes {
  title: string;
  prerequisitesLine?: string;
  screenshotLine: string;
  clipboardLine: string;
  capabilitiesLine?: string;
  diagnosticsLine: string;
  signatureComment: string;
}

const IOS_VARIANT_NOTES: Record<IosPlatformVariant, IosVariantNotes> = {
  "ios-simulator": {
    title: "iOS Simulator",
    screenshotLine:
      "- **Screenshots**: Captured directly on the simulator as orientation-normalized JPEG at 1:1 physical pixels.",
    clipboardLine:
      '- **Clipboard pasting via `tea.setClipboard`**: `tea.setClipboard(text)` writes text to the simulator pasteboard with no UI side effects. To paste it into an input field, call `tea.setClipboard(text)`, then click or long-press (`longPress: true`) the target input to open the system edit menu and tap `"Paste"` / `"粘贴"` (if the system prompts `"Allow Paste"` / `"允许粘贴"`, tap to allow).',
    capabilitiesLine:
      "- **Simulator keyboard state**: `tea.getCapabilities()` additionally returns `hardwareKeyboardConnected: boolean | null` (live read of whether the simulator's hardware-keyboard connection is enabled; `null` if unreadable).",
    diagnosticsLine:
      "- **iOS Diagnostics**: `.ips` Crash reports and Watchdog terminations (`0x8badf00d`) are collected from host simulator diagnostic reports, write `crash-*.log` / `watchdog-*.log` under `runs/<id>/logs/`, appear in `timeline:`, and emit a trailing `<system-reminder>`.",
    signatureComment: "// iOS Simulator-specific tea.* signatures",
  },
  "ios-device": {
    title: "iOS Device",
    prerequisitesLine:
      "- **Device prerequisites & lock screen (`device_locked`)**: Before `preflight`, the connected physical device must be paired, unlocked, with Developer Mode enabled and the helper signing identity trusted in device settings. If the screen is locked during `preflight` or runtime, operations fail explicitly with `device_locked` rather than acting blindly—unlock the device before continuing.",
    screenshotLine:
      "- **Screenshots**: Captured directly on the device as orientation-normalized JPEG at 1:1 physical pixels.",
    clipboardLine:
      '- **Clipboard pasting via `tea.setClipboard`**: `tea.setClipboard(text)` dispatches a write directly to the device `UIPasteboard` with zero UI side effects (no foreground switching) and does **not** verify whether the OS accepted a background pasteboard update. To paste it into an input field, call `tea.setClipboard(text)`, then click or long-press (`longPress: true`) the target input to open the system edit menu and tap `"Paste"` / `"粘贴"` (if the system prompts `"Allow Paste"` / `"允许粘贴"`, tap to allow), and observe via `uiTree()` / `screenshot()` to confirm.',
    diagnosticsLine:
      "- **iOS Diagnostics**: `.ips` Crash reports and Watchdog terminations (`0x8badf00d`) are pulled incrementally from the connected device's system crash logs, write `crash-*.log` / `watchdog-*.log` under `runs/<id>/logs/`, appear in `timeline:`, and emit a trailing `<system-reminder>`.",
    signatureComment: "// iOS Device-specific tea.* signatures",
  },
};

function buildIosPlatformSection(platform: IosPlatformVariant): string {
  const variant = IOS_VARIANT_NOTES[platform];
  const bullets = [
    ...(variant.prerequisitesLine ? [variant.prerequisitesLine] : []),
    '- **Identifiers & `app` format**: `appId` is the **iOS bundle ID** (bundle identifier, e.g. `"com.example.App"`). `matchType` matches the iOS element type name (e.g. `"Button"`, `"TextField"`, `"StaticText"`). `app` reports the foreground `bundleId` (e.g. `"com.apple.Preferences"`, or `null` when unavailable), and foreground app transitions emit `app_changed` events in `timeline:`.',
    "- **Unified physical pixels**: All coordinates, `parseTree` `.bounds`, `screenshot()` dimensions, `fastFindByImage` outputs, and `click` / `swipe` pixel coordinates use physical pixels (`px`), 1:1 with screenshots.",
    variant.screenshotLine,
    "- **iOS `uiTree`, `@eN` short refs, & `parseTree` structure**: Visible nodes emitted by `uiTree()` carry a leading short ref token after `- ` (e.g. `- @e9 Link text=\"Diamonds\" [798,315][1011,375]`). In addition to common node fields, iOS `parseTree` nodes expose `.ref` (e.g. `\"@e9\"`, omitted when absent) and `.value` (control value string such as switch/slider state). `uiTree()` preserves the active app's non-empty native `UIWindow`s in descending Z-order (top-to-bottom, including floating overlays and the on-screen keyboard window as `[window type=app layer=N ...]` blocks when multiple windows exist) alongside `SpringBoard` system windows (alerts, permission prompts, notification banners) and out-of-process system permission prompts (such as iOS 18+ `ContactsUI.LimitedAccessPromptView`) as `[window type=system ...]` blocks. Large hierarchies cap depth/nodes and append a `... truncated (...)` footer; when orientation is unknown, the tree header emits `[WxH]` and `parseTree` omits `.rotation`.",
    "- **iOS element-ref targeting (`tea.click({ ref: \"@e9\" })` & `tea.swipe({ direction, within: { ref: \"@e31\" } })`)**: Pass `{ ref: \"@e9\", longPress?: boolean, timeoutMs?: number }` to `tea.click(...)` to tap or long-press (`longPress: true`) an exact node from the latest `uiTree()` snapshot, or pass `within: { ref: \"@e31\" }` to `tea.swipe({ direction, ... })` to swipe within an exact container node, without writing a fuzzy selector or copying raw pixel bounds. `ref` must strictly match `\"@e<positive-int>\"` and cannot be combined with selector fields (`matchText`, `matchLabel`, `matchType`, `matchId`, `anchorText`, `matchIndex`, `matchMode`), `includeSystemUi`, or coordinates/rects—it automatically reuses the window scope of the latest `uiTree()` snapshot. Before dispatching, the device re-verifies the element's live identity, type, and current bounds against a fresh snapshot (and applies cross-window `target_occluded` checking for `click`); if the element disappeared, moved off-screen, or changed type in place, it fails cleanly with `stale_element`—re-run `tea.uiTree()` to obtain fresh `@eN` refs.",
    "- **Cross-window occlusion (`target_occluded`)**: Selector and `@eN` ref clicks (including `longPress: true`) perform a click-time single-point OS hit-test at the target's tap point and fail with `target_occluded` when another process (such as `SpringBoard` alerts or out-of-process system prompts) or a higher `UIWindow` (such as a floating overlay window or the on-screen keyboard window) intercepts the tap; transparent pass-through windows and same-window views do not trigger false positives. `typeText` dispatches directly to the focused field and is exempt from `target_occluded`.",
    '- **iOS `typeText` & `pressKey` dispatch semantics (focused-only)**: `tea.typeText` dispatches keyboard input directly to the currently focused input field (no selector, no auto-tap, no focus polling, no auto-clear; `append` and empty string `""` are rejected with `invalid_argument`). Like `tea.pressKey("enter" | "backspace")`, it is exempt from `app_not_ready` and `target_occluded`, only reports that the event was dispatched, and does **not** guarantee text was accepted or modified—focus the field with `tea.click(...)`, wait `>= 200ms`, call `tea.typeText(...)`, and observe via `uiTree()` / `screenshot()` after waiting to verify. To clear existing text, tap a clear button or call `tea.pressKey("backspace", { count })`.',
    variant.clipboardLine,
    '- **iOS `pressKey`**: Supports `"home"`, `"enter"`, and `"backspace"` (unsupported keys fail with `unsupported_key`; use on-screen controls or edge swipes to navigate back).',
    '- **iOS `openApp` cold-start & `tea.isAccessibilityReady(appIdOrOpts?)`**: `openApp(appId)` only dispatches app launch—returning `{ dispatched: true }` does **not** mean the app\'s accessibility service is immediately usable. Cold start can take from hundreds of milliseconds to several seconds (or longer on heavy/translated apps). Poll `tea.isAccessibilityReady(appId)` (or `{ appId }`) with the launched bundle ID—or call zero-arg `tea.isAccessibilityReady()` to check the current foreground app—until `ready === true` before calling `uiTree()`, `findElements()`, or selector/ref actions (`click(selector)`, `click({ ref })`, `swipe({ within: selector | { ref } })`); it does not trigger `uiTree()`\'s 500ms throttle. `uiTree()`, `findElements()`, and selector/ref actions always inspect the current foreground app and fail fast with `app_not_ready` if its accessibility service is not ready yet, while `screenshot()`, coordinate `click([x, y])`, `typeText`, `pressKey`, `closeApp`, and `openUrl` remain usable during launch. Note that `ready === true` means accessibility is ready for non-blocking tree inspection—not necessarily that in-app business content or network loading has completed (if the first `uiTree()` after readiness still shows an empty launch shell, run a short bounded conditional poll until real content renders).',
    '- **iOS `waitTransient`**: Monitors system notification banners (`kind: "notification"`). Custom in-app toast views appear in the regular UI hierarchy—inspect them via `uiTree()` / `findElements()`.',
    ...(variant.capabilitiesLine ? [variant.capabilitiesLine] : []),
    variant.diagnosticsLine,
  ];
  return `
## Platform Specification: ${variant.title} (\`platform: "${platform}"\`)
${bullets.join("\n")}

\`\`\`ts
${variant.signatureComment}
tea.listApps(opts?: { includeSystemApps?: boolean; query?: string }): Promise<{
  total: number; matched: number; query?: string;
  apps: Array<{ appId: string; name: string | null }>;
}>
tea.openApp(appIdOrOpts: string | { appId: string }): Promise<ActionResult> // dispatches launch only (not immediately accessibility-ready); poll tea.isAccessibilityReady(appId) until ready === true before uiTree()/findElements()/selector actions
tea.isAccessibilityReady(appIdOrOpts?: string | { appId?: string }): Promise<{ ready: boolean; app: string | null; detail?: string }> // checks accessibility readiness of the given bundle ID (or current foreground app when omitted); does not trigger uiTree() 500ms throttle
tea.typeText(textOrOpts: string | { text: string }): Promise<ActionResult> // focused input only (no selector/tap/auto-clear; empty string & append rejected; exempt from app_not_ready/target_occluded); wait >= 200ms before uiTree() so UI updates settle
tea.pressKey(
  key: "home" | "enter" | "backspace" | { key: "home" | "enter" | "backspace"; count?: number },
  opts?: { count?: number },
): Promise<ActionResult> // dispatches key event only; wait >= 200ms before uiTree() so UI updates settle
tea.waitTransient(opts: {
  matchText: string;
  matchMode?: "contains" | "exact" | "regex"; // default "contains"
  timeoutMs?: number; // 100..5000, default 3000
}): Promise<
  | { matched: true; timedOut: false; kind: "notification"; text: string; elapsedMs: number }
  | { matched: false; timedOut: true; elapsedMs: number }
> // monitors system notification banners only
\`\`\`
`;
}

const PLATFORM_GUIDANCE: Record<TargetPlatform, string> = {
  android: ANDROID_PLATFORM_SECTION,
  "ios-simulator": buildIosPlatformSection("ios-simulator"),
  "ios-device": buildIosPlatformSection("ios-device"),
};

const VISION_CONFIGURED_GUIDANCE = `
## Sub-Second Visual Localization (\`tea.fastFindByImage\`)
- **Latency anchor**: Calling \`tea.fastFindByImage(...)\` inside \`tea_run_code\` takes **<1s** with **zero raw-image context cost**; returning a screenshot via \`inspect(shot)\` and waiting for a full main-model turn takes **20–60s**.
- **4 high-value scenarios (use proactively)**:
  1. **Missing-tree / custom-drawn precise clicks** (video controls, canvas/map/chart buttons, floating icons): replace eyeball pixel estimation from a downscaled screenshot with exact pixel \`center\` + \`box\` consumed directly by \`tea.click(found)\`.
  2. **Disambiguating duplicate or unlabeled icons** in the UI tree: pass a concise visual + positional English description (e.g. \`"three-dot menu icon at top-right of the video player"\`).
  3. **Transient timing windows & in-script multi-step continuation**: when controls auto-hide in 2–3s (player HUD, hover overlays) or when chaining tap -> locate -> tap inside one \`tea_run_code\` call without breaking back to the main model.
  4. **Bounded visual polling / existence checks**: poll \`screenshot()\` + \`fastFindByImage(...)\` inside a bounded JS loop (e.g. waiting for a visual-only badge/spinner/control) without flooding context with screenshots.
- **3 anti-misuse boundaries (do NOT use)**:
  1. The UI tree already has a clear, unique, stable selector -> use \`tea.click(selector)\` / \`parseTree(...)\` directly.
  2. You need to understand a full screen layout, read dense text/numbers, judge design quality, or pick archive reference shots -> use \`inspect(shot)\`.
  3. \`fastFindByImage\` returns \`present: false\` or \`refused: true\` -> do **not** blind-retry the same wording; immediately pass the same \`shot\` to \`inspect(shot)\` for main-model takeover.
\`\`\`ts
// Shorthand (single target)
tea.fastFindByImage(
  shot: ScreenshotHandle,
  target: string, // concise literal positive English description
  opts?: { minPresenceProbability?: number }, // 0.01..1.0, default 0.75
): Promise<FastFindResult>

// Object form (single target or 1..8 named targets located in parallel on the same shot)
tea.fastFindByImage(opts: {
  shot: ScreenshotHandle;
  target: string;
  minPresenceProbability?: number;
}): Promise<FastFindResult>

tea.fastFindByImage(opts: {
  shot: ScreenshotHandle;
  targets: Record<string, string>; // 1..8 named targets
  minPresenceProbability?: number;
}): Promise<Record<string, FastFindResult>>

type FastFindResult =
  | {
      ok: true; kind: "locate"; present: boolean; presenceProbability: number;
      confidence?: number;
      box?: { left: number; top: number; right: number; bottom: number }; // device px
      center?: { x: number; y: number }; // device px; omitted when present=false
      expectedWidth?: number; expectedHeight?: number; description?: string;
    }
  | { ok: false; kind: "locate"; refused: true; error: string };
\`\`\`
`;

const VISION_UNCONFIGURED_GUIDANCE = `
## Visual Localization (\`tea.fastFindByImage\` Not Configured)
- \`tea.fastFindByImage(...)\` is NOT configured in this environment and fails with \`vision_not_configured\`; do not call it. Use \`uiTree()\`, \`findElements()\`, \`inspect(await tea.screenshot())\`, and coordinate \`tea.click([x, y])\` / \`tea.swipe(...)\` instead.
`;

function buildOrchestrationPatterns(platform: TargetPlatform, visionConfigured: boolean): string {
  const isIos = isIosPlatform(platform);
  const fgField = isIos ? "app" : "page";
  const iosColdLaunchBlock = isIos
    ? `

// 2C. iOS cold launch: poll isAccessibilityReady(bundleId), then poll briefly past any empty launch shell
const bundleId = "<bundle-id>";
await tea.openApp(bundleId);
let readyState = await tea.isAccessibilityReady(bundleId);
for (let i = 0; i < 30 && !readyState.ready; i += 1) {
  await settle(500);
  readyState = await tea.isAccessibilityReady(bundleId);
}
if (!readyState.ready) {
  inspect("launch-not-ready", readyState, await tea.screenshot());
} else {
  const contentDeadline = Date.now() + 5_000;
  while (Date.now() < contentDeadline) {
    snap = await tea.uiTree();
    if (
      parseTree(snap).find(
        (n) =>
          n.visible &&
          n.tag !== "Application" &&
          n.tag !== "Window" &&
          Boolean(n.text || n.label || n.id),
      )
    ) {
      break;
    }
    await settle(600);
  }
}`
    : "";
  const visualBlock = visionConfigured
    ? `

// 3. Visual locate + same-shot handoff (screenshot() is read-only and preserves snap)
const shot = await tea.screenshot();
const loc = await tea.fastFindByImage(shot, "<concise English visual description>");
if (loc.ok && loc.present) {
  await tea.click(loc);
  await settle();
  snap = await tea.uiTree();
} else {
  inspect("visual-handoff", shot, loc); // attach original shot on miss; do not blind-retry
}`
    : "";
  return `
## Idiomatic Orchestration Patterns (\`tea_run_code\`)
Illustrative skeletons—adapt freely while keeping single-route observation, \`>= 200ms\` post-action settle, \`snap\` reuse, bounded loops, and early handoff on unexpected states:
\`\`\`ts
const settle = (ms = 200) => new Promise((r) => setTimeout(r, ms)); // local helper (not a built-in global)

// 1. State cursor reuse + baseline diff + early handoff (pass snap in/out of helpers too)
let snap = prevSnap ?? (await tea.uiTree());
const before = parseTree(snap).find((n) => n.id === "<state-id>")?.text ?? null;
await tea.click({ matchText: "<action>" });
await settle(200); // >= 200ms UI settle (UI-mutating actions reset the 500ms throttle)
snap = await tea.uiTree();
const after = parseTree(snap).find((n) => n.id === "<state-id>")?.text ?? null;
inspect({ passed: before !== after, before, after, ${fgField}: snap.${fgField} });
if (after !== "<expected>") inspect("handoff", snap.${fgField}, snap.tree);

// 1B. Focused text entry (click to focus, wait >= 200ms for focus/keyboard settle, then typeText)
await tea.click({ matchId: "<input-id>" });
await settle(200);
await tea.typeText("<text>");
await settle(200);

// 2A. Bounded scroll search with visible-text boundary fingerprint (swipe resets the 500ms throttle; wait >= 200ms before re-reading)
let prevSig = "";
for (let i = 0; i < 8; i += 1) {
  const tree = parseTree(snap);
  if (tree.find((n) => n.visible && n.text?.includes("<target>"))) break;
  const sig = tree.filter((n) => n.visible && n.text).map((n) => n.text).join("|");
  if (sig === prevSig) break;
  prevSig = sig;
  await tea.swipe({ direction: "up", distance: 55 });
  await settle(250);
  snap = await tea.uiTree();
}

// 2B. Bounded conditional poll for in-app async loading / state convergence (5–15s deadline budget, explicit 500–800ms sleep between uiTree() checks; break immediately on target, error/empty state, or blocker)
const deadline = Date.now() + 10_000;
while (Date.now() < deadline) {
  snap = await tea.uiTree();
  const tree = parseTree(snap);
  if (
    tree.find(
      (n) =>
        n.visible &&
        (n.text?.includes("<ready>") || n.text?.includes("<error-or-blocker>")),
    )
  ) {
    break;
  }
  await settle(600);
}${iosColdLaunchBlock}${visualBlock}
\`\`\`
`;
}

function buildRecoveryGuidance(platform: TargetPlatform, visionConfigured: boolean): string {
  const ambiguousTail = visionConfigured
    ? "or disambiguate visually via `tea.fastFindByImage(...)`"
    : "or inspect via `inspect(await tea.screenshot())` and tap coordinates with `tea.click([x, y])`";
  const ambiguousRow =
    `| \`ambiguous\` (warning) | Multi-match selector action acted on \`matchIndex=0\` by default (identical-bounds duplicates are auto-deduped); if another target was intended, narrow with \`anchorText\`, \`matchId\`, \`matchLabel\`, \`matchType\`, or \`matchMode: "exact"\`, pick \`matchIndex\` after \`uiTree()\`/\`findElements()\`, ${ambiguousTail}. |`;

  const rows: string[] = [];
  for (const entry of listReferenceRecoveryEntries(platform, visionConfigured)) {
    const cell = `${entry.summary} ${entry.next}`.replaceAll("|", "\\|");
    rows.push(`| \`${entry.code}\` | ${cell} |`);
    if (entry.code === "element_index_out_of_range") {
      rows.push(ambiguousRow);
    }
  }

  return `
## Error-Code Recovery Quick Table
| Code | Meaning & Next Step |
|---|---|
${rows.join("\n")}
`;
}

function buildMismatchNotice(
  requestedPlatform: TargetPlatform,
  activePlatform: TargetPlatform,
): string {
  return (
    `> **Platform Mismatch Notice:** Requested \`platform: "${requestedPlatform}"\`, ` +
    `but an active \`"${activePlatform}"\` session is currently open. ` +
    `Ignoring \`"${requestedPlatform}"\` and returning the \`"${activePlatform}"\` runtime API reference for the active session.\n\n`
  );
}

export function buildApiReference(
  server: TeaServer,
  platform: TargetPlatform,
  opts?: { requestedPlatform?: TargetPlatform },
): string {
  const visionConfigured = server.hasJevService();
  const mismatchNotice =
    opts?.requestedPlatform && opts.requestedPlatform !== platform
      ? buildMismatchNotice(opts.requestedPlatform, platform)
      : "";
  const corePart = buildCoreSection(platform, visionConfigured);
  const platformPart = PLATFORM_GUIDANCE[platform];
  const visionPart = visionConfigured
    ? VISION_CONFIGURED_GUIDANCE
    : VISION_UNCONFIGURED_GUIDANCE;
  const patternsPart = buildOrchestrationPatterns(platform, visionConfigured);
  const recoveryPart = buildRecoveryGuidance(platform, visionConfigured);
  return `${mismatchNotice}${corePart}${platformPart}${visionPart}${patternsPart}${recoveryPart}`.trim();
}
