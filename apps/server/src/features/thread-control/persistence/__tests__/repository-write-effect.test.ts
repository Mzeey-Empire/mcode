import "reflect-metadata";
import { Effect, Result } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import { expect, it, vi } from "vitest";
import { createOwnedTestDatabase } from "../../../projects/testing/owned-test-database.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { PersistenceOperationError } from "../../../../runtime/persistence/sqlite/database-writer.js";
import { ThreadRepo } from "../thread-repo.js";

it("keeps rejected thread writes typed and restores their exact causes for Promise callers", async () => {
  const database = createOwnedTestDatabase();
  const repo = new ThreadRepo(database.db, database.writer);
  try {
    const result = await runBoundary(Effect.result(repo.createEffect("missing-workspace", "Rejected", "direct", "main")));
    if (!Result.isFailure(result)) throw new Error("Expected foreign key rejection");
    expect(result.failure).toBeInstanceOf(PersistenceOperationError);
    expect(result.failure).toMatchObject({ operation: "thread.create", phase: "acknowledgement" });
    expect(result.failure.cause).toMatchObject({ message: expect.stringContaining("FOREIGN KEY") });

    const legacy = await repo.create("missing-workspace", "Rejected facade", "direct", "main")
      .then(() => undefined, (cause: unknown) => cause);
    expect(legacy).toBeInstanceOf(Error);
    expect(legacy).toMatchObject({ message: expect.stringContaining("FOREIGN KEY") });
    const cause = new Error("Writer facade rejected the thread write");
    const execute = vi.spyOn(database.writer, "execute").mockRejectedValueOnce(cause);
    const failure = await runBoundary(Effect.result(repo.createEffect("missing-workspace", "Rejected", "direct", "main")));
    if (!Result.isFailure(failure)) throw new Error("Expected writer facade rejection");
    expect(failure.failure.cause).toBe(cause);
    execute.mockRejectedValueOnce(cause);
    await expect(repo.create("missing-workspace", "Rejected facade", "direct", "main")).rejects.toBe(cause);
    execute.mockRestore();
    expect(repo.listAll()).toEqual([]);
  } finally {
    await database.close();
  }
});

it("notifies override listeners only after committed writes and never for rejected writes", async () => {
  const database = createOwnedTestDatabase();
  const repo = new ThreadRepo(database.db, database.writer);
  try {
    const workspace = await new WorkspaceRepo(database.db, database.writer).create("Workspace", "listener-project");
    const thread = await repo.create(workspace.id, "Thread", "direct", "main");
    const observed: Array<{ id: string; override: boolean | null | undefined }> = [];
    const unsubscribe = repo.onAutoCompleteOverrideChanged((id) => {
      observed.push({ id, override: repo.findById(id)?.auto_complete_on_merge });
    });
    const program = repo.updateSettingsEffect(thread.id, { auto_complete_on_merge: false });
    expect(observed).toEqual([]);
    expect(repo.findById(thread.id)?.auto_complete_on_merge).toBeNull();
    const pending = runBoundary(Effect.result(program));
    expect(observed).toEqual([]);
    expect(await pending).toEqual(Result.succeed(true));
    expect(observed).toEqual([{ id: thread.id, override: false }]);

    await database.writer.setQueryOnlyForReliability(true);
    const rejected = await runBoundary(Effect.result(repo.updateSettingsEffect(thread.id, { auto_complete_on_merge: true })));
    if (!Result.isFailure(rejected)) throw new Error("Expected read-only write rejection");
    expect(rejected.failure).toBeInstanceOf(PersistenceOperationError);
    await expect(repo.updateSettings(thread.id, { auto_complete_on_merge: true })).rejects.toBeInstanceOf(Error);
    expect(observed).toEqual([{ id: thread.id, override: false }]);
    expect(repo.findById(thread.id)?.auto_complete_on_merge).toBe(false);

    await database.writer.setQueryOnlyForReliability(false);
    await repo.updateSettings(thread.id, { auto_complete_on_merge: true });
    expect(observed).toEqual([{ id: thread.id, override: false }, { id: thread.id, override: true }]);
    unsubscribe();
    await repo.updateSettings(thread.id, { auto_complete_on_merge: null });
    expect(observed).toEqual([{ id: thread.id, override: false }, { id: thread.id, override: true }]);
  } finally {
    await database.writer.setQueryOnlyForReliability(false);
    await database.close();
  }
});
