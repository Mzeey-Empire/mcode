import type { PullRequestStackMembership, StackMemberships } from "@mcode/contracts/models/pull-request-stack";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import {
  PULL_REQUEST_STACKS_READ_MAX,
  type PullRequestStacksRequest,
  type PullRequestStacksResult,
} from "@mcode/contracts/pull-requests";

/** The fields of a pull request the stack reads need, so a pull request on screen with no link can take part. */
export type StackReadLink = Pick<ThreadPullRequest, "number" | "state" | "repository">;

/** A linked pull request whose GitHub stack is worth asking about. */
export interface StackReadTarget {
  readonly owner: string;
  readonly repository: string;
  readonly number: number;
}

/**
 * The links to ask GitHub about: the unmerged ones. A merged or closed link no longer decides how a stack reads.
 */
export function stackReadTargets(links: readonly StackReadLink[]): StackReadTarget[] {
  const targets: StackReadTarget[] = [];
  for (const link of links) {
    if (link.state !== "open" && link.state !== "draft") continue;
    const [owner, repository] = link.repository.split("/");
    if (!owner || !repository) continue;
    targets.push({ owner, repository, number: link.number });
  }
  return targets.slice(0, PULL_REQUEST_STACKS_READ_MAX);
}

/** A key that changes exactly when the answer GitHub would give can change: the set of asked pull requests. */
export function stackReadKey(targets: readonly StackReadTarget[]): string {
  return targets.map((target) => `${target.owner}/${target.repository}#${target.number}`.toLowerCase()).sort().join(",");
}

/** The request that reads the stacks of every target at once. */
export function stackReadRequest(targets: readonly StackReadTarget[]): PullRequestStacksRequest {
  return { operationId: crypto.randomUUID(), provider: "github", pullRequests: [...targets] };
}

/**
 * Each linked pull request's GitHub stack, keyed by number, which is how the shared chain derivation looks it up.
 * A number that two linked repositories both use is left out, so one repository's stack never orders the other's
 * pull request; those fall back to their branches.
 */
export function indexStackMemberships(
  links: readonly StackReadLink[],
  result: Extract<PullRequestStacksResult, { ok: true }>,
): StackMemberships {
  const repositoriesByNumber = new Map<number, Set<string>>();
  for (const link of links) {
    const repositories = repositoriesByNumber.get(link.number) ?? new Set<string>();
    repositories.add(link.repository.toLowerCase());
    repositoriesByNumber.set(link.number, repositories);
  }
  const memberships = new Map<number, PullRequestStackMembership>();
  for (const { owner, repository, stack } of result.stacks) {
    const name = `${owner}/${repository}`.toLowerCase();
    for (const member of stack.members) {
      const repositories = repositoriesByNumber.get(member.number);
      // A member another repository's link shares a number with cannot be told apart, so it stays unclaimed.
      if (repositories && (repositories.size > 1 || !repositories.has(name))) continue;
      memberships.set(member.number, stack);
    }
  }
  return memberships;
}
