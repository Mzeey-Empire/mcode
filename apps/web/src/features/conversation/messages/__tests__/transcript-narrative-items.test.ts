import { createMockMessage } from "@mcode/contracts/testing";
import { describe, expect, it } from "vitest";
import { CONTEXT_COMPACTED_NOTICE, type Message } from "@mcode/contracts/models/message";
import { PLAN_ANSWER_MESSAGE_PREFIX } from "@mcode/contracts/models/plan-questions";
import type { ToolCall } from "@/transport/types";
import { expandTranscriptNarrative, expandTranscriptToolGroups, foldRowKeys, isWorkFoldOpen, toolCallDisclosureKey } from "../transcript-narrative-items";
import type { MessageListItem } from "../message-list-virtualization";
import { createTranscriptItemProjector, type ChatVirtualItem, type PersistedNarrativeRecords, type TranscriptProjectionInput } from "../virtual-items";

describe("foldRowKeys", () => {
  const row = (key: string, extra: object = {}) => ({ type: "narrative-row", key, item: { type: "thought" }, index: 0, ...extra }) as unknown as MessageListItem;
  const at = (type: string, key: string, extra: object = {}) => ({ type, key, ...extra }) as unknown as MessageListItem;

  it("groups the rows an open fold put under it, and stops at the answer", () => {
    const items = [at("work-fold", "fold:a1"), row("r1"), at("tool-row", "t1"), at("fold-note", "n1"), at("message", "a1"), at("work-fold", "fold:a2"), row("r2")];
    expect(foldRowKeys(items)).toEqual(new Map([["fold:a1", ["r1", "t1", "n1"]], ["fold:a2", ["r2"]]]));
  });

  it("leaves a closed fold out, and keeps live-row work with the live row", () => {
    const items = [at("work-fold", "fold:a1"), at("message", "a1"), at("live-turn-header", "head"), row("early"), row("later", { inLiveWork: true }), at("live-work-fold", "live")];
    expect(foldRowKeys(items)).toEqual(new Map([["head", ["early"]]]));
  });
});

describe("transcript narrative rows", () => {
  it("streams prose as the response row, demotes it to narration when a step starts, and settles the answer under the same key", () => {
    const currentTurn = { threadId: "thread", executionId: "run", messageId: "answer", responseKey: "reply" };
    const input: TranscriptProjectionInput = {
      messages: [], currentTurn, agentDisplayState: { phase: "streaming" }, agentStartTime: 1000,
      streamingText: "Checking the files", toolCalls: [],
      thoughtSegments: [{ text: "Checking the files", startedAt: 1100 }],
    };
    const project = createTranscriptItemProjector();
    const rows = (value: TranscriptProjectionInput) => expandTranscriptNarrative(project(value), {}, new Set(), currentTurn);
    const streaming = rows(input);
    expect(streaming.find((row) => row.type === "message")).toMatchObject({ key: "reply", message: { content: "Checking the files" } });
    expect(streaming.some((row) => row.type === "narrative-row" && row.item.type === "thought")).toBe(false);
    // A tool start closes the open segment, as the store does.
    const following = rows({
      ...input, thoughtSegments: [{ text: "Checking the files", startedAt: 1100, endedAt: 1150 }],
      toolCalls: [{ id: "read", toolName: "Read", toolInput: {}, output: "", isComplete: false, isError: false, startedAt: 1200 }],
    });
    expect(following.some((row) => row.type === "message")).toBe(false);
    expect(following.find((row) => row.type === "narrative-row" && row.item.type === "thought"))
      .toMatchObject({ item: { type: "thought", segment: { text: "Checking the files" } } });
    const settled = rows({ ...input, messages: [createMockMessage({ id: "answer", thread_id: "thread", role: "assistant", content: "Checking the files" })], agentDisplayState: { phase: "completed" }, committedAssistantBody: "Checking the files" });
    expect(settled.find((row) => row.type === "message")?.key).toBe("reply");
  });

  it("puts a running turn header before its first activity row", () => {
    const items = createTranscriptItemProjector()({ messages: [], toolCalls: [], thoughtSegments: [], streamingText: "", agentDisplayState: { phase: "streaming" }, agentStartTime: 1000 });
    expect(expandTranscriptNarrative(items, {}, new Set()).map((row) => row.type)).toEqual(["live-turn-header", "live-work-fold"]);
  });

  it("shows accepted prose immediately under the header while its turn remains running", () => {
    const currentTurn = { threadId: "thread", messageId: "accepted", responseKey: "reply" };
    const items = createTranscriptItemProjector()({
      messages: [createMockMessage({ id: "accepted", thread_id: "thread", role: "assistant", content: "Accepted prose" })],
      currentTurn, toolCalls: [], thoughtSegments: [], streamingText: undefined, agentDisplayState: { phase: "streaming" }, responseTextIsStreaming: false, agentStartTime: 1000,
    });
    const rows = expandTranscriptNarrative(items, {}, new Set(), currentTurn);
    expect(rows.map((row) => row.type)).toEqual(["live-turn-header", "message", "live-work-fold"]);
    expect(rows[1]).toMatchObject({ key: "reply", message: { content: "Accepted prose" } });
  });

  it.each([undefined, "pending-answer", "answer"])("renders hydrated live narrative once with response id %s", (messageId) => {
    const answer: Message = createMockMessage({
      id: "answer",
      thread_id: "thread",
      role: "assistant",
      content: "Final response",
      sequence: 2,
      outcomeExecutionId: "execution",
      timestamp: new Date(3000).toISOString(),
    });
    const input: TranscriptProjectionInput = {
      messages: [answer], currentTurn: { threadId: "thread", executionId: "execution", messageId, responseKey: "live-answer" },
      agentDisplayState: { phase: "finalizing" }, agentStartTime: 1000, streamingText: answer.content,
      thoughtSegments: [{ text: "Checking", startedAt: 1000, endedAt: 1100, isExplicitNonFinal: true }],
      toolCalls: [0, 1].map((index) => ({ id: `tool-${index}`, toolName: "Bash", toolInput: { command: "pwd" }, output: "done", isError: false, isComplete: true, startedAt: 1200 + index, completedAt: 1300 + index })),
      persistedNarrativeByMessage: { answer: {
        approvals: [], hooks: [], thoughts: [{ id: "thought", message_id: "answer", text: "Checking", started_at: new Date(1000).toISOString(), ended_at: new Date(1100).toISOString(), sort_order: 0 }],
        tools: [0, 1].map((index) => ({ id: `tool-${index}`, message_id: "answer", parent_tool_call_id: null, tool_name: "Bash", input_summary: "pwd", output_summary: "done", status: "completed", started_at: new Date(1200 + index).toISOString(), completed_at: new Date(1300 + index).toISOString(), sort_order: index + 1 })),
      } },
    };
    for (const toolCalls of [input.toolCalls, []]) {
      const saved = input.persistedNarrativeByMessage?.answer;
      const persistedNarrativeByMessage = { answer: saved && { ...saved, tools: toolCalls.length ? saved.tools : [] } };
      const projected = createTranscriptItemProjector()({ ...input, toolCalls, persistedNarrativeByMessage });
      const narrative = expandTranscriptNarrative(projected, persistedNarrativeByMessage, new Set(["live-work-fold:execution", "turn-header:live-work-fold:execution"]), input.currentTurn);
      const rows = expandTranscriptToolGroups(narrative, new Set(narrative.map((row) => row.key)));
      // The final response is one row: its message when the saved answer owns the live key, narration otherwise.
      const thoughts = rows.flatMap((row) => row.type === "narrative-row" && row.item.type === "thought" ? [row.item.segment.text] : []);
      const answers = rows.flatMap((row) => row.type === "message" ? [row.message.content] : []);
      expect([...thoughts, ...answers].sort()).toEqual(["Checking", "Final response"]);
      expect(rows.filter((row) => row.type === "tool-row")).toHaveLength(toolCalls.length);
      expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
    }
  });

  function readCall(id: string, isComplete: boolean): ToolCall {
    return { id, toolName: "Read", toolInput: { file_path: `${id}.md` }, output: isComplete ? "text" : "", isError: false, isComplete, startedAt: 1200 };
  }

  function liveFlow(toolCalls: ToolCall[]): ChatVirtualItem {
    return { type: "narrative-flow", key: "live", startTime: 1000, approvals: [], hooks: [], thoughtSegments: [], toolCalls, streamingText: "", isAgentRunning: true };
  }

  it("settles a running call into its completed row in place", () => {
    const done = readCall("read-1", true);
    const rows = expandTranscriptNarrative([liveFlow([done])], {}, new Set());
    const running = expandTranscriptNarrative([liveFlow([{ ...done, isComplete: false }])], {}, new Set());

    expect(rows.map(rowLabel)).toEqual(["tool-group"]);
    expect(rows.map((row) => row.type === "narrative-row" && row.key)).toEqual(running.map((row) => row.type === "narrative-row" && row.key));
  });

  it("keeps one row for a step, with the same key, while its calls run and settle", () => {
    const first = readCall("read-1", true);
    const running = expandTranscriptNarrative([liveFlow([first, readCall("read-2", false)])], {}, new Set());
    const settled = expandTranscriptNarrative([liveFlow([first, readCall("read-2", true)])], {}, new Set());

    expect(running.map(rowLabel)).toEqual(["tool-group"]);
    expect(settled.map(rowLabel)).toEqual(["tool-group"]);
    expect(settled[0]?.key).toBe(running[0]?.key);
  });

  it("keys a call's output disclosure by the call, live and reloaded", () => {
    const bash = { id: "tool-0", toolName: "Bash", toolInput: { command: "pwd" }, output: "done", isError: false, isComplete: true, startedAt: 1200 };
    const live = expandTranscriptNarrative([{
      type: "narrative-flow", key: "live", startTime: 1000, approvals: [], hooks: [], thoughtSegments: [],
      toolCalls: [{ ...bash, isComplete: false }], streamingText: "", isAgentRunning: true,
    }], {}, new Set());
    const records = { answer: { approvals: [], hooks: [], thoughts: [], tools: [{
      id: "tool-0", message_id: "answer", parent_tool_call_id: null, tool_name: "Bash", input_summary: "pwd",
      output_summary: "done", status: "completed" as const, started_at: new Date(1200).toISOString(),
      completed_at: new Date(1300).toISOString(), sort_order: 0,
    }] } };
    const saved = expandTranscriptNarrative([fold("saved", "answer", "Done")], records, new Set(["saved"]));

    const keysOf = (rows: typeof live) => rows.flatMap((row) => (row.type === "narrative-row" ? [toolCallDisclosureKey(row)] : []));
    expect(keysOf(live)).toEqual(["tool-call:tool-0"]);
    expect(keysOf(saved)).toEqual(["tool-call:tool-0"]);
  });

  it("keeps an open lone call in its own row instead of listing it as a child", () => {
    const narrative = expandTranscriptNarrative([{
      type: "narrative-flow", key: "live", startTime: 1000, approvals: [], hooks: [], thoughtSegments: [],
      toolCalls: [{ id: "tool-0", toolName: "Bash", toolInput: { command: "pwd" }, output: "done", isError: false, isComplete: true, startedAt: 1200 }],
      streamingText: "", isAgentRunning: false,
    }], {}, new Set());
    const rows = expandTranscriptToolGroups(narrative, new Set(narrative.map((row) => row.key)));
    expect(rows.map(rowLabel)).toEqual(["tool-group"]);
  });

  it("omits hooks from live and saved narrative rows while retaining reasoning", () => {
    const live = expandTranscriptNarrative([{
      type: "narrative-flow", key: "live", toolCalls: [], startTime: 1000,
      approvals: [], hooks: [{ hookName: "Setup", hookType: "permission", status: "completed", startedAt: 1000, outputLines: [], fullOutput: [] }],
      thoughtSegments: [{ text: "Working", startedAt: 2000, endedAt: 2100, isExplicitNonFinal: true }],
      streamingText: "", isAgentRunning: true,
    }], {}, new Set());
    const saved = expandTranscriptNarrative([fold("saved", "answer", "Done")], { answer: { tools: [], thoughts: [{
      id: "thought", message_id: "answer", text: "Working", started_at: new Date(2000).toISOString(),
      ended_at: new Date(2100).toISOString(), sort_order: 2,
    }], approvals: [], hooks: [{
      id: "hook", message_id: "answer", hook_name: "Setup", tool_name: null, phase: "permission",
      payload: "{}", duration_ms: 1, did_block: false, started_at: new Date(1000).toISOString(),
      ended_at: new Date(1001).toISOString(), sort_order: 1,
    }] } }, new Set(["saved"]));
    expect(live.map(rowLabel)).toEqual(["thought"]);
    expect(saved.map(rowLabel)).toEqual(["work-fold", "thought"]);
  });

  it("keeps reasoning keys and order across live completion and cold cache hydration", () => {
    const answer = message("answer", "Final response", "execution");
    const flow: ChatVirtualItem = {
      type: "narrative-flow", key: "live", toolCalls: [], approvals: [], hooks: [], startTime: 1000,
      thoughtSegments: [1000, 2000].map((startedAt) => ({
        text: `Reasoning ${startedAt}`, startedAt, endedAt: startedAt + 10, isExplicitNonFinal: true,
      })),
      streamingText: "Final response", isAgentRunning: true,
    };
    const live = expandTranscriptNarrative([flow], {}, new Set(), { threadId: "thread", executionId: "execution", responseKey: "temporary-response" });
    const saved = expandTranscriptNarrative([
      fold("saved", answer.id, answer.content),
      { type: "message", key: answer.id, message: answer },
    ], { answer: { tools: [], approvals: [], hooks: [], thoughts: [1000, 2000].map((time, index) => ({
      id: `thought-${index}`, message_id: answer.id, text: `Reasoning ${time}`,
      started_at: new Date(time).toISOString(), ended_at: new Date(time + 10).toISOString(), sort_order: index,
    })) } }, new Set(["saved"]), { threadId: "thread" });
    expect(saved.slice(1, -1).map((row) => row.key)).toEqual(live.map((row) => row.key));
    expect(live.map((row) => row.type === "narrative-row" && row.item.type === "thought" ? row.item.segment.text : row.type))
      .toEqual(["Reasoning 1000", "Reasoning 2000"]);
    expect(saved.at(-1)).toMatchObject({ type: "message", message: { content: "Final response" } });
  });

  it("shows only the fold while it is closed and its rows once it opens", () => {
    const records = { answer: { tools: [], approvals: [], hooks: [], thoughts: [{
      id: "thought", message_id: "answer", text: "Working", started_at: new Date(1000).toISOString(),
      ended_at: new Date(1100).toISOString(), sort_order: 0,
    }] } };
    const items: ChatVirtualItem[] = [
      { ...fold("work-fold:answer", "answer", "Done"), approvalNote: "Manual approval selected." },
      { type: "message", key: "answer", message: message("answer", "Done") },
    ];
    expect(expandTranscriptNarrative(items, records, new Set()).map(rowLabel)).toEqual(["work-fold", "message"]);
    expect(expandTranscriptNarrative(items, records, new Set(["work-fold:answer"])).map(rowLabel))
      .toEqual(["work-fold", "fold-note", "thought", "message"]);
  });

  it("puts a settled live turn's rows under its fold instead of above the answer", () => {
    const live: ChatVirtualItem = {
      type: "narrative-flow", key: "live", toolCalls: [], approvals: [], hooks: [], startTime: 1000,
      thoughtSegments: [{ text: "Working", startedAt: 1000, endedAt: 1100, isExplicitNonFinal: true }],
      streamingText: "", isAgentRunning: false,
    };
    const items: ChatVirtualItem[] = [
      fold("work-fold:answer", "answer", "Done"),
      live,
      { type: "message", key: "answer", message: message("answer", "Done") },
    ];
    const turn = { threadId: "thread", executionId: "execution" };
    const closed = expandTranscriptNarrative(items, {}, new Set(), turn);
    const open = expandTranscriptNarrative(items, {}, new Set(["work-fold:answer"]), turn);
    expect(closed.map(rowLabel)).toEqual(["work-fold", "message"]);
    expect(open.map(rowLabel)).toEqual(["work-fold", "thought", "message"]);
    expect(open[1]!.key).toBe(expandTranscriptNarrative([live], {}, new Set(), turn)[0]!.key);
  });

  it.each([
    ["before records load", undefined, undefined],
    ["after records load", { answer: { tools: [], approvals: [], hooks: [], thoughts: [{
      id: "thought", message_id: "answer", text: "Done", started_at: new Date(1000).toISOString(),
      ended_at: new Date(1100).toISOString(), sort_order: 0, is_final_response: 1,
    }] } }, undefined],
    ["with a summary that counts the thought", undefined, { answer: { counts: { steps: 0, thoughts: 1, subagents: 0 }, durationMs: 100 } }],
  ])("omits the fold when a settling turn's only thought is the answer, %s", (_, persistedNarrativeByMessage, turnSummariesByMessageId) => {
    const projected = createTranscriptItemProjector()({
      messages: [message("answer", "Done", "execution")],
      currentTurn: { threadId: "thread", executionId: "execution", messageId: "answer" },
      agentDisplayState: { phase: "completed" }, agentStartTime: 1000, streamingText: undefined, toolCalls: [],
      thoughtSegments: [{ text: "Done", startedAt: 1000, endedAt: 1100 }],
      committedAssistantBody: "Done", persistedNarrativeByMessage, turnSummariesByMessageId,
    });
    expect(projected.filter((item) => item.type === "work-fold")).toEqual([]);
  });

  it("folds saved tools that a stopped turn's live state dropped", () => {
    const records = { answer: { approvals: [], hooks: [], thoughts: [], tools: [{
      id: "tool", message_id: "answer", parent_tool_call_id: null, tool_name: "Bash", input_summary: "pwd",
      output_summary: "done", status: "completed" as const, started_at: new Date(1200).toISOString(),
      completed_at: new Date(1300).toISOString(), sort_order: 0,
    }] } };
    const turn = { threadId: "thread", executionId: "execution", messageId: "answer" };
    const projected = createTranscriptItemProjector()({
      messages: [message("answer", "Done", "execution")], currentTurn: turn,
      agentDisplayState: { phase: "completed" }, agentStartTime: 1000, streamingText: undefined, toolCalls: [],
      thoughtSegments: [{ text: "Done", startedAt: 1000, endedAt: 1100 }],
      committedAssistantBody: "Done", persistedNarrativeByMessage: records,
    });
    const open = expandTranscriptNarrative(projected, records, new Set(["work-fold:answer"]), turn);
    expect(open.map(rowLabel)).toEqual(["work-fold", "tool-group", "message"]);
  });

  it("keeps a settled turn's live tools when only part of its records has loaded", () => {
    const records = { answer: { approvals: [], hooks: [], thoughts: [], tools: [{
      id: "tool-0", message_id: "answer", parent_tool_call_id: null, tool_name: "Bash", input_summary: "pwd",
      output_summary: "done", status: "completed" as const, started_at: new Date(1200).toISOString(),
      completed_at: new Date(1300).toISOString(), sort_order: 0,
    }] } };
    const turn = { threadId: "thread", executionId: "execution", messageId: "answer" };
    const projected = createTranscriptItemProjector()({
      messages: [message("answer", "Done", "execution")], currentTurn: turn,
      agentDisplayState: { phase: "completed" }, agentStartTime: 1000, streamingText: undefined,
      toolCalls: [0, 1].map((index) => ({ id: `tool-${index}`, toolName: "Read", toolInput: { file_path: `f${index}` }, output: "done", isError: false, isComplete: true, startedAt: 1200 + index, completedAt: 1300 + index })),
      committedAssistantBody: "Done", persistedNarrativeByMessage: records,
    });
    const open = expandTranscriptNarrative(projected, records, new Set(["work-fold:answer"]), turn);
    const groups = expandTranscriptToolGroups(open, new Set(open.map((row) => row.key)));
    const toolRows = groups.filter((row) => row.type === "tool-row");
    expect(toolRows).toHaveLength(1);
    expect(toolRows[0]).toMatchObject({ child: { kind: "merged", calls: [{ id: "tool-0" }, { id: "tool-1" }] } });
  });

  it("keeps a settled turn's live thoughts when its records hold only the answer", () => {
    const records = { answer: { tools: [], approvals: [], hooks: [], thoughts: [{
      id: "thought", message_id: "answer", text: "Done", started_at: new Date(1000).toISOString(),
      ended_at: new Date(1100).toISOString(), sort_order: 0, is_final_response: 1,
    }] } };
    const turn = { threadId: "thread", executionId: "execution", messageId: "answer" };
    const projected = createTranscriptItemProjector()({
      messages: [message("answer", "Done", "execution")], currentTurn: turn,
      agentDisplayState: { phase: "completed" }, agentStartTime: 1000, streamingText: undefined, toolCalls: [],
      thoughtSegments: [{ text: "Checking the README first.", startedAt: 1000, endedAt: 1100 }],
      committedAssistantBody: "Done", persistedNarrativeByMessage: records,
    });
    const open = expandTranscriptNarrative(projected, records, new Set(["work-fold:answer"]), turn);
    expect(open.map(rowLabel)).toEqual(["work-fold", "thought", "message"]);
  });

  it("keeps a stopped turn's only receipt when nothing else ran", () => {
    const turn = { threadId: "thread", executionId: "execution", messageId: "answer" };
    const projected = createTranscriptItemProjector()({
      messages: [message("answer", "Stopped", "execution")], currentTurn: turn,
      agentDisplayState: { phase: "completed" }, agentStartTime: 1000, streamingText: undefined, toolCalls: [],
      approvals: [{ requestId: "req-1", subjectLabel: "rm -rf build", outcome: { status: "cancelled", reason: "session_stopped" }, decidedAt: 1200 }],
      committedAssistantBody: "Stopped",
    });
    const open = expandTranscriptNarrative(projected, {}, new Set(["work-fold:answer"]), turn);
    expect(open.map(rowLabel)).toEqual(["work-fold", "approval", "message"]);
  });

  it("bounds persisted narrative expansion for very large saved tool histories", () => {
    const records: NonNullable<PersistedNarrativeRecords> = {
      approvals: [], hooks: [],
      thoughts: [],
      tools: Array.from({ length: 170 }, (_, index) => ({
        id: `tool-${String(index).padStart(3, "0")}`,
        message_id: "answer",
        parent_tool_call_id: null,
        tool_name: "Bash",
        input_summary: "pwd",
        output_summary: "done",
        status: "completed",
        started_at: new Date(1_000 + index).toISOString(),
        completed_at: new Date(2_000 + index).toISOString(),
        sort_order: index,
      })),
    };
    const rows = expandTranscriptNarrative([
      fold("saved", "answer", "Done"),
      { type: "message", key: "answer", message: message("answer", "Done") },
    ], { answer: records }, new Set(["saved"]));
    const expanded = expandTranscriptToolGroups(rows, new Set(rows.map((row) => row.key)));
    const toolRows = expanded.filter((row) => row.type === "tool-row");
    expect(toolRows).toHaveLength(32);
    expect(toolRows[0]).toMatchObject({ child: { kind: "call", call: { id: "tool-138" } } });
    expect(toolRows.at(-1)).toMatchObject({ child: { kind: "call", call: { id: "tool-169" } } });
  });
});

describe("context compaction notice", () => {
  const turn = { threadId: "thread", executionId: "execution" };

  it("shows a compaction among the running turn's rows at the time it happened", () => {
    const projected = createTranscriptItemProjector()({
      messages: [prompt(), compacted(1500)], currentTurn: turn,
      agentDisplayState: { phase: "streaming" }, agentStartTime: 1000, streamingText: undefined,
      toolCalls: [bash("before", 1200), bash("after", 1800)],
    });
    expect(expandTranscriptNarrative(projected, {}, new Set(["live-work-fold:execution"]), turn).map(transcriptLabel))
      .toEqual(["Refactor", "live-turn-header", "tool-group", "notice", "tool-group", "live-work-fold"]);
  });

  it("opens a saved turn's fold with the compaction where it happened", () => {
    const records = { answer: { approvals: [], hooks: [], thoughts: [], tools: [savedBash("before", 1200, 0), savedBash("after", 1800, 1)] } };
    const projected = createTranscriptItemProjector()({
      messages: [prompt(), compacted(1500), answer()],
      agentStartTime: undefined, streamingText: undefined, toolCalls: [], persistedNarrativeByMessage: records,
    });
    expect(expandTranscriptNarrative(projected, records, new Set()).map(transcriptLabel))
      .toEqual(["Refactor", "work-fold", "Done"]);
    expect(expandTranscriptNarrative(projected, records, new Set(["work-fold:answer"])).map(transcriptLabel))
      .toEqual(["Refactor", "work-fold", "tool-group", "notice", "tool-group", "Done"]);
  });

  it("keeps the compaction in place when the running turn settles", () => {
    const settled = { ...turn, messageId: "answer" };
    const projected = createTranscriptItemProjector()({
      messages: [prompt(), compacted(1500), answer()], currentTurn: settled,
      agentDisplayState: { phase: "completed" }, agentStartTime: 1000, streamingText: undefined,
      toolCalls: [bash("before", 1200), bash("after", 1800)], committedAssistantBody: "Done",
    });
    expect(expandTranscriptNarrative(projected, {}, new Set(["work-fold:answer"]), settled).map(transcriptLabel))
      .toEqual(["Refactor", "work-fold", "tool-group", "notice", "tool-group", "Done"]);
  });

  it.each([
    ["its turn did no work", [prompt(), compacted(1500), answer()], ["Refactor", CONTEXT_COMPACTED_NOTICE, "Done"]],
    ["it came between turns", [prompt(), answer(), compacted(3500, 4), prompt("Next", 5)], ["Refactor", "Done", CONTEXT_COMPACTED_NOTICE, "Next"]],
  ])("keeps a compaction on its own row when %s", (_, messages, expected) => {
    const projected = createTranscriptItemProjector()({ messages, agentStartTime: undefined, streamingText: undefined, toolCalls: [] });
    expect(expandTranscriptNarrative(projected, {}, new Set()).map(transcriptLabel)).toEqual(expected);
  });

  function prompt(content = "Refactor", sequence = 1): Message {
    return turnMessage(`prompt-${sequence}`, "user", content, sequence, 1000);
  }

  function compacted(at: number, sequence = 2): Message {
    return turnMessage(`compacted-${sequence}`, "system", CONTEXT_COMPACTED_NOTICE, sequence, at);
  }

  function answer(): Message {
    return turnMessage("answer", "assistant", "Done", 3, 3000);
  }

  function turnMessage(id: string, role: Message["role"], content: string, sequence: number, at: number): Message {
    return createMockMessage({ id, thread_id: "thread", role, content, sequence, timestamp: new Date(at).toISOString() });
  }

  function bash(id: string, startedAt: number): ToolCall {
    return { id, toolName: "Bash", toolInput: { command: id }, output: "done", isError: false, isComplete: true, startedAt };
  }

  function savedBash(id: string, startedAt: number, sortOrder: number) {
    return {
      id, message_id: "answer", parent_tool_call_id: null, tool_name: "Bash", input_summary: id, output_summary: "done",
      status: "completed" as const, started_at: new Date(startedAt).toISOString(), completed_at: new Date(startedAt + 100).toISOString(), sort_order: sortOrder,
    };
  }

  function transcriptLabel(row: { type: string; item?: { type: string }; message?: Message }): string {
    return row.type === "message" && row.message ? row.message.content : rowLabel(row);
  }
});

describe("html visual placement", () => {
  const records = { answer: { approvals: [], hooks: [], thoughts: [], tools: [{
    id: "tool", message_id: "answer", parent_tool_call_id: null, tool_name: "Bash", input_summary: "pwd",
    output_summary: "done", status: "completed" as const, started_at: new Date(1200).toISOString(),
    completed_at: new Date(1300).toISOString(), sort_order: 0,
  }] } };
  const liveTool: ToolCall = { id: "tool", toolName: "Bash", toolInput: { command: "pwd" }, output: "done", isError: false, isComplete: true, startedAt: 1200 };

  it("shows a settled turn's visual between its work fold and its answer", () => {
    const projected = createTranscriptItemProjector()({
      messages: [turnMessage("prompt", "user", "Draw it", 1), visual(2), turnMessage("answer", "assistant", "Done", 3)],
      agentStartTime: undefined, streamingText: undefined, toolCalls: [], persistedNarrativeByMessage: records,
    });
    expect(projected.map((item) => item.key)).toEqual(["prompt", "work-fold:answer", "visual-2", "answer"]);
  });

  it("keeps two visuals of one turn in the order they were published", () => {
    const projected = createTranscriptItemProjector()({
      messages: [turnMessage("prompt", "user", "Draw it", 1), visual(2), visual(3), turnMessage("answer", "assistant", "Done", 4)],
      agentStartTime: undefined, streamingText: undefined, toolCalls: [], persistedNarrativeByMessage: records,
    });
    expect(projected.map((item) => item.key)).toEqual(["prompt", "work-fold:answer", "visual-2", "visual-3", "answer"]);
  });

  it("shows a running turn's visual below its live rows and above its streaming reply", () => {
    const projected = createTranscriptItemProjector()({
      messages: [turnMessage("prompt", "user", "Draw it", 1), visual(2)],
      currentTurn: { threadId: "thread", executionId: "execution", responseKey: "live-answer" },
      agentDisplayState: { phase: "streaming" }, agentStartTime: 1000, streamingText: "Here it is", toolCalls: [liveTool],
    });
    const keys = projected.map((item) => item.key);
    expect(keys.slice(0, 5)).toEqual(["prompt", "live-work-fold:execution", "narrative-flow", "visual-2", "live-answer"]);
  });

  it("keeps a running turn's visual above its answer once the answer is saved mid-turn", () => {
    const projected = createTranscriptItemProjector()({
      messages: [turnMessage("prompt", "user", "Draw it", 1), visual(2), turnMessage("answer", "assistant", "Here it is", 3)],
      currentTurn: { threadId: "thread", executionId: "execution", messageId: "answer", responseKey: "live-answer" },
      agentDisplayState: { phase: "streaming" }, agentStartTime: 1000, streamingText: "Here it is", toolCalls: [liveTool],
    });
    const keys = projected.map((item) => item.key);
    expect(keys.slice(0, 5)).toEqual(["prompt", "live-work-fold:execution", "narrative-flow", "visual-2", "live-answer"]);
  });

  it("keeps the same visual item when the running turn's reply streams on", () => {
    const project = createTranscriptItemProjector();
    const input: TranscriptProjectionInput = {
      messages: [turnMessage("prompt", "user", "Draw it", 1), visual(2)],
      currentTurn: { threadId: "thread", executionId: "execution", responseKey: "live-answer" },
      agentDisplayState: { phase: "streaming" }, agentStartTime: 1000, streamingText: "Here", toolCalls: [liveTool],
    };
    const before = project(input).find((item) => item.key === "visual-2");
    const after = project({ ...input, streamingText: "Here it is" }).find((item) => item.key === "visual-2");
    expect(before).toBeDefined();
    expect(after).toBe(before);
  });

  it("keeps a just-settled turn's work inside its fold when the turn has a visual", () => {
    const turn = { threadId: "thread", executionId: "execution", messageId: "answer" };
    const projected = createTranscriptItemProjector()({
      messages: [turnMessage("prompt", "user", "Draw it", 1), visual(2), turnMessage("answer", "assistant", "Done", 3)],
      currentTurn: turn, agentDisplayState: { phase: "completed" }, agentStartTime: 1000, streamingText: undefined,
      toolCalls: [liveTool], committedAssistantBody: "Done", persistedNarrativeByMessage: records,
    });
    const closed = expandTranscriptNarrative(projected, records, new Set(), turn);
    expect(closed.map((item) => item.key)).toEqual(["prompt", "work-fold:answer", "visual-2", "answer"]);
    const open = expandTranscriptNarrative(projected, records, new Set(["work-fold:answer"]), turn);
    expect(open.map((item) => item.type)).toEqual(["message", "work-fold", "narrative-row", "message", "message"]);
  });

  it("keeps a visual published after the last answer on its own row when no turn runs", () => {
    const projected = createTranscriptItemProjector()({
      messages: [turnMessage("prompt", "user", "Draw it", 1), turnMessage("answer", "assistant", "Done", 2), visual(3)],
      agentStartTime: undefined, streamingText: undefined, toolCalls: [],
    });
    expect(projected.map((item) => item.key)).toEqual(["prompt", "answer", "visual-3"]);
  });

  it("shows the visual of a turn started by a hidden plan answer above that turn's reply", () => {
    const projected = createTranscriptItemProjector()({
      messages: [turnMessage("plan-answer", "user", `${PLAN_ANSWER_MESSAGE_PREFIX} yes`, 1), visual(2), turnMessage("answer", "assistant", "Done", 3)],
      agentStartTime: undefined, streamingText: undefined, toolCalls: [], persistedNarrativeByMessage: records,
    });
    expect(projected.map((item) => item.key)).toEqual(["work-fold:answer", "visual-2", "answer"]);
  });

  it("leaves a settled visual out of the slot above its answer when the answer places it, without a saved placement", () => {
    const projected = createTranscriptItemProjector()({
      messages: [turnMessage("prompt", "user", "Draw it", 1), visual(2), turnMessage("answer", "assistant", "See:\n\n![Chart](visual:visual-2)", 3)],
      agentStartTime: undefined, streamingText: undefined, toolCalls: [], persistedNarrativeByMessage: records,
    });
    expect(projected.map((item) => item.key)).toEqual(["prompt", "work-fold:answer", "answer"]);
  });

  it("shows a settled visual above its answer when the answer has no marker for it", () => {
    const projected = createTranscriptItemProjector()({
      messages: [turnMessage("prompt", "user", "Draw it", 1), visual(2), turnMessage("answer", "assistant", "Done", 3)],
      agentStartTime: undefined, streamingText: undefined, toolCalls: [], persistedNarrativeByMessage: records,
    });
    expect(projected.map((item) => item.key)).toEqual(["prompt", "work-fold:answer", "visual-2", "answer"]);
  });

  it("shows a settled visual above its answer when the answer only quotes its marker as code", () => {
    const projected = createTranscriptItemProjector()({
      messages: [turnMessage("prompt", "user", "Draw it", 1), visual(2), turnMessage("answer", "assistant", "The id is `visual:visual-2`.", 3)],
      agentStartTime: undefined, streamingText: undefined, toolCalls: [], persistedNarrativeByMessage: records,
    });
    expect(projected.map((item) => item.key)).toEqual(["prompt", "work-fold:answer", "visual-2", "answer"]);
  });

  it("does not show a running turn's inline visual above its streaming reply", () => {
    const projected = createTranscriptItemProjector()({
      messages: [turnMessage("prompt", "user", "Draw it", 1), visual(2, "inline")],
      currentTurn: { threadId: "thread", executionId: "execution", responseKey: "live-answer" },
      agentDisplayState: { phase: "streaming" }, agentStartTime: 1000, streamingText: "Here it is", toolCalls: [liveTool],
    });
    expect(projected.map((item) => item.key)).not.toContain("visual-2");
  });

  it("shows a settled visual above its answer when the answer shows its full marker inside a code fence", () => {
    const projected = createTranscriptItemProjector()({
      messages: [turnMessage("prompt", "user", "Draw it", 1), visual(2), turnMessage("answer", "assistant", "Paste:\n\n```md\n![Chart](visual:visual-2)\n```", 3)],
      agentStartTime: undefined, streamingText: undefined, toolCalls: [], persistedNarrativeByMessage: records,
    });
    expect(projected.map((item) => item.key)).toEqual(["prompt", "work-fold:answer", "visual-2", "answer"]);
  });

  it("shows a settled visual above its answer when the answer only links to it", () => {
    const projected = createTranscriptItemProjector()({
      messages: [turnMessage("prompt", "user", "Draw it", 1), visual(2), turnMessage("answer", "assistant", "See [Chart](visual:visual-2).", 3)],
      agentStartTime: undefined, streamingText: undefined, toolCalls: [], persistedNarrativeByMessage: records,
    });
    expect(projected.map((item) => item.key)).toEqual(["prompt", "work-fold:answer", "visual-2", "answer"]);
  });

  it("shows a visual once, at its marker, when the reply after a steer places it", () => {
    const projected = createTranscriptItemProjector()({
      messages: [turnMessage("prompt", "user", "Draw it", 1), visual(2), turnMessage("steer", "user", "Make it blue", 3), turnMessage("answer", "assistant", "See:\n\n![Chart](visual:visual-2)", 4)],
      agentStartTime: undefined, streamingText: undefined, toolCalls: [],
    });
    expect(projected.map((item) => item.key)).not.toContain("visual-2");
  });

  it("keeps a visual published before a steer on its own row when the reply does not place it", () => {
    const projected = createTranscriptItemProjector()({
      messages: [turnMessage("prompt", "user", "Draw it", 1), visual(2), turnMessage("steer", "user", "Make it blue", 3), turnMessage("answer", "assistant", "Done", 4)],
      agentStartTime: undefined, streamingText: undefined, toolCalls: [],
    });
    const keys = projected.map((item) => item.key);
    expect(keys.indexOf("visual-2")).toBeGreaterThan(-1);
    expect(keys.indexOf("visual-2")).toBeLessThan(keys.indexOf("steer"));
  });

  it("does not show an inline visual published before a steer while the turn runs", () => {
    const projected = createTranscriptItemProjector()({
      messages: [turnMessage("prompt", "user", "Draw it", 1), visual(2, "inline"), turnMessage("steer", "user", "Make it blue", 3)],
      currentTurn: { threadId: "thread", executionId: "execution", responseKey: "live-answer" },
      agentDisplayState: { phase: "streaming" }, agentStartTime: 1000, streamingText: "Here it is", toolCalls: [liveTool],
    });
    expect(projected.map((item) => item.key)).not.toContain("visual-2");
  });

  it("drops a running turn's visual slot once the streaming reply places it, without a saved placement", () => {
    const projected = createTranscriptItemProjector()({
      messages: [turnMessage("prompt", "user", "Draw it", 1), visual(2)],
      currentTurn: { threadId: "thread", executionId: "execution", responseKey: "live-answer" },
      agentDisplayState: { phase: "streaming" }, agentStartTime: 1000, streamingText: "See:\n\n![Chart](visual:visual-2)", toolCalls: [liveTool],
    });
    expect(projected.map((item) => item.key)).not.toContain("visual-2");
  });

  function visual(sequence: number, visualPlacement?: "auto" | "inline"): Message {
    return createMockMessage({
      id: `visual-${sequence}`, thread_id: "thread", role: "system", content: "Chart", sequence,
      timestamp: new Date(1000 + sequence).toISOString(), visual: { title: "Chart", html: "<p>chart</p>", maxHeight: 720 }, ...(visualPlacement && { visualPlacement }),
    });
  }

  function turnMessage(id: string, role: Message["role"], content: string, sequence: number): Message {
    return createMockMessage({ id, thread_id: "thread", role, content, sequence, timestamp: new Date(1000 + sequence).toISOString() });
  }
});

function fold(key: string, messageId: string, messageContent: string): Extract<ChatVirtualItem, { type: "work-fold" }> {
  return { type: "work-fold", key, messageId, messageContent, durationMs: null };
}

function message(id: string, content: string, outcomeExecutionId?: string): Message {
  return createMockMessage({
    id,
    thread_id: "thread",
    role: "assistant",
    content,
    sequence: 2,
    outcomeExecutionId,
    timestamp: new Date(3000).toISOString(),
  });
}

function rowLabel(row: { type: string; item?: { type: string } }): string {
  return row.type === "narrative-row" && row.item ? row.item.type : row.type;
}

describe("live work fold expansion", () => {
  it.each([
    ["Lint the web app", 1, "Lint the web app"],
    [undefined, 1, "Checking the web app"],
    [undefined, 3, "Running 3 commands at once"],
  ] as const)("projects one live block for description=%s and %s running commands", (description, count, label) => {
    const projected = createTranscriptItemProjector()({
      messages: [], currentTurn: { threadId: "thread", executionId: "run" },
      agentDisplayState: { phase: "streaming" }, agentStartTime: 1000, streamingText: undefined,
      thoughtSegments: [{ text: "**Checking the web app**", kind: "reasoning", startedAt: 1300, endedAt: 1400 }],
      toolCalls: Array.from({ length: count }, (_, index) => ({
        id: `command-${index}`, toolName: "command_execution", toolInput: { command: "bun run lint", ...(description ? { description } : {}) },
        output: "", isError: false, isComplete: false, startedAt: 1200,
      })),
    });
    const rows = expandTranscriptNarrative(projected, {}, new Set());
    expect(rows.map((row) => row.type)).toEqual(["live-turn-header", "live-work-fold"]);
    // The count is calls, not rows: three commands in one "Running 3 commands" row are three steps, as they are once settled.
    expect(rows[1]).toMatchObject({ stepCount: count, status: { label } });
  });

  it("counts the turn's calls, not its Thinking rows, so the number does not shrink when the turn settles", () => {
    const projected = createTranscriptItemProjector()({
      messages: [], currentTurn: { threadId: "thread", executionId: "run" },
      agentDisplayState: { phase: "streaming" }, agentStartTime: 1000, streamingText: undefined,
      thoughtSegments: [{ text: "**Planning the write**", kind: "reasoning", startedAt: 1100, endedAt: 1150 }],
      toolCalls: [
        { id: "write", toolName: "Write", toolInput: {}, output: "ok", isError: false, isComplete: true, startedAt: 1200 },
        { id: "read", toolName: "Read", toolInput: {}, output: "ok", isError: false, isComplete: true, startedAt: 1300 },
      ],
    });
    const rows = expandTranscriptNarrative(projected, {}, new Set());
    expect(rows.find((row) => row.type === "live-work-fold")).toMatchObject({ stepCount: 2 });
  });

  const fold: ChatVirtualItem = { type: "live-work-fold", key: "live-work-fold:run", startTime: 1000 };
  const flow: ChatVirtualItem = {
    type: "narrative-flow", key: "live", startTime: 1000, approvals: [], hooks: [], thoughtSegments: [], streamingText: "", isAgentRunning: true,
    toolCalls: [{ id: "read-1", toolName: "Read", toolInput: { file_path: "a.md" }, output: "text", isError: false, isComplete: true, startedAt: 1200 }],
  };

  it("starts closed, so there is no separate group row above the live block", () => {
    const rows = expandTranscriptNarrative([fold, flow], {}, new Set());
    expect(rows.map((row) => row.type)).toEqual(["live-work-fold"]);
    expect(isWorkFoldOpen(fold, new Set())).toBe(false);
  });

  it("folds the finished chunk under the header once a reply streams, and shows it when the header opens", () => {
    const indicator: ChatVirtualItem = { type: "narrative-indicator", key: "narrative-indicator", stepCount: 1, status: { label: "Checking tests", icon: "layers" } };
    const items = [fold, flow, { key: "answer", type: "message" as const, message: message("answer", "Reply") }, indicator];
    const closed = expandTranscriptNarrative(items, {}, new Set());
    // The rows are gone before the answer settles, so settling later changes only the header's label.
    expect(closed.map((row) => row.type)).toEqual(["live-turn-header", "message", "live-work-fold"]);
    expect(closed[0]).toMatchObject({ key: "turn-header:live-work-fold:run", foldable: true });
    const open = new Set(["turn-header:live-work-fold:run"]);
    const rows = expandTranscriptNarrative(items, {}, open);
    expect(rows.map((row) => row.type)).toEqual(["live-turn-header", "narrative-row", "message", "live-work-fold"]);
    expect(rows[3]).toMatchObject({ status: { label: "Checking tests" }, stepCount: 1 });
    // Every step folded under the header, so the live row counts it but has nothing of its own to open.
    expect(rows[3]).toMatchObject({ canOpen: false });
    expect(isWorkFoldOpen(rows[0] as ChatVirtualItem, open)).toBe(true);
  });

  it("keeps the commentary in view until the answer paints its first paragraph, for any provider", () => {
    // A Codex turn: reasoning, then a commentary message, then a command that finished, then the final answer's first words.
    const currentTurn = { threadId: "thread", executionId: "run", messageId: "answer", responseKey: "reply" };
    const commentary = { id: "c1", text: "I'm requesting approval to run the command.", startedAt: 1210, endedAt: 1300, isExplicitNonFinal: true };
    const command: ToolCall = { id: "cmd", toolName: "command_execution", kind: "shell", toolInput: {}, output: "ok", isError: false, isComplete: true, startedAt: 1310 };
    const project = createTranscriptItemProjector();
    const rows = (answer: string) => expandTranscriptNarrative(project({
      messages: [], currentTurn, agentDisplayState: { phase: "streaming" }, agentStartTime: 1000, responseTextIsStreaming: true,
      streamingText: commentary.text + answer, toolCalls: [command], thoughtSegments: [commentary],
    }), {}, new Set(), currentTurn);
    const commentaryShows = (list: ReturnType<typeof rows>) => list.some((row) => row.type === "narrative-row" && row.item.type === "thought");

    // The answer row has mounted with its first words, but no paragraph is complete, so nothing of it shows yet.
    const arriving = rows("The file contains CODEX REPLAY FIDELITY. Done");
    expect(commentaryShows(arriving)).toBe(true);
    expect(arriving[0]).not.toHaveProperty("foldable");

    // The first paragraph paints; the work and its commentary fold under the header in the same render.
    const painting = rows("The file contains CODEX REPLAY FIDELITY.\n\nDone");
    expect(commentaryShows(painting)).toBe(false);
    expect(painting[0]).toMatchObject({ type: "live-turn-header", foldable: true });
  });

  describe("the live row under a saved reply", () => {
    const currentTurn = { threadId: "thread", executionId: "run", messageId: "answer", messageIds: ["answer"], responseKey: "reply" };
    const SAVED_AT = Date.parse("2026-01-01T00:00:10.000Z");
    const read: ToolCall = { id: "read", toolName: "Read", toolInput: { file_path: "a.md" }, output: "ok", isError: false, isComplete: true, startedAt: SAVED_AT - 5000 };
    // The reply was saved while the turn keeps running, so the live answer slot is empty and only the saved message paints.
    const liveRow = (extra: Partial<TranscriptProjectionInput> = {}) => {
      const saved = createMockMessage({ id: "answer", thread_id: "thread", role: "assistant", content: "BACKGROUND STARTED", timestamp: new Date(SAVED_AT).toISOString() });
      return expandTranscriptNarrative(createTranscriptItemProjector()({
        messages: [saved], currentTurn, agentDisplayState: { phase: "streaming" }, agentStartTime: SAVED_AT - 9000, streamingText: undefined, responseTextIsStreaming: false,
        toolCalls: [read], thoughtSegments: [], ...extra,
      }), {}, new Set(), currentTurn).find((row) => row.type === "live-work-fold");
    };

    it("reads Answering, without the finished step beside it, until the model starts working again", () => {
      const row = liveRow();
      expect(row).toMatchObject({ status: { label: "Answering", kind: "answering" } });
      expect(row).not.toHaveProperty("lastStep", expect.anything());
    });

    it("reads Thinking again once reasoning or a tool call starts after the reply", () => {
      const reasoning = { id: "r", text: "Weighing the next step", kind: "reasoning" as const, startedAt: SAVED_AT + 500 };
      expect(liveRow({ thoughtSegments: [reasoning] })).toMatchObject({ status: { label: "Thinking" } });
      const later = { ...read, id: "later", startedAt: SAVED_AT + 800 };
      expect(liveRow({ toolCalls: [read, later] })).toMatchObject({ status: { label: "Thinking" }, lastStep: expect.any(String) });
      // Reasoning that ended before the reply was saved is part of the answer, not new work.
      expect(liveRow({ thoughtSegments: [{ ...reasoning, startedAt: SAVED_AT - 2000, endedAt: SAVED_AT - 1000 }] })).toMatchObject({ status: { label: "Answering" } });
    });
  });

  it("keeps the header unopenable while no work has folded under it", () => {
    const indicator: ChatVirtualItem = { type: "narrative-indicator", key: "narrative-indicator", stepCount: 0, status: { label: "Thinking", icon: "layers" } };
    const empty: ChatVirtualItem = { ...flow, toolCalls: [] };
    const rows = expandTranscriptNarrative([fold, empty, { key: "answer", type: "message" as const, message: message("answer", "Reply") }, indicator], {}, new Set());
    expect(rows[0]).toMatchObject({ type: "live-turn-header" });
    expect(rows[0]).not.toHaveProperty("foldable");
  });

  it("keeps earlier chunks in normal groups and opens only the current chunk above the live row", () => {
    const indicator: ChatVirtualItem = { type: "narrative-indicator", key: "narrative-indicator", stepCount: 3, status: { label: "Thinking", icon: "layers" } };
    const chunked: ChatVirtualItem = {
      ...flow,
      thoughtSegments: [{ text: "I found the files", startedAt: 1400, endedAt: 1500, isExplicitNonFinal: true }],
      toolCalls: [
        { id: "before", toolName: "Read", toolInput: {}, output: "old", isError: false, isComplete: true, startedAt: 1200 },
        { id: "after", toolName: "Bash", toolInput: {}, output: "new", isError: true, isComplete: true, startedAt: 1600 },
        { id: "running", toolName: "Bash", toolInput: {}, output: "", isError: false, isComplete: false, startedAt: 1700 },
      ],
    };
    const items = [fold, chunked, indicator];
    const closed = expandTranscriptNarrative(items, {}, new Set());
    expect(closed.map(rowLabel)).toEqual(["live-turn-header", "tool-group", "thought", "live-work-fold"]);
    const currentFold = closed[3]!;
    // The turn's three calls, not the one row the current chunk shows.
    expect(currentFold).toMatchObject({ stepCount: 3, canOpen: true });
    const opened = expandTranscriptNarrative(items, {}, new Set([currentFold.key]));
    expect(opened.map(rowLabel)).toEqual(["live-turn-header", "tool-group", "thought", "tool-group", "live-work-fold"]);
    expect(opened[1]).toMatchObject({ item: { group: { calls: [{ id: "before" }] } } });
    expect(opened[3]).toMatchObject({ inLiveWork: true, item: { group: { calls: [{ id: "after" }, { id: "running" }] } } });
    const withText: ChatVirtualItem = {
      ...chunked,
      thoughtSegments: [
        ...chunked.thoughtSegments,
        { text: "Now checking the result", startedAt: 1800, endedAt: 1900, isExplicitNonFinal: true },
      ],
    };
    const advanced = expandTranscriptNarrative([fold, withText, indicator], {}, new Set([currentFold.key]));
    const sequence = advanced.map((row) => {
      if (row.type !== "narrative-row") return row.type;
      if (row.item.type === "tool-group") return `step:${row.item.group.calls.map((call) => call.id).join(",")}`;
      if (row.item.type === "thought") return `prose:${row.item.segment.text}`;
      return row.item.type;
    });
    expect(sequence).toEqual([
      "live-turn-header", "step:before", "prose:I found the files", "step:after,running",
      "prose:Now checking the result", "live-work-fold",
    ]);
    expect(advanced.filter((row) => row.type === "live-work-fold")).toHaveLength(1);
    expect(advanced.some((row) => row.type === "narrative-row" && row.inLiveWork)).toBe(false);
    // Prose starting a new chunk leaves no rows to disclose, but the turn's calls still count.
    expect(advanced.at(-1)).toMatchObject({ stepCount: 3, canOpen: false });
    expect(advanced.at(-1)?.key).not.toBe(currentFold.key);
  });

  it("counts the turn's calls after prose while disclosing only the running step, keeping the agent group under the live row", () => {
    const call = (id: string, startedAt: number, parentToolCallId?: string): ToolCall => ({
      id, startedAt, parentToolCallId, toolName: id === "agent" ? "Agent" : "Bash",
      toolInput: {}, output: "", isError: false, isComplete: id === "earlier",
    });
    const indicator: ChatVirtualItem = { type: "narrative-indicator", key: "narrative-indicator", stepCount: 5, status: { label: "Running checks", icon: "layers" } };
    const chunked: ChatVirtualItem = {
      ...flow,
      thoughtSegments: [{ text: "Checking the result", startedAt: 1500, endedAt: 1550, isExplicitNonFinal: true }],
      toolCalls: [
        call("earlier", 1100),
        call("agent", 1200),
        call("agent-child", 1700, "agent"),
        call("earlier-child", 1700, "earlier"),
        call("running", 1600),
      ],
    };
    const items = [fold, chunked, indicator];
    const closed = expandTranscriptNarrative(items, {}, new Set());
    const currentFold = closed.find((row) => row.type === "live-work-fold")!;
    expect(currentFold).toMatchObject({ type: "live-work-fold", stepCount: 5 });
    expect(closed.map(rowLabel)).toEqual(["live-turn-header", "tool-group", "thought", "live-work-fold", "subagent"]);
    const opened = expandTranscriptNarrative(items, {}, new Set([currentFold.key]));
    const disclosed = opened.filter((row) => row.type === "narrative-row" && row.inLiveWork);
    expect(disclosed).toHaveLength(1);
    expect(disclosed[0]).toMatchObject({ item: { type: "tool-group", group: { calls: [{ id: "running" }] } } });
    expect(opened.find((row) => row.type === "live-work-fold")).toMatchObject({ stepCount: 5 });
    expect(opened.filter((row) => rowLabel(row) === "subagent")).toHaveLength(1);
  });

  it("discloses several calls in one row", () => {
    const grouped: ChatVirtualItem = {
      ...flow,
      toolCalls: [
        ...flow.toolCalls,
        { id: "running", toolName: "Bash", toolInput: {}, output: "", isError: false, isComplete: false, startedAt: 1300 },
      ],
    };
    const closed = expandTranscriptNarrative([fold, grouped], {}, new Set());
    expect(closed).toMatchObject([{ type: "live-work-fold" }]);
    const opened = expandTranscriptNarrative([fold, grouped], {}, new Set([fold.key]));
    expect(opened.map(rowLabel)).toEqual(["tool-group", "live-work-fold"]);
    expect(opened[0]).toMatchObject({ item: { group: { calls: [{ id: "read-1" }, { id: "running" }] } } });
  });

  it("opens the finished step before the live row", () => {
    const current: ChatVirtualItem = {
      ...flow,
      thoughtSegments: [{ text: "Checking the result", kind: "reasoning", startedAt: 1400, endedAt: 1500 }],
    };
    const rows = expandTranscriptNarrative([fold, current], {}, new Set([fold.key]));
    expect(rows.map(rowLabel)).toEqual(["tool-group", "live-work-fold"]);
    expect(rows[0]).toMatchObject({ inLiveWork: true, item: { group: { calls: [{ id: "read-1" }] } } });
    expect(rows[1]).toMatchObject({ type: "live-work-fold" });
  });

  it("includes running calls but leaves unfinished reasoning out of the expanded work", () => {
    const running: ChatVirtualItem = {
      ...flow,
      toolCalls: [{ id: "running", toolName: "Bash", toolInput: {}, output: "", isError: false, isComplete: false, startedAt: 1200 }],
      thoughtSegments: [{ text: "**Checking the result**", kind: "reasoning", startedAt: 1300 }],
    };
    const rows = expandTranscriptNarrative([fold, running], {}, new Set([fold.key]));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ inLiveWork: true, item: { group: { calls: [{ id: "running" }] } } });
    expect(rows[1]).toMatchObject({ type: "live-work-fold" });
  });

  it("shows a just-started turn as a header with no rows", () => {
    const empty: ChatVirtualItem = { ...flow, toolCalls: [] } as ChatVirtualItem;
    expect(expandTranscriptNarrative([fold, empty], {}, new Set()).map((row) => row.type)).toEqual(["live-work-fold"]);
  });

  it("keeps a settled fold closed until it is toggled", () => {
    const settled: ChatVirtualItem = { type: "work-fold", key: "work-fold:a1", messageId: "a1", messageContent: "", durationMs: 1000 };
    expect(isWorkFoldOpen(settled, new Set())).toBe(false);
    expect(isWorkFoldOpen(settled, new Set([settled.key]))).toBe(true);
  });
});

describe("a running turn's subagents", () => {
  const turn = { threadId: "thread", executionId: "run" };
  const settledTurn = { ...turn, messageId: "answer" };
  const read: ToolCall = { id: "read", toolName: "Read", toolInput: { file_path: "a.md" }, output: "text", isError: false, isComplete: true, startedAt: 1200 };
  const agent = (isComplete: boolean): ToolCall => ({
    id: "agent", toolName: "Agent", toolInput: { description: "Audit the tests" }, output: isComplete ? "done" : "", isError: false, isComplete, startedAt: 1300,
  });
  const running = (toolCalls: ToolCall[], extra: Partial<TranscriptProjectionInput> = {}) => createTranscriptItemProjector()({
    messages: [], currentTurn: turn, agentDisplayState: { phase: "streaming" }, agentStartTime: 1000, streamingText: undefined, toolCalls, ...extra,
  });
  const subagentRows = (rows: ReturnType<typeof expandTranscriptNarrative>) => rows.filter((row) => rowLabel(row) === "subagent");

  it("stay under the live row while its steps are folded, and are not listed again when the fold opens", () => {
    const items = running([read, agent(false)]);
    const closed = expandTranscriptNarrative(items, {}, new Set(), turn);
    // The step is folded away, but the agent group is not: it sits right below the live row.
    expect(closed.map(rowLabel)).toEqual(["live-turn-header", "live-work-fold", "subagent"]);
    expect(closed[1]).toMatchObject({ type: "live-work-fold", canOpen: true });
    expect(closed[2]).not.toHaveProperty("inLiveWork");
    const opened = expandTranscriptNarrative(items, {}, new Set(["live-work-fold:run"]), turn);
    expect(opened.map(rowLabel)).toEqual(["live-turn-header", "tool-group", "live-work-fold", "subagent"]);
    expect(subagentRows(opened)).toHaveLength(1);
    expect(opened[3]!.key).toBe(closed[2]!.key);
  });

  it("show from the first subagent, with nothing else to open", () => {
    const rows = expandTranscriptNarrative(running([agent(false)]), {}, new Set(), turn);
    expect(rows.map(rowLabel)).toEqual(["live-turn-header", "live-work-fold", "subagent"]);
    // The group is the only work, and it is already showing, so the live row has nothing to disclose.
    expect(rows[1]).toMatchObject({ canOpen: false });
  });

  it("keep a finished subagent's row until the turn settles, so rows do not jump", () => {
    const before = expandTranscriptNarrative(running([read, agent(false)]), {}, new Set(), turn);
    const after = expandTranscriptNarrative(running([read, agent(true)]), {}, new Set(), turn);
    expect(after.map(rowLabel)).toEqual(before.map(rowLabel));
    expect(subagentRows(after).map((row) => row.key)).toEqual(subagentRows(before).map((row) => row.key));
  });

  it("stay under the live row once the reply streams and the finished steps fold under the header", () => {
    const flow: ChatVirtualItem = {
      type: "narrative-flow", key: "live", startTime: 1000, approvals: [], hooks: [], thoughtSegments: [], streamingText: "", isAgentRunning: true,
      toolCalls: [read, agent(false)],
    };
    const fold: ChatVirtualItem = { type: "live-work-fold", key: "live-work-fold:run", startTime: 1000 };
    const indicator: ChatVirtualItem = { type: "narrative-indicator", key: "narrative-indicator", stepCount: 2, status: { label: "Waiting on subagents", icon: "layers" } };
    const items = [fold, flow, { key: "answer", type: "message" as const, message: message("answer", "Reply") }, indicator];
    const closed = expandTranscriptNarrative(items, {}, new Set());
    expect(closed.map(rowLabel)).toEqual(["live-turn-header", "message", "live-work-fold", "subagent"]);
    // The header opens the folded read, and the agent group is still listed once, below the live row.
    expect(closed[0]).toMatchObject({ foldable: true });
    const opened = expandTranscriptNarrative(items, {}, new Set([closed[0]!.key]));
    expect(opened.map(rowLabel)).toEqual(["live-turn-header", "tool-group", "message", "live-work-fold", "subagent"]);
    expect(subagentRows(opened)).toHaveLength(1);
  });

  it("fold with the rest of the steps once the turn settles", () => {
    const calls = [read, agent(true)];
    const answer = createMockMessage({ id: "answer", thread_id: "thread", role: "assistant", content: "Done", sequence: 2 });
    const settled = createTranscriptItemProjector()({
      messages: [answer], currentTurn: settledTurn, agentDisplayState: { phase: "completed" }, agentStartTime: 1000,
      streamingText: undefined, toolCalls: calls, committedAssistantBody: "Done",
    });
    const closed = expandTranscriptNarrative(settled, {}, new Set(), settledTurn);
    expect(closed.map(rowLabel)).toEqual(["work-fold", "message"]);
    const opened = expandTranscriptNarrative(settled, {}, new Set(["work-fold:answer"]), settledTurn);
    expect(opened.map(rowLabel)).toEqual(["work-fold", "tool-group", "subagent", "message"]);
    expect(subagentRows(opened)).toHaveLength(1);
  });
});
