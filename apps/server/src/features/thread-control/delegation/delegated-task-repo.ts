import type { Effect } from "effect";
import type { PersistenceFailure } from "../../../runtime/persistence/sqlite/database-writer.js";
import { repositoryWriteEffect } from "../../../runtime/persistence/sqlite/repository-write-effect.js";
import type { Database } from "bun:sqlite";
import { inject, injectable } from "tsyringe";
import { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { DelegatedTaskStore, type ClaimTaskInput, type ClaimResult } from "./delegated-task-store.js";
import { claimDelegatedTask, claimTaskNotices, settleTaskNotices, returnTaskNotices, acknowledgeTaskNotice } from "./delegated-task-write-operations.js";

/** Read-only receipt queries and committed claims through the application writer. */
@injectable()
export class DelegatedTaskRepo {
  private readonly reader;

  constructor(@inject("Database") db: Database, @inject(ApplicationDatabaseWriter) private readonly writer: ApplicationDatabaseWriter) {
    this.reader = new DelegatedTaskStore(db);
  }

  /** Atomically reserve a Coordinator's retry key. */
  claim(input: ClaimTaskInput): Promise<ClaimResult> { return this.writer.execute(claimDelegatedTask, [input]); }

  /** Commits claim through the writer with typed persistence failures. */
  claimEffect(input: ClaimTaskInput): Effect.Effect<ClaimResult, PersistenceFailure> {
    return repositoryWriteEffect(claimDelegatedTask.name, () => this.claim(input));
  }
  /** Read only tasks owned by the authenticated Coordinator. */
  find(taskId: string, coordinatorThreadId: string) { return this.reader.find(taskId, coordinatorThreadId); }
  /** Recover the immutable plan for an identical retry. */
  findByRequest(coordinatorThreadId: string, clientRequestId: string) { return this.reader.findByRequest(coordinatorThreadId, clientRequestId); }
  /** Read by identity for trusted human approval recovery. */
  get(taskId: string) { return this.reader.get(taskId); }
  /** Read the coordinator's roster receipts. */
  listByCoordinator(coordinatorThreadId: string) { return this.reader.listByCoordinator(coordinatorThreadId); }
  /** Read receipts without durable terminal evidence for attention derivation. */
  listUnfinishedCandidates(coordinatorThreadId?: string, resumingTurnIds?: ReadonlySet<string>) {
    return this.reader.listUnfinishedCandidates(coordinatorThreadId, resumingTurnIds);
  }
  /** Read exact source identities in creator-turn order. */
  sourceCalls(coordinatorThreadId: string, creatorTurnId: string) { return this.reader.sourceCalls(coordinatorThreadId, creatorTurnId); }
  /** Enumerate receipts for wake recovery. */
  listAll() { return this.reader.listAll(); }
  /** Reserve a notice batch through the sole database writer. */
  claimNotices(...args: Parameters<DelegatedTaskStore["claimNotices"]>) { return this.writer.execute(claimTaskNotices, args); }

  /** Commits claimNotices through the writer with typed persistence failures. */
  claimNoticesEffect(...args: Parameters<DelegatedTaskStore["claimNotices"]>): Effect.Effect<ReturnType<DelegatedTaskStore["claimNotices"]>, PersistenceFailure> {
    return repositoryWriteEffect(claimTaskNotices.name, () => this.claimNotices(...args));
  }
  /** Settle accepted notices. */
  settleNotices(wakeId: string) { return this.writer.execute(settleTaskNotices, wakeId); }

  /** Commits settleNotices through the writer with typed persistence failures. */
  settleNoticesEffect(wakeId: string): Effect.Effect<ReturnType<DelegatedTaskStore["settleNotices"]>, PersistenceFailure> {
    return repositoryWriteEffect(settleTaskNotices.name, () => this.settleNotices(wakeId));
  }
  /** Release unaccepted notices. */
  returnNotices(wakeId: string) { return this.writer.execute(returnTaskNotices, wakeId); }

  /** Commits returnNotices through the writer with typed persistence failures. */
  returnNoticesEffect(wakeId: string): Effect.Effect<ReturnType<DelegatedTaskStore["returnNotices"]>, PersistenceFailure> {
    return repositoryWriteEffect(returnTaskNotices.name, () => this.returnNotices(wakeId));
  }
  /** Acknowledge a result the Coordinator read. */
  acknowledge(taskId: string, key: string) { return this.writer.execute(acknowledgeTaskNotice, [taskId, key]); }

  /** Commits acknowledge through the writer with typed persistence failures. */
  acknowledgeEffect(taskId: string, key: string): Effect.Effect<ReturnType<DelegatedTaskStore["acknowledge"]>, PersistenceFailure> {
    return repositoryWriteEffect(acknowledgeTaskNotice.name, () => this.acknowledge(taskId, key));
  }
}
