import type { ChecksStatus, LinkChecks } from "@mcode/contracts/github";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";

/** Checks the client holds per thread and PR number, each tagged with the link generation it was read for. */
export type LinkChecksCache = Readonly<Record<string, Readonly<Record<number, LinkChecks>>>>;

const EMPTY_LINKS: Readonly<Record<number, LinkChecks>> = Object.freeze({});

/** The cached entries of one thread, never null so selectors stay referentially stable. */
export function threadLinkChecks(cache: LinkChecksCache, threadId: string): Readonly<Record<number, LinkChecks>> {
  return cache[threadId] ?? EMPTY_LINKS;
}

/**
 * Checks that may be shown for a link: only when the link and the cached result both carry a
 * generation and the two are equal. A result read for an earlier link with the same number never paints.
 */
export function paintedChecks(
  link: Pick<ThreadPullRequest, "linkVersion"> | undefined,
  entry: LinkChecks | undefined,
): ChecksStatus | null {
  if (!link || !entry) return null;
  if (link.linkVersion == null || entry.linkVersion == null) return null;
  return link.linkVersion === entry.linkVersion ? entry.checks : null;
}

/** Reads one link's painted checks out of the cache. */
export function paintedChecksFor(
  cache: LinkChecksCache,
  threadId: string,
  link: Pick<ThreadPullRequest, "number" | "linkVersion"> | undefined,
): ChecksStatus | null {
  return paintedChecks(link, link ? cache[threadId]?.[link.number] : undefined);
}

/**
 * Applies one result to the cache. The result is dropped when the thread holds no link with that number
 * and generation, or when a newer read of the same generation is already cached.
 */
export function acceptLinkChecks(
  cache: LinkChecksCache,
  threadId: string,
  links: readonly ThreadPullRequest[],
  incoming: LinkChecks,
): LinkChecksCache {
  const link = links.find((candidate) => candidate.number === incoming.prNumber);
  if (!link || paintedChecks(link, incoming) === null) return cache;
  const existing = cache[threadId]?.[incoming.prNumber];
  if (existing?.linkVersion === incoming.linkVersion && existing.checks.fetchedAt > incoming.checks.fetchedAt) return cache;
  return { ...cache, [threadId]: { ...cache[threadId], [incoming.prNumber]: incoming } };
}

/** Evicts every entry whose link is gone or now carries a different generation. */
export function retainLinkChecks(
  cache: LinkChecksCache,
  threadId: string,
  links: readonly ThreadPullRequest[],
): LinkChecksCache {
  const held = cache[threadId];
  if (!held) return cache;
  const kept = Object.entries(held).filter(([number, entry]) => {
    const link = links.find((candidate) => candidate.number === Number(number));
    return paintedChecks(link, entry) !== null;
  });
  if (kept.length === Object.keys(held).length) return cache;
  if (kept.length === 0) return withoutThreadChecks(cache, threadId);
  return { ...cache, [threadId]: Object.fromEntries(kept) };
}

/** Drops everything cached for threads that no longer exist. */
export function withoutThreadChecks(cache: LinkChecksCache, ...threadIds: string[]): LinkChecksCache {
  if (!threadIds.some((id) => id in cache)) return cache;
  const drop = new Set(threadIds);
  return Object.fromEntries(Object.entries(cache).filter(([id]) => !drop.has(id)));
}
