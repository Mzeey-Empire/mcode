import { create } from "zustand";
import type { PullRequestDetailPlacement } from "../surfaces/PullRequestDetailToolbar";

/**
 * Where the changed-file tree starts. The Pull requests screen has room for it; in the right panel
 * the diffs would keep about 40 characters of code beside it, so it starts hidden there.
 */
export const PULL_REQUEST_FILE_TREE_DEFAULTS: Readonly<Record<PullRequestDetailPlacement, boolean>> = {
  screen: true,
  panel: false,
};

/** Session-only file tree visibility, one toggle per surface and shared by every thread and pull request. */
export interface PullRequestFileTreeState {
  visible: Record<PullRequestDetailPlacement, boolean>;
  toggle: (placement: PullRequestDetailPlacement) => void;
  reset: () => void;
}

/**
 * Remembers each surface's file tree toggle until the app restarts. It is not persisted, so a restart
 * restores {@link PULL_REQUEST_FILE_TREE_DEFAULTS}, and it is not keyed by pull request or thread, so a
 * choice made on one pull request holds on the next.
 */
export const usePullRequestFileTreeStore = create<PullRequestFileTreeState>((set) => ({
  visible: { ...PULL_REQUEST_FILE_TREE_DEFAULTS },
  toggle: (placement) =>
    set((state) => ({ visible: { ...state.visible, [placement]: !state.visible[placement] } })),
  reset: () => set({ visible: { ...PULL_REQUEST_FILE_TREE_DEFAULTS } }),
}));
