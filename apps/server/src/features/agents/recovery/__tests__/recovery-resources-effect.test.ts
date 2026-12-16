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
import { notifyCommittedCanonicalEvents } from "../../canonical/committed-canonical-events.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { ThreadStartupRepo } from "../../../thread-startup/persistence/thread-startup-repo.js";
import { AttachmentService } from "../../../attachments/storage/attachment-service.js";
import { HandoffStorage } from "../../../handoff/persistence/handoff-storage.js";
import { MessageRepo } from "../../conversation/persistence/message-repo.js";
import { MessageStore } from "../../conversation/persistence/message-store.js";
import { ToolCallRecordRepo } from "../../tools/persistence/tool-call-record-repo.js";
import { ParentAssistantTextCheckpointService } from "../../turns/parent-assistant-text-checkpoint-service.js";
import type { SendMessageCommand } from "../../orchestration/agent-service.js";
import { TurnRecoveryService } from "../turn-recovery-service.js";
import { NativeResumeWatch } from "../turn-resume.js";
import { PlannedRestart } from "../planned-restart/index.js";
import { PlannedRestartStore } from "../planned-restart/planned-restart-store.js";

const now = "2026-10-11T12:00:00.000Z";
const runner = { run: runBoundary, start: startBoundary };
const target = { threadId: "recovery-0", turnId: "interrupted-0" };

describe("recovery resources owned by the agent layer", () => {
  let db: Database;
  let sink: CanonicalAgentStore;
  let canonical: CanonicalAgentBoundary;
  let messages: MessageRepo;
  let rows: MessageStore;
  let persistence: PersistenceScope;

  beforeEach(async () => {
    db = openAgentStorageTestDatabase();
    const writer = agentStorageTestWriter(db);
    await writer.whenReady();
    vi.stubEnv("MCODE_DATA_DIR", NodePath.dirname(db.filename));
    db.prepare("INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("recovery-workspace", "Recovery", NodePath.dirname(db.filename), now, now);
    sink = new CanonicalAgentStore(db, notifyCommittedCanonicalEvents);
    canonical = new CanonicalAgentBoundary(db, writer, new CanonicalAgentWriterClient(writer), notifyCommittedCanonicalEvents);
    messages = new MessageRepo(db, writer);
    rows = new MessageStore(db);
    persistence = new PersistenceScope();
    for (let index = 0; index < 6; index++) {
      const threadId = `recovery-${index}`;
      const turnId = `interrupted-${index}`;
      const executionId = NodeCrypto.randomUUID();
      db.prepare("INSERT INTO threads (id, workspace_id, title, branch, provider, status, sdk_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(threadId, "recovery-workspace", "Recovery", "main", "codex", "interrupted", "native-session", now, now);
      sink.startParentTurn({ thread: { id: threadId, workspaceId: "recovery-workspace", providerId: "codex", createdAt: now },
        turnId, executionId, permissionMode: "supervised", providerIdentities: [],
        projectUserMessage: () => rows.create(threadId, "user", "Finish the task", 1) });
      sink.finishParentTurn({ threadId, turnId, executionId, providerId: "codex", providerIdentities: [], outcome: "interrupted",
        ending: { cause: "app_closed" }, projectTurn: () => ({ message: null, narrative: [] }) });
    }
  });

  afterEach(async () => {
    await persistence.close();
    await closeAgentStorageTestDatabases();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function withResources(test: (resources: typeof AgentResources.Service, recovery: TurnRecoveryService, scope: Scope.Closeable) => Effect.Effect<void>): Promise<void> {
    return runBoundary(Effect.scoped(Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
      const context = yield* Layer.buildWithScope(AgentResources.layer(null), scope);
      const resources = yield* Effect.provide(AgentResources, context);
      const writer = agentStorageTestWriter(db);
      const provider = { maxInputCharactersPerTurn: 100_000,
        descriptor: { capabilities: [{ name: "session-resume", support: "supported" as const }] } };
      const recovery = new TurnRecoveryService(canonical, new ThreadRepo(db, writer), new AttachmentService(),
        new ParentAssistantTextCheckpointService(db, writer), new ThreadStartupRepo(db, writer), messages,
        { resolve: () => provider, resolveAll: () => [provider], shutdown: async () => {} }, new ToolCallRecordRepo(db, writer),
        HandoffStorage.forTesting({ mcodeDirFn: () => NodePath.dirname(db.filename) }), resources, runner);
      yield* test(resources, recovery, scope);
    })).pipe(Effect.provide(TestClock.layer())));
  }

  async function admit(command: SendMessageCommand): Promise<void> {
    // Fixture admissions use the main connection, so wait for earlier worker-owned notice writes.
    await agentStorageTestWriter(db).barrier();
    command.admissionGuard?.();
    if (!command.sourceTurnId) throw new Error("Recovery requires an attempt identity");
    sink.startParentTurn({ thread: { id: command.threadId, workspaceId: "recovery-workspace", providerId: "codex", createdAt: now },
      turnId: command.sourceTurnId, executionId: NodeCrypto.randomUUID(), permissionMode: "supervised", providerIdentities: [],
      retryOfExecutionId: command.retryOfExecutionId,
      projectUserMessage: () => rows.create(command.threadId, "user", command.content, 2) });
  }

  async function recordRestart(count: number): Promise<PlannedRestartStore> {
    const store = new PlannedRestartStore();
    await store.record({ version: 1, resumes: Array.from({ length: count }, (_, index) => {
      const turn = sink.loadTurn(`interrupted-${index}`);
      if (!turn?.executionId) throw new Error("Interrupted turn missing");
      return { threadId: turn.threadId, turnId: turn.id, executionId: turn.executionId };
    }), wakes: [] });
    return store;
  }

  it("returns the native decision at 15000 milliseconds, never at 14999", async () => {
    await withResources((_, recovery) => Effect.gen(function* () {
      const entered = Promise.withResolvers<void>();
      const commands: SendMessageCommand[] = [];
      let decided = false;
      const result = recovery.resumeTurn(target, async (command) => {
        await admit(command);
        commands.push(command);
        entered.resolve();
      }).then((value) => { decided = true; return value; });
      yield* Effect.promise(() => entered.promise);
      yield* TestClock.adjust(14_999);
      expect(decided).toBe(false);
      yield* TestClock.adjust(1);
      expect(yield* Effect.promise(() => result)).toEqual({ turnId: commands[0]?.sourceTurnId, mode: "native-session" });
      expect(commands).toHaveLength(1);
    }));
  });

  it.each([0, 15_000])("releases the listener and cancels the decision or late fallback after %i milliseconds", async (elapsed) => {
    await withResources((_, recovery, scope) => Effect.gen(function* () {
      const close = vi.spyOn(NativeResumeWatch.prototype, "close");
      const entered = Promise.withResolvers<SendMessageCommand>();
      const commands: SendMessageCommand[] = [];
      const result = recovery.resumeTurn(target, async (command) => {
        await admit(command);
        commands.push(command);
        entered.resolve(command);
      }).then(() => "decided", () => "cancelled");
      const command = yield* Effect.promise(() => entered.promise);
      const endUnavailable = () => {
        if (!command.sourceTurnId) throw new Error("Native turn missing");
        const turn = sink.loadTurn(command.sourceTurnId);
        if (!turn?.executionId) throw new Error("Native execution missing");
        sink.finishParentTurn({ threadId: target.threadId, turnId: turn.id, executionId: turn.executionId, providerId: "codex",
          providerIdentities: [], outcome: "errored", ending: { failure: { kind: "fatal", provider: "codex", message: "Session gone",
            code: "session_resume_unavailable" } }, projectTurn: () => ({ message: null, narrative: [] }) });
      };
      yield* TestClock.adjust(elapsed);
      if (elapsed > 0) endUnavailable();
      yield* Scope.close(scope, Exit.void);
      expect(yield* TestClock.testClockWith((clock) => Effect.sync(() => clock.stateUnsafe().sleeps))).toEqual([]);
      expect(yield* Effect.promise(() => result)).toBe(elapsed === 0 ? "cancelled" : "decided");
      expect(close.mock.contexts).toHaveLength(1);
      const watch = close.mock.contexts[0];
      if (elapsed === 0) endUnavailable();
      expect(watch?.resumeUnavailable).toBe(elapsed > 0);
      command.onRuntimeReleased?.();
      yield* TestClock.adjust(30_000);
      expect(commands).toHaveLength(1);
    }));
  });

  it("cancels a pending restart without sending a late notice or consuming its file twice", async () => {
    await withResources((resources, recovery, scope) => Effect.gen(function* () {
      const store = yield* Effect.promise(() => recordRestart(1));
      const entered = Promise.withResolvers<SendMessageCommand>();
      const blocked = Promise.withResolvers<void>();
      const commands: SendMessageCommand[] = [];
      const restart = new PlannedRestart(canonical, recovery, messages, undefined, resources, runner, persistence);
      const notices: string[] = [];
      restart.onNoticeWritten((threadId) => notices.push(threadId));
      const continuing = restart.continueAtStartup(async (command) => {
        await admit(command);
        commands.push(command);
        entered.resolve(command);
        await blocked.promise;
      }).then(() => "finished", () => "cancelled");
      const command = yield* Effect.promise(() => entered.promise);
      expect(yield* Effect.promise(() => store.read())).toBeNull();
      restart.beginShutdown();
      yield* Scope.close(scope, Exit.void);
      expect(yield* Effect.promise(() => continuing)).toBe("cancelled");
      blocked.resolve();
      command.onRuntimeReleased?.();
      yield* TestClock.adjust(30_000);
      expect(notices).toEqual([]);
      expect(rows.listByThread(target.threadId, 100).messages.filter((message) => message.role === "system")).toEqual([]);
      const nextStart = new PlannedRestart(canonical, recovery, messages);
      yield* Effect.promise(() => nextStart.continueAtStartup(async (command) => { commands.push(command); }));
      expect(commands).toHaveLength(1);
    }));
  });

  it("runs four planned continuations concurrently and starts the rest only after a slot is free", async () => {
    await withResources((resources, recovery) => Effect.gen(function* () {
      const store = yield* Effect.promise(() => recordRestart(6));
      const fourStarted = Promise.withResolvers<void>();
      const restStarted = Promise.withResolvers<void>();
      let active = 0;
      let maximum = 0;
      const starts: string[] = [];
      const restart = new PlannedRestart(canonical, recovery, messages, undefined, resources, runner, persistence);
      const continuing = restart.continueAtStartup(async (command) => {
        starts.push(command.threadId);
        maximum = Math.max(maximum, ++active);
        if (starts.length === 4) fourStarted.resolve();
        if (starts.length === 6) restStarted.resolve();
        await resources.run(runner, resources.sleep(1_000));
        await admit(command);
        active--;
        command.onRuntimeReleased?.();
      });
      yield* Effect.promise(() => fourStarted.promise);
      expect(starts).toEqual(["recovery-0", "recovery-1", "recovery-2", "recovery-3"]);
      expect(active).toBe(4);
      yield* TestClock.adjust(1_000);
      yield* Effect.promise(() => restStarted.promise);
      expect(maximum).toBe(4);
      yield* TestClock.adjust(1_000);
      yield* Effect.promise(() => continuing);
      expect(active).toBe(0);
      expect(starts).toEqual(["recovery-0", "recovery-1", "recovery-2", "recovery-3", "recovery-4", "recovery-5"]);
      expect(yield* Effect.promise(() => store.read())).toBeNull();
    }));
  });
});
