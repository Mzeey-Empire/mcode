import { runClaudeCommand } from "../private/claude/__tests__/helpers/native-completion.js";
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { ManagedRuntime } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { ClaudeLifecycle, makeClaudeLifecycleLayer } from "../claude-lifecycle.js";
import type { ProviderEventBatch } from "../host-ports.js";
import { ClaudeProvider } from "../private/claude/claude-provider.js";
import { fixtureHost } from "../private/claude/__tests__/helpers/provider-fixture.js";
import { queryMethodStubs } from "../private/claude/__tests__/helpers/mock-sdk-query.js";

const { query, spawn } = vi.hoisted(() => ({ query: vi.fn(), spawn: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query }));
vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), spawn }));
afterEach(() => { query.mockReset(); spawn.mockReset(); });

class Child extends NodeEvents.EventEmitter {
  readonly stdin = new NodeStream.PassThrough();
  readonly output = new NodeStream.PassThrough();
  readonly stdout = this.output;
  readonly stderr = new NodeStream.PassThrough();
  readonly pid = 12345;
  readonly exitCode = null;
  signalCode: NodeJS.Signals | null = null;
  kill = vi.fn(() => {
    this.signalCode = "SIGTERM";
    this.output.end();
    this.stderr.end();
    this.stdin.end();
    this.emit("exit", null, this.signalCode);
    return true;
  });
}

function runtimeEvents(batches: readonly ProviderEventBatch[]) {
  return batches.flatMap((batch) => batch.events.flatMap((draft) => {
    if (draft.payload.type !== "item.recorded") return [];
    const payload = draft.payload.item.payload;
    return payload.projection === "providerRuntimeEvent" ? [payload.runtimeEvent.event] : [];
  }));
}

async function within<A>(promise: Promise<A>, phase: string): Promise<A> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${phase} did not settle within 2 seconds`)), 2_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

it("lifecycle close retires an active fake process, drains its receipt and settles the turn before returning", async () => {
  const runtime = ManagedRuntime.make(makeClaudeLifecycleLayer());
  const lifecycle = await makeBoundaryRunner(runtime).run(ClaudeLifecycle);
  const child = new Child();
  spawn.mockReturnValue(child);
  const reading = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const saving = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  // SDK close ends the pending read; a no-op fake leaves shutdown waiting on this fixture forever.
  const closeQuery = vi.fn(() => stopped.resolve());
  query.mockImplementation(({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Options }) => {
    options.spawnClaudeCodeProcess?.({ command: "fake-claude", args: [], cwd: process.cwd(), env: {} });
    const stream = (async function* () {
      await prompt[Symbol.asyncIterator]().next();
      yield { type: "system", subtype: "init", session_id: "native-session" };
      yield { type: "stream_event", event: { type: "message_start", message: { id: "reply" } } };
      yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
      yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "accepted" } } };
      reading.resolve();
      await stopped.promise;
    })();
    return Object.assign(stream, queryMethodStubs(), { close: closeQuery });
  });
  const batches: ProviderEventBatch[] = [];
  const delivered: ProviderEventBatch[] = [];
  const host = fixtureHost({ effect: { runner: lifecycle.runner, claudeLifecycle: lifecycle } });
  host.processes.attach = vi.fn();
  host.processes.terminateTree = vi.fn(async (pid) => {
    expect(pid).toBe(child.pid);
    child.kill();
  });
  const submit = host.events.submit;
  host.events.submit = async (batch) => {
    batches.push(batch);
    if (runtimeEvents([batch]).some((event) => event.type === AgentEventType.TextDelta)) {
      saving.resolve();
      await held.promise;
    }
    const receipt = await submit(batch);
    delivered.push(batch);
    return receipt;
  };
  const provider = new ClaudeProvider(host, { cliPath: process.execPath, idleSessionTtlMs: 600_000 }, { skills: { list: async () => [] } });
  const turn = {
    turnId: "turn", turnExecutionId: "11111111-1111-4111-8111-111111111111",
    sessionId: "mcode-thread", threadId: "thread", workspaceId: "fixture", cwd: process.cwd(),
    message: "hello", model: "claude-sonnet-4-6", permissionMode: "supervised", interactionMode: "build", providerOptions: {},
  } satisfies Parameters<ClaudeProvider["sendTurn"]>[0];
  try {
    await within(runClaudeCommand(provider.sendTurn(turn)), "turn admission");
    await within(Promise.all([reading.promise, saving.promise]), "active reader and accepted receipt");
    expect(runtimeEvents(delivered).filter((event) => event.type === AgentEventType.TextDelta)).toEqual([]);
    expect(runtimeEvents(batches).filter((event) => event.type === AgentEventType.Ended)).toEqual([]);
    let closed = false;
    const closing = lifecycle.close().then(() => { closed = true; });
    await vi.waitFor(() => expect(child.kill).toHaveBeenCalledExactlyOnceWith());
    expect(closeQuery).toHaveBeenCalledExactlyOnceWith();
    expect(closed).toBe(false);
    held.resolve();
    await within(closing, "lifecycle close after receipt release");
    expect(child.signalCode).toBe("SIGTERM");
    expect(host.processes.terminateTree).toHaveBeenCalledExactlyOnceWith(child.pid);
    expect(delivered).toEqual(batches);
    expect(runtimeEvents(delivered).filter((event) => event.type === AgentEventType.TextDelta)).toMatchObject([{ delta: "accepted" }]);
    expect(runtimeEvents(delivered).filter((event) => event.type === AgentEventType.Ended)).toEqual([{
      type: AgentEventType.Ended, threadId: turn.threadId, turnExecutionId: turn.turnExecutionId, reason: "provider_lost",
    }]);
    const count = batches.length;
    child.output.emit("data", Buffer.from("late output"));
    child.emit("exit", null, "SIGTERM");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(batches).toHaveLength(count);
    await expect(runClaudeCommand(provider.sendTurn({ ...turn, turnId: "late-turn" }))).rejects.toThrow("shutting down");
    expect(query).toHaveBeenCalledTimes(1);
  } finally {
    held.resolve();
    stopped.resolve();
    await within(runtime.dispose(), "fixture cleanup");
  }
});
