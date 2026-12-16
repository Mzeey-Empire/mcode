import type { ProviderId } from "@mcode/contracts/providers/interfaces";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { vi } from "vitest";
import { Context, Exit, Layer, Scope } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import { createServerRoot, type ServerRoot } from "../../../application/composition/server-root.js";
import { resolveDatabasePath } from "../../../runtime/persistence/sqlite/database.js";
import { openMigratedTestDatabase } from "../../../runtime/persistence/sqlite/testing/migrated-test-database.js";
import { leaseWriterWorker } from "../../../runtime/persistence/sqlite/testing/reusable-writer-worker.js";
import { AgentResources } from "../composition/agent-resources.js";
import { AgentFeatureResources } from "../composition/agent-feature-effects.js";
import { ProviderResources } from "../../providers/composition/provider-resources.js";
import { PtyHostSupervisor } from "../../terminal/host/pty-host-supervisor.js";
import { InMemoryPtyHostAdapter } from "../../terminal/testing/in-memory-pty-host-adapter.js";
import { terminalPlatform } from "../../terminal/terminal-platform.js";
import type { PtyHostCreate, PtyHostHealth, PtyHostRunning } from "../../terminal/host/pty-host-adapter.js";
import { nativeProviderFixture } from "../orchestration/__tests__/native-provider-fixture.js";
import { AgentTestGit } from "./agent-test-git.js";

function unavailable(): never {
  throw new Error("Agent composition fixture cannot start external work");
}

const gitFixture = vi.hoisted((): { git: AgentTestGit | undefined } => ({ git: undefined }));

/** Supply deterministic Git state inside this test's isolated repository tree. */
export function allowAgentTestGit(root: string): void {
  const directory = NodeFS.realpathSync.native(root);
  if (gitFixture.git?.root !== directory) gitFixture.git = new AgentTestGit(directory);
}

vi.mock("node:child_process", async () => {
  const childProcess = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...childProcess,
    spawn: unavailable, spawnSync: unavailable, exec: unavailable, execSync: unavailable,
    execFile: unavailable, fork: unavailable,
    execFileSync: (command: string, args: string[], options: import("node:child_process").ExecFileSyncOptions = {}) => {
      const directory = args[0] === "-C" ? args[1] : options.cwd;
      if (typeof directory !== "string") unavailable();
      const result = gitFixture.git?.run(command, args, directory) ?? unavailable();
      return options.encoding ? result : Buffer.from(result);
    },
  };
});

vi.mock("../../terminal/profiles/terminal-profile-service.js", async () => ({
  ...await vi.importActual<typeof import("../../terminal/profiles/terminal-profile-service.js")>(
    "../../terminal/profiles/terminal-profile-service.js",
  ),
  createTerminalProfileServiceOptions: () => ({
    platform: "linux", resolveExecutable: async () => "/fixture/bash", createId: () => "fixture-profile",
  }),
}));

class FakeTerminalHost extends PtyHostSupervisor {
  private readonly adapter = new InMemoryPtyHostAdapter("1", terminalPlatform(process.platform));
  override async start(): Promise<PtyHostHealth> { return this.adapter.start(); }
  override health(): PtyHostHealth { return { hostGeneration: "1", state: "healthy" }; }
  override async whenHealthy(): Promise<PtyHostHealth> { return this.adapter.start(); }
  override async create(input: PtyHostCreate): Promise<PtyHostRunning> {
    await this.adapter.start();
    return this.adapter.create(input);
  }
  override get terminalData() { return this.adapter.terminalData; }
  override route(...args: Parameters<PtyHostSupervisor["route"]>): Promise<void> { return this.adapter.route(...args); }
  override unroute(...args: Parameters<PtyHostSupervisor["unroute"]>): void { this.adapter.unroute(...args); }
  override write(...args: Parameters<PtyHostSupervisor["write"]>): Promise<void> { return this.adapter.write(...args); }
  override resize(...args: Parameters<PtyHostSupervisor["resize"]>): Promise<void> { return this.adapter.resize(...args); }
  override close(...args: Parameters<PtyHostSupervisor["close"]>): Promise<void> { return this.adapter.close(...args); }
  override inspectChildren(...args: Parameters<PtyHostSupervisor["inspectChildren"]>): Promise<{ hasChildren: boolean }> { return this.adapter.inspectChildren(...args); }
  override shutdown(): Promise<void> { return this.adapter.shutdown(); }
  override subscribe(...args: Parameters<PtyHostSupervisor["subscribe"]>) { return this.adapter.subscribe(...args); }
  emitExit(sessionId: string, code: number | null): void { this.adapter.emitExit(sessionId, code); }
}

function providerFixture(id: ProviderId) {
  const provider = {
    id, descriptor: { id, capabilities: [] }, subagentReporting: null,
    supportsCompletion: false, maxInputCharactersPerTurn: 100_000,
    sendTurn: unavailable, stopSession: unavailable, shutdown: async () => {},
    waitForSessionExit: async () => {},
    listModels: async () => [], on: () => {},
  };
  return nativeProviderFixture({
    resolve: () => provider, resolveAll: () => [provider], shutdown: async () => {},
  }).resolve(id);
}

vi.mock("@mcode/providers", async () => ({
  ...await vi.importActual<typeof import("@mcode/providers")>("@mcode/providers"),
  createClaudeProvider: () => providerFixture("claude"),
  createCodexProvider: () => providerFixture("codex"),
  createCopilotProvider: () => providerFixture("copilot"),
  createCursorProvider: () => providerFixture("cursor"),
  createDevinProvider: () => providerFixture("devin"),
  createOpenCodeProvider: () => providerFixture("opencode"),
}));

vi.mock("../../../runtime/process/process-start-worker-client.js", async () => ({
  ...await vi.importActual<typeof import("../../../runtime/process/process-start-worker-client.js")>(
    "../../../runtime/process/process-start-worker-client.js",
  ),
  sharedProcessStartWorkerClient: () => ({ run: unavailable, open: unavailable }),
}));

vi.mock("../../projects/git/execution/real-git-executor.js", async () => {
  const git = await vi.importActual<typeof import("../../projects/git/execution/real-git-executor.js")>(
    "../../projects/git/execution/real-git-executor.js",
  );
  return {
    ...git,
    RealGitExecutor: class extends git.RealGitExecutor {
      constructor() {
        super(async (request) => {
          const directory = request.args[0] === "-C" ? request.args[1] : request.cwd ?? process.cwd();
          if (!directory) unavailable();
          return {
            stdout: gitFixture.git?.run(request.command, request.args, directory) ?? unavailable(),
            stderr: "",
          };
        });
      }
    },
  };
});

/** Build the production feature graph with provider, process and tool-server seams closed. */
export async function createAgentTestComposition(directory: string, options: Parameters<typeof createServerRoot>[1] = {}, late: Partial<Parameters<typeof createServerRoot>[2]> = {}): Promise<ServerRoot & {
  resourceScope: Scope.Closeable;
  agentResources: typeof AgentResources.Service;
  agentFeatureResources: typeof AgentFeatureResources.Service;
  terminalHost: FakeTerminalHost | undefined;
}> {
  if (!options.database) {
    const databasePath = resolveDatabasePath();
    // Composition proves shared owners; migration replay is covered by the database tests.
    if (!NodeFS.existsSync(databasePath)) openMigratedTestDatabase(databasePath).close(true);
  }
  const resourceScope = Scope.makeUnsafe();
  const agentResources = options.agentResources ?? Context.get(
    await runBoundary(Layer.buildWithScope(AgentResources.layer(null), resourceScope)), AgentResources,
  );
  const agentFeatureResources = options.agentFeatureResources ?? Context.get(
    await runBoundary(Layer.buildWithScope(AgentFeatureResources.layer(), resourceScope)), AgentFeatureResources,
  );
  const providerResources = options.providerResources ?? Context.get(
    await runBoundary(Layer.buildWithScope(ProviderResources.layer(), resourceScope)), ProviderResources,
  );
  const ptyHost = options.ptyHost ?? new FakeTerminalHost({
    scope: resourceScope, platform: "linux", spawnHost: unavailable,
    commands: {
      stopInputAdmission: unavailable, open: unavailable, inject: unavailable, exited: unavailable,
      remove: unavailable, updateSettings: unavailable, subscribeTerminalData: unavailable, dataChannel: unavailable,
      route: unavailable, unroute: unavailable, input: unavailable, resize: unavailable, close: unavailable,
    },
    cleanupLedger: { record: async () => {}, remove: async () => false, get: () => null, list: () => [], forGeneration: () => [] },
  });
  const composition = await createServerRoot(directory, {
    createDatabaseWriterWorker: leaseWriterWorker, ...options, agentResources, agentFeatureResources, providerResources, ptyHost,
  }, {
    mcodeServer: unavailable, ciWatcher: unavailable, pullRequestLinks: unavailable,
    moves: () => ({ cleanExpiredSources: async () => {}, protectsFolder: () => false }),
    ...late,
  });
  composition.threadLifecycle.bindAcceptedProgress(composition.agents.progress);
  composition.deletion.bindAcceptedProgress(composition.agents.progress);
  composition.turnServices.background.bindAcceptedProgress(composition.agents.progress);
  return { ...composition, resourceScope, agentResources, agentFeatureResources,
    terminalHost: ptyHost instanceof FakeTerminalHost ? ptyHost : undefined };
}

/** Stop producers while persistence is still available for their final writes. */
export async function closeAgentTestOwners(composition: Awaited<ReturnType<typeof createAgentTestComposition>>) {
  await runBoundary(Scope.close(composition.resourceScope, Exit.void));
  await composition.agents.workers.close();
  await composition.projects.snapshots.pins.drain();
  await composition.projectEnvironment.environment.dispose();
  await composition.terminals.host.shutdown();
  await composition.memoryPressure.dispose();
  await composition.settingsService.dispose();
}

/** Release the owners before their database or temporary directory can disappear. */
export async function closeAgentTestComposition(composition: Awaited<ReturnType<typeof createAgentTestComposition>>) {
  await closeAgentTestOwners(composition);
  await composition.persistenceScope.close();
  await composition.canonicalWriter.close();
  await composition.databaseWriter.close();
  composition.db.close(true);
}

/** Run a construction assertion with isolated storage and deterministic resource disposal. */
export async function withAgentTestComposition(
  test: (composition: Awaited<ReturnType<typeof createAgentTestComposition>>) => Promise<void>,
  options: Parameters<typeof createAgentTestComposition>[1] = {},
) {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-construction-"));
  const previousDatabase = process.env.MCODE_DB_PATH;
  process.env.MCODE_DB_PATH = NodePath.join(directory, "app.sqlite");
  let composition: Awaited<ReturnType<typeof createAgentTestComposition>> | undefined;
  try {
    composition = await createAgentTestComposition(directory, options);
    await test(composition);
  } finally {
    if (composition) await closeAgentTestComposition(composition);
    if (previousDatabase === undefined) delete process.env.MCODE_DB_PATH;
    else process.env.MCODE_DB_PATH = previousDatabase;
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
}

/** Make an accidental return to metadata-based construction fail at its first read. */
export function forbidConstructorMetadata(): void {
  vi.stubGlobal("Reflect", Object.assign(Object.create(Reflect), {
    getMetadata: () => { throw new Error("Metadata unavailable"); },
    getOwnMetadata: () => { throw new Error("Metadata unavailable"); },
  }));
}

/** Populate the shared narrative so roster consumers must see the same live calls. */
export async function createAgentRosterTestParent(composition: Awaited<ReturnType<typeof createAgentTestComposition>>) {
  const workspace = await composition.repositories.projects.workspaces.create("Roster sharing", NodePath.dirname(composition.db.filename));
  const thread = await composition.repositories.threads.threads.create(workspace.id, "Roster sharing", "direct", "main", false, "claude");
  const narrative = composition.agents.projections.narrative;
  narrative.beginTurn(thread.id);
  narrative.bufferToolCall(thread.id, { toolCallId: "unrelated", toolName: "Read", toolInput: {} }, "claude");
  narrative.bufferToolCall(thread.id, { toolCallId: "agent", toolName: "Agent", toolInput: { prompt: "Inspect the build" } }, "claude");
  return thread;
}
