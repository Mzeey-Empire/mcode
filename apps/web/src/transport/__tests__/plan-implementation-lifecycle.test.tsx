import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { PlanImplement, PlanImplementReceipt, PlanVersion } from "@mcode/contracts/models/plan";
import { act, cleanup, render } from "@testing-library/react";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { PlanPanel } from "@/components/panels/plan/PlanPanel";
import { implementPlan, usePlanImplementStore } from "@/components/panels/plan/plan-implement";
import { planSaveScheduler } from "@/components/panels/plan/plan-draft-sessions";
import { useConnectionStore } from "@/stores/connectionStore";
import { useDiffStore } from "@/stores/diffStore";
import { usePlanStore } from "@/stores/planStore";
import { useThreadStore } from "@/stores/threadStore";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { PlanDraftSessions, makePlanDraftSessionsLayer } from "../planDraftSessionsLayer";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

const THREAD = "plan-implementation-lifecycle";
const ready: PlanVersion = {
  id: "00000000-0000-4000-8000-000000000002", threadId: THREAD, messageId: "message", version: 1,
  title: "Plan", contentMd: "Original", status: "ready", author: "agent", providerId: "codex",
  captureSource: "fence", baseVersionId: null, revision: 0, createdAt: "2026-10-09T00:00:00.000Z",
  updatedAt: "2026-10-09T00:00:00.000Z", acceptedAt: null, acceptedMessageId: null,
};

function receipt(request: PlanImplement): PlanImplementReceipt {
  return { requestId: request.requestId, versionId: request.versionId, targetThreadId: request.threadId,
    version: 1, messageId: "implementation-message", nativePlanFile: null, state: "admitted" };
}

const releases: Array<() => Promise<void>> = [];
afterEach(async () => {
  cleanup();
  await Promise.all(releases.splice(0).map((release) => release()));
  vi.restoreAllMocks();
  vi.mocked(mockTransport.implementPlan).mockReset();
  vi.mocked(mockTransport.savePlanVersion).mockReset();
});

function setup() {
  const planListeners = new Set<Parameters<typeof usePlanStore.subscribe>[0]>();
  const connectionListeners = new Set<Parameters<typeof useConnectionStore.subscribe>[0]>();
  const subscribePlan = usePlanStore.subscribe;
  const subscribeConnection = useConnectionStore.subscribe;
  vi.spyOn(usePlanStore, "subscribe").mockImplementation((listener) => {
    planListeners.add(listener);
    const unsubscribe = subscribePlan(listener);
    return () => { planListeners.delete(listener); unsubscribe(); };
  });
  vi.spyOn(useConnectionStore, "subscribe").mockImplementation((listener) => {
    connectionListeners.add(listener);
    const unsubscribe = subscribeConnection(listener);
    return () => { connectionListeners.delete(listener); unsubscribe(); };
  });
  const runtime: ManagedRuntime.ManagedRuntime<PlanDraftSessions | TestClock.TestClock, never> = ManagedRuntime.make(
    makePlanDraftSessionsLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }, Effect.sleep)
      .pipe(Layer.provideMerge(TestClock.layer())),
  );
  const runner: BoundaryRunner<PlanDraftSessions | TestClock.TestClock> = makeBoundaryRunner(runtime);
  const plans = runtime.runSync(PlanDraftSessions);
  const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
  releases.push(() => runtime.dispose());
  useConnectionStore.setState({ status: "connected" });
  usePlanImplementStore.setState({ busy: {}, notices: {}, panelsOnScreen: {} });
  usePlanStore.setState({ plansByThread: { [THREAD]: [ready] }, activeVersionByThread: {}, pendingImplementByThread: {} });
  return { advance: (ms: number) => runBoundary(clock.adjust(ms)), closeAdmission: plans.closeAdmission,
    shutdown: () => runtime.dispose(), planListeners, connectionListeners };
}

function dropConnection(): Promise<never> {
  useConnectionStore.setState({ status: "reconnecting" });
  return Promise.reject(new Error("WebSocket disconnected"));
}

describe("plan implementation scope", () => {
  it("replays at exactly 25ms, never before the closing socket's status task", async () => {
    const { advance } = setup();
    const send = vi.mocked(mockTransport.implementPlan);
    send.mockImplementationOnce(dropConnection).mockImplementation(async (request) => receipt(request));
    const pending = implementPlan(THREAD);
    await advance(0);
    useConnectionStore.setState({ status: "connected" });
    await advance(24);
    expect(send.mock.calls).toHaveLength(1);
    await advance(1);
    await pending;
    expect(send.mock.calls).toHaveLength(2);
    expect(send.mock.calls[1][0]).toBe(send.mock.calls[0][0]);
    expect(usePlanImplementStore.getState().busy).toEqual({});
  });

  it("subscribes once while reconnecting and replays once when connected", async () => {
    const { advance, connectionListeners } = setup();
    const send = vi.mocked(mockTransport.implementPlan);
    send.mockImplementationOnce(dropConnection).mockImplementation(async (request) => receipt(request));
    const pending = implementPlan(THREAD);
    await advance(0);
    await advance(25);
    expect(connectionListeners.size).toBe(1);
    useConnectionStore.setState({ status: "reconnecting" });
    expect(connectionListeners.size).toBe(1);
    expect(send.mock.calls).toHaveLength(1);
    useConnectionStore.setState({ status: "connected" });
    await advance(0);
    await pending;
    expect(connectionListeners.size).toBe(0);
    useConnectionStore.setState({ status: "connected" });
    await advance(100);
    expect(send.mock.calls).toHaveLength(2);
    expect(send.mock.calls[1][0]).toBe(send.mock.calls[0][0]);
  });

  it("releases RPC, connection and save waiters on shutdown and fences late responses", async () => {
    const { advance, closeAdmission, shutdown, planListeners, connectionListeners } = setup();
    const reconnectThread = "reconnecting-plan";
    const savingThread = "saving-plan";
    usePlanStore.setState({ plansByThread: {
      [THREAD]: [ready], [reconnectThread]: [{ ...ready, threadId: reconnectThread }],
      [savingThread]: [{ ...ready, threadId: savingThread }],
    } });
    let deliver = (_receipt: PlanImplementReceipt) => {};
    let sent: PlanImplement | undefined;
    vi.mocked(mockTransport.implementPlan).mockImplementation((request) => {
      if (request.threadId === reconnectThread) return dropConnection();
      sent = request;
      return new Promise((resolve) => { deliver = resolve; });
    });
    let saved = (_version: PlanVersion) => {};
    vi.mocked(mockTransport.savePlanVersion).mockImplementation(() => new Promise((resolve) => { saved = resolve; }));
    const scheduler = planSaveScheduler(savingThread);
    scheduler.edit("Unacknowledged edit", { ...ready, threadId: savingThread });
    scheduler.flush();
    const saveWaiter = scheduler.beginImplement(() => ({ target: ready, latest: ready }));
    const pending = implementPlan(THREAD).then(() => "settled", () => "released");
    const reconnecting = implementPlan(reconnectThread).then(() => "settled", () => "released");
    await advance(0);
    await advance(25);
    expect(planListeners.size).toBe(1);
    expect(connectionListeners.size).toBe(1);
    closeAdmission();
    await advance(0);
    await shutdown();
    expect(await pending).toBe("released");
    expect(await reconnecting).toBe("released");
    expect(await saveWaiter).toBeNull();
    expect(planListeners.size).toBe(0);
    expect(connectionListeners.size).toBe(0);
    const planState = usePlanStore.getState();
    const implementationState = usePlanImplementStore.getState();
    const threadState = useThreadStore.getState();
    const draftState = scheduler.getSnapshot();
    if (!sent) throw new Error("Implementation request was not sent");
    deliver(receipt(sent));
    saved({ ...ready, status: "draft", contentMd: "Late response" });
    useConnectionStore.setState({ status: "connected" });
    await advance(60_000);
    expect(usePlanStore.getState()).toBe(planState);
    expect(usePlanImplementStore.getState()).toBe(implementationState);
    expect(useThreadStore.getState()).toBe(threadState);
    expect(scheduler.getSnapshot()).toBe(draftState);
    expect(vi.mocked(mockTransport.implementPlan).mock.calls).toHaveLength(2);
  });

  it("keeps one plan subscription across a StrictMode panel remount", async () => {
    const { advance, shutdown, planListeners } = setup();
    usePlanStore.setState({ plansByThread: {} });
    useWorkspaceStore.setState({ activeWorkspaceId: "plan-lifecycle-workspace" });
    useDiffStore.getState().showRightPanel("plan-lifecycle-workspace", THREAD);
    const panel = render(<StrictMode><PlanPanel threadId={THREAD} /></StrictMode>);
    expect(usePlanImplementStore.getState().panelsOnScreen).toEqual({ [THREAD]: true });
    panel.unmount();
    expect(usePlanImplementStore.getState().panelsOnScreen).toEqual({});
    const remounted = render(<StrictMode><PlanPanel threadId={THREAD} /></StrictMode>);
    expect(usePlanImplementStore.getState().panelsOnScreen).toEqual({ [THREAD]: true });
    remounted.unmount();
    await act(() => advance(0));
    expect(planListeners.size).toBe(1);
    const mirrored = vi.spyOn(useThreadStore.getState(), "applyPersistedThreadSettings");
    usePlanStore.setState({ plansByThread: { [THREAD]: [{ ...ready, status: "accepted" }] },
      pendingImplementByThread: { [THREAD]: { targetThreadId: "target", version: 1 } } });
    usePlanStore.getState().setPendingImplement(THREAD, null);
    expect(mirrored.mock.calls).toEqual([[THREAD, { interactionMode: "build" }]]);
    await shutdown();
    expect(planListeners.size).toBe(0);
  });
});
