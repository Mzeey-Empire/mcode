import "reflect-metadata";
import { Clock, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { runBoundary } from "@mcode/shared/effect";
import { expect, it } from "vitest";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import { PersistenceOperationError } from "../../../../runtime/persistence/sqlite/database-writer.js";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { createOwnedTestDatabase } from "../../../projects/testing/owned-test-database.js";
import { AgentEventPublicationRegistry } from "../../orchestration/agent-event-publication-registry.js";
import type { ExecutionSemanticOperation } from "../../execution/execution-worker-handler.js";
import { CanonicalAgentWriterClient } from "../canonical-agent-writer-client.js";
import { CanonicalExecutionWriterPort } from "../canonical-execution-writer-port.js";
import { ExecutionLivePublicationRelease } from "../execution-live-publication-release.js";
import { withSQLiteBusyRetry } from "../canonical-writer-effects.js";

it("waits exactly 10, 30, 90, 270 and 500 ms before exposing the sixth busy failure", async () => {
  const busy = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY_SNAPSHOT" });
  const attempts: number[] = [];
  const program = Effect.gen(function* () {
    const started = yield* Clock.currentTimeMillis;
    const work = Effect.gen(function* () {
      attempts.push((yield* Clock.currentTimeMillis) - started);
      return yield* Effect.fail(new PersistenceOperationError({
        operation: "semantic-transact", operationId: "busy:1", phase: "acknowledgement", cause: busy,
      }));
    });
    const fiber = yield* Effect.forkChild(Effect.result(withSQLiteBusyRetry(work)));
    yield* TestClock.adjust(900);
    return yield* Fiber.join(fiber);
  });
  const result = await runBoundary(program.pipe(Effect.provide(TestClock.layer())));
  expect(attempts).toEqual([0, 10, 40, 130, 400, 900]);
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "PersistenceOperationError" } });
  if (result._tag !== "Failure") throw new Error("Expected exhausted busy retries");
  expect(result.failure.cause).toBe(busy);
});

it("does not retry a non-busy failure", async () => {
  const cause = Object.assign(new Error("read only database"), { code: "SQLITE_READONLY" });
  let attempts = 0;
  const result = await runBoundary(Effect.result(withSQLiteBusyRetry(Effect.try({
    try: () => { attempts++; throw cause; },
    catch: (cause) => new PersistenceOperationError({ operation: "semantic-transact", operationId: "readonly:1", phase: "acknowledgement", cause }),
  }))));
  expect(attempts).toBe(1);
  if (result._tag !== "Failure") throw new Error("Expected a read-only failure");
  expect(result.failure.cause).toBe(cause);
});

it("replays a lost worker reply without duplicating the durable write or its publication", async () => {
  const database = createOwnedTestDatabase();
  await database.writer.close();
  const execution = { threadId: "effect-thread", turnId: "effect-turn", executionId: "00000000-0000-4000-8000-000000000176" };
  const now = "2026-09-24T12:00:00.000Z";
  database.db.run("INSERT INTO workspaces (id, name, path) VALUES (?, ?, ?)", ["effect-workspace", "Effect", "effect-path"]);
  database.db.run("INSERT INTO threads (id, workspace_id, title, branch, provider, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [execution.threadId, "effect-workspace", "Effect thread", "main", "codex", now, now]);
  let created = 0;
  const owner = new ApplicationDatabaseWriter(database.db.filename, () => {
    const worker = new Worker(new URL("../canonical-agent-writer.worker.ts", import.meta.url), { type: "module" });
    if (created++ > 0) return worker;
    return new Proxy(worker, {
      set(target, property, value) {
        if (property !== "onmessage" || typeof value !== "function") return Reflect.set(target, property, value);
        target.onmessage = (message) => {
          if (message.data.kind === "semantic-transacted") { target.terminate(); return; }
          value(message);
        };
        return true;
      },
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  });
  const client = new CanonicalAgentWriterClient(owner);
  const registry = new AgentEventPublicationRegistry();
  const published: string[] = [];
  registry.bind((event) => published.push(event.type));
  const port = new CanonicalExecutionWriterPort(client, () => {}, new ExecutionLivePublicationRelease(registry));
  const operation: ExecutionSemanticOperation = {
    operationId: "effect-lease:1", execution,
    lease: { ownerEpoch: 1, workerIndex: 0, workerGeneration: 1, leaseId: "effect-lease" }, ordinal: 1,
    mutation: { kind: "begin", providerId: "codex", input: {
      thread: { id: execution.threadId, workspaceId: "effect-workspace", providerId: "codex", createdAt: now },
      turnId: execution.turnId, executionId: execution.executionId, permissionMode: "supervised", providerIdentities: [],
      userMessage: { kind: "create", messageId: "effect-user", content: "Saved once", sequence: 1 },
    } },
    livePublication: [{ after: "writer", event: {
      type: AgentEventType.TurnStarted, threadId: execution.threadId, turnExecutionId: execution.executionId,
    } }],
  };
  try {
    const receipt = await port.transact(operation);
    expect(created).toBe(2);
    expect(receipt).toMatchObject({ kind: "committed", operationId: "effect-lease:1" });
    expect(await port.transact(operation)).toEqual(receipt);
    expect(published).toEqual([AgentEventType.TurnStarted]);
    expect(database.db.query("SELECT content FROM messages WHERE id = 'effect-user'").all()).toEqual([{ content: "Saved once" }]);
    expect(database.db.query("SELECT operation_id FROM canonical_writer_operation_receipts WHERE operation_id = 'effect-lease:1'").all())
      .toEqual([{ operation_id: "effect-lease:1" }]);
  } finally {
    await client.close();
    await owner.close();
    await database.close();
  }
});
