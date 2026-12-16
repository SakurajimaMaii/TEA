import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DevicectlClient } from "../src/device/ios/device/devicectl.js";

const SYNTHETIC_CORE_ID = "11111111-2222-3333-4444-555555555555";
const SYNTHETIC_UDID = "00008030-0000000000000001";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe("DevicectlClient", () => {
  it("lists physical iOS devices, filters out non-iOS/virtual targets, and cleans up temp JSON files", async () => {
    const tempDir = makeTempDir("tea-devicectl-list-");
    let capturedJsonPath = "";

    const client = new DevicectlClient({
      tempDir: () => tempDir,
      execFile: async (file, args) => {
        expect(file).toBe("xcrun");
        expect(args.slice(0, 3)).toEqual(["devicectl", "list", "devices"]);
        const outIdx = args.indexOf("--json-output");
        expect(outIdx).toBeGreaterThan(0);
        capturedJsonPath = args[outIdx + 1]!;
        await fsp.writeFile(
          capturedJsonPath,
          JSON.stringify({
            info: { outcome: "success" },
            result: {
              devices: [
                {
                  identifier: SYNTHETIC_CORE_ID,
                  hardwareProperties: {
                    udid: SYNTHETIC_UDID,
                    platform: "iOS",
                    reality: "physical",
                    deviceType: "iPhone",
                  },
                  deviceProperties: {
                    name: "Lab iPhone",
                    osVersionNumber: "26.1.2",
                    developerModeStatus: "enabled",
                    ddiServicesAvailable: true,
                  },
                  connectionProperties: {
                    tunnelState: "connected",
                    pairingState: "paired",
                    transportType: "wired",
                  },
                },
                {
                  identifier: "22222222-2222-2222-2222-222222222222",
                  hardwareProperties: {
                    udid: "00008030-0000000000000099",
                    platform: "watchOS",
                    reality: "physical",
                    deviceType: "appleWatch",
                  },
                  deviceProperties: { name: "Lab Watch", osVersionNumber: "11.0" },
                  connectionProperties: { tunnelState: "connected", pairingState: "paired" },
                },
                {
                  identifier: "33333333-3333-3333-3333-333333333333",
                  hardwareProperties: {
                    udid: "SIM-UDID",
                    platform: "iOS",
                    reality: "virtual",
                  },
                  deviceProperties: { name: "Sim", osVersionNumber: "18.2" },
                  connectionProperties: { tunnelState: "connected", pairingState: "paired" },
                },
              ],
            },
          }),
        );
        return { success: true, stdout: "", stderr: "" };
      },
    });

    const devices = await client.listDevices();
    expect(devices).toEqual([
      {
        identifier: SYNTHETIC_CORE_ID,
        udid: SYNTHETIC_UDID,
        name: "Lab iPhone",
        osVersion: "26.1.2",
        osMajorVersion: 26,
        tunnelState: "connected",
        pairingState: "paired",
        developerModeStatus: "enabled",
      },
    ]);
    // Temp JSON file must be unlinked in finally
    expect(capturedJsonPath).not.toBe("");
    expect(fs.existsSync(capturedJsonPath)).toBe(false);
  });

  it("parses lockState and cleans up temp JSON even when devicectl fails", async () => {
    const tempDir = makeTempDir("tea-devicectl-lock-");
    let lastJsonPath = "";

    const client = new DevicectlClient({
      tempDir: () => tempDir,
      execFile: async (_file, args) => {
        const outIdx = args.indexOf("--json-output");
        lastJsonPath = args[outIdx + 1]!;
        if (args.includes("locked-id")) {
          await fsp.writeFile(
            lastJsonPath,
            JSON.stringify({
              info: { outcome: "success" },
              result: { passcodeRequired: true, unlockedSinceBoot: false },
            }),
          );
          return { success: true, stdout: "", stderr: "" };
        }
        await fsp.writeFile(
          lastJsonPath,
          JSON.stringify({
            info: { outcome: "failure" },
            error: { localizedDescription: "Device disconnected" },
          }),
        );
        return { success: false, stdout: "", stderr: "Device disconnected" };
      },
    });

    const locked = await client.getLockState("locked-id");
    expect(locked).toEqual({ passcodeRequired: true, unlockedSinceBoot: false });
    expect(fs.existsSync(lastJsonPath)).toBe(false);

    await expect(client.getLockState("missing-id")).rejects.toThrow(/Device disconnected/i);
    expect(fs.existsSync(lastJsonPath)).toBe(false);
  });

  it("places all flags strictly before positional bundleId in launchProcess", async () => {
    const tempDir = makeTempDir("tea-devicectl-launch-");
    let capturedArgs: string[] = [];

    const client = new DevicectlClient({
      tempDir: () => tempDir,
      execFile: async (_file, args) => {
        capturedArgs = [...args];
        const jsonPath = args[args.indexOf("--json-output") + 1]!;
        await fsp.writeFile(
          jsonPath,
          JSON.stringify({
            info: { outcome: "success" },
            result: { process: { processIdentifier: 4321 } },
          }),
        );
        return { success: true, stdout: "", stderr: "" };
      },
    });

    const launched = await client.launchProcess(
      SYNTHETIC_CORE_ID,
      "dev.tea.helper.uitests.xctrunner",
      {
        terminateExisting: true,
        activate: false,
        env: { TEA_HELPER_PORT: "18889", TEST_RUNNER_TEA_HELPER_PORT: "18889" },
      },
    );

    expect(launched).toEqual({ pid: 4321 });
    const bundleIdx = capturedArgs.indexOf("dev.tea.helper.uitests.xctrunner");
    expect(bundleIdx).toBe(capturedArgs.length - 1);
    expect(capturedArgs.indexOf("--device")).toBeLessThan(bundleIdx);
    expect(capturedArgs.indexOf("--terminate-existing")).toBeLessThan(bundleIdx);
    expect(capturedArgs.indexOf("--no-activate")).toBeLessThan(bundleIdx);
    expect(capturedArgs.indexOf("--json-output")).toBeLessThan(bundleIdx);
    const envFlagIdx = capturedArgs.indexOf("--environment-variables");
    expect(envFlagIdx).toBeGreaterThan(0);
    expect(envFlagIdx).toBeLessThan(bundleIdx);
    expect(JSON.parse(capturedArgs[envFlagIdx + 1]!)).toEqual({
      TEA_HELPER_PORT: "18889",
      TEST_RUNNER_TEA_HELPER_PORT: "18889",
    });
  });

  it("falls back from process terminate --kill to Xcode 15 process signal --signal SIGKILL", async () => {
    const tempDir = makeTempDir("tea-devicectl-term-");
    const calls: string[][] = [];

    const client = new DevicectlClient({
      tempDir: () => tempDir,
      execFile: async (_file, args) => {
        calls.push([...args]);
        const jsonPath = args[args.indexOf("--json-output") + 1]!;
        if (args.includes("terminate")) {
          return {
            success: false,
            stdout: "",
            stderr: "Error: Unknown subcommand 'terminate'",
          };
        }
        await fsp.writeFile(jsonPath, JSON.stringify({ info: { outcome: "success" }, result: {} }));
        return { success: true, stdout: "", stderr: "" };
      },
    });

    await client.terminateProcess(SYNTHETIC_CORE_ID, 9876);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(
      expect.arrayContaining(["devicectl", "device", "process", "terminate", "--pid", "9876", "--kill"]),
    );
    expect(calls[1]).toEqual(
      expect.arrayContaining([
        "devicectl",
        "device",
        "process",
        "signal",
        "--pid",
        "9876",
        "--signal",
        "SIGKILL",
      ]),
    );
  });

  it("lists apps with --include-all-apps, checks hasInstalledApp with --bundle-id, and manages systemCrashLogs", async () => {
    const tempDir = makeTempDir("tea-devicectl-misc-");
    const calls: string[][] = [];

    const client = new DevicectlClient({
      tempDir: () => tempDir,
      execFile: async (_file, args) => {
        calls.push([...args]);
        const jsonPath = args[args.indexOf("--json-output") + 1]!;
        if (args[2] === "info" && args[3] === "apps") {
          await fsp.writeFile(
            jsonPath,
            JSON.stringify({
              info: { outcome: "success" },
              result: {
                apps: [
                  {
                    bundleIdentifier: "com.example.shop",
                    name: "Shop",
                    version: "2.1.0",
                    isRemovable: true,
                    isHidden: false,
                    isAppClip: false,
                    isDeveloper: true,
                  },
                  {
                    bundleIdentifier: "com.apple.Preferences",
                    name: "Settings",
                    removable: false,
                    hidden: false,
                    appClip: false,
                    developer: false,
                  },
                ],
              },
            }),
          );
          return { success: true, stdout: "", stderr: "" };
        }
        if (args[2] === "info" && args[3] === "files") {
          await fsp.writeFile(
            jsonPath,
            JSON.stringify({
              info: { outcome: "success" },
              result: {
                files: [
                  {
                    name: "Shop-2026-12-09-101500.ips",
                    relativePath: "Shop-2026-12-09-101500.ips",
                    resources: {
                      fileSize: 2048,
                      lastModDate: "2026-12-09T10:15:00Z",
                      isDirectory: false,
                    },
                  },
                  {
                    name: "Retired",
                    relativePath: "Retired",
                    resources: { isDirectory: true },
                    files: [
                      {
                        name: "Old-2026-12-09-090000.ips",
                        relativePath: "Retired/Old-2026-12-09-090000.ips",
                        resources: { fileSize: 1024, isDirectory: false },
                      },
                    ],
                  },
                ],
              },
            }),
          );
          return { success: true, stdout: "", stderr: "" };
        }
        if (args[2] === "copy" && args[3] === "from") {
          await fsp.writeFile(jsonPath, JSON.stringify({ info: { outcome: "success" }, result: {} }));
          return { success: true, stdout: "", stderr: "" };
        }
        if (args[2] === "install" && args[3] === "app") {
          await fsp.writeFile(jsonPath, JSON.stringify({ info: { outcome: "success" }, result: {} }));
          return { success: true, stdout: "", stderr: "" };
        }
        throw new Error(`Unexpected args: ${args.join(" ")}`);
      },
    });

    const apps = await client.listApps(SYNTHETIC_CORE_ID);
    expect(apps).toHaveLength(2);
    expect(apps[0]!.bundleIdentifier).toBe("com.example.shop");
    expect(apps[1]).toEqual({
      bundleIdentifier: "com.apple.Preferences",
      name: "Settings",
      isRemovable: false,
      isHidden: false,
      isDeveloper: false,
    });
    expect(calls[0]).toContain("--include-all-apps");

    const installed = await client.hasInstalledApp(SYNTHETIC_CORE_ID, "com.example.shop");
    expect(installed).toBe(true);
    expect(calls[1]).toContain("--bundle-id");
    expect(calls[1]).toContain("com.example.shop");

    const crashes = await client.listCrashFiles(SYNTHETIC_CORE_ID);
    expect(crashes).toHaveLength(2);
    expect(crashes[0]).toEqual({
      name: "Shop-2026-12-09-101500.ips",
      relativePath: "Shop-2026-12-09-101500.ips",
      modifiedEpochMs: Date.parse("2026-12-09T10:15:00Z"),
    });
    expect(crashes[1]!.relativePath).toBe("Retired/Old-2026-12-09-090000.ips");
    expect(calls[2]).toEqual(expect.arrayContaining(["--domain-type", "systemCrashLogs"]));

    await client.copyCrashFile(
      SYNTHETIC_CORE_ID,
      "Shop-2026-12-09-101500.ips",
      path.join(tempDir, "Shop.ips"),
    );
    expect(calls[3]).toEqual(
      expect.arrayContaining([
        "copy",
        "from",
        "--domain-type",
        "systemCrashLogs",
        "--source",
        "Shop-2026-12-09-101500.ips",
        "--destination",
        path.join(tempDir, "Shop.ips"),
      ]),
    );

    await client.installApp(SYNTHETIC_CORE_ID, "/tmp/Runner.app");
    expect(calls[4]!.at(-1)).toBe("/tmp/Runner.app");
    expect(calls[4]!.indexOf("--json-output")).toBeLessThan(calls[4]!.indexOf("/tmp/Runner.app"));
  });

  it("listProcesses and terminateProcessesByName clean up stale runners best-effort", async () => {
    const tempDir = makeTempDir("tea-devicectl-procs-");
    const terminatedPids: string[] = [];

    const client = new DevicectlClient({
      tempDir: () => tempDir,
      execFile: async (_file, args) => {
        const jsonPath = args[args.indexOf("--json-output") + 1]!;
        if (args[2] === "info" && args[3] === "processes") {
          await fsp.writeFile(
            jsonPath,
            JSON.stringify({
              info: { outcome: "success" },
              result: {
                runningProcesses: [
                  {
                    processIdentifier: 101,
                    executable:
                      "file:///private/var/containers/Bundle/Application/UUID/TeaHelperUITests-Runner.app/TeaHelperUITests-Runner",
                  },
                  {
                    processIdentifier: 202,
                    executable: {
                      path: "/private/var/containers/Bundle/Application/UUID/TeaHelperUITests-Runner.app/TeaHelperUITests-Runner",
                    },
                  },
                  {
                    processIdentifier: 303,
                    executable: "/private/var/containers/Bundle/Application/APP/ShopApp.app/ShopApp",
                  },
                ],
              },
            }),
          );
          return { success: true, stdout: "", stderr: "" };
        }
        if (args[2] === "process" && args[3] === "terminate") {
          const pidIdx = args.indexOf("--pid");
          terminatedPids.push(args[pidIdx + 1]!);
          await fsp.writeFile(jsonPath, JSON.stringify({ info: { outcome: "success" }, result: {} }));
          return { success: true, stdout: "", stderr: "" };
        }
        return { success: false, stdout: "", stderr: "unexpected" };
      },
    });

    const count = await client.terminateProcessesByName(SYNTHETIC_CORE_ID, "TeaHelperUITests-Runner");
    expect(count).toBe(2);
    expect(terminatedPids).toEqual(["101", "202"]);

    // Best-effort tolerance when devicectl info processes fails
    const failingClient = new DevicectlClient({
      tempDir: () => tempDir,
      execFile: async () => ({ success: false, stdout: "", stderr: "tunnel error" }),
    });
    expect(
      await failingClient.terminateProcessesByName(SYNTHETIC_CORE_ID, "TeaHelperUITests-Runner"),
    ).toBe(0);
  });
});
