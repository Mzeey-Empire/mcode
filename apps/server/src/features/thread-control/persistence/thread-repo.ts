import type { Effect } from "effect";
import type { PersistenceFailure } from "../../../runtime/persistence/sqlite/database-writer.js";
import { repositoryWriteEffect } from "../../../runtime/persistence/sqlite/repository-write-effect.js";
import type { Thread } from "@mcode/contracts/models/thread";
import type { Database } from "bun:sqlite";
import type { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { ThreadStore, MAX_ACTIVE_WORKTREE_OWNERSHIP_PATHS } from "./thread-store.js";
import { threadWriteOperations } from "./thread-write-operations.js";
import type { ThreadAttentionService } from "../attention/thread-attention-service.js";
import { broadcast } from "../../../application/transport/push.js";
import type { PullRequestLinkFunnel } from "../../pull-requests/links/pull-request-link-funnel.js";
import { isWorkspaceDeleting, isWorkspaceMoving } from "../../projects/lifecycle/workspace-move-gate.js";
import { providerThreadCreated } from "../../replay/provider-replay-runtime.js";
export type { ActiveWorktreePathSet, CompletedThreadRetentionRecord, CompletedThreadDeadlineUpdate } from "./thread-store.js";
export { MAX_ACTIVE_WORKTREE_OWNERSHIP_PATHS } from "./thread-store.js";

/** Marks a lifecycle push as an automatic completion. */
export type ThreadCompletedBy = "auto";

/** Read-only queries and committed mutations for ThreadRepo. */
export class ThreadRepo {
  private readonly overrideListeners = new Set<(threadId: string) => void>();

  /** Observe committed merge-completion override writes from every caller. */
  onAutoCompleteOverrideChanged(listener: (threadId: string) => void): () => void {
    this.overrideListeners.add(listener);
    return () => { this.overrideListeners.delete(listener); };
  }

  /** Read-model invalidation connected by the application composition root. */
  attention?: Pick<ThreadAttentionService, "invalidate">;
  /** Committed checkout link clears are published by the same PR funnel as observations. */
  pullRequests?: Pick<PullRequestLinkFunnel, "publishCommitted">;
  private readonly reader: ThreadStore;

  constructor(db: Database, private readonly writer: ApplicationDatabaseWriter) {
    this.reader = new ThreadStore(db);
  }

  async create(workspaceId: Parameters<ThreadStore["create"]>[0], title: Parameters<ThreadStore["create"]>[1], mode: Parameters<ThreadStore["create"]>[2], branch: Parameters<ThreadStore["create"]>[3], worktreeManaged: Parameters<ThreadStore["create"]>[4] = true, provider: Parameters<ThreadStore["create"]>[5] = "claude", lineage?: Parameters<ThreadStore["create"]>[6], checkoutState: Parameters<ThreadStore["create"]>[7] = "named", baseBranch: Parameters<ThreadStore["create"]>[8] = null): Promise<ReturnType<ThreadStore["create"]>> {
    if (isWorkspaceDeleting(workspaceId)) throw new Error("The workspace is being deleted");
    if (isWorkspaceMoving(workspaceId)) throw new Error("The workspace is moving to a project");
    const thread = await this.writer.execute(threadWriteOperations.create, [workspaceId, title, mode, branch, worktreeManaged, provider, lineage, checkoutState, baseBranch]);
    providerThreadCreated(thread.id, lineage?.delegation?.coordinatorThreadId);
    broadcast("thread.created", { thread });
    return thread;
  }

  /** Commits create through the writer with typed persistence failures. */
  createEffect(workspaceId: Parameters<ThreadStore["create"]>[0], title: Parameters<ThreadStore["create"]>[1], mode: Parameters<ThreadStore["create"]>[2], branch: Parameters<ThreadStore["create"]>[3], worktreeManaged: Parameters<ThreadStore["create"]>[4] = true, provider: Parameters<ThreadStore["create"]>[5] = "claude", lineage?: Parameters<ThreadStore["create"]>[6], checkoutState: Parameters<ThreadStore["create"]>[7] = "named", baseBranch: Parameters<ThreadStore["create"]>[8] = null): Effect.Effect<ReturnType<ThreadStore["create"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.create.name, () => this.create(workspaceId, title, mode, branch, worktreeManaged, provider, lineage, checkoutState, baseBranch));
  }

  /** Read the complete sidebar index across workspaces without a row cap. */
  listAll(): ReturnType<ThreadStore["listAll"]> {
    return this.reader.listAll();
  }

  /** Reconcile all thread kinds after startup or a setting change. */
  listAutoCompleteCandidates(): Thread[] {
    return this.reader.listAutoCompleteCandidates();
  }

  /** Read durable pending and claimed PR notices. */
  hasPendingPullRequestNotices(id: string): boolean {
    return this.reader.hasPendingPullRequestNotices(id);
  }

  /** Keep links awaiting launch repair in the automatic completion decision. */
  hasUnrepairedPullRequestLinks(id: string): boolean {
    return this.reader.hasUnrepairedPullRequestLinks(id);
  }

  findById(id: Parameters<ThreadStore["findById"]>[0], options: Parameters<ThreadStore["findById"]>[1] = {}): ReturnType<ThreadStore["findById"]> {
    return this.reader.findById(id, options);
  }

  listByWorkspace(workspaceId: Parameters<ThreadStore["listByWorkspace"]>[0], limit: Parameters<ThreadStore["listByWorkspace"]>[1] = 100): ReturnType<ThreadStore["listByWorkspace"]> {
    return this.reader.listByWorkspace(workspaceId, limit);
  }

  listRecent(limit: Parameters<ThreadStore["listRecent"]>[0] = 12): ReturnType<ThreadStore["listRecent"]> {
    return this.reader.listRecent(limit);
  }

  search(opts: Parameters<ThreadStore["search"]>[0]): ReturnType<ThreadStore["search"]> {
    return this.reader.search(opts);
  }

  updateStatus(id: Parameters<ThreadStore["updateStatus"]>[0], status: Parameters<ThreadStore["updateStatus"]>[1]): Promise<ReturnType<ThreadStore["updateStatus"]>> {
    return this.writer.execute(threadWriteOperations.updateStatus, [id, status]);
  }

  /** Commits updateStatus through the writer with typed persistence failures. */
  updateStatusEffect(id: Parameters<ThreadStore["updateStatus"]>[0], status: Parameters<ThreadStore["updateStatus"]>[1]): Effect.Effect<ReturnType<ThreadStore["updateStatus"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.updateStatus.name, () => this.updateStatus(id, status));
  }

  /** Commit the terminal facts before publishing changed attention. */
  async recordTurnOutcome(...input: Parameters<ThreadStore["recordTurnOutcome"]>): Promise<boolean> {
    const changed = await this.writer.execute(threadWriteOperations.recordTurnOutcome, input);
    if (changed) this.publishPlanPhase(input[0]);
    return changed;
  }

  /** Commits recordTurnOutcome through the writer with typed persistence failures. */
  recordTurnOutcomeEffect(...input: Parameters<ThreadStore["recordTurnOutcome"]>): Effect.Effect<boolean, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.recordTurnOutcome.name, () => this.recordTurnOutcome(...input));
  }

  /** Commit a monotonic advance to the turn activity clock. */
  advanceActivity(id: string, at: string): Promise<boolean> {
    return this.writer.execute(threadWriteOperations.advanceActivity, [id, at]);
  }

  /** Commits advanceActivity through the writer with typed persistence failures. */
  advanceActivityEffect(id: string, at: string): Effect.Effect<boolean, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.advanceActivity.name, () => this.advanceActivity(id, at));
  }

  /** Publish completion only after its lifecycle write commits. */
  async complete(id: Parameters<ThreadStore["complete"]>[0], completedAt: Parameters<ThreadStore["complete"]>[1], scheduledDeletionAt: Parameters<ThreadStore["complete"]>[2], completedBy?: ThreadCompletedBy): Promise<ReturnType<ThreadStore["complete"]>> {
    const previous = this.findById(id);
    const thread = await this.writer.execute(threadWriteOperations.complete, [id, completedAt, scheduledDeletionAt]);
    if (thread && previous?.user_completed_at === null) this.pullRequests?.publishCommitted(id, thread.pull_requests);
    if (thread && previous?.user_completed_at === null) broadcast("thread.lifecycleChanged", completedBy ? { thread, completedBy } : { thread });
    return thread;
  }

  /** Commits complete through the writer with typed persistence failures. */
  completeEffect(id: Parameters<ThreadStore["complete"]>[0], completedAt: Parameters<ThreadStore["complete"]>[1], scheduledDeletionAt: Parameters<ThreadStore["complete"]>[2], completedBy?: ThreadCompletedBy): Effect.Effect<ReturnType<ThreadStore["complete"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.complete.name, () => this.complete(id, completedAt, scheduledDeletionAt, completedBy));
  }

  listCompletedRetentionRecords(afterId: Parameters<ThreadStore["listCompletedRetentionRecords"]>[0] = null, limit: Parameters<ThreadStore["listCompletedRetentionRecords"]>[1] = 100): ReturnType<ThreadStore["listCompletedRetentionRecords"]> {
    return this.reader.listCompletedRetentionRecords(afterId, limit);
  }

  updateCompletedThreadDeadlines(updates: Parameters<ThreadStore["updateCompletedThreadDeadlines"]>[0]): Promise<ReturnType<ThreadStore["updateCompletedThreadDeadlines"]>> {
    return this.writer.execute(threadWriteOperations.updateCompletedThreadDeadlines, [updates]);
  }

  /** Commits updateCompletedThreadDeadlines through the writer with typed persistence failures. */
  updateCompletedThreadDeadlinesEffect(updates: Parameters<ThreadStore["updateCompletedThreadDeadlines"]>[0]): Effect.Effect<ReturnType<ThreadStore["updateCompletedThreadDeadlines"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.updateCompletedThreadDeadlines.name, () => this.updateCompletedThreadDeadlines(updates));
  }

  /** Publish reopen only after its lifecycle write commits. */
  async reopen(id: Parameters<ThreadStore["reopen"]>[0], reopenedAt: Parameters<ThreadStore["reopen"]>[1] = new Date().toISOString()): Promise<ReturnType<ThreadStore["reopen"]>> {
    const previous = this.findById(id);
    const thread = await this.writer.execute(threadWriteOperations.reopen, [id, reopenedAt]);
    if (thread && previous?.user_completed_at != null) broadcast("thread.lifecycleChanged", { thread });
    return thread;
  }

  /** Commits reopen through the writer with typed persistence failures. */
  reopenEffect(id: Parameters<ThreadStore["reopen"]>[0], reopenedAt: Parameters<ThreadStore["reopen"]>[1] = new Date().toISOString()): Effect.Effect<ReturnType<ThreadStore["reopen"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.reopen.name, () => this.reopen(id, reopenedAt));
  }

  claimRetentionCleanup(id: Parameters<ThreadStore["claimRetentionCleanup"]>[0], nowIso: Parameters<ThreadStore["claimRetentionCleanup"]>[1]): Promise<ReturnType<ThreadStore["claimRetentionCleanup"]>> {
    return this.writer.execute(threadWriteOperations.claimRetentionCleanup, [id, nowIso]);
  }

  /** Commits claimRetentionCleanup through the writer with typed persistence failures. */
  claimRetentionCleanupEffect(id: Parameters<ThreadStore["claimRetentionCleanup"]>[0], nowIso: Parameters<ThreadStore["claimRetentionCleanup"]>[1]): Effect.Effect<ReturnType<ThreadStore["claimRetentionCleanup"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.claimRetentionCleanup.name, () => this.claimRetentionCleanup(id, nowIso));
  }

  releaseRetentionCleanup(id: Parameters<ThreadStore["releaseRetentionCleanup"]>[0]): Promise<ReturnType<ThreadStore["releaseRetentionCleanup"]>> {
    return this.writer.execute(threadWriteOperations.releaseRetentionCleanup, [id]);
  }

  /** Commits releaseRetentionCleanup through the writer with typed persistence failures. */
  releaseRetentionCleanupEffect(id: Parameters<ThreadStore["releaseRetentionCleanup"]>[0]): Effect.Effect<ReturnType<ThreadStore["releaseRetentionCleanup"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.releaseRetentionCleanup.name, () => this.releaseRetentionCleanup(id));
  }

  blockRetentionCleanup(id: Parameters<ThreadStore["blockRetentionCleanup"]>[0], reason: Parameters<ThreadStore["blockRetentionCleanup"]>[1]): Promise<ReturnType<ThreadStore["blockRetentionCleanup"]>> {
    return this.writer.execute(threadWriteOperations.blockRetentionCleanup, [id, reason]);
  }

  /** Commits blockRetentionCleanup through the writer with typed persistence failures. */
  blockRetentionCleanupEffect(id: Parameters<ThreadStore["blockRetentionCleanup"]>[0], reason: Parameters<ThreadStore["blockRetentionCleanup"]>[1]): Effect.Effect<ReturnType<ThreadStore["blockRetentionCleanup"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.blockRetentionCleanup.name, () => this.blockRetentionCleanup(id, reason));
  }

  retryRetentionCleanup(id: Parameters<ThreadStore["retryRetentionCleanup"]>[0], reason: Parameters<ThreadStore["retryRetentionCleanup"]>[1]): Promise<ReturnType<ThreadStore["retryRetentionCleanup"]>> {
    return this.writer.execute(threadWriteOperations.retryRetentionCleanup, [id, reason]);
  }

  /** Commits retryRetentionCleanup through the writer with typed persistence failures. */
  retryRetentionCleanupEffect(id: Parameters<ThreadStore["retryRetentionCleanup"]>[0], reason: Parameters<ThreadStore["retryRetentionCleanup"]>[1]): Effect.Effect<ReturnType<ThreadStore["retryRetentionCleanup"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.retryRetentionCleanup.name, () => this.retryRetentionCleanup(id, reason));
  }

  hasRetentionCleanupJob(id: Parameters<ThreadStore["hasRetentionCleanupJob"]>[0]): ReturnType<ThreadStore["hasRetentionCleanupJob"]> {
    return this.reader.hasRetentionCleanupJob(id);
  }

  async updateWorktreePath(id: Parameters<ThreadStore["updateWorktreePath"]>[0], worktreePath: Parameters<ThreadStore["updateWorktreePath"]>[1]): Promise<ReturnType<ThreadStore["updateWorktreePath"]>> {
    const updated = await this.writer.execute(threadWriteOperations.updateWorktreePath, [id, worktreePath]);
    if (updated) broadcast("thread.worktreeChanged", { threadId: id, worktreePath });
    return updated;
  }

  /** Commits updateWorktreePath through the writer with typed persistence failures. */
  updateWorktreePathEffect(id: Parameters<ThreadStore["updateWorktreePath"]>[0], worktreePath: Parameters<ThreadStore["updateWorktreePath"]>[1]): Effect.Effect<ReturnType<ThreadStore["updateWorktreePath"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.updateWorktreePath.name, () => this.updateWorktreePath(id, worktreePath));
  }

  async clearWorktreePath(id: Parameters<ThreadStore["clearWorktreePath"]>[0]): Promise<ReturnType<ThreadStore["clearWorktreePath"]>> {
    const cleared = await this.writer.execute(threadWriteOperations.clearWorktreePath, [id]);
    if (cleared) broadcast("thread.worktreeChanged", { threadId: id, worktreePath: null });
    return cleared;
  }

  /** Commits clearWorktreePath through the writer with typed persistence failures. */
  clearWorktreePathEffect(id: Parameters<ThreadStore["clearWorktreePath"]>[0]): Effect.Effect<ReturnType<ThreadStore["clearWorktreePath"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.clearWorktreePath.name, () => this.clearWorktreePath(id));
  }

  async updateCheckoutToNamedBranch(id: Parameters<ThreadStore["updateCheckoutToNamedBranch"]>[0], branch: Parameters<ThreadStore["updateCheckoutToNamedBranch"]>[1]): Promise<Thread | null> {
    const result = await this.writer.execute(threadWriteOperations.updateCheckoutToNamedBranch, [id, branch]);
    if (result?.pullRequestsChanged) this.pullRequests?.publishCommitted(id, []);
    return result?.thread ?? null;
  }

  /** Commits updateCheckoutToNamedBranch through the writer with typed persistence failures. */
  updateCheckoutToNamedBranchEffect(id: Parameters<ThreadStore["updateCheckoutToNamedBranch"]>[0], branch: Parameters<ThreadStore["updateCheckoutToNamedBranch"]>[1]): Effect.Effect<Thread | null, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.updateCheckoutToNamedBranch.name, () => this.updateCheckoutToNamedBranch(id, branch));
  }

  async updateCheckoutFromHead(id: Parameters<ThreadStore["updateCheckoutFromHead"]>[0], branch: Parameters<ThreadStore["updateCheckoutFromHead"]>[1], checkoutState: Parameters<ThreadStore["updateCheckoutFromHead"]>[2], baseBranch: Parameters<ThreadStore["updateCheckoutFromHead"]>[3], headSha: Parameters<ThreadStore["updateCheckoutFromHead"]>[4]): Promise<ReturnType<ThreadStore["updateCheckoutFromHead"]>> {
    const result = await this.writer.execute(threadWriteOperations.updateCheckoutFromHead, [id, branch, checkoutState, baseBranch, headSha]);
    if (result?.pullRequestsChanged) this.pullRequests?.publishCommitted(id, []);
    return result;
  }

  /** Commits updateCheckoutFromHead through the writer with typed persistence failures. */
  updateCheckoutFromHeadEffect(id: Parameters<ThreadStore["updateCheckoutFromHead"]>[0], branch: Parameters<ThreadStore["updateCheckoutFromHead"]>[1], checkoutState: Parameters<ThreadStore["updateCheckoutFromHead"]>[2], baseBranch: Parameters<ThreadStore["updateCheckoutFromHead"]>[3], headSha: Parameters<ThreadStore["updateCheckoutFromHead"]>[4]): Effect.Effect<ReturnType<ThreadStore["updateCheckoutFromHead"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.updateCheckoutFromHead.name, () => this.updateCheckoutFromHead(id, branch, checkoutState, baseBranch, headSha));
  }

  softDelete(id: Parameters<ThreadStore["softDelete"]>[0]): Promise<ReturnType<ThreadStore["softDelete"]>> {
    return this.writer.execute(threadWriteOperations.softDelete, [id]);
  }

  /** Commits softDelete through the writer with typed persistence failures. */
  softDeleteEffect(id: Parameters<ThreadStore["softDelete"]>[0]): Effect.Effect<ReturnType<ThreadStore["softDelete"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.softDelete.name, () => this.softDelete(id));
  }

  hardDelete(id: Parameters<ThreadStore["hardDelete"]>[0], options: Parameters<ThreadStore["hardDelete"]>[1] = {}): Promise<ReturnType<ThreadStore["hardDelete"]>> {
    return this.writer.execute(threadWriteOperations.hardDelete, [id, options]);
  }

  /** Commits hardDelete through the writer with typed persistence failures. */
  hardDeleteEffect(id: Parameters<ThreadStore["hardDelete"]>[0], options: Parameters<ThreadStore["hardDelete"]>[1] = {}): Effect.Effect<ReturnType<ThreadStore["hardDelete"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.hardDelete.name, () => this.hardDelete(id, options));
  }

  updateProvider(id: Parameters<ThreadStore["updateProvider"]>[0], provider: Parameters<ThreadStore["updateProvider"]>[1]): Promise<ReturnType<ThreadStore["updateProvider"]>> {
    return this.writer.execute(threadWriteOperations.updateProvider, [id, provider]);
  }

  /** Commits updateProvider through the writer with typed persistence failures. */
  updateProviderEffect(id: Parameters<ThreadStore["updateProvider"]>[0], provider: Parameters<ThreadStore["updateProvider"]>[1]): Effect.Effect<ReturnType<ThreadStore["updateProvider"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.updateProvider.name, () => this.updateProvider(id, provider));
  }

  updateModel(id: Parameters<ThreadStore["updateModel"]>[0], model: Parameters<ThreadStore["updateModel"]>[1]): Promise<ReturnType<ThreadStore["updateModel"]>> {
    return this.writer.execute(threadWriteOperations.updateModel, [id, model]);
  }

  /** Commits updateModel through the writer with typed persistence failures. */
  updateModelEffect(id: Parameters<ThreadStore["updateModel"]>[0], model: Parameters<ThreadStore["updateModel"]>[1]): Effect.Effect<ReturnType<ThreadStore["updateModel"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.updateModel.name, () => this.updateModel(id, model));
  }

  updateSdkSessionId(id: Parameters<ThreadStore["updateSdkSessionId"]>[0], providerId: Parameters<ThreadStore["updateSdkSessionId"]>[1], sdkSessionId: Parameters<ThreadStore["updateSdkSessionId"]>[2]): Promise<ReturnType<ThreadStore["updateSdkSessionId"]>> {
    return this.writer.execute(threadWriteOperations.updateSdkSessionId, [id, providerId, sdkSessionId]);
  }

  /** Commits updateSdkSessionId through the writer with typed persistence failures. */
  updateSdkSessionIdEffect(id: Parameters<ThreadStore["updateSdkSessionId"]>[0], providerId: Parameters<ThreadStore["updateSdkSessionId"]>[1], sdkSessionId: Parameters<ThreadStore["updateSdkSessionId"]>[2]): Effect.Effect<ReturnType<ThreadStore["updateSdkSessionId"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.updateSdkSessionId.name, () => this.updateSdkSessionId(id, providerId, sdkSessionId));
  }

  clearSdkSessionId(id: Parameters<ThreadStore["clearSdkSessionId"]>[0], providerId: Parameters<ThreadStore["clearSdkSessionId"]>[1]): Promise<ReturnType<ThreadStore["clearSdkSessionId"]>> {
    return this.writer.execute(threadWriteOperations.clearSdkSessionId, [id, providerId]);
  }

  /** Commits clearSdkSessionId through the writer with typed persistence failures. */
  clearSdkSessionIdEffect(id: Parameters<ThreadStore["clearSdkSessionId"]>[0], providerId: Parameters<ThreadStore["clearSdkSessionId"]>[1]): Effect.Effect<ReturnType<ThreadStore["clearSdkSessionId"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.clearSdkSessionId.name, () => this.clearSdkSessionId(id, providerId));
  }

  updateContextUsage(id: Parameters<ThreadStore["updateContextUsage"]>[0], lastContextTokens: Parameters<ThreadStore["updateContextUsage"]>[1], contextWindow?: Parameters<ThreadStore["updateContextUsage"]>[2]): Promise<ReturnType<ThreadStore["updateContextUsage"]>> {
    return this.writer.execute(threadWriteOperations.updateContextUsage, [id, lastContextTokens, contextWindow]);
  }

  /** Commits updateContextUsage through the writer with typed persistence failures. */
  updateContextUsageEffect(id: Parameters<ThreadStore["updateContextUsage"]>[0], lastContextTokens: Parameters<ThreadStore["updateContextUsage"]>[1], contextWindow?: Parameters<ThreadStore["updateContextUsage"]>[2]): Effect.Effect<ReturnType<ThreadStore["updateContextUsage"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.updateContextUsage.name, () => this.updateContextUsage(id, lastContextTokens, contextWindow));
  }

  async updateSettings(id: Parameters<ThreadStore["updateSettings"]>[0], settings: Parameters<ThreadStore["updateSettings"]>[1]): Promise<ReturnType<ThreadStore["updateSettings"]>> {
    const changed = await this.writer.execute(threadWriteOperations.updateSettings, [id, settings]);
    if (changed && settings.interaction_mode !== undefined) this.publishPlanPhase(id);
    if (changed && settings.auto_complete_on_merge !== undefined) {
      for (const listener of this.overrideListeners) listener(id);
    }
    return changed;
  }

  /** Commits updateSettings through the writer with typed persistence failures. */
  updateSettingsEffect(id: Parameters<ThreadStore["updateSettings"]>[0], settings: Parameters<ThreadStore["updateSettings"]>[1]): Effect.Effect<ReturnType<ThreadStore["updateSettings"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.updateSettings.name, () => this.updateSettings(id, settings));
  }

  /**
   * Make `settings.provider` the thread's provider and point `sdk_session_id` at that provider's own
   * session, in one writer transaction. Called once the incoming provider accepted a switching turn.
   */
  commitProviderSwitch(...input: Parameters<ThreadStore["commitProviderSwitch"]>): Promise<ReturnType<ThreadStore["commitProviderSwitch"]>> {
    return this.writer.execute(threadWriteOperations.commitProviderSwitch, input);
  }

  /** Commits commitProviderSwitch through the writer with typed persistence failures. */
  commitProviderSwitchEffect(...input: Parameters<ThreadStore["commitProviderSwitch"]>): Effect.Effect<ReturnType<ThreadStore["commitProviderSwitch"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.commitProviderSwitch.name, () => this.commitProviderSwitch(...input));
  }

  /** Read session and note requirements for a thread that left No project. */
  readRelocation(id: string): ReturnType<ThreadStore["readRelocation"]> {
    return this.reader.readRelocation(id);
  }

  /** Commit the move and its timeline marker through the application writer. */
  moveToProject(...input: Parameters<ThreadStore["moveToProject"]>): Promise<ReturnType<ThreadStore["moveToProject"]>> {
    const source = this.findById(input[0]);
    if (isWorkspaceDeleting(input[1].id) || (source && isWorkspaceDeleting(source.workspace_id))) {
      return Promise.resolve({ status: "failed", cause: "other", error: "The workspace is being deleted" });
    }
    return this.writer.execute(threadWriteOperations.moveToProject, input);
  }

  /** Commits moveToProject through the writer with typed persistence failures. */
  moveToProjectEffect(...input: Parameters<ThreadStore["moveToProject"]>): Effect.Effect<ReturnType<ThreadStore["moveToProject"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.moveToProject.name, () => this.moveToProject(...input));
  }

  /** Recover the persisted result if the writer lost its move reply. */
  findCommittedProjectMove(...input: Parameters<ThreadStore["findCommittedProjectMove"]>): ReturnType<ThreadStore["findCommittedProjectMove"]> {
    return this.reader.findCommittedProjectMove(...input);
  }

  /** Check whether checkout cleanup would affect a different thread. */
  hasOtherThreadAtWorktree(threadId: string, worktreePath: string): Promise<boolean> {
    return this.reader.hasOtherThreadAtWorktree(threadId, worktreePath);
  }

  /** Save the move's ownership record before starting checkout creation. */
  recordMoveWorktree(...input: Parameters<ThreadStore["recordMoveWorktree"]>): Promise<void> {
    return this.writer.execute(threadWriteOperations.recordMoveWorktree, input);
  }

  /** Commits recordMoveWorktree through the writer with typed persistence failures. */
  recordMoveWorktreeEffect(...input: Parameters<ThreadStore["recordMoveWorktree"]>): Effect.Effect<void, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.recordMoveWorktree.name, () => this.recordMoveWorktree(...input));
  }

  /** Save proof that mkdir succeeded for the checkout directory. */
  markMoveWorktreePathClaimed(...input: Parameters<ThreadStore["markMoveWorktreePathClaimed"]>): Promise<void> {
    return this.writer.execute(threadWriteOperations.markMoveWorktreePathClaimed, input);
  }

  /** Commits markMoveWorktreePathClaimed through the writer with typed persistence failures. */
  markMoveWorktreePathClaimedEffect(...input: Parameters<ThreadStore["markMoveWorktreePathClaimed"]>): Effect.Effect<void, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.markMoveWorktreePathClaimed.name, () => this.markMoveWorktreePathClaimed(...input));
  }

  /** Save proof that Git created the move's checkout. */
  markMoveWorktreeCreated(...input: Parameters<ThreadStore["markMoveWorktreeCreated"]>): Promise<void> {
    return this.writer.execute(threadWriteOperations.markMoveWorktreeCreated, input);
  }

  /** Commits markMoveWorktreeCreated through the writer with typed persistence failures. */
  markMoveWorktreeCreatedEffect(...input: Parameters<ThreadStore["markMoveWorktreeCreated"]>): Effect.Effect<void, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.markMoveWorktreeCreated.name, () => this.markMoveWorktreeCreated(...input));
  }

  listProvisioningMoveWorktrees() {
    return this.reader.listProvisioningMoveWorktrees();
  }

  /** Forget an interrupted move once its checkout has been inspected and handled. */
  deleteProvisioningMoveWorktree(id: string): Promise<void> {
    return this.writer.execute(threadWriteOperations.deleteProvisioningMoveWorktree, [id]);
  }

  /** Commits deleteProvisioningMoveWorktree through the writer with typed persistence failures. */
  deleteProvisioningMoveWorktreeEffect(id: string): Effect.Effect<void, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.deleteProvisioningMoveWorktree.name, () => this.deleteProvisioningMoveWorktree(id));
  }

  /** Publish planning changes after their transaction has committed. */
  publishPlanPhase(threadId: string): void {
    this.attention?.invalidate(threadId);
    const thread = this.findById(threadId);
    if (thread) broadcast("thread.lifecycleChanged", { thread });
  }

  /** Persist and refresh the planning phase for background and active clients alike. */
  async updatePlanPhase(...input: Parameters<ThreadStore["updatePlanPhase"]>): Promise<void> {
    if (await this.writer.execute(threadWriteOperations.updatePlanPhase, input)) this.publishPlanPhase(input[0]);
  }

  /** Commits updatePlanPhase through the writer with typed persistence failures. */
  updatePlanPhaseEffect(...input: Parameters<ThreadStore["updatePlanPhase"]>): Effect.Effect<void, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.updatePlanPhase.name, () => this.updatePlanPhase(...input));
  }

  async updateTitle(id: Parameters<ThreadStore["updateTitle"]>[0], title: Parameters<ThreadStore["updateTitle"]>[1]): Promise<ReturnType<ThreadStore["updateTitle"]>> {
    const changed = await this.writer.execute(threadWriteOperations.updateTitle, [id, title]);
    if (changed) broadcast("thread.titleChanged", { threadId: id, title });
    return changed;
  }

  /** Commits updateTitle through the writer with typed persistence failures. */
  updateTitleEffect(id: Parameters<ThreadStore["updateTitle"]>[0], title: Parameters<ThreadStore["updateTitle"]>[1]): Effect.Effect<ReturnType<ThreadStore["updateTitle"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.updateTitle.name, () => this.updateTitle(id, title));
  }

  /** Atomically replace an unchanged seed and publish the committed title. */
  async replaceTitleIfUnchanged(id: string, expectedTitle: string, title: string): Promise<boolean> {
    const changed = await this.writer.execute(threadWriteOperations.replaceTitleIfUnchanged, [id, expectedTitle, title]);
    if (changed) broadcast("thread.titleChanged", { threadId: id, title });
    return changed;
  }

  updateCompactSummary(threadId: Parameters<ThreadStore["updateCompactSummary"]>[0], summary: Parameters<ThreadStore["updateCompactSummary"]>[1]): Promise<ReturnType<ThreadStore["updateCompactSummary"]>> {
    return this.writer.execute(threadWriteOperations.updateCompactSummary, [threadId, summary]);
  }

  /** Commits updateCompactSummary through the writer with typed persistence failures. */
  updateCompactSummaryEffect(threadId: Parameters<ThreadStore["updateCompactSummary"]>[0], summary: Parameters<ThreadStore["updateCompactSummary"]>[1]): Effect.Effect<ReturnType<ThreadStore["updateCompactSummary"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.updateCompactSummary.name, () => this.updateCompactSummary(threadId, summary));
  }

  countActiveByWorkspaceIds(ids: Parameters<ThreadStore["countActiveByWorkspaceIds"]>[0]): ReturnType<ThreadStore["countActiveByWorkspaceIds"]> {
    return this.reader.countActiveByWorkspaceIds(ids);
  }

  updateLineage(id: Parameters<ThreadStore["updateLineage"]>[0], parentThreadId: Parameters<ThreadStore["updateLineage"]>[1], forkedFromMessageId: Parameters<ThreadStore["updateLineage"]>[2]): Promise<ReturnType<ThreadStore["updateLineage"]>> {
    return this.writer.execute(threadWriteOperations.updateLineage, [id, parentThreadId, forkedFromMessageId]);
  }

  /** Commits updateLineage through the writer with typed persistence failures. */
  updateLineageEffect(id: Parameters<ThreadStore["updateLineage"]>[0], parentThreadId: Parameters<ThreadStore["updateLineage"]>[1], forkedFromMessageId: Parameters<ThreadStore["updateLineage"]>[2]): Effect.Effect<ReturnType<ThreadStore["updateLineage"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.updateLineage.name, () => this.updateLineage(id, parentThreadId, forkedFromMessageId));
  }

  /** Read delegated children hidden from ordinary lists. */
  listDelegatedChildren(coordinatorThreadId: string): ReturnType<ThreadStore["listDelegatedChildren"]> {
    return this.reader.listDelegatedChildren(coordinatorThreadId);
  }

  /** Commit promotion before publishing children as independent threads. */
  async detachActiveDelegatedChildren(coordinatorThreadId: string): Promise<string[]> {
    const ids = await this.writer.execute(threadWriteOperations.detachActiveDelegatedChildren, [coordinatorThreadId]);
    for (const id of ids) {
      const thread = this.findById(id);
      if (thread) broadcast("thread.lifecycleChanged", { thread });
    }
    return ids;
  }

  /** Commits detachActiveDelegatedChildren through the writer with typed persistence failures. */
  detachActiveDelegatedChildrenEffect(coordinatorThreadId: string): Effect.Effect<string[], PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.detachActiveDelegatedChildren.name, () => this.detachActiveDelegatedChildren(coordinatorThreadId));
  }

  updateExternalCreator(id: Parameters<ThreadStore["updateExternalCreator"]>[0], integrationId: Parameters<ThreadStore["updateExternalCreator"]>[1]): Promise<ReturnType<ThreadStore["updateExternalCreator"]>> {
    return this.writer.execute(threadWriteOperations.updateExternalCreator, [id, integrationId]);
  }

  /** Commits updateExternalCreator through the writer with typed persistence failures. */
  updateExternalCreatorEffect(id: Parameters<ThreadStore["updateExternalCreator"]>[0], integrationId: Parameters<ThreadStore["updateExternalCreator"]>[1]): Effect.Effect<ReturnType<ThreadStore["updateExternalCreator"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.updateExternalCreator.name, () => this.updateExternalCreator(id, integrationId));
  }

  countActiveByIntegration(integrationId: Parameters<ThreadStore["countActiveByIntegration"]>[0]): ReturnType<ThreadStore["countActiveByIntegration"]> {
    return this.reader.countActiveByIntegration(integrationId);
  }

  findWorktreeThreadsByWorkspace(workspaceId: Parameters<ThreadStore["findWorktreeThreadsByWorkspace"]>[0]): ReturnType<ThreadStore["findWorktreeThreadsByWorkspace"]> {
    return this.reader.findWorktreeThreadsByWorkspace(workspaceId);
  }

  listAllByWorkspace(workspaceId: Parameters<ThreadStore["listAllByWorkspace"]>[0]): ReturnType<ThreadStore["listAllByWorkspace"]> {
    return this.reader.listAllByWorkspace(workspaceId);
  }

  nullifyExternalLineage(workspaceId: Parameters<ThreadStore["nullifyExternalLineage"]>[0]): Promise<ReturnType<ThreadStore["nullifyExternalLineage"]>> {
    return this.writer.execute(threadWriteOperations.nullifyExternalLineage, [workspaceId]);
  }

  /** Commits nullifyExternalLineage through the writer with typed persistence failures. */
  nullifyExternalLineageEffect(workspaceId: Parameters<ThreadStore["nullifyExternalLineage"]>[0]): Effect.Effect<ReturnType<ThreadStore["nullifyExternalLineage"]>, PersistenceFailure> {
    return repositoryWriteEffect(threadWriteOperations.nullifyExternalLineage.name, () => this.nullifyExternalLineage(workspaceId));
  }

  countActiveByBranch(threadId: Parameters<ThreadStore["countActiveByBranch"]>[0], branch: Parameters<ThreadStore["countActiveByBranch"]>[1]): ReturnType<ThreadStore["countActiveByBranch"]> {
    return this.reader.countActiveByBranch(threadId, branch);
  }

  listActiveSiblingWorktreePaths(threadId: Parameters<ThreadStore["listActiveSiblingWorktreePaths"]>[0], limit: Parameters<ThreadStore["listActiveSiblingWorktreePaths"]>[1] = MAX_ACTIVE_WORKTREE_OWNERSHIP_PATHS): ReturnType<ThreadStore["listActiveSiblingWorktreePaths"]> {
    return this.reader.listActiveSiblingWorktreePaths(threadId, limit);
  }
}
