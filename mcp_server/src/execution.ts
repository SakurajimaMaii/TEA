import { isIosPlatform, type TargetPlatform } from "./device/types.js";

export const HOLD_MS = 700;

export function foregroundHeader(
  platform: TargetPlatform,
  value: string | null | undefined,
): string {
  const label = isIosPlatform(platform) ? "app" : "page";
  return `${label}: ${value && value.length > 0 ? value : "null"}`;
}

export function foregroundField(
  platform: TargetPlatform,
  value: string | null,
): { app: string | null } | { page: string | null } {
  return isIosPlatform(platform) ? { app: value } : { page: value };
}

export function currentForegroundField(
  platform: TargetPlatform,
  value: string | null,
): { currentApp: string | null } | { currentPage: string | null } {
  return isIosPlatform(platform) ? { currentApp: value } : { currentPage: value };
}
