import { runClaudeCommand } from "../private/claude/__tests__/helpers/native-completion.js";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import type { ProviderEventBatch } from "../host-ports.js";
import { Exit, ManagedRuntime, Scope } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { ClaudeLifecycle, makeClaudeLifecycleLayer } from "../claude-lifecycle.js";
import { ClaudeProvider } from "../private/claude/claude-provider.js";
import { fixtureHost } from "../private/claude/__tests__/helpers/provider-fixture.js";
import { queryMethodStubs } from "../private/claude/__tests__/helpers/mock-sdk-query.js";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query }));
afterEach(() => query.mockReset());

const turn = {
  turnId: "turn", turnExecutionId: "11111111-1111-4111-8111-111111111111",
  sessionId: "mcode-thread", threadId: "thread", workspaceId: "fixture", cwd: process.cwd(),
  message: "hello", model: "claude-sonnet-4-6", permissionMode: "supervised", interactionMode: "build", providerOptions: {},
} satisfies Parameters<ClaudeProvider["sendTurn"]>[0];

async function liveSession(releaseOnClose: boolean, texts: Iterable<string> | AsyncIterable<string> = ["first", "second"]) {
  const runtime = ManagedRuntime.make(makeClaudeLifecycleLayer());
  const lifecycle = await makeBoundaryRunner(runtime).run(ClaudeLifecycle);
  const pulled = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const saving = Promise.withResolvers<void>();
  const batches: ProviderEventBatch[] = [];
  const readTexts: string[] = [];
  const stream = (async function* () {
    yield { type: "system", subtype: "init", session_id: "native-session" };
    yield { type: "stream_event", event: { type: "message_start", message: { id: "reply" } } };
    yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
    for await (const text of texts) {
      readTexts.push(text);
      yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } };
    }
    pulled.resolve();
    await late.promise;
    if (!releaseOnClose) yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "late" } } };
  })();
  query.mockReturnValueOnce(Object.assign(stream, queryMethodStubs(), { close: () => { if (releaseOnClose) late.resolve(); } }));
  const host = fixtureHost({ effect: { runner: lifecycle.runner, claudeLifecycle: lifecycle } });
  const submit = host.events.submit;
  host.events.submit = async (batch) => {
    saving.resolve();
    await held.promise;
    batches.push(batch);
    return submit(batch);
  };
  const provider = new ClaudeProvider(host, { cliPath: process.execPath, idleSessionTtlMs: 600_000 }, { skills: { list: async () => [] } });
  const spawned = vi.spyOn(provider, "spawn");
  await runClaudeCommand(provider.sendTurn(turn));
  await saving.promise;
  const result = spawned.mock.results[0];
  if (result?.type !== "return") throw new Error("Missing spawned session");
  const { state } = await result.value;
  const resource = state.queryResource;
  if (!resource) throw new Error("Missing query scope");
  return { runtime, lifecycle, provider, state, resource, late, held, pulled, batches, readTexts };
}

function deltas(batches: readonly ProviderEventBatch[]): string[] {
  return batches.flatMap((batch) => batch.events.flatMap((draft) => {
    if (draft.payload.type !== "item.recorded") return [];
    const payload = draft.payload.item.payload;
    if (payload.projection !== "providerRuntimeEvent" || payload.runtimeEvent.event.type !== "textDelta") return [];
    return [payload.runtimeEvent.event.delta];
  }));
}

it("closing a live query scope stops its reader and drains accepted events in sequence", async () => {
  const session = await liveSession(false);
  try {
    await session.pulled.promise;
    const closing = session.lifecycle.runner.run(Scope.close(session.resource.scope, Exit.void));
    session.held.resolve();
    await closing;
    expect(deltas(session.batches)).toEqual(["first", "second"]);
    const sequences = session.batches.flatMap((batch) => batch.events.map((draft) => draft.sourceSequence));
    expect(sequences).toEqual(Array.from({ length: sequences.length }, (_, index) => index + 1));
    const delivered = session.batches.length;
    session.late.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(session.batches).toHaveLength(delivered);
    expect(deltas(session.batches)).toEqual(["first", "second"]);
  } finally {
    session.held.resolve(); session.late.resolve();
    await session.runtime.dispose();
  }
});

it("closing a query scope cancels a blocked capacity wait before held receipts drain", async () => {
  const controllers: AbortController[] = [];
  const NativeAbortController = globalThis.AbortController;
  vi.stubGlobal("AbortController", class extends NativeAbortController {
    constructor() {
      super();
      // Process setup precedes the SDK query and has a separate lifetime.
      if (query.mock.calls.length > 0) controllers.push(this);
    }
  });
  let reading = true;
  const texts = (async function* () {
    for (let index = 0; reading; index++) {
      yield `delta-${index}`;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  })();
  const session = await liveSession(false, texts);
  let closing: Promise<void> | undefined;
  try {
    // An unbounded SDK source stops being pulled while the host holds every receipt.
    await vi.waitFor(async () => {
      const readCount = session.readTexts.length;
      expect(readCount).toBeGreaterThan(0);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(session.readTexts).toHaveLength(readCount);
    });
    const admittedTexts = [...session.readTexts];
    const activeControllers = controllers.filter((controller) => !controller.signal.aborted);
    expect(activeControllers).not.toHaveLength(0);
    expect(session.batches).toEqual([]);

    closing = session.lifecycle.runner.run(Scope.close(session.resource.scope, Exit.void));
    await vi.waitFor(() => {
      for (const controller of activeControllers) expect(controller.signal.aborted).toBe(true);
    });
    expect(session.readTexts).toEqual(admittedTexts);
    expect(session.batches).toEqual([]);

    session.held.resolve();
    await closing;
    expect(deltas(session.batches)).toEqual(admittedTexts);
    const sequences = session.batches.flatMap((batch) => batch.events.map((draft) => draft.sourceSequence));
    expect(sequences).toEqual(Array.from({ length: sequences.length }, (_, index) => index + 1));
  } finally {
    reading = false;
    session.held.resolve(); session.late.resolve();
    try {
      await closing;
      await session.runtime.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  }
});

it("closing a query scope settles a pending model control and permits session recreation", async () => {
  const session = await liveSession(false);
  await session.pulled.promise;
  const requested = Promise.withResolvers<void>();
  const setModel = session.state.query.setModel;
  vi.mocked(setModel).mockImplementation(() => { requested.resolve(); return new Promise(() => {}); });
  query.mockImplementation(() => Object.assign((async function* () {
    yield { type: "system", subtype: "init", session_id: "replacement" };
  })(), queryMethodStubs(), { close: () => {} }));
  session.held.resolve();
  const pending = runClaudeCommand(session.provider.sendTurn({ ...turn, turnId: "next-turn", turnExecutionId: "22222222-2222-4222-8222-222222222222", model: "claude-opus-4-6" }));
  try {
    await requested.promise;
    await session.lifecycle.runner.run(Scope.close(session.resource.scope, Exit.void));
    await pending;
    expect(setModel).toHaveBeenCalledWith("claude-opus-4-6");
    expect(query).toHaveBeenCalledTimes(2);
  } finally {
    session.held.resolve(); session.late.resolve();
    await session.runtime.dispose();
  }
});

it("lifecycle disposal waits for a held canonical receipt before the session scope finishes", async () => {
  const session = await liveSession(true);
  await session.pulled.promise;
  let disposed = false;
  const closing = session.runtime.dispose().then(() => { disposed = true; });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(disposed).toBe(false);
    expect(session.batches).toEqual([]);
    expect(session.resource.scope.state._tag).not.toBe("Closed");
    session.held.resolve();
    await closing;
    expect(session.resource.scope.state._tag).toBe("Closed");
    expect(deltas(session.batches)).toEqual(["first", "second"]);
    const delivered = session.batches.length;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(session.batches).toHaveLength(delivered);
  } finally {
    session.held.resolve(); session.late.resolve();
    await closing;
  }
});
