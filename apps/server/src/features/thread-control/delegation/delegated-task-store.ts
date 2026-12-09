import * as NodeCrypto from "node:crypto";
import type { Database } from "bun:sqlite";
import { and, asc, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { z } from "zod";
import { PermissionModeSchema } from "@mcode/contracts/models/enums";
import { ProviderIdSchema, ReasoningLevelSchema } from "@mcode/contracts/models/settings";
import { CanonicalAgentEventEnvelopeSchema } from "@mcode/contracts/compat/agent-model";
import { AgentEventSchema } from "@mcode/contracts/events/agent-event";
import { isDelegateTaskToolName } from "@mcode/contracts/models/subagent-roster";
import { canonicalAgentEvents, canonicalAgentItems, canonicalAgentTurns, delegatedTasks, threadStartups, threadControlApprovals } from "../../../runtime/persistence/sqlite/schema.js";
import { noticeCovered, STARTUP_FAILURE_NOTICE_PREFIX } from "./task-notice.js";

/** A claim records the delivered key observed before one wake reserved it. */
export const NoticeClaimSchema = z.object({ wakeId: z.string().uuid(), key: z.string(), basis: z.string().nullable() });
/** A task notice key and the delivered key it must still match before reservation. */
export const NoticeCandidateSchema = z.object({ taskId: z.string(), key: z.string(), basis: z.string().nullable() });

/** Immutable launch snapshot, captured before any approval or startup side effect. */
export const DelegatedTaskPlanSchema = z.object({
  workspaceId: z.string(), title: z.string(), prompt: z.string(),
  providerId: ProviderIdSchema, modelId: z.string(), reasoningLevel: ReasoningLevelSchema.optional(),
  permissionMode: PermissionModeSchema,
  coordinatorPermissionMode: PermissionModeSchema,
  checkout: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("direct"), branch: z.string() }),
    z.object({ kind: z.literal("attached"), path: z.string(), baseBranch: z.string() }),
    z.object({ kind: z.literal("new_worktree"), commit: z.string(), baseBranch: z.string() }),
  ]),
  messageId: z.string().uuid(), creatorTurnId: z.string(), creatorToolCallId: z.string(),
  creatorProviderId: ProviderIdSchema, userId: z.string(),
  replay: z.object({
    childThreadId: z.string().nullable(),
    state: z.enum(["pending", "running", "completed", "cancelled", "interrupted", "errored"]),
    endedAt: z.string().nullable(), sourceToolCallId: z.string().nullable(), sourceMessageId: z.string().nullable(),
  }).optional(),
});
/** Pinned delegated-task launch plan. */
export type DelegatedTaskPlan = z.infer<typeof DelegatedTaskPlanSchema>;
/** Durable task identity and its immutable launch plan. */
export const DelegatedTaskSchema = z.object({
  taskId: z.string().uuid(), coordinatorThreadId: z.string(), clientRequestId: z.string(),
  inputFingerprint: z.string(), plan: DelegatedTaskPlanSchema, createdAt: z.number(),
  noticeDelivered: z.string().nullable(), noticeClaim: NoticeClaimSchema.nullable(),
});
/** Delegation receipt, independent of mutable startup and turn state. */
export type DelegatedTask = z.infer<typeof DelegatedTaskSchema>;
/** Input claimed atomically before a delegated task may launch. */
export type ClaimTaskInput = Omit<DelegatedTask, "taskId" | "createdAt" | "noticeDelivered" | "noticeClaim">;
/** Claim outcome preserves the first plan and rejects conflicting wire input. */
export type ClaimResult = { kind: "claimed" | "existing"; task: DelegatedTask } | { kind: "conflict" };

/** Synchronous receipt operations owned by the application database writer. */
export class DelegatedTaskStore {
  private readonly orm;

  constructor(db: Database) { this.orm = drizzle(db); }

  /** Claim one retry key without overwriting a previously pinned launch plan. */
  claim(input: ClaimTaskInput): ClaimResult {
    const taskId = NodeCrypto.randomUUID();
    this.orm.insert(delegatedTasks).values({
      taskId, coordinatorThreadId: input.coordinatorThreadId, clientRequestId: input.clientRequestId,
      inputFingerprint: input.inputFingerprint, planJson: JSON.stringify(input.plan), createdAt: Date.now(),
    }).onConflictDoNothing({ target: [delegatedTasks.coordinatorThreadId, delegatedTasks.clientRequestId] }).run();
    const task = this.findByRequest(input.coordinatorThreadId, input.clientRequestId);
    if (!task) throw new Error("Delegated task claim did not produce a receipt");
    if (task.inputFingerprint !== input.inputFingerprint) return { kind: "conflict" };
    return { kind: task.taskId === taskId ? "claimed" : "existing", task };
  }

  /** Non-enumerating lookup for one authenticated Coordinator. */
  find(taskId: string, coordinatorThreadId: string): DelegatedTask | null {
    const row = this.orm.select().from(delegatedTasks).where(and(
      eq(delegatedTasks.taskId, taskId), eq(delegatedTasks.coordinatorThreadId, coordinatorThreadId),
      sql`json_type(${delegatedTasks.planJson}, '$.replay') IS NULL`,
    )).get();
    return row ? this.parse(row) : null;
  }

  /** Find a retry receipt before resolving mutable execution settings or HEAD. */
  findByRequest(coordinatorThreadId: string, clientRequestId: string): DelegatedTask | null {
    const row = this.orm.select().from(delegatedTasks).where(and(
      eq(delegatedTasks.coordinatorThreadId, coordinatorThreadId), eq(delegatedTasks.clientRequestId, clientRequestId),
      sql`json_type(${delegatedTasks.planJson}, '$.replay') IS NULL`,
    )).get();
    return row ? this.parse(row) : null;
  }

  /** Trusted approval recovery reads the task by its durable approval identity. */
  get(taskId: string): DelegatedTask | null {
    const row = this.orm.select().from(delegatedTasks).where(and(eq(delegatedTasks.taskId, taskId),
      sql`json_type(${delegatedTasks.planJson}, '$.replay') IS NULL`)).get();
    return row ? this.parse(row) : null;
  }

  /** Enumerate receipts owned by one coordinator, regardless of child visibility. */
  listByCoordinator(coordinatorThreadId: string): DelegatedTask[] {
    return this.orm.select().from(delegatedTasks)
      .where(eq(delegatedTasks.coordinatorThreadId, coordinatorThreadId)).all().map((row) => this.parse(row));
  }

  /**
   * Read task receipts without durable terminal evidence, plus those whose interrupted turn or attempt is in
   * `resumingTurnIds`: a planned restart resumes them, so their terminal-looking turn is not their outcome.
   */
  listUnfinishedCandidates(coordinatorThreadId?: string, resumingTurnIds: ReadonlySet<string> = new Set()): DelegatedTask[] {
    const resuming = [...resumingTurnIds];
    const resumingClause = resuming.length === 0 ? sql`0` : sql`(${inArray(delegatedTasks.taskId, resuming)}
      OR EXISTS (SELECT 1 FROM ${canonicalAgentTurns} attempt WHERE attempt.attempt_of = ${delegatedTasks.taskId}
        AND ${inArray(sql`attempt.id`, resuming)}))`;
    return this.orm.select(getTableColumns(delegatedTasks)).from(delegatedTasks)
      .leftJoin(canonicalAgentTurns, eq(canonicalAgentTurns.id, delegatedTasks.taskId))
      .leftJoin(threadStartups, eq(threadStartups.startupId, delegatedTasks.taskId))
      .leftJoin(threadControlApprovals, eq(threadControlApprovals.id, delegatedTasks.taskId))
      .where(and(
        sql`json_type(${delegatedTasks.planJson}, '$.replay') IS NULL`,
        coordinatorThreadId === undefined ? undefined : eq(delegatedTasks.coordinatorThreadId, coordinatorThreadId),
        sql`(EXISTS (SELECT 1 FROM ${canonicalAgentTurns} attempt WHERE attempt.attempt_of = ${delegatedTasks.taskId}
          AND attempt.status NOT IN ('Completed', 'Errored', 'Cancelled', 'Interrupted')) OR CASE
          WHEN ${canonicalAgentTurns.id} IS NOT NULL
            THEN ${canonicalAgentTurns.status} NOT IN ('Completed', 'Errored', 'Cancelled', 'Interrupted')
          WHEN ${threadStartups.startupId} IS NOT NULL
            THEN ${threadStartups.state} NOT IN ('failed', 'interrupted', 'cancelled')
              OR (${threadStartups.state} = 'interrupted' AND ${threadStartups.phase} = 'setup'
                AND ${delegatedTasks.noticeDelivered} IS NOT (${STARTUP_FAILURE_NOTICE_PREFIX} || ${delegatedTasks.taskId}))
          ELSE ${threadControlApprovals.status} IS NULL
            OR ${threadControlApprovals.status} NOT IN ('rejected', 'expired', 'cancelled')
        END OR ${resumingClause})`,
      )).all().map((row) => this.parse(row));
  }

  /** Enumerate durable tasks for boot recovery, without acknowledging any results. */
  listAll(): DelegatedTask[] {
    return this.orm.select().from(delegatedTasks)
      .where(sql`json_type(${delegatedTasks.planJson}, '$.replay') IS NULL`).all().map((row) => this.parse(row));
  }

  /** Reserve only snapshots whose delivered basis and empty claim still match. */
  claimNotices(wakeId: string, candidates: z.infer<typeof NoticeCandidateSchema>[]): string[] {
    return candidates.flatMap(({ taskId, key, basis }) => {
      const claimed = this.orm.update(delegatedTasks).set({ noticeClaim: JSON.stringify({ wakeId, key, basis }) })
        .where(and(eq(delegatedTasks.taskId, taskId), sql`${delegatedTasks.noticeClaim} IS NULL`,
          sql`json_type(${delegatedTasks.planJson}, '$.replay') IS NULL`,
          sql`${delegatedTasks.noticeDelivered} IS ${basis}`)).returning({ taskId: delegatedTasks.taskId }).all();
      return claimed.map((row) => row.taskId);
    });
  }

  /** Settle without overwriting an acknowledgement that advanced the delivered basis. */
  settleNotices(wakeId: string): void {
    this.orm.update(delegatedTasks).set({
      noticeDelivered: sql`CASE WHEN ${delegatedTasks.noticeDelivered} IS json_extract(${delegatedTasks.noticeClaim}, '$.basis')
        THEN json_extract(${delegatedTasks.noticeClaim}, '$.key') ELSE ${delegatedTasks.noticeDelivered} END`,
      noticeClaim: null,
    }).where(sql`json_extract(${delegatedTasks.noticeClaim}, '$.wakeId') = ${wakeId}`).run();
  }

  /** Release a failed delivery for a future trigger. */
  returnNotices(wakeId: string): void {
    this.orm.update(delegatedTasks).set({ noticeClaim: null })
      .where(sql`json_extract(${delegatedTasks.noticeClaim}, '$.wakeId') = ${wakeId}`).run();
  }

  /** Record a read without shrinking coverage when some questions were answered. */
  acknowledge(taskId: string, key: string): void {
    const task = this.get(taskId);
    if (!task || noticeCovered(task.noticeDelivered, key)) return;
    this.orm.update(delegatedTasks).set({ noticeDelivered: key }).where(eq(delegatedTasks.taskId, taskId)).run();
  }

  /** Resolve the original narrative identity from the creator turn's full tool input. */
  sourceCalls(coordinatorThreadId: string, creatorTurnId: string) {
    const rows = this.orm.select({ envelopeJson: canonicalAgentEvents.envelopeJson }).from(canonicalAgentEvents)
      .where(and(eq(canonicalAgentEvents.threadId, coordinatorThreadId), eq(canonicalAgentEvents.turnId, creatorTurnId),
        sql`json_extract(${canonicalAgentEvents.envelopeJson}, '$.payload.type') = 'publication.recorded'`))
      .orderBy(asc(canonicalAgentEvents.durableRevision), asc(canonicalAgentEvents.acceptedSequence)).all();
    return rows.flatMap((row) => {
      const payload = CanonicalAgentEventEnvelopeSchema.parse(JSON.parse(row.envelopeJson)).payload;
      if (payload.type !== "publication.recorded" || payload.event.type !== "toolUse") return [];
      const event = AgentEventSchema().parse(payload.event);
      if (event.type !== "toolUse" || !isDelegateTaskToolName(event.toolName) || typeof event.toolInput.clientRequestId !== "string") return [];
      const item = this.orm.select({ messageId: sql<string | null>`COALESCE(
        json_extract(${canonicalAgentItems.payloadJson}, '$.record.message_id'),
        json_extract(${canonicalAgentItems.payloadJson}, '$.narrative.record.message_id'))` })
        .from(canonicalAgentItems).where(and(eq(canonicalAgentItems.id, `toolCall:${event.toolCallId}`),
          eq(canonicalAgentItems.threadId, coordinatorThreadId), eq(canonicalAgentItems.turnId, creatorTurnId))).get();
      return [{ id: event.toolCallId, clientRequestId: event.toolInput.clientRequestId, messageId: item?.messageId ?? null }];
    });
  }

  private parse(row: typeof delegatedTasks.$inferSelect): DelegatedTask {
    return DelegatedTaskSchema.parse({ ...row, plan: JSON.parse(row.planJson),
      noticeClaim: row.noticeClaim ? JSON.parse(row.noticeClaim) : null });
  }
}
