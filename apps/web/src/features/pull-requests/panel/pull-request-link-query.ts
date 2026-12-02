import type { PullRequestTarget } from "@mcode/contracts/github";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import type { ThreadPullRequestLinkResult } from "@mcode/contracts/thread-pull-request-links";
import { repositoryOfPullRequestUrl } from "@/features/conversation/composer/execution/pull-request-pick";

/** What the person typed into the link field. */
export type LinkQuery =
  | { readonly kind: "all" }
  | { readonly kind: "number"; readonly number: number }
  | { readonly kind: "url"; readonly repository: string; readonly number: number }
  | { readonly kind: "text"; readonly text: string };

const PULL_REQUEST_URL = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/i;

/** Reads the field: a pasted pull request URL, `#123` or `123`, a title word, or nothing yet. */
export function parseLinkQuery(raw: string): LinkQuery {
  const text = raw.trim();
  if (text === "") return { kind: "all" };
  const url = PULL_REQUEST_URL.exec(text);
  if (url) return { kind: "url", repository: url[1]!, number: Number(url[2]) };
  const digits = text.replace(/^#/, "");
  if (/^\d+$/.test(digits)) return { kind: "number", number: Number(digits) };
  return { kind: "text", text };
}

/** The GitHub search text for a query: a pasted URL is searched by its number, since the repository is the workspace's. */
export function searchTextFor(query: LinkQuery): string {
  switch (query.kind) {
    case "all":
      return "";
    case "number":
    case "url":
      return String(query.number);
    case "text":
      return query.text;
  }
}

/** Whether the pasted URL names a repository other than the thread's own. Unknown own repository never says so. */
export function isOtherRepository(query: LinkQuery, ownRepository: string | null): query is Extract<LinkQuery, { kind: "url" }> {
  return query.kind === "url" && ownRepository !== null && query.repository.toLowerCase() !== ownRepository;
}

/** Why a suggestion cannot be picked, or null when it can. */
export type SuggestionBlock = "linked" | "number-only" | null;

/**
 * Whether the thread already holds this pull request, or holds its number without a repository. A number-only
 * link is never matched to a repository by guessing, so its number blocks the pick until that link is unlinked.
 */
export function suggestionBlock(target: PullRequestTarget, links: readonly ThreadPullRequest[]): SuggestionBlock {
  const repository = repositoryOfPullRequestUrl(target.url)?.toLowerCase() ?? null;
  const held = links.find((link) => link.number === target.number);
  if (!held) return null;
  const heldRepository = held.repository?.trim().toLowerCase();
  if (!heldRepository) return "number-only";
  return heldRepository === repository ? "linked" : null;
}

/** The address a pick is linked by. A suggestion whose URL names no GitHub repository cannot be linked. */
export function suggestionLinkUrl(target: PullRequestTarget): string | null {
  const repository = repositoryOfPullRequestUrl(target.url);
  return repository ? `https://github.com/${repository}/pull/${target.number}` : null;
}

const STATE_ORDER: Record<PullRequestTarget["state"], number> = { open: 0, draft: 1, merged: 2, closed: 3 };

/** At most this many suggestions show, open ones first, so the field stays a glance and a typed number narrows it. */
const MAX_SUGGESTIONS = 5;

/** The suggestions to show: open before draft before merged before closed, in the order GitHub gave within a state. */
export function orderSuggestions(targets: readonly PullRequestTarget[], limit = MAX_SUGGESTIONS): PullRequestTarget[] {
  return targets
    .map((target, index) => ({ target, index }))
    .sort((a, b) => STATE_ORDER[a.target.state] - STATE_ORDER[b.target.state] || a.index - b.index)
    .slice(0, limit)
    .map(({ target }) => target);
}

/** What the field says about one link attempt, and whether the attempt ended the linking. */
export interface LinkOutcomeNotice {
  readonly done: boolean;
  readonly text: string;
}

/** The two or three words a tight row shows for a refused link; the full sentence goes in its tooltip. */
export function linkOutcomeLabel(result: ThreadPullRequestLinkResult): string {
  switch (result.outcome) {
    case "otherRepository":
      return "Another repository";
    case "numberTaken":
      return "Number taken";
    case "invalid":
      return "Not a pull request";
    case "unreadable":
      return "Couldn’t read it";
    case "linked":
    case "alreadyLinked":
      return "Linked";
  }
}

/** The sentence for one `thread.pullRequest.link` outcome. A `linked` outcome has none: the new row says it. */
export function linkOutcomeNotice(result: ThreadPullRequestLinkResult): LinkOutcomeNotice {
  switch (result.outcome) {
    case "linked":
      return { done: true, text: "" };
    case "alreadyLinked":
      return { done: false, text: `#${result.link.number} is already linked to this thread.` };
    case "numberTaken": {
      const held = result.link.repository?.trim();
      return {
        done: false,
        text: held
          ? `#${result.link.number} is already linked from ${held}.`
          : `Unlink the number-only #${result.link.number} first`,
      };
    }
    case "invalid":
    case "otherRepository":
    case "unreadable":
      return { done: false, text: result.reason };
  }
}
