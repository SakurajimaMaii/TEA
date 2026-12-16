import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  deriveConcreteBundleIdAndEntitlements,
  ensureResignedDeviceRunner,
  parseProvisioningProfilePlist,
  parseValidCodesignIdentities,
  resolveProvisioningProfileAndIdentity,
} from "../src/device/ios/device/resigner.js";
import { parsePlistXml, serializePlistXml } from "../src/device/ios/plist.js";

const SYNTHETIC_UDID_1 = "00008030-0000000000000001";
const SYNTHETIC_UDID_2 = "00008030-0000000000000002";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeCert(seed: string): { der: Buffer; sha1: string } {
  const der = Buffer.from(`MOCK-DER-CERT-${seed}`, "utf8");
  const sha1 = createHash("sha1").update(der).digest("hex").toUpperCase();
  return { der, sha1 };
}

function buildProfileXml(opts: {
  uuid: string;
  name: string;
  teamId?: string;
  appIdPrefix?: string;
  applicationIdentifier: string;
  getTaskAllow?: boolean;
  certs: Buffer[];
  provisionedDevices?: string[];
  provisionsAllDevices?: boolean;
  expirationDate?: Date;
  includeKeychainGroups?: boolean;
}): string {
  const teamId = opts.teamId ?? "TEAM123456";
  const prefix = opts.appIdPrefix ?? teamId;
  const entitlements: Record<string, unknown> = {
    "application-identifier": opts.applicationIdentifier,
    "com.apple.developer.team-identifier": teamId,
    "get-task-allow": opts.getTaskAllow ?? true,
  };
  if (opts.includeKeychainGroups) {
    entitlements["keychain-access-groups"] = [`${prefix}.*`];
  }
  const dict: Record<string, unknown> = {
    UUID: opts.uuid,
    Name: opts.name,
    TeamIdentifier: [teamId],
    ApplicationIdentifierPrefix: [prefix],
    DeveloperCertificates: opts.certs,
    Entitlements: entitlements,
    ExpirationDate: opts.expirationDate ?? new Date("2030-01-01T00:00:00Z"),
  };
  if (opts.provisionedDevices !== undefined) {
    dict.ProvisionedDevices = opts.provisionedDevices;
  }
  if (opts.provisionsAllDevices !== undefined) {
    dict.ProvisionsAllDevices = opts.provisionsAllDevices;
  }
  return serializePlistXml(dict as Parameters<typeof serializePlistXml>[0]);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe("resigner plist codec", () => {
  it("round-trips nested dicts, arrays, dates, booleans, numbers, data, and XML entities", () => {
    const sample = {
      Name: `Tea & "Runner" <iOS> 'Test'`,
      Count: 42,
      Active: true,
      Disabled: false,
      Expires: new Date("2030-06-15T12:30:00.000Z"),
      Certs: [Buffer.from([0xde, 0xad, 0xbe, 0xef])],
      Nested: {
        EmptyArr: [],
        EmptyDict: {},
        EmptyStr: "",
      },
    };
    const xml = serializePlistXml(sample);
    const parsed = parsePlistXml(xml) as Record<string, unknown>;
    expect(parsed.Name).toBe(sample.Name);
    expect(parsed.Count).toBe(42);
    expect(parsed.Active).toBe(true);
    expect(parsed.Disabled).toBe(false);
    expect((parsed.Expires as Date).toISOString()).toBe("2030-06-15T12:30:00.000Z");
    expect(Buffer.isBuffer((parsed.Certs as unknown[])[0])).toBe(true);
    expect(((parsed.Certs as Buffer[])[0]).equals(Buffer.from([0xde, 0xad, 0xbe, 0xef]))).toBe(true);
    expect(parsed.Nested).toEqual({ EmptyArr: [], EmptyDict: {}, EmptyStr: "" });
  });
});

describe("parseValidCodesignIdentities", () => {
  it("keeps only valid identities and rejects revoked, expired, and untrusted entries", () => {
    const valid1 = "0123456789ABCDEF0123456789ABCDEF01234567";
    const revoked = "1111111111111111111111111111111111111111";
    const expired = "2222222222222222222222222222222222222222";
    const untrusted = "3333333333333333333333333333333333333333";
    const valid2 = "abcdef0123456789abcdef0123456789abcdef01";

    const stdout = [
      `  1) ${valid1} "Apple Development: Alice Example (TEAM123456)"`,
      `  2) ${revoked} "Apple Development: Revoked Cert (TEAM123456)" (CSSMERR_TP_CERT_REVOKED)`,
      `  3) ${expired} "Apple Development: Expired Cert (TEAM123456)" (CSSMERR_TP_CERT_EXPIRED)`,
      `  4) ${untrusted} "Apple Distribution: Untrusted (TEAM123456)" (CSSMERR_TP_NOT_TRUSTED)`,
      `  5) ${valid2} "iPhone Developer: Bob Example (TEAM999999)"`,
      `  6) ${valid1} "Apple Development: Alice Example (TEAM123456)"`,
      "     2 valid identities found",
    ].join("\n");

    const parsed = parseValidCodesignIdentities(stdout);
    expect(parsed).toEqual([
      { sha1: valid1, name: "Apple Development: Alice Example (TEAM123456)" },
      { sha1: valid2.toUpperCase(), name: "iPhone Developer: Bob Example (TEAM999999)" },
    ]);
  });
});

describe("deriveConcreteBundleIdAndEntitlements", () => {
  it("derives concrete application-identifier for universal wildcard TEAM.* (never literal '*')", () => {
    const cert = makeFakeCert("wild");
    const xml = buildProfileXml({
      uuid: "11111111-1111-1111-1111-111111111111",
      name: "Wildcard Dev",
      applicationIdentifier: "TEAM123456.*",
      certs: [cert.der],
      provisionedDevices: [SYNTHETIC_UDID_1],
      includeKeychainGroups: true,
    });
    const profile = parseProvisioningProfilePlist(xml, "/tmp/wild.mobileprovision");
    const derived = deriveConcreteBundleIdAndEntitlements(
      profile,
      "dev.tea.helper.uitests.xctrunner",
    );

    expect(derived.bundleId).toBe("dev.tea.helper.uitests.xctrunner");
    expect(derived.applicationIdentifier).toBe("TEAM123456.dev.tea.helper.uitests.xctrunner");
    expect(derived.applicationIdentifier).not.toContain("*");
    expect(derived.entitlementsXml).not.toContain("TEAM123456.*");

    const parsedEnt = parsePlistXml(derived.entitlementsXml) as Record<string, unknown>;
    expect(parsedEnt["application-identifier"]).toBe("TEAM123456.dev.tea.helper.uitests.xctrunner");
    expect(parsedEnt["com.apple.developer.team-identifier"]).toBe("TEAM123456");
    expect(parsedEnt["get-task-allow"]).toBe(true);
    expect(parsedEnt["keychain-access-groups"]).toEqual([
      "TEAM123456.dev.tea.helper.uitests.xctrunner",
    ]);
  });

  it("derives concrete bundle ID and application-identifier for prefix wildcard TEAM.com.acme.*", () => {
    const cert = makeFakeCert("prefix");
    const xml = buildProfileXml({
      uuid: "22222222-2222-2222-2222-222222222222",
      name: "Acme Prefix Wildcard",
      applicationIdentifier: "TEAM123456.com.acme.*",
      certs: [cert.der],
      provisionedDevices: [SYNTHETIC_UDID_1],
    });
    const profile = parseProvisioningProfilePlist(xml, "/tmp/prefix.mobileprovision");
    const derived = deriveConcreteBundleIdAndEntitlements(
      profile,
      "dev.tea.helper.uitests.xctrunner",
    );

    expect(derived.bundleId).toBe("com.acme.tea-helper.xctrunner");
    expect(derived.applicationIdentifier).toBe("TEAM123456.com.acme.tea-helper.xctrunner");
    expect(derived.applicationIdentifier).not.toContain("*");
    expect(derived.entitlementsXml).not.toContain("*");
  });

  it("uses exact bundle ID verbatim for explicit App ID profiles", () => {
    const cert = makeFakeCert("exact");
    const xml = buildProfileXml({
      uuid: "33333333-3333-3333-3333-333333333333",
      name: "Exact Runner",
      applicationIdentifier: "TEAM123456.org.example.customrunner",
      certs: [cert.der],
      provisionedDevices: [SYNTHETIC_UDID_1],
    });
    const profile = parseProvisioningProfilePlist(xml, "/tmp/exact.mobileprovision");
    const derived = deriveConcreteBundleIdAndEntitlements(
      profile,
      "dev.tea.helper.uitests.xctrunner",
    );

    expect(derived.bundleId).toBe("org.example.customrunner");
    expect(derived.applicationIdentifier).toBe("TEAM123456.org.example.customrunner");
  });

  it("rewrites only matching keychain-access-groups wildcards and preserves unrelated prefixes", () => {
    const cert = makeFakeCert("kc");
    const xml = serializePlistXml({
      UUID: "44444444-4444-4444-4444-444444444444",
      Name: "Keychain Prefix Test",
      TeamIdentifier: ["TEAM123456"],
      ApplicationIdentifierPrefix: ["TEAM123456"],
      DeveloperCertificates: [cert.der],
      ProvisionedDevices: [SYNTHETIC_UDID_1],
      ExpirationDate: new Date("2030-01-01T00:00:00Z"),
      Entitlements: {
        "application-identifier": "TEAM123456.com.acme.*",
        "com.apple.developer.team-identifier": "TEAM123456",
        "get-task-allow": true,
        "keychain-access-groups": [
          "TEAM123456.com.acme.*",
          "TEAM123456.com.other.*",
          "TEAM123456.com.shared.vault",
        ],
      },
    });
    const profile = parseProvisioningProfilePlist(xml, "/tmp/kc.mobileprovision");
    const derived = deriveConcreteBundleIdAndEntitlements(
      profile,
      "dev.tea.helper.uitests.xctrunner",
    );
    const parsedEnt = parsePlistXml(derived.entitlementsXml) as Record<string, unknown>;
    expect(parsedEnt["keychain-access-groups"]).toEqual([
      "TEAM123456.com.acme.tea-helper.xctrunner",
      "TEAM123456.com.other.*",
      "TEAM123456.com.shared.vault",
    ]);
  });
});

describe("resolveProvisioningProfileAndIdentity", () => {
  it("scans Xcode 16+ directory before legacy, dedupes by UUID, normalizes UDIDs, and skips invalid profiles", async () => {
    const homeDir = makeTempDir("tea-resign-home-");
    const xcodeDir = path.join(
      homeDir,
      "Library/Developer/Xcode/UserData/Provisioning Profiles",
    );
    const legacyDir = path.join(homeDir, "Library/MobileDevice/Provisioning Profiles");
    await fsp.mkdir(xcodeDir, { recursive: true });
    await fsp.mkdir(legacyDir, { recursive: true });

    const validCert = makeFakeCert("valid-dev");
    const revokedCert = makeFakeCert("revoked-dev");

    const sharedUuid = "aaaa1111-1111-1111-1111-111111111111";
    const xcodeGoodPath = path.join(xcodeDir, "good.mobileprovision");
    const legacyDupPath = path.join(legacyDir, "dup.mobileprovision");
    const expiredPath = path.join(xcodeDir, "expired.mobileprovision");
    const appStorePath = path.join(xcodeDir, "appstore.mobileprovision");
    const wrongUdidPath = path.join(legacyDir, "wrong-udid.mobileprovision");
    const revokedCertPath = path.join(legacyDir, "revoked.mobileprovision");

    const xmlByPath = new Map<string, string>([
      [
        xcodeGoodPath,
        buildProfileXml({
          uuid: sharedUuid,
          name: "Xcode16 Wildcard",
          applicationIdentifier: "TEAM123456.*",
          certs: [validCert.der],
          // Stored without hyphens to verify hyphen-insensitive UDID matching
          provisionedDevices: [SYNTHETIC_UDID_1.replace(/-/g, "").toUpperCase()],
          expirationDate: new Date("2030-05-01T00:00:00Z"),
        }),
      ],
      [
        legacyDupPath,
        buildProfileXml({
          uuid: sharedUuid,
          name: "Legacy Duplicate",
          applicationIdentifier: "TEAM123456.*",
          certs: [validCert.der],
          provisionedDevices: [SYNTHETIC_UDID_1],
          expirationDate: new Date("2030-05-01T00:00:00Z"),
        }),
      ],
      [
        expiredPath,
        buildProfileXml({
          uuid: "bbbb2222-2222-2222-2222-222222222222",
          name: "Expired Profile",
          applicationIdentifier: "TEAM123456.*",
          certs: [validCert.der],
          provisionedDevices: [SYNTHETIC_UDID_1],
          expirationDate: new Date("2020-01-01T00:00:00Z"),
        }),
      ],
      [
        appStorePath,
        buildProfileXml({
          uuid: "cccc3333-3333-3333-3333-333333333333",
          name: "App Store Dist",
          applicationIdentifier: "TEAM123456.com.example.app",
          certs: [validCert.der],
          // No ProvisionedDevices and ProvisionsAllDevices false -> App Store profile
          provisionsAllDevices: false,
          expirationDate: new Date("2030-05-01T00:00:00Z"),
        }),
      ],
      [
        wrongUdidPath,
        buildProfileXml({
          uuid: "dddd4444-4444-4444-4444-444444444444",
          name: "Other Device",
          applicationIdentifier: "TEAM123456.*",
          certs: [validCert.der],
          provisionedDevices: [SYNTHETIC_UDID_2],
          expirationDate: new Date("2030-05-01T00:00:00Z"),
        }),
      ],
      [
        revokedCertPath,
        buildProfileXml({
          uuid: "eeee5555-5555-5555-5555-555555555555",
          name: "Revoked Cert Profile",
          applicationIdentifier: "TEAM123456.*",
          certs: [revokedCert.der],
          provisionedDevices: [SYNTHETIC_UDID_1],
          expirationDate: new Date("2030-05-01T00:00:00Z"),
        }),
      ],
    ]);

    for (const filePath of xmlByPath.keys()) {
      await fsp.writeFile(filePath, "mock-cms-payload");
    }

    const resolved = await resolveProvisioningProfileAndIdentity({
      udid: SYNTHETIC_UDID_1,
      homeDir,
      nowMs: Date.parse("2026-12-09T10:00:00Z"),
      execFile: async (file, args) => {
        if (file === "security" && args[0] === "find-identity") {
          return {
            success: true,
            stdout: [
              `  1) ${validCert.sha1} "Apple Development: Dev User (TEAM123456)"`,
              `  2) ${revokedCert.sha1} "Apple Development: Old User (TEAM123456)" (CSSMERR_TP_CERT_REVOKED)`,
              "     1 valid identities found",
            ].join("\n"),
            stderr: "",
          };
        }
        if (file === "security" && args[0] === "cms") {
          const inputIdx = args.indexOf("-i");
          const target = args[inputIdx + 1];
          const xml = xmlByPath.get(target);
          if (!xml) return { success: false, stdout: "", stderr: "not found" };
          return { success: true, stdout: xml, stderr: "" };
        }
        throw new Error(`Unexpected execFile: ${file} ${args.join(" ")}`);
      },
    });

    expect(resolved.discoverySource).toBe("auto-scanned");
    expect(resolved.profile.filePath).toBe(xcodeGoodPath);
    expect(resolved.profile.name).toBe("Xcode16 Wildcard");
    expect(resolved.certSha1).toBe(validCert.sha1);
    expect(resolved.skipped).toEqual({
      expired: 1,
      udidMismatch: 1,
      noMatchingCert: 1,
      appStoreOrNoDevices: 1,
      parseFailed: 0,
      duplicateUuid: 1,
    });
  });

  it("rejects explicit profile when device UDID is not provisioned", async () => {
    const tmp = makeTempDir("tea-resign-explicit-");
    const profilePath = path.join(tmp, "explicit.mobileprovision");
    await fsp.writeFile(profilePath, "mock-cms");

    const validCert = makeFakeCert("explicit-dev");
    const xml = buildProfileXml({
      uuid: "ffff6666-6666-6666-6666-666666666666",
      name: "Other Device Only",
      applicationIdentifier: "TEAM123456.*",
      certs: [validCert.der],
      provisionedDevices: [SYNTHETIC_UDID_2],
    });

    await expect(
      resolveProvisioningProfileAndIdentity({
        udid: SYNTHETIC_UDID_1,
        explicitProfilePath: profilePath,
        nowMs: Date.parse("2026-12-09T10:00:00Z"),
        execFile: async (file, args) => {
          if (file === "security" && args[0] === "find-identity") {
            return {
              success: true,
              stdout: `  1) ${validCert.sha1} "Apple Development: Dev User (TEAM123456)"\n`,
              stderr: "",
            };
          }
          if (file === "security" && args[0] === "cms") {
            return { success: true, stdout: xml, stderr: "" };
          }
          throw new Error(`Unexpected command: ${file}`);
        },
      }),
    ).rejects.toThrow(/ProvisionedDevices|UDID/i);
  });
});

describe("ensureResignedDeviceRunner", () => {
  it("signs strictly inside-out with concrete entitlements and reuses cache on repeat invocation", async () => {
    const tmp = makeTempDir("tea-resign-e2e-");
    const ipaPath = path.join(tmp, "TeaHelper-unsigned-arm64.ipa");
    const profilePath = path.join(tmp, "dev.mobileprovision");
    const cacheRootDir = path.join(tmp, "resign-cache");
    await fsp.writeFile(ipaPath, "FAKE-UNSIGNED-IPA-BYTES-v1");
    await fsp.writeFile(profilePath, "RAW-MOBILEPROVISION-BYTES");

    const validCert = makeFakeCert("e2e-dev");
    const profileXml = buildProfileXml({
      uuid: "99999999-8888-7777-6666-555555555555",
      name: "Wildcard Dev Profile",
      applicationIdentifier: "TEAM123456.*",
      certs: [validCert.der],
      provisionedDevices: [SYNTHETIC_UDID_1],
      includeKeychainGroups: true,
    });

    const codesignCalls: Array<{
      args: string[];
      entitlementsContent?: string;
    }> = [];
    const plutilCalls: string[][] = [];

    const mockExec = async (file: string, args: readonly string[]) => {
      if (file === "security" && args[0] === "find-identity") {
        return {
          success: true,
          stdout: `  1) ${validCert.sha1} "Apple Development: Test User (TEAM123456)"\n`,
          stderr: "",
        };
      }
      if (file === "security" && args[0] === "cms") {
        return { success: true, stdout: profileXml, stderr: "" };
      }
      if (file === "unzip") {
        const destDir = args[args.indexOf("-d") + 1]!;
        const appDir = path.join(destDir, "Payload", "TeaHelperUITests-Runner.app");
        await fsp.mkdir(path.join(appDir, "Frameworks", "TeaIosCore.framework"), {
          recursive: true,
        });
        await fsp.mkdir(path.join(appDir, "PlugIns", "TeaHelperUITests.xctest"), {
          recursive: true,
        });
        await fsp.writeFile(
          path.join(appDir, "Info.plist"),
          serializePlistXml({
            CFBundleIdentifier: "dev.tea.helper.uitests.xctrunner",
            CFBundleExecutable: "TeaHelperUITests-Runner",
          }),
        );
        await fsp.writeFile(
          path.join(appDir, "PlugIns", "TeaHelperUITests.xctest", "Info.plist"),
          serializePlistXml({
            CFBundleIdentifier: "dev.tea.helper.uitests",
            NSPrincipalClass: "TeaHelperUITests",
          }),
        );
        return { success: true, stdout: "", stderr: "" };
      }
      if (file === "plutil") {
        plutilCalls.push([...args]);
        return { success: true, stdout: "", stderr: "" };
      }
      if (file === "codesign") {
        const entIdx = args.indexOf("--entitlements");
        let entitlementsContent: string | undefined;
        if (entIdx >= 0 && args[entIdx + 1]) {
          entitlementsContent = await fsp.readFile(args[entIdx + 1]!, "utf8");
        }
        codesignCalls.push({ args: [...args], entitlementsContent });
        return { success: true, stdout: "", stderr: "" };
      }
      throw new Error(`Unexpected execFile: ${file} ${args.join(" ")}`);
    };

    const first = await ensureResignedDeviceRunner({
      udid: SYNTHETIC_UDID_1,
      ipaPath,
      cacheRootDir,
      explicitProfilePath: profilePath,
      nowMs: Date.parse("2026-12-09T10:00:00Z"),
      execFile: mockExec,
    });

    expect(first.reusedCache).toBe(false);
    expect(first.runnerBundleId).toBe("dev.tea.helper.uitests.xctrunner");
    expect(first.applicationIdentifier).toBe("TEAM123456.dev.tea.helper.uitests.xctrunner");
    expect(first.helperBundleIds).toEqual(["dev.tea.helper.uitests.xctrunner"]);
    expect(first.discoverySource).toBe("explicit");
    expect(fs.existsSync(first.signedAppPath)).toBe(true);
    expect(
      fs.readFileSync(path.join(first.signedAppPath, "embedded.mobileprovision"), "utf8"),
    ).toBe("RAW-MOBILEPROVISION-BYTES");

    // Verify plutil updated Info.plist CFBundleIdentifier
    expect(plutilCalls).toHaveLength(1);
    expect(plutilCalls[0]).toEqual([
      "-replace",
      "CFBundleIdentifier",
      "-string",
      "dev.tea.helper.uitests.xctrunner",
      expect.stringContaining("Info.plist"),
    ]);

    // Verify strict inside-out codesign order: Frameworks -> PlugIns -> Runner.app
    expect(codesignCalls).toHaveLength(3);

    // 1. Frameworks/* (NO entitlements)
    expect(codesignCalls[0]!.args).toContain("--force");
    expect(codesignCalls[0]!.args).toContain("--timestamp=none");
    expect(codesignCalls[0]!.args).not.toContain("--entitlements");
    expect(codesignCalls[0]!.args.at(-1)).toMatch(/Frameworks\/TeaIosCore\.framework$/);

    // 2. PlugIns/*.xctest (NO entitlements)
    expect(codesignCalls[1]!.args).toContain("--force");
    expect(codesignCalls[1]!.args).toContain("--timestamp=none");
    expect(codesignCalls[1]!.args).not.toContain("--entitlements");
    expect(codesignCalls[1]!.args.at(-1)).toMatch(/PlugIns\/TeaHelperUITests\.xctest$/);

    // 3. Outer *-Runner.app (WITH concrete entitlements + DER + timestamp=none)
    expect(codesignCalls[2]!.args).toContain("--force");
    expect(codesignCalls[2]!.args).toContain("--entitlements");
    expect(codesignCalls[2]!.args).toContain("--generate-entitlement-der");
    expect(codesignCalls[2]!.args).toContain("--timestamp=none");
    expect(codesignCalls[2]!.args.at(-1)).toMatch(/TeaHelperUITests-Runner\.app$/);
    expect(codesignCalls[2]!.entitlementsContent).toBeDefined();
    expect(codesignCalls[2]!.entitlementsContent).not.toContain("TEAM123456.*");
    const parsedEnt = parsePlistXml(codesignCalls[2]!.entitlementsContent!) as Record<
      string,
      unknown
    >;
    expect(parsedEnt["application-identifier"]).toBe(
      "TEAM123456.dev.tea.helper.uitests.xctrunner",
    );

    // Second run with identical inputs must hit cache without re-running codesign
    codesignCalls.length = 0;
    const second = await ensureResignedDeviceRunner({
      udid: SYNTHETIC_UDID_1,
      ipaPath,
      cacheRootDir,
      explicitProfilePath: profilePath,
      nowMs: Date.parse("2026-12-09T10:00:00Z"),
      execFile: mockExec,
    });
    expect(second.reusedCache).toBe(true);
    expect(second.cacheKey).toBe(first.cacheKey);
    expect(second.signedAppPath).toBe(first.signedAppPath);
    expect(codesignCalls).toHaveLength(0);
  });

  it("rejects an unsigned .ipa that still contains XC*.framework", async () => {
    const tmp = makeTempDir("tea-resign-badipa-");
    const ipaPath = path.join(tmp, "bad.ipa");
    const profilePath = path.join(tmp, "dev.mobileprovision");
    await fsp.writeFile(ipaPath, "BAD-IPA");
    await fsp.writeFile(profilePath, "RAW-PROFILE");

    const validCert = makeFakeCert("badipa-dev");
    const profileXml = buildProfileXml({
      uuid: "12345678-1234-1234-1234-1234567890ab",
      name: "Dev",
      applicationIdentifier: "TEAM123456.*",
      certs: [validCert.der],
      provisionedDevices: [SYNTHETIC_UDID_1],
    });

    await expect(
      ensureResignedDeviceRunner({
        udid: SYNTHETIC_UDID_1,
        ipaPath,
        cacheRootDir: path.join(tmp, "cache"),
        explicitProfilePath: profilePath,
        nowMs: Date.parse("2026-12-09T10:00:00Z"),
        execFile: async (file, args) => {
          if (file === "security" && args[0] === "find-identity") {
            return {
              success: true,
              stdout: `  1) ${validCert.sha1} "Apple Development: Test (TEAM123456)"\n`,
              stderr: "",
            };
          }
          if (file === "security" && args[0] === "cms") {
            return { success: true, stdout: profileXml, stderr: "" };
          }
          if (file === "unzip") {
            const destDir = args[args.indexOf("-d") + 1]!;
            const appDir = path.join(destDir, "Payload", "TeaHelperUITests-Runner.app");
            await fsp.mkdir(path.join(appDir, "Frameworks", "XCTest.framework"), {
              recursive: true,
            });
            await fsp.writeFile(path.join(appDir, "Info.plist"), serializePlistXml({}));
            return { success: true, stdout: "", stderr: "" };
          }
          throw new Error(`Should not proceed to ${file}`);
        },
      }),
    ).rejects.toThrow(/XCTest\.framework|XC\*\.framework/i);
  });

  it("accepts ProvisionsAllDevices Enterprise profiles, cleans staging on codesign failure, and invalidates cache when ipa changes", async () => {
    const tmp = makeTempDir("tea-resign-edge-");
    const ipaPath = path.join(tmp, "helper.ipa");
    const profilePath = path.join(tmp, "enterprise.mobileprovision");
    const cacheRootDir = path.join(tmp, "cache");
    await fsp.writeFile(ipaPath, "IPA-V1");
    await fsp.writeFile(profilePath, "ENTERPRISE-PROFILE");

    const validCert = makeFakeCert("ent-dev");
    const profileXml = buildProfileXml({
      uuid: "77777777-6666-5555-4444-333333333333",
      name: "Enterprise In-House",
      applicationIdentifier: "TEAM123456.*",
      certs: [validCert.der],
      provisionsAllDevices: true,
      getTaskAllow: false,
    });

    let failCodesign = true;
    const mockExec = async (file: string, args: readonly string[]) => {
      if (file === "security" && args[0] === "find-identity") {
        return {
          success: true,
          stdout: `  1) ${validCert.sha1} "iPhone Distribution: Example Corp (TEAM123456)"\n`,
          stderr: "",
        };
      }
      if (file === "security" && args[0] === "cms") {
        return { success: true, stdout: profileXml, stderr: "" };
      }
      if (file === "unzip") {
        const destDir = args[args.indexOf("-d") + 1]!;
        const appDir = path.join(destDir, "Payload", "TeaHelperUITests-Runner.app");
        await fsp.mkdir(path.join(appDir, "PlugIns", "TeaHelperUITests.xctest"), {
          recursive: true,
        });
        await fsp.writeFile(path.join(appDir, "Info.plist"), serializePlistXml({}));
        return { success: true, stdout: "", stderr: "" };
      }
      if (file === "plutil") return { success: true, stdout: "", stderr: "" };
      if (file === "codesign") {
        if (failCodesign) {
          return { success: false, stdout: "", stderr: "errSecInternalComponent" };
        }
        return { success: true, stdout: "", stderr: "" };
      }
      throw new Error(`Unexpected: ${file}`);
    };

    // First attempt fails codesign -> staging must be cleaned up, cache must remain empty
    await expect(
      ensureResignedDeviceRunner({
        udid: SYNTHETIC_UDID_1,
        ipaPath,
        cacheRootDir,
        explicitProfilePath: profilePath,
        nowMs: Date.parse("2026-12-09T10:00:00Z"),
        execFile: mockExec,
      }),
    ).rejects.toThrow(/errSecInternalComponent/i);
    expect(await fsp.readdir(cacheRootDir)).toEqual([]);

    // Second attempt succeeds
    failCodesign = false;
    const v1 = await ensureResignedDeviceRunner({
      udid: SYNTHETIC_UDID_1,
      ipaPath,
      cacheRootDir,
      explicitProfilePath: profilePath,
      nowMs: Date.parse("2026-12-09T10:00:00Z"),
      execFile: mockExec,
    });
    expect(v1.reusedCache).toBe(false);

    // Updating the .ipa invalidates the cache key
    await fsp.writeFile(ipaPath, "IPA-V2-UPDATED");
    const v2 = await ensureResignedDeviceRunner({
      udid: SYNTHETIC_UDID_1,
      ipaPath,
      cacheRootDir,
      explicitProfilePath: profilePath,
      nowMs: Date.parse("2026-12-09T10:00:00Z"),
      execFile: mockExec,
    });
    expect(v2.reusedCache).toBe(false);
    expect(v2.cacheKey).not.toBe(v1.cacheKey);
  });

  it("preserves embedded WebDriverAgentLib.framework in xctest and app Frameworks and signs bottom-up before .xctest and .app", async () => {
    const tmp = makeTempDir("tea-resign-wda-");
    const ipaPath = path.join(tmp, "TeaHelper-unsigned-arm64.ipa");
    const profilePath = path.join(tmp, "dev.mobileprovision");
    const cacheRootDir = path.join(tmp, "resign-cache");
    await fsp.writeFile(ipaPath, "FAKE-UNSIGNED-WDA-IPA-BYTES");
    await fsp.writeFile(profilePath, "RAW-MOBILEPROVISION-BYTES");

    const validCert = makeFakeCert("wda-dev");
    const profileXml = buildProfileXml({
      uuid: "88888888-7777-6666-5555-444444444444",
      name: "WDA Wildcard Dev",
      applicationIdentifier: "TEAM123456.*",
      certs: [validCert.der],
      provisionedDevices: [SYNTHETIC_UDID_1],
    });

    const codesignCalls: Array<{
      args: string[];
      target: string;
      hadStaleSignatureAtSignTime: boolean;
    }> = [];

    const mockExec = async (file: string, args: readonly string[]) => {
      if (file === "security" && args[0] === "find-identity") {
        return {
          success: true,
          stdout: `  1) ${validCert.sha1} "Apple Development: WDA User (TEAM123456)"\n`,
          stderr: "",
        };
      }
      if (file === "security" && args[0] === "cms") {
        return { success: true, stdout: profileXml, stderr: "" };
      }
      if (file === "unzip") {
        const destDir = args[args.indexOf("-d") + 1]!;
        const appDir = path.join(destDir, "Payload", "TeaHelperUITests-Runner.app");
        const appWdaDir = path.join(appDir, "Frameworks", "WebDriverAgentLib.framework");
        const xctestWdaDir = path.join(
          appDir,
          "PlugIns",
          "TeaHelperUITests.xctest",
          "Frameworks",
          "WebDriverAgentLib.framework",
        );
        await fsp.mkdir(path.join(appWdaDir, "_CodeSignature"), { recursive: true });
        await fsp.writeFile(path.join(appWdaDir, "_CodeSignature", "CodeResources"), "stale");
        await fsp.writeFile(path.join(appWdaDir, "WebDriverAgentLib"), "binary");
        await fsp.mkdir(path.join(xctestWdaDir, "_CodeSignature"), { recursive: true });
        await fsp.writeFile(path.join(xctestWdaDir, "_CodeSignature", "CodeResources"), "stale");
        await fsp.writeFile(path.join(xctestWdaDir, "WebDriverAgentLib"), "binary");
        await fsp.writeFile(
          path.join(appDir, "Info.plist"),
          serializePlistXml({
            CFBundleIdentifier: "dev.tea.helper.uitests.xctrunner",
            CFBundleExecutable: "TeaHelperUITests-Runner",
          }),
        );
        await fsp.writeFile(
          path.join(appDir, "PlugIns", "TeaHelperUITests.xctest", "Info.plist"),
          serializePlistXml({
            CFBundleIdentifier: "dev.tea.helper.uitests",
          }),
        );
        return { success: true, stdout: "", stderr: "" };
      }
      if (file === "plutil") {
        return { success: true, stdout: "", stderr: "" };
      }
      if (file === "codesign") {
        const target = args.at(-1)!;
        const hadStaleSignatureAtSignTime = fs.existsSync(path.join(target, "_CodeSignature"));
        codesignCalls.push({ args: [...args], target, hadStaleSignatureAtSignTime });
        return { success: true, stdout: "", stderr: "" };
      }
      throw new Error(`Unexpected execFile: ${file} ${args.join(" ")}`);
    };

    const resigned = await ensureResignedDeviceRunner({
      udid: SYNTHETIC_UDID_1,
      ipaPath,
      cacheRootDir,
      explicitProfilePath: profilePath,
      nowMs: Date.parse("2026-12-10T10:00:00Z"),
      execFile: mockExec,
    });

    // Both embedded WebDriverAgentLib.framework copies remain intact in final signed .app
    expect(
      fs.existsSync(
        path.join(
          resigned.signedAppPath,
          "PlugIns",
          "TeaHelperUITests.xctest",
          "Frameworks",
          "WebDriverAgentLib.framework",
          "WebDriverAgentLib",
        ),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          resigned.signedAppPath,
          "Frameworks",
          "WebDriverAgentLib.framework",
          "WebDriverAgentLib",
        ),
      ),
    ).toBe(true);

    // Strict inside-out signing order:
    // 1. PlugIns/*.xctest/Frameworks/WebDriverAgentLib.framework
    // 2. Frameworks/WebDriverAgentLib.framework
    // 3. PlugIns/TeaHelperUITests.xctest
    // 4. TeaHelperUITests-Runner.app (with entitlements)
    expect(codesignCalls).toHaveLength(4);
    expect(codesignCalls[0]!.target).toMatch(
      /PlugIns\/TeaHelperUITests\.xctest\/Frameworks\/WebDriverAgentLib\.framework$/,
    );
    expect(codesignCalls[0]!.args).not.toContain("--entitlements");
    expect(codesignCalls[0]!.hadStaleSignatureAtSignTime).toBe(false);

    expect(codesignCalls[1]!.target).toMatch(/\/Frameworks\/WebDriverAgentLib\.framework$/);
    expect(codesignCalls[1]!.target).not.toContain("PlugIns");
    expect(codesignCalls[1]!.args).not.toContain("--entitlements");
    expect(codesignCalls[1]!.hadStaleSignatureAtSignTime).toBe(false);

    expect(codesignCalls[2]!.target).toMatch(/PlugIns\/TeaHelperUITests\.xctest$/);
    expect(codesignCalls[2]!.args).not.toContain("--entitlements");

    expect(codesignCalls[3]!.target).toMatch(/TeaHelperUITests-Runner\.app$/);
    expect(codesignCalls[3]!.args).toContain("--entitlements");
    expect(codesignCalls[3]!.args).toContain("--generate-entitlement-der");
  });
});
