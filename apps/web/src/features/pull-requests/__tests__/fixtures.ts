import type { PullRequestDetail, PullRequestIdentity } from "@mcode/contracts/pull-requests";

/** The default pull request identity used across the pull request tests. */
export const FIXTURE_IDENTITY: PullRequestIdentity = {
  provider: "github",
  repositoryNodeId: "repo-node",
  owner: "Mzeey-Empire",
  repository: "mcode",
  number: 42,
};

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
    checks: { state: "passing" },
    checkCount: 4,
    commentCount: 3,
    reviewThreadCount: 1,
    ...overrides,
  };
}
