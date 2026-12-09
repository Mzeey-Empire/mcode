import "reflect-metadata";
import { Effect, Exit, Fiber, Layer, ManagedRuntime, Result } from "effect";
import { makeBoundaryRunner, runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createOwnedTestDatabase, type OwnedTestDatabase } from "../../../../features/projects/testing/owned-test-database.js";
import { CanonicalAgentWriterClient } from "../../../../features/agents/canonical/canonical-agent-writer-client.js";
import type { ExecutionSemanticOperation } from "../../../../features/agents/execution/execution-worker-handler.js";
import { ApplicationDatabaseWriter } from "../application-database-writer.js";
import { DatabaseWriter, PersistenceOperationError } from "../database-writer.js";
import { PersistenceScope } from "../../persistence-scope.js";
import { leaseWriterWorker } from "../testing/reusable-writer-worker.js";

const execution = { threadId: "scope-thread", turnId: "scope-turn", executionId: "00000000-0000-4000-8000-000000000176" };
const operation: ExecutionSemanticOperation = {
  operationId: "scope-lease:1", execution,
  lease: { ownerEpoch: 1, workerIndex: 0, workerGeneration: 1, leaseId: "scope-lease" }, ordinal: 1,
  mutation: { kind: "begin", providerId: "codex", input: {
    thread: { id: execution.threadId, workspaceId: "scope-workspace", providerId: "codex", createdAt: "2026-09-24T12:00:00.000Z" },
    turnId: execution.turnId, executionId: execution.executionId, permissionMode: "supervised", providerIdentities: [],
    userMessage: { kind: "create", messageId: "scope-user", content: "Persist after service disposal", sequence: 1 },
  } },
};

describe("canonical Effect persistence boundary", () => {
  let database: OwnedTestDatabase;

  beforeEach(() => {
    database = createOwnedTestDatabase();
    database.db.run("INSERT INTO workspaces (id, name, path) VALUES (?, ?, ?)", ["scope-workspace", "Scope", "scope-path"]);
    database.db.run("INSERT INTO threads (id, workspace_id, title, branch, provider, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [execution.threadId, "scope-workspace", "Scope thread", "main", "codex", "2026-09-24T12:00:00.000Z", "2026-09-24T12:00:00.000Z"]);
  });

  afterEach(async () => { await database.close(); });

  it("finishes a scoped canonical write after server disposal and interrupts remaining persistence fibers on close", async () => {
    const persistence = new PersistenceScope();
    const runtime = ManagedRuntime.make(Layer.succeed(DatabaseWriter, database.writer.effects));
    const release = Promise.withResolvers<void>();
    let finalized = false;
    try {
      const writer = await makeBoundaryRunner(runtime).run(DatabaseWriter);
      const write = await runBoundary(Effect.forkIn(Effect.gen(function* () {
        yield* Effect.promise(() => release.promise);
        return yield* writer.sendCanonical({ kind: "semantic-transact", requestId: "scope-write",
          operationId: operation.operationId, executionId: execution.executionId, operation }, () => {});
      }), persistence.scope, { startImmediately: true }));
      const remaining = await runBoundary(Effect.forkIn(Effect.never.pipe(
        Effect.ensuring(Effect.sync(() => { finalized = true; })),
      ), persistence.scope, { startImmediately: true }));
      await runtime.dispose();
      expect(finalized).toBe(false);
      release.resolve();
      const result = await runBoundary(Effect.result(Fiber.join(write)));
      expect(result).toMatchObject({ success: { kind: "semantic-transacted", receipt: { kind: "committed", operationId: "scope-lease:1" } } });
      expect(database.db.query("SELECT content FROM messages WHERE id = 'scope-user'").get())
        .toEqual({ content: "Persist after service disposal" });
      await persistence.close();
      const exits = await runBoundary(Fiber.awaitAll([remaining]));
      expect(exits[0] && Exit.isFailure(exits[0])).toBe(true);
      expect(finalized).toBe(true);
    } finally {
      release.resolve();
      await runtime.dispose();
      await persistence.close();
    }
  });

  it("returns a tagged canonical failure and restores the identical legacy error through the client", async () => {
    let boundaryFailure: unknown;
    const runner: BoundaryRunner<never> = {
      run: (effect) => runBoundary(effect.pipe(Effect.tap((result) => Effect.sync(() => {
        if (Result.isResult(result) && Result.isFailure(result)) boundaryFailure = result.failure;
      })))),
      start: startBoundary,
    };
    await database.writer.close();
    const dbPath = database.db.filename;
    const writer = new ApplicationDatabaseWriter(dbPath, leaseWriterWorker, undefined, runner);
    const client = new CanonicalAgentWriterClient(writer);
    try {
      await writer.setQueryOnlyForReliability(true);
      const request = { kind: "semantic-transact", requestId: "failed-write",
        operationId: operation.operationId, executionId: execution.executionId, operation } as const;
      const result = await runBoundary(Effect.result(writer.effects.sendCanonical(request, () => {})));
      expect(result).toMatchObject({ failure: { _tag: "PersistenceOperationError", operation: "semantic-transact",
        operationId: "scope-lease:1", phase: "acknowledgement" } });
      const legacy = await client.transactSemantic(operation, () => {}).then(() => undefined, (cause: unknown) => cause);
      expect(boundaryFailure).toBeInstanceOf(PersistenceOperationError);
      if (!(boundaryFailure instanceof PersistenceOperationError)) throw new Error("Expected tagged canonical failure");
      expect(legacy).toBe(boundaryFailure.cause);
      expect(legacy).toBeInstanceOf(Error);
      expect(database.db.query("SELECT id FROM messages WHERE id = 'scope-user'").all()).toEqual([]);
      await writer.setQueryOnlyForReliability(false);
      expect(await client.transactSemantic(operation, () => {})).toMatchObject({ kind: "committed", operationId: "scope-lease:1" });
    } finally {
      await client.close();
      await writer.close();
    }
  });

  it("publishes the committed canonical write before the facade caller continues", async () => {
    const client = new CanonicalAgentWriterClient(database.writer);
    const order: string[] = [];
    try {
      const receipt = await client.transactSemantic(operation, () => {
        expect(database.db.query("SELECT content FROM messages WHERE id = 'scope-user'").get())
          .toEqual({ content: "Persist after service disposal" });
        order.push("publication");
      });
      order.push("caller");
      expect(receipt).toMatchObject({ kind: "committed", operationId: "scope-lease:1" });
      expect(order).toEqual(["publication", "caller"]);
    } finally { await client.close(); }
  });
});
