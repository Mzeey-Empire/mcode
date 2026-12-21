import { getDefaultSettings } from "@mcode/contracts/models/settings";
import type { ProviderRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Cause, Clock, Effect, Exit, Fiber, ManagedRuntime, Scope } from "effect";
import { TestClock } from "effect/testing";
import { expect, it, vi } from "vitest";
import { makeOpenCodeLifecycleLayer, OpenCodeLifecycle } from "../../../opencode-lifecycle.js";
import { mockShutdownHost } from "../../__tests__/helpers/mock-shutdown-host.js";
import type { OpenCodeHttpClient } from "../opencode-http-client.js";
import { createTestOpenCodeProvider } from "./test-provider.js";
import { OpenCodeServerPool } from "../opencode-server-pool.js";

const IDLE = { type: "session.idle", properties: { sessionID: "ses_1" } };
const ASK = { type: "permission.v2.asked", properties: { id: "per_1", sessionID: "ses_1", action: "bash", resources: ["echo hi"] } };
const request: TurnRequest<"opencode"> = {
  turnId: "turn-1", turnExecutionId: "77777777-7777-4777-8777-777777777777",
  sessionId: "mcode-thread-1", workspaceId: "ws-1", threadId: "thread-1", message: "hello", cwd: "/w/a",
  model: "anthropic/claude-sonnet-4-6", permissionMode: "supervised", interactionMode: "build", providerOptions: {},
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => { resolve = release; });
  return { promise, resolve };
}

async function fixture(replyPermission: OpenCodeHttpClient["replyPermission"] = async () => {}) {
  const clockScope = Scope.makeUnsafe();
  const clock = await runBoundary(TestClock.make().pipe(Scope.provide(clockScope)));
  const runtime = ManagedRuntime.make(makeOpenCodeLifecycleLayer());
  const lifecycle = await makeBoundaryRunner(runtime).run(OpenCodeLifecycle);
  const runner: BoundaryRunner<never> = {
    run: (effect) => lifecycle.runner.run(effect.pipe(Effect.provideService(Clock.Clock, clock))),
    start: (effect) => lifecycle.runner.start(effect.pipe(Effect.provideService(Clock.Clock, clock))),
  };
  const events: ProviderRuntimeEvent["event"][] = [];
  const host = mockShutdownHost(({ event }) => events.push(event));
  host.effect = { ...host.effect, opencodeLifecycle: { ...lifecycle, runner } };
  const settings = getDefaultSettings();
  settings.provider.opencode.serveUrl = "http://attached:4096";
  const opened = deferred();
  let envelope: (event: unknown) => void = () => { throw new Error("Stream is not open"); };
  let released = 0;
  const http: OpenCodeHttpClient = {
    createSession: vi.fn(async () => ({ id: "ses_1" })),
    promptAsync: vi.fn(async () => {}), abortSession: vi.fn(async () => {}), listModels: vi.fn(async () => []),
    listSessionMessages: vi.fn(async () => []), replyPermission,
    replyQuestion: vi.fn(async () => {}), rejectQuestion: vi.fn(async () => {}),
    getSessionStatus: vi.fn(async () => ({ ses_1: { type: "idle" } })),
    subscribeEvents: vi.fn(async (_endpoint, signal, onEnvelope) => {
      envelope = onEnvelope;
      opened.resolve();
      if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      released += 1;
    }),
  };
  const terminateTree = vi.fn(async () => {});
  const pool = new OpenCodeServerPool({
    spawn: () => { throw new Error("Attached servers must not spawn"); },
    waitForHealth: async () => {}, terminateTree, findFreePort: async () => 4096, now: () => 0, env: () => ({}),
  });
  const acquire = vi.spyOn(pool, "acquire");
  const provider = createTestOpenCodeProvider(host, { settings: { get: () => settings }, processScope: { create: () => null } });
  provider.configureTestSeams({ pool, http });
  let turning: Promise<void> | undefined;
  return {
    provider, http, events, lifecycle, terminateTree, acquire,
    emit: (event: unknown) => envelope(event),
    released: () => released,
    sleeps: () => clock.stateUnsafe().sleeps.map(([deadline]) => deadline),
    advance: (ms: number) => runner.run(clock.adjust(ms)),
    start: async (permissionMode: "full" | "supervised" = "supervised") => {
      turning = provider.sendTurn({ ...request, permissionMode });
      await opened.promise;
    },
    finish: () => turning,
    dispose: async () => {
      await provider.shutdown();
      await turning;
      await runtime.dispose();
      await runBoundary(Scope.close(clockScope, Exit.void));
    },
  };
}

it("Stop releases idle sleep and SSE, settles once, and drops callbacks from the closed turn", async () => {
  const f = await fixture();
  try {
    await f.start();
    f.emit(IDLE);
    await vi.waitFor(() => expect(f.sleeps()).toHaveLength(1));
    await f.provider.stopSession(request.sessionId);
    await f.finish();
    expect(f.sleeps()).toEqual([]);
    expect(f.released()).toBe(1);
    expect(f.events.filter((event) => event.type === "ended").map((event) => event.outcome)).toEqual(["cancelled"]);
    const before = [...f.events];
    f.emit(ASK);
    f.emit({ type: "session.diff", properties: { sessionID: "ses_1", diff: [] } });
    await f.advance(60_000);
    expect(f.events).toEqual(before);
    expect(f.provider.listPendingApprovals()).toEqual([]);
    expect(f.http.getSessionStatus).toHaveBeenCalledTimes(0);
  } finally { await f.dispose(); }
});

it("interrupting controller acquisition releases the turn before the command finishes", async () => {
  const f = await fixture();
  const NativeAbortController = globalThis.AbortController;
  let acquired: AbortController | undefined;
  try {
    await f.start();
    await f.provider.stopSession(request.sessionId);
    await f.finish();
    const before = [...f.events];
    const exit = await runBoundary(Effect.scoped(Effect.withFiber((fiber) => {
      vi.stubGlobal("AbortController", class extends NativeAbortController {
        constructor() {
          super();
          acquired = this;
          fiber.interruptUnsafe();
        }
      });
      return f.provider.native.sendTurn({
        ...request, turnId: "turn-2", turnExecutionId: "88888888-8888-4888-8888-888888888888",
      });
    }).pipe(Effect.forkChild, Effect.flatMap(Fiber.await))));
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(acquired?.signal.aborted).toBe(true);
    expect(f.events).toEqual(before);
    expect(f.http.promptAsync).toHaveBeenCalledTimes(1);
    expect(f.released()).toBe(1);
  } finally {
    vi.unstubAllGlobals();
    await f.dispose();
  }
});

it.each(["success", "failure"])("drops a permission reply's late %s after Stop", async (outcome) => {
  const replied = deferred();
  const started = deferred();
  const f = await fixture(async () => {
    started.resolve();
    await replied.promise;
    if (outcome === "failure") throw new Error("Late network failure");
  });
  try {
    await f.start();
    f.emit(ASK);
    const replying = f.provider.resolveApproval("per_1", { choiceId: "once" });
    await started.promise;
    await f.provider.stopSession(request.sessionId);
    await f.finish();
    const before = [...f.events];
    replied.resolve();
    expect(await replying).toEqual({ status: "failed", message: "The answer did not reach OpenCode" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.events).toEqual(before);
    expect(f.provider.listPendingApprovals()).toEqual([]);
  } finally { replied.resolve(); await f.dispose(); }
});

it("does not reopen an automatic permission card when its reply fails after Stop", async () => {
  const replied = deferred();
  const started = deferred();
  const f = await fixture(async () => { started.resolve(); await replied.promise; throw new Error("Late network failure"); });
  const cards: unknown[] = [];
  f.provider.on("approval_request", (card) => cards.push(card));
  try {
    await f.start("full");
    f.emit(ASK);
    await started.promise;
    await f.provider.stopSession(request.sessionId);
    await f.finish();
    const before = [...f.events];
    replied.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(cards).toEqual([]);
    expect(f.events).toEqual(before);
  } finally { replied.resolve(); await f.dispose(); }
});

it("lifecycle close fences attached turns, delivers the admitted terminal, and never acquires or terminates the server", async () => {
  const f = await fixture();
  try {
    await f.start();
    f.emit(IDLE);
    await vi.waitFor(() => expect(f.sleeps()).toHaveLength(1));
    const closing = f.lifecycle.close();
    await expect(f.provider.sendTurn({ ...request, sessionId: "new-session" })).rejects.toThrow();
    await closing;
    await f.finish();
    expect(f.events.map((event) => event.type)).toEqual(["turnStarted", "system", "ended"]);
    expect(f.events.filter((event) => event.type === "ended").map((event) => event.outcome)).toEqual(["cancelled"]);
    expect(f.acquire).toHaveBeenCalledTimes(0);
    expect(f.terminateTree).toHaveBeenCalledTimes(0);
    expect(f.sleeps()).toEqual([]);
  } finally { await f.dispose(); }
});

it("completes after three quiet polls at the existing two-second interval under the Effect clock", async () => {
  const f = await fixture();
  try {
    await f.start();
    f.emit(IDLE);
    await vi.waitFor(() => expect(f.sleeps()).toHaveLength(1));
    for (const count of [1, 2]) {
      await f.advance(2_000);
      expect(f.http.getSessionStatus).toHaveBeenCalledTimes(count);
      expect(f.events.filter((event) => event.type === "ended")).toEqual([]);
    }
    await f.advance(2_000);
    await f.finish();
    expect(f.http.getSessionStatus).toHaveBeenCalledTimes(3);
    expect(f.events.filter((event) => event.type === "ended").map((event) => event.outcome)).toEqual(["completed"]);
    expect(f.sleeps()).toEqual([]);
    expect(f.released()).toBe(1);
  } finally { await f.dispose(); }
});
