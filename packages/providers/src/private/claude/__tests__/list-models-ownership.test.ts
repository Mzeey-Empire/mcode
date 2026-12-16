import { afterEach, describe, expect, it, vi } from "vitest";
import { query, type SDKControlInitializeResponse } from "@anthropic-ai/claude-agent-sdk";
import { Clock, Effect, Exit, ManagedRuntime, Scope } from "effect";
import { TestClock } from "effect/testing";
import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { CLAUDE_STATIC_MODELS } from "@mcode/contracts/providers/claude-static-fallback";
import { ClaudeLifecycle, makeClaudeLifecycleLayer } from "../../../claude-lifecycle.js";
import { mockShutdownHost } from "../../__tests__/helpers/mock-shutdown-host.js";
import { ClaudeOwnedProcess } from "../claude-process.js";
import { discoveredClaudeEfforts, listClaudeModels, resetModelCache } from "../list-models.js";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: vi.fn() }));

function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((settle) => { resolve = settle; });
  return { promise, resolve };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  resetModelCache();
  vi.restoreAllMocks();
});

async function fixture() {
  const runtime = ManagedRuntime.make(makeClaudeLifecycleLayer());
  const lifecycle = await makeBoundaryRunner(runtime).run(ClaudeLifecycle);
  const scope = Scope.makeUnsafe();
  const clock = await runBoundary(TestClock.make().pipe(Effect.provideService(Scope.Scope, scope)));
  const runner: BoundaryRunner<never> = {
    run: (program) => lifecycle.runner.run(program.pipe(Effect.provideService(Clock.Clock, clock))),
    start: (program) => lifecycle.runner.start(program.pipe(Effect.provideService(Clock.Clock, clock))),
  };
  const processes = mockShutdownHost(() => {}).processes;
  cleanups.push(async () => { await runtime.dispose(); await runBoundary(Scope.close(scope, Exit.void)); });
  return {
    list: () => listClaudeModels(() => ({ pathToClaudeCodeExecutable: "/owned/claude" }),
      (resources) => new ClaudeOwnedProcess(processes, "probe", () => {}, undefined, async () => {}, resources), runner),
    close: lifecycle.close,
    clock,
    advance: (ms: number) => runBoundary(clock.adjust(ms)),
  };
}

const response: Pick<SDKControlInitializeResponse, "models"> = { models: [{
  value: "claude-sonnet-6", displayName: "Sonnet 6", description: "",
  supportsEffort: true, supportedEffortLevels: ["low", "high"],
}] };

describe("Claude model cache ownership", () => {
  it("settles interrupted discovery with fallback and excludes late cache results", async () => {
    const initialized = deferred<Pick<SDKControlInitializeResponse, "models">>();
    const initialize = vi.fn(() => initialized.promise);
    const close = vi.fn();
    let signal: AbortSignal | undefined;
    vi.mocked(query).mockReset().mockImplementation((input) => {
      signal = input.options?.abortController?.signal;
      return Object.assign({ initializationResult: initialize, close });
    });
    const owner = await fixture();
    const published: unknown[] = [];
    const settled = Promise.all([owner.list().then((models) => { published.push(models); return models; }), owner.list()]);
    await vi.waitFor(() => expect(owner.clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).toEqual([10_000]));
    await owner.close();
    const [first, concurrent] = await settled;
    expect(first).toEqual(CLAUDE_STATIC_MODELS);
    expect(concurrent).toBe(first);
    expect(signal?.aborted).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    expect(owner.clock.stateUnsafe().sleeps).toEqual([]);

    initialized.resolve(response);
    await owner.advance(300_000);
    expect(published).toEqual([CLAUDE_STATIC_MODELS]);
    expect(discoveredClaudeEfforts("/owned/claude", "claude-sonnet-6")).toBeUndefined();
    initialize.mockResolvedValue(response);
    const replacement = await fixture();
    expect((await replacement.list()).at(-1)?.id).toBe("claude-sonnet-6");
    expect(initialize).toHaveBeenCalledTimes(2);
    expect(discoveredClaudeEfforts("/owned/claude", "claude-sonnet-6")).toEqual(["low", "high"]);
  });

  it("starts the five-minute cache lifetime when discovery settles", async () => {
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const initialized = deferred<Pick<SDKControlInitializeResponse, "models">>();
    const initialize = vi.fn(() => initialized.promise);
    vi.mocked(query).mockReset().mockImplementation(() => Object.assign({ initializationResult: initialize, close: () => {} }));
    const owner = await fixture();
    const first = owner.list();
    await vi.waitFor(() => expect(initialize).toHaveBeenCalledTimes(1));
    now = 240_000;
    initialized.resolve(response);
    const models = await first;
    now = 539_999;
    expect(await owner.list()).toBe(models);
    expect(initialize).toHaveBeenCalledTimes(1);
    now = 540_000;
    expect((await owner.list()).at(-1)?.id).toBe("claude-sonnet-6");
    expect(initialize).toHaveBeenCalledTimes(2);
    expect(owner.clock.stateUnsafe().sleeps).toEqual([]);
  });
});
