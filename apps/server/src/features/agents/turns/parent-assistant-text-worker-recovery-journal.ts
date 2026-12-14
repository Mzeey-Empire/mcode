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
 * Journal operations owned by the canonical writer worker: append, drain, drainAll and discard.
 * They stay synchronous because the writer commits inside one SQLite transaction and the fsync
 * is the durability barrier before text is published. Serving code uses
 * ParentAssistantTextServingRecoveryJournal and never calls this class.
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
