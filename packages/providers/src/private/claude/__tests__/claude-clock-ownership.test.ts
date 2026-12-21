import { runClaudeCommand } from "./helpers/native-completion.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Clock, Context, Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { query } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeLifecycle, makeClaudeLifecycleLayer } from "../../../claude-lifecycle.js";
import { ClaudeProvider } from "../claude-provider.js";
import { fixtureHost } from "./helpers/provider-fixture.js";
import { queryMethodStubs } from "./helpers/mock-sdk-query.js";

const { mockQuery } = vi.hoisted(() => ({ mockQuery: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: mockQuery }));

function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((settle) => { resolve = settle; });
  return { promise, resolve };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function fixture(holdExit = false) {
  const owner = Scope.makeUnsafe();
  const clock = await runBoundary(TestClock.make().pipe(Effect.provideService(Scope.Scope, owner)));
  const lifecycle = await runBoundary(Layer.build(makeClaudeLifecycleLayer()).pipe(
    Effect.map((context) => Context.get(context, ClaudeLifecycle)), Effect.provideService(Scope.Scope, owner)));
  const runner: BoundaryRunner<never> = {
    run: (effect) => lifecycle.runner.run(effect.pipe(Effect.provideService(Clock.Clock, clock))),
    start: (effect) => lifecycle.runner.start(effect.pipe(Effect.provideService(Clock.Clock, clock))),
  };
  const ready = deferred<void>();
  const closed = deferred<void>();
  const exitStarted = deferred<void>();
  const exitReleased = deferred<void>();
  let prompts: AsyncIterator<unknown> | undefined;
  mockQuery.mockImplementation(({ prompt }: Parameters<typeof query>[0]) => {
    if (typeof prompt === "string") throw new Error("Expected streaming prompt");
    prompts = prompt[Symbol.asyncIterator]();
    async function* messages() {
      await prompts?.next();
      yield { type: "system", subtype: "init" };
      yield { type: "assistant", message: { content: [{ type: "text", text: "accepted output" }] } };
      ready.resolve();
      await closed.promise;
    }
    return Object.assign(messages(), queryMethodStubs(), { getContextUsage: async () => ({}), close: () => closed.resolve() });
  });
  const host = fixtureHost({ effect: { runner, claudeLifecycle: { ...lifecycle, runner } } });
  host.mcode.close = async () => {
    exitStarted.resolve();
    if (holdExit) await exitReleased.promise;
  };
  const provider = new ClaudeProvider(host, { cliPath: process.execPath, idleSessionTtlMs: 600_000 },
    { skills: { list: async () => [] } });
  cleanups.push(async () => {
    exitReleased.resolve();
    await lifecycle.close();
    await runBoundary(Scope.close(owner, Exit.void));
  });
  await runClaudeCommand(provider.sendTurn({ turnId: "turn", turnExecutionId: "execution", sessionId: "mcode-thread", threadId: "thread",
    workspaceId: "workspace", cwd: process.cwd(), message: "hello", model: "claude-sonnet-4-6",
    permissionMode: "supervised", interactionMode: "build", providerOptions: {} }));
  await ready.promise;
  const callbackScope: Scope.Closeable = Reflect.get(provider, "callbackScope");
  return { provider, lifecycle, clock, runner, exitStarted, exitReleased,
    closeWaits: () => runner.run(Scope.close(callbackScope, Exit.void)),
    nextPrompt: () => prompts?.next(), advance: (ms: number) => runBoundary(clock.adjust(ms)) };
}

describe("Claude Effect-clock ownership", () => {
  it.each(["timeout", "dispose"] as const)("withdraws an unread steer on %s and leaves no late timeout", async (action) => {
    const f = await fixture();
    const outcomes: unknown[] = [];
    const pending = runClaudeCommand(f.provider.steerTurn({ sessionId: "mcode-thread", threadId: "thread", turnExecutionId: "execution",
      steerId: "61c88901-8d40-407e-bdd3-984aa0cba6ab", message: "unread steer" })).then((outcome) => {
      outcomes.push(outcome);
      return outcome;
    });
    await f.runner.run(Effect.yieldNow);
    expect(f.clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).toContain(10_000);
    await f.advance(9_999);
    expect(outcomes).toEqual([]);
    if (action === "timeout") await f.advance(1);
    else await f.lifecycle.close();
    expect(await pending).toEqual(action === "timeout"
      ? { outcome: "rejected", reason: "provider", detail: "Claude did not read the message in time." }
      : { outcome: "unknown", detail: "Claude read the message but the turn ended before it answered." });
    await f.lifecycle.close();
    expect(await f.nextPrompt()).toMatchObject({ done: true });
    expect(f.clock.stateUnsafe().sleeps).toEqual([]);
    const settled = [...outcomes];
    await f.advance(60_000);
    expect(outcomes).toEqual(settled);
  });

  it.each(["timeout", "dispose"] as const)("bounds a held session exit on %s and removes its deadline", async (action) => {
    const f = await fixture(true);
    const outcomes: string[] = [];
    // Keep this deadline distinct from the pool's five-second retirement grace.
    const pending = runClaudeCommand(f.provider.waitForSessionExit("mcode-thread", 4_000)).then(() => { outcomes.push("settled"); });
    await f.exitStarted.promise;
    await f.runner.run(Effect.yieldNow);
    expect(f.clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).toContain(4_000);
    await f.advance(3_999);
    expect(outcomes).toEqual([]);
    if (action === "timeout") {
      await f.advance(1);
    } else await f.closeWaits();
    await pending;
    expect(outcomes).toEqual(["settled"]);
    expect(f.clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).not.toContain(4_000);
    await f.advance(60_000);
    expect(outcomes).toEqual(["settled"]);
    f.exitReleased.resolve();
    await f.lifecycle.close();
    await pending;
    expect(f.clock.stateUnsafe().sleeps).toEqual([]);
    await f.advance(60_000);
    expect(outcomes).toEqual(["settled"]);
  });
});
