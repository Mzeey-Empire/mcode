import * as NodeFS from "node:fs";
import {
  assertRecoveryJournalWithinBound,
  createRecoveryJournalRecord,
  isSafeExecutionId,
  parseRecoveryJournalRecords,
  recoveryJournalChunk,
  recoveryJournalExecutionId,
  recoveryJournalPath,
  type ParentAssistantTextCheckpointInput,
  type ParentAssistantTextRecoveryJournalChunk,
  type ParentAssistantTextRecoveryJournalRecord,
} from "./parent-assistant-text-recovery-journal-record.js";

/**
 * Journal operations placed with the canonical writer worker: drain, drainAll and discard run
 * synchronously on the writer worker thread, never inside a SQLite transaction, so a rollback
 * cannot undo an unlink. drainAll runs before the transaction that consumes the imported text and
 * commits each chunk in its own transaction before it unlinks the file. discard runs only after the
 * transaction that retires, resets or reclassifies the text has committed; the caller-owned
 * *InTransaction methods never touch the journal. append has
 * no production caller (only tests and apps/server/scripts/prepare-startup-cutoff-turn.ts); it sits
 * here because its fsync is the synchronous durability barrier, so a serving conversion must leave
 * it alone. Serving code uses ParentAssistantTextServingRecoveryJournal and never calls this class.
 */
export class ParentAssistantTextWorkerRecoveryJournal {
  constructor(private readonly directory?: string) {}

  /** Append a complete chunk and fsync it before the caller publishes the source text. */
  append(inputs: readonly ParentAssistantTextCheckpointInput[]): void {
    if (!this.directory) throw new Error("Assistant text recovery journal is unavailable");
    const record = createRecoveryJournalRecord(inputs);
    const path = recoveryJournalPath(this.directory, record.executionId);
    NodeFS.mkdirSync(this.directory, { recursive: true });
    const descriptor = NodeFS.openSync(path, "a", 0o600);
    try {
      const encoded = Buffer.from(JSON.stringify(record) + "\n", "utf8");
      let offset = 0;
      while (offset < encoded.length) {
        const written = NodeFS.writeSync(descriptor, encoded, offset, encoded.length - offset);
        if (written <= 0) throw new Error("Assistant text recovery journal write did not complete");
        offset += written;
      }
      NodeFS.fsyncSync(descriptor);
    } finally {
      NodeFS.closeSync(descriptor);
    }
  }

  /** Import one execution's complete records and remove the journal only after all imports commit. */
  drain(
    executionId: string,
    append: (input: ParentAssistantTextRecoveryJournalChunk) => unknown,
  ): boolean {
    if (!this.directory) return true;
    const path = recoveryJournalPath(this.directory, executionId);
    if (!NodeFS.existsSync(path)) return true;
    for (const record of this.readRecords(path, executionId)) {
      append(recoveryJournalChunk(record));
    }
    NodeFS.unlinkSync(path);
    return true;
  }

  /** Import every journal whose filename has a safe execution identity. */
  drainAll(append: (input: ParentAssistantTextRecoveryJournalChunk) => unknown): string[] {
    if (!this.directory || !NodeFS.existsSync(this.directory)) return [];
    const drained: string[] = [];
    for (const name of NodeFS.readdirSync(this.directory)) {
      const executionId = recoveryJournalExecutionId(name);
      if (!executionId) continue;
      this.drain(executionId, append);
      drained.push(executionId);
    }
    return drained;
  }

  /** Remove one journal after the canonical terminal projection is verified. */
  discard(executionId: string): void {
    if (!this.directory || !isSafeExecutionId(executionId)) return;
    const path = recoveryJournalPath(this.directory, executionId);
    if (NodeFS.existsSync(path)) NodeFS.unlinkSync(path);
  }

  private readRecords(path: string, executionId: string): ParentAssistantTextRecoveryJournalRecord[] {
    assertRecoveryJournalWithinBound(NodeFS.statSync(path).size);
    return parseRecoveryJournalRecords(NodeFS.readFileSync(path, "utf8"), executionId);
  }
}
