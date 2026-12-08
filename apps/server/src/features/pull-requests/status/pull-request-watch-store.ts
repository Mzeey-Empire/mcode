import type { Database } from "bun:sqlite";
import { and, eq, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { z } from "zod";
import { ThreadPullRequestSchema } from "@mcode/contracts/models/thread-pull-request";
import { databaseWriteOperation, databaseWriteHandler } from "../../../runtime/persistence/sqlite/database-write-operation.js";
import { pullRequestWatches, threads } from "../../../runtime/persistence/sqlite/schema.js";
import { observeLinkAs, readLinks, refreshThreadPullRequest } from "../links/pull-request-link-funnel.js";
import { advanceWatch, initialWatchBaseline, pendingWatchNoticesSchema, watchBaselineSchema, watchObservationSchema } from "./pull-request-watch-state.js";

const identity = z.object({ threadId: z.string(), number: z.number().int().positive(), generation: z.string() });
const result = z.array(ThreadPullRequestSchema()).nullable();
/** Atomic watch mutations registered on the existing application writer. */
export const watchWriteOperations = {
  start: databaseWriteOperation("pullRequestWatch.start", identity.extend({ instance: z.string(), until: z.enum(["checks", "merged"]),
    observation: watchObservationSchema, now: z.number() }), result),
  poll: databaseWriteOperation("pullRequestWatch.poll", identity.extend({ instance: z.string(), previous: z.string(),
    observation: watchObservationSchema.nullable(), now: z.number() }), result),
  cancel: databaseWriteOperation("pullRequestWatch.cancel", identity, result),
};

function currentLink(db: Database, input: z.infer<typeof identity>) {
  const thread = drizzle(db).select({ completed: threads.userCompletedAt, deleted: threads.deletedAt }).from(threads).where(eq(threads.id, input.threadId)).get();
  if (!thread || thread.completed !== null || thread.deleted !== null) return null;
  return readLinks(db, input.threadId).find((link) => link.number === input.number && link.linkVersion === input.generation) ?? null;
}

/** Read the active watch before starting an asynchronous poll. */
export function activeWatch(db: Database, threadId: string, number: number) {
  return drizzle(db).select().from(pullRequestWatches).where(and(eq(pullRequestWatches.threadId, threadId),
    eq(pullRequestWatches.number, number), isNull(pullRequestWatches.endedReason))).get();
}

function start(db: Database, input: z.infer<typeof watchWriteOperations.start.input>) {
  const link = currentLink(db, input);
  if (!link || !link.repository || activeWatch(db, input.threadId, input.number)) return null;
  if (link.state === "merged" || link.state === "closed") return null;
  if (input.observation.state === "closed" || input.observation.state === "merged" ||
    (input.until === "checks" && ["passed", "failed"].includes(input.observation.checks))) return null;
  drizzle(db).insert(pullRequestWatches).values({ instance: input.instance, threadId: input.threadId, number: input.number,
    repository: link.repository, until: input.until, startedAt: new Date(input.now).toISOString(),
    baseline: JSON.stringify(initialWatchBaseline(input.generation, input.observation, input.now)) }).run();
  return readLinks(db, input.threadId);
}

function poll(db: Database, input: z.infer<typeof watchWriteOperations.poll.input>) {
  const link = currentLink(db, input);
  const watch = activeWatch(db, input.threadId, input.number);
  if (!link || !watch || watch.instance !== input.instance || watch.baseline !== input.previous) return null;
  const baseline = watchBaselineSchema.parse(JSON.parse(input.previous));
  if (baseline.generation !== input.generation) return null;
  const next = advanceWatch(watch, baseline, input.observation, input.now);
  // Both writes must commit together: a failed notice append must roll back the baseline as well.
  drizzle(db).update(pullRequestWatches).set({ baseline: JSON.stringify(next.baseline) })
    .where(eq(pullRequestWatches.instance, watch.instance)).run();
  const pending = pendingWatchNoticesSchema.parse(JSON.parse(watch.pendingNotices));
  drizzle(db).update(pullRequestWatches).set({ pendingNotices: JSON.stringify([...pending, ...next.notices]), endedReason: next.endedReason })
    .where(eq(pullRequestWatches.instance, watch.instance)).run();
  if (input.observation?.state === "merged" || input.observation?.state === "closed") {
    refreshThreadPullRequest(db, input.threadId, observeLinkAs(link, input.observation.state), input.generation);
  }
  return readLinks(db, input.threadId);
}

function cancel(db: Database, input: z.infer<typeof identity>) {
  if (!currentLink(db, input)) return null;
  const orm = drizzle(db);
  const target = and(eq(pullRequestWatches.threadId, input.threadId), eq(pullRequestWatches.number, input.number));
  orm.update(pullRequestWatches).set({ pendingNotices: "[]", noticeClaim: null }).where(target).run();
  orm.update(pullRequestWatches).set({ endedReason: "unwatched" }).where(and(target, isNull(pullRequestWatches.endedReason))).run();
  return readLinks(db, input.threadId);
}

/** All fences, baseline changes and notice changes run on one writer transaction. */
export function buildPullRequestWatchWriteHandlers(db: Database): ReadonlyMap<string, (input: unknown) => unknown> {
  const ops = watchWriteOperations;
  return new Map([
    [ops.start.name, databaseWriteHandler(ops.start, (input) => db.transaction(() => start(db, input)).immediate())],
    [ops.poll.name, databaseWriteHandler(ops.poll, (input) => db.transaction(() => poll(db, input)).immediate())],
    [ops.cancel.name, databaseWriteHandler(ops.cancel, (input) => db.transaction(() => cancel(db, input)).immediate())],
  ]);
}
