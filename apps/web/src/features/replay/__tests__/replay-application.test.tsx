// @vitest-environment jsdom
import { mockTransport } from "@/__tests__/mocks/transport";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createMockMessage, createMockThread, createMockWorkspace } from "@mcode/contracts/testing";
import type { ReplayStatus } from "@mcode/contracts/models/replay";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useThreadStore } from "@/stores/threadStore";
import { createEmptyThreadRecord } from "@/stores/thread-record";
import { useNow } from "@/features/subagents/live-duration";
import { installReplayClient } from "../replay-application";
import { createReplayClient } from "../replay-client";
import { useSidebarModel } from "@/features/projects/sidebar/use-sidebar-model";
import { useSettingsStore } from "@/stores/settingsStore";
import { createAgentModelState, type AgentTurn } from "@mcode/contracts/compat/agent-model";
import { CanonicalAgentProgressRecoverySchema } from "@mcode/contracts/models/canonical-agent-progress";
import { useConnectionStore } from "@/stores/connectionStore";
import { resetThreadStoreForTests } from "@/stores/thread-store-test-utils";
import { useChatViewState } from "@/features/conversation/messages/chat-view/useChatViewState";
import { useThreadSubscriptionReconciler } from "@/features/conversation/subscriptions/useThreadSubscriptionReconciler";
import { useMessageListData } from "@/features/conversation/messages/useMessageListData";

vi.mock("@/transport", async (original) => ({
  ...await original<typeof import("@/transport")>(), getTransport: () => mockTransport,
}));

const status: ReplayStatus = {
  fixtureId: "fixture", title: "Recording", rootThreadId: "root", threadIds: ["root", "child"],
  generation: 1, cursor: 3, eventCount: 10, offsetMs: 1_000, durationMs: 60_000, playing: false,
  speed: 2, loop: null, replayTime: "2000-01-01T00:00:01.000Z", error: null,
};

afterEach(() => { cleanup(); vi.useRealTimers(); });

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
      attemptOf: null, providerIdentities: [], startedAt: status.replayTime, providerStartedAt: null,
      ending: null, endedAt: running ? null : status.replayTime, createdAt: status.replayTime, updatedAt: status.replayTime,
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

it("freezes a replay child's live clock while a normal thread follows wall time", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  const client = createReplayClient(async () => [status]);
  const dispose = installReplayClient(client);
  await client.connect();
  function Clocks() {
    const child = useNow(true, "child");
    const normal = useNow(true, "normal");
    return <><output aria-label="Child clock">{child}</output><output aria-label="Normal clock">{normal}</output></>;
  }
  render(<Clocks />);
  act(() => vi.advanceTimersByTime(5_000));
  expect(screen.getByLabelText("Child clock")).toHaveTextContent("946684801000");
  expect(screen.getByLabelText("Normal clock")).toHaveTextContent("1767225605000");
  act(() => client.handlePush("replay.status", { ...status, playing: true }));
  act(() => vi.advanceTimersByTime(2_000));
  expect(screen.getByLabelText("Child clock")).toHaveTextContent("946684805000");
  expect(screen.getByLabelText("Normal clock")).toHaveTextContent("1767225607000");
  cleanup();
  dispose();
});
