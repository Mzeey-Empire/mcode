import { beforeEach, expect, it, vi } from "vitest";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Clock, Context, Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import type { SessionEvent } from "@github/copilot-sdk";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { CopilotLifecycle, makeCopilotLifecycleLayer } from "../../../copilot-lifecycle.js";
import { type ProviderHostPorts } from "../../../index.js";
import { createTestCopilotProvider as createCopilotProvider } from "./test-provider.js";
import { DeterministicCanonicalSink } from "../../../conformance/deterministic-sink.js";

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
  readonly sessionId = "native-session";
  readonly handlers = new Set<(event: SessionEvent) => void>();
  on = (handler: (event: SessionEvent) => void) => { this.handlers.add(handler); return () => { this.handlers.delete(handler); }; };
  setModel = vi.fn(async () => {});
  rpc = { mode: { set: vi.fn(async () => {}) } };
  send = vi.fn(async () => "message");
  sendAndWait = vi.fn(async () => ({ data: { content: "utility result" } }));
  disconnect = vi.fn(async () => {});
  abort = vi.fn(async () => {});
  idle(): void {
    this.handlers.forEach((handler) => handler({ type: "session.idle", ephemeral: true, id: "idle", parentId: null, timestamp: "2026-12-09T00:00:00.000Z", data: {} }));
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
  const clock = await runBoundary(TestClock.make().pipe(Scope.provide(scope)));
  const runner: BoundaryRunner<never> = {
    run: (effect) => runBoundary(effect.pipe(Effect.provideService(Clock.Clock, clock))),
    start: (effect) => startBoundary(effect.pipe(Effect.provideService(Clock.Clock, clock))),
  };
  const services = await runBoundary(Layer.buildWithScope(makeCopilotLifecycleLayer(), scope));
  const lifecycle = Context.get(services, CopilotLifecycle);
  const host: ProviderHostPorts = {
    effect: { runner, copilotLifecycle: { ...lifecycle, runner } },
    occupancy: { read: () => ({ held: false, lastActivityAt: null, lastUserTurnAt: null }), openSession: () => 1, closeSession: () => {}, nativeChanged: () => {} },
    runtime: { platform: "linux", architecture: "x64", nodeAbi: "127" },
    environment: { snapshot: () => ({}) },
    processes: { open: () => { throw new Error("unused"); }, run: async () => { throw new Error("unused"); }, attach: () => {}, terminateTree: async () => {} },
    browser: { stage: () => ({ leaseId: "lease", expiresAt: 1_000 }), releaseSession: () => 0, isConfigured: () => false, issue: () => null, refresh: (leaseId) => ({ ok: false, leaseId, reason: "not-found" }), release: (leaseId) => ({ leaseId, released: true }), revokeCredential: () => false },
    mcode: { attach: async () => null, close: async () => {} },
    grants: { consume: () => false },
    events: new DeterministicCanonicalSink({ maxEvents: 100, maxDiagnostics: 10 }),
  };
  const provider = createCopilotProvider({ configuration: { cliPath: "copilot", idleSessionTtlMs: 600_000 }, host, copilot: { launch: { resolve: async () => ({ cliPath: "/copilot", env: {} }) } } });
  return {
    provider, lifecycle,
    sleeps: () => clock.stateUnsafe().sleeps.map(([deadline]) => deadline),
    dispose: async () => { try { await lifecycle.close(); } finally { await runBoundary(Scope.close(scope, Exit.void)); } },
  };
}

it("Stop during a busy utility call rejects with cancellation and releases its deadline and admission", async () => {
  const session = new NativeSession();
  const response = Promise.withResolvers<{ data: { content: string } }>();
  session.sendAndWait.mockReturnValueOnce(response.promise);
  sdk.create.mockResolvedValue(session);
  const f = await fixture();
  try {
    const outcome = f.provider.complete!("utility", "model", ".").then(() => undefined, (error: unknown) => error);
    await vi.waitFor(() => expect(session.sendAndWait).toHaveBeenCalledTimes(1));
    expect(f.sleeps()).toEqual([60_000, 120_000]);
    const admissions: unknown = Reflect.get(f.provider, "admissions");
    if (!(admissions instanceof Map)) throw new Error("Expected the admission registry");
    const sessionIds: unknown[] = [...admissions.keys()];
    if (sessionIds.length !== 1 || typeof sessionIds[0] !== "string") throw new Error("Expected one utility admission");
    await f.provider.stopSession(sessionIds[0]);
    expect(await outcome).toMatchObject({ name: "AbortError" });
    expect(session.abort).toHaveBeenCalledTimes(1);
    expect(session.disconnect).toHaveBeenCalledTimes(1);
    expect(admissions).toEqual(new Map());
    expect(f.sleeps()).toEqual([60_000]);
    response.resolve({ data: { content: "late utility result" } });
    await f.dispose();
    expect(f.sleeps()).toEqual([]);
    expect(session.disconnect).toHaveBeenCalledTimes(1);
  } finally {
    response.resolve({ data: { content: "cleanup" } });
    await f.dispose();
  }
});

it.each(["model", "mode"] as const)("lifecycle close joins an admitted %s control and leaves no deadline or registered task", async (control) => {
  const session = new NativeSession();
  sdk.create.mockResolvedValue(session);
  const f = await fixture();
  const acknowledgement = Promise.withResolvers<void>();
  try {
    await f.provider.sendTurn(request);
    await vi.waitFor(() => expect(session.send).toHaveBeenCalledTimes(1));
    session.idle();
    await vi.waitFor(() => expect(session.handlers.size).toBe(0));
    if (control === "model") session.setModel.mockReturnValueOnce(acknowledgement.promise);
    else session.rpc.mode.set.mockReturnValueOnce(acknowledgement.promise);
    const update = f.provider.sendTurn({ ...request, model: "other-model", turnId: "turn-2", turnExecutionId: "00000000-0000-4000-8000-000000000002" }).then(() => undefined, (error: unknown) => error);
    await vi.waitFor(() => expect(control === "model" ? session.setModel : session.rpc.mode.set).toHaveBeenCalledTimes(control === "model" ? 1 : 2));
    expect(f.sleeps()).toEqual([30_000, 60_000]);
    const closing = f.lifecycle.close();
    expect(await update).toMatchObject({ name: "AbortError" });
    expect(session.disconnect).toHaveBeenCalledTimes(0);
    acknowledgement.resolve();
    await closing;
    expect(session.disconnect).toHaveBeenCalledTimes(1);
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(Reflect.get(f.provider, "tasks")).toEqual(new Set());
    expect(f.sleeps()).toEqual([]);
    expect(sdk.stop).toHaveBeenCalledTimes(1);
  } finally {
    acknowledgement.resolve();
    await f.dispose();
  }
});
