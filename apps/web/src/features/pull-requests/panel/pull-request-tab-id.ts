import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";

/**
 * The rail tab id of one pull request: `owner/repository#number`, lowercased because GitHub names ignore case.
 * Every spelling of one pull request maps to one id, so opening it twice focuses the tab it already has.
 */
export function pullRequestTabEntryId(repository: string, number: number): string {
  return `${repository.trim().toLowerCase()}#${number}`;
}

/** The owner, repository, and number a tab id names, or null when the id is malformed. */
export function parsePullRequestTabEntryId(
  entryId: string,
): { readonly owner: string; readonly repository: string; readonly number: number } | null {
  const match = /^([^/#\s]+)\/([^/#\s]+)#(\d+)$/.exec(entryId);
  if (!match) return null;
  const number = Number(match[3]);
  return Number.isSafeInteger(number) && number > 0
    ? { owner: match[1]!, repository: match[2]!, number }
    : null;
}

/** The tab id a stored link opens. */
export function linkTabEntryId(link: Pick<ThreadPullRequest, "repository" | "number">): string {
  return pullRequestTabEntryId(link.repository, link.number);
}

/**
 * The repository the thread's links share, lowercased. A link can only point into the thread's own repository,
 * so any link stands for it; null when the thread has none.
 */
export function threadOwnRepository(links: readonly Pick<ThreadPullRequest, "repository">[]): string | null {
  return links[0]?.repository.trim().toLowerCase() ?? null;
}
