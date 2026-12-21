import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Clock, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpSessionRuntime, SessionRecoveryFailedError } from "../acp-session-runtime.js";
import { createAcpClientHandlers } from "../acp-client-handlers.js";
import type { AcpSessionCallbacks } from "../acp-session-types.js";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

afterEach(() => vi.restoreAllMocks());

async function clockFixture() {
  const scope = await runBoundary(Scope.make());
  const clock = await runBoundary(TestClock.make().pipe(Effect.provideService(Scope.Scope, scope)));
  const runner: BoundaryRunner<never> = {
    run: (effect) => runBoundary(effect.pipe(Effect.provideService(Clock.Clock, clock))),
    start: (effect) => startBoundary(effect.pipe(Effect.provideService(Clock.Clock, clock))),
  };
  return { runner, clock, dispose: () => runBoundary(Scope.close(scope, Exit.void)) };
}

async function fixture(options: { runner?: BoundaryRunner<never>; completePrompts?: boolean } = {}) {
  const child = new NodeChildProcess.ChildProcess();
  const input = new NodeStream.PassThrough();
  const output = new NodeStream.PassThrough();
  child.stdin = input;
  child.stdout = output;
  vi.mocked(NodeChildProcess.spawn).mockReturnValueOnce(child);
  const methods: string[] = [];
  const updates: string[] = [];
  let callbacks: AcpSessionCallbacks | undefined;
  const promptReceived = Promise.withResolvers<void>();
  const loadReceived = Promise.withResolvers<void>();
  const write = (message: unknown): void => { output.write(JSON.stringify(message) + "\n"); };
  input.on("data", (chunk: Buffer) => {
    const request: { id: number; method: string } = JSON.parse(chunk.toString());
    methods.push(request.method);
    if (request.method === "initialize") {
      write({ jsonrpc: "2.0", id: request.id, result: {
        protocolVersion: 1, agentCapabilities: { loadSession: true },
      } });
    }
    if (request.method === "session/new") write({ jsonrpc: "2.0", id: request.id, result: { sessionId: "native" } });
    if (request.method === "session/prompt") {
      promptReceived.resolve();
      if (options.completePrompts) write({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } });
    }
    if (request.method === "session/load") loadReceived.resolve();
  });
  const runtime = await AcpSessionRuntime.start({
    waitForOutputCapacity: async () => {},
    spawnSpec: { command: "fixture", args: [], cwd: ".", env: {} },
    callbacks: {
      onSessionUpdate: async (update) => { updates.push(update.sessionId); },
      onPermissionRequest: () => new Promise(() => {}),
    },
    clientFactory: (handlers) => { callbacks = handlers; return createAcpClientHandlers(handlers); },
    processes: {
      open: () => { throw new Error("not used"); },
      run: async () => { throw new Error("not used"); },
      attach: () => {},
      terminateTree: async () => {},
    },
    effect: options.runner ? { runner: options.runner } : undefined,
    recoveryFailurePolicy: "fail-without-replacement",
  });
  if (!callbacks) throw new Error("client was not created");
  return { runtime, child, output, methods, updates, callbacks, write, promptReceived, loadReceived };
}

describe("ACP session scope ownership", () => {
  it("dispatches cancellation before a prompt submitted without awaiting cancellation", async () => {
    const f = await fixture({ completePrompts: true });
    try {
      await f.runtime.initialize();
      await f.runtime.openSession({ cwd: ".", mcpServers: [] });
      expect(await f.runtime.prompt({ prompt: [] })).toEqual({ stopReason: "end_turn" });
      const cancelling = f.runtime.cancel();
      const nextPrompt = f.runtime.prompt({ prompt: [] });
      expect(await Promise.all([cancelling, nextPrompt])).toEqual([undefined, { stopReason: "end_turn" }]);
      expect(f.methods).toEqual([
        "initialize", "session/new", "session/prompt", "session/cancel", "session/prompt",
      ]);
    } finally { f.output.end(); await f.runtime.close(); }
  });

  it.each(["EOF", "close"])("settles active and queued SDK prompts on %s and removes transport listeners", async (end) => {
    const f = await fixture();
    await f.runtime.initialize();
    await f.runtime.openSession({ cwd: ".", mcpServers: [] });
    const active = f.runtime.prompt({ prompt: [] }).catch((error: unknown) => error);
    await f.promptReceived.promise;
    const queued = f.runtime.prompt({ prompt: [] }).catch((error: unknown) => error);
    const signal = f.runtime.state.connection.signal;
    const remove = vi.spyOn(signal, "removeEventListener");
    if (end === "EOF") f.output.end();
    const closing = f.runtime.close();
    if (end === "close") f.output.end();
    await closing;
    expect(await active).toBeInstanceOf(Error);
    expect(await queued).toBeInstanceOf(Error);
    expect(f.methods.filter((method) => method === "session/prompt")).toEqual(["session/prompt"]);
    expect(f.child.listenerCount("exit")).toBe(0);
    expect(f.child.listenerCount("error")).toBe(0);
    expect(remove.mock.calls.map(([name]) => name)).toEqual(["abort"]);
    // The SDK retains its own closed-promise listener; the runtime removes its registration.
    expect(NodeEvents.getEventListeners(signal, "abort")).toHaveLength(1);
    expect(NodeEvents.getEventListeners(signal, "abort")).not.toContain(remove.mock.calls[0]?.[1]);
  });

  it("cancels a pending permission wait and ignores notifications after close", async () => {
    const f = await fixture();
    await f.runtime.initialize();
    await f.runtime.openSession({ cwd: ".", mcpServers: [] });
    const permission = f.callbacks.onPermissionRequest({
      sessionId: "native", toolCall: { toolCallId: "tool", title: "Tool" }, options: [],
    });
    f.output.end();
    await f.runtime.close();
    expect(await permission).toEqual({ outcome: { outcome: "cancelled" } });
    await f.callbacks.onSessionUpdate({ sessionId: "native", update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late" },
    } });
    expect(f.updates).toEqual([]);
  });

  it("resets recovery inactivity on matching replay, expires, and leaves no work after close", async () => {
    const c = await clockFixture();
    const f = await fixture({ runner: c.runner });
    try {
      await f.runtime.initialize();
      const opening = f.runtime.openSession({ resumeFrom: "saved", cwd: ".", mcpServers: [] }).catch((error: unknown) => error);
      await f.loadReceived.promise;
      await c.runner.run(c.clock.adjust(9_000));
      f.write({ jsonrpc: "2.0", method: "session/update", params: {
        sessionId: "saved", update: { sessionUpdate: "session_info_update" },
      } });
      await vi.waitFor(() => expect(c.clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).toEqual([19_000]));
      await c.runner.run(c.clock.adjust(9_999));
      expect(f.methods).toEqual(["initialize", "session/load"]);
      await c.runner.run(c.clock.adjust(1));
      await vi.waitFor(() => expect(c.clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).toEqual([21_000]));
      f.output.end();
      expect(await opening).toBeInstanceOf(SessionRecoveryFailedError);
      await f.runtime.close();
      expect(c.clock.stateUnsafe().sleeps).toEqual([]);
      await c.runner.run(c.clock.adjust(60_000));
      expect(f.methods).toEqual(["initialize", "session/load"]);
    } finally { f.output.end(); await f.runtime.close(); await c.dispose(); }
  });

  it("force-closes held stdout at the two-second Effect deadline", async () => {
    const c = await clockFixture();
    const f = await fixture({ runner: c.runner });
    try {
      await f.runtime.initialize();
      await f.runtime.openSession({ cwd: ".", mcpServers: [] });
      const active = f.runtime.prompt({ prompt: [] }).catch((error: unknown) => error);
      await f.promptReceived.promise;
      let closed = false;
      const closing = f.runtime.close().then(() => { closed = true; });
      await c.runner.run(c.clock.adjust(1_999));
      expect(closed).toBe(false);
      await c.runner.run(c.clock.adjust(1));
      await closing;
      expect(await active).toBeInstanceOf(Error);
      expect(f.output.destroyed).toBe(true);
      expect(f.runtime.state.connection.signal.aborted).toBe(true);
      expect(c.clock.stateUnsafe().sleeps).toEqual([]);
      await c.runner.run(c.clock.adjust(60_000));
      expect(f.methods).toEqual(["initialize", "session/new", "session/prompt"]);
    } finally { f.output.end(); await f.runtime.close(); await c.dispose(); }
  });

  it.each(["handshake", "active session"])("releases the real child PID when closing an interrupted %s", async (phase) => {
    const script = phase === "handshake" ? "process.stdin.resume(); setInterval(() => {}, 1000)" : `
      let buffer = '';
      process.stdin.on('data', chunk => {
        buffer += chunk;
        let newline;
        while ((newline = buffer.indexOf('\\n')) !== -1) {
          const request = JSON.parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
          const result = request.method === 'initialize' ? { protocolVersion: 1, agentCapabilities: {} }
            : request.method === 'session/new' ? { sessionId: 'native' } : undefined;
          if (result) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
        }
      });`;
    let child: NodeChildProcess.ChildProcess | undefined;
    const runtime = await AcpSessionRuntime.start({
      waitForOutputCapacity: async () => {},
      spawnSpec: { command: process.execPath, args: ["-e", script], cwd: process.cwd(), env: { ...process.env } },
      callbacks: { onSessionUpdate: async () => {}, onPermissionRequest: async () => ({ outcome: { outcome: "cancelled" } }) },
      processes: {
        open: () => { throw new Error("not used"); }, run: async () => { throw new Error("not used"); }, attach: () => {},
        terminateTree: async (pid) => {
          if (child?.pid !== pid) throw new Error("unexpected child");
          const exited = NodeEvents.once(child, "exit");
          child.kill("SIGKILL");
          await exited;
        },
      },
    });
    child = runtime.state.child;
    const pid = child.pid;
    expect(typeof pid).toBe("number");
    const initialize = runtime.initialize().catch((error: unknown) => error);
    try {
      if (phase === "active session") {
        await initialize;
        await runtime.openSession({ cwd: ".", mcpServers: [] });
      }
      await runtime.close();
      if (phase === "handshake") expect(await initialize).toBeInstanceOf(Error);
      if (pid === undefined) throw new Error("missing child PID");
      expect(() => process.kill(pid, 0)).toThrow();
      expect(child.listenerCount("exit")).toBe(0);
    } finally { await runtime.close(); }
  });
});
