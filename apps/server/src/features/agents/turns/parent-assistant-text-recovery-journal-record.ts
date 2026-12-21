import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { ACTIVE_TURN_WRITE_BATCH_LIMITS } from "../../../runtime/persistence/sqlite/bounded-write-batches.js";
import { PARENT_ASSISTANT_TEXT_RETAINED_LIMITS } from "./active-turn-recovery-retention-policy.js";

// This module has no filesystem access. The worker and serving journals each own their own I/O
// and share only the record format, validation and naming, so converting one never edits the other.

const PARENT_ASSISTANT_TEXT_RECOVERY_JOURNAL_RECORD_OVERHEAD_BYTES = 512;
/** Largest journal file one execution may retain before a read refuses it. */
export const PARENT_ASSISTANT_TEXT_RECOVERY_JOURNAL_MAX_BYTES =
  Math.ceil(PARENT_ASSISTANT_TEXT_RETAINED_LIMITS.maxBytes / 3) * 4
  + PARENT_ASSISTANT_TEXT_RETAINED_LIMITS.maxChunks
    * PARENT_ASSISTANT_TEXT_RECOVERY_JOURNAL_RECORD_OVERHEAD_BYTES;

/** One ordered assistant-text delta accepted for durable publication. */
export interface ParentAssistantTextCheckpointInput {
  executionId: string;
  threadId: string;
  turnId: string;
  sequence: number;
  text: string;
}

/** Filesystem location for the per-database assistant-text recovery journal. */
export interface ParentAssistantTextRecoveryJournalOptions {
  directory?: string;
}

/** One fsynced assistant-text chunk that can be imported into SQLite after recovery. */
export interface ParentAssistantTextRecoveryJournalChunk {
  executionId: string;
  threadId: string;
  turnId: string;
  firstSequence: number;
  lastSequence: number;
  text: string;
  byteLength: number;
}

/** One checksummed journal line as stored on disk. */
export interface ParentAssistantTextRecoveryJournalRecord {
  version: 1;
  executionId: string;
  threadId: string;
  turnId: string;
  firstSequence: number;
  lastSequence: number;
  byteLength: number;
  textBase64: string;
  checksum: string;
}

/** Journal directory for one SQLite database, or undefined for an in-memory database. */
export function resolveRecoveryJournalDirectory(
  database: { readonly filename: string },
  options: ParentAssistantTextRecoveryJournalOptions,
): string | undefined {
  return options.directory ?? resolveDefaultRecoveryJournalDirectory(database);
}

function resolveDefaultRecoveryJournalDirectory(database: { readonly filename: string }): string | undefined {
  if (database.filename === ":memory:") return undefined;
  if (!database.filename) throw new Error("Assistant text recovery journal database path is unavailable");
  return NodePath.join(NodePath.dirname(database.filename), NodePath.basename(database.filename) + ".recovery", "parent-assistant-text");
}

/** Path of one execution's journal; rejects identities that could leave the journal directory. */
export function recoveryJournalPath(directory: string | undefined, executionId: string): string {
  if (!directory || !isSafeExecutionId(executionId)) {
    throw new Error("Assistant text recovery journal execution identity is invalid");
  }
  return NodePath.join(directory, executionId + ".journal");
}

/** Execution identity named by a journal file, or undefined for any other directory entry. */
export function recoveryJournalExecutionId(fileName: string): string | undefined {
  if (!fileName.endsWith(".journal")) return undefined;
  const executionId = fileName.slice(0, -".journal".length);
  return isSafeExecutionId(executionId) ? executionId : undefined;
}

/** Refuse a journal file larger than the bounded retention before it is read. */
export function assertRecoveryJournalWithinBound(sizeBytes: number): void {
  if (sizeBytes > PARENT_ASSISTANT_TEXT_RECOVERY_JOURNAL_MAX_BYTES) {
    throw new Error("Assistant text recovery journal exceeds its bounded retention");
  }
}

/** Validate every record of one journal file; a torn or invalid file yields no records at all. */
export function parseRecoveryJournalRecords(
  contents: string,
  executionId: string,
): ParentAssistantTextRecoveryJournalRecord[] {
  if (contents.length > 0 && !contents.endsWith("\n")) {
    throw new Error("Assistant text recovery journal has an incomplete final record");
  }
  const lines = contents.split("\n");
  const records: ParentAssistantTextRecoveryJournalRecord[] = [];
  let retainedBytes = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.length === 0 && index === lines.length - 1) continue;
    const parsed = JSON.parse(line) as unknown;
    const record = validateRecoveryJournalRecord(parsed, executionId);
    if (records.length === PARENT_ASSISTANT_TEXT_RETAINED_LIMITS.maxChunks
      || retainedBytes + record.byteLength > PARENT_ASSISTANT_TEXT_RETAINED_LIMITS.maxBytes) {
      throw new Error("Assistant text recovery journal exceeds its bounded retention");
    }
    retainedBytes += record.byteLength;
    records.push(record);
  }
  return records;
}

/** Build the checksummed record for one ordered chunk of deltas. */
export function createRecoveryJournalRecord(
  inputs: readonly ParentAssistantTextCheckpointInput[],
): ParentAssistantTextRecoveryJournalRecord {
  if (inputs.length === 0) throw new Error("Assistant text recovery journal chunk must not be empty");
  const first = inputs[0]!;
  verifyJournalExecutionId(first.executionId);
  verifyRecoveryJournalInputs(inputs, first);
  return journalRecordFromInputs(inputs, first);
}

function verifyJournalExecutionId(executionId: string): void {
  if (!isSafeExecutionId(executionId)) {
    throw new Error("Assistant text recovery journal execution identity is invalid");
  }
}

function verifyRecoveryJournalInputs(
  inputs: readonly ParentAssistantTextCheckpointInput[],
  first: ParentAssistantTextCheckpointInput,
): void {
  for (const [index, input] of inputs.entries()) {
    verifyRecoveryJournalInput(input, first, index);
  }
}

function verifyRecoveryJournalInput(
  input: ParentAssistantTextCheckpointInput,
  first: ParentAssistantTextCheckpointInput,
  index: number,
): void {
  if (input.executionId !== first.executionId || input.threadId !== first.threadId || input.turnId !== first.turnId) {
    throw new Error("Assistant text recovery journal chunk mixes execution routing");
  }
  if (!Number.isSafeInteger(input.sequence) || input.sequence !== first.sequence + index) {
    throw new Error("Assistant text recovery journal chunk sequences must be consecutive");
  }
  if (Buffer.byteLength(input.text, "utf8") === 0) {
    throw new Error("Assistant text recovery journal delta must contain text");
  }
}

function journalRecordFromInputs(
  inputs: readonly ParentAssistantTextCheckpointInput[],
  first: ParentAssistantTextCheckpointInput,
): ParentAssistantTextRecoveryJournalRecord {
  const text = inputs.map((input) => input.text).join("");
  const byteLength = Buffer.byteLength(text, "utf8");
  if (byteLength > ACTIVE_TURN_WRITE_BATCH_LIMITS.maxBytes) {
    throw new Error("Assistant text recovery journal chunk exceeds the active-turn byte limit");
  }
  const textBase64 = Buffer.from(text, "utf8").toString("base64");
  const record: Omit<ParentAssistantTextRecoveryJournalRecord, "checksum"> = {
    version: 1,
    executionId: first.executionId,
    threadId: first.threadId,
    turnId: first.turnId,
    firstSequence: first.sequence,
    lastSequence: inputs.at(-1)!.sequence,
    byteLength,
    textBase64,
  };
  return {
    ...record,
    checksum: recoveryJournalChecksum(record),
  };
}

function validateRecoveryJournalRecord(
  value: unknown,
  executionId: string,
): ParentAssistantTextRecoveryJournalRecord {
  const record = recoveryJournalRecordValue(value);
  if (!isValidRecoveryJournalRecord(record, executionId)) {
    throw new Error("Assistant text recovery journal record is invalid");
  }
  const verified: Omit<ParentAssistantTextRecoveryJournalRecord, "checksum"> = {
    version: 1,
    executionId: record.executionId,
    threadId: record.threadId,
    turnId: record.turnId,
    firstSequence: record.firstSequence!,
    lastSequence: record.lastSequence!,
    byteLength: record.byteLength!,
    textBase64: record.textBase64,
  };
  if (recoveryJournalChecksum(verified) !== record.checksum) {
    throw new Error("Assistant text recovery journal checksum conflicts");
  }
  const text = Buffer.from(record.textBase64, "base64").toString("utf8");
  if (Buffer.byteLength(text, "utf8") !== record.byteLength) {
    throw new Error("Assistant text recovery journal byte length conflicts");
  }
  return { ...verified, checksum: record.checksum };
}

function recoveryJournalRecordValue(value: unknown): Partial<ParentAssistantTextRecoveryJournalRecord> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Partial<ParentAssistantTextRecoveryJournalRecord>;
}

function isValidRecoveryJournalRecord(
  record: Partial<ParentAssistantTextRecoveryJournalRecord> | null,
  executionId: string,
): record is ParentAssistantTextRecoveryJournalRecord {
  return record !== null
    && hasValidRecordIdentity(record, executionId)
    && hasValidRecordBounds(record)
    && hasValidRecordPayload(record);
}

function hasValidRecordIdentity(
  record: Partial<ParentAssistantTextRecoveryJournalRecord>,
  executionId: string,
): boolean {
  return record.version === 1
    && record.executionId === executionId
    && typeof record.threadId === "string"
    && typeof record.turnId === "string";
}

function hasValidRecordBounds(record: Partial<ParentAssistantTextRecoveryJournalRecord>): boolean {
  const firstSequence = positiveSafeInteger(record.firstSequence);
  const lastSequence = positiveSafeInteger(record.lastSequence);
  const byteLength = positiveSafeInteger(record.byteLength);
  if (firstSequence === null || lastSequence === null || byteLength === null) return false;
  if (lastSequence < firstSequence || byteLength > ACTIVE_TURN_WRITE_BATCH_LIMITS.maxBytes) return false;
  return lastSequence - firstSequence + 1 <= ACTIVE_TURN_WRITE_BATCH_LIMITS.maxRows - 1;
}

function positiveSafeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function hasValidRecordPayload(record: Partial<ParentAssistantTextRecoveryJournalRecord>): boolean {
  return typeof record.textBase64 === "string" && typeof record.checksum === "string";
}

/** Decode a validated record into the chunk SQLite imports. */
export function recoveryJournalChunk(
  record: ParentAssistantTextRecoveryJournalRecord,
): ParentAssistantTextRecoveryJournalChunk {
  return {
    executionId: record.executionId,
    threadId: record.threadId,
    turnId: record.turnId,
    firstSequence: record.firstSequence,
    lastSequence: record.lastSequence,
    text: Buffer.from(record.textBase64, "base64").toString("utf8"),
    byteLength: record.byteLength,
  };
}

function recoveryJournalChecksum(
  record: Omit<ParentAssistantTextRecoveryJournalRecord, "checksum">,
): string {
  return NodeCrypto.createHash("sha256").update([
    record.version,
    record.executionId,
    record.threadId,
    record.turnId,
    record.firstSequence,
    record.lastSequence,
    record.byteLength,
    record.textBase64,
  ].join("\n")).digest("hex");
}

/** Whether an execution identity is a UUID, so it cannot name a path outside the journal directory. */
export function isSafeExecutionId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
