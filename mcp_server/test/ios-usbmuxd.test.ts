import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parsePlistXml, serializePlistXml } from "../src/device/ios/plist.js";
import {
  UsbmuxForwarder,
  encodeUsbmuxPacket,
  htons,
  normalizeIosUdid,
} from "../src/device/ios/device/usbmuxd.js";

const SYNTHETIC_UDID_HYPHEN = "00008030-0000000000000001";
const SYNTHETIC_UDID_PLAIN = "000080300000000000000001";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

interface MockUsbmuxRecord {
  messageType: string;
  deviceId?: number;
  portNumber?: number;
}

async function startMockUsbmuxServer(opts: {
  devices: Array<{
    deviceId: number;
    serialNumber: string;
    connectionType: string;
  }>;
  connectResult?: number;
  coalescedInitialPayload?: Buffer;
  onPromotedStream?: (socket: net.Socket) => void;
}): Promise<{
  socketPath: string;
  requests: MockUsbmuxRecord[];
  close: () => Promise<void>;
}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tea-usbmux-"));
  const socketPath = path.join(dir, "usbmuxd.sock");
  const requests: MockUsbmuxRecord[] = [];
  const sockets = new Set<net.Socket>();

  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));

    let promoted = false;
    let buf = Buffer.alloc(0);

    const onData = (chunk: Buffer) => {
      if (promoted) return;
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 16) {
        const length = buf.readUInt32LE(0);
        if (buf.length < length) return;
        const tag = buf.readUInt32LE(12);
        const xml = buf.subarray(16, length).toString("utf8");
        const remainder = buf.subarray(length);
        buf = Buffer.alloc(0);

        const req = parsePlistXml(xml) as Record<string, unknown>;
        const messageType = String(req.MessageType ?? "");
        requests.push({
          messageType,
          deviceId: typeof req.DeviceID === "number" ? req.DeviceID : undefined,
          portNumber: typeof req.PortNumber === "number" ? req.PortNumber : undefined,
        });

        if (messageType === "ListDevices") {
          const replyXml = serializePlistXml({
            DeviceList: opts.devices.map((d) => ({
              DeviceID: d.deviceId,
              MessageType: "Attached",
              Properties: {
                DeviceID: d.deviceId,
                SerialNumber: d.serialNumber,
                ConnectionType: d.connectionType,
              },
            })),
          });
          sock.write(encodeUsbmuxPacket(tag, replyXml));
          buf = Buffer.from(remainder);
          continue;
        }

        if (messageType === "Connect") {
          const resultNumber = opts.connectResult ?? 0;
          const replyPacket = encodeUsbmuxPacket(
            tag,
            serializePlistXml({
              MessageType: "Result",
              Number: resultNumber,
            }),
          );

          if (resultNumber === 0) {
            promoted = true;
            sock.removeListener("data", onData);
            if (opts.coalescedInitialPayload) {
              // Deliberately coalesce Result=0 plist frame + first TCP bytes in a single write()
              sock.write(Buffer.concat([replyPacket, opts.coalescedInitialPayload]));
            } else {
              sock.write(replyPacket);
            }
            if (remainder.length > 0) {
              sock.unshift(remainder);
            }
            opts.onPromotedStream?.(sock);
          } else {
            sock.write(replyPacket);
            sock.end();
          }
          return;
        }
      }
    };

    sock.on("data", onData);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });

  const close = async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fsp.rm(dir, { recursive: true, force: true });
  };
  cleanups.push(close);
  return { socketPath, requests, close };
}

describe("usbmuxd binary protocol helpers", () => {
  it("byte-swaps ports via htons and normalizes hyphenated UDIDs", () => {
    expect(htons(8100)).toBe(42015);
    expect(htons(18889)).toBe(((18889 & 0xff) << 8) | ((18889 >> 8) & 0xff));
    expect(normalizeIosUdid(SYNTHETIC_UDID_HYPHEN)).toBe(SYNTHETIC_UDID_PLAIN);
    expect(normalizeIosUdid("  00008030-0000000000000001  ")).toBe(SYNTHETIC_UDID_PLAIN);
  });

  it("encodes 16-byte little-endian plist v1 header accurately", () => {
    const xml = serializePlistXml({ MessageType: "ListDevices" });
    const packet = encodeUsbmuxPacket(7, xml);
    const payload = Buffer.from(xml, "utf8");
    expect(packet.length).toBe(16 + payload.length);
    expect(packet.readUInt32LE(0)).toBe(16 + payload.length);
    expect(packet.readUInt32LE(4)).toBe(1); // version = 1 (plist)
    expect(packet.readUInt32LE(8)).toBe(8); // message = 8 (plist)
    expect(packet.readUInt32LE(12)).toBe(7); // tag
    expect(packet.subarray(16).toString("utf8")).toBe(xml);
  });
});

describe("UsbmuxForwarder", () => {
  it("prefers USB over Network for matching UDID, sends htons(port), and preserves coalesced trailing bytes", async () => {
    const coalescedFirstChunk = Buffer.from(
      "HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\nHELLO-",
      "utf8",
    );
    const receivedFromClient: string[] = [];

    const mock = await startMockUsbmuxServer({
      devices: [
        // Deliberately list Network entry FIRST to prove USB is strictly preferred
        {
          deviceId: 99,
          serialNumber: SYNTHETIC_UDID_PLAIN,
          connectionType: "Network",
        },
        {
          deviceId: 42,
          serialNumber: SYNTHETIC_UDID_PLAIN.toUpperCase(),
          connectionType: "USB",
        },
      ],
      connectResult: 0,
      coalescedInitialPayload: coalescedFirstChunk,
      onPromotedStream: (sock) => {
        sock.on("data", (d) => {
          receivedFromClient.push(d.toString("utf8"));
          if (receivedFromClient.join("").includes("GET /ping")) {
            sock.write("WORLD");
            sock.end();
          }
        });
      },
    });

    const forwarder = new UsbmuxForwarder();
    const handle = await forwarder.start(SYNTHETIC_UDID_HYPHEN, 18889, {
      socketPath: mock.socketPath,
    });
    cleanups.push(() => handle.close());

    const responseText = await new Promise<string>((resolve, reject) => {
      const client = net.createConnection({ host: "127.0.0.1", port: handle.localPort });
      const chunks: Buffer[] = [];
      client.on("connect", () => {
        client.write("GET /ping HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
      });
      client.on("data", (c) => chunks.push(c));
      client.on("error", reject);
      client.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });

    expect(responseText).toBe("HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\nHELLO-WORLD");

    const connectReq = mock.requests.find((r) => r.messageType === "Connect");
    expect(connectReq).toBeDefined();
    expect(connectReq?.deviceId).toBe(42);
    expect(connectReq?.portNumber).toBe(htons(18889));

    await handle.close();

    // After close(), local port must reject new connections
    await expect(
      new Promise<void>((resolve, reject) => {
        const probe = net.createConnection({ host: "127.0.0.1", port: handle.localPort });
        probe.once("connect", () => {
          probe.destroy();
          resolve();
        });
        probe.once("error", reject);
      }),
    ).rejects.toThrow();
  });

  it("reports clear connection refused error on Result=3 and refuses Network-only devices", async () => {
    const networkOnlyMock = await startMockUsbmuxServer({
      devices: [
        {
          deviceId: 77,
          serialNumber: SYNTHETIC_UDID_PLAIN,
          connectionType: "Network",
        },
      ],
    });
    const forwarder = new UsbmuxForwarder();
    await expect(
      forwarder.start(SYNTHETIC_UDID_HYPHEN, 18889, {
        socketPath: networkOnlyMock.socketPath,
      }),
    ).rejects.toThrow(/USB/i);

    const refusedMock = await startMockUsbmuxServer({
      devices: [
        {
          deviceId: 55,
          serialNumber: SYNTHETIC_UDID_PLAIN,
          connectionType: "USB",
        },
      ],
      connectResult: 3,
    });
    const errors: Error[] = [];
    const handle = await forwarder.start(SYNTHETIC_UDID_HYPHEN, 18889, {
      socketPath: refusedMock.socketPath,
      onConnectionError: (err) => errors.push(err),
    });
    cleanups.push(() => handle.close());

    await new Promise<void>((resolve) => {
      const client = net.createConnection({ host: "127.0.0.1", port: handle.localPort });
      client.on("close", () => resolve());
      client.on("error", () => resolve());
    });

    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors[0]!.message).toMatch(/Result=3|refused/i);
  });

  it("handles fragmented plist headers and immediate EOF after coalesced trailing payload", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tea-usbmux-frag-"));
    const socketPath = path.join(dir, "usbmuxd.sock");
    const server = net.createServer((sock) => {
      let buf = Buffer.alloc(0);
      sock.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (buf.length < 16) return;
        const len = buf.readUInt32LE(0);
        if (buf.length < len) return;
        const tag = buf.readUInt32LE(12);
        const xml = buf.subarray(16, len).toString("utf8");
        buf = Buffer.alloc(0);
        const req = parsePlistXml(xml) as Record<string, unknown>;
        if (req.MessageType === "ListDevices") {
          const reply = encodeUsbmuxPacket(
            tag,
            serializePlistXml({
              DeviceList: [
                {
                  DeviceID: 11,
                  Properties: {
                    DeviceID: 11,
                    SerialNumber: SYNTHETIC_UDID_PLAIN,
                    ConnectionType: "USB",
                  },
                },
              ],
            }),
          );
          // Drip-feed header in fragments (5 bytes, then 11 bytes, then body)
          sock.write(reply.subarray(0, 5));
          setTimeout(() => sock.write(reply.subarray(5, 16)), 5);
          setTimeout(() => sock.write(reply.subarray(16)), 10);
          return;
        }
        if (req.MessageType === "Connect") {
          const reply = encodeUsbmuxPacket(
            tag,
            serializePlistXml({ MessageType: "Result", Number: 0 }),
          );
          // Write Result=0 + full HTTP body and immediately half-close (FIN)
          sock.end(Buffer.concat([reply, Buffer.from("IMMEDIATE-EOF-BODY", "utf8")]));
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fsp.rm(dir, { recursive: true, force: true });
    });

    const forwarder = new UsbmuxForwarder();
    const handle = await forwarder.start(SYNTHETIC_UDID_HYPHEN, 8100, { socketPath });
    cleanups.push(() => handle.close());

    const body = await new Promise<string>((resolve, reject) => {
      const client = net.createConnection({ host: "127.0.0.1", port: handle.localPort });
      const chunks: Buffer[] = [];
      client.on("data", (c) => chunks.push(c));
      client.on("error", reject);
      client.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });

    expect(body).toBe("IMMEDIATE-EOF-BODY");
  });

  it("does not fire pre-connect onConnectionError on post-promotion socket resets", async () => {
    let promotedMuxSide: net.Socket | null = null;
    const mock = await startMockUsbmuxServer({
      devices: [
        {
          deviceId: 19,
          serialNumber: SYNTHETIC_UDID_PLAIN,
          connectionType: "USB",
        },
      ],
      connectResult: 0,
      onPromotedStream: (sock) => {
        sock.on("error", () => {});
        promotedMuxSide = sock;
        sock.write("PROMOTED-OK");
      },
    });

    const errors: Error[] = [];
    const forwarder = new UsbmuxForwarder();
    const handle = await forwarder.start(SYNTHETIC_UDID_HYPHEN, 18889, {
      socketPath: mock.socketPath,
      onConnectionError: (err) => errors.push(err),
    });
    cleanups.push(() => handle.close());

    await new Promise<void>((resolve, reject) => {
      const client = net.createConnection({ host: "127.0.0.1", port: handle.localPort });
      client.once("data", (chunk) => {
        expect(chunk.toString("utf8")).toBe("PROMOTED-OK");
        // Abruptly destroy the promoted mock mux peer and write to provoke EPIPE/reset on muxSocket
        promotedMuxSide?.destroy();
        client.write(Buffer.alloc(64 * 1024, 0x41));
      });
      client.once("close", () => resolve());
      client.once("error", () => resolve());
      setTimeout(() => reject(new Error("timed out waiting for close")), 2000);
    });

    expect(errors).toEqual([]);
  });
});
