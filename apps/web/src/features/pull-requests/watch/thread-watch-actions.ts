import type { ThreadPullRequestWatchResult } from "@mcode/contracts/thread-pull-request-links";
import { useToastStore } from "@/stores/toastStore";
import { getTransport } from "@/transport";

type WatchOutcome = ThreadPullRequestWatchResult["outcome"];

/** Why a start that began no watch began none; `watching` and `wasWatching` mean one is running. */
const NO_WATCH_REASON: Partial<Record<WatchOutcome, string>> = {
  merged: "It is already merged.",
  closed: "It is closed.",
  "until-reached": "Its checks already finished.",
};

function reasonFor(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "The server could not be reached.";
}

/**
 * Starts a watch on one of the thread's linked pull requests. The eye follows the server's published links,
 * so nothing is held here; a PR that needs no watch, or a link that is gone, shows a toast so the click is
 * never silent.
 */
export async function watchThreadPullRequest(threadId: string, number: number): Promise<void> {
  const toasts = useToastStore.getState();
  try {
    const { outcome } = await getTransport().watchThreadPullRequest(threadId, number);
    if (outcome === "notLinked") {
      toasts.show({ kind: "failed", title: `Couldn’t watch #${number}`, meta: "It is no longer linked to this thread." });
      return;
    }
    const reason = NO_WATCH_REASON[outcome];
    if (reason) toasts.show({ kind: "info", title: `Not watching #${number}`, meta: reason });
  } catch (error) {
    toasts.show({ kind: "failed", title: `Couldn’t watch #${number}`, meta: reasonFor(error) });
  }
}

/**
 * Cancels a watch and every notice still pending for it, keeping the link. Returns whether the request
 * reached the server; the eye goes when the server publishes the cancellation.
 */
export async function unwatchThreadPullRequest(threadId: string, number: number): Promise<boolean> {
  try {
    await getTransport().unwatchThreadPullRequest(threadId, number);
    return true;
  } catch (error) {
    useToastStore.getState().show({ kind: "failed", title: `Couldn’t stop watching #${number}`, meta: reasonFor(error) });
    return false;
  }
}
