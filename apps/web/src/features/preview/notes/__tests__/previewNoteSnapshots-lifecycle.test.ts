import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useComposerDraftStore } from "@/stores/composerDraftStore";
import { saveBrowserNote } from "@/features/conversation/composer/draft/draft-submission";
import { toBrowserNoteContent } from "../../state/previewAnnotationStore";
import { makePreviewNoteSnapshotsLayer, PreviewNoteSnapshots } from "../previewNoteSnapshotsService";

const { render, stage } = vi.hoisted(() => ({ render: vi.fn(), stage: vi.fn() }));
vi.mock("../renderPageSnapshot", () => ({ renderPageSnapshot: render }));
vi.mock("../stagedDraftImages", () => ({
  readStagedDraftImage: async () => new Uint8Array([1]),
  stageDraftImage: stage,
}));

const releases: Array<() => Promise<void>> = [];
const pageIdentity = "http://localhost:5173/products/1";
const capture = {
  schemaVersion: 2 as const, pageUrl: pageIdentity, pageTitle: "Product", capturedAt: "2026-07-01T00:00:00.000Z",
  captureKind: "element" as const, selectorHint: "button.buy", bounds: { x: 10, y: 20, width: 100, height: 40 },
  layoutViewport: { width: 800, height: 600 },
};

function setup() {
  const runtime: ManagedRuntime.ManagedRuntime<PreviewNoteSnapshots | TestClock.TestClock, never> = ManagedRuntime.make(
    makePreviewNoteSnapshotsLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }, Effect.sleep)
      .pipe(Layer.provideMerge(TestClock.layer())),
  );
  const runner: BoundaryRunner<PreviewNoteSnapshots | TestClock.TestClock> = makeBoundaryRunner(runtime);
  const snapshots = runtime.runSync(PreviewNoteSnapshots);
  const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
  releases.push(() => runtime.dispose());
  useComposerDraftStore.getState().updateNextMessage("thread-1", (current) => saveBrowserNote(current, {
    pageIdentity, url: pageIdentity, title: "Product", faviconUrl: null, capture, scroll: { x: 0, y: 0 },
    cleanCapture: { stagingId: "clean", name: "clean.png", mimeType: "image/png", sizeBytes: 1 },
  }, toBrowserNoteContent({
    threadId: "thread-1", pageIdentity, bounds: capture.bounds, selectorHint: "button.buy", label: "button.buy", pageContext: capture, note: "First",
  })));
  return { snapshots, advance: (milliseconds: number) => runBoundary(clock.adjust(milliseconds)), close: () => runtime.dispose() };
}

beforeEach(() => {
  useComposerDraftStore.setState({ drafts: {} });
  render.mockReset().mockResolvedValue(new Uint8Array([9]));
  stage.mockReset().mockResolvedValue({ stagingId: "marked", name: "marked.png", mimeType: "image/png", sizeBytes: 1 });
});
afterEach(async () => { await Promise.all(releases.splice(0).map((release) => release())); });

const snapshot = () => useComposerDraftStore.getState().drafts["thread-1"]?.browserNotePages?.[0]?.snapshot;

describe("preview note snapshot scope", () => {
  it("redraws at 300 ms and never at 299 ms", async () => {
    const { advance } = setup();
    await advance(299);
    expect(render.mock.calls).toEqual([]);
    await advance(1);
    expect(render.mock.calls).toEqual([[{ bytes: new Uint8Array([1]), capture, scroll: { x: 0, y: 0 } }, [{ displayNumber: 1, bounds: capture.bounds }]]]);
    expect(snapshot()?.stagingId).toBe("marked");
  });

  it("supersedes an older generation and redraws only the newest schedule", async () => {
    const { snapshots, advance } = setup();
    await advance(200);
    snapshots.schedule("thread-1", pageIdentity);
    await advance(299);
    expect(render.mock.calls).toEqual([]);
    await advance(1);
    expect(render).toHaveBeenCalledTimes(1);
    expect(snapshot()?.stagingId).toBe("marked");
  });

  it("flush redraws immediately and cancels the pending wait", async () => {
    const { snapshots, advance } = setup();
    await snapshots.flush("thread-1");
    expect(snapshot()?.stagingId).toBe("marked");
    expect(render).toHaveBeenCalledTimes(1);
    await advance(300);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("shutdown cancels a pending redraw and rejects further admission", async () => {
    const { snapshots, advance, close } = setup();
    await advance(299);
    await close();
    snapshots.schedule("thread-1", pageIdentity);
    await advance(1000);
    expect(render.mock.calls).toEqual([]);
    expect(stage.mock.calls).toEqual([]);
    expect(snapshot()).toBeNull();
    await expect(snapshots.flush("thread-1")).rejects.toThrow();
  });
});
