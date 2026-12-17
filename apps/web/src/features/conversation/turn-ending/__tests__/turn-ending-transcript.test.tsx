import { createMockMessage } from "@mcode/contracts/testing";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentModelState, type AgentModelState, type AgentTurn, type AgentTurnEnding } from "@mcode/contracts/compat/agent-model";
import { type Message } from "@mcode/contracts/models/message";
import { createEmptyThreadRecord } from "@/stores/thread-record";
import { resetThreadStoreForTests } from "@/stores/thread-store-test-utils";
import { useThreadStore } from "@/stores/threadStore";
import { useDevThreadTools, type DevThreadTools } from "@/stores/dev-thread-tools";
import { useMessageListData } from "../../messages/useMessageListData";
import { useMessageListItems } from "../../messages/useMessageListItems";

const THREAD = "ending-transcript-thread";
const NO_FOLDS = new Set<string>();
const at = (second: number) => new Date(Date.UTC(2026, 9, 11, 12, 0, second)).toISOString();
const FAILED: AgentTurnEnding = { outcome: "errored", failure: { kind: "fatal", provider: "codex", message: "boom" } };

function message(id: string, role: "user" | "assistant", second: number): Message {
  return createMockMessage({
    id,
    thread_id: THREAD,
    role,
    content: id,
    timestamp: at(second),
    sequence: second,
  });
}

function turn(id: string, second: number, fields: Partial<AgentTurn>): AgentTurn {
  return {
    id, threadId: THREAD, status: "Completed", trigger: { kind: "user" }, permissionMode: "full",
    approvalReviewMode: "manual", approvalReviewReason: "manual-requested", attemptOf: null, providerIdentities: [],
    startedAt: at(second), providerStartedAt: at(second), endedAt: at(second + 5), ending: null,
    createdAt: at(second), updatedAt: at(second + 5), ...fields,
  };
}

/** Loads persisted messages and canonical turns the way a reload does: a record plus a canonical snapshot. */
function hydrate(messagesByTurn: Record<string, Message[]>, turns: AgentTurn[]) {
  const state: AgentModelState = createAgentModelState();
  for (const value of turns) state.turns[value.id] = value;
  for (const [turnId, messages] of Object.entries(messagesByTurn)) {
    for (const value of messages) {
      state.items[`item-${value.id}`] = {
        id: `item-${value.id}`, threadId: THREAD, turnId, kind: "message", providerIdentities: [],
        payload: { projection: "message", message: value }, createdAt: value.timestamp, updatedAt: value.timestamp,
      };
    }
  }
  const record = createEmptyThreadRecord();
  record.messages = Object.values(messagesByTurn).flat();
  resetThreadStoreForTests({ records: new Map([[THREAD, record]]) });
  act(() => useThreadStore.getState().applyCanonicalReconnectRecoveries([{
    threadId: THREAD, mode: "snapshot", snapshot: { state, revision: { conversationRevision: 1, rosterRevision: 0 } },
  }]));
}

function useTranscript() {
  const data = useMessageListData(THREAD);
  const { items } = useMessageListItems({ ...data, expandedFolds: NO_FOLDS, expandedGroups: NO_FOLDS });
  return items.flatMap((item) => {
    if (item.type === "message") return [`message:${item.message.id}`];
    if (item.type === "turn-end-notice") return [`notice:${item.messageId}:${item.notice.title}`];
    // A running turn's prose stays on the live narrative tape instead of becoming a message row.
    if (item.type === "narrative-row" && item.item.type === "thought") return [`prose:${item.item.segment.text}`];
    return [];
  });
}

afterEach(() => {
  cleanup();
  useDevThreadTools.setState({ threads: new Map() });
  resetThreadStoreForTests();
});

describe("turn endings in the reloaded transcript", () => {
  it("shows a retried turn once, with only the latest attempt's answer and notice", () => {
    hydrate(
      { t1: [message("u1", "user", 0), message("a1", "assistant", 1)], "t1-retry": [message("u1-retry", "user", 10), message("a1-retry", "assistant", 11)] },
      [turn("t1", 0, { status: "Errored", ending: FAILED }), turn("t1-retry", 10, { status: "Errored", ending: FAILED, attemptOf: "t1" })],
    );

    const { result } = renderHook(useTranscript);

    expect(result.current).toEqual([
      "message:u1",
      "message:a1-retry",
      "notice:a1-retry:The provider couldn't finish this turn",
    ]);
  });

  it.each(["Completed", "Running"] as const)("shows a resumed turn's prompt once with only the %s attempt and no notice", (status) => {
    const continuation = { ...message("c1", "user", 10), content: "Continue the task.", is_internal: true };
    hydrate(
      { t1: [message("u1", "user", 0), message("a1", "assistant", 1)], "t1-resume": [continuation, message("a2", "assistant", 11)] },
      [
        turn("t1", 0, { status: "Interrupted", ending: { outcome: "interrupted", cause: "app_closed" } }),
        turn("t1-resume", 10, { status, attemptOf: "t1", ...(status === "Running" ? { endedAt: null } : {}) }),
      ],
    );

    const { result } = renderHook(useTranscript);

    // A running turn's saved prose is its response row, as the completed one's is; it is not demoted to narration.
    expect(result.current).toEqual(["message:u1", "message:a2"]);
  });

  it("offers Resume under an interrupted turn's partial answer", () => {
    hydrate(
      { t1: [message("u1", "user", 0), message("a1", "assistant", 1)] },
      [turn("t1", 0, { status: "Interrupted", ending: { outcome: "interrupted", cause: "provider_exited" } })],
    );

    const { result } = renderHook(useTranscript);

    expect(result.current).toEqual(["message:u1", "message:a1", "notice:a1:Interrupted"]);
  });

  describe("a first turn that failed before its provider started", () => {
    const unstarted = () => hydrate(
      { t1: [message("u1", "user", 0)] },
      [turn("t1", 0, { status: "Errored", ending: FAILED, providerStartedAt: null })],
    );

    it("stays hidden for a thread whose startup trail reports it", () => {
      unstarted();
      expect(renderHook(useTranscript).result.current).toEqual(["message:u1"]);
    });

    it("shows its failure under the prompt for a replayed recording, which has no startup trail", () => {
      unstarted();
      const tools = { sidebarVisible: true, generation: 1, playing: false, position: 0, now: () => 0, stamp: (ms: number) => ms,
        reached: () => true, Toolbar: () => null, retryTurn: async () => {}, failure: { cause: null, retries: 0, failedAt: null } } satisfies DevThreadTools;
      act(() => useDevThreadTools.setState({ threads: new Map([[THREAD, tools]]) }));
      expect(renderHook(useTranscript).result.current).toEqual(["message:u1", "notice:u1:The provider couldn't finish this turn"]);
    });
  });

  it("keeps a Mcode stop's attribution after reload", () => {
    hydrate(
      { t1: [message("u1", "user", 0)] },
      [turn("t1", 0, { status: "Cancelled", ending: { outcome: "cancelled", stop: { by: "mcode", reason: "approval_unanswerable" } } })],
    );

    const { result } = renderHook(useTranscript);

    expect(result.current).toEqual(["message:u1", "notice:u1:Stopped by Mcode"]);
  });
});
