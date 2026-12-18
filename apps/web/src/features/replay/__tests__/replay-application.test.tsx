// @vitest-environment jsdom
import { mockTransport } from "@/__tests__/mocks/transport";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockMessage, createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import { REPLAY_WORKSPACE_ID, type ReplayStatus } from "@mcode/contracts/models/replay";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useThreadStore } from "@/stores/threadStore";
import { createEmptyThreadRecord, patchThreadRecord } from "@/stores/thread-record";
import { useNow } from "@/features/subagents/live-duration";
import { WorkFold } from "@/features/conversation/turn/WorkFold";
import { BackgroundCommandTile } from "@/features/conversation/narrative/BackgroundCommandTile";
import { installReplayClient, pickerActionsFor, pickerFoldableFor, ReplayRecordingPicker } from "../replay-application";
import { useDevThreadTools } from "@/stores/dev-thread-tools";
import { createReplayClient } from "../replay-client";
import { useSidebarModel } from "@/features/projects/sidebar/use-sidebar-model";
import { useSettingsStore } from "@/stores/settingsStore";
import { createAgentModelState, reduceAgentEventBatch, type AgentTurn, type CanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import { CanonicalAgentProgressRecoverySchema } from "@mcode/contracts/models/canonical-agent-progress";
import { useConnectionStore } from "@/stores/connectionStore";
import { resetThreadStoreForTests } from "@/stores/thread-store-test-utils";
import { useChatViewState } from "@/features/conversation/messages/chat-view/useChatViewState";
import { useThreadSubscriptionReconciler } from "@/features/conversation/subscriptions/useThreadSubscriptionReconciler";
import { useMessageListData } from "@/features/conversation/messages/useMessageListData";
import { ThreadTurnEndNotice } from "@/features/conversation/turn-ending/ThreadTurnEndNotice";
import { useToastStore } from "@/stores/toastStore";

vi.mock("@/transport", async (original) => ({
  ...await original<typeof import("@/transport")>(), getTransport: () => mockTransport,
}));

const recordedAt = "2000-01-01T00:00:01.000Z";
const status: ReplayStatus = {
  fixtureId: "fixture", title: "Recording", rootThreadId: "root", threadIds: ["root", "child"],
  generation: 1, cursor: 3, eventCount: 10, offsetMs: 1_000, durationMs: 60_000, playing: false,
  speed: 2, loop: null, error: null,
};

afterEach(() => { cleanup(); vi.useRealTimers(); });

it("renders replay publications without a seek, including after replacing the generation", async () => {
  resetThreadStoreForTests({ currentThreadId: "root" });
  useWorkspaceStore.setState({ activeThreadId: "root", threads: [createMockThread({ id: "root" })] });
  const client = createReplayClient(async () => [status]);
  const dispose = installReplayClient(client);
  await client.connect();
  function Transcript() {
    const data = useMessageListData("root");
    return <ol aria-label="Replay rows">{data.thoughtSegments.map((segment) => <li key={segment.id}>{segment.text}</li>)}</ol>;
  }
  render(<Transcript />);
  try {
    for (const generation of [1, 2]) {
      act(() => { client.handlePush("replay.status", { ...status, generation, playing: true }); });
      const epoch = `replay:fixture:${generation}`;
      const executionId = `00000000-0000-4000-8000-00000000000${generation}`;
      let revision = 0;
      const event = (payload: CanonicalAgentEventEnvelope["payload"]): CanonicalAgentEventEnvelope => ({
        eventId: `${generation}:${++revision}`, routing: { threadId: "root", executionId,
          ...(payload.type === "thread.recorded" ? {} : { turnId: "turn" }),
          ...(payload.type === "item.recorded" ? { itemId: payload.item.id } : {}),
        },
        sourceProviderId: "codex", sourceIdentities: [], acceptedSequence: revision, durableRevision: revision,
        serverTimestamps: { acceptedAt: recordedAt, persistedAt: recordedAt }, payload,
      });
      const narration = (text: string): CanonicalAgentEventEnvelope["payload"] => ({ type: "item.recorded", item: {
        id: "narration", threadId: "root", turnId: "turn", kind: "reasoning", providerIdentities: [],
        createdAt: recordedAt, updatedAt: recordedAt,
        payload: { projection: "narrativeRecovery", narrative: { kind: "narrationSegment", record: {
          id: "narration", message_id: "answer", text, sort_order: 0, started_at: recordedAt,
          ended_at: null, is_final_response: 0,
        } } },
      } });
      const deliver = (events: CanonicalAgentEventEnvelope[]) => act(() => {
        const positioned = events.map((event, index) => ({ ...event, progressPosition: { epoch, sequence: index + 1 } }));
        useThreadStore.getState().handleCanonicalProgress({ phase: "accepted", threadId: "root", epoch,
          from: 0, through: positioned.length, replay: { fixtureId: "fixture", generation },
          events: positioned.map(({ durableRevision: _revision, rosterRevision: _roster, ...accepted }) => accepted) });
        useThreadStore.getState().handleCanonicalProgress({ phase: "saved", threadId: "root", epoch, through: positioned.length,
          replay: { fixtureId: "fixture", generation }, revision: { conversationRevision: revision, rosterRevision: 0 }, events: positioned });
      });
      const initial = [
        event({ type: "thread.recorded", thread: { id: "root", workspaceId: "project", rootThreadId: "root",
          providerId: "codex", providerIdentities: [], activityState: "Active", conversationRevision: 1, rosterRevision: 0,
          createdAt: recordedAt, updatedAt: recordedAt } }),
        event({ type: "turn.created", turn: { id: "turn", threadId: "root", executionId, status: "Pending",
          trigger: { kind: "user" }, permissionMode: "full", approvalReviewMode: "manual", approvalReviewReason: "manual-requested",
          attemptOf: null, providerIdentities: [], startedAt: null, providerStartedAt: null, ending: null, endedAt: null,
          createdAt: recordedAt, updatedAt: recordedAt } }),
        event({ type: "turn.started", startedAt: recordedAt }), event(narration("Inspecting files")),
      ];
      const reduced = reduceAgentEventBatch(createAgentModelState(), initial);
      if (reduced.outcome !== "applied") throw new Error("Invalid running replay fixture");
      act(() => useThreadStore.getState().handleCanonicalProgress({ phase: "recovery", threadId: "root", epoch,
        acceptedThrough: 0, savedThrough: 0, retained: [], loss: "none", durable: { mode: "snapshot", threadId: "root",
          snapshot: { revision: { conversationRevision: revision, rosterRevision: 0 }, state: reduced.state } } }));
      await waitFor(() => expect(screen.getByRole("list", { name: "Replay rows" })).toHaveTextContent("Inspecting files"));
      deliver([event(narration("Inspecting files and dependencies")), event({ type: "publication.recorded", publicationId: "1",
        event: { type: "textDelta", threadId: "root", turnExecutionId: executionId,
          delta: " and dependencies", isFinalResponse: false } })]);
      await waitFor(() => expect(screen.getByRole("listitem")).toHaveTextContent(/^Inspecting files and dependencies$/));
    }
  } finally {
    cleanup();
    dispose();
    resetThreadStoreForTests();
  }
});

it("restores the running turn after successive seeks without reconnecting", async () => {
  const actualTransport = await vi.importActual<typeof import("@/transport")>("@/transport");
  const transport = vi.spyOn(actualTransport, "getTransport").mockReturnValue(mockTransport);
  const workspace = createMockWorkspace({ id: "project", name: "Replays" });
  useWorkspaceStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id, activeThreadId: "root",
    threads: [createMockThread({ id: "root", workspace_id: workspace.id })] });
  resetThreadStoreForTests({ currentThreadId: "root" });
  useConnectionStore.setState({ status: "connected" });
  let running = true;
  let recoveryGate = Promise.resolve();
  const answer = createMockMessage({ id: "answer", thread_id: "root", role: "assistant", content: "Inspection in progress" });
  const page = vi.mocked(mockTransport.loadConversationPage);
  const previousPage = page.getMockImplementation();
  page.mockResolvedValue({ messages: [answer], hasMore: false, narrativeByMessage: {} });
  const subscribe = vi.mocked(mockTransport.setThreadSubscriptions!);
  subscribe.mockImplementation(async () => {
    await recoveryGate;
    const state = createAgentModelState();
    state.turns.turn = {
      id: "turn", threadId: "root", executionId: "00000000-0000-4000-8000-000000000042", status: running ? "Running" : "Completed",
      trigger: { kind: "user" }, permissionMode: "full", approvalReviewMode: "manual", approvalReviewReason: "manual-requested",
      attemptOf: null, providerIdentities: [], startedAt: recordedAt, providerStartedAt: null,
      ending: null, endedAt: running ? null : recordedAt, createdAt: recordedAt, updatedAt: recordedAt,
    } satisfies AgentTurn;
    return { canonicalRecoveries: [CanonicalAgentProgressRecoverySchema().parse({ phase: "recovery", threadId: "root", epoch: "replay",
      acceptedThrough: 0, savedThrough: 0, retained: [], loss: "none",
      durable: { mode: "snapshot", threadId: "root", snapshot: { revision: { conversationRevision: 1, rosterRevision: 0 }, state } },
    })] };
  });
  const client = createReplayClient(async () => [status]);
  const dispose = installReplayClient(client);
  await client.connect();
  const view = renderHook(() => {
    const chat = useChatViewState();
    useThreadSubscriptionReconciler(chat);
    return useMessageListData("root");
  });
  try {
    await waitFor(() => expect(view.result.current.isAgentRunning).toBe(true));
    for (const generation of [2, 3]) {
      let releaseRecovery = () => {};
      recoveryGate = new Promise<void>((resolve) => { releaseRecovery = resolve; });
      act(() => { client.handlePush("replay.status", { ...status, generation }); });
      await act(async () => {});
      // History must not make a running answer look settled while its replacement runtime is still in flight.
      expect(view.result.current.messages.map((message) => message.id)).toEqual([]);
      await act(async () => { releaseRecovery(); });
      await waitFor(() => expect(view.result.current.isAgentRunning).toBe(true));
      await waitFor(() => expect(view.result.current.messages.map((message) => message.id)).toEqual(["answer"]));
      expect(useThreadStore.getState().runningThreadIds.has("root")).toBe(true);
    }
    running = false;
    act(() => { client.handlePush("replay.status", { ...status, generation: 4 }); });
    await waitFor(() => expect(view.result.current.agentDisplayState).toEqual({ phase: "completed" }));
    expect(useThreadStore.getState().runningThreadIds.has("root")).toBe(false);
  } finally {
    cleanup();
    dispose();
    subscribe.mockReset();
    page.mockReset();
    if (previousPage) page.mockImplementation(previousPage);
    transport.mockRestore();
  }
});

it("keeps one fixture root in the active sidebar and leaves children in the conversation", async () => {
  const workspace = createMockWorkspace({ id: "project", name: "Replays" });
  useWorkspaceStore.setState({ workspaces: [workspace], activeThreadId: null, threads: [
    createMockThread({ id: "root", workspace_id: workspace.id, created_at: "2000-01-01T00:00:00.000Z", last_activity_at: "2000-01-01T00:00:00.000Z" }),
    createMockThread({ id: "child", workspace_id: workspace.id, created_at: "2000-01-01T00:00:00.000Z", last_activity_at: "2000-01-01T00:00:00.000Z" }),
  ] });
  useSettingsStore.setState((state) => ({ settings: { ...state.settings, thread: { ...state.settings.thread, olderAfterDays: 7 } } }));
  const client = createReplayClient(async () => [status]);
  const dispose = installReplayClient(client);
  await client.connect();
  const view = renderHook(() => useSidebarModel());
  expect(view.result.current.model.items.filter((item) => item.kind === "thread").map((item) => item.threadId)).toEqual(["root"]);
  expect([...view.result.current.model.olderIds]).toEqual([]);
  cleanup();
  dispose();
});

it("invalidates the actual cached family once and keeps the selected child", async () => {
  const workspace = createMockWorkspace({ id: "dev:recorded-replays", name: "Replays" });
  useWorkspaceStore.setState({ workspaces: [workspace], activeWorkspaceId: workspace.id, activeThreadId: "child",
    threads: [createMockThread({ id: "root", workspace_id: workspace.id }), createMockThread({ id: "child", workspace_id: workspace.id })] });
  const client = createReplayClient(async () => [status]);
  const dispose = installReplayClient(client);
  await client.connect();
  useThreadStore.setState({ currentThreadId: "child", records: new Map([
    ["root", { ...createEmptyThreadRecord(), error: "old root" }],
    ["child", { ...createEmptyThreadRecord(), error: "old child" }],
    ["normal", { ...createEmptyThreadRecord(), error: "keep" }],
  ]) });
  client.handlePush("replay.status", { ...status, generation: 2, cursor: 0, offsetMs: 0 });
  expect(useThreadStore.getState().records.get("child")?.error ?? null).toBeNull();
  expect(useThreadStore.getState().records.get("root")?.error ?? null).toBeNull();
  expect(useThreadStore.getState().records.get("normal")?.error).toBe("keep");
  expect(useWorkspaceStore.getState().activeThreadId).toBe("child");
  expect(client.acceptsReply({ fixtureId: "fixture", generation: 1 })).toBe(false);
  useThreadStore.setState((state) => ({ records: new Map(state.records).set("root", { ...createEmptyThreadRecord(), error: "new generation" }) }));
  client.handlePush("replay.status", { ...status, generation: 2 });
  expect(useThreadStore.getState().records.get("root")?.error).toBe("new generation");
  dispose();
});

describe("elapsed labels", () => {
  const label = () => screen.getByTestId("work-fold").textContent;
  const wallStart = new Date("2026-01-01T00:00:00.000Z");

  function CommandTile({ startedAt }: { startedAt: string }) {
    const now = useNow(true);
    return <BackgroundCommandTile command={{ kind: "command", id: "sleep", label: "sleep 50", startedAt }} now={now} />;
  }

  it("follow the replay transport, not wall time since a stamp made before it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(wallStart);
    useWorkspaceStore.setState({ activeThreadId: "child" });
    const client = createReplayClient(async () => [{ ...status, offsetMs: 0, playing: true, speed: 1 }]);
    const dispose = installReplayClient(client);
    await client.connect();
    const push = (offsetMs: number, playing: boolean) => act(() => client.handlePush("replay.status", { ...status, offsetMs, playing, speed: 1 }));
    // The thread stamped this work 43s before the transport's first status, as a rebuild or a slow start does.
    const stamped = wallStart.getTime() - 43_000;
    render(<><WorkFold label="" clock={{ startTime: stamped }} expanded={false} onToggle={() => {}} />
      <CommandTile startedAt={new Date(stamped).toISOString()} /></>);
    // The clock holds one form from the start, so a replay's first moments read "0s" instead of changing width at 1s.
    expect(label()).toBe("Working for 0s");
    push(1_000, true);
    act(() => vi.advanceTimersByTime(1_000));
    expect(label()).toContain("Working for 1s");
    expect(screen.getByRole("group", { name: /sleep 50, Running, 1s/ })).toBeInTheDocument();
    // Half a minute of wall time passes while the transport is paused.
    push(1_000, false);
    act(() => vi.advanceTimersByTime(30_000));
    expect(label()).toContain("Working for 1s");
    expect(screen.getByRole("group", { name: /sleep 50, Running, 1s/ })).toBeInTheDocument();
    // Seeking while paused moves the labels with the transport.
    push(40_000, false);
    expect(label()).toContain("Working for 40s");
    expect(screen.getByRole("group", { name: /sleep 50, Running, 40s/ })).toBeInTheDocument();
    cleanup();
    dispose();
  });

  it("catch up to the transport within a quarter second, not a whole one", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(wallStart);
    useWorkspaceStore.setState({ activeThreadId: "child" });
    const client = createReplayClient(async () => [{ ...status, offsetMs: 0, playing: true, speed: 1 }]);
    const dispose = installReplayClient(client);
    await client.connect();
    const stamped = wallStart.getTime() - 43_000;
    render(<><WorkFold label="" clock={{ startTime: stamped }} expanded={false} onToggle={() => {}} />
      <CommandTile startedAt={new Date(stamped).toISOString()} /></>);
    // The transport crosses 2s; a label that re-reads only once a second would still show 0s here.
    act(() => client.handlePush("replay.status", { ...status, offsetMs: 2_000, playing: true, speed: 1 }));
    act(() => vi.advanceTimersByTime(250));
    expect(label()).toContain("Working for 2s");
    expect(screen.getByRole("group", { name: /sleep 50, Running, 2s/ })).toBeInTheDocument();
    cleanup();
    dispose();
  });

  it("keep counting wall time in a thread that is not a replay", () => {
    vi.useFakeTimers();
    vi.setSystemTime(wallStart);
    useWorkspaceStore.setState({ activeThreadId: "normal" });
    render(<><WorkFold label="" clock={{ startTime: wallStart.getTime() - 44_000 }} expanded={false} onToggle={() => {}} />
      <CommandTile startedAt={new Date(wallStart.getTime() - 44_000).toISOString()} /></>);
    expect(label()).toContain("Working for 44s");
    expect(screen.getByRole("group", { name: /sleep 50, Running, 44s/ })).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(2_000));
    expect(label()).toContain("Working for 46s");
    expect(screen.getByRole("group", { name: /sleep 50, Running, 46s/ })).toBeInTheDocument();
  });
});

describe("recording picker at a narrow width", () => {
  /** Mounts the picker in a row of the given width; jsdom has no layout, so the measurement is stubbed. */
  async function mountAt(width: number, view: { threads?: ReturnType<typeof createMockThread>[]; activeThreadId?: string } = {}) {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, width, 40));
    useWorkspaceStore.setState({ workspaces: [], threads: view.threads ?? [], activeWorkspaceId: REPLAY_WORKSPACE_ID, activeThreadId: view.activeThreadId ?? null });
    const list = vi.fn(async () => [status]);
    const client = createReplayClient(list);
    const dispose = installReplayClient(client);
    render(<ReplayRecordingPicker />);
    await act(() => client.connect());
    list.mockClear();
    return { list, dispose: () => { cleanup(); dispose(); vi.restoreAllMocks(); } };
  }
  const button = (name: string) => screen.queryByRole("button", { name });

  it("keeps both labelled buttons while the selector keeps its room", async () => {
    const { dispose } = await mountAt(480);
    expect(button("Refresh recordings")).not.toBeNull();
    expect(button("Play recording")).not.toBeNull();
    expect(button("More recording actions")).toBeNull();
    dispose();
  });

  it("moves Refresh recordings into the menu first, and refreshes from there", async () => {
    const { list, dispose } = await mountAt(400);
    expect(button("Refresh recordings")).toBeNull();
    expect(button("Play recording")).not.toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "More recording actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Refresh recordings" }));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    dispose();
  });

  it("then moves the primary action into the menu, where it still starts the recording", async () => {
    const loadWorkspaces = useWorkspaceStore.getState().loadWorkspaces;
    useWorkspaceStore.setState({ loadWorkspaces: async () => {} });
    // No recording is open yet, so the picker keeps its row at this width. A started recording offers Open, not Play.
    const { dispose } = await mountAt(300);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "Recording" }));
    await user.click(await screen.findByRole("option", { name: /Recording/ }));
    expect(button("Play recording")).toBeNull();
    expect(button("Open recording")).toBeNull();
    await user.click(screen.getByRole("button", { name: "More recording actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Open recording" }));
    await waitFor(() => expect(useWorkspaceStore.getState().activeThreadId).toBe("root"));
    useWorkspaceStore.setState({ loadWorkspaces });
    dispose();
  });

  it("never leaves the selector below 160px", () => {
    for (let width = 1; width <= 700; width++) {
      const actions = pickerActionsFor(width);
      const beside = actions === "buttons" ? 128 + 144 + 16 : actions === "refresh-in-menu" ? 128 + 32 + 16 : 0;
      const selector = width - 24 - beside;
      // Below the last step the row wraps instead; the selector keeps min-w-40 there.
      if (actions !== "all-in-menu") expect(selector).toBeGreaterThanOrEqual(160);
    }
    expect(pickerActionsFor(0)).toBe("buttons");
  });

  it("opens a recording that already has threads as soon as it is chosen", async () => {
    const threads = [createMockThread({ id: "root", workspace_id: REPLAY_WORKSPACE_ID })];
    const { dispose } = await mountAt(500, { threads });
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "Recording" }));
    await user.click(await screen.findByRole("option", { name: /Recording/ }));
    expect(useWorkspaceStore.getState().activeThreadId).toBe("root");
    dispose();
  });
});

describe("recording picker with a recording open", () => {
  const threads = ["root", "child"].map((id) => createMockThread({ id, workspace_id: REPLAY_WORKSPACE_ID }));

  /** Mounts the picker and the open thread's transport in a main column of the given width (stubbed, jsdom has no layout). */
  async function mountOpen(width: number) {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, width, 40));
    useWorkspaceStore.setState({ workspaces: [], threads, activeWorkspaceId: REPLAY_WORKSPACE_ID, activeThreadId: "root" });
    const client = createReplayClient(async () => [status]);
    const dispose = installReplayClient(client);
    const view = render(<ReplayRecordingPicker />);
    await act(() => client.connect());
    const Toolbar = useDevThreadTools.getState().threads.get("root")?.Toolbar;
    if (!Toolbar) throw new Error("The recording published no toolbar");
    view.rerender(<><ReplayRecordingPicker /><Toolbar threadId="root" /></>);
    return () => { cleanup(); dispose(); vi.restoreAllMocks(); };
  }
  const selector = () => screen.queryByRole("combobox", { name: "Recording" });

  it("folds only when a recording is open and the row is narrow", () => {
    expect(pickerFoldableFor(true, 480)).toBe(true);
    expect(pickerFoldableFor(true, 639)).toBe(true);
    expect(pickerFoldableFor(true, 640)).toBe(false);
    expect(pickerFoldableFor(true, 920)).toBe(false);
    expect(pickerFoldableFor(false, 480)).toBe(false);
    // An unmeasured row keeps the picker rather than flashing it away.
    expect(pickerFoldableFor(true, 0)).toBe(false);
  });

  it("keeps the picker row at a wide width", async () => {
    const dispose = await mountOpen(920);
    expect(selector()).not.toBeNull();
    dispose();
  });

  it("keeps the short recording id outside the faded title of the selected value", async () => {
    const dispose = await mountOpen(920);
    const id = status.fixtureId.slice(0, 8);
    // Whole prompts are long; only the title may fade, or the id that tells two same-prompt recordings apart goes with it.
    const trigger = selector();
    const idLabel = within(trigger as HTMLElement).getByText(id);
    expect(idLabel.closest(".text-fade")).toBeNull();
    expect(idLabel.parentElement?.querySelector(".text-fade")?.textContent).toBe(status.title);
    dispose();
  });

  it("folds the picker into the transport menu at a narrow width, and brings it back from there", async () => {
    const dispose = await mountOpen(480);
    expect(selector()).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "More replay controls" }));
    await user.click(await screen.findByRole("menuitem", { name: "Switch recording" }));
    expect(selector()).not.toBeNull();
    // The way back out: the same item hides it again.
    await user.click(screen.getByRole("button", { name: "More replay controls" }));
    await user.click(await screen.findByRole("menuitem", { name: "Hide recording picker" }));
    expect(selector()).toBeNull();
    dispose();
  });

  it("folds again once a recording is chosen from the revealed picker", async () => {
    const dispose = await mountOpen(480);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "More replay controls" }));
    await user.click(await screen.findByRole("menuitem", { name: "Switch recording" }));
    await user.click(screen.getByRole("combobox", { name: "Recording" }));
    await user.click(await screen.findByRole("option", { name: /Recording/ }));
    expect(selector()).toBeNull();
    dispose();
  });

  it("offers no switch item while the picker row is on screen", async () => {
    const dispose = await mountOpen(920);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "More replay controls" }));
    expect(await screen.findByRole("menuitem", { name: "Set loop start" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Switch recording" })).toBeNull();
    dispose();
  });
});

describe("recording picker scope", () => {
  async function mountPicker(view: { activeWorkspaceId: string | null; activeThreadId: string | null; threads?: ReturnType<typeof createMockThread>[] }) {
    useWorkspaceStore.setState({ workspaces: [], threads: [], ...view });
    const client = createReplayClient(async () => [status]);
    const dispose = installReplayClient(client);
    render(<ReplayRecordingPicker />);
    await act(() => client.connect());
    // Unmount first: disposing the client updates the store, and a mounted picker would update outside act.
    return () => { cleanup(); dispose(); };
  }
  const picker = () => screen.queryByRole("button", { name: "Refresh recordings" });

  it("is hidden in another workspace's threadless view", async () => {
    const dispose = await mountPicker({ activeWorkspaceId: "project", activeThreadId: null });
    expect(picker()).toBeNull();
    dispose();
  });

  it("is shown in the Replays workspace's threadless view", async () => {
    const dispose = await mountPicker({ activeWorkspaceId: REPLAY_WORKSPACE_ID, activeThreadId: null });
    expect(picker()).not.toBeNull();
    dispose();
  });

  it("is shown for a Replays thread even when the active workspace is unset or another", async () => {
    const threads = [createMockThread({ id: "root", workspace_id: REPLAY_WORKSPACE_ID })];
    for (const activeWorkspaceId of [null, "project"]) {
      const dispose = await mountPicker({ activeWorkspaceId, activeThreadId: "root", threads });
      expect(picker()).not.toBeNull();
      dispose();
    }
  });

  it("is hidden for another workspace's thread while the active workspace is Replays", async () => {
    const threads = [createMockThread({ id: "elsewhere", workspace_id: "project" })];
    const dispose = await mountPicker({ activeWorkspaceId: REPLAY_WORKSPACE_ID, activeThreadId: "elsewhere", threads });
    expect(picker()).toBeNull();
    dispose();
  });
});

describe("a failed replay", () => {
  const failure = "Codex app-server exited unexpectedly (raw code=null, signal=SIGTERM)";
  async function install(rpc: Parameters<typeof createReplayClient>[0] = async () => [status]) {
    useToastStore.setState({ toasts: [] });
    const client = createReplayClient(rpc);
    const dispose = installReplayClient(client);
    await client.connect();
    return { client, dispose };
  }
  const toasts = () => useToastStore.getState().toasts;

  it("raises one toast when its thread is not open, and takes it back when the error clears", async () => {
    useWorkspaceStore.setState({ activeThreadId: "elsewhere", threads: [createMockThread({ id: "elsewhere" })] });
    const { client, dispose } = await install();
    act(() => { client.handlePush("replay.status", { ...status, error: failure }); });
    act(() => { client.handlePush("replay.status", { ...status, error: failure, cursor: 4 }); });
    expect(toasts().map((toast) => [toast.title, toast.meta])).toEqual([["Replay failed", failure]]);
    act(() => { client.handlePush("replay.status", { ...status, error: null }); });
    expect(toasts()).toEqual([]);
    dispose();
  });

  it("leaves a failure to the open transcript instead of the picker, the transport or a toast", async () => {
    useWorkspaceStore.setState({ activeWorkspaceId: REPLAY_WORKSPACE_ID, activeThreadId: "root",
      threads: [createMockThread({ id: "root", workspace_id: REPLAY_WORKSPACE_ID })] });
    const { client, dispose } = await install();
    render(<ReplayRecordingPicker />);
    act(() => { client.handlePush("replay.status", { ...status, error: failure }); });
    expect(toasts()).toEqual([]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(failure)).toBeNull();
    cleanup();
    dispose();
  });

  it("toasts a rejected command even while the thread is open", async () => {
    useWorkspaceStore.setState({ activeThreadId: "root", threads: [createMockThread({ id: "root" })] });
    const { client, dispose } = await install(async (method) => {
      if (method === "replay.command") throw new Error("Seek failed");
      return [status];
    });
    await act(() => client.command("fixture", { type: "seek", offsetMs: 5_000 }));
    expect(toasts().map((toast) => toast.meta)).toEqual(["Seek failed"]);
    dispose();
  });

  it("restarts the recording from Retry under the failed turn, not a live provider retry", async () => {
    useWorkspaceStore.setState({ activeThreadId: "root", threads: [createMockThread({ id: "root" })] });
    const calls: unknown[][] = [];
    const { dispose } = await install(async (method, params) => {
      calls.push([method, params]);
      return method === "replay.list" ? [status] : status;
    });
    const user = userEvent.setup();
    render(<ThreadTurnEndNotice threadId="root" turnId="turn" providerId="codex" notice={{
      style: "filled", icon: "failed", title: "Codex couldn't finish this turn", detail: failure, primary: { action: "retry", label: "Retry" },
    }} />);
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(calls.at(-1)).toEqual(["replay.command", { fixtureId: "fixture", command: { type: "restart" } }]);
    expect(mockTransport.retryErroredTurn).not.toHaveBeenCalled();
    cleanup();
    dispose();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("Retry after a replay stopped", () => {
  const SIGTERM = { style: "filled", icon: "failed", title: "Claude couldn't finish this turn",
    detail: "Claude Code process terminated by signal SIGTERM", details: "Claude Code process terminated by signal SIGTERM",
    primary: { action: "retry", label: "Retry" } } as const;
  const stopped: ReplayStatus = { ...status, threadIds: ["root"], playing: false, error: "Claude Code process terminated by signal SIGTERM", errorCause: "diverged" };

  it("shows Restarting replay at once, then marks the repeat failure with its own time and cause", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 9, 11, 14, 2, 7));
    useToastStore.setState({ toasts: [] });
    useWorkspaceStore.setState({ activeThreadId: "root", threads: [createMockThread({ id: "root" })] });
    const restart = deferred<ReplayStatus>();
    const client = createReplayClient(async (method) => method === "replay.command" ? restart.promise : [stopped]);
    const dispose = installReplayClient(client);
    await client.connect();
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    const first = render(<ThreadTurnEndNotice threadId="root" turnId="turn" providerId="claude" notice={SIGTERM} />);
    expect(screen.getByText("Replay stopped")).toBeVisible();
    expect(screen.getByText(/no longer matches the recording/)).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByRole("status")).toHaveTextContent("Restarting replay…");
    // Retry stays in place, disabled but still focusable, so the notice keeps its shape and the reader keeps their place.
    expect(screen.getByRole("button", { name: "Retry" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByText("Replay stopped")).toBeNull();

    // The restart replaces the failed thread; the new run diverges again a few seconds later.
    vi.setSystemTime(new Date(2026, 9, 11, 14, 2, 12));
    await act(async () => {
      restart.resolve({ ...status, rootThreadId: "root2", threadIds: ["root2"], generation: 2, error: null });
      await new Promise((done) => setTimeout(done, 0));
    });
    first.unmount();
    act(() => { client.handlePush("replay.status", { ...stopped, rootThreadId: "root2", threadIds: ["root2"], generation: 2 }); });
    render(<ThreadTurnEndNotice threadId="root2" turnId="turn2" providerId="claude" notice={SIGTERM} />);

    expect(screen.getByText("Replay stopped again")).toBeVisible();
    expect(screen.getByText(/^14:02:12 · The input no longer matches the recording/)).toBeVisible();
    // The open thread's notice is the one announcement: the repeat failure raises no toast beside it.
    expect(useToastStore.getState().toasts).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Details" }));
    expect(screen.getByText(/process terminated by signal SIGTERM/)).toBeVisible();
    cleanup();
    dispose();
  });
});

describe("Retry restarting a replay", () => {
  const stopped: ReplayStatus = { ...status, threadIds: ["root"], playing: false, error: "terminated", errorCause: "diverged" };
  const NOTICE = { style: "filled", icon: "failed", title: "Claude couldn't finish this turn", detail: "terminated", primary: { action: "retry", label: "Retry" } } as const;
  const SENT_AT = "2026-10-11T14:02:00.000Z";

  async function setup(command?: () => Promise<ReplayStatus>) {
    resetThreadStoreForTests({ currentThreadId: "root" });
    useWorkspaceStore.setState({ activeThreadId: "root", threads: [createMockThread({ id: "root" })] });
    const prompt = createMockMessage({ id: "prompt", role: "user", thread_id: "root", content: "Write three short paragraphs", sequence: 1, timestamp: SENT_AT });
    useThreadStore.setState({ records: patchThreadRecord(useThreadStore.getState().records, "root", () => ({ messages: [prompt] })) });
    const restart = deferred<ReplayStatus>();
    const client = createReplayClient(async (method) => method === "replay.command" ? (command ? command() : restart.promise) : [stopped]);
    const dispose = installReplayClient(client);
    await client.connect();
    const finish = async (next: ReplayStatus) => {
      await act(async () => { restart.resolve(next); await new Promise((done) => setTimeout(done, 0)); });
    };
    return { client, dispose, finish };
  }
  const restartOf = (threadId: string) => useDevThreadTools.getState().threads.get(threadId)?.restart;

  it("keeps the recording's prompt for the failed thread and its replacement, and drops it when another run takes over", async () => {
    const { client, dispose, finish } = await setup();
    const user = userEvent.setup();
    render(<ThreadTurnEndNotice threadId="root" turnId="turn" providerId="claude" notice={NOTICE} />);
    await user.click(screen.getByRole("button", { name: "Retry" }));
    // The server retires the failed family first: the transcript empties while the old root is still the recording's.
    act(() => { client.handlePush("replay.status", { ...stopped, generation: 2, error: null, errorCause: undefined }); });
    expect(restartOf("root")).toEqual({ prompt: "Write three short paragraphs", promptAt: SENT_AT });

    await finish({ ...status, rootThreadId: "root2", threadIds: ["root2"], generation: 2, error: null });
    expect(restartOf("root2")).toEqual({ prompt: "Write three short paragraphs", promptAt: SENT_AT });

    // A seek or another restart builds a third root, which is not this Retry's to describe.
    act(() => { client.handlePush("replay.status", { ...status, rootThreadId: "root3", threadIds: ["root3"], generation: 3 }); });
    expect(restartOf("root3")).toBeUndefined();
    cleanup();
    dispose();
  });

  it("publishes the replacement's restart before the route moves to it", async () => {
    const { dispose, finish } = await setup();
    const user = userEvent.setup();
    render(<ThreadTurnEndNotice threadId="root" turnId="turn" providerId="claude" notice={NOTICE} />);
    await user.click(screen.getByRole("button", { name: "Retry" }));
    // The empty replacement renders in the frame the route reaches it, so its restart record must already be there.
    const seenOnArrival: unknown[] = [];
    const unwatch = useWorkspaceStore.subscribe((next, previous) => {
      if (next.activeThreadId === "root2" && previous.activeThreadId !== "root2") seenOnArrival.push(restartOf("root2"));
    });
    await finish({ ...status, rootThreadId: "root2", threadIds: ["root2"], generation: 2, error: null });
    unwatch();
    expect(seenOnArrival).toEqual([{ prompt: "Write three short paragraphs", promptAt: SENT_AT }]);
    cleanup();
    dispose();
  });

  it("forgets the restart when the server refuses it", async () => {
    const { client, dispose } = await setup(async () => { throw new Error("Restart failed"); });
    const user = userEvent.setup();
    render(<ThreadTurnEndNotice threadId="root" turnId="turn" providerId="claude" notice={NOTICE} />);
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText("Restarting replay…")).toBeNull());
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
    // The next status the recording publishes no longer carries the refused restart.
    act(() => { client.handlePush("replay.status", { ...stopped, playing: true }); });
    expect(restartOf("root")).toBeUndefined();
    cleanup();
    dispose();
  });

  it("keeps Retry in the same place and focused from stopped to restarting and back", async () => {
    let refuse!: (reason: Error) => void;
    const refused = new Promise<ReplayStatus>((_, reject) => { refuse = reject; });
    const { dispose } = await setup(() => refused);
    const user = userEvent.setup();
    const detailed = { ...NOTICE, details: "terminated\nturn abc" };
    render(<ThreadTurnEndNotice threadId="root" turnId="turn" providerId="claude" notice={detailed} />);
    const container = screen.getByTestId("turn-end-notice");
    const region = screen.getByRole("status");
    const retry = screen.getByRole("button", { name: "Retry" });

    await user.click(retry);

    // Only the status text changes: the container, the region, Retry and the rest of the notice stay put.
    expect(screen.getByTestId("turn-end-notice")).toBe(container);
    expect(screen.getByRole("status")).toBe(region);
    expect(region).toHaveTextContent("Restarting replay…");
    expect(region).toHaveTextContent("The input no longer matches the recording.");
    expect(screen.getByRole("button", { name: "Details" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Retry" })).toBe(retry);
    expect(retry).toHaveAttribute("aria-disabled", "true");
    expect(retry).toHaveFocus();

    await act(async () => { refuse(new Error("Restart failed")); await new Promise((done) => setTimeout(done, 0)); });
    await waitFor(() => expect(region).not.toHaveTextContent("Restarting replay…"));
    expect(screen.getByRole("button", { name: "Retry" })).toBe(retry);
    expect(retry).toBeEnabled();
    expect(retry).toHaveFocus();
    expect(region).toHaveTextContent("Replay stopped");
    cleanup();
    dispose();
  });

  it("announces the failure once, from the open thread's notice, and not from a transcript kept for another thread", async () => {
    const { dispose } = await setup();
    // "root" is the open thread; "retired" is a kept transcript the reader cannot see.
    render(<><ThreadTurnEndNotice threadId="retired" turnId="turn0" providerId="claude" notice={NOTICE} /><ThreadTurnEndNotice threadId="root" turnId="turn" providerId="claude" notice={NOTICE} /></>);

    expect(screen.getAllByRole("button", { name: "Retry", hidden: true })).toHaveLength(2);
    const regions = screen.getAllByRole("status", { hidden: true });
    expect(regions).toHaveLength(1);
    expect(regions[0]).toHaveTextContent("Replay stopped");
    cleanup();
    dispose();
  });

  it("hands keyboard focus from Retry to the Retry that returns when the restarted run fails again", async () => {
    const { client, dispose, finish } = await setup();
    const user = userEvent.setup();
    const first = render(<ThreadTurnEndNotice threadId="root" turnId="turn" providerId="claude" notice={NOTICE} />);
    act(() => screen.getByRole("button", { name: "Retry" }).focus());
    await user.keyboard("{Enter}");
    // The notice becomes the restarting one; Retry is disabled but keeps focus.
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();

    // The failed thread is cleared as the restart begins, so its notice is gone before the replacement appears.
    first.unmount();
    expect(document.body).toHaveFocus();
    await finish({ ...status, rootThreadId: "root2", threadIds: ["root2"], generation: 2, error: null });
    act(() => { client.handlePush("replay.status", { ...stopped, rootThreadId: "root2", threadIds: ["root2"], generation: 2 }); });
    render(<ThreadTurnEndNotice threadId="root2" turnId="turn2" providerId="claude" notice={NOTICE} />);
    const retry = screen.getByRole("button", { name: "Retry" });
    expect(retry).toBeEnabled();
    expect(retry).toHaveFocus();
    cleanup();
    dispose();
  });

  it("leaves focus alone when it was not on Retry, or has moved since", async () => {
    const { client, dispose, finish } = await setup();
    const user = userEvent.setup();
    const first = render(<ThreadTurnEndNotice threadId="root" turnId="turn" providerId="claude" notice={NOTICE} />);
    // A click that never focused Retry, as a pointer on a platform that does not focus buttons.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    first.unmount();
    await finish({ ...status, rootThreadId: "root2", threadIds: ["root2"], generation: 2, error: null });
    act(() => { client.handlePush("replay.status", { ...stopped, rootThreadId: "root2", threadIds: ["root2"], generation: 2 }); });
    const second = render(<ThreadTurnEndNotice threadId="root2" turnId="turn2" providerId="claude" notice={NOTICE} />);
    expect(screen.getByRole("button", { name: "Retry" })).not.toHaveFocus();

    // Focus was on Retry, but the reader moved to another control before the run failed again.
    act(() => screen.getByRole("button", { name: "Retry" }).focus());
    await user.keyboard("{Enter}");
    second.unmount();
    const elsewhere = render(<input aria-label="Elsewhere" />);
    act(() => screen.getByLabelText("Elsewhere").focus());
    act(() => { client.handlePush("replay.status", { ...stopped, rootThreadId: "root2", threadIds: ["root2"], generation: 3 }); });
    render(<ThreadTurnEndNotice threadId="root2" turnId="turn3" providerId="claude" notice={NOTICE} />);
    expect(screen.getByLabelText("Elsewhere")).toHaveFocus();
    elsewhere.unmount();
    cleanup();
    dispose();
  });
});
