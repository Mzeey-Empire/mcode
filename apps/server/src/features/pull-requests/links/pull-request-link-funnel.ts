import type { Database } from "bun:sqlite";
import { Data, Effect, Exit, Result, Scope } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { and, eq, getTableColumns, isNotNull, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { z } from "zod";
import { logger } from "@mcode/shared";
import { rankPullRequests, ThreadPullRequestSchema, ThreadPullRequestStateSchema, type PullRequestObservation, type ThreadPullRequest, type ThreadPullRequestSource, type ThreadPullRequestState } from "@mcode/contracts/models/thread-pull-request";
import type { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { databaseWriteHandler } from "../../../runtime/persistence/sqlite/database-write-operation.js";
import { threadPullRequests, threads, pullRequestWatches } from "../../../runtime/persistence/sqlite/schema.js";
import { parsePullRequestUrl } from "./pull-request-link-identity.js";
import { threadPullRequestWriteOperations } from "./thread-pull-request-write-operations.js";

const holdSnapshotSchema = z.object({
  heldAt: z.string(),
  pullRequests: z.array(z.object({ number: z.number().int().positive(), repository: z.string().nullable().optional(), state: ThreadPullRequestStateSchema })),
});
type HoldSnapshot = z.infer<typeof holdSnapshotSchema>;
const generationSchema = z.object({ generation: z.number().int() });
const pendingNoticeListSchema = z.array(z.unknown());

/** Shared watch projection for the link reader and the batched thread index. */
export const pullRequestWatchProjection = sql<string | null>`(SELECT json_object(
  'until', w.until, 'startedAt', w.started_at, 'endedReason', w.ended_reason,
  'terminalNoticePending', json(CASE WHEN EXISTS (
    SELECT 1 FROM pull_request_watches n WHERE n.thread_id = thread_pull_requests.thread_id
    AND n.number = thread_pull_requests.number AND n.ended_reason IS NOT NULL
    AND (n.pending_notices <> '[]' OR n.notice_claim IS NOT NULL)
  ) THEN 'true' ELSE 'false' END)
) FROM pull_request_watches w WHERE w.thread_id = thread_pull_requests.thread_id
AND w.number = thread_pull_requests.number ORDER BY (w.ended_reason IS NULL) DESC, w.started_at DESC, w.rowid DESC LIMIT 1)`;

function mergeObservation(previous: ThreadPullRequest, observation: PullRequestObservation): ThreadPullRequest {
  return {
    ...previous,
    ...observation,
    state: previous.state === "merged" ? "merged" : observation.state,
    title: observation.title ?? previous.title,
  };
}

/**
 * The observation that moves a stored link to `state`. Callers must not pass `{ ...link, state }`: the write
 * operation rejects stored-link fields such as the repository and link version.
 */
export function observeLinkAs(link: ThreadPullRequest, state: ThreadPullRequestState): PullRequestObservation {
  return { number: link.number, state, title: link.title, url: link.url };
}

function writeLinks(db: Database, threadId: string, next: ThreadPullRequest[]): void {
  const orm = drizzle(db);
  for (const pr of next) {
    const values = { number: pr.number, state: pr.state, title: pr.title, url: pr.url,
      headRepository: pr.headRepository, headBranch: pr.headBranch, baseBranch: pr.baseBranch,
      threadId, observedAt: new Date().toISOString() };
    const target = and(eq(threadPullRequests.threadId, threadId), eq(threadPullRequests.number, pr.number));
    const existing = orm.select({ number: threadPullRequests.number }).from(threadPullRequests).where(target).get();
    if (existing) orm.update(threadPullRequests).set(values).where(target).run();
    else orm.insert(threadPullRequests).values(values).run();
  }
}

function nextGeneration(db: Database): number {
  db.query("UPDATE pull_request_link_generation SET generation = generation + 1 WHERE id = 1").run();
  return generationSchema.parse(db.query("SELECT generation FROM pull_request_link_generation WHERE id = 1").get()).generation;
}

// A damaged snapshot must not block PR updates or branch checkout, so it is re-baselined like a missing one.
function parseStoredJson(threadId: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    logger.warn("Discarding unreadable auto-complete hold snapshot", { threadId, error: error.message });
    return null;
  }
}

function resolveHoldSnapshot(db: Database, threadId: string, current: ThreadPullRequest[]): HoldSnapshot | null {
  const thread = drizzle(db).select({ heldAt: threads.autoCompletePausedAt, holdSnapshot: threads.autoCompleteHoldPullRequests })
    .from(threads).where(eq(threads.id, threadId)).get();
  if (!thread || thread.heldAt === null) return null;
  if (thread.holdSnapshot !== null) {
    const stored = holdSnapshotSchema.safeParse(parseStoredJson(threadId, thread.holdSnapshot));
    if (stored.success && stored.data.heldAt === thread.heldAt) {
      const snapshot = { ...stored.data, pullRequests: stored.data.pullRequests.map((pr) => ({
        ...pr, repository: pr.repository === undefined ? current.find((link) => link.number === pr.number)?.repository ?? null : pr.repository,
      })) };
      drizzle(db).update(threads).set({ autoCompleteHoldPullRequests: JSON.stringify(snapshot) }).where(eq(threads.id, threadId)).run();
      return snapshot;
    }
  }
  // Older builds set holds without a matching snapshot, so adopt the links before this write.
  const holdSnapshot = { heldAt: thread.heldAt, pullRequests: current.map(({ number, repository, state }) => ({ number, repository, state })) };
  drizzle(db).update(threads).set({ autoCompleteHoldPullRequests: JSON.stringify(holdSnapshot) })
    .where(eq(threads.id, threadId)).run();
  return holdSnapshot;
}

function releaseHoldOnPullRequestChange(db: Database, threadId: string, holdSnapshot: HoldSnapshot | null, next: ThreadPullRequest[]): void {
  if (!holdSnapshot) return;
  const previousStates = new Map(holdSnapshot.pullRequests.map((pr) => [JSON.stringify([pr.repository ?? null, pr.number]), pr.state]));
  const changed = next.some((pr) => previousStates.get(JSON.stringify([pr.repository ?? null, pr.number])) !== pr.state);
  if (!changed) return;
  db.query("UPDATE threads SET auto_complete_paused_at = NULL, auto_complete_hold_pull_requests = NULL WHERE id = ?").run(threadId);
}

/** Read linked PRs for observation and hold capture. */
export function readLinks(db: Database, threadId: string): ThreadPullRequest[] {
  const orm = drizzle(db);
  const thread = orm.select({ id: threads.id }).from(threads).where(eq(threads.id, threadId)).get();
  if (!thread) throw new Error(`Thread ${threadId} not found`);
  const rows = orm.select({ ...getTableColumns(threadPullRequests), watchJson: pullRequestWatchProjection }).from(threadPullRequests)
    .where(and(eq(threadPullRequests.threadId, threadId), isNotNull(threadPullRequests.repository))).all();
  return rankPullRequests(rows.map((row) => ThreadPullRequestSchema().parse({
    number: row.number, state: row.state, title: row.title, url: row.url, repository: row.repository,
    source: row.source, linkedAt: row.linkedAt, headRepository: row.headRepository, headBranch: row.headBranch,
    baseBranch: row.baseBranch, linkVersion: row.linkGeneration === null ? null : String(row.linkGeneration),
    watch: row.watchJson === null ? null : JSON.parse(row.watchJson),
  })));
}

function settleWatchTransition(db: Database, threadId: string, pr: ThreadPullRequest, previousState: ThreadPullRequest["state"] | undefined): void {
  const orm = drizzle(db);
  const target = and(eq(pullRequestWatches.threadId, threadId), eq(pullRequestWatches.number, pr.number));
  if (pr.state === "merged") {
    orm.update(pullRequestWatches).set({ pendingNotices: "[]", noticeClaim: null }).where(target).run();
    orm.update(pullRequestWatches).set({ endedReason: "merged" }).where(and(target, isNull(pullRequestWatches.endedReason))).run();
  } else if (pr.state === "closed" && previousState !== "closed") {
    for (const watch of orm.select().from(pullRequestWatches).where(and(target, isNull(pullRequestWatches.endedReason))).all()) {
      const pending = pendingNoticeListSchema.parse(JSON.parse(watch.pendingNotices));
      orm.update(pullRequestWatches).set({ endedReason: "closed", pendingNotices: JSON.stringify([...pending, {
        number: pr.number, repository: watch.repository, watchInstance: watch.instance, changeKind: "closed",
        failedCheckCount: 0, failedCheckNames: [], endReason: "closed",
      }]) }).where(eq(pullRequestWatches.instance, watch.instance)).run();
    }
  }
}

/** Insert or promote one explicit link without rewriting its source or generation. */
export function linkThreadPullRequest(db: Database, threadId: string, pr: PullRequestObservation, source: ThreadPullRequestSource) {
  return db.transaction(() => {
    const current = readLinks(db, threadId);
    const identity = parsePullRequestUrl(pr.url);
    if (!identity || identity.number !== pr.number) return { outcome: "invalid" as const, links: current };
    const previous = current.find((link) => link.number === pr.number);
    if (previous && previous.repository !== identity.repository) return { outcome: "numberTaken" as const, links: current };
    if (previous?.source) return { outcome: "alreadyLinked" as const, links: current };
    const hold = resolveHoldSnapshot(db, threadId, current);
    const orm = drizzle(db);
    if (previous) {
      orm.update(threadPullRequests).set({ source, linkedAt: new Date().toISOString() })
        .where(and(eq(threadPullRequests.threadId, threadId), eq(threadPullRequests.number, pr.number))).run();
    } else {
      const kept = and(eq(threadPullRequests.threadId, threadId), eq(threadPullRequests.number, pr.number), isNull(threadPullRequests.repository));
      orm.update(threadPullRequests).set({ unlinking: 1 }).where(kept).run();
      orm.delete(threadPullRequests).where(kept).run();
      orm.insert(threadPullRequests).values({ threadId, number: pr.number, state: pr.state, title: pr.title, url: pr.url,
        repository: identity.repository, source, linkedAt: new Date().toISOString(), observedAt: new Date().toISOString(),
        headRepository: pr.headRepository, headBranch: pr.headBranch, baseBranch: pr.baseBranch, linkGeneration: nextGeneration(db) }).run();
    }
    const links = readLinks(db, threadId);
    releaseHoldOnPullRequestChange(db, threadId, hold, links);
    return { outcome: "linked" as const, links };
  }).immediate();
}

/** Apply only the snapshot read for this generation; merge and watch settlement commit together. */
export function refreshThreadPullRequest(db: Database, threadId: string, pr: PullRequestObservation, version: string): ThreadPullRequest[] | null {
  return db.transaction(() => {
    const current = readLinks(db, threadId);
    const previous = current.find((link) => link.number === pr.number);
    if (!previous || previous.linkVersion !== version) return null;
    const hold = resolveHoldSnapshot(db, threadId, current);
    const refreshed = mergeObservation(previous, pr);
    writeLinks(db, threadId, [refreshed]);
    settleWatchTransition(db, threadId, refreshed, previous.state);
    const links = readLinks(db, threadId);
    releaseHoldOnPullRequestChange(db, threadId, hold, links);
    return links;
  }).immediate();
}

/** Capture the reopen hold before deleting one link and every instance of its watch. */
export function unlinkThreadPullRequest(db: Database, threadId: string, number: number): ThreadPullRequest[] {
  return db.transaction(() => {
    resolveHoldSnapshot(db, threadId, readLinks(db, threadId));
    const orm = drizzle(db);
    const target = and(eq(threadPullRequests.threadId, threadId), eq(threadPullRequests.number, number));
    orm.update(threadPullRequests).set({ unlinking: 1 }).where(target).run();
    orm.delete(threadPullRequests).where(target).run();
    orm.delete(pullRequestWatches).where(and(eq(pullRequestWatches.threadId, threadId), eq(pullRequestWatches.number, number))).run();
    return readLinks(db, threadId);
  }).immediate();
}

/** Register PR operations on the application's writable database connection. */
export function buildThreadPullRequestWriteHandlers(db: Database): ReadonlyMap<string, (input: unknown) => unknown> {
  const ops = threadPullRequestWriteOperations;
  return new Map([
    [ops.link.name, databaseWriteHandler(ops.link, ([threadId, pr, source]) => linkThreadPullRequest(db, threadId, pr, source))],
    [ops.refresh.name, databaseWriteHandler(ops.refresh, ([threadId, pr, version]) => refreshThreadPullRequest(db, threadId, pr, version))],
    [ops.unlink.name, databaseWriteHandler(ops.unlink, ([threadId, number]) => unlinkThreadPullRequest(db, threadId, number))],
  ]);
}

class PullRequestWriteError extends Data.TaggedError("PullRequestWriteError")<{
  readonly cause: unknown;
}> {}

/** Single owner of linked PR mutations, their committed pushes and watch sets. */
export class PullRequestLinkFunnel {
  private readonly listeners = new Set<(threadId: string) => void>();
  private readonly scope = Scope.makeUnsafe();
  private disposed = false;

  constructor(
    private readonly writer: Pick<ApplicationDatabaseWriter, "execute">,
    private readonly publish: (threadId: string, prs: ThreadPullRequest[]) => void,
    private readonly setWatchSet: (threadId: string, numbers: number[]) => void,
    private readonly effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /** Observe committed link changes after their push and watch-set update. */
  onChanged(listener: (threadId: string) => void): () => void {
    const unsubscribe = () => { this.listeners.delete(listener); };
    if (this.disposed) return unsubscribe;
    this.effectRunner.start(Effect.acquireRelease(
      Effect.sync(() => { this.listeners.add(listener); return unsubscribe; }),
      (release) => Effect.sync(release),
    ).pipe(Scope.provide(this.scope)));
    return unsubscribe;
  }

  /** Release feature subscriptions before the server runtime and database close. */
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.effectRunner.run(Scope.close(this.scope, Exit.void));
  }

  /** Keep dispatch, acknowledgement and committed publication together across interruption. */
  async write<Output>(
    write: () => Promise<Output>,
    committed: (output: Output) => void = () => {},
  ): Promise<Output> {
    const result = await this.effectRunner.run(Effect.result(Effect.uninterruptible(Effect.gen(function* () {
      const output = yield* Effect.tryPromise({
        try: write,
        catch: (cause) => new PullRequestWriteError({ cause }),
      });
      yield* Effect.try({ try: () => committed(output), catch: (cause) => new PullRequestWriteError({ cause }) });
      return output;
    }))));
    if (Result.isFailure(result)) throw result.failure.cause;
    return result.success;
  }

  /** Link one explicit PR and publish only after its write commits. */
  async link(threadId: string, pr: PullRequestObservation, source: ThreadPullRequestSource) {
    return this.write(() => this.writer.execute(threadPullRequestWriteOperations.link, [threadId, pr, source]), (result) => {
      if (result.outcome === "linked") this.publishCommitted(threadId, result.links);
    });
  }

  /**
   * Refresh a captured generation.
   * Resolves to false when the link no longer carries `version`, so a caller holding data read for that
   * generation drops it instead of publishing it for a link that was unlinked or relinked meanwhile.
   */
  async refresh(threadId: string, pr: PullRequestObservation, version: string): Promise<boolean> {
    const changed = await this.write(() => this.writer.execute(threadPullRequestWriteOperations.refresh, [threadId, pr, version]), (links) => {
      if (links) this.publishCommitted(threadId, links);
    });
    return changed !== null;
  }

  /** Remove a link and its watches in one committed write. */
  async unlink(threadId: string, number: number): Promise<void> {
    await this.write(() => this.writer.execute(threadPullRequestWriteOperations.unlink, [threadId, number]), (links) => this.publishCommitted(threadId, links));
  }

  /** Publish a link set returned by a committed compound write. */
  publishCommitted(threadId: string, prs: ThreadPullRequest[]): void {
    if (this.disposed) return;
    this.publish(threadId, prs);
    this.setWatchSet(threadId, prs.filter((pr) => pr.state === "open" || pr.state === "draft" || (pr.state === "unresolved" && pr.repository && pr.linkVersion)).map((pr) => pr.number));
    for (const listener of this.listeners) listener(threadId);
  }
}
