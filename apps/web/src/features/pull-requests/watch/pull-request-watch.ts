import type { ThreadPullRequest, ThreadPullRequestWatch } from "@mcode/contracts/models/thread-pull-request";

/** The watching eye's tooltip. It says what a watch does and that a click stops it. */
export const WATCHING_EYE_TOOLTIP = "Watching: checks and reviews wake the agent. Click to stop";

/** A watch that is still polling, as opposed to one that has ended. */
export function isWatchActive(watch: ThreadPullRequestWatch | null | undefined): boolean {
  return watch != null && watch.endedReason === null;
}

/**
 * Whether the PR tab shows the watching eye. The eye means a watch is active or a completed watch still has a
 * terminal notice waiting for the thread to go idle; once that notice is delivered or cancelled it goes.
 */
export function isWatchEyeVisible(watch: ThreadPullRequest["watch"]): boolean {
  return isWatchActive(watch) || watch?.terminalNoticePending === true;
}

/** What More offers for a linked PR: stop a watch the eye shows, start one on an open or draft PR, or nothing. */
export type WatchMenuAction = "stop" | "start" | null;

/**
 * The watch entry for a stored link. A pending notice stays cancellable after the PR closes, so stopping
 * does not depend on the PR's state; starting needs a PR that can still change.
 */
export function watchMenuAction(link: ThreadPullRequest | null): WatchMenuAction {
  if (!link) return null;
  if (isWatchEyeVisible(link.watch)) return "stop";
  return link.state === "open" || link.state === "draft" ? "start" : null;
}
