import { logger } from "@mcode/shared";
import { Effect, Exit, Fiber, Scope } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { GithubService, PullRequestWatchSnapshot } from "../github/github-service.js";
import type { ChecksStatus, LinkChecks } from "@mcode/contracts/github";
import type { Thread } from "@mcode/contracts/models/thread";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import { launchTelemetry } from "../../../runtime/diagnostics/launch-telemetry.js";
import type { WatchChange } from "./pull-request-changes.js";

/** Internal tracking entry for one thread and linked PR. */
export interface WatchEntry {
  threadId: string;
  prNumber: number;
  repoPath: string;
  cache: ChecksStatus | null;
  repository: string | null;
  linkVersion: string | null;
  snapshot?: Pick<PullRequestWatchSnapshot, "state" | "title">;
}

/** The identity a check read is keyed and fenced by. */
export type WatchedLink = Pick<WatchEntry, "repository" | "linkVersion">;

type BroadcastFn = (channel: "thread.checksUpdated", data: { threadId: string } & LinkChecks) => void;

/** Normalized PR observation detected while polling lifecycle and checks. */
export type PullRequestStateChange = Pick<PullRequestWatchSnapshot, "threadId" | "prNumber" | "state" | "title" | "url"> & { linkVersion: string };

/** Resolves to false when the link generation the poll started with is no longer current. */
type PullRequestStateChangeFn = (change: PullRequestStateChange) => boolean | void | Promise<boolean | void>;

const ACTIVE_INTERVAL_MS = 15_000;
const PASSIVE_INTERVAL_MS = 20_000;
const POST_PUSH_BUMP_DELAYS_MS = [3_000, 8_000, 20_000];

function linkIdentity(link: ThreadPullRequest): WatchedLink {
  return { repository: link.repository, linkVersion: link.linkVersion };
}

function watchKey(threadId: string, prNumber: number): string {
  return JSON.stringify([threadId, prNumber]);
}

/** Adaptive CI and lifecycle polling, independently keyed by thread and PR number. */
export class CiWatcherService {
  private active = new Map<string, WatchEntry>();
  private passive = new Map<string, WatchEntry>();
  private readonly scope = Scope.makeUnsafe();
  private disposed = false;
  private activeTimer: Scope.Closeable | null = null;
  private passiveTimer: Scope.Closeable | null = null;
  private readonly bumpTimers = new Map<string, Set<Scope.Closeable>>();
  private activeTicking = false;
  private passiveTicking = false;
  private durablePolling = false;
  private durablePolledAt = -Infinity;

  constructor(
    private readonly githubService: Pick<GithubService, "getPullRequestWatchSnapshots" | "cancelForRepoPath" | "cancelAllInFlight">,
    private readonly broadcast: BroadcastFn,
    private readonly onPullRequestStateChange?: PullRequestStateChangeFn,
    private readonly pollDurableWatches?: (entries: readonly WatchEntry[], signal: AbortSignal) => Promise<void>,
    private readonly onChanged?: (changes: WatchChange[]) => void,
    private readonly effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /**
   * Add a PR without replacing other PRs linked to the same thread. A checkout change never reaches here:
   * a link's checks are read by the PR in its stored repository, not by the thread's branch.
   */
  watch(threadId: string, prNumber: number, repoPath: string, link: WatchedLink, opts: { skipInitialFetch?: boolean } = {}): void {
    if (this.disposed) return;
    const previous = this.getEntry(threadId, prNumber);
    if (previous?.repoPath === repoPath && previous.linkVersion === link.linkVersion && previous.repository === link.repository) return;
    if (previous) this.unwatch(threadId, prNumber);
    const entry: WatchEntry = { threadId, prNumber, repoPath, cache: null, repository: link.repository, linkVersion: link.linkVersion };
    this.passive.set(watchKey(threadId, prNumber), entry);
    this.startPassiveTimer();
    if (opts.skipInitialFetch) return;
    void this.poll([entry]);
  }

  /** Replace the open/draft watch set while retaining unchanged entries and their caches. */
  setWatchSet(threadId: string, numbers: readonly number[], repoPath: string, links: Thread["pull_requests"] = []): void {
    const desired = new Set(numbers);
    for (const entry of this.entriesForThread(threadId)) {
      if (!desired.has(entry.prNumber)) this.unwatch(threadId, entry.prNumber);
    }
    for (const number of numbers) {
      const link = links.find((pr) => pr.number === number);
      if (link) this.watch(threadId, number, repoPath, linkIdentity(link));
    }
  }

  /** Remove one PR, or every PR when tearing down a thread. */
  unwatch(threadId: string, prNumber?: number): void {
    const entries = prNumber === undefined ? this.entriesForThread(threadId) : [this.getEntry(threadId, prNumber)];
    for (const entry of entries) {
      if (!entry) continue;
      const key = watchKey(entry.threadId, entry.prNumber);
      this.active.delete(key);
      this.passive.delete(key);
    }
    if (!this.isWatching(threadId)) this.clearBumpTimers(threadId);
    if (this.active.size === 0) this.stopActiveTimer();
    if (this.passive.size === 0) this.stopPassiveTimer();
  }

  /** Remove all thread entries and cancel GitHub processes holding its checkout. */
  async teardownThread(threadId: string): Promise<void> {
    const entries = this.entriesForThread(threadId);
    this.unwatch(threadId);
    const repoPaths = new Set(entries.map((entry) => entry.repoPath));
    await Promise.all([...repoPaths].map((repoPath) => this.githubService.cancelForRepoPath(repoPath)));
  }

  /** Whether one PR, or any PR belonging to a thread, is watched. */
  isWatching(threadId: string, prNumber?: number): boolean {
    return prNumber === undefined ? this.entriesForThread(threadId).length > 0 : this.getEntry(threadId, prNumber) !== null;
  }

  /** Read the independent cache for a specific linked PR. */
  getEntry(threadId: string, prNumber: number): WatchEntry | null {
    const key = watchKey(threadId, prNumber);
    return this.active.get(key) ?? this.passive.get(key) ?? null;
  }

  /** Return a link's cached checks only while its fetch time is fresh and its generation is the one held. */
  getFreshCache(threadId: string, prNumber: number, linkVersion: string, maxAgeMs: number): ChecksStatus | null {
    const entry = this.getEntry(threadId, prNumber);
    if (entry?.linkVersion !== linkVersion || !entry.cache || Date.now() - entry.cache.fetchedAt > maxAgeMs) return null;
    return entry.cache;
  }

  /**
   * Record checks read for one link generation and adapt its polling cadence. A result for a generation the
   * watcher no longer holds is dropped, so a read that outlived an unlink never reaches a relinked PR.
   */
  refresh(threadId: string, prNumber: number, linkVersion: string, checks: ChecksStatus): void {
    const entry = this.getEntry(threadId, prNumber);
    if (!entry || entry.linkVersion !== linkVersion) return;
    const changed = this.hasChanged(entry.cache, checks);
    entry.cache = checks;
    if (changed) this.broadcast("thread.checksUpdated", { threadId, prNumber, linkVersion, checks });
    this.setCadence(entry, checks.aggregate === "pending");
  }

  private setCadence(entry: WatchEntry, pending: boolean): void {
    const key = watchKey(entry.threadId, entry.prNumber);
    if (pending) {
      this.passive.delete(key);
      this.active.set(key, entry);
      this.startActiveTimer();
      if (this.passive.size === 0) this.stopPassiveTimer();
    } else {
      this.active.delete(key);
      this.passive.set(key, entry);
      this.startPassiveTimer();
      if (this.active.size === 0) this.stopActiveTimer();
    }
  }

  /** Refresh every PR on a thread after an explicit push. */
  async bump(threadId: string): Promise<void> {
    await this.poll(this.entriesForThread(threadId));
  }

  /** Every watched link of a thread that has read checks, for a client that connected after the last push. */
  checksForThread(threadId: string): LinkChecks[] {
    return this.entriesForThread(threadId).flatMap((entry) => entry.cache
      ? [{ prNumber: entry.prNumber, linkVersion: entry.linkVersion, checks: entry.cache }]
      : []);
  }

  /** Schedule PR check refreshes after a push. */
  scheduleBumpAfterPush(threadId: string): void {
    if (!this.isWatching(threadId)) return;
    this.clearBumpTimers(threadId);
    const timers = new Set<Scope.Closeable>();
    this.bumpTimers.set(threadId, timers);
    for (const delay of POST_PUSH_BUMP_DELAYS_MS) {
      const timerScope = this.ownTimer(Effect.acquireRelease(Effect.sync(() => {
        const timer = setTimeout(() => {
          timers.delete(timerScope);
          if (timers.size === 0) this.bumpTimers.delete(threadId);
          this.effectRunner.start(Scope.close(timerScope, Exit.void));
          void this.bump(threadId);
        }, delay);
        timer.unref?.();
        return timer;
      }), (timer) => Effect.sync(() => clearTimeout(timer))));
      timers.add(timerScope);
    }
  }

  /** Find watched threads on a pushed branch, returning each thread once. */
  findByWorkspaceBranch(
    threadLookup: (threadId: string) => { branch: string; workspace_id: string } | null,
    workspaceId: string,
    branch: string,
  ): string[] {
    const ids = new Set([...this.active.values(), ...this.passive.values()].map((entry) => entry.threadId));
    return [...ids].filter((id) => {
      const thread = threadLookup(id);
      return thread?.workspace_id === workspaceId && thread.branch === branch;
    });
  }

  /** Seed every observed open or draft PR without relying on the legacy primary link. */
  async seed(
    threads: Array<Pick<Thread, "id" | "pull_requests">>,
    workspacePaths: Map<string, string>,
    getWorkspaceId: (threadId: string) => string | null,
  ): Promise<void> {
    const entries: WatchEntry[] = [];
    for (const thread of threads) {
      const workspaceId = getWorkspaceId(thread.id);
      const repoPath = workspaceId ? workspacePaths.get(workspaceId) : undefined;
      if (!repoPath) continue;
      this.seedThread(thread, repoPath, entries);
    }
    await this.poll(entries);
    logger.info(`CiWatcher seeded: ${this.active.size} active, ${this.passive.size} passive`);
  }

  private seedThread(thread: Pick<Thread, "id" | "pull_requests">, repoPath: string, entries: WatchEntry[]): void {
    for (const pr of thread.pull_requests) {
      if (pr.state !== "open" && pr.state !== "draft" && pr.state !== "unresolved") continue;
      this.watch(thread.id, pr.number, repoPath, linkIdentity(pr), { skipInitialFetch: true });
      const entry = this.getEntry(thread.id, pr.number);
      if (entry) entries.push(entry);
    }
  }

  /** Cancel timers and in-flight work on server shutdown. */
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const threadId of this.bumpTimers.keys()) this.clearBumpTimers(threadId);
    this.stopActiveTimer();
    this.stopPassiveTimer();
    this.active.clear();
    this.passive.clear();
    await this.effectRunner.run(Scope.close(this.scope, Exit.void));
    await this.githubService.cancelAllInFlight();
  }

  private entriesForThread(threadId: string): WatchEntry[] {
    return [...this.active.values(), ...this.passive.values()].filter((entry) => entry.threadId === threadId);
  }

  private startActiveTimer(): void {
    if (this.activeTimer) return;
    this.activeTimer = this.ownTimer(Effect.acquireRelease(Effect.sync(() => setInterval(async () => {
      if (this.activeTicking) return;
      this.activeTicking = true;
      try { await launchTelemetry.trackLaunchTask("CI active poll", this.poll([...this.active.values()])); } finally { this.activeTicking = false; }
    }, ACTIVE_INTERVAL_MS)), (timer) => Effect.sync(() => clearInterval(timer))));
  }

  private stopActiveTimer(): void {
    if (this.activeTimer) this.effectRunner.start(Scope.close(this.activeTimer, Exit.void));
    this.activeTimer = null;
  }

  private startPassiveTimer(): void {
    if (this.passiveTimer) return;
    this.passiveTimer = this.ownTimer(Effect.acquireRelease(Effect.sync(() => setInterval(async () => {
      if (this.passiveTicking) return;
      this.passiveTicking = true;
      try { await launchTelemetry.trackLaunchTask("CI passive poll", this.poll([...this.passive.values()])); } finally { this.passiveTicking = false; }
    }, PASSIVE_INTERVAL_MS)), (timer) => Effect.sync(() => clearInterval(timer))));
  }

  private stopPassiveTimer(): void {
    if (this.passiveTimer) this.effectRunner.start(Scope.close(this.passiveTimer, Exit.void));
    this.passiveTimer = null;
  }

  private clearBumpTimers(threadId: string): void {
    const timers = this.bumpTimers.get(threadId);
    if (!timers) return;
    for (const timer of timers) this.effectRunner.start(Scope.close(timer, Exit.void));
    this.bumpTimers.delete(threadId);
  }

  private ownTimer(acquisition: Effect.Effect<unknown, never, Scope.Scope>): Scope.Closeable {
    const timerScope = Scope.forkUnsafe(this.scope);
    // Existing watcher tests advance Node's fake clock; Effect owns every timer's release.
    this.effectRunner.start(acquisition.pipe(Scope.provide(timerScope)));
    return timerScope;
  }

  private hasChanged(cached: ChecksStatus | null, next: ChecksStatus): boolean {
    return cached == null
      || cached.aggregate !== next.aggregate
      || cached.runs.length !== next.runs.length
      || cached.runs.some((run, index) => {
        const updated = next.runs[index];
        return updated && (run.status !== updated.status || run.conclusion !== updated.conclusion);
      });
  }

  private poll(entries: WatchEntry[]): Promise<void> {
    if (this.disposed || entries.length === 0) return Promise.resolve();
    return this.effectRunner.run(Effect.forkIn(
      Effect.promise((signal) => this.pollBatch(entries, signal)), this.scope, { startImmediately: true },
    ).pipe(Effect.flatMap(Fiber.await), Effect.asVoid));
  }

  private async pollBatch(entries: WatchEntry[], signal: AbortSignal): Promise<void> {
    try {
      this.startDurablePoll([...this.active.values(), ...this.passive.values()]);
      const snapshots = await this.githubService.getPullRequestWatchSnapshots(entries.map((entry) => ({
        threadId: entry.threadId, prNumber: entry.prNumber, repoPath: entry.repoPath, repository: entry.repository,
      })));
      const requested = new Map(entries.map((entry) => [watchKey(entry.threadId, entry.prNumber), entry]));
      const changes: WatchChange[] = [];
      for (const snapshot of snapshots) {
        if (signal.aborted) return;
        const entry = requested.get(watchKey(snapshot.threadId, snapshot.prNumber));
        if (entry && this.getEntry(entry.threadId, entry.prNumber) === entry) {
          const change = await this.applyWatchSnapshot(entry, snapshot, signal);
          if (change) changes.push(change);
        }
      }
      if (!signal.aborted && changes.length > 0) this.onChanged?.(changes);
    } catch (error) {
      logger.debug("CiWatcher batch tick failed", { error: String(error) });
    }
  }

  private startDurablePoll(entries: WatchEntry[]): void {
    if (!this.pollDurableWatches || this.durablePolling || Date.now() - this.durablePolledAt < 60_000) return;
    this.durablePolling = true;
    this.durablePolledAt = Date.now();
    this.effectRunner.start(Effect.forkIn(Effect.promise(async (signal) => {
      try { await this.pollDurableWatches?.(entries, signal); }
      catch (error) { logger.debug("Durable PR watch batch failed", { error: String(error) }); }
      finally { this.durablePolling = false; }
    }), this.scope, { startImmediately: true }));
  }

  private snapshotChanges(entry: WatchEntry, snapshot: PullRequestWatchSnapshot): WatchChange | undefined {
    const changed: WatchChange["changed"] = [];
    if (entry.cache && this.hasChanged(entry.cache, snapshot.checks)) changed.push("checks", "detail");
    if (entry.snapshot && (entry.snapshot.state !== snapshot.state || entry.snapshot.title !== snapshot.title)) changed.push("detail", "timeline");
    if (!entry.repository || changed.length === 0) return;
    return { repository: entry.repository, number: entry.prNumber, changed };
  }

  private async applyWatchSnapshot(entry: WatchEntry, snapshot: PullRequestWatchSnapshot, signal: AbortSignal): Promise<WatchChange | undefined> {
    const linkVersion = entry.linkVersion;
    if (linkVersion === null) return;
    const change = this.snapshotChanges(entry, snapshot);
    const current = await this.onPullRequestStateChange?.({
      threadId: entry.threadId, prNumber: entry.prNumber, state: snapshot.state, title: snapshot.title, url: snapshot.url, linkVersion,
    });
    // A false answer means the link was unlinked or relinked while this read was in flight; its checks belong to no link now.
    if (signal.aborted || current === false) return;
    const terminal = snapshot.state === "closed" || snapshot.state === "merged";
    if (this.getEntry(entry.threadId, entry.prNumber) !== entry && !terminal) return;
    entry.snapshot = { state: snapshot.state, title: snapshot.title };
    if (terminal) {
      if (this.getEntry(entry.threadId, entry.prNumber) === entry) this.unwatch(entry.threadId, entry.prNumber);
      return change;
    }
    this.refresh(entry.threadId, entry.prNumber, linkVersion, snapshot.checks);
    return change;
  }
}
