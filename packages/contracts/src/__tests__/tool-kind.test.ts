import { describe, expect, it } from "vitest";
import { isNativeSubagentCall, isSubagentLaunch, legacyToolKind, toolKindOf } from "../compat/tool-kind.js";
import { AgentEventSchema } from "../events/agent-event.js";
import { ProviderRuntimeEventSchema } from "../events/provider-runtime-event.js";
import { ToolCallRecordSchema } from "../models/tool-call-record.js";

describe("legacy tool kinds", () => {
  it.each([
    // Sources are relative to packages/providers/src/private.
    ["Read", "read", "claude/claude-provider.ts; cursor/stream-json/cursor-stream-event-mapper.ts"],
    ["Write", "write", "cursor/stream-json/cursor-stream-event-mapper.ts; devin/devin-acp-event-mapper.ts"],
    ["Edit", "edit", "cursor/acp/cursor-acp-event-mapper.ts"],
    ["Bash", "shell", "claude/claude-event-mapper.ts; devin/devin-acp-event-mapper.ts"],
    ["Grep", "search", "cursor/stream-json/cursor-stream-event-mapper.ts"],
    ["Glob", "list", "cursor/stream-json/cursor-stream-event-mapper.ts"],
    ["LS", "other", "cursor/stream-json/cursor-stream-event-mapper.ts"],
    ["Delete", "other", "cursor/stream-json/cursor-stream-event-mapper.ts"],
    ["WebSearch", "web-search", "cursor/stream-json/cursor-stream-event-mapper.ts"],
    ["WebFetch", "web-fetch", "cursor/stream-json/cursor-stream-event-mapper.ts"],
    ["Agent", "subagent", "codex/codex-event-mapper.ts; copilot/copilot-event-mapper.ts; cursor/acp/cursor-acp-task.ts; opencode/opencode-event-mapper.ts"],
    ["TodoWrite", "task-list", "protocols/acp/acp-plan-todo-write.ts; cursor/events/cursor-todo-snapshot.ts"],
    ["command_execution", "shell", "codex/codex-event-mapper.ts"],
    ["file_change", "edit", "codex/codex-event-mapper.ts"],
    ["Approval review", "approval-review", "codex/codex-event-mapper.ts"],
    ["update_plan", "task-list", "codex/codex-event-mapper.ts"],
    ["__McodeSubagentLifecycle", "subagent", "codex/codex-event-mapper.ts"],
    ["function", "other", "codex/codex-event-mapper.ts"],
    ["dynamic_tool", "other", "codex/codex-event-mapper.ts"],
    ["unknown", "other", "claude/claude-event-mapper.ts; opencode/opencode-event-mapper.ts"],
    ["Tool", "other", "devin/devin-acp-event-mapper.ts; cursor/acp/cursor-acp-event-mapper.ts"],
  ])("maps %s to %s (source: %s)", (toolName, expected) => {
    expect(legacyToolKind(toolName)).toBe(expected);
  });

  it.each([
    ["PowerShell", "shell"], ["Shell", "shell"], ["Terminal", "shell"],
    ["fileChange", "edit"], ["apply_patch", "edit"],
    ["TaskCreate", "task-list"], ["TaskUpdate", "task-list"],
    ["mcp__mcode__delegate_task", "subagent"], ["mcp:mcode/delegate_task", "subagent"],
    ["mcp__browser__browser_open", "browser"], ["browser_inspect", "browser"],
    ["mcp:server/tool", "mcp"], ["mcp__server__tool", "mcp"],
    ["ExitPlanMode", "plan"], ["unrecognised", "other"], ["constructor", "other"],
  ])("preserves legacy alias %s as %s", (toolName, expected) => {
    expect(legacyToolKind(toolName)).toBe(expected);
  });

  it("prefers an explicit kind and otherwise resolves the native name", () => {
    expect(toolKindOf({ toolName: "Bash", kind: "other" })).toBe("other");
    expect(toolKindOf({ toolName: "Bash" })).toBe("shell");
  });
});

describe("sub-agent launches", () => {
  it.each(["Agent", "delegate_task", "mcp__mcode__delegate_task", "mcp:mcode/delegate_task"])("starts a sub-agent: %s", (toolName) => {
    expect(isSubagentLaunch({ toolName })).toBe(true);
  });

  it.each([
    "agent", "mcp__other__delegate_task", "mcp:other/delegate_task", "mcp__mcode__task_status", "delegate_task_v2",
    "thread_launch", "mcp__mcode__thread_launch", "__McodeSubagentLifecycle",
  ])("does not start a sub-agent: %s", (toolName) => {
    expect(isSubagentLaunch({ toolName })).toBe(false);
  });

  it("follows an explicit kind over the native name", () => {
    expect(isSubagentLaunch({ toolName: "spawn_agent", kind: "subagent" })).toBe(true);
    expect(isSubagentLaunch({ toolName: "Agent", kind: "other" })).toBe(false);
  });

  it("treats only provider-native launches as native", () => {
    expect(isNativeSubagentCall({ toolName: "Agent" })).toBe(true);
    expect(isNativeSubagentCall({ toolName: "mcp__mcode__delegate_task" })).toBe(false);
  });
});

const classification = {
  kind: "read",
  subject: { paths: ["src/main.ts"], pattern: "main", command: "cat src/main.ts", url: "https://example.com", description: "Inspect entry point" },
};

describe("tool event classification", () => {
  const event = { type: "toolUse", threadId: "thread", toolCallId: "call", toolName: "Read", toolInput: {} };

  it("retains kind and subject through agent and runtime parsing while accepting old events", () => {
    const classified = { ...event, ...classification };
    expect(AgentEventSchema().parse(classified)).toEqual(classified);
    expect(ProviderRuntimeEventSchema().parse({ event: classified })).toEqual({ event: classified });
    expect(AgentEventSchema().parse(event)).toEqual(event);
  });

  it.each([
    ["toolProgress", { type: "toolProgress", threadId: "thread", toolCallId: "call", toolName: "Read", elapsedSeconds: 2 }],
    ["hookStarted", { type: "hookStarted", threadId: "thread", hookName: "guard", hookType: "permission", toolName: "Read" }],
  ])("retains kind and subject on %s and still parses it without them", (_name, legacy) => {
    const classified = { ...legacy, ...classification };
    expect(AgentEventSchema().parse(classified)).toEqual(classified);
    expect(AgentEventSchema().parse(legacy)).toEqual(legacy);
  });

  it("retains kind and subject on a stored tool call record and still parses a legacy record", () => {
    const legacy = {
      id: "call", message_id: "message", parent_tool_call_id: null, tool_name: "Read",
      input_summary: "", output_summary: "", status: "completed",
      started_at: "2026-01-01T00:00:00.000Z", completed_at: null, sort_order: 0,
    };
    const classified = { ...legacy, ...classification };
    expect(ToolCallRecordSchema().parse(classified)).toEqual(classified);
    expect(ToolCallRecordSchema().parse(legacy)).toEqual(legacy);
  });

  it("rejects invalid kinds, oversized path lists and unknown subject fields", () => {
    expect(AgentEventSchema().safeParse({ ...event, kind: "invalid" }).success).toBe(false);
    expect(AgentEventSchema().safeParse({ ...event, subject: { paths: Array(257).fill("file") } }).success).toBe(false);
    expect(AgentEventSchema().safeParse({ ...event, subject: { unexpected: true } }).success).toBe(false);
    expect(AgentEventSchema().safeParse({ ...event, subject: { paths: Array(256).fill("file") } }).success).toBe(true);
  });
});
