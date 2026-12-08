import type {
  PullRequestCommit,
  PullRequestCommitsResult,
  PullRequestDetail,
  PullRequestGetResult,
  PullRequestIdentity,
  PullRequestMergeState,
  PullRequestResolveResult,
} from "@mcode/contracts/pull-requests";
import { createMockPullRequestChecks } from "@mcode/contracts/testing";

/** The default pull request identity used across the pull request tests. */
export const FIXTURE_IDENTITY: PullRequestIdentity = {
  provider: "github",
  repositoryNodeId: "repo-node",
  owner: "Mzeey-Empire",
  repository: "mcode",
  number: 42,
};

/** GitHub's merge state for a pull request that merges now, for a viewer with write access. */
export function createPullRequestMergeState(overrides: Partial<PullRequestMergeState> = {}): PullRequestMergeState {
  return {
    status: "clean",
    viewerCanMerge: true,
    viewerCanEnableAutoMerge: true,
    viewerCanDisableAutoMerge: true,
    autoMergeAllowed: true,
    autoMerge: null,
    queueRequired: false,
    ...overrides,
  };
}

/** A loaded, open, passing pull request detail. Pass only the fields a test is about. */
export function createPullRequestDetail(overrides: Partial<PullRequestDetail> = {}): PullRequestDetail {
  return {
    identity: FIXTURE_IDENTITY,
    providerNodeId: "pull-request-node",
    url: "https://github.com/Mzeey-Empire/mcode/pull/42",
    title: "Keep pull request state legible across surfaces",
    body: "Remote description",
    author: {
      providerNodeId: "actor-node",
      login: "octocat",
      avatarUrl: "https://avatars.githubusercontent.com/u/583231",
      profileUrl: "https://github.com/octocat",
    },
    state: "open",
    readiness: "ready",
    head: { owner: "contributor", repository: "mcode", name: "feature/pr-detail", oid: "a".repeat(40) },
    base: { owner: "Mzeey-Empire", repository: "mcode", name: "main", oid: "b".repeat(40) },
    additions: 128,
    deletions: 34,
    changedFiles: 7,
    createdAt: "2026-07-10T12:00:00.000Z",
    updatedAt: "2026-07-11T12:00:00.000Z",
    mergeability: "mergeable",
    mergeMethods: ["merge", "squash"],
    defaultMergeMethod: "squash",
    reviewDecision: "review_required",
    reviewers: [],
    checks: createMockPullRequestChecks("passing"),
    checkCount: 4,
    commentCount: 3,
    reviewThreadCount: 1,
    ...overrides,
  };
}

/** Freshness fields every successful read carries, measured from `fetchedAtMs`. */
export function pullRequestFreshness(fetchedAtMs: number = Date.now()) {
  return {
    snapshotVersion: "snapshot-1",
    fetchedAt: new Date(fetchedAtMs).toISOString(),
    staleAt: new Date(fetchedAtMs + 30_000).toISOString(),
    boundedData: null,
  } as const;
}

/** The successful `get` result for a detail read. */
export function createDetailGetResult(
  detail: PullRequestDetail = createPullRequestDetail(),
  fetchedAtMs: number = Date.now(),
): PullRequestGetResult {
  return { ok: true, resource: "detail", item: detail, ...pullRequestFreshness(fetchedAtMs) };
}

/** What `pullRequest.resolve` returns for a pull request: the identity and the few fields it carries. */
export function createResolveResult(detail: PullRequestDetail = createPullRequestDetail()): PullRequestResolveResult {
  return {
    ok: true,
    identity: detail.identity,
    url: detail.url,
    title: detail.title,
    state: detail.state,
    readiness: detail.readiness,
    author: detail.author,
    openedAt: detail.createdAt,
  };
}

/** A 40 character oid whose first four digits are `index` in hex, so each index has its own SHA prefix. */
export function fixtureOid(index: number): string {
  return (index.toString(16).padStart(4, "0") + "ab".repeat(18)).slice(0, 40);
}

/** One commit of the fixture pull request; its first parent is the previous index. */
export function createPullRequestCommit(
  index: number,
  overrides: Partial<PullRequestCommit> = {},
): PullRequestCommit {
  return {
    oid: fixtureOid(index),
    abbreviatedOid: fixtureOid(index).slice(0, 7),
    parentOid: fixtureOid(index - 1),
    subject: `Commit ${index}`,
    committedAt: "2026-07-10T12:00:00.000Z",
    additions: index,
    deletions: 1,
    changedFiles: 2,
    ...overrides,
  };
}

/** A successful commits page for the fixture head. */
export function createCommitsResult(
  items: PullRequestCommit[],
  nextCursor: string | null = null,
  headOid: string = "a".repeat(40),
): Extract<PullRequestCommitsResult, { ok: true }> {
  return { ok: true, items, nextCursor, headOid, fetchedAt: "2026-07-11T12:00:00.000Z" };
}
