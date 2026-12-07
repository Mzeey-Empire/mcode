import type { Database } from "bun:sqlite";
import { and, eq, getTableColumns, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { z } from "zod";
import { logger } from "@mcode/shared";
import { rankPullRequests, ThreadPullRequestSchema, ThreadPullRequestStateSchema, type ThreadPullRequest, type ThreadPullRequestSource } from "@mcode/contracts/models/thread-pull-request";
import type { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { databaseWriteHandler } from "../../../runtime/persistence/sqlite/database-write-operation.js";
import { threadPullRequests, threads, pullRequestLinkCutover, pullRequestWatches } from "../../../runtime/persistence/sqlite/schema.js";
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

function linkIdentity(pr: ThreadPullRequest) {
  return pr.url === null ? null : parsePullRequestUrl(pr.url);
}

function isNumberOnlyLink(pr: ThreadPullRequest | undefined): boolean {
  return pr?.state === "unresolved" && pr.repository == null && pr.url === null;
}

function mergeObservation(previous: ThreadPullRequest | undefined, observation: ThreadPullRequest): ThreadPullRequest {
  return {
    ...previous,
    ...observation,
    state: previous?.state === "merged" ? "merged" : observation.state,
    title: observation.title ?? previous?.title ?? null,
    url: observation.url ?? previous?.url ?? null,
  };
}

function mergeObservations(current: ThreadPullRequest[], observations: readonly ThreadPullRequest[]): ThreadPullRequest[] {
  const byNumber = new Map(current.map((pr) => [pr.number, pr]));
  for (const observation of observations) {
    const previous = byNumber.get(observation.number);
    if (isNumberOnlyLink(previous)) continue;
    byNumber.set(observation.number, mergeObservation(previous, observation));
  }
  return rankPullRequests([...byNumber.values()]);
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
  if (!hasCutover(db)) mirrorPrimaryIntoLegacyColumnsForOlderBuilds(db, threadId, readLinks(db, threadId)[0]);
}

function hasCutover(db: Database): boolean {
  return drizzle(db).select().from(pullRequestLinkCutover).get() !== undefined;
}

function repairLinks(db: Database, threadId: string): boolean {
  const orm = drizzle(db);
  let changed = false;
  for (const row of orm.select().from(threadPullRequests).where(eq(threadPullRequests.threadId, threadId)).all()) {
    const identity = row.url === null ? null : parsePullRequestUrl(row.url);
    if (row.linkGeneration !== null && (row.repository !== null || identity === null)) continue;
    const generation = row.linkGeneration ?? nextGeneration(db);
    orm.update(threadPullRequests).set({ linkGeneration: generation, repository: row.repository ?? identity?.repository ?? null })
      .where(and(eq(threadPullRequests.threadId, threadId), eq(threadPullRequests.number, row.number))).run();
    changed = true;
  }
  return changed;
}

function nextGeneration(db: Database): number {
  db.query("UPDATE pull_request_link_generation SET generation = generation + 1 WHERE id = 1").run();
  return generationSchema.parse(db.query("SELECT generation FROM pull_request_link_generation WHERE id = 1").get()).generation;
}

function mirrorPrimaryIntoLegacyColumnsForOlderBuilds(db: Database, threadId: string, primary: ThreadPullRequest | undefined): void {
  drizzle(db).update(threads).set({ prNumber: primary?.number ?? null, prStatus: primary?.state ?? null })
    .where(eq(threads.id, threadId)).run();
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

/** Read linked PRs with the legacy fallback used by both observation and hold capture. */
export function readLinks(db: Database, threadId: string): ThreadPullRequest[] {
  const orm = drizzle(db);
  const thread = orm.select({ number: threads.prNumber }).from(threads).where(eq(threads.id, threadId)).get();
  if (!thread) throw new Error(`Thread ${threadId} not found`);
  const rows = orm.select({ ...getTableColumns(threadPullRequests), watchJson: pullRequestWatchProjection }).from(threadPullRequests)
    .where(eq(threadPullRequests.threadId, threadId)).all();
  if (rows.length > 0) return rankPullRequests(rows.map((row) => ThreadPullRequestSchema().parse({
    number: row.number, state: row.state, title: row.title, url: row.url, repository: row.repository,
    source: row.source, linkedAt: row.linkedAt, headRepository: row.headRepository, headBranch: row.headBranch,
    baseBranch: row.baseBranch, linkVersion: row.linkGeneration === null ? null : String(row.linkGeneration),
    watch: row.watchJson === null ? null : JSON.parse(row.watchJson),
  })));
  return thread.number === null || hasCutover(db) ? [] : [{
    number: thread.number, state: "unresolved", title: null, url: null, repository: null, source: null,
    linkedAt: null, headRepository: null, headBranch: null, baseBranch: null, linkVersion: null, watch: null,
  }];
}

/** Merge links on the writable owner, joining an enclosing transaction when present. */
export function followBranchPullRequests(db: Database, threadId: string, observations: readonly ThreadPullRequest[]): ThreadPullRequest[] | null {
  return db.transaction(() => {
    if (hasCutover(db)) return null;
    repairLinks(db, threadId);
    const current = readLinks(db, threadId);
    const holdSnapshot = resolveHoldSnapshot(db, threadId, current);
    const next = mergeObservations(current, observations);
    if (JSON.stringify(rankPullRequests(current)) === JSON.stringify(next)) return null;
    writeLinks(db, threadId, next);
    repairLinks(db, threadId);
    for (const pr of next) settleWatchTransition(db, threadId, pr, current.find((link) => link.number === pr.number)?.state);
    releaseHoldOnPullRequestChange(db, threadId, holdSnapshot, next);
    return readLinks(db, threadId);
  }).immediate();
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
export function linkThreadPullRequest(db: Database, threadId: string, pr: ThreadPullRequest, source: ThreadPullRequestSource) {
  return db.transaction(() => {
    repairLinks(db, threadId);
    const current = readLinks(db, threadId);
    const identity = linkIdentity(pr);
    if (!identity || identity.number !== pr.number) return { outcome: "invalid" as const, links: current };
    const previous = current.find((link) => link.number === pr.number);
    if (previous && previous.repository !== identity.repository) return { outcome: "numberTaken" as const, links: current };
    if (previous?.source) return { outcome: "alreadyLinked" as const, links: current };
    const hold = resolveHoldSnapshot(db, threadId, current);
    const orm = drizzle(db);
    const explicitSource = hasCutover(db) ? source : null;
    if (previous) {
      orm.update(threadPullRequests).set({ source: explicitSource, linkedAt: new Date().toISOString() })
        .where(and(eq(threadPullRequests.threadId, threadId), eq(threadPullRequests.number, pr.number))).run();
    } else {
      orm.insert(threadPullRequests).values({ threadId, number: pr.number, state: pr.state, title: pr.title, url: pr.url,
        repository: identity.repository, source: explicitSource, linkedAt: new Date().toISOString(), observedAt: new Date().toISOString(),
        headRepository: pr.headRepository, headBranch: pr.headBranch, baseBranch: pr.baseBranch, linkGeneration: nextGeneration(db) }).run();
    }
    const links = readLinks(db, threadId);
    if (!hasCutover(db)) mirrorPrimaryIntoLegacyColumnsForOlderBuilds(db, threadId, links[0]);
    releaseHoldOnPullRequestChange(db, threadId, hold, links);
    return { outcome: "linked" as const, links };
  }).immediate();
}

/** Apply only the snapshot read for this generation; merge and watch settlement commit together. */
export function refreshThreadPullRequest(db: Database, threadId: string, pr: ThreadPullRequest | null, version: string | null): ThreadPullRequest[] | null {
  return db.transaction(() => {
    const repaired = repairLinks(db, threadId);
    const current = readLinks(db, threadId);
    if (pr === null) return repaired ? current : null;
    const previous = current.find((link) => link.number === pr.number);
    if (!version) return current;
    if (previous?.linkVersion !== version) return null;
    const hold = resolveHoldSnapshot(db, threadId, current);
    const next = mergeObservations(current, [pr]);
    writeLinks(db, threadId, next.filter((link) => link.number === pr.number));
    const refreshed = next.find((link) => link.number === pr.number);
    if (refreshed) settleWatchTransition(db, threadId, refreshed, previous.state);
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
    if (!hasCutover(db)) {
      mirrorPrimaryIntoLegacyColumnsForOlderBuilds(db, threadId, undefined);
      mirrorPrimaryIntoLegacyColumnsForOlderBuilds(db, threadId, readLinks(db, threadId)[0]);
    }
    return readLinks(db, threadId);
  }).immediate();
}

/** Clear PR links inside a checkout transaction on the writable owner. */
export function forgetThreadPullRequests(db: Database, threadId: string): ThreadPullRequest[] | null {
  return db.transaction(() => {
    if (hasCutover(db)) return null;
    const current = readLinks(db, threadId);
    resolveHoldSnapshot(db, threadId, current);
    if (current.length === 0) return null;
    for (const pr of current) unlinkThreadPullRequest(db, threadId, pr.number);
    return [];
  }).immediate();
}

/** Register PR operations on the application's writable database connection. */
export function buildThreadPullRequestWriteHandlers(db: Database): ReadonlyMap<string, (input: unknown) => unknown> {
  const ops = threadPullRequestWriteOperations;
  return new Map([
    [ops.followBranch.name, databaseWriteHandler(ops.followBranch, ([threadId, prs]) => followBranchPullRequests(db, threadId, prs))],
    [ops.link.name, databaseWriteHandler(ops.link, ([threadId, pr, source]) => linkThreadPullRequest(db, threadId, pr, source))],
    [ops.refresh.name, databaseWriteHandler(ops.refresh, ([threadId, pr, version]) => refreshThreadPullRequest(db, threadId, pr, version))],
    [ops.unlink.name, databaseWriteHandler(ops.unlink, ([threadId, number]) => unlinkThreadPullRequest(db, threadId, number))],
    [ops.forgetBranch.name, databaseWriteHandler(ops.forgetBranch, ([threadId]) => forgetThreadPullRequests(db, threadId))],
  ]);
}

/** Single owner of linked PR mutations, their committed pushes and watch sets. */
export class PullRequestLinkFunnel {
  private readonly listeners = new Set<(threadId: string) => void>();

  constructor(
    private readonly writer: ApplicationDatabaseWriter,
    private readonly publish: (threadId: string, prs: ThreadPullRequest[]) => void,
    private readonly setWatchSet: (threadId: string, numbers: number[]) => void,
  ) {}

  /** Observe committed link changes after their push and watch-set update. */
  onChanged(listener: (threadId: string) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Retain existing numbers and merged states while applying a new observation. */
  async followBranch(threadId: string, observations: readonly ThreadPullRequest[]): Promise<void> {
    const changed = await this.writer.execute(threadPullRequestWriteOperations.followBranch, [threadId, [...observations]]);
    if (changed) this.publishCommitted(threadId, changed);
  }

  /** Link one explicit PR and publish only after its write commits. */
  async link(threadId: string, pr: ThreadPullRequest, source: ThreadPullRequestSource) {
    const result = await this.writer.execute(threadPullRequestWriteOperations.link, [threadId, pr, source]);
    if (result.outcome === "linked") this.publishCommitted(threadId, result.links);
    return result;
  }

  /**
   * Refresh a captured generation, or repair legacy identity before a poll when the snapshot is null.
   * Resolves to false when the link no longer carries `version`, so a caller holding data read for that
   * generation drops it instead of publishing it for a link that was unlinked or relinked meanwhile.
   */
  async refresh(threadId: string, pr: ThreadPullRequest | null, version: string | null): Promise<boolean> {
    const changed = await this.writer.execute(threadPullRequestWriteOperations.refresh, [threadId, pr, version]);
    if (changed) this.publishCommitted(threadId, changed);
    return pr === null || version === null || changed !== null;
  }

  /** Remove a link and its watches in one committed write. */
  async unlink(threadId: string, number: number): Promise<void> {
    this.publishCommitted(threadId, await this.writer.execute(threadPullRequestWriteOperations.unlink, [threadId, number]));
  }

  /** Clear links when the checkout moves to a different branch. */
  async forgetBranch(threadId: string): Promise<void> {
    const changed = await this.writer.execute(threadPullRequestWriteOperations.forgetBranch, [threadId]);
    if (changed) this.publishCommitted(threadId, changed);
  }

  /** Publish a link set returned by a committed compound write. */
  publishCommitted(threadId: string, prs: ThreadPullRequest[]): void {
    this.publish(threadId, prs);
    this.setWatchSet(threadId, prs.filter((pr) => pr.state === "open" || pr.state === "draft" || (pr.state === "unresolved" && pr.repository && pr.linkVersion)).map((pr) => pr.number));
    for (const listener of this.listeners) listener(threadId);
  }
}
