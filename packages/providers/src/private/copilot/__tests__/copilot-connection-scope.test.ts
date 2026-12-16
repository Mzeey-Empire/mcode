import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  sdk.start.mockResolvedValue(undefined);
  sdk.stop.mockResolvedValue([]);
  sdk.forceStop.mockResolvedValue(undefined);
  sdk.getState.mockReturnValue("connected");
  sdk.models.mockResolvedValue([{ id: "model", name: "Model", capabilities: { supports: {} } }]);
});
afterEach(() => { vi.useRealTimers(); });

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
    advance: (ms: number) => runner.run(clock.adjust(ms)),
    dispose: async () => { try { await lifecycle.close(); } finally { await runBoundary(Scope.close(scope, Exit.void)); } },
  };
}

it.each(["lifecycle", "shutdown", "loss"] as const)("releases the connection poll on %s and never polls again", async (ending) => {
  const f = await fixture();
  try {
    await f.provider.listModels();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(sdk.getState).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(sdk.getState).toHaveBeenCalledTimes(1);
    if (ending === "loss") {
      sdk.getState.mockReturnValue("disconnected");
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(sdk.forceStop).toHaveBeenCalledTimes(1));
    } else if (ending === "shutdown") await f.provider.shutdown();
    else await f.lifecycle.close();
    expect(vi.getTimerCount()).toBe(0);
    const calls = sdk.getState.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sdk.getState).toHaveBeenCalledTimes(calls);
  } finally { await f.dispose(); }
});

it("releases the poll when a native resource deadline retires the transport", async () => {
  const started = Promise.withResolvers<void>();
  sdk.create.mockImplementationOnce(() => { started.resolve(); return new Promise(() => {}); });
  const f = await fixture();
  try {
    const request: TurnRequest<"copilot"> = { sessionId: "session", threadId: "thread", turnId: "turn", turnExecutionId: "00000000-0000-4000-8000-000000000001", workspaceId: "workspace", message: "hello", cwd: ".", model: "model", permissionMode: "full", approvalReviewMode: "manual", interactionMode: "build", providerOptions: {} };
    const rejected = expect(f.provider.sendTurn(request)).rejects.toThrow("Copilot session startup timed out");
    await started.promise;
    expect(vi.getTimerCount()).toBe(1);
    await f.advance(30_000);
    await rejected;
    expect(sdk.forceStop).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sdk.getState).toHaveBeenCalledTimes(0);
  } finally { await f.dispose(); }
});
