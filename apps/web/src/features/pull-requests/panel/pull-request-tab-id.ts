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

/**
 * The tab id a stored link opens, or null for a link made by number alone: without a repository it names no
 * pull request, so there is nothing to look up and nothing to open.
 */
export function linkTabEntryId(link: Pick<ThreadPullRequest, "repository" | "number">): string | null {
  const repository = link.repository?.trim();
  return repository ? pullRequestTabEntryId(repository, link.number) : null;
}

/**
 * The repository the thread's links share, lowercased. A link can only point into the thread's own repository,
 * so any link that names one stands for it; null when no link does.
 */
export function threadOwnRepository(links: readonly Pick<ThreadPullRequest, "repository">[]): string | null {
  const named = links.find((link) => link.repository?.trim());
  return named?.repository?.trim().toLowerCase() ?? null;
}
