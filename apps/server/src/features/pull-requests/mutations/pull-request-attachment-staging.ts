import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { Data, Effect, Exit, Fiber, Result, Scope } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { runPullRequestMutation } from "./pull-request-mutation-scope.js";
import {
  PULL_REQUEST_ATTACHMENT_ACCEPTED_TYPES_MESSAGE,
  PULL_REQUEST_ATTACHMENT_CHUNK_BYTES,
  pullRequestAttachmentChunkCount,
  pullRequestAttachmentKind,
  pullRequestAttachmentLimitBytes,
  pullRequestAttachmentLimitMessage,
  type PullRequestAttachmentKind,
  type PullRequestAttachmentPlan,
  type PullRequestStageAttachmentRequest,
  type PullRequestStageAttachmentResult,
} from "@mcode/contracts/pull-request-attachments";

const STAGED_TTL_MS = 2 * 60 * 60_000;
const MAX_STAGED_UPLOADS = 64;
const SIGNATURE_BYTES = 1_024;
const SAFE_NAME_MAX_LENGTH = 100;
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

/** A staged file ready to hand to `gh pr comment --attach`. */
export interface PullRequestStagedFile {
  id: string;
  /** Server-owned path: `<root>/<upload id>/<sanitised name>`. Never derived from client paths. */
  path: string;
  /** Sanitised name, also used as the image's alt text. */
  name: string;
  kind: PullRequestAttachmentKind;
}

interface StagingSession {
  scope: Scope.Closeable;
  directory: string;
  filePath: string;
  name: string;
  kind: PullRequestAttachmentKind;
  extension: string;
  sizeBytes: number;
  count: number;
  nextIndex: number;
  received: number;
  complete: boolean;
  createdAt: number;
}

/** Inputs the staging area cannot decide for itself. */
export interface PullRequestAttachmentStagingOptions {
  /** Server-owned directory that holds every staged upload. */
  root: string;
  /** Reads the owner's plan tier; a failed read must resolve to "free" so the lower limit applies. */
  planFor: (owner: string, signal: AbortSignal) => Promise<PullRequestAttachmentPlan>;
  now?: () => number;
  runner?: BoundaryRunner<never>;
}

class AttachmentStagingFailure extends Data.TaggedError("AttachmentStagingFailure")<{
  readonly cause: unknown;
}> {}

/**
 * Receives comment attachments in frames, validates each against its kind and size limit, and holds them in a
 * server-owned directory until the comment posts. The client's name is reduced to a safe leaf and its path is
 * never read, so nothing a client sends can name a location outside the root.
 */
export class PullRequestAttachmentStaging {
  private readonly sessions = new Map<string, StagingSession>();
  private readonly now: () => number;
  private purgePromise: Promise<void> | null = null;
  private readonly reservations = new Set<string>();
  private readonly expired = new Map<string, { directory: string; cleanup: Promise<void> | null }>();
  private readonly frames = new Map<string, Promise<void>>();
  private readonly scope = Scope.makeUnsafe();
  private readonly runner: BoundaryRunner<never>;
  private disposed = false;

  constructor(private readonly options: PullRequestAttachmentStagingOptions) {
    this.now = options.now ?? Date.now;
    this.runner = options.runner ?? { run: runBoundary, start: startBoundary };
  }

  /** Close this process's handles and staging sessions, preserving other processes' folders. */
  async dispose(): Promise<void> {
    this.disposed = true;
    // The owning runtime stops admitting runner work before it releases this staging area.
    await runBoundary(Scope.close(this.scope, Exit.void));
    await this.sweepExpired();
  }

  /** Accept one frame. The staged file is returned with the last frame; earlier frames return null. */
  async accept(
    request: PullRequestStageAttachmentRequest,
    bytes: Buffer,
    signal?: AbortSignal,
  ): Promise<PullRequestStageAttachmentResult> {
    if (this.disposed) return refused("This attachment upload is no longer open. Add the file again.");
    const previous = this.frames.get(request.uploadId) ?? Promise.resolve();
    const result = previous.then(() => runPullRequestMutation(
      (ownedSignal) => this.acceptFrame(request, bytes, signal ?? ownedSignal), this.runner,
    ));
    const pending = result.then(() => undefined, () => undefined);
    this.frames.set(request.uploadId, pending);
    void pending.then(() => { if (this.frames.get(request.uploadId) === pending) this.frames.delete(request.uploadId); });
    return result;
  }

  private async acceptFrame(request: PullRequestStageAttachmentRequest, bytes: Buffer, signal: AbortSignal): Promise<PullRequestStageAttachmentResult> {
    try {
      if (this.disposed) return refused("This attachment upload is no longer open. Add the file again.");
      const session = request.index === 0
        ? await this.begin(request, signal)
        : this.sessions.get(request.uploadId);
      if (typeof session === "string") return refused(session);
      if (!session) return refused("This attachment upload is no longer open. Add the file again.");
      if (this.disposed) return refused("This attachment upload is no longer open. Add the file again.");
      const problem = await this.append(request, session, bytes);
      if (problem) {
        await this.release([request.uploadId]);
        return refused(problem);
      }
      if (session.received < session.sizeBytes) return { ok: true, attachment: null };
      return await this.finish(request.uploadId, session);
    } catch (error) {
      await this.release([request.uploadId]);
      return { ok: false, error: { code: "remote_unavailable", message: `The attachment could not be saved: ${errorText(error)}` } };
    }
  }

  /** Resolve staged ids to files, or null when any id is unknown, unfinished, or expired. */
  resolve(ids: readonly string[]): PullRequestStagedFile[] | null {
    const files: PullRequestStagedFile[] = [];
    for (const id of ids) {
      const session = this.sessions.get(id);
      if (!session?.complete || this.now() - session.createdAt > STAGED_TTL_MS) return null;
      files.push({ id, path: session.filePath, name: session.name, kind: session.kind });
    }
    return files;
  }

  /** Delete staged files once their comment posted, or when an upload is abandoned. */
  async release(ids: readonly string[]): Promise<void> {
    await Promise.all(ids.map(async (id) => {
      const session = this.sessions.get(id);
      // Cleanup must not turn a posted comment into an error; the TTL sweep and next-start purge retry it.
      if (session) await this.runner.run(Scope.close(session.scope, Exit.void));
    }));
  }

  private async begin(
    request: PullRequestStageAttachmentRequest,
    signal: AbortSignal,
  ): Promise<StagingSession | string> {
    this.reclaimExpired();
    if (this.expired.has(request.uploadId)) {
      await this.sweepExpired();
      return "This attachment upload already exists. Add the file again.";
    }
    if (this.sessions.has(request.uploadId) || this.reservations.has(request.uploadId)) return "This attachment upload already exists. Add the file again.";
    if (this.sessions.size + this.reservations.size >= MAX_STAGED_UPLOADS) return "Too many attachments are waiting to be sent.";
    this.reservations.add(request.uploadId);
    try {
      await this.purgeOrphans();
      await this.sweepExpired();
      const kind = pullRequestAttachmentKind(request.fileName);
      if (!kind) return PULL_REQUEST_ATTACHMENT_ACCEPTED_TYPES_MESSAGE;
      const plan = kind === "video" ? await this.options.planFor(request.owner, signal) : "free";
      if (request.sizeBytes > pullRequestAttachmentLimitBytes(kind, plan)) {
        return pullRequestAttachmentLimitMessage(request.fileName, kind, plan);
      }
      if (request.count !== pullRequestAttachmentChunkCount(request.sizeBytes)) {
        return "The attachment upload does not match its size.";
      }
      const directory = NodePath.join(this.options.root, request.uploadId);
      const extension = request.fileName.slice(request.fileName.lastIndexOf(".") + 1).toLowerCase();
      const name = safeFileName(request.fileName, extension);
      const session: StagingSession = {
        scope: Scope.forkUnsafe(this.scope),
        directory,
        filePath: NodePath.join(directory, name),
        name,
        kind,
        extension,
        sizeBytes: request.sizeBytes,
        count: request.count,
        nextIndex: 0,
        received: 0,
        complete: false,
        createdAt: this.now(),
      };
      const acquired = await this.runner.run(Effect.result(Effect.acquireRelease(
        Effect.tryPromise({
          try: async () => {
            if (this.disposed) throw new Error("Attachment staging is closed.");
            await NodeFSPromises.mkdir(directory, { recursive: true });
            this.sessions.set(request.uploadId, session);
            return session;
          },
          catch: (cause) => new AttachmentStagingFailure({ cause }),
        }),
        (owned) => Effect.promise(async () => {
          if (this.sessions.get(request.uploadId) !== owned) return;
          this.sessions.delete(request.uploadId);
          await NodeFSPromises.rm(owned.directory, { recursive: true, force: true }).catch(() => undefined);
        }),
      ).pipe(Scope.provide(session.scope))));
      if (Result.isFailure(acquired)) throw acquired.failure.cause;
      return session;
    } finally {
      this.reservations.delete(request.uploadId);
    }
  }

  private async append(
    request: PullRequestStageAttachmentRequest,
    session: StagingSession,
    bytes: Buffer,
  ): Promise<string | null> {
    if (session.complete || request.index !== session.nextIndex) return "The attachment arrived out of order. Add the file again.";
    if (bytes.byteLength === 0 || bytes.byteLength > PULL_REQUEST_ATTACHMENT_CHUNK_BYTES) return "The attachment frame has an unexpected size.";
    if (session.received + bytes.byteLength > session.sizeBytes) return "The attachment is larger than it declared.";
    await NodeFSPromises.appendFile(session.filePath, bytes);
    session.received += bytes.byteLength;
    session.nextIndex += 1;
    return null;
  }

  private async finish(id: string, session: StagingSession): Promise<PullRequestStageAttachmentResult> {
    const read = Effect.scoped(Effect.gen(function* () {
      const handle = yield* Effect.acquireRelease(
        Effect.tryPromise({ try: () => NodeFSPromises.open(session.filePath, "r"), catch: (cause) => new AttachmentStagingFailure({ cause }) }),
        (owned) => Effect.promise(() => owned.close()),
      );
      const buffer = Buffer.alloc(SIGNATURE_BYTES);
      const { bytesRead } = yield* Effect.tryPromise({
        try: () => handle.read(buffer, 0, SIGNATURE_BYTES, 0),
        catch: (cause) => new AttachmentStagingFailure({ cause }),
      });
      return buffer.subarray(0, bytesRead);
    }));
    const result = await this.runner.run(Effect.forkIn(Effect.result(read), session.scope, { startImmediately: true }).pipe(Effect.flatMap(Fiber.join)));
    if (Result.isFailure(result)) throw result.failure.cause;
    const head = result.success;
    if (!matchesSignature(session.extension, head)) {
      await this.release([id]);
      return refused(`${session.name} is not a valid .${session.extension} file.`);
    }
    session.complete = true;
    return { ok: true, attachment: { id, name: session.name, kind: session.kind, sizeBytes: session.sizeBytes } };
  }

  /** Other processes share this root, so preserve folders within the staging lifetime. */
  private purgeOrphans(): Promise<void> {
    // A failed cleanup must not refuse every later upload until restart, so the next upload retries it.
    this.purgePromise ??= this.removeStaleFolders().catch((error: unknown) => {
      this.purgePromise = null;
      throw error;
    });
    return this.purgePromise;
  }

  private async removeStaleFolders(): Promise<void> {
    await NodeFSPromises.mkdir(this.options.root, { recursive: true });
    const entries = await NodeFSPromises.readdir(this.options.root, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const directory = NodePath.join(this.options.root, entry.name);
      // Another build sharing this root may remove a folder between the listing and this read.
      const stat = await NodeFSPromises.stat(directory).catch(() => null);
      if (stat && this.now() - stat.mtimeMs > STAGED_TTL_MS) await NodeFSPromises.rm(directory, { recursive: true, force: true });
    }
  }

  private reclaimExpired(): void {
    for (const [id, session] of this.sessions) {
      if (this.now() - session.createdAt <= STAGED_TTL_MS) continue;
      this.sessions.delete(id);
      this.runner.start(Scope.close(session.scope, Exit.void));
      this.expired.set(id, { directory: session.directory, cleanup: null });
    }
  }

  private async sweepExpired(): Promise<void> {
    await Promise.all([...this.expired].map(([id, entry]) => {
      // Share deletion so a second sweeper cannot remove a replacement upload's folder. A folder that cannot be
      // deleted yet, such as one Windows still holds open, keeps only its own id refused and is retried by the next
      // upload, so it never refuses other uploads.
      entry.cleanup ??= NodeFSPromises.rm(entry.directory, { recursive: true, force: true }).then(() => {
        this.expired.delete(id);
      }, () => {
        entry.cleanup = null;
      });
      return entry.cleanup;
    }));
  }
}

function refused(message: string): PullRequestStageAttachmentResult {
  return { ok: false, error: { code: "invalid_input", message } };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : "unknown error";
}

/**
 * Reduce a client file name to a leaf of letters, digits, dot, dash, underscore, and space. Path separators,
 * `#` (which `gh --attach` reads as the alt text separator), and control characters never reach the disk.
 */
export function safeFileName(fileName: string, extension: string): string {
  const leaf = fileName.split(/[\\/]/).pop() ?? "";
  const stem = leaf.slice(0, Math.max(0, leaf.length - extension.length - 1)) || "attachment";
  const cleaned = stem.replace(/[^A-Za-z0-9._ -]+/g, "_").replace(/^[. ]+/, "").trim().slice(0, SAFE_NAME_MAX_LENGTH) || "attachment";
  // A Windows device name stays a device with any extension, so `CON.png` would open the console, not a file.
  const safeStem = WINDOWS_DEVICE_NAME.test(cleaned) ? `_${cleaned}` : cleaned;
  return `${safeStem}.${extension}`;
}

const startsWith = (head: Buffer, bytes: readonly number[], offset = 0): boolean =>
  bytes.every((byte, index) => head[offset + index] === byte);

/** Check the file's first bytes against its extension, so a renamed file of another type is refused. */
function matchesSignature(extension: string, head: Buffer): boolean {
  switch (extension) {
    case "png":
      return startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "jpg":
    case "jpeg":
      return startsWith(head, [0xff, 0xd8, 0xff]);
    case "gif":
      return head.subarray(0, 6).toString("latin1").startsWith("GIF8");
    case "svg":
      return head.toString("utf8").toLowerCase().includes("<svg");
    case "mp4":
    case "mov":
      return head.subarray(4, 8).toString("latin1") === "ftyp";
    case "webm":
      return startsWith(head, [0x1a, 0x45, 0xdf, 0xa3]);
    default:
      return false;
  }
}
