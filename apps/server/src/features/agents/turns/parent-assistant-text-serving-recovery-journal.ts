import * as NodeFSPromises from "node:fs/promises";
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
 * Awaited journal I/O for the serving process. The checkpoint service serializes these operations
 * with each execution's writer mutations. Imports keep the journal until canonical retirement.
 * Worker code uses ParentAssistantTextWorkerRecoveryJournal and never calls this class.
 */
export class ParentAssistantTextServingRecoveryJournal {
  constructor(private readonly directory?: string) {}

  /** Await every SQLite import, retaining the fsynced source until canonical projection commits. */
  async drainAsync(executionId: string, append: (input: ParentAssistantTextRecoveryJournalChunk) => Promise<unknown>): Promise<boolean> {
    if (!this.directory) return true;
    const path = recoveryJournalPath(this.directory, executionId);
    for (const record of await this.readRecords(path, executionId)) await append(recoveryJournalChunk(record));
    return true;
  }

  /** List safely named executions so each import can join its execution's mutation queue. */
  async listExecutionIds(): Promise<string[]> {
    if (!this.directory) return [];
    let names: string[];
    try {
      names = await NodeFSPromises.readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return names.flatMap((name) => {
      const executionId = recoveryJournalExecutionId(name);
      return executionId ? [executionId] : [];
    });
  }

  /** Remove one journal after the writer commits the reset, retry reset or retirement that covers it. */
  async discard(executionId: string): Promise<void> {
    if (!this.directory || !isSafeExecutionId(executionId)) return;
    const path = recoveryJournalPath(this.directory, executionId);
    try {
      await NodeFSPromises.unlink(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private async readRecords(path: string, executionId: string): Promise<ParentAssistantTextRecoveryJournalRecord[]> {
    let file: NodeFSPromises.FileHandle;
    try {
      file = await NodeFSPromises.open(path, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    try {
      const { size } = await file.stat();
      assertRecoveryJournalWithinBound(size);
      // The extra byte detects growth across awaits without an unbounded read or allocation.
      const contents = Buffer.alloc(size + 1);
      let offset = 0;
      while (offset < contents.length) {
        const { bytesRead } = await file.read(contents, offset, contents.length - offset, null);
        if (bytesRead === 0) break;
        offset += bytesRead;
        if (offset > size) throw new Error("Assistant text recovery journal grew during recovery");
      }
      return parseRecoveryJournalRecords(contents.subarray(0, offset).toString("utf8"), executionId);
    } finally {
      await file.close();
    }
  }
}
