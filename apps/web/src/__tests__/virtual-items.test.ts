import { createMockMessage } from "@mcode/contracts/testing";
import { PLAN_ANSWER_MESSAGE_PREFIX } from "@mcode/contracts/models/plan-questions";
import { describe, it, expect } from "vitest";
import {
  buildStableItems,
  buildVolatileItems,
  buildVirtualItems,
  createVolatileItemsBuilder,
  createTranscriptItemProjector,
  createVirtualItemsBuilder,
  agentDisplayStateFromRuntimePhase,
  agentMessageItemKey,
  liveFinalResponseItemKey,
} from "@/features/conversation/messages/virtual-items";
import type { ChatVirtualItem } from "@/features/conversation/messages/virtual-items";
import type { ThoughtSegment } from "@/features/conversation/narrative/types";
import { buildNarrativeItems } from "@/features/conversation/narrative/build-narrative";
import { estimateMessageListItemHeight } from "@/features/conversation/messages/message-list-virtualization";
import type { Message, ToolCall, HookExecution, ToolCallRecord, HookExecutionRecord } from "@/transport/types";
import type { TurnFileEvidence } from "@mcode/contracts/models/turn-file-evidence";
import { createFileEvidenceEvent } from "@/stores/thread-store/file-evidence-test-builder";

const STREAMING_AGENT = { phase: "streaming" } as const;
const COMPLETED_AGENT = { phase: "completed" } as const;

it("omits the hidden planning answer payload without dropping its attached files", () => {
  const answer = makeMessage({ role: "user", content: `${PLAN_ANSWER_MESSAGE_PREFIX}\n- Named export` });
  expect(buildStableItems([answer])).toEqual([]);
  const attached = { ...answer, attachments: [{ id: "file-1", name: "requirements.txt", mimeType: "text/plain", sizeBytes: 8 }] };
  expect(buildStableItems([attached]).map((item) => item.type)).toEqual(["message"]);
});

it("opens text only for the current active response and keeps historical messages settled", () => {
  const historical = makeMessage({ id: "old" });
  const current = makeMessage({ id: "current", sequence: 2 });
  const items = buildStableItems([historical, current], undefined, undefined,
    { threadId: "thread-1", messageId: "current", responseKey: "current-response" },
    undefined, undefined, { phase: "streaming" }, true);
  expect(items.find((item) => item.type === "message" && item.message.id === "old")).toMatchObject({ textIsStreaming: undefined });
  expect(items.find((item) => item.type === "message" && item.message.id === "current")).toMatchObject({ textIsStreaming: true });
});

describe("activity heading row identity", () => {
  it("updates for heading changes and closure but preserves the row during body deltas", () => {
    const build = createVolatileItemsBuilder();
    const indicator = (text: string, endedAt?: number) => build(
      [], STREAMING_AGENT, 1000, undefined, undefined,
      [{ text, startedAt: 1000, isExplicitNonFinal: true, ...(endedAt === undefined ? {} : { endedAt }) }],
    ).find((item) => item.type === "narrative-indicator");
    const first = indicator("**Inspecting layout**");
    expect(first).toMatchObject({ status: { label: "Inspecting layout", icon: "layers" } });
    expect(indicator("**Inspecting layout**\nMore body text")).toBe(first);
    const next = indicator("**Checking tests**");
    expect(next).not.toBe(first);
    expect(next).toMatchObject({ status: { label: "Checking tests", icon: "layers" } });
    expect(indicator("**Checking tests**", 2000)).toMatchObject({ status: { label: "Thinking", icon: "layers" } });
  });
});

function makeMessage(overrides: Partial<Message> = {}): Message {
  return createMockMessage({
    id: "msg-1",
    thread_id: "thread-1",
    role: "assistant",
    content: "Hello world",
    tokens_used: null,
    timestamp: "2026-01-01T00:00:00Z",
    sequence: 1,
    ...overrides,
  });
}

function makeToolCall(overrides: Partial<ToolCall> = {}): ToolCall {
  return {
    id: "tc-1",
    toolName: "Read",
    toolInput: {},
    output: null,
    isError: false,
    isComplete: false,
    ...overrides,
  };
}

function makeToolRecord(overrides: Partial<ToolCallRecord> = {}): ToolCallRecord {
  return {
    id: "record-tool-1",
    message_id: "a1",
    parent_tool_call_id: null,
    tool_name: "Read",
    input_summary: "",
    output_summary: "",
    status: "completed",
    started_at: "2026-01-01T00:00:00Z",
    completed_at: "2026-01-01T00:00:01Z",
    sort_order: 1,
    ...overrides,
  };
}

function makeHookRecord(overrides: Partial<HookExecutionRecord> = {}): HookExecutionRecord {
  return {
    id: "hook-1",
    message_id: "a1",
    hook_name: "PreToolUse",
    tool_name: "Bash",
    phase: "permission",
    payload: "{}",
    duration_ms: 12,
    did_block: false,
    started_at: "2026-01-01T00:00:00Z",
    ended_at: "2026-01-01T00:00:00.012Z",
    sort_order: 1,
    ...overrides,
  };
}

/** Helper: build virtual items from raw inputs using the 3-function API. */
function buildAll(
  messages: readonly Message[],
  toolCalls: readonly ToolCall[],
  streamingText: string | undefined,
  agentDisplayState: typeof STREAMING_AGENT | typeof COMPLETED_AGENT,
  agentStartTime: number | undefined,
  responseMessageId?: string,
): ChatVirtualItem[] {
  const stable = buildStableItems(messages);
  const volatile = buildVolatileItems(toolCalls, agentDisplayState, agentStartTime, streamingText);
  return buildVirtualItems(stable, volatile, toolCalls.length > 0, responseMessageId);
}

describe("buildStableItems", () => {
  it("omits routine notice rows while preserving security, approvals, and errors", () => {
    const routineKinds = ["warning", "configuration", "deprecation", "authentication-recovered"] as const;
    const routine = routineKinds.map((kind) => makeMessage({
      id: kind, role: "system", systemNotice: { kind, presentation: "timeline" },
    }));
    const retained = [
      makeMessage({ id: "security", role: "system", systemNotice: { kind: "security", presentation: "timeline" } }),
      makeMessage({ id: "approval", role: "system", content: "Manual approval is required before Codex can continue.", systemNotice: { kind: "diagnostic", presentation: "timeline" } }),
      makeMessage({ id: "error", role: "system", content: "Provider failed to start" }),
    ];
    expect(buildStableItems([...routine, ...retained])).toEqual(buildStableItems(retained));
    expect(buildStableItems(retained)).toHaveLength(3);
  });

  it("keeps the note that a restart stopped background commands, unlike a provider warning", () => {
    const restartNote = makeMessage({
      id: "restart", role: "system", content: "Background commands were stopped when Mcode restarted.",
      systemNotice: { kind: "warning", presentation: "timeline", noticeKey: "background-restart:abc" },
    });
    const providerWarning = makeMessage({
      id: "provider", role: "system", systemNotice: { kind: "warning", presentation: "timeline", noticeKey: "provider:abc" },
    });
    expect(buildStableItems([restartNote, providerWarning])).toEqual(buildStableItems([restartNote]));
    expect(buildStableItems([restartNote])).toHaveLength(1);
  });

  it("does not add a separate hook row before the final response", () => {
    const hooks = [{ hookName: "Setup", hookType: "permission" as const, status: "completed" as const, startedAt: 1, outputLines: [], fullOutput: [] }];
    const active = buildVolatileItems([], STREAMING_AGENT, 1, "Answer", hooks);
    expect(active.map((item) => item.type)).toEqual(["live-work-fold", "narrative-flow", "message", "narrative-indicator"]);
    const completed = buildVolatileItems([], COMPLETED_AGENT, 1, undefined, hooks);
    expect(completed).toEqual([]);
  });

  it("appends new turn activity after a prior answer until its own response persists", () => {
    const stable = buildStableItems([makeMessage({ id: "prior-answer" })]);
    const volatile = buildVolatileItems([makeToolCall()], STREAMING_AGENT, 1, undefined);
    const project = createVirtualItemsBuilder();
    expect(project(stable, volatile, true).map((item) => item.key)).toEqual([
      "prior-answer", "live-work-fold:__active_thread__", "narrative-flow", "narrative-indicator",
    ]);
    expect(project(stable, volatile, true, "new-answer").map((item) => item.key)).toEqual([
      "prior-answer", "live-work-fold:__active_thread__", "narrative-flow", "narrative-indicator",
    ]);
    expect(project(stable, volatile, true, "prior-answer").map((item) => item.key)).toEqual([
      "live-work-fold:__active_thread__", "narrative-flow", "prior-answer", "narrative-indicator",
    ]);
  });

  it("maps each runtime phase into an explicit agent display state", () => {
    expect(agentDisplayStateFromRuntimePhase("running")).toEqual({ phase: "streaming" });
    expect(agentDisplayStateFromRuntimePhase("finalizing")).toEqual({ phase: "finalizing" });
    expect(agentDisplayStateFromRuntimePhase("completed")).toEqual({ phase: "completed" });
    expect(agentDisplayStateFromRuntimePhase("errored", "Provider request failed")).toEqual({
      phase: "errored",
      reason: "Provider request failed",
    });
    expect(agentDisplayStateFromRuntimePhase("cancelled")).toEqual({ phase: "cancelled" });
    expect(agentDisplayStateFromRuntimePhase("interrupted")).toEqual({ phase: "interrupted" });
  });

  it("does not emit empty persisted chrome before records are loaded", () => {
    const messages: Message[] = [
      makeMessage({ id: "u1", role: "user", content: "hi" }),
      makeMessage({ id: "a1", role: "assistant", content: "hello" }),
    ];
    const items = buildStableItems(messages);
    expect(items.map((i) => i.type)).toEqual(["message", "message"]);
  });

  it("folds a settled turn's work above its answer and reports its steps in the answer's action row", () => {
    const messages: Message[] = [
      makeMessage({ id: "u1", role: "user", content: "hi" }),
      makeMessage({ id: "a1", role: "assistant", content: "hello" }),
    ];
    const items = buildStableItems(messages, undefined, undefined, undefined, {
      a1: {
        tools: [makeToolRecord({ message_id: "a1" })],
        thoughts: [],
        approvals: [], hooks: [makeHookRecord({ message_id: "a1", phase: "stop", sort_order: 2 })],
      },
    });
    expect(items.map((i) => i.type)).toEqual(["message", "work-fold", "message"]);
    expect(items[1]).toEqual({
      key: "work-fold:a1",
      type: "work-fold",
      messageId: "a1",
      messageContent: "hello",
      outcome: undefined,
      durationMs: 1_000,
      startedAt: expect.any(Number),
      endedAt: expect.any(Number),
    });
    expect(items[2]).toMatchObject({ type: "message", turnCounts: { steps: 1, subagents: 0 } });
  });

  it("does not fold a turn whose only records are hooks", () => {
    const messages: Message[] = [
      makeMessage({ id: "u1", role: "user", content: "hi" }),
      makeMessage({ id: "a1", role: "assistant", content: "hello" }),
    ];
    const items = buildStableItems(messages, undefined, undefined, undefined, {
      a1: {
        tools: [],
        thoughts: [],
        approvals: [], hooks: [makeHookRecord({ message_id: "a1", phase: "stop" })],
      },
    });

    expect(items.map((i) => i.type)).toEqual(["message", "message"]);
  });

  it("builds the fold and the answer's step counts from the canonical summary", () => {
    const messages: Message[] = [
      makeMessage({ id: "u1", role: "user", content: "hi" }),
      { ...makeMessage({ id: "a1", role: "assistant", content: "hello" }), outcome: "cancelled" } as Message,
    ];
    const items = buildStableItems(messages, undefined, undefined, undefined, undefined, {
      a1: {
        counts: { steps: 7, thoughts: 2, subagents: 1 },
        durationMs: 18_000,
        approvalReview: { mode: "manual", reason: "manual-requested" },
      },
    });

    expect(items.map((i) => i.type)).toEqual(["message", "work-fold", "message"]);
    expect(items[1]).toMatchObject({ outcome: "cancelled", durationMs: 18_000, approvalNote: "Manual approval selected." });
    expect(items[2]).toMatchObject({ turnCounts: { steps: 7, subagents: 1 } });
  });

  describe("turn endings", () => {
    const summary = {
      a1: { counts: { steps: 2, thoughts: 0, subagents: 0 }, durationMs: 5_000, approvalReview: { mode: "manual", reason: "manual-requested" } },
    } as const;
    const failed = { style: "filled", icon: "failed", title: "Codex couldn't finish this turn", primary: { action: "retry", label: "Retry" } } as const;
    const endingsFor = (messageId: string, foldLabel: string | null) => ({
      [messageId]: { turnId: "turn-1", providerId: "codex" as const, executionId: "execution-1", view: { foldLabel, notice: failed } },
    });
    const build = (messages: Message[], endings: ReturnType<typeof endingsFor>) =>
      buildStableItems(messages, undefined, undefined, undefined, undefined, summary, undefined, undefined, undefined, endings);

    it("closes a failed turn with its notice after the answer", () => {
      const items = build(
        [makeMessage({ id: "u1", role: "user" }), makeMessage({ id: "a1", role: "assistant" })],
        endingsFor("a1", "Failed after 5s"),
      );

      expect(items.map((item) => item.key)).toEqual(["u1", "work-fold:a1", "a1", "turn-end-notice:a1"]);
      expect(items.at(-1)).toEqual({ key: "turn-end-notice:a1", type: "turn-end-notice", messageId: "a1", turnId: "turn-1", providerId: "codex", notice: failed });
    });

    it("hides the fold when the provider never started", () => {
      const items = build(
        [makeMessage({ id: "u1", role: "user" }), makeMessage({ id: "a1", role: "assistant" })],
        endingsFor("a1", null),
      );

      expect(items.map((item) => item.key)).toEqual(["u1", "a1", "turn-end-notice:a1"]);
    });

    it("puts the notice under the prompt when the turn has no reply", () => {
      const items = build([makeMessage({ id: "u1", role: "user" })], endingsFor("u1", null));

      expect(items.map((item) => item.key)).toEqual(["u1", "turn-end-notice:u1"]);
    });

    const withEvidence = (messages: Message[], endings: ReturnType<typeof endingsFor>, evidence: TurnFileEvidence) =>
      buildStableItems(messages, undefined, undefined, undefined, undefined, summary, undefined, undefined, undefined, endings,
        undefined, undefined, { "execution-1": createFileEvidenceEvent(evidence) });
    const evidenceNotice = (items: ReturnType<typeof buildStableItems>) =>
      items.find((item) => item.key.startsWith("turn-file-evidence:"));

    it("shows no row while changed files are still being tracked, so it cannot linger under a finished turn", () => {
      const noReply = withEvidence([makeMessage({ id: "u1", role: "user" })], endingsFor("u1", null), { state: "tracking" });
      expect(noReply.map((item) => item.key)).toEqual(["u1", "turn-end-notice:u1"]);

      const answered = withEvidence(
        [makeMessage({ id: "u1", role: "user" }), makeMessage({ id: "a1", role: "assistant" })],
        endingsFor("a1", "Failed after 5s"),
        { state: "tracking" },
      );
      expect(evidenceNotice(answered)).toBeUndefined();
    });

    it("shows the result row once tracked files resolve to a report", () => {
      const items = withEvidence([makeMessage({ id: "u1", role: "user" })], endingsFor("u1", null), { state: "recorded", filesChanged: ["src/a.ts"] });

      expect(evidenceNotice(items)).toMatchObject({ type: "turn-end-notice", notice: { title: "Changed 1 file" } });
    });

    it("names why changed files are unavailable and how many the agent reported", () => {
      const items = withEvidence(
        [makeMessage({ id: "u1", role: "user" }), makeMessage({ id: "a1", role: "assistant" })],
        endingsFor("a1", "Failed after 5s"),
        { state: "unavailable", reason: "capture-failed", knownPaths: ["src/a.ts", "src/b.ts"] },
      );

      expect(evidenceNotice(items)).toMatchObject({ notice: {
        title: "Changed files unavailable",
        detail: "Git snapshot failed. The agent reported 2 changed files.",
      } });
    });

    it("adds no evidence notice once the recorded files show in the changes bar", () => {
      const items = buildStableItems(
        [makeMessage({ id: "u1", role: "user" }), makeMessage({ id: "a1", role: "assistant" })],
        { a1: ["src/a.ts"] }, "a1", undefined, undefined, summary, undefined, undefined, undefined, endingsFor("a1", "Failed after 5s"),
        undefined, undefined, { "execution-1": createFileEvidenceEvent({ state: "recorded", filesChanged: ["src/a.ts"] }) },
      );

      expect(items.some((item) => item.type === "turn-changes")).toBe(true);
      expect(evidenceNotice(items)).toBeUndefined();
    });

    it("counts recorded files under a reply whose changes bar is missing", () => {
      const items = withEvidence(
        [makeMessage({ id: "u1", role: "user" }), makeMessage({ id: "a1", role: "assistant" })],
        endingsFor("a1", "Failed after 5s"),
        { state: "recorded", filesChanged: ["src/a.ts"] },
      );

      expect(evidenceNotice(items)).toMatchObject({ notice: { title: "Changed 1 file" } });
    });

    it("counts recorded files under a prompt whose turn has no reply to carry the changes bar", () => {
      const items = withEvidence([makeMessage({ id: "u1", role: "user" })], endingsFor("u1", null),
        { state: "recorded", filesChanged: ["src/a.ts", "src/b.ts"] });

      expect(evidenceNotice(items)).toMatchObject({ notice: { title: "Changed 2 files" } });
    });

    it("keeps the evidence notice of a turn whose prompt is a hidden plan answer", () => {
      const answer = makeMessage({ id: "u1", role: "user", content: `${PLAN_ANSWER_MESSAGE_PREFIX}\n- Named export` });
      const items = withEvidence([answer], endingsFor("u1", null), { state: "unavailable", reason: "capture-failed", knownPaths: [] });

      expect(items.map((item) => item.key)).toEqual(["turn-file-evidence:u1"]);
    });
  });

  it("projects a completed current agent response without file-change metadata", () => {
    const items = buildStableItems(
      [makeMessage({ id: "a1", content: "completed response" })],
      {},
      undefined,
      {
        threadId: "thread-1",
        messageId: "a1",
        responseKey: "turn-response:thread-1:canonical",
      },
      undefined,
      {
        a1: {
          counts: { steps: 1, thoughts: 0, subagents: 0 },
          durationMs: 1_250,
        },
      },
    );

    expect(items).toContainEqual(expect.objectContaining({
      type: "message",
      message: expect.objectContaining({ id: "a1" }),
      agentDisplayState: { phase: "completed" },
    }));
  });

  it("projects finalizing state for the current agent response", () => {
    const items = buildStableItems(
      [makeMessage({ id: "a1", content: "partial response" })],
      {},
      undefined,
      {
        threadId: "thread-1",
        messageId: "a1",
        responseKey: "turn-response:thread-1:incomplete",
      },
      undefined,
      undefined,
      { phase: "finalizing" },
    );

    expect(items).toContainEqual(expect.objectContaining({
      type: "message",
      message: expect.objectContaining({ id: "a1" }),
      agentDisplayState: { phase: "finalizing" },
    }));
  });

  it("keeps prior agent responses completed while the next response streams", () => {
    const items = buildStableItems(
      [
        makeMessage({ id: "a1", sequence: 1, content: "Earlier response" }),
        makeMessage({ id: "a2", sequence: 2, content: "Current response" }),
      ],
      undefined,
      undefined,
      {
        threadId: "thread-1",
        messageId: "a2",
        responseKey: "turn-response:thread-1:current",
        responseKeysByMessageId: {
          a1: "turn-response:thread-1:earlier",
          a2: "turn-response:thread-1:current",
        },
      },
      undefined,
      undefined,
      STREAMING_AGENT,
    );

    const prior = items.find((item) => item.type === "message" && item.message.id === "a1");
    const current = items.find((item) => item.type === "message" && item.message.id === "a2");

    expect(prior).toMatchObject({ agentDisplayState: { phase: "completed" } });
    expect(current).toMatchObject({ agentDisplayState: { phase: "streaming" } });
  });

  it("projects completed state for legacy persisted current agent responses", () => {
    const items = buildStableItems(
      [makeMessage({ id: "a1", content: "persisted response" })],
      { a1: [] },
      undefined,
      {
        threadId: "thread-1",
        messageId: "a1",
        responseKey: "turn-response:thread-1:legacy",
      },
    );

    expect(items).toContainEqual(expect.objectContaining({
      type: "message",
      message: expect.objectContaining({ id: "a1" }),
      agentDisplayState: { phase: "completed" },
    }));
  });
});
describe("provider switch marker placement", () => {
  const user = makeMessage({ id: "u1", sequence: 1, role: "user", content: "continue on codex" });
  const marker = makeMessage({
    id: "switch-1", sequence: 2, role: "system", content: "Switched from Claude to Codex",
    providerSwitch: { fromProvider: "claude", toProvider: "codex", handoffId: "01J0000000000000000000000A" },
  });

  it("keeps the marker between the user message and the new provider's reply", () => {
    const reply = makeMessage({ id: "a1", sequence: 3, provider: "codex" });
    const keys = buildVirtualItems(buildStableItems([user, marker, reply]), [], false).map((item) => item.key);
    expect(keys.indexOf("switch-1")).toBeGreaterThan(keys.indexOf("u1"));
    expect(keys.indexOf("switch-1")).toBeLessThan(keys.indexOf("a1"));
  });

  it("puts the live turn after the marker and shows the marker once when the turn settles", () => {
    const responseKey = "turn-response:thread-1:switch";
    const currentTurn = { threadId: "thread-1", messageId: "a1", responseKey, responseKeysByMessageId: { a1: responseKey } };
    const volatile = buildVolatileItems([makeToolCall()], STREAMING_AGENT, 1, "working", undefined, undefined, currentTurn);
    const live = buildVirtualItems(buildStableItems([user, marker]), volatile, true).map((item) => item.key);
    expect(live.slice(0, 2)).toEqual(["u1", "switch-1"]);
    expect(live).toContain("narrative-flow");
    expect(live.at(-1)).toBe("narrative-indicator");

    const reply = makeMessage({ id: "a1", sequence: 3, provider: "codex" });
    const settled = buildVirtualItems(buildStableItems([user, marker, reply], undefined, null, currentTurn), [], false);
    expect(settled.filter((item) => item.key === "switch-1")).toHaveLength(1);
    expect(settled.filter((item) => item.type === "message" && item.message.id === "a1")).toHaveLength(1);
  });
});

describe("final response item keys", () => {
  it("derives the same key before and after the assistant message persists", () => {
    const liveKey = liveFinalResponseItemKey("thread-1", "turn-response:thread-1:abc");
    const persistedKey = agentMessageItemKey(
      makeMessage({ id: "persisted-msg", thread_id: "thread-1" }),
      {
        threadId: "thread-1",
        messageId: "persisted-msg",
        responseKey: "turn-response:thread-1:abc",
      },
    );

    expect(persistedKey).toBe(liveKey);
  });

  it("falls back to the persisted message id outside the active turn", () => {
    expect(agentMessageItemKey(makeMessage({ id: "persisted-msg" }))).toBe(
      "persisted-msg",
    );
  });

  it("keeps the inherited key after the active turn marker is cleared", () => {
    const persistedKey = agentMessageItemKey(
      makeMessage({ id: "persisted-msg", thread_id: "thread-1" }),
      {
        threadId: "thread-1",
        responseKeysByMessageId: {
          "persisted-msg": "turn-response:thread-1:abc",
        },
      },
    );

    expect(persistedKey).toBe("turn-response:thread-1:abc");
  });
});

describe("buildVolatileItems", () => {
  it("removes the status row immediately when a plan turn with tools settles", () => {
    const tools = [makeToolCall({ isComplete: true })];
    const settled = buildVolatileItems(tools, COMPLETED_AGENT, 1000, "", [], [], undefined, undefined, false,
      { stopPending: false, compacting: false, planning: true });
    expect(settled.filter((item) => item.type === "narrative-indicator")).toEqual([]);
  });

  it("returns narrative-flow item when agent is running with tool calls", () => {
    const toolCalls = [makeToolCall({ id: "t1" })];
    const items = buildVolatileItems(toolCalls, STREAMING_AGENT, 1000, undefined);
    const narrativeItem = items.find((i) => i.type === "narrative-flow") as Extract<(typeof items)[number], { type: "narrative-flow" }> | undefined;
    expect(narrativeItem).toBeDefined();
    expect(narrativeItem?.isAgentRunning).toBe(true);
    expect(narrativeItem?.toolCalls).toHaveLength(1);
  });

  it("returns empty array when no tool calls and agent not running", () => {
    const items = buildVolatileItems([], COMPLETED_AGENT, undefined, undefined);
    expect(items).toHaveLength(0);
  });

  it("returns empty array when streaming text is present but agent not running and no tool calls", () => {
    // With the narrative-flow consolidation, streaming text alone (no active agent, no tool calls)
    // does not produce a volatile item.
    const items = buildVolatileItems([], COMPLETED_AGENT, undefined, "partial...");
    expect(items).toHaveLength(0);
  });

  it("keeps final-response text in the live assistant item when agent is running", () => {
    const items = buildVolatileItems([], STREAMING_AGENT, 1000, "streaming...");
    const narrativeItem = items.find((i) => i.type === "narrative-flow") as Extract<(typeof items)[number], { type: "narrative-flow" }> | undefined;
    expect(narrativeItem).toBeDefined();
    expect(narrativeItem?.streamingText).toBe("");
    expect(narrativeItem?.isAgentRunning).toBe(true);
    const liveMessage = items.find((i) => i.type === "message" && i.agentDisplayState?.phase === "streaming") as Extract<(typeof items)[number], { type: "message" }> | undefined;
    expect(liveMessage?.message.content).toBe("streaming...");
  });

  it("retains finalizing state on a live response row", () => {
    const items = buildVolatileItems([], { phase: "finalizing" }, 1000, "settling...");
    const liveMessage = items.find(
      (item) => item.type === "message" && item.agentDisplayState?.phase === "finalizing",
    );

    expect(liveMessage).toMatchObject({
      type: "message",
      message: { content: "settling..." },
      agentDisplayState: { phase: "finalizing" },
    });
  });

  it("passes thoughtSegments through on narrative-flow items", () => {
    const thoughtSegments: ThoughtSegment[] = [{ text: "planning", startedAt: 42, endedAt: 100 }];
    const items = buildVolatileItems([makeToolCall({ id: "t1" })], STREAMING_AGENT, 1000, undefined, [], thoughtSegments);
    const narrativeItem = items.find((i) => i.type === "narrative-flow") as Extract<
      (typeof items)[number],
      { type: "narrative-flow" }
    >;
    expect(narrativeItem?.thoughtSegments).toEqual(thoughtSegments);
  });

  it("does not emit a live assistant message for explicit non-final narration", () => {
    const thoughtSegments: ThoughtSegment[] = [
      { text: "codex narration", startedAt: 42, isExplicitNonFinal: true },
    ];
    const items = buildVolatileItems(
      [],
      STREAMING_AGENT,
      1000,
      "codex narration",
      [],
      thoughtSegments,
    );

    expect(
      items.some(
        (i) =>
          i.type === "message" &&
          i.message.role === "assistant" &&
          i.agentDisplayState?.phase === "streaming",
      ),
    ).toBe(false);
    const narrativeItem = items.find((i) => i.type === "narrative-flow") as Extract<
      (typeof items)[number],
      { type: "narrative-flow" }
    >;
    expect(narrativeItem?.thoughtSegments).toEqual(thoughtSegments);
  });

  it("memoized builder returns the same volatile item references for unchanged inputs", () => {
    const build = createVolatileItemsBuilder();
    const toolCalls = [makeToolCall({ id: "t1", isComplete: true })];
    const hooks: HookExecution[] = [];
    const thoughtSegments: ThoughtSegment[] = [];
    const currentTurn = {
      threadId: "thread-1",
      responseKey: "turn-response:thread-1:stable",
    };

    const first = build(
      toolCalls,
      STREAMING_AGENT,
      1000,
      "answer",
      hooks,
      thoughtSegments,
      currentTurn,
    );
    const second = build(
      toolCalls,
      STREAMING_AGENT,
      1000,
      "answer",
      hooks,
      thoughtSegments,
      currentTurn,
    );

    expect(second).toBe(first);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toBe(first[1]);
    expect(second[2]).toBe(first[2]);
  });

  it("memoized builder changes only the live typing item on final-response text deltas", () => {
    const build = createVolatileItemsBuilder();
    const toolCalls = [makeToolCall({ id: "t1", isComplete: true })];
    const hooks: HookExecution[] = [];
    const thoughtSegments: ThoughtSegment[] = [];
    const currentTurn = {
      threadId: "thread-1",
      responseKey: "turn-response:thread-1:typing",
    };

    const first = build(
      toolCalls,
      STREAMING_AGENT,
      1000,
      "answer one",
      hooks,
      thoughtSegments,
      currentTurn,
    );
    const second = build(
      toolCalls,
      STREAMING_AGENT,
      1000,
      "answer two",
      hooks,
      thoughtSegments,
      currentTurn,
    );

    expect(second).not.toBe(first);
    expect(second.find((item) => item.type === "narrative-flow")).toBe(
      first.find((item) => item.type === "narrative-flow"),
    );
    expect(second.find((item) => item.type === "narrative-indicator")).toBe(
      first.find((item) => item.type === "narrative-indicator"),
    );
    expect(
      second.find((item) => item.type === "message" && item.agentDisplayState?.phase === "streaming"),
    ).not.toBe(
      first.find((item) => item.type === "message" && item.agentDisplayState?.phase === "streaming"),
    );
  });
});

describe("buildVirtualItems (combined)", () => {
  it("memoized splicer returns the same array for unchanged stable and volatile inputs", () => {
    const build = createVirtualItemsBuilder();
    const stable = buildStableItems([makeMessage({ id: "msg-1" })]);
    const volatile = buildVolatileItems([], STREAMING_AGENT, 1000, "typing");

    const first = build(stable, volatile, false);
    const second = build(stable, volatile, false);

    expect(second).toBe(first);
  });

  it("memoized splicer keeps new order when same-key items reorder", () => {
    const build = createVirtualItemsBuilder();
    const firstStable = buildStableItems([
      makeMessage({ id: "msg-1", role: "user", content: "First", sequence: 1 }),
      makeMessage({ id: "msg-2", role: "user", content: "Second", sequence: 2 }),
    ]);
    const secondStable = buildStableItems([
      makeMessage({ id: "msg-2", role: "user", content: "Second", sequence: 2 }),
      makeMessage({ id: "msg-1", role: "user", content: "First", sequence: 1 }),
    ]);

    build(firstStable, [], false);
    const second = build(secondStable, [], false);

    expect(second.map((item) => item.key)).toEqual(["msg-2", "msg-1"]);
  });

  it("memoized splicer does not swallow message metadata-only updates", () => {
    const build = createVirtualItemsBuilder();
    const firstStable = buildStableItems([
      makeMessage({ id: "msg-1", model: "claude-old", tokens_used: 1 }),
    ]);
    const secondStable = buildStableItems([
      makeMessage({ id: "msg-1", model: "claude-new", tokens_used: 2 }),
    ]);

    const first = build(firstStable, [], false);
    const second = build(secondStable, [], false);
    const firstMessage = first.find((item) => item.type === "message") as
      | Extract<ChatVirtualItem, { type: "message" }>
      | undefined;
    const secondMessage = second.find((item) => item.type === "message") as
      | Extract<ChatVirtualItem, { type: "message" }>
      | undefined;

    expect(second).not.toBe(first);
    expect(secondMessage).not.toBe(firstMessage);
    expect(secondMessage?.message.model).toBe("claude-new");
    expect(secondMessage?.message.tokens_used).toBe(2);
  });

  it("empty messages returns empty array", () => {
    const result = buildAll([], [], undefined, COMPLETED_AGENT, undefined);
    expect(result).toEqual([]);
  });

  it("messages only: one 'message' item per message when persisted records are missing", () => {
    const messages = [
      makeMessage({ id: "msg-1", sequence: 1 }), // assistant by default
      makeMessage({ id: "msg-2", sequence: 2, role: "user", content: "Hi" }),
    ];
    const result = buildAll(messages, [], undefined, COMPLETED_AGENT, undefined);
    expect(result.map((i) => i.type)).toEqual(["message", "message"]);
    expect(result[0]).toMatchObject({ type: "message", key: "msg-1" });
    expect(result[1]).toMatchObject({ type: "message", key: "msg-2" });
  });

  it("active tool calls split the last assistant message after the narrative-flow item", () => {
    const messages = [
      makeMessage({ id: "msg-1", sequence: 1, role: "user", content: "start" }),
      makeMessage({ id: "msg-2", sequence: 2, role: "assistant", content: "thinking" }),
    ];
    const toolCalls = [makeToolCall({ id: "tc-1" })];
    const result = buildAll(messages, toolCalls, undefined, STREAMING_AGENT, undefined, "msg-2");

    const types = result.map((item) => item.type);
    // Persisted chrome is absent until records load and contain visible rows.
    // The running status sits directly after the response.
    expect(types).toEqual([
      "message",
      "live-work-fold",
      "narrative-flow",
      "message",
      "narrative-indicator",
    ]);
    expect(result[0]).toMatchObject({ type: "message", key: "msg-1" });
    expect(result[2]).toMatchObject({ type: "narrative-flow" });
    expect(result[3]).toMatchObject({ type: "message", key: "msg-2" });
    expect(result[4]).toMatchObject({ type: "narrative-indicator", stepCount: 1 });
  });

  it.each(["Earlier narration", "Answer"])("places partial final text in the response beside closed owned commentary %j", (commentary) => {
    const id = `assistant-text:${"a".repeat(64)}`;
    const items = buildVolatileItems([], STREAMING_AGENT, undefined, "Answer", undefined,
      [{ id, text: commentary, startedAt: 1, endedAt: 2, isExplicitNonFinal: true }],
      { threadId: "thread-1", responseKey: "response" }, undefined, true);
    const response = items.find((item) => item.type === "message");
    expect(response).toMatchObject({ type: "message", textIsStreaming: true, message: { content: "Answer" } });
    const narrative = items.find((item) => item.type === "narrative-flow");
    expect(narrative).toMatchObject({ streamingText: "", thoughtSegments: [{ id, text: commentary }] });
  });

  it("streaming text with agent running emits narrative-flow and live assistant message items", () => {
    const messages = [makeMessage({ id: "msg-1" })];
    const result = buildAll(messages, [], "partial response...", STREAMING_AGENT, undefined);

    const narrative = result.find((i) => i.type === "narrative-flow") as
      | (ChatVirtualItem & { type: "narrative-flow" })
      | undefined;
    expect(narrative).toBeDefined();
    expect(narrative?.streamingText).toBe("");

    // The streaming text also surfaces as a provisional assistant message so
    // the persisted MessageBubble keeps the same component and key.
    const streaming = result.find(
      (i) => i.type === "message" && i.message.role === "assistant" && i.agentDisplayState?.phase === "streaming",
    ) as
      | (ChatVirtualItem & { type: "message" })
      | undefined;
    expect(streaming).toBeDefined();
    expect(streaming?.message.content).toBe("partial response...");
  });

  it("does not duplicate the current assistant response key after persistence", () => {
    const responseKey = "turn-response:thread-1:response-1";
    const messages = [
      makeMessage({ id: "u1", sequence: 1, role: "user", content: "start" }),
      makeMessage({ id: "a1", sequence: 2, role: "assistant", content: "persisted response" }),
    ];
    const stable = buildStableItems(messages, undefined, null, {
      threadId: "thread-1",
      messageId: "a1",
      responseKey,
      responseKeysByMessageId: { a1: responseKey },
    });
    const volatile = buildVolatileItems(
      [makeToolCall({ id: "tc-1", isComplete: true })],
      STREAMING_AGENT,
      1000,
      "live response",
      undefined,
      undefined,
      {
        threadId: "thread-1",
        messageId: "a1",
        responseKey,
        responseKeysByMessageId: { a1: responseKey },
      },
    );

    const result = buildVirtualItems(stable, volatile, true);
    const responseItems = result.filter((item) => item.key === responseKey);

    expect(responseItems).toHaveLength(1);
    expect(responseItems[0]).toMatchObject({
      type: "message",
      message: { id: "a1", content: "persisted response" },
      agentDisplayState: { phase: "completed" },
    });
  });

  it("drops duplicate live response keys even when no tools are present", () => {
    const responseKey = "turn-response:thread-1:response-2";
    const messages = [
      makeMessage({ id: "a1", sequence: 1, role: "assistant", content: "persisted response" }),
    ];
    const stable = buildStableItems(messages, undefined, null, {
      threadId: "thread-1",
      messageId: "a1",
      responseKey,
      responseKeysByMessageId: { a1: responseKey },
    });
    const volatile = buildVolatileItems(
      [],
      STREAMING_AGENT,
      1000,
      "live response",
      undefined,
      undefined,
      {
        threadId: "thread-1",
        messageId: "a1",
        responseKey,
        responseKeysByMessageId: { a1: responseKey },
      },
    );

    const result = buildVirtualItems(stable, volatile, false);

    expect(result.filter((item) => item.key === responseKey)).toHaveLength(1);
    expect(
      result.some(
        (item) =>
          item.type === "message" &&
          item.agentDisplayState?.phase === "streaming" &&
          item.key === responseKey,
      ),
    ).toBe(false);
  });

  it("orders narrative-flow → live assistant message → narrative-indicator when agent is running with streaming text", () => {
    // Regression for the bug where the indicator sat ABOVE the typewriter
    // streaming. The fix gives the indicator its own virtual-item slot below
    // the live assistant message so the writing animation reads as the primary
    // surface and the progress meta sits underneath it.
    const messages = [makeMessage({ id: "msg-1" })];
    const result = buildAll(messages, [], "writing animation text...", STREAMING_AGENT, 1000);

    const narrativeFlowIdx = result.findIndex((i) => i.type === "narrative-flow");
    const streamingResponseIdx = result.findIndex(
      (i) => i.type === "message" && i.message.role === "assistant" && i.agentDisplayState?.phase === "streaming",
    );
    const indicatorIdx = result.findIndex((i) => i.type === "narrative-indicator");

    expect(narrativeFlowIdx).toBeGreaterThanOrEqual(0);
    expect(streamingResponseIdx).toBeGreaterThan(narrativeFlowIdx);
    expect(indicatorIdx).toBeGreaterThan(streamingResponseIdx);
  });

  it("indicator stepCount counts top-level tools only, not thought segments", () => {
    const toolCalls: ToolCall[] = [
      makeToolCall({ id: "tc-1", toolName: "Read" }),
      makeToolCall({ id: "tc-2", toolName: "Bash" }),
    ];
    const thoughtSegments: ThoughtSegment[] = [
      { text: "preamble one", startedAt: 1, endedAt: 2 },
      { text: "preamble two", startedAt: 3, endedAt: 4 },
    ];
    const items = buildVolatileItems(
      toolCalls,
      STREAMING_AGENT,
      1000,
      undefined,
      undefined,
      thoughtSegments,
    );
    const indicator = items.find((i) => i.type === "narrative-indicator") as
      | (ChatVirtualItem & { type: "narrative-indicator" })
      | undefined;
    expect(indicator?.stepCount).toBe(2);
  });

  it("names the latest finished step on the live row in every working state, so its format never flips", () => {
    const read = makeToolCall({ id: "tc-1", toolName: "Read", toolInput: { file_path: "C:\\work\\replay-approval.txt" }, isComplete: true });
    const lastStep = (toolCalls: ToolCall[]) => findIndicator(buildVolatileItems(toolCalls, STREAMING_AGENT, 1000, undefined))?.lastStep;
    expect(lastStep([read])).toBe("Read replay-approval.txt");
    // The newest finished call wins, however many ran before it.
    expect(lastStep([makeToolCall({ id: "tc-0", toolName: "Write", toolInput: { file_path: "a.txt" }, isComplete: true }), read])).toBe("Read replay-approval.txt");
    // A running call keeps the finished step beside the count, so "Editing b.txt 2 steps" does not become "Thinking 2 steps · Read ..." a moment later.
    expect(lastStep([read, makeToolCall({ id: "tc-2", toolName: "Write", toolInput: { file_path: "b.txt" } })])).toBe("Read replay-approval.txt");
    // A step that still runs is not finished.
    expect(lastStep([makeToolCall({ id: "tc-5", toolName: "Write", toolInput: { file_path: "b.txt" } })])).toBeUndefined();
    expect(lastStep([makeToolCall({ id: "tc-4", toolName: "Bash", toolInput: { command: "bun run lint" }, isComplete: true })])).toBe("Ran bun run lint");
    // A launched subagent is not a step the reader can follow in the row's words.
    expect(lastStep([makeToolCall({ id: "tc-3", toolName: "Agent", isComplete: true })])).toBeUndefined();
    expect(lastStep([])).toBeUndefined();
  });

  it("indicator waits on subagents only while an Agent call is in flight and nothing else runs", () => {
    const status = (toolCalls: ToolCall[]) => findIndicator(buildVolatileItems(toolCalls, STREAMING_AGENT, 1000, undefined))?.status;
    const done = makeToolCall({ id: "a1", toolName: "Agent", isComplete: true });
    const child = makeToolCall({ id: "read-1", toolName: "Read", parentToolCallId: "a2", isComplete: false });
    const running = makeToolCall({ id: "a2", toolName: "Agent", isComplete: false });
    expect(status([done, running, child])).toEqual({ label: "Waiting on subagents", icon: "layers", kind: "subagent" });
    expect(status([done])).toEqual({ label: "Thinking", icon: "layers", kind: "thinking" });
    expect(status([running, makeToolCall({ id: "grep", toolName: "Grep", isComplete: false })])).toEqual({ label: "Searching the codebase", icon: "layers", kind: "search", tool: { kind: "search", toolName: "Grep" } });
  });

  it("does not let a backgrounded Agent call hold the turn's indicator or answer", () => {
    const background = makeToolCall({ id: "a1", toolName: "Agent", isComplete: false, background: true });
    const answering = buildVolatileItems([background], STREAMING_AGENT, 1000, "It runs in the background.\n\nNext");
    expect(answering.some(isLiveResponse)).toBe(true);
    expect(findIndicator(answering)?.status).toEqual({ label: "Answering", icon: "layers", kind: "answering" });
    const thinking = buildVolatileItems([background], STREAMING_AGENT, 1000, undefined);
    expect(findIndicator(thinking)?.status).toEqual({ label: "Thinking", icon: "layers", kind: "thinking" });
  });

  it("indicator reads Answering exactly when the live response row exists", () => {
    const narration: ThoughtSegment = { text: "**Inspecting layout**", startedAt: 1, isExplicitNonFinal: true };
    const silent = buildVolatileItems([], STREAMING_AGENT, 1000, undefined, undefined, [narration]);
    expect(silent.some(isLiveResponse)).toBe(false);
    expect(findIndicator(silent)?.status.label).toBe("Inspecting layout");

    const answering = buildVolatileItems([], STREAMING_AGENT, 1000, undefined, undefined, [{ text: "Inspecting the layout.\n\nThen", startedAt: 1 }]);
    expect(answering.some(isLiveResponse)).toBe(true);
    expect(findIndicator(answering)?.status).toEqual({ label: "Answering", icon: "layers", kind: "answering" });
  });

  it("reserves no height for the live answer row until a paragraph is complete", () => {
    const rowHeight = (text: string) => estimateMessageListItemHeight(buildVolatileItems([], STREAMING_AGENT, 1000, text).find(isLiveResponse)!);
    expect(rowHeight("I'll start by reading the")).toBe(0);
    // A whole sentence is not enough: the paragraph it belongs to may still grow.
    expect(rowHeight("I'll start by reading the file. Then")).toBe(0);
    expect(rowHeight("I'll start by reading the file.\n\nThen")).toBeGreaterThan(0);
  });

  it("indicator keeps Thinking until a paragraph of the answer is complete", () => {
    const unfinished = buildVolatileItems([], STREAMING_AGENT, 1000, "I'll start by reading the file. Then");
    // The row exists so its reveal begins with the text, but it paints nothing yet.
    expect(unfinished.some(isLiveResponse)).toBe(true);
    expect(findIndicator(unfinished)?.status.label).toBe("Thinking");

    const shown = buildVolatileItems([], STREAMING_AGENT, 1000, "I'll start by reading the file.\n\nThen");
    expect(findIndicator(shown)?.status.label).toBe("Answering");

    const fenced = buildVolatileItems([], STREAMING_AGENT, 1000, "```ts\nconst a");
    expect(findIndicator(fenced)?.status.label).toBe("Answering");
  });

  it("indicator lets a retry signal outrank a running tool", () => {
    const items = buildVolatileItems(
      [makeToolCall({ id: "grep", toolName: "Grep", isComplete: false })],
      STREAMING_AGENT, 1000, undefined, undefined, undefined, undefined, undefined, undefined,
      { stopPending: false, compacting: false, retry: { kind: "rate-limited" } },
    );
    expect(findIndicator(items)?.status).toEqual({ label: "Rate limited", icon: "spinner" });
  });

  it("reuses the indicator row while the label holds and replaces it when the label changes", () => {
    const build = createVolatileItemsBuilder();
    const grep = makeToolCall({ id: "grep", toolName: "Grep", isComplete: false });
    const first = findIndicator(build([grep], STREAMING_AGENT, 1000, undefined));
    expect(findIndicator(build([{ ...grep }], STREAMING_AGENT, 1000, undefined))).toBe(first);
    const retrying = findIndicator(build(
      [grep], STREAMING_AGENT, 1000, undefined, undefined, undefined, undefined, undefined, undefined,
      { stopPending: false, compacting: false, retry: { kind: "retrying" } },
    ));
    expect(retrying).not.toBe(first);
    expect(retrying?.status).toEqual({ label: "Retrying", icon: "spinner" });
  });

  it("does not emit a narrative-indicator when not running and no tool calls remain", () => {
    const messages = [makeMessage({ id: "msg-1" })];
    const result = buildAll(messages, [], undefined, COMPLETED_AGENT, undefined);
    expect(result.some((i) => i.type === "narrative-indicator")).toBe(false);
  });

  it("drops the live status line in the render that settles the turn, even while its tool calls are still volatile", () => {
    const toolCalls = [makeToolCall({ id: "tc-1", isComplete: true })];
    const items = buildVolatileItems(toolCalls, COMPLETED_AGENT, 1000, undefined);
    expect(items.some((i) => i.type === "narrative-indicator")).toBe(false);
  });

  it("indicator (running, no streaming) appends narrative-flow followed by narrative-indicator", () => {
    const messages = [makeMessage({ id: "msg-1" })];
    const startTime = 12345;
    const result = buildAll(messages, [], undefined, STREAMING_AGENT, startTime);

    const narrativeFlowIdx = result.findIndex((i) => i.type === "narrative-flow");
    const narrativeIndicatorIdx = result.findIndex(
      (i) => i.type === "narrative-indicator",
    );
    expect(narrativeFlowIdx).toBeGreaterThanOrEqual(0);
    expect(narrativeIndicatorIdx).toBeGreaterThan(narrativeFlowIdx);

    const narrativeItem = result[narrativeFlowIdx] as ChatVirtualItem & {
      type: "narrative-flow";
    };
    expect(narrativeItem.startTime).toBe(startTime);
    expect(narrativeItem.isAgentRunning).toBe(true);

    const indicatorItem = result[narrativeIndicatorIdx] as ChatVirtualItem & {
      type: "narrative-indicator";
    };
    expect(indicatorItem).not.toHaveProperty("startTime");
    expect(result.find((item) => item.type === "live-work-fold")).toMatchObject({ startTime });
  });

  it("omits persisted chrome for unloaded assistant narrative records", () => {
    const messages = [
      makeMessage({ id: "msg-1", sequence: 1, role: "user", content: "hi" }),
      makeMessage({ id: "msg-2", sequence: 2, role: "assistant", content: "done" }),
    ];
    const result = buildAll(messages, [], undefined, COMPLETED_AGENT, undefined);
    expect(result.map((item) => item.type)).toEqual(["message", "message"]);
  });

  it("includes narrative-flow with both streaming and running state when agent running and streaming", () => {
    const messages = [makeMessage({ id: "msg-1" })];
    const result = buildAll(messages, [], "streaming...", STREAMING_AGENT, undefined);

    const types = result.map((item) => item.type);
    expect(types).toContain("narrative-flow");
    const narrative = result.find((i) => i.type === "narrative-flow") as (ChatVirtualItem & { type: "narrative-flow" }) | undefined;
    expect(narrative?.streamingText).toBe("");
    expect(narrative?.isAgentRunning).toBe(true);
  });

  it("does not split when last message is not assistant role", () => {
    const messages = [
      makeMessage({ id: "msg-1", sequence: 1, role: "assistant", content: "ok" }),
      makeMessage({ id: "msg-2", sequence: 2, role: "user", content: "next prompt" }),
    ];
    const toolCalls = [makeToolCall({ id: "tc-1" })];
    const result = buildAll(messages, toolCalls, undefined, STREAMING_AGENT, undefined);

    // Persisted chrome is absent until loaded records contain visible rows.
    // The live narrative is appended at the tail because the trailing message
    // is not an assistant.
    const types = result.map((item) => item.type);
    expect(types).toEqual([
      "message",
      "message",
      "live-work-fold",
      "narrative-flow",
      "narrative-indicator",
    ]);
  });

  it("full scenario: messages + tools + streaming", () => {
    const messages = [
      makeMessage({ id: "msg-1", sequence: 1, role: "user", content: "please help" }),
      makeMessage({ id: "msg-2", sequence: 2, role: "assistant", content: "reading files" }),
    ];
    const toolCalls = [
      makeToolCall({ id: "tc-1", toolName: "Read" }),
      makeToolCall({ id: "tc-2", toolName: "Write" }),
    ];
    const result = buildAll(messages, toolCalls, "Here is my answer...", STREAMING_AGENT, 99999, "msg-2");

    const types = result.map((item) => item.type);
    // user msg, narrative-flow (before split assistant msg), split assistant
    // msg, narrative-indicator (live status footer below the response).
    // Persisted chrome is absent until records load.
    // live assistant response is suppressed because a tool is still running —
    // `computeLiveStreamingText` returns "" while any top-level tool is in
    // flight, since the model isn't streaming user-facing text during tool
    // execution.
    expect(types).toEqual([
      "message",
      "live-work-fold",
      "narrative-flow",
      "message",
      "narrative-indicator",
    ]);
    expect(result[0]).toMatchObject({ key: "msg-1" });
    expect(result[3]).toMatchObject({ key: "msg-2" });
    const narrativeItem = result[2] as ChatVirtualItem & { type: "narrative-flow" };
    expect(narrativeItem.toolCalls).toHaveLength(2);
    expect(narrativeItem.streamingText).toBe("Here is my answer...");
    expect(narrativeItem.isAgentRunning).toBe(true);
  });

  it("keeps a trailing answered plan-questions bubble ABOVE the live generation turn", () => {
    // Regression: answering plan questions creates no user message, so the
    // trailing stable item is the plan-questions assistant bubble (rendered as
    // the collapsed AnsweredSummary). That is a COMPLETED prior turn — the next
    // turn generates the plan. The in-flight narrative must append AFTER the
    // answered-questions bubble, preserving chronological order (questions
    // answered → new turn's actions → response), not split in ABOVE it.
    const messages = [
      makeMessage({ id: "u1", sequence: 1, role: "user", content: "build X" }),
      makeMessage({
        id: "a1",
        sequence: 2,
        role: "assistant",
        content: "```plan-questions\n[]\n```",
      }),
    ];
    // A completed top-level tool lets the live plan-output text stream through
    // computeLiveStreamingText, mirroring the real generation turn.
    const toolCalls = [makeToolCall({ id: "tc-1", isComplete: true })];
    const result = buildAll(messages, toolCalls, "## Plan\n\n1. do it", STREAMING_AGENT, 1000);

    const a1Idx = result.findIndex((i) => i.type === "message" && i.key === "a1");
    const narrativeIdx = result.findIndex((i) => i.type === "narrative-flow");
    const streamingIdx = result.findIndex(
      (i) => i.type === "message" && i.message.role === "assistant" && i.agentDisplayState?.phase === "streaming",
    );

    expect(a1Idx).toBeGreaterThanOrEqual(0);
    expect(narrativeIdx).toBeGreaterThan(a1Idx);
    expect(streamingIdx).toBeGreaterThan(a1Idx);
  });

  it("still splits before a trailing plan-output message so its narrative sits above it", () => {
    // A persisted plan-output-only message is suppressed by MessageBubble. Its own
    // turn's narrative legitimately belongs ABOVE it, so the split must still
    // apply here — only plan-questions bubbles are excluded.
    const messages = [
      makeMessage({ id: "u1", sequence: 1, role: "user", content: "build X" }),
      makeMessage({
        id: "a1",
        sequence: 2,
        role: "assistant",
        content: "```plan-output\n{}\n```",
      }),
    ];
    const toolCalls = [makeToolCall({ id: "tc-1" })];
    const result = buildAll(messages, toolCalls, undefined, COMPLETED_AGENT, undefined, "a1");

    const a1Idx = result.findIndex((i) => i.type === "message" && i.key === "a1");
    const narrativeIdx = result.findIndex((i) => i.type === "narrative-flow");
    expect(narrativeIdx).toBeGreaterThanOrEqual(0);
    expect(narrativeIdx).toBeLessThan(a1Idx);
  });

  it("keeps a settled plan-questions turn's own narrative under its work fold", () => {
    const messages = [
      makeMessage({ id: "u1", sequence: 1, role: "user", content: "build X" }),
      makeMessage({ id: "a1", sequence: 2, role: "assistant", content: "```plan-questions\n[]\n```" }),
    ];
    const stable = buildStableItems(messages, undefined, undefined, { threadId: "thread-1", messageId: "a1" }, undefined, undefined, COMPLETED_AGENT, false, "rows");
    const volatile = buildVolatileItems([makeToolCall({ id: "tc-1", isComplete: true })], COMPLETED_AGENT, undefined, undefined);
    const result = buildVirtualItems(stable, volatile, true, "a1");

    expect(result.map((item) => item.key).slice(1, 4)).toEqual(["work-fold:a1", "narrative-flow", "a1"]);
  });

  it("narrative-flow is present when live tool calls exist", () => {
    const messages = [
      makeMessage({ id: "msg-1", sequence: 1, role: "assistant", content: "done" }),
    ];
    const toolCalls = [makeToolCall({ id: "tc-1" })];
    const result = buildAll(messages, toolCalls, undefined, COMPLETED_AGENT, undefined);

    expect(result.map((item) => item.type)).toContain("narrative-flow");
  });
});

function makeHook(overrides: Partial<HookExecution> = {}): HookExecution {
  return {
    hookName: "pre-commit",
    hookType: "permission",
    status: "running",
    outputLines: [],
    fullOutput: [],
    startedAt: 1000,
    ...overrides,
  };
}

describe("buildVolatileItems with hooks", () => {
  it("includes hooks inside narrative-flow when agent is running and hooks are present", () => {
    const hooks = [makeHook()];
    const items = buildVolatileItems([], STREAMING_AGENT, 1000, undefined, hooks);
    const narrativeItem = items.find((i) => i.type === "narrative-flow") as Extract<(typeof items)[number], { type: "narrative-flow" }> | undefined;
    expect(narrativeItem).toBeDefined();
    expect(narrativeItem?.hooks).toHaveLength(1);
  });

  it("omits narrative-flow when no tool calls and agent not running (even with hooks)", () => {
    // Hooks alone (without agent running or tool calls) do not trigger a narrative-flow item.
    const hooks = [makeHook()];
    const items = buildVolatileItems([], COMPLETED_AGENT, undefined, undefined, hooks);
    expect(items.some((i) => i.type === "narrative-flow")).toBe(false);
  });

  it("narrative-flow item carries the hooks array", () => {
    const hooks = [makeHook({ hookName: "lint" }), makeHook({ hookName: "test", status: "completed", exitCode: 0, durationMs: 150 })];
    const items = buildVolatileItems([], STREAMING_AGENT, 1000, undefined, hooks);
    const narrativeItem = items.find((i) => i.type === "narrative-flow") as Extract<(typeof items)[number], { type: "narrative-flow" }>;
    expect(narrativeItem.hooks).toHaveLength(2);
    expect(narrativeItem.hooks[0].hookName).toBe("lint");
  });
});

function findIndicator(items: readonly ChatVirtualItem[]) {
  return items.find((item): item is ChatVirtualItem & { type: "narrative-indicator" } => item.type === "narrative-indicator");
}

function isLiveResponse(item: ChatVirtualItem): boolean {
  return item.type === "message" && item.agentDisplayState?.phase === "streaming";
}

describe("provider retry status", () => {
  it("shows only Stopping as live activity while an open reasoning row remains in the transcript", () => {
    const items = buildVolatileItems([], STREAMING_AGENT, 1000, "", [], [
      { text: "Considering the move", startedAt: 1000, kind: "reasoning" },
    ], undefined, undefined, undefined, { stopPending: true, compacting: false });
    const flow = items.find((item) => item.type === "narrative-flow");
    if (flow?.type !== "narrative-flow") throw new Error("Missing reasoning flow");
    expect(buildNarrativeItems(flow).items).toEqual([
      { type: "reasoning", segment: { text: "Considering the move", startedAt: 1000, kind: "reasoning" }, isActive: false },
    ]);
    expect(findIndicator(items)?.status).toEqual({ label: "Stopping", icon: "spinner" });
  });

  it("removes the live line immediately when a stopped turn settles, even while Stop is pending", () => {
    const items = buildVolatileItems([makeToolCall({ isComplete: true })], { phase: "cancelled" }, 1000, "", [], [],
      undefined, undefined, undefined, { stopPending: true, compacting: false });
    expect(items.map((item) => item.type)).toEqual(["narrative-flow"]);
  });

  it("names the HTTP status in the running turn's status row", () => {
    const items = buildVolatileItems(
      [makeToolCall()], STREAMING_AGENT, 1, undefined, [], [], undefined, undefined, undefined,
      { stopPending: false, compacting: false, retry: { kind: "retrying", errorStatus: 502 } },
    );
    expect(findIndicator(items)?.status.label).toBe("Retrying after 502 Bad Gateway");
  });

  it("says the thread waits when an integration asks for approval on an idle thread", () => {
    const items = buildVolatileItems(
      [], undefined, undefined, undefined, [], [], undefined, undefined, undefined,
      { stopPending: false, compacting: false, waitingFor: "approval" },
    );
    expect(findIndicator(items)?.status.label).toBe("Waiting for approval");
  });

  it("shows no status line on an idle thread with nothing waiting", () => {
    const items = buildVolatileItems([], undefined, undefined, undefined, [], [], undefined, undefined, undefined, { stopPending: false, compacting: false });
    expect(findIndicator(items)).toBeUndefined();
  });
});

describe("delegated task status", () => {
  const leftoverTools = [makeToolCall({ id: "edit", toolName: "Edit" })];

  it("keeps a live 'Waiting on background work' line without steps or clock after the own turn ends", () => {
    const items = buildVolatileItems(
      leftoverTools, undefined, 1, undefined, [], [], undefined, undefined, undefined,
      { stopPending: true, compacting: false, planning: true, descendants: "running" },
    );
    expect(findIndicator(items)).toMatchObject({
      stepCount: 0, status: { label: "Waiting on background work", icon: "layers" },
    });
  });

  it("says a subagent needs the user, with the subagent icon, after the own turn ends", () => {
    const items = buildVolatileItems(
      leftoverTools, undefined, 1, undefined, [], [], undefined, undefined, undefined,
      { stopPending: false, compacting: false, descendants: "needs-you" },
    );
    expect(findIndicator(items)).toMatchObject({
      stepCount: 0, status: { label: "Subagent needs you", icon: "layers" },
    });
  });

  it("lets an approval wait outrank delegation", () => {
    const items = buildVolatileItems(
      [], undefined, undefined, undefined, [], [], undefined, undefined, undefined,
      { stopPending: false, compacting: false, waitingFor: "approval", descendants: "needs-you" },
    );
    expect(findIndicator(items)?.status.label).toBe("Waiting for approval");
  });

  it("places the waiting line below the settled turn's answer", () => {
    const stable = buildStableItems(
      [makeMessage({ id: "u1", role: "user", content: "hi" }), makeMessage({ id: "a1", role: "assistant", content: "hello" })],
      undefined, undefined, undefined,
      { a1: { tools: [makeToolRecord({ message_id: "a1" })], thoughts: [], approvals: [], hooks: [] } },
    );
    const volatile = buildVolatileItems(
      [], COMPLETED_AGENT, 1, undefined, [], [], undefined, undefined, undefined,
      { stopPending: false, compacting: false, descendants: "running" },
    );
    expect(stable.map((item) => item.type)).toEqual(["message", "work-fold", "message"]);
    expect(buildVirtualItems(stable, volatile, true, "a1").map((item) => item.type))
      .toEqual(["message", "work-fold", "message", "narrative-indicator"]);
  });

  it("drops the delegated-only line immediately when the last task settles", () => {
    const build = createVolatileItemsBuilder();
    const live = build(leftoverTools, COMPLETED_AGENT, 1, undefined, [], [], undefined, undefined, undefined,
      { stopPending: false, compacting: false, descendants: "running" });
    expect(findIndicator(live)).toMatchObject({
      stepCount: 0, status: { label: "Waiting on background work", icon: "layers" },
    });
    const settled = build(leftoverTools, COMPLETED_AGENT, 1, undefined, [], [], undefined, undefined, undefined,
      { stopPending: false, compacting: false });
    expect(settled.filter((item) => item.type === "narrative-indicator")).toEqual([]);
  });
});

describe("live work fold", () => {
  it("shows an open live fold before the turn has any tool call", () => {
    const items = buildVolatileItems([], STREAMING_AGENT, 1000, undefined);
    expect(items.map((item) => item.type)).toEqual(["live-work-fold", "narrative-flow", "narrative-indicator"]);
    expect(items[0]).toMatchObject({ type: "live-work-fold", startTime: 1000 });
    expect(items[0]).not.toHaveProperty("attentionCalls");
  });

  it("has no live fold once the turn is no longer running", () => {
    const items = buildVolatileItems([makeToolCall({ isComplete: true })], COMPLETED_AGENT, 1000, undefined);
    expect(items.some((item) => item.type === "live-work-fold")).toBe(false);
  });

  it("keeps the fold row identity while a tool call finishes, so the clock row is not rebuilt", () => {
    const build = createVolatileItemsBuilder();
    const fold = (calls: ToolCall[]) => build(calls, STREAMING_AGENT, 1000, undefined).find((item) => item.type === "live-work-fold");
    const first = fold([makeToolCall({ id: "a" })]);
    expect(fold([makeToolCall({ id: "a", isComplete: true, output: "ok" })])).toBe(first);
  });

  it("does not attach the clock to the status line", () => {
    const items = buildVolatileItems([], STREAMING_AGENT, 1000, undefined);
    expect(items.find((item) => item.type === "narrative-indicator")).not.toHaveProperty("startTime");
  });
});

describe("settled work fold attention", () => {
  const messages = [
    makeMessage({ id: "u1", role: "user", content: "hi" }),
    makeMessage({ id: "a1", role: "assistant", content: "hello" }),
  ];

  it("keeps a call that failed and was retried successfully", () => {
    const items = buildStableItems(messages, undefined, undefined, undefined, {
      a1: {
        tools: [
          makeToolRecord({ id: "t1", message_id: "a1", status: "failed", sort_order: 1 }),
          makeToolRecord({ id: "t2", message_id: "a1", status: "completed", sort_order: 2 }),
        ],
        thoughts: [], approvals: [], hooks: [],
      },
    });
    expect(items.find((item) => item.type === "work-fold")).toMatchObject({
      attentionCalls: [{ id: "t1", failed: true, needsYou: false }],
    });
  });

  it("reads the live calls of the turn that just settled", () => {
    const stable = buildStableItems(messages, undefined, undefined, { threadId: "thread-1", messageId: "a1" },
      undefined, undefined, COMPLETED_AGENT, false, "rows", undefined, undefined, undefined, undefined, undefined,
      [{ id: "live-bad", failed: true, needsYou: false }]);
    expect(stable.find((item) => item.type === "work-fold")).toMatchObject({
      attentionCalls: [{ id: "live-bad", failed: true, needsYou: false }],
    });
  });

  it("shows no fold for a turn without tool calls", () => {
    const items = buildStableItems(messages, undefined, undefined, undefined, {
      a1: { tools: [], thoughts: [], approvals: [], hooks: [] },
    });
    expect(items.map((item) => item.type)).toEqual(["message", "message"]);
  });

  it("opens an answer-only turn with its time, with no fold to open", () => {
    const items = buildStableItems(messages, undefined, undefined, undefined, {
      a1: { tools: [], thoughts: [], approvals: [], hooks: [] },
    }, { a1: { counts: { steps: 0, thoughts: 0, subagents: 0 }, durationMs: 4_000, outcome: "completed" } });
    expect(items.map((item) => item.type)).toEqual(["message", "turn-meta-line", "message"]);
    expect(items[1]).toMatchObject({ messageId: "a1", durationMs: 4_000 });
  });

  it.each(["cancelled", "interrupted", "errored"] as const)("carries a %s outcome on the answer-only header", (outcome) => {
    const items = buildStableItems(messages, undefined, undefined, undefined, {
      a1: { tools: [], thoughts: [], approvals: [], hooks: [] },
    }, { a1: { counts: { steps: 0, thoughts: 0, subagents: 0 }, durationMs: 4_000, outcome } });
    expect(items[1]).toMatchObject({ type: "turn-meta-line", outcome });
  });

  it("keeps a settled fold when the live turn has thoughts but no tool calls", () => {
    const project = createTranscriptItemProjector();
    const items = project({
      messages,
      currentTurn: { threadId: "thread-1", messageId: "a1" },
      agentDisplayState: COMPLETED_AGENT,
      toolCalls: [],
      thoughtSegments: [{ text: "Let me consider the greeting", startedAt: 1000, endedAt: 2000 }],
      agentStartTime: 1000,
      streamingText: undefined,
    });
    expect(items.map((item) => item.type)).toContain("work-fold");
  });

  it("keeps a settled fold after reloading thoughts without tool calls", () => {
    const items = buildStableItems(messages, undefined, undefined, undefined, {
      a1: {
        tools: [],
        thoughts: [{
          id: "thought-1", message_id: "a1", text: "Let me consider the greeting",
          started_at: "2026-01-01T00:00:00Z", ended_at: "2026-01-01T00:00:01Z", sort_order: 1,
        }],
        approvals: [], hooks: [],
      },
    });
    expect(items.map((item) => item.type)).toContain("work-fold");
  });

  it.each(["Read", "Agent"])("keeps a settled fold with one %s call", (toolName) => {
    const items = buildStableItems(messages, undefined, undefined, undefined, {
      a1: { tools: [makeToolRecord({ tool_name: toolName })], thoughts: [], approvals: [], hooks: [] },
    });
    expect(items.map((item) => item.type)).toContain("work-fold");
  });
});
