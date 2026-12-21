import { cacheRecord, getCachedRecord } from "./record-cache";
import {
  getThreadRecord,
  patchThreadRecord,
} from "@/stores/thread-record";
import type { PendingPlanImplement, PlanComment, PlanVersion } from "@mcode/contracts/models/plan";
import type { PlanQuestion } from "@mcode/contracts/models/plan-questions";
import type { TaskItem } from "@/stores/taskStore";
import type {
  ThreadHydratorTransport,
  ThreadHydratorState,
  ThreadHydratorWriteState,
  HydratorWorkspaceThread,
} from "./types";
import { SnapshotBuilder } from "./snapshot-builder";
import { conversationHydration, type ConversationHydratorOwner } from "@/transport/conversationHydrationLayer";

/** Options for an auxiliary hydration pass. */
export interface AuxiliaryHydratorOptions {
  /** Skip fanout when a recent hydration timestamp is within this window. */
  freshnessTtlMs: number;
  /** When true, bypasses the freshness TTL gate. */
  force?: boolean;
  /** When true, merges file-change data into the live store if this thread is current. */
  commitFileChangesToStore?: boolean;
  /** Load epoch that may receive a deferred file-change result. */
  expectedLoadEpoch?: number;
  /** Skips snapshots when the caller already owns that request. */
  skipFileChangeSnapshots?: boolean;
}

/** Collaborators injected into {@link AuxiliaryHydrator}. */
export interface AuxiliaryHydratorDeps {
  getTransport: () => ThreadHydratorTransport;
  getState: () => ThreadHydratorState;
  setState: (
    partial:
      | Partial<ThreadHydratorWriteState>
      | ((state: ThreadHydratorWriteState) => Partial<ThreadHydratorWriteState>),
  ) => void;
  getWorkspaceThread: (threadId: string) => HydratorWorkspaceThread | undefined;
  getTasksForThread: (threadId: string) => readonly TaskItem[];
  setTasksForThread: (threadId: string, tasks: readonly TaskItem[]) => void;
  addPlanForThread: (threadId: string, plan: PlanVersion) => void;
  /** Apply the stored question batch; dropped when the question state changed after `revision`. */
  reconcilePlanQuestions: (
    threadId: string,
    revision: number,
    pending: { assistantMessageId: string; questions: PlanQuestion[] } | null,
  ) => void;
  getPlanQuestionsRevision: (threadId: string) => number;
  setPlanCommentsForThread: (threadId: string, comments: readonly PlanComment[]) => void;
  beginPendingImplementRead: (threadId: string) => (pending: PendingPlanImplement | null) => void;
  shallowEqualBy: <T>(a: readonly T[], b: readonly T[], keys: (keyof T)[]) => boolean;
  coerceTaskStatus: (status: string) => TaskItem["status"];
}

/**
 * Fan-out hydrator for tasks, plans, and file-change snapshots. Pending
 * approvals are app-wide and hydrate on socket connect, not per thread.
 * Owns the freshness TTL gate and diff-before-set discipline.
 */
export class AuxiliaryHydrator {
  private hydrationOwner: ConversationHydratorOwner | undefined;

  constructor(
    private readonly deps: AuxiliaryHydratorDeps,
    private readonly getOwner = () => this.hydrationOwner ??= conversationHydration().openHydratorOwner(),
  ) {}

  /**
   * Run the auxiliary fanout for a thread when the TTL gate allows (or force is set).
   * Individual RPC failures are non-fatal and logged at debug level.
   */
  hydrate(threadId: string, opts: AuxiliaryHydratorOptions): void {
    if (this.getOwner().closed) return;
    const { getState, setState } = this.deps;
    const record = getThreadRecord(getState().records, threadId);
    const lastHydrated = record.lastHydratedAt ?? 0;
    const isFresh = !opts.force && Date.now() - lastHydrated < opts.freshnessTtlMs;

    if (isFresh) return;

    setState((s: ThreadHydratorWriteState) => ({
      records: patchThreadRecord(s.records, threadId, { lastHydratedAt: Date.now() }),
    }));

    this.hydrateTasks(threadId);
    this.hydratePlans(threadId);
    if (!opts.skipFileChangeSnapshots) {
      this.hydrateFileChangeSnapshots(
        threadId,
        opts.commitFileChangesToStore ?? false,
        opts.expectedLoadEpoch,
      );
    }
  }

  private transport(): ThreadHydratorTransport {
    return this.deps.getTransport();
  }

  private hydrateTasks(threadId: string): void {
    const { shallowEqualBy, coerceTaskStatus } = this.deps;

    void this.getOwner().run(() => this.transport().getThreadTasks(threadId), (tasks) => {
        const items = (tasks ?? []).map((t, i) => ({
          id: t.id ?? String(i),
          harnessTaskId: t.id,
          content: t.content,
          activeForm: t.activeForm,
          status: coerceTaskStatus(t.status),
          group: t.group ?? "Tasks",
        }));
        const currentTasks = this.deps.getTasksForThread(threadId);
        const isThreadRunning = this.deps.getState().runningThreadIds.has(threadId);
        const merged = isThreadRunning
          ? (() => {
              const currentGroups = new Set(currentTasks.map((task) => task.group));
              return [
                ...items.filter((item) => !currentGroups.has(item.group)),
                ...currentTasks,
              ];
            })()
          : items;
        if (
          !shallowEqualBy(merged, currentTasks, [
            "id",
            "harnessTaskId",
            "content",
            "activeForm",
            "status",
            "group",
          ])
        ) {
          this.deps.setTasksForThread(threadId, merged);
        }
      }, (err) => {
        console.debug("[taskHydration] Failed to load tasks for thread %s:", threadId, err);
      });
  }

  private hydratePlans(threadId: string): void {
    const questionsRevision = this.deps.getPlanQuestionsRevision(threadId);
    const applyPendingImplement = this.deps.beginPendingImplementRead(threadId);
    void this.getOwner().run(() => this.transport().getPlanSnapshot(threadId), (snapshot) => {
        for (const plan of snapshot.versions) this.deps.addPlanForThread(threadId, plan);
        this.deps.setPlanCommentsForThread(threadId, snapshot.comments);
        applyPendingImplement(snapshot.pendingImplement);
        this.deps.reconcilePlanQuestions(threadId, questionsRevision, snapshot.pendingQuestions);
      }, (err) => {
        console.debug("[planHydration] Failed to load plans for thread %s:", threadId, err);
      });
  }

  /**
   * Fetch file-change snapshots when the thread has changes but the cache entry
   * lacks file-change data (e.g. after a background prefetch).
   */
  private hydrateFileChangeSnapshots(
    threadId: string,
    commitToStore: boolean,
    expectedLoadEpoch?: number,
  ): void {
    const threadRecord = this.deps.getWorkspaceThread(threadId);
    if (!threadRecord?.has_file_changes) return;

    const cached = getCachedRecord(threadId);
    // Only backfill thin prefetched entries; cache-miss callers build a canonical record first.
    if (!cached || cached.latestTurnWithChanges) return;

    void this.getOwner().run(
      () => this.transport().listSnapshots(threadId),
      (snapshots) => this.applyFileChangeSnapshots(threadId, snapshots, commitToStore, expectedLoadEpoch),
    );
  }

  private applyFileChangeSnapshots(
    threadId: string,
    snapshots: Awaited<ReturnType<ThreadHydratorTransport["listSnapshots"]>>,
    commitToStore: boolean,
    expectedLoadEpoch: number | undefined,
  ): void {
    if (snapshots.length === 0 || !this.fileChangeSnapshotRequestIsCurrent(threadId, expectedLoadEpoch)) return;
    const cached = getCachedRecord(threadId);
    if (!cached) return;
    const fileChanges = SnapshotBuilder.deriveFileChanges(snapshots);
    if (!this.hasFileChanges(fileChanges)) return;
    this.cacheFileChanges(threadId, cached, fileChanges);
    if (commitToStore) this.commitFileChanges(threadId, fileChanges, expectedLoadEpoch);
  }

  private fileChangeSnapshotRequestIsCurrent(threadId: string, expectedLoadEpoch: number | undefined): boolean {
    if (expectedLoadEpoch === undefined) return true;
    const state = this.deps.getState();
    return state.currentThreadId === threadId && getThreadRecord(state.records, threadId).loadEpoch === expectedLoadEpoch;
  }

  private hasFileChanges(fileChanges: ReturnType<typeof SnapshotBuilder.deriveFileChanges>): boolean {
    return Object.keys(fileChanges.persistedFilesChanged).length > 0 || fileChanges.fileEffectSummary.fileCount > 0;
  }

  private cacheFileChanges(
    threadId: string,
    cached: NonNullable<ReturnType<typeof getCachedRecord>>,
    fileChanges: ReturnType<typeof SnapshotBuilder.deriveFileChanges>,
  ): void {
    const state = this.deps.getState();
    const record = getThreadRecord(state.records, threadId);
    const ownsLiveEffects = record.fileEffectTurnId.length > 0 || state.runningThreadIds.has(threadId);
    cacheRecord(threadId, {
      ...cached,
      persistedFilesChanged: { ...cached.persistedFilesChanged, ...fileChanges.persistedFilesChanged },
      latestTurnWithChanges: fileChanges.latestTurnWithChanges,
      ...(!ownsLiveEffects ? { settledFileEffectSummary: fileChanges.fileEffectSummary } : {}),
    });
  }

  private commitFileChanges(
    threadId: string,
    fileChanges: ReturnType<typeof SnapshotBuilder.deriveFileChanges>,
    expectedLoadEpoch: number | undefined,
  ): void {
    if (this.deps.getState().currentThreadId !== threadId) return;
    this.deps.setState((state: ThreadHydratorWriteState) => {
      const record = getThreadRecord(state.records, threadId);
      if (state.currentThreadId !== threadId || (expectedLoadEpoch !== undefined && record.loadEpoch !== expectedLoadEpoch)) return {};
      const ownsLiveEffects = record.fileEffectTurnId.length > 0 || state.runningThreadIds.has(threadId);
      return {
        records: patchThreadRecord(state.records, threadId, {
          persistedFilesChanged: { ...record.persistedFilesChanged, ...fileChanges.persistedFilesChanged },
          latestTurnWithChanges: fileChanges.latestTurnWithChanges,
          ...(!ownsLiveEffects ? { fileEffectSummary: fileChanges.fileEffectSummary } : {}),
        }),
      };
    });
  }
}
