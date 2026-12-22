import type { Database } from "bun:sqlite";

import type { BoundaryRunner } from "@mcode/shared/effect";
import type { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import type { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";
import type { CanonicalAgentWriterClient } from "../canonical/canonical-agent-writer-client.js";
import { CanonicalAgentBoundary } from "../canonical/canonical-agent-boundary.js";
import { publishCanonicalAgentEvents } from "../canonical/canonical-agent-store.js";
import { LegacyConversationMigration } from "../conversation/migrations/legacy-conversation-migration.js";
import { NarrativeStore } from "../conversation/narrative/narrative-store.js";
import { ParentAssistantTextCheckpointService } from "../turns/parent-assistant-text-checkpoint-service.js";
import type { ParentAssistantTextRecoveryJournalOptions } from "../turns/parent-assistant-text-checkpoint-store.js";

import type { AgentFeatureResources } from "./agent-feature-effects.js";
import type { createAgentRepositories } from "./register-agent-repositories.js";

/** Build the passive agent projections after database readiness, borrowing the existing persistence owners. */
export function createAgentProjections(input: {
  db: Database;
  writer: ApplicationDatabaseWriter;
  canonicalWriter: CanonicalAgentWriterClient;
  repositories: Pick<ReturnType<typeof createAgentRepositories>, "messages" | "toolCalls" | "thoughts" | "hooks">;
  features: typeof AgentFeatureResources.Service;
  runner: BoundaryRunner<never>;
  persistence: PersistenceScope;
  journalOptions?: ParentAssistantTextRecoveryJournalOptions;
}) {
  const { db, writer, canonicalWriter, repositories, features, runner, persistence } = input;
  const publish = publishCanonicalAgentEvents;
  return {
    canonical: new CanonicalAgentBoundary(db, writer, canonicalWriter, publish, features, runner),
    narrative: new NarrativeStore(repositories.messages, repositories.toolCalls, repositories.thoughts, repositories.hooks, db, persistence),
    checkpoints: new ParentAssistantTextCheckpointService(db, writer, input.journalOptions),
    migration: new LegacyConversationMigration(writer, features, runner),
    publish,
  };
}
