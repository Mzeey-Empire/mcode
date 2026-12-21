import { previewAnnotationPageSnapshotName } from "@mcode/contracts/models/browser-preview";
import type { DraftBrowserNotePage } from "@mcode/contracts/models/next-message-draft";
import type { BoundaryRunner } from "@mcode/shared/effect";
import { Context, Data, Effect, Exit, Fiber, Layer, Scope } from "effect";
import { setDraftBrowserPageSnapshot } from "@/features/conversation/composer/draft/draft-browser-notes";
import { visibleBrowserNotePages } from "@/features/conversation/composer/draft/draft-submission";
import { useComposerDraftStore } from "@/stores/composerDraftStore";
import { renderPageSnapshot } from "./renderPageSnapshot";
import { readStagedDraftImage, stageDraftImage } from "./stagedDraftImages";

/** How long note edits settle before a page's marked image is redrawn. */
export const PAGE_SNAPSHOT_DEBOUNCE_MS = 300;

/** Renderer-owned snapshot commands and synchronous shutdown admission. */
export interface PreviewNoteSnapshotsControl {
  readonly schedule: (threadId: string, pageIdentity: string) => void;
  readonly flush: (threadId: string) => Promise<void>;
  readonly closeAdmission: () => void;
  readonly dispose: Effect.Effect<void>;
}

/** Owns the composer subscription, debounce waits and generation-keyed redraws. */
export class PreviewNoteSnapshots extends Context.Service<PreviewNoteSnapshots, PreviewNoteSnapshotsControl>()("mcode/web/PreviewNoteSnapshots") {}

class SnapshotUnavailable extends Data.TaggedError("SnapshotUnavailable")<{ readonly cause: unknown }> {}

let activeSnapshots: PreviewNoteSnapshotsControl | null = null;

/** Returns the service acquired by renderer bootstrap. Importing this module starts no work. */
export function activePreviewNoteSnapshots(): PreviewNoteSnapshotsControl | null {
  return activeSnapshots;
}

// Existing consumers exercise the debounce with DOM fake timers. Scope still owns its release.
const debounce = (milliseconds: number) => Effect.scoped(Effect.gen(function* () {
  let resumeWait: () => void = () => {};
  yield* Effect.acquireRelease(
    Effect.sync(() => setTimeout(() => resumeWait(), milliseconds)),
    (timer) => Effect.sync(() => clearTimeout(timer)),
  );
  yield* Effect.callback<void>((resume) => { resumeWait = () => resume(Effect.void); });
}));

function visiblePages(threadId: string): DraftBrowserNotePage[] {
  const draft = useComposerDraftStore.getState().drafts[threadId];
  return draft ? visibleBrowserNotePages(draft) : [];
}

function noteSignature(page: Pick<DraftBrowserNotePage, "notes"> | undefined): string {
  return (page?.notes ?? []).map((note) => `${note.id}:${note.revision}:${note.displayNumber}`).join(",");
}

/** Acquires snapshot ownership; an injected wait lets TestClock drive the same scheduling path. */
export function makePreviewNoteSnapshotsLayer(runner: BoundaryRunner<never>, wait: (milliseconds: number) => Effect.Effect<void> = debounce) {
  return Layer.effect(PreviewNoteSnapshots, Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const pending = new Map<string, Fiber.Fiber<void>>();
    const inflight = new Map<string, Promise<void>>();
    const generations = new Map<string, number>();
    let closed = false;
    const keyOf = (threadId: string, pageIdentity: string) => `${threadId}\u0000${pageIdentity}`;
    const generationOf = (key: string) => generations.get(key) ?? 0;
    const attempt = <A>(operation: () => Promise<A>) => Effect.tryPromise({
      try: operation,
      catch: (cause) => new SnapshotUnavailable({ cause }),
    });

    const redrawPage = (threadId: string, pageIdentity: string) => Effect.gen(function* () {
      if (closed) return;
      const key = keyOf(threadId, pageIdentity);
      const generation = generationOf(key);
      const page = visiblePages(threadId).find((candidate) => candidate.pageIdentity === pageIdentity);
      if (!page || page.snapshot) return;
      const label = page.title ?? page.url;
      const cleanCapture = page.cleanCapture;
      if (!cleanCapture) return yield* Effect.fail(new SnapshotUnavailable({ cause: new Error(`Add a note on ${label} to refresh its snapshot`) }));
      const bytes = yield* attempt(() => readStagedDraftImage(threadId, cleanCapture));
      if (!bytes) return yield* Effect.fail(new SnapshotUnavailable({ cause: new Error(`The screenshot of ${label} is gone. Add a note on it to retake it`) }));
      const marked = yield* attempt(() => renderPageSnapshot(
        { bytes, capture: page.capture, scroll: page.scroll },
        page.notes.map((note) => ({ displayNumber: note.displayNumber, bounds: note.targetContext.bounds })),
      ));
      const snapshot = yield* attempt(() => stageDraftImage(threadId, marked, previewAnnotationPageSnapshotName(page)));
      if (closed || generationOf(key) !== generation) return;
      // Clearing the tile edits notes without scheduling a redraw, so the notes drawn here may be gone.
      const current = visiblePages(threadId).find((candidate) => candidate.pageIdentity === pageIdentity);
      if (noteSignature(current) !== noteSignature(page)) return;
      setDraftBrowserPageSnapshot(threadId, pageIdentity, snapshot);
    });

    const startRedraw = (threadId: string, pageIdentity: string): Promise<void> => {
      const key = keyOf(threadId, pageIdentity);
      const running = runner.run(Effect.gen(function* () {
        const fiber = yield* Effect.forkIn(redrawPage(threadId, pageIdentity).pipe(Effect.match({
          onFailure: (failure) => ({ ok: false as const, cause: failure.cause }),
          onSuccess: () => ({ ok: true as const }),
        })), scope, { startImmediately: true });
        return yield* Fiber.join(fiber);
      })).then((result) => { if (!result.ok) throw result.cause; }).finally(() => {
        if (inflight.get(key) === running) inflight.delete(key);
      });
      inflight.set(key, running);
      return running;
    };

    const schedule = (threadId: string, pageIdentity: string) => {
      if (closed) return;
      const key = keyOf(threadId, pageIdentity);
      const generation = generationOf(key) + 1;
      generations.set(key, generation);
      pending.get(key)?.interruptUnsafe();
      runner.start(Effect.gen(function* () {
        const fiber = yield* Effect.forkIn(wait(PAGE_SNAPSHOT_DEBOUNCE_MS).pipe(Effect.andThen(Effect.suspend(() => {
          if (closed || generationOf(key) !== generation) return Effect.void;
          pending.delete(key);
          // Background refresh remains best effort; Send retries and reports the failure.
          return Effect.promise(() => startRedraw(threadId, pageIdentity).catch(() => {}));
        }))), scope, { startImmediately: true });
        pending.set(key, fiber);
      }));
    };

    const unsubscribe = yield* Effect.acquireRelease(Effect.sync(() => useComposerDraftStore.subscribe((state, previous) => {
      for (const [threadId, draft] of Object.entries(state.drafts)) {
        const before = previous.drafts[threadId]?.browserNotePages;
        if (draft.browserNotePages === before) continue;
        const touched = new Set((draft.browserNotePages ?? []).filter((page) => !before?.includes(page)).map((page) => page.pageIdentity));
        for (const page of visiblePages(threadId)) {
          if (touched.has(page.pageIdentity) && !page.snapshot && page.cleanCapture) schedule(threadId, page.pageIdentity);
        }
      }
    })), (unsubscribe) => Effect.sync(unsubscribe)).pipe(Effect.provideService(Scope.Scope, scope));

    const closeAdmission = () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      for (const fiber of pending.values()) fiber.interruptUnsafe();
      pending.clear();
    };
    yield* Scope.addFinalizer(scope, Effect.sync(closeAdmission));

    const snapshots: PreviewNoteSnapshotsControl = {
      schedule,
      flush: async (threadId) => {
        // Edits can supersede a redraw or change another page while one saves.
        // Recheck the whole visible set until Send can carry only current numbering.
        for (;;) {
          if (closed) throw new Error("Preview note snapshots are shutting down");
          const redraws = visiblePages(threadId).flatMap((page) => {
            const key = keyOf(threadId, page.pageIdentity);
            const scheduled = pending.get(key);
            if (scheduled) {
              scheduled.interruptUnsafe();
              pending.delete(key);
              return startRedraw(threadId, page.pageIdentity);
            }
            return inflight.get(key) ?? (page.snapshot ? [] : startRedraw(threadId, page.pageIdentity));
          });
          if (redraws.length === 0) return;
          await Promise.all(redraws);
        }
      },
      closeAdmission,
      dispose: Scope.close(scope, Exit.void),
    };
    activeSnapshots = snapshots;
    yield* Effect.addFinalizer(() => Effect.sync(() => {
      if (activeSnapshots === snapshots) activeSnapshots = null;
    }));
    return snapshots;
  }));
}
