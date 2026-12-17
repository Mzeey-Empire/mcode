import { createMockMessage } from "@mcode/contracts/testing";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentTurn } from "@mcode/contracts/compat/agent-model";
import type { Message } from "@mcode/contracts/models/message";
import type { TurnOutcome } from "@mcode/contracts/models/turn-outcome";
import type { TurnRuntimePhase } from "@mcode/contracts/models/turn-runtime";
import { createEmptyThreadRecord } from "@/stores/thread-record";
import { resetThreadStoreForTests } from "@/stores/thread-store-test-utils";
import { useThreadStore } from "@/stores/threadStore";
import { shouldQueueActiveThreadSubmit } from "../../composer/submission/composer-submit-policy";
import { useMessageListData } from "../useMessageListData";
import { useMessageListItems } from "../useMessageListItems";
import { buildStableItems, type PersistedNarrativeRecordsByMessage } from "../virtual-items";
import { entry, seed } from "../../narrative/__tests__/subagent-fixtures";
import { useSubagentRosterStore } from "@/features/subagents/state/subagentRosterStore";
import { TranscriptItemRenderer } from "../timeline/TranscriptItemRenderer";

const THREAD = "lifecycle-thread";
const EXECUTION = "current-execution";
const NOW = "2026-01-01T00:00:00Z";

function answer(id: string, executionId: string): Message & { outcome: TurnOutcome; outcomeExecutionId: string } {
  return {
    ...createMockMessage({
      id,
      thread_id: THREAD,
      role: "assistant",
      content: "Saved answer",
      timestamp: NOW,
      sequence: 1,
    }),
    outcome: "interrupted",
    outcomeExecutionId: executionId,
  };
}

function canonicalTurn(status: AgentTurn["status"], trigger: AgentTurn["trigger"]): AgentTurn {
  return {
    id: "canonical-turn", threadId: THREAD, status, trigger, permissionMode: "full",
    approvalReviewMode: "manual", approvalReviewReason: "manual-requested", attemptOf: null,
    executionId: "00000000-0000-4000-8000-000000000042",
    providerIdentities: [], startedAt: NOW, providerStartedAt: null, ending: null, endedAt: null, createdAt: NOW, updatedAt: NOW,
  };
}

const NO_FOLDS = new Set<string>();

/** Gives every saved answer one tool so each settled turn earns a work fold. */
function oneToolPerAnswer(messages: readonly Message[]): PersistedNarrativeRecordsByMessage {
  return Object.fromEntries(messages.map((message) => [message.id, {
    approvals: [], hooks: [], thoughts: [],
    tools: [{
      id: `${message.id}-tool`, message_id: message.id, parent_tool_call_id: null, tool_name: "Read",
      input_summary: "", output_summary: "", status: "completed", started_at: NOW, completed_at: NOW, sort_order: 0,
    }],
  }]));
}

function useLifecycle() {
  const data = useMessageListData(THREAD);
  const { items } = useMessageListItems({ ...data, expandedFolds: NO_FOLDS, expandedGroups: NO_FOLDS });
  const running = useThreadStore((state) => state.runningThreadIds.has(THREAD));
  const rows = buildStableItems(data.messages, undefined, undefined, {
    threadId: THREAD, messageId: data.currentTurnMessageId, executionId: data.turnExecutionId ?? undefined,
  }, oneToolPerAnswer(data.messages), data.turnSummariesByMessageId, data.agentDisplayState);
  return { data, items, running, folds: rows.filter((row) => row.type === "work-fold") };
}

function timelineOrder(items: ReturnType<typeof useMessageListItems>["items"]) {
  return items.map((item) => {
    if (item.type === "message") return `message:${item.message.id}`;
    if (item.type === "narrative-row") return `narrative:${item.item.type}`;
    if (item.type === "work-fold" || item.type === "turn-meta-line") return `${item.type}:${item.messageId}`;
    return item.type;
  });
}

afterEach(() => {
  cleanup();
  resetThreadStoreForTests();
});

describe("one lifecycle for the current turn", () => {
  it("keeps a parent turn's recovered anchors in the work stream until the turn ends", () => {
    const record = createEmptyThreadRecord();
    record.messages = [answer("recovered-anchor", EXECUTION)];
    record.turnExecutionId = EXECUTION;
    record.runtimePhase = "running";
    record.canonicalAgent.state.turns["canonical-turn"] = {
      ...canonicalTurn("Running", { kind: "user" }), executionId: EXECUTION,
    };
    record.canonicalAgent.state.items.recovery = {
      id: "recovery", threadId: THREAD, turnId: "canonical-turn", kind: "reasoning",
      payload: { projection: "narrativeRecovery", narrative: { record: { message_id: "recovered-anchor" } } },
      providerIdentities: [], createdAt: NOW, updatedAt: NOW,
    };
    resetThreadStoreForTests({ records: new Map([[THREAD, record]]) });
    seed([entry("working-child", { sourceMessageId: "recovered-anchor" })]);
    const roster = useSubagentRosterStore.getState().loads.get("parent")!;
    useSubagentRosterStore.setState({ loads: new Map([[THREAD, roster]]) });
    const { result } = renderHook(() => {
      const data = useMessageListData(THREAD);
      return useMessageListItems({ ...data, expandedFolds: NO_FOLDS, expandedGroups: NO_FOLDS });
    });
    expect([...result.current.stillRunningIds]).toEqual([]);
    act(() => useThreadStore.setState({ records: new Map([[THREAD, {
      ...record, runtimePhase: "completed", canonicalAgent: {
        ...record.canonicalAgent, state: { ...record.canonicalAgent.state, turns: {
          "canonical-turn": { ...canonicalTurn("Completed", { kind: "user" }), executionId: EXECUTION, endedAt: NOW },
        } },
      },
    }]]) }));
    expect([...result.current.stillRunningIds]).toEqual(["call:working-child"]);
    act(() => seed([]));
  });

  it("names a subagent under Still running as soon as the answer settles, and keeps the generic line for unknown work", () => {
    const record = createEmptyThreadRecord();
    record.messages = [answer("current-answer", EXECUTION)];
    record.currentTurnMessageId = "current-answer";
    resetThreadStoreForTests({ records: new Map([[THREAD, record]]) });
    seed([entry("waiting-child", { sourceMessageId: "current-answer" })]);
    const parentRoster = useSubagentRosterStore.getState().loads.get("parent")!;
    useSubagentRosterStore.setState({ loads: new Map([[THREAD, parentRoster]]) });
    const { result, rerender } = renderHook(({ waiting }) => {
      const data = useMessageListData(THREAD);
      return useMessageListItems({ ...data, holdingSignals: { stopPending: false, compacting: false,
        ...(waiting ? { descendants: "running" as const } : {}) }, expandedFolds: NO_FOLDS, expandedGroups: NO_FOLDS });
    }, { initialProps: { waiting: true } });
    const indicator = () => result.current.items.find((item) => item.type === "narrative-indicator");
    expect([...result.current.stillRunningIds]).toEqual(["call:waiting-child"]);
    expect(result.current.items.some((item) => item.type === "still-running")).toBe(true);
    expect(indicator()).toBeUndefined();
    rerender({ waiting: false });
    expect([...result.current.stillRunningIds]).toEqual(["call:waiting-child"]);
    act(() => seed([]));
  });

  it("keeps the generic waiting line while no roster entry or command names what still runs", () => {
    const record = createEmptyThreadRecord();
    record.messages = [answer("current-answer", EXECUTION)];
    record.currentTurnMessageId = "current-answer";
    resetThreadStoreForTests({ records: new Map([[THREAD, record]]) });
    const { result } = renderHook(() => {
      const data = useMessageListData(THREAD);
      return useMessageListItems({ ...data, holdingSignals: { stopPending: false, compacting: false, descendants: "running" },
        expandedFolds: NO_FOLDS, expandedGroups: NO_FOLDS });
    });
    expect(result.current.items.some((item) => item.type === "still-running")).toBe(false);
    expect(result.current.items.find((item) => item.type === "narrative-indicator"))
      .toMatchObject({ status: { label: "Waiting on background work" } });
  });

  it("opens a tool-free provider continuation with its note as a tool row, then its wall time, then the answer", () => {
    const record = createEmptyThreadRecord();
    const saved = { ...answer("continuation-answer", EXECUTION), outcome: "completed" as const };
    const notice = createMockMessage({ id: "continuation-notice", thread_id: THREAD, role: "user",
      content: "Claude continued after a background task finished", sequence: 0, timestamp: NOW,
      systemNotice: { kind: "provider-turn", presentation: "timeline" } });
    record.messages = [notice, saved];
    record.canonicalAgent.state.turns["canonical-turn"] = {
      ...canonicalTurn("Completed", { kind: "user" }), executionId: EXECUTION,
      endedAt: "2026-01-01T00:00:03Z", updatedAt: "2026-01-01T00:00:03Z",
    };
    for (const message of [notice, saved]) record.canonicalAgent.state.items[message.id] = {
      id: message.id, threadId: THREAD, turnId: "canonical-turn", kind: "message",
      payload: { projection: "message", message }, providerIdentities: [], createdAt: NOW, updatedAt: NOW,
    };
    resetThreadStoreForTests({ records: new Map([[THREAD, record]]) });
    useThreadStore.setState({ loadNarrativeForMessage: async () => undefined });
    const { result } = renderHook(useLifecycle);
    expect(timelineOrder(result.current.items)).toEqual([
      "message:continuation-notice",
      "turn-meta-line:continuation-answer",
      "message:continuation-answer",
    ]);
    const rows = result.current.items.flatMap((item) => item.type === "message" || item.type === "turn-meta-line" ? [item] : []);
    const view = render(<>{rows.map((item) => <TranscriptItemRenderer key={item.key} item={item}
      currentTurnMessageIdByThread={{}} threadId={THREAD} showParentAgentProvenance={false} />)}</>);
    const text = view.container.textContent ?? "";
    const positions = ["Claude continued after a background task finished", "Worked for 3s", "Saved answer"].map((part) => text.indexOf(part));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
    expect(view.queryByRole("note")).toBeNull();
    expect(text).not.toMatch(/\bsteps?\b/);
  });

  it("settles a tool-free continuation's time label in the element and type style it ran in", () => {
    const rendered = (item: Parameters<typeof TranscriptItemRenderer>[0]["item"]) => (
      <TranscriptItemRenderer item={item} currentTurnMessageIdByThread={{}} threadId={THREAD} showParentAgentProvenance={false} />
    );
    const view = render(rendered({ key: "turn-header:live", type: "live-turn-header", startTime: Date.now() }));
    // Type and height live on the row, not the label or the focus-ring wrapper around it, so compare rows;
    // hover and focus styles belong to the running button only.
    const rowTypography = (label: HTMLElement) =>
      (label.closest("button, [data-testid='turn-meta-line']")?.className ?? "").split(/\s+/).filter((token) => token && !/^(outline-none|rounded-sm|transition-colors|group\/fold|hover:|focus-visible:)/.test(token)).sort();
    const runningRow = rowTypography(view.getByText(/^Working for /));
    view.rerender(rendered({ key: "turn-meta-line:settled", type: "turn-meta-line", messageId: "settled", durationMs: 3_000 }));
    expect(runningRow).toContain("text-body-small");
    expect(rowTypography(view.getByText("Worked for 3s"))).toEqual(runningRow);
    expect(view.container.querySelector(".font-mono")).toBeNull();
    expect(view.container.querySelector("[aria-hidden]")).toBeNull();
    expect(view.container.textContent).not.toMatch(/\bsteps?\b/);
  });

  it("folds a thought-only continuation under its wall time", () => {
    const saved = { ...answer("continuation-answer", EXECUTION), outcome: "completed" as const };
    const records: PersistedNarrativeRecordsByMessage = { [saved.id]: { approvals: [], hooks: [], tools: [], thoughts: [{
      id: "thought", message_id: saved.id, text: "Checking the background result", started_at: NOW, ended_at: NOW, sort_order: 0,
    }] } };
    const summaries = { [saved.id]: { counts: { steps: 0, thoughts: 1, subagents: 0 }, durationMs: 1_000, outcome: "completed" as const } };
    const rows = buildStableItems([saved], undefined, undefined, undefined, records, summaries);
    expect(rows.filter((row) => row.type === "work-fold" || row.type === "turn-meta-line"))
      .toMatchObject([{ key: "work-fold:continuation-answer", type: "work-fold", messageId: saved.id, durationMs: 1_000 }]);
    expect(rows.map((row) => row.type)).toEqual(["work-fold", "message"]);
  });

  it.each<TurnRuntimePhase>(["running", "finalizing"])("keeps %s active despite a stale saved outcome", (phase) => {
    const record = createEmptyThreadRecord();
    record.messages = [answer("previous-answer", "previous-execution"), answer("current-answer", EXECUTION)];
    record.currentTurnMessageId = "current-answer";
    resetThreadStoreForTests({ records: new Map([[THREAD, record]]) });
    useThreadStore.getState().applyThreadRuntimeSnapshot({ threadId: THREAD, turnExecutionId: EXECUTION, phase });
    const { result } = renderHook(useLifecycle);
    expect(result.current.running).toBe(true);
    expect(result.current.data.isAgentRunning).toBe(true);
    expect(shouldQueueActiveThreadSubmit(THREAD, false, null, false, "follow-up")).toBe(true);
    expect(result.current.folds.map((row) => [row.messageId, row.outcome]))
      .toEqual([["previous-answer", "interrupted"]]);
  });

  it("matches the current execution after reconnect even without a local response id", () => {
    const record = createEmptyThreadRecord();
    record.messages = [answer("current-answer", EXECUTION)];
    record.canonicalAgent.state.turns["canonical-turn"] = canonicalTurn("Interrupted", { kind: "user" });
    resetThreadStoreForTests({ records: new Map([[THREAD, record]]) });
    useThreadStore.getState().hydrateThreadRuntimes([{ threadId: THREAD, turnExecutionId: EXECUTION, phase: "running" }]);
    const { result } = renderHook(useLifecycle);
    expect(result.current.data.agentDisplayState).toEqual({ phase: "streaming" });
    expect(result.current.running).toBe(true);
    expect(result.current.folds).toEqual([]);
  });

  it("replaces a saved interrupted outcome with the current terminal decision", () => {
    const record = createEmptyThreadRecord();
    record.messages = [answer("current-answer", EXECUTION)];
    record.currentTurnMessageId = "current-answer";
    record.canonicalAgent.state.turns["canonical-turn"] = canonicalTurn("Running", { kind: "user" });
    resetThreadStoreForTests({ records: new Map([[THREAD, record]]) });
    useThreadStore.getState().applyThreadRuntimeSnapshot({ threadId: THREAD, turnExecutionId: EXECUTION, phase: "running" });
    const { result } = renderHook(useLifecycle);
    act(() => useThreadStore.getState().applyThreadRuntimeSnapshot({ threadId: THREAD, turnExecutionId: EXECUTION, phase: "cancelled" }));
    expect(result.current.running).toBe(false);
    expect(result.current.data.agentDisplayState).toEqual({ phase: "cancelled" });
    expect(result.current.folds.map((row) => row.outcome)).toEqual(["cancelled"]);
    expect(shouldQueueActiveThreadSubmit(THREAD, true, null, false, "follow-up")).toBe(false);
  });

  it.each(["Pending", "Running"] as const)("keeps a completed legacy turn over a %s canonical child", (status) => {
    const record = createEmptyThreadRecord();
    const localAnswer = { ...answer("local-answer", EXECUTION), content: "Completed local answer" };
    const canonicalAnswer = { ...answer("canonical-answer", "canonical-execution"), content: "Canonical streaming answer" };
    record.messages = [localAnswer];
    record.currentTurnMessageId = localAnswer.id;
    record.canonicalAgent.state.turns["canonical-turn"] = canonicalTurn(status, {
      kind: "child", sourceThreadId: "parent", sourceTurnId: "parent-turn",
    });
    record.canonicalAgent.state.items["canonical-answer"] = {
      id: "canonical-answer", threadId: THREAD, turnId: "canonical-turn", kind: "message",
      payload: { projection: "message", message: canonicalAnswer }, providerIdentities: [], createdAt: NOW, updatedAt: NOW,
    };
    act(() => {
      resetThreadStoreForTests({ records: new Map([[THREAD, record]]) });
      useThreadStore.getState().applyThreadRuntimeSnapshot({ threadId: THREAD, turnExecutionId: EXECUTION, phase: "completed" });
    });

    const { result } = renderHook(useLifecycle);

    expect(result.current.data.agentDisplayState).toEqual({ phase: "completed" });
    expect(result.current.data.isAgentRunning).toBe(false);
    expect(result.current.data.messages.map((message) => message.id)).toEqual(["local-answer"]);
    expect(result.current.data.streamingText).toBe("");
    expect(shouldQueueActiveThreadSubmit(THREAD, true, null, false, "follow-up")).toBe(false);
  });

  it("does not attach a previous canonical response to a new running execution", () => {
    const record = createEmptyThreadRecord();
    const previous = answer("previous-answer", "previous-execution");
    record.messages = [previous];
    record.canonicalAgent.state.turns["canonical-turn"] = canonicalTurn("Interrupted", { kind: "user" });
    record.canonicalAgent.state.items["previous-item"] = {
      id: "previous-item", threadId: THREAD, turnId: "canonical-turn", kind: "message",
      payload: { projection: "message", message: previous }, providerIdentities: [], createdAt: NOW, updatedAt: NOW,
    };
    resetThreadStoreForTests({ records: new Map([[THREAD, record]]) });
    useThreadStore.getState().applyThreadRuntimeSnapshot({ threadId: THREAD, turnExecutionId: EXECUTION, phase: "running" });
    const { result } = renderHook(useLifecycle);
    expect(result.current.data.currentTurnMessageId).toBe("");
    expect(result.current.data.currentTurnMessageIds).toBeUndefined();
    expect(result.current.data.agentDisplayState).toEqual({ phase: "streaming" });
    expect(result.current.folds.map((row) => [row.messageId, row.outcome]))
      .toEqual([["previous-answer", "interrupted"]]);
  });

  it("keeps a stale legacy text buffer out of an owning canonical child response", () => {
    const record = createEmptyThreadRecord();
    record.streaming = "Stale legacy parent buffer";
    record.responseTextIsStreaming = true;
    const childAnswer = answer("child-answer", "child-execution");
    record.canonicalAgent.state.turns["canonical-turn"] = canonicalTurn("Running", {
      kind: "child", sourceThreadId: "parent", sourceTurnId: "parent-turn",
    });
    record.canonicalAgent.state.items["child-answer"] = {
      id: "child-answer", threadId: THREAD, turnId: "canonical-turn", kind: "message",
      payload: { projection: "message", message: childAnswer }, providerIdentities: [], createdAt: NOW, updatedAt: NOW,
    };
    resetThreadStoreForTests({ records: new Map([[THREAD, record]]) });
    useThreadStore.getState().applyCanonicalReconnectRecoveries([{
      threadId: THREAD, mode: "snapshot",
      snapshot: { state: record.canonicalAgent.state, revision: { conversationRevision: 1, rosterRevision: 0 } },
    }]);
    const { result } = renderHook(useLifecycle);
    expect(useThreadStore.getState().records.get(THREAD)?.streaming).toBe("Stale legacy parent buffer");
    expect(result.current.data.streamingText).toBeUndefined();
    expect(result.current.data.responseTextIsStreaming).toBe(false);
    expect(result.current.items.filter((item) => item.type === "narrative-row" && item.item.type === "thought"))
      .toEqual([]);
    // The running child's saved answer is its response row, not narration, so completing keeps the row.
    const running = result.current.items.filter((item) => item.type === "message" && item.message.id === childAnswer.id);
    expect(running).toMatchObject([{ message: { content: "Saved answer" }, textIsStreaming: false }]);
    expect(result.current.data.isAgentRunning).toBe(true);

    const completed = structuredClone(record.canonicalAgent.state);
    completed.turns["canonical-turn"].status = "Completed";
    act(() => useThreadStore.getState().applyCanonicalReconnectRecoveries([{
      threadId: THREAD, mode: "snapshot",
      snapshot: { state: completed, revision: { conversationRevision: 2, rosterRevision: 0 } },
    }]));
    expect(result.current.data.messages).toEqual([childAnswer]);
    expect(result.current.data.streamingText).toBeUndefined();
    expect(result.current.data.responseTextIsStreaming).toBe(false);
    expect(result.current.data.isAgentRunning).toBe(false);
    expect(result.current.items.filter((item) => item.type === "message" && item.message.id === childAnswer.id))
      .toMatchObject([{ key: running[0]?.key, message: { content: "Saved answer" } }]);
  });

  it("uses the canonical child lifecycle when the provider owns its execution", () => {
    const record = createEmptyThreadRecord();
    const childAnswer = answer("child-answer", "child-execution");
    record.canonicalAgent.state.turns["canonical-turn"] = canonicalTurn("Running", {
      kind: "child", sourceThreadId: "parent", sourceTurnId: "parent-turn",
    });
    record.canonicalAgent.state.items["child-answer"] = {
      id: "child-answer", threadId: THREAD, turnId: "canonical-turn", kind: "message",
      payload: { projection: "message", message: childAnswer }, providerIdentities: [], createdAt: NOW, updatedAt: NOW,
    };
    record.canonicalAgent.state.items["child-read"] = {
      id: "child-read", threadId: THREAD, turnId: "canonical-turn", kind: "tool-call",
      payload: { projection: "codexChildToolCall", nativeItemId: "read", toolName: "Read", toolInput: { path: "README.md" } },
      providerIdentities: [], createdAt: NOW, updatedAt: NOW,
    };
    record.canonicalAgent.state.items["child-read-result"] = {
      id: "child-read-result", threadId: THREAD, turnId: "canonical-turn", kind: "tool-result",
      payload: { projection: "codexChildToolResult", nativeItemId: "read", output: "contents", isError: false },
      providerIdentities: [], createdAt: NOW, updatedAt: NOW,
    };
    resetThreadStoreForTests({ records: new Map([[THREAD, record]]) });
    useThreadStore.getState().applyCanonicalReconnectRecoveries([{
      threadId: THREAD, mode: "snapshot",
      snapshot: { state: record.canonicalAgent.state, revision: { conversationRevision: 1, rosterRevision: 0 } },
    }]);
    const { result } = renderHook(useLifecycle);
    expect(result.current.data.agentDisplayState).toEqual({ phase: "streaming" });
    expect(result.current.data.messages).toEqual([childAnswer]);
    expect(result.current.data.streamingText).toBeUndefined();
    expect(result.current.running).toBe(true);
    expect(shouldQueueActiveThreadSubmit(THREAD, false, null, false, "follow-up")).toBe(true);
    const finished = structuredClone(record.canonicalAgent.state);
    finished.turns["canonical-turn"].status = "Completed";
    act(() => useThreadStore.getState().applyCanonicalReconnectRecoveries([{
      threadId: THREAD, mode: "snapshot",
      snapshot: { state: finished, revision: { conversationRevision: 2, rosterRevision: 0 } },
    }]));
    act(() => useThreadStore.getState().applyThreadRuntimeSnapshot({
      threadId: THREAD, turnExecutionId: "child-execution", phase: "completed",
    }));
    expect(result.current.running).toBe(false);
    expect(result.current.data.agentDisplayState).toEqual({ phase: "completed" });
    expect(result.current.data.messages.map((message) => message.content)).toEqual(["Saved answer"]);
    expect(timelineOrder(result.current.items)).toEqual([
      "work-fold:child-answer",
      "message:child-answer",
    ]);
    expect(shouldQueueActiveThreadSubmit(THREAD, true, null, false, "follow-up")).toBe(false);
  });
});

describe("turn timing", () => {
  const TURN_START = "2026-01-01T00:00:00.000Z";

  function userTurn(status: AgentTurn["status"], endedAt: string | null): AgentTurn {
    return { ...canonicalTurn(status, { kind: "user" }), startedAt: TURN_START, endedAt, updatedAt: endedAt ?? TURN_START };
  }

  it("measures a settled user turn from the server's start to its end, not its first tool to its last", () => {
    const settled = { ...answer("settled-answer", "settled-execution"), outcome: "completed" as const };
    const record = createEmptyThreadRecord();
    record.messages = [settled];
    record.narrativeByMessage = { [settled.id]: { approvals: [], hooks: [], thoughts: [], tools: [{
      id: "read", message_id: settled.id, parent_tool_call_id: null, tool_name: "Read", input_summary: "", output_summary: "",
      status: "completed", started_at: "2026-01-01T00:00:40.000Z", completed_at: "2026-01-01T00:00:42.000Z", sort_order: 0,
    }] } };
    record.canonicalAgent.state.turns["canonical-turn"] = userTurn("Completed", "2026-01-01T00:01:40.000Z");
    record.canonicalAgent.state.items["settled-item"] = {
      id: "settled-item", threadId: THREAD, turnId: "canonical-turn", kind: "message",
      payload: { projection: "message", message: settled }, providerIdentities: [], createdAt: NOW, updatedAt: NOW,
    };
    resetThreadStoreForTests({ records: new Map([[THREAD, record]]) });

    const { result } = renderHook(useLifecycle);

    const fold = result.current.items.find((item) => item.type === "work-fold");
    expect(fold?.type === "work-fold" && fold.durationMs).toBe(100_000);
    expect(result.current.items.find((item) => item.type === "message" && item.message.id === settled.id))
      .toMatchObject({ turnCounts: { steps: 1, subagents: 0 } });
    expect(result.current.items.some((item) => item.type === "turn-meta-line")).toBe(false);
  });

  it("starts the live timer at the server's turn start, not the client's receive time", () => {
    const record = createEmptyThreadRecord();
    record.agentStartTime = Date.parse("2026-01-01T00:00:59.000Z");
    record.canonicalAgent.state.turns["canonical-turn"] = userTurn("Running", null);
    resetThreadStoreForTests({ records: new Map([[THREAD, record]]) });
    useThreadStore.getState().applyThreadRuntimeSnapshot({ threadId: THREAD, turnExecutionId: EXECUTION, phase: "running" });

    const { result } = renderHook(useLifecycle);

    expect(result.current.data.agentStartTime).toBe(Date.parse(TURN_START));
  });
});

describe("work fold presence", () => {
  const settled = { ...answer("settled-answer", "settled-execution"), outcome: "completed" as const };

  function foldKeys(records: PersistedNarrativeRecordsByMessage) {
    return buildStableItems([settled], undefined, undefined, undefined, records)
      .filter((row) => row.type === "work-fold").map((row) => row.key);
  }

  function thought(text: string, isFinalResponse: number) {
    return { id: `thought-${isFinalResponse}`, message_id: settled.id, text, started_at: NOW, ended_at: NOW, sort_order: 0, is_final_response: isFinalResponse };
  }

  it("omits the fold when the only thought is the answer itself", () => {
    expect(foldKeys({ [settled.id]: { tools: [], approvals: [], hooks: [], thoughts: [thought("Saved answer", 1)] } })).toEqual([]);
  });

  it("folds a thought that precedes the answer without a tool call", () => {
    expect(foldKeys({ [settled.id]: { tools: [], approvals: [], hooks: [], thoughts: [thought("Checking the README first.", 0)] } }))
      .toEqual(["work-fold:settled-answer"]);
  });
});
