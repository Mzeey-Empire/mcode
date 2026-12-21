import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as NodeNet from "node:net";
import { generateIpcPath, IpcPushServer } from "../ipc-push-server.js";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeCrypto from "node:crypto";

function ipcPath(): string {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\mcode-test-${NodeCrypto.randomUUID()}`
    : NodePath.join(NodeOS.tmpdir(), `mcode-test-${NodeCrypto.randomUUID()}.sock`);
}

/** Read a length-prefixed frame from a buffer. */
function readFrame(buf: Buffer): unknown {
  const len = buf.readUInt32BE(0);
  const json = buf.subarray(4, 4 + len).toString("utf-8");
  return JSON.parse(json);
}

describe("IpcPushServer", () => {
  let server: IpcPushServer;
  let path: string;

  beforeEach(() => {
    path = ipcPath();
    server = new IpcPushServer();
  });

  afterEach(async () => {
    await server.close();
  });

  it("starts listening on the given path", async () => {
    await server.listen(path);
    expect(server.isListening).toBe(true);
  });

  it("accepts a connection and returns a MessagePortLike", async () => {
    const onAttach = vi.fn();
    server.onConnection(onAttach);
    await server.listen(path);

    const client = NodeNet.createConnection(path);
    await new Promise<void>((r) => client.on("connect", r));
    await new Promise((r) => setTimeout(r, 50));
    expect(onAttach).toHaveBeenCalledTimes(1);

    const portLike = onAttach.mock.calls[0][0];
    expect(portLike).toHaveProperty("postMessage");
    expect(portLike).toHaveProperty("close");
    expect(portLike).toHaveProperty("on");

    client.destroy();
  });

  it("sends length-prefixed JSON frames via postMessage", async () => {
    const onAttach = vi.fn();
    server.onConnection(onAttach);
    await server.listen(path);

    const client = NodeNet.createConnection(path);
    await new Promise<void>((r) => client.on("connect", r));
    await new Promise((r) => setTimeout(r, 50));

    const portLike = onAttach.mock.calls[0][0];
    portLike.postMessage({ channel: "thread.status", data: { threadId: "1", status: "running" } });

    const chunks: Buffer[] = [];
    client.on("data", (chunk) => chunks.push(chunk));
    await new Promise((r) => setTimeout(r, 100));

    const buf = Buffer.concat(chunks);
    const frame = readFrame(buf);
    expect(frame).toEqual({ channel: "thread.status", data: { threadId: "1", status: "running" } });

    client.destroy();
  });

  it("close() shuts down the server", async () => {
    await server.listen(path);
    await server.close();
    expect(server.isListening).toBe(false);
  });

  it("closes open sockets when the server closes", async () => {
    const accepted = new Promise<void>((resolve) => server.onConnection(() => resolve()));
    await server.listen(path);
    const client = NodeNet.createConnection(path);
    try {
      await accepted;
      const closed = new Promise<boolean>((resolve) => client.once("close", resolve));
      await server.close();
      expect(await closed).toBe(false);
      expect(client.destroyed).toBe(true);
      expect(server.isListening).toBe(false);
    } finally {
      client.destroy();
    }
  });
});

describe("generateIpcPath", () => {
  it("uses the supplied platform instead of the host process platform", () => {
    expect(generateIpcPath(123, "C:/mcode", "win32")).toBe("\\\\.\\pipe\\mcode-123");
    expect(generateIpcPath(123, "/mcode", "linux")).toBe("/mcode/mcode-123.sock");
    expect(() => generateIpcPath(123, "/mcode", "freebsd")).toThrow("Unsupported IPC platform");
  });
});
