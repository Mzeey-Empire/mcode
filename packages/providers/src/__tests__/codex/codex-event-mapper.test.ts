import { describe, it, expect, vi, beforeEach } from "vitest";
import * as NodeFS from "node:fs";
import { AgentEventSchema } from "@mcode/contracts/events/agent-event";
import { ProviderRuntimeEventSchema } from "@mcode/contracts/events/provider-runtime-event";

vi.mock("@mcode/shared", () => ({
  getMcodeDir: () => process.env.MCODE_DATA_DIR ?? ".",
  logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

import { CodexEventMapper } from "../../private/codex/codex-event-mapper.js";
import { TOOL_OUTPUT_PREVIEW_BYTES } from "../../bounded-tool-output.js";
import type { CompletedItem } from "../../private/codex/codex-types.js";
import { parseCodexNotification } from "../../private/codex/codex-notification-validation.js";
import { projectRecordingMetadata } from "../../conformance/recording-privacy.js";

function requireToolResult(events: Awaited<ReturnType<CodexEventMapper["mapNotification"]>>) {
  const result = events.find((runtimeEvent) => runtimeEvent.event.type === "toolResult");
  if (!result || result.event.type !== "toolResult") throw new Error("Expected a mapped tool result");
  return result;
}

function requireOutputArtifactPath(result: ReturnType<typeof requireToolResult>): string {
  const path = result.event.outputArtifactPath;
  if (!path) throw new Error("Expected a tool-output artifact path");
  return path;
}

function expectChildToolResultIdentity(
  result: ReturnType<typeof requireToolResult>,
  itemId: string,
): string | undefined {
  const child = result.extension?.child;
  if (!child) throw new Error("Expected child evidence on mapped tool result");
  expect(child.nativeItemId).toBe(itemId);
  expect(child.itemEventKey).toBe("completed");
  return child.nativeEventId;
}

describe("CodexEventMapper", () => {
  it("preserves read classification, terminal accounting and failure classification through recording projection", async () => {
    const map = async (payload: Record<string, unknown>) => (await new CodexEventMapper("thread").mapNotification(
      projectRecordingMetadata(payload) as Parameters<CodexEventMapper["mapNotification"]>[0])).map(({ event }) => event);
    const read = await map({ method: "item/started", params: { item: { type: "commandExecution", id: "read", command: "cat fixture.txt",
      commandActions: [{ type: "read", command: "cat fixture.txt", name: "fixture.txt", path: "fixture.txt" }] } } });
    expect(read).toContainEqual(expect.objectContaining({ type: "toolUse", kind: "read", subject: { paths: ["fixture.txt"] } }));
    const completed = await map({ method: "turn/completed", params: { turn: { id: "turn", status: "completed",
      usage: { input_tokens: 20, cached_input_tokens: 5, output_tokens: 8 } } } });
    expect(completed).toContainEqual(expect.objectContaining({ type: "turnComplete", totalProcessedTokens: 28, tokensIn: 20, tokensOut: 8 }));
    const failed = await map({ method: "turn/completed", params: { turn: { id: "turn", status: "failed",
      error: { message: "Fixture usage exhausted", codexErrorInfo: "usageLimitExceeded" } } } });
    expect(failed).toContainEqual(expect.objectContaining({ type: "error", error: "Fixture usage exhausted", failure: expect.objectContaining({ kind: "usage_limit" }) }));
  });

  it("preserves the native file diff in tool input", async () => {
    const events = await new CodexEventMapper("thread", "native").mapNotification({
      jsonrpc: "2.0", method: "item/started", params: { threadId: "native", item: {
        id: "edit-1", type: "fileChange", changes: [{ path: "fixture.txt", kind: "update", diff: "@@ -1 +1 @@\n-old\n+new\n" }],
      } },
    });
    expect(events.map(({ event }) => event)).toContainEqual({
      type: "toolUse", threadId: "thread", toolCallId: "edit-1", toolName: "file_change",
      kind: "edit",
      subject: { paths: ["fixture.txt"] },
      toolInput: { files: "fixture.txt", changes: [{ path: "fixture.txt", kind: "update", diff: "@@ -1 +1 @@\n-old\n+new\n" }] },
    });
  });

  let mapper: CodexEventMapper;

  beforeEach(() => {
    vi.clearAllMocks();
    mapper = new CodexEventMapper("test-thread");
  });

  // ---------------------------------------------------------------------------
  // Lifecycle / silently-consumed notifications
  // ---------------------------------------------------------------------------

  it("returns empty array for turn/started", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: {},
    });
    expect(events.map((runtimeEvent) => runtimeEvent.event)).toEqual([]);
  });

  it("maps native goal updates into goal state events", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "thread/goal/updated",
      params: {
        threadId: "codex-thread",
        turnId: "turn-1",
        goal: {
          threadId: "codex-thread",
          objective: "ship the release",
          status: "active",
          tokenBudget: null,
          tokensUsed: 10,
          timeUsedSeconds: 5,
          createdAt: 1,
          updatedAt: 2,
        },
      },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "goalUpdated",
        threadId: "test-thread",
        goal: expect.objectContaining({
          threadId: "test-thread",
          objective: "ship the release",
          status: "active",
          providerId: "codex",
          source: "codex",
          turnId: "turn-1",
          controls: { canInspect: true, canClear: true },
        }),
      },
    ]);
  });

  it("maps native goal completion into state, receipt, and clear events", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "thread/goal/updated",
      params: {
        threadId: "codex-thread",
        turnId: "turn-1",
        goal: {
          threadId: "codex-thread",
          objective: "ship the release",
          status: "complete",
          tokenBudget: null,
          tokensUsed: 25,
          timeUsedSeconds: 19,
          createdAt: 1,
          updatedAt: 20,
        },
      },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      expect.objectContaining({
        type: "goalUpdated",
        threadId: "test-thread",
        goal: expect.objectContaining({ status: "complete" }),
      }),
      {
        type: "message",
        threadId: "test-thread",
        content: "Goal achieved in 19s.",
        tokens: null,
      },
      {
        type: "goalCleared",
        threadId: "test-thread",
        providerId: "codex",
        reason: "completed",
        turnId: "turn-1",
      },
    ]);
  });

  it("maps native goal clear notifications", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "thread/goal/cleared",
      params: {
        threadId: "codex-thread",
        turnId: "turn-1",
      },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "goalCleared",
        threadId: "test-thread",
        providerId: "codex",
        reason: "cleared",
        turnId: "turn-1",
      },
    ]);
  });

  it("maps MCP server startup status notifications", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "mcpServer/startupStatus/updated",
      params: {
        threadId: "codex-thread",
        name: "figma-dev-mode",
        status: "failed",
        error: "connection refused",
        failureReason: "optional server unavailable",
      },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "mcpServerStartupStatus",
        threadId: "test-thread",
        providerId: "codex",
        serverThreadId: "codex-thread",
        name: "figma-dev-mode",
        status: "failed",
        error: "connection refused",
        failureReason: "optional server unavailable",
      },
    ]);
  });

  it("normalizes the legacy MCP startup error status to schema-valid failed", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "mcpServer/startupStatus/updated",
      params: {
        threadId: "codex-thread",
        name: "mcode",
        status: "error",
        error: "connection refused",
      },
    } as never);

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "mcpServerStartupStatus",
        threadId: "test-thread",
        providerId: "codex",
        serverThreadId: "codex-thread",
        name: "mcode",
        status: "failed",
        error: "connection refused",
      },
    ]);
    expect(AgentEventSchema().parse(events[0]!.event)).toEqual(events[0]!.event);
  });

  it("maps golden MCP startup status without native thread id and null error into schema-safe event", async () => {
    mapper = new CodexEventMapper("test-thread", "codex-thread");

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "mcpServer/startupStatus/updated",
      params: {
        name: "figma-dev-mode",
        status: "ready",
        error: null,
      },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "mcpServerStartupStatus",
        threadId: "test-thread",
        providerId: "codex",
        serverThreadId: "codex-thread",
        name: "figma-dev-mode",
        status: "ready",
      },
    ]);
    expect(AgentEventSchema().parse(events[0]!.event)).toEqual(events[0]!.event);
  });

  it("maps linked-child MCP startup sequences through parent and child completion while retaining unknown diagnostics", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    await mapper.mapNotification({ jsonrpc: "2.0", method: "item/completed", params: {
      threadId: "main-thread", item: { type: "collabAgentToolCall", id: "spawn-child",
        tool: "spawnAgent", receiverThreadIds: ["native-child"] },
    } });
    await mapper.mapNotification({ jsonrpc: "2.0", method: "turn/started",
      params: { threadId: "native-child", turn: { id: "child-turn" } } });
    const startup = (params: Record<string, unknown>) => mapper.mapNotification({ jsonrpc: "2.0",
      method: "mcpServer/startupStatus/updated", params: { threadId: "native-child", ...params } });
    const starting = await startup({ name: "native-mcp", status: "starting" });
    const ready = await startup({ name: "native-mcp", status: "ready" });
    await mapper.mapNotification({ jsonrpc: "2.0", method: "turn/completed",
      params: { threadId: "main-thread", turn: { status: "completed" } } });
    const failed = await startup({ name: "native-mcp", status: "failed", error: "connection refused",
      failureReason: "optional server unavailable" });
    const otherServer = await startup({ name: "other-mcp", status: "ready" });
    await mapper.mapNotification({ jsonrpc: "2.0", method: "turn/completed",
      params: { threadId: "native-child", turn: { id: "child-turn", status: "completed" } } });
    const cancelled = await startup({ name: "native-mcp", status: "cancelled" });
    const legacyError = await startup({ name: "native-mcp", status: "error", error: "legacy failure" });
    const events = [...starting, ...ready, ...failed, ...otherServer, ...cancelled, ...legacyError];
    const base = { type: "mcpServerStartupStatus", threadId: "test-thread", providerId: "codex",
      serverThreadId: "native-child", name: "native-mcp" };
    expect(events.map(({ event }) => event)).toEqual([
      { ...base, status: "starting" }, { ...base, status: "ready" },
      { ...base, status: "failed", error: "connection refused", failureReason: "optional server unavailable" },
      { ...base, name: "other-mcp", status: "ready" }, { ...base, status: "cancelled" },
      { ...base, status: "failed", error: "legacy failure" },
    ]);
    for (const event of events) {
      expect(AgentEventSchema().parse(event.event)).toEqual(event.event);
      expect(event.extension?.child).toMatchObject({ nativeThreadId: "native-child", nativeTurnId: "child-turn",
        parentCollaborationItemId: "spawn-child", nativeEventId: expect.any(String) });
      expect(event.extension?.child?.nativeItemId).toBeUndefined();
    }
    expect(new Set(events.map((event) => event.extension?.child?.nativeEventId)).size).toBe(6);
    expect(await startup({ name: "native-mcp", status: "ready" })).toEqual([]);
    const unknown = await mapper.mapNotification({ jsonrpc: "2.0", method: "future/child-update",
      params: { threadId: "native-child" } });
    expect(unknown).toEqual([]);
  });

  it("emits Agent toolUse for item/started collabAgentToolCall", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "t",
        turnId: "u",
        item: {
          type: "collabAgentToolCall",
          id: "collab-1",
          tool: "spawnAgent",
          prompt: "Review security",
        },
      },
    });
    expect(events).toHaveLength(1);
    expect(events[0]!.event).toMatchObject({
      type: "toolUse",
      kind: "subagent",
      subject: { description: "Review security" },
      toolCallId: "collab-1",
      toolName: "Agent",
      toolInput: { description: "Review security" },
    });
    expect((events[0]!).extension).toMatchObject({
      providerId: "codex",
      kind: "codex-collaboration",
      collaboration: { kind: "spawnAgent", prompt: "Review security" },
    });
  });

  it("carries receiver-thread and native child-turn evidence without name matching", async () => {
    mapper = new CodexEventMapper("test-thread", "parent-native");
    const parent = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "parent-native",
        item: {
          type: "collabAgentToolCall",
          id: "collab-structural",
          tool: "spawnAgent",
          prompt: "same prompt",
          receiverThreadIds: ["child-native-a", "child-native-b"],
        },
      },
    });
    expect(parent[0]!.event).toMatchObject({
      type: "toolUse",
      toolCallId: "collab-structural",
      toolInput: { description: "same prompt" },
    });
    expect((parent[0]!).extension).toMatchObject({
      collaboration: {
        kind: "spawnAgent",
        receiverThreadIds: ["child-native-a", "child-native-b"],
      },
    });

    const childStarted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "child-native-b", turn: { id: "child-turn-9" } },
    });
    expect(childStarted.map((runtimeEvent) => runtimeEvent.event)).toEqual([expect.objectContaining({
      type: "turnStarted",
      threadId: "test-thread",
    })]);
    expect((childStarted[0]!).extension).toMatchObject({
      child: {
        nativeThreadId: "child-native-b",
        nativeTurnId: "child-turn-9",
        parentCollaborationItemId: "collab-structural",
        prompt: "same prompt",
        nativeEventId: expect.any(String),
      },
    });
    const parallelChild = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "child-native-a", turn: { id: "child-turn-10" } },
    });
    expect((parallelChild[0]!).extension).toMatchObject({
      child: {
        nativeThreadId: "child-native-a",
        nativeTurnId: "child-turn-10",
        parentCollaborationItemId: "collab-structural",
      },
    });
    expect((parallelChild[0]!).extension).toMatchObject({
      child: {
        prompt: "same prompt",
        nativeEventId: expect.any(String),
      },
    });
  });

  it("bounds child identity retention across a parent turn reset", async () => {
    mapper = new CodexEventMapper("test-thread", "parent-native");
    for (let index = 0; index < 33; index += 1) {
      await mapper.mapNotification({
        jsonrpc: "2.0",
        method: "item/started",
        params: {
          threadId: "parent-native",
          item: {
            type: "collabAgentToolCall",
            id: `collab-bound-${index}`,
            tool: "spawnAgent",
            receiverThreadIds: [`child-bound-${index}`],
          },
        },
      });
    }

    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "parent-native", turn: { status: "completed" } },
    });

    expect(await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "child-bound-0", turn: { id: "child-turn-0" } },
    })).toEqual([]);
    const retainedChild = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "child-bound-32", turn: { id: "child-turn-32" } },
    });
    expect(retainedChild.map((runtimeEvent) => runtimeEvent.event)).toEqual([expect.objectContaining({
      type: "turnStarted",
    })]);
    expect((retainedChild[0]!).extension).toMatchObject({
      child: expect.objectContaining({
        nativeThreadId: "child-bound-32",
        nativeTurnId: "child-turn-32",
      }),
    });
  });

  it("buffers receiver items before the exact child turn and replays them once", async () => {
    mapper = new CodexEventMapper("test-thread", "parent-native");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "parent-native",
        item: {
          type: "collabAgentToolCall",
          id: "collab-early",
          tool: "spawnAgent",
          receiverThreadIds: ["child-early", "child-bound"],
        },
      },
    });

    expect(await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "child-early",
        item: {
          type: "commandExecution",
          id: "native-item-early",
          command: "git status",
        },
      },
    })).toEqual([]);

    expect(await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "child-early",
        item: {
          type: "commandExecution",
          id: "native-item-early",
          command: "git status",
          aggregatedOutput: "early output",
          exitCode: 0,
        },
      },
    })).toEqual([]);

    for (let index = 0; index < 100; index += 1) {
      expect(await mapper.mapNotification({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId: "child-bound",
          item: {
            type: "commandExecution",
            id: `native-item-bound-${index}`,
            command: "echo bound",
            aggregatedOutput: "bound",
            exitCode: 0,
          },
        },
      })).toEqual([]);
    }

    const replayed = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "child-early", turn: { id: "native-turn-early" } },
    });
    expect(replayed[0]!.event).toMatchObject({
      type: "turnStarted",
    });
    expect((replayed[0]!).extension).toMatchObject({
      child: { nativeTurnId: "native-turn-early" },
    });
    expect(replayed.slice(1).map((runtimeEvent) => runtimeEvent.event)).toEqual([
      expect.objectContaining({
        type: "toolUse",
        toolCallId: "native-item-early",
      }),
      expect.objectContaining({
        type: "toolResult",
        toolCallId: "native-item-early",
      }),
    ]);
    expect((replayed[1]!).extension).toMatchObject({
      child: {
        nativeTurnId: "native-turn-early",
        nativeItemId: "native-item-early",
        itemEventKey: "started",
      },
    });
    expect((replayed[2]!).extension).toMatchObject({
      child: {
        nativeTurnId: "native-turn-early",
        nativeItemId: "native-item-early",
        itemEventKey: "completed",
      },
    });
    const replayIds = replayed.map((event) => (event).extension?.child?.nativeEventId);
    expect(replayIds).toHaveLength(3);
    expect(replayIds.every((id): id is string => Boolean(id))).toBe(true);
    expect(new Set(replayIds).size).toBe(3);

    expect(await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "child-early",
        item: {
          type: "commandExecution",
          id: "native-item-early",
          command: "git status",
          aggregatedOutput: "early output",
          exitCode: 0,
        },
      },
    })).toEqual([]);

    expect(await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "child-early", turn: { id: "native-turn-early" } },
    })).toEqual([]);

    const boundedReplay = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "child-bound", turn: { id: "native-turn-bound" } },
    });
    expect(boundedReplay[0]!.event).toMatchObject({ type: "turnStarted" });
    expect(boundedReplay.length).toBeLessThanOrEqual(129);
    expect(boundedReplay.length).toBeGreaterThan(1);
  });

  it("uses native item identity when equal-prefix child outputs differ", async () => {
    mapper = new CodexEventMapper("test-thread", "parent-native");
    const prefix = "x".repeat(256);
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "parent-native",
        item: {
          type: "collabAgentToolCall",
          id: "collab-prefix",
          tool: "spawnAgent",
          receiverThreadIds: ["child-prefix"],
        },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "child-prefix", turn: { id: "turn-prefix" } },
    });
    const first = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "child-prefix",
        item: {
          type: "commandExecution",
          id: "native-item-prefix-a",
          command: "echo a",
          aggregatedOutput: `${prefix}a`,
          exitCode: 0,
        },
      },
    });
    const second = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "child-prefix",
        item: {
          type: "commandExecution",
          id: "native-item-prefix-b",
          command: "echo b",
          aggregatedOutput: `${prefix}b`,
          exitCode: 0,
        },
      },
    });
    const firstResult = requireToolResult(first);
    const secondResult = requireToolResult(second);
    const firstNativeEventId = expectChildToolResultIdentity(firstResult, "native-item-prefix-a");
    const secondNativeEventId = expectChildToolResultIdentity(secondResult, "native-item-prefix-b");
    expect(typeof firstNativeEventId).toBe("string");
    expect(typeof secondNativeEventId).toBe("string");
    expect(firstNativeEventId).not.toBe(secondNativeEventId);
    expect(await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "child-prefix",
        item: {
          type: "commandExecution",
          id: "native-item-prefix-a",
          command: "echo a",
          aggregatedOutput: `${prefix}a`,
          exitCode: 0,
        },
      },
    })).toEqual([]);
  });

  it("emits running toolUse for item/started commandExecution", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: { item: { type: "commandExecution", id: "x" } },
    });
    expect(events.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "toolUse",
        kind: "shell",
        subject: {},
        threadId: "test-thread",
        toolCallId: "x",
        toolName: "command_execution",
        toolInput: {},
      },
    ]);
  });

  it("timestamps command events from their native item notifications", async () => {
    const started = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: { startedAtMs: 1793361600000, item: { type: "commandExecution", id: "cmd-timed" } },
    });
    const completed = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        completedAtMs: 1793361600400,
        item: { type: "commandExecution", id: "cmd-timed", command: "echo hi", exitCode: 0 },
      },
    });

    expect(started.map(({ event }) => event)).toMatchObject([
      { type: "toolUse", toolCallId: "cmd-timed", occurredAt: "2026-10-30T12:00:00.000Z" },
    ]);
    expect(completed.map(({ event }) => event)).toMatchObject([
      { type: "toolUse", toolCallId: "cmd-timed", occurredAt: "2026-10-30T12:00:00.400Z" },
      { type: "toolResult", toolCallId: "cmd-timed", occurredAt: "2026-10-30T12:00:00.400Z" },
    ]);
  });

  it("emits an approval-granted command start without the native item start time", async () => {
    const threadId = "native-thread";
    const itemId = "cmd-approval";
    mapper = new CodexEventMapper("test-thread", threadId);
    const started = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId,
        startedAtMs: 1793361600000,
        item: { type: "commandExecution", id: itemId, command: "echo hi" },
      },
    });
    const waiting = mapper.commandApprovalRequested(itemId, threadId);
    const approved = await mapper.commandApprovalResolved(itemId, true, threadId);

    expect(started.map(({ event }) => event)).toMatchObject([
      { type: "toolUse", toolCallId: itemId, occurredAt: "2026-10-30T12:00:00.000Z" },
    ]);
    expect(waiting.map(({ event }) => event)).toMatchObject([{ type: "toolUse", toolCallId: itemId, phase: "waiting" }]);
    expect(approved.map(({ event }) => event)).toMatchObject([{ type: "toolUse", toolCallId: itemId, status: "running" }]);
    expect(approved[0]?.event).not.toHaveProperty("phase");
    expect(approved[0]?.event).not.toHaveProperty("occurredAt");
  });

  it("emits live command start, enriched command use, then command result", async () => {
    const started = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: { item: { type: "commandExecution", id: "cmd-live" } },
    });
    const completed = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "commandExecution",
          id: "cmd-live",
          command: "echo hi",
          aggregatedOutput: "hi\n",
          exitCode: 0,
        },
      },
    });

    expect(started.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "toolUse",
        kind: "shell",
        subject: {},
        threadId: "test-thread",
        toolCallId: "cmd-live",
        toolName: "command_execution",
        toolInput: {},
      },
    ]);
    expect(completed.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "toolUse",
        kind: "shell",
        subject: { command: "echo hi" },
        threadId: "test-thread",
        toolCallId: "cmd-live",
        toolName: "command_execution",
        toolInput: { command: "echo hi" },
      },
      {
        type: "toolResult",
        threadId: "test-thread",
        toolCallId: "cmd-live",
        output: "hi\n",
        isError: false,
        exitCode: 0,
      },
    ]);
  });

  it("preserves the recorded failing command's exit code", async () => {
    const line = NodeFS.readFileSync(new URL("./fixtures/codex-protocol-golden.ndjson", import.meta.url), "utf8")
      .split("\n").find((row) => row.includes('"method":"item/completed"') && row.includes('"id":"call_vmPsSALBbbsA6qAyQadKHB1Z"'));
    if (!line) throw new Error("Expected the recorded failing command");
    const row: unknown = JSON.parse(line);
    if (!row || typeof row !== "object" || !("raw" in row)) throw new Error("Expected a raw notification");
    const notification = parseCodexNotification(row.raw);
    if (!notification) throw new Error("Expected a valid Codex notification");

    expect(requireToolResult(await mapper.mapNotification(notification)).event).toMatchObject({
      type: "toolResult", toolCallId: "call_vmPsSALBbbsA6qAyQadKHB1Z", isError: true, exitCode: 124,
    });
  });

  it.each([
    { status: "failed", exitCode: 3, isError: true },
    { status: "failed", exitCode: null, isError: true },
    { status: "completed", exitCode: 0, isError: false },
    { status: "completed", exitCode: 3, isError: true },
    { status: "completed", exitCode: null, isError: false },
  ])("maps command status $status and exit code $exitCode", async ({ status, exitCode, isError }) => {
    const result = requireToolResult(await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { item: {
        type: "commandExecution", id: "cmd-failure", command: "exit 3",
        status, exitCode, aggregatedOutput: "",
      } satisfies CompletedItem },
    }));

    expect(result.event).toEqual({
      type: "toolResult", threadId: "test-thread", toolCallId: "cmd-failure",
      output: "", isError, ...(exitCode === null ? {} : { exitCode }),
    });
  });

  it("bounds streamed command output and writes the full artifact", async () => {
    const { existsSync, readFileSync } = await import("node:fs");
    const fullOutput =
      "A".repeat(200 * 1024)
      + "M".repeat(16 * 1024)
      + "Z".repeat(80 * 1024);

    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/commandExecution/outputDelta",
      params: { itemId: "cmd-big", delta: fullOutput },
    });

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "commandExecution",
          id: "cmd-big",
          command: "large-output",
          exitCode: 0,
        },
      },
    });
    const result = requireToolResult(events);

    expect(result.event).toMatchObject({
      type: "toolResult",
      toolCallId: "cmd-big",
      outputTruncated: true,
      outputTotalBytes: Buffer.byteLength(fullOutput, "utf8"),
    });
    expect(Buffer.byteLength(JSON.stringify(result.event.output), "utf8") - 2).toBe(TOOL_OUTPUT_PREVIEW_BYTES);
    expect(result.event.output.startsWith("A".repeat(1024))).toBe(true);
    expect(result.event.output.endsWith("Z".repeat(1024))).toBe(true);
    expect(existsSync(requireOutputArtifactPath(result))).toBe(true);
    expect(readFileSync(requireOutputArtifactPath(result), "utf8")).toBe(fullOutput);
  });

  it("emits only toolResult at completion when command start already had full details", async () => {
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: { item: { type: "commandExecution", id: "cmd-known", command: "echo hi" } },
    });

    const completed = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "commandExecution",
          id: "cmd-known",
          command: "echo hi",
          aggregatedOutput: "hi\n",
          exitCode: 1,
        },
      },
    });

    expect(completed.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "toolResult",
        threadId: "test-thread",
        toolCallId: "cmd-known",
        output: "hi\n",
        isError: true,
        exitCode: 1,
      },
    ]);
  });

  it("enriches sparse mcpToolCall start from completion details", async () => {
    const started = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: { item: { type: "mcpToolCall", id: "mcp-live" } },
    });
    const completed = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "mcpToolCall",
          id: "mcp-live",
          server: "filesystem",
          tool: "read_file",
          arguments: JSON.stringify({ path: "README.md" }),
          result: "contents",
        },
      },
    });

    expect(started.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "toolUse",
        kind: "mcp",
        subject: {},
        threadId: "test-thread",
        toolCallId: "mcp-live",
        toolName: "mcp:/unknown",
        toolInput: {},
      },
    ]);
    expect(completed[0]!.event).toEqual({
      type: "toolUse",
      kind: "mcp",
      subject: {},
      threadId: "test-thread",
      toolCallId: "mcp-live",
      toolName: "mcp:filesystem/read_file",
      toolInput: { path: "README.md" },
    });
    expect(completed[1]!.event).toEqual({
      type: "toolResult",
      threadId: "test-thread",
      toolCallId: "mcp-live",
      output: "contents",
      isError: false,
    });
  });

  it.each([
    {
      name: "marks an MCP rejection with text content as failed",
      status: "failed", result: { content: [{ type: "text", text: "Rejected" }] }, error: null,
      expectedOutput: "Rejected", expectedError: true,
    },
    {
      name: "extracts text from a successful MCP object result",
      status: "completed", result: { content: [{ type: "text", text: "hello" }] }, error: null,
      expectedOutput: "hello", expectedError: false,
    },
    {
      name: "extracts the message from an MCP transport error",
      status: "failed", result: null, error: { message: "boom" },
      expectedOutput: "boom", expectedError: true,
    },
    {
      name: "joins MCP text blocks while ignoring other content",
      status: "completed", result: { content: [{ type: "text", text: "first" }, { type: "image", data: "image" }, { type: "text", text: "second" }] }, error: null,
      expectedOutput: "first\nsecond", expectedError: false,
    },
    {
      name: "serializes structured MCP content when no text blocks exist",
      status: "completed", result: { content: [], structuredContent: { count: 2 } }, error: null,
      expectedOutput: '{"count":2}', expectedError: false,
    },
    {
      name: "returns empty output when the MCP result is absent",
      status: "completed", result: null, error: null,
      expectedOutput: "", expectedError: false,
    },
    {
      name: "preserves legacy MCP result strings",
      status: "completed", result: "legacy output", error: null,
      expectedOutput: "legacy output", expectedError: false,
    },
    {
      name: "preserves legacy MCP error strings",
      status: "completed", result: null, error: "legacy error",
      expectedOutput: "legacy error", expectedError: true,
    },
  ])("$name", async ({ status, result, error, expectedOutput, expectedError }) => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: { type: "mcpToolCall", id: "mcp-result", server: "mcode", tool: "delegate_task", status, result, error },
      },
    });

    expect(requireToolResult(events).event).toEqual({
      type: "toolResult",
      threadId: "test-thread",
      toolCallId: "mcp-result",
      output: expectedOutput,
      isError: expectedError,
    });
  });

  it("keeps completed-only commandExecution fallback when no item/started arrived", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "commandExecution",
          id: "cmd-fallback",
          command: "pwd",
          aggregatedOutput: "/repo\n",
          exitCode: 0,
        },
      },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "toolUse",
        kind: "shell",
        subject: { command: "pwd" },
        threadId: "test-thread",
        toolCallId: "cmd-fallback",
        toolName: "command_execution",
        toolInput: { command: "pwd" },
      },
      {
        type: "toolResult",
        threadId: "test-thread",
        toolCallId: "cmd-fallback",
        output: "/repo\n",
        isError: false,
        exitCode: 0,
      },
    ]);
  });

  it("streams text after completed-only commandExecution as narration until turn completion", async () => {
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "commandExecution",
          id: "cmd-fallback",
          command: "pwd",
          aggregatedOutput: "/repo\n",
          exitCode: 0,
        },
      },
    });

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { delta: "Done" },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([
      {
        type: "textDelta",
        threadId: "test-thread",
        delta: "Done",
        isFinalResponse: false,
      },
    ]);
  });

  // ---------------------------------------------------------------------------
  // item/agentMessage/delta – streaming text tokens
  // ---------------------------------------------------------------------------

  it("emits non-final textDelta for pre-tool item/agentMessage/delta", async () => {
    // Codex assistant text is classified later by assistantMessageBoundary.
    const e1 = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "t", turnId: "u", itemId: "i", delta: "Hello" },
    });
    const e2 = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "t", turnId: "u", itemId: "i", delta: "!" },
    });

    expect(e1.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([{ type: "textDelta", threadId: "test-thread", delta: "Hello", isFinalResponse: false }]);
    expect(e2.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([{ type: "textDelta", threadId: "test-thread", delta: "!", isFinalResponse: false }]);
  });

  it("emits non-final textDelta for item/agentMessage/delta after tool completes", async () => {
    // Even post-tool text can be followed by another tool, so only lookahead promotes it.
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: { item: { type: "commandExecution", id: "cmd1" } },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { item: { type: "commandExecution", id: "cmd1", command: "echo hi", output: "hi", exitCode: 0 } },
    });
    const evt = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { delta: "Done" },
    });
    expect(evt.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([{ type: "textDelta", threadId: "test-thread", delta: "Done", isFinalResponse: false }]);
  });

  it("keeps pre-tool agentMessage delta as thought even while tools run", async () => {
    // Some Codex turns interleave: preamble -> tool start -> more text -> tool complete -> final.
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: { item: { type: "commandExecution", id: "cmd1" } },
    });
    const mid = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { delta: "thinking..." },
    });
    expect(mid.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([{ type: "textDelta", threadId: "test-thread", delta: "thinking...", isFinalResponse: false }]);
  });

  it("emits Message with full accumulated text on turn/completed after deltas", async () => {
    await mapper.mapNotification({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "Hello" } as never });
    await mapper.mapNotification({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: " world" } as never });

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { turn: { status: "completed" } },
    });

    const msg = events.find((e) => e.event.type === "message");
    expect(events[0]!.event).toMatchObject({ type: "assistantMessageBoundary", isFinalResponse: true });
    expect(msg?.event).toMatchObject({ type: "message", content: "Hello world" });
  });

  it("keeps streamed text when item deltas omit ids but completion includes one", async () => {
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { delta: "Legacy streamed answer" },
    });
    expect((await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { item: { type: "agentMessage", id: "msg-with-id" } },
    })).map(({ event }) => event)).toMatchObject([{ type: "assistantMessageBoundary", isFinalResponse: false }]);

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { turn: { status: "completed" } },
    });

    expect(events[0]!.event).toMatchObject({ type: "assistantMessageBoundary", isFinalResponse: true });
    expect(events.find((event) => event.event.type === "message")?.event).toMatchObject({
      type: "message",
      content: "Legacy streamed answer",
    });
  });

  it("classifies inter-tool assistant messages as narration and promotes only the last assistant item", async () => {
    expect((await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { itemId: "msg-1", delta: "First narration." },
    })).map((runtimeEvent) => runtimeEvent.event)).toMatchObject([
      { type: "textDelta", threadId: "test-thread", delta: "First narration.", isFinalResponse: false },
    ]);
    expect((await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { item: { type: "agentMessage", id: "msg-1" } },
    })).map(({ event }) => event)).toMatchObject([{ type: "assistantMessageBoundary", isFinalResponse: false }]);

    const firstTool = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: { item: { type: "commandExecution", id: "cmd-1" } },
    });
    expect(firstTool).toHaveLength(1);
    expect(firstTool[0]!.event).toMatchObject({ type: "toolUse", toolCallId: "cmd-1" });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { item: { type: "commandExecution", id: "cmd-1", command: "pwd", output: "/repo", exitCode: 0 } },
    });

    expect((await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { itemId: "msg-2", delta: "Middle narration." },
    })).map((runtimeEvent) => runtimeEvent.event)).toMatchObject([
      { type: "textDelta", threadId: "test-thread", delta: "Middle narration.", isFinalResponse: false },
    ]);
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { item: { type: "agentMessage", id: "msg-2" } },
    });

    const secondTool = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: { item: { type: "commandExecution", id: "cmd-2" } },
    });
    expect(secondTool).toHaveLength(1);
    expect(secondTool[0]!.event).toMatchObject({ type: "toolUse", toolCallId: "cmd-2" });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { item: { type: "commandExecution", id: "cmd-2", command: "ls", output: "ok", exitCode: 0 } },
    });

    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { itemId: "msg-final", delta: "Final answer only." },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { item: { type: "agentMessage", id: "msg-final" } },
    });

    const completed = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { turn: { status: "completed" } },
    });
    expect(completed[0]!.event).toMatchObject({
      type: "assistantMessageBoundary",
      threadId: "test-thread",
      isFinalResponse: true,
    });
    expect(completed.find((event) => event.event.type === "message")?.event).toMatchObject({
      type: "message",
      threadId: "test-thread",
      content: "Final answer only.",
      tokens: null,
    });
  });

  it("promotes a tool-free assistant item to final response on turn completion", async () => {
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { itemId: "msg-only", delta: "Tool-free final." },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { item: { type: "agentMessage", id: "msg-only" } },
    });

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { turn: { status: "completed" } },
    });

    expect(events[0]!.event).toMatchObject({ type: "assistantMessageBoundary", isFinalResponse: true });
    expect(events.find((event) => event.event.type === "message")?.event).toMatchObject({
      type: "message",
      content: "Tool-free final.",
    });
  });

  it("flushes held assistant text as non-final on failed turn", async () => {
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { itemId: "msg-fail", delta: "Partial narration." },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { item: { type: "agentMessage", id: "msg-fail" } },
    });

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { turn: { status: "failed", error: { message: "boom" } } },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([
      { type: "error", threadId: "test-thread", error: "boom" },
    ]);
  });

  it("returns empty array for item/agentMessage/delta with empty delta", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { delta: "" },
    });
    expect(events.map((runtimeEvent) => runtimeEvent.event)).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // item/completed – message items (assistant text)
  // ---------------------------------------------------------------------------

  it("emits textDelta for item/completed message with output_text content", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Hello" }],
        },
      },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([
      { type: "textDelta", threadId: "test-thread", delta: "Hello", isFinalResponse: false },
      { type: "assistantMessageBoundary", threadId: "test-thread", content: "Hello", isFinalResponse: false },
    ]);
  });

  it("emits textDelta for item/completed message with plain 'text' content type (codex format)", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "Hello from codex" }],
        },
      },
    });
    expect(events.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([
      { type: "textDelta", threadId: "test-thread", delta: "Hello from codex", isFinalResponse: false },
      { type: "assistantMessageBoundary", threadId: "test-thread", content: "Hello from codex", isFinalResponse: false },
    ]);
  });

  it("keeps separate ID-less completed messages distinct", async () => {
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: { type: "message", content: [{ type: "output_text", text: "Hello" }] },
      },
    });

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: { type: "message", content: [{ type: "output_text", text: "Hello world" }] },
      },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([
      { type: "textDelta", threadId: "test-thread", delta: "Hello world", isFinalResponse: false },
      { type: "assistantMessageBoundary", threadId: "test-thread", content: "Hello world", isFinalResponse: false },
    ]);
  });

  it("returns empty array for item/completed message with no new text (same content)", async () => {
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: { type: "message", id: "same-item", content: [{ type: "output_text", text: "Hello" }] },
      },
    });

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: { type: "message", id: "same-item", content: [{ type: "output_text", text: "Hello" }] },
      },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([]);
  });

  it("closes text for item/completed message with no content parts", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: { type: "message", content: [] },
      },
    });
    expect(events.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([{ type: "assistantMessageBoundary", content: "", isFinalResponse: false }]);
  });

  it("returns empty array for item/completed with no item", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {},
    });
    expect(events).toEqual([]);
  });

  it("drains a malformed item completion before turn completion can promote pending text", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    const delta = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "main-thread", itemId: "late-text", delta: "Late text" },
    });
    const malformed = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: "main-thread" },
    });
    const terminal = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "main-thread", turn: { status: "completed" } },
    });

    expect(delta.map((runtimeEvent) => runtimeEvent.event.type)).toEqual(["textDelta"]);
    expect(malformed.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([
      { type: "assistantMessageBoundary", threadId: "test-thread", isFinalResponse: false },
    ]);
    expect(terminal.map((runtimeEvent) => runtimeEvent.event.type)).toEqual(["turnComplete"]);
    expect(terminal.some((runtimeEvent) => runtimeEvent.event.type === "message")).toBe(false);
  });

  it("returns empty array for item/completed userMessage (echo of user input)", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "userMessage",
          id: "msg-1",
          content: [{ type: "text", text: "hello" }],
        },
      },
    });
    expect(events.map((runtimeEvent) => runtimeEvent.event)).toEqual([]);
  });

  it("returns empty array for item/completed with unrecognized item type", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { item: { type: "unknown_item_type" } },
    });
    expect(events).toEqual([]);
  });

  it.each(["__proto__", "constructor", "toString"])("treats prototype item type %s as unknown", async (type) => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { item: { type } },
    } as never);

    expect(events).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // item/completed – function_call items (tool use)
  // ---------------------------------------------------------------------------

  it("emits toolUse + toolResult for function_call item", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "function_call",
          id: "call-1",
          name: "bash",
          arguments: JSON.stringify({ command: "ls" }),
          output: "file.txt",
        },
      },
    });

    expect(events).toHaveLength(2);
    expect(events[0]!.event).toEqual({
      type: "toolUse",
      kind: "other",
      subject: {},
      threadId: "test-thread",
      toolCallId: "call-1",
      toolName: "bash",
      toolInput: { command: "ls" },
    });
    expect(events[1]!.event).toEqual({
      type: "toolResult",
      threadId: "test-thread",
      toolCallId: "call-1",
      output: "file.txt",
      isError: false,
    });
  });

  it("emits update_plan toolUse with parsed plan arguments", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "function_call",
          id: "call-update-plan",
          name: "update_plan",
          arguments: JSON.stringify({
            plan: [
              { status: "pending", step: "Test todo item one with CODE-A1 and CODE-B1" },
              { status: "in_progress", step: "Test todo item two with CODE-A2 and CODE-B2" },
              { status: "completed", step: "Test todo item three with CODE-A3 and CODE-B3" },
            ],
          }),
          output: "",
        },
      },
    });

    expect(events).toHaveLength(2);
    expect(events[0]!.event).toEqual({
      type: "toolUse",
      kind: "task-list",
      subject: {},
      threadId: "test-thread",
      toolCallId: "call-update-plan",
      toolName: "update_plan",
      toolInput: {
        plan: [
          { status: "pending", step: "Test todo item one with CODE-A1 and CODE-B1" },
          { status: "in_progress", step: "Test todo item two with CODE-A2 and CODE-B2" },
          { status: "completed", step: "Test todo item three with CODE-A3 and CODE-B3" },
        ],
      },
    });
  });

  it("emits update_plan toolUse from turn plan updates", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/plan/updated",
      params: {
        threadId: "codex-thread",
        turnId: "turn-live",
        explanation: "Tracking scope work",
        plan: [
          { status: "pending", step: "Test todo item one with CODE-A1 and CODE-B1" },
          { status: "inProgress", step: "Test todo item two with CODE-A2 and CODE-B2" },
          { status: "completed", step: "Test todo item three with CODE-A3 and CODE-B3" },
        ],
      },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "toolUse",
        kind: "task-list",
        subject: {},
        threadId: "test-thread",
        toolCallId: "codex-plan-turn-live-1",
        toolName: "update_plan",
        toolInput: {
          explanation: "Tracking scope work",
          plan: [
            { status: "pending", step: "Test todo item one with CODE-A1 and CODE-B1" },
            { status: "inProgress", step: "Test todo item two with CODE-A2 and CODE-B2" },
            { status: "completed", step: "Test todo item three with CODE-A3 and CODE-B3" },
          ],
        },
      },
      {
        type: "toolResult",
        threadId: "test-thread",
        toolCallId: "codex-plan-turn-live-1",
        output: "Plan updated",
        isError: false,
      },
    ]);
  });

  it("handles function_call with invalid JSON arguments gracefully", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "function_call",
          id: "call-2",
          name: "bash",
          arguments: "not valid json",
          output: "",
        },
      },
    });

    expect(events).toHaveLength(2);
    expect(events[0]!.event).toMatchObject({
      type: "toolUse",
      toolInput: { arguments: "not valid json" },
    });
  });

  it("handles function_call with no output", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "function_call",
          id: "call-3",
          name: "bash",
          arguments: "{}",
        },
      },
    });

    expect(events[1]!.event).toMatchObject({ type: "toolResult", output: "" });
  });

  it("keeps spawnAgent row running when spawn item completes", async () => {
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: "collab-1",
          tool: "spawnAgent",
          prompt: "Do work",
        },
      },
    });

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: "collab-1",
          toolKind: "spawn_agent",
          prompt: "Do work",
          result: "Done",
        },
      },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toEqual([]);
  });

  it("maps native sub-agent activity and attributes child file changes", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    const started = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-thread",
        item: {
          type: "subAgentActivity",
          id: "call-explorer",
          agentThreadId: "child-thread",
          agentPath: "/root/explorer",
          kind: "started",
        },
      },
    });
    const childStarted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "child-thread",
        item: {
          type: "fileChange",
          id: "child-edit",
          changes: [{ path: "src/example.ts", kind: "update" }],
        },
      },
    });
    const childCompleted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "child-thread",
        item: {
          type: "fileChange",
          id: "child-edit",
          changes: [{ path: "src/example.ts", kind: "update" }],
        },
      },
    });

    expect(started.map((runtimeEvent) => runtimeEvent.event)).toEqual([{
      type: "toolUse",
      kind: "subagent",
      subject: { description: "explorer" },
      threadId: "test-thread",
      toolCallId: "call-explorer",
      toolName: "Agent",
      toolInput: { description: "explorer" },
    }]);
    expect((started[0]!).extension).toMatchObject({
      collaboration: {
        kind: "spawnAgent",
        agentName: "explorer",
        agentPath: "/root/explorer",
        receiverThreadIds: ["child-thread"],
      },
    });
    expect(childStarted.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      expect.objectContaining({
        type: "toolUse",
        toolCallId: "child-edit",
        parentToolCallId: "call-explorer",
      }),
    ]);
    expect(childCompleted.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      expect.objectContaining({
        type: "toolResult",
        toolCallId: "child-edit",
      }),
    ]);
  });

  it("uses native child thread settings for sub-agent model and reasoning metadata", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");

    const settings = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "thread/settings/updated",
      params: {
        threadId: "child-metadata",
        threadSettings: { model: "gpt-5.5", effort: "high" },
      },
    });

    const started = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-thread",
        item: {
          type: "subAgentActivity",
          id: "call-metadata",
          agentThreadId: "child-metadata",
          agentPath: "/root/explorer",
          kind: "started",
        },
      },
    });

    expect(settings.map((runtimeEvent) => runtimeEvent.event)).toEqual([]);
    expect(started.map((runtimeEvent) => runtimeEvent.event)).toEqual([{
      type: "toolUse",
      kind: "subagent",
      subject: { description: "explorer" },
      threadId: "test-thread",
      toolCallId: "call-metadata",
      toolName: "Agent",
      toolInput: { description: "explorer" },
    }]);
    expect((started[0]!).extension).toMatchObject({
      collaboration: {
        kind: "spawnAgent",
        agentName: "explorer",
        agentPath: "/root/explorer",
        model: "gpt-5.5",
        reasoningEffort: "high",
        receiverThreadIds: ["child-metadata"],
      },
    });
  });

  it("normalizes receiver thread IDs before applying single-child metadata", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    mapper.applyChildThreadMetadata("child-metadata", {
      identity: "metadata_worker",
      model: "gpt-5.5",
      reasoningEffort: "high",
    });

    const started = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-thread",
        item: {
          type: "collabAgentToolCall",
          id: "spawn-normalized-child",
          tool: "spawnAgent",
          prompt: "Inspect normalized receiver metadata.",
          receiverThreadIds: ["  child-metadata  ", "   "],
        },
      },
    });

    expect((started[0]!).extension).toMatchObject({
      collaboration: {
        kind: "spawnAgent",
        receiverThreadIds: ["child-metadata"],
        agentName: "metadata_worker",
        model: "gpt-5.5",
        reasoningEffort: "high",
      },
    });
  });

  it("merges split child settings and captures the v2 parent message", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-thread",
        item: {
          type: "subAgentActivity",
          id: "call-v2-metadata",
          agentThreadId: "child-v2-metadata",
          agentPath: "/root/explorer",
          kind: "started",
        },
      },
    });

    const modelUpdate = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "thread/settings/updated",
      params: { threadId: "child-v2-metadata", threadSettings: { model: "gpt-5.6-sol" } },
    });
    const effortAndMessageUpdate = mapper.applyChildThreadMetadata("child-v2-metadata", {
      reasoningEffort: "high",
      parentMessage: "Inspect the provider boundary and report the result.event.",
    });

    expect(modelUpdate.map((runtimeEvent) => runtimeEvent.event)).toContainEqual(expect.objectContaining({
      type: "toolUse",
      toolCallId: "call-v2-metadata",
    }));
    expect((modelUpdate[0]!).extension).toMatchObject({
      collaboration: { model: "gpt-5.6-sol" },
    });
    expect(effortAndMessageUpdate.map((runtimeEvent) => runtimeEvent.event)).toEqual([expect.objectContaining({
      type: "toolUse",
      toolCallId: "call-v2-metadata",
      toolInput: { description: "Inspect the provider boundary and report the result.event." },
    })]);
    expect((effortAndMessageUpdate[0]!).extension).toMatchObject({
      collaboration: {
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
        prompt: "Inspect the provider boundary and report the result.event.",
      },
    });
  });

  it("updates an unnamed spawn with the identity from native child metadata", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "main-thread",
        item: {
          type: "collabAgentToolCall",
          id: "spawn-without-name",
          tool: "spawnAgent",
          receiverThreadIds: ["child-with-title"],
        },
      },
    });

    const updates = mapper.applyChildThreadMetadata("child-with-title", {
      identity: "read_docs_worker",
    });

    expect(updates.map((runtimeEvent) => runtimeEvent.event)).toContainEqual(expect.objectContaining({
      type: "toolUse",
      toolCallId: "spawn-without-name",
    }));
    expect((updates[0]!).extension).toMatchObject({
      collaboration: { agentName: "read_docs_worker" },
    });
  });

  it("updates a completed native sub-agent when child settings arrive late", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-thread",
        item: {
          type: "subAgentActivity",
          id: "call-late-settings",
          agentThreadId: "child-late-settings",
          agentPath: "/root/explorer",
          kind: "started",
        },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "child-late-settings", delta: "Child output is authoritative." },
    });

    const childCompleted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "child-late-settings", turn: { status: "completed" } },
    });
    const settings = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "thread/settings/updated",
      params: {
        threadId: "child-late-settings",
        threadSettings: { model: "gpt-5.5", effort: "high" },
      },
    });

    expect(childCompleted.map((runtimeEvent) => runtimeEvent.event)).toEqual([{
      type: "toolResult",
      threadId: "test-thread",
      toolCallId: "call-late-settings",
      output: "Child output is authoritative.",
      isError: false,
      toolInput: { description: "explorer" },
    }]);
    expect((childCompleted[0]!).extension).toMatchObject({
      collaboration: {
        kind: "spawnAgent",
        agentName: "explorer",
        agentPath: "/root/explorer",
        receiverThreadIds: ["child-late-settings"],
      },
    });
    expect(settings.map((runtimeEvent) => runtimeEvent.event)).toEqual([{
      type: "toolResult",
      threadId: "test-thread",
      toolCallId: "call-late-settings",
      output: "Child output is authoritative.",
      isError: false,
      toolInput: { description: "explorer" },
    }]);
    expect((settings[0]!).extension).toMatchObject({
      collaboration: {
        kind: "spawnAgent",
        agentName: "explorer",
        agentPath: "/root/explorer",
        model: "gpt-5.5",
        reasoningEffort: "high",
        receiverThreadIds: ["child-late-settings"],
      },
    });
  });

  it("ignores goal notifications on child threads instead of emitting an unrecognized-update notice", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-thread",
        item: {
          type: "subAgentActivity",
          id: "call-goal-child",
          agentThreadId: "child-goal",
          agentPath: "/root/explorer",
          kind: "started",
        },
      },
    });

    for (const method of ["thread/goal/updated", "thread/goal/cleared"]) {
      const events = await mapper.mapNotification({
        jsonrpc: "2.0",
        method,
        params: {
          threadId: "child-goal",
          turnId: "child-turn",
          ...(method === "thread/goal/updated" ? { goal: {
            threadId: "child-goal", objective: "goal", status: "active",
            tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 2,
          } } : {}),
        },
      });
      expect(events).toEqual([]);
    }
  });

  it("emits a distinct parented lifecycle record for every native sub-agent interaction", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    const activity = {
      type: "subAgentActivity",
      id: "call-explorer",
      agentThreadId: "child-thread",
      agentPath: "/root/explorer",
      kind: "started",
    };

    const first = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: "main-thread", item: activity },
    });
    const duplicate = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId: "main-thread", item: activity },
    });
    const firstInteraction = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-thread",
        item: { ...activity, kind: "interacted" },
      },
    });
    const secondInteraction = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-thread",
        item: { ...activity, kind: "interacted" },
      },
    });
    const interactionCompletion = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "main-thread",
        item: { ...activity, kind: "interacted" },
      },
    });
    const completed = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: "main-thread", item: activity },
    });

    expect(first).toHaveLength(1);
    expect(duplicate.map((runtimeEvent) => runtimeEvent.event)).toEqual([]);
    expect(firstInteraction.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      expect.objectContaining({
        type: "toolUse",
        toolName: "__McodeSubagentLifecycle",
        parentToolCallId: "call-explorer",
        toolInput: expect.objectContaining({
          lifecycle: "updated",
        }),
      }),
      expect.objectContaining({
        type: "toolResult",
        isError: false,
      }),
    ]);
    expect((first[0]!).extension).toMatchObject({
      collaboration: { agentName: "explorer" },
    });
    expect(firstInteraction[0]).not.toHaveProperty("toolInput.sourceAgentName");
    expect(firstInteraction[0]).not.toHaveProperty("toolInput.sourceAgentToolCallId");
    expect(secondInteraction).toHaveLength(2);
    expect(secondInteraction[0]!.event).toMatchObject({
      type: "toolUse",
      kind: "subagent",
      subject: {},
      toolName: "__McodeSubagentLifecycle",
      parentToolCallId: "call-explorer",
    });
    expect(secondInteraction[0]).not.toMatchObject({
      toolCallId: (firstInteraction[0] as { toolCallId?: string } | undefined)?.toolCallId,
    });
    expect(interactionCompletion.map((runtimeEvent) => runtimeEvent.event)).toEqual([]);
    expect(completed.map((runtimeEvent) => runtimeEvent.event)).toEqual([]);
  });

  it("uses the notification thread as the authoritative source for nested activity", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    const explorerStarted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-thread",
        item: {
          type: "subAgentActivity",
          id: "call-explorer",
          agentThreadId: "explorer-thread",
          agentPath: "/root/explorer",
          kind: "started",
        },
      },
    });

    const nestedStarted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "explorer-thread",
        item: {
          type: "subAgentActivity",
          id: "call-implementer",
          agentThreadId: "implementer-thread",
          agentPath: "/root/implementer",
          kind: "started",
        },
      },
    });
    const interaction = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "explorer-thread",
        item: {
          type: "subAgentActivity",
          id: "call-implementer",
          agentThreadId: "implementer-thread",
          agentPath: "/root/implementer",
          kind: "interacted",
        },
      },
    });

    expect(nestedStarted.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      expect.objectContaining({
        type: "toolUse",
        toolCallId: "call-implementer",
        parentToolCallId: "call-explorer",
      }),
    ]);
    expect(interaction[0]!.event).toEqual(expect.objectContaining({
      type: "toolUse",
      toolName: "__McodeSubagentLifecycle",
      parentToolCallId: "call-implementer",
      toolInput: expect.objectContaining({
        lifecycle: "updated",
        sourceAgentName: "explorer",
        sourceAgentToolCallId: "call-explorer",
      }),
    }));
    expect((explorerStarted[0]!).extension).toMatchObject({
      collaboration: { agentName: "explorer" },
    });
    expect((interaction[0]!).extension).toMatchObject({
      child: expect.objectContaining({ nativeThreadId: "explorer-thread" }),
    });
  });

  it("maps completed-only native sub-agent activity before child file changes", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    const activity = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "main-thread",
        item: {
          type: "subAgentActivity",
          id: "call-explorer",
          agentThreadId: "child-thread",
          agentPath: "/root/explorer",
          kind: "started",
        },
      },
    });
    const childStarted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "child-thread",
        item: {
          type: "fileChange",
          id: "child-edit",
          changes: [{ path: "src/example.ts", kind: "update" }],
        },
      },
    });
    const childCompleted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "child-thread",
        item: {
          type: "fileChange",
          id: "child-edit",
          changes: [{ path: "src/example.ts", kind: "update" }],
        },
      },
    });

    expect(activity.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      expect.objectContaining({
        type: "toolUse",
        toolCallId: "call-explorer",
        toolName: "Agent",
      }),
    ]);
    expect(childStarted.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      expect.objectContaining({
        type: "toolUse",
        toolCallId: "child-edit",
        parentToolCallId: "call-explorer",
      }),
    ]);
    expect(childCompleted.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      expect.objectContaining({
        type: "toolResult",
        toolCallId: "child-edit",
      }),
    ]);
  });

  it("does not duplicate a legacy collab row when same-ID native activity follows", async () => {
    const collab = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: "shared-agent",
          tool: "spawnAgent",
        },
      },
    });
    const activity = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "subAgentActivity",
          id: "shared-agent",
          agentThreadId: "child-thread",
          agentPath: "/root/explorer",
          kind: "started",
        },
      },
    });

    expect(collab.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      expect.objectContaining({ type: "toolUse", toolCallId: "shared-agent", toolName: "Agent" }),
    ]);
    expect(activity.map((runtimeEvent) => runtimeEvent.event)).toEqual([]);
  });

  it("does not duplicate native activity when same-ID collab completion follows", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    const activity = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "main-thread",
        item: {
          type: "subAgentActivity",
          id: "shared-agent",
          agentThreadId: "child-thread",
          agentPath: "/root/explorer",
          kind: "started",
        },
      },
    });
    const collab = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "main-thread",
        item: {
          type: "collabAgentToolCall",
          id: "shared-agent",
          tool: "spawnAgent",
          receiverThreadIds: ["child-thread"],
        },
      },
    });

    expect(activity.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      expect.objectContaining({ type: "toolUse", toolCallId: "shared-agent", toolName: "Agent" }),
    ]);
    expect(collab.map((runtimeEvent) => runtimeEvent.event)).toEqual([]);
  });

  it("keeps native activity deduplicated after same-ID collab completion", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    const activity = {
      type: "subAgentActivity",
      id: "shared-agent",
      agentThreadId: "child-thread",
      agentPath: "/root/explorer",
      kind: "started",
    };
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: "main-thread", item: activity },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "main-thread",
        item: {
          type: "collabAgentToolCall",
          id: "shared-agent",
          tool: "spawnAgent",
          receiverThreadIds: ["child-thread"],
        },
      },
    });

    const duplicate = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: "main-thread", item: activity },
    });

    expect(duplicate.map((runtimeEvent) => runtimeEvent.event)).toEqual([]);
  });

  it("suppresses wait rows and completes spawnAgent from wait child state", async () => {
    const started = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: "spawn-1",
          tool: "spawnAgent",
          prompt: "Do work",
        },
      },
    });
    const spawnCompleted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: "spawn-1",
          tool: "spawnAgent",
          receiverThreadIds: ["child-1"],
          result: "dispatch complete",
        },
      },
    });
    const waitStarted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: "wait-1",
          tool: "wait",
          receiverThreadIds: ["child-1"],
        },
      },
    });
    const waitCompleted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: "wait-1",
          tool: "wait",
          receiverThreadIds: ["child-1"],
          agentsStates: {
            "child-1": { status: "completed", message: "child final" },
          },
        },
      },
    });

    expect(started).toHaveLength(1);
    expect(spawnCompleted.map((runtimeEvent) => runtimeEvent.event)).toEqual([]);
    expect(waitStarted.map((runtimeEvent) => runtimeEvent.event)).toEqual([]);
    expect(waitCompleted.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "toolResult",
        threadId: "test-thread",
        toolCallId: "spawn-1",
        output: "child final",
        isError: false,
        toolInput: { description: "Do work" },
      },
    ]);
    expect((waitCompleted[0]!).extension).toMatchObject({
      collaboration: {
        kind: "spawnAgent",
        prompt: "Do work",
        receiverThreadIds: ["child-1"],
      },
    });
  });

  it("deduplicates a replayed completed child message after streamed text", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-thread",
        item: {
          type: "collabAgentToolCall",
          id: "spawn-replay",
          tool: "spawnAgent",
          receiverThreadIds: ["child-replay"],
        },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "child-replay", turn: { id: "child-turn-replay" } },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "child-replay", itemId: "message-replay", delta: "A" },
    });
    const completed = {
      jsonrpc: "2.0" as const,
      method: "item/completed",
      params: {
        threadId: "child-replay",
        item: { type: "agentMessage", id: "message-replay", content: [{ type: "output_text", text: "A" }] },
      },
    };

    const first = await mapper.mapNotification(completed);
    const immediateReplay = await mapper.mapNotification(completed);
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "child-replay", turn: { id: "child-turn-replay", status: "completed" } },
    });
    const replay = await mapper.mapNotification(completed);

    expect(first.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      { type: "message", threadId: "test-thread", content: "A", tokens: null },
    ]);
    expect(immediateReplay).toEqual([]);
    expect(replay).toEqual([]);
  });
  it("keeps follow-up prompts and assistant output isolated across reused child turns", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-thread",
        item: {
          type: "collabAgentToolCall",
          id: "spawn-worker",
          tool: "spawnAgent",
          prompt: "Read the repository purpose.",
          receiverThreadIds: ["child-worker"],
        },
      },
    });
    const firstStarted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "child-worker", turn: { id: "child-turn-1" } },
    });
    const firstDelta = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "child-worker", itemId: "message-1", delta: "First answer." },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "child-worker", turn: { id: "child-turn-1", status: "completed" } },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-thread",
        item: {
          type: "collabAgentToolCall",
          id: "follow-up-worker",
          tool: "sendInput",
          prompt: "Read the README heading.",
          receiverThreadIds: ["child-worker"],
        },
      },
    });
    const secondStarted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "child-worker", turn: { id: "child-turn-2" } },
    });
    const secondDelta = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "child-worker", itemId: "message-2", delta: "Second answer." },
    });
    const secondCompleted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "child-worker", turn: { id: "child-turn-2", status: "completed" } },
    });

    expect(firstStarted.map((runtimeEvent) => runtimeEvent.event)).toEqual([expect.objectContaining({
      type: "turnStarted",
    })]);
    expect((firstStarted[0]!).extension).toMatchObject({
      child: expect.objectContaining({ prompt: "Read the repository purpose." }),
    });
    expect(secondStarted.map((runtimeEvent) => runtimeEvent.event)).toEqual([expect.objectContaining({
      type: "turnStarted",
    })]);
    expect((secondStarted[0]!).extension).toMatchObject({
      child: expect.objectContaining({ prompt: "Read the README heading." }),
    });
    expect(firstDelta.map((runtimeEvent) => runtimeEvent.event)).toContainEqual(expect.objectContaining({
      type: "textDelta",
      delta: "First answer.",
    }));
    expect(secondDelta.map((runtimeEvent) => runtimeEvent.event)).toContainEqual(expect.objectContaining({
      type: "textDelta",
      delta: "Second answer.",
    }));
    expect(secondCompleted.map((runtimeEvent) => runtimeEvent.event)).not.toContainEqual(expect.objectContaining({
      type: "message",
    }));
  });

  it("passes Codex sub-agent task name, prompt, model, kind, and effort metadata through the result", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    const started = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-thread",
        item: {
          type: "collabAgentToolCall",
          id: "spawn-meta",
          tool: "spawnAgent",
          prompt: "task_name: metadata_worker\n\nInspect mapper metadata.",
          model: "",
          reasoningEffort: "medium",
        },
      },
    });
    const spawnCompleted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "main-thread",
        item: {
          type: "collabAgentToolCall",
          id: "spawn-meta",
          tool: "spawnAgent",
          prompt: "task_name: metadata_worker\n\nInspect mapper metadata.",
          model: "gpt-5.5",
          reasoningEffort: "high",
          receiverThreadIds: ["child-meta"],
        },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "child-meta", delta: "Metadata verified." },
    });

    const childCompleted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "child-meta", turn: { status: "completed" } },
    });

    expect(started.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "toolUse",
        kind: "subagent",
        subject: { description: "Inspect mapper metadata." },
        threadId: "test-thread",
        toolCallId: "spawn-meta",
        toolName: "Agent",
        toolInput: { description: "Inspect mapper metadata." },
      },
    ]);
    expect((started[0]!).extension).toMatchObject({
      collaboration: {
        kind: "spawnAgent",
        agentName: "metadata_worker",
        prompt: "task_name: metadata_worker\n\nInspect mapper metadata.",
        reasoningEffort: "medium",
      },
    });
    expect(spawnCompleted.map((runtimeEvent) => runtimeEvent.event)).toEqual([{
      type: "toolUse",
      kind: "subagent",
      subject: { description: "Inspect mapper metadata." },
      threadId: "test-thread",
      toolCallId: "spawn-meta",
      toolName: "Agent",
      toolInput: { description: "Inspect mapper metadata." },
    }]);
    expect((spawnCompleted[0]!).extension).toMatchObject({
      collaboration: {
        kind: "spawnAgent",
        agentName: "metadata_worker",
        prompt: "task_name: metadata_worker\n\nInspect mapper metadata.",
        model: "gpt-5.5",
        reasoningEffort: "high",
        receiverThreadIds: ["child-meta"],
      },
    });
    expect(childCompleted.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "toolResult",
        threadId: "test-thread",
        toolCallId: "spawn-meta",
        output: "Metadata verified.",
        isError: false,
        toolInput: { description: "Inspect mapper metadata." },
      },
    ]);
    expect((childCompleted[0]!).extension).toMatchObject({
      collaboration: {
        kind: "spawnAgent",
        agentName: "metadata_worker",
        prompt: "task_name: metadata_worker\n\nInspect mapper metadata.",
        model: "gpt-5.5",
        reasoningEffort: "high",
        receiverThreadIds: ["child-meta"],
      },
    });
  });

  it("keeps the named child identity from Codex's generated delegation prompt", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-thread",
        item: {
          type: "collabAgentToolCall",
          id: "spawn-named-child",
          tool: "spawnAgent",
          prompt: "You are the child agent named route_probe. Inspect the routing boundary.",
        },
      },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toEqual([expect.objectContaining({
      type: "toolUse",
      toolCallId: "spawn-named-child",
      toolInput: { description: "You are the child agent named route_probe. Inspect the routing boundary." },
    })]);
    expect((events[0]!).extension).toMatchObject({
      collaboration: { agentName: "route_probe" },
    });
  });

  it("updates a completed spawnAgent with metadata when parent completion arrives late", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    const started = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-thread",
        item: {
          type: "collabAgentToolCall",
          id: "spawn-late-meta",
          tool: "spawnAgent",
          prompt: "Inspect reverse-order metadata.",
          model: "",
          reasoningEffort: "medium",
          receiverThreadIds: ["child-late-meta"],
        },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "child-late-meta", delta: "Child output is authoritative." },
    });

    const childCompleted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "child-late-meta", turn: { status: "completed" } },
    });
    const parentCompleted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "main-thread",
        item: {
          type: "collabAgentToolCall",
          id: "spawn-late-meta",
          tool: "spawnAgent",
          prompt: "Inspect reverse-order metadata.",
          model: "gpt-5.5",
          reasoningEffort: "high",
          receiverThreadIds: ["child-late-meta"],
          result: "parent dispatch result",
        },
      },
    });

    expect(started.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "toolUse",
        kind: "subagent",
        subject: { description: "Inspect reverse-order metadata." },
        threadId: "test-thread",
        toolCallId: "spawn-late-meta",
        toolName: "Agent",
        toolInput: { description: "Inspect reverse-order metadata." },
      },
    ]);
    expect((started[0]!).extension).toMatchObject({
      collaboration: {
        kind: "spawnAgent",
        prompt: "Inspect reverse-order metadata.",
        reasoningEffort: "medium",
        receiverThreadIds: ["child-late-meta"],
      },
    });
    expect(childCompleted.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "toolResult",
        threadId: "test-thread",
        toolCallId: "spawn-late-meta",
        output: "Child output is authoritative.",
        isError: false,
        toolInput: { description: "Inspect reverse-order metadata." },
      },
    ]);
    expect((childCompleted[0]!).extension).toMatchObject({
      collaboration: {
        kind: "spawnAgent",
        prompt: "Inspect reverse-order metadata.",
        reasoningEffort: "medium",
        receiverThreadIds: ["child-late-meta"],
      },
    });
    expect(parentCompleted.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "toolResult",
        threadId: "test-thread",
        toolCallId: "spawn-late-meta",
        output: "Child output is authoritative.",
        isError: false,
        toolInput: { description: "Inspect reverse-order metadata." },
      },
    ]);
    expect((parentCompleted[0]!).extension).toMatchObject({
      collaboration: {
        kind: "spawnAgent",
        prompt: "Inspect reverse-order metadata.",
        model: "gpt-5.5",
        reasoningEffort: "high",
        receiverThreadIds: ["child-late-meta"],
      },
    });
  });

  it("keeps exact sender and receiver identity on directional child messages", async () => {
    mapper = new CodexEventMapper("test-thread", "native-parent");

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "native-parent",
        turnId: "native-parent-turn",
        item: {
          type: "collabAgentToolCall",
          id: "message-child-1",
          tool: "sendInput",
          senderThreadId: "native-parent",
          receiverThreadIds: ["native-child"],
          prompt: "Continue the audit.",
        },
      },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toEqual([expect.objectContaining({
      type: "toolUse",
      toolCallId: "message-child-1",
      toolInput: { description: "Continue the audit." },
    })]);
    expect((events[0]!).extension).toMatchObject({
      collaboration: {
        kind: "sendInput",
        prompt: "Continue the audit.",
        senderThreadId: "native-parent",
        receiverThreadIds: ["native-child"],
      },
    });
  });

  it("carries a known child identity into later messages to the same sub-agent", async () => {
    mapper = new CodexEventMapper("test-thread", "native-parent");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "native-parent",
        item: {
          type: "collabAgentToolCall",
          id: "spawn-known-child",
          tool: "spawnAgent",
          receiverThreadIds: ["native-child"],
        },
      },
    });
    mapper.applyChildThreadMetadata("native-child", {
      identity: "read_docs_worker",
      model: "gpt-5.6-luna",
      reasoningEffort: "low",
    });

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "native-parent",
        item: {
          type: "collabAgentToolCall",
          id: "follow-up-known-child",
          tool: "sendInput",
          senderThreadId: "native-parent",
          receiverThreadIds: ["native-child"],
          prompt: "Confirm the title.",
        },
      },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toContainEqual(expect.objectContaining({
      type: "toolUse",
      toolCallId: "follow-up-known-child",
      toolInput: { description: "Confirm the title." },
    }));
    expect((events[0]!).extension).toMatchObject({
      collaboration: {
        agentName: "read_docs_worker",
        model: "gpt-5.6-luna",
        reasoningEffort: "low",
        receiverThreadIds: ["native-child"],
      },
    });
  });

  it("does not infer parent continuation from child evidence and a later main turn", async () => {
    mapper = new CodexEventMapper("test-thread", "native-parent");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "native-parent",
        item: {
          type: "collabAgentToolCall",
          id: "spawn-continue",
          tool: "spawnAgent",
          receiverThreadIds: ["native-child"],
        },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "native-child", turnId: "child-turn-1" },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: "native-parent",
        turn: { id: "parent-turn-1", status: "completed" },
      },
    });
    const childAction = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "native-child",
        item: {
          type: "collabAgentToolCall",
          id: "send-parent-1",
          tool: "sendInput",
          senderThreadId: "native-child",
          receiverThreadIds: ["native-parent"],
          prompt: "Parent, continue.",
        },
      },
    });
    expect(childAction[0]!.event).toEqual(expect.objectContaining({
      type: "toolUse",
      toolCallId: "send-parent-1",
    }));
    expect((childAction[0]!).extension).toMatchObject({
      child: expect.objectContaining({
        nativeThreadId: "native-child",
        nativeTurnId: "child-turn-1",
      }),
    });

    const continuation = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "native-parent", turnId: "parent-turn-2" },
    });
    expect(continuation.map((runtimeEvent) => runtimeEvent.event)).toEqual([]);
  });

  it("does not classify an unrelated child collaboration item as parent continuation", async () => {
    mapper = new CodexEventMapper("test-thread", "native-parent");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "native-parent",
        item: {
          type: "collabAgentToolCall",
          id: "spawn-unrelated",
          tool: "spawnAgent",
          receiverThreadIds: ["native-child"],
        },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "native-child", turnId: "child-turn-1" },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: "native-parent",
        turn: { id: "parent-turn-1", status: "completed" },
      },
    });

    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "native-child",
        item: {
          type: "collabAgentToolCall",
          id: "send-other-thread",
          tool: "sendInput",
          senderThreadId: "native-child",
          receiverThreadIds: ["native-other"],
          prompt: "Continue elsewhere.",
        },
      },
    });

    expect(await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "native-parent", turnId: "parent-turn-2" },
    })).toEqual([]);
  });

  it("completes spawnAgent from child turn completion before wait", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-thread",
        item: { type: "collabAgentToolCall", id: "spawn-1", tool: "spawnAgent" },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "main-thread",
        item: {
          type: "collabAgentToolCall",
          id: "spawn-1",
          tool: "spawnAgent",
          receiverThreadIds: ["child-1"],
        },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "child-1", delta: "child streamed final" },
    });

    const childCompleted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "child-1", turn: { status: "completed" } },
    });
    const laterWait = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "main-thread",
        item: {
          type: "collabAgentToolCall",
          id: "wait-1",
          tool: "wait",
          agentsStates: {
            "child-1": { status: "completed", message: "later wait final" },
          },
        },
      },
    });

    expect(childCompleted.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "toolResult",
        threadId: "test-thread",
        toolCallId: "spawn-1",
        output: "child streamed final",
        isError: false,
      },
    ]);
    expect((childCompleted[0]!).extension).toMatchObject({
      collaboration: { kind: "spawnAgent", receiverThreadIds: ["child-1"] },
    });
    expect(laterWait.map((runtimeEvent) => runtimeEvent.event)).toEqual([]);
  });

  it("preserves an interrupted native child turn outcome", async () => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-thread",
        item: { type: "collabAgentToolCall", id: "spawn-interrupted", tool: "spawnAgent" },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "main-thread",
        item: {
          type: "collabAgentToolCall",
          id: "spawn-interrupted",
          tool: "spawnAgent",
          receiverThreadIds: ["child-interrupted"],
        },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "child-interrupted", turn: { id: "child-turn-interrupted" } },
    });

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: "child-interrupted",
        turn: { id: "child-turn-interrupted", status: "interrupted" },
      },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "turnComplete",
        reason: "interrupted",
      }),
    ]));
    const completed = events.find((event) => event.event.type === "turnComplete");
    expect(completed).toBeDefined();
    expect((completed!).extension).toMatchObject({
      child: {
        nativeThreadId: "child-interrupted",
        nativeTurnId: "child-turn-interrupted",
        outcome: "interrupted",
      },
    });
  });

  it("completes parallel spawnAgents independently from wait states", async () => {
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: { item: { type: "collabAgentToolCall", id: "spawn-a", tool: "spawnAgent" } },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: "spawn-a",
          tool: "spawnAgent",
          receiverThreadIds: ["child-a"],
        },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: { item: { type: "collabAgentToolCall", id: "spawn-b", tool: "spawnAgent" } },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: "spawn-b",
          tool: "spawnAgent",
          receiverThreadIds: ["child-b"],
        },
      },
    });

    const firstWait = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: "wait-a",
          tool: "wait",
          agentsStates: {
            "child-b": { status: "completed", message: "B done" },
          },
        },
      },
    });
    const secondWait = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: "wait-b",
          tool: "wait",
          agentsStates: {
            "child-a": { status: "completed", message: "A done" },
          },
        },
      },
    });

    expect(firstWait.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      expect.objectContaining({ type: "toolResult", toolCallId: "spawn-b", output: "B done" }),
    ]);
    expect(secondWait.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      expect.objectContaining({ type: "toolResult", toolCallId: "spawn-a", output: "A done" }),
    ]);
  });

  it("does not synthesize spawnAgent results on parent turn completion", async () => {
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: "spawn-open",
          tool: "spawnAgent",
          receiverThreadIds: [],
        },
      },
    });
    const finalText = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { itemId: "msg-final", delta: "Final after rejected spawn." },
    });
    const finalItem = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { item: { type: "agentMessage", id: "msg-final" } },
    });

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { turn: { status: "completed" } },
    });

    expect(finalText.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([
      {
        type: "textDelta",
        threadId: "test-thread",
        delta: "Final after rejected spawn.",
        isFinalResponse: false,
      },
    ]);
    expect(finalItem.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([{ type: "assistantMessageBoundary", isFinalResponse: false }]);
    expect(events.find((event) => event.event.type === "toolResult" && event.event.toolCallId === "spawn-open")).toBeUndefined();
    expect(events[0]!.event).toMatchObject({ type: "assistantMessageBoundary", isFinalResponse: true });
    expect(events.find((event) => event.event.type === "message")?.event).toMatchObject({
      type: "message",
      content: "Final after rejected spawn.",
    });
    expect(events.some((event) => event.event.type === "turnComplete")).toBe(true);
  });

  it("nests commandExecution on Codex receiver thread via receiverThreadIds", async () => {
    mapper = new CodexEventMapper("test-thread", "parent-thread");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "parent-thread",
        item: { type: "collabAgentToolCall", id: "collab-a", tool: "spawnAgent", prompt: "x" },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "parent-thread",
        item: {
          type: "collabAgentToolCall",
          id: "collab-a",
          tool: "spawnAgent",
          receiverThreadIds: ["child-thread-1"],
          result: "ok",
        },
      },
    });

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "child-thread-1",
        item: {
          type: "commandExecution",
          id: "cmd-child",
          command: "git status",
          aggregatedOutput: "ok",
          exitCode: 0,
        },
      },
    });

    expect(events[0]!.event).toMatchObject({
      type: "toolUse",
      toolCallId: "cmd-child",
      parentToolCallId: "collab-a",
    });
  });

  it("replays an early child file mutation after its receiver thread is registered", async () => {
    mapper = new CodexEventMapper("test-thread", "parent-thread");
    const earlyStart = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "child-thread-early",
        item: {
          type: "fileChange",
          id: "file-child",
          changes: [{ path: "src/child.ts", kind: "edit" }],
        },
      },
    });
    const earlyCompletion = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "child-thread-early",
        item: {
          type: "fileChange",
          id: "file-child",
          changes: [{ path: "src/child.ts", kind: "edit" }],
        },
      },
    });

    const registered = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "parent-thread",
        item: {
          type: "collabAgentToolCall",
          id: "collab-early",
          tool: "spawnAgent",
          receiverThreadIds: ["child-thread-early"],
          result: "spawned",
        },
      },
    });

    expect(earlyStart.map((runtimeEvent) => runtimeEvent.event)).toEqual([]);
    expect(earlyCompletion.map((runtimeEvent) => runtimeEvent.event)).toEqual([]);
    expect(registered.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      expect.objectContaining({
        type: "toolUse",
        toolCallId: "collab-early",
      }),
      expect.objectContaining({
        type: "toolUse",
        toolCallId: "file-child",
        toolName: "file_change",
        parentToolCallId: "collab-early",
      }),
      expect.objectContaining({
        type: "toolResult",
        toolCallId: "file-child",
      }),
    ]);
  });

  it("reports native turn identity synchronously with an early child file mutation start", async () => {
    const observed: Array<{ nativeThreadId?: string; nativeTurnId?: string; toolCallId: string }> = [];
    mapper = new CodexEventMapper("test-thread", "parent-thread", (event) => observed.push(event));
    await mapper.mapNotification({
      jsonrpc: "2.0", method: "item/started",
      params: { threadId: "child-thread", turnId: "native-turn", item: {
        type: "fileChange", id: "file-child", changes: [{ path: "src/child.ts", kind: "edit" }],
      } },
    });
    expect(observed).toEqual([{ nativeThreadId: "child-thread", nativeTurnId: "native-turn",
      toolCallId: "file-child", threadId: "test-thread", toolName: "file_change",
      toolInput: expect.objectContaining({ changes: [{ path: "src/child.ts", kind: "edit" }] }),
    }]);
  });

  it("drops an unrelated unknown-thread notification instead of replaying it", async () => {
    mapper = new CodexEventMapper("test-thread", "parent-thread");
    const unknown = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "unrelated-thread",
        item: {
          type: "commandExecution",
          id: "unrelated-command",
          command: "git status",
        },
      },
    });

    const registered = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "parent-thread",
        item: {
          type: "collabAgentToolCall",
          id: "collab-unrelated",
          tool: "spawnAgent",
          receiverThreadIds: ["unrelated-thread"],
          result: "spawned",
        },
      },
    });

    expect(unknown).toEqual([]);
    expect(registered.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      expect.objectContaining({ type: "toolUse", toolCallId: "collab-unrelated" }),
    ]);
  });

  it("nests commandExecution under inner collab on a nested receiver thread (two-level sub-agents)", async () => {
    mapper = new CodexEventMapper("test-thread", "parent-thread");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "parent-thread",
        item: { type: "collabAgentToolCall", id: "collab-outer", tool: "spawnAgent", prompt: "outer" },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "parent-thread",
        item: {
          type: "collabAgentToolCall",
          id: "collab-outer",
          tool: "spawnAgent",
          receiverThreadIds: ["child-thread-1"],
          result: "outer ok",
        },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "child-thread-1",
        item: { type: "collabAgentToolCall", id: "collab-inner", tool: "spawnAgent", prompt: "inner" },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "child-thread-1",
        item: {
          type: "collabAgentToolCall",
          id: "collab-inner",
          tool: "spawnAgent",
          receiverThreadIds: ["child-thread-2"],
          result: "inner ok",
        },
      },
    });

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "child-thread-2",
        item: {
          type: "commandExecution",
          id: "cmd-deep",
          command: "git status",
          aggregatedOutput: "ok",
          exitCode: 0,
        },
      },
    });

    expect(events[0]!.event).toMatchObject({
      type: "toolUse",
      toolCallId: "cmd-deep",
      parentToolCallId: "collab-inner",
    });
  });

  it("nests commandExecution under open collab via parentToolCallId", async () => {
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        item: { type: "collabAgentToolCall", id: "collab-p", tool: "spawnAgent", prompt: "x" },
      },
    });

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "commandExecution",
          id: "cmd-1",
          command: "git status",
          aggregatedOutput: "ok",
          exitCode: 0,
        },
      },
    });

    expect(events[0]!.event).toMatchObject({
      type: "toolUse",
      toolCallId: "cmd-1",
      parentToolCallId: "collab-p",
    });
  });

  it("nests main Codex thread tools under the open parent collab", async () => {
    mapper = new CodexEventMapper("test-thread", "main-codex-thread");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-codex-thread",
        item: { type: "collabAgentToolCall", id: "collab-p", tool: "spawnAgent", prompt: "x" },
      },
    });

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "main-codex-thread",
        item: {
          type: "commandExecution",
          id: "cmd-1",
          command: "git status",
          aggregatedOutput: "ok",
          exitCode: 0,
        },
      },
    });

    expect(events[0]!.event).toMatchObject({
      type: "toolUse",
      toolCallId: "cmd-1",
      parentToolCallId: "collab-p",
    });
  });

  it("maps legacy spawnAgent completion to a running Agent toolUse", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: "collab-1",
          toolKind: "spawn_agent",
          prompt: "Review security",
          result: "Done",
        },
      },
    });

    expect(events).toHaveLength(1);
    expect(events[0]!.event).toMatchObject({
      type: "toolUse",
      kind: "subagent",
      subject: { description: "Review security" },
      toolCallId: "collab-1",
      toolName: "Agent",
      toolInput: { description: "Review security" },
    });
    expect((events[0]!).extension).toMatchObject({
      collaboration: { kind: "spawn_agent", prompt: "Review security" },
    });
  });

  it("after legacy collab completion, nests later commandExecution under collab via parentToolCallId", async () => {
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "collabAgentToolCall",
          id: "collab-legacy",
          tool: "spawnAgent",
          prompt: "Work",
          result: "ok",
        },
      },
    });

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: {
          type: "commandExecution",
          id: "cmd-after-legacy",
          command: "git status",
          aggregatedOutput: "clean",
          exitCode: 0,
        },
      },
    });

    expect(events[0]!.event).toMatchObject({
      type: "toolUse",
      toolCallId: "cmd-after-legacy",
      parentToolCallId: "collab-legacy",
    });
  });

  // ---------------------------------------------------------------------------
  // turn/completed
  // ---------------------------------------------------------------------------

  it("emits message + turnComplete for turn/completed when text was accumulated", async () => {
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: { type: "message", content: [{ type: "output_text", text: "Hello world" }] },
      },
    });

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: "test-thread",
        turn: { status: "completed", usage: { input_tokens: 10, cached_input_tokens: 5, output_tokens: 20 } },
      },
    });

    expect(events).toHaveLength(3);
    expect(events[0]!.event).toMatchObject({
      type: "assistantMessageBoundary",
      threadId: "test-thread",
      isFinalResponse: true,
    });
    expect(events[1]!.event).toMatchObject({
      type: "message",
      threadId: "test-thread",
      content: "Hello world",
      tokens: null,
    });
    expect(events[2]!.event).toMatchObject({
      type: "turnComplete",
      threadId: "test-thread",
      reason: "end_turn",
      costUsd: null,
      tokensIn: 10,
      tokensOut: 20,
      cacheReadTokens: 5,
      providerId: "codex",
      contextWindow: undefined,
      totalProcessedTokens: 30,
    });
  });

  it("omits message event in turn/completed when no text was accumulated", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { turn: { status: "completed", usage: { input_tokens: 5, output_tokens: 3 } } },
    });

    expect(events.some((e) => e.event.type === "message")).toBe(false);
    expect(events.some((e) => e.event.type === "turnComplete")).toBe(true);
  });

  it("resets text accumulator after turn/completed", async () => {
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: { type: "message", content: [{ type: "output_text", text: "First" }] },
      },
    });
    await mapper.mapNotification({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { status: "completed" } } });

    // Second turn: text accumulator should be empty
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { turn: { status: "completed" } },
    });
    expect(events.some((e) => e.event.type === "message")).toBe(false);
  });

  it("carries a failed turn's raw Codex message in a schema-valid Error", async () => {
    const message = "The 'x' model is not supported when using Codex with a ChatGPT account.";
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { turn: { status: "failed", error: { message, codexErrorInfo: "usageLimitExceeded" } } },
    });

    expect(events).toHaveLength(1);
    expect(ProviderRuntimeEventSchema().parse(events[0]).event).toEqual({
      type: "error",
      threadId: "test-thread",
      error: message,
      failure: { kind: "usage_limit", code: "usageLimitExceeded" },
    });
  });

  it("gives a usage-limited turn the reset of the fullest account window, even one reported before the turn", async () => {
    vi.useFakeTimers({ now: 1_791_960_000_000 });
    try {
      await mapper.mapNotification({ jsonrpc: "2.0", method: "account/rateLimits/updated", params: { rateLimits: {
        primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1_791_961_000 },
        secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1_791_969_915 },
      } } });
      await mapper.mapNotification({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { status: "completed" } } });
      mapper.prepareForTurn();
      // Sparse update: the secondary window keeps its earlier value.
      await mapper.mapNotification({ jsonrpc: "2.0", method: "account/rateLimits/updated", params: { rateLimits: {
        primary: { usedPercent: 60, windowDurationMins: 300, resetsAt: 1_791_961_000 },
        secondary: null,
      } } });
      const events = await mapper.mapNotification({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { turn: { status: "failed", error: { message: "limit", codexErrorInfo: "usageLimitExceeded" } } },
      });
      expect(ProviderRuntimeEventSchema().parse(events[0]).event).toMatchObject({
        type: "error",
        failure: { kind: "usage_limit", code: "usageLimitExceeded", retryAfterMs: 9_915_000, limitType: "seven_day" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("classifies a failed turn after Codex retries with the forwarded status and retry count", async () => {
    const retry = (httpStatusCode: number | null) => mapper.mapNotification({
      jsonrpc: "2.0",
      method: "error",
      params: { willRetry: true, error: { message: "stream disconnected", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode } } } },
    });
    expect((await retry(502)).map(({ event }) => ProviderRuntimeEventSchema().parse({ event }).event)).toEqual([
      { type: "apiRetry", threadId: "test-thread", reason: "stream disconnected", attempt: 1, errorStatus: 502 },
    ]);
    expect((await retry(null)).map(({ event }) => event)).toEqual([
      { type: "apiRetry", threadId: "test-thread", reason: "stream disconnected", attempt: 2 },
    ]);
    const failed = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { turn: { status: "failed", error: { message: "gave up", codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 503 } } } } },
    });
    expect(failed.map(({ event }) => event)).toEqual([{
      type: "error",
      threadId: "test-thread",
      error: "gave up",
      failure: { kind: "retryable", status: 503, code: "responseTooManyFailedAttempts", retries: { made: 2 } },
    }]);
  });

  it("falls back to generic error message when turn/completed failed has no error.message", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { turn: { status: "failed" } },
    });

    expect(events).toHaveLength(1);
    expect(events[0]!.event).toMatchObject({ type: "error" });
  });

  // ---------------------------------------------------------------------------
  // error notification
  // ---------------------------------------------------------------------------

  it("keeps a standalone error diagnostic nonterminal until turn/completed", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "error",
      params: { error: { message: "rate limit exceeded" } },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      { type: "system", threadId: "test-thread", subtype: "provider.notice.codex-error", message: "rate limit exceeded" },
    ]);
  });

  it("emits fallback message for error notification with no message field", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "error",
      params: {},
    });

    expect(events).toHaveLength(1);
    expect(events[0]!.event).toMatchObject({ type: "system", threadId: "test-thread", subtype: "provider.notice.codex-error" });
  });

  // ---------------------------------------------------------------------------
  // reset()
  // ---------------------------------------------------------------------------

  it("reset() clears the text accumulator", async () => {
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: { type: "message", content: [{ type: "output_text", text: "Hello" }] },
      },
    });

    mapper.reset();

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: { type: "message", content: [{ type: "output_text", text: "Hello" }] },
      },
    });

    // After reset the accumulator is empty, so "Hello" is emitted as a full delta
    expect(events.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([
      { type: "textDelta", threadId: "test-thread", delta: "Hello", isFinalResponse: false },
      { type: "assistantMessageBoundary", threadId: "test-thread", content: "Hello", isFinalResponse: false },
    ]);
  });

  it("drops item/plan/delta so plan text only arrives through the completed plan item", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/plan/delta",
      params: { threadId: "t1", turnId: "u1", itemId: "p1", delta: "Checking repo layout…" },
    } as never);
    expect(events).toEqual([]);
  });

  it("maps reasoning stream notifications to reasoning deltas keyed by item", async () => {
    const eSummary = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/reasoning/summaryTextDelta",
      params: { delta: "Plan: ", itemId: "rs_1" },
    } as never);
    const eText = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/reasoning/textDelta",
      params: { text: "step 1" },
    } as never);
    expect(eSummary.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      { type: "reasoningDelta", threadId: "test-thread", delta: "Plan: ", reasoningItemId: "rs_1" },
    ]);
    expect(eText.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      { type: "reasoningDelta", threadId: "test-thread", delta: "step 1" },
    ]);
    expect(await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/reasoning/summaryPartAdded",
      params: {},
    } as never)).toEqual([]);
  });

  it("emits a done reasoning delta for item/completed reasoning item (summary + content)", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: { type: "reasoning", id: "r1", summary: ["Plan step 1", "Plan step 2"], reasoningContent: ["Raw detail"] },
      },
    });
    expect(events.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      {
        type: "reasoningDelta",
        threadId: "test-thread",
        delta: "Plan step 1\n\nPlan step 2\n\nRaw detail",
        reasoningItemId: "r1",
        done: true,
      },
    ]);
  });

  it("dedupes item/completed reasoning against streamed reasoning deltas", async () => {
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/reasoning/textDelta",
      params: { delta: "Hello" },
    } as never);
    const rest = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        item: { type: "reasoning", summary: ["Hello world"], content: [] },
      },
    } as never);
    expect(rest.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      { type: "reasoningDelta", threadId: "test-thread", delta: " world", done: true },
    ]);
  });

  it("dedupes each reasoning item in a turn against its own streamed text", async () => {
    const reasoningDelta = (itemId: string, delta: string) => mapper.mapNotification({
      jsonrpc: "2.0", method: "item/reasoning/summaryTextDelta", params: { itemId, delta },
    } as never);
    const completed = (id: string, summary: string[]) => mapper.mapNotification({
      jsonrpc: "2.0", method: "item/completed", params: { item: { type: "reasoning", id, summary, content: [] } },
    } as never);

    const events = [
      ...await reasoningDelta("rs_1", "First idea"),
      ...await completed("rs_1", ["First idea"]),
      ...await reasoningDelta("rs_2", "Second"),
      ...await completed("rs_2", ["Second idea"]),
    ].map((runtimeEvent) => runtimeEvent.event);

    expect(events).toEqual([
      { type: "reasoningDelta", threadId: "test-thread", delta: "First idea", reasoningItemId: "rs_1" },
      { type: "reasoningDelta", threadId: "test-thread", delta: "", reasoningItemId: "rs_1", done: true },
      { type: "reasoningDelta", threadId: "test-thread", delta: "Second", reasoningItemId: "rs_2" },
      { type: "reasoningDelta", threadId: "test-thread", delta: " idea", reasoningItemId: "rs_2", done: true },
    ]);
    expect(events.some((event) => event.type === "textDelta")).toBe(false);
  });

  it("opens a reasoning block when the item starts, before its summary text arrives", async () => {
    const notify = (method: string, params: object) => mapper.mapNotification({ jsonrpc: "2.0", method, params } as never);
    const events = [
      ...await notify("item/started", { item: { type: "reasoning", id: "rs_1" } }),
      ...await notify("item/started", { item: { type: "reasoning", id: "rs_1" } }),
      ...await notify("item/reasoning/summaryTextDelta", { itemId: "rs_1", delta: "Weighing options" }),
      ...await notify("item/completed", { item: { type: "reasoning", id: "rs_1", summary: ["Weighing options"], content: [] } }),
      ...await notify("item/started", { item: { type: "reasoning", id: "rs_2" } }),
      ...await notify("item/completed", { item: { type: "reasoning", id: "rs_2", summary: [], content: [] } }),
    ].map((runtimeEvent) => runtimeEvent.event);

    expect(events).toEqual([
      { type: "reasoningDelta", threadId: "test-thread", delta: "", reasoningItemId: "rs_1" },
      { type: "reasoningDelta", threadId: "test-thread", delta: "Weighing options", reasoningItemId: "rs_1" },
      { type: "reasoningDelta", threadId: "test-thread", delta: "", reasoningItemId: "rs_1", done: true },
      { type: "reasoningDelta", threadId: "test-thread", delta: "", reasoningItemId: "rs_2" },
      { type: "reasoningDelta", threadId: "test-thread", delta: "", reasoningItemId: "rs_2", done: true },
    ]);
  });

  it("separates streamed summary parts into paragraphs and completes without a duplicate suffix", async () => {
    const notify = (method: string, params: object) => mapper.mapNotification({ jsonrpc: "2.0", method, params } as never);
    const events = [
      ...await notify("item/reasoning/summaryTextDelta", { itemId: "rs_1", delta: "**Planning**", summaryIndex: 0 }),
      ...await notify("item/reasoning/summaryPartAdded", { itemId: "rs_1", summaryIndex: 1 }),
      ...await notify("item/reasoning/summaryTextDelta", { itemId: "rs_1", delta: "**Checking", summaryIndex: 1 }),
      ...await notify("item/reasoning/summaryTextDelta", { itemId: "rs_1", delta: " history**", summaryIndex: 1 }),
      ...await notify("item/completed", { item: { type: "reasoning", id: "rs_1", summary: ["**Planning**", "**Checking history**"], content: [] } }),
    ].map((runtimeEvent) => runtimeEvent.event);

    expect(events.map((event) => event.type === "reasoningDelta" ? event.delta : event.type)).toEqual(["**Planning**", "\n\n**Checking", " history**", ""]);
  });

  it("emits nothing for a completed reasoning item with no text and no stream", async () => {
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { item: { type: "reasoning", id: "rs_encrypted", summary: [], content: [] } },
    } as never);
    expect(events).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // Thread-scoped routing
  // ---------------------------------------------------------------------------

  it("treats notifications with no thread id as main-thread notifications", async () => {
    mapper = new CodexEventMapper("test-thread", "main-codex-thread");

    const delta = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { delta: "main text" },
    });
    const completed = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { turn: { status: "completed" } },
    });

    expect(delta.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([{ type: "textDelta", threadId: "test-thread", delta: "main text", isFinalResponse: false }]);
    expect(completed[0]!.event).toMatchObject({ type: "assistantMessageBoundary", isFinalResponse: true });
    expect(completed.some((event) => event.event.type === "turnComplete")).toBe(true);
  });

  it("drops unknown-thread notifications before they mutate main turn state", async () => {
    mapper = new CodexEventMapper("test-thread", "main-codex-thread");

    const unknown = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "stray-thread",
        item: { type: "commandExecution", id: "cmd-stray", command: "pwd", aggregatedOutput: "x", exitCode: 0 },
      },
    });
    const main = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "main-codex-thread", turn: { status: "completed" } },
    });

    expect(unknown).toEqual([]);
    expect(main).toHaveLength(1);
    expect(main[0]!.event).toMatchObject({ type: "turnComplete" });
  });

  it("projects child assistant text without adding it to the main final reply", async () => {
    mapper = new CodexEventMapper("test-thread", "main-codex-thread");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-codex-thread",
        item: { type: "collabAgentToolCall", id: "collab-a", tool: "spawnAgent" },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "main-codex-thread",
        item: {
          type: "collabAgentToolCall",
          id: "collab-a",
          tool: "spawnAgent",
          receiverThreadIds: ["child-thread"],
          result: "done",
        },
      },
    });

    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "child-thread", turn: { id: "child-turn" } },
    });
    const childText = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "child-thread", itemId: "child-message", delta: "child " },
    });
    const childTextSecond = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "child-thread", itemId: "child-message", delta: "private text" },
    });
    const childReasoning = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/reasoning/textDelta",
      params: { threadId: "child-thread", delta: "child private reasoning" },
    });
    const mainText = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "main-codex-thread", delta: "main final" },
    });
    const completed = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "main-codex-thread", turn: { status: "completed" } },
    });

    expect(childText.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([
      { type: "textDelta", threadId: "test-thread", delta: "child ", isFinalResponse: false },
    ]);
    expect(childTextSecond.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([
      { type: "textDelta", threadId: "test-thread", delta: "private text", isFinalResponse: false },
    ]);
    expect((childText[0]!).extension).toMatchObject({
      child: { nativeThreadId: "child-thread", nativeTurnId: "child-turn", nativeItemId: "child-message", itemEventKey: "stream" },
    });
    expect((childText[0]!).extension.child.nativeEventId).not.toBe((childTextSecond[0]!).extension.child.nativeEventId);
    expect(childReasoning.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([]);
    expect(mainText.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([
      { type: "textDelta", threadId: "test-thread", delta: "main final", isFinalResponse: false },
    ]);
    expect(completed[0]!.event).toMatchObject({ type: "assistantMessageBoundary", isFinalResponse: true });
    expect(completed.find((event) => event.event.type === "message")?.event).toMatchObject({
      type: "message",
      content: "main final",
    });
    const lateChildText = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "child-thread", itemId: "child-message", delta: " after parent completion" },
    });
    expect(lateChildText.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([
      { type: "textDelta", threadId: "test-thread", delta: " after parent completion", isFinalResponse: false },
    ]);
    const childCompletedMessage = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId: "child-thread", item: { type: "agentMessage", id: "child-message", content: [{ type: "output_text", text: "child private text after parent completion" }] } },
    });
    expect(childCompletedMessage.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([
      { type: "message", threadId: "test-thread", content: "child private text after parent completion", tokens: null },
    ]);
    expect((childCompletedMessage[0]!).extension).toMatchObject({
      child: { nativeThreadId: "child-thread", nativeItemId: "child-message", itemEventKey: "stream-complete" },
    });
    expect((await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "child-thread", turn: { id: "child-turn", status: "completed" } },
    })).map((runtimeEvent) => runtimeEvent.event)).not.toContainEqual(expect.objectContaining({ type: "message" }));
  });

  it("does not let child turn/completed reset or latch the main turn", async () => {
    mapper = new CodexEventMapper("test-thread", "main-codex-thread");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-codex-thread",
        item: { type: "collabAgentToolCall", id: "collab-a", tool: "spawnAgent" },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "main-codex-thread",
        item: {
          type: "collabAgentToolCall",
          id: "collab-a",
          tool: "spawnAgent",
          receiverThreadIds: ["child-thread"],
          result: "done",
        },
      },
    });

    const childCompleted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "child-thread", turn: { status: "completed" } },
    });
    const mainText = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "main-codex-thread", delta: "still streaming" },
    });
    const mainCompleted = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "main-codex-thread", turn: { status: "completed" } },
    });

    expect(childCompleted.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([
      {
        type: "toolResult",
        threadId: "test-thread",
        toolCallId: "collab-a",
        output: "",
        isError: false,
      },
    ]);
    expect((childCompleted[0]!).extension).toMatchObject({
      collaboration: { kind: "spawnAgent", receiverThreadIds: ["child-thread"] },
    });
    expect(mainText.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([
      { type: "textDelta", threadId: "test-thread", delta: "still streaming", isFinalResponse: false },
    ]);
    expect(mainCompleted[0]!.event).toMatchObject({ type: "assistantMessageBoundary", isFinalResponse: true });
    expect(mainCompleted.filter((event) => event.event.type === "turnComplete")).toHaveLength(1);
  });

  it("attributes nested spawn completion to its emitting child thread", async () => {
    mapper = new CodexEventMapper("test-thread", "main-codex-thread");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-codex-thread",
        item: {
          type: "collabAgentToolCall",
          id: "root-spawn",
          tool: "spawnAgent",
          receiverThreadIds: ["direct-child"],
        },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "direct-child", turn: { id: "direct-turn" } },
    });
    const nestedSpawn = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "direct-child",
        item: {
          type: "collabAgentToolCall",
          id: "nested-spawn",
          tool: "spawnAgent",
          receiverThreadIds: ["nested-child"],
        },
      },
    });
    expect(nestedSpawn.map((runtimeEvent) => runtimeEvent.event)).toContainEqual(expect.objectContaining({
      type: "toolUse",
      toolCallId: "nested-spawn",
    }));
    expect((nestedSpawn[0]!).extension).toMatchObject({
      child: expect.objectContaining({
        nativeThreadId: "direct-child",
        nativeTurnId: "direct-turn",
        parentCollaborationItemId: "root-spawn",
        nativeItemId: "nested-spawn",
        itemEventKey: "started",
      }),
    });
    const metadataStarted = mapper.applyChildThreadMetadata("nested-child", {
      model: "gpt-5.6-sol",
      reasoningEffort: "medium",
    });
    expect(metadataStarted.map((runtimeEvent) => runtimeEvent.event)).toContainEqual(expect.objectContaining({
      type: "toolUse",
      toolCallId: "nested-spawn",
    }));
    expect((metadataStarted[0]!).extension).toMatchObject({
      child: expect.objectContaining({
        nativeThreadId: "direct-child",
        nativeTurnId: "direct-turn",
        parentCollaborationItemId: "root-spawn",
        nativeItemId: "nested-spawn",
        itemEventKey: "started",
      }),
      collaboration: { model: "gpt-5.6-sol", reasoningEffort: "medium" },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "nested-child", turn: { id: "nested-turn" } },
    });

    const completion = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "nested-child", turn: { id: "nested-turn", status: "completed" } },
    });

    expect(completion.map((runtimeEvent) => runtimeEvent.event)).toContainEqual(expect.objectContaining({
      type: "toolResult",
      toolCallId: "nested-spawn",
    }));
    expect((completion.find((event) => event.event.type === "toolResult")!).extension).toMatchObject({
      child: expect.objectContaining({
        nativeThreadId: "direct-child",
        nativeTurnId: "direct-turn",
        parentCollaborationItemId: "root-spawn",
        nativeItemId: "nested-spawn",
        itemEventKey: "completed",
      }),
      collaboration: { kind: "spawnAgent", receiverThreadIds: ["nested-child"] },
    });

    const metadataReplay = mapper.applyChildThreadMetadata("nested-child", {
      model: "gpt-5.6-sol",
      reasoningEffort: "medium",
    });

    expect(metadataReplay.map((runtimeEvent) => runtimeEvent.event)).toContainEqual(expect.objectContaining({
      type: "toolResult",
      toolCallId: "nested-spawn",
    }));
    expect((metadataReplay[0]!).extension).toMatchObject({
      child: expect.objectContaining({
        nativeThreadId: "direct-child",
        nativeTurnId: "direct-turn",
        parentCollaborationItemId: "root-spawn",
        nativeItemId: "nested-spawn",
        itemEventKey: "completed",
      }),
      collaboration: { model: "gpt-5.6-sol", reasoningEffort: "medium" },
    });
  });

  it("attributes buffered nested completion and cached replays to the emitting child", async () => {
    mapper = new CodexEventMapper("test-thread", "main-codex-thread");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-codex-thread",
        item: {
          type: "collabAgentToolCall",
          id: "root-spawn",
          tool: "spawnAgent",
          receiverThreadIds: ["direct-child"],
        },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "direct-child", turn: { id: "direct-turn" } },
    });
    expect(await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "nested-child", turn: { id: "nested-turn", status: "completed" } },
    })).toEqual([]);

    const nestedSpawn = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "direct-child",
        turnId: "direct-turn",
        item: {
          type: "collabAgentToolCall",
          id: "nested-spawn",
          tool: "spawnAgent",
          receiverThreadIds: ["nested-child"],
        },
      },
    });
    const directChildCompletion = expect.objectContaining({
      type: "toolResult",
      toolCallId: "nested-spawn",
    });
    const directChildEvidence = {
      child: expect.objectContaining({
        nativeThreadId: "direct-child",
        nativeTurnId: "direct-turn",
        parentCollaborationItemId: "root-spawn",
        nativeItemId: "nested-spawn",
        itemEventKey: "completed",
      }),
    };
    expect(nestedSpawn.map((runtimeEvent) => runtimeEvent.event)).toContainEqual(directChildCompletion);
    expect((nestedSpawn.find((event) => event.event.type === "toolResult")!).extension)
      .toMatchObject(directChildEvidence);

    const metadataReplay = mapper.applyChildThreadMetadata("nested-child", {
      model: "gpt-5.6-sol",
      reasoningEffort: "medium",
    });
    expect(metadataReplay.map((runtimeEvent) => runtimeEvent.event)).toContainEqual(directChildCompletion);
    expect((metadataReplay.find((event) => event.event.type === "toolResult")!).extension)
      .toMatchObject(directChildEvidence);
    expect(await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "direct-child",
        turnId: "direct-turn",
        item: {
          type: "collabAgentToolCall",
          id: "nested-spawn",
          tool: "spawnAgent",
          receiverThreadIds: ["nested-child"],
          model: "gpt-5.6-sol",
          reasoningEffort: "medium",
        },
      },
    })).toEqual([]);
  });

  it("still maps child-thread tools under the registered sub-agent row", async () => {
    mapper = new CodexEventMapper("test-thread", "main-codex-thread");
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-codex-thread",
        item: { type: "collabAgentToolCall", id: "collab-a", tool: "spawnAgent" },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "main-codex-thread",
        item: {
          type: "collabAgentToolCall",
          id: "collab-a",
          tool: "spawnAgent",
          receiverThreadIds: ["child-thread"],
          result: "done",
        },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/commandExecution/outputDelta",
      params: { threadId: "child-thread", itemId: "cmd-child", delta: "ok" },
    });

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "child-thread",
        item: { type: "commandExecution", id: "cmd-child", command: "git status", exitCode: 0 },
      },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toEqual([
      expect.objectContaining({
        type: "toolUse",
        toolCallId: "cmd-child",
        parentToolCallId: "collab-a",
      }),
      expect.objectContaining({
        type: "toolResult",
        toolCallId: "cmd-child",
        output: "ok",
      }),
    ]);
  });

  it("bounds large sub-agent final output and writes the full artifact", async () => {
    const { existsSync, readFileSync } = await import("node:fs");
    mapper = new CodexEventMapper("test-thread", "main-codex-thread");
    const fullOutput =
      "A".repeat(200 * 1024)
      + "M".repeat(16 * 1024)
      + "Z".repeat(80 * 1024);

    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "main-codex-thread",
        item: { type: "collabAgentToolCall", id: "collab-a", tool: "spawnAgent" },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "main-codex-thread",
        item: {
          type: "collabAgentToolCall",
          id: "collab-a",
          tool: "spawnAgent",
          receiverThreadIds: ["child-thread"],
        },
      },
    });
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "child-thread", delta: fullOutput },
    });

    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "child-thread", turn: { status: "completed" } },
    });
    const result = events.find((event) => event.event.type === "toolResult");

    expect(result?.event).toMatchObject({
      type: "toolResult",
      toolCallId: "collab-a",
      outputTruncated: true,
      outputTotalBytes: Buffer.byteLength(fullOutput, "utf8"),
    });
    expect(result?.event.type === "toolResult" ? Buffer.byteLength(JSON.stringify(result.event.output), "utf8") - 2 : 0).toBe(TOOL_OUTPUT_PREVIEW_BYTES);
    expect(result?.event.type === "toolResult" ? existsSync(result.event.outputArtifactPath ?? "") : false).toBe(true);
    expect(result?.event.type === "toolResult" ? readFileSync(result.event.outputArtifactPath!, "utf8") : "").toBe(fullOutput);
  });

  // ---------------------------------------------------------------------------
  // Unrecognized notification method
  // ---------------------------------------------------------------------------

  it("keeps unknown notifications out of the timeline without blocking later terminal events", async () => {
    const { logger } = await import("@mcode/shared");
    const result = await mapper.mapNotificationWithDisposition({
      jsonrpc: "2.0",
      method: "unknown/method",
      params: {},
    });

    expect(result).toEqual({
      events: [],
      disposition: { kind: "diagnostic", reason: "unknown-notification" },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "CodexEventMapper: unrecognized notification",
      expect.objectContaining({ method: "unknown/method" }),
    );
    expect((await mapper.mapNotification({ jsonrpc: "2.0", method: "turn/completed",
      params: { turn: { status: "completed" } } })).map(({ event }) => event.type)).toEqual(["turnComplete"]);
  });

  it("ignores provider read-state changes because Mcode owns read state", async () => {
    expect(await mapper.mapNotificationWithDisposition({
      jsonrpc: "2.0", method: "thread/readState/changed", params: {},
    })).toEqual({
      events: [],
      disposition: { kind: "ignored-with-reason", reason: "mcode-owns-read-state" },
    });
  });

  it("keeps malformed notifications out of the timeline with a diagnostic receipt", async () => {
    expect(await mapper.mapNotificationWithDisposition({ method: 42 })).toEqual({
      events: [],
      disposition: { kind: "diagnostic", reason: "malformed-notification" },
    });
  });

  it.each(["__proto__", "constructor", "toString"])("treats prototype method %s as unknown without blocking the terminal event", async (method) => {
    mapper = new CodexEventMapper("test-thread", "main-thread");
    const unknown = await mapper.mapNotification({
      jsonrpc: "2.0",
      method,
      params: { threadId: "main-thread" },
    } as never);
    const terminal = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "main-thread", turn: { status: "completed" } },
    });

    expect(unknown).toEqual([]);
    expect(terminal.map((runtimeEvent) => runtimeEvent.event.type)).toEqual(["turnComplete"]);
  });

  it("maps ordinary warnings to bounded canonical notices", async () => {
    const { logger } = await import("@mcode/shared");
    const events = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "warning",
      params: { message: "configuration degraded", code: "config" },
    });

    expect(events.map((runtimeEvent) => runtimeEvent.event)).toMatchObject([{
      type: "system",
      threadId: "test-thread",
      subtype: "provider.notice.warning",
      message: "configuration degraded",
      systemNotice: { kind: "warning", presentation: "timeline", scope: "turn" },
    }]);
    expect(logger.warn).not.toHaveBeenCalledWith(
      "CodexEventMapper: unrecognized notification",
      expect.anything(),
    );
  });

  it("maps security, configuration, deprecation, reroute, and recovery notices without raw payloads", async () => {
    mapper.setMainCodexThreadId("main-thread");
    const notices = [
      await mapper.mapNotification({ jsonrpc: "2.0", method: "guardianWarning", params: { threadId: "main-thread", message: "guardian warning" } }),
      await mapper.mapNotification({ jsonrpc: "2.0", method: "windows/worldWritableWarning", params: { samplePaths: ["C:/workspace", "C:/shared"], extraCount: 2, failedScan: true } }),
      await mapper.mapNotification({ jsonrpc: "2.0", method: "configWarning", params: { summary: "Bad config", details: "Fix it", path: "C:/config.toml", range: { start: { line: 1, column: 2 }, end: { line: 3, column: 4 } } } }),
      await mapper.mapNotification({ jsonrpc: "2.0", method: "deprecationNotice", params: { summary: "Deprecated", details: "Use the replacement" } }),
      await mapper.mapNotification({ jsonrpc: "2.0", method: "model/rerouted", params: { threadId: "main-thread", turnId: "turn-1", fromModel: "gpt-5", toModel: "gpt-5-safe", reason: "highRiskCyberActivity" } }),
      await mapper.mapNotification({ jsonrpc: "2.0", method: "modelProvider/authRecoveryCompleted", params: { threadId: "main-thread", turnId: "turn-1", provider: "OpenAI", message: "Signed in again" } }),
    ].flatMap((events) => events.map((event) => event.event));

    expect(notices).toMatchObject([
      { subtype: "provider.notice.security", message: "guardian warning" },
      { subtype: "provider.notice.security", message: expect.stringContaining("world-writable") },
      { subtype: "provider.notice.configuration", systemNotice: { configPath: "C:/config.toml", configRange: { startLine: 1, startColumn: 2, endLine: 3, endColumn: 4 }, scope: "session" } },
      { subtype: "provider.notice.deprecation", message: "Deprecated Use the replacement" },
      { subtype: "provider.notice.model-rerouted", message: expect.stringContaining("high-risk cyber safety") },
      { subtype: "provider.notice.authentication-recovered", message: "OpenAI: Signed in again" },
    ]);
    expect(notices.every((notice) => Object.keys(notice).every((key) => ["type", "threadId", "subtype", "message", "systemNotice"].includes(key)))).toBe(true);
  });

  it("drops an out-of-range configuration location while retaining its bounded notice", async () => {
    const [event] = (await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "configWarning",
      params: {
        summary: "Configuration warning",
        range: {
          start: { line: 1_000_001, column: 1 },
          end: { line: 1_000_001, column: 2 },
        },
      },
    } as never)).map((mapped) => mapped.event);

    expect(event).toMatchObject({
      type: "system",
      systemNotice: { kind: "configuration", presentation: "timeline" },
    });
    expect(event).not.toHaveProperty("systemNotice.configRange");
  });

  it("keeps malformed notice payloads out of the timeline with a diagnostic receipt", async () => {
    expect(await mapper.mapNotificationWithDisposition({
      jsonrpc: "2.0",
      method: "configWarning",
      params: null,
    })).toEqual({
      events: [],
      disposition: { kind: "diagnostic", reason: "malformed-notification" },
    });
  });

  it("does not leak a child-thread safety notice into the parent transcript", async () => {
    const parentMapper = new CodexEventMapper("parent-thread", "parent-native");

    expect(await parentMapper.mapNotification({
      jsonrpc: "2.0",
      method: "guardianWarning",
      params: { threadId: "child-native", message: "Unsafe action blocked" },
    })).toMatchObject([{ event: { type: "system", message: "Unsafe action blocked", systemNotice: { kind: "security", scope: "session", origin: "unattributed-thread" } } }]);
  });

  it("logs an unlinked provider-thread notification as a diagnostic", async () => {
    const { logger } = await import("@mcode/shared");
    const parentMapper = new CodexEventMapper("parent-thread", "parent-native");
    const result = await parentMapper.mapNotificationWithDisposition({
      jsonrpc: "2.0",
      method: "unknown/notification",
      params: { threadId: "child-native" },
    });

    expect(result).toMatchObject({
      events: [],
      disposition: { kind: "diagnostic", reason: "unattributed-thread" },
    });
    expect(logger.debug).toHaveBeenCalledWith("Codex notification disposition", {
      method: "unknown/notification",
      kind: "diagnostic",
      reason: "unattributed-thread",
    });
  });

  it("maps bounded approval-review outcomes and rejects malformed, stale, and duplicate events", async () => {
    await mapper.mapNotification({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: "turn-current" } } });
    mapper.setApprovalReviewVisible(true);
    const started = await mapper.mapNotification({
      jsonrpc: "2.0", method: "item/autoApprovalReview/started",
      params: { threadId: "codex-thread", turnId: "turn-current", startedAtMs: 1, reviewId: "review-1", targetItemId: "item-1", review: { status: "inProgress" } },
    });
    const completed = await mapper.mapNotification({
      jsonrpc: "2.0", method: "item/autoApprovalReview/completed",
      params: { threadId: "codex-thread", turnId: "turn-current", startedAtMs: 1, completedAtMs: 2, reviewId: "review-1", targetItemId: "item-1", review: { status: "approved" } },
    });
    const duplicate = await mapper.mapNotification({
      jsonrpc: "2.0", method: "item/autoApprovalReview/completed",
      params: { threadId: "codex-thread", turnId: "turn-current", startedAtMs: 1, completedAtMs: 3, reviewId: "review-1", review: { status: "denied" } },
    });
    const stale = await mapper.mapNotification({
      jsonrpc: "2.0", method: "item/autoApprovalReview/started",
      params: { threadId: "codex-thread", turnId: "turn-old", startedAtMs: 1, reviewId: "review-old", review: { status: "inProgress" } },
    });
    const deniedStarted = await mapper.mapNotification({
      jsonrpc: "2.0", method: "item/autoApprovalReview/started",
      params: { threadId: "codex-thread", turnId: "turn-current", startedAtMs: 4, reviewId: "review-2", review: { status: "inProgress" } },
    });
    const denied = await mapper.mapNotification({
      jsonrpc: "2.0", method: "item/autoApprovalReview/completed",
      params: { threadId: "codex-thread", turnId: "turn-current", startedAtMs: 4, completedAtMs: 5, reviewId: "review-2", review: { status: "denied", rationale: "sensitive native rationale", action: "native action", risk: "native risk" } },
    });
    const timedOutStarted = await mapper.mapNotification({
      jsonrpc: "2.0", method: "item/autoApprovalReview/started",
      params: { threadId: "codex-thread", turnId: "turn-current", startedAtMs: 6, reviewId: "review-timeout", review: { status: "inProgress" } },
    });
    const timedOut = await mapper.mapNotification({
      jsonrpc: "2.0", method: "item/autoApprovalReview/completed",
      params: { threadId: "codex-thread", turnId: "turn-current", startedAtMs: 6, completedAtMs: 7, reviewId: "review-timeout", review: { status: "timedOut" } },
    });
    const malformed = await mapper.mapNotificationWithDisposition({
      jsonrpc: "2.0", method: "item/autoApprovalReview/completed",
      params: { threadId: "codex-thread", turnId: "turn-current", reviewId: "review-3" },
    });

    expect(started.map((mapped) => mapped.event)).toMatchObject([{ type: "toolUse", toolCallId: "approval-review:review-1" }]);
    expect(completed.map((mapped) => mapped.event)).toMatchObject([{ type: "toolResult", toolCallId: "approval-review:review-1", output: "Approved" }]);
    expect(duplicate).toEqual([]);
    expect(stale).toEqual([]);
    expect(deniedStarted.map((mapped) => mapped.event)).toMatchObject([{ type: "toolUse", toolCallId: "approval-review:review-2" }]);
    expect(denied.map((mapped) => mapped.event)).toMatchObject([{ type: "toolResult", toolCallId: "approval-review:review-2", output: "Denied", isError: true }]);
    expect(timedOutStarted.map((mapped) => mapped.event)).toMatchObject([{ type: "toolUse", toolCallId: "approval-review:review-timeout" }]);
    expect(timedOut.map((mapped) => mapped.event)).toMatchObject([{ type: "toolResult", toolCallId: "approval-review:review-timeout", output: "Review timed out", isError: true }]);
    expect(denied.map((mapped) => mapped.event).at(0)).not.toHaveProperty("toolInput.rationale");
    expect(denied.map((mapped) => mapped.event).at(0)).not.toHaveProperty("toolInput.action");
    expect(denied.map((mapped) => mapped.event).at(0)).not.toHaveProperty("toolInput.risk");
    expect(JSON.stringify([...started, ...completed, ...denied])).not.toContain("sensitive native rationale");
    expect(JSON.stringify([...started, ...completed, ...denied])).not.toContain("native action");
    expect(JSON.stringify([...started, ...completed, ...denied])).not.toContain("native risk");
    expect(malformed).toEqual({
      events: [],
      disposition: { kind: "diagnostic", reason: "malformed-notification" },
    });
  });

  it.each([
    ["completed", "Review aborted"],
    ["failed", "Review failed"],
    ["interrupted", "Review aborted"],
  ] as const)("closes an active review once when a native turn is %s", async (status, expectedOutput) => {
    await mapper.mapNotification({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: "turn-current" } } });
    mapper.setApprovalReviewVisible(true);
    await mapper.mapNotification({
      jsonrpc: "2.0", method: "item/autoApprovalReview/started",
      params: { threadId: "codex-thread", turnId: "turn-current", startedAtMs: 1, reviewId: `review-${status}`, review: { status: "inProgress" } },
    });

    const terminal = await mapper.mapNotification({
      jsonrpc: "2.0", method: "turn/completed",
      params: { threadId: "codex-thread", turn: { status } },
    });
    const repeatedTerminal = await mapper.mapNotification({
      jsonrpc: "2.0", method: "turn/completed",
      params: { threadId: "codex-thread", turn: { status } },
    });

    expect(terminal.filter((mapped) => mapped.event.type === "toolResult").map((mapped) => mapped.event)).toMatchObject([{
      toolCallId: `approval-review:review-${status}`,
      output: expectedOutput,
      isError: true,
    }]);
    expect(repeatedTerminal).toEqual([]);
  });

  it("shows strict review routing only for a frozen automatic supervised dispatch", async () => {
    await mapper.mapNotification({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: "turn-current" } } });

    const current = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "autoApprovalReview/strictReviewRequired",
      params: { threadId: "codex-thread", turnId: "turn-current", startedAtMs: 1, nativeDetail: "do not expose" },
    });
    expect(current).toEqual([]);
    mapper.setApprovalReviewVisible(true);
    const automatic = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "autoApprovalReview/strictReviewRequired",
      params: { threadId: "codex-thread", turnId: "turn-current", startedAtMs: 2, nativeDetail: "do not expose" },
    });
    expect(automatic.map((mapped) => mapped.event)).toEqual([expect.objectContaining({
      type: "system",
      subtype: "approval.review.manual-required",
      message: "Manual approval is required before Codex can continue.",
    })]);
    expect(automatic.map((mapped) => mapped.event).at(0)).not.toHaveProperty("permissionRequest");
    expect(automatic.map((mapped) => mapped.event).at(0)).not.toHaveProperty("nativeDetail");
    const stale = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "autoApprovalReview/strictReviewRequired",
      params: { threadId: "codex-thread", turnId: "turn-old", startedAtMs: 3 },
    });
    expect(stale).toEqual([]);
  });

  it("rejects a failed attempt's stale automatic review after its retry starts", async () => {
    await mapper.mapNotification({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: "turn-failed" } } });
    mapper.setApprovalReviewVisible(true);
    await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "codex-thread", turn: { id: "turn-failed", status: "failed" } },
    });
    await mapper.mapNotification({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: "turn-retry" } } });

    const stale = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "autoApprovalReview/strictReviewRequired",
      params: { threadId: "codex-thread", turnId: "turn-failed", startedAtMs: 1 },
    });
    const retry = await mapper.mapNotification({
      jsonrpc: "2.0",
      method: "autoApprovalReview/strictReviewRequired",
      params: { threadId: "codex-thread", turnId: "turn-retry", startedAtMs: 2 },
    });

    expect(stale).toEqual([]);
    expect(retry.map((mapped) => mapped.event)).toEqual([expect.objectContaining({
      type: "system",
      subtype: "approval.review.manual-required",
    })]);
  });

  it("suppresses native review events for a frozen Full Access dispatch", async () => {
    await mapper.mapNotification({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: "turn-full" } } });

    expect(await mapper.mapNotification({
      jsonrpc: "2.0", method: "item/autoApprovalReview/started",
      params: { threadId: "codex-thread", turnId: "turn-full", startedAtMs: 1, reviewId: "review-full", review: { status: "inProgress" } },
    })).toEqual([]);
    expect(await mapper.mapNotification({
      jsonrpc: "2.0", method: "autoApprovalReview/strictReviewRequired",
      params: { threadId: "codex-thread", turnId: "turn-full", startedAtMs: 1 },
    })).toEqual([]);
  });
});

describe("CodexEventMapper context compaction", () => {
  // Captured from codex-cli 0.162.1 answering thread/compact/start.
  const THREAD_ID = "01a127c0-01fb-7d73-a557-336b7a522db0";
  const TURN_ID = "01a127c0-16de-72d2-89be-c76c72fdfcf7";
  const ITEM_ID = "01a127c0-1740-7572-9f5e-e983904efa3c";
  const turnStarted = { method: "turn/started", params: { threadId: THREAD_ID, turn: { id: TURN_ID, rootTurnId: TURN_ID, items: [], itemsView: "notLoaded", status: "inProgress", error: null, startedAt: 1791668262, completedAt: null, durationMs: null } } };
  const compactionStarted = { method: "item/started", params: { item: { type: "contextCompaction", id: ITEM_ID }, threadId: THREAD_ID, turnId: TURN_ID, startedAtMs: 1791668262720 } };
  const tokenUsage = { method: "thread/tokenUsage/updated", params: { threadId: THREAD_ID, turnId: TURN_ID, tokenUsage: { total: { totalTokens: 26093, inputTokens: 26088, cachedInputTokens: 8320, cacheWriteInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0 }, last: { totalTokens: 18189, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 }, modelContextWindow: 258400 } } };
  const rateLimits = { method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex", limitName: null, normalModelSlug: null, primary: { usedPercent: 83, windowDurationMins: 10080, resetsAt: 1791969915 }, secondary: null, credits: { hasCredits: true, unlimited: false, balance: "62089.9843550000" }, individualLimit: null, spendControlReached: null, planType: "pro", rateLimitReachedType: null } } };
  const compactionCompleted = { method: "item/completed", params: { item: { type: "contextCompaction", id: ITEM_ID }, threadId: THREAD_ID, turnId: TURN_ID, completedAtMs: 1791668264633 } };
  const turnCompleted = (status: string) => ({ method: "turn/completed", params: { threadId: THREAD_ID, turn: { id: TURN_ID, rootTurnId: TURN_ID, items: [], itemsView: "notLoaded", status, error: null, startedAt: 1791668262, completedAt: 1791668264, durationMs: 2128 } } });
  const compacting = (active: boolean) => ({ type: "compacting", threadId: "test-thread", active });

  let mapper: CodexEventMapper;
  const eventsOf = async (notification: unknown) => (await mapper.mapNotification(notification)).map(({ event }) => event);

  beforeEach(async () => {
    mapper = new CodexEventMapper("test-thread", THREAD_ID);
    await eventsOf(turnStarted);
  });

  it("maps a compaction start to Compacting active", async () => {
    expect(await mapper.mapNotificationWithDisposition(compactionStarted)).toMatchObject({ events: [{ event: compacting(true) }], disposition: { kind: "mapped" } });
  });

  it("maps the matching compaction completion to Compacting inactive", async () => {
    await eventsOf(compactionStarted);
    expect(await eventsOf(compactionCompleted)).toEqual([compacting(false)]);
  });

  it("orders the captured compaction turn as Compacting true, false, then turnComplete", async () => {
    const events: Awaited<ReturnType<typeof eventsOf>> = [];
    for (const notification of [compactionStarted, tokenUsage, rateLimits, compactionCompleted, turnCompleted("completed")]) {
      events.push(...await eventsOf(notification));
    }
    const lifecycle = events.filter(({ type }) => type !== "contextEstimate");
    expect(lifecycle.map(({ type }) => type)).toEqual(["compacting", "compacting", "turnComplete"]);
    expect(lifecycle.slice(0, 2)).toEqual([compacting(true), compacting(false)]);
  });

  it("does not repeat Compacting for a duplicate start", async () => {
    await eventsOf(compactionStarted);
    expect(await eventsOf(compactionStarted)).toEqual([]);
  });

  it("ignores a completion with no matching start", async () => {
    expect(await mapper.mapNotificationWithDisposition(compactionCompleted)).toEqual({ events: [], disposition: { kind: "ignored-with-reason", reason: "item-has-no-transcript-projection" } });
  });

  it("closes an open compaction before the turn completes", async () => {
    await eventsOf(compactionStarted);
    const events = await eventsOf(turnCompleted("completed"));
    expect(events.map(({ type }) => type)).toEqual(["compacting", "turnComplete"]);
    expect(events[0]).toEqual(compacting(false));
  });

  it.each(["interrupted", "failed"])("closes an open compaction when the turn is %s", async (status) => {
    await eventsOf(compactionStarted);
    expect((await eventsOf(turnCompleted(status)))[0]).toEqual(compacting(false));
    await eventsOf(turnStarted);
    expect(await eventsOf(compactionCompleted)).toEqual([]);
  });

  it("keeps a child thread's compaction silent", async () => {
    await eventsOf({ method: "item/started", params: { threadId: THREAD_ID, item: { type: "collabAgentToolCall", id: "spawn-1", tool: "spawnAgent" } } });
    await eventsOf({ method: "item/completed", params: { threadId: THREAD_ID, item: { type: "collabAgentToolCall", id: "spawn-1", tool: "spawnAgent", receiverThreadIds: ["child-1"] } } });
    await eventsOf({ method: "turn/started", params: { threadId: "child-1", turn: { id: "child-turn-1" } } });
    const notifications = [
      { method: "item/started", params: { threadId: "child-1", turnId: "child-turn-1", item: { type: "contextCompaction", id: "child-compaction" } } },
      { method: "item/completed", params: { threadId: "child-1", turnId: "child-turn-1", item: { type: "contextCompaction", id: "child-compaction" } } },
    ];
    const events: Awaited<ReturnType<typeof eventsOf>> = [];
    for (const notification of notifications) events.push(...await eventsOf(notification));
    expect(events).toEqual([]);
    expect((await eventsOf(turnCompleted("completed"))).map(({ type }) => type)).toEqual(["turnComplete"]);
  });
});
