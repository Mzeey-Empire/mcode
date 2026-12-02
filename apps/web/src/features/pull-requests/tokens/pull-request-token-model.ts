import type { ThreadPullRequest, ThreadPullRequestState } from "@mcode/contracts/models/thread-pull-request";
import type { PullRequestSummary } from "@mcode/contracts/pull-requests";
import { pullRequestTabEntryId } from "../panel/pull-request-tab-id";
import type { PullRequestUrlTarget } from "../pull-request-url";

/** The four lifecycle states a token draws. A pull request whose state is unknown has none. */
export type PullRequestTokenState = Exclude<ThreadPullRequestState, "unresolved">;

/** What a token or its card shows about a pull request, from whatever the client already holds. */
export interface KnownPullRequest {
  readonly state: PullRequestTokenState | null;
  readonly title: string | null;
}

/** What a thread's link or a cached read says about a pull request, before they are merged. */
export interface PullRequestFacts {
  readonly state?: ThreadPullRequestState | null;
  readonly title?: string | null;
}

/** The lifecycle a pull request read reports: an open pull request that is a draft reads as a draft. */
export function lifecycleOfRead(read: Pick<PullRequestSummary, "state" | "readiness">): PullRequestTokenState {
  return read.state === "open" && read.readiness === "draft" ? "draft" : read.state;
}

/** The facts a pull request tab's identity lookup holds. */
export function factsOfKnownHead(known: Pick<PullRequestSummary, "state" | "readiness" | "title">): PullRequestFacts {
  return { state: lifecycleOfRead(known), title: known.title };
}

/** Whether two spellings name one repository; GitHub ignores case in owner and repository names. */
export function sameRepository(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** The thread's link for this pull request, or undefined when the thread does not link it. A number-only link names no repository, so it matches none. */
export function linkOfTarget(
  links: readonly ThreadPullRequest[] | undefined,
  target: PullRequestUrlTarget,
): ThreadPullRequest | undefined {
  return links?.find((link) => link.number === target.number && link.repository != null && sameRepository(link.repository, target.repository));
}

/**
 * Merges the facts the client holds, earliest first: a thread's link is updated by the server's polls, so it
 * outranks a cached read. Each field comes from the first source that has it; a link that is unresolved has no state.
 */
export function mergeKnownFacts(...sources: readonly (PullRequestFacts | undefined)[]): KnownPullRequest {
  let state: PullRequestTokenState | null = null;
  let title: string | null = null;
  for (const source of sources) {
    if (!source) continue;
    if (state === null && source.state && source.state !== "unresolved") state = source.state;
    if (title === null && source.title) title = source.title;
  }
  return { state, title };
}

/** The key a pull request is cached under; every spelling of one pull request shares it. */
export function pullRequestCacheKey(target: PullRequestUrlTarget): string {
  return pullRequestTabEntryId(target.repository, target.number);
}

/**
 * The text a token shows: `#412` in the workspace's own repository, `owner/name#88` anywhere else. While the
 * workspace's repository is unknown a token names its repository in full, because a number alone could point anywhere.
 */
export function pullRequestTokenLabel(target: PullRequestUrlTarget, ownRepository: string | null): string {
  const own = ownRepository !== null && sameRepository(target.repository, ownRepository);
  return own ? `#${target.number}` : `${target.repository}#${target.number}`;
}

/** The word for a state, spoken by screen readers and shown in the card. */
export const PULL_REQUEST_STATE_WORD: Record<PullRequestTokenState, string> = {
  open: "Open",
  draft: "Draft",
  merged: "Merged",
  closed: "Closed",
};

/** The accessible name of a token: what it is, its state, and its title when the client knows them. */
export function pullRequestTokenAriaLabel(label: string, known: KnownPullRequest): string {
  const parts = [`Pull request ${label}`];
  if (known.state) parts.push(PULL_REQUEST_STATE_WORD[known.state].toLowerCase());
  if (known.title) parts.push(known.title);
  return parts.join(", ");
}

/**
 * Whether the context menu offers Link to this thread: only for a pull request in the workspace's own repository
 * that the thread does not hold under any link, since a number-only link of the same number would refuse it.
 */
export function canLinkToThread(input: {
  readonly target: PullRequestUrlTarget;
  readonly threadId: string | null | undefined;
  readonly links: readonly ThreadPullRequest[] | undefined;
  readonly workspaceRepository: string | null | undefined;
}): boolean {
  const { target, threadId, links, workspaceRepository } = input;
  if (!threadId || !links || !workspaceRepository) return false;
  if (!sameRepository(target.repository, workspaceRepository)) return false;
  return !links.some((link) => link.number === target.number);
}
