import { app, clipboard, ipcMain, protocol } from "electron";
import * as NodePath from "node:path";
import type * as NodeFS from "node:fs";
import { Context, Data, Effect, Layer, Scope } from "effect";
import { getMcodeDir } from "@mcode/shared";
import type { BoundaryRunner } from "@mcode/shared/effect";
import type { ClipboardIpc, ClipboardReader } from "./clipboard/handlers.js";
import { createClipboardHandlers, READ_CLIPBOARD_IMAGE_CHANNEL, SAVE_CLIPBOARD_FILE_CHANNEL } from "./clipboard/handlers.js";
import type { AttachmentProtocolRegistry } from "./protocol/handler.js";
import { ATTACHMENT_PROTOCOL_SCHEME, createAttachmentProtocolHandler } from "./protocol/handler.js";
import {
  createStagedDraftImageReader,
  READ_STAGED_DRAFT_IMAGE_CHANNEL,
} from "./staging/draft-image-reader.js";
import {
  createTempAttachmentStore,
  type TempAttachmentStoreDependencies,
} from "./staging/temp-store.js";

/** Dependencies supplied by the desktop composition root for Attachments. */
export interface AttachmentsFeatureDependencies {
  /** IPC registry used to expose clipboard channels. */
  readonly ipc?: ClipboardIpc & { removeHandler(channel: string): void };
  /** Native clipboard implementation. */
  readonly clipboard?: ClipboardReader;
  /** Filesystem write boundary for scope lifetime tests. */
  readonly writeFile?: TempAttachmentStoreDependencies["writeFile"];
  /** Return Electron's platform-specific temporary directory. */
  readonly getTempDirectory?: () => string;
  /** Clock used by clipboard image metadata. */
  readonly now?: () => number;
  /** Protocol registry used to serve durable attachments. */
  readonly protocol?: AttachmentProtocolRegistry & { unhandle(scheme: string): void };
  /** Root directory that contains durable thread attachment directories. */
  readonly attachmentsDirectory?: string;
  /** Native stream creation boundary. */
  readonly createReadStream?: typeof import("node:fs").createReadStream;
}

/** Expected attachment failure, interpreted at the IPC or protocol boundary. */
export class AttachmentFailed extends Data.TaggedError("AttachmentFailed")<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

/** Owns attachment staging, IPC registrations and protocol response bodies. */
export class DesktopAttachments extends Context.Service<DesktopAttachments, {
  /** Register ready-only Electron resources through the existing main runner. */
  readonly register: (runner: BoundaryRunner<DesktopAttachments>) => Effect.Effect<void>;
}>()("@mcode/desktop/Attachments") {}

/** Build attachment ownership beside desktop server supervision in the main scope. */
export function makeDesktopAttachmentsLayer(dependencies: AttachmentsFeatureDependencies = {}) {
  return Layer.effect(DesktopAttachments)(Effect.gen(function* () {
    const scope = yield* Effect.scope;
    return {
      register: (runner: BoundaryRunner<DesktopAttachments>) => Effect.gen(function* () {
        const ipc = dependencies.ipc ?? ipcMain;
        const registry = dependencies.protocol ?? protocol;
        const tempStore = createTempAttachmentStore({
          getTempDirectory: dependencies.getTempDirectory ?? (() => app.getPath("temp")),
          writeFile: dependencies.writeFile,
        });
        const pending = new Set<Promise<unknown>>();
        const streams = new Map<NodeFS.ReadStream, Promise<void>>();
        let accepting = true;
        const handlers = createClipboardHandlers({
          clipboard: dependencies.clipboard ?? clipboard,
          tempStore,
          now: dependencies.now ?? Date.now,
        });
        const attachmentsDirectory = dependencies.attachmentsDirectory ?? NodePath.join(getMcodeDir(), "attachments");
        const readStagedDraftImage = createStagedDraftImageReader(attachmentsDirectory);
        async function invoke<A>(
          operation: string,
          work: () => Promise<A>,
          onFailure: (failure: AttachmentFailed) => A = ({ cause }) => { throw cause; },
        ): Promise<A> {
          const result = await runner.run(Effect.tryPromise({
            try: () => {
              if (!accepting) throw new Error("Attachments are disposed");
              const promise = work();
              pending.add(promise);
              return promise.finally(() => pending.delete(promise));
            },
            catch: (cause) => new AttachmentFailed({ operation, cause }),
          }).pipe(Effect.match({
            onFailure: (failure): { ok: false; failure: AttachmentFailed } => ({ ok: false, failure }),
            onSuccess: (value): { ok: true; value: A } => ({ ok: true, value }),
          })));
          if (!result.ok) return onFailure(result.failure);
          return result.value;
        }
        yield* Effect.addFinalizer(() => Effect.promise(async () => {
          await Promise.allSettled(pending);
          const closing = [...streams].map(([stream, closed]) => {
            stream.destroy();
            return closed;
          });
          await Promise.all([...closing, tempStore.dispose()]);
        }));
        const protocolHandler = createAttachmentProtocolHandler({
          attachmentsDirectory,
          createReadStream: dependencies.createReadStream,
          ownStream: (stream) => {
            const closed = new Promise<void>((resolve) => stream.once("close", () => {
              streams.delete(stream);
              resolve();
            }));
            streams.set(stream, closed);
          },
        });
        for (const [channel, handler] of [
          [READ_CLIPBOARD_IMAGE_CHANNEL, () => invoke("read-clipboard-image", () => handlers.readClipboardImage())],
          [SAVE_CLIPBOARD_FILE_CHANNEL, (_event: unknown, buffer: unknown, mimeType: unknown, fileName: unknown) => invoke("save-clipboard-file", () => handlers.saveClipboardFile(buffer, mimeType, fileName))],
          [READ_STAGED_DRAFT_IMAGE_CHANNEL, (_event: unknown, threadId: unknown, stagingId: unknown) => invoke("read-staged-draft-image", () => readStagedDraftImage(threadId, stagingId))],
        ] satisfies [string, (event: unknown, ...args: unknown[]) => unknown][]) {
          yield* Effect.acquireRelease(
            Effect.sync(() => ipc.handle(channel, handler)),
            () => Effect.sync(() => ipc.removeHandler(channel)),
          );
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => registry.handle(ATTACHMENT_PROTOCOL_SCHEME, (request) =>
            invoke("protocol", () => protocolHandler(request), () => new Response("Not found", { status: 404 })))),
          () => Effect.sync(() => registry.unhandle(ATTACHMENT_PROTOCOL_SCHEME)),
        );
        // Finalizers run in reverse order: close admission before removing registrations or draining I/O.
        yield* Effect.addFinalizer(() => Effect.sync(() => { accepting = false; }));
      }).pipe(Effect.provideService(Scope.Scope, scope)),
    };
  }));
}

/** Default attachment layer; native registrations wait until Electron is ready. */
export const DesktopAttachmentsLive = makeDesktopAttachmentsLayer();

export {
  createClipboardHandlers,
  registerClipboardHandlers,
  READ_CLIPBOARD_IMAGE_CHANNEL,
  SAVE_CLIPBOARD_FILE_CHANNEL,
  CLIPBOARD_MIME_TYPE_MAX_LENGTH,
  CLIPBOARD_FILE_NAME_MAX_LENGTH,
} from "./clipboard/handlers.js";
export type {
  ClipboardHandlers,
  ClipboardHandlerDependencies,
  ClipboardIpc,
  ClipboardImage,
  ClipboardReader,
} from "./clipboard/handlers.js";
export {
  createStagedDraftImageReader,
  READ_STAGED_DRAFT_IMAGE_CHANNEL,
} from "./staging/draft-image-reader.js";
export type { StagedDraftImageReader } from "./staging/draft-image-reader.js";
export {
  createTempAttachmentStore,
  TEMP_ATTACHMENT_DIRECTORY_NAME,
} from "./staging/temp-store.js";
export type {
  StagedAttachment,
  TempAttachmentStore,
  TempAttachmentStoreDependencies,
} from "./staging/temp-store.js";
export {
  ATTACHMENT_PROTOCOL_SCHEME,
  createAttachmentProtocolHandler,
  registerAttachmentProtocol,
} from "./protocol/handler.js";
export type {
  AttachmentProtocolHandlerDependencies,
  AttachmentProtocolRegistry,
  AttachmentProtocolRequest,
} from "./protocol/handler.js";
export { getAttachmentMimeType } from "./protocol/mime-types.js";
