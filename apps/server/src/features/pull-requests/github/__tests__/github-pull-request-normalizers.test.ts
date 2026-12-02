import { describe, expect, it } from "vitest";
import {
  normalizeGithubPullRequest,
  normalizeThreadPullRequestState,
  parseGithubBranchPullRequests,
  parseGithubPullRequestNode,
  parseGithubThreadPullRequest,
} from "../github-pull-request-normalizers.js";

function githubSummaryNode(overrides: Record<string, unknown> = {}) {
  return {
    id: "PR_node",
    number: 42,
    url: "https://github.com/o/r/pull/42",
    title: "Pull request inbox",
    state: "OPEN",
    isDraft: false,
    additions: 1,
    deletions: 0,
    updatedAt: "2026-07-11T12:00:00.000Z",
    author: null,
    repository: { id: "R_repo", name: "r", owner: { login: "o" } },
    headRefName: "feature",
    headRefOid: "a".repeat(40),
    headRepository: null,
    baseRefName: "main",
    baseRefOid: "b".repeat(40),
    baseRepository: { defaultBranchRef: { name: "main" } },
    comments: { totalCount: 0 },
    commits: { nodes: [] },
    reviewRequests: { nodes: [] },
    ...overrides,
  };
}

function baseIsDefaultFor(overrides: Record<string, unknown>): boolean | undefined {
  const node = parseGithubPullRequestNode(githubSummaryNode(overrides));
  if (!node) throw new Error("fixture node failed to parse");
  return normalizeGithubPullRequest(node, ["authored"])?.baseIsDefault;
}

describe("pull request base branch", () => {
  it("is the default only when it matches the base repository's default branch", () => {
    const develop = { baseRepository: { defaultBranchRef: { name: "develop" } } };
    expect(baseIsDefaultFor({ ...develop, baseRefName: "develop" })).toBe(true);
    expect(baseIsDefaultFor({ ...develop, baseRefName: "main" })).toBe(false);
  });

  it("is not the default when the repository reports no default branch", () => {
    expect(baseIsDefaultFor({ baseRepository: { defaultBranchRef: null } })).toBe(false);
    expect(baseIsDefaultFor({ baseRepository: null })).toBe(false);
  });
});

describe("thread PR normalization", () => {
  it("maps an open draft to draft while a merged draft stays merged", () => {
    expect(normalizeThreadPullRequestState("OPEN", true)).toBe("draft");
    expect(normalizeThreadPullRequestState("MERGED", true)).toBe("merged");
    expect(normalizeThreadPullRequestState("CLOSED", true)).toBe("closed");
  });

  it("normalizes GitHub state and bounds the PR title at the boundary", () => {
    expect(parseGithubThreadPullRequest({ number: 7, state: "MERGED", isDraft: false,
      title: "x".repeat(600), url: "https://github.com/o/r/pull/7" }))
      .toEqual({ number: 7, state: "merged", title: "x".repeat(512), url: "https://github.com/o/r/pull/7" });
  });

  it("rejects malformed GitHub states and missing draft metadata", () => {
    expect(parseGithubThreadPullRequest({ number: 7, state: "UNKNOWN", isDraft: false, title: "Feature", url: "https://github.com/o/r/pull/7" })).toBeNull();
    expect(parseGithubThreadPullRequest({ number: 7, state: "OPEN", title: "Feature", url: "https://github.com/o/r/pull/7" })).toBeNull();
  });

  it("keeps PRs from every page of branch discovery", () => {
    const pages = [
      { data: { repository: { pullRequests: { nodes: [
        { number: 1, state: "OPEN", isDraft: true, title: "Draft feature", url: "https://github.com/o/r/pull/1", headRepository: { nameWithOwner: "o/r" } },
      ] } } } },
      { data: { repository: { pullRequests: { nodes: [
        { number: 2, state: "MERGED", isDraft: false, title: "Merged feature", url: "https://github.com/o/r/pull/2", headRepository: { nameWithOwner: "o/r" } },
      ] } } } },
    ];
    expect(parseGithubBranchPullRequests(pages, "o/r")).toEqual([
      { number: 1, state: "draft", title: "Draft feature", url: "https://github.com/o/r/pull/1" },
      { number: 2, state: "merged", title: "Merged feature", url: "https://github.com/o/r/pull/2" },
    ]);
    expect(() => parseGithubBranchPullRequests([{ data: { repository: null } }], "o/r")).toThrow();
  });
});
