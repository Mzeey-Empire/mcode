import { describe, expect, it } from "vitest";
import type { ToolCall } from "@/transport/types";
import { expandTranscriptNarrative } from "../../messages/transcript-narrative-items";
import { createTranscriptItemProjector } from "../../messages/virtual-items";
import type { ThoughtSegment } from "../types";

const ANSWER = "The cache is rebuilt on every start.";
const currentTurn = { threadId: "thread", executionId: "run", messageId: "answer", responseKey: "reply" };

function tool(toolName: string, isComplete: boolean): ToolCall {
  return { id: toolName, toolName, toolInput: {}, output: "", isComplete, isError: false, startedAt: 1200 };
}

function showsAnswer(input: { segments: ThoughtSegment[]; toolCalls?: ToolCall[]; streamingText?: string }): { asResponse: number; asNarration: number } {
  const items = createTranscriptItemProjector()({
    messages: [], currentTurn, agentDisplayState: { phase: "streaming" }, agentStartTime: 1000,
    streamingText: input.streamingText ?? ANSWER, toolCalls: input.toolCalls ?? [], thoughtSegments: input.segments,
  });
  // Narration that began before streaming answer text folds under the header, so open it to count every row.
  const rows = expandTranscriptNarrative(items, {}, new Set(["turn-header:live-work-fold:run"]), currentTurn);
  const count = (text: string) => text.split(ANSWER).length - 1;
  return {
    asResponse: rows.reduce((sum, row) => sum + (row.type === "message" ? count(row.message.content) : 0), 0),
    asNarration: rows.reduce((sum, row) => sum + (row.type === "narrative-row" && row.item.type === "thought" ? count(row.item.segment.text) : 0), 0),
  };
}

const open: ThoughtSegment = { text: ANSWER, startedAt: 1100 };
const closed: ThoughtSegment = { text: ANSWER, startedAt: 1100, endedAt: 1150 };

describe("the live answer shows exactly once", () => {
  // One predicate decides both the response row and the narration rows, so no state shows the text twice or not at all.
  it.each([
    ["an open segment with no tool", { segments: [open] }, "response"],
    ["a closed segment with no tool", { segments: [closed] }, "narration"],
    // The store closes the open segment as a tool starts, so a closed segment is what a running tool sits beside.
    ["a closed segment while a tool runs", { segments: [closed], toolCalls: [tool("Read", false)] }, "narration"],
    ["an open segment while a task list runs", { segments: [open], toolCalls: [tool("TodoWrite", false)] }, "response"],
    ["an open segment after a tool finished", { segments: [open], toolCalls: [tool("Read", true)] }, "response"],
    ["an open segment the provider marked as narration", { segments: [{ ...open, isExplicitNonFinal: true }] }, "narration"],
    ["text followed by reasoning", { segments: [closed, { text: "Thinking", startedAt: 1160, kind: "reasoning" }] }, "narration"],
    ["a closed segment with later buffered text", { segments: [closed], streamingText: `${ANSWER} Then more.` }, "narration"],
  ] as const)("%s", (_name, input, shownAs) => {
    const { asResponse, asNarration } = showsAnswer({ ...input, segments: [...input.segments] } as Parameters<typeof showsAnswer>[0]);
    expect(asResponse + asNarration).toBe(1);
    expect(shownAs === "response" ? asResponse : asNarration).toBe(1);
  });
});
