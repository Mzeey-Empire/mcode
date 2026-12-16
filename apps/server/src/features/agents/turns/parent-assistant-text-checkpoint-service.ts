import type { Effect } from "effect";
import type { PersistenceFailure } from "../../../runtime/persistence/sqlite/database-writer.js";
import { repositoryWriteEffect } from "../../../runtime/persistence/sqlite/repository-write-effect.js";
import type { Database } from "bun:sqlite";
import { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { ParentAssistantTextCheckpointStore, type ParentAssistantTextCheckpointInput,
  type ParentAssistantTextRecoveryJournalChunk, type ParentAssistantTextRecoveryJournalOptions } from "./parent-assistant-text-checkpoint-store.js";
import { resolveRecoveryJournalDirectory } from "./parent-assistant-text-recovery-journal-record.js";
import { ParentAssistantTextServingRecoveryJournal } from "./parent-assistant-text-serving-recovery-journal.js";
import { parentAssistantTextWriteOperations } from "./parent-assistant-text-write-operations.js";

export * from "./parent-assistant-text-checkpoint-store.js";

/** Read provisional text on main and commit its mutations through the application writer. */
export class ParentAssistantTextCheckpointService {
  private readonly reader: ParentAssistantTextCheckpointStore;
  private readonly servingJournal: ParentAssistantTextServingRecoveryJournal;
  constructor(db: Database,
    private readonly writer: ApplicationDatabaseWriter,
    options: ParentAssistantTextRecoveryJournalOptions = {}) {
    this.reader = new ParentAssistantTextCheckpointStore(db, undefined, options);
    this.servingJournal = new ParentAssistantTextServingRecoveryJournal(resolveRecoveryJournalDirectory(db, options));
  }

  /** Worker-owned journal handle for tests and startup fixtures that plant a crashed worker's journal. */
  get recoveryJournal() { return this.reader.recoveryJournal; }

  /** Commit one bounded ordered chunk before reporting its durable position. */
  appendChunk(inputs: readonly ParentAssistantTextCheckpointInput[]) {
    return this.writer.execute(parentAssistantTextWriteOperations.appendChunk, [...inputs]);
  }

  /** Commit one validated journal record without removing the source file. */
  appendRecoveredChunk(input: ParentAssistantTextRecoveryJournalChunk) {
    return this.writer.execute(parentAssistantTextWriteOperations.appendRecoveredChunk, input);
  }

  /** Remove recovery journals only after their complete records have committed. */
  importRecoveryJournals(): Promise<string[]> {
    return this.servingJournal.drainAllAsync(async (input) => {
      await this.appendRecoveredChunk(input);
    });
  }

  /** Restore the exact committed prefix without a storage mutation. */
  restore(executionId: string): string { return this.reader.restore(executionId); }

  /** Restore committed chunks in accepted order. */
  restoreChunks(executionId: string) { return this.reader.restoreChunks(executionId); }

  /** Discard unfinished checkpoint rows before deleting their filesystem fallback. */
  async reset(executionId: string): Promise<boolean> {
    const reset = await this.writer.execute(parentAssistantTextWriteOperations.reset, executionId);
    if (reset) this.discardRecoveryJournal(executionId);
    return reset;
  }

  /** Commit the retry reset before admitting a fresh text generation. */
  async resetForRetry(executionId: string): Promise<boolean> {
    const reset = await this.writer.execute(parentAssistantTextWriteOperations.resetForRetry, executionId);
    if (reset) this.discardRecoveryJournal(executionId);
    return reset;
  }

  /** Delete provisional rows only after the writer verifies a terminal canonical checkpoint. */
  async retire(executionId: string): Promise<boolean> {
    const retired = await this.writer.execute(parentAssistantTextWriteOperations.retire, executionId);
    if (retired) this.discardRecoveryJournal(executionId);
    return retired;
  }

  /** Retire stale checkpoint rows whose canonical execution is already terminal. */
  retireTerminalCheckpoints(): Promise<number> {
    return this.writer.execute(parentAssistantTextWriteOperations.retireTerminalCheckpoints, undefined);
  }

  /** Remove a journal after its equivalent canonical projection has committed. */
  discardRecoveryJournal(executionId: string): void { this.servingJournal.discard(executionId); }

  /** Commits appendChunk through the Promise facade with typed persistence failures. */
  appendChunkEffect(...args: Parameters<ParentAssistantTextCheckpointService["appendChunk"]>): Effect.Effect<Awaited<ReturnType<ParentAssistantTextCheckpointService["appendChunk"]>>, PersistenceFailure> {
    return repositoryWriteEffect(parentAssistantTextWriteOperations.appendChunk.name, () => this.appendChunk(...args));
  }

  /** Commits appendRecoveredChunk through the Promise facade with typed persistence failures. */
  appendRecoveredChunkEffect(...args: Parameters<ParentAssistantTextCheckpointService["appendRecoveredChunk"]>): Effect.Effect<Awaited<ReturnType<ParentAssistantTextCheckpointService["appendRecoveredChunk"]>>, PersistenceFailure> {
    return repositoryWriteEffect(parentAssistantTextWriteOperations.appendRecoveredChunk.name, () => this.appendRecoveredChunk(...args));
  }

  /** Commits importRecoveryJournals through the Promise facade with typed persistence failures. */
  importRecoveryJournalsEffect(...args: Parameters<ParentAssistantTextCheckpointService["importRecoveryJournals"]>): Effect.Effect<Awaited<ReturnType<ParentAssistantTextCheckpointService["importRecoveryJournals"]>>, PersistenceFailure> {
    return repositoryWriteEffect("parentText.importRecoveryJournals", () => this.importRecoveryJournals(...args));
  }

  /** Commits reset through the Promise facade with typed persistence failures. */
  resetEffect(...args: Parameters<ParentAssistantTextCheckpointService["reset"]>): Effect.Effect<Awaited<ReturnType<ParentAssistantTextCheckpointService["reset"]>>, PersistenceFailure> {
    return repositoryWriteEffect(parentAssistantTextWriteOperations.reset.name, () => this.reset(...args));
  }

  /** Commits resetForRetry through the Promise facade with typed persistence failures. */
  resetForRetryEffect(...args: Parameters<ParentAssistantTextCheckpointService["resetForRetry"]>): Effect.Effect<Awaited<ReturnType<ParentAssistantTextCheckpointService["resetForRetry"]>>, PersistenceFailure> {
    return repositoryWriteEffect(parentAssistantTextWriteOperations.resetForRetry.name, () => this.resetForRetry(...args));
  }

  /** Commits retire through the Promise facade with typed persistence failures. */
  retireEffect(...args: Parameters<ParentAssistantTextCheckpointService["retire"]>): Effect.Effect<Awaited<ReturnType<ParentAssistantTextCheckpointService["retire"]>>, PersistenceFailure> {
    return repositoryWriteEffect(parentAssistantTextWriteOperations.retire.name, () => this.retire(...args));
  }

  /** Commits retireTerminalCheckpoints through the Promise facade with typed persistence failures. */
  retireTerminalCheckpointsEffect(...args: Parameters<ParentAssistantTextCheckpointService["retireTerminalCheckpoints"]>): Effect.Effect<Awaited<ReturnType<ParentAssistantTextCheckpointService["retireTerminalCheckpoints"]>>, PersistenceFailure> {
    return repositoryWriteEffect(parentAssistantTextWriteOperations.retireTerminalCheckpoints.name, () => this.retireTerminalCheckpoints(...args));
  }
}
