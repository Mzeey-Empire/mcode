import { Effect } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { repositoryWriteEffect } from "../../../../runtime/persistence/sqlite/repository-write-effect.js";
import type { PersistenceFailure } from "../../../../runtime/persistence/sqlite/database-writer.js";
import { AgentFeatureResources } from "../../composition/agent-feature-effects.js";
import { conversationConversionWriteOperations } from "./conversation-conversion-write-operations.js";

/** Materialize canonical display rows through bounded writer-owned checkpoints. */
export class ConversationDisplayMaterializer {
  constructor(
    private readonly writer: ApplicationDatabaseWriter,
    private readonly resources: typeof AgentFeatureResources.Service = AgentFeatureResources.make(),
    private readonly runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /** Resolve after one bounded checkpoint commits; true means conversion is complete. */
  runBatch(): Promise<boolean> {
    return this.writer.execute(conversationConversionWriteOperations.displayBatch, undefined);
  }

  /** Complete startup conversion without holding the writer across checkpoints. */
  runToCompletion(): Promise<void> {
    return this.resources.run(this.runner, this.runToCompletionEffect().pipe(
      Effect.catch((failure) => Effect.die(failure.cause)),
    ));
  }

  /** Stop the continuation between bounded, durably acknowledged display checkpoints. */
  runToCompletionEffect(): Effect.Effect<void, PersistenceFailure> {
    return Effect.gen({ self: this }, function* () {
      let complete = yield* repositoryWriteEffect(conversationConversionWriteOperations.displayBatch.name, () => this.runBatch());
      while (!complete) {
        yield* Effect.yieldNow;
        complete = yield* repositoryWriteEffect(conversationConversionWriteOperations.displayBatch.name, () => this.runBatch());
      }
    });
  }
}
