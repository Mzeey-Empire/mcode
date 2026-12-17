import "reflect-metadata";
import { afterEach, describe, it, expect, beforeEach, vi } from "vitest";
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { openAgentStorageTestDatabase as openMemoryDatabase, agentStorageTestWriter, closeAgentStorageTestDatabases } from "../../../__tests__/agent-storage-fixture.js";
import { MessageRepo } from "../../persistence/message-repo.js";
import { ToolCallRecordRepo } from "../../../tools/persistence/tool-call-record-repo.js";
import { ThoughtSegmentRepo } from "../persistence/thought-segment-repo.js";
import { HookExecutionRepo } from "../../../events/persistence/hook-execution-repo.js";
import { NarrativeStore } from "../narrative-store.js";
import { NarrativeRecoveryDelta } from "../../../turns/narrative-recovery-delta.js";
import { NarrativeTurnState } from "../narrative-turn-state.js";
import { ApprovalReceiptStore } from "../../../approvals/approval-receipt-store.js";
import { ACTIVE_TURN_WRITE_BATCH_LIMITS } from "../../../../../runtime/persistence/sqlite/bounded-write-batches.js";
import { PARENT_ASSISTANT_TEXT_RETAINED_LIMITS } from "../../../turns/parent-assistant-text-checkpoint-service.js";
import { createCanonicalSubagentPresentation, encodeCanonicalSubagentDetailTarget, encodeSubagentAliasDetailTarget } from "@mcode/contracts/models/tool-call-record";

/** Seed a workspace + thread so message/record foreign keys are satisfied. */
function seedThread(db: Database): string {
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run("ws-1", "Test", "/tmp/test", now, now);
  db.prepare(
    "INSERT INTO threads (id, workspace_id, title, branch, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("thread-1", "ws-1", "Test thread", "main", now, now);
  return "thread-1";
}

function insertMessage(
  db: Database,
  id: string,
  role: string,
  content: string,
  sequence: number,
): void {
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO messages (id, thread_id, role, content, timestamp, sequence) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(id, "thread-1", role, content, now, sequence);
}

function detailCursor(entry: ReturnType<NarrativeStore["load"]>[number]) {
  return {
    sequence: entry.sequence,
    sortOrder: entry.sortOrder,
    kind: entry.kind,
    id: entry.kind === "assistantMessage" ? entry.messageId : entry.record.id,
  };
}

function narrativeEntryIdentity(entry: ReturnType<NarrativeStore["load"]>[number]): string {
  return entry.kind === "assistantMessage" ? `assistant:${entry.messageId}` : `${entry.kind}:${entry.record.id}`;
}

interface CapturedStatement {
  sql: string;
  parameters: SQLQueryBindings[];
}

function traceStatements(db: Database, captured: CapturedStatement[]): Database {
  return new Proxy(db, {
    get(target, property) {
      if (property !== "prepare") {
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (sql: string) => {
        const statement = target.prepare(sql);
        return new Proxy(statement, {
          get(statementTarget, statementProperty) {
            const value = Reflect.get(statementTarget, statementProperty);
            if (statementProperty !== "all" && statementProperty !== "get" && statementProperty !== "values") {
              return typeof value === "function" ? value.bind(statementTarget) : value;
            }
            return (...parameters: SQLQueryBindings[]) => {
              captured.push({ sql, parameters });
              return value.call(statementTarget, ...parameters);
            };
          },
        });
      };
    },
  }) as Database;
}

afterEach(closeAgentStorageTestDatabases);

describe("NarrativeStore delegate_task persistence", () => {
  it.each(["mcp__mcode__delegate_task", "mcp:mcode/delegate_task"])(
    "labels a persisted %s row with the task title",
    async (toolName) => {
      let persistedInputSummary: string | undefined;
      const store = new NarrativeStore(
        {} as MessageRepo,
        {
          bulkCreate: (records: Array<{ inputSummary?: string }>) => {
            persistedInputSummary = records[0]?.inputSummary;
          },
        } as unknown as ToolCallRecordRepo,
        { bulkCreate: () => undefined } as unknown as ThoughtSegmentRepo,
        { bulkCreate: () => undefined } as unknown as HookExecutionRepo,
      );
      store.beginTurn("thread-1");
      store.resetTurnCounters("thread-1");
      store.bufferToolCall("thread-1", {
        toolCallId: "delegate",
        toolName,
        toolInput: {
          clientRequestId: "request-1",
          title: "Audit the parser",
          prompt: "Read every parser file and report each unchecked branch.",
          providerId: "codex",
          modelId: "gpt-6.1-sol",
          isolation: "shared",
        },
      });

      await store.persistNarrative("thread-1", "m1", "done", "completed");

      expect(persistedInputSummary).toBe("Audit the parser");
    },
  );
});

describe("NarrativeStore Move/Rename persistence sanitization", () => {
  it.each(["Move", "rEnAmE"])(
    "passes only bounded source and destination paths to persistence for %s",
    async (toolName) => {
      let persistedInputSummary: string | undefined;
      const store = new NarrativeStore(
        {} as MessageRepo,
        {
          bulkCreate: (records: Array<{ inputSummary?: string }>) => {
            persistedInputSummary = records[0]?.inputSummary;
          },
        } as unknown as ToolCallRecordRepo,
        { bulkCreate: () => undefined } as unknown as ThoughtSegmentRepo,
        { bulkCreate: () => undefined } as unknown as HookExecutionRepo,
      );
      store.beginTurn("thread-1");
      store.resetTurnCounters("thread-1");
      store.bufferToolCall("thread-1", {
        toolCallId: `file-${toolName}`,
        toolName,
        toolInput: {
          oldPath: "src/old.ts",
          path: "src/new.ts",
          beforeText: "SECRET_BEFORE",
          afterText: "SECRET_AFTER",
        },
      });

      await store.persistNarrative("thread-1", "m1", "done", "completed");

      expect(persistedInputSummary).toBe("src/old.ts -> src/new.ts");
      expect(persistedInputSummary?.length).toBeLessThanOrEqual(200);
      expect(persistedInputSummary).not.toContain("SECRET_BEFORE");
      expect(persistedInputSummary).not.toContain("SECRET_AFTER");
    },
  );
});

describe("NarrativeStore sub-agent identity persistence", () => {
  it("captures bounded model and reasoning metadata only from Agent input", () => {
    const store = new NarrativeStore(
      {} as MessageRepo,
      { bulkCreate: () => undefined } as unknown as ToolCallRecordRepo,
      { bulkCreate: () => undefined } as unknown as ThoughtSegmentRepo,
      { bulkCreate: () => undefined } as unknown as HookExecutionRepo,
    );
    store.beginTurn("thread-1");
    store.resetTurnCounters("thread-1");

    store.bufferToolCall("thread-1", {
      toolCallId: "agent",
      toolName: "Agent",
      toolInput: { model: "gpt-5.3-codex", reasoningEffort: "high" },
    });
    store.bufferToolCall("thread-1", {
      toolCallId: "read",
      toolName: "Read",
      toolInput: { model: "must-not-inherit", reasoningEffort: "low" },
    });
    store.bufferToolCall("thread-1", {
      toolCallId: "oversized",
      toolName: "Agent",
      toolInput: { model: "x".repeat(129), reasoningEffort: "y".repeat(129) },
    });

    expect(store.getBufferedToolCalls("thread-1").map(({ model, reasoningEffort }) => ({
      model,
      reasoningEffort,
    }))).toEqual([
      { model: "gpt-5.3-codex", reasoningEffort: "high" },
      { model: undefined, reasoningEffort: undefined },
      { model: undefined, reasoningEffort: undefined },
    ]);
  });

  it("keeps the subject recorded for a subagent when a later update carries none of its own", () => {
    const store = new NarrativeStore(
      {} as MessageRepo,
      { bulkCreate: () => undefined } as unknown as ToolCallRecordRepo,
      { bulkCreate: () => undefined } as unknown as ThoughtSegmentRepo,
      { bulkCreate: () => undefined } as unknown as HookExecutionRepo,
    );
    store.beginTurn("thread-1");
    store.resetTurnCounters("thread-1");

    store.bufferToolCall("thread-1", {
      toolCallId: "agent", toolName: "Agent", kind: "subagent", subject: { description: "Review security" },
      toolInput: { description: "Review security" },
    });
    store.bufferToolCall("thread-1", {
      toolCallId: "agent", toolName: "Agent", kind: "subagent", subject: {}, toolInput: { model: "gpt-5.3-codex" },
    });

    expect(store.getBufferedToolCalls("thread-1").map(({ kind, subject }) => ({ kind, subject }))).toEqual([
      { kind: "subagent", subject: { description: "Review security" } },
    ]);
  });

  it("completes a Claude call named before its input streamed, keeping the supervised phase", () => {
    const store = new NarrativeStore(
      {} as MessageRepo,
      { bulkCreate: () => undefined } as unknown as ToolCallRecordRepo,
      { bulkCreate: () => undefined } as unknown as ThoughtSegmentRepo,
      { bulkCreate: () => undefined } as unknown as HookExecutionRepo,
    );
    store.beginTurn("thread-1");
    store.resetTurnCounters("thread-1");

    store.bufferToolCall("thread-1", { toolCallId: "bash", toolName: "Bash", kind: "shell", subject: {}, toolInput: {} });
    store.bufferToolCall("thread-1", {
      toolCallId: "bash", toolName: "Bash", kind: "shell", subject: { command: "bun run lint" },
      toolInput: { command: "bun run lint" }, status: "running", phase: "queued",
    });

    expect(store.getBufferedToolCalls("thread-1").map(({ toolCallId, subject, phase, _rawToolInput }) => ({ toolCallId, subject, phase, _rawToolInput }))).toEqual([
      { toolCallId: "bash", subject: { command: "bun run lint" }, phase: "queued", _rawToolInput: { command: "bun run lint" } },
    ]);
  });

  it("persists a bounded logical-agent key only for Codex spawnAgent input", () => {
    const store = new NarrativeStore(
      {} as MessageRepo,
      { bulkCreate: () => undefined } as unknown as ToolCallRecordRepo,
      { bulkCreate: () => undefined } as unknown as ThoughtSegmentRepo,
      { bulkCreate: () => undefined } as unknown as HookExecutionRepo,
    );
    store.beginTurn("thread-1");
    store.resetTurnCounters("thread-1");

    store.bufferToolCall("thread-1", {
      toolCallId: "codex",
      toolName: "Agent",
      toolInput: {
        codexCollabKind: "spawnAgent",
        agentPath: "/root/explorer",
      },
    });
    store.bufferToolCall("thread-1", {
      toolCallId: "other-provider",
      toolName: "Agent",
      toolInput: { agentPath: "/root/explorer" },
    });
    store.bufferToolCall("thread-1", {
      toolCallId: "oversized",
      toolName: "Agent",
      toolInput: {
        codexCollabKind: "spawnAgent",
        agentPath: `/${"x".repeat(300)}`,
      },
    });

    expect(store.getBufferedToolCalls("thread-1").map((item) => item.providerAgentKey)).toEqual([
      "/root/explorer",
      undefined,
      undefined,
    ]);
  });

  it("persists bounded explicit identity separately from delegated task text", async () => {
    let persisted: Array<{ displayName?: string; inputSummary?: string; subagentIdentityKey?: string }> = [];
    const store = new NarrativeStore(
      {} as MessageRepo,
      {
        bulkCreate: (records: Array<{ displayName?: string; inputSummary?: string; subagentIdentityKey?: string }>) => {
          persisted = records;
        },
      } as unknown as ToolCallRecordRepo,
      { bulkCreate: () => undefined } as unknown as ThoughtSegmentRepo,
      { bulkCreate: () => undefined } as unknown as HookExecutionRepo,
    );
    store.beginTurn("thread-1");
    store.resetTurnCounters("thread-1");
    store.bufferToolCall("thread-1", {
      toolCallId: "agent-1",
      toolName: "Agent",
      toolInput: {
        nativeThreadId: "native-agent-1",
        agentPath: `/root/${"x".repeat(120)}`,
        description: "Inspect private task details",
      },
    });

    await store.persistNarrative("thread-1", "m1", "done", "completed");

    expect(persisted[0]?.displayName).toHaveLength(96);
    expect(persisted[0]?.displayName?.endsWith("…")).toBe(true);
    expect(persisted[0]?.displayName).not.toContain("Inspect private task details");
    expect(persisted[0]?.inputSummary).toContain("Inspect private task details");
    expect(persisted[0]?.subagentIdentityKey)
      .toBe(encodeSubagentAliasDetailTarget("native-agent-1"));
  });

  it("persists a canonical target supplied with a late Agent result", async () => {
    let persisted: Array<{ subagentIdentityKey?: string }> = [];
    const store = new NarrativeStore(
      {} as MessageRepo,
      {
        bulkCreate: (records: Array<{ subagentIdentityKey?: string }>) => {
          persisted = records;
        },
      } as unknown as ToolCallRecordRepo,
      { bulkCreate: () => undefined } as unknown as ThoughtSegmentRepo,
      { bulkCreate: () => undefined } as unknown as HookExecutionRepo,
    );
    store.beginTurn("thread-1");
    store.resetTurnCounters("thread-1");
    store.bufferToolCall("thread-1", {
      toolCallId: "agent-1",
      toolName: "Agent",
      toolInput: { codexCollabKind: "spawnAgent", agentPath: "/root/worker" },
    });

    store.updateBufferedToolCallOutput(
      "thread-1",
      "agent-1",
      "done",
      false,
      undefined,
      undefined,
      createCanonicalSubagentPresentation(
        { codexCollabKind: "spawnAgent", agentPath: "/root/worker" },
        "agent-1",
        "thread:codex-child:worker",
      ),
    );
    await store.persistNarrative("thread-1", "m1", "done", "completed");

    expect(persisted[0]?.subagentIdentityKey)
      .toBe(encodeCanonicalSubagentDetailTarget("thread:codex-child:worker"));
  });

  it("does not promote prompt or description to display identity", () => {
    const store = new NarrativeStore(
      {} as MessageRepo,
      { bulkCreate: () => undefined } as unknown as ToolCallRecordRepo,
      { bulkCreate: () => undefined } as unknown as ThoughtSegmentRepo,
      { bulkCreate: () => undefined } as unknown as HookExecutionRepo,
    );
    store.beginTurn("thread-1");
    store.resetTurnCounters("thread-1");
    store.bufferToolCall("thread-1", {
      toolCallId: "agent-1",
      toolName: "Agent",
      toolInput: { prompt: "Private prompt", description: "Private task" },
    });

    expect(store.getBufferedToolCalls("thread-1")[0]?.displayName).toBeUndefined();
  });

  it("projects late provider metadata onto an existing Agent row", () => {
    const store = new NarrativeStore(
      {} as MessageRepo,
      { bulkCreate: () => undefined } as unknown as ToolCallRecordRepo,
      { bulkCreate: () => undefined } as unknown as ThoughtSegmentRepo,
      { bulkCreate: () => undefined } as unknown as HookExecutionRepo,
    );
    store.beginTurn("thread-1");
    store.resetTurnCounters("thread-1");
    store.bufferToolCall("thread-1", {
      toolCallId: "agent-1",
      toolName: "Agent",
      toolInput: {
        codexCollabKind: "spawnAgent",
        agentPath: "/root/subagent",
        model: "gpt-initial",
      },
    });

    store.bufferToolCall("thread-1", {
      toolCallId: "agent-1",
      toolName: "Agent",
      toolInput: {
        agentName: "Hubble",
        model: "gpt-5.6-luna",
        reasoningEffort: "low",
      },
    });

    expect(store.getBufferedToolCalls("thread-1")).toEqual([
      expect.objectContaining({
        displayName: "Hubble",
        providerAgentKey: "/root/subagent",
        model: "gpt-5.6-luna",
        reasoningEffort: "low",
      }),
    ]);
  });

  it("projects late provider metadata after the Agent row completes", () => {
    const store = new NarrativeStore(
      {} as MessageRepo,
      { bulkCreate: () => undefined } as unknown as ToolCallRecordRepo,
      { bulkCreate: () => undefined } as unknown as ThoughtSegmentRepo,
      { bulkCreate: () => undefined } as unknown as HookExecutionRepo,
    );
    store.beginTurn("thread-1");
    store.resetTurnCounters("thread-1");
    store.bufferToolCall("thread-1", {
      toolCallId: "agent-1",
      toolName: "Agent",
      toolInput: { codexCollabKind: "spawnAgent", receiverThreadIds: ["child-1"] },
    });
    store.updateBufferedToolCallOutput("thread-1", "agent-1", "done", false);

    store.bufferToolCall("thread-1", {
      toolCallId: "agent-1",
      toolName: "Agent",
      toolInput: {
        agentName: "Hubble",
        model: "gpt-5.6-luna",
        reasoningEffort: "low",
      },
    });

    expect(store.getBufferedToolCalls("thread-1")).toEqual([
      expect.objectContaining({
        status: "completed",
        displayName: "Hubble",
        model: "gpt-5.6-luna",
        reasoningEffort: "low",
      }),
    ]);
  });
});

describe("NarrativeStore.load (read seam)", () => {
  let db: Database;
  let store: NarrativeStore;

  beforeEach(() => {
    db = openMemoryDatabase();
    seedThread(db);
    store = new NarrativeStore(
      new MessageRepo(db, agentStorageTestWriter(db)),
      new ToolCallRecordRepo(db, agentStorageTestWriter(db)),
      new ThoughtSegmentRepo(db, agentStorageTestWriter(db)),
      new HookExecutionRepo(db, agentStorageTestWriter(db)),
      db,
    );
  });

  it("loads receipts between tool rows, including across a detail cursor", async () => {
    insertMessage(db, "m1", "assistant", "Done", 1);
    await new ToolCallRecordRepo(db, agentStorageTestWriter(db)).bulkCreate([
      { toolCallId: "before", messageId: "m1", toolName: "Bash", inputSummary: "before", outputSummary: "ok", status: "completed", sortOrder: 0 },
      { toolCallId: "after", messageId: "m1", toolName: "Bash", inputSummary: "after", outputSummary: "ok", status: "completed", sortOrder: 2 },
    ]);
    new ApprovalReceiptStore(db).create({ id: "decision", message_id: "m1", tool_call_id: "before", kind: "command",
      subject_label: "bun run lint", outcome: { status: "auto_denied", reason: "unreadable" }, origin: null,
      decided_at: "2026-10-10T10:00:00Z", sort_order: 1 });
    expect(store.load("thread-1").map(narrativeEntryIdentity)).toEqual(["toolCall:before", "approval:decision", "toolCall:after", "assistant:m1"]);
    expect(store.load("thread-1", { detail: { after: { sequence: 1, sortOrder: 1, kind: "approval", id: "decision" } } })
      .map(narrativeEntryIdentity)).toEqual(["toolCall:after", "assistant:m1"]);
    expect(store.listApprovals("m1")[0]?.outcome).toEqual({ status: "auto_denied", reason: "unreadable" });
  });

  it("reloads a background call's flag so its late end is not read as the turn's", async () => {
    insertMessage(db, "m1", "assistant", "Started", 1);
    const tools = new ToolCallRecordRepo(db, agentStorageTestWriter(db));
    await tools.bulkCreate([
      { toolCallId: "agent", messageId: "m1", toolName: "Agent", inputSummary: "survey", outputSummary: "done",
        status: "completed", background: true, sortOrder: 0 },
      { toolCallId: "read", messageId: "m1", toolName: "Read", inputSummary: "a", outputSummary: "ok",
        status: "completed", sortOrder: 1 },
    ]);
    const records = store.load("thread-1").flatMap((entry) => entry.kind === "toolCall" ? [entry.record] : []);
    expect(records.map((record) => [record.id, record.background])).toEqual([["agent", true], ["read", undefined]]);
    expect(tools.listByMessage("m1").map((record) => record.background)).toEqual([true, undefined]);
  });

  it("loads only Agent trees through indexed links and isolates other threads", () => {
    insertMessage(db, "m1", "assistant", "", 1);
    insertMessage(db, "m2", "assistant", "", 2);
    db.prepare("UPDATE messages SET provider = 'devin', outcome = 'cancelled' WHERE id = 'm2'").run();
    const insert = db.prepare(`INSERT INTO tool_call_records
      (id, message_id, tool_name, parent_tool_call_id, input_summary, output_summary, status, sort_order, started_at)
      VALUES (?, ?, ?, ?, '', '', 'completed', ?, '2026-10-10T10:00:00.000Z')`);
    db.transaction(() => {
      for (let index = 0; index < 200; index++) {
        insert.run(`unrelated-${index}`, "m1", "Read", null, index);
      }
      insert.run("agent", "m1", "Agent", null, 201);
      insert.run("nested-agent", "m2", "Agent", "agent", 202);
      insert.run("step", "m2", "Read", "nested-agent", 203);
      insert.run("grandchild", "m2", "Read", "step", 204);
    })();
    db.prepare(`INSERT INTO threads (id, workspace_id, title, branch, created_at, updated_at)
      SELECT 'other', workspace_id, title, branch, created_at, updated_at FROM threads WHERE id = 'thread-1'`).run();
    db.prepare(`INSERT INTO messages (id, thread_id, role, content, timestamp, sequence)
      VALUES ('foreign', 'other', 'assistant', '', '2026-10-10T10:00:00.000Z', 1)`).run();
    insert.run("foreign-agent", "foreign", "Agent", null, 0);
    insert.run("foreign-step", "foreign", "Read", "agent", 1);
    const captured: CapturedStatement[] = [];
    const traced = new NarrativeStore(
      new MessageRepo(db, agentStorageTestWriter(db)), new ToolCallRecordRepo(db, agentStorageTestWriter(db)),
      new ThoughtSegmentRepo(db, agentStorageTestWriter(db)), new HookExecutionRepo(db, agentStorageTestWriter(db)),
      traceStatements(db, captured),
    );
    const calls = traced.loadSubagentCalls("thread-1");
    expect(calls.map((call) => call.toolCallId)).toEqual(["agent", "nested-agent", "step", "grandchild"]);
    expect(calls.slice(1).map((call) => [call.provider, call.parentStopped])).toEqual([
      ["devin", true], ["devin", true], ["devin", true],
    ]);
    expect(captured).toHaveLength(1);
    const statement = captured[0]!;
    const plan = db.prepare<{ detail: string }, SQLQueryBindings[]>(`EXPLAIN QUERY PLAN ${statement.sql}`)
      .all(...statement.parameters).map((row) => row.detail).join("\n");
    expect(plan).toContain("idx_messages_thread");
    expect(plan).toContain("idx_tool_call_records_message_sort_order_id");
    expect(plan).toContain("idx_tool_call_records_parent");
    expect(plan).not.toMatch(/SCAN (tool|child|owner)\b/);
  });

  it("overlays live Agent calls without losing persisted ownership", () => {
    insertMessage(db, "m1", "assistant", "", 1);
    db.prepare("UPDATE messages SET provider = 'devin', outcome = 'cancelled' WHERE id = 'm1'").run();
    db.prepare(`INSERT INTO tool_call_records
      (id, message_id, tool_name, input_summary, output_summary, status, sort_order, started_at)
      VALUES ('agent', 'm1', 'Agent', '', '', 'running', 0, '2026-10-10T10:00:00.000Z')`).run();
    store.beginTurn("thread-1");
    store.bufferToolCall("thread-1", { toolCallId: "agent", toolName: "Agent", toolInput: { prompt: "Live task" } });
    store.bufferToolCall("thread-1", { toolCallId: "step", toolName: "Read", toolInput: {}, parentToolCallId: "agent" });
    expect(store.hasSubagentCalls("thread-1")).toBe(true);
    expect(store.loadSubagentCalls("thread-1").map((call) => [call.toolCallId, call.messageId, call.provider, call.parentStopped])).toEqual([
      ["agent", "m1", "devin", true], ["step", "", null, false],
    ]);
  });

  it("returns one list interleaved by (sequence, sortOrder), final response as the message body", async () => {
    // One assistant message: preamble narration (0), tool call (1), hook (2),
    // final-response segment (3). The body must surface at sortOrder 3.
    insertMessage(db, "m1", "assistant", "Final answer text.", 1);
    await new ThoughtSegmentRepo(db, agentStorageTestWriter(db)).bulkCreate([
      { messageId: "m1", text: "Let me look.", startedAt: "t", endedAt: "t", sortOrder: 0 },
      { messageId: "m1", text: "Final answer text.", startedAt: "t", endedAt: "t", sortOrder: 3, isFinalResponse: 1 },
    ]);
    await new ToolCallRecordRepo(db, agentStorageTestWriter(db)).bulkCreate([
      { messageId: "m1", toolName: "Read", inputSummary: "f.ts", outputSummary: "ok", status: "completed", sortOrder: 1 },
    ]);
    await new HookExecutionRepo(db, agentStorageTestWriter(db)).bulkCreate([
      { messageId: "m1", hookName: "PreToolUse", toolName: "Read", phase: "pre", payload: "{}", durationMs: 1, didBlock: false, startedAt: "t", endedAt: "t", sortOrder: 2 },
    ]);

    const entries = store.load("thread-1");

    expect(entries.map((e) => e.kind)).toEqual([
      "narrationSegment", // sortOrder 0
      "toolCall", // 1
      "hook", // 2
      "assistantMessage", // 3 (final response as body)
    ]);
    const body = entries.find((e) => e.kind === "assistantMessage");
    expect(body && body.kind === "assistantMessage" && body.body).toBe("Final answer text.");
    // The final-response segment is NOT also emitted as a narration row.
    const narrations = entries.filter((e) => e.kind === "narrationSegment");
    expect(narrations).toHaveLength(1);
    expect(narrations[0].kind === "narrationSegment" && narrations[0].record.text).toBe("Let me look.");
  });

  it("orders entries across messages by sequence, and skips user/system messages", async () => {
    insertMessage(db, "u1", "user", "do the thing", 1);
    insertMessage(db, "m1", "assistant", "first answer", 2);
    insertMessage(db, "sys1", "system", "Context compacted", 3);
    insertMessage(db, "m2", "assistant", "second answer", 4);
    const tools = new ToolCallRecordRepo(db, agentStorageTestWriter(db));
    await tools.bulkCreate([
      { messageId: "m1", toolName: "Read", inputSummary: "a", outputSummary: "ok", status: "completed", sortOrder: 0 },
    ]);
    await tools.bulkCreate([
      { messageId: "m2", toolName: "Bash", inputSummary: "ls", outputSummary: "ok", status: "completed", sortOrder: 0 },
    ]);

    const entries = store.load("thread-1");

    // Only assistant narrative; user + system rows excluded.
    expect(entries.every((e) => e.sequence === 2 || e.sequence === 4)).toBe(true);
    // All of message seq=2's entries precede all of seq=4's entries.
    const seqs = entries.map((e) => e.sequence);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    // m1 (seq 2): toolCall then assistantMessage (body sorts last, no final seg → MAX).
    const seq2 = entries.filter((e) => e.sequence === 2);
    expect(seq2.map((e) => e.kind)).toEqual(["toolCall", "assistantMessage"]);
  });

  it("places the assistant body last when there is no final-response segment", async () => {
    insertMessage(db, "m1", "assistant", "answer with no tagged final segment", 1);
    await new ToolCallRecordRepo(db, agentStorageTestWriter(db)).bulkCreate([
      { messageId: "m1", toolName: "Read", inputSummary: "a", outputSummary: "ok", status: "completed", sortOrder: 0 },
      { messageId: "m1", toolName: "Edit", inputSummary: "b", outputSummary: "ok", status: "completed", sortOrder: 1 },
    ]);

    const entries = store.load("thread-1");
    expect(entries.map((e) => e.kind)).toEqual(["toolCall", "toolCall", "assistantMessage"]);
  });

  it("continues a 1,000-detail assistant turn without skips or duplicate rows", async () => {
    insertMessage(db, "m1", "assistant", "Completed answer", 1);
    await new ToolCallRecordRepo(db, agentStorageTestWriter(db)).bulkCreate(Array.from({ length: 1_000 }, (_, sortOrder) => ({
      toolCallId: `tool-${sortOrder.toString().padStart(4, "0")}`,
      messageId: "m1",
      toolName: "Read",
      inputSummary: `input-${sortOrder}`,
      outputSummary: `output-${sortOrder}`,
      status: "completed" as const,
      sortOrder,
    })));

    const seenToolIds: string[] = [];
    let after: { sequence: number; sortOrder: number; kind: "assistantMessage" | "toolCall" | "narrationSegment" | "hook"; id: string } | undefined;
    for (;;) {
      const page = store.load("thread-1", { limit: 1, detail: { limit: 100, after } });
      expect(page).toHaveLength(Math.min(100, 1_001 - seenToolIds.length));
      seenToolIds.push(...page.flatMap((entry) => entry.kind === "toolCall" ? [entry.record.id] : []));
      const last = page.at(-1);
      if (!last || page.length < 100) break;
      after = {
        sequence: last.sequence,
        sortOrder: last.sortOrder,
        kind: last.kind,
        id: last.kind === "assistantMessage" ? last.messageId : last.record.id,
      };
    }

    expect(seenToolIds).toHaveLength(1_000);
    expect(new Set(seenToolIds)).toEqual(new Set(seenToolIds));
    expect(seenToolIds).toEqual(Array.from({ length: 1_000 }, (_, index) => `tool-${index.toString().padStart(4, "0")}`));
  });

  it("continues first, middle, and late windows through equal sort-order ties across every detail kind", () => {
    insertMessage(db, "m1", "assistant", "Final answer", 1);
    db.prepare(`
      INSERT INTO tool_call_records (id, message_id, tool_name, input_summary, output_summary, status, sort_order)
      VALUES (?, 'm1', 'Read', '', '', 'completed', 5)
    `).run("tool-a");
    db.prepare(`
      INSERT INTO tool_call_records (id, message_id, tool_name, input_summary, output_summary, status, sort_order)
      VALUES (?, 'm1', 'Read', '', '', 'completed', 5)
    `).run("tool-b");
    db.prepare(`
      INSERT INTO thought_segments (id, message_id, text, sort_order, is_final_response)
      VALUES ('final-nonzero', 'm1', 'Final answer', 5, 2),
             ('thought-a', 'm1', 'a', 5, 0),
             ('thought-b', 'm1', 'b', 5, 0)
    `).run();
    db.prepare(`
      INSERT INTO hook_executions (id, message_id, hook_name, phase, payload, did_block, sort_order)
      VALUES ('hook-a', 'm1', 'PreToolUse', 'pre', '{}', 0, 5),
             ('hook-b', 'm1', 'PreToolUse', 'pre', '{}', 0, 5)
    `).run();

    const first = store.load("thread-1", { limit: 1, detail: { limit: 3 } });
    const middle = store.load("thread-1", {
      limit: 1,
      detail: { limit: 3, after: detailCursor(first.at(-1)!) },
    });
    const late = store.load("thread-1", {
      limit: 1,
      detail: { limit: 3, after: detailCursor(middle.at(-1)!) },
    });

    expect(first.map(narrativeEntryIdentity)).toEqual([
      "assistant:m1",
      "toolCall:tool-a",
      "toolCall:tool-b",
    ]);
    expect(middle.map(narrativeEntryIdentity)).toEqual([
      "narrationSegment:thought-a",
      "narrationSegment:thought-b",
      "hook:hook-a",
    ]);
    expect(late.map(narrativeEntryIdentity)).toEqual(["hook:hook-b"]);
    expect([...first, ...middle, ...late].map(narrativeEntryIdentity)).toEqual([
      "assistant:m1",
      "toolCall:tool-a",
      "toolCall:tool-b",
      "narrationSegment:thought-a",
      "narrationSegment:thought-b",
      "hook:hook-a",
      "hook:hook-b",
    ]);
  });

  it("uses message-local indexed seeks for first and tied-cursor detail windows", () => {
    insertMessage(db, "m1", "assistant", "Final answer", 1);
    db.prepare(`
      INSERT INTO tool_call_records (id, message_id, tool_name, input_summary, output_summary, status, sort_order)
      VALUES ('tool-a', 'm1', 'Read', '', '', 'completed', 5),
             ('tool-b', 'm1', 'Read', '', '', 'completed', 5)
    `).run();
    db.prepare(`
      INSERT INTO thought_segments (id, message_id, text, sort_order, is_final_response)
      VALUES ('final', 'm1', 'Final answer', 5, 1),
             ('thought-a', 'm1', 'a', 5, 0)
    `).run();
    db.prepare(`
      INSERT INTO hook_executions (id, message_id, hook_name, phase, payload, did_block, sort_order)
      VALUES ('hook-a', 'm1', 'PreToolUse', 'pre', '{}', 0, 5)
    `).run();

    const captured: CapturedStatement[] = [];
    const tracedStore = new NarrativeStore(
      new MessageRepo(db, agentStorageTestWriter(db)),
      new ToolCallRecordRepo(db, agentStorageTestWriter(db)),
      new ThoughtSegmentRepo(db, agentStorageTestWriter(db)),
      new HookExecutionRepo(db, agentStorageTestWriter(db)),
      traceStatements(db, captured),
    );
    const first = tracedStore.load("thread-1", { limit: 1, detail: { limit: 2 } });
    tracedStore.load("thread-1", {
      limit: 1,
      detail: { limit: 50, after: detailCursor(first.at(-1)!) },
    });
    tracedStore.load("thread-1", {
      limit: 1,
      detail: {
        limit: 50,
        after: { sequence: 1, sortOrder: 5, kind: "hook", id: "hook-a" },
      },
    });

    const detailStatements = captured.filter(({ sql }) => (
      sql.includes('from "tool_call_records"')
      || sql.includes('from "thought_segments"')
      || sql.includes('from "hook_executions"')
    ));
    expect(detailStatements).toHaveLength(12);
    const plans = detailStatements.map(({ sql, parameters }) => ({
      sql,
      plan: (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...parameters) as Array<{ detail: string }>)
        .map((row) => row.detail),
    }));
    const allPlanDetails = plans.flatMap(({ plan }) => plan);

    expect(allPlanDetails.some((detail) => detail.includes("idx_tool_call_records_message_sort_order_id"))).toBe(true);
    expect(allPlanDetails.some((detail) => detail.includes("idx_thought_segments_message_final_sort_order_id"))).toBe(true);
    expect(allPlanDetails.some((detail) => detail.includes("idx_thought_segments_final_message_sort_order_id"))).toBe(true);
    expect(allPlanDetails.some((detail) => detail.includes("idx_hook_executions_message_sort_order_id"))).toBe(true);
    expect(allPlanDetails).not.toContain("SCAN tool");
    expect(allPlanDetails).not.toContain("SCAN thought");
    expect(allPlanDetails).not.toContain("SCAN hook");
    expect(allPlanDetails.some((detail) => detail.includes("USE TEMP B-TREE"))).toBe(false);
    const tiedCursorPlans = plans
      .filter(({ sql }) => sql.includes('"sort_order",') && sql.includes('"id") > (?, ?)'))
      .map(({ plan }) => plan);
    expect(tiedCursorPlans).toHaveLength(2);
    for (const tiedCursorPlan of tiedCursorPlans) {
      expect(tiedCursorPlan.some((detail) => detail.includes("(sort_order,id)>(?,?)"))).toBe(true);
    }
  });
});

/**
 * Write-seam integration tests. These drive the NarrativeStore enrichment +
 * classification + persistence methods directly with synthetic events and
 * assert on the persisted rows (via `load` / repos), guarding the six
 * narrative-pipeline traps on the server side. The store is backed by a real
 * in-memory SQLite DB so `persistNarrative` exercises actual bulk inserts.
 */
describe("NarrativeStore write seam (server-side traps)", () => {
  const THREAD = "thread-1";
  const NOW = "2026-08-10T00:00:00.000Z";
  let db: Database;
  let store: NarrativeStore;

  beforeEach(() => {
    db = openMemoryDatabase();
    seedThread(db);
    store = new NarrativeStore(
      new MessageRepo(db, agentStorageTestWriter(db)),
      new ToolCallRecordRepo(db, agentStorageTestWriter(db)),
      new ThoughtSegmentRepo(db, agentStorageTestWriter(db)),
      new HookExecutionRepo(db, agentStorageTestWriter(db)),
      db,
    );
  });

  /** Seed an assistant message row so persistNarrative's FK targets exist. */
  function seedAssistantMessage(id: string, content: string, sequence: number): void {
    insertMessage(db, id, "assistant", content, sequence);
  }

  function toolUse(toolCallId: string, toolName: string, parentToolCallId?: string) {
    return { toolCallId, toolName, toolInput: {}, parentToolCallId };
  }

  it("retains clean long commentary while marking optional recovery lossy", () => {
    const state = new NarrativeTurnState({ threadId: THREAD, turnId: "turn", executionId: "execution" });
    state.beginTurn(THREAD);
    const text = "x".repeat(307200);
    const staged = state.stageNarrationSegment(THREAD, text);
    if (!staged) throw new Error("Expected staged commentary");
    const snapshot = state.recoverySnapshotWithStagedNarration(THREAD, staged);
    const delta = new NarrativeRecoveryDelta();
    const recovery = delta.prepare(snapshot);
    expect(recovery).toMatchObject({ items: [], droppedEventCount: 1 });
    recovery?.acknowledge();
    state.applyStagedNarrationSegment(THREAD, staged);
    expect(state.prepareNarrativePersistence(THREAD, "assistant", "Final answer", "completed").thoughts)
      .toEqual([expect.objectContaining({ text, messageId: "assistant" })]);
  });

  it("emits late Agent identity as data without a repository", () => {
    const state = new NarrativeTurnState(THREAD);
    state.beginTurn(THREAD);
    state.resetTurnCounters(THREAD);
    state.bufferToolCall(THREAD, {
      toolCallId: "late-agent",
      toolName: "Agent",
      toolInput: { codexCollabKind: "spawnAgent", agentPath: "/root/worker" },
    });
    state.prepareNarrativePersistence(THREAD, "m1", "", "completed");
    state.bufferToolCall(THREAD, {
      toolCallId: "late-agent",
      toolName: "Agent",
      toolInput: {
        codexCollabKind: "spawnAgent",
        agentPath: "/root/worker",
        nativeThreadId: "native-late-agent",
      },
    });

    expect(state.takeEffects()).toEqual([{
      kind: "update-subagent-identity",
      toolCallId: "late-agent",
      messageId: "m1",
      identityKey: encodeSubagentAliasDetailTarget("native-late-agent"),
    }]);
  });

  it("leaves a background call's steps running when its turn is saved", () => {
    const state = new NarrativeTurnState(THREAD);
    state.beginTurn(THREAD);
    state.bufferToolCall(THREAD, { toolCallId: "agent", toolName: "Agent", toolInput: { prompt: "Look around" } });
    state.markToolCallBackground(THREAD, "agent");
    state.bufferToolCall(THREAD, { toolCallId: "step", toolName: "Bash", toolInput: { command: "ls" }, parentToolCallId: "agent" });
    state.bufferToolCall(THREAD, { toolCallId: "read", toolName: "Read", toolInput: { file_path: "a.txt" } });
    const persisted = state.prepareNarrativePersistence(THREAD, "m1", "", "completed");
    expect(persisted.toolCalls.map((tool) => [tool.toolCallId, tool.status, tool.completedAt ?? null])).toEqual([
      ["agent", "running", null],
      ["step", "running", null],
      ["read", "completed", expect.any(String)],
    ]);
  });

  it("detaches changed and terminally materialized records from a fork's accepted narrative", () => {
    const accepted = new NarrativeTurnState({ threadId: THREAD, turnId: "turn", executionId: "execution" });
    accepted.beginTurn(THREAD);
    accepted.bufferToolCall(THREAD, {
      toolCallId: "read", toolName: "Read", toolInput: { file_path: "original.txt", options: { keep: true } },
    });
    const before = accepted.terminalSnapshot(THREAD);
    const candidate = accepted.fork();
    candidate.updateBufferedToolCallOutput(THREAD, "read", "candidate output", false, { file_path: "candidate.txt" });
    const persisted = candidate.prepareNarrativePersistence(THREAD, "assistant", "Answer", "completed");
    expect(persisted.toolCalls[0]).toMatchObject({ messageId: "assistant", status: "completed", outputSummary: "candidate output" });
    expect(accepted.terminalSnapshot(THREAD)).toEqual(before);
    expect(accepted.getBufferedToolCalls(THREAD)[0]).toMatchObject({
      messageId: "", status: "running", _rawToolInput: { file_path: "original.txt", options: { keep: true } },
    });
    const recovery = accepted.takeRecoveryChanges(THREAD);
    expect(recovery.items[0]?.record).toMatchObject({ status: "running", input_summary: "original.txt" });
    expect(recovery.discardedItemIds).toEqual([]);
  });

  it("keeps two execution states for the same thread independent", () => {
    const firstExecution = { threadId: THREAD, turnId: "turn-1", executionId: "execution-1" };
    const secondExecution = { threadId: THREAD, turnId: "turn-2", executionId: "execution-2" };
    const first = new NarrativeTurnState(firstExecution);
    const second = new NarrativeTurnState(secondExecution);
    first.beginTurn(THREAD);
    first.resetTurnCounters(THREAD);
    second.beginTurn(THREAD);
    second.resetTurnCounters(THREAD);
    first.openOrExtendThought(THREAD, "First turn");
    first.bufferToolCall(THREAD, toolUse("read-1", "Read"));

    expect(first.recoverySnapshot(THREAD).map((item) => item.record.sort_order)).toEqual([0, 1]);
    expect(first.execution).toEqual(firstExecution);
    expect(second.execution).toEqual(secondExecution);
    expect(() => first.assertExecution(secondExecution)).toThrow("different execution");
    expect(() => first.assertExecution(firstExecution)).not.toThrow();
    expect(second.recoverySnapshot(THREAD)).toEqual([]);
    expect(second.nextSortOrder(THREAD)).toBe(0);
    expect(() => first.bufferToolCall("another-thread", toolUse("read-2", "Read")))
      .toThrow("Narrative turn belongs to thread-1");
    expect(first.getBufferedToolCalls(THREAD)).toHaveLength(1);
  });

  it("keeps the live store's thread adapters independent", () => {
    const otherThread = "thread-2";
    store.beginTurn(THREAD);
    store.resetTurnCounters(THREAD);
    store.beginTurn(otherThread);
    store.resetTurnCounters(otherThread);
    store.bufferToolCall(THREAD, toolUse("read-1", "Read"));

    expect(store.getBufferedToolCalls(otherThread)).toEqual([]);
    expect(store.nextSortOrder(otherThread)).toBe(0);
    expect(store.nextSortOrder(THREAD)).toBe(1);
  });

  it("does not retain empty adapters for completed threads without narrative state", () => {
    for (let index = 0; index < 50; index += 1) {
      const threadId = `completed-thread-${index}`;
      store.updateBufferedToolCallOutput(threadId, "missing-tool", "done", false);
      expect(store.stageNarrationSegment(threadId, "")).toBeNull();
      expect(store.prepareNarrativePersistence(threadId, "m1", "", "completed"))
        .toEqual({ toolCalls: [], thoughts: [], hooks: [] });
      store.clearTurn(threadId);
    }

    expect(Reflect.get(store, "narrativeStates").size).toBe(0);
    store.beginTurn("completed-thread-0");
    store.resetTurnCounters("completed-thread-0");
    store.bufferToolCall("completed-thread-0", toolUse("new-tool", "Read"));
    expect(store.getBufferedToolCalls("completed-thread-0")).toHaveLength(1);
  });

  it("keeps the completed turn's sort counter for late hooks, then resets it on the next turn", () => {
    store.beginTurn(THREAD);
    store.resetTurnCounters(THREAD);
    store.bufferToolCall(THREAD, toolUse("read-1", "Read"));
    store.clearTurn(THREAD);

    expect(store.nextSortOrder(THREAD)).toBe(1);
    store.beginTurn(THREAD);
    store.resetTurnCounters(THREAD);
    expect(store.nextSortOrder(THREAD)).toBe(0);
  });

  it("persists a long active turn in order across bounded transactions", async () => {
    seedAssistantMessage("m1", "done", 1);
    store.beginTurn(THREAD);
    store.resetTurnCounters(THREAD);
    for (let index = 0; index < 130; index++) {
      store.bufferToolCall(THREAD, toolUse(`tool-${index}`, "Read"));
    }

    const result = await store.persistNarrativeBatched(THREAD, "m1", "done", "completed");
    const persisted = new ToolCallRecordRepo(db, agentStorageTestWriter(db)).listByMessage("m1");

    expect(result).toEqual({ toolCallCount: 130 });
    expect(persisted).toHaveLength(130);
    expect(persisted.map((record) => record.id)).toEqual(
      Array.from({ length: 130 }, (_, index) => `tool-${index}`),
    );
  });

  it("keeps recovery records above one write batch in source order", () => {
    store.beginTurn(THREAD);
    store.resetTurnCounters(THREAD);
    const expectedToolIds = Array.from(
      { length: ACTIVE_TURN_WRITE_BATCH_LIMITS.maxRows },
      (_, index) => `tool-${index}`,
    );
    for (const toolCallId of expectedToolIds) {
      store.bufferToolCall(THREAD, toolUse(toolCallId, "Read"));
    }

    expect(store.recoverySnapshot(THREAD).map((item) => item.record.id)).toEqual(expectedToolIds);

    store.beginTurn(THREAD);
    store.resetTurnCounters(THREAD);
    store.openOrExtendThought(THREAD, "x".repeat(ACTIVE_TURN_WRITE_BATCH_LIMITS.maxBytes));

    expect(new NarrativeRecoveryDelta().prepare(store.recoverySnapshot(THREAD)))
      .toMatchObject({ items: [], droppedEventCount: 1 });
  });

  it("keeps mixed live recovery and persisted narrative in the same order", async () => {
    seedAssistantMessage("m1", "Done", 1);
    store.beginTurn(THREAD);
    store.resetTurnCounters(THREAD);
    store.openOrExtendThought(THREAD, "I will check.");
    store.closeOpenThought(THREAD);
    store.bufferToolCall(THREAD, toolUse("agent", "Agent"));
    store.bufferToolCall(THREAD, toolUse("child", "Read", "agent"));
    store.updateBufferedToolCallOutput(THREAD, "child", "Found it", false);
    store.openHook(THREAD, {
      hookName: "AfterTool",
      toolName: "Read",
      phase: "post-tool",
      payload: "{}",
      sortOrder: store.nextSortOrder(THREAD),
    });

    const live = store.recoverySnapshot(THREAD);
    expect(live.map((item) => [item.kind, item.record.sort_order])).toEqual([
      ["narrationSegment", 0],
      ["toolCall", 1],
      ["toolCall", 2],
      ["hook", 3],
    ]);
    expect(live.find((item) => item.kind === "toolCall" && item.record.id === "child"))
      .toMatchObject({ record: { parent_tool_call_id: "agent", output_summary: "Found it" } });

    await store.persistNarrative(THREAD, "m1", "Done", "completed");

    expect(store.load(THREAD)
      .filter((entry) => entry.kind !== "assistantMessage")
      .map((entry) => [entry.kind, entry.sortOrder])).toEqual([
      ["narrationSegment", 0],
      ["toolCall", 1],
      ["toolCall", 2],
      ["hook", 3],
    ]);
  });

  it("keeps clean history when optional recovery exceeds its byte budget", () => {
    store.beginTurn(THREAD);
    store.resetTurnCounters(THREAD);
    store.bufferToolCall(THREAD, {
      toolCallId: "browser-0",
      toolName: "mcp__mcode-browser__browser_act",
      toolInput: { payload: "x".repeat(4_000) },
    });

    expect(Buffer.byteLength(JSON.stringify(store.recoverySnapshot(THREAD)[0]), "utf8"))
      .toBeLessThan(ACTIVE_TURN_WRITE_BATCH_LIMITS.maxBytes);

    const recordCount = Math.floor(PARENT_ASSISTANT_TEXT_RETAINED_LIMITS.maxBytes / 4_000) + 2;
    for (let index = 1; index < recordCount; index += 1) {
      store.bufferToolCall(THREAD, {
        toolCallId: `browser-${index}`,
        toolName: "mcp__mcode-browser__browser_act",
        toolInput: { payload: "x".repeat(4_000) },
      });
    }

    const recovery = new NarrativeRecoveryDelta().prepare(store.recoverySnapshot(THREAD));
    expect(recovery).toMatchObject({ items: [], droppedEventCount: 1 });
    expect(store.terminalSnapshot(THREAD)).toHaveLength(recordCount);
  });

  it("drains a hook that arrives while a bounded narrative write yields", async () => {
    seedAssistantMessage("m1", "done", 1);
    const toolRepo = new ToolCallRecordRepo(db, agentStorageTestWriter(db));
    const hookRepo = new HookExecutionRepo(db, agentStorageTestWriter(db));
    store = new NarrativeStore(
      new MessageRepo(db, agentStorageTestWriter(db)),
      toolRepo,
      new ThoughtSegmentRepo(db, agentStorageTestWriter(db)),
      hookRepo,
    );
    store.beginTurn(THREAD);
    store.resetTurnCounters(THREAD);
    for (let index = 0; index < 65; index++) {
      store.bufferToolCall(THREAD, toolUse(`tool-${index}`, "Read"));
    }
    const originalBulkCreateBatched = toolRepo.bulkCreateBatched.bind(toolRepo);
    vi.spyOn(toolRepo, "bulkCreateBatched").mockImplementation(async (items, limits) => {
      const result = await originalBulkCreateBatched(items, limits);
      store.pushClosedHook(THREAD, {
        id: "late-hook",
        messageId: "",
        hookName: "Stop",
        toolName: null,
        phase: "stop",
        payload: "{}",
        durationMs: 1,
        didBlock: false,
        startedAt: NOW,
        endedAt: NOW,
        sortOrder: 66,
      });
      return result;
    });

    await store.persistNarrativeBatched(THREAD, "m1", "done", "completed");

    expect(hookRepo.listByMessage("m1").map((hook) => hook.id)).toEqual(["late-hook"]);
  });

  it("keeps non-strict bounded persistence best-effort after a repository failure", async () => {
    seedAssistantMessage("m1", "done", 1);
    const toolRepo = new ToolCallRecordRepo(db, agentStorageTestWriter(db));
    vi.spyOn(toolRepo, "bulkCreateBatched").mockRejectedValue(new Error("disk unavailable"));
    store = new NarrativeStore(
      new MessageRepo(db, agentStorageTestWriter(db)),
      toolRepo,
      new ThoughtSegmentRepo(db, agentStorageTestWriter(db)),
      new HookExecutionRepo(db, agentStorageTestWriter(db)),
    );
    store.beginTurn(THREAD);
    store.resetTurnCounters(THREAD);
    store.bufferToolCall(THREAD, toolUse("tool-1", "Read"));

    await expect(
      store.persistNarrativeBatched(THREAD, "m1", "done", "completed"),
    ).resolves.toEqual({ toolCallCount: 1 });
  });

  describe("Trap 1: parent_tool_use_id is authoritative for parallel sub-agents", () => {
    it("attributes each child to its SDK-supplied parent across 4 parallel Agents", () => {
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);

      // Four Agents dispatched in parallel; the stack ends [a1,a2,a3,a4].
      for (const id of ["a1", "a2", "a3", "a4"]) {
        store.bufferToolCall(THREAD, toolUse(id, "Agent"));
      }
      // Each child carries its own SDK parent_tool_use_id. The naive LIFO peek
      // would clump them all under a4; the SDK value must win instead.
      store.bufferToolCall(THREAD, toolUse("c1", "Read", "a1"));
      store.bufferToolCall(THREAD, toolUse("c2", "Read", "a2"));
      store.bufferToolCall(THREAD, toolUse("c3", "Read", "a3"));
      store.bufferToolCall(THREAD, toolUse("c4", "Read", "a4"));

      const byId = new Map(
        store.getBufferedToolCalls(THREAD).map((b) => [b.toolCallId, b.parentToolCallId]),
      );
      expect(byId.get("c1")).toBe("a1");
      expect(byId.get("c2")).toBe("a2");
      expect(byId.get("c3")).toBe("a3");
      expect(byId.get("c4")).toBe("a4");
      // Agent rows without an explicit provider parent remain top-level.
      expect(byId.get("a1")).toBeUndefined();
    });

    it("persists explicit nested Agent parents without stack-parenting other Agents", async () => {
      seedAssistantMessage("m1", "", 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.bufferToolCall(THREAD, {
        ...toolUse("agent-source", "Agent"),
        toolInput: { agentName: "Explorer" },
      });
      store.bufferToolCall(THREAD, {
        ...toolUse("agent-unparented", "Agent"),
        toolInput: { agentName: "Reviewer" },
      });
      store.bufferToolCall(THREAD, {
        ...toolUse("agent-target", "Agent", "agent-source"),
        toolInput: { agentName: "Implementer" },
      });
      store.bufferToolCall(THREAD, {
        ...toolUse("marker-target", "__McodeSubagentLifecycle", "agent-target"),
        toolInput: {
          lifecycle: "updated",
          sourceAgentName: "Explorer",
          sourceAgentToolCallId: "agent-source",
        },
      });

      await store.persistNarrative(THREAD, "m1", "", "completed");

      const persistedTools = store.load(THREAD)
        .filter((entry) => entry.kind === "toolCall")
        .map((entry) => entry.record);
      const byId = new Map(persistedTools.map((record) => [record.id, record]));
      expect(byId.get("agent-source")?.parent_tool_call_id).toBeNull();
      expect(byId.get("agent-unparented")?.parent_tool_call_id).toBeNull();
      expect(byId.get("agent-target")?.parent_tool_call_id).toBe("agent-source");
      expect(byId.get("marker-target")?.parent_tool_call_id).toBe("agent-target");
    });

    it("reloads parallel provider children with durable exact identities and nesting", async () => {
      seedAssistantMessage("m1", "", 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      const sharedProviderInput = {
        codexCollabKind: "spawnAgent",
        agentPath: "/root/worker",
      };
      store.bufferToolCall(THREAD, {
        toolCallId: "agent-direct",
        toolName: "Agent",
        toolInput: {
          ...sharedProviderInput,
          nativeThreadId: "native-direct",
          description: "Direct child",
        },
      });
      store.bufferToolCall(THREAD, {
        toolCallId: "agent-nested",
        toolName: "Agent",
        parentToolCallId: "agent-direct",
        toolInput: {
          ...sharedProviderInput,
          receiverThreadIds: ["native-nested"],
          description: "Nested child",
        },
      });
      // A repeated dispatch for the same native child must remain one record.
      store.bufferToolCall(THREAD, {
        toolCallId: "agent-direct",
        toolName: "Agent",
        toolInput: { ...sharedProviderInput, nativeThreadId: "native-direct" },
      });

      await store.persistNarrative(THREAD, "m1", "", "completed");

      const reloaded = new ToolCallRecordRepo(db, agentStorageTestWriter(db)).listByMessage("m1")
        .filter((record) => record.tool_name === "Agent");
      expect(reloaded).toHaveLength(2);
      expect(reloaded.map((record) => ({
        id: record.id,
        provider: record.provider_agent_key,
        identity: record.subagent_identity_key,
        parent: record.parent_tool_call_id,
      }))).toEqual([
        {
          id: "agent-direct",
          provider: "/root/worker",
          identity: encodeSubagentAliasDetailTarget("native-direct"),
          parent: null,
        },
        {
          id: "agent-nested",
          provider: "/root/worker",
          identity: encodeSubagentAliasDetailTarget("native-nested"),
          parent: "agent-direct",
        },
      ]);

      const transcript = store.load(THREAD)
        .filter((entry) => entry.kind === "toolCall")
        .map((entry) => entry.record)
        .filter((record) => record.tool_name === "Agent");
      expect(transcript.map((record) => [record.subagent_identity_key, record.parent_tool_call_id])).toEqual([
        [encodeSubagentAliasDetailTarget("native-direct"), null],
        [encodeSubagentAliasDetailTarget("native-nested"), "agent-direct"],
      ]);
    });

    it("persists a Cursor delegation as transcript-unavailable without fabricating a child identity", async () => {
      seedAssistantMessage("m1", "", 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.bufferToolCall(THREAD, {
        toolCallId: "cursor-task",
        toolName: "Agent",
        toolInput: {
          description: "Read the current module",
          prompt: "Inspect the current module without editing files.",
          subagentType: "explore",
          agentId: "cursor-agent-1",
          durationMs: 1_200,
          model: "gpt-5.6-luna",
          subagentProviderName: "Cursor",
        },
      });

      await store.persistNarrative(THREAD, "m1", "", "completed");

      expect(new ToolCallRecordRepo(db, agentStorageTestWriter(db)).listByMessage("m1")[0]).toMatchObject({
        id: "cursor-task",
        subagent_identity_key: null,
        subagent_provider_name: "Cursor",
        subagent_prompt: "Inspect the current module without editing files.",
        subagent_type: "explore",
        subagent_agent_id: "cursor-agent-1",
        subagent_duration_ms: 1_200,
        model: "gpt-5.6-luna",
      });
    });

    it("backfills an exact identity when Agent enrichment arrives after the row is persisted", async () => {
      seedAssistantMessage("m1", "", 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.bufferToolCall(THREAD, {
        toolCallId: "late-agent",
        toolName: "Agent",
        toolInput: {
          codexCollabKind: "spawnAgent",
          agentPath: "/root/worker",
        },
      });

      await store.persistNarrative(THREAD, "m1", "", "completed");
      expect(new ToolCallRecordRepo(db, agentStorageTestWriter(db)).listByMessage("m1")[0]?.subagent_identity_key).toBeNull();

      store.bufferToolCall(THREAD, {
        toolCallId: "late-agent",
        toolName: "Agent",
        toolInput: {
          codexCollabKind: "spawnAgent",
          agentPath: "/root/worker",
          nativeThreadId: "native-late-agent",
        },
      });

      await expect.poll(() => new ToolCallRecordRepo(db, agentStorageTestWriter(db)).listByMessage("m1")[0]?.subagent_identity_key)
        .toBe(encodeSubagentAliasDetailTarget("native-late-agent"));
    });

    it.each(["claude", "cursor", "devin", undefined] as const)("falls back to the only running Agent when %s omits the parent", (providerId) => {
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.bufferToolCall(THREAD, toolUse("solo", "Agent"));

      // No explicit parentToolCallId; exactly one Agent is running.
      expect(store.getCurrentParentToolCallId(THREAD, providerId)).toBe("solo");
      const childParent = store.bufferToolCall(THREAD, toolUse("child", "Read"), providerId);
      expect(childParent).toBe("solo");
    });

    it.each(["copilot", "opencode"] as const)("keeps %s parent tools top-level while an Agent runs", async (providerId) => {
      seedAssistantMessage("m1", "", 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.bufferToolCall(THREAD, toolUse("solo", "Agent"), providerId);

      expect(store.getCurrentParentToolCallId(THREAD, providerId)).toBeUndefined();
      expect(store.bufferToolCall(THREAD, toolUse("parent-read", "Read"), providerId)).toBeUndefined();
      expect(store.bufferToolCall(THREAD, toolUse("child-read", "Read", "solo"), providerId)).toBe("solo");
      expect(store.getBufferedToolCalls(THREAD).map((tool) => [tool.toolCallId, tool.parentToolCallId])).toEqual([
        ["solo", undefined], ["parent-read", undefined], ["child-read", "solo"],
      ]);

      await store.persistNarrative(THREAD, "m1", "", "completed");
      expect(new ToolCallRecordRepo(db, agentStorageTestWriter(db)).listByMessage("m1")
        .map((tool) => [tool.id, tool.parent_tool_call_id])).toEqual([
        ["solo", null], ["parent-read", null], ["child-read", "solo"],
      ]);
    });

    it("replaces an inferred duplicate parent with explicit provider attribution and retains it", async () => {
      seedAssistantMessage("m1", "", 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.bufferToolCall(THREAD, toolUse("agent-a", "Agent"));
      expect(store.bufferToolCall(THREAD, toolUse("child-x", "Read"), "claude")).toBe("agent-a");

      store.bufferToolCall(THREAD, toolUse("agent-b", "Agent"));
      expect(store.bufferToolCall(THREAD, toolUse("child-x", "Read", "agent-b"), "claude")).toBe("agent-b");

      store.updateBufferedToolCallOutput(THREAD, "agent-b", "done", false);
      expect(store.bufferToolCall(THREAD, toolUse("child-x", "Read"), "claude")).toBe("agent-b");
      store.updateBufferedToolCallOutput(THREAD, "child-x", "read", false);
      await store.persistNarrative(THREAD, "m1", "", "completed");

      const persistedChild = store.load(THREAD)
        .find((entry) => entry.kind === "toolCall" && entry.record.id === "child-x");
      expect(persistedChild?.kind).toBe("toolCall");
      if (persistedChild?.kind === "toolCall") {
        expect(persistedChild.record.parent_tool_call_id).toBe("agent-b");
      }
    });

    it("returns undefined when two Agents are running (ambiguous fallback)", () => {
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.bufferToolCall(THREAD, toolUse("a1", "Agent"));
      store.bufferToolCall(THREAD, toolUse("a2", "Agent"));

      expect(store.getCurrentParentToolCallId(THREAD, "claude")).toBeUndefined();
      const childParent = store.bufferToolCall(THREAD, toolUse("child", "Read"), "claude");
      expect(childParent).toBeUndefined();
    });
  });

  describe("Trap 2: agentCallStack lifecycle", () => {
    it("does NOT clear the stack on openOrExtendThought (textDelta analogue)", () => {
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.bufferToolCall(THREAD, toolUse("solo", "Agent"));

      // A sub-agent streams text mid-flight; the fallback parent must survive.
      store.openOrExtendThought(THREAD, "thinking out loud");
      expect(store.getCurrentParentToolCallId(THREAD, "claude")).toBe("solo");
      expect(store.bufferToolCall(THREAD, toolUse("child", "Read"), "claude")).toBe("solo");
    });

    it("pops the Agent from the stack on its toolResult", () => {
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.bufferToolCall(THREAD, toolUse("solo", "Agent"));
      expect(store.getCurrentParentToolCallId(THREAD, "claude")).toBe("solo");

      store.updateBufferedToolCallOutput(THREAD, "solo", "done", false);
      // Agent finished → no running Agent → coordinator tools do not inherit it.
      expect(store.getCurrentParentToolCallId(THREAD, "claude")).toBeUndefined();
    });

    it("persists tool output truncation metadata", async () => {
      seedAssistantMessage("m1", "", 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.bufferToolCall(THREAD, toolUse("tc-1", "Bash"));

      store.updateBufferedToolCallOutput(THREAD, "tc-1", "preview", false, undefined, {
        outputTruncated: true,
        outputTotalBytes: 300_000,
        outputArtifactPath: "C:\\mcode\\artifacts\\tool-output\\thread\\tool.txt",
        exitCode: 1,
      });
      await store.persistNarrative(THREAD, "m1", "", "completed");

      const tools = new ToolCallRecordRepo(db, agentStorageTestWriter(db)).listByMessage("m1");
      expect(tools[0].output_truncated).toBe(1);
      expect(tools[0].output_total_bytes).toBe(300_000);
      expect(tools[0].output_artifact_path).toBe("C:\\mcode\\artifacts\\tool-output\\thread\\tool.txt");
      expect(tools[0].exit_code).toBe(1);
    });

    it("clears the whole stack on the final Message event", () => {
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.bufferToolCall(THREAD, toolUse("a1", "Agent"));
      store.bufferToolCall(THREAD, toolUse("a2", "Agent"));

      store.clearAgentStackOnMessage(THREAD);
      expect(store.getCurrentParentToolCallId(THREAD, "claude")).toBeUndefined();
    });
  });

  describe("Trap 3 (server analogue): buffers reset at beginTurn, survive through persist", () => {
    it("resets buffered tool calls on a fresh beginTurn", () => {
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.bufferToolCall(THREAD, toolUse("tc-1", "Read"));
      expect(store.getBufferedToolCalls(THREAD)).toHaveLength(1);

      // New turn starts → previous trail cleared.
      store.beginTurn(THREAD);
      expect(store.getBufferedToolCalls(THREAD)).toHaveLength(0);
    });

    it("keeps buffers populated through persistNarrative until clearTurn", async () => {
      seedAssistantMessage("m1", "final body", 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.bufferToolCall(THREAD, toolUse("tc-1", "Read"));

      const result = await store.persistNarrative(THREAD, "m1", "final body", "completed");
      expect(result.toolCallCount).toBe(1);
      // Buffers are NOT cleared by persistNarrative.
      expect(store.getBufferedToolCalls(THREAD)).toHaveLength(1);

      store.clearTurn(THREAD);
      expect(store.getBufferedToolCalls(THREAD)).toHaveLength(0);
    });

    it("merges sparse duplicate ToolUse details without adding a second row", () => {
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.bufferToolCall(THREAD, {
        toolCallId: "cmd-1",
        toolName: "command_execution",
        toolInput: {},
      });
      store.bufferToolCall(THREAD, {
        toolCallId: "cmd-1",
        toolName: "command_execution",
        toolInput: { command: "echo hi" },
      });

      const calls = store.getBufferedToolCalls(THREAD);
      expect(calls).toHaveLength(1);
      expect(calls[0]._rawToolInput).toEqual({ command: "echo hi" });
    });

    it("persists Codex commands beyond the old 200-character JSON summary", async () => {
      const command = `pwsh -Command "${"Write-Output long-command;".repeat(20)}"`;
      seedAssistantMessage("m1", "done", 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.bufferToolCall(THREAD, {
        toolCallId: "cmd-1",
        toolName: "command_execution",
        toolInput: { command },
      });

      await store.persistNarrative(THREAD, "m1", "done", "completed");

      const [record] = new ToolCallRecordRepo(db, agentStorageTestWriter(db)).listByMessage("m1");
      expect(command.length).toBeGreaterThan(200);
      expect(record.input_summary).toBe(command);
    });

    it("summarizes Claude's Windows PowerShell tool as its plain command", async () => {
      seedAssistantMessage("m1", "done", 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.bufferToolCall(THREAD, {
        toolCallId: "ps-1",
        toolName: "PowerShell",
        toolInput: { command: "node -e \"console.log('lint ok')\"", description: "Run node script", timeout: 60000 },
      });

      await store.persistNarrative(THREAD, "m1", "done", "completed");

      const [record] = new ToolCallRecordRepo(db, agentStorageTestWriter(db)).listByMessage("m1");
      expect(record.input_summary).toBe("node -e \"console.log('lint ok')\"");
    });

    it("persists a Codex file change as its paths, not truncated JSON", async () => {
      const path = "F:\\dev\\worktrees\\t3\\mcode\\t3-49c74bf1\\.dev\\fixture-repo\\README.md";
      seedAssistantMessage("m1", "done", 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.bufferToolCall(THREAD, {
        toolCallId: "fc-1",
        toolName: "file_change",
        toolInput: { files: path, changes: [{ path, kind: { type: "update", move_path: null } }] },
      });

      await store.persistNarrative(THREAD, "m1", "done", "completed");

      const [record] = new ToolCallRecordRepo(db, agentStorageTestWriter(db)).listByMessage("m1");
      expect(record.input_summary).toBe(path);
    });

  });

  describe("Classification precedence + is_final_response safety net", () => {
    it("drops the open thought when the boundary reports a final response (tool-free turn)", async () => {
      seedAssistantMessage("m1", "Tool-free final answer", 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.openOrExtendThought(THREAD, "Tool-free final answer");
      // end_turn-style boundary means final response, so drop it.
      store.dropOpenThought(THREAD);

      await store.persistNarrative(THREAD, "m1", "Tool-free final answer", "completed");
      expect(new ThoughtSegmentRepo(db, agentStorageTestWriter(db)).listByMessage("m1")).toHaveLength(0);
    });

    it("moves an open thought out of the narrative buffer for final-response ownership transfer", () => {
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.openOrExtendThought(THREAD, "Tool-free final answer");

      const text = store.takeOpenThought(THREAD);

      expect(text).toBe("Tool-free final answer");
      expect(store.hasBufferedNarrative(THREAD)).toBe(false);
    });

    it("persists preamble as a thought when the boundary reports tool_use (non-final)", async () => {
      seedAssistantMessage("m1", "", 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.openOrExtendThought(THREAD, "Let me check that file.");
      // tool_use stop_reason means preamble.
      store.closeOpenThought(THREAD);
      store.bufferToolCall(THREAD, toolUse("tc-read", "Read"));

      await store.persistNarrative(THREAD, "m1", "", "completed");
      const thoughts = new ThoughtSegmentRepo(db, agentStorageTestWriter(db)).listByMessage("m1");
      expect(thoughts).toHaveLength(1);
      expect(thoughts[0].text).toBe("Let me check that file.");
      expect(thoughts[0].is_final_response ?? 0).toBe(0);
    });

    it("tags the tail thought is_final_response via suffix-match when text equals the body", async () => {
      const body = "FULL USER-FACING REPLY";
      seedAssistantMessage("m1", body, 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.openOrExtendThought(THREAD, body);
      // No boundary fired (older/reconnect path) → suffix-match must catch it.
      await store.persistNarrative(THREAD, "m1", body, "completed");

      const thoughts = new ThoughtSegmentRepo(db, agentStorageTestWriter(db)).listByMessage("m1");
      expect(thoughts).toHaveLength(1);
      expect(thoughts[0].is_final_response).toBe(1);
      // load() surfaces the body as assistantMessage, not a duplicate narration.
      const entries = store.load(THREAD);
      expect(entries.filter((e) => e.kind === "narrationSegment")).toHaveLength(0);
      const msg = entries.find((e) => e.kind === "assistantMessage");
      expect(msg && msg.kind === "assistantMessage" && msg.body).toBe(body);
    });

    it("orders a preamble thought before its following tool call via the shared sort counter", async () => {
      seedAssistantMessage("m1", "", 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.openOrExtendThought(THREAD, "I will read.");
      // The ToolUse handler closes the open thought before buffering the call,
      // so the thought sorts strictly before it (sort 0 < 1).
      store.closeOpenThought(THREAD);
      store.bufferToolCall(THREAD, toolUse("tc-1", "Read"));
      store.openOrExtendThought(THREAD, "Now respond.");

      await store.persistNarrative(THREAD, "m1", "", "completed");
      const thoughts = new ThoughtSegmentRepo(db, agentStorageTestWriter(db)).listByMessage("m1");
      const tools = new ToolCallRecordRepo(db, agentStorageTestWriter(db)).listByMessage("m1");
      expect(thoughts.map((t) => [t.text, t.sort_order])).toEqual([
        ["I will read.", 0],
        ["Now respond.", 2],
      ]);
      expect(tools[0].sort_order).toBe(1);
    });
  });

  describe("Reasoning segments", () => {
    function reasoning(delta: string, reasoningItemId?: string, done?: boolean) {
      return {
        type: "reasoningDelta" as const, threadId: THREAD, delta,
        ...(reasoningItemId ? { reasoningItemId } : {}), ...(done ? { done } : {}),
      };
    }

    it("round-trips reasoning between two tools with kind reasoning", async () => {
      seedAssistantMessage("m1", "Done.", 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.bufferToolCall(THREAD, toolUse("tc-1", "Read"));
      store.openOrExtendReasoning(THREAD, reasoning("Weighing the ", "rs_1"));
      store.openOrExtendReasoning(THREAD, reasoning("options.", "rs_1"));
      store.closeOpenThought(THREAD);
      store.bufferToolCall(THREAD, toolUse("tc-2", "Grep"));

      await store.persistNarrative(THREAD, "m1", "Done.", "completed");

      const thoughts = new ThoughtSegmentRepo(db, agentStorageTestWriter(db)).listByMessage("m1");
      expect(thoughts.map((t) => [t.text, t.kind, t.sort_order, t.is_final_response])).toEqual([
        ["Weighing the options.", "reasoning", 1, 0],
      ]);
      expect(store.load(THREAD).map((entry) => entry.kind === "narrationSegment"
        ? `${entry.kind}:${entry.record.kind}` : entry.kind)).toEqual([
        "toolCall", "narrationSegment:reasoning", "toolCall", "assistantMessage",
      ]);
    });

    it("never marks reasoning as the final response, even when its text equals the body", async () => {
      const body = "FULL USER-FACING REPLY";
      seedAssistantMessage("m1", body, 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.openOrExtendReasoning(THREAD, reasoning(body));

      await store.persistNarrative(THREAD, "m1", body, "completed");

      const thoughts = new ThoughtSegmentRepo(db, agentStorageTestWriter(db)).listByMessage("m1");
      expect(thoughts.map((t) => [t.text, t.kind, t.is_final_response])).toEqual([[body, "reasoning", 0]]);
    });

    it("keeps reasoning out of a final boundary's promoted text", () => {
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.openOrExtendReasoning(THREAD, reasoning("Private chain"));

      const settlement = store.settleAssistantTextItem(THREAD, {
        type: "assistantMessageBoundary", threadId: THREAD, isFinalResponse: true,
      });

      expect(settlement).toEqual({ kind: "promoted", text: "" });
      expect(store.hasBufferedNarrative(THREAD)).toBe(true);
    });

    it("splits narration and reasoning into separate segments in arrival order", async () => {
      seedAssistantMessage("m1", "", 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.openOrExtendThought(THREAD, "I will check.");
      store.openOrExtendReasoning(THREAD, reasoning("ok"));
      store.openOrExtendThought(THREAD, "Checked.");

      await store.persistNarrative(THREAD, "m1", "", "completed");

      const thoughts = new ThoughtSegmentRepo(db, agentStorageTestWriter(db)).listByMessage("m1");
      expect(thoughts.map((t) => [t.text, t.kind, t.sort_order])).toEqual([
        ["I will check.", "narration", 0],
        ["ok", "reasoning", 1],
        ["Checked.", "narration", 2],
      ]);
    });

    it("closes a block on done and ignores the same block re-delivered afterwards", async () => {
      seedAssistantMessage("m1", "", 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.openOrExtendReasoning(THREAD, reasoning("First", "rs_1"));
      store.openOrExtendReasoning(THREAD, reasoning("", "rs_1", true));
      store.openOrExtendReasoning(THREAD, reasoning("First", "rs_1"));
      store.openOrExtendReasoning(THREAD, reasoning("Second", "rs_2"));

      await store.persistNarrative(THREAD, "m1", "", "completed");

      const thoughts = new ThoughtSegmentRepo(db, agentStorageTestWriter(db)).listByMessage("m1");
      expect(thoughts.map((t) => [t.text, t.kind, t.sort_order])).toEqual([
        ["First", "reasoning", 0],
        ["Second", "reasoning", 1],
      ]);
    });

    it("reads a row written before the kind column as narration", () => {
      seedAssistantMessage("m1", "", 1);
      db.prepare(`INSERT INTO thought_segments (id, message_id, text, started_at, sort_order)
        VALUES ('legacy', 'm1', 'Old narration', '2026-10-10T10:00:00.000Z', 0)`).run();

      const [entry] = store.load(THREAD);

      expect(entry.kind === "narrationSegment" && [entry.record.text, entry.record.kind])
        .toEqual(["Old narration", "narration"]);
    });
  });

  describe("Trap 6: counting data preserved (semantics unchanged)", () => {
    it("persists each Agent's captured lifecycle timestamps through the real repository", async () => {
      seedAssistantMessage("m1", "", 1);
      vi.useFakeTimers();
      try {
        store.beginTurn(THREAD);
        store.resetTurnCounters(THREAD);
        vi.setSystemTime(new Date("2026-07-22T10:00:00.000Z"));
        store.bufferToolCall(THREAD, toolUse("agent-first", "Agent"));
        vi.setSystemTime(new Date("2026-07-22T10:00:05.000Z"));
        store.bufferToolCall(THREAD, toolUse("agent-second", "Agent"));
        vi.setSystemTime(new Date("2026-07-22T10:00:10.000Z"));
        store.bufferToolCall(THREAD, toolUse("agent-settled", "Agent"));
        vi.setSystemTime(new Date("2026-07-22T10:00:20.000Z"));
        store.updateBufferedToolCallOutput(THREAD, "agent-first", "First result", false);
        vi.setSystemTime(new Date("2026-07-22T10:00:50.000Z"));
        store.updateBufferedToolCallOutput(THREAD, "agent-second", "Second result", false);
        vi.setSystemTime(new Date("2026-07-22T10:01:00.000Z"));
        await store.persistNarrative(THREAD, "m1", "", "completed");
      } finally {
        vi.useRealTimers();
      }

      const records = new ToolCallRecordRepo(db, agentStorageTestWriter(db)).listByMessage("m1");
      expect(records.map((record) => ({
        id: record.id,
        startedAt: record.started_at,
        completedAt: record.completed_at,
        durationMs: Date.parse(record.completed_at!) - Date.parse(record.started_at),
      }))).toEqual([
        {
          id: "agent-first",
          startedAt: "2026-07-22T10:00:00.000Z",
          completedAt: "2026-07-22T10:00:20.000Z",
          durationMs: 20_000,
        },
        {
          id: "agent-second",
          startedAt: "2026-07-22T10:00:05.000Z",
          completedAt: "2026-07-22T10:00:50.000Z",
          durationMs: 45_000,
        },
        {
          id: "agent-settled",
          startedAt: "2026-07-22T10:00:10.000Z",
          completedAt: "2026-07-22T10:01:00.000Z",
          durationMs: 50_000,
        },
      ]);
    });

    it("persists every top-level tool call including Agent rows, so step counts are derivable", async () => {
      seedAssistantMessage("m1", "", 1);
      store.beginTurn(THREAD);
      store.resetTurnCounters(THREAD);
      store.bufferToolCall(THREAD, toolUse("r1", "Read"));
      store.bufferToolCall(THREAD, toolUse("r2", "Read"));
      store.bufferToolCall(THREAD, toolUse("r3", "Read"));
      store.bufferToolCall(THREAD, toolUse("ag", "Agent"));

      const { toolCallCount } = await store.persistNarrative(THREAD, "m1", "", "completed");
      expect(toolCallCount).toBe(4);

      const tools = new ToolCallRecordRepo(db, agentStorageTestWriter(db)).listByMessage("m1");
      // All four top-level calls persisted; the Agent is one of the four, not a fifth.
      const topLevel = tools.filter((t) => t.parent_tool_call_id == null);
      expect(topLevel).toHaveLength(4);
      expect(topLevel.filter((t) => t.tool_name === "Agent")).toHaveLength(1);
    });
  });
});
