import { beforeEach, expect, it, vi } from "vitest";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Clock, Context, Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import type { SessionEvent } from "@github/copilot-sdk";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { ProviderRuntimeEventSchema } from "@mcode/contracts/events/provider-runtime-event";
import { CopilotLifecycle, makeCopilotLifecycleLayer } from "../../../copilot-lifecycle.js";
import { type ProviderHostPorts } from "../../../index.js";
import { createTestCopilotProvider as createCopilotProvider } from "./test-provider.js";

const sdk = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn(), forceStop: vi.fn(), getState: vi.fn(), create: vi.fn(), models: vi.fn() }));
vi.mock("@github/copilot-sdk", () => ({
  approveAll: () => ({ kind: "approved" }),
  CopilotClient: class {
    start = sdk.start;
    stop = sdk.stop;
    forceStop = sdk.forceStop;
    getState = sdk.getState;
    createSession = sdk.create;
    listModels = sdk.models;
  },
}));

class NativeSession {
  constructor(readonly sessionId: string) {}
  private sequence = 0;
  readonly handlers = new Set<(event: SessionEvent) => void>();
  on = (handler: (event: SessionEvent) => void) => { this.handlers.add(handler); return () => { this.handlers.delete(handler); }; };
  setModel = vi.fn(async () => {});
  rpc = { mode: { set: async () => {} } };
  send = vi.fn(async () => "message");
  disconnect = vi.fn(async () => {});
  abort = vi.fn(async () => { this.idle(); });
  idle(): void {
    this.handlers.forEach((handler) => handler({ type: "session.idle", ephemeral: true, id: `idle-${++this.sequence}`, parentId: null, timestamp: "2026-12-09T00:00:00.000Z", data: {} }));
  }
}

const request: TurnRequest<"copilot"> = { sessionId: "session", threadId: "thread", turnId: "turn", turnExecutionId: "00000000-0000-4000-8000-000000000001", workspaceId: "workspace", message: "hello", cwd: ".", model: "model", permissionMode: "full", approvalReviewMode: "manual", interactionMode: "build", providerOptions: {} };

beforeEach(() => {
  vi.resetAllMocks();
  sdk.start.mockResolvedValue(undefined);
  sdk.stop.mockResolvedValue([]);
  sdk.forceStop.mockResolvedValue(undefined);
  sdk.getState.mockReturnValue("connected");
  sdk.models.mockResolvedValue([{ id: "model", name: "Model", capabilities: { supports: {} } }]);
});

async function fixture() {
  const scope = Scope.makeUnsafe();
  const clock = await runBoundary(TestClock.make().pipe(Effect.provideService(Scope.Scope, scope)));
  const runner: BoundaryRunner<never> = {
    run: (effect) => runBoundary(effect.pipe(Effect.provideService(Clock.Clock, clock))),
    start: (effect) => startBoundary(effect.pipe(Effect.provideService(Clock.Clock, clock))),
  };
  const services = await runBoundary(Layer.buildWithScope(makeCopilotLifecycleLayer(), scope));
  const lifecycle = Context.get(services, CopilotLifecycle);
  const events: ReturnType<ReturnType<typeof ProviderRuntimeEventSchema>["parse"]>["event"][] = [];
  const host: ProviderHostPorts = {
    effect: { runner, copilotLifecycle: { ...lifecycle, runner } },
    occupancy: { read: () => ({ held: false, lastActivityAt: null, lastUserTurnAt: null }), openSession: () => 1, closeSession: () => {}, nativeChanged: () => {} },
    runtime: { platform: "linux", architecture: "x64", nodeAbi: "127" },
    environment: { snapshot: () => ({}) },
    processes: { open: () => { throw new Error("unused"); }, run: async () => { throw new Error("unused"); }, attach: () => {}, terminateTree: async () => {} },
    browser: { stage: () => ({ leaseId: "lease", expiresAt: 1_000 }), releaseSession: () => 0, isConfigured: () => false, issue: () => null, refresh: (leaseId) => ({ ok: false, leaseId, reason: "not-found" }), release: (leaseId) => ({ leaseId, released: true }), revokeCredential: () => false },
    mcode: { attach: async () => null, close: async () => {} },
    grants: { consume: () => false },
    events: { submit: async (batch) => {
      for (const draft of batch.events) if (draft.payload.type === "item.recorded") events.push(ProviderRuntimeEventSchema().parse(draft.payload.item.payload.runtimeEvent).event);
      return { commit: { outcome: "committed", conversationRevision: events.length, rosterRevision: 0, acceptedThrough: events.length, durableThrough: events.length, eventCount: batch.events.length }, delivery: { ingress: "queued" } };
    } },
  };
  const provider = createCopilotProvider({ configuration: { cliPath: "copilot", idleSessionTtlMs: 600_000 }, host, copilot: { launch: { resolve: async () => ({ cliPath: "/copilot", env: {} }) } } });
  return {
    provider, events, lifecycle,
    advance: (ms: number) => runner.run(clock.adjust(ms)),
    sleeps: () => clock.stateUnsafe().sleeps.map(([deadline]) => deadline),
    dispose: async () => { try { await lifecycle.close(); } finally { await runBoundary(Scope.close(scope, Exit.void)); } },
  };
}

it("retains startup ownership through lifecycle close, stops the late client and removes every sleep", async () => {
  const started = Promise.withResolvers<void>();
  const startup = Promise.withResolvers<void>();
  sdk.start.mockImplementationOnce(() => { started.resolve(); return startup.promise; });
  const f = await fixture();
  try {
    const rejected = expect(f.provider.sendTurn(request)).rejects.toThrow();
    await started.promise;
    const closing = f.lifecycle.close();
    await vi.waitFor(() => expect(sdk.forceStop).toHaveBeenCalledTimes(1));
    startup.resolve();
    await closing;
    await rejected;
    expect(sdk.stop).toHaveBeenCalledTimes(1);
    expect(sdk.create).toHaveBeenCalledTimes(0);
    expect(f.sleeps()).toEqual([]);
    await f.advance(60_000);
    expect(sdk.getState).toHaveBeenCalledTimes(0);
  } finally { startup.resolve(); await f.dispose(); }
});

it("coalesces startup and force-stops it at thirty seconds, bounding cleanup at five seconds", async () => {
  const started = Promise.withResolvers<void>();
  sdk.start.mockImplementationOnce(() => { started.resolve(); return new Promise<void>(() => {}); });
  sdk.forceStop.mockImplementationOnce(() => new Promise<void>(() => {}));
  const f = await fixture();
  try {
    const first = expect(f.provider.listModels()).rejects.toThrow("Copilot failed startup cleanup timed out");
    const second = expect(f.provider.listModels()).rejects.toThrow("Copilot failed startup cleanup timed out");
    await started.promise;
    await f.advance(29_999);
    expect(sdk.start).toHaveBeenCalledTimes(1);
    expect(sdk.forceStop).toHaveBeenCalledTimes(0);
    await f.advance(1);
    expect(sdk.forceStop).toHaveBeenCalledTimes(1);
    await f.advance(5_000);
    await Promise.all([first, second]);
    await f.dispose();
    expect(f.sleeps()).toEqual([]);
  } finally { await f.dispose(); }
});

it("keeps the shared client and session after acknowledged abort, reusing them for the next turn", async () => {
  const session = new NativeSession("native");
  sdk.create.mockResolvedValue(session);
  const f = await fixture();
  try {
    await f.provider.sendTurn(request);
    await f.provider.stopSession(request.sessionId);
    await vi.waitFor(() => expect(f.events.filter((event) => event.type === "ended").map((event) => event.outcome)).toEqual(["cancelled"]));
    await f.provider.sendTurn({ ...request, turnId: "next", turnExecutionId: "00000000-0000-4000-8000-000000000002" });
    session.idle();
    await vi.waitFor(() => expect(f.events.filter((event) => event.type === "ended").map((event) => event.outcome)).toEqual(["cancelled", undefined]));
    expect(sdk.start).toHaveBeenCalledTimes(1);
    expect(sdk.create).toHaveBeenCalledTimes(1);
    expect(session.send).toHaveBeenCalledTimes(2);
    expect(session.disconnect).toHaveBeenCalledTimes(0);
    expect(sdk.forceStop).toHaveBeenCalledTimes(0);
    await f.dispose();
    expect(f.sleeps()).toEqual([]);
  } finally { await f.dispose(); }
});

it("force-stops at the abort bound, fails every pending turn, fences reuse and ignores late callbacks", async () => {
  const first = new NativeSession("first");
  const peer = new NativeSession("peer");
  const next = new NativeSession("next");
  sdk.create.mockResolvedValueOnce(first).mockResolvedValueOnce(peer)
    .mockImplementationOnce(() => new Promise<NativeSession>(() => {})).mockResolvedValueOnce(next);
  const abort = Promise.withResolvers<void>();
  const forced = Promise.withResolvers<void>();
  first.abort.mockImplementationOnce(() => abort.promise);
  sdk.forceStop.mockImplementationOnce(() => forced.promise);
  const f = await fixture();
  try {
    await f.provider.sendTurn(request);
    await f.provider.sendTurn({ ...request, sessionId: "peer", threadId: "peer", turnId: "peer", turnExecutionId: "00000000-0000-4000-8000-000000000002" });
    const admission = expect(f.provider.sendTurn({ ...request, sessionId: "acquiring", threadId: "acquiring", turnId: "acquiring", turnExecutionId: "00000000-0000-4000-8000-000000000004" })).rejects.toThrow("Copilot turn interruption timed out");
    await vi.waitFor(() => expect(sdk.create).toHaveBeenCalledTimes(3));
    const late = [...first.handlers, ...peer.handlers];
    const stopped = expect(f.provider.stopSession(request.sessionId)).rejects.toThrow("Copilot turn interruption timed out");
    await vi.waitFor(() => expect(first.abort).toHaveBeenCalledTimes(1));
    await f.advance(4_999);
    expect(sdk.forceStop).toHaveBeenCalledTimes(0);
    expect(f.events.filter((event) => event.type === "ended")).toEqual([]);
    await f.advance(1);
    expect(sdk.forceStop).toHaveBeenCalledTimes(1);
    await admission;
    await vi.waitFor(() => expect(f.events.filter((event) => event.type === "ended").map((event) => event.outcome)).toEqual(["errored", "errored"]));
    expect(f.events.filter((event) => event.type === "error").map((event) => event.error)).toEqual(["Copilot turn interruption timed out", "Copilot turn interruption timed out"]);
    const sending = f.provider.sendTurn({ ...request, sessionId: "next", threadId: "next", turnId: "next", turnExecutionId: "00000000-0000-4000-8000-000000000003" });
    await f.advance(0);
    expect(sdk.start).toHaveBeenCalledTimes(1);
    forced.resolve();
    await stopped;
    await sending;
    expect(sdk.start).toHaveBeenCalledTimes(2);
    expect(sdk.create).toHaveBeenCalledTimes(4);
    expect(first.disconnect).toHaveBeenCalledTimes(0);
    expect(peer.disconnect).toHaveBeenCalledTimes(0);
    const beforeLate = [...f.events];
    for (const handler of late) handler({ type: "assistant.message_delta", id: "late", parentId: null, timestamp: "2026-12-09T00:00:00.000Z", data: { messageId: "late", deltaContent: "must be ignored" } });
    await f.advance(0);
    expect(f.events).toEqual(beforeLate);
    // An old client's unfinished native acquisition must not retire the replacement at its own deadline.
    await f.advance(25_000);
    expect(sdk.forceStop).toHaveBeenCalledTimes(1);
    expect(f.events).toEqual(beforeLate);
    next.idle();
    await vi.waitFor(() => expect(f.events.filter((event) => event.type === "ended").map((event) => event.outcome)).toEqual(["errored", "errored", undefined]));
    await f.dispose();
    expect(f.sleeps()).toEqual([]);
    expect(sdk.forceStop).toHaveBeenCalledTimes(1);
  } finally { abort.resolve(); forced.resolve(); await f.dispose(); }
});
