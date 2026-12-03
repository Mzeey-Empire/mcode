import type { Database } from "bun:sqlite";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { z } from "zod";
import { PullRequestWakeEntrySchema, type PullRequestWake } from "@mcode/contracts/models/message";
import { databaseWriteOperation, databaseWriteHandler } from "../../../runtime/persistence/sqlite/database-write-operation.js";
import { pullRequestWatches, threads } from "../../../runtime/persistence/sqlite/schema.js";
import { readLinks } from "../links/pull-request-link-funnel.js";
import { pendingWatchNoticesSchema, watchBaselineSchema } from "./pull-request-watch-state.js";

const claimSchema = z.object({ wakeId: z.string(), generation: z.string(), entries: pendingWatchNoticesSchema });
const claimInput = z.object({ threadId: z.string(), wakeId: z.string() });
/** PR claims share the coordinator wake identity and its evidence-based recovery. */
export const pullRequestWakeOperations = {
  claim: databaseWriteOperation("pullRequestWake.claim", claimInput, z.object({ entries: pendingWatchNoticesSchema, hasMore: z.boolean() })),
  finish: databaseWriteOperation("pullRequestWake.finish", z.object({ wakeId: z.string(), delivered: z.boolean() }), z.array(z.string())),
};

/** Read restart receipts, including claims whose thread was closed during delivery. */
export function pullRequestWakeReceipts(db: Database) {
  return drizzle(db).select().from(pullRequestWatches).all().flatMap((row) => {
    const claim = row.noticeClaim ? claimSchema.parse(JSON.parse(row.noticeClaim)) : null;
    return row.pendingNotices !== "[]" || claim ? [{ threadId: row.threadId, wakeId: claim?.wakeId }] : [];
  });
}

function admittedEntries(db: Database, row: typeof pullRequestWatches.$inferSelect) {
  const orm = drizzle(db);
  const thread = orm.select().from(threads).where(eq(threads.id, row.threadId)).get();
  const link = readLinks(db, row.threadId).find((entry) => entry.number === row.number);
  const baseline = row.baseline ? watchBaselineSchema.parse(JSON.parse(row.baseline)) : null;
  if (!thread || thread.deletedAt || thread.userCompletedAt || !link || link.state === "merged" || link.linkVersion !== baseline?.generation) return [];
  const current = orm.select().from(pullRequestWatches).where(and(eq(pullRequestWatches.threadId, row.threadId), eq(pullRequestWatches.number, row.number)))
    .orderBy(pullRequestWatches.startedAt, sql`rowid`).all().at(-1);
  return pendingWatchNoticesSchema.parse(JSON.parse(row.pendingNotices)).filter((entry) =>
    !["unwatched", "unlinked", "thread-closed", "merged"].includes(row.endedReason ?? "") &&
    (current?.instance === row.instance || (row.endedReason !== null && entry.endReason !== null)));
}

function claim(db: Database, input: z.infer<typeof claimInput>) {
  const orm = drizzle(db);
  const entries: z.infer<typeof pendingWatchNoticesSchema> = [];
  let hasMore = false;
  for (const row of orm.select().from(pullRequestWatches).where(eq(pullRequestWatches.threadId, input.threadId)).all()) {
    if (row.noticeClaim) continue;
    const pending = admittedEntries(db, row);
    const selected = pending.slice(0, 32 - entries.length);
    hasMore ||= pending.length > selected.length;
    entries.push(...selected);
    const generation = row.baseline ? watchBaselineSchema.parse(JSON.parse(row.baseline)).generation : "";
    orm.update(pullRequestWatches).set({ pendingNotices: JSON.stringify(pending), noticeClaim: selected.length
      ? JSON.stringify({ wakeId: input.wakeId, generation, entries: selected }) : null }).where(eq(pullRequestWatches.instance, row.instance)).run();
  }
  return { entries, hasMore };
}

/** Run inside canonical parent start, before its message insert, never in the asynchronous admission guard. */
export function assertPullRequestWakeAdmission(db: Database, threadId: string, wakeId: string, entries: PullRequestWake): void {
  const claimed = drizzle(db).select().from(pullRequestWatches).where(eq(pullRequestWatches.threadId, threadId)).all().flatMap((row) => {
    if (!row.noticeClaim) return [];
    const receipt = claimSchema.parse(JSON.parse(row.noticeClaim));
    if (receipt.wakeId !== wakeId) return [];
    if (!row.baseline || watchBaselineSchema.parse(JSON.parse(row.baseline)).generation !== receipt.generation) return [];
    const valid = admittedEntries(db, row);
    return receipt.entries.filter((entry) => valid.some((candidate) => JSON.stringify(candidate) === JSON.stringify(entry)))
      .map(({ author: _author, url: _url, ...entry }) => PullRequestWakeEntrySchema().parse(entry));
  });
  if (JSON.stringify(claimed) !== JSON.stringify(entries)) throw new Error("PR wake claim is no longer admissible");
}

function finish(db: Database, wakeId: string, delivered: boolean) {
  const orm = drizzle(db);
  const changed = new Set<string>();
  for (const row of orm.select().from(pullRequestWatches).all()) {
    if (!row.noticeClaim) continue;
    const receipt = claimSchema.parse(JSON.parse(row.noticeClaim));
    if (receipt.wakeId !== wakeId) continue;
    const pending = pendingWatchNoticesSchema.parse(JSON.parse(row.pendingNotices));
    orm.update(pullRequestWatches).set({ noticeClaim: null, pendingNotices: JSON.stringify(delivered ? pending.slice(receipt.entries.length) : pending) })
      .where(eq(pullRequestWatches.instance, row.instance)).run();
    changed.add(row.threadId);
  }
  return [...changed];
}

/** Register atomic claim and per-source settlement on the existing writer. */
export function buildPullRequestWakeWriteHandlers(db: Database): ReadonlyMap<string, (input: unknown) => unknown> {
  const ops = pullRequestWakeOperations;
  return new Map([
    [ops.claim.name, databaseWriteHandler(ops.claim, (input) => db.transaction(() => claim(db, input)).immediate())],
    [ops.finish.name, databaseWriteHandler(ops.finish, (input) => db.transaction(() => finish(db, input.wakeId, input.delivered)).immediate())],
  ]);
}
