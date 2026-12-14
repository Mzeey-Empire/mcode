import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { Effect, Latch } from "effect";
import { logger } from "../../logging/index.js";
import type { DiagRecord } from "../record.js";
import { describeError } from "./error-message.js";
import { applyRetention, RETENTION_INTERVAL_MS } from "./retention.js";

const FLUSH_INTERVAL_MS = 250;
const FLUSH_THRESHOLD_BYTES = 64 * 1024;
const PENDING_CAP_BYTES = 4 * 1024 * 1024;
const SEGMENT_BYTES = 4 * 1024 * 1024;

/** Filesystem keys never incorporate untrusted path components. */
export function recordingFileId(id: string): string {
  if (/^[A-Za-z0-9_-]{1,80}$/.test(id)) return id;
  return NodeCrypto.createHash("sha256").update(id).digest("hex").slice(0, 24);
}

/**
 * Names one run's recording of one thread, `<thread>.<run>`. Each process writes only its own
 * files, so a file holds one writer and the name says which. Neither part can contain a dot, so
 * the name splits back unambiguously. Builds before this layout share `<thread>` across runs.
 */
export function threadRecordingFileId(threadId: string, runId: string): string {
  return recordingFileId(threadId) + "." + recordingFileId(runId);
}

function fileKeyFor(record: DiagRecord, runId: string): string {
  if (record.th) return "t/" + threadRecordingFileId(record.th, runId);
  return "p/" + recordingFileId(runId);
}

function previousSegmentPath(file: string): string {
  return file.replace(/\.jsonl$/, ".1.jsonl");
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function needsRotation(size: number, text: string): boolean {
  return size > 0 && size + Buffer.byteLength(text) > SEGMENT_BYTES;
}

/**
 * An append cut short by exit or a failed write can end mid-line. Starting on a fresh line keeps
 * the next record from fusing with that fragment, so the reader loses only the fragment.
 */
function afterAnyTornLine(lines: string[]): string {
  return "\n" + lines.join("");
}

function countLines(files: Map<string, string[]>): number {
  let count = 0;
  for (const lines of files.values()) count += lines.length;
  return count;
}

/**
 * Dropped-record count handed to the owner for writing as a marker, and the files that took its
 * lines. Every marker line carries the whole count, so one of them reaching disk settles it.
 */
interface DropReport {
  count: number;
  keys: Set<string>;
}

/** Lines taken from the queue together. */
interface QueuedBatch {
  files: Map<string, string[]>;
  bytes: number;
  /** The report outstanding when the batch was taken; its marker lines are in this batch. */
  report?: DropReport;
}

/** Callbacks and location for one recording directory. */
export interface SinkOptions {
  dir: string;
  runId: string;
  /**
   * Called once when a write fails, with the number of records that never reached disk. The sink
   * accepts no more records afterwards and writes nothing further itself.
   */
  onFailure(error: unknown, lostRecords: number): void;
  /**
   * Called after a successful flush with the number of records lost since the last report: those
   * dropped at the memory cap, and the carriedLoss an earlier sink lost to failed writes. The owner
   * writes the count as a marker through write(); a count it queues no marker for is reported again.
   */
  onDropped(count: number): void;
  /**
   * Records an earlier sink lost to a failed write. They are reported with the first successful
   * flush, or counted again if that flush fails too. A positive count also means the files may end
   * in a fragment, so each file's first append starts on a fresh line.
   */
  carriedLoss?: number;
}

/**
 * Buffers JSONL lines per file and appends them from the main thread. Appends use the libuv
 * pool, so streaming never waits on the disk. A worker thread would need its own bundle entry
 * in the server build, which is not worth it for a few appends per second.
 */
export class Sink {
  private queued = new Map<string, string[]>();
  private queuedBytes = 0;
  /** The batch the background flush has taken; a file leaves it once its append resolves. */
  private unconfirmed?: QueuedBatch;
  private queuedAndWritingBytes = 0;
  private droppedCount = 0;
  /** Reported to the owner, but no marker line has reached disk yet. At most one at a time. */
  private report?: DropReport;
  /** Collects the files that take the lines the owner writes while a report is being made. */
  private reportKeys?: Set<string>;
  private readonly fileSizes = new Map<string, number>();
  private readonly queuedSignal = Latch.makeUnsafe();
  private readonly flushSignal = Latch.makeUnsafe();
  private flushGeneration = 0;
  private closed = false;
  private readonly afterFailure: boolean;
  private failed = false;
  private retentionRunning = false;
  private lastRetentionAt = Date.now();
  constructor(private readonly options: SinkOptions) {
    this.droppedCount = options.carriedLoss ?? 0;
    this.afterFailure = this.droppedCount > 0;
  }

  /** Acquire a sink whose background flush stops before its final asynchronous drain. */
  static make(options: SinkOptions) {
    return Effect.gen(function* () {
      const sink = yield* Effect.acquireRelease(
        Effect.sync(() => new Sink(options)),
        (sink) => sink.drain().pipe(Effect.ensuring(Effect.sync(() => { sink.closed = true; }))),
      );
      yield* Effect.forkScoped(sink.flushLoop(), { startImmediately: true });
      return sink;
    });
  }

  /** Queue one record, or count it as dropped when the memory cap is reached. */
  write(record: DiagRecord): void {
    if (this.failed || this.closed) return;

    const line = JSON.stringify(record) + "\n";
    const bytes = Buffer.byteLength(line);
    if (this.queuedAndWritingBytes + bytes > PENDING_CAP_BYTES) {
      this.droppedCount += 1;
      return;
    }

    const key = fileKeyFor(record, this.options.runId);
    const lines = this.queued.get(key) ?? [];
    lines.push(line);
    this.queued.set(key, lines);
    this.reportKeys?.add(key);
    this.queuedBytes += bytes;
    this.queuedAndWritingBytes += bytes;
    this.scheduleFlush();
  }

  /**
   * Writes everything not yet on disk before the process exits, including the batch a background
   * flush has taken but not finished. Exit stops that background append wherever it is, so this
   * writes the batch again. When the process lives on, the background append still lands, before
   * or after this copy. The file is this run's alone and every record carries the run's own
   * sequence number, so the reader keeps one copy of each.
   */
  flushSync(): void {
    this.flushGeneration += 1;
    this.queuedSignal.closeUnsafe();
    this.flushSignal.openUnsafe();
    this.rewriteUnconfirmedSync();
    this.writeQueuedSync();
    if (this.reportDrops()) this.writeQueuedSync();
  }

  /** Applies the age and size limits in the background. A failed sweep is logged, not fatal. */
  sweepRetention(): void {
    if (this.retentionRunning || this.failed) return;
    this.retentionRunning = true;
    this.lastRetentionAt = Date.now();
    void this.runRetention(this.lastRetentionAt);
  }

  private async runRetention(now: number): Promise<void> {
    try {
      await applyRetention(this.options.dir, now);
    } catch (error) {
      logger.warn("Diagnostics retention sweep failed", { error: describeError(error) });
    } finally {
      this.retentionRunning = false;
    }
  }

  private scheduleFlush(): void {
    this.queuedSignal.openUnsafe();
    if (this.queuedBytes >= FLUSH_THRESHOLD_BYTES) this.flushSignal.openUnsafe();
  }

  private flushLoop(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      while (!this.closed && !this.failed) {
        yield* this.queuedSignal.await;
        this.queuedSignal.closeUnsafe();
        if (this.queued.size === 0) continue;
        const generation = this.flushGeneration;
        if (this.queuedBytes < FLUSH_THRESHOLD_BYTES) {
          this.flushSignal.closeUnsafe();
          yield* Effect.raceFirst(Effect.sleep(FLUSH_INTERVAL_MS), this.flushSignal.await);
        }
        this.flushSignal.closeUnsafe();
        if (generation !== this.flushGeneration) continue;
        if (this.queued.size === 0) continue;
        const batch = this.takeBatch();
        this.unconfirmed = batch;
        yield* Effect.gen({ self: this }, function* () {
          // flushSync empties the map once it has rewritten the lines, which ends this loop early.
          for (const [key, lines] of batch.files) {
            yield* Effect.tryPromise(() => this.appendLines(key, lines.join("")));
            this.settleReport(batch, key);
            batch.files.delete(key);
          }
          this.queuedAndWritingBytes -= batch.bytes;
          this.reportDrops();
        }).pipe(Effect.catch((error) => Effect.sync(() => this.markFailed(error.cause, batch.files))));
        this.afterFlush();
      }
    });
  }

  private afterFlush(): void {
    if (this.failed) return;
    if (Date.now() - this.lastRetentionAt >= RETENTION_INTERVAL_MS) this.sweepRetention();
    if (this.queuedBytes > 0) this.scheduleFlush();
  }

  private drain(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      while (!this.failed) {
        const unconfirmed = this.unconfirmed;
        const recovering = unconfirmed !== undefined && unconfirmed.files.size > 0;
        const batch = recovering ? unconfirmed : this.takeBatch();
        if (batch.files.size === 0) {
          if (this.reportDrops()) continue;
          break;
        }
        this.unconfirmed = batch;
        yield* Effect.gen({ self: this }, function* () {
          for (const [key, lines] of batch.files) {
            const text = recovering ? afterAnyTornLine(lines) : lines.join("");
            yield* Effect.tryPromise(() => this.appendLines(key, text));
            this.settleReport(batch, key);
            batch.files.delete(key);
          }
          this.queuedAndWritingBytes -= batch.bytes;
          this.reportDrops();
        }).pipe(Effect.catch((error) => Effect.sync(() => this.markFailed(error.cause, batch.files))));
      }
    });
  }

  private takeBatch(): QueuedBatch {
    const batch = { files: this.queued, bytes: this.queuedBytes, report: this.report };
    this.queued = new Map();
    this.queuedBytes = 0;
    return batch;
  }

  private rewriteUnconfirmedSync(): void {
    const unconfirmed = this.unconfirmed;
    if (this.failed || !unconfirmed || unconfirmed.files.size === 0) return;
    try {
      for (const [key, lines] of unconfirmed.files) {
        this.appendLinesSync(key, afterAnyTornLine(lines));
        this.settleReport(unconfirmed, key);
        unconfirmed.files.delete(key);
      }
    } catch (error) {
      this.markFailed(error, unconfirmed.files);
    }
  }

  private writeQueuedSync(): void {
    if (this.failed || this.queued.size === 0) return;
    const batch = this.takeBatch();
    try {
      for (const [key, lines] of batch.files) {
        this.appendLinesSync(key, lines.join(""));
        this.settleReport(batch, key);
        batch.files.delete(key);
      }
      this.queuedAndWritingBytes -= batch.bytes;
    } catch (error) {
      this.markFailed(error, batch.files);
    }
  }

  /**
   * Hands the drop count to the owner to write as a marker. The count stays outstanding until a
   * marker line is on disk, and stays in droppedCount when the owner queued none (the cap can
   * refuse them), so a failure between the report and the write cannot lose it.
   */
  private reportDrops(): boolean {
    if (this.droppedCount === 0 || this.report) return false;
    const count = this.droppedCount;
    const keys = new Set<string>();
    this.droppedCount = 0;
    this.reportKeys = keys;
    try {
      this.options.onDropped(count);
    } finally {
      this.reportKeys = undefined;
    }
    if (keys.size === 0) {
      this.droppedCount += count;
      return false;
    }
    this.report = { count, keys };
    return true;
  }

  /** A marker line of the batch's report reached disk, so that report's count is recorded. */
  private settleReport(batch: QueuedBatch, key: string): void {
    if (batch.report && batch.report === this.report && batch.report.keys.has(key)) {
      this.report = undefined;
    }
  }

  /**
   * A failed write ends recording. Every record not yet on disk, in the failed batch, still queued
   * or dropped at the cap, counts as lost and goes to onFailure. A reported drop count whose marker
   * never landed counts too, on top of the marker lines it was written as. The sink
   * writes no marker of its own: a file that just refused a write is the wrong place to record
   * that, and a retry on the serving thread would block it. The owner keeps the count and hands
   * it to the next sink.
   */
  private markFailed(error: unknown, unwritten: Map<string, string[]>): void {
    if (this.failed) return;
    const lost =
      this.droppedCount + (this.report?.count ?? 0) + countLines(unwritten) + countLines(this.queued);
    this.droppedCount = 0;
    this.report = undefined;
    unwritten.clear();
    this.takeBatch();
    this.queuedAndWritingBytes = 0;
    this.failed = true;
    this.queuedSignal.closeUnsafe();
    this.options.onFailure(error, lost);
  }

  private pathFor(key: string): string {
    return NodePath.join(this.options.dir, key + ".jsonl");
  }

  /**
   * A sink that follows a failed one has this file's first append after that failure, which may
   * have stopped mid-line.
   */
  private startingOnFreshLine(key: string, text: string): string {
    return this.afterFailure && !this.fileSizes.has(key) ? afterAnyTornLine([text]) : text;
  }

  private async appendLines(key: string, text: string): Promise<void> {
    const file = this.pathFor(key);
    text = this.startingOnFreshLine(key, text);
    let size = await this.sizeOf(key, file);
    if (needsRotation(size, text)) {
      await rotateIfPresent(file);
      size = 0;
    }
    await NodeFS.promises.appendFile(file, text);
    this.fileSizes.set(key, size + Buffer.byteLength(text));
  }

  private appendLinesSync(key: string, text: string): void {
    const file = this.pathFor(key);
    text = this.startingOnFreshLine(key, text);
    let size = this.sizeOfSync(key, file);
    if (needsRotation(size, text)) {
      rotateIfPresentSync(file);
      size = 0;
    }
    NodeFS.appendFileSync(file, text);
    this.fileSizes.set(key, size + Buffer.byteLength(text));
  }

  private async sizeOf(key: string, file: string): Promise<number> {
    const known = this.fileSizes.get(key);
    if (known !== undefined) return known;

    await NodeFS.promises.mkdir(NodePath.dirname(file), { recursive: true });
    try {
      const stats = await NodeFS.promises.stat(file);
      this.fileSizes.set(key, stats.size);
      return stats.size;
    } catch (error) {
      if (!isMissing(error)) throw error;
      this.fileSizes.set(key, 0);
      return 0;
    }
  }

  private sizeOfSync(key: string, file: string): number {
    const known = this.fileSizes.get(key);
    if (known !== undefined) return known;

    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    try {
      const size = NodeFS.statSync(file).size;
      this.fileSizes.set(key, size);
      return size;
    } catch (error) {
      if (!isMissing(error)) throw error;
      this.fileSizes.set(key, 0);
      return 0;
    }
  }
}

async function rotateIfPresent(file: string): Promise<void> {
  try {
    await NodeFS.promises.rename(file, previousSegmentPath(file));
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

function rotateIfPresentSync(file: string): void {
  try {
    NodeFS.renameSync(file, previousSegmentPath(file));
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}
