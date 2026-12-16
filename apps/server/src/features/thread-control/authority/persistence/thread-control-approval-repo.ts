import type { Effect } from "effect";
import type { PersistenceFailure } from "../../../../runtime/persistence/sqlite/database-writer.js";
import { repositoryWriteEffect } from "../../../../runtime/persistence/sqlite/repository-write-effect.js";
import { inject, injectable } from "tsyringe";
import type { Database } from "bun:sqlite";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { ThreadControlApprovalStore } from "./thread-control-approval-store.js";
import { threadControlApprovalWriteOperations } from "./thread-control-approval-write-operations.js";
export type { PendingDelegatedTaskApproval } from "./thread-control-approval-store.js";
export type { PendingThreadCreateApproval, PendingThreadSendApproval, PendingThreadStopApproval, MalformedThreadCreateApproval, PendingThreadControlApproval, RecoverableThreadCreateApproval, ThreadControlApprovalOperation } from "./thread-control-approval-store.js";

/** Read-only queries and committed mutations for ThreadControlApprovalRepo. */
@injectable()
export class ThreadControlApprovalRepo {
  private readonly reader: ThreadControlApprovalStore;

  constructor(@inject("Database") db: Database, @inject(ApplicationDatabaseWriter) private readonly writer: ApplicationDatabaseWriter) {
    this.reader = new ThreadControlApprovalStore(db);
  }

  /** Persist a protected task launch before its child exists. */
  createDelegate(input: Parameters<ThreadControlApprovalStore["createDelegate"]>[0]) {
    return this.writer.execute(threadControlApprovalWriteOperations.createDelegate, [input]);
  }

  /** Commits createDelegate through the writer with typed persistence failures. */
  createDelegateEffect(input: Parameters<ThreadControlApprovalStore["createDelegate"]>[0]): Effect.Effect<ReturnType<ThreadControlApprovalStore["createDelegate"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadControlApprovalWriteOperations.createDelegate.name, () => this.createDelegate(input));
  }

  /** Read a task approval's mutable decision state. */
  status(approvalId: string) { return this.reader.status(approvalId); }

  create(input: Parameters<ThreadControlApprovalStore["create"]>[0]): Promise<ReturnType<ThreadControlApprovalStore["create"]>> {
    return this.writer.execute(threadControlApprovalWriteOperations.create, [input]);
  }

  /** Commits create through the writer with typed persistence failures. */
  createEffect(input: Parameters<ThreadControlApprovalStore["create"]>[0]): Effect.Effect<ReturnType<ThreadControlApprovalStore["create"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadControlApprovalWriteOperations.create.name, () => this.create(input));
  }

  createSend(input: Parameters<ThreadControlApprovalStore["createSend"]>[0]): Promise<ReturnType<ThreadControlApprovalStore["createSend"]>> {
    return this.writer.execute(threadControlApprovalWriteOperations.createSend, [input]);
  }

  /** Commits createSend through the writer with typed persistence failures. */
  createSendEffect(input: Parameters<ThreadControlApprovalStore["createSend"]>[0]): Effect.Effect<ReturnType<ThreadControlApprovalStore["createSend"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadControlApprovalWriteOperations.createSend.name, () => this.createSend(input));
  }

  createStop(input: Parameters<ThreadControlApprovalStore["createStop"]>[0]): Promise<ReturnType<ThreadControlApprovalStore["createStop"]>> {
    return this.writer.execute(threadControlApprovalWriteOperations.createStop, [input]);
  }

  /** Commits createStop through the writer with typed persistence failures. */
  createStopEffect(input: Parameters<ThreadControlApprovalStore["createStop"]>[0]): Effect.Effect<ReturnType<ThreadControlApprovalStore["createStop"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadControlApprovalWriteOperations.createStop.name, () => this.createStop(input));
  }

  claim(approvalId: Parameters<ThreadControlApprovalStore["claim"]>[0]): Promise<ReturnType<ThreadControlApprovalStore["claim"]>> {
    return this.writer.execute(threadControlApprovalWriteOperations.claim, [approvalId]);
  }

  /** Commits claim through the writer with typed persistence failures. */
  claimEffect(approvalId: Parameters<ThreadControlApprovalStore["claim"]>[0]): Effect.Effect<ReturnType<ThreadControlApprovalStore["claim"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadControlApprovalWriteOperations.claim.name, () => this.claim(approvalId));
  }

  setOperationPhase(approvalId: Parameters<ThreadControlApprovalStore["setOperationPhase"]>[0], phase: Parameters<ThreadControlApprovalStore["setOperationPhase"]>[1]): Promise<ReturnType<ThreadControlApprovalStore["setOperationPhase"]>> {
    return this.writer.execute(threadControlApprovalWriteOperations.setOperationPhase, [approvalId, phase]);
  }

  /** Commits setOperationPhase through the writer with typed persistence failures. */
  setOperationPhaseEffect(approvalId: Parameters<ThreadControlApprovalStore["setOperationPhase"]>[0], phase: Parameters<ThreadControlApprovalStore["setOperationPhase"]>[1]): Effect.Effect<ReturnType<ThreadControlApprovalStore["setOperationPhase"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadControlApprovalWriteOperations.setOperationPhase.name, () => this.setOperationPhase(approvalId, phase));
  }

  listProcessing(): ReturnType<ThreadControlApprovalStore["listProcessing"]> {
    return this.reader.listProcessing();
  }

  requeue(approvalId: Parameters<ThreadControlApprovalStore["requeue"]>[0]): Promise<ReturnType<ThreadControlApprovalStore["requeue"]>> {
    return this.writer.execute(threadControlApprovalWriteOperations.requeue, [approvalId]);
  }

  /** Commits requeue through the writer with typed persistence failures. */
  requeueEffect(approvalId: Parameters<ThreadControlApprovalStore["requeue"]>[0]): Effect.Effect<ReturnType<ThreadControlApprovalStore["requeue"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadControlApprovalWriteOperations.requeue.name, () => this.requeue(approvalId));
  }

  requeueRecoveredProvisioning(approvalId: Parameters<ThreadControlApprovalStore["requeueRecoveredProvisioning"]>[0]): Promise<ReturnType<ThreadControlApprovalStore["requeueRecoveredProvisioning"]>> {
    return this.writer.execute(threadControlApprovalWriteOperations.requeueRecoveredProvisioning, [approvalId]);
  }

  /** Commits requeueRecoveredProvisioning through the writer with typed persistence failures. */
  requeueRecoveredProvisioningEffect(approvalId: Parameters<ThreadControlApprovalStore["requeueRecoveredProvisioning"]>[0]): Effect.Effect<ReturnType<ThreadControlApprovalStore["requeueRecoveredProvisioning"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadControlApprovalWriteOperations.requeueRecoveredProvisioning.name, () => this.requeueRecoveredProvisioning(approvalId));
  }

  settle(approvalId: Parameters<ThreadControlApprovalStore["settle"]>[0], status: Parameters<ThreadControlApprovalStore["settle"]>[1]): Promise<ReturnType<ThreadControlApprovalStore["settle"]>> {
    return this.writer.execute(threadControlApprovalWriteOperations.settle, [approvalId, status]);
  }

  /** Commits settle through the writer with typed persistence failures. */
  settleEffect(approvalId: Parameters<ThreadControlApprovalStore["settle"]>[0], status: Parameters<ThreadControlApprovalStore["settle"]>[1]): Effect.Effect<ReturnType<ThreadControlApprovalStore["settle"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadControlApprovalWriteOperations.settle.name, () => this.settle(approvalId, status));
  }

  listPendingByThread(threadId: Parameters<ThreadControlApprovalStore["listPendingByThread"]>[0]): ReturnType<ThreadControlApprovalStore["listPendingByThread"]> {
    return this.reader.listPendingByThread(threadId);
  }

  listPendingBySourceThread(sourceThreadId: Parameters<ThreadControlApprovalStore["listPendingBySourceThread"]>[0]): ReturnType<ThreadControlApprovalStore["listPendingBySourceThread"]> {
    return this.reader.listPendingBySourceThread(sourceThreadId);
  }

  listPending(): ReturnType<ThreadControlApprovalStore["listPending"]> {
    return this.reader.listPending();
  }

  requeueDispatch(approvalId: Parameters<ThreadControlApprovalStore["requeueDispatch"]>[0]): Promise<ReturnType<ThreadControlApprovalStore["requeueDispatch"]>> {
    return this.writer.execute(threadControlApprovalWriteOperations.requeueDispatch, [approvalId]);
  }

  /** Commits requeueDispatch through the writer with typed persistence failures. */
  requeueDispatchEffect(approvalId: Parameters<ThreadControlApprovalStore["requeueDispatch"]>[0]): Effect.Effect<ReturnType<ThreadControlApprovalStore["requeueDispatch"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadControlApprovalWriteOperations.requeueDispatch.name, () => this.requeueDispatch(approvalId));
  }
}
