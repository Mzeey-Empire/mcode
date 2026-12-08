import { logger } from "@mcode/shared";
import { effectiveAutoCompleteOnMerge, type Thread } from "@mcode/contracts/models/thread";
import { threadAttentionNeedsUser, type ThreadAttention } from "@mcode/contracts/models/thread-attention";
import { pullRequestsSettledMerged, type ThreadPullRequest, type ThreadPullRequestState } from "@mcode/contracts/models/thread-pull-request";
import type { ThreadRepo } from "../persistence/thread-repo.js";
import type { ThreadAttentionService } from "../attention/thread-attention-service.js";
import type { ThreadCompletionService } from "./thread-completion-service.js";
import type { PullRequestLinkFunnel } from "../../pull-requests/links/pull-request-link-funnel.js";
import type { SettingsService } from "../../settings/settings-service.js";
import { subscribeThreadActivity } from "../persistence/thread-activity.js";

/** Facts that can change whether a thread qualifies for automatic completion. */
export type AutoCompleteStateInput = Pick<Thread,
  "deleted_at" | "user_completed_at" | "auto_complete_on_merge" | "auto_complete_paused_at" | "pull_requests"
> & {
  attention: ThreadAttention | null;
  completeOnPrMerge: boolean;
  pendingNotice?: boolean;
  userStopped?: boolean;
};

/**
 * inactive: the thread is deleted or already closed.
 * off: automatic completion is disabled by the effective setting.
 * held: reopening holds automatic completion.
 * waiting-for-merge: no PR merged, or a link is open, draft, or unresolved.
 * waiting-for-notice: a pending or claimed PR notice must be delivered.
 * waiting-for-user: attention is unknown or something needs the user.
 * ready: the thread can complete automatically.
 *
 * Held enters on reopen, by hand or by sending a message to a closed thread.
 * Its hold snapshot remembers the PRs linked when it began, or when first observed for an older build's hold.
 * It leaves only when a PR outside that set is linked
 * or a remembered PR changes state. Forgetting and re-linking the same PR keeps the hold.
 * Held is stored as auto_complete_paused_at, whose name stays because older builds share the database.
 */
export type AutoCompleteState = "inactive" | "off" | "held" | "waiting-for-merge" | "waiting-for-notice" | "waiting-for-user" | "ready";

/** Explain the auto-complete state from the current durable facts. */
export function autoCompleteState(facts: AutoCompleteStateInput): AutoCompleteState {
  if (facts.deleted_at !== null || facts.user_completed_at !== null) return "inactive";
  if (!effectiveAutoCompleteOnMerge(facts, facts.completeOnPrMerge)) return "off";
  if (facts.auto_complete_paused_at !== null) return "held";
  if (!pullRequestsSettledMerged(facts.pull_requests)) return "waiting-for-merge";
  if (facts.pendingNotice && !facts.userStopped) return "waiting-for-notice";
  if (!facts.attention || threadAttentionNeedsUser(facts.attention)) return "waiting-for-user";
  return "ready";
}

/** Level-triggered completion from committed thread facts, with one flight per thread. */
export class ThreadAutoCompleteService {
  private readonly inFlight = new Set<string>();
  private readonly queued = new Set<string>();
  private readonly expected = new Map<string, string>();
  private readonly retries = new Map<string, { attempt: number; dueAt: number; timer: ReturnType<typeof setTimeout> }>();
  private readonly unsubscribers: Array<() => void> = [];

  constructor(
    private readonly threads: Pick<ThreadRepo, "findById" | "listAutoCompleteCandidates" | "hasPendingPullRequestNotices" | "hasUnrepairedPullRequestLinks" | "onAutoCompleteOverrideChanged">,
    private readonly attention: Pick<ThreadAttentionService, "get" | "onPublished">,
    private readonly completion: Pick<ThreadCompletionService, "complete" | "setAutoCompletionGuard">,
    private readonly funnel: Pick<PullRequestLinkFunnel, "onChanged">,
    private readonly settings: Pick<SettingsService, "get" | "on">,
    private readonly closedLinks?: {
      read: (pr: ThreadPullRequest, threadId: string) => Promise<ThreadPullRequestState>;
      userStopped?: (threadId: string) => boolean;
    },
  ) {
    completion.setAutoCompletionGuard((id) => {
      const thread = this.threads.findById(id);
      return thread !== null && this.state(thread) === "ready"
        && this.expected.get(id) === this.fingerprint(thread);
    });
  }

  private fingerprint(thread: Thread): string {
    return JSON.stringify([thread.updated_at, thread.pull_requests.map((pr) => [pr.repository, pr.number, pr.linkVersion, pr.state])]);
  }

  private state(thread: Thread): AutoCompleteState {
    const state = autoCompleteState({ ...thread, attention: this.attention.get(thread.id),
      completeOnPrMerge: this.settings.get().thread.completion.completeOnPrMerge,
      pendingNotice: this.threads.hasPendingPullRequestNotices(thread.id),
      userStopped: this.closedLinks?.userStopped?.(thread.id) ?? false });
    return state === "ready" && this.threads.hasUnrepairedPullRequestLinks(thread.id) ? "waiting-for-merge" : state;
  }

  /** Connect every decision input and reconcile already-merged threads on startup. */
  start(): void {
    if (this.unsubscribers.length > 0) return;
    const hint = (threadId: string) => {
      void this.evaluate(threadId).catch((error: unknown) => {
        logger.error("Thread auto-completion failed", { threadId, error: error instanceof Error ? error.message : String(error) });
      });
    };
    let enabled = this.settings.get().thread.completion.completeOnPrMerge;
    const sweep = () => {
      for (const thread of this.threads.listAutoCompleteCandidates()) hint(thread.id);
    };
    this.unsubscribers.push(
      this.attention.onPublished(hint),
      this.threads.onAutoCompleteOverrideChanged(hint),
      this.funnel.onChanged(hint),
      // Retry refused completion even when activity leaves the deduplicated attention value unchanged.
      subscribeThreadActivity(hint),
      this.settings.on("change", (next) => {
        const nextEnabled = next.thread.completion.completeOnPrMerge;
        if (!enabled && nextEnabled) sweep();
        enabled = nextEnabled;
      }),
    );
    sweep();
  }

  /** Re-read current facts; completion refusals wait for the next hint without a timer. */
  async evaluate(threadId: string): Promise<void> {
    if (this.inFlight.has(threadId)) {
      this.queued.add(threadId);
      return;
    }
    const retry = this.retries.get(threadId);
    if (retry && Date.now() < retry.dueAt) return;
    const thread = this.threads.findById(threadId);
    if (!thread) return;
    const state = this.state(thread);
    if (state !== "ready") return;
    await this.completeReadyThread(thread);
  }

  private async completeReadyThread(thread: Thread): Promise<void> {
    const threadId = thread.id;
    this.inFlight.add(threadId);
    this.expected.set(threadId, this.fingerprint(thread));
    try {
      if (!await this.verifyClosedLinks(thread)) return;
      const current = this.threads.findById(threadId);
      if (!current || this.fingerprint(current) !== this.expected.get(threadId)) {
        this.queued.add(threadId);
        return;
      }
      await this.completion.complete(threadId, 0, "auto");
    } finally {
      this.inFlight.delete(threadId);
      this.expected.delete(threadId);
      if (this.queued.delete(threadId)) await this.evaluate(threadId);
    }
  }

  private async verifyClosedLinks(thread: Thread): Promise<boolean> {
    try {
      for (const pr of thread.pull_requests) {
        if (pr.state !== "closed") continue;
        if (!this.closedLinks) throw new Error("Closed-link reader unavailable");
        const state = await this.closedLinks.read(pr, thread.id);
        if (state !== "closed" && state !== "merged") return false;
      }
      const retry = this.retries.get(thread.id);
      if (retry) clearTimeout(retry.timer);
      this.retries.delete(thread.id);
      return true;
    } catch (error) {
      this.retryClosedLinks(thread.id, error);
      return false;
    }
  }

  private retryClosedLinks(threadId: string, error: unknown): void {
    const previous = this.retries.get(threadId);
    if (!previous) logger.warn("Closed pull request verification failed", { threadId, error: String(error) });
    if (previous) clearTimeout(previous.timer);
    const attempt = previous?.attempt ?? 0;
    const delay = ([1, 2, 5][attempt] ?? 15) * 60_000;
    const timer = setTimeout(() => { void this.evaluate(threadId); }, delay);
    this.retries.set(threadId, { attempt: attempt + 1, dueAt: Date.now() + delay, timer });
  }

  /** Stop receiving hints during server shutdown. */
  dispose(): void {
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
    for (const retry of this.retries.values()) clearTimeout(retry.timer);
    this.retries.clear();
  }
}
