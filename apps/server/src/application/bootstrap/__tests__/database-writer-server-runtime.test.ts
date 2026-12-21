import { Effect, Exit, ManagedRuntime, Result, Scope } from "effect";
import { makeBoundaryRunner, runBoundary } from "@mcode/shared/effect";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { expect, it } from "vitest";
import { createOwnedTestDatabase } from "../../../features/projects/testing/owned-test-database.js";
import { workspaceWriteOperations } from "../../../features/projects/persistence/workspace-write-operations.js";
import { ProtectedEnvStore } from "../../../runtime/environment/protected-env-store.js";
import { ShellEnvResolver } from "../../../runtime/environment/shell-env-resolver.js";
import { DatabaseWriter } from "../../../runtime/persistence/sqlite/database-writer.js";
import { ProcessStartWorkerClient } from "../../../runtime/process/process-start-worker-client.js";
import { makeServerServices } from "../server-services.js";
import { UtilityCompletionLive } from "../server-services.js";

it("provides the existing writer and commits persistence after the server runtime is disposed", async () => {
  const database = createOwnedTestDatabase();
  const diagnosticsScope = Scope.makeUnsafe();
  const processClient = new ProcessStartWorkerClient();
  const resolver = new ShellEnvResolver(hostRuntime, async () => ({ stdout: "", stderr: "" }));
  const protectedEnv = new ProtectedEnvStore();
  const runtime = ManagedRuntime.make(makeServerServices({ diagnosticsScope, processStartClient: processClient, database: [database.db, database.writer], environment: [resolver, protectedEnv], utilityCompletion: UtilityCompletionLive({ resolve: () => { throw new Error("Unused provider"); } }, { assertUsable: async () => {} }, { run: runBoundary }) }));
  const runner = makeBoundaryRunner(runtime);
  try {
    const writer = await runner.run(DatabaseWriter);
    expect(writer).toBe(database.writer.effects);
    const created = await runner.run(Effect.result(writer.execute(workspaceWriteOperations.create, ["Before stop", "shutdown-project", true])));
    if (Result.isFailure(created)) throw created.failure.cause;
    await runtime.dispose();

    await database.writer.execute(workspaceWriteOperations.rename, [created.success.id, "Accepted after stop"]);
    expect(database.db.query("SELECT name FROM workspaces WHERE id = ?").get(created.success.id))
      .toEqual({ name: "Accepted after stop" });
  } finally {
    await runtime.dispose();
    await runBoundary(Scope.close(diagnosticsScope, Exit.void));
    await database.close();
  }
});
