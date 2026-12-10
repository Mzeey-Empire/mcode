/**
 * Dependency injection composition root.
 * Registers all services, repositories, providers, and infrastructure as singletons.
 */

import "reflect-metadata";
import type { AcpLifecyclePort, ClaudeLifecyclePort, CodexLifecyclePort, CopilotLifecyclePort, OpenCodeLifecyclePort } from "@mcode/providers";
import { launchTelemetry } from "../../runtime/diagnostics/launch-telemetry.js";
import { ModelCacheService } from "../../features/providers/models/model-cache-service.js";
import { ServerDiagnosticsEffects } from "../../runtime/diagnostics/server-diagnostics.js";
import type { Database } from "bun:sqlite";
import { container, instanceCachingFactory, Lifecycle, type DependencyContainer } from "tsyringe";
import { hostRuntime, type HostRuntime } from "@mcode/shared/node/host-runtime";

import { resolveDatabasePath } from "../../runtime/persistence/sqlite/database.js";
import { openReadOnlyDatabase } from "../../runtime/persistence/sqlite/read-only-database.js";
import { ApplicationDatabaseWriter, type DatabaseWriterWorker } from "../../runtime/persistence/sqlite/application-database-writer.js";
import { DatabaseWriter } from "../../runtime/persistence/sqlite/database-writer.js";
import { PersistenceScope } from "../../runtime/persistence/persistence-scope.js";
import { CanonicalAgentWriterClient } from "../../features/agents/canonical/canonical-agent-writer-client.js";
import { registerCodexProvider } from "../../features/providers/composition/codex-provider-registration.js";
import { registerClaudeProvider } from "../../features/providers/composition/claude-provider-registration.js";
import { registerCursorProvider } from "../../features/providers/composition/cursor-provider-registration.js";
import { registerCopilotProvider } from "../../features/providers/composition/copilot-provider-registration.js";
import { createCopilotLaunchPort } from "../../features/providers/composition/copilot-launch.js";
import { registerDevinProvider } from "../../features/providers/composition/devin-provider-registration.js";
import { registerOpenCodeProvider } from "../../features/providers/composition/opencode-provider-registration.js";
import { CursorAdminUsageSource } from "../../features/providers/adapters/cursor/usage/cursor-admin-usage-source.js";
import { CursorCliUsageEmailResolver } from "../../features/providers/adapters/cursor/usage/cursor-cli-usage-email.js";

// Services
import {
  ThreadService,
} from "../../features/thread-control";
import { GitWatcherService } from "../../features/projects/git/git-watcher-service.js";
import { FileService } from "../../features/projects/files/file-service.js";
import { SkillService } from "../../features/agents/skills/catalog/skill-service.js";
import { PtyHostCleanupLedger } from "../../features/terminal/cleanup/terminal-cleanup-ledger.js";
import { AttachmentService } from "../../features/attachments/storage/attachment-service.js";
import { SnapshotService } from "../../features/projects/diffs/snapshots/snapshot-service.js";
import { SnapshotRefPins } from "../../features/projects/diffs/snapshots/snapshot-ref-pins.js";
import { ensureSnapshotStoreId, SNAPSHOT_STORE_ID, type StoreId } from "../../features/projects/diffs/snapshots/snapshot-store-identity.js";
import { DelegationTargetResolver } from "../../features/agents/collaboration/delegation-target-resolver.js";
import { SettingsEffects, SettingsService } from "../../features/settings/settings-service.js";
import { Effect, Layer } from "effect";
import { ExecutionMailbox } from "../../features/agents/execution/execution-mailbox.js";
import { AgentResources } from "../../features/agents/composition/agent-resources.js";
import { AgentFeatureResources } from "../../features/agents/composition/agent-feature-effects.js";
import { ProviderResources } from "../../features/providers/composition/provider-resources.js";
import { CodexCatalogService } from "../../features/providers/catalog/codex-catalog-service.js";
import { MemoryPressureService } from "../../runtime/memory/memory-pressure-service.js";
import { ScopedPreGrantService } from "../../features/agents/permissions/scoped-pre-grant.js";
import { CleanupWorker } from "../../features/thread-control/cleanup/cleanup-worker.js";
import { PtyPidRegistry } from "../../features/terminal/host/pty-pid-registry.js";
import { JobObject } from "../../runtime/process/containment/job-object.js";
import { WindowsProcessScopeFactory } from "../../runtime/process/containment/windows-process-scope.js";
import { ContainmentPolling, sharedContainmentPolling } from "../../runtime/process/containment/containment-polling.js";
import { ProtectedEnvStore } from "../../runtime/environment/protected-env-store.js";
import { ShellEnvResolver } from "../../runtime/environment/shell-env-resolver.js";
import { sharedProcessStartWorkerClient } from "../../runtime/process/process-start-worker-client.js";
import { EnvService } from "../../runtime/environment/env-service.js";
import { UtilityCompletionService } from "../../shared/completion/utility-completion-service.js";
import { ProviderAvailabilityService } from "../../features/providers/availability/provider-availability-service.js";
import { NativeProviderRegistry } from "../../features/providers/composition/provider-resources.js";
import { RecapService } from "../../features/agents/recap/recap-service.js";
import { ThreadTitleService } from "../../features/agents/titles/thread-title-service.js";
import { RealGitExecutor } from "../../features/projects/git/execution/index.js";
import { registerBrowserAutomation } from "../../features/browser-automation/composition/register-browser-automation.js";
import { registerHandoffServices } from "../../features/handoff/composition/register-handoff.js";
import { registerAgentServices } from "../../features/agents/composition/register-agents.js";
import {
  registerAgentPlanningRepositories,
  registerAgentRepositories as registerAgentPersistence,
} from "../../features/agents/composition/register-agent-repositories.js";
import {
  registerProjectServices,
  registerProjectSupportServices,
  registerWorktreeRepository,
  registerWorkspaceRepository,
} from "../../features/projects/composition/register-projects.js";
import { registerProviderAdapters } from "../../features/providers/composition/register-providers.js";
import type { SessionOccupancyRegistry } from "../../features/session-occupancy/session-occupancy-registry.js";
import {
  registerProviderCatalogRepository,
  registerProviderRepositories,
} from "../../features/providers/composition/register-provider-repositories.js";
import {
  registerProviderCatalogServices,
  registerProviderConfiguration,
  registerProviderRuntimeServices,
} from "../../features/providers/composition/register-provider-services.js";
import { GithubRemote, registerPullRequestDraftService, registerPullRequestServices } from "../../features/pull-requests/composition/register-pull-requests.js";
import { registerPullRequestRepositories } from "../../features/pull-requests/composition/register-pull-request-repositories.js";
import { registerSettingsService } from "../../features/settings/composition/register-settings.js";
import type { TerminalDataChannelConfig } from "../../features/terminal/io/terminal-io-protocol.js";
import { runBoundary, type BoundaryRunner, startBoundary } from "@mcode/shared/effect";
import {
  registerTerminalBackends,
  registerTerminalPreferences,
} from "../../features/terminal/composition/register-terminal.js";
import { registerThreadControlServices } from "../../features/thread-control/composition/register-thread-control.js";
import { McodeSessionAuthority } from "../../features/mcode-mcp/mcode-session-authority.js";
import { DesktopHtmlPreviewRenderer } from "../../features/mcode-mcp/toolkits/html-preview-renderer.js";
import { sendToClient } from "../transport/push.js";
import { registerThreadStartupServices } from "../../features/thread-startup/composition/register-thread-startup.js";
import {
  registerCleanupRepository,
  registerThreadRepositories,
} from "../../features/thread-control/composition/register-thread-repositories.js";

/** Provides the initialized writer without transferring its persistence-phase ownership. */
export const DatabaseWriterLive = Layer.unwrap(Effect.sync(() =>
  Layer.succeed(DatabaseWriter, container.resolve(ApplicationDatabaseWriter).effects),
));

/** Acquires memory after the container has opened its database and writer. */
export const MemoryPressureLive = Layer.unwrap(Effect.gen(function* () {
  const settings = yield* SettingsEffects;
  return MemoryPressureService.layer(container.resolve<Database>("Database"), settings, container.resolve(ApplicationDatabaseWriter));
}));

/** Acquires the environment facade using the container's existing resolver and protected snapshot. */
export const EnvironmentLive = Layer.unwrap(Effect.sync(() =>
  EnvService.layer(container.resolve(ShellEnvResolver), container.resolve(ProtectedEnvStore)),
));

/** Resolves provider dependencies on first use, after the container has registered its adapters. */
export const UtilityCompletionLive = Layer.unwrap(Effect.gen(function* () {
  const settings = yield* SettingsEffects;
  return UtilityCompletionService.layer(settings, {
    resolve: (provider) => container.resolve<typeof NativeProviderRegistry.Service>(NativeProviderRegistry.key).resolve(provider),
  }, {
    assertUsable: (provider) => container.resolve(ProviderAvailabilityService).assertUsable(provider),
  }, {
    run: (task) => container.resolve<BoundaryRunner<never>>("EffectRunner").run(task),
  });
}));

function registerUtilityCompletionService(dependencies: DependencyContainer, services?: { utilityCompletionService?: UtilityCompletionService }): void {
  if (services?.utilityCompletionService) {
    dependencies.registerInstance(UtilityCompletionService, services.utilityCompletionService);
  } else {
    dependencies.register(UtilityCompletionService, { useClass: UtilityCompletionService }, { lifecycle: Lifecycle.Singleton });
  }
}

function registerEnvironmentService(dependencies: DependencyContainer, services?: { envService: EnvService }): void {
  if (services) {
    dependencies.registerInstance(EnvService, services.envService);
  } else {
    dependencies.register(EnvService, { useClass: EnvService }, { lifecycle: Lifecycle.Singleton });
  }
}

function registerMemoryPressureService(dependencies: DependencyContainer, services?: { memoryPressureService: MemoryPressureService }): void {
  if (services) {
    dependencies.registerInstance(MemoryPressureService, services.memoryPressureService);
  } else {
    dependencies.register(MemoryPressureService, {
      useFactory: instanceCachingFactory((c) => new MemoryPressureService(c.resolve<Database>("Database"), c.resolve(SettingsService), c.resolve(ApplicationDatabaseWriter))),
    });
  }
}

function registerActionPortMonitors(dependencies: DependencyContainer, services?: { actionPortMonitors?: import("effect").Scope.Scope }): void {
  if (services?.actionPortMonitors) {
    dependencies.registerInstance("ActionPortMonitors", services.actionPortMonitors);
  }
}

function registerWindowsProcessScopeFactory(dependencies: DependencyContainer, services?: { windowsProcessScopeFactory?: WindowsProcessScopeFactory }): void {
  if (services?.windowsProcessScopeFactory) {
    dependencies.registerInstance(WindowsProcessScopeFactory, services.windowsProcessScopeFactory);
  } else {
    dependencies.register(WindowsProcessScopeFactory, {
      useFactory: (c) => new WindowsProcessScopeFactory(c.resolve<HostRuntime>("HostRuntime")),
    });
  }
}

function registerContainmentPolling(dependencies: DependencyContainer, services?: { containmentPolling?: ContainmentPolling }): void {
  dependencies.registerInstance(ContainmentPolling, services?.containmentPolling ?? sharedContainmentPolling());
}

function registerServerDiagnostics(dependencies: DependencyContainer, services?: { diagnostics?: typeof ServerDiagnosticsEffects.Service }): void {
  dependencies.registerInstance(ServerDiagnosticsEffects.key, services?.diagnostics ?? {
    telemetry: launchTelemetry,
    recordExit: () => undefined,
    closeTelemetry: async () => { launchTelemetry.dispose(); },
  });
}

// Read the push export only when a preview is sent: container setup runs in tests that mock push.js without it.
const deferredSendToClient: typeof sendToClient = (...args) => sendToClient(...args);

function registerMcodeSessionAuthority(dependencies: DependencyContainer, services?: { mcodeSessionAuthority: McodeSessionAuthority; htmlPreviewRenderer?: DesktopHtmlPreviewRenderer }): void {
  // Replace the legacy lazy registration before provider ports capture the owned instance.
  registerThreadControlServices(dependencies);
  dependencies.registerInstance(McodeSessionAuthority, services?.mcodeSessionAuthority ?? new McodeSessionAuthority());
  dependencies.registerInstance(DesktopHtmlPreviewRenderer, services?.htmlPreviewRenderer ?? new DesktopHtmlPreviewRenderer(deferredSendToClient));
}

async function registerExecutionMailbox(dependencies: DependencyContainer, runner: BoundaryRunner<never>, options: {
  executionMailbox?: typeof ExecutionMailbox.Service;
}): Promise<void> {
  dependencies.registerInstance(ExecutionMailbox.key, options.executionMailbox
    ?? await runner.run(Effect.provide(ExecutionMailbox, ExecutionMailbox.layer)));
}

async function initializeDatabase(createDatabaseWriterWorker?: () => DatabaseWriterWorker) {
  const dbPath = resolveDatabasePath();
  const persistenceScope = new PersistenceScope();
  const databaseWriter = new ApplicationDatabaseWriter(dbPath, createDatabaseWriterWorker, { bootstrap: true });
  let db: Database;
  let storeId: StoreId;
  try {
    await databaseWriter.whenReady();
    launchTelemetry.setMigrated(databaseWriter.bootstrapObservations.migrated);
    launchTelemetry.appendMarks(databaseWriter.bootstrapObservations.marks);
    launchTelemetry.mark("database writer ready");
    db = openReadOnlyDatabase(dbPath);
    launchTelemetry.mark("read-only database opened");
    storeId = await ensureSnapshotStoreId(databaseWriter, dbPath, hostRuntime.platform);
    launchTelemetry.mark("snapshot store ID ensured");
  } catch (error) {
    try { await persistenceScope.close(); await databaseWriter.close(); }
    catch (closeError) { throw new AggregateError([error, closeError], "Database owner initialization and cleanup failed"); }
    throw error;
  }
  return { db, databaseWriter, persistenceScope, storeId };
}

function resolveProviderResources(services: { providerResources?: typeof ProviderResources.Service } | undefined, configured: typeof ProviderResources.Service | undefined): typeof ProviderResources.Service {
  return services?.providerResources ?? configured ?? ProviderResources.make();
}

/** Initialize server dependencies; the optional worker factory supports fault-injection tests. */
export async function setupContainer(mcodeDir: string, terminalDataChannel: TerminalDataChannelConfig, options: {
  createDatabaseWriterWorker?: () => DatabaseWriterWorker;
  effectRunner?: BoundaryRunner<never>;
  executionMailbox?: typeof ExecutionMailbox.Service;
  agentResources?: typeof AgentResources.Service;
  agentFeatureResources?: typeof AgentFeatureResources.Service;
  providerResources?: typeof ProviderResources.Service;
  codexLifecycle?: CodexLifecyclePort;
  claudeLifecycle?: ClaudeLifecyclePort;
  acpLifecycle?: AcpLifecyclePort;
  copilotLifecycle?: CopilotLifecyclePort;
  opencodeLifecycle?: OpenCodeLifecyclePort;
  settingsService?: SettingsService;
  resolveEffectServices?: () => Promise<{
    executionMailbox?: typeof ExecutionMailbox.Service;
    agentResources?: typeof AgentResources.Service;
    agentFeatureResources?: typeof AgentFeatureResources.Service;
    providerResources?: typeof ProviderResources.Service;
    codexLifecycle?: CodexLifecyclePort;
    claudeLifecycle?: ClaudeLifecyclePort;
    acpLifecycle?: AcpLifecyclePort;
    copilotLifecycle?: CopilotLifecyclePort;
    opencodeLifecycle?: OpenCodeLifecyclePort;
    settingsService: SettingsService;
    sessionOccupancy?: SessionOccupancyRegistry;
    memoryPressureService: MemoryPressureService;
    envService: EnvService;
    utilityCompletionService?: UtilityCompletionService;
    windowsProcessScopeFactory?: WindowsProcessScopeFactory;
    containmentPolling?: ContainmentPolling;
    actionPortMonitors?: import("effect").Scope.Scope;
    ptyHostSupervisors?: import("effect").Scope.Scope;
    diagnostics?: typeof ServerDiagnosticsEffects.Service;
    mcodeSessionAuthority: McodeSessionAuthority;
    htmlPreviewRenderer?: DesktopHtmlPreviewRenderer;
    githubRemote?: typeof GithubRemote.Service;
  }>;
} = {}): Promise<typeof container> {
  const effectRunner = options.effectRunner ?? { run: runBoundary, start: startBoundary };
  container.registerInstance("EffectRunner", effectRunner);
  container.register<HostRuntime>("HostRuntime", { useValue: hostRuntime });
  container.register("McodeDir", { useValue: mcodeDir });
  container.register("ProcessStartRunner", { useValue: sharedProcessStartWorkerClient().run });
  registerBrowserAutomation(container);

  // PtyPidRegistry is registered before the boot-selected legacy Terminal path.
  container.register("PtyPidRegistry", {
    useValue: new PtyPidRegistry(mcodeDir),
  });

  // JobObject — constructed once so all child processes share the same kernel job
  const jobObject = new JobObject(hostRuntime);
  container.registerInstance("JobObject", jobObject);

  container.register(
    ProtectedEnvStore,
    { useClass: ProtectedEnvStore },
    { lifecycle: Lifecycle.Singleton },
  );
  container.resolve(ProtectedEnvStore).protect("MCODE_CURSOR_ADMIN_API_KEY");
  container.register(
    ShellEnvResolver,
    { useClass: ShellEnvResolver },
    { lifecycle: Lifecycle.Singleton },
  );

  // Database
  const { db, databaseWriter, persistenceScope, storeId } = await initializeDatabase(options.createDatabaseWriterWorker);
  container.register("Database", { useValue: db });
  container.register(SNAPSHOT_STORE_ID, { useValue: storeId });
  container.registerInstance(ApplicationDatabaseWriter, databaseWriter);
  container.registerInstance(PersistenceScope, persistenceScope);
  const effectServices = await options.resolveEffectServices?.();
  const providerResources = resolveProviderResources(effectServices, options.providerResources);
  await registerExecutionMailbox(container, effectRunner, { ...options, ...effectServices });
  registerActionPortMonitors(container, effectServices);
  registerServerDiagnostics(container, effectServices);
  registerContainmentPolling(container, effectServices);
  registerWindowsProcessScopeFactory(container, effectServices);
  registerEnvironmentService(container, effectServices);
  container.registerInstance(CanonicalAgentWriterClient, new CanonicalAgentWriterClient(databaseWriter, persistenceScope));
  container.register(PtyHostCleanupLedger, {
    useValue: new PtyHostCleanupLedger(db, databaseWriter),
  });

  registerWorkspaceRepository(container);
  registerThreadRepositories(container);
  registerAgentPersistence(container);
  registerCleanupRepository(container);
  registerProviderRepositories(container);
  registerAgentPlanningRepositories(container);
  registerPullRequestRepositories(container);
  registerProviderCatalogRepository(container);

  registerMcodeSessionAuthority(container, effectServices);
  const providerLifecycles = { ...effectServices, ...options };
  await registerProviderAdapters(container, effectRunner, { ...effectServices, providerResources },
    providerLifecycles.codexLifecycle,
    providerLifecycles.claudeLifecycle,
    providerLifecycles.acpLifecycle,
    providerLifecycles.copilotLifecycle,
    providerLifecycles.opencodeLifecycle);
  // GitExecutor — registered before services that depend on it
  container.registerInstance(RealGitExecutor, new RealGitExecutor());
  container.register("GitExecutor", {
    useFactory: (c) => c.resolve(RealGitExecutor),
  });

  // Services (Singleton)
  registerProjectServices(container);
  container.register(
    ThreadService,
    { useClass: ThreadService },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register(
    AttachmentService,
    { useClass: AttachmentService },
    { lifecycle: Lifecycle.Singleton },
  );
  registerAgentServices(container, effectServices?.agentResources ?? options.agentResources,
    effectServices?.agentFeatureResources ?? options.agentFeatureResources);
  registerWorktreeRepository(container);
  registerThreadStartupServices(container);
  registerPullRequestServices(container, effectServices);
  container.register(
    FileService,
    { useClass: FileService },
    { lifecycle: Lifecycle.Singleton },
  );
  registerProviderConfiguration(container, providerResources);
  registerProviderCatalogServices(container, providerResources);
  registerTerminalBackends(container, terminalDataChannel, effectServices);
  container.register(
    SnapshotService,
    { useClass: SnapshotService },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register(
    SnapshotRefPins,
    { useClass: SnapshotRefPins },
    { lifecycle: Lifecycle.Singleton },
  );
  registerHandoffServices(container);
  registerSettingsService(container, effectServices?.settingsService ?? options.settingsService);
  registerMemoryPressureService(container, effectServices);
  registerTerminalPreferences(container);
  container.register(
    GitWatcherService,
    { useClass: GitWatcherService },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register(
    ScopedPreGrantService,
    { useClass: ScopedPreGrantService },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register("ScopedPreGrantService", {
    useFactory: (c) => c.resolve(ScopedPreGrantService),
  });
  container.register(
    CleanupWorker,
    { useClass: CleanupWorker },
    { lifecycle: Lifecycle.Singleton },
  );
  registerPullRequestDraftService(container);
  registerProviderRuntimeServices(container, container.resolve(ProviderResources.key));
  container.register(
    DelegationTargetResolver,
    { useFactory: instanceCachingFactory((c) => new DelegationTargetResolver(
      c.resolve("@mcode/server/NativeProviderRegistry"), c.resolve(ModelCacheService), c.resolve(SettingsService), c.resolve(ProviderAvailabilityService),
      c.resolve(AgentFeatureResources.key), c.resolve("EffectRunner"),
    )) },
  );
  registerProjectSupportServices(container);
  registerUtilityCompletionService(container, effectServices);
  container.register(
    RecapService,
    { useClass: RecapService },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register(ThreadTitleService, { useClass: ThreadTitleService }, { lifecycle: Lifecycle.Singleton });

  providerResources.register(() => registerClaudeProvider(container, {
    configuration: {
      get cliPath() { return container.resolve(SettingsService).get().provider.cli.claude || "claude"; },
      idleSessionTtlMs: 10 * 60 * 1_000,
    },
    host: container.resolve("ProviderHostPorts"),
    claude: { skills: container.resolve(SkillService) },
  }));

  const codexProvider = providerResources.register(() => registerCodexProvider(container, {
    configuration: {
      cliPath: "codex",
      idleSessionTtlMs: 10 * 60 * 1_000,
    },
    host: container.resolve("ProviderHostPorts"),
    codex: {
      settings: {
        get: () => {
          const settings = container.resolve(SettingsService).get();
          return { cliPath: settings.provider.cli.codex || "codex" };
        },
      },
      attachments: container.resolve(AttachmentService),
      catalog: container.resolve(CodexCatalogService),
    },
  }));
  container.registerInstance("CodexProvider", codexProvider);

  const copilotHost = container.resolve<import("@mcode/providers").ProviderHostPorts>("ProviderHostPorts");
  providerResources.register(() => registerCopilotProvider(container, {
    configuration: { cliPath: "copilot", idleSessionTtlMs: 10 * 60 * 1_000 },
    host: copilotHost,
    copilot: { launch: createCopilotLaunchPort(container.resolve(SettingsService), copilotHost) },
  }));

  const cursorSettings = container.resolve(SettingsService).get();
  // The usage email is auto-derived from the Cursor CLI (`about --format json`)
  // rather than a manual setting; the resolver caches the CLI result.
  const cursorUsageEmailResolver = new CursorCliUsageEmailResolver({
    cliPath: () => container.resolve(SettingsService).get().provider.cli.cursor || "cursor-agent",
    platform: hostRuntime.platform,
  });
  container.registerInstance(
    CursorAdminUsageSource,
    new CursorAdminUsageSource({
      apiKey: () => process.env.MCODE_CURSOR_ADMIN_API_KEY,
      usageEmail: () => cursorUsageEmailResolver.resolve(),
    }),
  );
  const cursorProvider = providerResources.register(() => registerCursorProvider(container, {
    configuration: {
      cliPath: cursorSettings.provider.cli.cursor || "cursor-agent",
      idleSessionTtlMs: cursorSettings.provider.cursor.idleSessionTtlMinutes * 60 * 1_000,
    },
    host: container.resolve("ProviderHostPorts"),
    cursor: {
      settings: { get: () => container.resolve(SettingsService).get() },
      skills: container.resolve(SkillService),
    },
  }));
  container.registerInstance("CursorProvider", cursorProvider);

  const devinProvider = providerResources.register(() => registerDevinProvider(container, {
    configuration: {
      cliPath: cursorSettings.provider.cli.devin || "devin",
      // Devin mode is session-scoped config, so a long idle window is safe.
      idleSessionTtlMs: 20 * 60 * 1_000,
    },
    host: container.resolve("ProviderHostPorts"),
    devin: {
      settings: { get: () => container.resolve(SettingsService).get() },
    },
  }));
  container.registerInstance("DevinProvider", devinProvider);

  providerResources.register(() => registerOpenCodeProvider(container, {
    configuration: {
      cliPath: "opencode",
      idleSessionTtlMs: 10 * 60 * 1_000,
    },
    host: container.resolve("ProviderHostPorts"),
    opencode: {
      settings: { get: () => container.resolve(SettingsService).get() },
      processScope: {
        create: () => hostRuntime.platform === "win32"
          ? container.resolve(WindowsProcessScopeFactory).create()
          : null,
      },
    },
  }));


  return container;
}
