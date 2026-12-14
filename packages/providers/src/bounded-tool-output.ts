import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { getMcodeDir, logger } from "@mcode/shared";

/**
 * Maximum JSON wire bytes, excluding string quotes, sent through the live event stream.
 *
 * One server save carries the preview twice (the provider event and its live publication)
 * under the 256 KiB operation limit in `ACTIVE_TURN_WRITE_BATCH_LIMITS`, so two previews
 * plus the operation envelope must fit, or the save is replaced and the output is lost.
 */
export const TOOL_OUTPUT_PREVIEW_BYTES = 96 * 1024;

/** JSON wire bytes retained from the start of a truncated output preview. */
export const TOOL_OUTPUT_HEAD_BYTES = 72 * 1024;

/** Milliseconds before stale tool-output artifacts are eligible for cleanup. */
export const TOOL_OUTPUT_ARTIFACT_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** Flush full-output artifact data in bounded batches instead of per delta. */
const TOOL_OUTPUT_ARTIFACT_FLUSH_BYTES = 64 * 1024;

/** Bounded output data emitted in a ToolResult event. */
export interface BoundedToolOutputResult {
  /** Preview text retained in memory and sent to the client. */
  output: string;
  /** True when the emitted output omits middle bytes from the full output. */
  outputTruncated: boolean;
  /** UTF-8 byte count for the full output. */
  outputTotalBytes: number;
  /** Absolute path to the full output artifact when one was written. */
  outputArtifactPath?: string;
}

/**
 * Resolve the full-output artifact path for one tool result.
 */
export function resolveToolOutputArtifactPath(threadId: string, toolCallId: string): string {
  return NodePath.join(
    getMcodeDir(),
    "artifacts",
    "tool-output",
    safeArtifactSegment(threadId, "thread"),
    `${safeArtifactSegment(toolCallId, "tool")}.txt`,
  );
}

/**
 * Create a bounded result for non-streamed tool output.
 */
export async function boundToolOutput(args: {
  threadId: string;
  toolCallId: string;
  output: string;
  forceArtifact?: boolean;
}): Promise<BoundedToolOutputResult> {
  const buffer = new BoundedToolOutputBuffer(args.threadId, args.toolCallId, {
    forceArtifact: args.forceArtifact,
  });
  await buffer.append(args.output);
  return buffer.finalize();
}

/**
 * Streaming output accumulator that keeps only a head/tail preview in memory.
 */
export class BoundedToolOutputBuffer {
  private head = "";
  private headBytes = 0;
  private tail = "";
  private tailBytes = 0;
  private totalBytes = 0;
  private totalWireBytes = 0;
  private pendingHighSurrogate = "";
  private headComplete = false;
  private artifactPath: string | undefined;
  private artifactStarted = false;
  private artifactChunks: string[] = [];
  private artifactChunkBytes = 0;
  private forceArtifact: boolean;

  /** Create a bounded accumulator for one tool call. */
  constructor(
    private readonly threadId: string,
    private readonly toolCallId: string,
    opts: { forceArtifact?: boolean } = {},
  ) {
    this.forceArtifact = opts.forceArtifact === true;
  }

  /** Switch artifact spooling on or off for future chunks. */
  setForceArtifact(enabled: boolean): void {
    this.forceArtifact = enabled;
  }

  /** Append one streamed output chunk without concatenating the full output. */
  async append(chunk: string): Promise<void> {
    if (!chunk) return;
    chunk = this.pendingHighSurrogate + chunk;
    this.pendingHighSurrogate = "";
    const lastCodeUnit = chunk.charCodeAt(chunk.length - 1);
    // Keep split pairs together for UTF-8 writes and JSON wire-byte accounting.
    if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
      this.pendingHighSurrogate = chunk.slice(-1);
      chunk = chunk.slice(0, -1);
    }
    await this.appendCompleteChunk(chunk);
  }

  private async appendCompleteChunk(chunk: string): Promise<void> {
    if (!chunk) return;
    const chunkBytes = byteLength(chunk);
    const nextTotal = this.totalBytes + chunkBytes;
    const chunkWireBytes = toolOutputWireBytes(chunk);
    const shouldStartArtifact = this.forceArtifact || this.totalWireBytes + chunkWireBytes > TOOL_OUTPUT_PREVIEW_BYTES;

    if (shouldStartArtifact && !this.artifactStarted) {
      await this.startArtifact();
      await this.queueArtifactChunk(this.previewSoFar());
    }
    if (this.artifactStarted) {
      await this.queueArtifactChunk(chunk);
    }

    this.totalBytes = nextTotal;
    this.totalWireBytes += chunkWireBytes;
    this.retainPreview(chunk, chunkWireBytes);
  }

  /** Replace retained preview text with a full-text snapshot when it extends the stream. */
  async replaceWith(text: string): Promise<void> {
    this.pendingHighSurrogate = "";
    this.head = "";
    this.headBytes = 0;
    this.tail = "";
    this.tailBytes = 0;
    this.totalBytes = 0;
    this.totalWireBytes = 0;
    this.headComplete = false;
    this.artifactChunks = [];
    this.artifactChunkBytes = 0;
    if (this.artifactStarted && this.artifactPath) {
      await NodeFSPromises.writeFile(this.artifactPath, "", { encoding: "utf8", mode: 0o600 });
    }
    await this.append(text);
  }

  /** Preview retained for small-output deduplication. */
  retainedText(): string {
    return this.previewSoFar();
  }

  /** Current full-output byte count seen by this buffer. */
  totalByteLength(): number {
    return this.totalBytes;
  }

  /** True once the retained preview has dropped middle bytes. */
  isPreviewTruncated(): boolean {
    return this.totalWireBytes > TOOL_OUTPUT_PREVIEW_BYTES;
  }

  /** Return the bounded result for this output. */
  async finalize(fallback = ""): Promise<BoundedToolOutputResult> {
    await this.appendCompleteChunk(this.pendingHighSurrogate);
    this.pendingHighSurrogate = "";
    if (this.totalBytes === 0 && fallback) {
      await this.appendCompleteChunk(fallback);
    }

    const outputTruncated = this.isPreviewTruncated();
    if (outputTruncated) {
      await this.flushArtifactChunks();
    } else if (this.artifactStarted && this.artifactPath) {
      this.artifactChunks = [];
      this.artifactChunkBytes = 0;
      await NodeFSPromises.rm(this.artifactPath, { force: true });
      this.artifactStarted = false;
      this.artifactPath = undefined;
    }
    return {
      output: this.previewSoFar(),
      outputTruncated,
      outputTotalBytes: this.totalBytes,
      ...(outputTruncated && this.artifactPath ? { outputArtifactPath: this.artifactPath } : {}),
    };
  }

  private retainPreview(chunk: string, chunkBytes: number): void {
    if (!this.headComplete) {
      const headPart = takeWirePrefix(chunk, TOOL_OUTPUT_HEAD_BYTES - this.headBytes);
      this.head += headPart.text;
      this.headBytes += headPart.bytes;
      this.headComplete = headPart.units < chunk.length || this.headBytes === TOOL_OUTPUT_HEAD_BYTES;
      const restBytes = chunkBytes - headPart.bytes;
      if (restBytes >= TOOL_OUTPUT_PREVIEW_BYTES - this.headBytes) {
        this.replaceTailWithSuffix(chunk);
      } else if (restBytes > 0) {
        this.appendTail(chunk.slice(headPart.units), restBytes);
      }
      return;
    }
    this.appendTail(chunk, chunkBytes);
  }

  private appendTail(chunk: string, chunkBytes: number): void {
    const capacity = TOOL_OUTPUT_PREVIEW_BYTES - this.headBytes;
    if (chunkBytes >= capacity) {
      this.replaceTailWithSuffix(chunk);
      return;
    }
    this.tail += chunk;
    this.tailBytes += chunkBytes;
    if (this.tailBytes > 2 * capacity) {
      this.replaceTailWithSuffix(this.tail);
    }
  }

  private replaceTailWithSuffix(chunk: string): void {
    const trimmed = takeWireSuffix(chunk, TOOL_OUTPUT_PREVIEW_BYTES - this.headBytes);
    this.tail = trimmed.text;
    this.tailBytes = trimmed.bytes;
  }

  private async startArtifact(): Promise<void> {
    this.artifactPath = resolveToolOutputArtifactPath(this.threadId, this.toolCallId);
    await NodeFSPromises.mkdir(NodePath.dirname(this.artifactPath), { recursive: true, mode: 0o700 });
    await NodeFSPromises.writeFile(this.artifactPath, "", { encoding: "utf8", mode: 0o600 });
    this.artifactStarted = true;
  }

  private async queueArtifactChunk(chunk: string): Promise<void> {
    if (!chunk) return;
    this.artifactChunks.push(chunk);
    this.artifactChunkBytes += byteLength(chunk);
    if (this.artifactChunkBytes >= TOOL_OUTPUT_ARTIFACT_FLUSH_BYTES) {
      await this.flushArtifactChunks();
    }
  }

  private async flushArtifactChunks(): Promise<void> {
    if (!this.artifactPath || this.artifactChunks.length === 0) return;
    await NodeFSPromises.mkdir(NodePath.dirname(this.artifactPath), { recursive: true, mode: 0o700 });
    await NodeFSPromises.appendFile(this.artifactPath, this.artifactChunks.join(""), {
      encoding: "utf8",
      mode: 0o600,
    });
    this.artifactChunks = [];
    this.artifactChunkBytes = 0;
  }

  private previewSoFar(): string {
    if (this.tailBytes > TOOL_OUTPUT_PREVIEW_BYTES - this.headBytes) {
      this.replaceTailWithSuffix(this.tail);
    }
    return this.head + this.tail;
  }
}

/**
 * Remove stale full-output artifacts and empty directories.
 */
export function pruneStaleToolOutputArtifacts(
  now = Date.now(),
  ttlMs = TOOL_OUTPUT_ARTIFACT_TTL_MS,
): number {
  const root = NodePath.join(getMcodeDir(), "artifacts", "tool-output");
  if (!NodeFS.existsSync(root)) return 0;
  const cutoff = now - ttlMs;
  let removed = 0;

  const walk = (dir: string): boolean => {
    let empty = true;
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const path = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (walk(path)) {
          NodeFS.rmSync(path, { recursive: true, force: true });
        } else {
          empty = false;
        }
        continue;
      }
      if (!entry.isFile()) {
        empty = false;
        continue;
      }
      const stat = NodeFS.statSync(path);
      if (stat.mtimeMs < cutoff) {
        NodeFS.rmSync(path, { force: true });
        removed++;
      } else {
        empty = false;
      }
    }
    return empty;
  };

  try {
    walk(root);
  } catch (err) {
    logger.warn("Tool-output artifact cleanup failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return removed;
}

function safeArtifactSegment(value: string, fallback: string): string {
  const trimmed = value.trim();
  if (/^(?=.*[a-zA-Z0-9])[a-zA-Z0-9._-]{1,160}$/.test(trimmed)) return trimmed;
  const hash = NodeCrypto.createHash("sha256").update(trimmed || fallback).digest("hex").slice(0, 24);
  return `${fallback}-${hash}`;
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** UTF-8 size of JSON string content, excluding the surrounding quotes. */
export function toolOutputWireBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), "utf8") - 2;
}

function controlCharacterWireBytes(codePoint: number): number {
  switch (codePoint) {
    case 0x08:
    case 0x0c:
    case 0x0a:
    case 0x0d:
    case 0x09:
      return 2;
    default:
      return 6;
  }
}

function characterWireBytes(codePoint: number): number {
  if (codePoint < 0x20) return controlCharacterWireBytes(codePoint);
  if (codePoint === 0x22 || codePoint === 0x5c) return 2;
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return 6;
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  if (codePoint < 0x10000) return 3;
  return 4;
}

function takeWirePrefix(text: string, maxBytes: number): { text: string; bytes: number; units: number } {
  if (maxBytes <= 0) return { text: "", bytes: 0, units: 0 };
  let bytes = 0;
  let units = 0;
  while (units < text.length) {
    const codePoint = text.codePointAt(units)!;
    const next = characterWireBytes(codePoint);
    if (bytes + next > maxBytes) break;
    bytes += next;
    units += codePoint > 0xffff ? 2 : 1;
  }
  return { text: text.slice(0, units), bytes, units };
}

function takeWireSuffix(text: string, maxBytes: number): { text: string; bytes: number } {
  if (maxBytes <= 0) return { text: "", bytes: 0 };
  let bytes = 0;
  let i = text.length;
  while (i > 0) {
    const code = text.charCodeAt(i - 1);
    const previous = text.charCodeAt(i - 2);
    const width = code >= 0xdc00 && code <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff ? 2 : 1;
    const start = i - width;
    const next = characterWireBytes(text.codePointAt(start)!);
    if (bytes + next > maxBytes) break;
    bytes += next;
    i = start;
  }
  return { text: text.slice(i), bytes };
}
