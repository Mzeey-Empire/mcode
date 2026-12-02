import type { PullRequestIdentity } from "@mcode/contracts/pull-requests";
import { useUiStore } from "@/stores/uiStore";
import {
  getPullRequestDetailKey,
  PULL_REQUEST_SCREEN_SURFACE,
  usePullRequestDetailStore,
} from "./pullRequestDetailStore";
import { usePullRequestStore } from "./pullRequestStore";

/**
 * Find the identity behind an entry key from the inbox, then from the detail
 * cache. A pull request opened from outside every inbox section lives only in
 * the cache, so history and reopening must not depend on the inbox alone.
 */
export function resolvePullRequestIdentity(key: string): PullRequestIdentity | null {
  const summary = usePullRequestStore.getState().entities[key];
  if (summary) return summary.identity;
  return usePullRequestDetailStore.getState().entries[key]?.identity ?? null;
}

/**
 * Show any pull request on the Pull requests screen by identity, whether or not
 * an inbox section lists it. The inbox keeps a row selected only when it lists
 * this pull request, so an outside pull request opens with no row selected.
 * Opens the screen's detail without waiting for the screen to mount.
 */
export function openPullRequestOnScreen(identity: PullRequestIdentity): void {
  const key = getPullRequestDetailKey(identity);
  const listed = key in usePullRequestStore.getState().entities;
  usePullRequestStore.getState().setSelectedKey(listed ? key : null);
  usePullRequestDetailStore.getState().open(PULL_REQUEST_SCREEN_SURFACE, identity);
  useUiStore.getState().setPrimarySurface("pullRequests");
}
