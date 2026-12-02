import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import type { ThreadPullRequestLinkResult } from "@mcode/contracts/thread-pull-request-links";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useToastStore } from "@/stores/toastStore";
import { getTransport } from "@/transport";
import { githubPullRequestUrl } from "../surfaces/PullRequestUnavailable";
import { linkOutcomeLabel, linkOutcomeNotice } from "./pull-request-link-query";
import { usePullRequestPanelStore } from "./pullRequestPanelStore";

function linksOf(threadId: string): readonly ThreadPullRequest[] | undefined {
  return useWorkspaceStore.getState().threads.find((thread) => thread.id === threadId)?.pull_requests;
}

/**
 * Keeps the thread's links in step with a committed result without waiting for the server's push. The push
 * carries the same state and replaces the list again, so the two never disagree.
 */
function holdLink(threadId: string, link: ThreadPullRequest): void {
  const links = linksOf(threadId);
  if (!links) return;
  useWorkspaceStore.getState().applyThreadPullRequests(threadId, [...links.filter((held) => held.number !== link.number), link]);
}

function dropLink(threadId: string, number: number): void {
  const links = linksOf(threadId);
  if (!links?.some((held) => held.number === number)) return;
  useWorkspaceStore.getState().applyThreadPullRequests(threadId, links.filter((held) => held.number !== number));
}

/**
 * Links a pull request URL to a thread as a manual link and returns the server's outcome. A link that exists
 * after the call, new or not, is held in the thread, and its checks are read so its row shows them.
 */
export async function linkPullRequestToThread(threadId: string, url: string): Promise<ThreadPullRequestLinkResult> {
  const result = await getTransport().linkThreadPullRequest(threadId, url);
  if (result.outcome === "linked" || result.outcome === "alreadyLinked") {
    holdLink(threadId, result.link);
    void usePullRequestPanelStore.getState().loadList(threadId);
  }
  return result;
}

/**
 * Removes a thread's link by number, which also clears a link made by number alone. A failure to reach the
 * server shows as a toast and leaves the link in place; returns whether the link is gone.
 */
export async function unlinkPullRequestFromThread(threadId: string, number: number): Promise<boolean> {
  try {
    await getTransport().unlinkThreadPullRequest(threadId, number);
  } catch (error) {
    useToastStore.getState().show({
      kind: "failed",
      title: `Couldn’t unlink #${number}`,
      meta: error instanceof Error ? error.message : "The server could not be reached.",
    });
    return false;
  }
  // Both outcomes mean the thread no longer holds the link: `notLinked` is another client having removed it first.
  dropLink(threadId, number);
  return true;
}

/** Why a link did not happen, in two or three words and in full. */
export interface LinkRefusal {
  readonly label: string;
  readonly reason: string;
}

/**
 * Links a pull request, named by repository and number, as a manual link. Returns null when it is linked after
 * the call, else why not.
 */
export async function tryLinkPullRequest(threadId: string, repository: string, number: number): Promise<LinkRefusal | null> {
  try {
    const result = await linkPullRequestToThread(threadId, githubPullRequestUrl(repository, number));
    if (result.outcome === "linked" || result.outcome === "alreadyLinked") return null;
    return { label: linkOutcomeLabel(result), reason: linkOutcomeNotice(result).text };
  } catch (error) {
    return { label: "Couldn’t link", reason: error instanceof Error && error.message ? error.message : "The server could not be reached." };
  }
}

/** Tells the person why a link was refused, for a caller with no place of its own to say it. */
export function showLinkRefusal(number: number, refusal: LinkRefusal): void {
  useToastStore.getState().show({ kind: "failed", title: `Couldn’t link #${number}`, meta: refusal.reason });
}
