import { createMockMessage } from "@mcode/contracts/testing";
import type { ConversationPage } from "@mcode/contracts/models/conversation-page";
import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createThreadHydrator } from "@/features/conversation/hydration/thread-hydrator";
import { clearRecordCache, getCachedRecord } from "@/features/conversation/hydration/record-cache";
import type { ThreadHydratorDeps, ThreadHydratorState, ThreadHydratorTransport } from "@/features/conversation/hydration/types";
import type { TaskItem } from "@/stores/taskStore";
import { shallowEqualBy } from "@/lib/shallowEqualBy";
import { ConversationHydration, makeConversationHydrationLayer } from "../conversationHydrationLayer";

const releases: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(releases.splice(0).map((release) => release()));
  clearRecordCache();
  vi.unstubAllGlobals();
});

function pending<A>() {
  let resolve = (_value: A) => {};
  const promise = new Promise<A>((accept) => { resolve = accept; });
  return { promise, resolve };
}

function page(threadId: string): ConversationPage {
  return {
    messages: [createMockMessage({ id: `${threadId}-1`, thread_id: threadId, content: `hello ${threadId}`, sequence: 1 })],
    hasMore: false,
    narrativeByMessage: {},
  };
}

function setup() {
  vi.stubGlobal("requestAnimationFrame", undefined);
  const runtime: ManagedRuntime.ManagedRuntime<ConversationHydration | TestClock.TestClock, never> = ManagedRuntime.make(
    makeConversationHydrationLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }, Effect.sleep)
      .pipe(Layer.provideMerge(TestClock.layer())),
  );
  const runner: BoundaryRunner<ConversationHydration | TestClock.TestClock> = makeBoundaryRunner(runtime);
  runtime.runSync(ConversationHydration);
  const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
  releases.push(() => runtime.dispose());
  let state: ThreadHydratorState = {
    records: new Map(), currentThreadId: null, runningThreadIds: new Set(), toolCallRecordCache: { clear() {} },
  };
  let tasks: readonly TaskItem[] = [];
  const transport = {
    getMessages: async (threadId: string) => page(threadId),
    loadConversationPage: vi.fn(async (threadId: string) => page(threadId)),
    loadOlderConversationPage: vi.fn<ThreadHydratorTransport["loadOlderConversationPage"]>(),
    loadNewerConversationPage: vi.fn<ThreadHydratorTransport["loadNewerConversationPage"]>(),
    listSnapshots: async () => [],
    listNarrative: async () => ({ tools: [], thoughts: [], hooks: [], approvals: [] }),
    loadTurn: async () => [],
    getThreadGoal: vi.fn<ThreadHydratorTransport["getThreadGoal"]>(async () => ({ goal: null, authoritative: false, source: "codex-cache", reason: "not-materialized" })),
    getThreadTasks: vi.fn<ThreadHydratorTransport["getThreadTasks"]>(async () => []),
    getPlanSnapshot: async () => ({ versions: [], comments: [], phase: null, pendingQuestions: null, pendingImplement: null }),
  } satisfies ThreadHydratorTransport;
  const deps: ThreadHydratorDeps = {
    getTransport: () => transport,
    getState: () => state,
    setState: (partial) => { state = { ...state, ...(typeof partial === "function" ? partial(state) : partial) }; },
    getWorkspaceThread: (id) => ({ id, has_file_changes: false }),
    flushPendingTextDeltas() {},
    loadNarrativeForMessage: async () => {},
    getTasksForThread: () => tasks,
    setTasksForThread: (_threadId, next) => { tasks = next; },
    addPlanForThread() {},
    reconcilePlanQuestions() {},
    getPlanQuestionsRevision: () => 0,
    setPlanCommentsForThread() {},
    beginPendingImplementRead: () => () => {},
    shallowEqualBy,
    coerceTaskStatus: () => "completed",
    getWorkspaceThreadSettings: () => ({ permissionMode: "full", interactionMode: "build" }),
  };
  return {
    hydrator: createThreadHydrator(deps),
    remount: () => createThreadHydrator(deps),
    state: () => state,
    tasks: () => tasks,
    transport,
    clock,
    advance: (ms: number) => runBoundary(clock.adjust(ms)),
    shutdown: () => runtime.dispose(),
  };
}

describe("conversation hydrator continuations", () => {
  it("does not apply a held response after its hydrator retires", async () => {
    const fixture = setup();
    const response = pending<ConversationPage>();
    fixture.transport.loadConversationPage.mockReturnValueOnce(response.promise);
    const hydration = fixture.hydrator.hydrate("a", "active");
    expect(fixture.state().records.get("a")?.loading).toBe(true);
    fixture.hydrator.dispose();
    const retired = fixture.state();
    response.resolve(page("a"));
    await hydration;
    await fixture.advance(1_000);
    expect(fixture.state()).toBe(retired);
    expect(getCachedRecord("a")).toBeUndefined();
  });

  it("cancels active, background and resident waits and a held auxiliary continuation on shutdown", async () => {
    const fixture = setup();
    const auxiliary = pending<Awaited<ReturnType<ThreadHydratorTransport["getThreadTasks"]>>>();
    fixture.transport.getThreadTasks.mockReturnValueOnce(auxiliary.promise);
    await fixture.hydrator.hydrate("warm", "active");
    await fixture.advance(0);
    expect(fixture.transport.getThreadTasks.mock.calls).toEqual([["warm"]]);
    const activePage = pending<ConversationPage>();
    const residentPage = pending<ConversationPage>();
    fixture.transport.loadConversationPage.mockImplementation((id) => id === "active" ? activePage.promise : residentPage.promise);
    const active = fixture.hydrator.hydrate("active", "active");
    const background = fixture.hydrator.hydrate("background", "background");
    const resident = fixture.hydrator.hydrateResident("resident", { generation: 1, isCurrent: () => true });
    await fixture.advance(0);
    expect(fixture.transport.loadConversationPage.mock.calls.map(([id]) => id)).toEqual(["warm", "active", "resident"]);
    expect(fixture.clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).toContain(500);
    await fixture.shutdown();
    await Promise.all([active, background, resident]);
    const stopped = fixture.state();
    expect(fixture.clock.stateUnsafe().sleeps).toEqual([]);
    activePage.resolve(page("active"));
    residentPage.resolve(page("resident"));
    auxiliary.resolve([{ id: "late", content: "must not appear", status: "completed" }]);
    await fixture.advance(1_000);
    expect(fixture.state()).toBe(stopped);
    expect(fixture.tasks()).toEqual([]);
    expect(fixture.transport.loadConversationPage.mock.calls.map(([id]) => id)).toEqual(["warm", "active", "resident"]);
    expect(getCachedRecord("active")).toBeUndefined();
    expect(getCachedRecord("resident")).toBeUndefined();
  });

  it("hydrates a warm return and opens a fresh scope after the prior hydrator closes", async () => {
    const fixture = setup();
    await fixture.hydrator.hydrate("a", "active");
    await fixture.advance(0);
    await fixture.hydrator.hydrate("b", "active");
    await fixture.advance(0);
    fixture.hydrator.dispose();
    const remounted = fixture.remount();
    await remounted.hydrate("a", "active");
    await fixture.advance(0);
    expect(fixture.state().currentThreadId).toBe("a");
    expect(fixture.state().records.get("a")?.messages.map(({ content }) => content)).toEqual(["hello a"]);
    expect(fixture.transport.loadConversationPage.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
    expect(fixture.transport.getThreadGoal.mock.calls.map(([id]) => id)).toEqual(["a", "b", "a"]);
  });

  it("maps a failed hydration to the load state and still runs the next request", async () => {
    const fixture = setup();
    fixture.transport.loadConversationPage.mockRejectedValueOnce(new Error("offline"));
    await fixture.hydrator.hydrate("a", "active");
    expect(fixture.state().records.get("a")).toMatchObject({ loading: false, errorSource: "load", messages: [] });
    expect(getCachedRecord("a")).toBeUndefined();
    await fixture.hydrator.hydrate("a", "active");
    await fixture.advance(0);
    expect(fixture.state().records.get("a")).toMatchObject({ loading: false, error: null });
    expect(fixture.state().records.get("a")?.messages.map(({ content }) => content)).toEqual(["hello a"]);
    expect(fixture.transport.loadConversationPage.mock.calls.map(([id]) => id)).toEqual(["a", "a"]);
  });
});
