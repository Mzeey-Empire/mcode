import { beforeEach, expect, it, vi } from "vitest";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Clock, Context, Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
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

it("lifecycle close aborts and joins a pending admission, then releases its scope and task", async () => {
  const session = { sessionId: "native-session", disconnect: vi.fn(async () => {}) };
  const created = Promise.withResolvers<typeof session>();
  sdk.create.mockReturnValueOnce(created.promise);
  const f = await fixture();
  try {
    const request: TurnRequest<"copilot"> = { sessionId: "session", threadId: "thread", turnId: "turn", turnExecutionId: "00000000-0000-4000-8000-000000000001", workspaceId: "workspace", message: "hello", cwd: ".", model: "model", permissionMode: "full", approvalReviewMode: "manual", interactionMode: "build", providerOptions: {} };
    const outcome = f.provider.sendTurn(request).then(() => undefined, (error: unknown) => error);
    await vi.waitFor(() => expect(sdk.create).toHaveBeenCalledTimes(1));
    const admissions: unknown = Reflect.get(f.provider, "admissions");
    if (!(admissions instanceof Map)) throw new Error("Expected the provider admission registry");
    const admission: unknown = admissions.get(request.sessionId);
    if (typeof admission !== "object" || admission === null || !("controller" in admission) || !(admission.controller instanceof AbortController)) throw new Error("Expected a pending admission controller");
    const controller = admission.controller;
    const tasks: unknown = Reflect.get(f.provider, "tasks");
    if (!(tasks instanceof Set)) throw new Error("Expected the provider task registry");
    expect(tasks.size).toBe(1);
    const closing = f.lifecycle.close();
    await vi.waitFor(() => expect(controller.signal.aborted).toBe(true));
    expect(await outcome).toMatchObject({ name: "AbortError" });
    created.resolve(session);
    await closing;
    expect(admissions).toEqual(new Map());
    expect(tasks).toEqual(new Set());
    expect(admission).toMatchObject({ scope: { state: { _tag: "Closed" } } });
    expect(session.disconnect).toHaveBeenCalledTimes(1);
    expect(sdk.stop).toHaveBeenCalledTimes(1);
    expect(f.sleeps()).toEqual([]);
  } finally {
    created.resolve(session);
    await f.dispose();
  }
});
