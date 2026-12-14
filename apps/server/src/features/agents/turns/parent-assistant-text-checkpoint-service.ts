import type { Effect } from "effect";
import type { PersistenceFailure } from "../../../runtime/persistence/sqlite/database-writer.js";
import { repositoryWriteEffect } from "../../../runtime/persistence/sqlite/repository-write-effect.js";
import type { Database } from "bun:sqlite";
import { ApplicationDatabaseWriter, DATABASE_WRITER_MAX_PENDING, DatabaseWriterAdmissionFull } from "../../../runtime/persistence/sqlite/application-database-writer.js";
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
  private readonly pendingExecutions = new Map<string, Promise<unknown>>();
  private pendingOperations = 0;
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
    const chunk = [...inputs];
    return this.serialize(inputs[0]?.executionId ?? "", () =>
      this.writer.execute(parentAssistantTextWriteOperations.appendChunk, chunk));
  }

  /** Commit one validated journal record without removing the source file. */
  appendRecoveredChunk(input: ParentAssistantTextRecoveryJournalChunk) {
    return this.serialize(input.executionId, () =>
      this.writer.execute(parentAssistantTextWriteOperations.appendRecoveredChunk, input));
  }

  /** Import complete journals without retiring them before canonical terminal projection. */
  async importRecoveryJournals(): Promise<string[]> {
    const executionIds = await this.servingJournal.listExecutionIds();
    for (const executionId of executionIds) {
      await this.serialize(executionId, () => this.servingJournal.drainAsync(executionId, (input) =>
        this.writer.execute(parentAssistantTextWriteOperations.appendRecoveredChunk, input)));
    }
    return executionIds;
  }

  /** Restore the exact committed prefix without a storage mutation. */
  restore(executionId: string): string { return this.reader.restore(executionId); }

  /** Restore committed chunks in accepted order. */
  restoreChunks(executionId: string) { return this.reader.restoreChunks(executionId); }

  /** Discard unfinished checkpoint rows before deleting their filesystem fallback. */
  reset(executionId: string): Promise<boolean> {
    return this.serialize(executionId, async () => {
      const reset = await this.writer.execute(parentAssistantTextWriteOperations.reset, executionId);
      if (reset) await this.servingJournal.discard(executionId);
      return reset;
    });
  }

  /** Commit the retry reset before admitting a fresh text generation. */
  resetForRetry(executionId: string): Promise<boolean> {
    return this.serialize(executionId, async () => {
      const reset = await this.writer.execute(parentAssistantTextWriteOperations.resetForRetry, executionId);
      if (reset) await this.servingJournal.discard(executionId);
      return reset;
    });
  }

  /** Delete provisional rows only after the writer verifies a terminal canonical checkpoint. */
  retire(executionId: string): Promise<boolean> {
    return this.serialize(executionId, async () => {
      const retired = await this.writer.execute(parentAssistantTextWriteOperations.retire, executionId);
      if (retired) await this.servingJournal.discard(executionId);
      return retired;
    });
  }

  /** Retire stale checkpoint rows whose canonical execution is already terminal. */
  async retireTerminalCheckpoints(): Promise<number> {
    const retired = await this.writer.execute(parentAssistantTextWriteOperations.retireTerminalCheckpoints, undefined);
    for (const executionId of await this.servingJournal.listExecutionIds()) await this.retire(executionId);
    return retired;
  }

  /** Remove a journal after its equivalent canonical projection has committed. */
  discardRecoveryJournal(executionId: string): Promise<void> {
    return this.serialize(executionId, () => this.servingJournal.discard(executionId));
  }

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

  private async serialize<Result>(executionId: string, operation: () => Promise<Result>): Promise<Result> {
    if (this.pendingOperations >= DATABASE_WRITER_MAX_PENDING) {
      throw new DatabaseWriterAdmissionFull("Assistant text checkpoint admission is full");
    }
    this.pendingOperations += 1;
    const previous = this.pendingExecutions.get(executionId) ?? Promise.resolve();
    // A rejected drain must still let an explicit reset or a later recovery attempt proceed.
    const pending = previous.then(operation, operation);
    this.pendingExecutions.set(executionId, pending);
    try {
      return await pending;
    } finally {
      this.pendingOperations -= 1;
      if (this.pendingExecutions.get(executionId) === pending) this.pendingExecutions.delete(executionId);
    }
  }
}
