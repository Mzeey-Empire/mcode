import * as NodeEvents from "node:events";
import * as NodeURL from "node:url";
import type * as NodeChildProcess from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import type { Client, ClientSideConnection, SessionNotification } from "@agentclientprotocol/sdk";
import { AgentEventType, type AgentEvent } from "@mcode/contracts/events/agent-event";
import { ApprovalRequestBodySchema } from "@mcode/contracts/models/approval";
import { AcpSessionRuntime } from "../../../protocols/acp/acp-session-runtime.js";
import { CursorAcpClientBridge } from "../cursor-acp-client-bridge.js";
import {
  createCursorAcpTurnState,
  mapCursorAcpSessionNotification,
} from "../cursor-acp-event-mapper.js";
import { resolveCursorAssistantMessageContent } from "../../stream-json/cursor-stream-event-mapper.js";
import { loadProviderFixtureManifest } from "../../../../conformance/fixture-safety.js";

function fakeChild(): NodeChildProcess.ChildProcess {
  return Object.assign(new NodeEvents.EventEmitter(), {
    kill: vi.fn(() => true),
    pid: 1234,
  }) as unknown as NodeChildProcess.ChildProcess;
}

describe("mapCursorAcpSessionNotification", () => {
  it("publishes the diff from a native ACP permission fixture", async () => {
    const fixture = loadProviderFixtureManifest(NodeURL.fileURLToPath(new URL("../../../../conformance/fixtures/cursor-core.synthetic.json", import.meta.url)));
    const envelope = fixture.input.cursorAcpTrace?.envelopes.find((item) => item.kind === "request-permission");
    if (envelope?.kind !== "request-permission") throw new Error("Missing permission fixture");
    const emitted: unknown[] = [];
    const bridge = new CursorAcpClientBridge({
      settings: { get: async () => ({ provider: {} }) }, publishEvent: () => {}, publishNativeTurnDiff: () => {},
      emitApprovalRequest: (request) => emitted.push(request), emitApprovalResolved: () => {}, emitPlanCaptured: () => {},
    });
    const result = bridge.requestPermission({ permissionMode: "supervised", threadId: "thread", mcodeSessionId: "session",
      connection: { signal: new AbortController().signal }, child: { exitCode: null } },
    { ...envelope.request, options: [...envelope.request.options], toolCall: { ...envelope.request.toolCall, toolCallId: "edit-1" } }, () => {});
    await Promise.resolve();
    const [pending] = bridge.listPendingApprovals();
    expect(emitted).toEqual([pending]);
    expect(ApprovalRequestBodySchema().parse(pending?.body)).toMatchObject({ subject: { kind: "file_edit", files: [{
      path: "fixture.txt", change: "edited", additions: 1, deletions: 1,
      patch: "diff --git a/fixture.txt b/fixture.txt\n--- a/fixture.txt\n+++ b/fixture.txt\n@@ -1,1 +1,1 @@\n-old\n+new\n",
    }] } });
    expect(await bridge.resolveApproval(pending!.requestId, { choiceId: "CURSOR_SYNTHETIC_ALLOW" })).toEqual({ status: "resolved" });
    expect(await result).toEqual({ outcome: { outcome: "selected", optionId: "CURSOR_SYNTHETIC_ALLOW" } });
  });

  const threadId = "t1";

  it("maps agent text chunks to TextDelta and accumulates assistant text", () => {
    const state = createCursorAcpTurnState();
    const ev1 = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Hi" },
        },
      },
      threadId,
      state,
    );
    expect(ev1).toEqual([
      { type: AgentEventType.TextDelta, threadId, delta: "Hi" },
    ]);
    const ev2 = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: " there" },
        },
      },
      threadId,
      state,
    );
    expect(ev2[0]).toMatchObject({ delta: " there" });
    expect(state.accumulator.assistantText).toBe("Hi there");
  });

  it("accumulates assistantFinalText only for message chunks after a tool resolves", () => {
    const state = createCursorAcpTurnState();
    mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Before " },
        },
      },
      threadId,
      state,
    );
    expect(state.accumulator.assistantFinalText).toBe("");
    mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "c1",
          title: "Shell",
          rawInput: { shellToolCall: { args: { command: "ls" } } },
          status: "in_progress",
        },
      },
      threadId,
      state,
    );
    mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "c1",
          status: "completed",
          rawInput: {
            shellToolCall: {
              args: { command: "ls" },
              result: { success: "ok" },
            },
          },
        },
      },
      threadId,
      state,
    );
    mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "After" },
        },
      },
      threadId,
      state,
    );
    expect(state.accumulator.assistantText).toBe("Before After");
    expect(state.accumulator.assistantFinalText).toBe("After");
    expect(resolveCursorAssistantMessageContent(state.accumulator)).toBe("After");
  });

  it("maps agent_thought_chunk to a ReasoningDelta without touching assistant text", () => {
    const state = createCursorAcpTurnState();
    const ev = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking out loud..." },
        },
      },
      threadId,
      state,
    );
    expect(ev).toEqual([
      {
        type: AgentEventType.ReasoningDelta,
        threadId,
        delta: "Thinking out loud...",
      },
    ]);
    expect(state.accumulator.assistantText).toBe("");
    expect(state.accumulator.assistantFinalText).toBe("");
  });

  it("settles the unknown preamble before a tool and keeps its later final reply separate", () => {
    const state = createCursorAcpTurnState();
    const notifications: SessionNotification[] = [
      { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I will read the file. " } } },
      { sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "read-1", title: "Read File", kind: "read", rawInput: { file_path: "src/file.ts" }, status: "in_progress" } },
      { sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "read-1", status: "completed", rawOutput: { content: "File contents" } } },
      { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "The file defines the entry point." } } },
    ];
    const mapped = notifications.flatMap((notification) => mapCursorAcpSessionNotification(notification, threadId, state));
    expect(mapped).toEqual([
      { type: "textDelta", threadId, delta: "I will read the file. " },
      { type: "assistantMessageBoundary", threadId, isFinalResponse: false },
      { type: "toolUse", kind: "read", subject: { paths: ["src/file.ts"] }, threadId, toolCallId: "read-1", toolName: "Read", toolInput: { file_path: "src/file.ts" } },
      { type: "toolResult", threadId, toolCallId: "read-1", output: "File contents", isError: false },
      { type: "textDelta", threadId, delta: "The file defines the entry point.", isFinalResponse: true },
    ]);
    expect(resolveCursorAssistantMessageContent(state.accumulator)).toBe("The file defines the entry point.");
  });

  it("settles an unknown preamble before reasoning and preserves repeated thought chunks", () => {
    const state = createCursorAcpTurnState();
    const notifications: SessionNotification[] = [
      { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me check. " } } },
      { sessionId: "s", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Inspect the caller. " } } },
      { sessionId: "s", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Then inspect its return value." } } },
    ];
    expect(notifications.flatMap((notification) => mapCursorAcpSessionNotification(notification, threadId, state))).toEqual([
      { type: "textDelta", threadId, delta: "Let me check. " },
      { type: "assistantMessageBoundary", threadId, isFinalResponse: false },
      { type: "reasoningDelta", threadId, delta: "Inspect the caller. " },
      { type: "reasoningDelta", threadId, delta: "Then inspect its return value." },
    ]);
    expect(state.accumulator.assistantText).toBe("Let me check. ");
    expect(state.accumulator.assistantFinalText).toBe("");
  });

  it("closes prior final text as final before a later thought, tool, or unknown classification", () => {
    const final = { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Intermediate answer. " } } } satisfies SessionNotification;
    const transitions: SessionNotification[] = [
      { sessionId: "s", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Check one more thing." } } },
      { sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "next-read", title: "Read File", kind: "read", status: "in_progress" } },
      { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "While the tool runs." } } },
    ];
    for (const transition of transitions) {
      const state = createCursorAcpTurnState();
      state.accumulator.hasFiredToolThisTurn = true;
      mapCursorAcpSessionNotification(final, threadId, state);
      if (transition.update.sessionUpdate === "agent_message_chunk") state.accumulator.pendingToolCalls.add("pending-tool");
      const mapped = mapCursorAcpSessionNotification(transition, threadId, state);
      expect(mapped[0]).toEqual({ type: "assistantMessageBoundary", threadId, isFinalResponse: true });
      const update = transition.update.sessionUpdate;
      expect(mapped[1]?.type).toBe(update === "tool_call" ? "toolUse" : update === "agent_thought_chunk" ? "reasoningDelta" : "textDelta");
      expect(state.accumulator.assistantFinalText).toBe("Intermediate answer. ");
    }
  });

  it("emits ToolUse at a lifecycle tool_call marker and merges enriched input at completion", () => {
    const state = createCursorAcpTurnState();
    const start = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "c-read",
          title: "Read File",
          kind: "read",
          status: "in_progress",
        },
      },
      threadId,
      state,
    );
    expect(start).toEqual([
      {
        type: AgentEventType.ToolUse,
        kind: "read",
        subject: {},
        threadId,
        toolCallId: "c-read",
        toolName: "Read",
        toolInput: {},
      },
    ]);
    expect(state.accumulator.toolStartTimes.has("c-read")).toBe(true);

    const done = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "c-read",
          kind: "read",
          title: "Read File",
          status: "completed",
          rawOutput: { path: "src/module.ts", content: "file body" },
        },
      },
      threadId,
      state,
    );
    expect(done.filter((e) => e.type === AgentEventType.ToolUse)).toHaveLength(1);
    expect(done.filter((e) => e.type === AgentEventType.ToolResult)).toHaveLength(1);
    expect(done[0]).toMatchObject({
      type: AgentEventType.ToolUse,
      kind: "read",
      subject: { paths: ["src/module.ts"] },
      threadId,
      toolCallId: "c-read",
      toolName: "Read",
      toolInput: { file_path: "src/module.ts" },
    });
    expect(done[1]).toMatchObject({
      type: AgentEventType.ToolResult,
      threadId,
      toolCallId: "c-read",
      isError: false,
    });
  });

  it("keeps the sparse latch through data-less in_progress updates so a terminal path still merges", () => {
    const state = createCursorAcpTurnState();
    mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "c-read",
          title: "Read File",
          kind: "read",
          status: "in_progress",
        },
      },
      threadId,
      state,
    );

    const mid = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "c-read",
          kind: "read",
          title: "Read File",
          status: "in_progress",
        },
      },
      threadId,
      state,
    );
    expect(mid).toEqual([]);

    const done = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "c-read",
          kind: "read",
          title: "Read File",
          status: "completed",
          rawOutput: { path: "src/module.ts", content: "file body" },
        },
      },
      threadId,
      state,
    );
    expect(done[0]).toMatchObject({
      type: AgentEventType.ToolUse,
      toolCallId: "c-read",
      toolInput: { file_path: "src/module.ts" },
    });
  });

  it("keeps tool calls at their invocation position ahead of later text and tools", () => {
    const state = createCursorAcpTurnState();
    const published: AgentEvent[] = [];
    const collect = (update: Record<string, unknown>) => {
      published.push(
        ...mapCursorAcpSessionNotification(
          { sessionId: "s", update } as Parameters<typeof mapCursorAcpSessionNotification>[0],
          threadId,
          state,
        ),
      );
    };
    collect({
      sessionUpdate: "tool_call",
      toolCallId: "c-read",
      title: "Read File",
      kind: "read",
      status: "in_progress",
    });
    collect({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Reading the file now." },
    });
    collect({
      sessionUpdate: "tool_call",
      toolCallId: "c-grep",
      title: "grep",
      kind: "search",
      status: "in_progress",
    });
    collect({
      sessionUpdate: "tool_call_update",
      toolCallId: "c-read",
      kind: "read",
      status: "completed",
      rawOutput: { path: "a.ts", content: "x" },
    });
    expect(published.map((e) => [e.type, "toolCallId" in e ? e.toolCallId : ""])).toEqual([
      [AgentEventType.ToolUse, "c-read"],
      [AgentEventType.TextDelta, ""],
      [AgentEventType.AssistantMessageBoundary, ""],
      [AgentEventType.ToolUse, "c-grep"],
      [AgentEventType.ToolUse, "c-read"],
      [AgentEventType.ToolResult, "c-read"],
    ]);
  });

  it("merges args that arrive on a mid-flight update for a marker-only tool call", () => {
    const state = createCursorAcpTurnState();
    mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "c-sh",
          title: "Terminal",
          kind: "execute",
          status: "in_progress",
        },
      },
      threadId,
      state,
    );
    const progress = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "c-sh",
          status: "in_progress",
          rawInput: { command: "echo hi" },
        },
      },
      threadId,
      state,
    );
    expect(progress).toEqual([
      {
        type: AgentEventType.ToolUse,
        kind: "shell",
        subject: { command: "echo hi" },
        threadId,
        toolCallId: "c-sh",
        toolName: "Bash",
        toolInput: { command: "echo hi" },
      },
    ]);
    const done = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "c-sh",
          status: "completed",
          rawOutput: { stdout: "hi", exitCode: 0 },
        },
      },
      threadId,
      state,
    );
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ type: AgentEventType.ToolResult, toolCallId: "c-sh" });
  });

  it("maps tool_call_update to ToolResult", () => {
    const state = createCursorAcpTurnState();
    mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "c1",
          title: "Shell",
          rawInput: { shellToolCall: { args: { command: "ls" } } },
          status: "in_progress",
        },
      },
      threadId,
      state,
    );
    const done = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "c1",
          status: "completed",
          rawInput: {
            shellToolCall: {
              args: { command: "ls" },
              result: { success: "ok" },
            },
          },
        },
      },
      threadId,
      state,
    );
    expect(done.some((e) => e.type === AgentEventType.ToolResult && e.toolCallId === "c1")).toBe(
      true,
    );
  });

  it("retains in-progress output until a status-only terminal update", () => {
    const state = createCursorAcpTurnState();
    mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "c-progress",
          title: "Terminal",
          kind: "execute",
          rawInput: { command: "echo processing" },
          status: "in_progress",
        },
      },
      threadId,
      state,
    );

    const progress = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "c-progress",
          status: "in_progress",
          rawOutput: { stdout: "partial output" },
        },
      },
      threadId,
      state,
    );
    expect(progress).toEqual([]);
    expect(state.accumulator.pendingToolCalls.has("c-progress")).toBe(true);

    const completed = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "c-progress",
          status: "completed",
        },
      },
      threadId,
      state,
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      type: AgentEventType.ToolResult,
      toolCallId: "c-progress",
      output: "partial output",
      isError: false,
    });
  });

  it("treats only statusless updates with result data as terminal", () => {
    const state = createCursorAcpTurnState();
    mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "c-statusless",
          title: "Terminal",
          kind: "execute",
          rawInput: { command: "echo done" },
          status: "in_progress",
        },
      },
      threadId,
      state,
    );

    const empty = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "c-statusless",
        },
      },
      threadId,
      state,
    );
    expect(empty).toEqual([]);
    expect(state.accumulator.pendingToolCalls.has("c-statusless")).toBe(true);

    const completed = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "c-statusless",
          rawOutput: { stdout: "statusless output" },
        },
      },
      threadId,
      state,
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      type: AgentEventType.ToolResult,
      toolCallId: "c-statusless",
      output: "statusless output",
      isError: false,
    });
  });

  it("maps plan session update to TodoWrite events", () => {
    const state = createCursorAcpTurnState();
    const events = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "plan",
          entries: [
            { content: "Read the file", status: "completed", priority: "high" },
            { content: "Edit the function", status: "in-progress", priority: "medium" },
            { content: "Run tests", status: "pending", priority: "low" },
          ],
        },
      } as any,
      threadId,
      state,
    );
    expect(events.length).toBe(2);
    expect(events[0]).toMatchObject({
      type: AgentEventType.ToolUse,
      kind: "task-list",
      subject: {},
      threadId,
      toolName: "TodoWrite",
    });
    const todos = (events[0] as any).toolInput.todos;
    expect(todos).toHaveLength(3);
    expect(todos[0]).toMatchObject({ content: "Read the file", status: "completed" });
    expect(todos[1]).toMatchObject({ content: "Edit the function", status: "in_progress" });
    expect(todos[2]).toMatchObject({ content: "Run tests", status: "pending" });
    expect(events[1]).toMatchObject({
      type: AgentEventType.ToolResult,
      threadId,
      isError: false,
    });
  });

  it("keeps an explore call as its own tool and forwards parentToolCallId", () => {
    const state = createCursorAcpTurnState();
    const events = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "c-exp",
          title: "Explore workspace",
          rawInput: {
            exploreWorkspaceToolCall: { args: { goal: "sketch module layout" } },
          },
          status: "in_progress",
          parent_tool_call_id: "parent-root",
          // Narrow ACP payloads may carry parent linkage before `@agentclientprotocol/sdk` exposes it on `tool_call`.
        } as unknown as Parameters<typeof mapCursorAcpSessionNotification>[0]["update"],
      },
      threadId,
      state,
    );
    expect(events).toEqual([
      {
        type: AgentEventType.ToolUse,
        kind: "other",
        subject: {},
        threadId,
        toolCallId: "c-exp",
        toolName: "exploreWorkspaceToolCall",
        toolInput: { goal: "sketch module layout" },
        parentToolCallId: "parent-root",
      },
    ]);
  });

  it("keeps a browser call as its own tool", () => {
    const state = createCursorAcpTurnState();
    const events = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "c-browser",
          title: "Browser subagent",
          rawInput: { browserNavigateToolCall: { args: { url: "http://localhost:3000" } } },
          status: "in_progress",
        },
      },
      threadId,
      state,
    );
    expect(events).toEqual([
      {
        type: AgentEventType.ToolUse,
        kind: "other",
        subject: {},
        threadId,
        toolCallId: "c-browser",
        toolName: "browserNavigateToolCall",
        toolInput: { url: "http://localhost:3000" },
      },
    ]);
  });

  it("maps deferred Grep with totalMatches into toolInput pattern summary", () => {
    const state = createCursorAcpTurnState();
    const started = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "c-grep",
          title: "grep",
          kind: "search",
          status: "in_progress",
        },
      },
      threadId,
      state,
    );
    expect(started).toEqual([
      {
        type: AgentEventType.ToolUse,
        kind: "search",
        subject: {},
        threadId,
        toolCallId: "c-grep",
        toolName: "Grep",
        toolInput: {},
      },
    ]);
    const done = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "c-grep",
          kind: "search",
          status: "completed",
          rawOutput: { totalMatches: 4, truncated: false },
        },
      },
      threadId,
      state,
    );
    const use = done.find((e) => e.type === AgentEventType.ToolUse);
    expect(use).toMatchObject({
      toolName: "Grep",
      toolInput: { pattern: "4 matches" },
    });
  });

  it("maps execute kind with command on tool_call to Bash ToolUse", () => {
    const state = createCursorAcpTurnState();
    const started = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "c-sh",
          title: "`echo ok`",
          kind: "execute",
          rawInput: { command: "echo ok" },
          status: "in_progress",
        },
      },
      threadId,
      state,
    );
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      type: AgentEventType.ToolUse,
      kind: "shell",
      subject: { command: "echo ok" },
      toolName: "Bash",
      toolInput: { command: "echo ok" },
    });
  });

  it("returns empty for plan with no entries", () => {
    const state = createCursorAcpTurnState();
    const events = mapCursorAcpSessionNotification(
      {
        sessionId: "s",
        update: { sessionUpdate: "plan", entries: [] },
      } as any,
      threadId,
      state,
    );
    expect(events).toEqual([]);
  });
});

describe("Cursor ACP client-factory session-update seam", () => {
  it("absorbs matching load replay without publishing it or contaminating the continuation accumulator", async () => {
    const child = fakeChild();
    const state = createCursorAcpTurnState();
    const events: unknown[] = [];
    const diffUpdates: unknown[] = [];
    const bridge = new CursorAcpClientBridge({
      settings: { get: () => ({ provider: { cursor: {} } }) } as any,
      publishEvent: (_entry, event) => { events.push(event); },
      publishNativeTurnDiff: (_entry, update) => { diffUpdates.push(update); },
      emitApprovalRequest: () => {},
      emitPermissionResolved: () => {},
      emitPlanCaptured: () => {},
    });
    let entry: any;
    let client!: Client;
    let finishLoad!: () => void;
    const connection = {
      initialize: vi.fn(async () => ({ agentCapabilities: { loadSession: true }, authMethods: [] })),
      loadSession: vi.fn(async () => {
        await client.sessionUpdate({
          sessionId: "cursor-resume",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "historical" },
          },
        } as SessionNotification);
        await new Promise<void>((resolve) => { finishLoad = resolve; });
      }),
      newSession: vi.fn(async () => ({ sessionId: "fresh" })),
    } as unknown as ClientSideConnection;

    const runtime = await AcpSessionRuntime.start({
      waitForOutputCapacity: async () => {},
      spawnSpec: { command: "fake", args: [], cwd: ".", env: {} },
      processes: { open: () => { throw new Error("cursor-acp-event-mapper.test.ts fixture does not support process sessions"); }, run: async () => { throw new Error("cursor-acp-event-mapper.test.ts fixture does not support process runs"); }, attach: vi.fn(), terminateTree: vi.fn(async () => undefined) },
      callbacks: {
        onPermissionRequest: async () => ({ outcome: { outcome: "cancelled" } }),
        onSessionUpdate: async (update) => {
          await bridge.deliverSessionUpdate(entry, update as SessionNotification);
        },
      },
      clientFactory: (callbacks) => {
        client = {
          requestPermission: callbacks.onPermissionRequest,
          // This is the production Cursor seam: the factory forwards the
          // runtime-composed callback instead of bypassing its replay gate.
          sessionUpdate: callbacks.onSessionUpdate,
          readTextFile: async () => ({ content: "" }),
          writeTextFile: async () => ({}),
          extMethod: async () => ({}),
          extNotification: async () => {},
        };
        return client;
      },
      transportFactory: async () => ({ child, connection }),
      sessionLoadTimeoutMs: 1_000,
    });
    entry = {
      acpRuntime: runtime,
      acpSessionId: "cursor-resume",
      activeTurnState: state,
      replayTurnState: null,
      threadId: "cursor-thread",
      todoSnapshot: undefined,
    };

    await runtime.initialize();
    const opening = runtime.openSession({ resumeFrom: "cursor-resume", cwd: ".", mcpServers: [] });
    await vi.waitFor(() => expect(connection.loadSession).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(finishLoad).toEqual(expect.any(Function)));
    await client.sessionUpdate({
      sessionId: "other",
      update: { sessionUpdate: "session_info_update" },
    } as SessionNotification);
    expect(events).toEqual([]);
    expect(resolveCursorAssistantMessageContent(entry.replayTurnState.accumulator)).toBe("historical");
    expect(resolveCursorAssistantMessageContent(state.accumulator)).toBe("");

    finishLoad();
    await expect(opening).resolves.toEqual({ sessionId: "cursor-resume", reloaded: true });
    await client.sessionUpdate({
      sessionId: "cursor-resume",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "live" },
      },
    } as SessionNotification);
    expect(events).toEqual([
      { type: AgentEventType.TextDelta, threadId: "cursor-thread", delta: "live" },
    ]);
    expect(resolveCursorAssistantMessageContent(state.accumulator)).toBe("live");
    expect(diffUpdates).toEqual([{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "live" } }]);
  });

  it("drops updates after the active Cursor turn closes", async () => {
    const state = createCursorAcpTurnState();
    const events: unknown[] = [];
    const diffUpdates: unknown[] = [];
    const bridge = new CursorAcpClientBridge({
      settings: { get: () => ({ provider: { cursor: {} } }) } as any,
      publishEvent: (_entry, event) => { events.push(event); },
      publishNativeTurnDiff: (_entry, update) => { diffUpdates.push(update); },
      emitApprovalRequest: () => {},
      emitPermissionResolved: () => {},
      emitPlanCaptured: () => {},
    });
    const entry = {
      acpSessionId: "cursor-session",
      acpRuntime: { state: { sessionId: "cursor-session" } },
      activeTurnState: state,
      replayTurnState: null,
      threadId: "cursor-thread",
      todoSnapshot: undefined,
    } as any;

    await bridge.deliverSessionUpdate(entry, {
      sessionId: "cursor-session",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "accepted" },
      },
    } as SessionNotification);
    entry.activeTurnState = null;
    await bridge.deliverSessionUpdate(entry, {
      sessionId: "cursor-session",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "stale" },
      },
    } as SessionNotification);

    expect(events).toEqual([
      { type: AgentEventType.TextDelta, threadId: "cursor-thread", delta: "accepted" },
    ]);
    expect(diffUpdates).toEqual([{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "accepted" } }]);
  });

  it("keeps late callbacks bound to their ACP generation", async () => {
    const generations: Array<{ client: Client; events: unknown[] }> = [];
    const makeRuntime = async (threadId: string) => {
      let client!: Client;
      const events: unknown[] = [];
      const connection = {
        initialize: vi.fn(async () => ({ agentCapabilities: {}, authMethods: [] })),
        newSession: vi.fn(async () => ({ sessionId: `session-${threadId}` })),
      } as unknown as ClientSideConnection;
      const runtime = await AcpSessionRuntime.start({
        waitForOutputCapacity: async () => {},
        spawnSpec: { command: "fake", args: [], cwd: ".", env: {} },
        processes: { open: () => { throw new Error("cursor-acp-event-mapper.test.ts fixture does not support process sessions"); }, run: async () => { throw new Error("cursor-acp-event-mapper.test.ts fixture does not support process runs"); }, attach: vi.fn(), terminateTree: vi.fn(async () => undefined) },
        callbacks: {
          onPermissionRequest: async () => ({ outcome: { outcome: "cancelled" } }),
          onSessionUpdate: async (update) => {
            events.push(...mapCursorAcpSessionNotification(update, threadId, createCursorAcpTurnState()));
          },
        },
        clientFactory: (callbacks) => {
          client = {
            requestPermission: callbacks.onPermissionRequest,
            sessionUpdate: callbacks.onSessionUpdate,
            readTextFile: async () => ({ content: "" }),
            writeTextFile: async () => ({}),
            extMethod: async () => ({}),
            extNotification: async () => {},
          };
          return client;
        },
        transportFactory: async () => ({ child: fakeChild(), connection }),
      });
      await runtime.initialize();
      await runtime.openSession({ cwd: ".", mcpServers: [] });
      generations.push({ client, events });
    };

    await makeRuntime("cursor-a");
    await makeRuntime("cursor-b");
    await generations[1].client.sessionUpdate({
      sessionId: "session-cursor-b",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "B" } },
    } as SessionNotification);
    await generations[0].client.sessionUpdate({
      sessionId: "session-cursor-a",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late A" } },
    } as SessionNotification);

    expect(generations[0].events).toEqual([{ type: AgentEventType.TextDelta, threadId: "cursor-a", delta: "late A" }]);
    expect(generations[1].events).toEqual([{ type: AgentEventType.TextDelta, threadId: "cursor-b", delta: "B" }]);
  });
});
