import { createAgentModelState, type AgentItem } from "@mcode/contracts/compat/agent-model";
import { createMockMessage } from "@mcode/contracts/testing";
import type { ReplayStatus } from "@mcode/contracts/models/replay";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { ReplayClock } from "@/features/replay/replay-clock";
import { useDevThreadTools } from "@/stores/dev-thread-tools";
import { patchThreadRecord } from "@/stores/thread-record";
import { resetThreadStoreForTests } from "@/stores/thread-store-test-utils";
import { useThreadStore } from "@/stores/threadStore";
import { isWorkFoldOpen } from "../transcript-narrative-items";
import { TranscriptItemRenderer } from "../timeline/TranscriptItemRenderer";
import { useMessageListData } from "../useMessageListData";
import { useMessageListItems } from "../useMessageListItems";

const THREAD = "replayed-settled-thread";
const TURN = "replayed-settled-turn";
const STARTED = Date.parse("2026-08-11T12:00:03.000Z");
const ENDED = Date.parse("2026-08-11T12:00:40.000Z");

const status = (offsetMs: number, playing = true): ReplayStatus => ({
  fixtureId: "fixture", title: "Recording", rootThreadId: THREAD, threadIds: [THREAD],
  generation: 1, cursor: 0, eventCount: 10, offsetMs, durationMs: 9_000, playing, speed: 1, loop: null, error: null,
});

/**
 * The replay sat paused after its first two seconds, so the turn took 37s of wall time while the transport
 * moved from 0:02 to 0:09. The recording is 9s long, so no label may read longer than that.
 */
function installReplay(): void {
  const clock = new ReplayClock();
  clock.observe(status(0), STARTED - 2_000);
  clock.observe(status(2_000), STARTED);
  clock.observe(status(2_000, false), STARTED + 500);
  clock.observe(status(9_000), ENDED);
  useWorkspaceStore.setState({ activeThreadId: THREAD });
  useDevThreadTools.setState({ threads: new Map([[THREAD, {
    sidebarVisible: true, generation: 1, playing: true, position: 9_000,
    now: () => clock.now(), stamp: (wallMs) => clock.offsetAt(wallMs), reached: (wallMs) => clock.reached(wallMs), Toolbar: () => null, retryTurn: async () => {}, failure: { cause: null, retries: 0, failedAt: null },
  }]]) });
}

/** The rows MessageList builds from the store, each drawn by the renderer the app uses. */
function Transcript() {
  const data = useMessageListData(THREAD);
  const { items } = useMessageListItems({ ...data, expandedFolds: new Set(), expandedGroups: new Set() });
  return (
    <>
      {items.map((item) => item.type === "work-fold" || item.type === "turn-meta-line" ? (
        <TranscriptItemRenderer key={item.key} item={item} expanded={isWorkFoldOpen(item, new Set())} onToggleGroup={() => {}}
          currentTurnMessageIdByThread={data.currentTurnMessageIdByThread} threadId={THREAD} showParentAgentProvenance={false} />
      ) : null)}
    </>
  );
}

/** A turn that ran one tool and answered, settled in the canonical state at the recorded wall times. */
function settleTurn(): void {
  const startedAt = new Date(STARTED).toISOString();
  const endedAt = new Date(ENDED).toISOString();
  const answer = createMockMessage({ id: "answer", role: "assistant", thread_id: THREAD, content: "Done.", timestamp: endedAt, sequence: 1 });
  const state = createAgentModelState();
  state.turns[TURN] = {
    id: TURN, threadId: THREAD, status: "Completed", trigger: { kind: "user" }, permissionMode: "full", approvalReviewMode: "manual",
    approvalReviewReason: "manual-requested", attemptOf: null, providerIdentities: [], startedAt, providerStartedAt: startedAt, ending: null,
    endedAt, createdAt: startedAt, updatedAt: endedAt,
  };
  const item = (id: string, kind: AgentItem["kind"], payload: Record<string, unknown>): AgentItem => ({
    id, threadId: THREAD, turnId: TURN, kind, providerIdentities: [], payload, createdAt: startedAt, updatedAt: endedAt,
  });
  state.items.answer = item("answer", "message", { projection: "message", message: answer });
  state.items.read = item("read", "tool-call", { projection: "toolCall", record: {
    id: "read", message_id: "answer", parent_tool_call_id: null, tool_name: "Read", input_summary: "{}", output_summary: "done",
    status: "completed", started_at: startedAt, completed_at: endedAt, sort_order: 0,
  } });
  act(() => useThreadStore.setState({
    records: patchThreadRecord(useThreadStore.getState().records, THREAD, (record) => ({ messages: [answer], canonicalAgent: { ...record.canonicalAgent, state } })),
  }));
}

beforeEach(() => {
  vi.useFakeTimers();
  resetThreadStoreForTests({ currentThreadId: THREAD });
  useThreadStore.setState({ loadNarrativeForMessage: async () => {} });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useDevThreadTools.setState({ threads: new Map(), projects: new Set() });
  useWorkspaceStore.setState({ activeThreadId: null });
  resetThreadStoreForTests();
});

describe("a settled turn's label, built from the store as the app builds it", () => {
  it("counts the replay's transport time, not the wall time the turn took", async () => {
    installReplay();
    const view = render(<Transcript />);
    settleTurn();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(view.container.textContent).toContain("Worked for 7s");
  });

  it("stays wall time in a live thread", async () => {
    const view = render(<Transcript />);
    settleTurn();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(view.container.textContent).toContain("Worked for 37s");
  });
});
