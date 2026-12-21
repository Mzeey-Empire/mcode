import { beforeEach, expect, it, vi } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { Context, Exit, Layer, Scope } from "effect";
import type { SessionEvent } from "@github/copilot-sdk";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { ProviderRuntimeEventSchema } from "@mcode/contracts/events/provider-runtime-event";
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

class FakeSession {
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
  delta(content: string): void {
    this.handlers.forEach((handler) => handler({ type: "assistant.message_delta", id: `delta-${++this.sequence}`, parentId: null, timestamp: "2026-12-09T00:00:00.000Z", data: { messageId: "message", deltaContent: content } }));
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

it("drains an accepted receipt during lifecycle close, ends the turn once and fences late output", async () => {
  const scope = Scope.makeUnsafe();
  const services = await runBoundary(Layer.buildWithScope(makeCopilotLifecycleLayer(), scope));
  const lifecycle = Context.get(services, CopilotLifecycle);
  const session = new FakeSession();
  sdk.create.mockResolvedValue(session);
  const sink = new DeterministicCanonicalSink();
  const accepted = Promise.withResolvers<void>();
  const receipt = Promise.withResolvers<void>();
  let hold = false;
  const host: ProviderHostPorts = {
    effect: { runner: { run: runBoundary, start: startBoundary }, copilotLifecycle: lifecycle },
    occupancy: { read: () => ({ held: false, lastActivityAt: null, lastUserTurnAt: null }), openSession: () => 1, closeSession: () => {}, nativeChanged: () => {} },
    runtime: { platform: "linux", architecture: "x64", nodeAbi: "127" },
    environment: { snapshot: () => ({}) },
    processes: { open: () => { throw new Error("unused"); }, run: async () => { throw new Error("unused"); }, attach: () => {}, terminateTree: async () => {} },
    browser: { stage: () => ({ leaseId: "lease", expiresAt: 1_000 }), releaseSession: () => 0, isConfigured: () => false, issue: () => null, refresh: (leaseId) => ({ ok: false, leaseId, reason: "not-found" }), release: (leaseId) => ({ leaseId, released: true }), revokeCredential: () => false },
    mcode: { attach: async () => null, close: async () => {} },
    grants: { consume: () => false },
    events: { submit: async (batch) => {
      const result = await sink.submit(batch);
      if (hold) { accepted.resolve(); await receipt.promise; }
      return result;
    } },
  };
  const provider = createCopilotProvider({ configuration: { cliPath: "copilot", idleSessionTtlMs: 600_000 }, host, copilot: { launch: { resolve: async () => ({ cliPath: "/copilot", env: {} }) } } });
  try {
    await provider.sendTurn(request);
    await vi.waitFor(() => expect(session.send).toHaveBeenCalledTimes(1));
    hold = true;
    session.delta("accepted before shutdown");
    await accepted.promise;
    let closed = false;
    const closing = lifecycle.close().then(() => { closed = true; });
    await vi.waitFor(() => expect(session.disconnect).toHaveBeenCalledTimes(1));
    expect(closed).toBe(false);
    expect(sdk.stop).toHaveBeenCalledTimes(0);
    receipt.resolve();
    await closing;
    const events = () => sink.snapshot().events.flatMap(({ payload }) => payload.type === "item.recorded" ? [ProviderRuntimeEventSchema().parse(payload.item.payload.runtimeEvent).event] : []);
    expect(events().filter((event) => event.type === "textDelta").map((event) => event.delta)).toEqual(["accepted before shutdown"]);
    expect(events().filter((event) => event.type === "ended")).toEqual([expect.objectContaining({ outcome: "cancelled" })]);
    expect(session.handlers.size).toBe(0);
    expect(sdk.stop).toHaveBeenCalledTimes(1);
    const afterClose = sink.snapshot();
    session.delta("late output");
    session.idle();
    await lifecycle.close();
    expect(sink.snapshot()).toEqual(afterClose);
  } finally {
    receipt.resolve();
    try { await lifecycle.close(); }
    finally { await runBoundary(Scope.close(scope, Exit.void)); }
  }
});
