export function computeAndroidVersionCode(semver: string): number;

export function assertTagMatchesPackageVersion(tag: string, pkgVersion: string): string;

export function stageNpmPackageAssets(opts: {
  repoRoot: string;
  apkPath: string;
  metadataPath: string;
  expectedVersion?: string;
  expectedVersionCode?: number;
}): {
  stagedApk: string;
  stagedMetadata: string;
};

export function buildReleaseBundle(opts: {
  repoRoot: string;
  version: string;
  apkPath: string;
  iosSimulatorZipPath?: string;
  outDir: string;
}): {
  apkOut: string;
  iosSimulatorZipOut?: string;
  skillsZipOut: string;
  checksumsOut: string;
};
