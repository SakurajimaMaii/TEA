import { isIosPlatform, type TargetPlatform } from "./device/types.js";

export type FailureCode =
  | "session_missing"
  | "helper_setup_required"
  | "device_unreachable"
  | "device_locked"
  | "app_not_ready"
  | "device_not_paired"
  | "developer_mode_disabled"
  | "signing_identity_missing"
  | "authentication_failed"
  | "timeout"
  | "element_not_found"
  | "element_index_out_of_range"
  | "stale_element"
  | "target_occluded"
  | "no_focus"
  | "not_editable"
  | "set_text_rejected"
  | "clipboard_failed"
  | "key_failed"
  | "unsupported_key"
  | "screenshot_failed"
  | "screenshot_unsupported"
  | "display_metrics_unavailable"
  | "screen_geometry_changed"
  | "set_text_failed"
  | "bad_request"
  | "interrupted"
  | "invalid_argument"
  | "invalid_selector"
  | "vision_error"
  | "vision_not_configured"
  | "vision_target_not_found"
  | "internal"
  | "command_failed";

export type FailureReferenceScope = "all" | "android" | "ios" | "ios-device";

export interface FailureRecoveryEntry {
  code: FailureCode;
  summary: string;
  next: string;
}

interface FailureCatalogEntry {
  summary: string;
  next: string;
  referenceScope?: FailureReferenceScope;
  visionGate?: "configured" | "unconfigured";
}

const CATALOG: Partial<Record<FailureCode, FailureCatalogEntry>> = {
  session_missing: {
    summary: "No active device session exists.",
    next: "Call top-level `preflight` first to bind a device and open a session.",
    referenceScope: "all",
  },
  helper_setup_required: {
    summary: "The device helper is not built, signed, installed, or up to date for this target.",
    next: "Run the helper setup command shown in `detail` in a terminal to build/sign/install with live progress, then retry `preflight`.",
    referenceScope: "all",
  },
  device_not_paired: {
    summary: "The device is not paired with this host computer.",
    next: "Unlock the device, tap \"Trust This Computer\", verify pairing, and retry `preflight`.",
    referenceScope: "ios-device",
  },
  developer_mode_disabled: {
    summary: "Developer Mode is disabled on the target device.",
    next: "Enable Developer Mode in device Settings, reboot the device, unlock it, and retry `preflight`.",
    referenceScope: "ios-device",
  },
  signing_identity_missing: {
    summary: "No valid code-signing certificate was found in the host Keychain.",
    next: "Sign in to Xcode or install a valid Apple Development signing certificate in Keychain, run the helper setup script, and retry `preflight`.",
    referenceScope: "ios-device",
  },
  app_not_ready: {
    summary:
      "The foreground or requested application is still starting and its accessibility service is not ready yet.",
    next: "Wait briefly and poll `tea.isAccessibilityReady(appId?)` (pass the launched bundle ID after `openApp`, or omit to check the foreground app) until `ready === true`, or capture `tea.screenshot()` to observe the launch screen, before calling `uiTree()`, `findElements()`, or selector/ref actions.",
    referenceScope: "ios",
  },
  stale_element: {
    summary: "The referenced element is no longer present, visible, or of the same type in the current UI.",
    next: "Re-run `tea.uiTree()` to inspect the current UI and obtain fresh `@eN` refs before retrying.",
    referenceScope: "ios",
  },
  element_not_found: {
    summary: "No matching UI element was found on the current screen.",
    next: "Inspect `tea.uiTree()` (check `clipped=`/`off-screen` hints or multiple windows; pass `{ includeSystemUi: true }` only for unfocused system bars/overlays such as the status or navigation bar), refine the selector, swipe via `tea.swipe(...)` to reveal off-screen content, or locate visually via `tea.screenshot()` + `tea.fastFindByImage(shot, \"...\")`.",
    referenceScope: "all",
  },
  element_index_out_of_range: {
    summary: "The requested `matchIndex` exceeded the number of matching elements.",
    next: "Re-run `tea.uiTree()` or `tea.findElements()` to check the current match count before choosing an index.",
    referenceScope: "all",
  },
  target_occluded: {
    summary: "The target element is obscured by an overlapping overlay, modal, higher window, or on-screen keyboard.",
    next: "Inspect `tea.uiTree()` or `inspect(await tea.screenshot())` to identify the blocking overlay, modal, window, or keyboard, dismiss or handle it first (or swipe the target into view if needed), and retry.",
    referenceScope: "all",
  },
  no_focus: {
    summary: "No editable field currently has input focus.",
    next: "Focus the target input field explicitly via `tea.click(...)`, wait `>= 200ms` for focus and keyboard state to settle, then call `tea.typeText(...)`.",
    referenceScope: "android",
  },
  not_editable: {
    summary: "The focused control does not accept direct text entry.",
    next: "Locate an editable child/sibling node via `tea.uiTree()`, focus it via `tea.click(...)` and wait `>= 200ms` before calling `tea.typeText(...)`, or use `tea.setClipboard(text)` and trigger paste via the platform's paste mechanism.",
    referenceScope: "android",
  },
  set_text_rejected: {
    summary: "The target field rejected direct text entry.",
    next: "Use `tea.setClipboard(text)` and trigger paste via the platform's paste mechanism instead.",
    referenceScope: "android",
  },
  set_text_failed: {
    summary: "Text entry could not be delivered to the focused field.",
    next: "Verify focus and field state in `tea.uiTree()`, focus the input via `tea.click(...)` and wait `>= 200ms` before retrying `tea.typeText(...)`, or use `tea.setClipboard(text)` with the platform's paste flow.",
    referenceScope: "ios",
  },
  clipboard_failed: {
    summary: "Could not write text to the device clipboard.",
    next: "Verify the device session is active and retry `tea.setClipboard(text)`, or use `tea.typeText(...)` on supported fields.",
    referenceScope: "all",
  },
  key_failed: {
    summary: "The device rejected the key event.",
    next: "Inspect current state via `tea.uiTree()` before retrying.",
    referenceScope: "all",
  },
  unsupported_key: {
    summary: "The requested key is not supported on the current platform.",
    next: "Inspect `supportedKeys` from `tea.getCapabilities()` and choose a supported key, or interact with on-screen UI controls via `tea.click` / `tea.swipe`.",
    referenceScope: "all",
  },
  display_metrics_unavailable: {
    summary: "Could not read physical display dimensions from the device.",
    next: "Verify the screen is unlocked and active, then retry or re-run `preflight`.",
    referenceScope: "all",
  },
  vision_target_not_found: {
    summary: "The visual target was absent, refused, or below `minPresenceProbability`.",
    next: "Escalate by passing the same `shot` to `inspect(shot)` for direct inspection, or switch to semantic-tree selectors.",
    referenceScope: "all",
    visionGate: "configured",
  },
  vision_not_configured: {
    summary: "Visual localization service is not configured in this server environment.",
    next: "Use `tea.uiTree()`, `tea.findElements()`, `inspect(await tea.screenshot())`, and coordinate `tea.click([x, y])` / `tea.swipe(...)` instead.",
    referenceScope: "all",
    visionGate: "unconfigured",
  },
  screen_geometry_changed: {
    summary: "Screen dimensions changed since the coordinates or visual location were captured.",
    next: "Re-read `tea.uiTree()` or capture a fresh `tea.screenshot()` before retrying coordinate or located clicks.",
    referenceScope: "all",
  },
  invalid_selector: {
    summary: "The element selector or regex pattern is invalid or unsupported.",
    next: "Provide at least one `match*` field and stick to literals, character classes, groups, alternation, quantifiers, anchors, and ASCII `\\d`/`\\w`/`\\s`.",
    referenceScope: "all",
  },
  timeout: {
    summary: "The request timed out before completion; prior effects may still have occurred.",
    next: "Inspect `tea.uiTree()`, `inspect(await tea.screenshot())`, or the run `timeline:` to verify actual state before repeating any action.",
    referenceScope: "all",
  },
  device_locked: {
    summary: "The device screen is locked.",
    next: "Unlock the device screen, then retry or re-run `preflight`.",
    referenceScope: "ios",
  },
  device_unreachable: {
    summary: "The device connection or helper channel became unreachable.",
    next: "Verify device connectivity and call top-level `preflight` to reattach.",
    referenceScope: "all",
  },
  screenshot_failed: {
    summary: "The device could not capture a screenshot (often due to protected/secure window flags).",
    next: "Observe and operate through `tea.uiTree()` and `tea.findElements()` without relying on screenshots.",
    referenceScope: "all",
  },
  screenshot_unsupported: {
    summary: "Direct helper screenshots are not supported on this OS version.",
    next: "Re-run `preflight` so session capabilities are detected properly, or observe via `tea.uiTree()`.",
    referenceScope: "android",
  },
  authentication_failed: {
    summary: "The device helper rejected the session token.",
    next: "Call top-level `preflight` to re-establish the device session.",
    referenceScope: "android",
  },
  bad_request: {
    summary: "The device helper rejected the request because one or more parameters or bounds were invalid.",
    next: "Call `tea_get_api_reference` to verify parameter bounds and formats, inspect current state via `tea.uiTree()`, then fix the arguments and retry.",
    referenceScope: "all",
  },
  interrupted: {
    summary: "The dispatched gesture or action was interrupted by the system before completion.",
    next: "Inspect current state via `tea.uiTree()`, `inspect(await tea.screenshot())`, or `timeline:` to verify what happened before deciding whether to retry.",
    referenceScope: "android",
  },
  invalid_argument: {
    summary: "One or more arguments were invalid.",
    next: "Call `tea_get_api_reference` for exact parameter names and bounds, then fix and retry.",
    referenceScope: "all",
  },
  vision_error: {
    summary: "The visual localization service failed or returned an unusable answer.",
    next: "Inspect the returned diagnostic reason (do not blindly retry permanent HTTP 401/403 access or auth errors), retry only if transient, or escalate via `inspect(shot)` / `tea.uiTree()`.",
    referenceScope: "all",
    visionGate: "configured",
  },
  internal: {
    summary: "The device helper encountered an unexpected internal error.",
    next: "Inspect `detail` and current state via `tea.uiTree()` or `inspect(await tea.screenshot())`; if the issue persists, re-run `preflight`.",
    referenceScope: "all",
  },
};

const UNCONFIGURED_VISION_NEXT: Partial<Record<FailureCode, string>> = {
  element_not_found:
    "Inspect `tea.uiTree()` (check `clipped=`/`off-screen` hints or multiple windows; pass `{ includeSystemUi: true }` only for unfocused system bars/overlays such as the status or navigation bar), refine the selector, swipe via `tea.swipe(...)` to reveal off-screen content, or inspect visually via `inspect(await tea.screenshot())` and tap coordinates with `tea.click([x, y])`.",
};

function matchesReferenceScope(
  scope: FailureReferenceScope,
  platform: TargetPlatform,
): boolean {
  switch (scope) {
    case "all":
      return true;
    case "android":
      return platform === "android";
    case "ios":
      return isIosPlatform(platform);
    case "ios-device":
      return platform === "ios-device";
  }
}

export function listReferenceRecoveryEntries(
  platform: TargetPlatform,
  visionConfigured: boolean,
): FailureRecoveryEntry[] {
  const entries: FailureRecoveryEntry[] = [];
  for (const [code, entry] of Object.entries(CATALOG) as Array<
    [FailureCode, FailureCatalogEntry | undefined]
  >) {
    if (!entry?.referenceScope) continue;
    if (!matchesReferenceScope(entry.referenceScope, platform)) continue;
    if (entry.visionGate === "configured" && !visionConfigured) continue;
    if (entry.visionGate === "unconfigured" && visionConfigured) continue;
    const next = !visionConfigured
      ? (UNCONFIGURED_VISION_NEXT[code] ?? entry.next)
      : entry.next;
    entries.push({
      code,
      summary: entry.summary,
      next,
    });
  }
  return entries;
}

export interface ErrorLike {
  code?: string;
  message: string;
}

const READ_ONLY_TIMEOUT_OPS = new Set([
  "uiTree",
  "findElements",
  "screenshot",
  "listApps",
  "isAccessibilityReady",
  "getCapabilities",
  "waitTransient",
  "fastFindByImage",
]);

function resolveTimeoutNextHint(opName: string, fallback: string): string {
  if (opName === "preflight") {
    return "Verify device or simulator responsiveness and connectivity, then retry `preflight`.";
  }
  if (READ_ONLY_TIMEOUT_OPS.has(opName)) {
    return "Wait briefly for animations or the app main thread to settle, then retry this read in the same script (or capture `tea.screenshot()` to observe current state).";
  }
  return fallback;
}

export function failureSummary(code: string, fallback = "The device reported a command failure."): string {
  return CATALOG[code as FailureCode]?.summary ?? fallback;
}

export function errorDetail(
  error: ErrorLike,
  opName: string,
  targetHint?: string | null,
  opts?: { visionConfigured?: boolean },
): string {
  const code = error.code || "command_failed";
  const entry = CATALOG[code as FailureCode] ?? {
    summary: "The operation failed.",
    next: "Inspect current state via `tea.uiTree()` or `timeline:` before deciding the next step.",
  };
  const baseNext =
    opts?.visionConfigured === false
      ? (UNCONFIGURED_VISION_NEXT[code as FailureCode] ?? entry.next)
      : entry.next;
  const nextHint =
    code === "timeout" ? resolveTimeoutNextHint(opName, baseNext) : baseNext;
  const parts = [
    `[${code}] op=${opName}`,
    targetHint ? `target=${targetHint}` : null,
    `detail: ${error.message || entry.summary}`,
    `next: ${nextHint}`,
  ].filter(Boolean);
  return parts.join(" | ");
}
