import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PullRequestDiffFileRow,
  PullRequestDiffInlineRow,
  PullRequestDiffLineRow,
  PullRequestDiffRow,
} from "@/features/pull-requests/lib/pull-request-diff-row-model";
import { FIXTURE_IDENTITY } from "../../__tests__/fixtures";
import { PullRequestVirtualDiff, type PullRequestDiffTarget } from "../PullRequestVirtualDiff";
import { PullRequestCodeThreadProvider } from "../pullRequestCodeThreadContext";

const virtualizerProbe = vi.hoisted(() => ({
  options: null as null | {
    count: number;
    overscan: number;
    getItemKey: (index: number) => unknown;
    estimateSize: (index: number) => number;
    rangeExtractor?: (range: { startIndex: number; endIndex: number; overscan: number; count: number }) => number[];
    scrollPaddingStart?: number;
  },
  scrollToIndex: vi.fn(),
  scrollToOffset: vi.fn(),
  measureElement: vi.fn(),
  visibleIndexes: null as number[] | null,
}));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (options: {
    count: number;
    overscan: number;
    getItemKey: (index: number) => unknown;
    estimateSize: (index: number) => number;
    rangeExtractor?: (range: { startIndex: number; endIndex: number; overscan: number; count: number }) => number[];
    scrollPaddingStart?: number;
  }) => {
    virtualizerProbe.options = options;
    return {
      getVirtualItems: () =>
        (virtualizerProbe.visibleIndexes ?? Array.from({ length: options.count }, (_, index) => index)).map((index) => ({
          index,
          key: options.getItemKey(index),
          start: index * 30,
        })),
      getTotalSize: () => options.count * 30,
      scrollToIndex: virtualizerProbe.scrollToIndex,
      scrollToOffset: virtualizerProbe.scrollToOffset,
      getOffsetForIndex: (index: number) => [index * 30, "start"],
      measureElement: virtualizerProbe.measureElement,
    };
  },
}));

vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: ({
    children,
    viewportRef,
    className,
    viewportProps,
  }: {
    children: React.ReactNode;
    viewportRef?: React.Ref<HTMLDivElement>;
    className?: string;
    viewportProps?: React.HTMLAttributes<HTMLDivElement>;
  }) => (
    <div
      ref={viewportRef}
      className={className}
      data-testid="diff-viewport"
      {...viewportProps}
    >
      {children}
    </div>
  ),
}));

vi.mock("@/features/pull-requests/hooks/usePullRequestDiffHighlighter", () => ({
  usePullRequestDiffHighlighter: () => ({
    getLineTokens: () => null,
    tokenBytes: 0,
    truncatedLineKeys: new Set(),
    pending: false,
  }),
}));

// The file icon resolves from a CDN; an icon that never resolves keeps the headers on their fallback glyph.
vi.mock("@/lib/material-icons", () => ({
  resolveIcon: () => new Promise(() => undefined),
}));

vi.mock("@/hooks/useTheme", () => ({
  useShikiTheme: () => "github-dark",
  useAppearance: () => "dark",
}));

const fileRow: PullRequestDiffFileRow = {
  kind: "file",
  key: "file-a",
  snapshotKey: "snapshot-a",
  file: {
    locator: "locator_a",
    path: "src/a.ts",
    previousPath: null,
    changeType: "modified",
    additions: 2,
    deletions: 1,
    changes: 3,
    blobOid: "a".repeat(40),
    patchStatus: "available",
  },
  expanded: true,
  patchState: "available",
  threadCount: 0,
  draftCount: 0,
};

function line(index: number, hunkIndex: number): PullRequestDiffLineRow {
  return {
    kind: "line",
    key: `pr-l:test:${hunkIndex}:${index}`,
    path: "src/a.ts",
    hunkIndex,
    leftType: "remove",
    leftContent: `old ${index}`,
    leftLineNumber: index,
    rightType: "add",
    rightContent: `new ${index}`,
    rightLineNumber: index,
  };
}

const rows: PullRequestDiffRow[] = [
  fileRow,
  {
    kind: "hunk",
    key: "hunk-0",
    snapshotKey: "snapshot-a",
    path: "src/a.ts",
    hunkIndex: 0,
    label: "@@ -1 +1 @@",
    hiddenLineCount: 0,
  },
  line(1, 0),
  {
    kind: "hunk",
    key: "hunk-1",
    snapshotKey: "snapshot-a",
    path: "src/a.ts",
    hunkIndex: 1,
    label: "@@ -20 +20 @@",
    hiddenLineCount: 18,
  },
  line(20, 1),
];

function renderDiff(overrides: Partial<React.ComponentProps<typeof PullRequestVirtualDiff>> = {}) {
  const props: React.ComponentProps<typeof PullRequestVirtualDiff> = {
    rows,
    mode: "unified",
    isNarrow: false,
    activePath: "src/a.ts",
    onToggleFile: vi.fn(),
    onActivePathChange: vi.fn(),
    onCreateDraft: vi.fn(),
    viewedPaths: {},
    viewedPending: {},
    viewedErrors: {},
    viewedLocked: false,
    onViewedChange: vi.fn(),
    target: null,
    onTargetSettled: vi.fn(),
    onUpdateDraft: () => true,
    onRemoveDraft: vi.fn(),
    onTokenBytesChange: () => true,
    onReloadPatch: vi.fn(),
    ...overrides,
  };
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <PullRequestCodeThreadProvider value={{ identity: FIXTURE_IDENTITY, expected: null }}>
      {children}
    </PullRequestCodeThreadProvider>
  );
  return { ...render(<PullRequestVirtualDiff {...props} />, { wrapper }), props };
}

describe("PullRequestVirtualDiff", () => {
  beforeEach(() => {
    virtualizerProbe.options = null;
    virtualizerProbe.scrollToIndex.mockClear();
    virtualizerProbe.scrollToOffset.mockClear();
    virtualizerProbe.measureElement.mockClear();
    virtualizerProbe.visibleIndexes = null;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 1;
    });
  });

  it("exposes measured grid semantics and one tabbable active line", () => {
    renderDiff();

    const grid = screen.getByRole("grid", { name: "Pull request diff" });
    expect(grid).toHaveAttribute("aria-rowcount", "5");
    expect(grid).toHaveAttribute("aria-colcount", "1");
    expect(screen.getAllByRole("row").map((row) => row.getAttribute("aria-rowindex"))).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
    ]);
    expect(document.querySelectorAll('[data-line-key][tabindex="0"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-diff-focus-key][tabindex="0"]')).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Collapse src/a.ts" })).toHaveAttribute("tabindex", "-1");
    expect(virtualizerProbe.options).toMatchObject({ count: 5, overscan: 3 });
    expect(virtualizerProbe.measureElement).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Removed Original line 1: old 1")).toBeVisible();
    expect(screen.getByLabelText("Added Current line 1: new 1")).toBeVisible();
    expect(screen.queryByText("@@ -1 +1 @@")).not.toBeInTheDocument();
    expect(screen.queryByText("@@ -20 +20 @@")).not.toBeInTheDocument();
    expect(screen.getByText("18 unchanged lines")).toBeVisible();
  });

  it("uses the fixed stacked height for unified replacement rows", () => {
    renderDiff();
    expect(virtualizerProbe.options?.estimateSize(1)).toBe(0);
    expect(virtualizerProbe.options?.estimateSize(2)).toBe(56);
    expect(virtualizerProbe.options?.estimateSize(3)).toBe(28);

    renderDiff({ mode: "split" });
    expect(virtualizerProbe.options?.estimateSize(2)).toBe(28);
  });

  it("omits zero-value change statistics from file rows", () => {
    renderDiff({
      rows: [
        {
          ...fileRow,
          file: {
            ...fileRow.file,
            additions: 0,
            deletions: 0,
            changes: 0,
          },
        },
      ],
    });

    expect(screen.queryByText("+0")).not.toBeInTheDocument();
    expect(screen.queryByText("−0")).not.toBeInTheDocument();
  });

  it("measures only variable-height rows", () => {
    renderDiff({
      rows: [
        {
          kind: "notice",
          key: "notice-a",
          snapshotKey: "snapshot-a",
          path: "src/a.ts",
          state: "loading",
          message: "Loading patch",
        },
      ],
    });

    expect(virtualizerProbe.measureElement).toHaveBeenCalledOnce();
  });

  it("moves between hunks with J and keeps the active line as the only tab stop", () => {
    renderDiff();
    const first = document.querySelector<HTMLElement>(
      '[data-line-key="pr-c:test:0:1:left:remove"]',
    );
    expect(first).not.toBeNull();
    act(() => first?.focus());
    fireEvent.keyDown(first!, { key: "j" });

    expect(document.activeElement).toHaveAttribute(
      "data-line-key",
      "pr-c:test:1:20:left:remove",
    );
    expect(virtualizerProbe.scrollToIndex).toHaveBeenCalledWith(4, { align: "auto" });
    expect(document.querySelectorAll('[data-line-key][tabindex="0"]')).toHaveLength(1);
  });

  it("uses one roving tab stop across file headers and diff lines", () => {
    renderDiff();
    const first = document.querySelector<HTMLElement>(
      '[data-line-key="pr-c:test:0:1:left:remove"]',
    );
    act(() => first?.focus());
    fireEvent.keyDown(first!, { key: "ArrowUp" });

    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Collapse src/a.ts" }));
    expect(document.querySelectorAll('[data-diff-focus-key][tabindex="0"]')).toHaveLength(1);
  });

  it("keeps a viewport tab stop when the active roving item is unmounted", async () => {
    virtualizerProbe.visibleIndexes = [0];
    renderDiff();

    const viewport = screen.getByTestId("diff-viewport");
    await waitFor(() => expect(viewport).toHaveAttribute("tabindex", "0"));
    act(() => viewport.focus());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Collapse src/a.ts" })),
    );
  });

  it("derives the fallback from mounted rows without scanning the full diff", () => {
    const largeRows: PullRequestDiffFileRow[] = Array.from(
      { length: 2_000 },
      (_, index) => ({
        ...fileRow,
        key: `file-${index}`,
        file: {
          ...fileRow.file,
          locator: `locator_${index}`,
          path: `src/file-${index}.ts`,
          blobOid: (index + 1).toString(16).padStart(40, "0"),
        },
      }),
    );
    virtualizerProbe.visibleIndexes = [largeRows.length - 1];
    const setHas = vi.spyOn(Set.prototype, "has");

    renderDiff({ rows: largeRows, activePath: largeRows[0]?.file.path ?? null });

    const setLookupCount = setHas.mock.calls.length;
    setHas.mockRestore();
    expect(setLookupCount).toBeLessThan(500);
  });

  it("creates a local draft through the active line keyboard path", () => {
    const onCreateDraft = vi.fn();
    renderDiff({ onCreateDraft });
    const first = document.querySelector<HTMLElement>(
      '[data-line-key="pr-c:test:0:1:left:remove"]',
    );
    act(() => first?.focus());
    fireEvent.keyDown(first!, { key: "c" });

    expect(onCreateDraft).toHaveBeenCalledWith(
      expect.objectContaining({ key: "pr-l:test:0:1" }),
      expect.objectContaining({ key: "pr-c:test:0:1:left:remove" }),
    );
  });

  it("creates a local draft from the line's add-comment button", () => {
    const onCreateDraft = vi.fn();
    renderDiff({ onCreateDraft });

    expect(
      screen.getByRole("button", { name: "Draft comment on current line 1" }),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Draft comment on original line 1" }),
    );
    expect(onCreateDraft).toHaveBeenCalledWith(
      expect.objectContaining({ key: "pr-l:test:0:1" }),
      expect.objectContaining({ key: "pr-c:test:0:1:left:remove" }),
    );
  });

  it("toggles a collapsed file without changing active path during focus", () => {
    const onToggleFile = vi.fn();
    const onActivePathChange = vi.fn();
    renderDiff({
      rows: [{ ...fileRow, expanded: false }],
      activePath: "src/other.ts",
      onToggleFile,
      onActivePathChange,
    });

    const fileButton = screen.getByRole("button", { name: "Expand src/a.ts" });
    fireEvent.focus(fileButton);
    fireEvent.click(fileButton);

    expect(onActivePathChange).not.toHaveBeenCalled();
    expect(onToggleFile).toHaveBeenCalledOnce();
  });

  it("falls back from split to unified in a narrow pane", () => {
    renderDiff({ mode: "split", isNarrow: true });

    expect(screen.getByText("Split view needs a wider pane. Showing unified diff.")).toBeVisible();
    expect(screen.getByRole("grid", { name: "Pull request diff" })).toHaveAttribute(
      "aria-colcount",
      "1",
    );
    expect(screen.getByTestId("diff-viewport").parentElement).toHaveAttribute(
      "data-view-mode",
      "unified",
    );
  });

  it("offers an explicit reload for a patch evicted by the memory budget", () => {
    const onReloadPatch = vi.fn();
    renderDiff({
      rows: [
        {
          kind: "notice",
          key: "notice-evicted",
          snapshotKey: "snapshot-a",
          path: "src/a.ts",
          state: "evicted",
          message: "Patch unloaded to stay within the review memory limit.",
        },
      ],
      onReloadPatch,
    });

    fireEvent.click(screen.getByRole("button", { name: "Load patch again" }));
    expect(onReloadPatch).toHaveBeenCalledWith("src/a.ts");
  });

  it("offers an explicit retry for an independently failed patch", () => {
    const onReloadPatch = vi.fn();
    renderDiff({
      rows: [
        {
          kind: "notice",
          key: "notice-error",
          snapshotKey: "snapshot-a",
          path: "src/a.ts",
          state: "error",
          message: "Patch unavailable",
        },
      ],
      onReloadPatch,
    });

    fireEvent.click(screen.getByRole("button", { name: "Retry patch" }));
    expect(onReloadPatch).toHaveBeenCalledWith("src/a.ts");
  });

  describe("pinned file headers", () => {
    it("keeps the file whose header is pinned mounted however far its rows have scrolled away", () => {
      renderDiff();
      const extract = virtualizerProbe.options?.rangeExtractor;
      expect(extract).toBeDefined();

      // The window shows only the last two rows; the header at index 0 still belongs to them.
      const mounted = extract?.({ startIndex: 3, endIndex: 4, overscan: 0, count: 5 });
      expect(mounted).toEqual([0, 3, 4]);
    });

    it("pins the header of the file the window sits in, and no other", () => {
      const second: PullRequestDiffFileRow = { ...fileRow, key: "file-b", file: { ...fileRow.file, path: "src/b.ts" } };
      renderDiff({ rows: [fileRow, line(1, 0), second, line(2, 0)] });

      const extract = virtualizerProbe.options?.rangeExtractor;
      expect(extract?.({ startIndex: 3, endIndex: 3, overscan: 0, count: 4 })).toEqual([2, 3]);
      expect(extract?.({ startIndex: 1, endIndex: 1, overscan: 0, count: 4 })).toEqual([0, 1]);
    });

    it("lands a jump below the pinned header, not under it", () => {
      renderDiff();
      expect(virtualizerProbe.options?.scrollPaddingStart).toBe(36);
    });
  });

  describe("Viewed checkbox", () => {
    it("reports the new state and shows the file's mark", () => {
      const onViewedChange = vi.fn();
      const { rerender, props } = renderDiff({ onViewedChange });

      const box = screen.getByRole("checkbox", { name: "Viewed src/a.ts" });
      expect(box).not.toBeChecked();
      fireEvent.click(box);
      expect(onViewedChange).toHaveBeenCalledWith("src/a.ts", true);

      rerender(<PullRequestVirtualDiff {...props} viewedPaths={{ "src/a.ts": true }} />);
      expect(screen.getByRole("checkbox", { name: "Viewed src/a.ts" })).toBeChecked();
      fireEvent.click(screen.getByRole("checkbox", { name: "Viewed src/a.ts" }));
      expect(onViewedChange).toHaveBeenLastCalledWith("src/a.ts", false);
    });

    it("waits while a write is in flight and while there is no pull request snapshot to write against", () => {
      const onViewedChange = vi.fn();
      const { rerender, props } = renderDiff({ viewedPending: { "src/a.ts": true }, onViewedChange });
      const box = () => screen.getByRole("checkbox", { name: "Viewed src/a.ts" });
      expect(box()).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(box());
      expect(onViewedChange).not.toHaveBeenCalled();

      rerender(<PullRequestVirtualDiff {...props} viewedPending={{}} viewedLocked />);
      expect(box()).toHaveAttribute("aria-disabled", "true");
    });

    it("says a write did not save instead of reporting it saved", () => {
      renderDiff({ viewedErrors: { "src/a.ts": "GitHub refused" } });
      expect(screen.getByRole("alert")).toHaveTextContent("Not saved: GitHub refused");
      expect(screen.getByRole("checkbox", { name: "Viewed src/a.ts" })).not.toBeChecked();
    });
  });

  describe("long lines", () => {
    function stubScrollMetrics(): void {
      vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) {
        return this instanceof Element && this.hasAttribute("data-hunk-scroller") ? 500 : 0;
      });
      vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
        return this instanceof Element && this.hasAttribute("data-hunk-scroller") ? 200 : 0;
      });
    }

    // A unified replacement row draws two scrollers, so tests pick by hunk and not by position.
    function scrollers(hunkIndex?: number): HTMLElement[] {
      const all = [...document.querySelectorAll<HTMLElement>("[data-hunk-scroller]")];
      return hunkIndex === undefined
        ? all
        : all.filter((node) => node.dataset.hunkScroller?.endsWith(`\u0000${hunkIndex}`));
    }

    it("fades the right edge until the line is scrolled to its end, and again when scrolled back", () => {
      stubScrollMetrics();
      renderDiff({ rows: [fileRow, line(1, 0), line(2, 0)] });

      const [first] = scrollers();
      expect(first.dataset.atEnd).toBe("false");

      first.scrollLeft = 300;
      fireEvent.scroll(first);
      expect(first.dataset.atEnd).toBe("true");

      first.scrollLeft = 40;
      fireEvent.scroll(first);
      expect(first.dataset.atEnd).toBe("false");
    });

    it("scrolls the rows of one hunk together and leaves other hunks and the page alone", () => {
      stubScrollMetrics();
      renderDiff({ rows: [fileRow, line(1, 0), line(2, 0), line(20, 1)] });

      const [first, ...sameHunk] = scrollers(0);
      const otherHunk = scrollers(1);
      expect(sameHunk.length).toBeGreaterThan(0);
      expect(otherHunk.length).toBeGreaterThan(0);
      first.scrollLeft = 120;
      fireEvent.scroll(first);

      for (const node of sameHunk) expect(node.scrollLeft).toBe(120);
      for (const node of otherHunk) expect(node.scrollLeft).toBe(0);
      expect(screen.getByTestId("diff-viewport").scrollLeft).toBe(0);
    });
  });

  describe("revealing a thread", () => {
    const threadRow: PullRequestDiffInlineRow = {
      kind: "inline",
      key: "inline-a",
      snapshotKey: "snapshot-a",
      path: "src/a.ts",
      coordinate: null,
      placement: "current",
      anchorLineKey: null,
      threads: [
        {
          kind: "review_thread",
          providerNodeId: "THREAD_9",
          path: "src/a.ts",
          line: 1,
          startLine: null,
          side: "right",
          startSide: null,
          originalLine: 1,
          originalStartLine: null,
          subjectType: "line",
          commitOid: "a".repeat(40),
          headOid: "a".repeat(40),
          isResolved: false,
          isOutdated: false,
          createdAt: "2026-07-11T10:00:00.000Z",
          updatedAt: "2026-07-11T10:00:00.000Z",
          totalCount: 1,
          comments: [
            {
              providerNodeId: "COMMENT_9",
              author: null,
              body: "Look here",
              createdAt: "2026-07-11T10:00:00.000Z",
              updatedAt: "2026-07-11T10:00:00.000Z",
              url: "https://github.com/owner/repo/pull/1#discussion_r9",
            },
          ],
        },
      ],
      drafts: [],
    };

    function renderWithThread(target: PullRequestDiffTarget | null) {
      const onTargetSettled = vi.fn();
      renderDiff({ rows: [fileRow, line(1, 0), threadRow, line(2, 0)], target, onTargetSettled });
      return { onTargetSettled };
    }

    it("scrolls to the boxed thread, focuses it and reports the request placed", () => {
      const { onTargetSettled } = renderWithThread({ nonce: 7, path: "src/a.ts", threadId: "THREAD_9" });

      expect(virtualizerProbe.scrollToIndex).toHaveBeenCalledWith(2, { align: "start" });
      expect(onTargetSettled).toHaveBeenCalledWith(7);
      const thread = screen.getByRole("article", { name: /^Review thread on src\/a\.ts/ });
      expect(thread).toHaveFocus();
    });

    it("scrolls to the file header when the request names no thread", () => {
      const { onTargetSettled } = renderWithThread({ nonce: -1, path: "src/a.ts" });

      expect(virtualizerProbe.scrollToOffset).toHaveBeenCalledWith(36);
      expect(virtualizerProbe.scrollToIndex).not.toHaveBeenCalled();
      expect(onTargetSettled).toHaveBeenCalledWith(-1);
    });

    it("waits while the file is folded, so a thread inside it is not guessed at", () => {
      const folded: PullRequestDiffFileRow = { ...fileRow, expanded: false };
      const onTargetSettled = vi.fn();
      renderDiff({
        rows: [folded],
        target: { nonce: 3, path: "src/a.ts", threadId: "THREAD_9" },
        onTargetSettled,
      });

      expect(onTargetSettled).not.toHaveBeenCalled();
    });
  });
});
