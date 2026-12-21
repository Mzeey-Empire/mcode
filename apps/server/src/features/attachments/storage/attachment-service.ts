/**
 * Attachment persistence service.
 * Handles copying, validating, and storing file attachments for threads.
 * Extracted from the attachment handling in apps/desktop/src/main/app-state.ts.
 */

import { Effect, Exit } from "effect";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { getMcodeDir, logger } from "@mcode/shared";
import { DraftImageMissingError } from "./draft-image-missing-error.js";
import { AttachmentStorageError, attachmentFileOperation, attachmentOperation, runAttachmentEffect } from "./attachment-effects.js";
import type { AttachmentMeta, StoredAttachment } from "@mcode/contracts/models/attachment";
import type { StagedDraftImage } from "@mcode/contracts/models/next-message-draft";
import { StagedDraftImageSchema } from "@mcode/contracts/models/next-message-draft";
import { getAttachmentMaxSizeForMime } from "@mcode/contracts/models/attachment-limits";
import { isVirtualBrowserContextAttachment, MCODE_BROWSER_CONTEXT_ATTACHMENT_MIME, shouldPersistAttachmentWithoutFile, storedAttachmentSuffix } from "@mcode/contracts/models/attachment";

const MAX_GENERATED_IMAGE_SIZE = 16 * 1024 * 1024;

/**
 * Pattern matching safe attachment IDs: alphanumerics, hyphens, and underscores only.
 * Prevents path traversal via crafted IDs containing `../` or other special characters.
 */
const SAFE_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

export { DraftImageMissingError };

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function attachmentExistsEffect(path: string) {
  return attachmentFileOperation(() => NodeFSPromises.access(path)).pipe(
    Effect.as(true),
    Effect.catchIf((error) => isMissingFile(error.cause), () => Effect.succeed(false)),
  );
}

function isMcodeTempFile(sourcePath: string): boolean {
  return [
    NodePath.join(getMcodeDir(), "temp", "attachments"),
    NodePath.join(NodeOS.tmpdir(), "mcode-attachments"),
  ].some((directory) => {
    const relative = NodePath.relative(directory, NodePath.resolve(sourcePath));
    return relative !== "" && !relative.startsWith("..") && !NodePath.isAbsolute(relative);
  });
}

/** Return the stored MIME type for supported image file extensions. */
export function imageMimeTypeFromPath(filePath: string): string | null {
  const ext = NodePath.extname(filePath).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".png") return "image/png";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  return null;
}

/** Resolve the base directory for attachment storage. */
function getAttachmentsDir(): string {
  return NodePath.join(getMcodeDir(), "attachments");
}

function assertSafeId(kind: string, value: string): void {
  if (!SAFE_ID_PATTERN.test(value)) {
    throw new Error(
      `Invalid ${kind}: ${value}. Only alphanumerics, hyphens, and underscores are allowed.`,
    );
  }
}

function resolveStoredAttachmentPath(baseDir: string, id: string, mimeType: string): string {
  const ext = storedAttachmentSuffix(mimeType);
  if (!ext) throw new Error(`Unsupported attachment MIME type: ${mimeType}`);
  const destPath = NodePath.resolve(baseDir, `${id}${ext}`);
  const rel = NodePath.relative(baseDir, destPath);
  if (rel.startsWith("..") || NodePath.resolve(baseDir, rel) !== destPath) {
    throw new Error(`Attachment path escapes thread directory: ${id}`);
  }
  return destPath;
}

function displayNameFromPath(filePath: string): string {
  const name = NodePath.basename(filePath).replace(/[\x00-\x1f\x7f]/g, "").trim();
  return name.length > 0 ? name : "generated-image";
}

function removeCreatedFiles(paths: readonly string[]) {
  return Effect.forEach(paths, (path) => attachmentFileOperation(() => NodeFSPromises.rm(path, { force: true })), { discard: true });
}

/** Persists and reads file attachments for agent threads. */
export class AttachmentService {
  private readonly draftLeases = new Map<string, number>();

  /** Copy an image into durable draft storage, preserving its metadata across restarts. */
  stageDraft(threadId: string, attachment: AttachmentMeta): Promise<StagedDraftImage> {
    return runAttachmentEffect(this.stageDraftEffect(threadId, attachment));
  }

  /** Stage an image with rollback owned by this operation, including on interruption. */
  stageDraftEffect(threadId: string, attachment: AttachmentMeta) {
    return Effect.suspend(() => {
      const created: string[] = [];
      return Effect.gen(function* () {
        const { stagingId, directory, destination } = yield* attachmentOperation(() => {
          assertSafeId("thread ID", threadId);
          const stagingId = NodeCrypto.randomUUID();
          const directory = NodePath.join(getAttachmentsDir(), threadId, "draft");
          const destination = resolveStoredAttachmentPath(directory, stagingId, attachment.mimeType);
          if (!imageMimeTypeFromPath(destination)) throw new Error("Draft attachments must be images");
          return { stagingId, directory, destination };
        });
        const stat = yield* attachmentFileOperation(() => NodeFSPromises.stat(attachment.sourcePath));
        yield* attachmentOperation(() => {
          if (!stat.isFile()) throw new Error("Draft image source is not a file");
          if (stat.size > getAttachmentMaxSizeForMime(attachment.mimeType)) throw new Error("Draft image exceeds attachment size limit");
        });
        const image: StagedDraftImage = { stagingId, name: attachment.name, mimeType: attachment.mimeType, sizeBytes: stat.size };
        yield* attachmentFileOperation(() => NodeFSPromises.mkdir(directory, { recursive: true }));
        const metadataPath = NodePath.join(directory, `${stagingId}.json`);
        created.push(destination, metadataPath);
        yield* attachmentFileOperation(() => NodeFSPromises.copyFile(attachment.sourcePath, destination));
        // Retention ages a staged file from staging time; copyFile keeps the source mtime on some platforms.
        const stagedAt = new Date();
        yield* attachmentFileOperation(() => NodeFSPromises.utimes(destination, stagedAt, stagedAt));
        yield* attachmentFileOperation(() => NodeFSPromises.writeFile(metadataPath, JSON.stringify(image)));
        if (isMcodeTempFile(attachment.sourcePath)) {
          yield* attachmentFileOperation(() => NodeFSPromises.rm(attachment.sourcePath, { force: true }));
        }
        return image;
      }).pipe(Effect.onExit((exit) => Exit.isFailure(exit) ? removeCreatedFiles(created) : Effect.void));
    });
  }

  /** Lease images before admission reads them. Releasing a lease never removes files. */
  leaseDraftImages(threadId: string, stagingIds: readonly string[]): () => void {
    assertSafeId("thread ID", threadId);
    for (const id of stagingIds) assertSafeId("staging ID", id);
    const keys = [...new Set(stagingIds)].map((id) => `${threadId}/${id}`);
    for (const key of keys) this.draftLeases.set(key, (this.draftLeases.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const key of keys) {
        const remaining = (this.draftLeases.get(key) ?? 1) - 1;
        if (remaining === 0) this.draftLeases.delete(key);
        else this.draftLeases.set(key, remaining);
      }
    };
  }

  /**
   * Copy leased draft images to message attachments, rolling back partial copies. The staging id is
   * the attachment id, so a copy that overwrote an admitted message's file is never rolled back.
   * `reused` names the images whose file already existed; the caller must not delete those when its own admission fails.
   */
  persistDraftImages(
    threadId: string,
    stagingIds: readonly string[],
  ): Promise<Awaited<ReturnType<AttachmentService["persist"]>> & { readonly reused: readonly string[] }> {
    return runAttachmentEffect(this.persistDraftImagesEffect(threadId, stagingIds));
  }

  /** Persist leased drafts while preserving files already used by admitted messages. */
  persistDraftImagesEffect(threadId: string, stagingIds: readonly string[]) {
    const service = this;
    return Effect.suspend(() => {
      const stored: StoredAttachment[] = [];
      const persisted: AttachmentMeta[] = [];
      const created: string[] = [];
      const reused: string[] = [];
      return Effect.gen(function* () {
        for (const stagingId of new Set(stagingIds)) {
          yield* attachmentOperation(() => {
            assertSafeId("staging ID", stagingId);
            if (!service.draftLeases.has(`${threadId}/${stagingId}`)) throw new Error("Draft image must be leased before reading");
          });
          const attachment = yield* service.readDraftImageEffect(threadId, stagingId);
          const destination = yield* attachmentOperation(() =>
            resolveStoredAttachmentPath(NodePath.join(getAttachmentsDir(), threadId), stagingId, attachment.mimeType));
          const existed = yield* attachmentExistsEffect(destination);
          if (!existed) created.push(destination);
          const result = yield* service.persistEffect(threadId, [attachment]).pipe(Effect.catch((error) =>
            Effect.gen(function* () {
              const exists = yield* attachmentExistsEffect(attachment.sourcePath);
              if (!exists) return yield* Effect.fail(new AttachmentStorageError({ cause: new DraftImageMissingError(stagingId) }));
              return yield* Effect.fail(error);
            }),
          ));
          stored.push(...result.stored);
          persisted.push(...result.persisted);
          if (existed) reused.push(stagingId);
        }
        return { stored, persisted, reused };
      }).pipe(Effect.onExit((exit) => Exit.isFailure(exit) ? removeCreatedFiles(created) : Effect.void));
    });
  }

  private readDraftImageEffect(threadId: string, stagingId: string) {
    return Effect.gen(function* () {
      const directory = NodePath.join(getAttachmentsDir(), threadId, "draft");
      const json = yield* attachmentFileOperation(() => NodeFSPromises.readFile(NodePath.join(directory, `${stagingId}.json`), "utf8"));
      const { image, sourcePath } = yield* attachmentOperation(() => {
        const image = StagedDraftImageSchema().parse(JSON.parse(json));
        return { image, sourcePath: resolveStoredAttachmentPath(directory, stagingId, image.mimeType) };
      });
      yield* attachmentFileOperation(() => NodeFSPromises.access(sourcePath));
      // Keep the staging id so Browser note bundles can name the snapshot before Send.
      return { id: stagingId, name: image.name, mimeType: image.mimeType, sizeBytes: image.sizeBytes, sourcePath };
    }).pipe(Effect.mapError((error) => isMissingFile(error.cause)
      ? new AttachmentStorageError({ cause: new DraftImageMissingError(stagingId) })
      : error));
  }

  /** Remove draft files older than thirty days, without racing an admission lease. */
  removeExpiredDraftImages(now: () => number = Date.now): number {
    const root = getAttachmentsDir();
    if (!NodeFS.existsSync(root)) return 0;
    const cutoff = now() - 30 * 24 * 60 * 60 * 1000;
    let removed = 0;
    for (const thread of NodeFS.readdirSync(root, { withFileTypes: true })) {
      if (!thread.isDirectory()) continue;
      removed += this.sweepDraftDirectory(thread.name, cutoff);
    }
    return removed;
  }

  private sweepDraftDirectory(threadId: string, cutoff: number): number {
    const directory = NodePath.join(getAttachmentsDir(), threadId, "draft");
    if (!NodeFS.existsSync(directory) || NodeFS.lstatSync(directory).isSymbolicLink()) return 0;
    let removed = 0;
    for (const file of NodeFS.readdirSync(directory, { withFileTypes: true })) {
      if (!file.isFile()) continue;
      const stagingId = NodePath.parse(file.name).name;
      if (this.draftLeases.has(`${threadId}/${stagingId}`)) continue;
      const path = NodePath.join(directory, file.name);
      if (NodeFS.statSync(path).mtimeMs >= cutoff) continue;
      NodeFS.unlinkSync(path);
      if (!file.name.endsWith(".json")) removed++;
    }
    return removed;
  }

  /**
   * Rebuild outbound attachment metadata from Mcode-owned stored files for an explicit Retry. Each copy gets a
   * new id, unless `keepIds` says the retry reuses the original message and so its stored attachment rows.
   */
  async prepareRetryAttachments(
    threadId: string,
    attachments: readonly StoredAttachment[],
    options: { readonly keepIds?: boolean } = {},
  ): Promise<AttachmentMeta[]> {
    assertSafeId("thread ID", threadId);
    const baseDir = NodePath.join(getAttachmentsDir(), threadId);
    const prepared: AttachmentMeta[] = [];
    for (const attachment of attachments) {
      assertSafeId("attachment ID", attachment.id);
      if (shouldPersistAttachmentWithoutFile({ ...attachment, sourcePath: "" })) {
        prepared.push({ ...attachment, id: options.keepIds ? attachment.id : NodeCrypto.randomUUID(), sourcePath: "" });
        continue;
      }
      const sourcePath = resolveStoredAttachmentPath(baseDir, attachment.id, attachment.mimeType);
      const stat = await NodeFSPromises.stat(sourcePath).catch((error: unknown) => {
        if (isMissingFile(error)) return null;
        throw error;
      });
      if (!stat?.isFile()) {
        throw new Error(`Stored attachment file not found: ${attachment.id}`);
      }
      prepared.push({ ...attachment, id: options.keepIds ? attachment.id : NodeCrypto.randomUUID(), sourcePath });
    }
    return prepared;
  }

  /**
   * Copy and validate attachments for a thread.
   * Returns both stored metadata (for DB) and persisted metadata (with new paths).
   */
  persist(
    threadId: string,
    attachments: AttachmentMeta[],
  ): Promise<{
    stored: StoredAttachment[];
    persisted: AttachmentMeta[];
  }> {
    return runAttachmentEffect(this.persistEffect(threadId, attachments));
  }

  /** Copy attachments with rollback of newly created files after failure or interruption. */
  persistEffect(threadId: string, attachments: AttachmentMeta[]) {
    const service = this;
    return Effect.gen(function* () {
      if (attachments.length === 0) return { stored: [], persisted: [] };
      const baseDir = yield* attachmentOperation(() => {
        assertSafeId("thread ID", threadId);
        return NodePath.join(getAttachmentsDir(), threadId);
      });
      yield* attachmentFileOperation(() => NodeFSPromises.mkdir(baseDir, { recursive: true }));
      const stored: StoredAttachment[] = [];
      const persisted: AttachmentMeta[] = [];
      const copies: { source: string; pending: string; destination: string; existed: boolean }[] = [];
      const created: string[] = [];
      let pendingDir: string | undefined;
      yield* Effect.gen(function* () {
        // Interruption must wait until the acquired path belongs to the cleanup finalizer.
        const directory = yield* Effect.gen(function* () {
          const directory = yield* attachmentFileOperation(() => NodeFSPromises.mkdtemp(NodePath.join(baseDir, ".pending-")));
          pendingDir = directory;
          return directory;
        }).pipe(Effect.uninterruptible);
        for (const att of attachments) {
          if (shouldPersistAttachmentWithoutFile(att)) {
            yield* attachmentOperation(() => assertSafeId("attachment ID", att.id));
            const mime = isVirtualBrowserContextAttachment(att.mimeType)
              ? att.mimeType.trim()
              : MCODE_BROWSER_CONTEXT_ATTACHMENT_MIME;
            stored.push({ id: att.id, name: att.name, mimeType: mime, sizeBytes: 0 });
            continue;
          }

          const pending = NodePath.join(directory, String(copies.length));
          const result = yield* service.copyAttachmentEffect(baseDir, att, pending);
          const destination = result.persisted.sourcePath;
          const existed = yield* attachmentExistsEffect(destination);
          copies.push({ source: att.sourcePath, pending, destination, existed });
          stored.push(result.stored);
          persisted.push(result.persisted);
        }

        // Earlier message files must stay intact if any source copy fails.
        for (const copy of copies) {
          yield* Effect.gen(function* () {
            yield* attachmentFileOperation(() => NodeFSPromises.rename(copy.pending, copy.destination));
            if (!copy.existed) created.push(copy.destination);
          }).pipe(Effect.uninterruptible);
        }
      }).pipe(
        Effect.onExit((exit) => Exit.isFailure(exit) ? removeCreatedFiles(created) : Effect.void),
        Effect.onExit(() => {
          const directory = pendingDir;
          return directory
            ? attachmentFileOperation(() => NodeFSPromises.rm(directory, { recursive: true, force: true }))
            : Effect.void;
        }),
      );

      // Published copies are final, so source cleanup cannot roll them back.
      for (const copy of copies) yield* service.removeTemporarySourceEffect(copy.source);
      return { stored, persisted };
    });
  }

  private copyAttachmentEffect(baseDir: string, attachment: AttachmentMeta, pending: string) {
    return Effect.gen(function* () {
      const stat = yield* attachmentFileOperation(() => NodeFSPromises.stat(attachment.sourcePath)).pipe(
        Effect.catchIf((error) => isMissingFile(error.cause), () => Effect.succeed(null)),
      );
      const { destination, actualSize } = yield* attachmentOperation(() => {
        if (!stat) throw new Error(`Attachment file not found: ${attachment.sourcePath}`);
        const maxSize = getAttachmentMaxSizeForMime(attachment.mimeType);
        if (stat.size > maxSize) {
          throw new Error(`Attachment "${attachment.name}" exceeds ${maxSize} byte limit (actual: ${stat.size})`);
        }
        assertSafeId("attachment ID", attachment.id);
        return {
          destination: resolveStoredAttachmentPath(baseDir, attachment.id, attachment.mimeType),
          actualSize: stat.size,
        };
      });
      yield* attachmentFileOperation(() => NodeFSPromises.copyFile(attachment.sourcePath, pending));
      return {
        stored: { id: attachment.id, name: attachment.name, mimeType: attachment.mimeType, sizeBytes: actualSize },
        persisted: { ...attachment, sourcePath: destination, sizeBytes: actualSize },
      };
    });
  }

  private removeTemporarySourceEffect(source: string) {
    const tempDir = NodePath.resolve(getMcodeDir(), "temp", "attachments");
    const tempRel = NodePath.relative(tempDir, NodePath.resolve(source));
    if (tempRel.startsWith("..") || NodePath.resolve(tempDir, tempRel).includes("..")) return Effect.void;
    return attachmentFileOperation(() => NodeFSPromises.unlink(source)).pipe(Effect.catch((error) =>
      Effect.sync(() => {
        if (!isMissingFile(error.cause)) {
          logger.warn("Attachment temporary source was not removed", {
            source,
            error: error.cause instanceof Error ? error.cause.message : String(error.cause),
          });
        }
      }),
    ));
  }

  /** Remove only the Mcode-owned files for the specified stored attachments. */
  removeStoredAttachments(threadId: string, attachments: readonly StoredAttachment[]): Promise<void> {
    return runAttachmentEffect(this.removeStoredAttachmentsEffect(threadId, attachments));
  }

  /** Remove stored files without changing the synchronous thread-removal API. */
  removeStoredAttachmentsEffect(threadId: string, attachments: readonly StoredAttachment[]) {
    return Effect.gen(function* () {
      const baseDir = yield* attachmentOperation(() => {
        assertSafeId("thread ID", threadId);
        return NodePath.join(getAttachmentsDir(), threadId);
      });
      yield* Effect.forEach(attachments, (attachment) => Effect.gen(function* () {
        yield* attachmentOperation(() => assertSafeId("attachment ID", attachment.id));
        if (shouldPersistAttachmentWithoutFile({ ...attachment, sourcePath: "" })) return;
        const storedPath = yield* attachmentOperation(() => resolveStoredAttachmentPath(baseDir, attachment.id, attachment.mimeType));
        yield* attachmentFileOperation(() => NodeFSPromises.unlink(storedPath)).pipe(Effect.catchIf((error) => isMissingFile(error.cause), () => Effect.void));
      }), { concurrency: "unbounded", discard: true });
    });
  }

  /** Copy a Codex-generated image into Mcode-managed attachment storage. */
  persistGeneratedImageFromPath(threadId: string, sourcePath: string): StoredAttachment {
    assertSafeId("thread ID", threadId);

    const mimeType = imageMimeTypeFromPath(sourcePath);
    if (!mimeType) {
      throw new Error("Generated image has an unsupported file extension");
    }
    if (!NodeFS.existsSync(sourcePath)) {
      throw new Error("Generated image file not found");
    }

    const stat = NodeFS.statSync(sourcePath);
    if (!stat.isFile()) {
      throw new Error("Generated image source is not a file");
    }
    if (stat.size > MAX_GENERATED_IMAGE_SIZE) {
      throw new Error(
        `Generated image exceeds ${MAX_GENERATED_IMAGE_SIZE} byte limit (actual: ${stat.size})`,
      );
    }

    const id = NodeCrypto.randomUUID();
    const baseDir = NodePath.join(getAttachmentsDir(), threadId);
    NodeFS.mkdirSync(baseDir, { recursive: true });
    const destPath = resolveStoredAttachmentPath(baseDir, id, mimeType);
    NodeFS.copyFileSync(sourcePath, destPath);

    return {
      id,
      name: displayNameFromPath(sourcePath),
      mimeType,
      sizeBytes: stat.size,
    };
  }

  /** Remove all attachments for a thread from disk. */
  removeForThread(threadId: string): void {
    // Validate threadId to prevent path traversal via crafted IDs like "../"
    if (!SAFE_ID_PATTERN.test(threadId)) {
      throw new Error(
        `Invalid thread ID: ${threadId}. Only alphanumerics, hyphens, and underscores are allowed.`,
      );
    }

    const attachmentsBase = getAttachmentsDir();
    const dir = NodePath.resolve(attachmentsBase, threadId);

    // Verify the resolved path stays within the attachments directory
    const rel = NodePath.relative(attachmentsBase, dir);
    if (rel.startsWith("..") || NodePath.resolve(attachmentsBase, rel) !== dir) {
      throw new Error(`Thread attachment path escapes attachments directory: ${threadId}`);
    }

    if (NodeFS.existsSync(dir)) {
      try {
        NodeFS.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Non-fatal
      }
    }
  }
}
