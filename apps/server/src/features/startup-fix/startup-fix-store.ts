import type { Database } from "bun:sqlite";
import { and, desc, eq, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { z } from "zod";
import { StartupFixSchema, type StartupFix } from "@mcode/contracts/startup-fix";
import type { ApplicationDatabaseWriter } from "../../runtime/persistence/sqlite/application-database-writer.js";
import { databaseWriteHandler, databaseWriteOperation } from "../../runtime/persistence/sqlite/database-write-operation.js";
import { startupActionFixes, threads } from "../../runtime/persistence/sqlite/schema.js";

const claimResult = z.object({ created: z.boolean(), fix: StartupFixSchema().nullable() });
const settlement = z.object({ changed: z.boolean(), fix: StartupFixSchema() });
const settleInput = z.object({
  fixId: z.string(), state: z.enum(["completed", "failed", "stopped"]),
  cause: z.enum(["user", "continued", "thread-deleted"]).nullable(), endedAt: z.string().datetime(),
});

/** Atomic mutations executed by the application database owner. */
export const startupFixWriteOperations = {
  insert: databaseWriteOperation("startupFix.insert", z.object({ fix: StartupFixSchema(), clientRequestId: z.string().uuid() }), claimResult),
  bind: databaseWriteOperation("startupFix.bind", z.object({ fixId: z.string(), threadId: z.string() }), StartupFixSchema()),
  settle: databaseWriteOperation("startupFix.settle", settleInput, settlement),
  finishFollowUp: databaseWriteOperation("startupFix.finishFollowUp", z.object({ fixId: z.string() }), settlement),
};

function parseRow(row: typeof startupActionFixes.$inferSelect): StartupFix {
  const target = row.target === "setup"
    ? { kind: "setup", actionId: row.actionId, attemptId: row.setupAttemptId }
    : { kind: "action", actionId: row.actionId, runId: row.actionRunId };
  return StartupFixSchema().parse({
    fixId: row.id, parentThreadId: row.parentThreadId, fixThreadId: row.fixThreadId,
    target, state: row.state, stopCause: row.stopCause, followUp: row.followUp,
    createdAt: row.createdAt, endedAt: row.endedAt, revision: row.revision,
  });
}

/** Reads fix relationships and sends every mutation to the shared database writer. */
export class StartupFixStore {
  private readonly orm;
  private readonly listeners = new Set<(fix: StartupFix) => void>();

  /** Observe every committed relationship revision. */
  subscribe(listener: (fix: StartupFix) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private publish(fix: StartupFix): void {
    for (const listener of this.listeners) listener(fix);
  }

  constructor(db: Database, private readonly writer: ApplicationDatabaseWriter) {
    this.orm = drizzle(db);
  }

  /** Read one fix by its startup identity. */
  get(fixId: string): StartupFix | null {
    const row = this.orm.select().from(startupActionFixes).where(eq(startupActionFixes.id, fixId)).get();
    return row ? parseRow(row) : null;
  }

  /** Replay a previously accepted request, including terminal fixes. */
  findByRequest(parentThreadId: string, clientRequestId: string): StartupFix | null {
    const row = this.orm.select().from(startupActionFixes).where(and(
      eq(startupActionFixes.parentThreadId, parentThreadId), eq(startupActionFixes.clientRequestId, clientRequestId),
    )).get();
    return row ? parseRow(row) : null;
  }

  /** Find the single active repair across both target kinds. */
  findActive(parentThreadId: string): StartupFix | null {
    const row = this.orm.select().from(startupActionFixes).where(and(
      eq(startupActionFixes.parentThreadId, parentThreadId), eq(startupActionFixes.state, "running"),
    )).get();
    return row ? parseRow(row) : null;
  }

  /** Read provenance for an ordinary fix thread. */
  findByFixThread(threadId: string): StartupFix | null {
    const row = this.orm.select().from(startupActionFixes).where(eq(startupActionFixes.fixThreadId, threadId)).get();
    return row ? parseRow(row) : null;
  }

  /** Return recent fixes newest first for the parent's trail. */
  listAsParent(threadId: string): StartupFix[] {
    return this.orm.select().from(startupActionFixes).where(eq(startupActionFixes.parentThreadId, threadId))
      .orderBy(desc(startupActionFixes.createdAt), desc(startupActionFixes.id)).limit(16).all().map(parseRow);
  }

  /** Read unsettled outcomes and durable follow-up claims for recovery. */
  listOpen(): StartupFix[] {
    return this.orm.select().from(startupActionFixes).where(or(
      eq(startupActionFixes.state, "running"), eq(startupActionFixes.followUp, "pending"),
    )).all().map(parseRow);
  }

  /** Read the durable Turn ending only when it belongs to this repair. */
  settledTurnOutcome(threadId: string, createdAt: string): string | null {
    const row = this.orm.select({ outcome: threads.lastTurnOutcome, endedAt: threads.lastTurnEndedAt })
      .from(threads).where(eq(threads.id, threadId)).get();
    return row?.endedAt && Date.parse(row.endedAt) >= Date.parse(createdAt) ? row.outcome : null;
  }

  /** Finish a durable claim only after its successor was accepted or superseded. */
  async finishFollowUp(fixId: string) {
    const result = await this.writer.execute(startupFixWriteOperations.finishFollowUp, { fixId });
    if (result.changed) this.publish(result.fix);
    return result;
  }

  /** Claim a parent or replay the winning request without exposing constraint errors. */
  async insert(fix: StartupFix, clientRequestId: string) {
    const result = await this.writer.execute(startupFixWriteOperations.insert, { fix, clientRequestId });
    if (result.created && result.fix) this.publish(result.fix);
    return result;
  }

  /** Bind the created thread even if Stop won while creation was in flight. */
  async bindFixThread(fixId: string, threadId: string): Promise<StartupFix> {
    const fix = await this.writer.execute(startupFixWriteOperations.bind, { fixId, threadId });
    this.publish(fix);
    return fix;
  }

  /** First terminal outcome wins; a completed fix records only a pending follow-up. */
  async settle(fixId: string, state: "completed" | "failed" | "stopped", cause: StartupFix["stopCause"] = null) {
    const result = await this.writer.execute(startupFixWriteOperations.settle, { fixId, state, cause, endedAt: new Date().toISOString() });
    if (result.changed) this.publish(result.fix);
    return result;
  }
}

/** Register the sole table writer on the application database connection. */
export function startupFixWriteHandlers(db: Database): ReadonlyMap<string, (input: unknown) => unknown> {
  const orm = drizzle(db);
  const ops = startupFixWriteOperations;
  const requireFix = (id: string) => {
    const row = orm.select().from(startupActionFixes).where(eq(startupActionFixes.id, id)).get();
    if (!row) throw new Error("Startup fix not found");
    return parseRow(row);
  };
  return new Map([
    [ops.insert.name, databaseWriteHandler(ops.insert, ({ fix, clientRequestId }) => db.transaction(() => {
      const target = fix.target;
      const inserted = orm.insert(startupActionFixes).values({
        id: fix.fixId, parentThreadId: fix.parentThreadId, clientRequestId,
        target: target.kind, actionId: target.actionId,
        setupAttemptId: target.kind === "setup" ? target.attemptId : null,
        actionRunId: target.kind === "action" ? target.runId : null,
        state: "running", revision: 0, createdAt: fix.createdAt,
      }).onConflictDoNothing().returning().get();
      if (inserted) return { created: true, fix: parseRow(inserted) };
      const replay = orm.select().from(startupActionFixes).where(and(
        eq(startupActionFixes.parentThreadId, fix.parentThreadId), eq(startupActionFixes.clientRequestId, clientRequestId),
      )).get();
      return { created: false, fix: replay ? parseRow(replay) : null };
    }).immediate())],
    [ops.bind.name, databaseWriteHandler(ops.bind, ({ fixId, threadId }) => {
      orm.update(startupActionFixes).set({ fixThreadId: threadId, revision: sql`${startupActionFixes.revision} + 1` })
        .where(eq(startupActionFixes.id, fixId)).run();
      return requireFix(fixId);
    })],
    [ops.settle.name, databaseWriteHandler(ops.settle, ({ fixId, state, cause, endedAt }) => {
      const changed = orm.update(startupActionFixes).set({
        state, stopCause: state === "stopped" ? cause : null, followUp: state === "completed" ? "pending" : null,
        endedAt, revision: sql`${startupActionFixes.revision} + 1`,
      }).where(and(eq(startupActionFixes.id, fixId), eq(startupActionFixes.state, "running"))).returning().get();
      return { changed: changed !== undefined, fix: changed ? parseRow(changed) : requireFix(fixId) };
    })],
    [ops.finishFollowUp.name, databaseWriteHandler(ops.finishFollowUp, ({ fixId }) => {
      const changed = orm.update(startupActionFixes).set({
        followUp: "done", revision: sql`${startupActionFixes.revision} + 1`,
      }).where(and(eq(startupActionFixes.id, fixId), eq(startupActionFixes.followUp, "pending"))).returning().get();
      return { changed: changed !== undefined, fix: changed ? parseRow(changed) : requireFix(fixId) };
    })],
  ]);
}
