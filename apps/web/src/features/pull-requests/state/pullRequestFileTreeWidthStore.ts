import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { PullRequestDetailPlacement } from "../surfaces/PullRequestDetailToolbar";

/** Narrowest the changed-file tree may be dragged. */
export const PULL_REQUEST_FILE_TREE_MIN_WIDTH = 160;
/** Widest the tree may be in any window; a wider tree reads as a second pane, not a file list. */
export const PULL_REQUEST_FILE_TREE_MAX_WIDTH = 640;
/** The diff keeps at least this much beside a widened tree, so dragging never squeezes code out of view. */
export const PULL_REQUEST_DIFF_MIN_WIDTH = 240;

/** Widths the tree opens at and returns to on a double-click of its seam: the right panel is narrower than the screen. */
export const PULL_REQUEST_FILE_TREE_DEFAULT_WIDTHS: Readonly<Record<PullRequestDetailPlacement, number>> = {
  panel: 200,
  screen: 240,
};

/**
 * Widest the tree may be on `placement` when its container is `containerWidth` px wide. An unmeasured container
 * (width 0) leaves only the absolute cap. The surface's default width is a floor: the tree was fixed at that width
 * before it could be resized, so a narrow pane must never squeeze it below what it used to show.
 */
export function pullRequestFileTreeMaxWidth(containerWidth: number, placement: PullRequestDetailPlacement): number {
  if (containerWidth <= 0) return PULL_REQUEST_FILE_TREE_MAX_WIDTH;
  return Math.max(
    PULL_REQUEST_FILE_TREE_DEFAULT_WIDTHS[placement],
    Math.min(PULL_REQUEST_FILE_TREE_MAX_WIDTH, containerWidth - PULL_REQUEST_DIFF_MIN_WIDTH),
  );
}

/** Rounds `width` to a whole pixel between the minimum and the surface's maximum; non-finite input becomes the minimum. */
export function clampPullRequestFileTreeWidth(
  width: number,
  containerWidth: number,
  placement: PullRequestDetailPlacement,
): number {
  if (!Number.isFinite(width)) return PULL_REQUEST_FILE_TREE_MIN_WIDTH;
  const max = pullRequestFileTreeMaxWidth(containerWidth, placement);
  return Math.min(max, Math.max(PULL_REQUEST_FILE_TREE_MIN_WIDTH, Math.round(width)));
}

type TreeWidths = Record<PullRequestDetailPlacement, number>;

/** The tree's remembered widths, one per surface; stored data is untrusted, so anything unusable falls back to the default. */
function readPersistedWidths(persisted: unknown): TreeWidths {
  const stored = typeof persisted === "object" && persisted !== null && "widths" in persisted ? persisted.widths : null;
  const read = (placement: PullRequestDetailPlacement): number => {
    const value = typeof stored === "object" && stored !== null ? (stored as Partial<Record<string, unknown>>)[placement] : undefined;
    return typeof value === "number" ? clampPullRequestFileTreeWidth(value, 0, placement) : PULL_REQUEST_FILE_TREE_DEFAULT_WIDTHS[placement];
  };
  return { panel: read("panel"), screen: read("screen") };
}

/** Remembered tree widths and the actions that change them. */
export interface PullRequestFileTreeWidthState {
  /** The width the viewer chose per surface, kept apart from the container so a narrow pane does not overwrite it. */
  widths: TreeWidths;
  /** Remember `width` for one surface, at least the minimum. The container's maximum applies where the tree is drawn. */
  setWidth: (placement: PullRequestDetailPlacement, width: number) => void;
  /** Return one surface to its default width. */
  resetWidth: (placement: PullRequestDetailPlacement) => void;
}

/**
 * The changed-file tree's width, remembered per surface (right panel and Pull requests screen) and persisted to
 * localStorage, so a width chosen once holds on every pull request and after a restart.
 */
export const usePullRequestFileTreeWidthStore = create<PullRequestFileTreeWidthState>()(
  persist(
    (set) => ({
      widths: { ...PULL_REQUEST_FILE_TREE_DEFAULT_WIDTHS },
      setWidth: (placement, width) =>
        set((state) => ({ widths: { ...state.widths, [placement]: clampPullRequestFileTreeWidth(width, 0, placement) } })),
      resetWidth: (placement) =>
        set((state) => ({ widths: { ...state.widths, [placement]: PULL_REQUEST_FILE_TREE_DEFAULT_WIDTHS[placement] } })),
    }),
    {
      name: "mcode-pull-request-file-tree-width",
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({ widths: state.widths }),
      merge: (persisted, current) => ({ ...current, widths: readPersistedWidths(persisted) }),
    },
  ),
);
