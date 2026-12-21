import { ClientSideConnection, ndJsonStream, type Client, type PromptResponse } from "@agentclientprotocol/sdk";
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Clock, Effect, Exit, ManagedRuntime, Scope } from "effect";
import { TestClock } from "effect/testing";
import * as NodeChildProcess from "node:child_process";
import * as NodeStream from "node:stream";
import { expect, it, vi } from "vitest";
import { AcpLifecycle, makeAcpLifecycleLayer } from "../../../acp-lifecycle.js";
import { mockShutdownHost } from "../../__tests__/helpers/mock-shutdown-host.js";
import { AcpSessionRuntime } from "../../protocols/acp/acp-session-runtime.js";
import { createTestDevinProvider } from "./test-provider.js";

vi.mock("which", () => ({ default: async () => "fixture-devin" }));

const request: TurnRequest<"devin"> = {
  turnId: "turn", turnExecutionId: "11111111-1111-4111-8111-111111111111", sessionId: "session",
  workspaceId: "workspace", threadId: "thread", cwd: ".", message: "work",
  model: "swe-2", permissionMode: "default", approvalReviewMode: "manual",
  interactionMode: "build", providerOptions: {},
};

async function fixture(blocked: "auth" | "catalog" | "config" | "prompt") {
  const clockScope = Scope.makeUnsafe();
  const clock = await runBoundary(TestClock.make().pipe(Effect.provideService(Scope.Scope, clockScope)));
  const runtime = ManagedRuntime.make(makeAcpLifecycleLayer());
  const lifecycle = await makeBoundaryRunner(runtime).run(AcpLifecycle);
  const runner: BoundaryRunner<never> = {
    run: (effect) => lifecycle.runner.run(effect.pipe(Effect.provideService(Clock.Clock, clock))),
    start: (effect) => lifecycle.runner.start(effect.pipe(Effect.provideService(Clock.Clock, clock))),
  };
  const started = Promise.withResolvers<void>();
  const heldAuth = Promise.withResolvers<{}>();
  const heldCatalog = Promise.withResolvers<{ sessionId: string }>();
  const heldPrompt = Promise.withResolvers<PromptResponse>();
  const heldConfig = Promise.withResolvers<{ configOptions: [] }>();
  const childClosed = Promise.withResolvers<void>();
  const receiptStarted = Promise.withResolvers<void>();
  const heldReceipt = Promise.withResolvers<void>();
  const events: AgentEvent[] = [];
  const admitted: string[] = [];
  const committed: string[] = [];
  const host = mockShutdownHost(({ event }) => { events.push(event); });
  host.effect = { runner, acpLifecycle: { ...lifecycle, runner } };
  host.environment = { snapshot: () => ({ WINDSURF_API_KEY: "fixture-key" }) };
  const submit = host.events.submit;
  host.events.submit = async (batch) => {
    admitted.push(batch.batchId);
    const receipt = await submit(batch);
    if (blocked === "prompt" && events.at(-1)?.type === "textDelta") {
      receiptStarted.resolve();
      await heldReceipt.promise;
    }
    committed.push(batch.batchId);
    return receipt;
  };
  const child = new NodeChildProcess.ChildProcess();
  child.stderr = new NodeStream.PassThrough();
  Object.defineProperty(child, "pid", { value: 2833 });
  const input = new TransformStream<Uint8Array, Uint8Array>();
  const output = new TransformStream<Uint8Array, Uint8Array>();
  const writer = output.writable.getWriter();
  let connection: ClientSideConnection | undefined;
  let client: Client | undefined;
  let closing: Promise<void> | undefined;
  host.processes.terminateTree = vi.fn(async (pid) => {
    expect(pid).toBe(2833);
    await (closing ??= (async () => {
      child.exitCode = 0;
      child.emit("exit", 0, null);
      await writer.close();
      childClosed.resolve();
    })());
  });
  const originalStart = AcpSessionRuntime.start;
  const start = vi.spyOn(AcpSessionRuntime, "start").mockImplementation((options) => originalStart({
    ...options,
    transportFactory: async (_spec, handlers) => {
      client = handlers;
      connection = new ClientSideConnection(() => handlers, ndJsonStream(input.writable, output.readable));
      vi.spyOn(connection, "initialize").mockResolvedValue({ protocolVersion: 1, agentCapabilities: {} });
      vi.spyOn(connection, "authenticate").mockImplementation(async () => {
        if (blocked !== "auth") return {};
        started.resolve();
        return heldAuth.promise;
      });
      vi.spyOn(connection, "newSession").mockImplementation(async () => {
        if (blocked !== "catalog") return { sessionId: "native" };
        started.resolve();
        return heldCatalog.promise;
      });
      vi.spyOn(connection, "setSessionConfigOption").mockImplementation(async () => {
        if (blocked !== "config") return { configOptions: [] };
        started.resolve();
        return heldConfig.promise;
      });
      vi.spyOn(connection, "cancel").mockResolvedValue();
      vi.spyOn(connection, "prompt").mockImplementation(() => {
        started.resolve();
        return heldPrompt.promise;
      });
      return { child, connection };
    },
  }));
  const provider = createTestDevinProvider(host, { settings: { get: getDefaultSettings } }, 60_000);
  return {
    provider, runtime, child, host, events, admitted, committed,
    started: started.promise, childClosed: childClosed.promise, receiptStarted: receiptStarted.promise,
    releaseReceipt: () => heldReceipt.resolve(),
    releasePrompt: () => heldPrompt.resolve({ stopReason: "max_tokens" }),
    releaseConfig: () => heldConfig.resolve({ configOptions: [] }),
    update: async (text: string) => {
      if (!client) throw new Error("Transport has not opened");
      await client.sessionUpdate({ sessionId: "native", update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text },
      } });
    },
    promptCalls: () => connection ? vi.mocked(connection.prompt).mock.calls.length : 0,
    settle: () => runBoundary(clock.adjust(0)),
    deadlines: () => clock.stateUnsafe().sleeps.map(([deadline]) => deadline),
    dispose: async () => {
      heldAuth.resolve({});
      heldCatalog.resolve({ sessionId: "late" });
      heldPrompt.resolve({ stopReason: "end_turn" });
      heldConfig.resolve({ configOptions: [] });
      heldReceipt.resolve();
      try { await runtime.dispose(); } finally {
        start.mockRestore();
        await runBoundary(Scope.close(clockScope, Exit.void));
      }
    },
  };
}

it.each(["auth", "catalog"] as const)("interrupts a blocked %s probe and releases its child and timers on lifecycle close", async (blocked) => {
  const f = await fixture(blocked);
  try {
    const listing = f.provider.listModels();
    await f.started;
    await f.runtime.dispose();
    expect((await listing).map((model) => model.id)).toContain("swe-2");
    expect(f.host.processes.terminateTree).toHaveBeenCalledWith(2833);
    expect(f.child.exitCode).toBe(0);
    expect(f.child.listenerCount("error")).toBe(0);
    expect(f.deadlines()).toEqual([]);
    expect(f.events).toEqual([]);
  } finally { await f.dispose(); }
});

it("settles a turn blocked in model configuration and never starts its prompt after disposal", async () => {
  const f = await fixture("config");
  try {
    const sending = f.provider.sendTurn(request);
    await f.started;
    await f.runtime.dispose();
    await sending;
    expect(f.events.map((event) => event.type)).toEqual(["system"]);
    f.releaseConfig();
    await f.settle();
    expect(f.promptCalls()).toBe(0);
    expect(f.events.map((event) => event.type)).toEqual(["system"]);
    expect(f.child.exitCode).toBe(0);
    expect(f.deadlines()).toEqual([]);
  } finally { await f.dispose(); }
});

it("settles an active turn on runtime disposal, drains its held receipt and ignores late output and auto-continue", async () => {
  const f = await fixture("prompt");
  try {
    const sending = f.provider.sendTurn(request);
    await f.started;
    await f.update("accepted tail");
    await f.receiptStarted;
    const heldBatch = f.admitted.at(-1)!;
    expect(f.committed).not.toContain(heldBatch);
    let disposed = false;
    const disposing = f.runtime.dispose().then(() => { disposed = true; });
    await f.childClosed;
    await f.settle();
    expect(disposed).toBe(false);
    f.releaseReceipt();
    await Promise.all([disposing, sending]);
    expect(f.committed).toEqual(f.admitted);
    expect(f.committed).toContain(heldBatch);
    expect(f.events.filter((event) => event.type === "message").map((event) => event.content)).toEqual(["accepted tail"]);
    expect(f.events.filter((event) => event.type === "ended")).toHaveLength(1);
    const completedEvents = [...f.events];
    await f.update("late output");
    f.releasePrompt();
    await f.settle();
    expect(f.events).toEqual(completedEvents);
    expect(f.promptCalls()).toBe(1);
    expect(f.child.exitCode).toBe(0);
    expect(f.child.listenerCount("exit")).toBe(0);
    expect(f.child.listenerCount("error")).toBe(0);
    expect(f.child.stderr?.listenerCount("data")).toBe(0);
    expect(f.deadlines()).toEqual([]);
  } finally { await f.dispose(); }
});
