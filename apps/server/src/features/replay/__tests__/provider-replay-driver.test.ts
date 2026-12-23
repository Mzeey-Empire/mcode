import { afterEach, expect, it, vi } from "vitest";
import { ReplayChild } from "../replay-child.js";
import { ReplayPacing } from "../replay-pacing.js";
import { ReplayNativeIdentities } from "../replay-native-identities.js";
import { RecordedProcessPort } from "../provider-recording.js";
import { ProviderReplayDriver } from "../provider-replay-driver.js";
import { bindProviderReplayGeneration, fenceProviderReplayGeneration, providerReplayPublicationAllowed } from "../provider-replay-generations.js";
import type { ProviderRecordingEntry } from "@mcode/contracts/models/provider-recording";
import * as NodeHTTP from "node:http";
import * as NodeEvents from "node:events";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); });
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

it("delivers the final result at the exact duration after restarting a recording with a nonzero origin", async () => {
  for (let play = 0; play < 2; play++) {
    const pacing = new ReplayPacing();
    pacing.origin(8_353_374);
    pacing.seek((15_101_030 - 8_353_374) / 1000);
    const child = new ReplayChild([
      { kind: "out", seq: 0, t: 15_101_030, lane: "root", line: '{"type":"result","subtype":"success"}' },
    ], 8_353_374, "/source", "/replay", undefined, undefined, undefined, "claude", undefined, pacing);
    const output: unknown[] = [];
    child.stdout.on("data", (chunk) => output.push(JSON.parse(String(chunk))));
    try {
      await turn();
      expect(output).toEqual([{ type: "result", subtype: "success" }]);
    } finally { child.kill("SIGTERM"); }
  }
});

it("completes every recorded output after Restart even when adapter input arrives after the recording duration", async () => {
  vi.useFakeTimers();
  const id = crypto.randomUUID();
  const outputs: string[][] = [];
  let child: ReplayChild;
  const driver = new ProviderReplayDriver({
    list: async () => [{ id, rootThread: "source", title: "Restart", durationMs: 60 }],
    start: async (_id, pacing) => {
      const threadId = `root-${outputs.length}`;
      const output: string[] = [];
      outputs.push(output);
      const port = new RecordedProcessPort({ header: { v: 1, id, rootThread: "source", projectRoot: "/source", wallStart: new Date().toISOString(), complete: true, appRevision: "test", providers: [] }, entries: [
        { kind: "spawn", seq: 0, t: 0, lane: "root", provider: "claude", purpose: "session", thread: "source", argvShape: [] },
        { kind: "in", seq: 1, t: 0, lane: "root", line: '{"type":"user"}' },
        { kind: "out", seq: 2, t: 30000, lane: "root", line: '{"type":"text","text":"answer"}' },
        { kind: "out", seq: 3, t: 60000, lane: "root", line: '{"type":"result"}' },
      ] }, "/replay", undefined, pacing);
      port.bindRootThread(threadId);
      child = port.spawnStdio({ command: "never", args: [], provider: "claude", purpose: "session", threadId }) as ReplayChild;
      child.stdout.on("data", (chunk) => {
        const message = JSON.parse(String(chunk));
        output.push(message.type);
        driver.committed(threadId, 1, message.type === "result");
        queueMicrotask(() => child.acknowledgeOutput());
      });
      return { threadId, port };
    },
    retire: async () => {}, publish: () => {},
  });
  try {
    await driver.command(id, { type: "play" });
    child!.stdin.write('{"type":"user"}\n');
    await vi.advanceTimersByTimeAsync(100);
    expect(outputs).toEqual([["text", "result"]]);
    await driver.command(id, { type: "restart" });
    await driver.command(id, { type: "play" });
    await vi.advanceTimersByTimeAsync(200);
    expect(driver.status(id).playing).toBe(true);
    expect(driver.status(id).offsetMs).toBe(0);
    child!.stdin.write('{"type":"user"}\n');
    await vi.advanceTimersByTimeAsync(100);
    expect(outputs).toEqual([["text", "result"], ["text", "result"]]);
    expect(driver.status(id).playing).toBe(false);
    expect(driver.status(id).cursor).toBe(2);
  } finally { driver.dispose(); vi.useRealTimers(); }
});

it("drains an in-flight delegation and retires its child before a replacement generation can start", async () => {
  const arrived = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const children = new Map<string, string[]>();
  const server = NodeHTTP.createServer(async (_request, response) => {
    children.set("root-1", ["unspawned-child"]);
    arrived.resolve();
    await reply.promise;
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ result: { content: [], structuredContent: { taskId: "new-task", threadId: "unspawned-child" } } }));
  });
  server.listen(0, "127.0.0.1");
  await NodeEvents.once(server, "listening");
  const address = server.address() as { port: number };
  const id = crypto.randomUUID();
  let ordinal = 0;
  let oldPort: RecordedProcessPort;
  const retired: string[][] = [];
  const driver = new ProviderReplayDriver({
    list: async () => [{ id, rootThread: "recorded", title: "Delegation", durationMs: 2000 }],
    start: async (_id, pacing) => {
      const threadId = `root-${++ordinal}`;
      const port = new RecordedProcessPort({ header: { v: 1, id, rootThread: "recorded", projectRoot: "/source", wallStart: new Date().toISOString(), complete: true, appRevision: "test", providers: [] }, entries: [
        { kind: "spawn", seq: 0, t: 0, lane: "root", provider: "claude", purpose: "session", thread: "recorded", argvShape: [] },
        ...(ordinal === 1 ? [{ kind: "mcp" as const, seq: 1, t: 0, tEnd: 1000, lane: "root", tool: "delegate_task", callId: "call", args: {}, resultIds: { taskId: "recorded-task" } }] : []),
      ] }, "/replay", undefined, pacing);
      if (ordinal === 1) oldPort = port;
      port.bindRootThread(threadId);
      port.spawnStdio({ command: "never", args: ["--mcp-config", JSON.stringify({ mcpServers: { mcode: { url: `http://127.0.0.1:${address.port}`, headers: {} } } })], provider: "claude", purpose: "session", threadId });
      return { threadId, port };
    },
    children: (id) => children.get(id) ?? [],
    retire: async (ids) => { retired.push(ids); }, publish: () => {},
  });
  try {
    await driver.command(id, { type: "seek", offsetMs: 1000 });
    await arrived.promise;
    const restarting = driver.command(id, { type: "restart" });
    await turn();
    expect(retired).toEqual([]);
    expect(ordinal).toBe(1);
    reply.resolve();
    const next = await restarting;
    expect(retired).toEqual([["root-1", "unspawned-child"]]);
    expect(next.threadIds).toEqual(["root-2"]);
    expect(() => oldPort.spawnStdio({ command: "never", args: [], provider: "claude", purpose: "session", threadId: "unspawned-child" })).toThrow("fenced generation");
  } finally {
    reply.resolve(); driver.dispose(); server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("rejects an empty or out-of-recording loop before it can repeatedly rebuild a family", async () => {
  const id = crypto.randomUUID();
  const driver = new ProviderReplayDriver({
    list: async () => [{ id, rootThread: "source", title: "Loop bounds", durationMs: 1000 }],
    start: async () => { throw new Error("A rejected loop must not start playback"); },
    retire: async () => {}, publish: () => {},
  });
  cleanup.push(() => driver.dispose());
  await expect(driver.command(id, { type: "setLoop", a: { cursor: 1, offsetMs: 100 }, b: { cursor: 2, offsetMs: 100 } })).rejects.toThrow();
  await expect(driver.command(id, { type: "setLoop", a: { cursor: 1, offsetMs: 100 }, b: { cursor: 2, offsetMs: 1001 } })).rejects.toThrow();
  expect(driver.status(id).loop).toBeNull();
  expect(driver.status(id).playing).toBe(false);
});

it("restores the SDK's capitalized toolUseID in real approval replies while preserving opaque tool input", () => {
  const identities = new ReplayNativeIdentities([{ kind: "out", seq: 0, t: 0, lane: "session",
    line: '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tool","input":{"toolUseID":"opaque"}}]}}' }], new Map());
  const runtimeId = identities.outputId("tool");
  expect(runtimeId).not.toBe("tool");
  expect(identities.input({ type: "control_response", response: { response: { toolUseID: runtimeId, updatedInput: { toolUseID: runtimeId } } } }))
    .toEqual({ type: "control_response", response: { response: { toolUseID: "tool", updatedInput: { toolUseID: runtimeId } } } });
});

it("holds session output for a pause while an auxiliary completion continues, then resumes the same prefix", async () => {
  const pacing = new ReplayPacing();
  const header = { v: 1 as const, id: crypto.randomUUID(), rootThread: "source", projectRoot: "/source", wallStart: new Date().toISOString(),
    complete: true, appRevision: "test", providers: [] };
  const entries: ProviderRecordingEntry[] = [
    { kind: "spawn", seq: 0, t: 0, lane: "session", provider: "claude", purpose: "session", thread: "source", argvShape: [] },
    { kind: "spawn", seq: 1, t: 0, lane: "completion", provider: "claude", purpose: "completion", argvShape: [] },
    { kind: "spawn", seq: 2, t: 0, lane: "models", provider: "claude", purpose: "models", argvShape: [] },
    { kind: "out", seq: 3, t: 0, lane: "session", line: '{"type":"text","text":"answer"}' },
    { kind: "out", seq: 4, t: 0, lane: "completion", line: '{"type":"text","text":"title"}' },
    { kind: "out", seq: 5, t: 0, lane: "models", line: '{"type":"text","text":"models"}' },
  ];
  const port = new RecordedProcessPort({ header, entries }, "/replay", undefined, pacing);
  const session = port.spawnStdio({ command: "never", args: [], provider: "claude", purpose: "session", threadId: "runtime" });
  const completion = port.spawnStdio({ command: "never", args: [], provider: "claude", purpose: "completion" });
  const models = port.spawnStdio({ command: "never", args: [], provider: "claude", purpose: "models" });
  cleanup.push(() => port.fence());
  const output: string[] = [], titles: string[] = [], catalogues: string[] = [];
  session.stdout.on("data", (chunk) => output.push(JSON.parse(String(chunk)).text));
  completion.stdout.on("data", (chunk) => titles.push(JSON.parse(String(chunk)).text));
  models.stdout.on("data", (chunk) => catalogues.push(JSON.parse(String(chunk)).text));
  await turn();
  expect(output).toEqual([]);
  expect(titles).toEqual(["title"]);
  expect(catalogues).toEqual(["models"]);
  pacing.set(true);
  await turn();
  expect(output).toEqual(["answer"]);
});

it("drops pending output and late publications when the generation is fenced", async () => {
  const pacing = new ReplayPacing();
  const child = new ReplayChild([{ kind: "out", seq: 0, t: 0, lane: "session", line: '{"type":"text","text":"late"}' }], 0, "/source", "/replay", undefined, undefined, undefined, "claude", undefined, pacing);
  cleanup.push(() => child.kill("SIGTERM"));
  const output: string[] = [];
  child.stdout.on("data", (chunk) => output.push(String(chunk)));
  const tag = { fixtureId: crypto.randomUUID(), generation: 1 };
  const thread = crypto.randomUUID();
  bindProviderReplayGeneration(thread, tag);
  expect(providerReplayPublicationAllowed(thread)).toBe(true);
  fenceProviderReplayGeneration(tag);
  pacing.fence();
  pacing.set(true);
  await turn();
  expect(output).toEqual([]);
  expect(providerReplayPublicationAllowed(thread)).toBe(false);
});

it("acknowledges outstanding SDK control requests during a pause without releasing narrative output", async () => {
  const pacing = new ReplayPacing();
  const child = new ReplayChild([
    { kind: "in", seq: 0, t: 0, lane: "session", line: '{"type":"control_request","request_id":"recorded","request":{"subtype":"initialize"}}' },
    { kind: "out", seq: 1, t: 1_000_000, lane: "session", line: '{"type":"text","text":"held"}' },
    { kind: "out", seq: 2, t: 2_000_000, lane: "session", line: '{"type":"control_response","response":{"request_id":"recorded","subtype":"success"}}' },
  ], 0, "/source", "/replay", undefined, undefined, undefined, "claude", undefined, pacing);
  cleanup.push(() => child.kill("SIGTERM"));
  const output: unknown[] = [];
  child.stdout.on("data", (chunk) => output.push(JSON.parse(String(chunk))));
  child.stdin.write('{"type":"control_request","request_id":"runtime","request":{"subtype":"initialize"}}\n');
  await turn();
  expect(output).toEqual([{ type: "control_response", response: { request_id: "runtime", subtype: "success" } }]);
  pacing.seek(3000);
  await turn();
  expect(output).toEqual([
    { type: "control_response", response: { request_id: "runtime", subtype: "success" } },
    { type: "text", text: "held" },
  ]);
});

it("rebuilds a backward seek with the same answer prefix as a fresh run, deleting the previous family", async () => {
  const id = crypto.randomUUID();
  const header = { v: 1 as const, id, rootThread: "source", projectRoot: "/source", wallStart: new Date().toISOString(),
    complete: true, appRevision: "test", providers: [] };
  const entries: ProviderRecordingEntry[] = [
    { kind: "spawn", seq: 0, t: 0, lane: "session", provider: "claude", purpose: "session", thread: "source", argvShape: [] },
    { kind: "out", seq: 1, t: 1_000_000, lane: "session", line: '{"type":"text","text":"first answer"}' },
    { kind: "out", seq: 2, t: 3_000_000, lane: "session", line: '{"type":"text","text":"second answer"}' },
    { kind: "exit", seq: 3, t: 4_000_000, lane: "session", code: 0, signal: null },
  ];
  const rows = new Map<string, string[]>();
  const retired: string[][] = [];
  const driver = new ProviderReplayDriver({
    list: async () => [{ id, rootThread: "source", title: "Two answers", durationMs: 4000 }],
    start: async (_id, pacing) => {
      const threadId = crypto.randomUUID();
      const port = new RecordedProcessPort({ header, entries }, "/replay", undefined, pacing);
      port.bindRootThread(threadId);
      const output: string[] = [];
      rows.set(threadId, output);
      port.spawnStdio({ command: "never", args: [], provider: "claude", purpose: "session", threadId }).stdout.on("data", (chunk) => {
        output.push(JSON.parse(String(chunk)).text);
        driver.committed(threadId, 1);
        port.acknowledgeOutput(threadId);
      });
      return { threadId, port };
    },
    retire: async (ids) => { retired.push(ids); for (const id of ids) rows.delete(id); },
    publish: () => {},
  });
  cleanup.push(() => driver.dispose());
  await driver.list();
  const fresh = await driver.command(id, { type: "seek", offsetMs: 1500 });
  await turn();
  expect(rows.get(fresh.rootThreadId)).toEqual(["first answer"]);
  await driver.command(id, { type: "seek", offsetMs: 3500 });
  await turn();
  expect(rows.get(fresh.rootThreadId)).toEqual(["first answer", "second answer"]);
  const back = await driver.command(id, { type: "seek", offsetMs: 1500 });
  await turn();
  expect(back.generation).toBe(2);
  expect(retired).toEqual([[fresh.rootThreadId]]);
  expect([...rows.values()]).toEqual([["first answer"]]);
  expect(back.playing).toBe(false);
  await driver.command(id, { type: "seek", offsetMs: 3500 });
  await turn();
  const previous = await driver.command(id, { type: "step", direction: -1 });
  await turn();
  expect(previous.offsetMs).toBe(3000);
  expect(rows.get(previous.rootThreadId)).toEqual(["first answer", "second answer"]);
});

it("holds the next wire output until a delayed canonical writer acknowledges one Step", async () => {
  const id = crypto.randomUUID();
  const output: string[] = [];
  const saved: string[] = [];
  const writes: Promise<void>[] = [];
  const driver = new ProviderReplayDriver({
    list: async () => [{ id, rootThread: "source", title: "Delayed writer", durationMs: 4000 }],
    start: async (_id, pacing) => {
      const threadId = crypto.randomUUID();
      const port = new RecordedProcessPort({ header: { v: 1, id, rootThread: "source", projectRoot: "/source", wallStart: new Date().toISOString(), complete: true, appRevision: "test", providers: [] }, entries: [
        { kind: "spawn", seq: 0, t: 0, lane: "session", provider: "claude", purpose: "session", thread: "source", argvShape: [] },
        ...[1, 2, 3].map((n): ProviderRecordingEntry => ({ kind: "out", seq: n, t: n * 1_000_000, lane: "session", line: JSON.stringify({ type: "text", text: String(n) }) })),
      ] }, "/replay", undefined, pacing);
      port.bindRootThread(threadId);
      port.spawnStdio({ command: "never", args: [], provider: "claude", purpose: "session", threadId }).stdout.on("data", (chunk) => {
        const text = JSON.parse(String(chunk)).text;
        output.push(text);
        writes.push(new Promise<void>((resolve) => setTimeout(() => { saved.push(text); driver.committed(threadId, 1); port.acknowledgeOutput(threadId); resolve(); }, 50)));
      });
      return { threadId, port };
    },
    retire: async () => {}, publish: () => {},
  });
  cleanup.push(() => driver.dispose());
  await driver.command(id, { type: "step", direction: 1 });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await Promise.all(writes);
  expect(output).toEqual(["1"]);
  expect(saved).toEqual(["1"]);
  expect(driver.status(id).cursor).toBe(1);
  expect(driver.status(id).playing).toBe(false);
});

it("steps through SDK-only traffic and messages with no canonical changes before holding at a commit", async () => {
  const pacing = new ReplayPacing();
  const child = new ReplayChild([
    { kind: "out", seq: 0, t: 1000, lane: "root", line: '{"type":"system","subtype":"session_state_changed","sdk_host_only":true}' },
    { kind: "out", seq: 1, t: 2000, lane: "root", line: '{"type":"system","subtype":"thinking_tokens"}' },
    { kind: "out", seq: 2, t: 3000, lane: "root", line: '{"type":"text","text":"saved"}' },
    { kind: "out", seq: 3, t: 4000, lane: "root", line: '{"type":"text","text":"held"}' },
  ], 0, "/source", "/replay", undefined, undefined, undefined, "claude", undefined, pacing);
  cleanup.push(() => child.kill("SIGTERM"));
  const output: unknown[] = [];
  child.stdout.on("data", (chunk) => {
    const message = JSON.parse(String(chunk)); output.push(message);
    if (message.subtype === "thinking_tokens") queueMicrotask(() => child.acknowledgeOutput());
    if (message.text === "saved") { pacing.set(false); queueMicrotask(() => child.acknowledgeOutput()); }
  });
  pacing.step(); await turn();
  expect(output).toEqual([
    { type: "system", subtype: "session_state_changed", sdk_host_only: true },
    { type: "system", subtype: "thinking_tokens" },
    { type: "text", text: "saved" },
  ]);
  expect(pacing.releasedOffset).toBe(3);
});

it("does not wait for an adapter notification acknowledgement on a Codex RPC response without jsonrpc", async () => {
  const pacing = new ReplayPacing();
  const child = new ReplayChild([
    { kind: "in", seq: 0, t: 0, lane: "root", line: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' },
    { kind: "out", seq: 1, t: 1000, lane: "root", line: '{"id":1,"result":{}}' },
    { kind: "out", seq: 2, t: 2000, lane: "root", line: '{"method":"turn/started","params":{}}' },
  ], 0, "/source", "/replay", undefined, undefined, undefined, "codex", undefined, pacing);
  cleanup.push(() => child.kill("SIGTERM"));
  const output: unknown[] = [];
  child.stdout.on("data", (chunk) => output.push(JSON.parse(String(chunk))));
  child.stdin.write('{"jsonrpc":"2.0","id":7,"method":"initialize","params":{}}\n');
  pacing.step(); await turn();
  expect(output).toEqual([{ id: 7, result: {} }, { method: "turn/started", params: {} }]);
});

it("preserves normal playback scheduling without forcing per-line canonical drains", async () => {
  const pacing = new ReplayPacing();
  const port = new RecordedProcessPort({ header: { v: 1, id: "normal", rootThread: "source", projectRoot: "/source", wallStart: new Date().toISOString(), complete: true, appRevision: "test", providers: [] }, entries: [
    { kind: "spawn", seq: 0, t: 0, lane: "root", provider: "claude", purpose: "session", thread: "source", argvShape: [] },
    { kind: "out", seq: 1, t: 0, lane: "root", line: '{"type":"text","text":"one"}' },
    { kind: "out", seq: 2, t: 0, lane: "root", line: '{"type":"text","text":"two"}' },
  ] }, "/replay", undefined, pacing);
  cleanup.push(() => port.fence());
  const output: string[] = [];
  let forcedDrains = 0;
  port.spawnStdio({ command: "never", args: [], provider: "claude", purpose: "session", threadId: "runtime" }).stdout.on("data", (chunk) => {
    output.push(JSON.parse(String(chunk)).text);
    void port.acknowledgeOutput("runtime", async () => { forcedDrains++; });
  });
  pacing.set(true); await turn(); await turn();
  expect(output).toEqual(["one", "two"]);
  expect(forcedDrains).toBe(0);
});

/** A root lane and a delegated child sharing one clock, like fixture 78c32fe8 (idle gaps of 10 s or more between lines). */
function twoLaneDriver(id: string, rootEntries: ProviderRecordingEntry[], childEntries: ProviderRecordingEntry[], durationMs: number) {
  const released: string[] = [];
  const children: ReplayChild[] = [];
  const driver: ProviderReplayDriver = new ProviderReplayDriver({
    list: async () => [{ id, rootThread: "source", title: "Idle gap", durationMs }],
    start: async (_id, pacing) => {
      const threadId = "root-1";
      const lane = (entries: ProviderRecordingEntry[]) => {
        const child = new ReplayChild(entries, 0, "/source", "/replay", undefined, undefined, undefined, "claude", undefined, pacing);
        child.stdout.on("data", (chunk) => {
          const message = JSON.parse(String(chunk)) as { type: string; text?: string };
          released.push(message.text ?? message.type);
          driver.committed(threadId, 1, message.type === "result");
          queueMicrotask(() => child.acknowledgeOutput());
        });
        children.push(child);
        cleanup.push(() => child.kill("SIGTERM"));
        return child;
      };
      lane(rootEntries); lane(childEntries);
      const port = { threadIds: () => [threadId], fence: () => {}, drainMcp: async () => {}, diverged: () => false };
      return { threadId, port: port as unknown as RecordedProcessPort };
    },
    retire: async () => {}, publish: () => {},
  });
  cleanup.push(() => driver.dispose());
  return { driver, released, children };
}

const outLine = (seq: number, ms: number, lane: string, text: string): ProviderRecordingEntry =>
  ({ kind: "out", seq, t: ms * 1000, lane, line: JSON.stringify({ type: "text", text }) });

it("keeps the position advancing through an idle gap and releases the later lines on schedule", async () => {
  vi.useFakeTimers();
  const id = crypto.randomUUID();
  const { driver, released } = twoLaneDriver(id, [
    outLine(0, 1000, "root", "started"),
    outLine(1, 21_000, "root", "background finished"),
    { kind: "out", seq: 2, t: 21_500_000, lane: "root", line: '{"type":"result"}' },
  ], [
    outLine(3, 2000, "child", "child working"),
    outLine(4, 6000, "child", "child done"),
  ], 21_500);
  try {
    await driver.command(id, { type: "play" });
    await vi.advanceTimersByTimeAsync(7000);
    expect(released).toEqual(["started", "child working", "child done"]);
    // The last line anywhere was released at 6 s. The 14 s of silence after it still counts as playback time.
    await vi.advanceTimersByTimeAsync(8000);
    expect(driver.status(id).offsetMs).toBeCloseTo(15_000, -2);
    await vi.advanceTimersByTimeAsync(5900);
    expect(released).not.toContain("background finished");
    await vi.advanceTimersByTimeAsync(200);
    expect(released).toContain("background finished");
    await vi.advanceTimersByTimeAsync(600);
    expect(released.at(-1)).toBe("result");
    expect(driver.status(id).playing).toBe(false);
  } finally { vi.useRealTimers(); }
});

it("holds the position at a due line that is still waiting for adapter input, then resumes", async () => {
  vi.useFakeTimers();
  const id = crypto.randomUUID();
  const { driver, released, children } = twoLaneDriver(id, [
    outLine(0, 1000, "root", "started"),
    { kind: "in", seq: 1, t: 3_000_000, lane: "root", line: '{"type":"user"}' },
    outLine(2, 4000, "root", "after wake"),
    { kind: "out", seq: 3, t: 5_000_000, lane: "root", line: '{"type":"result"}' },
  ], [], 5000);
  try {
    await driver.command(id, { type: "play" });
    await vi.advanceTimersByTimeAsync(10_000);
    // The server has not sent the wake input, so playback waits at the point where the recording received it.
    expect(released).toEqual(["started"]);
    expect(driver.status(id).offsetMs).toBe(3000);
    children[0]!.stdin.write('{"type":"user"}\n');
    await vi.advanceTimersByTimeAsync(10);
    expect(released).toEqual(["started", "after wake", "result"]);
  } finally { vi.useRealTimers(); }
});
