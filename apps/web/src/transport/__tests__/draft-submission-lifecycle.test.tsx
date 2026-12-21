import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { act, cleanup, renderHook } from "@testing-library/react";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockTransport } from "@/__tests__/mocks/transport";
import { saveDraftDiffComment } from "@/features/conversation/composer/draft/draft-diff-comments";
import { readSendableDraftContent, visibleDiffComments } from "@/features/conversation/composer/draft/draft-submission";
import { beginDraftSubmission } from "@/features/conversation/composer/draft/draft-submission-lifecycle";
import { queueHoldingDraftElements, whenAdmissionChecksSettle } from "@/features/conversation/composer/queue/queued-draft-holds";
import { useComposerSurfaceState } from "@/features/conversation/composer/useComposerSurfaceState";
import { useComposerDraftStore } from "@/stores/composerDraftStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { useQueueStore } from "@/stores/queueStore";
import { DraftSubmissions, makeDraftSubmissionsLayer } from "../draftSubmissionsLayer";

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

const THREAD = "draft-submission-lifecycle";
const DIRECT = "direct-message";
const target = { filePath: "src/state.ts", side: "right", line: 11, lineContent: "const state = next;" } as const;
const releases: Array<() => Promise<void>> = [];

afterEach(async () => {
  cleanup();
  await Promise.all(releases.splice(0).map((release) => release()));
  vi.restoreAllMocks();
  vi.mocked(mockTransport.confirmMessage).mockReset();
});

function setup() {
  const listeners = new Set<Parameters<typeof useQueueStore.subscribe>[0]>();
  const subscribe = useQueueStore.subscribe;
  vi.spyOn(useQueueStore, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    const unsubscribe = subscribe(listener);
    return () => { listeners.delete(listener); unsubscribe(); };
  });
  const runtime: ManagedRuntime.ManagedRuntime<DraftSubmissions | TestClock.TestClock, never> = ManagedRuntime.make(
    makeDraftSubmissionsLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }, Effect.sleep)
      .pipe(Layer.provideMerge(TestClock.layer())),
  );
  const runner: BoundaryRunner<DraftSubmissions | TestClock.TestClock> = makeBoundaryRunner(runtime);
  const submissions = runtime.runSync(DraftSubmissions);
  const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
  releases.push(() => runtime.dispose());
  useComposerDraftStore.setState({ drafts: {} });
  useQueueStore.setState({ queues: {}, inFlightQueuedMessages: {}, disposedQueuedMessages: {}, queueGenerations: {} });
  useConnectionStore.setState({ status: "connected" });
  return { advance: (ms: number) => runBoundary(clock.adjust(ms)), shutdown: () => runtime.dispose(),
    pendingSleeps: () => clock.stateUnsafe().sleeps.map(([deadline]) => deadline),
    closeAdmission: submissions.closeAdmission, listeners };
}

function addComment(note: string, threadId = THREAD) {
  saveDraftDiffComment(threadId, target, { note, mentions: [] });
  return readSendableDraftContent(useComposerDraftStore.getState().drafts[threadId] ?? {});
}

function startSend(messageId = DIRECT, threadId = THREAD) {
  const handle = beginDraftSubmission(threadId, addComment("direct", threadId), messageId);
  if (!handle) throw new Error("Expected a submission carrying a comment");
  return handle;
}

function queueComment() {
  const queued = queueHoldingDraftElements(THREAD, {
    content: "Queued message", attachments: [], model: "gpt-5", permissionMode: "supervised",
  }, addComment("queued"));
  expect(queued).toBe(true);
  const entry = useQueueStore.getState().queues[THREAD]?.[0];
  if (!entry) throw new Error("Expected a queued message");
  return entry.id;
}

function draftSnapshot() {
  const draft = useComposerDraftStore.getState().drafts[THREAD] ?? {};
  return { visible: visibleDiffComments(draft).map((comment) => comment.note),
    pending: (draft.submissions ?? []).map((submission) => submission.messageId) };
}

describe("draft submission scope", () => {
  it("retries at exactly 5 seconds then 30 seconds and stops after two retries", async () => {
    const { advance } = setup();
    const confirm = vi.mocked(mockTransport.confirmMessage).mockRejectedValue(new Error("offline"));
    await startSend().failed();
    expect(confirm.mock.calls).toEqual([[THREAD, DIRECT]]);
    await advance(4_999);
    expect(confirm.mock.calls).toHaveLength(1);
    await advance(1);
    expect(confirm.mock.calls).toEqual([[THREAD, DIRECT], [THREAD, DIRECT]]);
    await advance(29_999);
    expect(confirm.mock.calls).toHaveLength(2);
    await advance(1);
    expect(confirm.mock.calls).toEqual([[THREAD, DIRECT], [THREAD, DIRECT], [THREAD, DIRECT]]);
    await advance(60_000);
    expect(confirm.mock.calls).toHaveLength(3);
    expect(draftSnapshot()).toEqual({ visible: [], pending: [DIRECT] });
  });

  it("cancels retry and hold listeners at shutdown and ignores a late confirmation", async () => {
    const { advance, shutdown, closeAdmission, listeners, pendingSleeps } = setup();
    const confirm = vi.mocked(mockTransport.confirmMessage).mockRejectedValueOnce(new Error("offline"));
    await startSend("retry-message", "retry-thread").failed();
    let deliver = (_result: { admitted: boolean }) => {};
    confirm.mockImplementationOnce(() => new Promise((resolve) => { deliver = resolve; }));
    const pending = startSend().failed();
    queueComment();
    expect(listeners.size).toBe(1);
    expect(pendingSleeps()).toEqual([5_000]);
    const drafts = useComposerDraftStore.getState().drafts;
    closeAdmission();
    await shutdown();
    await pending;
    await whenAdmissionChecksSettle();
    expect(listeners.size).toBe(0);
    expect(pendingSleeps()).toEqual([]);
    deliver({ admitted: true });
    useQueueStore.getState().clearQueue(THREAD);
    await advance(60_000);
    expect(confirm.mock.calls).toEqual([["retry-thread", "retry-message"], [THREAD, DIRECT]]);
    expect(useComposerDraftStore.getState().drafts).toBe(drafts);
  });

  it("releases a queued hold once before the concurrent direct submission settles", async () => {
    const { advance, listeners } = setup();
    const direct = startSend();
    const queuedId = queueComment();
    expect(draftSnapshot()).toEqual({ visible: [], pending: [DIRECT, queuedId] });
    const states: ReturnType<typeof draftSnapshot>[] = [];
    const unsubscribe = useComposerDraftStore.subscribe(() => states.push(draftSnapshot()));
    try {
      useQueueStore.getState().removeFromQueue(THREAD, queuedId);
      useQueueStore.getState().removeFromQueue(THREAD, queuedId);
      useQueueStore.getState().clearQueue(THREAD);
      expect(states).toEqual([{ visible: ["queued"], pending: [DIRECT] }]);
      direct.succeeded();
      await advance(0);
      expect(states).toEqual([
        { visible: ["queued"], pending: [DIRECT] }, { visible: ["queued"], pending: [] },
      ]);
      expect(listeners.size).toBe(0);
      expect(vi.mocked(mockTransport.confirmMessage).mock.calls).toEqual([]);
    } finally { unsubscribe(); }
  });

  it("keeps one hold listener across a StrictMode composer remount", async () => {
    const { advance, shutdown, listeners } = setup();
    function useComposer() {
      return useComposerSurfaceState({ threadId: THREAD, workspaceId: "draft-workspace",
        isNewThread: false, composerMode: "direct", provider: "codex", hasDraftContent: false, isAgentRunning: true });
    }
    const first = renderHook(useComposer, { wrapper: StrictMode });
    let id = "";
    act(() => { id = queueComment(); });
    first.unmount();
    const remounted = renderHook(useComposer, { wrapper: StrictMode });
    await act(() => advance(0));
    expect(listeners.size).toBe(1);
    act(() => useQueueStore.getState().removeFromQueue(THREAD, id));
    expect(draftSnapshot()).toEqual({ visible: ["queued"], pending: [] });
    act(() => { queueComment(); });
    expect(listeners.size).toBe(1);
    remounted.unmount();
    await shutdown();
    expect(listeners.size).toBe(0);
  });
});
