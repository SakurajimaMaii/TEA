import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ApkVersionInfo {
  versionCode: number | null;
  versionName: string | null;
}

export interface ResolveApkOptions {
  cwd?: string;
  packageDir?: string;
  repoDir?: string;
}

function packageRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..");
}

function repoRoot(): string {
  return path.resolve(packageRoot(), "..");
}

export function resolveAdb(): string {
  const explicit = process.env.TEA_ADB?.trim() || process.env.ADB?.trim();
  if (explicit) return explicit;

  const exe = process.platform === "win32" ? "adb.exe" : "adb";
  const sdkRoots = [
    process.env.ANDROID_HOME?.trim(),
    process.env.ANDROID_SDK_ROOT?.trim(),
    path.join(os.homedir(), "Library", "Android", "sdk"),
    path.join(os.homedir(), "Android", "Sdk"),
  ].filter((v): v is string => Boolean(v));

  for (const sdkRoot of sdkRoots) {
    const candidate = path.join(sdkRoot, "platform-tools", exe);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return "adb";
}

export function resolveApk(opts?: ResolveApkOptions): string | null {
  const explicit = process.env.TEA_HELPER_APK?.trim();
  if (explicit) {
    const p = path.resolve(explicit);
    return existsSync(p) ? p : null;
  }

  const bases = [opts?.cwd ?? process.cwd(), opts?.repoDir ?? repoRoot()];
  const rels = [
    path.join("apps", "android-helper", "app", "build", "outputs", "apk", "debug", "app-debug.apk"),
    path.join("apps", "android-helper", "app", "build", "outputs", "apk", "release", "app-release.apk"),
  ];

  for (const base of bases) {
    for (const rel of rels) {
      const candidate = path.join(base, rel);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }

  const bundled = path.join(opts?.packageDir ?? packageRoot(), "apks", "app-release.apk");
  if (existsSync(bundled)) {
    return bundled;
  }
  return null;
}

export function apkVersionInfo(apkPath: string): ApkVersionInfo | null {
  const metaPath = path.join(path.dirname(apkPath), "output-metadata.json");
  if (!existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as {
      elements?: Array<{ versionCode?: unknown; versionName?: unknown }>;
    };
    const elem = meta.elements?.[0];
    const versionCode =
      typeof elem?.versionCode === "number" && Number.isInteger(elem.versionCode) && elem.versionCode > 0
        ? elem.versionCode
        : null;
    const versionName =
      typeof elem?.versionName === "string" && elem.versionName.trim()
        ? elem.versionName.trim()
        : null;
    if (versionCode === null && versionName === null) return null;
    return { versionCode, versionName };
  } catch {
    return null;
  }
}
