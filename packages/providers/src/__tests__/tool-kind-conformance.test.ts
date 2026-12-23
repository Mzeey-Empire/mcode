import * as NodeFS from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import { legacyToolKind } from "@mcode/contracts/compat/tool-kind";
import type { ToolKind, ToolSubject } from "@mcode/contracts/models/tool-kind";
import { ClaudeEventMapper } from "../private/claude/claude-event-mapper.js";
import { CodexEventMapper } from "../private/codex/codex-event-mapper.js";
import { createCursorAcpTurnState, mapCursorAcpSessionNotification } from "../private/cursor/acp/cursor-acp-event-mapper.js";
import { createCursorStreamAccumulator, mapCursorStreamEvent } from "../private/cursor/stream-json/cursor-stream-event-mapper.js";
import { createDevinAcpTurnState, mapDevinAcpSessionNotification } from "../private/devin/devin-acp-event-mapper.js";
import { mapOpenCodeEnvelope } from "../private/opencode/opencode-event-mapper.js";
import { mapCopilotEvent, type CopilotTurnState } from "../private/copilot/copilot-event-mapper.js";

type ToolEvent = Extract<AgentEvent, { type: "toolUse" | "toolProgress" }>;

interface NativeCall {
  name: string;
  input: Record<string, unknown>;
  kind: ToolKind;
  subject: ToolSubject;
  /** The emitted name when the adapter renames the native one. */
  toolName?: string;
}

function toolEvents(events: readonly AgentEvent[]): ToolEvent[] {
  return events.filter((event): event is ToolEvent => event.type === "toolUse" || event.type === "toolProgress");
}

/** Every emitted tool call carries a kind, and it matches how the renderer classified the name before. */
function expectClassified(label: string, events: readonly AgentEvent[]): void {
  const calls = toolEvents(events);
  expect(calls.length, label).toBeGreaterThan(0);
  for (const call of calls) {
    expect(call.kind, `${label} ${call.toolName}`).toBe(legacyToolKind(call.toolName));
    expect(call.subject, `${label} ${call.toolName}`).toBeDefined();
  }
}

function expectTable(label: string, calls: readonly NativeCall[], run: (call: NativeCall, id: string) => AgentEvent[] | Promise<AgentEvent[]>) {
  return Promise.all(calls.map(async (call, index) => {
    const events = await run(call, `${label}-${index}`);
    const used = events.filter((event): event is Extract<AgentEvent, { type: "toolUse" }> => event.type === "toolUse");
    expect(used.map(({ toolName, kind, subject }) => ({ toolName, kind, subject })), `${label} ${call.name}`)
      .toEqual([{ toolName: call.toolName ?? call.name, kind: call.kind, subject: call.subject }]);
    expectClassified(`${label} ${call.name}`, events);
  }));
}

const CLAUDE_CALLS: NativeCall[] = [
  { name: "Bash", input: { command: "bun run check" }, kind: "shell", subject: { command: "bun run check" } },
  { name: "Read", input: { file_path: "src/a.ts" }, kind: "read", subject: { paths: ["src/a.ts"] } },
  { name: "Glob", input: { pattern: "**/*.ts", path: "src" }, kind: "list", subject: { paths: ["src"] } },
  { name: "Grep", input: { pattern: "needle", path: "src" }, kind: "search", subject: { pattern: "needle" } },
  { name: "Edit", input: { file_path: "src/a.ts", old_string: "a", new_string: "b" }, kind: "edit", subject: { paths: ["src/a.ts"] } },
  { name: "Write", input: { file_path: "src/b.ts", content: "" }, kind: "write", subject: { paths: ["src/b.ts"] } },
  { name: "WebSearch", input: { query: "vitest" }, kind: "web-search", subject: { pattern: "vitest" } },
  { name: "WebFetch", input: { url: "https://example.com" }, kind: "web-fetch", subject: { url: "https://example.com" } },
  { name: "Agent", input: { description: "Review security", prompt: "Review" }, kind: "subagent", subject: { description: "Review security" } },
  { name: "TodoWrite", input: { todos: [] }, kind: "task-list", subject: {} },
  { name: "mcp__fixture__lookup", input: {}, kind: "mcp", subject: {} },
];

const ACP_CALLS: NativeCall[] = [
  { name: "read", input: { path: "src/a.ts" }, kind: "read", subject: { paths: ["src/a.ts"] }, toolName: "Read" },
  { name: "edit", input: { path: "src/a.ts" }, kind: "edit", subject: { paths: ["src/a.ts"] }, toolName: "Edit" },
  { name: "write", input: { path: "src/b.ts" }, kind: "write", subject: { paths: ["src/b.ts"] }, toolName: "Write" },
  { name: "execute", input: { command: "bun run check" }, kind: "shell", subject: { command: "bun run check" }, toolName: "Bash" },
  { name: "search", input: { pattern: "needle" }, kind: "search", subject: { pattern: "needle" }, toolName: "Grep" },
  { name: "other", input: {}, kind: "other", subject: {}, toolName: "Tool" },
];

const STREAM_CALLS: NativeCall[] = [
  { name: "readToolCall", input: { path: "src/a.ts" }, kind: "read", subject: { paths: ["src/a.ts"] }, toolName: "Read" },
  { name: "writeToolCall", input: { path: "src/b.ts" }, kind: "write", subject: { paths: ["src/b.ts"] }, toolName: "Write" },
  { name: "editToolCall", input: { path: "src/a.ts" }, kind: "edit", subject: { paths: ["src/a.ts"] }, toolName: "Edit" },
  { name: "shellToolCall", input: { command: "bun run check" }, kind: "shell", subject: { command: "bun run check" }, toolName: "Bash" },
  { name: "grepToolCall", input: { pattern: "needle" }, kind: "search", subject: { pattern: "needle" }, toolName: "Grep" },
  { name: "globToolCall", input: { path: "src" }, kind: "list", subject: { paths: ["src"] }, toolName: "Glob" },
  { name: "webSearchToolCall", input: { query: "vitest" }, kind: "web-search", subject: { pattern: "vitest" }, toolName: "WebSearch" },
  { name: "fetchToolCall", input: { url: "https://example.com" }, kind: "web-fetch", subject: { url: "https://example.com" }, toolName: "WebFetch" },
  { name: "lsToolCall", input: { path: "src" }, kind: "other", subject: {}, toolName: "LS" },
];

// OpenCode and Copilot name their tools in lowercase, which legacyToolKind has no alias for, so only
// the renamed task and todowrite tools classify beyond "other".
const OPENCODE_CALLS: NativeCall[] = [
  { name: "read", input: { filePath: "src/a.ts" }, kind: "other", subject: {} },
  { name: "bash", input: { command: "bun run check" }, kind: "other", subject: {} },
  { name: "edit", input: { filePath: "src/a.ts" }, kind: "other", subject: {} },
  { name: "webfetch", input: { url: "https://example.com" }, kind: "other", subject: {} },
  { name: "task", input: { description: "Review security" }, kind: "subagent", subject: { description: "Review security" }, toolName: "Agent" },
  { name: "todowrite", input: { todos: [] }, kind: "task-list", subject: {}, toolName: "TodoWrite" },
];

const COPILOT_CALLS: NativeCall[] = [
  { name: "read", input: { path: "src/a.ts" }, kind: "other", subject: {} },
  { name: "Read", input: { path: "src/a.ts" }, kind: "read", subject: { paths: ["src/a.ts"] } },
  { name: "task", input: { description: "Review security" }, kind: "subagent", subject: { description: "Review security" }, toolName: "Agent" },
];

const capturedTraceSchema = z.object({ events: z.array(z.unknown()) });
const notificationRowSchema = z.object({ type: z.literal("notification"), raw: z.unknown() });
const acpRowSchema = z.object({ kind: z.literal("session_update"), scenarioId: z.string(), payload: z.unknown() });

function claudeMapper(events: AgentEvent[]): ClaudeEventMapper {
  return new ClaudeEventMapper("session", "thread", {
    emit: event => events.push(event), getSession: () => undefined,
    captureSdkSessionId: () => true, observeNativeGoalCommands: vi.fn(), applyNativeGoalCommandResult: vi.fn(),
    invalidateSdkSession: vi.fn(), markSessionPoisoned: vi.fn(), updateUsage: () => ({}), invalidateUsage: vi.fn(),
    resolveBillingMode: async () => "unknown", isSessionStartHookSuppressed: () => false,
    clearSessionStartHookSuppression: vi.fn(), liveExecutionId: () => "execution", settleBackgroundTool: vi.fn(),
  });
}

function copilotState(): CopilotTurnState {
  return {
    turnExecutionId: "execution", invocations: new Map(), nativeIdleObserved: false,
    tokensIn: 0, tokensOut: 0, cacheRead: 0, cacheWrite: 0, tools: new Map(), pendingPermissions: new Map(),
    completed: Promise.resolve(), settle: () => {},
  };
}

function fixtureLines(path: string): unknown[] {
  return NodeFS.readFileSync(new URL(path, import.meta.url), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
}

describe("provider tool classification", () => {
  it("classifies every native Claude tool", async () => {
    await expectTable("Claude", CLAUDE_CALLS, async (call, id) => {
      const events: AgentEvent[] = [];
      await claudeMapper(events).map({ type: "assistant", message: { content: [{ type: "tool_use", id, name: call.name, input: call.input }] } });
      return events;
    });
  });

  it("classifies a permission hook by its tool and leaves a tool-less stop hook unclassified", async () => {
    const events: AgentEvent[] = [];
    const mapper = claudeMapper(events);
    await mapper.map({ type: "system", subtype: "hook_started", hook_name: "PreToolUse", tool_name: "Bash" });
    await mapper.map({ type: "system", subtype: "hook_started", hook_name: "Stop" });
    expect(events.map(event => event.type === "hookStarted" ? { hookType: event.hookType, kind: event.kind, subject: event.subject } : event.type))
      .toEqual([{ hookType: "permission", kind: "shell", subject: {} }, { hookType: "stop", kind: undefined, subject: undefined }]);
  });

  it("classifies every Codex tool item type", async () => {
    const codexItems = [
      { name: "apply_patch", item: { type: "function_call", name: "apply_patch", arguments: "{}" }, kind: "edit", subject: {}, toolName: "apply_patch" },
      { name: "mcpToolCall", item: { type: "mcpToolCall", server: "fixture", tool: "read", arguments: {} }, kind: "mcp", subject: {}, toolName: "mcp:fixture/read" },
      { name: "dynamicToolCall", item: { type: "dynamicToolCall", name: "browser_navigate", arguments: { url: "https://example.com" } }, kind: "browser", subject: { url: "https://example.com" }, toolName: "browser_navigate" },
    ] as const;
    for (const { item, kind, subject, toolName } of codexItems) {
      const mapped = await new CodexEventMapper("thread").mapNotification({ method: "item/started", params: { item: { id: "tool", ...item } } });
      const events = mapped.map(({ event }) => event);
      expect(events.filter(event => event.type === "toolUse").map(({ toolName, kind, subject }) => ({ toolName, kind, subject })), item.type)
        .toEqual([{ toolName, kind, subject }]);
      expectClassified(item.type, events);
    }
  });

  it("classifies every tool call in the recorded Codex protocol", async () => {
    const mapper = new CodexEventMapper("thread");
    const events: AgentEvent[] = [];
    for (const row of fixtureLines("./codex/fixtures/codex-protocol-golden.ndjson")) {
      const notification = notificationRowSchema.safeParse(row);
      if (!notification.success) continue;
      for (const { event } of await mapper.mapNotification(notification.data.raw)) events.push(event);
    }
    expectClassified("Codex golden", events);
    expect(new Set(toolEvents(events).map(event => event.kind))).toEqual(new Set(["shell", "subagent"]));
  });

  it("classifies every tool call in the recorded Cursor ACP suite", () => {
    const states = new Map<string, ReturnType<typeof createCursorAcpTurnState>>();
    const events = fixtureLines("../private/cursor/acp/__tests__/fixtures/cursor-acp-suite-raw.jsonl").flatMap(row => {
      const update = acpRowSchema.safeParse(row);
      if (!update.success) return [];
      const state = states.get(update.data.scenarioId) ?? createCursorAcpTurnState();
      states.set(update.data.scenarioId, state);
      return mapCursorAcpSessionNotification(update.data.payload as Parameters<typeof mapCursorAcpSessionNotification>[0], "thread", state);
    });
    expectClassified("Cursor ACP suite", events);
  });

  it.each(["task-subagent", "task-subagent-permission"])("classifies every tool call in the recorded OpenCode trace %s", name => {
    const trace = capturedTraceSchema.parse(JSON.parse(NodeFS.readFileSync(
      new URL(`../private/opencode/__tests__/fixtures/${name}.captured.json`, import.meta.url), "utf8")));
    const events = trace.events.flatMap(frame => mapOpenCodeEnvelope(frame, { threadId: "thread", turnExecutionId: "execution" }).events);
    expectClassified(`OpenCode ${name}`, events);
  });

  it("classifies every native Cursor ACP tool kind", async () => {
    await expectTable("Cursor ACP", ACP_CALLS, (call, id) => mapCursorAcpSessionNotification({ sessionId: "session", update: {
      sessionUpdate: "tool_call", toolCallId: id, title: call.name, kind: call.name, rawInput: call.input,
    } }, "thread", createCursorAcpTurnState()));
  });

  it("classifies every native Devin ACP tool kind", async () => {
    await expectTable("Devin", ACP_CALLS, (call, id) => mapDevinAcpSessionNotification({ sessionId: "session", update: {
      sessionUpdate: "tool_call", toolCallId: id, title: call.name, kind: call.name, rawInput: call.input,
    } }, "thread", createDevinAcpTurnState()));
  });

  it("classifies every native Cursor stream tool call", async () => {
    await expectTable("Cursor stream", STREAM_CALLS, (call, id) => mapCursorStreamEvent({ type: "tool_call", subtype: "started", call_id: id,
      tool_call: { [call.name]: { args: call.input } },
    }, "thread", createCursorStreamAccumulator()));
  });

  it("classifies every native OpenCode tool", async () => {
    await expectTable("OpenCode", OPENCODE_CALLS, (call, id) => mapOpenCodeEnvelope({ type: "message.part.updated", properties: { part: {
      type: "tool", tool: call.name, callID: id, state: { status: "running", input: call.input },
    } } }, { threadId: "thread", turnExecutionId: "execution" }).events);
  });

  it("classifies every native Copilot tool", async () => {
    await expectTable("Copilot", COPILOT_CALLS, (call, id) => mapCopilotEvent({ id: "event", parentId: null, timestamp: "2026-12-14T00:00:00.000Z",
      type: "tool.execution_start", data: { toolCallId: id, toolName: call.name, arguments: call.input },
    }, "thread", copilotState()).map(mapped => mapped.event));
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
  ])("maps Codex $name", async ({ item, kind, subject }) => {
    const events = await new CodexEventMapper("thread").mapNotification({ method: "item/started", params: { item: { id: "tool", ...item } } });
    expect(events.map(mapped => mapped.event)).toContainEqual(expect.objectContaining({ type: "toolUse", kind, subject }));
  });

  it.each([
    { name: "an unknown action type", actions: [{ type: "future", command: "cat a.ts" }] },
    { name: "a field of the wrong type", actions: [{ type: "read", command: "cat a.ts", name: "a.ts", path: 42 }] },
  ])("falls back to a shell command for $name and still settles it", async ({ actions }) => {
    const mapper = new CodexEventMapper("thread");
    const item = { id: "tool", type: "commandExecution", command: "cat a.ts", commandActions: actions };
    const started = await mapper.mapNotificationWithDisposition({ method: "item/started", params: { item } });
    expect(started.disposition.kind).toBe("mapped");
    expect(started.events.map(mapped => mapped.event)).toContainEqual(expect.objectContaining({
      type: "toolUse", toolCallId: "tool", kind: "shell", subject: { command: "cat a.ts" },
    }));
    const completed = await mapper.mapNotificationWithDisposition({ method: "item/completed", params: { item: { ...item, status: "completed", exitCode: 0, aggregatedOutput: "" } } });
    expect(completed.events.map(mapped => mapped.event)).toContainEqual(expect.objectContaining({ type: "toolResult", toolCallId: "tool" }));
  });
});
