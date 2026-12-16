import "reflect-metadata";
import { Effect, Result } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import { expect, it, vi } from "vitest";
import { createOwnedTestDatabase } from "../../testing/owned-test-database.js";
import { PersistenceOperationError } from "../../../../runtime/persistence/sqlite/database-writer.js";
import { WorkspaceRepo } from "../workspace-repo.js";

it("keeps a rejected project write typed and restores its exact cause for Promise callers", async () => {
  const database = createOwnedTestDatabase();
  const repo = new WorkspaceRepo(database.db, database.writer);
  try {
    await repo.create("Original", "unique-project");
    const result = await runBoundary(Effect.result(repo.createEffect("Rejected", "unique-project")));
    if (!Result.isFailure(result)) throw new Error("Expected unique path rejection");
    expect(result.failure).toBeInstanceOf(PersistenceOperationError);
    expect(result.failure).toMatchObject({ operation: "workspace.create", phase: "acknowledgement" });
    expect(result.failure.cause).toMatchObject({ message: expect.stringContaining("UNIQUE") });

    const legacy = await repo.create("Rejected facade", "unique-project")
      .then(() => undefined, (cause: unknown) => cause);
    expect(legacy).toBeInstanceOf(Error);
    expect(legacy).toMatchObject({ message: expect.stringContaining("UNIQUE") });
    const cause = new Error("Writer facade rejected the project write");
    const execute = vi.spyOn(database.writer, "execute").mockRejectedValueOnce(cause);
    const failure = await runBoundary(Effect.result(repo.createEffect("Rejected", "other-project")));
    if (!Result.isFailure(failure)) throw new Error("Expected writer facade rejection");
    expect(failure.failure.cause).toBe(cause);
    execute.mockRejectedValueOnce(cause);
    await expect(repo.create("Rejected facade", "other-project")).rejects.toBe(cause);
    execute.mockRestore();
    expect(database.db.query("SELECT name FROM workspaces").all()).toEqual([{ name: "Original" }]);
  } finally {
    await database.close();
  }
});
