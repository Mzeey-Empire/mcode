import "reflect-metadata";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { PersistenceScope } from "../../../../runtime/persistence/persistence-scope.js";
import { agentStorageTestWriter, closeAgentStorageTestDatabases, openAgentStorageTestDatabase } from "../../__tests__/agent-storage-fixture.js";
import { AgentResources } from "../../composition/agent-resources.js";
import { CanonicalAgentStore } from "../../canonical/canonical-agent-store.js";
import { CanonicalAgentBoundary } from "../../canonical/canonical-agent-boundary.js";
import { CanonicalAgentWriterClient } from "../../canonical/canonical-agent-writer-client.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { ThreadStartupRepo } from "../../../thread-startup/persistence/thread-startup-repo.js";
import { AttachmentService } from "../../../attachments/storage/attachment-service.js";
import { HandoffStorage } from "../../../handoff/persistence/handoff-storage.js";
import { MessageRepo } from "../../conversation/persistence/message-repo.js";
import { MessageStore } from "../../conversation/persistence/message-store.js";
import { ToolCallRecordRepo } from "../../tools/persistence/tool-call-record-repo.js";
import { ParentAssistantTextCheckpointService } from "../../turns/parent-assistant-text-checkpoint-service.js";
import { TurnRecoveryService } from "../turn-recovery-service.js";
import { TurnResumeScheduleStore } from "../turn-resume-schedule-store.js";
import { TurnResumeScheduler } from "../turn-resume-scheduler.js";

const threadId = "effect-resume-thread";
const turnId = "effect-limited-turn";
const executionId = "00000000-0000-4000-8000-000000000015";
const now = "2026-10-11T12:00:00.000Z";
const input = (milliseconds = 1_000) => ({ threadId, turnId, at: new Date(milliseconds).toISOString() });
const savedRow = { threadId, turnId, executionId, runAt: "1970-01-01T00:00:01.000Z", createdAt: "1970-01-01T00:00:00.000Z" };
const runner = { run: runBoundary, start: startBoundary };

describe("TurnResumeScheduler with the agent layer's Effect clock", () => {
  let db: Database;
  let store: TurnResumeScheduleStore;
  let recovery: TurnRecoveryService;
  let persistence: PersistenceScope;
  let firedAt: number[];
  let sink: CanonicalAgentStore;
  let messages: MessageStore;

  beforeEach(async () => {
    db = openAgentStorageTestDatabase();
    const writer = agentStorageTestWriter(db);
    await writer.whenReady();
    vi.stubEnv("MCODE_DATA_DIR", NodePath.dirname(db.filename));
    db.prepare("INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("effect-resume-workspace", "Resume", NodePath.dirname(db.filename), now, now);
    db.prepare("INSERT INTO threads (id, workspace_id, title, branch, provider, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(threadId, "effect-resume-workspace", "Resume", "main", "codex", "interrupted", now, now);
    sink = new CanonicalAgentStore(db, () => {});
    messages = new MessageStore(db);
    sink.startParentTurn({ thread: { id: threadId, workspaceId: "effect-resume-workspace", providerId: "codex", createdAt: now },
      turnId, executionId, permissionMode: "supervised", providerIdentities: [],
      projectUserMessage: () => messages.create(threadId, "user", "Finish the task", 1) });
    sink.finishParentTurn({ threadId, turnId, executionId, providerId: "codex", providerIdentities: [], outcome: "interrupted",
      error: "Usage limit reached", ending: { cause: "usage_limit", usageLimit: { resetsAt: now, limitType: "five_hour" } },
      projectTurn: () => ({ message: null, narrative: [] }) });
    const provider = { maxInputCharactersPerTurn: 100_000,
      descriptor: { capabilities: [{ name: "session-resume", support: "unsupported" as const }] } };
    recovery = new TurnRecoveryService(new CanonicalAgentBoundary(db, writer, new CanonicalAgentWriterClient(writer), () => {}),
      new ThreadRepo(db, writer), new AttachmentService(), new ParentAssistantTextCheckpointService(db, writer),
      new ThreadStartupRepo(db, writer), new MessageRepo(db, writer),
      { resolve: () => provider, resolveAll: () => [provider], shutdown: async () => {} },
      new ToolCallRecordRepo(db, writer), HandoffStorage.forTesting({ mcodeDirFn: () => NodePath.dirname(db.filename) }));
    store = new TurnResumeScheduleStore(db, writer);
    persistence = new PersistenceScope();
    firedAt = [];
  });

  afterEach(async () => {
    await persistence.close();
    await closeAgentStorageTestDatabases();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function withScheduler(test: (scheduler: TurnResumeScheduler, scope: Scope.Closeable) => Effect.Effect<void>): Promise<void> {
    return runBoundary(Effect.scoped(Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
      const context = yield* Layer.buildWithScope(AgentResources.layer(null), scope);
      const resources = yield* Effect.provide(AgentResources, context);
      const tasks = resources.resumeScheduler(runner, persistence);
      const scheduler = new TurnResumeScheduler(store, recovery, async (command) => {
        firedAt.push(tasks.clock.now());
        if (!command.sourceTurnId) throw new Error("Resume requires an attempt identity");
        sink.startParentTurn({ thread: { id: threadId, workspaceId: "effect-resume-workspace", providerId: "codex", createdAt: now },
          turnId: command.sourceTurnId, executionId: NodeCrypto.randomUUID(), permissionMode: "supervised", providerIdentities: [],
          retryOfExecutionId: command.retryOfExecutionId,
          projectUserMessage: () => messages.create(threadId, "user", command.content, 2) });
      }, () => {}, tasks.clock, tasks);
      yield* test(scheduler, scope);
    })).pipe(Effect.provide(TestClock.layer())));
  }

  it("fires at the due millisecond and not one millisecond before", async () => {
    await withScheduler((scheduler) => Effect.gen(function* () {
      yield* Effect.promise(() => scheduler.schedule(input()));
      yield* TestClock.adjust(999);
      expect(firedAt).toEqual([]);
      yield* TestClock.adjust(1);
      yield* Effect.promise(() => scheduler.shutdown());
      expect(firedAt).toEqual([1_000]);
      expect(store.get(threadId)).toBeNull();
    }));
  });

  it("replaces the old timer and fires only the new deadline", async () => {
    await withScheduler((scheduler) => Effect.gen(function* () {
      yield* Effect.promise(() => scheduler.schedule(input()));
      yield* Effect.promise(() => scheduler.schedule(input(2_000)));
      const sleeps = yield* TestClock.testClockWith((clock) => Effect.sync(() => clock.stateUnsafe().sleeps.length));
      expect(sleeps).toBe(1);
      yield* TestClock.adjust(1_000);
      expect(firedAt).toEqual([]);
      expect(store.get(threadId)?.runAt).toBe("1970-01-01T00:00:02.000Z");
      yield* TestClock.adjust(1_000);
      yield* Effect.promise(() => scheduler.shutdown());
      expect(firedAt).toEqual([2_000]);
    }));
  });

  it("cancels pending timers on layer disposal without deleting their rows", async () => {
    await withScheduler((scheduler, scope) => Effect.gen(function* () {
      yield* Effect.promise(() => scheduler.schedule(input()));
      yield* Scope.close(scope, Exit.void);
      yield* TestClock.adjust(2_000);
      expect(firedAt).toEqual([]);
      expect(store.get(threadId)).toEqual(savedRow);
      const sleeps = yield* TestClock.testClockWith((clock) => Effect.sync(() => clock.stateUnsafe().sleeps.length));
      expect(sleeps).toBe(0);
    }));
  });

  it("cancels a firing blocked on the writer and restores its row before disposal completes", async () => {
    await withScheduler((scheduler, scope) => Effect.gen(function* () {
      yield* Effect.promise(() => scheduler.schedule(input()));
      const writer = agentStorageTestWriter(db);
      const execute = writer.execute.bind(writer);
      const blocked = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      vi.spyOn(writer, "execute").mockImplementation(async (operation, value) => {
        if (operation.name === "turnResumeSchedule.delete") {
          entered.resolve();
          await blocked.promise;
        }
        return execute(operation, value);
      });
      yield* TestClock.adjust(1_000);
      yield* Effect.promise(() => entered.promise);
      const closing = runBoundary(Scope.close(scope, Exit.void));
      blocked.resolve();
      yield* Effect.promise(() => closing);
      yield* TestClock.adjust(10_000);
      expect(firedAt).toEqual([]);
      expect(store.get(threadId)).toEqual(savedRow);
    }));
  });
});
