import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import { legacyToolKind } from "@mcode/contracts/compat/tool-kind";
import { ClaudeEventMapper } from "../private/claude/claude-event-mapper.js";
import { CodexEventMapper } from "../private/codex/codex-event-mapper.js";
import { createCursorAcpTurnState, mapCursorAcpSessionNotification } from "../private/cursor/acp/cursor-acp-event-mapper.js";
import { createCursorStreamAccumulator, mapCursorStreamEvent } from "../private/cursor/stream-json/cursor-stream-event-mapper.js";
import { createDevinAcpTurnState, mapDevinAcpSessionNotification } from "../private/devin/devin-acp-event-mapper.js";
import { mapOpenCodeEnvelope } from "../private/opencode/opencode-event-mapper.js";
import { mapCopilotEvent, type CopilotTurnState } from "../private/copilot/copilot-event-mapper.js";

describe("provider tool classification", () => {
  it("classifies tool calls from every adapter and preserves their subject", async () => {
    const claudeEvents: AgentEvent[] = [];
    const claude = new ClaudeEventMapper("session", "thread", {
      emit: event => claudeEvents.push(event), getSession: () => undefined,
      captureSdkSessionId: () => true, observeNativeGoalCommands: vi.fn(), applyNativeGoalCommandResult: vi.fn(),
      invalidateSdkSession: vi.fn(), markSessionPoisoned: vi.fn(), updateUsage: () => ({}), invalidateUsage: vi.fn(),
      resolveBillingMode: async () => "unknown", isSessionStartHookSuppressed: () => false,
      clearSessionStartHookSuppression: vi.fn(), liveExecutionId: () => "execution", settleBackgroundTool: vi.fn(),
    });
    await claude.map({ type: "assistant", message: { content: [{ type: "tool_use", id: "read", name: "Read", input: { file_path: "src/index.ts" } }] } });
    const copilot: CopilotTurnState = {
      turnExecutionId: "execution", invocations: new Map(), nativeIdleObserved: false,
      tokensIn: 0, tokensOut: 0, cacheRead: 0, cacheWrite: 0, tools: new Map(), pendingPermissions: new Map(),
      completed: Promise.resolve(), settle: () => {},
    };
    const cases: [string, AgentEvent[]][] = [
      ["Claude", claudeEvents],
      ["Codex", new CodexEventMapper("thread").mapNotification({ method: "item/started", params: { item: {
        id: "read", type: "function_call", name: "Read", arguments: '{"file_path":"src/index.ts"}',
      } } }).map(mapped => mapped.event)],
      ["Cursor ACP", mapCursorAcpSessionNotification({ sessionId: "session", update: {
        sessionUpdate: "tool_call", toolCallId: "read", title: "Read", kind: "read", rawInput: { path: "src/index.ts" },
      } }, "thread", createCursorAcpTurnState())],
      ["Cursor stream", mapCursorStreamEvent({ type: "tool_call", subtype: "started", call_id: "read",
        tool_call: { readToolCall: { args: { path: "src/index.ts" } } },
      }, "thread", createCursorStreamAccumulator())],
      ["Devin", mapDevinAcpSessionNotification({ sessionId: "session", update: {
        sessionUpdate: "tool_call", toolCallId: "read", title: "Read", kind: "read", rawInput: { path: "src/index.ts" },
      } }, "thread", createDevinAcpTurnState())],
      ["OpenCode", mapOpenCodeEnvelope({ type: "message.part.updated", properties: { part: {
        type: "tool", tool: "Read", callID: "read", state: { status: "running", input: { filePath: "src/index.ts" } },
      } } }, { threadId: "thread", turnExecutionId: "execution" }).events],
      ["Copilot", mapCopilotEvent({ id: "event", parentId: null, timestamp: "2026-12-14T00:00:00.000Z",
        type: "tool.execution_start", data: { toolCallId: "read", toolName: "Read", arguments: { path: "src/index.ts" } },
      }, "thread", copilot).map(mapped => mapped.event)],
    ];
    for (const [provider, events] of cases) {
      const calls = events.filter(event => event.type === "toolUse");
      expect(calls.length, provider).toBe(1);
      for (const call of calls) {
        expect(call.kind, provider).toBe("read");
        expect(call.kind, provider).toBe(legacyToolKind(call.toolName));
        expect(call.subject, provider).toEqual({ paths: ["src/index.ts"] });
      }
    }
  });

  it.each([
    { name: "read actions", item: { type: "commandExecution", command: "cat a.ts b.ts", commandActions: [
      { type: "read", command: "cat a.ts", name: "a.ts", path: "a.ts" },
      { type: "read", command: "cat b.ts", name: "b.ts", path: "b.ts" },
    ] }, kind: "read", subject: { paths: ["a.ts", "b.ts"] } },
    { name: "mixed actions", item: { type: "commandExecution", command: "cat a.ts; pwd", commandActions: [
      { type: "read", command: "cat a.ts", name: "a.ts", path: "a.ts" },
      { type: "unknown", command: "pwd" },
    ] }, kind: "shell", subject: { command: "cat a.ts; pwd" } },
    { name: "empty actions", item: { type: "commandExecution", command: "pwd", commandActions: [] },
      kind: "shell", subject: { command: "pwd" } },
    { name: "list actions", item: { type: "commandExecution", command: "ls src", commandActions: [
      { type: "listFiles", command: "ls src", path: "src" },
    ] }, kind: "list", subject: { paths: ["src"] } },
    { name: "search actions", item: { type: "commandExecution", command: "rg needle", commandActions: [
      { type: "search", command: "rg needle", query: "needle", path: null },
    ] }, kind: "search", subject: { pattern: "needle" } },
    { name: "file changes", item: { type: "fileChange", changes: [{ path: "src/index.ts", kind: "update" }] },
      kind: "edit", subject: { paths: ["src/index.ts"] } },
  ])("maps Codex $name", ({ item, kind, subject }) => {
    const events = new CodexEventMapper("thread").mapNotification({ method: "item/started", params: { item: { id: "tool", ...item } } });
    expect(events.map(mapped => mapped.event)).toContainEqual(expect.objectContaining({ type: "toolUse", kind, subject }));
  });

  it("rejects malformed Codex command actions at ingress", () => {
    const result = new CodexEventMapper("thread").mapNotificationWithDisposition({ method: "item/started", params: { item: {
      id: "tool", type: "commandExecution", command: "cat a.ts", commandActions: [{ type: "read", path: 42 }],
    } } });
    expect(result).toEqual({ events: [], disposition: { kind: "diagnostic", reason: "malformed-notification" } });
  });
});
