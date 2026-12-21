import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as NodeStream from "node:stream";

vi.mock("@mcode/shared", () => ({
  logger: {
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

import { CodexRpcClient, CodexTransportError } from "../../private/codex/codex-rpc-client.js";

/** Creates a fresh pair of PassThrough streams and a CodexRpcClient for each test. */
function makeClient() {
  const stdin = new NodeStream.PassThrough();
  const stdout = new NodeStream.PassThrough();
  const client = new CodexRpcClient(stdin, stdout);
  return { stdin, stdout, client };
}

describe("CodexRpcClient", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("acknowledges responses after the actual stream write and rejects closed transports", async () => {
    const { stdin, client } = makeClient();
    await client.sendResponse(42, { decision: "decline" });
    expect(stdin.read()?.toString()).toBe('{"jsonrpc":"2.0","id":42,"result":{"decision":"decline"}}\n');
    client.dispose();
    await expect(client.sendResponse(43, { decision: "accept" })).rejects.toBeInstanceOf(Error);
  });

  it("resolves with correct result on successful response", async () => {
    const { stdout, client } = makeClient();

    const promise = client.sendRequest("initialize", { foo: "bar" });

    stdout.push('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n');

    await expect(promise).resolves.toEqual({ ok: true });
    client.dispose();
  });

  it("rejects with timeout error when no response arrives", async () => {
    vi.useFakeTimers();

    const { client } = makeClient();

    const promise = client.sendRequest("initialize", {}, 50);

    vi.advanceTimersByTime(100);

    await expect(promise).rejects.toThrow("Timed out waiting for initialize (50ms)");
    await expect(promise).rejects.toBeInstanceOf(CodexTransportError);
    client.dispose();
  });

  it("dispatches notification event for inbound notifications", async () => {
    const { stdout, client } = makeClient();

    const handler = vi.fn();
    client.on("notification", handler);

    stdout.push(
      '{"jsonrpc":"2.0","method":"turn.event","params":{"type":"agent_message","text":"hello"}}\n',
    );

    // Allow microtasks / stream data events to flush
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(handler).toHaveBeenCalledWith({
      jsonrpc: "2.0",
      method: "turn.event",
      params: { type: "agent_message", text: "hello" },
    });
    client.dispose();
  });

  it("holds later notifications and responses until projection finishes, including after stdout ends", async () => {
    const { stdout, client } = makeClient();
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const received: string[] = [];
    client.setNotificationHandler(async () => { await barrier; });
    client.on("notification", (notification: { method: string }) => { received.push(notification.method); });
    const response = client.sendRequest("turn/start", {}).then((value) => { received.push("response"); return value; });
    stdout.end('{"method":"item/completed"}\n{"method":"turn/completed"}\n{"id":1,"result":{"turnId":"turn-1"}}\n');
    const drained = client.readRemainingOutput(1_000).then(() => { received.push("drained"); });
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(received).toEqual([]);
    release();
    await expect(response).resolves.toEqual({ turnId: "turn-1" });
    await drained;
    expect(received).toEqual(["item/completed", "turn/completed", "response", "drained"]);
    client.dispose();
  });

  it("delivers a pure projection and the following response in the same pipe dispatch", async () => {
    const { stdout, client } = makeClient();
    const received: string[] = [];
    client.setNotificationHandler(() => { received.push("projected"); });
    client.on("notification", () => { received.push("notification"); });
    const response = client.sendRequest("turn/start", {}).then((value) => ({ value }), (error: unknown) => ({ error }));
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    try {
      stdout.write('{"method":"item/agentMessage/delta"}\n{"id":1,"result":{"turnId":"turn-1"}}\n');
      expect(received).toEqual(["projected", "notification"]);
      await expect(response).resolves.toEqual({ value: { turnId: "turn-1" } });
    } finally {
      client.dispose();
      await response;
    }
  });

  it.each(["synchronous", "asynchronous"])("rejects pending requests when %s artifact projection fails", async (mode) => {
    const { stdout, client } = makeClient();
    const failure = Object.assign(new Error("Artifact write failed"), { code: "ENOSPC" });
    const errors: unknown[] = [];
    const notifications: unknown[] = [];
    client.on("error", (error) => { errors.push(error); });
    client.on("notification", (notification) => { notifications.push(notification); });
    client.setNotificationHandler(() => {
      if (mode === "asynchronous") return Promise.reject(failure);
      throw failure;
    });
    const response = client.sendRequest("turn/start", {});
    stdout.write('{"method":"item/completed"}\n{"method":"turn/completed"}\n');

    await expect(response).rejects.toMatchObject({ code: "ENOSPC" });
    expect(errors).toEqual([failure]);
    expect(notifications).toEqual([]);
    client.dispose();
  });

  it("ends the output drain at its deadline while an inherited pipe keeps writing and projection waits", async () => {
    const { stdout, client } = makeClient();
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const received: string[] = [];
    client.setNotificationHandler(async () => { await barrier; });
    client.on("notification", (notification: { method: string }) => { received.push(notification.method); });
    stdout.write('{"method":"item/completed"}\n');
    const writer = setInterval(() => { stdout.write('{"method":"item/agentMessage/delta"}\n'); }, 2);
    try {
      await client.readRemainingOutput(50);
      release();
      await new Promise<void>((resolve) => { setTimeout(resolve, 20); });
      expect(received).toEqual([]);
    } finally {
      clearInterval(writer);
      client.dispose();
    }
  });

  it("allows one additional pipe chunk while projection waits and holds later input in the pipe", async () => {
    const { stdout, client } = makeClient();
    let release!: () => void;
    let enter!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const received: string[] = [];
    client.setNotificationHandler(async () => { enter(); await barrier; });
    client.on("notification", (notification: { method: string }) => { received.push(notification.method); });
    stdout.write('{"method":"first"}\n');
    await entered;
    stdout.write('{"method":"second"}\n');
    const third = '{"method":"third"}\n';
    stdout.write(third);

    try {
      expect(stdout.readableLength).toBe(Buffer.byteLength(third));
      expect(received).toEqual([]);
    } finally {
      release();
      await client.waitForNotifications();
      client.dispose();
    }
    expect(received).toEqual(["first", "second", "third"]);
    expect(stdout.readableLength).toBe(0);
  });

  it("buffers partial lines correctly", async () => {
    const { stdout, client } = makeClient();

    const promise = client.sendRequest("initialize", {});

    // Write the first chunk - ends mid-key, no newline yet
    stdout.push('{"jsonrpc":"2.0","id":1,"resul');

    // Give the stream a chance to emit data events
    await new Promise<void>((resolve) => setImmediate(resolve));

    // The promise should still be pending (no newline seen yet)
    let resolved = false;
    promise.then(() => {
      resolved = true;
    });

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(resolved).toBe(false);

    // Write the rest of the line with newline
    stdout.push('t":{"ok":true}}\n');

    await expect(promise).resolves.toEqual({ ok: true });
    client.dispose();
  });

  it("handles multiple concurrent requests and correlates by id", async () => {
    const { stdout, client } = makeClient();

    const p1 = client.sendRequest("method1", {});
    const p2 = client.sendRequest("method2", {});
    const p3 = client.sendRequest("method3", {});

    // Respond out of order: id 3, then id 1, then id 2
    stdout.push('{"jsonrpc":"2.0","id":3,"result":{"from":"method3"}}\n');
    stdout.push('{"jsonrpc":"2.0","id":1,"result":{"from":"method1"}}\n');
    stdout.push('{"jsonrpc":"2.0","id":2,"result":{"from":"method2"}}\n');

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

    expect(r1).toEqual({ from: "method1" });
    expect(r2).toEqual({ from: "method2" });
    expect(r3).toEqual({ from: "method3" });
    client.dispose();
  });

  it("dispose rejects all pending requests", async () => {
    const { client } = makeClient();

    const p1 = client.sendRequest("method1", {});
    const p2 = client.sendRequest("method2", {});

    client.dispose();

    await expect(p1).rejects.toThrow("RPC client disposed");
    await expect(p2).rejects.toThrow("RPC client disposed");
  });

  it.each(["end", "close", "error", "stdin-close", "stdin-error"])("dispose removes listeners after %s and stops notifications", async (failure) => {
    const { client, stdin, stdout } = makeClient();
    const notifications: unknown[] = [];
    client.on("notification", (event) => notifications.push(event));
    const request = client.sendRequest("initialize", {});
    const rejection = expect(request).rejects.toBeInstanceOf(Error);
    const stream = failure.startsWith("stdin-") ? stdin : stdout;
    stream.emit(failure.replace("stdin-", ""), new Error("transport failed"));
    await rejection;
    client.dispose();
    client.dispose();
    stdout.emit("data", '{"method":"turn/completed","params":{}}\n');
    expect(notifications).toEqual([]);
    expect(stdout.listenerCount("data")).toBe(0);
    expect(stdout.listenerCount("close")).toBe(0);
    expect(stdin.listenerCount("close")).toBe(0);
  });

  it("sendRequest after dispose rejects immediately", async () => {
    const { client } = makeClient();

    client.dispose();

    await expect(client.sendRequest("initialize", {})).rejects.toThrow("RPC client is disposed");
  });

  it("skips malformed JSON lines without crashing", async () => {
    const { stdout, client } = makeClient();

    const promise = client.sendRequest("initialize", {});

    // Send a malformed line first
    stdout.push("not-json\n");

    // Then send the valid response
    stdout.push('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n');

    await expect(promise).resolves.toEqual({ ok: true });
    client.dispose();
  });

  it("rejects pending requests when stdout stream closes", async () => {
    const { stdout, client } = makeClient();

    const promise = client.sendRequest("initialize", {});

    stdout.emit("close");

    await expect(promise).rejects.toThrow("Stream closed");
    await expect(promise).rejects.toBeInstanceOf(CodexTransportError);
    client.dispose();
  });

  it("sendNotification on disposed client logs warning and does not write to stdin", () => {
    const { stdin, client } = makeClient();

    client.dispose();

    const chunks: string[] = [];
    stdin.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));

    client.sendNotification("turn/interrupt", { threadId: "abc" });

    expect(chunks).toHaveLength(0);
  });

  it("rejects pending request when stdout emits error event", async () => {
    const { client, stdout } = makeClient();

    const promise = client.sendRequest("initialize", {});

    stdout.emit("error", new Error("EPIPE"));

    await expect(promise).rejects.toThrow("Stream error");
  });

  it("rejects with rpc error response when server returns error field", async () => {
    const { client, stdout } = makeClient();

    const promise = client.sendRequest("initialize", {});

    stdout.push('{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"Method not found"}}\n');

    await expect(promise).rejects.toThrow("Method not found");
    await expect(promise).rejects.not.toBeInstanceOf(CodexTransportError);
    client.dispose();
  });

  it("rejects pending requests when stdout emits end event", async () => {
    const { client, stdout } = makeClient();

    const promise = client.sendRequest("initialize", {});

    stdout.emit("end");

    await expect(promise).rejects.toThrow("Stream closed");
    client.dispose();
  });

  it("holds the rest of a chunk while paused and dispatches every line in order on resume", async () => {
    const { stdout, client } = makeClient();
    const received: number[] = [];
    client.on("notification", (message: { params: { index: number } }) => {
      received.push(message.params.index);
      if (message.params.index === 3) client.pauseReading();
    });
    const line = (index: number) => `${JSON.stringify({ jsonrpc: "2.0", method: "item/delta", params: { index } })}\n`;

    stdout.write(Array.from({ length: 50 }, (_, index) => line(index + 1)).join(""));
    stdout.write(line(51) + line(52));
    await new Promise((resolve) => setImmediate(resolve));
    expect(received).toEqual([1, 2, 3]);

    client.resumeReading();
    await vi.waitFor(() => expect(received).toHaveLength(52));
    expect(received).toEqual(Array.from({ length: 52 }, (_, index) => index + 1));
    client.dispose();
  });

  it("still sends an interrupt while paused and resolves it after the output read before its response", async () => {
    const { stdin, stdout, client } = makeClient();
    const order: string[] = [];
    client.on("notification", (message: { method: string }) => order.push(message.method));
    client.pauseReading();

    let answered = false;
    const interrupted = client.sendRequest("turn/interrupt", { threadId: "native-1" })
      .then(() => { answered = true; });
    expect(JSON.parse(String(stdin.read()))).toMatchObject({ id: 1, method: "turn/interrupt" });
    stdout.write('{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{}}\n'
      + '{"jsonrpc":"2.0","id":1,"result":{}}\n'
      + '{"jsonrpc":"2.0","method":"turn/completed","params":{}}\n');
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual([]);
    expect(answered).toBe(false);

    client.resumeReading();
    await interrupted;
    await vi.waitFor(() => expect(order).toHaveLength(2));
    expect(order).toEqual(["item/agentMessage/delta", "turn/completed"]);
    client.dispose();
  });

  it("leaves output written while paused in the pipe instead of reading it", async () => {
    const { stdout, client } = makeClient();
    const received: string[] = [];
    client.on("notification", (message: { method: string }) => {
      received.push(message.method);
      client.pauseReading();
    });

    stdout.write(notificationLine("item/delta") + notificationLine("turn/completed"));
    stdout.write(notificationLine("item/later"));
    await new Promise((resolve) => setImmediate(resolve));

    expect(stdout.isPaused()).toBe(true);
    expect(stdout.readableLength).toBeGreaterThan(0);
    client.dispose();
  });

  it("dispatches held lines and the rest of the pipe in order once the app-server's output must be read to its end", async () => {
    const { stdout, client } = makeClient();
    const received: string[] = [];
    client.on("notification", (message: { method: string }) => {
      received.push(message.method);
      if (message.method === "item/delta") client.pauseReading();
    });

    stdout.write(notificationLine("item/delta") + notificationLine("turn/completed"));
    stdout.write(notificationLine("item/still-in-pipe"));
    stdout.end();
    await new Promise((resolve) => setImmediate(resolve));
    expect(received).toEqual(["item/delta"]);

    await client.readRemainingOutput(1_000);
    expect(received).toEqual(["item/delta", "turn/completed", "item/still-in-pipe"]);
    client.pauseReading();
    expect(stdout.isPaused()).toBe(false);
  });

  it("dispatches lines it already read before a deliberate dispose", async () => {
    const { stdout, client } = makeClient();
    const received: string[] = [];
    client.on("notification", (message: { method: string }) => {
      received.push(message.method);
      if (message.method === "item/delta") client.pauseReading();
    });

    stdout.write(notificationLine("item/delta") + notificationLine("turn/completed"));
    await new Promise((resolve) => setImmediate(resolve));
    client.dispose();

    expect(received).toEqual(["item/delta", "turn/completed"]);
  });
});

describe("CodexRpcClient stdout framing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("scans each character of a long line once, however many chunks deliver it", () => {
    const { stdout, client } = makeClient();
    const texts: string[] = [];
    client.on("notification", (message: { params: { text: string } }) => texts.push(message.params.text));
    const text = "x".repeat(100_000);
    const line = `${JSON.stringify({ jsonrpc: "2.0", method: "item/delta", params: { text } })}\n`;
    const chunks = Array.from({ length: Math.ceil(line.length / 200) }, (_, index) => line.slice(index * 200, (index + 1) * 200));

    const scanned = countCharactersScannedForNewlines(() => {
      for (const chunk of chunks) stdout.emit("data", chunk);
    });

    expect(texts).toEqual([text]);
    // Re-splitting the whole partial line on every chunk scans about 25 million characters here.
    expect(scanned).toBeLessThanOrEqual(line.length);
    client.dispose();
  });

  it("keeps lines intact and in order across chunk boundaries", () => {
    const { stdout, client } = makeClient();
    const received: string[] = [];
    client.on("notification", (message: { method: string }) => received.push(message.method));
    const split = notificationLine("split/across/many");

    for (let start = 0; start < split.length; start += 7) stdout.emit("data", split.slice(start, start + 7));
    stdout.emit("data", notificationLine("one/chunk/a") + "\n\n" + notificationLine("one/chunk/b"));
    stdout.emit("data", notificationLine("ends/on/newline"));
    stdout.emit("data", notificationLine("next/chunk").slice(0, 10));
    stdout.emit("data", notificationLine("next/chunk").slice(10));

    expect(received).toEqual(["split/across/many", "one/chunk/a", "one/chunk/b", "ends/on/newline", "next/chunk"]);
    client.dispose();
  });

  it("keeps a multi-byte character whole when its bytes arrive in different chunks", async () => {
    const { stdout, client } = makeClient();
    const texts: string[] = [];
    client.on("notification", (message: { params: { text: string } }) => texts.push(message.params.text));
    const bytes = Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", method: "item/delta", params: { text: "a€b" } })}\n`, "utf8");
    const euroStart = bytes.indexOf(Buffer.from("€", "utf8"));

    stdout.write(bytes.subarray(0, euroStart + 1));
    stdout.write(bytes.subarray(euroStart + 1));

    await vi.waitFor(() => expect(texts).toEqual(["a€b"]));
    client.dispose();
  });

  it("drops a partial line still unterminated when stdout ends", async () => {
    const { stdout, client } = makeClient();
    const received: string[] = [];
    client.on("notification", (message: { method: string }) => received.push(message.method));

    stdout.write(notificationLine("complete") + notificationLine("unterminated").trimEnd());
    stdout.end();
    await client.readRemainingOutput(1_000);

    expect(received).toEqual(["complete"]);
  });
});

/**
 * Counts the characters `split` and `indexOf` read while `deliver` runs, which is how the client
 * looks for line breaks. A fresh search from the start of a growing buffer counts that buffer again.
 */
function countCharactersScannedForNewlines(deliver: () => void): number {
  const split = vi.spyOn(String.prototype, "split");
  const indexOf = vi.spyOn(String.prototype, "indexOf");
  try {
    deliver();
    // Read the counts before restoring, because restoring a spy clears what it recorded.
    const splitScanned = split.mock.contexts.reduce((sum, value) => sum + String(value).length, 0);
    const indexOfScanned = indexOf.mock.contexts.reduce((sum, value, call) => {
      const fromIndex = Number(indexOf.mock.calls[call]?.[1] ?? 0);
      return sum + String(value).length - fromIndex;
    }, 0);
    return splitScanned + indexOfScanned;
  } finally {
    split.mockRestore();
    indexOf.mockRestore();
  }
}

function notificationLine(method: string): string {
  return `${JSON.stringify({ jsonrpc: "2.0", method, params: {} })}\n`;
}
