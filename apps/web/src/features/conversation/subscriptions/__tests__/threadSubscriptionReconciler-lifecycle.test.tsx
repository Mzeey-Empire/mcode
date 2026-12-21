import { createAgentModelState } from "@mcode/contracts/compat/agent-model";
import type { CanonicalAgentProgressRecovery } from "@mcode/contracts/models/canonical-agent-progress";
import type { SetThreadSubscriptionsInput, SetThreadSubscriptionsResult } from "@mcode/contracts/ws/methods";
import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { act, cleanup, renderHook } from "@testing-library/react";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { createEmptyThreadRecord } from "@/stores/thread-record";
import { resetThreadStoreForTests } from "@/stores/thread-store-test-utils";
import { useThreadStore } from "@/stores/threadStore";
import type { McodeTransport } from "@/transport/types";
import { makeThreadSubscriptionsLayer, openThreadSubscriptionReconciler, ThreadSubscriptions, type ThreadSubscriptionInput } from "../threadSubscriptionReconciler";
import { useThreadSubscriptionReconciler } from "../useThreadSubscriptionReconciler";

vi.mock("@/transport", async () => ({
  ...(await vi.importActual("@/transport")), getTransport: () => mockTransport,
}));

const releases: Array<() => Promise<void>> = [];
const input: ThreadSubscriptionInput = {
  activeThreadId: null, desiredThreadIds: ["one"], connectionStatus: "connected",
  runningThreadIds: new Set(), canonicalRecoverySignature: "",
};

function response() {
  let resolve = (_value: SetThreadSubscriptionsResult) => {};
  let reject = (_error: Error) => {};
  const promise = new Promise<SetThreadSubscriptionsResult>((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise, resolve, reject };
}

function recovery(revision: number): CanonicalAgentProgressRecovery {
  return {
    phase: "recovery", threadId: "one", epoch: "live", acceptedThrough: 0, savedThrough: 0, retained: [], loss: "none",
    durable: { mode: "snapshot", threadId: "one", snapshot: {
      revision: { conversationRevision: revision, rosterRevision: 0 }, state: createAgentModelState(),
    } },
  };
}

function setup(legacy = false) {
  const atomic = vi.fn(async (_input: SetThreadSubscriptionsInput): Promise<SetThreadSubscriptionsResult> => ({ canonicalRecoveries: [] }));
  const subscribe = vi.fn(async () => {});
  const transport: McodeTransport = Object.assign(mockTransport, { setThreadSubscriptions: legacy ? undefined : atomic,
    subscribeThread: subscribe, unsubscribeThread: vi.fn(async () => {}) });
  const runtime: ManagedRuntime.ManagedRuntime<ThreadSubscriptions | TestClock.TestClock, never> = ManagedRuntime.make(
    makeThreadSubscriptionsLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }, Effect.sleep)
      .pipe(Layer.provideMerge(TestClock.layer())),
  );
  const runner: BoundaryRunner<ThreadSubscriptions | TestClock.TestClock> = makeBoundaryRunner(runtime);
  const subscriptions = runtime.runSync(ThreadSubscriptions);
  const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
  releases.push(() => runtime.dispose());
  return { atomic, subscribe, subscriptions, open: () => openThreadSubscriptionReconciler(() => transport),
    advance: (milliseconds: number) => runBoundary(clock.adjust(milliseconds)), shutdown: () => runtime.dispose() };
}

beforeEach(() => {
  resetThreadStoreForTests({ currentThreadId: null, records: new Map([["one", createEmptyThreadRecord()]]) });
});
afterEach(async () => { cleanup(); await Promise.all(releases.splice(0).map((release) => release())); });
const revision = () => useThreadStore.getState().records.get("one")?.canonicalAgent.revision.conversationRevision;
const progressEpoch = () => useThreadStore.getState().records.get("one")?.canonicalAgent.progress?.epoch;
const push = () => useThreadStore.getState().handleCanonicalProgress({
  phase: "saved", threadId: "one", epoch: "live", through: 0,
  revision: { conversationRevision: 1, rosterRevision: 0 },
  events: [{
    eventId: "seed", acceptedSequence: 1, durableRevision: 1,
    routing: { threadId: "one", executionId: "00000000-0000-4000-8000-000000000001" },
    sourceProviderId: "codex", sourceIdentities: [],
    serverTimestamps: { acceptedAt: "2026-10-02T18:00:00.000Z", persistedAt: "2026-10-02T18:00:00.000Z" },
    payload: { type: "thread.recorded", thread: {
      id: "one", workspaceId: "workspace", rootThreadId: "one", providerId: "codex",
      providerIdentities: [], activityState: "Active", conversationRevision: 1, rosterRevision: 0,
      createdAt: "2026-10-02T18:00:00.000Z", updatedAt: "2026-10-02T18:00:00.000Z",
    } },
  }],
});

describe("thread subscription owner scope", () => {
  it("ignores a response from an older connection epoch after the new epoch recovers", async () => {
    const { atomic, open, advance } = setup();
    const old = response();
    const fresh = response();
    atomic.mockImplementationOnce(() => old.promise).mockImplementationOnce(() => fresh.promise);
    const owner = open();
    owner.update(input);
    owner.update({ ...input, connectionStatus: "reconnecting" });
    owner.update(input);
    fresh.resolve({ canonicalRecoveries: [recovery(2)] });
    await advance(0);
    expect(revision()).toBe(2);
    old.resolve({ canonicalRecoveries: [recovery(9)] });
    await advance(5000);
    expect(revision()).toBe(2);
    expect(atomic).toHaveBeenCalledTimes(2);
  });

  it("rejects an obsolete snapshot when the desired set widens in flight", async () => {
    const { atomic, open, advance } = setup();
    const record = createEmptyThreadRecord();
    record.canonicalAgent.revision = { conversationRevision: 2, rosterRevision: 0 };
    resetThreadStoreForTests({ currentThreadId: null, records: new Map([["one", record]]) });
    const narrow = response();
    const wide = response();
    atomic.mockImplementationOnce(() => narrow.promise).mockImplementationOnce(() => wide.promise);
    const owner = open();
    owner.update(input);
    owner.update({ ...input, desiredThreadIds: ["one", "two"] });
    narrow.resolve({ canonicalRecoveries: [recovery(9)] });
    await advance(0);
    expect(revision()).toBe(2);
    expect(atomic.mock.calls.map(([request]) => request.threadIds)).toEqual([["one"], ["one", "two"]]);
    wide.resolve({ canonicalRecoveries: [recovery(3)] });
    await advance(0);
    expect(revision()).toBe(3);
  });

  it.each([false, true])("stops after five attempts at 100/200/400/800 ms (legacy: %s)", async (legacy) => {
    const { atomic, subscribe, open, advance } = setup(legacy);
    atomic.mockRejectedValue(new Error("offline"));
    subscribe.mockRejectedValue(new Error("offline"));
    const calls = () => legacy ? subscribe.mock.calls.length : atomic.mock.calls.length;
    open().update(input);
    await advance(0);
    expect(calls()).toBe(1);
    for (const [index, delay] of [100, 200, 400, 800].entries()) {
      await advance(delay - 1);
      expect(calls()).toBe(index + 1);
      await advance(1);
      expect(calls()).toBe(index + 2);
    }
    await advance(100_000);
    expect(calls()).toBe(5);
  });

  it.each(["unmount", "shutdown"])("releases an in-flight recovery buffer on %s and never retries", async (ending) => {
    const { atomic, open, advance, shutdown } = setup();
    const pending = response();
    atomic.mockImplementationOnce(() => pending.promise);
    const owner = open();
    owner.update(input);
    push();
    expect(progressEpoch()).toBeUndefined();
    if (ending === "unmount") owner.close();
    else await shutdown();
    await advance(0);
    expect(progressEpoch()).toBe("live");
    pending.reject(new Error("late failure"));
    await advance(100_000);
    expect(atomic.mock.calls.map(([request]) => request.threadIds)).toEqual([["one"], []]);
  });

  it.each(["unmount", "shutdown"])("cancels an already scheduled retry on %s", async (ending) => {
    const { atomic, open, advance, shutdown } = setup();
    atomic.mockRejectedValue(new Error("offline"));
    const owner = open();
    owner.update(input);
    await advance(99);
    if (ending === "unmount") owner.close();
    else await shutdown();
    await advance(100_000);
    expect(atomic.mock.calls.map(([request]) => request.threadIds)).toEqual([["one"], []]);
  });

  it("leaves one live owner after a StrictMode rehearsal and isolates the old release", async () => {
    const { atomic, advance } = setup();
    const old = response();
    const fresh = response();
    atomic.mockImplementationOnce(() => old.promise)
      .mockResolvedValueOnce({ canonicalRecoveries: [] })
      .mockImplementationOnce(() => fresh.promise);
    const { unmount } = renderHook(() => useThreadSubscriptionReconciler(input), { wrapper: StrictMode });
    expect(atomic.mock.calls.map(([request]) => request.threadIds)).toEqual([["one"], [], ["one"]]);
    push();
    await act(async () => {
      old.resolve({ canonicalRecoveries: [recovery(9)] });
      await advance(0);
    });
    expect(progressEpoch()).toBeUndefined();
    expect(revision()).toBe(0);
    await act(async () => {
      fresh.resolve({ canonicalRecoveries: [recovery(2)] });
      await advance(0);
    });
    expect(revision()).toBe(2);
    expect(progressEpoch()).toBe("live");
    unmount();
    await advance(100_000);
    expect(atomic.mock.calls.map(([request]) => request.threadIds)).toEqual([["one"], [], ["one"], []]);
  });
});
