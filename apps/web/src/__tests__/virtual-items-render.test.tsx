import { createMockMessage } from "@mcode/contracts/testing";
import { memo } from "react";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  createTranscriptItemProjector,
  type ChatVirtualItem,
} from "@/features/conversation/messages/virtual-items";
import type { ToolCall } from "@/transport/types";
import { expandTranscriptNarrative } from "@/features/conversation/messages/transcript-narrative-items";
import { TranscriptItemRenderer } from "@/features/conversation/messages/timeline/TranscriptItemRenderer";

const renderCounts = new Map<string, number>();

const Row = memo(function Row({ item }: { item: ChatVirtualItem }) {
  renderCounts.set(item.key, (renderCounts.get(item.key) ?? 0) + 1);
  return <div data-testid={item.key}>{item.type}</div>;
});

function ItemList({ items }: { items: readonly ChatVirtualItem[] }) {
  return (
    <>
      {items.map((item) => (
        <Row key={item.key} item={item} />
      ))}
    </>
  );
}

function makeToolCall(overrides: Partial<ToolCall> = {}): ToolCall {
  return {
    id: "tc-1",
    toolName: "Read",
    toolInput: {},
    output: "done",
    isError: false,
    isComplete: true,
    startedAt: 1,
    ...overrides,
  };
}

describe("virtual item render isolation", () => {
  it.each(["saved prose", "empty saved response"])("folds the running chunk after %s under one turn header", (saved) => {
    const project = createTranscriptItemProjector();
    const earlier = createMockMessage({ id: "fact", role: "assistant", thread_id: "thread-1", content: saved === "saved prose" ? "First paragraph" : "", sequence: 1 });
    const answer = createMockMessage({ id: "answer", role: "assistant", thread_id: "thread-1", content: "Second paragraph", sequence: 2 });
    const currentTurn = { threadId: "thread-1", executionId: "run", messageId: saved === "saved prose" ? "answer" : "fact", messageIds: ["fact", "answer"] };
    const items = project({
      messages: saved === "saved prose" ? [earlier, answer] : [earlier], currentTurn, agentDisplayState: { phase: "streaming" },
      agentStartTime: 1000, streamingText: "",
      thoughtSegments: [{ text: "Second paragraph", startedAt: 1500, endedAt: 1550, isExplicitNonFinal: true }],
      toolCalls: [makeToolCall({ id: "running", toolName: "Bash", toolInput: { command: "pwd" }, isComplete: false, startedAt: 1600 })],
    });
    const closed = expandTranscriptNarrative(items, {}, new Set(), currentTurn);
    const liveRow = closed.find((item) => item.type === "live-work-fold");
    expect(closed.filter((item) => item.type === "live-turn-header")).toHaveLength(1);
    expect(closed.filter((item) => item.type === "narrative-row" && item.item.type !== "thought")).toHaveLength(0);
    expect(liveRow).toMatchObject({ stepCount: 1 });
    const view = render(<>{closed.filter((item) => item.type === "live-turn-header" || item.type === "live-work-fold")
      .map((item) => <TranscriptItemRenderer key={item.key} item={item}
        currentTurnMessageIdByThread={{ "thread-1": "answer" }} threadId="thread-1" showParentAgentProvenance={false} />)}</>);
    expect(view.getAllByText(/^Working for /)).toHaveLength(1);
    expect(view.getByTestId("live-work-block").textContent).toContain("1 step");
    const opened = expandTranscriptNarrative(items, {}, new Set(liveRow ? [liveRow.key] : []), currentTurn);
    const commands = opened.filter((item) => item.type === "narrative-row" && item.item.type === "tool-group");
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ inLiveWork: true, item: { group: { calls: [{ id: "running" }] } } });
  });

  it("keeps one header above saved assistant facts until their turn settles", () => {
    const project = createTranscriptItemProjector();
    const user = createMockMessage({ id: "prompt", role: "user", thread_id: "thread-1", sequence: 1 });
    const earlier = createMockMessage({ id: "fact", role: "assistant", thread_id: "thread-1", sequence: 2, outcomeExecutionId: "run" });
    const answer = createMockMessage({ id: "answer", role: "assistant", thread_id: "thread-1", sequence: 3, outcomeExecutionId: "run" });
    const currentTurn = { threadId: "thread-1", executionId: "run", messageId: "answer", messageIds: ["fact", "answer"] };
    const base = {
      messages: [user, earlier, answer], currentTurn, toolCalls: [makeToolCall()], agentStartTime: 1000, streamingText: "",
      turnSummariesByMessageId: {
        fact: { counts: { steps: 10, thoughts: 0, subagents: 3 }, durationMs: 61000 },
        answer: { counts: { steps: 10, thoughts: 0, subagents: 3 }, durationMs: 69000 },
      },
    };
    const live = expandTranscriptNarrative(project({ ...base, agentDisplayState: { phase: "streaming" } }), {}, new Set(), currentTurn);
    const headers = (items: typeof live) => items.filter((item) => item.type === "live-turn-header" || item.type === "work-fold");
    expect(headers(live)).toHaveLength(1);
    expect(headers(live)[0]?.type).toBe("live-turn-header");
    expect(live.findIndex((item) => item.type === "live-turn-header")).toBe(1);
    expect(live.filter((item) => item.type === "turn-meta-line")).toHaveLength(0);
    const renderHeaders = (items: typeof live) => headers(items).map((item) => <TranscriptItemRenderer key={item.key} item={item}
      currentTurnMessageIdByThread={{ "thread-1": "answer" }} threadId="thread-1" showParentAgentProvenance={false} />);
    const view = render(<>{renderHeaders(live)}</>);
    expect(view.getAllByText(/^Working for /)).toHaveLength(1);
    const header = view.getByTestId("work-fold");
    const settled = expandTranscriptNarrative(project({ ...base, agentDisplayState: { phase: "completed" } }), {}, new Set(), currentTurn);
    expect(headers(settled)).toHaveLength(1);
    expect(settled.findIndex((item) => item.type === "work-fold")).toBe(1);
    expect(headers(settled)[0]).toMatchObject({ type: "work-fold", key: headers(live)[0]?.key, durationMs: 69000 });
    // The counts ride on the answer's action row, so a settled turn adds no row of its own and the live count rule matches.
    expect(settled.filter((item) => item.type === "turn-meta-line")).toHaveLength(0);
    expect(settled.find((item) => item.type === "message" && item.message.id === "answer")).toMatchObject({ turnCounts: { steps: 10, subagents: 3 } });
    view.rerender(<>{renderHeaders(settled)}</>);
    expect(view.queryAllByText(/^Working for /)).toHaveLength(0);
    expect(view.getAllByText("Worked for 1m 9s")).toHaveLength(1);
    expect(view.getByTestId("work-fold")).toBe(header);
    const nextTurn = { threadId: "thread-1", executionId: "next-run", messageId: "next", messageIds: ["next"] };
    const historical = project({ ...base, currentTurn: nextTurn, agentDisplayState: { phase: "streaming" } });
    expect(historical.filter((item) => item.type === "work-fold")).toHaveLength(2);
    expect(historical.filter((item) => item.type === "message" && item.turnCounts !== undefined)).toHaveLength(2);
  });

  it("puts You stopped in its final position on the first terminal render", () => {
    const projectTranscript = createTranscriptItemProjector();
    const user = createMockMessage({ id: "prompt", role: "user", thread_id: "thread-1", sequence: 1 });
    const answer = createMockMessage({ id: "answer", role: "assistant", thread_id: "thread-1", sequence: 2, outcome: "cancelled" });
    const input = {
      messages: [user, answer], toolCalls: [makeToolCall()],
      agentStartTime: 1000, streamingText: "",
      agentDisplayState: { phase: "cancelled" } as const,
      currentTurn: { threadId: "thread-1", messageId: "answer", responseKey: "response" },
      turnEndingsByMessageId: { answer: { turnId: "turn-1", providerId: "claude" as const, executionId: null,
        view: { foldLabel: "Stopped", notice: { style: "quiet" as const, title: "You stopped" } } } },
    };
    const position = (stopPending: boolean) => projectTranscript({ ...input,
      holdingSignals: { stopPending, compacting: false },
    }).filter((item) => item.type === "message" || item.type === "turn-end-notice" || item.type === "narrative-indicator")
      .map((item) => item.type === "message" ? `message:${item.message.id}` : item.type);
    expect(position(true)).toEqual(["message:prompt", "message:answer", "turn-end-notice"]);
    expect(position(false)).toEqual(["message:prompt", "message:answer", "turn-end-notice"]);
  });

  it("hands the live fold to the settled fold without moving the answer row", () => {
    const projectTranscript = createTranscriptItemProjector();
    const user = createMockMessage({ id: "prompt", role: "user", thread_id: "thread-1", sequence: 1 });
    const answer = createMockMessage({ id: "answer", role: "assistant", thread_id: "thread-1", sequence: 2, content: "Done" });
    const toolCalls = [makeToolCall({ id: "bad", isError: true }), makeToolCall({ id: "retry" })];
    const currentTurn = { threadId: "thread-1", messageId: "answer", responseKey: "response" };
    const base = { toolCalls, agentStartTime: 1000, streamingText: "Done", currentTurn };
    const answerIndex = (items: readonly ChatVirtualItem[]) => items.findIndex((item) => item.type === "message" && item.message.role === "assistant");

    const live = projectTranscript({ ...base, messages: [user], agentDisplayState: { phase: "streaming" } });
    const settled = projectTranscript({ ...base, messages: [user, answer], agentDisplayState: { phase: "completed" } });

    expect(live.map((item) => item.type)).toContain("live-work-fold");
    expect(settled.map((item) => item.type)).not.toContain("live-work-fold");
    expect(settled.find((item) => item.type === "work-fold")).toMatchObject({ attentionCalls: [{ id: "bad", failed: true }] });
    expect(settled[answerIndex(settled)]?.key).toBe(live[answerIndex(live)]?.key);
  });

  it("re-renders only the typing row when final-response text changes", () => {
    renderCounts.clear();
    const projectTranscript = createTranscriptItemProjector();
    const toolCalls = [makeToolCall()];
    const hooks = [] as const;
    const thoughts = [] as const;
    const currentTurn = {
      threadId: "thread-1",
      responseKey: "turn-response:thread-1:typing",
    };
    const messages = [
      createMockMessage({ id: "user-1", role: "user", content: "Prompt", sequence: 1, thread_id: "thread-1" }),
      createMockMessage({ id: "assistant-1", role: "assistant", sequence: 2, content: "Settled response", thread_id: "thread-1" }),
    ];
    const firstItems = projectTranscript({
      messages,
      toolCalls,
      agentDisplayState: { phase: "streaming" },
      agentStartTime: 1000,
      streamingText: "first streamed answer",
      hooks,
      thoughtSegments: thoughts,
      currentTurn,
    });
    const { rerender } = render(<ItemList items={firstItems} />);

    const secondItems = projectTranscript({
      messages,
      toolCalls,
      agentDisplayState: { phase: "streaming" },
      agentStartTime: 1000,
      streamingText: "second streamed answer",
      hooks,
      thoughtSegments: thoughts,
      currentTurn,
    });
    rerender(<ItemList items={secondItems} />);

    expect(renderCounts.get("narrative-flow")).toBe(1);
    expect(renderCounts.get("narrative-indicator")).toBe(1);
    expect(renderCounts.get("turn-response:thread-1:typing")).toBe(2);
  });
});
