import "reflect-metadata";
import * as NodePath from "node:path";
import { Context, Exit, Layer, Result, Scope } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import { expect, it, vi } from "vitest";
import { createOwnedTestDatabase } from "../../../projects/testing/owned-test-database.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { ThreadStartupRepo } from "../../../thread-startup/persistence/thread-startup-repo.js";
import { AttachmentService } from "../../../attachments/storage/attachment-service.js";
import { HandoffStorage } from "../../../handoff/persistence/handoff-storage.js";
import { PersistenceScope } from "../../../../runtime/persistence/persistence-scope.js";
import { PersistenceOperationError } from "../../../../runtime/persistence/sqlite/database-writer.js";
import { AgentResources } from "../../composition/agent-resources.js";
import { CanonicalAgentBoundary } from "../../canonical/canonical-agent-boundary.js";
import { CanonicalAgentStore } from "../../canonical/canonical-agent-store.js";
import { CanonicalAgentWriterClient } from "../../canonical/canonical-agent-writer-client.js";
import { MessageRepo } from "../../conversation/persistence/message-repo.js";
import { MessageStore } from "../../conversation/persistence/message-store.js";
import { ToolCallRecordRepo } from "../../tools/persistence/tool-call-record-repo.js";
import { ParentAssistantTextCheckpointService } from "../../turns/parent-assistant-text-checkpoint-service.js";
import { TurnRecoveryService } from "../turn-recovery-service.js";

const EXECUTION = "00000000-0000-4000-8000-000000002842";
const TURN = "recovery-checkpoint-effects";

async function fixture() {
  const database = createOwnedTestDatabase();
  const { db, writer } = database;
  const persistence = new PersistenceScope();
  const agentScope = Scope.makeUnsafe();
  const context = await runBoundary(Layer.buildWithScope(AgentResources.layer(null), agentScope));
  const directory = NodePath.dirname(db.filename);
  const checkpoints = new ParentAssistantTextCheckpointService(db, writer, { directory: NodePath.join(directory, "journal") });
  const threads = new ThreadRepo(db, writer);
  const messages = new MessageRepo(db, writer);
  const workspace = await new WorkspaceRepo(db, writer).create("Recovery", "recovery-checkpoint-effects");
  const thread = await threads.create(workspace.id, "Recovery", "direct", "main");
  const canonical = new CanonicalAgentStore(db, () => {});
  canonical.startParentTurn({
    thread: { id: thread.id, workspaceId: workspace.id, providerId: "claude", createdAt: new Date().toISOString() },
    turnId: TURN, executionId: EXECUTION, permissionMode: "full", providerIdentities: [],
    projectUserMessage: () => new MessageStore(db).create(thread.id, "user", "Recover this turn", 1),
  });
  const recovery = new TurnRecoveryService(
    new CanonicalAgentBoundary(db, writer, new CanonicalAgentWriterClient(writer), () => {}),
    threads, new AttachmentService(), checkpoints, new ThreadStartupRepo(db, writer), messages,
    { resolve() { throw new Error("No provider is used during startup reconciliation"); }, resolveAll: () => [], shutdown: async () => {} },
    new ToolCallRecordRepo(db, writer), HandoffStorage.forTesting({ mcodeDirFn: () => directory }),
    Context.get(context, AgentResources), undefined, persistence,
  );
  const chunk = { executionId: EXECUTION, threadId: thread.id, turnId: TURN, sequence: 1, text: "Recovered answer" };
  return { ...database, persistence, agentScope, checkpoints, canonical, recovery, chunk,
    async close() {
      await runBoundary(Scope.close(agentScope, Exit.void));
      await persistence.close();
      await database.close();
    } };
}

it.each(["journal", "terminal", "recovered"])("preserves the typed %s checkpoint failure and recovery's original rejection", async (step) => {
  const f = await fixture();
  try {
    if (step === "journal") f.checkpoints.recoveryJournal.append([f.chunk]);
    if (step === "recovered") await f.checkpoints.appendChunk([f.chunk]);
    const operation = step === "journal" ? "parentText.appendRecoveredChunk"
      : step === "terminal" ? "parentText.retireTerminalCheckpoints" : "parentText.retire";
    const cause = new Error("Checkpoint write acknowledgement failed");
    const execute = f.writer.execute.bind(f.writer);
    vi.spyOn(f.writer, "execute").mockImplementation((write, input) => {
      if (write.name === operation) return Promise.reject(cause);
      return execute(write, input);
    });
    const run = vi.spyOn(f.persistence, "run");
    await expect(f.recovery.reconcileOnStartup()).rejects.toBe(cause);
    const results = await Promise.all(run.mock.results.map((result) => result.value));
    const failures = results.filter(Result.isFailure);
    expect(failures).toHaveLength(1);
    const failure = failures[0]?.failure;
    expect(failure).toBeInstanceOf(PersistenceOperationError);
    expect(failure).toMatchObject({ operation: step === "journal" ? "parentText.importRecoveryJournals" : operation, cause });
    expect(failure?.cause).toBe(cause);
    expect(f.checkpoints.restore(EXECUTION)).toBe(step === "recovered" ? "Recovered answer" : "");
  } finally {
    vi.restoreAllMocks();
    await f.close();
  }
});

it("finishes an admitted recovery checkpoint write on persistence after the agent layer closes", async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let pending: Promise<{ interrupted: string[] }> | undefined;
  try {
    f.checkpoints.recoveryJournal.append([f.chunk]);
    const execute = f.writer.execute.bind(f.writer);
    vi.spyOn(f.writer, "execute").mockImplementation(async (operation, input) => {
      if (operation.name === "parentText.appendRecoveredChunk") {
        entered.resolve();
        await release.promise;
      }
      return execute(operation, input);
    });
    const run = vi.spyOn(f.persistence, "run");
    pending = f.recovery.reconcileOnStartup();
    await entered.promise;
    await runBoundary(Scope.close(f.agentScope, Exit.void));
    expect(f.checkpoints.restore(EXECUTION)).toBe("");
    expect(f.canonical.loadCheckpoint(EXECUTION)?.phase).toBe("running");
    release.resolve();
    await expect(pending).resolves.toEqual({ interrupted: [EXECUTION] });
    expect(f.canonical.loadCheckpoint(EXECUTION)?.phase).toBe("interrupted");
    expect(f.checkpoints.restore(EXECUTION)).toBe("");
    expect(await Promise.all(run.mock.results.map((result) => result.value)))
      .toEqual([Result.succeed([EXECUTION]), Result.succeed(0), Result.succeed(true)]);
  } finally {
    release.resolve();
    await pending;
    vi.restoreAllMocks();
    await f.close();
  }
});
