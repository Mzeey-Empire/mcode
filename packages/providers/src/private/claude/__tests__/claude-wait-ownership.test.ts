import { runClaudeCommand } from "./helpers/native-completion.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Clock, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { CanUseTool, query } from "@anthropic-ai/claude-agent-sdk";
import type { ApprovalRequestEnvelope } from "@mcode/contracts/models/approval";
import { ClaudeProvider } from "../claude-provider.js";
import { fixtureHost } from "./helpers/provider-fixture.js";
import { queryMethodStubs } from "./helpers/mock-sdk-query.js";
import type { ClaudeEventMapper } from "../claude-event-mapper.js";

const { mockQuery } = vi.hoisted(() => ({ mockQuery: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: mockQuery }));

function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((settle) => { resolve = settle; });
  return { promise, resolve };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function fixture(idle = false) {
  const owner = Scope.makeUnsafe();
  const clock = await runBoundary(TestClock.make().pipe(Effect.provideService(Scope.Scope, owner)));
  const runner: BoundaryRunner<never> = {
    run: (effect) => runBoundary(effect.pipe(Effect.provideService(Clock.Clock, clock))),
    start: (effect) => startBoundary(effect.pipe(Effect.provideService(Clock.Clock, clock))),
  };
  const context = deferred<unknown>();
  const ready = deferred<void>();
  const closed = deferred<void>();
  let canUseTool: CanUseTool | undefined;
  mockQuery.mockImplementation(({ prompt, options }: Parameters<typeof query>[0]) => {
    if (typeof prompt === "string") throw new Error("Expected streaming prompt");
    canUseTool = options?.canUseTool;
    async function* messages() {
      for await (const _message of prompt) {
        yield { type: "system", subtype: "init", slash_commands: ["goal"] };
        if (idle) yield { type: "result", subtype: "success", result: "done", usage: {} };
        ready.resolve();
        if (!idle) { await closed.promise; return; }
      }
    }
    return Object.assign(messages(), queryMethodStubs(), {
      getContextUsage: () => context.promise,
      close: () => { closed.resolve(); },
    });
  });
  const lifecycle = { scope: owner, runner, own: () => {}, close: () => runner.run(Scope.close(owner, Exit.void)) };
  const provider = new ClaudeProvider(fixtureHost({ effect: { runner, claudeLifecycle: lifecycle } }),
    { cliPath: process.execPath, idleSessionTtlMs: 600_000 }, { skills: { list: async () => [] } });
  cleanups.push(async () => { await runClaudeCommand(provider.shutdown()); await lifecycle.close(); });
  await runClaudeCommand(provider.sendTurn({ turnId: "turn", turnExecutionId: "execution", sessionId: "mcode-thread", threadId: "thread",
    workspaceId: "workspace", cwd: process.cwd(), message: "hello", model: "claude-sonnet-4-6",
    permissionMode: "supervised", interactionMode: "build", providerOptions: {} }));
  await ready.promise;
  const runtime: { get: (id: string) => { query: object; queryResource?: { scope: Scope.Closeable } } | undefined } = Reflect.get(provider, "runtime");
  const session = runtime.get("mcode-thread");
  const scope = session?.queryResource?.scope;
  if (!scope || !canUseTool) throw new Error("Missing live Claude session");
  const streams: WeakMap<object, { mapper: ClaudeEventMapper }> = Reflect.get(provider, "streamStates");
  const mapper = session && streams.get(session.query)?.mapper;
  if (!mapper) throw new Error("Missing Claude event mapper");
  return { provider, canUseTool, context, clock, mapper,
    close: () => runner.run(Scope.close(scope, Exit.void)),
    advance: (ms: number) => runner.run(clock.adjust(ms)),
    sleeps: () => clock.stateUnsafe().sleeps.map(([deadline]) => deadline),
  };
}

describe("Claude wait ownership", () => {
  it.each(["close", "answer"] as const)("settles approval on %s and removes the resolver and abort listener", async (action) => {
    const f = await fixture();
    const requested = deferred<ApprovalRequestEnvelope>();
    const decisions: unknown[] = [];
    f.provider.once("approval_request", requested.resolve);
    f.provider.on("approval_resolved", (decision) => decisions.push(decision));
    const abort = new AbortController();
    const remove = vi.spyOn(abort.signal, "removeEventListener");
    const pending = f.canUseTool("Bash", { command: "date" }, { signal: abort.signal, toolUseID: "tool" });
    const request = await requested.promise;
    if (action === "close") await f.close();
    else await runClaudeCommand(f.provider.resolveApproval(request.requestId, { choiceId: "allow" }));
    expect(await pending).toMatchObject(action === "close" ? { behavior: "deny", message: "Session stopped by user" } : { behavior: "allow" });
    expect(f.provider.listPendingApprovals()).toEqual([]);
    expect(await runClaudeCommand(f.provider.resolveApproval(request.requestId, { choiceId: "deny" }))).toEqual({ status: "not_pending" });
    expect(remove.mock.calls.map(([name]) => name)).toEqual(["abort"]);
    abort.abort();
    expect(decisions).toHaveLength(1);
  });

  it("expires a native goal at 20 seconds and removes its result listener on session close", async () => {
    const f = await fixture(true);
    const pending = runClaudeCommand(f.provider.runNativeGoalCommand("mcode-thread", "/goal"));
    let settled = false;
    void pending.then(() => { settled = true; });
    await f.advance(19_999);
    expect(settled).toBe(false);
    expect(f.provider.listenerCount("_nativeGoalCommandResult:mcode-thread")).toBe(1);
    await f.advance(1);
    expect(await pending).toBeNull();
    expect(f.provider.listenerCount("_nativeGoalCommandResult:mcode-thread")).toBe(0);
    const cancelled = runClaudeCommand(f.provider.runNativeGoalCommand("mcode-thread", "/goal"));
    expect(f.provider.listenerCount("_nativeGoalCommandResult:mcode-thread")).toBe(1);
    await f.close();
    expect(await cancelled).toBeNull();
    expect(f.provider.listenerCount("_nativeGoalCommandResult:mcode-thread")).toBe(0);
    expect(f.sleeps()).not.toContain(40_000);
    await f.advance(20_000);
    expect(f.provider.listenerCount("_nativeGoalCommandResult:mcode-thread")).toBe(0);
  });

  it("expires a pending stop at 10 seconds and cancels its timer at shutdown", async () => {
    const f = await fixture();
    const spawns: Map<string, unknown> = Reflect.get(f.provider, "pendingSpawnTurns");
    const stops: Set<string> = Reflect.get(f.provider, "pendingStops");
    spawns.set("pending", {});
    await runClaudeCommand(f.provider.stopSession("pending"));
    await f.advance(9_999);
    expect([...stops]).toEqual(["pending"]);
    await f.advance(1);
    expect([...stops]).toEqual([]);
    await runClaudeCommand(f.provider.stopSession("pending"));
    await runClaudeCommand(f.provider.shutdown());
    expect([...stops]).toEqual([]);
    await f.advance(10_000);
    expect([...stops]).toEqual([]);
    expect(f.sleeps()).toEqual([]);
  });

  it.each(["before", "after"] as const)("observes context only when it arrives %s session scope closure", async (timing) => {
    const f = await fixture();
    const observe = vi.spyOn(f.mapper, "observeContextUsage");
    if (timing === "after") await f.close();
    f.context.resolve({ rawMaxTokens: 200_000, totalTokens: 1_234 });
    await f.advance(1);
    expect(observe.mock.calls).toEqual(timing === "before" ? [[{ windowTokens: 200_000, usedTokens: 1_234 }]] : []);
  });
});
