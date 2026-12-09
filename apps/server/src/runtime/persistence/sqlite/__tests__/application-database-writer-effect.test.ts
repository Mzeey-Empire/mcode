import "reflect-metadata";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Database } from "bun:sqlite";
import { Effect, Exit, Fiber, Layer, Result } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { runWithLayer } from "../../../../../../../packages/shared/src/effect/testing.js";
import { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApplicationDatabaseWriter, DatabaseWriterAdmissionFull } from "../application-database-writer.js";
import { DatabaseWriter, PersistenceAdmissionFull, PersistenceOperationError } from "../database-writer.js";
import { databaseWriteOperation } from "../database-write-operation.js";
import { openReadOnlyDatabase } from "../read-only-database.js";
import { openMigratedTestDatabase } from "../testing/migrated-test-database.js";
import { leaseWriterWorker } from "../testing/reusable-writer-worker.js";
import type { ApplicationDatabaseWriterRequest, ApplicationDatabaseWriterResponse } from "../application-database-writer-protocol.js";
import { workspaceWriteOperations } from "../../../../features/projects/persistence/workspace-write-operations.js";

const inputDecodeFailure = new Error("Input decoder failed");
const invalidInputOperation = databaseWriteOperation("invalid.input", z.string().transform(() => {
  throw inputDecodeFailure;
}), z.void());

describe("Effect database writer", () => {
  let directory: string;
  let dbPath: string;
  let reader: Database;
  let owner: ApplicationDatabaseWriter;

  beforeEach(() => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-effect-writer-"));
    dbPath = NodePath.join(directory, "app.sqlite");
    openMigratedTestDatabase(dbPath).close(true);
    reader = openReadOnlyDatabase(dbPath);
  });

  afterEach(async () => {
    await owner?.close();
    reader.close(true);
    NodeFS.rmSync(directory, { recursive: true, force: true });
  });

  it("reports a rolled-back command as a tagged failure and restores the identical Error at the facade", async () => {
    let boundaryFailure: unknown;
    const runner: BoundaryRunner<never> = {
      run: (effect) => runBoundary(effect.pipe(Effect.tap((result) => Effect.sync(() => {
        if (Result.isResult(result) && Result.isFailure(result)) boundaryFailure = result.failure;
      })))),
      start: startBoundary,
    };
    owner = new ApplicationDatabaseWriter(dbPath, leaseWriterWorker, undefined, runner);
    await owner.execute(workspaceWriteOperations.create, ["Original", "unique-path", true]);
    const result = await runWithLayer(Effect.gen(function* () {
      const writer = yield* DatabaseWriter;
      return yield* Effect.result(writer.execute(workspaceWriteOperations.create, ["Duplicate", "unique-path", true]));
    }), Layer.succeed(DatabaseWriter, owner.effects));
    expect(Result.isFailure(result)).toBe(true);
    if (!Result.isFailure(result)) throw new Error("Expected constraint failure");
    expect(result.failure).toBeInstanceOf(PersistenceOperationError);
    expect(result.failure).toMatchObject({ operation: "workspace.create", phase: "acknowledgement" });
    expect(result.failure.cause).toMatchObject({ message: expect.stringContaining("UNIQUE") });

    const legacy = await owner.execute(workspaceWriteOperations.create, ["Duplicate", "unique-path", true])
      .then(() => undefined, (cause: unknown) => cause);
    expect(boundaryFailure).toBeInstanceOf(PersistenceOperationError);
    if (!(boundaryFailure instanceof PersistenceOperationError)) throw new Error("Expected mapped boundary failure");
    expect(legacy).toBe(boundaryFailure.cause);
    expect(legacy).toBeInstanceOf(Error);
    expect(reader.query("SELECT name FROM workspaces").all()).toEqual([{ name: "Original" }]);
  });

  it("keeps an input failure typed and preserves its original cause without dispatch", async () => {
    owner = new ApplicationDatabaseWriter(dbPath, leaseWriterWorker);
    const result = await runWithLayer(Effect.result(owner.effects.execute(invalidInputOperation, "value")), Layer.empty);
    expect(result).toMatchObject({ failure: { _tag: "PersistenceOperationError", phase: "input", cause: inputDecodeFailure } });
    await expect(owner.execute(invalidInputOperation, "value")).rejects.toBe(inputDecodeFailure);
    expect(reader.query("SELECT COUNT(*) AS count FROM workspaces").get()).toEqual({ count: 0 });
  });

  it("settles an interrupted dispatched command before releasing the FIFO tail", async () => {
    const dispatched = Promise.withResolvers<void>();
    const acknowledgement = Promise.withResolvers<() => void>();
    const posted: string[] = [];
    let held = false;
    owner = new ApplicationDatabaseWriter(dbPath, () => new Proxy(leaseWriterWorker(), {
      set(target, property, value) {
        if (property !== "onmessage" || typeof value !== "function") return Reflect.set(target, property, value);
        target.onmessage = (message: MessageEvent<ApplicationDatabaseWriterResponse>) => {
          if (!held && message.data.kind === "ordinary-written") {
            held = true;
            acknowledgement.resolve(() => value(message));
          } else value(message);
        };
        return true;
      },
      get(target, property) {
        if (property === "postMessage") return (message: ApplicationDatabaseWriterRequest) => {
          target.postMessage(message);
          if (message.kind === "ordinary-write") {
            posted.push(message.requestId);
            dispatched.resolve();
          }
        };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }));

    await runWithLayer(Effect.gen(function* () {
      const writer = yield* DatabaseWriter;
      const caller = yield* Effect.forkChild(writer.execute(workspaceWriteOperations.create, ["First", "first", true]));
      yield* Effect.promise(() => dispatched.promise);
      caller.interruptUnsafe();
      const tail = owner.execute(workspaceWriteOperations.create, ["Second", "second", true]);
      const release = yield* Effect.promise(() => acknowledgement.promise);
      expect(posted).toHaveLength(1);
      release();
      const exits = yield* Fiber.awaitAll([caller]);
      expect(exits[0] && Exit.isFailure(exits[0])).toBe(true);
      const second = yield* Effect.promise(() => tail);
      expect(second).toMatchObject({ name: "Second", sort_order: 0 });
      yield* writer.barrier();
    }), Layer.succeed(DatabaseWriter, owner.effects));
    expect(posted).toHaveLength(2);
    expect(reader.query("SELECT name, sort_order FROM workspaces ORDER BY sort_order").all())
      .toEqual([{ name: "Second", sort_order: 0 }, { name: "First", sort_order: 1 }]);
  });

  it("reports admission-full without enqueueing oversized input and accepts the following command", async () => {
    owner = new ApplicationDatabaseWriter(dbPath, leaseWriterWorker);
    const result = await runWithLayer(Effect.result(owner.effects.execute(
      workspaceWriteOperations.create, ["Oversized", "x".repeat(15 * 1024 * 1024), true],
    )), Layer.empty);
    expect(Result.isFailure(result)).toBe(true);
    if (!Result.isFailure(result)) throw new Error("Expected admission refusal");
    expect(result.failure).toBeInstanceOf(PersistenceAdmissionFull);
    expect(result.failure).toMatchObject({ operation: "workspace.create", phase: "admission" });
    expect(result.failure.cause).toBeInstanceOf(DatabaseWriterAdmissionFull);
    await owner.execute(workspaceWriteOperations.create, ["Following", "following", true]);
    await owner.barrier();
    expect(reader.query("SELECT name FROM workspaces").all()).toEqual([{ name: "Following" }]);
  });
});
