import { afterEach, describe, expect, it, vi } from "vitest";
import { runClaudeCommand } from "./helpers/native-completion.js";
import { Clock, Context, Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { logger } from "@mcode/shared";
import { providerRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";
import { ClaudeLifecycle, makeClaudeLifecycleLayer } from "../../../claude-lifecycle.js";
import type { ProviderProcessPort } from "../../../host-ports.js";
import { ClaudeProvider } from "../claude-provider.js";
import type { ClaudeCanonicalEventPublisher } from "../claude-canonical-event-publisher.js";
import { fixtureHost } from "./helpers/provider-fixture.js";

function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((settle) => { resolve = settle; });
  return { promise, resolve };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0)) await cleanup(); }
  finally { vi.restoreAllMocks(); }
});

async function fixture(runProcess?: ProviderProcessPort["run"], failDelivery = false) {
  const owner = Scope.makeUnsafe();
  const clock = await runBoundary(TestClock.make().pipe(Effect.provideService(Scope.Scope, owner)));
  const lifecycle = await runBoundary(Layer.build(makeClaudeLifecycleLayer()).pipe(
    Effect.map((context) => Context.get(context, ClaudeLifecycle)), Effect.provideService(Scope.Scope, owner)));
  const runner: BoundaryRunner<never> = {
    run: (effect) => lifecycle.runner.run(effect.pipe(Effect.provideService(Clock.Clock, clock))),
    start: (effect) => lifecycle.runner.start(effect.pipe(Effect.provideService(Clock.Clock, clock))),
  };
  const host = fixtureHost({ effect: { runner, claudeLifecycle: { ...lifecycle, runner } } });
  if (runProcess) host.processes = { ...host.processes, run: runProcess };
  if (failDelivery) host.events = { submit: async () => { throw new Error("sink unavailable"); } };
  const provider = new ClaudeProvider(host, { cliPath: process.execPath, idleSessionTtlMs: 600_000 },
    { skills: { list: async () => [] } });
  cleanups.push(async () => {
    if (failDelivery) {
      await expect(lifecycle.close()).rejects.toBeInstanceOf(AggregateError);
      await expect(runBoundary(Scope.close(owner, Exit.void))).rejects.toBeInstanceOf(Error);
    } else {
      await lifecycle.close();
      await runBoundary(Scope.close(owner, Exit.void));
    }
  });
  return { provider, lifecycle, runner, clock };
}

describe("Claude local I/O ownership", () => {
  it.each(["version", "auth"])("interrupts a pending %s probe and removes its deadline when the lifecycle closes", async (probe) => {
    const started = deferred<void>();
    const signals: AbortSignal[] = [];
    const commands: string[][] = [];
    const f = await fixture(async ({ args = [], signal }) => {
      commands.push(args);
      if (probe === "auth" && args[0] === "--version") return { stdout: "999.0.0", stderr: "" };
      if (!signal) throw new Error("Probe needs a cancellation signal");
      signals.push(signal);
      started.resolve();
      return await new Promise(() => {});
    });
    const outcome = runClaudeCommand(f.provider.describeStatus()).then(() => "resolved", () => "interrupted");
    await started.promise;
    await f.runner.run(Effect.yieldNow);
    expect(f.clock.stateUnsafe().sleeps.some(([deadline]) => deadline === 5_000)).toBe(true);
    await f.lifecycle.close();
    expect(await outcome).toBe("interrupted");
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    expect(commands).toEqual(probe === "version" ? [["--version"]] : [["--version"], ["auth", "status"]]);
    expect(f.clock.stateUnsafe().sleeps).toEqual([]);
    await runBoundary(f.clock.adjust(60_000));
    expect(commands).toHaveLength(probe === "version" ? 1 : 2);
  });

  it("interrupts a detached canonical failure report and emits no late failure diagnostic", async () => {
    const f = await fixture(undefined, true);
    const entered = deferred<void>();
    const release = deferred<void>();
    const handlerDone = deferred<void>();
    const errorLog = vi.spyOn(logger, "error").mockImplementation(() => {});
    const handled: string[] = [];
    f.provider.setCanonicalTurnDeliveryFailureHandler(async (routing) => {
      handled.push(routing.executionId);
      entered.resolve();
      await release.promise;
      handlerDone.resolve();
      throw new Error("late handler failure");
    });
    const publisher: ClaudeCanonicalEventPublisher = Reflect.get(f.provider, "canonicalEventPublisher");
    const routing = { threadId: "thread", turnId: "turn", executionId: "execution", deliveryAttempt: 1 };
    publisher.publish(routing, providerRuntimeEvent({ type: "turnStarted", threadId: "thread" }), []);
    await entered.promise;
    expect(handled).toEqual(["execution"]);
    await expect(f.lifecycle.close()).rejects.toBeInstanceOf(AggregateError);
    const loggedBeforeRelease = errorLog.mock.calls.map(([message]) => message);
    release.resolve();
    await handlerDone.promise;
    await runBoundary(Effect.yieldNow);
    expect(errorLog.mock.calls.map(([message]) => message)).toEqual(loggedBeforeRelease);
    expect(loggedBeforeRelease).toContain("Claude canonical event delivery failed");
    expect(f.clock.stateUnsafe().sleeps).toEqual([]);
  });
});
