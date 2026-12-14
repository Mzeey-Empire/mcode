import * as NodeFS from "node:fs";
import {
  assertRecoveryJournalWithinBound,
  isSafeExecutionId,
  parseRecoveryJournalRecords,
  recoveryJournalChunk,
  recoveryJournalExecutionId,
  recoveryJournalPath,
  type ParentAssistantTextRecoveryJournalChunk,
  type ParentAssistantTextRecoveryJournalRecord,
} from "./parent-assistant-text-recovery-journal-record.js";

/**
 * Journal operations owned by the serving process: drainAsync, drainAllAsync and discard.
 * Startup recovery and the checkpoint service call them after the application writer commits.
 * Worker code uses ParentAssistantTextWorkerRecoveryJournal and never calls this class.
 * discard and readRecords deliberately exist in both journals so the serving conversion can change
 * this file without touching worker-owned work.
 */
export class ParentAssistantTextServingRecoveryJournal {
  constructor(private readonly directory?: string) {}

  /** Await every SQLite commit before removing the only fsynced copy of recovered text. */
  async drainAsync(executionId: string, append: (input: ParentAssistantTextRecoveryJournalChunk) => Promise<unknown>): Promise<boolean> {
    if (!this.directory) return true;
    const path = recoveryJournalPath(this.directory, executionId);
    if (!NodeFS.existsSync(path)) return true;
    for (const record of this.readRecords(path, executionId)) await append(recoveryJournalChunk(record));
    NodeFS.unlinkSync(path);
    return true;
  }

  /** Await recovery imports from every safely named execution journal. */
  async drainAllAsync(append: (input: ParentAssistantTextRecoveryJournalChunk) => Promise<unknown>): Promise<string[]> {
    if (!this.directory || !NodeFS.existsSync(this.directory)) return [];
    const drained: string[] = [];
    for (const name of NodeFS.readdirSync(this.directory)) {
      const executionId = recoveryJournalExecutionId(name);
      if (!executionId) continue;
      await this.drainAsync(executionId, append);
      drained.push(executionId);
    }
    return drained;
  }

  /** Remove one journal after the writer commits the reset, retry reset or retirement that covers it. */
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
