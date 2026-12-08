import { create } from "zustand";
import { usePullRequestCommitsStore } from "./pullRequestCommitsStore";

/** One pending request to show a review thread in the Code tab. */
export interface PullRequestCodeRevealRequest {
  identityKey: string;
  /** The file the thread sits in. */
  path: string;
  threadId: string;
  /** Distinguishes two requests for the same thread, so asking again scrolls again. */
  nonce: number;
}

/** The hand-off from Show in Code (a comment or a Timeline event) to the Code tab that fulfils it. */
export interface PullRequestCodeRevealState {
  request: PullRequestCodeRevealRequest | null;
  /**
   * Ask the Code tab to show a thread. It resets the comparison to All commits, because a thread is written against
   * the head and no single commit's diff holds it.
   */
  show: (input: { identityKey: string; path: string; threadId: string }) => void;
  /** The Code tab placed the request. A newer request is left alone. */
  settle: (nonce: number) => void;
  reset: () => void;
}

let nonce = 0;

/** Pending Show in Code request. */
export const usePullRequestCodeRevealStore = create<PullRequestCodeRevealState>((set, get) => ({
  request: null,
  show: ({ identityKey, path, threadId }) => {
    usePullRequestCommitsStore.getState().select(identityKey, null);
    nonce += 1;
    set({ request: { identityKey, path, threadId, nonce } });
  },
  settle: (settledNonce) => {
    if (get().request?.nonce === settledNonce) set({ request: null });
  },
  reset: () => set({ request: null }),
}));
