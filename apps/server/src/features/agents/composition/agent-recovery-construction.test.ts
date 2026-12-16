import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ScriptedProviderRegistry } from "../orchestration/__tests__/scripted-provider.js";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";
import { AttachmentService } from "../../attachments/storage/attachment-service.js";
import { HandoffStorage } from "../../handoff/persistence/handoff-storage.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { ThreadStartupRepo } from "../../thread-startup/persistence/thread-startup-repo.js";
import { CanonicalAgentStore } from "../canonical/canonical-agent-store.js";
import { CanonicalAgentWriterClient } from "../canonical/canonical-agent-writer-client.js";
import { MessageStore } from "../conversation/persistence/message-store.js";
import { nativeProviderFixture } from "../orchestration/__tests__/native-provider-fixture.js";
import { AgentResources } from "./agent-resources.js";
import { AgentFeatureResources } from "./agent-feature-effects.js";
import { createAgentRepositories } from "./register-agent-repositories.js";
import { createAgentProjections } from "./agent-projections.js";
import { createAgentRecoveryServices } from "./agent-recovery.js";
import * as recoveryComposition from "./agent-recovery.js";
import { forbidConstructorMetadata, withAgentTestComposition } from "../__tests__/agent-composition-fixture.js";

import { agentStorageTestWriter, closeAgentStorageTestDatabases, openAgentStorageTestDatabase } from "../__tests__/agent-storage-fixture.js";

const THREAD_ID = "00000000-0000-4000-8000-000000000021";
const EXECUTION_ID = "00000000-0000-4000-8000-000000000015";
const TURN_ID = "construction-recovery";
const NOW = "2026-08-10T09:00:00.000Z";

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await closeAgentStorageTestDatabases();
});

function recoveryInputs() {
  const db = openAgentStorageTestDatabase();
  const writer = agentStorageTestWriter(db);
  const persistence = new PersistenceScope();
  const runner = { run: runBoundary, start: startBoundary };
  const threads = new ThreadRepo(db, writer);
  const resources = AgentResources.make();
  const startups = new ThreadStartupRepo(db, writer);
  const attachments = new AttachmentService();
  const handoff = HandoffStorage.forTesting({ mcodeDirFn: () => NodePath.dirname(db.filename) });
  const repositories = createAgentRepositories({ db, writer });
  const projections = createAgentProjections({
    db, writer, repositories, canonicalWriter: new CanonicalAgentWriterClient(writer, persistence),
    features: AgentFeatureResources.make(), runner, persistence,
  });
  let providers: ScriptedProviderRegistry = {
    resolve: () => { throw new Error("NativeProviderRegistry unavailable"); }, resolveAll: () => [], shutdown: async () => {},
  };
  const build = () => createAgentRecoveryServices({
    commands: [db, writer, persistence],
    runtimePersistence: [threads],
    recovery: [
      projections.canonical, threads, attachments, projections.checkpoints, startups, repositories.messages,
      { resolve: (providerId) => nativeProviderFixture(providers).resolve(providerId) },
      repositories.toolCalls, handoff, resources, runner, persistence,
    ],
    plannedRestart: [projections.canonical, repositories.messages, resources, runner, persistence],
  });
  return { db, threads, build, setProviders: (value: ScriptedProviderRegistry) => { providers = value; } };
}

function startTurn(db: ReturnType<typeof openAgentStorageTestDatabase>): void {
  db.query("INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run("workspace", "Workspace", NodePath.dirname(db.filename), NOW, NOW);
  db.query("INSERT INTO threads (id, workspace_id, title, branch, provider, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(THREAD_ID, "workspace", "Recovery", "main", "codex", "active", NOW, NOW);
  const messages = new MessageStore(db);
  new CanonicalAgentStore(db, () => undefined).startParentTurn({
    thread: { id: THREAD_ID, workspaceId: "workspace", providerId: "codex", createdAt: NOW },
    turnId: TURN_ID, executionId: EXECUTION_ID, permissionMode: "supervised", providerIdentities: [],
    projectUserMessage: () => messages.create(THREAD_ID, "user", "Finish the task", 1),
  });
}

describe("agent recovery construction", () => {
  it("serves the feature-owned recovery services and persistence through production composition", async () => {
    const build = vi.spyOn(recoveryComposition, "createAgentRecoveryServices");
    await withAgentTestComposition(async (composition) => {
      const services = build.mock.results[0]?.value;
      expect(composition.agentRecovery.recovery).toBe(services?.recovery);
      expect(composition.agentRecovery.plannedRestart).toBe(services?.plannedRestart);
      expect(composition.agentRecovery.commands).toBe(services?.commands);
      expect(composition.agentRecovery.runtimePersistence).toBe(services?.runtimePersistence);
    });
  });

  it("recovers an interrupted execution and persists runtime status without constructor metadata", async () => {
    const { db, threads, build } = recoveryInputs();
    startTurn(db);
    forbidConstructorMetadata();
    const services = build();

    expect(await services.recovery.reconcileOnStartup()).toEqual({ interrupted: [EXECUTION_ID] });
    await services.runtimePersistence.setRuntimeStatus(THREAD_ID, "paused");
    expect(threads.findById(THREAD_ID)?.status).toBe("paused");
    expect(services.runtimePersistence.load(THREAD_ID)).toMatchObject({ provider: "codex", status: "paused" });
    expect(services.commands.list(THREAD_ID)).toEqual([]);
    expect(services.plannedRestart.hasPendingWake(THREAD_ID)).toBe(false);
  });

  it("fails before the late provider registration and invokes that registry after it is bound", async () => {
    const { db, build, setProviders } = recoveryInputs();
    startTurn(db);
    const { recovery } = build();
    await recovery.reconcileOnStartup();
    const input = { threadId: THREAD_ID, turnId: TURN_ID };

    await expect(recovery.resumeTurn(input, async () => undefined)).rejects.toThrow(/NativeProviderRegistry/);

    const providerFailure = new Error("Fixture provider unavailable");
    const registry: ScriptedProviderRegistry = {
      resolve: vi.fn(() => { throw providerFailure; }),
      resolveAll: () => [], shutdown: async () => undefined,
    };

    setProviders(registry);
    await expect(recovery.resumeTurn(input, async () => undefined)).rejects.toBe(providerFailure);
    expect(registry.resolve).toHaveBeenCalledExactlyOnceWith("codex");
  });
});
