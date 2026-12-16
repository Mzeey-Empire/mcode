import { beforeEach, expect, it, vi } from "vitest";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Clock, Context, Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import type { PermissionRequest, PermissionRequestResult, SessionEvent } from "@github/copilot-sdk";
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
  readonly sessionId = "native-session";
  readonly handlers = new Set<(event: SessionEvent) => void>();
  private sequence = 0;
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

const request: TurnRequest<"copilot"> = { sessionId: "session", threadId: "thread", turnId: "turn", turnExecutionId: "00000000-0000-4000-8000-000000000001", workspaceId: "workspace", message: "hello", cwd: ".", model: "model", permissionMode: "default", approvalReviewMode: "manual", interactionMode: "build", providerOptions: {} };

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
    provider, events,
    sleeps: () => clock.stateUnsafe().sleeps.map(([deadline]) => deadline),
    dispose: async () => { try { await lifecycle.close(); } finally { await runBoundary(Scope.close(scope, Exit.void)); } },
  };
}

it("Stop during an unacknowledged dispatch cancels once and closes the turn's listener and deadline", async () => {
  const session = new NativeSession();
  const dispatch = Promise.withResolvers<string>();
  session.send.mockReturnValueOnce(dispatch.promise);
  sdk.create.mockResolvedValue(session);
  const f = await fixture();
  try {
    await f.provider.sendTurn(request);
    await vi.waitFor(() => expect(session.send).toHaveBeenCalledTimes(1));
    await f.provider.stopSession(request.sessionId);
    await vi.waitFor(() => expect(session.handlers.size).toBe(0));
    expect(f.events.filter((event) => event.type === "ended")).toEqual([expect.objectContaining({ outcome: "cancelled", turnExecutionId: request.turnExecutionId })]);
    expect(f.events.filter((event) => event.type === "error")).toEqual([]);
    // The session pool keeps its eviction tick; dispatch and abort grace belong to the closed turn.
    expect(f.sleeps()).toEqual([60_000]);
    const afterStop = [...f.events];
    dispatch.resolve("late dispatch acknowledgement");
    session.idle();
    await f.dispose();
    expect(f.events).toEqual(afterStop);
  } finally {
    dispatch.resolve("cleanup");
    await f.dispose();
  }
});

it("ignores permission callbacks and answers after their turn scope has closed", async () => {
  const session = new NativeSession();
  let permission!: (request: PermissionRequest) => PermissionRequestResult | Promise<PermissionRequestResult>;
  sdk.create.mockImplementationOnce((options: { onPermissionRequest: typeof permission }) => { permission = options.onPermissionRequest; return Promise.resolve(session); });
  const f = await fixture();
  try {
    await f.provider.sendTurn(request);
    await vi.waitFor(() => expect(session.send).toHaveBeenCalledTimes(1));
    const pending = permission({ kind: "shell", toolCallId: "tool", fullCommandText: "pwd" });
    const approval = f.provider.listPendingApprovals?.()[0];
    if (!approval) throw new Error("Expected a pending shell permission");
    await f.provider.stopSession(request.sessionId);
    await vi.waitFor(() => expect(session.handlers.size).toBe(0));
    expect(await pending).toEqual({ kind: "denied-interactively-by-user" });
    const afterStop = [...f.events];
    expect(await permission({ kind: "shell", toolCallId: "late", fullCommandText: "pwd" })).toEqual({ kind: "denied-interactively-by-user" });
    expect(await f.provider.resolveApproval?.(approval.requestId, { choiceId: "allow-once" })).toEqual({ status: "not_pending" });
    expect(f.provider.listPendingApprovals?.()).toEqual([]);
    await f.dispose();
    expect(f.events).toEqual(afterStop);
  } finally { await f.dispose(); }
});
