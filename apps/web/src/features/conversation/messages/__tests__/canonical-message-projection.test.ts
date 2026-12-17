import { createMockMessage } from "@mcode/contracts/testing";
import { createAgentModelState, type AgentItem, type AgentTurn } from "@mcode/contracts/compat/agent-model";
import { type Message } from "@mcode/contracts/models/message";
import { describe, expect, it } from "vitest";
import { projectCanonicalMessageList } from "../canonical-message-projection";
import { createTranscriptItemProjector } from "../virtual-items";
import { expandTranscriptNarrative } from "../transcript-narrative-items";

const THREAD_ID = "canonical-child";
const TURN_ID = "canonical-turn";
const STARTED_AT = "2026-08-18T12:00:00.000Z";

function message(overrides: Partial<Message> = {}): Message {
  return createMockMessage({
    id: "child-prompt",
    thread_id: THREAD_ID,
    role: "user",
    content: "Inspect README.md",
    timestamp: STARTED_AT,
    sequence: 0,
    ...overrides,
  });
}

function turn(
  status: AgentTurn["status"],
  endedAt: string | null = null,
  overrides: Partial<AgentTurn> = {},
): AgentTurn {
  return {
    id: TURN_ID,
    threadId: THREAD_ID,
    status,
    trigger: { kind: "child", sourceThreadId: "parent", sourceTurnId: "parent-turn" },
    permissionMode: "full",
    approvalReviewMode: "manual",
    approvalReviewReason: "manual-requested", attemptOf: null,
    providerIdentities: [],
    startedAt: STARTED_AT, providerStartedAt: null, ending: null,
    endedAt,
    createdAt: STARTED_AT,
    updatedAt: endedAt ?? STARTED_AT,
    ...overrides,
  };
}

function item(
  id: string,
  kind: AgentItem["kind"],
  payload: Record<string, unknown>,
  createdAt: string,
  updatedAt = createdAt,
  turnId = TURN_ID,
): AgentItem {
  return {
    id,
    threadId: THREAD_ID,
    turnId,
    kind,
    providerIdentities: [],
    payload,
    createdAt,
    updatedAt,
  };
}

describe("projectCanonicalMessageList", () => {
  it("keeps narrative anchors associated with their canonical turn before its answer arrives", () => {
    const state = createAgentModelState();
    state.turns[TURN_ID] = turn("Running");
    state.items.direct = item("direct", "tool-call", { projection: "toolCall", record: { message_id: "anchor" } }, STARTED_AT);
    state.items.recovery = item("recovery", "reasoning", { projection: "narrativeRecovery", narrative: { record: { message_id: "recovery-anchor" } } }, STARTED_AT);
    state.items.older = item("older", "reasoning", { record: { message_id: "older-answer" } }, STARTED_AT, STARTED_AT, "older-turn");
    const projection = projectCanonicalMessageList({ threadId: THREAD_ID, state, messages: [], toolCalls: [], thoughtSegments: [] });
    expect(projection?.currentTurnMessageId).toBe("");
    expect(projection?.currentTurnMessageIds).toEqual(["anchor", "recovery-anchor"]);
  });

  it("reads each private provider record a bounded number of times when projecting a long turn", () => {
    const PRIVATE_RECORD_COUNT = 1_000;
    const MAX_READS_PER_PRIVATE_RECORD = 4;
    const state = createAgentModelState();
    state.turns[TURN_ID] = turn("Completed", "2026-08-18T12:00:05.000Z");
    const prompt = message();
    const answer = message({ id: "answer", role: "assistant", content: "Repository summary", sequence: 1 });
    state.items.prompt = item("prompt", "message", { projection: "message", message: prompt }, STARTED_AT);
    state.items.answer = item("answer", "message", { projection: "message", message: answer }, STARTED_AT);
    let reads = 0;
    for (let index = 0; index < PRIVATE_RECORD_COUNT; index += 1) {
      const id = `provider-${index}`;
      const record = item(id, "message", { projection: "providerRuntimeEvent", event: { type: "text-delta", text: "xy" } }, STARTED_AT);
      state.items[id] = new Proxy(record, { get(target, property, receiver) { reads += 1; return Reflect.get(target, property, receiver); } });
    }
    const projection = projectCanonicalMessageList({ threadId: THREAD_ID, state, messages: [], toolCalls: [], thoughtSegments: [] });
    expect(projection?.messages.map(entry => entry.id)).toEqual(["child-prompt", "answer"]);
    expect(projection?.turnSummariesByMessageId.answer?.counts).toEqual({ steps: 0, thoughts: 0, subagents: 0 });
    expect(reads).toBeLessThanOrEqual(PRIVATE_RECORD_COUNT * MAX_READS_PER_PRIVATE_RECORD);
  });

  it("opens a provider-started turn with its notice even when the answer carries an earlier sequence", () => {
    const state = createAgentModelState();
    state.turns[TURN_ID] = turn("Completed", "2026-08-18T12:00:05.000Z");
    const systemNotice = { kind: "provider-turn" as const, presentation: "timeline" as const };
    const notice = message({ id: "z-notice", content: "Claude continued after a background task finished", sequence: 9, systemNotice });
    // The answer was numbered before the notice arrived, so the sequences put it first.
    const answer = message({ id: "a-answer", role: "assistant", content: "Done", sequence: 4 });
    state.items.notice = item("notice", "message", { projection: "message", message: notice }, STARTED_AT);
    state.items.answer = item("answer", "message", { projection: "message", message: answer }, "2026-08-18T12:00:01.000Z");
    const projection = projectCanonicalMessageList({ threadId: THREAD_ID, state, messages: [], toolCalls: [], thoughtSegments: [] });
    expect(projection?.messages.map((entry) => entry.id)).toEqual(["z-notice", "a-answer"]);
  });

  it("keeps a steer after the answer of its turn", () => {
    const state = createAgentModelState();
    state.turns[TURN_ID] = turn("Completed", "2026-08-18T12:00:05.000Z");
    const prompt = message({ sequence: 1 });
    const answer = message({ id: "answer", role: "assistant", content: "Done", sequence: 2 });
    const steer = message({ id: "steer", content: "Also check the tests", sequence: 3 });
    state.items.prompt = item("prompt", "message", { projection: "message", message: prompt }, STARTED_AT);
    state.items.answer = item("answer", "message", { projection: "message", message: answer }, "2026-08-18T12:00:01.000Z");
    state.items.steer = item("steer", "message", { projection: "message", message: steer }, "2026-08-18T12:00:02.000Z");
    const projection = projectCanonicalMessageList({ threadId: THREAD_ID, state, messages: [], toolCalls: [], thoughtSegments: [] });
    expect(projection?.messages.map((entry) => entry.id)).toEqual(["child-prompt", "answer", "steer"]);
  });

  it("still ends child reasoning when a later private provider record arrives", () => {
    const state = createAgentModelState();
    state.turns[TURN_ID] = turn("Running");
    state.items.reasoning = item("reasoning", "reasoning", { projection: "codexChildReasoning", content: "Checking the repository" }, STARTED_AT, "2026-08-18T12:00:01.000Z");
    state.items.private = item("private", "message", { projection: "providerRuntimeEvent" }, "2026-08-18T12:00:02.000Z");
    const projection = projectCanonicalMessageList({ threadId: THREAD_ID, state, messages: [], toolCalls: [], thoughtSegments: [] });

    expect(projection?.thoughtSegments).toEqual([{ text: "Checking the repository", startedAt: 1787054400000,
      endedAt: 1787054401000, isExplicitNonFinal: true, kind: "reasoning" }]);
    expect(projection?.messages).toEqual([]);
  });

  it("does not end current reasoning because another turn has a later private record", () => {
    const state = createAgentModelState();
    state.turns[TURN_ID] = turn("Running");
    state.items.reasoning = item("reasoning", "reasoning", { projection: "codexChildReasoning", content: "Checking the repository" }, STARTED_AT);
    state.items.private = item("private", "message", { projection: "providerRuntimeEvent" }, "2026-08-18T12:00:02.000Z", undefined, "other-turn");
    const projection = projectCanonicalMessageList({ threadId: THREAD_ID, state, messages: [], toolCalls: [], thoughtSegments: [] });

    expect(projection?.thoughtSegments).toEqual([{ text: "Checking the repository", startedAt: 1787054400000,
      isExplicitNonFinal: true, kind: "reasoning" }]);
  });

  it("counts provider-neutral tools only within the displayed thread and turn", () => {
    const state = createAgentModelState();
    state.turns[TURN_ID] = turn("Completed", "2026-08-18T12:00:05.000Z");
    const answer = message({ id: "answer", role: "assistant", sequence: 1 });
    state.items.answer = item("answer", "message", { projection: "message", message: answer }, STARTED_AT);
    const record = (id: string, toolName = "Read", parent: string | null = null) => ({
      id, message_id: answer.id, parent_tool_call_id: parent, tool_name: toolName,
      input_summary: "{}", output_summary: "done", status: "completed",
      started_at: STARTED_AT, completed_at: STARTED_AT, sort_order: 0,
    });
    for (const id of ["read", "agent", "nested", "older", "other-thread"]) {
      state.items[id] = item(id, "tool-call", {
        projection: "toolCall",
        record: record(id, id === "agent" ? "Agent" : "Read", id === "nested" ? "agent" : null),
      }, STARTED_AT);
    }
    state.items.older!.turnId = "older-turn";
    state.items["other-thread"]!.threadId = "other-thread";
    const projection = projectCanonicalMessageList({
      threadId: THREAD_ID, state, messages: [answer], toolCalls: [], thoughtSegments: [],
    });
    expect(projection?.turnSummariesByMessageId.answer).toMatchObject({
      counts: { steps: 2, subagents: 1 }, durationMs: 5_000,
    });
  });

  it("does not count a task-list write as a step", () => {
    const state = createAgentModelState();
    state.turns[TURN_ID] = turn("Completed", "2026-08-18T12:00:05.000Z");
    const answer = message({ id: "answer", role: "assistant", sequence: 1 });
    state.items.answer = item("answer", "message", { projection: "message", message: answer }, STARTED_AT);
    for (const [id, toolName] of [["todo", "TodoWrite"], ["read", "Read"]] as const) {
      state.items[id] = item(id, "tool-call", {
        projection: "toolCall",
        record: {
          id, message_id: answer.id, parent_tool_call_id: null, tool_name: toolName,
          input_summary: "{}", output_summary: "done", status: "completed",
          started_at: STARTED_AT, completed_at: STARTED_AT, sort_order: 0,
        },
      }, STARTED_AT);
    }
    const projection = projectCanonicalMessageList({
      threadId: THREAD_ID, state, messages: [answer], toolCalls: [], thoughtSegments: [],
    });
    expect(projection?.turnSummariesByMessageId.answer?.counts.steps).toBe(1);
  });

  it("projects active child reasoning and a completed tool into shared timeline inputs", () => {
    const state = createAgentModelState();
    state.turns[TURN_ID] = turn("Running");
    state.items.reasoning = item(
      "reasoning",
      "reasoning",
      { projection: "codexChildReasoning", content: "Reading the file" },
      "2026-08-18T12:00:01.000Z",
    );
    state.items.call = item(
      "call",
      "tool-call",
      {
        projection: "codexChildToolCall",
        nativeItemId: "native-read",
        toolName: "Read",
        toolInput: { path: "README.md" },
      },
      "2026-08-18T12:00:02.000Z",
    );
    state.items.result = item(
      "result",
      "tool-result",
      {
        projection: "codexChildToolResult",
        nativeItemId: "native-read",
        output: "contents",
        isError: false,
      },
      "2026-08-18T12:00:03.000Z",
    );

    const projection = projectCanonicalMessageList({
      threadId: THREAD_ID,
      state,
      messages: [message()],
      toolCalls: [],
      thoughtSegments: [],
    });

    expect(projection).toMatchObject({
      agentDisplayState: { phase: "streaming" },
      agentStartTime: Date.parse(STARTED_AT),
      thoughtSegments: [{ text: "Reading the file", isExplicitNonFinal: true }],
      toolCalls: [{
        id: "native-read",
        toolName: "Read",
        toolInput: { path: "README.md" },
        output: "contents",
        isError: false,
        isComplete: true,
      }],
    });
    expect(projection?.messages.map((entry) => entry.id)).toEqual(["child-prompt"]);
  });

  it("folds completed child tools above the final answer and closes it with a meta line", () => {
    const state = createAgentModelState();
    state.turns[TURN_ID] = turn("Completed", "2026-08-18T12:00:05.000Z", {
      permissionMode: "supervised",
      approvalReviewMode: "manual",
      approvalReviewReason: "provider-version-unsupported",
    });
    const prompt = message({ sequence: -1 });
    const opening = message({
      id: "child-open",
      role: "assistant",
      content: "ACTIVE_OPEN_A71C",
      sequence: 0,
      timestamp: "2026-08-18T12:00:01.000Z",
    });
    const answer = message({
      id: "child-answer",
      role: "assistant",
      content: "ACTIVE_STREAM_PROOF_A71C",
      sequence: 1,
      timestamp: "2026-08-18T12:00:04.000Z",
    });
    const protocolNotice = message({
      id: "protocol-notice",
      role: "system",
      content: "Codex sent an update this client does not recognize (thread/goal/cleared).",
      sequence: 2,
      timestamp: "2026-08-18T12:00:05.000Z",
    });
    state.items.opening = item(
      "opening",
      "message",
      { projection: "message", message: opening },
      opening.timestamp,
    );
    state.items.answer = item(
      "answer",
      "message",
      { projection: "message", message: answer },
      answer.timestamp,
    );
    state.items.reasoning = item(
      "reasoning",
      "reasoning",
      { projection: "codexChildReasoning", content: "Done" },
      "2026-08-18T12:00:02.000Z",
    );
    state.items.call = item(
      "call",
      "tool-call",
      {
        projection: "codexChildToolCall",
        nativeItemId: "native-read",
        toolName: "Read",
        toolInput: { path: "README.md" },
      },
      "2026-08-18T12:00:03.000Z",
    );
    state.items.result = item(
      "result",
      "tool-result",
      {
        projection: "codexChildToolResult",
        nativeItemId: "native-read",
        output: "contents",
        isError: false,
      },
      "2026-08-18T12:00:03.500Z",
    );

    const projection = projectCanonicalMessageList({
      threadId: THREAD_ID,
      state,
      messages: [prompt, opening, answer, protocolNotice],
      toolCalls: [],
      thoughtSegments: [],
    });

    expect(projection?.agentDisplayState).toEqual({ phase: "completed" });
    expect(projection?.messages.map((entry) => entry.id)).toEqual([
      "child-prompt",
      "child-open",
      "child-answer",
      "protocol-notice",
    ]);
    expect(projection?.thoughtSegments).toEqual([expect.objectContaining({ text: "Done" })]);
    expect(projection?.currentTurnMessageId).toBe("child-answer");
    expect(projection?.assistantResponseKeys).toEqual({
      "child-answer": `canonical-turn-response:${TURN_ID}`,
    });
    expect(projection?.turnSummariesByMessageId).toEqual({
      "child-answer": {
        counts: { steps: 1, thoughts: 1, subagents: 0 },
        durationMs: 5_000,
        startedAt: expect.any(Number),
        endedAt: expect.any(Number),
        approvalReview: { mode: "manual", reason: "provider-version-unsupported" },
      },
    });
    const timeline = createTranscriptItemProjector()({
      messages: projection!.messages,
      agentDisplayState: projection!.agentDisplayState,
      agentStartTime: projection!.agentStartTime,
      streamingText: projection!.streamingText,
      toolCalls: projection!.toolCalls,
      thoughtSegments: projection!.thoughtSegments,
      currentTurn: {
        threadId: THREAD_ID,
        messageId: projection!.currentTurnMessageId,
        responseKey: projection!.currentTurnResponseKey,
        responseKeysByMessageId: projection!.assistantResponseKeys,
      },
      turnSummariesByMessageId: projection!.turnSummariesByMessageId,
    });
    expect(timeline.map((row) => {
      if (row.type === "message") return `message:${row.message.id}`;
      if (row.type === "narrative-flow") return `tools:${row.toolCalls.map((call) => call.id).join(",")}`;
      if (row.type === "work-fold" || row.type === "turn-meta-line") return `${row.type}:${row.messageId}`;
      return row.type;
    })).toEqual([
      "message:child-prompt",
      "message:child-open",
      "work-fold:child-answer",
      "tools:native-read",
      "message:child-answer",
      "message:protocol-notice",
    ]);
    // The closing meta line is gone; the step summary now rides on the answer row.
    expect(timeline.find((row) => row.type === "message" && row.message.id === "child-answer")).toMatchObject({
      turnCounts: { steps: 1, subagents: 0 },
    });
  });

  it("does not project an approval-review lifecycle for Full Access", () => {
    const state = createAgentModelState();
    state.turns[TURN_ID] = turn("Completed", "2026-08-18T12:00:05.000Z", {
      permissionMode: "full",
      approvalReviewMode: "manual",
      approvalReviewReason: "full-access-bypasses-approval-review",
    });
    const answer = message({ id: "child-answer", role: "assistant", content: "ok", sequence: 1, timestamp: "2026-08-18T12:00:04.000Z" });
    state.items.answer = item("answer", "message", { projection: "message", message: answer }, answer.timestamp);

    const projection = projectCanonicalMessageList({
      threadId: THREAD_ID,
      state,
      messages: [message(), answer],
      toolCalls: [],
      thoughtSegments: [],
    });

    expect(projection?.turnSummariesByMessageId["child-answer"]?.approvalReview).toBeUndefined();
  });

  it("projects an active child answer as the current assistant row without summarizing its turn", () => {
    const state = createAgentModelState();
    state.turns[TURN_ID] = turn("Running");
    const answer = message({
      id: "child-answer",
      role: "assistant",
      content: "Still working",
      sequence: 1,
      timestamp: "2026-08-18T12:00:04.000Z",
    });
    state.items.answer = item(
      "answer",
      "message",
      { projection: "message", message: answer },
      answer.timestamp,
    );

    const projection = projectCanonicalMessageList({
      threadId: THREAD_ID,
      state,
      messages: [message()],
      toolCalls: [],
      thoughtSegments: [],
    });

    expect(projection).toMatchObject({
      messages: [expect.objectContaining({ id: "child-prompt" }), expect.objectContaining({ id: "child-answer" })],
      streamingText: undefined,
      agentDisplayState: { phase: "streaming" },
    });
    const timeline = createTranscriptItemProjector()({
      messages: projection!.messages,
      agentDisplayState: projection!.agentDisplayState,
      agentStartTime: projection!.agentStartTime,
      streamingText: projection!.streamingText,
      toolCalls: projection!.toolCalls,
      thoughtSegments: projection!.thoughtSegments,
      currentTurn: {
        threadId: THREAD_ID,
        messageId: projection!.currentTurnMessageId,
        responseKey: projection!.currentTurnResponseKey,
        responseKeysByMessageId: projection!.assistantResponseKeys,
      },
      turnSummariesByMessageId: projection!.turnSummariesByMessageId,
    });
    expect(timeline.filter((row) => row.type === "message").map((row) => row.message.content))
      .toEqual(["Inspect README.md", "Still working"]);
    expect(projection?.turnSummariesByMessageId).toEqual({});
  });

  it("renders accepted child text once across running tools, hydration, and completion", () => {
    const state = createAgentModelState();
    state.turns[TURN_ID] = turn("Running");
    const prompt = message();
    const answer = message({
      id: "child-answer", role: "assistant", content: "CHILD_PREFIX", sequence: 1,
      timestamp: "2026-08-18T12:00:03.000Z",
    });
    state.items.prompt = item("prompt", "message", { projection: "message", message: prompt }, STARTED_AT);
    state.items.answer = item("answer", "message", { projection: "message", message: answer }, answer.timestamp);
    state.items.reasoning = item("reasoning", "reasoning", {
      projection: "codexChildReasoning", content: "Reading the file",
    }, "2026-08-18T12:00:01.000Z");
    state.items.call = item("call", "tool-call", {
      projection: "codexChildToolCall", nativeItemId: "native-read", toolName: "Read",
      toolInput: { path: "README.md" },
    }, "2026-08-18T12:00:02.000Z");

    for (const hydratedMessages of [[], [prompt, answer]]) {
      const projection = projectCanonicalMessageList({
        threadId: THREAD_ID, state, messages: hydratedMessages, toolCalls: [], thoughtSegments: [],
      });
      if (!projection) throw new Error("Expected the accepted child projection");
      const timeline = createTranscriptItemProjector()({
        ...projection,
        agentStartTime: projection.agentStartTime,
        currentTurn: {
          threadId: THREAD_ID, messageId: projection.currentTurnMessageId,
          responseKey: projection.currentTurnResponseKey,
          responseKeysByMessageId: projection.assistantResponseKeys,
        },
      });
      const rows = expandTranscriptNarrative(timeline, {}, new Set(timeline.filter((row) => row.type === "live-work-fold").flatMap((row) => [row.key, `turn-header:${row.key}`])));
      expect(rows.map((row) => {
        if (row.type === "message") return `message:${row.message.content}`;
        if (row.type === "narrative-row") return row.item.type;
        return row.type;
      })).toEqual([
        "message:Inspect README.md", "live-turn-header", "tool-group", "thought", "live-work-fold",
      ]);
      expect(rows.filter((row) => row.type === "narrative-row" && row.item.type === "thought"))
        .toMatchObject([{ item: { type: "thought", segment: { text: "CHILD_PREFIX" } } }]);
      expect(rows.filter((row) => row.type === "message" && row.message.content === "CHILD_PREFIX"))
        .toHaveLength(0);
      expect(projection.turnSummariesByMessageId).toEqual({});
    }

    state.turns[TURN_ID] = turn("Completed", "2026-08-18T12:00:04.000Z");
    const completed = projectCanonicalMessageList({
      threadId: THREAD_ID, state, messages: [prompt, answer], toolCalls: [], thoughtSegments: [],
    });
    expect(completed?.messages.filter((entry) => entry.content === "CHILD_PREFIX")).toHaveLength(1);
    expect(completed?.turnSummariesByMessageId[answer.id]).toMatchObject({
      counts: { steps: 1, thoughts: 1, subagents: 0 }, durationMs: 4_000,
    });
  });

  it("summarizes structured activity for every completed child turn", () => {
    const state = createAgentModelState();
    const secondTurnId = "canonical-turn-2";
    state.turns[TURN_ID] = turn("Completed", "2026-08-18T12:00:05.000Z", { permissionMode: "supervised" });
    state.turns[secondTurnId] = turn("Completed", "2026-08-18T12:01:05.000Z", {
      id: secondTurnId,
      permissionMode: "supervised",
      startedAt: "2026-08-18T12:01:00.000Z",
      createdAt: "2026-08-18T12:01:00.000Z",
      updatedAt: "2026-08-18T12:01:05.000Z",
    });
    const firstAnswer = message({
      id: "child-answer-1",
      role: "assistant",
      content: "First answer",
      sequence: 1,
      timestamp: "2026-08-18T12:00:04.000Z",
    });
    const secondPrompt = message({
      id: "child-prompt-2",
      content: "Follow up",
      sequence: 2,
      timestamp: "2026-08-18T12:01:00.000Z",
    });
    const secondAnswer = message({
      id: "child-answer-2",
      role: "assistant",
      content: "Second answer",
      sequence: 3,
      timestamp: "2026-08-18T12:01:04.000Z",
    });
    state.items.firstCall = item(
      "first-call",
      "tool-call",
      { projection: "codexChildToolCall", nativeItemId: "read-1", toolName: "Read" },
      "2026-08-18T12:00:01.000Z",
    );
    state.items.firstResult = item(
      "first-result",
      "tool-result",
      { projection: "codexChildToolResult", nativeItemId: "read-1", output: "ok" },
      "2026-08-18T12:00:02.000Z",
      "2026-08-18T12:00:03.000Z",
    );
    state.items.firstAnswer = item(
      "first-answer",
      "message",
      { projection: "message", message: firstAnswer },
      firstAnswer.timestamp,
    );
    state.items.secondCall = item(
      "second-call",
      "tool-call",
      { projection: "codexChildToolCall", nativeItemId: "read-2", toolName: "Read" },
      "2026-08-18T12:01:01.000Z",
      "2026-08-18T12:01:01.000Z",
      secondTurnId,
    );
    state.items.secondResult = item(
      "second-result",
      "tool-result",
      { projection: "codexChildToolResult", nativeItemId: "read-2", output: "ok" },
      "2026-08-18T12:01:02.000Z",
      "2026-08-18T12:01:03.000Z",
      secondTurnId,
    );
    state.items.secondAnswer = item(
      "second-answer",
      "message",
      { projection: "message", message: secondAnswer },
      secondAnswer.timestamp,
      secondAnswer.timestamp,
      secondTurnId,
    );

    const projection = projectCanonicalMessageList({
      threadId: THREAD_ID,
      state,
      messages: [message(), firstAnswer, secondPrompt, secondAnswer],
      toolCalls: [],
      thoughtSegments: [],
    });

    expect(projection?.messages.map((entry) => entry.id)).toEqual([
      "child-prompt",
      "child-answer-1",
      "child-prompt-2",
      "child-answer-2",
    ]);
    expect(projection?.turnSummariesByMessageId).toEqual({
      "child-answer-1": {
        counts: { steps: 1, thoughts: 0, subagents: 0 },
        durationMs: 5_000,
        startedAt: Date.parse("2026-08-18T12:00:00.000Z"),
        endedAt: Date.parse("2026-08-18T12:00:05.000Z"),
        approvalReview: { mode: "manual", reason: "manual-requested" },
      },
      "child-answer-2": {
        counts: { steps: 1, thoughts: 0, subagents: 0 },
        durationMs: 5_000,
        startedAt: Date.parse("2026-08-18T12:01:00.000Z"),
        endedAt: Date.parse("2026-08-18T12:01:05.000Z"),
        approvalReview: { mode: "manual", reason: "manual-requested" },
      },
    });
  });

  it("keeps full canonical activity in summaries while bounding visible tool projection", () => {
    const state = createAgentModelState();
    state.turns[TURN_ID] = turn("Completed", "2026-08-18T12:03:00.000Z");
    const answer = message({
      id: "child-answer",
      role: "assistant",
      content: "Done",
      sequence: 1,
      timestamp: "2026-08-18T12:02:59.000Z",
    });
    state.items.answer = item(
      "answer",
      "message",
      { projection: "message", message: answer },
      answer.timestamp,
    );

    for (let index = 0; index < 170; index += 1) {
      const nativeItemId = `tool-${String(index).padStart(3, "0")}`;
      const callTime = new Date(Date.parse(STARTED_AT) + index * 1_000).toISOString();
      const resultTime = new Date(Date.parse(STARTED_AT) + index * 1_000 + 500).toISOString();
      state.items[`call-${index}`] = item(
        `call-${index}`,
        "tool-call",
        { projection: "codexChildToolCall", nativeItemId, toolName: "Read" },
        callTime,
      );
      state.items[`result-${index}`] = item(
        `result-${index}`,
        "tool-result",
        { projection: "codexChildToolResult", nativeItemId, output: "ok" },
        resultTime,
      );
    }

    const projection = projectCanonicalMessageList({
      threadId: THREAD_ID,
      state,
      messages: [message(), answer],
      toolCalls: [],
      thoughtSegments: [],
    });

    const visibleIds = projection?.toolCalls.map((call) => call.id);
    expect(visibleIds).toHaveLength(32);
    expect(visibleIds?.[0]).toBe("tool-138");
    expect(visibleIds?.at(-1)).toBe("tool-169");
    expect(projection?.turnSummariesByMessageId["child-answer"]?.counts.steps).toBe(170);
  });
});
