import { afterEach, describe, expect, it, vi } from "vitest";
import { Database } from "bun:sqlite";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { createAgentRosterTestParent, forbidConstructorMetadata, withAgentTestComposition } from "../__tests__/agent-composition-fixture.js";
import { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";
import { CanonicalAgentWriterClient } from "../canonical/canonical-agent-writer-client.js";
import { CanonicalAgentStore, publishCanonicalAgentEvents } from "../canonical/canonical-agent-store.js";
import { MessageStore } from "../conversation/persistence/message-store.js";
import { AgentFeatureResources } from "./agent-feature-effects.js";
import { createAgentRepositories } from "./register-agent-repositories.js";
import { createAgentProjections } from "./agent-projections.js";
import { ProviderDisabledError } from "../../providers/availability/provider-availability-errors.js";
import { agentStorageTestWriter, closeAgentStorageTestDatabases, openAgentStorageTestDatabase } from "../__tests__/agent-storage-fixture.js";

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await closeAgentStorageTestDatabases();
});

function buildProjections() {
  const db = openAgentStorageTestDatabase();
  const writer = agentStorageTestWriter(db);
  const persistence = new PersistenceScope();
  return createAgentProjections({
    db, writer, canonicalWriter: new CanonicalAgentWriterClient(writer, persistence),
    repositories: createAgentRepositories({ db, writer }),
    features: AgentFeatureResources.make(), runner: { run: runBoundary, start: startBoundary }, persistence,
  });
}

describe("agent projection construction", () => {
  it("serves the feature-owned projections through the owning composition", async () => {
    await withAgentTestComposition(async (composition) => {
      const projections = composition.agents.projections;
      const parent = await createAgentRosterTestParent(composition);
      expect(composition.agents.roster.loadRoster({ owningParentThreadId: parent.id }).entries)
        .toMatchObject([{ id: "call:agent", status: "running", prompt: "Inspect the build" }]);
      expect(await projections.migration.runBatch()).toEqual({
        processedMessages: 0, migratedMessages: 0, ambiguousMessages: 0, completed: true,
      });

      const executionId = "00000000-0000-4000-8000-000000002847";
      const seed = new Database(composition.db.filename);
      try {
        new CanonicalAgentStore(seed, () => {}).startParentTurn({
          thread: { id: parent.id, workspaceId: parent.workspace_id, providerId: "claude", createdAt: "2026-12-13T00:00:00.000Z" },
          turnId: "projection-turn", executionId, permissionMode: "full", providerIdentities: [],
          projectUserMessage: () => new MessageStore(seed).create(parent.id, "user", "Inspect", 1),
        });
      } finally {
        seed.close(true);
      }
      projections.checkpoints.recoveryJournal.append([{
        executionId, threadId: parent.id, turnId: "projection-turn", sequence: 1, text: "Recovered reply",
      }]);
      expect(projections.checkpoints.restore(executionId)).toBe("");
      expect(await composition.agentRecovery.recovery.reconcileOnStartup()).toEqual({ interrupted: [executionId] });
      expect(composition.repositories.agents.messages.listByThread(parent.id, 10).messages).toContainEqual(expect.objectContaining({
        role: "assistant", content: "Recovered reply", outcome: "interrupted",
      }));
      expect(projections.checkpoints.restore(executionId)).toBe("");

      const publications: { threadId: string; events: readonly Record<string, unknown>[] }[] = [];
      projections.canonical.bindAcceptedSynthesizedPublications((threadId, events) => {
        publications.push({ threadId, events });
        return composition.agents.progress.acceptSynthesizedPublications(threadId, events);
      });
      vi.spyOn(composition.providerRuntime.availability, "assertUsable").mockImplementation(() => {
        throw new ProviderDisabledError("codex");
      });
      const thread = await composition.repositories.threads.threads.create(parent.workspace_id, "Projection sharing", "direct", "main", false, "codex");
      await expect(composition.agentFacade.sendMessage({ threadId: thread.id, content: "hello", permissionMode: "default" }))
        .rejects.toBeInstanceOf(ProviderDisabledError);
      expect(publications).toEqual([{ threadId: thread.id, events: [{ type: "providerUnavailable", threadId: thread.id, providerId: "codex", reason: "disabled", configuredPath: undefined }] }]);
      expect(projections.publish).toBe(publishCanonicalAgentEvents);
    });
  });

  it("reads projections and commits a migration checkpoint without constructor metadata", async () => {
    forbidConstructorMetadata();
    const projections = buildProjections();

    expect(projections.canonical.loadThread("missing")).toBeNull();
    expect(projections.narrative.load("missing")).toEqual([]);
    expect(projections.checkpoints.restore("missing")).toBe("");
    expect(await projections.migration.runBatch()).toEqual({
      processedMessages: 0, migratedMessages: 0, ambiguousMessages: 0, completed: true,
    });
  });
});
