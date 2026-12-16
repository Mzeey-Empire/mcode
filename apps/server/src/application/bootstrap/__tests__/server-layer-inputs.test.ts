import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { Database } from "bun:sqlite";
import { Effect, Exit, ManagedRuntime, Scope } from "effect";
import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { acquireServerDatabase, UtilityCompletionLive } from "../server-services.js";
import { createAgentTestComposition, closeAgentTestComposition } from "../../../features/agents/__tests__/agent-composition-fixture.js";
import { makeServerServices } from "../server-services.js";
import { SettingsEffects } from "../../../features/settings/settings-service.js";
import { McodeSessionAuthority } from "../../../features/mcode-mcp/mcode-session-authority.js";
import { DatabaseWriter } from "../../../runtime/persistence/sqlite/database-writer.js";
import { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { leaseWriterWorker } from "../../../runtime/persistence/sqlite/testing/reusable-writer-worker.js";
import { DatabaseStartupRefusal } from "../../../runtime/persistence/sqlite/startup-refusal.js";
import { EnvironmentEffects } from "../../../runtime/environment/env-service.js";
import { ProtectedEnvStore } from "../../../runtime/environment/protected-env-store.js";
import { ShellEnvResolver } from "../../../runtime/environment/shell-env-resolver.js";
import { MemoryPressureEffects } from "../../../runtime/memory/memory-pressure-service.js";
import { ProcessStartWorkerClient } from "../../../runtime/process/process-start-worker-client.js";
import { UtilityCompletionEffects } from "../../../shared/completion/utility-completion-service.js";

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn(() => { throw new Error("Unexpected container lookup"); }) }));
vi.mock("tsyringe", () => ({ container: { resolve: lookup } }));
// Store identity resolves the database path through fs/promises, whose ESM bindings vi.spyOn cannot replace unmocked.
vi.mock("node:fs/promises", async (importOriginal) => ({ ...await importOriginal<typeof NodeFSPromises>() }));

const previousDatabase = process.env.MCODE_DB_PATH;
const directories: string[] = [];

function databaseDirectory(): string {
  NodeFS.mkdirSync(".dev", { recursive: true });
  const directory = NodeFS.mkdtempSync(NodePath.resolve(".dev/server-layer-inputs-"));
  directories.push(directory);
  process.env.MCODE_DB_PATH = NodePath.join(directory, "mcode.db");
  return directory;
}

afterEach(() => {
  vi.restoreAllMocks();
  if (previousDatabase === undefined) delete process.env.MCODE_DB_PATH;
  else process.env.MCODE_DB_PATH = previousDatabase;
  for (const directory of directories.splice(0)) NodeFS.rmSync(directory, { recursive: true, force: true });
});

async function withServices(check: (services: {
  database: Awaited<ReturnType<typeof acquireServerDatabase>>;
  directory: string;
  resolver: ShellEnvResolver;
  protectedEnv: ProtectedEnvStore;
  runner: BoundaryRunner<never>;
}) => Promise<void>): Promise<void> {
  const directory = databaseDirectory();
  const database = await acquireServerDatabase(leaseWriterWorker);
  const diagnosticsScope = Scope.makeUnsafe();
  const processClient = new ProcessStartWorkerClient();
  const resolver = new ShellEnvResolver(hostRuntime, async () => ({ stdout: "", stderr: "" }));
  const protectedEnv = new ProtectedEnvStore();
  const runtime = ManagedRuntime.make(makeServerServices({
    diagnosticsScope, processStartClient: processClient,
    database: [database.db, database.databaseWriter], environment: [resolver, protectedEnv],
    utilityCompletion: UtilityCompletionLive({ resolve: () => { throw new Error("No test provider"); } }, { assertUsable: async () => {} }, { run: runBoundary }),
  }));
  try {
    await check({ database, directory, resolver, protectedEnv, runner: makeBoundaryRunner(runtime) });
  } finally {
    await runtime.dispose();
    await runBoundary(Scope.close(diagnosticsScope, Exit.void));
    database.db.close(true);
    await database.persistenceScope.close();
    await database.databaseWriter.close();
  }
}

it("builds all four layers from explicit roots without looking up their inputs", async () => {
  await withServices(async ({ database, runner }) => {
    try {
      const services = await runner.run(Effect.all({ writer: DatabaseWriter, environment: EnvironmentEffects, memory: MemoryPressureEffects, utility: UtilityCompletionEffects }));
      expect(services.writer).toBe(database.databaseWriter.effects);
      expect(services.environment.getEnv().MCODE_DB_PATH).toBe(process.env.MCODE_DB_PATH);
      expect(services.memory.currentState).toBe("active");
      await services.utility.dispose();
      await expect(services.utility.complete("test", ".")).rejects.toThrow(/stopped/);
      expect(lookup).not.toHaveBeenCalled();
    } finally { lookup.mockRestore(); }
  });
});

it("releases the reader before the acquired writer when store identity fails and reports its phase", async () => {
  databaseDirectory();
  const released: string[] = [];
  const closeReader = Database.prototype.close;
  const closeWriter = ApplicationDatabaseWriter.prototype.close;
  vi.spyOn(Database.prototype, "close").mockImplementation(function (this: Database, ...args) {
    released.push("reader");
    return closeReader.apply(this, args);
  });
  vi.spyOn(ApplicationDatabaseWriter.prototype, "close").mockImplementation(function (this: ApplicationDatabaseWriter) {
    released.push("writer");
    return closeWriter.call(this);
  });
  const refusal = new DatabaseStartupRefusal({ kind: "database-busy", databasePath: process.env.MCODE_DB_PATH ?? "" });
  vi.spyOn(NodeFSPromises, "realpath").mockImplementation(async () => { throw refusal; });
  await expect(acquireServerDatabase(leaseWriterWorker)).rejects.toMatchObject({ _tag: "ServerStartupFailed", phase: "snapshot-store", cause: refusal });
  expect(released).toEqual(["reader", "writer"]);
});

it("shares the exact layer instances and their inputs with the server graph", async () => {
  await withServices(async ({ database, directory, resolver, protectedEnv, runner }) => {
    const services = await runner.run(Effect.all({ settingsService: SettingsEffects, envService: EnvironmentEffects, memoryPressureService: MemoryPressureEffects, utilityCompletionService: UtilityCompletionEffects }));
    const composition = await createAgentTestComposition(directory, { database, shellEnvResolver: resolver, protectedEnvStore: protectedEnv, effectRunner: runner,
      resolveEffectServices: async () => ({ ...services, mcodeSessionAuthority: new McodeSessionAuthority() }),
    });
    try {
      expect(composition.db).toBe(database.db);
      expect(composition.databaseWriter).toBe(database.databaseWriter);
      expect(composition.shellEnvResolver).toBe(resolver);
      expect(composition.protectedEnvStore).toBe(protectedEnv);
      expect(composition.environment).toBe(services.envService);
      expect(composition.memoryPressure).toBe(services.memoryPressureService);
      expect(composition.utility).toBe(services.utilityCompletionService);
    } finally {
      await composition.threadCompletion.shutdown();
      await composition.threadControl.delegatedTasks.dispose();
      await closeAgentTestComposition(composition);
      composition.jobObject.close();
    }
  });
});
