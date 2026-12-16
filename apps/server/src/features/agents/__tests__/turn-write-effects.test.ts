import "reflect-metadata";
import * as NodePath from "node:path";
import { Effect, Exit, Layer, Result, Scope } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import { expect, it, vi } from "vitest";
import { encodeSubagentAliasDetailTarget } from "@mcode/contracts/models/tool-call-record";
import { createOwnedTestDatabase } from "../../projects/testing/owned-test-database.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";
import { PersistenceOperationError, type PersistenceFailure } from "../../../runtime/persistence/sqlite/database-writer.js";
import { createBackgroundToolkit } from "../../mcode-mcp/toolkits/background-toolkit.js";
import { AgentResources } from "../composition/agent-resources.js";
import { CanonicalAgentStore } from "../canonical/canonical-agent-store.js";
import { MessageStore } from "../conversation/persistence/message-store.js";
import { MessageRepo } from "../conversation/persistence/message-repo.js";
import { ToolCallRecordRepo, type CreateToolCallRecordInput } from "../tools/persistence/tool-call-record-repo.js";
import { HookExecutionRepo, type CreateHookExecutionInput } from "../events/persistence/hook-execution-repo.js";
import { ThoughtSegmentRepo, type CreateThoughtSegmentInput } from "../conversation/narrative/persistence/thought-segment-repo.js";
import { TaskRepo } from "../orchestration/persistence/task-repo.js";
import { ParentAssistantTextCheckpointService } from "../turns/parent-assistant-text-checkpoint-service.js";
import { BackgroundCommandStore } from "../background/background-command-store.js";
import { NarrativeStore } from "../conversation/narrative/narrative-store.js";

const NOW = "2026-12-09T10:00:00.000Z";
const EXECUTION = "00000000-0000-4000-8000-000000002842";

function fixture() {
  const database = createOwnedTestDatabase();
  const persistence = new PersistenceScope();
  const messages = new MessageRepo(database.db, database.writer);
  const tools = new ToolCallRecordRepo(database.db, database.writer);
  const thoughts = new ThoughtSegmentRepo(database.db, database.writer);
  const hooks = new HookExecutionRepo(database.db, database.writer);
  const tasks = new TaskRepo(database.db, database.writer);
  const checkpoints = new ParentAssistantTextCheckpointService(database.db, database.writer, {
    directory: NodePath.join(NodePath.dirname(database.db.filename), "journal"),
  });
  const commands = new BackgroundCommandStore(database.db, database.writer, persistence);
  const narrative = new NarrativeStore(messages, tools, thoughts, hooks, database.db, persistence);
  return { ...database, persistence, messages, tools, thoughts, hooks, tasks, checkpoints, commands, narrative,
    async close() { await persistence.close(); await database.close(); } };
}

async function seed(f: ReturnType<typeof fixture>) {
  const workspace = await new WorkspaceRepo(f.db, f.writer).create("Writes", "turn-write-effects");
  const thread = await new ThreadRepo(f.db, f.writer).create(workspace.id, "Writes", "direct", "main");
  const message = await f.messages.create(thread.id, "assistant", "done", 1);
  return { workspace, thread, message };
}

const tool = { toolCallId: "tool", messageId: "message", toolName: "Read", inputSummary: "file",
  outputSummary: "content", status: "completed", sortOrder: 1 } satisfies CreateToolCallRecordInput;
const thought = { id: "thought", messageId: "message", text: "Thinking", startedAt: NOW,
  endedAt: NOW, sortOrder: 2 } satisfies CreateThoughtSegmentInput;
const hook = { id: "hook", messageId: "message", hookName: "Stop", toolName: null,
  phase: "stop", payload: "{}", durationMs: 1, didBlock: false, startedAt: NOW,
  endedAt: NOW, sortOrder: 3 } satisfies CreateHookExecutionInput;
const chunk = { executionId: EXECUTION, threadId: "thread", turnId: "turn", sequence: 1, text: "text" };
const recovered = { executionId: EXECUTION, threadId: "thread", turnId: "turn",
  firstSequence: 1, lastSequence: 1, text: "text", byteLength: 4 };

it("keeps every turn write lazy and typed while Promise callers retain the original rejection", async () => {
  const f = fixture();
  const cause = new Error("write acknowledgement failed");
  const execute = vi.spyOn(f.writer, "execute").mockRejectedValue(cause);
  try {
    const cases: Array<[string, () => Effect.Effect<unknown, PersistenceFailure>, () => Promise<unknown>]> = [
      ["message.create", () => f.messages.createEffect("thread", "assistant", "done", 1), () => f.messages.create("thread", "assistant", "done", 1)],
      ["message.createSystemNotice", () => f.messages.createSystemNoticeEffect("thread", "notice", 2, { kind: "warning", presentation: "timeline" }), () => f.messages.createSystemNotice("thread", "notice", 2, { kind: "warning", presentation: "timeline" })],
      ["message.replaceKeyedSystemNotice", () => f.messages.replaceKeyedSystemNoticeEffect("thread", "notice", { kind: "warning", presentation: "timeline", noticeKey: "key" }), () => f.messages.replaceKeyedSystemNotice("thread", "notice", { kind: "warning", presentation: "timeline", noticeKey: "key" })],
      ["message.beginNoticeSession", () => f.messages.beginNoticeSessionEffect("thread", "session"), () => f.messages.beginNoticeSession("thread", "session")],
      ["message.createAssistantIdempotent", () => f.messages.createAssistantIdempotentEffect({ id: "message", threadId: "thread", content: "done", sequence: 1 }), () => f.messages.createAssistantIdempotent({ id: "message", threadId: "thread", content: "done", sequence: 1 })],
      ["message.setAssistantOutcome", () => f.messages.setAssistantOutcomeEffect("message", "completed"), () => f.messages.setAssistantOutcome("message", "completed")],
      ["message.publishAssistant", () => f.messages.publishAssistantEffect("message"), () => f.messages.publishAssistant("message")],
      ["message.appendAttachments", () => f.messages.appendAttachmentsEffect("message", []), () => f.messages.appendAttachments("message", [])],
      ["narrative.persistRecovered", () => f.messages.persistRecoveredNarrativeEffect("message", []), () => f.messages.persistRecoveredNarrative("message", [])],
      ["toolCallRecord.create", () => f.tools.createEffect(tool), () => f.tools.create(tool)],
      ["toolCallRecord.bulkCreate", () => f.tools.bulkCreateEffect([tool]), () => f.tools.bulkCreate([tool])],
      ["toolCallRecord.createBoundedBatch", () => f.tools.bulkCreateBatchedEffect([tool]), () => f.tools.bulkCreateBatched([tool])],
      ["toolCallRecord.updateSubagentIdentity", () => f.tools.updateSubagentIdentityEffect("tool", "message", "identity"), () => f.tools.updateSubagentIdentity("tool", "message", "identity")],
      ["thoughtSegment.create", () => f.thoughts.createEffect(thought), () => f.thoughts.create(thought)],
      ["thoughtSegment.bulkCreate", () => f.thoughts.bulkCreateEffect([thought]), () => f.thoughts.bulkCreate([thought])],
      ["thoughtSegment.createBoundedBatch", () => f.thoughts.bulkCreateBatchedEffect([thought]), () => f.thoughts.bulkCreateBatched([thought])],
      ["hookExecution.create", () => f.hooks.createEffect(hook), () => f.hooks.create(hook)],
      ["hookExecution.bulkCreate", () => f.hooks.bulkCreateEffect([hook]), () => f.hooks.bulkCreate([hook])],
      ["hookExecution.createBoundedBatch", () => f.hooks.bulkCreateBatchedEffect([hook]), () => f.hooks.bulkCreateBatched([hook])],
      ["task.upsert", () => f.tasks.upsertEffect("thread", []), () => f.tasks.upsert("thread", [])],
      ["task.upsertGroup", () => f.tasks.upsertGroupEffect("thread", "Tasks", []), () => f.tasks.upsertGroup("thread", "Tasks", [])],
      ["task.appendTask", () => f.tasks.appendTaskEffect("thread", { id: "1", content: "Work", status: "pending" }), () => f.tasks.appendTask("thread", { id: "1", content: "Work", status: "pending" })],
      ["task.updateTask", () => f.tasks.updateTaskEffect("thread", "1", { status: "completed" }), () => f.tasks.updateTask("thread", "1", { status: "completed" })],
      ["task.removeTask", () => f.tasks.removeTaskEffect("thread", "1"), () => f.tasks.removeTask("thread", "1")],
      ["task.delete", () => f.tasks.deleteEffect("thread"), () => f.tasks.delete("thread")],
      ["parentText.appendChunk", () => f.checkpoints.appendChunkEffect([chunk]), () => f.checkpoints.appendChunk([chunk])],
      ["parentText.appendRecoveredChunk", () => f.checkpoints.appendRecoveredChunkEffect(recovered), () => f.checkpoints.appendRecoveredChunk(recovered)],
      ["parentText.reset", () => f.checkpoints.resetEffect(EXECUTION), () => f.checkpoints.reset(EXECUTION)],
      ["parentText.resetForRetry", () => f.checkpoints.resetForRetryEffect(EXECUTION), () => f.checkpoints.resetForRetry(EXECUTION)],
      ["parentText.retire", () => f.checkpoints.retireEffect(EXECUTION), () => f.checkpoints.retire(EXECUTION)],
      ["parentText.retireTerminalCheckpoints", () => f.checkpoints.retireTerminalCheckpointsEffect(), () => f.checkpoints.retireTerminalCheckpoints()],
      ["parentText.importRecoveryJournals", () => f.checkpoints.importRecoveryJournalsEffect(), () => f.checkpoints.importRecoveryJournals()],
      ["backgroundCommand.setAwaited", () => f.commands.setAwaitedEffect("thread", ["tool"], true), () => f.commands.setAwaited("thread", ["tool"], true)],
      ["backgroundCommand.noteRestart", () => f.commands.noteRestartOrphansEffect("thread", ["tool"]), () => f.commands.noteRestartOrphans("thread", ["tool"])],
    ];
    f.checkpoints.recoveryJournal.append([chunk]);
    for (const [operation, program, promise] of cases) {
      const before = execute.mock.calls.length;
      const effect = program();
      expect(execute.mock.calls.length, operation).toBe(before);
      const result = await runBoundary(Effect.result(effect));
      if (!Result.isFailure(result)) throw new Error(`Expected ${operation} to fail`);
      expect(result.failure, operation).toBeInstanceOf(PersistenceOperationError);
      expect(result.failure.operation, operation).toBe(operation);
      expect(result.failure.cause, operation).toBe(cause);
      await expect(promise(), operation).rejects.toBe(cause);
    }
  } finally {
    execute.mockRestore();
    await f.close();
  }
});

it("maps strict and recovered narrative failures back to the writer's original error", async () => {
  const f = fixture();
  try {
    const { thread, message } = await seed(f);
    const cause = new Error("disk unavailable");
    vi.spyOn(f.writer, "execute").mockRejectedValue(cause);
    f.narrative.beginTurn(thread.id);
    f.narrative.bufferToolCall(thread.id, { toolCallId: "strict-tool", toolName: "Read", toolInput: {} });
    await expect(f.narrative.persistNarrative(thread.id, message.id, "done", "completed", { strict: true })).rejects.toBe(cause);
    await expect(f.narrative.persistNarrativeBatched(thread.id, message.id, "done", "completed", { strict: true })).rejects.toBe(cause);
    await expect(f.narrative.persistRecoveredNarrative(message.id, [])).rejects.toBe(cause);
  } finally {
    vi.restoreAllMocks();
    await f.close();
  }
});

it("finishes detached identity writes after the agent layer closes and drains them with persistence", async () => {
  const f = fixture();
  const agentScope = Scope.makeUnsafe();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let closing: Promise<void> | undefined;
  try {
    await runBoundary(Layer.buildWithScope(AgentResources.layer(null), agentScope));
    const { thread, message } = await seed(f);
    f.narrative.beginTurn(thread.id);
    f.narrative.bufferToolCall(thread.id, { toolCallId: "agent", toolName: "Agent",
      toolInput: { codexCollabKind: "spawnAgent", agentPath: "/root/worker" } });
    await f.narrative.persistNarrative(thread.id, message.id, "", "completed");
    const execute = f.writer.execute.bind(f.writer);
    vi.spyOn(f.writer, "execute").mockImplementation(async (operation, input) => {
      if (operation.name === "toolCallRecord.updateSubagentIdentity") {
        entered.resolve();
        await release.promise;
      }
      return execute(operation, input);
    });
    f.narrative.bufferToolCall(thread.id, { toolCallId: "agent", toolName: "Agent",
      toolInput: { codexCollabKind: "spawnAgent", agentPath: "/root/worker", nativeThreadId: "native-worker" } });
    await entered.promise;
    await runBoundary(Scope.close(agentScope, Exit.void));
    expect(f.tools.listByMessage(message.id).map((row) => row.subagent_identity_key)).toEqual([null]);
    let closed = false;
    closing = f.persistence.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);
    release.resolve();
    await closing;
    expect(f.tools.listByMessage(message.id).map((row) => row.subagent_identity_key))
      .toEqual([encodeSubagentAliasDetailTarget("native-worker")]);
  } finally {
    release.resolve();
    await closing;
    vi.restoreAllMocks();
    await runBoundary(Scope.close(agentScope, Exit.void));
    await f.close();
  }
});

it("keeps narrative writes ordered when a thought batch fails", async () => {
  const f = fixture();
  try {
    const { thread, message } = await seed(f);
    f.narrative.beginTurn(thread.id);
    f.narrative.resetTurnCounters(thread.id);
    for (let index = 0; index < 2; index++) {
      f.narrative.bufferToolCall(thread.id, { toolCallId: `tool-${index}`, toolName: "Read", toolInput: {} });
    }
    f.narrative.openOrExtendThought(thread.id, "After tools");
    f.narrative.pushClosedHook(thread.id, { ...hook, messageId: "", sortOrder: 4 });
    const steps: string[] = [];
    const execute = f.writer.execute.bind(f.writer);
    vi.spyOn(f.writer, "execute").mockImplementation(async (operation, input) => {
      steps.push(operation.name);
      if (operation.name === "thoughtSegment.createBoundedBatch") throw new Error("thought batch failed");
      return execute(operation, input);
    });
    await expect(f.narrative.persistNarrativeBatched(thread.id, message.id, "done", "completed"))
      .resolves.toEqual({ toolCallCount: 2 });
    expect(steps.filter((operation, index) => index === 0 || operation !== steps[index - 1]))
      .toEqual(["toolCallRecord.createBoundedBatch", "thoughtSegment.createBoundedBatch", "hookExecution.createBoundedBatch"]);
    expect(f.tools.listByMessage(message.id).map((row) => row.id))
      .toEqual(["tool-0", "tool-1"]);
    expect(f.thoughts.listByMessage(message.id).map((row) => row.text)).toEqual([]);
    expect(f.hooks.listByMessage(message.id).map((row) => row.id)).toEqual(["hook"]);
  } finally {
    vi.restoreAllMocks();
    await f.close();
  }
});

it.each(["running", "completed"])("writes background wait marks after the %s settlement is durable", async (status) => {
  const f = fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    const { workspace, thread } = await seed(f);
    new CanonicalAgentStore(f.db, () => {}).startParentTurn({
      thread: { id: thread.id, workspaceId: workspace.id, providerId: "claude", createdAt: NOW },
      turnId: "turn", executionId: EXECUTION, permissionMode: "full", providerIdentities: [],
      projectUserMessage: () => new MessageStore(f.db).create(thread.id, "user", "start", 2),
    });
    const steps: string[] = [];
    const execute = f.writer.execute.bind(f.writer);
    vi.spyOn(f.writer, "execute").mockImplementation((operation, input) => {
      steps.push(operation.name);
      return execute(operation, input);
    });
    const toolkit = createBackgroundToolkit(f.commands, async () => {
      entered.resolve();
      await release.promise;
      f.db.query("INSERT INTO canonical_agent_items (id, thread_id, turn_id, kind, payload_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run("toolCall:background", thread.id, "turn", "tool-call", JSON.stringify({ projection: "toolCall",
          record: { id: "background", background_kind: "command", background_task_id: "task", input_summary: "build",
            status, started_at: NOW } }), NOW, NOW);
      steps.push("settled");
    });
    const bound = toolkit.bind({ providerId: "claude", sessionId: "session", threadId: thread.id, threadControl: false });
    if (!bound) throw new Error("Expected background toolkit");
    const wait = bound.tools[0];
    if (!wait) throw new Error("Expected background wait tool");
    const pending = wait.call({ taskIds: ["task"], waiting: true },
      { toolCallId: "wait", signal: new AbortController().signal });
    await entered.promise;
    expect(steps).toEqual([]);
    expect(f.commands.list(thread.id)).toEqual([]);
    release.resolve();
    const result = await pending;
    expect(result.isError).not.toBe(true);
    expect(f.commands.list(thread.id).map((command) => ({ status: command.status, awaited: command.awaited })))
      .toEqual([{ status, awaited: status === "running" }]);
    expect(steps).toEqual(status === "running" ? ["settled", "backgroundCommand.setAwaited"] : ["settled"]);
  } finally {
    release.resolve();
    vi.restoreAllMocks();
    await f.close();
  }
});
