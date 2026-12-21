import type { Database } from "bun:sqlite";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { runChanges } from "../../../runtime/persistence/sqlite/drizzle-changes.js";
import {
  canonicalAgentIngestCheckpoints,
  parentAssistantTextCheckpointChunks,
  parentAssistantTextCheckpoints,
} from "../../../runtime/persistence/sqlite/schema.js";
import { ACTIVE_TURN_WRITE_BATCH_LIMITS } from "../../../runtime/persistence/sqlite/bounded-write-batches.js";
import { PARENT_ASSISTANT_TEXT_RETAINED_LIMITS } from "./active-turn-recovery-retention-policy.js";
import {
  resolveRecoveryJournalDirectory,
  type ParentAssistantTextCheckpointInput,
  type ParentAssistantTextRecoveryJournalChunk,
  type ParentAssistantTextRecoveryJournalOptions,
} from "./parent-assistant-text-recovery-journal-record.js";
import { ParentAssistantTextWorkerRecoveryJournal } from "./parent-assistant-text-worker-recovery-journal.js";

export { PARENT_ASSISTANT_TEXT_RETAINED_LIMITS } from "./active-turn-recovery-retention-policy.js";
export type {
  ParentAssistantTextCheckpointInput,
  ParentAssistantTextRecoveryJournalChunk,
  ParentAssistantTextRecoveryJournalOptions,
} from "./parent-assistant-text-recovery-journal-record.js";

/** Measured production policy for durable assistant-text publication. */
export const PARENT_ASSISTANT_TEXT_QUEUE_POLICY = {
  maxChunkBytes: 16 * 1024,
  maxQueuedEvents: ACTIVE_TURN_WRITE_BATCH_LIMITS.maxRows - 1,
  maxAgeMs: 250,
} as const;

/** Retention limits for one unfinished assistant response. */
export interface ParentAssistantTextCheckpointLimits {
  maxBytes: number;
  maxChunks: number;
}

/** Result of committing one concatenated assistant-text chunk. */
export interface ParentAssistantTextCheckpointResult {
  outcome: "committed" | "duplicate" | "overflow";
  durableThrough: number;
  committedItems: number;
  committedBytes: number;
}

/** One durable assistant-text chunk restored in accepted order. */
export interface RestoredParentAssistantTextChunk {
  firstSequence: number;
  lastSequence: number;
  text: string;
  byteLength: number;
}

interface PreparedParentAssistantTextCheckpointChunk {
  executionId: string;
  threadId: string;
  turnId: string;
  firstSequence: number;
  lastSequence: number;
  text: string;
  byteLength: number;
  itemCount: number;
}

interface DurableParentAssistantTextCheckpoint {
  threadId: string;
  turnId: string;
  lastSequence: number;
  retainedBytes: number;
  retainedChunks: number;
}

/**
 * Persists bounded chunks for unfinished ordinary parent assistant responses. Its journal-coupled
 * methods (importRecoveryJournals, reset, resetForRetry, retire, discardRecoveryJournal) run in
 * the canonical writer worker; the serving process reads rows through it and does its journal
 * work through ParentAssistantTextCheckpointService.
 */
export class ParentAssistantTextCheckpointStore {
  private readonly orm: BunSQLiteDatabase;

  constructor(
    private readonly db: Database,
    private readonly limits: ParentAssistantTextCheckpointLimits = PARENT_ASSISTANT_TEXT_RETAINED_LIMITS,
    journalOptions: ParentAssistantTextRecoveryJournalOptions = {},
  ) {
    this.orm = drizzle(db);
    this.recoveryJournal = new ParentAssistantTextWorkerRecoveryJournal(
      resolveRecoveryJournalDirectory(this.db, journalOptions),
    );
  }

  /** Worker-owned fallback journal scoped to this SQLite database; serving code must not call it. */
  readonly recoveryJournal: ParentAssistantTextWorkerRecoveryJournal;

  /** Commit consecutive deltas as one durable chunk and advance its cursor atomically. */
  appendChunk(inputs: readonly ParentAssistantTextCheckpointInput[]): ParentAssistantTextCheckpointResult {
    return this.appendPreparedChunk(this.prepareChunk(inputs));
  }

  /** Import one complete recovery-journal record into SQLite. */
  appendRecoveredChunk(
    input: ParentAssistantTextRecoveryJournalChunk,
  ): ParentAssistantTextCheckpointResult {
    return this.appendPreparedChunk({
      executionId: input.executionId,
      threadId: input.threadId,
      turnId: input.turnId,
      firstSequence: input.firstSequence,
      lastSequence: input.lastSequence,
      text: input.text,
      byteLength: input.byteLength,
      itemCount: input.lastSequence - input.firstSequence + 1,
    });
  }

  /** Import every fsynced journal before startup recovery reads provisional text. */
  importRecoveryJournals(): string[] {
    return this.recoveryJournal.drainAll((input) => {
      this.appendRecoveredChunk(input);
    });
  }

  private appendPreparedChunk(
    prepared: PreparedParentAssistantTextCheckpointChunk,
  ): ParentAssistantTextCheckpointResult {
    return this.db.transaction(() => this.appendPreparedChunkInTransaction(prepared))();
  }

  private appendPreparedChunkInTransaction(
    prepared: PreparedParentAssistantTextCheckpointChunk,
  ): ParentAssistantTextCheckpointResult {
    const checkpoint = this.loadCheckpoint(prepared.executionId);
    this.verifyCheckpointRouting(checkpoint, prepared);
    const durableThrough = checkpoint?.lastSequence ?? 0;
    if (checkpoint?.retainedChunks === -1) {
      return { outcome: "overflow", durableThrough, committedItems: 0, committedBytes: 0 };
    }
    const duplicate = this.duplicateCheckpointResult(prepared, durableThrough);
    if (duplicate) return duplicate;
    this.verifyNextSequence(prepared, durableThrough);
    const overflow = this.overflowCheckpointResult(prepared, checkpoint, durableThrough);
    if (overflow) return overflow;
    return this.insertPreparedChunk(prepared, checkpoint);
  }

  private loadCheckpoint(executionId: string): DurableParentAssistantTextCheckpoint | undefined {
    return this.orm.select({
      threadId: parentAssistantTextCheckpoints.threadId,
      turnId: parentAssistantTextCheckpoints.turnId,
      lastSequence: parentAssistantTextCheckpoints.lastSequence,
      retainedBytes: parentAssistantTextCheckpoints.retainedBytes,
      retainedChunks: parentAssistantTextCheckpoints.retainedChunks,
    }).from(parentAssistantTextCheckpoints)
      .where(eq(parentAssistantTextCheckpoints.executionId, executionId))
      .get();
  }

  private verifyCheckpointRouting(
    checkpoint: DurableParentAssistantTextCheckpoint | undefined,
    prepared: PreparedParentAssistantTextCheckpointChunk,
  ): void {
    if (checkpoint && (checkpoint.threadId !== prepared.threadId || checkpoint.turnId !== prepared.turnId)) {
      throw new Error("Assistant text checkpoint routing conflicts with its execution");
    }
  }

  private duplicateCheckpointResult(
    prepared: PreparedParentAssistantTextCheckpointChunk,
    durableThrough: number,
  ): ParentAssistantTextCheckpointResult | undefined {
    if (prepared.firstSequence > durableThrough) return undefined;
    if (prepared.lastSequence > durableThrough) {
      throw new Error("Assistant text checkpoint retry overlaps durable and new text");
    }
    const duplicate = this.orm.select({
      text: parentAssistantTextCheckpointChunks.text,
      byteLength: parentAssistantTextCheckpointChunks.byteLength,
    }).from(parentAssistantTextCheckpointChunks)
      .where(and(
        eq(parentAssistantTextCheckpointChunks.executionId, prepared.executionId),
        eq(parentAssistantTextCheckpointChunks.firstSequence, prepared.firstSequence),
        eq(parentAssistantTextCheckpointChunks.lastSequence, prepared.lastSequence),
      ))
      .get();
    if (!duplicate || duplicate.text !== prepared.text || duplicate.byteLength !== prepared.byteLength) {
      throw new Error("Assistant text checkpoint duplicate conflicts with durable text");
    }
    return { outcome: "duplicate", durableThrough, committedItems: 0, committedBytes: 0 };
  }

  private verifyNextSequence(prepared: PreparedParentAssistantTextCheckpointChunk, durableThrough: number): void {
    if (prepared.firstSequence !== durableThrough + 1) {
      throw new Error(`Assistant text checkpoint sequence gap: expected ${durableThrough + 1}, received ${prepared.firstSequence}`);
    }
  }

  private overflowCheckpointResult(
    prepared: PreparedParentAssistantTextCheckpointChunk,
    checkpoint: DurableParentAssistantTextCheckpoint | undefined,
    durableThrough: number,
  ): ParentAssistantTextCheckpointResult | undefined {
    const retainedBytes = (checkpoint?.retainedBytes ?? 0) + prepared.byteLength;
    const retainedChunks = (checkpoint?.retainedChunks ?? 0) + 1;
    // Oversized pieces seal recovery before any text insert; they must never reject the final save.
    if (retainedBytes <= this.limits.maxBytes && retainedChunks <= this.limits.maxChunks
      && prepared.byteLength <= ACTIVE_TURN_WRITE_BATCH_LIMITS.maxBytes) return undefined;
    // A negative chunk count marks a sealed prefix without changing the existing database format.
    this.orm.insert(parentAssistantTextCheckpoints).values({
      executionId: prepared.executionId, threadId: prepared.threadId, turnId: prepared.turnId,
      lastSequence: durableThrough, retainedBytes: checkpoint?.retainedBytes ?? 0,
      retainedChunks: -1, updatedAt: new Date().toISOString(),
    }).onConflictDoUpdate({ target: parentAssistantTextCheckpoints.executionId,
      set: { retainedChunks: -1, updatedAt: new Date().toISOString() } }).run();
    return { outcome: "overflow", durableThrough, committedItems: 0, committedBytes: 0 };
  }

  private insertPreparedChunk(
    prepared: PreparedParentAssistantTextCheckpointChunk,
    checkpoint: DurableParentAssistantTextCheckpoint | undefined,
  ): ParentAssistantTextCheckpointResult {
    const retainedBytes = (checkpoint?.retainedBytes ?? 0) + prepared.byteLength;
    const retainedChunks = (checkpoint?.retainedChunks ?? 0) + 1;
    this.orm.insert(parentAssistantTextCheckpoints).values({
      executionId: prepared.executionId,
      threadId: prepared.threadId,
      turnId: prepared.turnId,
      lastSequence: prepared.lastSequence,
      retainedBytes,
      retainedChunks,
      updatedAt: new Date().toISOString(),
    }).onConflictDoUpdate({
      target: parentAssistantTextCheckpoints.executionId,
      set: {
        lastSequence: sql`excluded.last_sequence`,
        retainedBytes: sql`excluded.retained_bytes`,
        retainedChunks: sql`excluded.retained_chunks`,
        updatedAt: sql`excluded.updated_at`,
      },
    }).run();
    this.orm.insert(parentAssistantTextCheckpointChunks).values({
      executionId: prepared.executionId,
      firstSequence: prepared.firstSequence,
      lastSequence: prepared.lastSequence,
      text: prepared.text,
      byteLength: prepared.byteLength,
    }).run();
    return {
      outcome: "committed",
      durableThrough: prepared.lastSequence,
      committedItems: prepared.itemCount,
      committedBytes: prepared.byteLength,
    };
  }

  /** Restore the exact durable text prefix in accepted order. */
  restore(executionId: string): string {
    return this.restoreChunks(executionId).map((chunk) => chunk.text).join("");
  }

  /** Whether retention sealed this execution's recovery prefix. */
  isOverflowed(executionId: string): boolean {
    return this.loadCheckpoint(executionId)?.retainedChunks === -1;
  }

  /** Restore durable chunks in accepted order for recovery and diagnostics. */
  restoreChunks(executionId: string): RestoredParentAssistantTextChunk[] {
    const rows = this.orm.select().from(parentAssistantTextCheckpointChunks)
      .where(eq(parentAssistantTextCheckpointChunks.executionId, executionId))
      .orderBy(asc(parentAssistantTextCheckpointChunks.firstSequence))
      .all();
    return rows.map((row) => ({
      firstSequence: row.firstSequence,
      lastSequence: row.lastSequence,
      text: row.text,
      byteLength: row.byteLength,
    }));
  }

  /** Discard provisional text for an unfinished execution before a fresh retry. */
  reset(executionId: string): boolean {
    const reset = this.db.transaction(() => this.resetInTransaction(executionId))();
    if (reset) this.recoveryJournal.discard(executionId);
    return reset;
  }

  /** Discard every unfinished storage tier before a provider retry starts a fresh response. */
  resetForRetry(executionId: string): boolean {
    const reset = this.db.transaction(() => this.resetForRetryInTransaction(executionId))();
    if (reset) this.recoveryJournal.discard(executionId);
    return reset;
  }

  /** Delete retry checkpoints while the application writer owns the outer transaction. */
  resetForRetryInTransaction(executionId: string): boolean {
      const unfinished = this.orm.select({ executionId: canonicalAgentIngestCheckpoints.executionId })
        .from(canonicalAgentIngestCheckpoints)
        .where(and(
          eq(canonicalAgentIngestCheckpoints.executionId, executionId),
          isNull(canonicalAgentIngestCheckpoints.terminalOutcome),
        ))
        .get();
      if (!unfinished) return false;
      this.orm.delete(parentAssistantTextCheckpoints)
        .where(eq(parentAssistantTextCheckpoints.executionId, executionId))
        .run();
      return true;
  }

  /** Discard provisional text while the caller owns the surrounding SQLite transaction. */
  resetInTransaction(executionId: string): boolean {
    return runChanges(this.orm.delete(parentAssistantTextCheckpoints)
      .where(and(
        eq(parentAssistantTextCheckpoints.executionId, executionId),
        sql`EXISTS (
          SELECT 1 FROM canonical_agent_ingest_checkpoints
          WHERE execution_id = ${parentAssistantTextCheckpoints.executionId}
            AND terminal_outcome IS NULL
        )`,
      ))).changes > 0;
  }

  /** Remove the journal after its equivalent canonical projection commits. */
  discardRecoveryJournal(executionId: string): void {
    this.recoveryJournal.discard(executionId);
  }

  /** Retire provisional text only after the canonical execution is terminal. */
  retire(executionId: string): boolean {
    const terminal = this.db.transaction(() => this.retireInTransaction(executionId))();
    if (terminal) this.recoveryJournal.discard(executionId);
    return terminal;
  }

  /** Delete terminal checkpoints while the application writer owns the outer transaction. */
  retireInTransaction(executionId: string): boolean {
      const terminal = this.orm.select({ executionId: canonicalAgentIngestCheckpoints.executionId })
        .from(canonicalAgentIngestCheckpoints)
        .where(and(
          eq(canonicalAgentIngestCheckpoints.executionId, executionId),
          isNotNull(canonicalAgentIngestCheckpoints.terminalOutcome),
        ))
        .get();
      if (!terminal) return false;
      this.orm.delete(parentAssistantTextCheckpoints)
        .where(eq(parentAssistantTextCheckpoints.executionId, executionId))
        .run();
      return true;
  }

  /** Remove stale provisional data whose canonical executions are already terminal. */
  retireTerminalCheckpoints(): number {
    return runChanges(this.orm.delete(parentAssistantTextCheckpoints)
      .where(sql`EXISTS (
        SELECT 1 FROM canonical_agent_ingest_checkpoints
        WHERE execution_id = ${parentAssistantTextCheckpoints.executionId}
          AND terminal_outcome IS NOT NULL
      )`)).changes;
  }

  private prepareChunk(
    inputs: readonly ParentAssistantTextCheckpointInput[],
  ): PreparedParentAssistantTextCheckpointChunk {
    if (inputs.length === 0) throw new Error("Assistant text checkpoint chunk must not be empty");
    if (inputs.length > ACTIVE_TURN_WRITE_BATCH_LIMITS.maxRows - 1) {
      throw new Error("Assistant text checkpoint chunk exceeds the active-turn row limit");
    }
    const first = inputs[0]!;
    this.verifyCheckpointChunkInputs(inputs, first);
    return this.preparedCheckpointChunk(inputs, first);
  }

  private verifyCheckpointChunkInputs(
    inputs: readonly ParentAssistantTextCheckpointInput[],
    first: ParentAssistantTextCheckpointInput,
  ): void {
    for (const [index, input] of inputs.entries()) {
      this.verifyCheckpointChunkInput(input, first, index);
    }
  }

  private verifyCheckpointChunkInput(
    input: ParentAssistantTextCheckpointInput,
    first: ParentAssistantTextCheckpointInput,
    index: number,
  ): void {
    if (input.executionId !== first.executionId || input.threadId !== first.threadId || input.turnId !== first.turnId) {
      throw new Error("Assistant text checkpoint chunk mixes execution routing");
    }
    if (!Number.isSafeInteger(input.sequence) || input.sequence < 1) {
      throw new Error("Assistant text checkpoint sequence must be a positive safe integer");
    }
    if (input.sequence !== first.sequence + index) {
      throw new Error("Assistant text checkpoint chunk sequences must be consecutive");
    }
    if (Buffer.byteLength(input.text, "utf8") === 0) {
      throw new Error("Assistant text checkpoint delta must contain text");
    }
  }

  private preparedCheckpointChunk(
    inputs: readonly ParentAssistantTextCheckpointInput[],
    first: ParentAssistantTextCheckpointInput,
  ): PreparedParentAssistantTextCheckpointChunk {
    const text = inputs.map((input) => input.text).join("");
    const byteLength = Buffer.byteLength(text, "utf8");
    return {
      executionId: first.executionId,
      threadId: first.threadId,
      turnId: first.turnId,
      firstSequence: first.sequence,
      lastSequence: inputs.at(-1)!.sequence,
      text,
      byteLength,
      itemCount: inputs.length,
    };
  }
}
