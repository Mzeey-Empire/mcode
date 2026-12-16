import { inject, injectable } from "tsyringe";
import type { Database } from "bun:sqlite";
import type { Effect } from "effect";
import type { PersistenceFailure } from "../../../../runtime/persistence/sqlite/database-writer.js";
import { repositoryWriteEffect } from "../../../../runtime/persistence/sqlite/repository-write-effect.js";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { PlanStore } from "./plan-store.js";
import { planWriteOperations } from "./plan-write-operations.js";

/** Read-only queries and committed mutations for PlanRepo. */
@injectable()
export class PlanRepo {
  private readonly reader: PlanStore;

  constructor(@inject("Database") db: Database, @inject(ApplicationDatabaseWriter) private readonly writer: ApplicationDatabaseWriter) {
    this.reader = new PlanStore(db);
  }

  /** Persist a capture through the application writer. */
  create(...input: Parameters<PlanStore["create"]>): Promise<ReturnType<PlanStore["create"]>> {
    return this.writer.execute(planWriteOperations.create, input);
  }

  /** Commit a capture through the existing instance seam with typed failures. */
  createEffect(...input: Parameters<PlanStore["create"]>): Effect.Effect<ReturnType<PlanStore["create"]>, PersistenceFailure> {
    return repositoryWriteEffect(planWriteOperations.create.name, () => this.create(...input));
  }

  listByThread(threadId: Parameters<PlanStore["listByThread"]>[0]): ReturnType<PlanStore["listByThread"]> {
    return this.reader.listByThread(threadId);
  }

  /** Saved comment rows on the read connection. */
  listComments(threadId: string) { return this.reader.listComments(threadId); }

  getLatestForThread(threadId: Parameters<PlanStore["getLatestForThread"]>[0]): ReturnType<PlanStore["getLatestForThread"]> {
    return this.reader.getLatestForThread(threadId);
  }

  getById(planId: Parameters<PlanStore["getById"]>[0]): ReturnType<PlanStore["getById"]> {
    return this.reader.getById(planId);
  }

  getByMessageId(messageId: Parameters<PlanStore["getByMessageId"]>[0]): ReturnType<PlanStore["getByMessageId"]> {
    return this.reader.getByMessageId(messageId);
  }
}
