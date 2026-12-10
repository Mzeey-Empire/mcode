import { inject, injectable } from "tsyringe";
import { Effect } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { repositoryWriteEffect } from "../../../../runtime/persistence/sqlite/repository-write-effect.js";
import type { PersistenceFailure } from "../../../../runtime/persistence/sqlite/database-writer.js";
import { AgentFeatureResources } from "../../composition/agent-feature-effects.js";
import { conversationConversionWriteOperations } from "./conversation-conversion-write-operations.js";
import type { LegacyConversationMigrationBatchResult } from "./legacy-conversation-migration-store.js";

export {
  LEGACY_CONVERSATION_MIGRATION_VERSION,
  LEGACY_CONVERSATION_MIGRATION_MAX_NARRATIVE_ITEMS,
  LEGACY_CONVERSATION_MIGRATION_MAX_BYTES,
  LEGACY_CONVERSATION_MIGRATION_MAX_LINEAGE_DEPTH,
} from "./legacy-conversation-migration-store.js";
export type { LegacyConversationMigrationBatchResult, LegacyConversationMigrationFailureHooks } from "./legacy-conversation-migration-store.js";

/** Run resumable legacy conversion without mutating the main reader connection. */
@injectable()
export class LegacyConversationMigration {
  constructor(
    @inject(ApplicationDatabaseWriter) private readonly writer: ApplicationDatabaseWriter,
    @inject(AgentFeatureResources.key) private readonly resources: typeof AgentFeatureResources.Service = AgentFeatureResources.make(),
    @inject("EffectRunner") private readonly runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /** Resolve after one bounded checkpoint commits. */
  runBatch(): Promise<LegacyConversationMigrationBatchResult> {
    return this.writer.execute(conversationConversionWriteOperations.legacyBatch, undefined);
  }

  /** Allow other queued commands between complete durable conversion checkpoints. */
  runToCompletion(): Promise<LegacyConversationMigrationBatchResult> {
    return this.resources.run(this.runner, this.runToCompletionEffect().pipe(
      Effect.catch((failure) => Effect.die(failure.cause)),
    ));
  }

  /** Interrupt between checkpoints while preserving an admitted batch through acknowledgement. */
  runToCompletionEffect(): Effect.Effect<LegacyConversationMigrationBatchResult, PersistenceFailure> {
    return Effect.gen({ self: this }, function* () {
      let result = yield* repositoryWriteEffect(conversationConversionWriteOperations.legacyBatch.name, () => this.runBatch());
      while (!result.completed) {
        yield* Effect.yieldNow;
        result = yield* repositoryWriteEffect(conversationConversionWriteOperations.legacyBatch.name, () => this.runBatch());
      }
      return result;
    });
  }
}
