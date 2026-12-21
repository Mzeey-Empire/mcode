import { WinstonLoggerLive } from "@mcode/shared";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { makeAcpLifecycleLayer, makeClaudeLifecycleLayer, makeCodexLifecycleLayer, makeCopilotLifecycleLayer, makeOpenCodeLifecycleLayer } from "@mcode/providers";
import { Effect, Layer, type Scope } from "effect";
import type { BoundaryRunner } from "@mcode/shared/effect";
import type { Database } from "bun:sqlite";
import { SettingsEffects, SettingsLive } from "../../features/settings/settings-service.js";
import { ApplicationDatabaseWriter, type DatabaseWriterWorker } from "../../runtime/persistence/sqlite/application-database-writer.js";
import { DatabaseWriter } from "../../runtime/persistence/sqlite/database-writer.js";
import { resolveDatabasePath } from "../../runtime/persistence/sqlite/database.js";
import { openReadOnlyDatabase } from "../../runtime/persistence/sqlite/read-only-database.js";
import { DatabaseStartupRefusal } from "../../runtime/persistence/sqlite/startup-refusal.js";
import { PersistenceScope } from "../../runtime/persistence/persistence-scope.js";
import { ensureSnapshotStoreId } from "../../features/projects/diffs/snapshots/snapshot-store-identity.js";
import { EnvService } from "../../runtime/environment/env-service.js";
import type { ShellEnvResolver } from "../../runtime/environment/shell-env-resolver.js";
import type { ProtectedEnvStore } from "../../runtime/environment/protected-env-store.js";
import { MemoryPressureService } from "../../runtime/memory/memory-pressure-service.js";
import { UtilityCompletionService } from "../../shared/completion/utility-completion-service.js";
import type { ProviderAvailabilityService } from "../../features/providers/availability/provider-availability-service.js";
import { ServerStartupFailed } from "./startup-failure.js";
import { launchTelemetry } from "../../runtime/diagnostics/launch-telemetry.js";
import { serverDiagnosticsLayer } from "../../runtime/diagnostics/server-diagnostics.js";
import { ContainmentPolling } from "../../runtime/process/containment/containment-polling.js";
import { ProcessStartWorkerClient, sharedProcessStartWorkerClient } from "../../runtime/process/process-start-worker-client.js";
import { WindowsProcessScopeFactory } from "../../runtime/process/containment/windows-process-scope.js";
import { ActionPortMonitorsLive } from "../../features/projects/environment/action-port-monitor.js";
import { PtyHostSupervisorsLive } from "../../features/terminal/host/pty-host-supervisor.js";
import { SessionOccupancyLive } from "../../features/session-occupancy/session-occupancy-registry.js";
import { NativeProviderRegistry, ProviderResources } from "../../features/providers/composition/provider-resources.js";
import { AgentFeatureResources } from "../../features/agents/composition/agent-feature-effects.js";

/** Provides the initialized writer without transferring its persistence-phase ownership. */
export const DatabaseWriterLive = (writer: ApplicationDatabaseWriter) => Layer.succeed(DatabaseWriter, writer.effects);

/** Acquires memory with the already initialized database and writer. */
export const MemoryPressureLive = (db: Database, writer: ApplicationDatabaseWriter) => Layer.unwrap(Effect.gen(function* () {
  const settings = yield* SettingsEffects;
  return MemoryPressureService.layer(db, settings, writer);
}));

/** Acquires the environment facade using the root resolver and protected snapshot. */
export const EnvironmentLive = (resolver: ShellEnvResolver, protectedEnv: ProtectedEnvStore) => EnvService.layer(resolver, protectedEnv);

/** Acquires utility completion with the root's provider and availability ports. */
export const UtilityCompletionLive = (providers: Pick<typeof NativeProviderRegistry.Service, "resolve">, availability: Pick<ProviderAvailabilityService, "assertUsable">, runner: Pick<BoundaryRunner<never>, "run">) => Layer.unwrap(Effect.gen(function* () {
  const settings = yield* SettingsEffects;
  return UtilityCompletionService.layer(settings, providers, availability, runner);
}));

/** Acquires database roots before any dependent runtime layer can start. */
export async function acquireServerDatabase(createDatabaseWriterWorker?: () => DatabaseWriterWorker) {
  const dbPath = resolveDatabasePath();
  const persistenceScope = new PersistenceScope();
  const databaseWriter = new ApplicationDatabaseWriter(dbPath, createDatabaseWriterWorker, { bootstrap: true });
  let db: Database | undefined;
  let phase: ServerStartupFailed["phase"] = "writer-readiness";
  try {
    await databaseWriter.whenReady();
    launchTelemetry.setMigrated(databaseWriter.bootstrapObservations.migrated);
    launchTelemetry.appendMarks(databaseWriter.bootstrapObservations.marks);
    launchTelemetry.mark("database writer ready");
    phase = "read-database";
    db = openReadOnlyDatabase(dbPath);
    launchTelemetry.mark("read-only database opened");
    phase = "snapshot-store";
    const storeId = await ensureSnapshotStoreId(databaseWriter, dbPath, hostRuntime.platform);
    launchTelemetry.mark("snapshot store ID ensured");
    return { db, databaseWriter, persistenceScope, storeId };
  } catch (cause) {
    const error = cause instanceof DatabaseStartupRefusal ? new ServerStartupFailed({ phase, cause }) : cause;
    try {
      try { db?.close(true); }
      finally { try { await persistenceScope.close(); } finally { await databaseWriter.close(); } }
    } catch (closeError) { throw new AggregateError([error, closeError], "Database owner initialization and cleanup failed"); }
    throw error;
  }
}

/** Builds the bootstrap's shared resource owners, with a late diagnostics scope. */
export function makeServerServices(options: {
  diagnosticsScope: Scope.Closeable;
  telemetry?: typeof launchTelemetry;
  processStartClient?: ProcessStartWorkerClient;
  database: Parameters<typeof MemoryPressureLive>;
  environment: Parameters<typeof EnvironmentLive>;
  utilityCompletion: ReturnType<typeof UtilityCompletionLive>;
}) {
  const serverServices = Layer.mergeAll(
    AgentFeatureResources.layer(),
    NativeProviderRegistry.layer().pipe(Layer.provideMerge(ProviderResources.layer())),
    DatabaseWriterLive(options.database[1]),
    SettingsLive,
    SessionOccupancyLive,
    WinstonLoggerLive,
    ProcessStartWorkerClient.layer(options.processStartClient ?? sharedProcessStartWorkerClient()),
    WindowsProcessScopeFactory.layer(hostRuntime),
    ContainmentPolling.layer(),
    ActionPortMonitorsLive,
    PtyHostSupervisorsLive,
    options.utilityCompletion.pipe(Layer.provide(SettingsLive)),
    serverDiagnosticsLayer(options.telemetry ?? launchTelemetry, options.diagnosticsScope),
  );
  return Layer.mergeAll(
    serverServices,
    MemoryPressureLive(...options.database).pipe(Layer.provide(serverServices)),
    EnvironmentLive(...options.environment).pipe(Layer.provide(serverServices)),
    makeCodexLifecycleLayer(),
    makeClaudeLifecycleLayer(),
    makeAcpLifecycleLayer(),
    makeCopilotLifecycleLayer(),
    makeOpenCodeLifecycleLayer(),
  );
}
