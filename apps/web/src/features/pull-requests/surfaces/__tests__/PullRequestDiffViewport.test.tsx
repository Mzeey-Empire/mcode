import type { PullRequestFile, PullRequestIdentity, PullRequestReviewThread } from "@mcode/contracts/pull-requests";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement, ReactNode, Ref } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

interface FakeItem {
  id: string;
  collapsed?: boolean;
  version?: number;
  fileDiff: { hunks: unknown[] };
  annotations?: { side: string; lineNumber: number; metadata?: unknown }[];
}

interface FakeCodeViewProps {
  items: FakeItem[];
  options: Record<string, unknown>;
  renderCustomHeader: (item: FakeItem) => ReactNode;
  renderAnnotation: (annotation: FakeItem["annotations"] extends (infer A)[] | undefined ? A : never, item: FakeItem) => ReactNode;
  renderGutterUtility?: (getHoveredLine: () => unknown, item: FakeItem) => ReactNode;
  renderCodeViewFooter?: () => ReactNode;
  containerRef?: Ref<HTMLDivElement>;
}

const codeView = vi.hoisted(() => ({
  items: [] as FakeItem[],
  options: {} as Record<string, unknown>,
  renders: 0,
  /** How many items the fake library draws, as a real one draws only the window the reader is in. */
  window: Number.POSITIVE_INFINITY,
  hovered: undefined as { lineNumber: number; side: "additions" | "deletions" } | undefined,
  scrollTo: vi.fn(),
}));

vi.mock("@pierre/diffs/react", async (original) => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return {
    ...(await original<object>()),
    CodeView: forwardRef(function CodeViewFake(props: FakeCodeViewProps, ref) {
      useImperativeHandle(ref, () => ({ scrollTo: codeView.scrollTo }));
      codeView.items = props.items;
      codeView.options = props.options;
      codeView.renders += 1;
      return (
        <div data-testid="code-view" ref={props.containerRef}>
          {props.items.slice(0, codeView.window).map((item) => (
            <div key={item.id} data-item={item.id}>
              {props.renderCustomHeader(item)}
              {(item.annotations ?? []).map((annotation) => (
                <div key={`${annotation.side}:${annotation.lineNumber}`}>{props.renderAnnotation(annotation, item)}</div>
              ))}
              {props.renderGutterUtility?.(() => codeView.hovered, item)}
            </div>
          ))}
          {props.renderCodeViewFooter?.()}
        </div>
      );
    }),
  };
});

vi.mock("@/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/transport")>()),
  getTransport: () => mockTransport,
}));

vi.mock("@/components/ui/file-type-icon", () => ({ FileTypeIcon: () => null }));

vi.mock("../RemoteMarkdown", () => ({
  RemoteMarkdown: ({ content }: { content: string }) => <p>{content}</p>,
}));

import { mockTransport } from "@/__tests__/mocks/transport";
import {
  getPullRequestPatchKey,
  usePullRequestCodeStore,
  type PullRequestPatchSuccess,
} from "@/features/pull-requests/state/pullRequestCodeStore";
import { usePullRequestReviewDraftStore } from "@/features/pull-requests/state/pullRequestReviewDraftStore";
import { usePullRequestViewedStore } from "@/features/pull-requests/state/pullRequestViewedStore";
import { createPullRequestDetail } from "../../__tests__/fixtures";
import { PullRequestDiffViewport, type PullRequestDiffViewportProps } from "../PullRequestDiffViewport";
import { pullRequestMutationExpected } from "../PullRequestMutationError";
import { PullRequestCodeThreadProvider } from "../pullRequestCodeThreadContext";

const identity: PullRequestIdentity = {
  provider: "github",
  repositoryNodeId: "repository-node",
  owner: "owner",
  repository: "repo",
  number: 42,
};
const IDENTITY_KEY = "github:repository-node:42";
const baseOid = "b".repeat(40);
const headOid = "c".repeat(40);
const PATCH = "@@ -1,3 +1,4 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n export {};";

function fileAt(path: string, overrides: Partial<PullRequestFile> = {}): PullRequestFile {
  return {
    locator: `locator_${path}`,
    path,
    previousPath: null,
    changeType: "modified",
    additions: 2,
    deletions: 1,
    changes: 3,
    blobOid: "a".repeat(40),
    patchStatus: "available",
    ...overrides,
  };
}

const fileA = fileAt("src/a.ts");
const fileB = fileAt("src/b.ts");

function threadAt(line: number | null, overrides: Partial<PullRequestReviewThread> = {}): PullRequestReviewThread {
  return {
    kind: "review_thread",
    providerNodeId: "thread-1",
    path: "src/a.ts",
    line,
    startLine: null,
    side: "right",
    startSide: null,
    originalLine: line,
    originalStartLine: null,
    subjectType: "line",
    commitOid: headOid,
    headOid,
    isResolved: false,
    isOutdated: false,
    createdAt: "2026-07-11T10:00:00.000Z",
    updatedAt: "2026-07-11T10:00:00.000Z",
    totalCount: 1,
    comments: [
      {
        providerNodeId: "comment-1",
        author: null,
        body: "Remote body",
        createdAt: "2026-07-11T10:00:00.000Z",
        updatedAt: "2026-07-11T10:00:00.000Z",
        url: "https://github.com/owner/repo/pull/42#discussion_r1",
      },
    ],
    ...overrides,
  };
}

function patchSuccess(target: PullRequestFile, base: string, patch: string): PullRequestPatchSuccess {
  return {
    ok: true,
    locator: target.locator,
    path: target.path,
    previousPath: null,
    changeType: "modified",
    blobOid: target.blobOid,
    baseOid: base,
    headOid,
    status: "available",
    patch,
    parsedLineCount: 5,
    fetchedAt: "2026-07-11T10:00:00.000Z",
    staleAt: "2026-07-11T10:10:00.000Z",
  };
}

interface SeedOptions {
  files: readonly PullRequestFile[];
  /** Paths whose patch is already loaded. */
  loaded?: readonly string[];
  /** Paths that start open. */
  open?: readonly string[];
  sinceReview?: boolean;
  base?: string;
  viewMode?: "unified" | "split";
}

function seed({ files, loaded = [], open = [], sinceReview = false, base = baseOid, viewMode }: SeedOptions) {
  const snapshotKey = usePullRequestCodeStore.getState().activateSnapshot({
    viewerNodeId: "viewer-node",
    identity,
    baseOid: base,
    headOid,
    sinceReview,
  });
  const lanes = Object.fromEntries(
    files
      .filter((target) => loaded.includes(target.path))
      .map((target) => {
        const patchKey = getPullRequestPatchKey("viewer-node", identity, base, headOid, target.locator, null, sinceReview);
        return [
          patchKey,
          {
            patchKey,
            snapshotKey,
            locator: target.locator,
            path: target.path,
            blobOid: target.blobOid,
            status: "ready" as const,
            generation: 1,
            result: patchSuccess(target, base, PATCH),
            rawBytes: PATCH.length,
            lastAccessedAt: 1,
          },
        ];
      }),
  );
  usePullRequestCodeStore.setState((state) => ({
    entries: {
      ...state.entries,
      [snapshotKey]: {
        ...state.entries[snapshotKey]!,
        files: [...files],
        expandedPaths: Object.fromEntries(open.map((path) => [path, true as const])),
        activePath: files[0]?.path ?? null,
        ...(viewMode ? { viewMode } : {}),
      },
    },
    patches: lanes,
    patchPresentationRevision: state.patchPresentationRevision + 1,
  }));
  return { snapshotKey, patchKeys: Object.keys(lanes) };
}

function viewportProps(overrides: Partial<PullRequestDiffViewportProps> = {}): PullRequestDiffViewportProps {
  return {
    identity,
    identityKey: IDENTITY_KEY,
    baseOid,
    headOid,
    files: [fileA],
    reviewThreads: [],
    commentsComplete: true,
    commentsBounded: null,
    activePath: "src/a.ts",
    isNarrow: false,
    onActivePathChange: vi.fn(),
    ...overrides,
  };
}

function renderViewport(overrides: Partial<PullRequestDiffViewportProps> = {}, expected = null as ReturnType<typeof pullRequestMutationExpected> | null) {
  const props = viewportProps(overrides);
  const wrap = (element: ReactElement) => (
    <PullRequestCodeThreadProvider value={{ identity, expected }}>{element}</PullRequestCodeThreadProvider>
  );
  const view = render(wrap(<PullRequestDiffViewport {...props} />));
  return { ...view, props, rerenderViewport: (next: Partial<PullRequestDiffViewportProps>) => view.rerender(wrap(<PullRequestDiffViewport {...props} {...next} />)) };
}

function annotationSlots(path: string): string[] {
  const item = codeView.items.find((candidate) => candidate.id === path);
  return (item?.annotations ?? []).map((annotation) => `${annotation.side}:${annotation.lineNumber}`);
}

const ensurePatch = vi.fn(() => Promise.resolve());

describe("PullRequestDiffViewport", () => {
  beforeEach(() => {
    usePullRequestCodeStore.getState().reset();
    usePullRequestCodeStore.setState({ ensurePatch });
    ensurePatch.mockClear();
    usePullRequestReviewDraftStore.getState().reset();
    usePullRequestViewedStore.getState().reset();
    codeView.items = [];
    codeView.options = {};
    codeView.renders = 0;
    codeView.window = Number.POSITIVE_INFINITY;
    codeView.hovered = undefined;
    codeView.scrollTo.mockClear();
  });

  it("draws every file of the comparison through the library, parsing only the open files that have a patch", () => {
    const files = Array.from({ length: 500 }, (_, index) => fileAt(`src/file-${index}.ts`));
    seed({ files, open: files.map((target) => target.path), loaded: files.slice(0, 3).map((target) => target.path) });

    renderViewport({ files });

    expect(codeView.items).toHaveLength(500);
    expect(codeView.items.filter((item) => item.fileDiff.hunks.length > 0)).toHaveLength(3);
  });

  it("asks for patches only of the files the library draws", () => {
    const files = Array.from({ length: 500 }, (_, index) => fileAt(`src/file-${index}.ts`));
    seed({ files, open: files.map((target) => target.path) });
    codeView.window = 4;

    renderViewport({ files });

    const asked = ensurePatch.mock.calls.map((call) => (call as unknown as [PullRequestFile])[0].path);
    expect(new Set(asked)).toEqual(new Set(files.slice(0, 4).map((target) => target.path)));
  });

  it("shows a folded file as its header alone, and opens it with its patch on a click", async () => {
    seed({ files: [fileA, fileB], open: ["src/a.ts"], loaded: ["src/a.ts"] });
    const { props } = renderViewport({ files: [fileA, fileB] });
    expect(codeView.items.map((item) => [item.id, item.collapsed])).toEqual([
      ["src/a.ts", false],
      ["src/b.ts", true],
    ]);
    ensurePatch.mockClear();

    await userEvent.click(screen.getByRole("button", { name: "Expand src/b.ts" }));

    expect(ensurePatch).toHaveBeenCalledWith(fileB, undefined);
    expect(props.onActivePathChange).toHaveBeenCalledWith("src/b.ts");
    expect(screen.getByRole("button", { name: "Collapse src/b.ts" })).toHaveAttribute("aria-expanded", "true");
  });

  it("gives an open file a new version when its patch arrives, and keeps the version while nothing changed", () => {
    const { snapshotKey } = seed({ files: [fileA], open: ["src/a.ts"] });
    const { rerenderViewport } = renderViewport();
    const waiting = codeView.items[0]!;
    expect(screen.getByText("Patch not loaded")).toBeVisible();

    rerenderViewport({});
    expect(codeView.items[0]!.version).toBe(waiting.version);

    const patchKey = getPullRequestPatchKey("viewer-node", identity, baseOid, headOid, fileA.locator, null, false);
    act(() => {
      usePullRequestCodeStore.setState((state) => ({
        patches: {
          [patchKey]: {
            patchKey,
            snapshotKey,
            locator: fileA.locator,
            path: fileA.path,
            blobOid: fileA.blobOid,
            status: "ready",
            generation: 1,
            result: patchSuccess(fileA, baseOid, PATCH),
            rawBytes: PATCH.length,
            lastAccessedAt: 1,
          },
        },
        patchPresentationRevision: state.patchPresentationRevision + 1,
      }));
    });

    expect(codeView.items[0]!.version).toBeGreaterThan(waiting.version ?? 0);
    expect(codeView.items[0]!.fileDiff.hunks).toHaveLength(1);
    expect(screen.queryByText("Patch not loaded")).not.toBeInTheDocument();
  });

  describe("patch notes", () => {
    it("offers a retry for a patch that failed on its own", async () => {
      const { snapshotKey } = seed({ files: [fileA], open: ["src/a.ts"] });
      const patchKey = getPullRequestPatchKey("viewer-node", identity, baseOid, headOid, fileA.locator, null, false);
      usePullRequestCodeStore.setState((state) => ({
        patches: {
          [patchKey]: {
            patchKey,
            snapshotKey,
            locator: fileA.locator,
            path: fileA.path,
            blobOid: fileA.blobOid,
            status: "error",
            generation: 1,
            error: { code: "remote_unavailable", message: "GitHub timed out" },
            lastAccessedAt: 1,
          },
        },
        patchPresentationRevision: state.patchPresentationRevision + 1,
      }));
      renderViewport();
      ensurePatch.mockClear();

      expect(screen.getByText("GitHub timed out")).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "Retry patch" }));

      expect(ensurePatch).toHaveBeenCalledWith(fileA, undefined);
    });

    it("offers to load again a patch the memory limit unloaded", async () => {
      const { snapshotKey, patchKeys } = seed({ files: [fileA], open: ["src/a.ts"], loaded: ["src/a.ts"] });
      renderViewport();
      expect(codeView.items[0]!.fileDiff.hunks).toHaveLength(1);

      act(() => {
        usePullRequestCodeStore.setState((state) => ({
          patches: {
            [patchKeys[0]!]: {
              patchKey: patchKeys[0]!,
              snapshotKey,
              locator: fileA.locator,
              path: fileA.path,
              blobOid: fileA.blobOid,
              status: "evicted",
              generation: 1,
              lastAccessedAt: 1,
            },
          },
          patchPresentationRevision: state.patchPresentationRevision + 1,
        }));
      });
      expect(screen.getByText("Patch unloaded to stay within the review memory limit.")).toBeVisible();
      ensurePatch.mockClear();
      await userEvent.click(screen.getByRole("button", { name: "Load patch again" }));

      // The store's own ensurePatch takes the evicted lane to loading, which the store tests cover.
      expect(ensurePatch).toHaveBeenCalledWith(fileA, undefined);
    });
  });

  describe("view mode", () => {
    it("draws split when the pane is wide", () => {
      seed({ files: [fileA], viewMode: "split" });

      renderViewport();

      expect(codeView.options.diffStyle).toBe("split");
      expect(screen.queryByText("Split view needs a wider pane. Showing unified diff.")).not.toBeInTheDocument();
    });

    it("falls back from split to unified in a narrow pane, and says so", () => {
      seed({ files: [fileA], viewMode: "split" });

      renderViewport({ isNarrow: true });

      expect(codeView.options.diffStyle).toBe("unified");
      expect(screen.getByText("Split view needs a wider pane. Showing unified diff.")).toBeVisible();
    });
  });

  describe("comparisons", () => {
    it("says the review threads are incomplete when the index is", () => {
      seed({ files: [fileA] });

      renderViewport({ commentsComplete: false });

      expect(screen.getByText("Review thread index is incomplete.")).toBeVisible();
    });

    it("draws a since-review range without the review threads that belong to All commits", () => {
      const reviewedOid = "e".repeat(40);
      seed({ files: [fileA], open: ["src/a.ts"], loaded: ["src/a.ts"], sinceReview: true, base: reviewedOid });

      renderViewport({ baseOid: reviewedOid, sinceReview: true, reviewThreads: [threadAt(3)], commentsComplete: false });

      expect(screen.getByText("Review threads show under All commits.")).toBeVisible();
      expect(screen.queryByText("Review thread index is incomplete.")).not.toBeInTheDocument();
      expect(codeView.items[0]!.fileDiff.hunks).toHaveLength(1);
      expect(screen.queryByText("Remote body")).not.toBeInTheDocument();
      expect(codeView.options.enableGutterUtility).toBe(false);
      expect(screen.queryByRole("button", { name: /Add comment on line/ })).not.toBeInTheDocument();
    });
  });

  describe("a comparison switch", () => {
    it("asks again for the patch of an open file that stays on screen, because the new comparison may not hold it", () => {
      seed({ files: [fileA], open: ["src/a.ts"], loaded: ["src/a.ts"] });
      const { rerenderViewport } = renderViewport();
      ensurePatch.mockClear();
      const reviewedOid = "e".repeat(40);

      // The comparison switched to is cached with the file open but its patch evicted.
      act(() => {
        seed({ files: [fileA], open: ["src/a.ts"], base: reviewedOid });
      });
      rerenderViewport({ baseOid: reviewedOid });

      expect(ensurePatch).toHaveBeenCalledWith(fileA, undefined);
      expect(ensurePatch).toHaveBeenCalledTimes(1);
    });

    it("does not ask again while the same comparison redraws", () => {
      seed({ files: [fileA], open: ["src/a.ts"], loaded: ["src/a.ts"] });
      const { rerenderViewport } = renderViewport();
      ensurePatch.mockClear();

      rerenderViewport({});

      expect(ensurePatch).not.toHaveBeenCalled();
    });
  });

  describe("conversations", () => {
    it("draws a thread under its line and counts it on the file header", () => {
      seed({ files: [fileA], open: ["src/a.ts"], loaded: ["src/a.ts"] });

      renderViewport({ reviewThreads: [threadAt(3)] });

      expect(annotationSlots("src/a.ts")).toEqual(["additions:3"]);
      expect(screen.getByText("Remote body")).toBeVisible();
      expect(screen.getByLabelText("1 review thread")).toBeVisible();
    });

    it("keeps an outdated thread whose line is gone at the top of its file", () => {
      seed({ files: [fileA], open: ["src/a.ts"], loaded: ["src/a.ts"] });

      renderViewport({ reviewThreads: [threadAt(null, { isOutdated: true, originalLine: 90 })] });

      expect(annotationSlots("src/a.ts")).toEqual(["additions:0"]);
      expect(screen.getByText("Remote body")).toBeVisible();
    });

    it("keeps outdated drafts and threads visible after their file leaves the snapshot", () => {
      const { snapshotKey } = seed({ files: [fileA] });
      const entry = usePullRequestCodeStore.getState().entries[snapshotKey]!;
      const draft = usePullRequestReviewDraftStore.getState().createDraft({
        snapshot: { identityKey: entry.identityKey, baseOid, headOid },
        kind: "inline",
        path: "src/removed.ts",
        body: "Keep this note",
      });
      expect(draft.ok).toBe(true);

      renderViewport(
        { files: [], reviewThreads: [threadAt(4, { path: "src/removed.ts", isOutdated: true })] },
      );

      const footer = screen.getByRole("region", { name: "Outdated conversations on src/removed.ts" });
      expect(within(footer).getByText("Remote body")).toBeVisible();
      expect(within(footer).getByRole("textbox", { name: "Review draft" })).toHaveValue("Keep this note");
    });
  });

  describe("local drafts", () => {
    function openedFile() {
      return seed({ files: [fileA], open: ["src/a.ts"], loaded: ["src/a.ts"] });
    }

    it("starts a draft from the gutter button on the line the pointer is on", async () => {
      openedFile();
      renderViewport();
      codeView.hovered = { lineNumber: 4, side: "additions" };

      await userEvent.click(screen.getByRole("button", { name: "Add comment on line in src/a.ts" }));

      const [draft] = Object.values(usePullRequestReviewDraftStore.getState().drafts);
      expect(draft?.coordinate).toMatchObject({ side: "right", line: 4, originalLine: 3 });
      expect(await screen.findByText("Comment on line R4")).toBeVisible();
      expect(annotationSlots("src/a.ts")).toEqual(["additions:4"]);
    });

    it("comments on a removed line against the old side", async () => {
      openedFile();
      renderViewport();
      codeView.hovered = { lineNumber: 2, side: "deletions" };

      await userEvent.click(screen.getByRole("button", { name: "Add comment on line in src/a.ts" }));

      const [draft] = Object.values(usePullRequestReviewDraftStore.getState().drafts);
      expect(draft?.coordinate).toMatchObject({ side: "left", line: 2, originalLine: 2 });
      expect(annotationSlots("src/a.ts")).toEqual(["deletions:2"]);
    });

    it("does not rebuild the items while a draft's body is typed", () => {
      const { snapshotKey } = openedFile();
      const entry = usePullRequestCodeStore.getState().entries[snapshotKey]!;
      const draft = usePullRequestReviewDraftStore.getState().createDraft({
        snapshot: { identityKey: entry.identityKey, baseOid, headOid },
        kind: "inline",
        path: "src/a.ts",
        body: "Before",
      });
      expect(draft.ok).toBe(true);
      renderViewport();
      const items = codeView.items;
      const renders = codeView.renders;

      act(() => {
        if (draft.ok) usePullRequestReviewDraftStore.getState().updateDraft(draft.localId, "After");
      });

      expect(codeView.renders).toBe(renders);
      expect(codeView.items).toBe(items);
    });
  });

  describe("revealing a thread", () => {
    beforeEach(() => {
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
        callback(0);
        return 1;
      });
    });

    it("scrolls to the thread's line, focuses the thread and reports the request placed", () => {
      seed({ files: [fileA], open: ["src/a.ts"], loaded: ["src/a.ts"] });
      const onTargetSettled = vi.fn();

      renderViewport({
        reviewThreads: [threadAt(3)],
        target: { nonce: 7, path: "src/a.ts", threadId: "thread-1" },
        onTargetSettled,
      });

      expect(codeView.scrollTo).toHaveBeenCalledWith(
        expect.objectContaining({ type: "line", id: "src/a.ts", lineNumber: 3, side: "additions" }),
      );
      expect(onTargetSettled).toHaveBeenCalledWith(7);
      expect(document.activeElement).toHaveAttribute("data-provider-node-id", "thread-1");
    });

    it("scrolls to the file header when the request names no thread", () => {
      seed({ files: [fileA, fileB] });
      const onTargetSettled = vi.fn();

      renderViewport({ files: [fileA, fileB], target: { nonce: 2, path: "src/b.ts" }, onTargetSettled });

      expect(codeView.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ type: "item", id: "src/b.ts" }));
      expect(onTargetSettled).toHaveBeenCalledWith(2);
    });

    it("scrolls to the top of the file for a thread that has no line", () => {
      seed({ files: [fileA], open: ["src/a.ts"], loaded: ["src/a.ts"] });

      renderViewport({
        reviewThreads: [threadAt(null, { isOutdated: true, originalLine: 90 })],
        target: { nonce: 3, path: "src/a.ts", threadId: "thread-1" },
      });

      expect(codeView.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ type: "item", id: "src/a.ts" }));
    });

    it("waits while the file is folded, so a thread inside it is not guessed at", () => {
      seed({ files: [fileA], loaded: ["src/a.ts"] });
      const onTargetSettled = vi.fn();

      renderViewport({
        reviewThreads: [threadAt(3)],
        target: { nonce: 4, path: "src/a.ts", threadId: "thread-1" },
        onTargetSettled,
      });

      expect(codeView.scrollTo).not.toHaveBeenCalled();
      expect(onTargetSettled).not.toHaveBeenCalled();
    });

    it("waits while the file's patch is on its way", () => {
      seed({ files: [fileA], open: ["src/a.ts"] });
      const onTargetSettled = vi.fn();

      renderViewport({
        reviewThreads: [threadAt(3)],
        target: { nonce: 5, path: "src/a.ts", threadId: "thread-1" },
        onTargetSettled,
      });

      expect(codeView.scrollTo).not.toHaveBeenCalled();
      expect(onTargetSettled).not.toHaveBeenCalled();
    });
  });

  describe("Viewed", () => {
    const detail = createPullRequestDetail();

    function savedAs(request: { path: string; viewed: boolean }) {
      return { ok: true as const, effect: "fileViewed" as const, idempotencyKey: "key", ...request };
    }

    function openFileSnapshot(): string {
      const { snapshotKey } = seed({ files: [fileA], open: ["src/a.ts"] });
      usePullRequestViewedStore.getState().reset();
      usePullRequestViewedStore.getState().activate({ viewerNodeId: "viewer-node", identity, headOid });
      return snapshotKey;
    }

    function isOpen(snapshotKey: string): boolean {
      return Boolean(usePullRequestCodeStore.getState().entries[snapshotKey]?.expandedPaths[fileA.path]);
    }

    const viewedBox = () => screen.getByRole("checkbox", { name: "Viewed src/a.ts" });

    beforeEach(() => {
      vi.mocked(mockTransport.setPullRequestFileViewed).mockReset();
    });

    it("folds the file at once, writes to GitHub, and keeps the mark once GitHub confirms", async () => {
      const snapshotKey = openFileSnapshot();
      vi.mocked(mockTransport.setPullRequestFileViewed).mockImplementation(async (request) => savedAs(request));
      renderViewport({}, pullRequestMutationExpected(detail));

      await userEvent.click(viewedBox());

      expect(isOpen(snapshotKey)).toBe(false);
      await waitFor(() => expect(viewedBox()).toBeChecked());
      expect(mockTransport.setPullRequestFileViewed).toHaveBeenCalledWith(
        expect.objectContaining({ path: fileA.path, viewed: true, expected: pullRequestMutationExpected(detail) }),
      );
      expect(isOpen(snapshotKey)).toBe(false);
    });

    it("sends the clear to GitHub when the mark is removed, without folding anything", async () => {
      const snapshotKey = openFileSnapshot();
      vi.mocked(mockTransport.setPullRequestFileViewed).mockImplementation(async (request) => savedAs(request));
      renderViewport({}, pullRequestMutationExpected(detail));
      await userEvent.click(viewedBox());
      await waitFor(() => expect(viewedBox()).toBeChecked());
      act(() => usePullRequestCodeStore.getState().revealPath(fileA.path));

      await userEvent.click(viewedBox());

      await waitFor(() => expect(viewedBox()).not.toBeChecked());
      expect(mockTransport.setPullRequestFileViewed).toHaveBeenLastCalledWith(
        expect.objectContaining({ path: fileA.path, viewed: false }),
      );
      expect(isOpen(snapshotKey)).toBe(true);
    });

    it("opens the file again and reports the failure when GitHub refuses the mark", async () => {
      const snapshotKey = openFileSnapshot();
      vi.mocked(mockTransport.setPullRequestFileViewed).mockResolvedValue({
        ok: false,
        error: { code: "remote_unavailable", message: "GitHub refused" },
      });
      renderViewport({}, pullRequestMutationExpected(detail));

      await userEvent.click(viewedBox());

      expect(await screen.findByText("Not saved: GitHub refused")).toBeVisible();
      expect(viewedBox()).not.toBeChecked();
      expect(isOpen(snapshotKey)).toBe(true);
    });

    it("writes nothing while the pull request has no snapshot to write against", async () => {
      const snapshotKey = openFileSnapshot();
      renderViewport({}, null);

      expect(viewedBox()).toHaveAttribute("aria-disabled", "true");
      await userEvent.click(viewedBox());

      expect(mockTransport.setPullRequestFileViewed).not.toHaveBeenCalled();
      expect(isOpen(snapshotKey)).toBe(true);
    });
  });
});
