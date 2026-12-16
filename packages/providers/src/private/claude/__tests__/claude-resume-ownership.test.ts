import { runClaudeCommand } from "./helpers/native-completion.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Clock, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { CanUseTool, query } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeProvider } from "../claude-provider.js";
import { fixtureHost } from "./helpers/provider-fixture.js";
import { queryMethodStubs } from "./helpers/mock-sdk-query.js";

const { mockQuery, realpath, open } = vi.hoisted(() => ({ mockQuery: vi.fn(), realpath: vi.fn(), open: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: mockQuery }));
vi.mock("node:fs/promises", async (original) => ({ ...await original<typeof import("node:fs/promises")>(), realpath, open }));

function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((settle) => { resolve = settle; });
  return { promise, resolve };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function fixture() {
  const owner = Scope.makeUnsafe();
  const clock = await runBoundary(TestClock.make().pipe(Effect.provideService(Scope.Scope, owner)));
  const runner: BoundaryRunner<never> = {
    run: (effect) => runBoundary(effect.pipe(Effect.provideService(Clock.Clock, clock))),
    start: (effect) => startBoundary(effect.pipe(Effect.provideService(Clock.Clock, clock))),
  };
  const ready = deferred<void>();
  const closed = deferred<void>();
  let canUseTool: CanUseTool | undefined;
  mockQuery.mockImplementation(({ prompt, options }: Parameters<typeof query>[0]) => {
    if (typeof prompt === "string") throw new Error("Expected streaming prompt");
    canUseTool = options?.canUseTool;
    async function* messages() {
      for await (const _message of prompt) {
        yield { type: "system", subtype: "init" };
        ready.resolve();
        await closed.promise;
        return;
      }
    }
    return Object.assign(messages(), queryMethodStubs(), { getContextUsage: async () => ({}), close: () => closed.resolve() });
  });
  let shutdown = async (): Promise<void> => {};
  const lifecycle = { scope: owner, runner, own: (close: () => Promise<void>) => { shutdown = close; },
    close: async () => { await shutdown(); await runner.run(Scope.close(owner, Exit.void)); } };
  const provider = new ClaudeProvider(fixtureHost({ effect: { runner, claudeLifecycle: lifecycle } }),
    { cliPath: process.execPath, idleSessionTtlMs: 600_000 }, { skills: { list: async () => [] } });
  cleanups.push(async () => { await runClaudeCommand(provider.shutdown()); await lifecycle.close(); });
  await runClaudeCommand(provider.sendTurn({ turnId: "turn", turnExecutionId: "execution", sessionId: "mcode-thread", threadId: "thread",
    workspaceId: "workspace", cwd: process.cwd(), message: "hello", model: "claude-sonnet-4-6",
    permissionMode: "supervised", interactionMode: "build", providerOptions: {} }));
  await ready.promise;
  const runtime: { get: (id: string) => { queryResource?: { scope: Scope.Closeable } } | undefined } = Reflect.get(provider, "runtime");
  const session = runtime.get("mcode-thread");
  const scope = session?.queryResource?.scope;
  if (!scope || !session || !canUseTool) throw new Error("Missing live Claude session");
  const wait: (sessionId: string, resume: boolean) => { retry: Promise<boolean>; own: (session: object) => void } = Reflect.get(provider, "waitForClaudeResume");
  return { provider, session, canUseTool, lifecycle,
    wait: (sessionId = "mcode-thread") => wait.call(provider, sessionId, true),
    close: () => runner.run(Scope.close(scope, Exit.void)),
    advance: () => runner.run(clock.adjust(60_000)),
    sleeps: () => clock.stateUnsafe().sleeps.map(([deadline]) => deadline),
  };
}

function listeners(provider: ClaudeProvider, sessionId: string) {
  return ["_resumeFailed", "_streamDone", "_resumeOk"].map((event) => provider.listenerCount(`${event}:${sessionId}`));
}

describe("Claude resume ownership", () => {
  it.each(["_resumeFailed", "_streamDone", "_resumeOk", "close"])("settles on %s and removes every confirmation listener", async (event) => {
    const f = await fixture();
    const existingTimers = f.sleeps();
    const pending = f.wait();
    expect(listeners(f.provider, "mcode-thread")).toEqual([1, 1, 1]);
    expect(f.sleeps()).toEqual(existingTimers);
    if (event === "close") await f.close();
    else f.provider.emit(`${event}:mcode-thread`);
    expect(await pending.retry).toBe(event === "_resumeFailed");
    expect(listeners(f.provider, "mcode-thread")).toEqual([0, 0, 0]);
    await runClaudeCommand(f.provider.shutdown());
    await f.advance();
    expect(f.sleeps()).toEqual([]);
  });

  it.each(["before", "after"])("attaches a pre-acquisition wait %s session scope closure", async (timing) => {
    const f = await fixture();
    const existingTimers = f.sleeps();
    const pending = f.wait("acquiring");
    expect(f.sleeps()).toEqual(existingTimers);
    if (timing === "after") await f.close();
    pending.own(f.session);
    if (timing === "before") await f.close();
    expect(await pending.retry).toBe(false);
    expect(listeners(f.provider, "acquiring")).toEqual([0, 0, 0]);
    await runClaudeCommand(f.provider.shutdown());
    await f.advance();
    expect(f.sleeps()).toEqual([]);
  });

  it("settles a pre-acquisition wait when the lifecycle closes", async () => {
    const f = await fixture();
    const pending = f.wait("acquiring");
    await f.lifecycle.close();
    expect(await pending.retry).toBe(false);
    expect(listeners(f.provider, "acquiring")).toEqual([0, 0, 0]);
    expect(f.sleeps()).toEqual([]);
  });

  it("publishes no approval when file evidence completes after lifecycle closure", async () => {
    const f = await fixture();
    const reading = deferred<void>();
    const root = deferred<string>();
    const evidenceClosed = deferred<void>();
    realpath.mockImplementationOnce(() => { reading.resolve(); return root.promise; }).mockResolvedValue(process.cwd());
    open.mockResolvedValue({
      stat: async () => ({ isFile: () => true, size: 0 }),
      read: async () => ({ bytesRead: 0 }),
      close: async () => evidenceClosed.resolve(),
    });
    const requests: unknown[] = [];
    f.provider.on("approval_request", (request) => requests.push(request));
    const pending = f.canUseTool("Write", { file_path: "evidence.txt", content: "new" },
      { signal: new AbortController().signal, toolUseID: "evidence" });
    await reading.promise;
    await f.lifecycle.close();
    expect(await pending).toMatchObject({ behavior: "deny", message: "Session stopped by user" });
    root.resolve(process.cwd());
    await evidenceClosed.promise;
    await f.advance();
    expect(requests).toEqual([]);
    expect(f.provider.listPendingApprovals()).toEqual([]);
    expect(f.sleeps()).toEqual([]);
  });
});
