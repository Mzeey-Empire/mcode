import { describe, expect, it } from "vitest";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import {
  createCursorAcpTurnState,
  mapCursorAcpSessionNotification,
} from "../cursor-acp-event-mapper.js";
import {
  cursorTaskExtToAgentEvents,
  cursorTaskToolCallStartedToAgentEvents,
  isCursorTaskAcpTool,
  taskDescriptionFromAcpTitle,
} from "../cursor-acp-task.js";

/** Shapes observed in live capture (2026-05-20, agent acp). */
const CAPTURED_TASK_TOOL_CALL = {
  sessionUpdate: "tool_call" as const,
  kind: "other" as const,
  rawInput: { _toolName: "task" },
  status: "pending" as const,
  title: "Task: Subagent task",
  toolCallId: "tool_c1b1b251-a54e-421e-ae5f-44a2aa94abc",
};

const CAPTURED_TASK_EXT = {
  toolCallId: "tool_c1b1b251-a54e-421e-ae5f-44a2aa94abc",
  description: "Read cursor-subagent-detection.ts",
  prompt: "Read-only task. Find and read cursor-subagent-detection.ts.",
  subagentType: { custom: { unspecified: {} } },
  model: "composer-2.5-fast",
  agentId: "8efdb8f5-559f-4fcd-9d90-e36f22a47192",
  durationMs: 7456,
};

describe("cursor-acp-task", () => {
  const threadId = "t1";

  it("detects Task subagent tool_call markers from live ACP", () => {
    expect(isCursorTaskAcpTool({ _toolName: "task" }, "Task: Subagent task")).toBe(true);
    expect(isCursorTaskAcpTool({ _toolName: "updateTodos" }, "Update TODOs")).toBe(false);
  });

  it("accepts only the task tool name or the Task: title prefix", () => {
    expect(isCursorTaskAcpTool(undefined, "Task: Read the docs")).toBe(true);
    expect(isCursorTaskAcpTool(undefined, "Run subagent checks")).toBe(false);
    expect(isCursorTaskAcpTool(undefined, "Explore workspace")).toBe(false);
    expect(isCursorTaskAcpTool({ _toolName: "browser" }, "Browser")).toBe(false);
  });

  it("derives provisional description from Task tool_call title", () => {
    expect(taskDescriptionFromAcpTitle("Task: Subagent task")).toBe("Subagent task");
    expect(taskDescriptionFromAcpTitle("")).toBe("Subagent task");
  });

  it("emits provisional Agent ToolUse when Task tool_call starts", () => {
    const state = createCursorAcpTurnState();
    const events = cursorTaskToolCallStartedToAgentEvents(
      threadId,
      CAPTURED_TASK_TOOL_CALL.toolCallId,
      CAPTURED_TASK_TOOL_CALL.title,
      state,
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: AgentEventType.ToolUse,
      toolName: "Agent",
      toolInput: {
        description: "Subagent task",
        subagentProviderName: "Cursor",
      },
    });
  });

  it("maps cursor/task ext to Agent ToolUse with description and prompt", () => {
    const state = createCursorAcpTurnState();
    const events = cursorTaskExtToAgentEvents(threadId, CAPTURED_TASK_EXT, state);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: AgentEventType.ToolUse,
      toolName: "Agent",
      toolCallId: CAPTURED_TASK_EXT.toolCallId,
      toolInput: {
        description: CAPTURED_TASK_EXT.description,
        prompt: CAPTURED_TASK_EXT.prompt,
        model: CAPTURED_TASK_EXT.model,
        agentId: CAPTURED_TASK_EXT.agentId,
        subagentProviderName: "Cursor",
      },
    });
  });

  it("replays captured ACP order: tool_call, completed update, then cursor/task ext", () => {
    const state = createCursorAcpTurnState();
    const sessionId = "s";

    const started = mapCursorAcpSessionNotification(
      { sessionId, update: CAPTURED_TASK_TOOL_CALL },
      threadId,
      state,
    );
    expect(started).toEqual([
      {
        type: AgentEventType.ToolUse,
        kind: "subagent",
        subject: { description: "Subagent task" },
        threadId,
        toolCallId: "tool_c1b1b251-a54e-421e-ae5f-44a2aa94abc",
        toolName: "Agent",
        toolInput: { description: "Subagent task", subagentProviderName: "Cursor" },
      },
    ]);

    const completed = mapCursorAcpSessionNotification(
      {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          status: "completed",
          toolCallId: CAPTURED_TASK_TOOL_CALL.toolCallId,
          rawOutput: { durationMs: 7456, isBackground: false },
        },
      },
      threadId,
      state,
    );
    expect(completed).toEqual([]);

    const fromExt = cursorTaskExtToAgentEvents(threadId, CAPTURED_TASK_EXT, state);
    expect(fromExt).toEqual([
      {
        type: AgentEventType.ToolUse,
        threadId,
        toolCallId: "tool_c1b1b251-a54e-421e-ae5f-44a2aa94abc",
        toolName: "Agent",
        toolInput: {
          description: "Read cursor-subagent-detection.ts",
          prompt: "Read-only task. Find and read cursor-subagent-detection.ts.",
          subagentProviderName: "Cursor",
          model: "composer-2.5-fast",
          agentId: "8efdb8f5-559f-4fcd-9d90-e36f22a47192",
          subagentType: { custom: { unspecified: {} } },
          durationMs: 7456,
        },
      },
      {
        type: AgentEventType.ToolResult,
        threadId,
        toolCallId: "tool_c1b1b251-a54e-421e-ae5f-44a2aa94abc",
        output: "Read cursor-subagent-detection.ts",
        isError: false,
      },
    ]);
  });

  it("preserves a failed Task completion until cursor/task metadata arrives", () => {
    const state = createCursorAcpTurnState();
    const sessionId = "s";

    mapCursorAcpSessionNotification(
      { sessionId, update: CAPTURED_TASK_TOOL_CALL },
      threadId,
      state,
    );
    const failed = mapCursorAcpSessionNotification(
      {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          status: "failed",
          toolCallId: CAPTURED_TASK_TOOL_CALL.toolCallId,
          rawOutput: { durationMs: 7456, isBackground: false },
        },
      },
      threadId,
      state,
    );
    expect(failed).toEqual([]);

    const fromExt = cursorTaskExtToAgentEvents(threadId, CAPTURED_TASK_EXT, state);
    expect(fromExt).toContainEqual(
      expect.objectContaining({
        type: AgentEventType.ToolResult,
        toolCallId: CAPTURED_TASK_TOOL_CALL.toolCallId,
        isError: true,
      }),
    );
  });
});
