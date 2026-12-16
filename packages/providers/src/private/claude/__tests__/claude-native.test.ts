import { runClaudeCommand } from "./helpers/native-completion.js";
import type { CanUseTool, Options, query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import type { ApprovalRequestEnvelope } from "@mcode/contracts/models/approval";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Cause, Clock, Effect, Exit, Fiber, Result, Scope } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, expect, it, vi } from "vitest";
import { ClaudeProvider } from "../claude-provider.js";
import { fixtureHost } from "./helpers/provider-fixture.js";
import { queryMethodStubs } from "./helpers/mock-sdk-query.js";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query }));
afterEach(() => query.mockReset());

function fixture() {
  return new ClaudeProvider(fixtureHost(), { cliPath: process.execPath, idleSessionTtlMs: 60_000 }, { skills: { list: async () => [] } });
}

const turn: TurnRequest<"claude"> = {
  turnId: "turn", turnExecutionId: "execution", sessionId: "mcode-thread", threadId: "thread",
  workspaceId: "workspace", cwd: process.cwd(), message: "hello", model: "claude-sonnet-4-6",
  permissionMode: "supervised", approvalReviewMode: "manual", interactionMode: "build", providerOptions: {},
};

async function liveSession() {
  let ready!: () => void;
  let release!: () => void;
  let canUseTool: CanUseTool | undefined;
  const started = new Promise<void>((resolve) => { ready = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  query.mockImplementation(({ prompt, options }: Parameters<typeof sdkQuery>[0]) => {
    canUseTool = options?.canUseTool;
    return {
      ...queryMethodStubs(), close: () => release(),
      async *[Symbol.asyncIterator]() {
        if (typeof prompt === "string") throw new Error("Expected a prompt queue");
        for await (const _message of prompt) {
          yield { type: "system", subtype: "init", slash_commands: ["goal"] };
          yield { type: "result", subtype: "success", result: "done", usage: {} };
          ready();
          await held;
          return;
        }
      },
    };
  });
  const provider = fixture();
  await runClaudeCommand(provider.sendTurn(turn));
  await started;
  if (!canUseTool) throw new Error("Missing Claude permission callback");
  return { provider, canUseTool };
}

it("interrupts a native session-exit wait, removes its deadline and delivers nothing after release", async () => {
  const owner = Scope.makeUnsafe();
  const caller = Scope.makeUnsafe();
  const clock = await runBoundary(TestClock.make().pipe(Effect.provideService(Scope.Scope, owner)));
  const runner: BoundaryRunner<never> = {
    run: (program) => runBoundary(program.pipe(Effect.provideService(Clock.Clock, clock))),
    start: (program) => startBoundary(program.pipe(Effect.provideService(Clock.Clock, clock))),
  };
  const closing = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  query.mockImplementation(({ prompt }: Parameters<typeof sdkQuery>[0]) => ({
    ...queryMethodStubs(), close: () => {},
    async *[Symbol.asyncIterator]() {
      if (typeof prompt === "string") throw new Error("Expected a prompt queue");
      for await (const _message of prompt) {
        yield { type: "result", subtype: "success", result: "done", usage: {} };
        ready.resolve();
      }
    },
  }));
  const provider = new ClaudeProvider(fixtureHost({ effect: { runner }, mcode: {
    attach: async () => null, close: async () => { closing.resolve(); await released.promise; },
  } }), { cliPath: process.execPath, idleSessionTtlMs: 60_000 }, { skills: { list: async () => [] } });
  const delivered: string[] = [];
  try {
    await runClaudeCommand(provider.sendTurn(turn));
    await ready.promise;
    const fiber = await runBoundary(Effect.forkIn(provider.waitForSessionExit(turn.sessionId, 4_000).pipe(
      Effect.andThen(Effect.sync(() => { delivered.push("exited"); }))), caller, { startImmediately: true }));
    await closing.promise;
    expect(clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).toContain(4_000);
    await runBoundary(Scope.close(caller, Exit.void));
    const exit = await runBoundary(Fiber.await(fiber));
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).not.toContain(4_000);
    released.resolve();
    await runBoundary(clock.adjust(60_000));
    expect(delivered).toEqual([]);
  } finally {
    released.resolve();
    await runBoundary(Scope.close(caller, Exit.void));
    await runClaudeCommand(provider.shutdown());
    await runBoundary(Scope.close(owner, Exit.void));
  }
});

it("evicts only the selected session through the native discard command", async () => {
  const ready = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const resumed = Promise.withResolvers<void>();
  const closed: number[] = [];
  let queries = 0;
  query.mockImplementation(({ prompt }: Parameters<typeof sdkQuery>[0]) => {
    const index = queries++;
    return {
      ...queryMethodStubs(), close: () => { closed.push(index); },
      async *[Symbol.asyncIterator]() {
        if (typeof prompt === "string") throw new Error("Expected a prompt queue");
        let turns = 0;
        for await (const _message of prompt) {
          yield { type: "result", subtype: "success", result: "done", usage: {} };
          ready[index]?.resolve();
          if (++turns === 2) resumed.resolve();
        }
      },
    };
  });
  const provider = fixture();
  try {
    await runClaudeCommand(provider.sendTurn(turn));
    await ready[0]?.promise;
    const other = { ...turn, sessionId: "mcode-other", threadId: "other", turnId: "other", turnExecutionId: "other" };
    await runClaudeCommand(provider.sendTurn(other));
    await ready[1]?.promise;
    await runClaudeCommand(provider.discardSession(turn.sessionId));
    expect(closed).toEqual([0]);
    await runClaudeCommand(provider.sendTurn({ ...other, turnId: "next", turnExecutionId: "next", message: "continue" }));
    await resumed.promise;
    expect(queries).toBe(2);
    expect(closed).toEqual([0]);
  } finally {
    await runClaudeCommand(provider.shutdown());
  }
});

it("interrupts native goal I/O and removes its result listener before any late result", async () => {
  const { provider } = await liveSession();
  const scope = Scope.makeUnsafe();
  try {
    const fiber = await runBoundary(Effect.forkIn(provider.runNativeGoalCommand(turn.sessionId, "/goal"), scope, { startImmediately: true }));
    expect(provider.listenerCount(`_nativeGoalCommandResult:${turn.sessionId}`)).toBe(1);
    await runBoundary(Scope.close(scope, Exit.void));
    const exit = await runBoundary(Fiber.await(fiber));
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(provider.listenerCount(`_nativeGoalCommandResult:${turn.sessionId}`)).toBe(0);
    provider.emit(`_nativeGoalCommandResult:${turn.sessionId}`, { kind: "empty" });
    expect(await runClaudeCommand(provider.getGoal(turn.sessionId))).toBeUndefined();
  } finally {
    await runBoundary(Scope.close(scope, Exit.void));
    await runClaudeCommand(provider.shutdown());
  }
});

it("delivers a native approval to its live session and retains the unknown approval result", async () => {
  const { provider, canUseTool } = await liveSession();
  const controller = new AbortController();
  let requested!: (request: ApprovalRequestEnvelope) => void;
  const request = new Promise<ApprovalRequestEnvelope>((resolve) => { requested = resolve; });
  const remove = provider.on("approval_request", requested);
  try {
    const pending = canUseTool("Bash", { command: "date" }, { signal: controller.signal, toolUseID: "tool" });
    const approval = await request;
    expect(approval.threadId).toBe(turn.threadId);
    expect(await runClaudeCommand(provider.resolveApproval(approval.requestId, { choiceId: "allow" }))).toEqual({ status: "resolved" });
    expect(await pending).toEqual({ behavior: "allow", updatedInput: { command: "date" } });
    expect(provider.listPendingApprovals(turn.threadId)).toEqual([]);
    expect(await runClaudeCommand(provider.resolveApproval("unknown", { choiceId: "allow" }))).toEqual({ status: "not_pending" });
  } finally {
    remove();
    controller.abort();
    await runClaudeCommand(provider.shutdown());
  }
});

it("interrupts native dispatch while preparing its prompt and releases its browser stage before late work finishes", async () => {
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const held = new Promise<[]>(resolve => { release = () => resolve([]); });
  const host = fixtureHost();
  const stage = vi.spyOn(host.browser, "stage").mockReturnValue({ leaseId: "stage", expiresAt: 60_000 });
  const revoke = vi.spyOn(host.browser, "release");
  const provider = new ClaudeProvider(host, { cliPath: process.execPath, idleSessionTtlMs: 60_000 }, {
    skills: { list: () => { entered(); return held; } },
  });
  const scope = Scope.makeUnsafe();
  const events: unknown[] = [];
  try {
    await runBoundary(Effect.acquireRelease(Effect.sync(() => provider.on("event", event => events.push(event))),
      remove => Effect.sync(remove)).pipe(Scope.provide(scope)));
    const fiber = await runBoundary(Effect.forkIn(provider.sendTurn({ ...turn, message: "/draft" }), scope, { startImmediately: true }));
    await started;
    await runBoundary(Scope.close(scope, Exit.void));
    const exit = await runBoundary(Fiber.await(fiber));
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    const lease = stage.mock.results[0];
    if (lease?.type !== "return" || !lease.value) throw new Error("Dispatch did not stage browser access");
    expect(revoke).toHaveBeenCalledWith(lease.value.leaseId);
    release();
    await held;
    await runBoundary(Effect.yieldNow);
    expect(query).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  } finally {
    release();
    await runBoundary(Scope.close(scope, Exit.void));
    await runClaudeCommand(provider.shutdown());
  }
});

it.each(["stopSession", "discardSession", "shutdown"] as const)("waits for native %s teardown before the caller continues", async (command) => {
  let closing!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { closing = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  query.mockImplementation(({ prompt }: Parameters<typeof sdkQuery>[0]) => ({
    ...queryMethodStubs(), close: () => {},
    async *[Symbol.asyncIterator]() {
      if (typeof prompt === "string") throw new Error("Expected a prompt queue");
      for await (const _message of prompt) {
        yield { type: "system", subtype: "init" };
        yield { type: "result", subtype: "success", result: "done", usage: {} };
      }
    },
  }));
  const order: string[] = [];
  const provider = new ClaudeProvider(fixtureHost({ mcode: { attach: async () => null, close: async () => {
    order.push("closing"); closing(); await held; order.push("closed");
  } } }), { cliPath: process.execPath, idleSessionTtlMs: 60_000 }, { skills: { list: async () => [] } });
  try {
    await runClaudeCommand(provider.sendTurn(turn));
    const effect = command === "shutdown" ? provider.shutdown() : provider[command](turn.sessionId);
    const pending = runClaudeCommand(effect.pipe(Effect.andThen(Effect.sync(() => { order.push("caller"); }))));
    await started;
    expect(order).toEqual(["closing"]);
    release();
    await pending;
    expect(order).toEqual(["closing", "closed", "caller"]);
  } finally {
    release();
    await runClaudeCommand(provider.shutdown());
  }
});

it("interrupts a native completion, closes its query, and releases its scoped callback", async () => {
  const close = vi.fn();
  let reading!: () => void;
  const started = new Promise<void>((resolve) => { reading = resolve; });
  query.mockImplementation(({ options }: { options: Options }) => {
    expect(options.tools).toEqual([]);
    return {
      ...queryMethodStubs(), close,
      [Symbol.asyncIterator]: () => ({ next: () => { reading(); return new Promise<never>(() => {}); } }),
    };
  });
  const provider = fixture();
  const scope = Scope.makeUnsafe();
  const received: unknown[] = [];
  const capture = { threadId: "thread", markdown: "plan", source: "native" as const };
  try {
    await runBoundary(Effect.acquireRelease(
      Effect.sync(() => provider.on("plan_captured", (event) => received.push(event))),
      (remove) => Effect.sync(remove),
    ).pipe(Scope.provide(scope)));
    provider.emit("plan_captured", capture);
    expect(received).toEqual([capture]);
    const fiber = await runBoundary(Effect.forkIn(provider.complete("draft", "model", "."), scope, { startImmediately: true }));
    await started;
    expect(close).not.toHaveBeenCalled();
    await runBoundary(Scope.close(scope, Exit.void));
    const exit = await runBoundary(Fiber.await(fiber));
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(close).toHaveBeenCalledExactlyOnceWith();
    provider.emit("plan_captured", { ...capture, markdown: "after release" });
    expect(received).toEqual([capture]);
  } finally {
    await runBoundary(Scope.close(scope, Exit.void));
    await runClaudeCommand(provider.shutdown());
  }
});

it("removes exactly one callback handle while duplicate and other registrations keep receiving", async () => {
  const provider = fixture();
  const received: string[] = [];
  const other: string[] = [];
  const callback = (event: { markdown: string }) => { received.push(event.markdown); };
  const remove = provider.on("plan_captured", callback);
  const removeDuplicate = provider.on("plan_captured", callback);
  const removeOther = provider.on("plan_captured", (event) => { other.push(event.markdown); });
  const emit = (markdown: string) => provider.emit("plan_captured", { threadId: "thread", markdown, source: "native" });
  try {
    emit("before");
    remove(); remove();
    emit("one remaining");
    removeDuplicate();
    emit("other only");
    expect(received).toEqual(["before", "before", "one remaining"]);
    expect(other).toEqual(["before", "one remaining", "other only"]);
  } finally {
    remove(); removeDuplicate(); removeOther();
    await runClaudeCommand(provider.shutdown());
  }
});

it("keeps the caller's subsequent work alive when a completed provider shuts down", async () => {
  query.mockImplementation(() => ({
    ...queryMethodStubs(), close: () => {},
    async *[Symbol.asyncIterator]() { yield { type: "result", result: "draft", is_error: false }; },
  }));
  const provider = fixture();
  let completed!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { completed = resolve; });
  const subsequent = new Promise<void>((resolve) => { release = resolve; });
  const result = Promise.allSettled([runBoundary(Effect.gen(function* () {
    const text = yield* provider.complete("draft", "model", ".");
    completed();
    yield* Effect.promise(() => subsequent);
    return text;
  }).pipe(Effect.result))]);
  try {
    await ready;
    await runClaudeCommand(provider.shutdown());
    release();
    const [outcome] = await result;
    if (outcome?.status !== "fulfilled") throw new Error("Provider shutdown interrupted the caller");
    if (Result.isFailure(outcome.value)) throw outcome.value.failure;
    expect(outcome.value.success).toBe("draft");
  } finally {
    release();
    await runClaudeCommand(provider.shutdown());
  }
});
