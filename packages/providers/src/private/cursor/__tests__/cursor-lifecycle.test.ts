import * as NodeChildProcess from "node:child_process";
import * as NodeStream from "node:stream";
import { ClientSideConnection, ndJsonStream } from "@agentclientprotocol/sdk";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { makeBoundaryRunner, runBoundary } from "@mcode/shared/effect";
import { Clock, Effect, Exit, ManagedRuntime, Scope } from "effect";
import { TestClock } from "effect/testing";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { AcpLifecycle, makeAcpLifecycleLayer } from "../../../acp-lifecycle.js";
import type { ProviderEventBatch, ProviderHostPorts } from "../../../host-ports.js";
import { AcpSessionRuntime } from "../../protocols/acp/acp-session-runtime.js";
import { createTestCursorProvider } from "./test-provider.js";

const requestSchema = z.object({ id: z.union([z.string(), z.number()]).optional(), method: z.string().optional() });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function setup(retry: boolean) {
  const runtime = ManagedRuntime.make(makeAcpLifecycleLayer());
  const lifecycle = await makeBoundaryRunner(runtime).run(AcpLifecycle);
  const clockScope = Scope.makeUnsafe();
  const clock = await runBoundary(TestClock.make().pipe(Effect.provideService(Scope.Scope, clockScope)));
  const runner = {
    run: <A>(effect: Effect.Effect<A>) => lifecycle.runner.run(effect.pipe(Effect.provideService(Clock.Clock, clock))),
    start: <A>(effect: Effect.Effect<A>) => lifecycle.runner.start(effect.pipe(Effect.provideService(Clock.Clock, clock))),
  };
  const settings = getDefaultSettings();
  settings.provider.cursor.retryTransientFailuresOnce = retry;
  settings.provider.cursor.rateLimitRetryBackoffMs = 10_000;
  const children = new Map<number, () => void>();
  const batches: ProviderEventBatch[] = [];
  const committed: string[] = [];
  const held = deferred();
  const received = deferred();
  const prompted = deferred();
  let promptCount = 0;
  let lateUpdate = async () => {};
  const terminateTree = vi.fn(async (pid: number) => { children.get(pid)?.(); });
  const host: ProviderHostPorts = {
    runtime: { platform: "linux", architecture: "x64", nodeAbi: "127" },
    effect: { runner, acpLifecycle: { ...lifecycle, runner } },
    occupancy: { read: () => ({ held: false, lastActivityAt: null, lastUserTurnAt: null }), openSession: () => 1, closeSession: () => {}, nativeChanged: () => {} },
    environment: { snapshot: () => ({}) },
    processes: {
      open: () => { throw new Error("ACP transport is injected"); },
      run: async () => { throw new Error("No buffered command is expected"); },
      attach: () => {}, terminateTree,
    },
    browser: {
      isConfigured: () => false, releaseSession: () => 0,
      stage: () => ({ leaseId: "lease", expiresAt: 60_000 }), issue: () => null,
      refresh: () => ({ ok: false, leaseId: "lease", reason: "unconfigured" }),
      release: () => ({ leaseId: "lease", released: false }), revokeCredential: () => false,
    },
    mcode: { attach: async () => null, close: async () => {} },
    grants: { consume: () => false },
    events: { submit: async (batch) => {
      batches.push(batch);
      const text = batch.events.some(({ payload }) => payload.type === "item.recorded"
        && payload.item.payload.projection === "providerRuntimeEvent"
        && payload.item.payload.runtimeEvent.event.type === AgentEventType.TextDelta);
      if (!retry && text) { received.resolve(); await held.promise; }
      committed.push(batch.batchId);
      return { commit: { outcome: "committed", conversationRevision: 1, rosterRevision: 1, acceptedThrough: 1, durableThrough: 1, eventCount: 1 }, delivery: { ingress: "queued" } };
    } },
  };
  const originalStart = AcpSessionRuntime.start;
  const start = vi.spyOn(AcpSessionRuntime, "start").mockImplementation((options) => originalStart({
    ...options,
    transportFactory: async (_spec, client) => {
      const child = new NodeChildProcess.ChildProcess();
      child.pid = 201 + children.size;
      const input = new NodeStream.PassThrough();
      const output = new NodeStream.PassThrough();
      child.stdin = input;
      child.stdout = output;
      child.stderr = new NodeStream.PassThrough();
      children.set(child.pid, () => {
        if (child.exitCode !== null) return;
        child.exitCode = 0;
        output.end();
        child.emit("exit", 0, null);
      });
      lateUpdate = () => client.sessionUpdate({ sessionId: "native", update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late" },
      } });
      input.on("data", (chunk: Buffer) => {
        const request = requestSchema.parse(JSON.parse(chunk.toString()));
        const respond = (result: unknown) => { output.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n"); };
        if (request.method === "initialize") respond({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
        else if (request.method === "session/new") respond({ sessionId: "native" });
        else if (request.method === "session/prompt") {
          promptCount += 1;
          prompted.resolve();
          if (retry) output.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message: "429 resource_exhausted" } }) + "\n");
          else output.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
            sessionId: "native", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "accepted" } },
          } }) + "\n");
        } else if (request.id !== undefined) respond({});
      });
      return { child, connection: new ClientSideConnection(() => client, ndJsonStream(NodeStream.Writable.toWeb(input), NodeStream.Readable.toWeb(output))) };
    },
  }));
  const provider = createTestCursorProvider(host, { settings: { get: () => settings }, skills: { list: async () => [] } }, 60_000);
  return { runtime, lifecycle, runner, clock, provider, batches, committed, held, received, prompted, terminateTree,
    promptCount: () => promptCount, lateUpdate: () => lateUpdate(),
    close: async () => {
      held.resolve();
      await runtime.dispose();
      start.mockRestore();
      await runBoundary(Scope.close(clockScope, Exit.void));
    },
  };
}

function turn(execution = "execution"): TurnRequest<"cursor"> {
  return { sessionId: "session", threadId: "thread", workspaceId: "workspace", turnId: execution, turnExecutionId: execution,
    message: "hello", cwd: ".", model: "cursor-model", permissionMode: "default", interactionMode: "build", providerOptions: {} };
}

it("interrupts the turn during rate-limit polling without another ACP prompt", async () => {
  const test = await setup(true);
  const sending = Promise.allSettled([test.provider.sendTurn(turn())]);
  try {
    await vi.waitFor(() => expect(test.clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).toContain(150));
    expect(test.promptCount()).toBe(1);
    await test.runtime.dispose();
    expect((await sending).map((result) => result.status)).toEqual(["fulfilled"]);
    expect(test.clock.stateUnsafe().sleeps).toEqual([]);
    await runBoundary(test.clock.adjust(60_000));
    expect(test.promptCount()).toBe(1);
    expect(test.terminateTree.mock.calls.map(([pid]) => pid)).toContain(202);
  } finally { await test.close(); }
});

it("disposing ACP with an active Cursor turn retires its child and drains an accepted held receipt without late publication", async () => {
  const test = await setup(false);
  const sending = Promise.allSettled([test.provider.sendTurn(turn())]);
  try {
    await test.prompted.promise;
    await test.received.promise;
    let disposed = false;
    const disposing = test.runtime.dispose().then(() => { disposed = true; });
    await vi.waitFor(() => expect(test.terminateTree.mock.calls.map(([pid]) => pid)).toContain(201));
    expect(disposed).toBe(false);
    expect(test.committed).toEqual(["cursor:execution:attempt:1:event:1"]);
    test.held.resolve();
    await disposing;
    expect((await sending).map((result) => result.status)).toEqual(["fulfilled"]);
    expect(test.committed).toEqual([
      "cursor:execution:attempt:1:event:1", "cursor:execution:attempt:1:event:2",
      "cursor:execution:attempt:1:event:3", "cursor:execution:attempt:1:event:4", "cursor:execution:attempt:1:event:5",
    ]);
    expect(test.batches[1]).toMatchObject({ batchId: "cursor:execution:attempt:1:event:2", events: [{
      payload: { type: "item.recorded", item: { payload: { runtimeEvent: {
        event: { type: AgentEventType.TextDelta, delta: "accepted" },
      } } } },
    }] });
    expect(test.batches.slice(2).flatMap((batch) => batch.events.map(({ payload }) => payload.type === "item.recorded"
      && payload.item.payload.projection === "providerRuntimeEvent" ? payload.item.payload.runtimeEvent.event.type : payload.type)))
      .toEqual([AgentEventType.Message, AgentEventType.Error, AgentEventType.Ended]);
    const accepted = test.batches.slice();
    await test.lateUpdate();
    expect(test.batches).toEqual(accepted);
    expect(test.promptCount()).toBe(1);
  } finally { await test.close(); }
});
