import type { ChecksStatus } from "@mcode/contracts/github";
import { arrangeByStack, type StackMemberships } from "@mcode/contracts/models/pull-request-stack";
import { rankPullRequests, type ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";

/** One link of the list with the checks painted for it. */
export interface PullRequestListEntry {
  readonly link: ThreadPullRequest;
  readonly checks: ChecksStatus | null;
}

/**
 * How soon a link needs the user: failing checks first, then running ones, then everything else. A link made by
 * number alone is unresolved and has no repository, so nothing can be read or opened for it and it closes the list.
 */
function attentionRank(entry: PullRequestListEntry): number {
  const { link, checks } = entry;
  if (link.state === "unresolved" && !link.repository) return 3;
  if (link.state !== "open" && link.state !== "draft") return 2;
  if (checks?.aggregate === "failing") return 0;
  return checks?.aggregate === "pending" ? 1 : 2;
}

/**
 * Orders the list: pull requests with failing checks, then running checks, then the rest in the shared rank
 * (open, draft, unresolved, merged, closed; newest first). Merged and closed pull requests never lead on checks,
 * because their checks can no longer change what happens to them.
 */
export function orderPullRequestList(entries: readonly PullRequestListEntry[]): PullRequestListEntry[] {
  const rankOf = new Map(rankPullRequests(entries.map((entry) => entry.link)).map((link, index) => [link, index]));
  return [...entries].sort(
    (a, b) => attentionRank(a) - attentionRank(b) || (rankOf.get(a.link) ?? 0) - (rankOf.get(b.link) ?? 0),
  );
}

/** One row of the list: a link's entry and where it sits among the pull requests it is stacked with. */
export interface PullRequestListRow {
  readonly entry: PullRequestListEntry;
  /** How many of the stack's linked pull requests sit below this one; each level indents the row. */
  readonly depth: number;
  /** The unmerged pull request this one sits on, or null when it stands alone or is at the bottom. */
  readonly parent: number | null;
}

/**
 * Nests stacked pull requests below their base within the ranked list: a stack sits together, bottom first,
 * where its best-ranked member sat. Stored links are read, never changed, and no link is added.
 */
export function arrangePullRequestList(
  entries: readonly PullRequestListEntry[],
  memberships: StackMemberships,
): PullRequestListRow[] {
  const entryOf = new Map(entries.map((entry) => [entry.link, entry]));
  return arrangeByStack(entries.map((entry) => entry.link), memberships).flatMap((row) => {
    const entry = entryOf.get(row.item);
    return entry ? [{ entry, depth: row.depth, parent: row.parent }] : [];
  });
}

/**
 * The base branch a row names, or null when it is the one the thread started from. Most pull requests target
 * that branch, so naming it on every row is noise; a different base is the thing worth reading.
 */
export function rowBaseBranch(link: Pick<ThreadPullRequest, "baseBranch">, threadBaseBranch: string | null): string | null {
  if (!link.baseBranch || link.baseBranch === threadBaseBranch) return null;
  return link.baseBranch;
}

/** The label a rail tab shows for a pull request: its number and title, with the repository only when it is not the thread's own. */
export function pullRequestTabLabel(input: {
  readonly repository: string;
  readonly number: number;
  readonly title: string | null;
  readonly ownRepository: string | null;
}): string {
  const prefix = input.ownRepository !== null && input.repository.toLowerCase() === input.ownRepository ? "" : input.repository;
  const name = `${prefix}#${input.number}`;
  return input.title ? `${name} ${input.title}` : name;
}
