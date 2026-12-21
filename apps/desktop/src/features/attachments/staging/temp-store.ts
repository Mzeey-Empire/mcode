import * as NodeCrypto from "node:crypto";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { getAttachmentMaxSizeForMime } from "@mcode/contracts/models/attachment-limits";
import { storedAttachmentSuffix } from "@mcode/contracts/models/attachment";

/** Dependencies used by the temporary attachment store. */
export interface TempAttachmentStoreDependencies {
  /** Return Electron's platform-specific temporary directory. */
  readonly getTempDirectory: () => string;
  /** Filesystem write boundary, injectable to exercise disposal during a write. */
  readonly writeFile?: (handle: NodeFSPromises.FileHandle, content: Uint8Array) => Promise<void>;
}

/** Metadata returned after a temporary attachment is written. */
export interface StagedAttachment {
  /** Cryptographically random storage identifier. */
  readonly id: string;
  /** Number of bytes written to the source path. */
  readonly sizeBytes: number;
  /** Generated path containing the staged bytes. */
  readonly sourcePath: string;
}

/** Capability for writing bounded temporary attachments. */
export interface TempAttachmentStore {
  /** Validate and write one attachment into the contained temporary directory. */
  stage(content: Uint8Array, mimeType: string): Promise<StagedAttachment>;
}

/** Temporary store whose admitted writes and created files have one owner. */
export interface OwnedTempAttachmentStore extends TempAttachmentStore {
  /** Stop admission, drain accepted writes, and unlink this store's files. */
  dispose(): Promise<void>;
}

/** Directory name used below Electron's temporary directory. */
export const TEMP_ATTACHMENT_DIRECTORY_NAME = "mcode-attachments";

function resolveContainedPath(directory: string, fileName: string): string {
  const resolvedDirectory = NodePath.resolve(directory);
  const resolvedPath = NodePath.resolve(resolvedDirectory, fileName);
  const relativePath = NodePath.relative(resolvedDirectory, resolvedPath);
  if (NodePath.isAbsolute(relativePath) || relativePath.startsWith("..")) {
    throw new Error("Temporary attachment path escapes its directory");
  }
  return resolvedPath;
}

/** Create a temporary attachment store with generated, contained filenames. */
export function createTempAttachmentStore(
  dependencies: TempAttachmentStoreDependencies,
): OwnedTempAttachmentStore {
  const directory = NodePath.resolve(
    NodePath.join(dependencies.getTempDirectory(), TEMP_ATTACHMENT_DIRECTORY_NAME),
  );

  const ownedPaths = new Set<string>();
  const writes = new Set<Promise<StagedAttachment>>();
  let closed = false;
  let disposal: Promise<void> | undefined;

  async function write(content: Uint8Array, mimeType: string): Promise<StagedAttachment> {
    const maxSize = getAttachmentMaxSizeForMime(mimeType);
    if (content.byteLength > maxSize) {
      throw new Error(
        `Attachment exceeds ${maxSize} byte limit (actual: ${content.byteLength})`,
      );
    }

    await NodeFSPromises.mkdir(directory, { recursive: true });

    const id = NodeCrypto.randomUUID();
    const suffix = storedAttachmentSuffix(mimeType);
    const sourcePath = resolveContainedPath(directory, `${id}${suffix}`);
    const handle = await NodeFSPromises.open(sourcePath, "wx");
    // Exclusive creation proves ownership even if the following write fails partially.
    ownedPaths.add(sourcePath);
    try {
      await (dependencies.writeFile ?? ((file, bytes) => file.writeFile(bytes)))(handle, content);
    } finally {
      await handle.close();
    }

    return {
      id,
      sizeBytes: content.byteLength,
      sourcePath,
    };
  }

  return {
    stage: (content, mimeType) => {
      if (closed) return Promise.reject(new Error("Attachment store is disposed"));
      const pending = write(content, mimeType);
      writes.add(pending);
      return pending.finally(() => writes.delete(pending));
    },
    dispose: () => {
      closed = true;
      disposal ??= (async () => {
        await Promise.allSettled(writes);
        await Promise.all([...ownedPaths].map(async (path) => {
          try {
            await NodeFSPromises.unlink(path);
          } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
          }
          ownedPaths.delete(path);
        }));
      })();
      return disposal;
    },
  };
}
