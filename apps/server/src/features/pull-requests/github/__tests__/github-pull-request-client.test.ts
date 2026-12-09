import { createMockWorkspace } from "@mcode/contracts/testing";
import "reflect-metadata";
import { afterAll, describe, expect, it, vi } from "vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { GithubService } from "../github-service.js";
import { GithubDirectRunner } from "../github-direct-runner.js";
import { GitRepositoryService } from "../../../projects/git/git-repository-service.js";
import { RealGitExecutor } from "../../../projects/git/execution/real-git-executor.js";
import { PULL_REQUEST_COMMENT_HTML_MAX_LENGTH, PULL_REQUEST_CURSOR_COMPONENT_MAX_LENGTH, PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH, type PullRequestIdentity } from "@mcode/contracts/pull-requests";
import type { PullRequestRemoteListRequest, PullRequestViewerContext } from "../pull-request-remote.js";
import {
  GithubPullRequestClient,
  GithubPullRequestClientError,
  GithubPullRequestMutationClientError,
  buildGithubPullRequestQuery,
  type GithubPullRequestCommandRunner,
} from "../github-pull-request-client.js";
import {
  normalizeGithubActor,
  sortGithubTimelineItems,
} from "../github-pull-request-detail-normalizers.js";
import {
  createPullRequestFileLocator,
  decodePullRequestFileLocator,
  normalizeGithubPullRequestFile,
} from "../github-pull-request-file-normalizers.js";

function targetNode(number: number) {
  return { number, title: `PR ${number}`, headRefName: `feature/${number}`, author: { login: "author" },
    isCrossRepository: false, url: `https://github.com/owner/repo/pull/${number}`, state: "OPEN", isDraft: false };
}

function expectedTarget(number: number) {
  return { number, title: `PR ${number}`, headRefName: `feature/${number}`, author: "author",
    isCrossRepository: false, url: `https://github.com/owner/repo/pull/${number}`, state: "open" };
}

function targetRequest() {
  return { owner: "owner", name: "repo", signal: new AbortController().signal };
}

describe("repository pull request targets", () => {
  it.each(["closed", "merged"] as const)("finds an exact %s PR only when allowed", async (state) => {
    const run = vi.fn<GithubPullRequestCommandRunner["run"]>().mockImplementation(async (args) => ({
      stdout: JSON.stringify({ data: args.includes("number=42")
        ? { repository: { pullRequest: { ...targetNode(42), state: state.toUpperCase() } } }
        : { search: { ...page([]), issueCount: 0 } } }), stderr: "",
    }));
    const client = new GithubPullRequestClient({ run });
    expect((await client.listRepositoryOpenPullRequests({ ...targetRequest(), query: "#42" })).items).toEqual([]);
    const result = await client.listRepositoryOpenPullRequests({ ...targetRequest(), query: "#42", states: [state] });
    expect(result.items).toEqual([{ ...expectedTarget(42), state }]);
    expect(run.mock.calls[3]?.[0]).toContain(`query=repo:owner/repo is:pr ${state === "merged" ? "is:merged" : "is:closed is:unmerged"} #42`);
  });

  it("keeps open and draft results in the default branch-target page", async () => {
    const run = vi.fn<GithubPullRequestCommandRunner["run"]>().mockResolvedValue({
      stdout: JSON.stringify({ data: { repository: { pullRequests: {
        ...page([targetNode(1), { ...targetNode(2), isDraft: true }]), totalCount: 2,
      } } } }), stderr: "",
    });
    const result = await new GithubPullRequestClient({ run }).listRepositoryOpenPullRequests(targetRequest());
    expect(result).toEqual({ ok: true, items: [expectedTarget(1), { ...expectedTarget(2), state: "draft" }], total: 2, nextCursor: null });
    expect(run.mock.calls[0]?.[0].filter((arg) => arg.startsWith("states[]="))).toEqual(["states[]=OPEN"]);
  });

  it("passes all requested lifecycle states to the repository connection", async () => {
    const run = vi.fn<GithubPullRequestCommandRunner["run"]>().mockResolvedValue({
      stdout: JSON.stringify({ data: { repository: { pullRequests: {
        ...page([{ ...targetNode(3), state: "CLOSED" }, { ...targetNode(4), state: "MERGED" }]), totalCount: 2,
      } } } }), stderr: "",
    });
    const result = await new GithubPullRequestClient({ run }).listRepositoryOpenPullRequests({ ...targetRequest(), states: ["closed", "merged"] });
    expect(result.items).toEqual([{ ...expectedTarget(3), state: "closed" }, { ...expectedTarget(4), state: "merged" }]);
    expect(run.mock.calls[0]?.[0].filter((arg) => arg.startsWith("states[]="))).toEqual(["states[]=CLOSED", "states[]=MERGED"]);
  });

  it("uses the open repository connection and pages past 30 using GitHub totalCount", async () => {
    const run = vi.fn<GithubPullRequestCommandRunner["run"]>()
      .mockResolvedValueOnce({ stdout: JSON.stringify({ data: { repository: { pullRequests: {
        ...page(Array.from({ length: 30 }, (_, i) => targetNode(i + 1)), true, "cursor-30"), totalCount: 42,
      } } } }), stderr: "" })
      .mockResolvedValueOnce({ stdout: JSON.stringify({ data: { repository: { pullRequests: {
        ...page(Array.from({ length: 12 }, (_, i) => targetNode(i + 31))), totalCount: 42,
      } } } }), stderr: "" });
    const client = new GithubPullRequestClient({ run });
    const first = await client.listRepositoryOpenPullRequests(targetRequest());
    const second = await client.listRepositoryOpenPullRequests({ ...targetRequest(), cursor: first.nextCursor ?? undefined });
    expect(first.items.map((item) => item.number)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    expect(second.items.map((item) => item.number)).toEqual([31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42]);
    expect([first.total, second.total, first.nextCursor, second.nextCursor]).toEqual([42, 42, "cursor-30", null]);
    expect(first.items[0]).toEqual(expectedTarget(1));
    const firstArgs = run.mock.calls[0]?.[0] ?? [];
    const document = firstArgs.find((arg) => arg.startsWith("query=")) ?? "";
    expect(document).toContain("repository(owner: $owner, name: $name)");
    expect(document).toContain("pullRequests(states: $states, first: $first, after: $after");
    expect(firstArgs).toContain("states[]=OPEN");
    expect(document).toContain("orderBy: {field: UPDATED_AT, direction: DESC}");
    expect(document).toContain("totalCount pageInfo");
    expect(firstArgs).toEqual(expect.arrayContaining(["owner=owner", "name=repo", "first=30", "after=null"]));
    expect(run.mock.calls[1]?.[0]).toEqual(expect.arrayContaining(["after=cursor-30"]));
  });

  it("uses repository-scoped search and issueCount without exposing remote author objects", async () => {
    const run = vi.fn<GithubPullRequestCommandRunner["run"]>().mockResolvedValue({
      stdout: JSON.stringify({ data: { search: { ...page([{ ...targetNode(7), author: null }], true, "search-next"), issueCount: 99 } } }), stderr: "",
    });
    const result = await new GithubPullRequestClient({ run }).listRepositoryOpenPullRequests({ ...targetRequest(), query: " Sidebar ", limit: 1, cursor: "search-before" });
    expect(result).toEqual({ ok: true, items: [{ ...expectedTarget(7), author: null }], total: 99, nextCursor: "search-next" });
    expect(run.mock.calls[0]?.[0]).toEqual(expect.arrayContaining(["query=repo:owner/repo is:pr is:open Sidebar", "first=1", "after=search-before"]));
    expect(run.mock.calls[0]?.[0].find((arg) => arg.startsWith("query=query"))).toContain("search(query: $query, type: ISSUE");
  });

  it.each(["42", "#42"])("fetches exact %s first, deduplicates the first page, and keeps the search total", async (query) => {
    const run = vi.fn<GithubPullRequestCommandRunner["run"]>()
      .mockResolvedValueOnce({ stdout: JSON.stringify({ data: { repository: { pullRequest: { ...targetNode(42), state: "OPEN" } } } }), stderr: "" })
      .mockResolvedValueOnce({ stdout: JSON.stringify({ data: { search: { ...page([targetNode(9), targetNode(42)], true, "next"), issueCount: 7 } } }), stderr: "" })
      .mockResolvedValueOnce({ stdout: JSON.stringify({ data: { search: { ...page([targetNode(10)]), issueCount: 7 } } }), stderr: "" });
    const client = new GithubPullRequestClient({ run });
    const first = await client.listRepositoryOpenPullRequests({ ...targetRequest(), query, limit: 2 });
    const second = await client.listRepositoryOpenPullRequests({ ...targetRequest(), query, limit: 2, cursor: first.nextCursor ?? undefined });
    expect(first.items.map((item) => item.number)).toEqual([42, 9]);
    expect(first.total).toBe(7);
    expect(second.items.map((item) => item.number)).toEqual([10]);
    expect(run.mock.calls.map(([args]) => args.find((arg) => arg.startsWith("number=")))).toEqual(["number=42", undefined, undefined]);
  });

  it("preserves search cursors and lists an exact-number bonus only once across limit-one pages", async () => {
    const run = vi.fn<GithubPullRequestCommandRunner["run"]>()
      .mockResolvedValueOnce({ stdout: JSON.stringify({ data: { repository: { pullRequest: { ...targetNode(42), state: "OPEN" } } } }), stderr: "" })
      .mockResolvedValueOnce({ stdout: JSON.stringify({ data: { search: { ...page([targetNode(9)], true, "next"), issueCount: 3 } } }), stderr: "" })
      .mockResolvedValueOnce({ stdout: JSON.stringify({ data: { search: { ...page([targetNode(42)], true, "last"), issueCount: 3 } } }), stderr: "" })
      .mockResolvedValueOnce({ stdout: JSON.stringify({ data: { search: { ...page([targetNode(10)]), issueCount: 3 } } }), stderr: "" });
    const client = new GithubPullRequestClient({ run });
    const result = await client.listRepositoryOpenPullRequests({ ...targetRequest(), query: "#42", limit: 1 });
    expect(result.items.map((item) => item.number)).toEqual([42, 9]);
    expect([result.total, result.nextCursor]).toEqual([3, "next"]);
    const second = await client.listRepositoryOpenPullRequests({ ...targetRequest(), query: "#42", limit: 1, cursor: result.nextCursor ?? undefined });
    expect(second).toEqual({ ok: true, items: [], total: 3, nextCursor: "last" });
    const third = await client.listRepositoryOpenPullRequests({ ...targetRequest(), query: "#42", limit: 1, cursor: second.nextCursor ?? undefined });
    expect(third.items.map((item) => item.number)).toEqual([10]);
    expect(third.nextCursor).toBeNull();
  });

  it.each([
    [4, "not logged in", "unauthenticated"],
    [1, "invalid cursor", "stale_cursor"],
    ["ENOENT", "gh missing", "remote_unavailable"],
    [1, "network unavailable", "remote_unavailable"],
  ])("maps runner failure %s/%s to %s", async (code, stderr, expected) => {
    const run = vi.fn<GithubPullRequestCommandRunner["run"]>().mockRejectedValue(Object.assign(new Error(stderr), { code, stderr }));
    await expect(new GithubPullRequestClient({ run }).listRepositoryOpenPullRequests(targetRequest())).rejects.toMatchObject({ code: expected });
  });

  it("retains the reset time for a rate-limit response", async () => {
    const run = vi.fn<GithubPullRequestCommandRunner["run"]>().mockRejectedValue(Object.assign(new Error("rate limit"), {
      stderr: "API rate limit exceeded", stdout: "HTTP/2 403\r\nx-ratelimit-reset: 1791547200\r\n\r\n{}",
    }));
    await expect(new GithubPullRequestClient({ run }).listRepositoryOpenPullRequests(targetRequest())).rejects.toMatchObject({ code: "rate_limited", resetAt: "2026-10-09T12:00:00.000Z" });
  });

  it("rejects a malformed GitHub page instead of reporting an empty success", async () => {
    const client = new GithubPullRequestClient({ run: async () => ({ stdout: '{"data":{"repository":null}}', stderr: "" }) });
    await expect(client.listRepositoryOpenPullRequests(targetRequest())).rejects.toMatchObject({ code: "remote_unavailable" });
  });
});

const targetRepo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-pr-targets-1830-"));
afterAll(() => NodeFS.rmSync(targetRepo, { recursive: true, force: true }));

describe("GithubService.listPullRequestTargets", () => {
  const workspace = createMockWorkspace({
    id: "project",
    name: "project",
    path: targetRepo,
    created_at: "",
    updated_at: "",
  });
  const repository = new GitRepositoryService({ findById: () => workspace }, new RealGitExecutor());

  it("returns remote_not_github for a real non-GitHub origin", async () => {
    NodeChildProcess.execFileSync("git", ["init", targetRepo]);
    NodeChildProcess.execFileSync("git", ["-C", targetRepo, "config", "remote.origin.url", "git@gitlab.com:owner/repo.git"]);
    const client = new GithubPullRequestClient({ run: async () => { throw new Error("GitHub must not be called"); } });
    const service = new GithubService({ findById: () => workspace }, { platform: "win32", architecture: "x64", nodeAbi: "127" }, repository, client);
    expect(await service.listPullRequestTargets({ workspaceId: "project" })).toEqual({
      ok: false, error: { code: "remote_not_github", message: "The origin remote is not a GitHub repository." },
    });
  });

  it("searches the explicit link repository instead of the fork origin", async () => {
    NodeChildProcess.execFileSync("git", ["-C", targetRepo, "config", "remote.origin.url", "git@github.com:fork/app.git"]);
    const run = vi.fn<GithubPullRequestCommandRunner["run"]>().mockImplementation(async (args) => {
      const upstream = args.includes("query=repo:upstream/app is:pr is:open sidebar");
      return { stdout: JSON.stringify({ data: { search: {
        ...page([targetNode(upstream ? 19 : 8)]), issueCount: 1,
      } } }), stderr: "" };
    });
    const service = new GithubService({ findById: () => workspace }, { platform: "win32", architecture: "x64", nodeAbi: "127" }, repository, new GithubPullRequestClient({ run }));
    const origin = await service.listPullRequestTargets({ workspaceId: "project", query: "sidebar" });
    const linked = await service.listPullRequestTargets({ workspaceId: "project", repository: "upstream/app", query: "sidebar" });
    expect(origin).toMatchObject({ ok: true, items: [{ number: 8 }] });
    expect(linked).toMatchObject({ ok: true, items: [{ number: 19 }] });
  });

  it("normalizes an SSH origin and exposes client failures through the typed envelope", async () => {
    NodeChildProcess.execFileSync("git", ["-C", targetRepo, "config", "remote.origin.url", "git@github.com:owner/repo.git"]);
    const run = vi.fn<GithubPullRequestCommandRunner["run"]>().mockRejectedValue(Object.assign(new Error("Not logged in"), { code: 4 }));
    const service = new GithubService({ findById: () => workspace }, { platform: "win32", architecture: "x64", nodeAbi: "127" }, repository, new GithubPullRequestClient({ run }));
    expect(await service.listPullRequestTargets({ workspaceId: "project" })).toEqual({ ok: false, error: { code: "unauthenticated", message: "GitHub authentication is required." } });
    expect(run.mock.calls[0]?.[0]).toEqual(expect.arrayContaining(["owner=owner", "name=repo"]));
  });
});

function viewer(): PullRequestViewerContext {
  return {
    actor: {
      providerNodeId: "U_viewer",
      login: "viewer",
      avatarUrl: "https://avatars.githubusercontent.com/u/1",
      profileUrl: "https://github.com/viewer",
    },
    scopes: ["repo", "read:org"],
    fetchedAt: new Date("2026-07-11T12:00:00.000Z"),
  };
}

function request(
  overrides: Partial<PullRequestRemoteListRequest> = {},
): PullRequestRemoteListRequest {
  return {
    viewer: viewer(),
    relationships: [
      "authored",
      "direct_review_requested",
      "team_review_requested",
      "reviewed",
    ],
    states: ["open"],
    limit: 30,
    cursors: {},
    teamRequestsAllowed: true,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function githubNode(overrides: Record<string, unknown> = {}) {
  return {
    id: "PR_node",
    number: 42,
    url: "https://github.com/Mzeey-Empire/mcode/pull/42",
    title: "Pull request inbox",
    state: "OPEN",
    isDraft: false,
    additions: 120,
    deletions: 18,
    updatedAt: "2026-07-11T12:00:00.000Z",
    author: {
      id: "U_author",
      login: "author",
      avatarUrl: "https://avatars.githubusercontent.com/u/2",
      url: "https://github.com/author",
      email: "must-not-cross@example.com",
    },
    repository: {
      id: "R_repo",
      name: "mcode",
      owner: { login: "Mzeey-Empire" },
    },
    headRefName: "codex/pull-request-inbox",
    headRefOid: "a".repeat(40),
    headRepository: {
      id: "R_head",
      name: "mcode",
      owner: { login: "Mzeey-Empire" },
    },
    baseRefName: "main",
    baseRefOid: "b".repeat(40),
    baseRepository: { defaultBranchRef: { name: "main" } },
    comments: { totalCount: 5 },
    commits: {
      nodes: [{
        commit: {
          statusCheckRollup: {
            state: "FAILURE",
            contexts: {
              checkRunCountsByState: [
                { state: "FAILURE", count: 1 },
                { state: "IN_PROGRESS", count: 3 },
                { state: "SUCCESS", count: 9 },
              ],
              statusContextCountsByState: [],
            },
          },
        },
      }],
    },
    reviewRequests: {
      nodes: [
        {
          requestedReviewer: {
            __typename: "User",
            id: "U_viewer",
            login: "viewer",
          },
        },
        {
          requestedReviewer: {
            __typename: "Team",
            id: "T_reviewers",
            slug: "reviewers",
            organization: { login: "Mzeey-Empire" },
          },
        },
      ],
    },
    accessToken: "must-not-cross",
    ...overrides,
  };
}

function page(nodes: unknown[], hasNextPage = false, endCursor: string | null = null) {
  return { nodes, pageInfo: { hasNextPage, endCursor } };
}

function viewerTeams(...ids: string[]) {
  return {
    organizations: {
      nodes: [{ teams: { nodes: ids.map((id) => ({ id })) } }],
    },
  };
}

function directReviewer() {
  return {
    requestedReviewer: {
      __typename: "User",
      id: "U_viewer",
      login: "viewer",
    },
  };
}

function teamReviewer(id: string) {
  return {
    requestedReviewer: {
      __typename: "Team",
      id,
      slug: id.toLowerCase(),
      organization: { login: "Mzeey-Empire" },
    },
  };
}

function identity(
  overrides: Partial<PullRequestIdentity> = {},
): PullRequestIdentity {
  return {
    provider: "github",
    repositoryNodeId: "R_repo",
    owner: "Mzeey-Empire",
    repository: "mcode",
    number: 42,
    ...overrides,
  };
}

function actor(id = "U_author", login = "author") {
  return {
    id,
    login,
    avatarUrl: `https://avatars.githubusercontent.com/${login}`,
    url: `https://github.com/${login}`,
  };
}

describe("latest workflow checks", () => {
  const run = (databaseId: number, conclusion: string, workflow = 1, name = "PR Title") => ({
    ...failedCheckRun(`CR_${databaseId}`, name, "2026-07-11T11:59:00.000Z"),
    databaseId, conclusion,
    checkSuite: { databaseId, app: { databaseId: 10 }, workflowRun: { workflow: { databaseId: workflow } } },
  });

  it.each([
    { nodes: [run(1, "CANCELLED"), run(2, "SUCCESS"), run(3, "SUCCESS"), run(4, "SUCCESS", 2, "Test")], states: ["passing", "passing"], state: "passing", failing: 0, passing: 2 },
    { nodes: [run(1, "SUCCESS"), run(2, "FAILURE"), run(3, "SUCCESS", 2)], states: ["failing", "passing"], state: "failing", failing: 1, passing: 1 },
    {
      nodes: [
        run(1, "CANCELLED"), run(2, "FAILURE"),
        { ...run(3, "SUCCESS"), checkSuite: run(2, "FAILURE").checkSuite },
      ],
      states: ["failing", "passing"], state: "failing", failing: 1, passing: 1,
    },
    {
      nodes: [run(1, "STALE")],
      states: ["neutral"], state: "failing", failing: 1, passing: 0,
    },
    {
      nodes: [
        { ...run(1, "FAILURE"), checkSuite: { databaseId: 1 } },
        { ...run(2, "SUCCESS"), checkSuite: { databaseId: 2 } },
      ],
      states: ["failing", "passing"], state: "failing", failing: 1, passing: 1,
    },
    {
      nodes: [
        { ...run(1, "FAILURE"), checkSuite: null },
        { ...run(2, "SUCCESS"), checkSuite: null },
      ],
      states: ["failing", "passing"], state: "failing", failing: 1, passing: 1,
    },
    {
      nodes: [
        { ...run(1, "FAILURE"), checkSuite: { app: { databaseId: 10 } } },
        { ...run(2, "SUCCESS"), checkSuite: { app: { databaseId: 10 } } },
      ],
      states: ["failing", "passing"], state: "failing", failing: 1, passing: 1,
    },
    {
      nodes: [
        { ...run(1, "CANCELLED"), checkSuite: { databaseId: 1, app: { databaseId: 10 } } },
        { ...run(2, "SUCCESS"), checkSuite: { databaseId: 2, app: { databaseId: 10 } } },
      ],
      states: ["passing"], state: "passing", failing: 0, passing: 1,
    },
  ])("uses the newest runs for lists and detail ($state)", async ({ nodes, states, state, failing, passing }) => {
    const rollup = { state: "FAILURE", contexts: {
      totalCount: nodes.length, nodes, pageInfo: { hasNextPage: false, endCursor: null },
      checkRunCountsByState: [{ state: "CANCELLED", count: 1 }, { state: "SUCCESS", count: nodes.length - 1 }],
    } };
    const client = new GithubPullRequestClient({ run: async () => ({ stdout: JSON.stringify({ data: {
      repositoryNode: repositoryNode(detailNode({ commits: { nodes: [{ commit: { oid: "a".repeat(40), committedDate: "2026-07-11T11:00:00.000Z", statusCheckRollup: rollup } }] } })),
    } }), stderr: "" }) });
    const request = { viewer: viewer(), identity: identity(), signal: new AbortController().signal };
    const checks = await client.listChecks({ ...request, limit: 100 });
    expect(checks.items.map((check) => check.state)).toEqual(states);
    expect(checks.boundedData).toBeNull();
    const detail = await client.getDetail(request);
    expect(detail.item).toMatchObject({ checkCount: states.length, checks: { state, failing, passing, running: 0 } });
  });

  it.each([
    { totalCount: 101, nodes: [run(1, "SUCCESS")], state: "failing", count: 101, passing: 0, failing: 101 },
    { totalCount: 0, nodes: [], state: "unknown", count: 0, passing: 0, failing: 0 },
    { totalCount: 2, nodes: [{ ...run(1, "SUCCESS"), databaseId: null }, { ...run(2, "SUCCESS"), databaseId: null }], state: "passing", count: 2, passing: 2, failing: 0 },
  ])("handles incomplete or unidentifiable rollups ($state, $count)", async ({ totalCount, nodes, state, count, passing, failing }) => {
    const client = new GithubPullRequestClient({ run: async () => ({ stdout: JSON.stringify({ data: {
      repositoryNode: repositoryNode(detailNode({ commits: { nodes: [{ commit: {
        oid: "a".repeat(40), statusCheckRollup: { state: "FAILURE", contexts: {
          totalCount, nodes, checkRunCountsByState: [{ state: "FAILURE", count: totalCount }],
        } },
      } }] } })),
    } }), stderr: "" }) });
    const detail = await client.getDetail({ viewer: viewer(), identity: identity(), signal: new AbortController().signal });
    expect(detail.item).toMatchObject({ checkCount: count, checks: { state, passing, failing, running: 0 } });
  });
});

function detailNode(overrides: Record<string, unknown> = {}) {
  return {
    id: "PR_node",
    number: 42,
    url: "https://github.com/Mzeey-Empire/mcode/pull/42",
    title: "Pull request detail",
    body: "Read-only detail body.",
    state: "OPEN",
    isDraft: false,
    additions: 20,
    deletions: 5,
    changedFiles: 3,
    createdAt: "2026-07-11T11:00:00.000Z",
    updatedAt: "2026-07-11T12:00:00.000Z",
    mergeable: "MERGEABLE",
    viewerCanMergeAsAdmin: true,
    reviewDecision: "REVIEW_REQUIRED",
    repository: {
      mergeCommitAllowed: true,
      squashMergeAllowed: true,
      rebaseMergeAllowed: false,
      viewerDefaultMergeMethod: "SQUASH",
    },
    author: actor(),
    headRefName: "codex/pull-request-detail",
    headRefOid: "a".repeat(40),
    headRepository: {
      id: "R_head",
      name: "mcode",
      owner: { login: "Mzeey-Empire" },
    },
    baseRefName: "main",
    baseRefOid: "b".repeat(40),
    comments: { totalCount: 2 },
    reviewThreads: { totalCount: 1 },
    reviewRequests: {
      nodes: [{
        requestedReviewer: {
          __typename: "Team",
          id: "T_reviewers",
          slug: "reviewers",
          organization: { login: "Mzeey-Empire" },
        },
      }],
    },
    latestReviews: {
      nodes: [{
        state: "APPROVED",
        submittedAt: "2026-07-11T11:30:00.000Z",
        author: actor("U_reviewer", "reviewer"),
      }],
    },
    commits: {
      nodes: [{
        commit: {
          oid: "a".repeat(40),
          statusCheckRollup: {
            state: "SUCCESS",
            contexts: { totalCount: 2 },
          },
        },
      }],
    },
    ...overrides,
  };
}

function failedCheckRun(id: string, name: string, completedAt: string) {
  return {
    __typename: "CheckRun",
    id,
    name,
    status: "COMPLETED",
    conclusion: "FAILURE",
    detailsUrl: `https://ci.example.test/${name}`,
    startedAt: "2026-07-11T10:00:00.000Z",
    completedAt,
  };
}

function runningCheckRun(id: string, name: string, startedAt: string) {
  return {
    __typename: "CheckRun",
    id,
    name,
    status: "IN_PROGRESS",
    conclusion: null,
    detailsUrl: `https://ci.example.test/${name}`,
    startedAt,
    completedAt: null,
  };
}

function repositoryNode(
  pullRequest: unknown,
  overrides: Record<string, unknown> = {},
) {
  return {
    id: "R_repo",
    name: "mcode",
    owner: { login: "Mzeey-Empire" },
    pullRequest,
    ...overrides,
  };
}

describe("GithubPullRequestClient", () => {
  it("drops credentialed HTTP actor URLs during normalization", () => {
    expect(
      normalizeGithubActor({
        ...actor(),
        avatarUrl: "https://user:secret@avatars.githubusercontent.com/u/2",
        url: "http://user@github.com/author",
      }),
    ).toMatchObject({
      avatarUrl: null,
      profileUrl: null,
    });
    expect(
      normalizeGithubActor({
        ...actor(),
        avatarUrl: "http://avatars.githubusercontent.com/u/2",
        url: "https://github.com/author",
      }),
    ).toMatchObject({
      avatarUrl: "http://avatars.githubusercontent.com/u/2",
      profileUrl: "https://github.com/author",
    });
  });

  it("preflights the current viewer, snapshot, permissions, and reply ownership", async () => {
    const run = vi.fn(async (_args: readonly string[], options: { stdin?: string }) => ({
      stdout: JSON.stringify({
        data: {
          viewer: { id: "U_viewer" },
          repositoryNode: {
            id: "R_repo",
            name: "mcode",
            owner: { login: "Mzeey-Empire" },
            viewerPermission: "WRITE",
            mergeCommitAllowed: true,
            squashMergeAllowed: true,
            rebaseMergeAllowed: false,
            autoMergeAllowed: true,
            pullRequest: {
              id: "PR_node",
              number: 42,
              state: "OPEN",
              isDraft: false,
              baseRefOid: "b".repeat(40),
              headRefOid: "a".repeat(40),
              locked: false,
              mergeable: "MERGEABLE",
              mergeStateStatus: "CLEAN",
              viewerCanUpdate: true,
              viewerCanClose: true,
              viewerCanReopen: true,
              viewerCanMergeAsAdmin: false,
              viewerCanEnableAutoMerge: true,
              viewerCanDisableAutoMerge: false,
              isMergeQueueEnabled: false,
              viewerDidAuthor: false,
            },
          },
          replyNodes: [{
            id: "PRRT_thread",
            isOutdated: false,
            isResolved: true,
            viewerCanReply: true,
            viewerCanResolve: false,
            viewerCanUnresolve: true,
            pullRequest: { id: "PR_node" },
          }],
        },
      }),
      stderr: "",
      receivedInput: options.stdin,
    }));
    const client = new GithubPullRequestClient({ run });

    const result = await client.preflightMutation({
      viewer: viewer(),
      identity: identity(),
      replyThreadIds: ["PRRT_thread"],
      signal: new AbortController().signal,
    });

    expect(result).toMatchObject({
      viewerNodeId: "U_viewer",
      viewerPermission: "write",
      allowedMergeMethods: ["merge", "squash"],
      viewerCanEnableAutoMerge: true,
      viewerCanDisableAutoMerge: false,
      autoMergeAllowed: true,
      mergeQueueRequired: false,
      snapshot: { providerNodeId: "PR_node", state: "open", readiness: "ready" },
      replyThreads: [{
        providerNodeId: "PRRT_thread",
        viewerCanReply: true,
        isResolved: true,
        viewerCanResolve: false,
        viewerCanUnresolve: true,
      }],
    });
    expect(run.mock.calls[0][0]).toEqual(["api", "graphql", "--input", "-"]);
    expect(JSON.parse(run.mock.calls[0][1].stdin ?? "{}").variables.replyThreadIds)
      .toEqual(["PRRT_thread"]);
  });

  it("keeps comment prose out of process arguments", async () => {
    const body = "Do not expose this review prose in argv.";
    const run = vi.fn(async (
      _args: readonly string[],
      _options: { stdin?: string },
    ) => ({
      stdout: JSON.stringify({ data: { addComment: { commentEdge: { node: {
        id: "IC_comment",
        url: "https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-1",
        createdAt: "2026-07-12T12:00:00.000Z",
      } } } } }),
      stderr: "",
    }));
    const client = new GithubPullRequestClient({ run });

    const result = await client.postComment({
      pullRequestProviderNodeId: "PR_node",
      pullRequest: { owner: "Mzeey-Empire", repository: "mcode", number: 42 },
      body,
      clientMutationId: "11111111-1111-4111-8111-111111111111",
      signal: new AbortController().signal,
    });

    expect(result.providerNodeId).toBe("IC_comment");
    expect(run.mock.calls[0][0]).toEqual(["api", "graphql", "--input", "-"]);
    expect(run.mock.calls[0][0].join(" ")).not.toContain(body);
    expect(run.mock.calls[0][1].stdin).toContain(body);
  });

  it("sends readiness, close, and atomic merge inputs through stdin only", async () => {
    const headline = "feat: merge confirmed change stack";
    const commitBody = "Sensitive merge explanation.";
    const run = vi.fn(async (
      args: readonly string[],
      options: { stdin?: string },
    ) => {
      expect(args).toEqual(["api", "graphql", "--input", "-"]);
      const payload = JSON.parse(options.stdin ?? "{}") as {
        query: string;
        variables: { input: Record<string, unknown> };
      };
      if (payload.query.includes("MarkPullRequestReady")) {
        return {
          stdout: JSON.stringify({ data: { markPullRequestReadyForReview: {
            pullRequest: { id: "PR_node", state: "OPEN", isDraft: false },
          } } }),
          stderr: "",
        };
      }
      if (payload.query.includes("ConvertPullRequestToDraft")) {
        return {
          stdout: JSON.stringify({ data: { convertPullRequestToDraft: {
            pullRequest: { id: "PR_node", state: "OPEN", isDraft: true },
          } } }),
          stderr: "",
        };
      }
      if (payload.query.includes("ClosePullRequest")) {
        return {
          stdout: JSON.stringify({ data: { closePullRequest: {
            pullRequest: { id: "PR_node", state: "CLOSED", isDraft: false },
          } } }),
          stderr: "",
        };
      }
      expect(payload.query).toContain("MergePullRequest");
      expect(payload.variables.input).toMatchObject({
        expectedHeadOid: "a".repeat(40),
        mergeMethod: "SQUASH",
        commitHeadline: headline,
        commitBody,
      });
      return {
        stdout: JSON.stringify({ data: { mergePullRequest: {
          pullRequest: {
            id: "PR_node",
            state: "MERGED",
            mergeCommit: {
              oid: "c".repeat(40),
              url: "https://github.com/Mzeey-Empire/mcode/commit/cccc",
            },
          },
        } } }),
        stderr: "",
      };
    });
    const client = new GithubPullRequestClient({ run });
    const common = {
      pullRequestProviderNodeId: "PR_node",
      clientMutationId: "11111111-1111-4111-8111-111111111111",
      signal: new AbortController().signal,
    };

    expect(await client.setReadiness({ ...common, readiness: "ready" })).toBe("ready");
    expect(await client.setReadiness({ ...common, readiness: "draft" })).toBe("draft");
    expect(await client.close(common)).toBe("closed");
    expect(await client.merge({
      ...common,
      expectedHeadOid: "a".repeat(40),
      method: "squash",
      commitHeadline: headline,
      commitBody,
    })).toEqual({
      oid: "c".repeat(40),
      url: "https://github.com/Mzeey-Empire/mcode/commit/cccc",
    });

    for (const [args] of run.mock.calls) {
      expect(args.join(" ")).not.toContain(headline);
      expect(args.join(" ")).not.toContain(commitBody);
    }
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("schedules auto-merge with the chosen method and expected head, and refuses a receipt that did not schedule", async () => {
    const respond = (autoMergeRequest: { mergeMethod: string } | null) => vi.fn(async (args: readonly string[], options: { stdin?: string }) => {
      expect(args).toEqual(["api", "graphql", "--input", "-"]);
      const body = JSON.parse(options.stdin ?? "{}");
      expect(body.query).toContain("enablePullRequestAutoMerge");
      expect(body.variables.input).toMatchObject({
        pullRequestId: "PR_node",
        expectedHeadOid: "a".repeat(40),
        mergeMethod: "SQUASH",
      });
      return {
        stdout: JSON.stringify({ data: { enablePullRequestAutoMerge: { pullRequest: { id: "PR_node", autoMergeRequest } } } }),
        stderr: "",
      };
    });
    const input = {
      pullRequestProviderNodeId: "PR_node",
      expectedHeadOid: "a".repeat(40),
      method: "squash" as const,
      clientMutationId: "11111111-1111-4111-8111-111111111111",
      signal: new AbortController().signal,
    };

    expect(await new GithubPullRequestClient({ run: respond({ mergeMethod: "SQUASH" }) }).enableAutoMerge(input)).toBe("squash");
    await expect(new GithubPullRequestClient({ run: respond(null) }).enableAutoMerge(input)).rejects.toMatchObject({
      outcome: "unknown",
    });
  });

  it("cancels auto-merge and refuses a receipt that still shows a schedule", async () => {
    const respond = (autoMergeRequest: { mergeMethod: string } | null) => vi.fn(async (_args: readonly string[], options: { stdin?: string }) => {
      expect(JSON.parse(options.stdin ?? "{}").query).toContain("disablePullRequestAutoMerge");
      return {
        stdout: JSON.stringify({ data: { disablePullRequestAutoMerge: { pullRequest: { id: "PR_node", autoMergeRequest } } } }),
        stderr: "",
      };
    });
    const input = {
      pullRequestProviderNodeId: "PR_node",
      clientMutationId: "11111111-1111-4111-8111-111111111111",
      signal: new AbortController().signal,
    };

    await expect(new GithubPullRequestClient({ run: respond(null) }).disableAutoMerge(input)).resolves.toBeUndefined();
    await expect(new GithubPullRequestClient({ run: respond({ mergeMethod: "SQUASH" }) }).disableAutoMerge(input)).rejects.toMatchObject({
      outcome: "unknown",
    });
  });

  it("reopens through stdin and refuses a receipt that is not an open pull request", async () => {
    const respond = (state: "OPEN" | "CLOSED") => vi.fn(async (args: readonly string[], options: { stdin?: string }) => {
      expect(args).toEqual(["api", "graphql", "--input", "-"]);
      expect(JSON.parse(options.stdin ?? "{}").query).toContain("reopenPullRequest");
      return {
        stdout: JSON.stringify({ data: { reopenPullRequest: { pullRequest: { id: "PR_node", state, isDraft: false } } } }),
        stderr: "",
      };
    });
    const input = {
      pullRequestProviderNodeId: "PR_node",
      clientMutationId: "11111111-1111-4111-8111-111111111111",
      signal: new AbortController().signal,
    };

    expect(await new GithubPullRequestClient({ run: respond("OPEN") }).reopen(input)).toBe("open");
    await expect(new GithubPullRequestClient({ run: respond("CLOSED") }).reopen(input)).rejects.toMatchObject({
      outcome: "unknown",
    });
  });

  describe("reviewer and label writes", () => {
    const base = {
      pullRequestProviderNodeId: "PR_node",
      clientMutationId: "11111111-1111-4111-8111-111111111111",
      signal: new AbortController().signal,
    };
    const respond = (field: string, payload: unknown, assertBody: (body: { query: string; variables: { input: Record<string, unknown> } }) => void) =>
      vi.fn(async (args: readonly string[], options: { stdin?: string }) => {
        expect(args).toEqual(["api", "graphql", "--input", "-"]);
        const body = JSON.parse(options.stdin ?? "{}");
        expect(body.query).toContain(field);
        assertBody(body);
        return { stdout: JSON.stringify({ data: { [field]: payload } }), stderr: "" };
      });
    const reviewReceipt = (...ids: string[]) => ({
      pullRequest: { id: "PR_node", reviewRequests: { nodes: ids.map((id) => ({ requestedReviewer: { __typename: "User", id } })) } },
    });
    const labelReceipt = (...ids: string[]) => ({ labelable: { id: "PR_node", labels: { nodes: ids.map((id) => ({ id })) } } });
    const user = { kind: "user" as const, actor: { providerNodeId: "U_ada", login: "ada", avatarUrl: null, profileUrl: null } };
    const team = { kind: "team" as const, providerNodeId: "T_core", organization: "acme", slug: "core" };

    it("requests a user with union kept on, and a team through teamIds", async () => {
      const userRun = respond("requestReviews", reviewReceipt("U_other", "U_ada"), ({ variables }) => {
        expect(variables.input).toMatchObject({ pullRequestId: "PR_node", userIds: ["U_ada"], union: true });
        expect(variables.input).not.toHaveProperty("teamIds");
      });
      await expect(new GithubPullRequestClient({ run: userRun }).requestReview({ ...base, reviewer: user })).resolves.toBeUndefined();

      const teamRun = respond("requestReviews", reviewReceipt("T_core"), ({ variables }) => {
        expect(variables.input).toMatchObject({ teamIds: ["T_core"], union: true });
        expect(variables.input).not.toHaveProperty("userIds");
      });
      await expect(new GithubPullRequestClient({ run: teamRun }).requestReview({ ...base, reviewer: team })).resolves.toBeUndefined();
    });

    it("refuses a review receipt that does not list the reviewer GitHub was asked for", async () => {
      const run = respond("requestReviews", reviewReceipt("U_other"), () => undefined);
      await expect(new GithubPullRequestClient({ run }).requestReview({ ...base, reviewer: user })).rejects.toMatchObject({
        outcome: "unknown",
      });
    });

    describe("withdrawing a review request through REST", () => {
      const identity = { provider: "github" as const, repositoryNodeId: "R_repo", owner: "Mzeey Empire", repository: "mc/ode", number: 42 };
      const input = { identity, pullRequestProviderNodeId: "PR_node", signal: base.signal };
      const receipt = (reviewers: string[], teams: string[] = [], nodeId = "PR_node") => ({
        node_id: nodeId,
        requested_reviewers: reviewers.map((node_id) => ({ node_id })),
        requested_teams: teams.map((node_id) => ({ node_id })),
      });
      const restRunner = (response: unknown, assertCall?: (args: readonly string[], body: unknown) => void) =>
        vi.fn(async (args: readonly string[], options: { stdin?: string }) => {
          assertCall?.(args, JSON.parse(options.stdin ?? "null"));
          return { stdout: JSON.stringify(response), stderr: "" };
        });
      const failingRunner = (stderr: string) =>
        vi.fn(async () => { throw Object.assign(new Error("Command failed"), { stdout: "", stderr, code: 1 }); });

      it("sends a user's login, or a team's slug, in the body of an encoded DELETE", async () => {
        const userRun = restRunner(receipt(["U_other"]), (args, body) => {
          expect(args).toEqual([
            "api", "--method", "DELETE", "repos/Mzeey%20Empire/mc%2Fode/pulls/42/requested_reviewers", "--input", "-",
          ]);
          expect(body).toEqual({ reviewers: ["ada"] });
        });
        await expect(new GithubPullRequestClient({ run: userRun }).removeReviewRequest({ ...input, reviewer: user })).resolves.toBeUndefined();

        const teamRun = restRunner(receipt(["U_ada"]), (_args, body) => {
          expect(body).toEqual({ reviewers: [], team_reviewers: ["core"] });
        });
        await expect(new GithubPullRequestClient({ run: teamRun }).removeReviewRequest({ ...input, reviewer: team })).resolves.toBeUndefined();
        expect(userRun).toHaveBeenCalledTimes(1);
        expect(teamRun).toHaveBeenCalledTimes(1);
      });

      it("refuses a receipt that still lists the reviewer or names another pull request", async () => {
        for (const stale of [receipt(["U_ada"]), receipt(["U_other"], [], "PR_other")]) {
          await expect(new GithubPullRequestClient({ run: restRunner(stale) }).removeReviewRequest({ ...input, reviewer: user }))
            .rejects.toMatchObject({ outcome: "unknown" });
        }
        await expect(new GithubPullRequestClient({ run: restRunner(receipt([], ["T_core"])) }).removeReviewRequest({ ...input, reviewer: team }))
          .rejects.toMatchObject({ outcome: "unknown" });
        await expect(new GithubPullRequestClient({ run: restRunner({ message: "odd" }) }).removeReviewRequest({ ...input, reviewer: user }))
          .rejects.toMatchObject({ outcome: "unknown" });
      });

      it("treats an HTTP 4xx answer as a definite refusal and anything else as an unknown outcome", async () => {
        const withdraw = (stderr: string) =>
          new GithubPullRequestClient({ run: failingRunner(stderr) }).removeReviewRequest({ ...input, reviewer: user });
        await expect(withdraw("gh: Resource not accessible by integration (HTTP 403)"))
          .rejects.toMatchObject({ outcome: "definite", code: "forbidden", failureKind: "permission" });
        await expect(withdraw("gh: Validation Failed (HTTP 422)")).rejects.toMatchObject({ outcome: "definite", code: "invalid_input" });
        await expect(withdraw("gh: Not Found (HTTP 404)")).rejects.toMatchObject({ outcome: "definite", code: "not_found" });
        await expect(withdraw("gh: You have exceeded a secondary rate limit (HTTP 403)"))
          .rejects.toMatchObject({ outcome: "definite", code: "rate_limited" });
        await expect(withdraw("gh: Bad Gateway (HTTP 502)")).rejects.toMatchObject({ outcome: "unknown" });
        await expect(withdraw("dial tcp: i/o timeout")).rejects.toMatchObject({ outcome: "unknown" });
      });
    });

    it("adds a label and refuses a receipt that does not carry it", async () => {
      const input = { ...base, labelProviderNodeId: "LA_ui" };
      const check = ({ variables }: { variables: { input: Record<string, unknown> } }) => {
        expect(variables.input).toMatchObject({ labelableId: "PR_node", labelIds: ["LA_ui"] });
      };
      await expect(new GithubPullRequestClient({ run: respond("addLabelsToLabelable", labelReceipt("LA_ui"), check) }).addLabel(input))
        .resolves.toBeUndefined();
      await expect(new GithubPullRequestClient({ run: respond("addLabelsToLabelable", labelReceipt("LA_bug"), check) }).addLabel(input))
        .rejects.toMatchObject({ outcome: "unknown" });
    });

    it("removes a label and refuses a receipt that still carries it", async () => {
      const input = { ...base, labelProviderNodeId: "LA_ui" };
      const check = ({ variables }: { variables: { input: Record<string, unknown> } }) => {
        expect(variables.input).toMatchObject({ labelableId: "PR_node", labelIds: ["LA_ui"] });
      };
      await expect(new GithubPullRequestClient({ run: respond("removeLabelsFromLabelable", labelReceipt("LA_bug"), check) }).removeLabel(input))
        .resolves.toBeUndefined();
      await expect(new GithubPullRequestClient({ run: respond("removeLabelsFromLabelable", labelReceipt("LA_ui"), check) }).removeLabel(input))
        .rejects.toMatchObject({ outcome: "unknown" });
    });
  });

  describe("candidate reads", () => {
    const signal = new AbortController().signal;
    const read = (data: unknown) => vi.fn(async (_args: readonly string[]) => ({ stdout: JSON.stringify({ data }), stderr: "" }));
    const team = (id: string, slug: string, repositoryIds: string[]) => ({
      __typename: "Team", id, slug, organization: { login: "acme" }, repositories: { nodes: repositoryIds.map((repoId) => ({ id: repoId })) },
    });
    const reviewerData = (teams: unknown[]) => ({
      repositoryNode: {
        id: "R_repo",
        assignableUsers: { nodes: [{ __typename: "User", ...actor("U_ada", "ada") }] },
        owner: { __typename: "Organization", teams: { nodes: teams } },
      },
    });

    it("lists assignable users, and only the teams that have this repository", async () => {
      const run = read(reviewerData([team("T_core", "core", ["R_repo"]), team("T_other", "other", ["R_elsewhere"])]));

      const candidates = await new GithubPullRequestClient({ run }).listReviewerCandidates({ identity: identity(), includeTeams: true, signal });

      expect(candidates).toEqual([
        expect.objectContaining({ kind: "user", actor: expect.objectContaining({ login: "ada" }) }),
        { kind: "team", providerNodeId: "T_core", organization: "acme", slug: "core" },
      ]);
      expect(run.mock.calls[0][0]).toContain("includeTeams=true");
      expect(run.mock.calls[0][0].join(" ")).not.toMatch(/\bmutation\b/i);
    });

    it("skips the team read when the token cannot list teams", async () => {
      const run = read({ repositoryNode: { id: "R_repo", assignableUsers: { nodes: [{ __typename: "User", ...actor("U_ada", "ada") }] }, owner: { __typename: "Organization" } } });

      const candidates = await new GithubPullRequestClient({ run }).listReviewerCandidates({ identity: identity(), includeTeams: false, signal });

      expect(candidates).toHaveLength(1);
      expect(run.mock.calls[0][0]).toContain("includeTeams=false");
    });

    it("reads the repository's labels with the node ids a write needs", async () => {
      const run = read({ repositoryNode: { id: "R_repo", labels: { nodes: [{ id: "LA_ui", name: "ui" }, { id: "LA_bug", name: "bug" }] } } });

      expect(await new GithubPullRequestClient({ run }).listLabelCandidates({ identity: identity(), signal })).toEqual([
        { providerNodeId: "LA_ui", name: "ui" },
        { providerNodeId: "LA_bug", name: "bug" },
      ]);
    });

    it("fails the read when GitHub answers for another repository or with malformed data", async () => {
      const wrongRepository = read({ repositoryNode: { id: "R_other", labels: { nodes: [] } } });
      await expect(new GithubPullRequestClient({ run: wrongRepository }).listLabelCandidates({ identity: identity(), signal }))
        .rejects.toMatchObject({ code: "remote_unavailable" });
      const malformed = read({ repositoryNode: { id: "R_repo", assignableUsers: "none" } });
      await expect(new GithubPullRequestClient({ run: malformed }).listReviewerCandidates({ identity: identity(), includeTeams: false, signal }))
        .rejects.toMatchObject({ code: "remote_unavailable" });
    });

    it("carries a pull request's labels into its detail, and none when the server omits them", async () => {
      const detail = async (overrides: Record<string, unknown>) => {
        const run = read({ repositoryNode: repositoryNode(detailNode(overrides)) });
        return (await new GithubPullRequestClient({ run }).getDetail({ viewer: viewer(), identity: identity(), signal })).item;
      };

      expect((await detail({ labels: { nodes: [{ id: "LA_ui", name: "ui" }] } })).labels).toEqual([{ providerNodeId: "LA_ui", name: "ui" }]);
      expect((await detail({})).labels).toEqual([]);
    });
  });

  describe("review thread writes", () => {
    const base = {
      threadProviderNodeId: "PRRT_thread",
      clientMutationId: "11111111-1111-4111-8111-111111111111",
      signal: new AbortController().signal,
    };
    const respondWith = (data: unknown) => vi.fn(async (args: readonly string[], options: { stdin?: string }) => {
      expect(args).toEqual(["api", "graphql", "--input", "-"]);
      return { stdout: JSON.stringify({ data }), stderr: "", receivedInput: options.stdin };
    });
    const sentQuery = (run: ReturnType<typeof respondWith>) =>
      JSON.parse(run.mock.calls[0][1].stdin ?? "{}") as { query: string; variables: { input: Record<string, unknown> } };

    it("resolves a thread through resolveReviewThread and reports who resolved it", async () => {
      const run = respondWith({
        resolveReviewThread: { thread: { id: "PRRT_thread", isResolved: true, resolvedBy: actor("U_viewer", "viewer") } },
      });

      const result = await new GithubPullRequestClient({ run }).setThreadResolved({ ...base, resolved: true });

      expect(result).toMatchObject({ providerNodeId: "PRRT_thread", isResolved: true, resolvedBy: { login: "viewer" } });
      expect(sentQuery(run).query).toContain("resolveReviewThread");
      expect(sentQuery(run).variables.input).toEqual({
        threadId: "PRRT_thread",
        clientMutationId: base.clientMutationId,
      });
    });

    it("unresolves a thread through unresolveReviewThread with no resolver", async () => {
      const run = respondWith({
        unresolveReviewThread: { thread: { id: "PRRT_thread", isResolved: false, resolvedBy: null } },
      });

      const result = await new GithubPullRequestClient({ run }).setThreadResolved({ ...base, resolved: false });

      expect(result).toMatchObject({ isResolved: false, resolvedBy: null });
      expect(sentQuery(run).query).toContain("unresolveReviewThread");
    });

    it("treats a receipt that disagrees with the request as an unknown outcome", async () => {
      const wrongState = respondWith({
        resolveReviewThread: { thread: { id: "PRRT_thread", isResolved: false, resolvedBy: null } },
      });
      const wrongThread = respondWith({
        resolveReviewThread: { thread: { id: "PRRT_other", isResolved: true, resolvedBy: actor() } },
      });

      for (const run of [wrongState, wrongThread]) {
        await expect(new GithubPullRequestClient({ run }).setThreadResolved({ ...base, resolved: true }))
          .rejects.toMatchObject({ outcome: "unknown" });
      }
    });

    it("replies at once, keeps the body out of argv, and omits any pending review", async () => {
      const body = "Do not expose this reply in argv.";
      const run = respondWith({
        addPullRequestReviewThreadReply: { comment: {
          id: "PRRC_reply",
          url: "https://github.com/Mzeey-Empire/mcode/pull/42#discussion_r2",
          createdAt: "2026-07-12T12:00:00.000Z",
        } },
      });

      const result = await new GithubPullRequestClient({ run }).replyToThread({ ...base, body });

      expect(result).toEqual({
        providerNodeId: "PRRC_reply",
        url: "https://github.com/Mzeey-Empire/mcode/pull/42#discussion_r2",
        createdAt: "2026-07-12T12:00:00.000Z",
      });
      expect(run.mock.calls[0][0].join(" ")).not.toContain(body);
      expect(sentQuery(run).variables.input).toEqual({
        pullRequestReviewThreadId: "PRRT_thread",
        body,
        clientMutationId: base.clientMutationId,
      });
    });

    it("treats a reply receipt without a usable URL as an unknown outcome", async () => {
      const run = respondWith({
        addPullRequestReviewThreadReply: { comment: { id: "PRRC_reply", url: "javascript:alert(1)", createdAt: "2026-07-12T12:00:00.000Z" } },
      });

      await expect(new GithubPullRequestClient({ run }).replyToThread({ ...base, body: "Hi" }))
        .rejects.toMatchObject({ outcome: "unknown" });
    });
  });

  it("resolves owner, name, and number into the identity the detail reads need", async () => {
    const run = vi.fn(async (_args: readonly string[]) => ({
      stdout: JSON.stringify({ data: { repository: {
        id: "R_repo",
        name: "mcode",
        owner: { login: "Mzeey-Empire" },
        pullRequest: {
          number: 42,
          url: "https://github.com/Mzeey-Empire/mcode/pull/42",
          title: "Pull request inbox",
          state: "MERGED",
          isDraft: false,
          createdAt: "2026-07-10T12:00:00.000Z",
          author: actor(),
        },
      } } }),
      stderr: "",
    }));
    const client = new GithubPullRequestClient({ run });

    const result = await client.resolvePullRequest({
      viewer: viewer(), owner: "Mzeey-Empire", repository: "mcode", number: 42, signal: new AbortController().signal,
    });

    expect(result).toMatchObject({
      ok: true,
      identity: { repositoryNodeId: "R_repo", owner: "Mzeey-Empire", repository: "mcode", number: 42 },
      state: "merged",
      title: "Pull request inbox",
      openedAt: "2026-07-10T12:00:00.000Z",
      author: { login: "author" },
    });
    const args = run.mock.calls[0][0].join(" ");
    expect(args).toContain("query ResolvePullRequest");
    expect(args).not.toMatch(/\bmutation\b/i);
  });

  it("reports an unknown repository or number as not found, not as invalid data", async () => {
    const run = vi.fn(async () => ({ stdout: JSON.stringify({ data: { repository: null } }), stderr: "" }));
    const client = new GithubPullRequestClient({ run });

    await expect(client.resolvePullRequest({
      viewer: viewer(), owner: "gone", repository: "repo", number: 7, signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: "not_found" });
  });

  it("keeps a merged pull request readable after its fork was deleted", async () => {
    const run = vi.fn(async () => ({
      stdout: JSON.stringify({ data: { repositoryNode: repositoryNode({
        ...detailNode(),
        state: "MERGED",
        headRepository: null,
        closedAt: "2026-07-12T12:00:00.000Z",
        mergedAt: "2026-07-12T12:00:00.000Z",
        mergeCommit: { oid: "c".repeat(40), url: "https://github.com/Mzeey-Empire/mcode/commit/cccc" },
      }) } }),
      stderr: "",
    }));
    const client = new GithubPullRequestClient({ run });

    const result = await client.getDetail({ viewer: viewer(), identity: identity(), signal: new AbortController().signal });

    expect(result.headRepositoryNodeId).toBeNull();
    expect(result.item).toMatchObject({
      state: "merged",
      head: { owner: null, repository: null, name: "codex/pull-request-detail" },
      mergedAt: "2026-07-12T12:00:00.000Z",
      mergeCommit: { oid: "c".repeat(40), url: "https://github.com/Mzeey-Empire/mcode/commit/cccc" },
    });
  });

  it("batches inline threads and replies as aliased stdin variables", async () => {
    const run = vi.fn(async (_args: readonly string[], options: { stdin?: string }) => {
      const payload = JSON.parse(options.stdin ?? "{}") as { query?: string };
      expect(payload.query).toContain("draft0: addPullRequestReviewThread");
      expect(payload.query).toContain("draft1: addPullRequestReviewThreadReply");
      return {
        stdout: JSON.stringify({
          data: {
            draft0: { thread: { id: "PRRT_new" } },
            draft1: { comment: { id: "PRRC_reply" } },
          },
        }),
        stderr: "",
      };
    });
    const client = new GithubPullRequestClient({ run });

    await client.addReviewDrafts({
      pullRequestReviewId: "PRR_pending",
      clientMutationId: "11111111-1111-4111-8111-111111111111:drafts",
      signal: new AbortController().signal,
      drafts: [
        {
          kind: "inline",
          localId: "22222222-2222-4222-8222-222222222222",
          body: "Check this line.",
          path: "src/index.ts",
          coordinate: { subjectType: "line", line: 4, side: "right" },
        },
        {
          kind: "reply",
          localId: "33333333-3333-4333-8333-333333333333",
          body: "Confirmed.",
          threadProviderNodeId: "PRRT_thread",
        },
      ],
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0].join(" ")).not.toContain("Check this line.");
  });

  it("creates, submits, and deletes pending reviews through typed stdin inputs", async () => {
    const reviewBody = "Review body stays off argv.";
    const run = vi.fn(async (
      args: readonly string[],
      options: { stdin?: string },
    ) => {
      const payload = JSON.parse(options.stdin ?? "{}") as {
        query: string;
        variables: { input: Record<string, unknown> };
      };
      expect(args).toEqual(["api", "graphql", "--input", "-"]);
      if (payload.query.includes("BeginPullRequestReview")) {
        expect(payload.variables.input).toMatchObject({
          pullRequestId: "PR_node",
          commitOID: "a".repeat(40),
        });
        return {
          stdout: JSON.stringify({ data: { addPullRequestReview: {
            pullRequestReview: {
              id: "PRR_pending",
              pullRequest: { id: "PR_node" },
            },
          } } }),
          stderr: "",
        };
      }
      if (payload.query.includes("SubmitPullRequestReview")) {
        expect(payload.variables.input).toMatchObject({
          pullRequestReviewId: "PRR_pending",
          event: "REQUEST_CHANGES",
          body: reviewBody,
        });
        return {
          stdout: JSON.stringify({ data: { submitPullRequestReview: {
            pullRequestReview: {
              id: "PRR_pending",
              url: "https://github.com/Mzeey-Empire/mcode/pull/42#pullrequestreview-2",
              state: "CHANGES_REQUESTED",
              submittedAt: "2026-07-12T12:00:00.000Z",
            },
          } } }),
          stderr: "",
        };
      }
      expect(payload.query).toContain("DeletePendingPullRequestReview");
      return {
        stdout: JSON.stringify({ data: { deletePullRequestReview: {
          pullRequestReview: { id: "PRR_pending" },
        } } }),
        stderr: "",
      };
    });
    const client = new GithubPullRequestClient({ run });
    const signal = new AbortController().signal;

    expect(await client.beginReview({
      pullRequestProviderNodeId: "PR_node",
      headOid: "a".repeat(40),
      clientMutationId: "11111111-1111-4111-8111-111111111111:begin",
      signal,
    })).toBe("PRR_pending");
    expect(await client.submitReview({
      pullRequestReviewId: "PRR_pending",
      event: "request_changes",
      body: reviewBody,
      clientMutationId: "11111111-1111-4111-8111-111111111111:submit",
      signal,
    })).toMatchObject({
      providerNodeId: "PRR_pending",
      state: "changes_requested",
    });
    await client.deletePendingReview({
      pullRequestReviewId: "PRR_pending",
      clientMutationId: "11111111-1111-4111-8111-111111111111:cleanup",
      signal,
    });

    expect(run).toHaveBeenCalledTimes(3);
    for (const [args] of run.mock.calls) expect(args.join(" ")).not.toContain(reviewBody);
  });

  it("distinguishes explicit mutation rejection from an unknown transport outcome", async () => {
    const rejected = new GithubPullRequestClient({
      run: vi.fn(async () => {
        throw Object.assign(new Error("gh exited with code 1"), {
          stdout: JSON.stringify({ data: null, errors: [{
            message: "Resource not accessible by integration",
          }] }),
          stderr: "gh: Resource not accessible by integration",
        });
      }),
    });
    await expect(rejected.close({
      pullRequestProviderNodeId: "PR_node",
      clientMutationId: "11111111-1111-4111-8111-111111111111",
      signal: new AbortController().signal,
    })).rejects.toMatchObject({
      outcome: "definite",
      failureKind: "permission",
      code: "forbidden",
    });

    const applied = new GithubPullRequestClient({
      run: vi.fn(async () => {
        throw Object.assign(new Error("gh exited with code 1"), {
          stdout: JSON.stringify({
            data: { closePullRequest: {
              pullRequest: { id: "PR_node", state: "CLOSED", isDraft: false },
            } },
            errors: [{ message: "A secondary field could not be resolved." }],
          }),
          stderr: "gh: GraphQL completed with errors",
        });
      }),
    });
    await expect(applied.close({
      pullRequestProviderNodeId: "PR_node",
      clientMutationId: "11111111-1111-4111-8111-111111111111",
      signal: new AbortController().signal,
    })).resolves.toBe("closed");

    const malformed = new GithubPullRequestClient({
      run: vi.fn(async () => {
        throw Object.assign(new Error("gh exited with code 1"), {
          stdout: JSON.stringify({
            data: null,
            errors: Array.from({ length: 21 }, () => ({ message: "extra" })),
          }),
          stderr: "gh failed",
        });
      }),
    });
    await expect(malformed.close({
      pullRequestProviderNodeId: "PR_node",
      clientMutationId: "11111111-1111-4111-8111-111111111111",
      signal: new AbortController().signal,
    })).rejects.toMatchObject({
      outcome: "unknown",
    });

    const uncertain = new GithubPullRequestClient({
      run: vi.fn(async () => {
        throw new Error("process timed out");
      }),
    });
    const error = await uncertain.close({
      pullRequestProviderNodeId: "PR_node",
      clientMutationId: "11111111-1111-4111-8111-111111111111",
      signal: new AbortController().signal,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GithubPullRequestMutationClientError);
    expect(error).toMatchObject({ outcome: "unknown" });
  });

  it("rejects mutation receipts that do not identify the requested review", async () => {
    const signal = new AbortController().signal;
    const mismatch = { outcome: "unknown", failureKind: "other" };
    const begin = new GithubPullRequestClient({
      run: vi.fn(async () => ({
        stdout: JSON.stringify({ data: { addPullRequestReview: {
          pullRequestReview: {
            id: "PRR_pending",
            pullRequest: { id: "PR_other" },
          },
        } } }),
        stderr: "",
      })),
    });
    await expect(begin.beginReview({
      pullRequestProviderNodeId: "PR_node",
      headOid: "a".repeat(40),
      clientMutationId: "11111111-1111-4111-8111-111111111111:begin",
      signal,
    })).rejects.toMatchObject(mismatch);

    const submit = new GithubPullRequestClient({
      run: vi.fn(async () => ({
        stdout: JSON.stringify({ data: { submitPullRequestReview: {
          pullRequestReview: {
            id: "PRR_other",
            url: "https://github.com/Mzeey-Empire/mcode/pull/42#pullrequestreview-2",
            state: "COMMENTED",
            submittedAt: "2026-07-12T12:00:00.000Z",
          },
        } } }),
        stderr: "",
      })),
    });
    await expect(submit.submitReview({
      pullRequestReviewId: "PRR_pending",
      event: "comment",
      clientMutationId: "11111111-1111-4111-8111-111111111111:submit",
      signal,
    })).rejects.toMatchObject(mismatch);

    const remove = new GithubPullRequestClient({
      run: vi.fn(async () => ({
        stdout: JSON.stringify({ data: { deletePullRequestReview: {
          pullRequestReview: { id: "PRR_other" },
        } } }),
        stderr: "",
      })),
    });
    await expect(remove.deletePendingReview({
      pullRequestReviewId: "PRR_pending",
      clientMutationId: "11111111-1111-4111-8111-111111111111:cleanup",
      signal,
    })).rejects.toMatchObject(mismatch);
  });

  it("loads viewer identity and scopes without exposing authentication headers", async () => {
    const run = vi.fn(async (_args: readonly string[]) => ({
      stdout: [
        "HTTP/2.0 200 OK",
        "X-Oauth-Scopes: repo, read:org",
        "",
        JSON.stringify({
          node_id: "U_viewer",
          login: "viewer",
          avatar_url: "https://avatars.githubusercontent.com/u/1",
          html_url: "https://github.com/viewer",
          token: "must-not-cross",
        }),
      ].join("\r\n"),
      stderr: "",
    }));
    const client = new GithubPullRequestClient({ run });

    const result = await client.getViewer(new AbortController().signal);

    expect(result.actor).toEqual(viewer().actor);
    expect(result.scopes).toEqual(["repo", "read:org"]);
    expect(result.host).toBe("github.com");
    expect(result).not.toHaveProperty("token");
  });

  it("names the GitHub host a signed-in viewer's profile lives on", async () => {
    const run = vi.fn(async (_args: readonly string[]) => ({
      stdout: [
        "HTTP/2.0 200 OK",
        "",
        JSON.stringify({
          node_id: "U_enterprise",
          login: "viewer",
          avatar_url: null,
          html_url: "https://Git.Example.com/viewer",
        }),
      ].join("\r\n"),
      stderr: "",
    }));

    const result = await new GithubPullRequestClient({ run }).getViewer(new AbortController().signal);

    expect(result.host).toBe("git.example.com");
  });

  it("loads all relationship buckets through one GraphQL command", async () => {
    const raw = githubNode();
    const run = vi.fn(async (_args: readonly string[]) => ({
      stdout: JSON.stringify({
        data: {
          viewerTeams: viewerTeams("T_reviewers"),
          authored: page([raw]),
          reviewRequested: page([raw], true, "requested-cursor"),
          reviewed: page([raw]),
        },
      }),
      stderr: "",
    }));
    const client = new GithubPullRequestClient({ run });

    const result = await client.listPage(request());

    expect(run).toHaveBeenCalledTimes(1);
    expect(result.buckets.reviewRequested?.items[0].relationships).toEqual([
      "direct_review_requested",
      "team_review_requested",
    ]);
    expect(result.buckets.authored?.items[0]).not.toHaveProperty("accessToken");
    expect(result.buckets.authored?.items[0].checks).toEqual({ state: "failing", failing: 1, running: 3, passing: 9 });
    expect(result.buckets.authored?.items[0].author).not.toHaveProperty("email");
    const args = run.mock.calls[0][0];
    expect(args.slice(0, 2)).toEqual(["api", "graphql"]);
    expect(args.join(" ")).toContain("... on Node { id }");
    expect(args.join(" ")).toContain("contexts(first: 0) { checkRunCountsByState { state count } statusContextCountsByState { state count } }");
  });

  it.each([
    {
      name: "direct-only",
      reviewers: [directReviewer()],
      teamIds: ["T_reviewers"],
      expected: ["direct_review_requested"],
    },
    {
      name: "viewer-team-only",
      reviewers: [teamReviewer("T_reviewers")],
      teamIds: ["T_reviewers"],
      expected: ["team_review_requested"],
    },
    {
      name: "direct-and-viewer-team",
      reviewers: [directReviewer(), teamReviewer("T_reviewers")],
      teamIds: ["T_reviewers"],
      expected: ["direct_review_requested", "team_review_requested"],
    },
    {
      name: "unrelated-team",
      reviewers: [teamReviewer("T_unrelated")],
      teamIds: ["T_reviewers"],
      expected: [],
    },
  ])("attributes $name review requests to the viewer", async ({ reviewers, teamIds, expected }) => {
    const run = vi.fn(async (_args: readonly string[]) => ({
      stdout: JSON.stringify({
        data: {
          viewerTeams: viewerTeams(...teamIds),
          reviewRequested: page([
            githubNode({ reviewRequests: { nodes: reviewers } }),
          ]),
        },
      }),
      stderr: "",
    }));
    const client = new GithubPullRequestClient({ run });

    const result = await client.listPage(
      request({
        relationships: ["direct_review_requested", "team_review_requested"],
      }),
    );

    expect(
      result.buckets.reviewRequested?.items[0]?.relationships ?? [],
    ).toEqual(expected);
    const args = run.mock.calls[0][0];
    expect(args.join(" ")).toContain("userLogins: [$viewerLogin]");
  });

  it("keeps hostile search text out of GraphQL qualifiers and bounds page allocation", () => {
    const plan = buildGithubPullRequestQuery(
      request({ search: 'safe" is:merged author:attacker' }),
    );
    const firstCounts = plan.buckets.map(
      (bucket) => plan.variables[`${bucket}First`] as number,
    );

    expect(firstCounts.reduce((total, count) => total + count, 0)).toBe(30);
    expect(plan.variables.authoredQuery).not.toContain("attacker");
  });

  it("drops invalid remote nodes instead of widening the result contract", async () => {
    const run = vi.fn(async () => ({
      stdout: JSON.stringify({
        data: {
          authored: page([githubNode({ title: "x".repeat(65_537) })]),
        },
      }),
      stderr: "",
    }));
    const client = new GithubPullRequestClient({ run });
    const result = await client.listPage(
      request({ relationships: ["authored"] }),
    );

    expect(result.buckets.authored?.items).toEqual([]);
  });

  it("enforces the shared provider cursor component bound", async () => {
    const exactCursor = "x".repeat(PULL_REQUEST_CURSOR_COMPONENT_MAX_LENGTH);
    const exactClient = new GithubPullRequestClient({
      run: async () => ({
        stdout: JSON.stringify({
          data: { authored: page([githubNode()], true, exactCursor) },
        }),
        stderr: "",
      }),
    });

    await expect(
      exactClient.listPage(request({ relationships: ["authored"] })),
    ).resolves.toMatchObject({
      buckets: { authored: { endCursor: exactCursor, hasNextPage: true } },
    });

    const oversizedClient = new GithubPullRequestClient({
      run: async () => ({
        stdout: JSON.stringify({
          data: {
            authored: page(
              [githubNode()],
              true,
              "x".repeat(PULL_REQUEST_CURSOR_COMPONENT_MAX_LENGTH + 1),
            ),
          },
        }),
        stderr: "",
      }),
    });

    await expect(
      oversizedClient.listPage(request({ relationships: ["authored"] })),
    ).rejects.toMatchObject({ code: "remote_unavailable" });
  });

  it("loads bounded core detail with a static read-only GraphQL document", async () => {
    const run = vi.fn(async (_args: readonly string[]) => ({
      stdout: JSON.stringify({
        data: { repositoryNode: repositoryNode(detailNode()) },
      }),
      stderr: "",
    }));
    const client = new GithubPullRequestClient({ run });

    const result = await client.getDetail({
      viewer: viewer(),
      identity: identity(),
      signal: new AbortController().signal,
    });

    expect(result).toMatchObject({
      item: {
        providerNodeId: "PR_node",
        mergeability: "mergeable",
        mergeMethods: ["merge", "squash"],
        defaultMergeMethod: "squash",
        viewerCanBypassMergeRequirements: true,
        reviewDecision: "review_required",
        reviewers: [
          { target: { kind: "team" }, state: "requested" },
          { target: { kind: "user" }, state: "approved" },
        ],
      },
      snapshotMarker: "a".repeat(40),
    });
    const args = run.mock.calls[0][0];
    expect(args.slice(0, 2)).toEqual(["api", "graphql"]);
    expect(args.join(" ")).toContain("query PullRequestDetail");
    expect(args.join(" ")).not.toMatch(/\bmutation\b/i);
    expect(args).toContain("repositoryId=R_repo");
    expect(args).toContain("number=42");
  });

  it("carries the description's rendered HTML and drops one that is too long or belongs to a clipped body", async () => {
    const html = '<p>See <img src="https://private-user-images.githubusercontent.com/1/a.png?jwt=x"></p>';
    const read = async (overrides: Record<string, unknown>) => {
      const run = vi.fn(async (_args: readonly string[]) => ({
        stdout: JSON.stringify({ data: { repositoryNode: repositoryNode(detailNode(overrides)) } }),
        stderr: "",
      }));
      const result = await new GithubPullRequestClient({ run }).getDetail({
        viewer: viewer(), identity: identity(), signal: new AbortController().signal,
      });
      return { item: result.item, query: run.mock.calls[0]?.[0].join(" ") ?? "" };
    };

    const kept = await read({ bodyHTML: html });
    expect(kept.query).toMatch(/\bbodyHTML\b/);
    expect(kept.item.bodyHtml).toBe(html);
    expect((await read({ bodyHTML: "<p>" + "x".repeat(PULL_REQUEST_COMMENT_HTML_MAX_LENGTH) + "</p>" })).item.bodyHtml).toBeNull();
    expect((await read({ body: "y".repeat(PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH + 1), bodyHTML: html })).item.bodyHtml).toBeNull();
    expect((await read({})).item.bodyHtml).toBeNull();
  });

  it("reads GitHub's merge state, the viewer's merge rights, and a scheduled auto-merge", async () => {
    const read = async (overrides: Record<string, unknown>, repository: Record<string, unknown> = {}) => {
      const node = detailNode(overrides);
      const run = vi.fn(async () => ({
        stdout: JSON.stringify({ data: { repositoryNode: repositoryNode({
          ...node,
          repository: { ...(node.repository as Record<string, unknown>), ...repository },
        }) } }),
        stderr: "",
      }));
      const result = await new GithubPullRequestClient({ run }).getDetail({
        viewer: viewer(), identity: identity(), signal: new AbortController().signal,
      });
      return result.item.mergeState;
    };

    expect(await read({
      mergeStateStatus: "BLOCKED",
      viewerCanMergeAsAdmin: false,
      viewerCanEnableAutoMerge: true,
      isMergeQueueEnabled: true,
      autoMergeRequest: { mergeMethod: "REBASE" },
    }, { viewerPermission: "WRITE", autoMergeAllowed: true })).toEqual({
      status: "blocked",
      viewerCanMerge: true,
      viewerCanEnableAutoMerge: true,
      viewerCanDisableAutoMerge: false,
      autoMergeAllowed: true,
      autoMerge: { method: "rebase" },
      queueRequired: true,
    });
    // Read access cannot merge, but an administrator who can bypass may.
    expect((await read({ viewerCanMergeAsAdmin: false }, { viewerPermission: "READ" }))?.viewerCanMerge).toBe(false);
    expect((await read({ viewerCanMergeAsAdmin: true }, { viewerPermission: "READ" }))?.viewerCanMerge).toBe(true);
    // A node that omits the new fields reads as unknown, never as mergeable.
    expect(await read({})).toMatchObject({ status: "unknown", viewerCanEnableAutoMerge: false, autoMerge: null });
  });

  it("keeps a re-requested reviewer requested over that actor's older review", async () => {
    const reviewer = actor("U_reviewer", "reviewer");
    const run = vi.fn(async (_args: readonly string[]) => ({
      stdout: JSON.stringify({
        data: {
          repositoryNode: repositoryNode(detailNode({
            reviewRequests: {
              nodes: [{
                requestedReviewer: {
                  __typename: "User",
                  ...reviewer,
                },
              }],
            },
            latestReviews: {
              nodes: [{
                state: "APPROVED",
                submittedAt: "2026-07-11T11:30:00.000Z",
                author: reviewer,
              }],
            },
          })),
        },
      }),
      stderr: "",
    }));

    const result = await new GithubPullRequestClient({ run }).getDetail({
      viewer: viewer(),
      identity: identity(),
      signal: new AbortController().signal,
    });

    expect(result.item.reviewers).toEqual([
      expect.objectContaining({
        target: expect.objectContaining({
          kind: "user",
          actor: expect.objectContaining({ providerNodeId: "U_reviewer" }),
        }),
        state: "requested",
        submittedAt: null,
      }),
    ]);
  });

  it("falls back to the first enabled merge method when the viewer default is disabled", async () => {
    const run = vi.fn(async () => ({
      stdout: JSON.stringify({
        data: {
          repositoryNode: repositoryNode(detailNode({
            repository: {
              mergeCommitAllowed: true,
              squashMergeAllowed: true,
              rebaseMergeAllowed: false,
              viewerDefaultMergeMethod: "REBASE",
            },
          })),
        },
      }),
      stderr: "",
    }));

    const result = await new GithubPullRequestClient({ run }).getDetail({
      viewer: viewer(),
      identity: identity(),
      signal: new AbortController().signal,
    });

    expect(result.item.mergeMethods).toEqual(["merge", "squash"]);
    expect(result.item.defaultMergeMethod).toBe("merge");
  });

  it("passes hostile string variables as raw fields instead of file inputs", async () => {
    const run = vi.fn(async (_args: readonly string[]) => ({
      stdout: JSON.stringify({
        data: {
          repositoryNode: repositoryNode(detailNode(), { id: "@private-key" }),
        },
      }),
      stderr: "",
    }));
    const client = new GithubPullRequestClient({ run });

    await client.getDetail({
      viewer: viewer(),
      identity: { ...identity(), repositoryNodeId: "@private-key" },
      signal: new AbortController().signal,
    });

    const args = run.mock.calls[0][0];
    const repositoryIdIndex = args.indexOf("repositoryId=@private-key");
    expect(repositoryIdIndex).toBeGreaterThan(0);
    expect(args[repositoryIdIndex - 1]).toBe("-f");
    const numberIndex = args.indexOf("number=42");
    expect(args[numberIndex - 1]).toBe("-F");
  });

  it("validates repository and pull request identity before returning detail", async () => {
    const repositoryMismatch = new GithubPullRequestClient({
      run: async () => ({
        stdout: JSON.stringify({
          data: {
            repositoryNode: repositoryNode(detailNode(), { id: "R_attacker" }),
          },
        }),
        stderr: "",
      }),
    });
    await expect(repositoryMismatch.getDetail({
      viewer: viewer(),
      identity: identity(),
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: "remote_unavailable" });

    const numberMismatch = new GithubPullRequestClient({
      run: async () => ({
        stdout: JSON.stringify({
          data: { repositoryNode: repositoryNode(detailNode({ number: 99 })) },
        }),
        stderr: "",
      }),
    });
    await expect(numberMismatch.getDetail({
      viewer: viewer(),
      identity: identity(),
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: "remote_unavailable" });
  });

  it("normalizes checks and removes non-HTTPS details links", async () => {
    const run = vi.fn(async (_args: readonly string[]) => ({
      stdout: JSON.stringify({
        data: {
          repositoryNode: repositoryNode({
            number: 42,
            headRefOid: "a".repeat(40),
            updatedAt: "2026-07-11T12:00:00.000Z",
            commits: {
              nodes: [{
                commit: {
                  oid: "a".repeat(40),
                  committedDate: "2026-07-11T11:50:00.000Z",
                  statusCheckRollup: {
                    contexts: {
                      nodes: [{
                        __typename: "CheckRun",
                        id: "CR_build",
                        name: "build",
                        status: "COMPLETED",
                        conclusion: "SUCCESS",
                        detailsUrl: "http://ci.example.test/build",
                        startedAt: "2026-07-11T11:45:00.000Z",
                        completedAt: "2026-07-11T11:50:00.000Z",
                      }],
                      pageInfo: { hasNextPage: true, endCursor: "checks-next" },
                    },
                  },
                },
              }],
            },
          }),
        },
      }),
      stderr: "",
    }));
    const client = new GithubPullRequestClient({ run });

    const result = await client.listChecks({
      viewer: viewer(),
      identity: identity(),
      limit: 30,
      signal: new AbortController().signal,
    });

    expect(result).toMatchObject({
      items: [{ name: "build", state: "passing", detailsUrl: null }],
      endCursor: "checks-next",
      hasNextPage: true,
    });
    expect(run.mock.calls[0][0].join(" ")).not.toMatch(/\bmutation\b/i);
  });

  it("combines issue-comment and review-thread pages with retained cursors", async () => {
    const reviewComment = {
      id: "RC_1",
      author: actor("U_reviewer", "reviewer"),
      body: "x".repeat(PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH + 1),
      createdAt: "2026-07-11T11:10:00.000Z",
      updatedAt: "2026-07-11T11:11:00.000Z",
      url: "javascript:alert(1)",
      commit: { oid: "c".repeat(40) },
      originalCommit: { oid: "d".repeat(40) },
    };
    const run = vi.fn(async (_args: readonly string[]) => ({
      stdout: JSON.stringify({
        data: {
          repositoryNode: repositoryNode({
            number: 42,
            headRefOid: "a".repeat(40),
            updatedAt: "2026-07-11T12:00:00.000Z",
            issueComments: {
              nodes: [{
                id: "IC_1",
                author: actor(),
                body: "Top-level comment.",
                createdAt: "2026-07-11T11:00:00.000Z",
                updatedAt: "2026-07-11T11:00:00.000Z",
                url: "https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-1",
              }],
              pageInfo: { hasNextPage: true, endCursor: "issue-next" },
            },
            reviewThreads: {
              nodes: [{
                id: "RT_1",
                path: "apps/web/src/App.tsx",
                line: 20,
                startLine: 18,
                diffSide: "RIGHT",
                startDiffSide: "RIGHT",
                originalLine: 19,
                originalStartLine: 17,
                subjectType: "LINE",
                isResolved: false,
                isOutdated: false,
                comments: { totalCount: 21, nodes: [reviewComment] },
              }],
              pageInfo: { hasNextPage: true, endCursor: "thread-next" },
            },
          }),
        },
      }),
      stderr: "",
    }));
    const client = new GithubPullRequestClient({ run });

    const result = await client.listComments({
      viewer: viewer(),
      identity: identity(),
      limit: 30,
      cursors: {},
      signal: new AbortController().signal,
    });

    expect(result).toMatchObject({
      items: [
        { kind: "issue_comment", providerNodeId: "IC_1" },
        {
          kind: "review_thread",
          providerNodeId: "RT_1",
          startSide: "right",
          originalLine: 19,
          originalStartLine: 17,
          subjectType: "line",
          commitOid: "c".repeat(40),
          headOid: "a".repeat(40),
          comments: [{ url: null }],
        },
      ],
      cursors: {
        issueComments: "issue-next",
        reviewThreads: "thread-next",
      },
      hasNextPage: true,
      snapshotMarker: ["a".repeat(40), "2026-07-11T12:00:00.000Z"].join("\0"),
      headMarker: "a".repeat(40),
      boundedData: { reason: "byte_limit" },
    });
    const thread = result.items.find((item) => item.kind === "review_thread");
    expect(thread?.kind === "review_thread" && thread.comments[0]?.body).toHaveLength(
      PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH,
    );
  });

  it("carries rendered comment HTML, the resolver, and the viewer's thread permissions", async () => {
    const html = '<p>See <img src="https://private-user-images.githubusercontent.com/1/a.png?jwt=x"></p>';
    const comment = (id: string, bodyHTML: string | null, body = "See the image.") => ({
      id,
      author: actor("U_reviewer", "reviewer"),
      body,
      bodyHTML,
      createdAt: "2026-07-11T11:10:00.000Z",
      updatedAt: "2026-07-11T11:11:00.000Z",
      url: "https://github.com/Mzeey-Empire/mcode/pull/42#discussion_r1",
      commit: { oid: "c".repeat(40) },
      originalCommit: { oid: "d".repeat(40) },
    });
    const run = vi.fn(async (_args: readonly string[]) => ({
      stdout: JSON.stringify({ data: { repositoryNode: repositoryNode({
        number: 42,
        headRefOid: "a".repeat(40),
        updatedAt: "2026-07-11T12:00:00.000Z",
        issueComments: {
          nodes: [{
            id: "IC_1",
            author: actor(),
            body: "Top-level.",
            bodyHTML: html,
            createdAt: "2026-07-11T11:00:00.000Z",
            updatedAt: "2026-07-11T11:00:00.000Z",
            url: "https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-1",
          }],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
        reviewThreads: {
          nodes: [{
            id: "RT_1",
            path: "apps/web/src/App.tsx",
            line: 20,
            startLine: null,
            diffSide: "RIGHT",
            startDiffSide: null,
            originalLine: 20,
            originalStartLine: null,
            subjectType: "LINE",
            isResolved: true,
            isOutdated: false,
            resolvedBy: actor("U_viewer", "viewer"),
            viewerCanResolve: false,
            viewerCanUnresolve: true,
            viewerCanReply: true,
            comments: { totalCount: 2, nodes: [
              comment("RC_1", html),
              comment("RC_2", "<p>" + "x".repeat(PULL_REQUEST_COMMENT_HTML_MAX_LENGTH) + "</p>"),
            ] },
          }],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      }) } }),
      stderr: "",
    }));

    const result = await new GithubPullRequestClient({ run }).listComments({
      viewer: viewer(),
      identity: identity(),
      limit: 30,
      cursors: {},
      signal: new AbortController().signal,
    });

    const issue = result.items.find((item) => item.kind === "issue_comment");
    const thread = result.items.find((item) => item.kind === "review_thread");
    expect(issue).toMatchObject({ bodyHtml: html });
    expect(thread).toMatchObject({
      isResolved: true,
      resolvedBy: { login: "viewer" },
      viewerCanResolve: false,
      viewerCanUnresolve: true,
      viewerCanReply: true,
    });
    const comments = thread?.kind === "review_thread" ? thread.comments : [];
    expect(comments[0]?.bodyHtml).toBe(html);
    // An over-long rendering is dropped so the client falls back to the Markdown source.
    expect(comments[1]?.bodyHtml).toBeNull();
  });

  it("sorts conversation timestamps by instant and ties by provider ID", async () => {
    const run = vi.fn(async (_args: readonly string[]) => ({
      stdout: JSON.stringify({
        data: {
          repositoryNode: repositoryNode({
            number: 42,
            headRefOid: "a".repeat(40),
            updatedAt: "2026-07-11T12:00:00.000Z",
            issueComments: {
              nodes: [
                {
                  id: "IC_b",
                  author: actor(),
                  body: "Same instant, later provider ID.",
                  createdAt: "2026-07-11T09:00:00.000Z",
                  updatedAt: "2026-07-11T09:00:00.000Z",
                  url: null,
                },
                {
                  id: "IC_a",
                  author: actor(),
                  body: "Same instant, earlier provider ID.",
                  createdAt: "2026-07-11T11:00:00.000+02:00",
                  updatedAt: "2026-07-11T11:00:00.000+02:00",
                  url: null,
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
            reviewThreads: {
              nodes: [{
                id: "RT_z",
                path: "apps/web/src/App.tsx",
                line: 20,
                startLine: 18,
                diffSide: "RIGHT",
                startDiffSide: "RIGHT",
                originalLine: 19,
                originalStartLine: 17,
                subjectType: "LINE",
                isResolved: false,
                isOutdated: false,
                comments: {
                  totalCount: 2,
                  nodes: [
                    {
                      id: "RC_earlier",
                      author: actor("U_reviewer", "reviewer"),
                      body: "Earlier by absolute time.",
                      createdAt: "2026-07-11T10:00:00.000+02:00",
                      updatedAt: "2026-07-11T10:00:00.000+02:00",
                      url: null,
                    },
                    {
                      id: "RC_later",
                      author: actor("U_reviewer", "reviewer"),
                      body: "Later by absolute time.",
                      createdAt: "2026-07-11T09:00:00.000Z",
                      updatedAt: "2026-07-11T09:00:00.000Z",
                      url: null,
                    },
                  ],
                },
              }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          }),
        },
      }),
      stderr: "",
    }));

    const result = await new GithubPullRequestClient({ run }).listComments({
      viewer: viewer(),
      identity: identity(),
      limit: 30,
      cursors: {},
      signal: new AbortController().signal,
    });

    expect(result.items.map((item) => item.providerNodeId)).toEqual([
      "RT_z",
      "IC_a",
      "IC_b",
    ]);
    expect(result.items[0]).toMatchObject({
      kind: "review_thread",
      updatedAt: "2026-07-11T09:00:00.000Z",
    });
  });

  it("sorts Timeline timestamps by instant and ties by provider ID", () => {
    const sorted = sortGithubTimelineItems([
      {
        kind: "opened",
        providerNodeId: "node-b",
        occurredAt: "2026-07-11T09:00:00.000Z",
        actor: null,
        url: null,
      },
      {
        kind: "opened",
        providerNodeId: "node-z",
        occurredAt: "2026-07-11T10:00:00.000+02:00",
        actor: null,
        url: null,
      },
      {
        kind: "opened",
        providerNodeId: "node-a",
        occurredAt: "2026-07-11T11:00:00.000+02:00",
        actor: null,
        url: null,
      },
    ]);

    expect(sorted.map((item) => item.providerNodeId)).toEqual([
      "node-z",
      "node-a",
      "node-b",
    ]);
  });

  it("reserves initial Timeline capacity for both opened and current checks", async () => {
    const events = Array.from({ length: 28 }, (_, index) => ({
      __typename: "ClosedEvent",
      id: `CE_${index}`,
      createdAt: `2026-07-11T11:00:${String(index).padStart(2, "0")}.000Z`,
      actor: actor(),
    }));
    const run = vi.fn(async (_args: readonly string[]) => ({
      stdout: JSON.stringify({
        data: {
          repositoryNode: repositoryNode({
            id: "PR_node",
            number: 42,
            url: "https://github.com/Mzeey-Empire/mcode/pull/42",
            createdAt: "2026-07-11T10:00:00.000Z",
            updatedAt: "2026-07-11T12:00:00.000Z",
            author: actor(),
            headRefOid: "a".repeat(40),
            timelineItems: {
              nodes: events,
              pageInfo: {
                startCursor: "timeline-start",
                endCursor: "timeline-end",
                hasPreviousPage: false,
                hasNextPage: false,
              },
            },
            commits: {
              nodes: [{
                commit: {
                  oid: "a".repeat(40),
                  committedDate: "2026-07-11T12:00:00.000Z",
                  statusCheckRollup: {
                    state: "FAILURE",
                    contexts: {
                      totalCount: 1,
                      nodes: [failedCheckRun("CR_lint", "lint", "2026-07-11T11:59:00.000Z")],
                    },
                  },
                },
              }],
            },
          }),
        },
      }),
      stderr: "",
    }));
    const client = new GithubPullRequestClient({ run });

    const result = await client.listTimeline({
      viewer: viewer(),
      identity: identity(),
      lane: "initial",
      limit: 30,
      signal: new AbortController().signal,
    });

    expect(result.items).toHaveLength(30);
    expect(result.items.map((item) => item.kind)).toContain("opened");
    expect(result.items.map((item) => item.kind)).toContain("checks");
    const args = run.mock.calls[0][0];
    expect(args).toContain("limit=28");
    expect(args.join(" ")).toContain("last: $limit, before: $cursor");
    expect(args.join(" ")).not.toMatch(/\bmutation\b/i);
  });

  describe("Timeline events", () => {
    function timelineCommit(id: string, oid: string, rollup: unknown) {
      return {
        __typename: "PullRequestCommit",
        commit: {
          id,
          oid,
          messageHeadline: `commit ${id}`,
          committedDate: "2026-07-11T10:30:00.000Z",
          url: `https://github.com/Mzeey-Empire/mcode/commit/${oid}`,
          author: { user: actor() },
          statusCheckRollup: rollup,
        },
      };
    }

    async function readTimeline(
      nodes: readonly unknown[],
      options: { lane?: "initial" | "newer" | "older"; headRollup?: unknown } = {},
    ) {
      const headOid = "b".repeat(40);
      const run = vi.fn(async (_args: readonly string[]) => ({
        stdout: JSON.stringify({
          data: {
            repositoryNode: repositoryNode({
              id: "PR_node",
              number: 42,
              url: "https://github.com/Mzeey-Empire/mcode/pull/42",
              createdAt: "2026-07-11T09:00:00.000Z",
              updatedAt: "2026-07-11T13:00:00.000Z",
              author: actor(),
              headRefOid: headOid,
              timelineItems: {
                nodes,
                pageInfo: {
                  startCursor: "timeline-start",
                  endCursor: "timeline-end",
                  hasPreviousPage: false,
                  hasNextPage: false,
                },
              },
              commits: {
                nodes: [{ commit: { oid: headOid, statusCheckRollup: options.headRollup ?? null } }],
              },
            }),
          },
        }),
        stderr: "",
      }));
      return new GithubPullRequestClient({ run }).listTimeline({
        viewer: viewer(),
        identity: identity(),
        lane: options.lane ?? "initial",
        limit: 30,
        signal: new AbortController().signal,
      });
    }

    it("keeps a force-push with no recoverable commits and names the commits when present", async () => {
      const result = await readTimeline([
        {
          __typename: "HeadRefForcePushedEvent",
          id: "FP_known",
          createdAt: "2026-07-11T11:00:00.000Z",
          actor: actor(),
          beforeCommit: { oid: "a".repeat(40) },
          afterCommit: { oid: "b".repeat(40) },
        },
        {
          __typename: "HeadRefForcePushedEvent",
          id: "FP_gone",
          createdAt: "2026-07-11T11:05:00.000Z",
          actor: actor(),
          beforeCommit: null,
          afterCommit: { oid: "c".repeat(40) },
        },
      ]);

      expect(result.items.filter((item) => item.kind === "force_push")).toMatchObject([
        { providerNodeId: "FP_known", beforeOid: "a".repeat(40), afterOid: "b".repeat(40) },
        { providerNodeId: "FP_gone", beforeOid: null, afterOid: "c".repeat(40) },
      ]);
    });

    it("reads label, unlabel and rename events as minor-event items", async () => {
      const result = await readTimeline([
        { __typename: "LabeledEvent", id: "L1", createdAt: "2026-07-11T11:00:00.000Z", actor: actor(), label: { name: "ui" } },
        { __typename: "UnlabeledEvent", id: "L2", createdAt: "2026-07-11T11:01:00.000Z", actor: actor(), label: { name: "wip" } },
        {
          __typename: "RenamedTitleEvent",
          id: "RN1",
          createdAt: "2026-07-11T11:02:00.000Z",
          actor: actor(),
          previousTitle: "Old title",
          currentTitle: "New title",
        },
      ]);

      expect(result.items.map((item) => item.kind)).toEqual(
        expect.arrayContaining(["labeled", "unlabeled", "renamed"]),
      );
      expect(result.items.find((item) => item.kind === "labeled")).toMatchObject({ label: "ui" });
      expect(result.items.find((item) => item.kind === "renamed")).toMatchObject({
        previousTitle: "Old title",
        currentTitle: "New title",
      });
    });

    it("reads the hidden flag and reason on Timeline comments, and no reason when not hidden", async () => {
      const comment = (id: string, minimized: Record<string, unknown>) => ({
        __typename: "IssueComment",
        id,
        author: actor(),
        body: "text",
        bodyHTML: "<p>text</p>",
        createdAt: "2026-07-11T11:00:00.000Z",
        updatedAt: "2026-07-11T11:00:00.000Z",
        url: `https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-${id}`,
        ...minimized,
      });
      const result = await readTimeline([
        comment("IC_hidden", { isMinimized: true, minimizedReason: "OFF_TOPIC" }),
        comment("IC_visible", { isMinimized: false, minimizedReason: "SPAM" }),
      ]);

      const [hidden, visible] = ["IC_hidden", "IC_visible"].map((id) =>
        result.items.find((item) => item.providerNodeId === id),
      );
      expect(hidden).toMatchObject({ isMinimized: true, minimizedReason: "OFF_TOPIC", bodyHtml: "<p>text</p>" });
      expect(visible).toMatchObject({ isMinimized: false, minimizedReason: null });
    });

    it("gives each commit at most one checks row, timed at the failure or start and not the commit date", async () => {
      const olderOid = "a".repeat(40);
      const headOid = "b".repeat(40);
      const result = await readTimeline(
        [
          timelineCommit("C_old", olderOid, {
            state: "FAILURE",
            contexts: {
              totalCount: 3,
              nodes: [
                failedCheckRun("CR_a", "unit", "2026-07-11T11:20:00.000Z"),
                failedCheckRun("CR_b", "lint", "2026-07-11T11:45:00.000Z"),
                runningCheckRun("CR_c", "e2e", "2026-07-11T11:46:00.000Z"),
              ],
            },
          }),
          timelineCommit("C_head", headOid, {
            state: "PENDING",
            contexts: {
              totalCount: 1,
              nodes: [runningCheckRun("CR_d", "build", "2026-07-11T12:30:00.000Z")],
            },
          }),
        ],
        {
          headRollup: {
            state: "PENDING",
            contexts: {
              totalCount: 1,
              nodes: [runningCheckRun("CR_d", "build", "2026-07-11T12:30:00.000Z")],
            },
          },
        },
      );

      const rows = result.items.filter((item) => item.kind === "checks");
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            providerNodeId: `checks:${olderOid}`,
            outcome: "failed",
            count: 2,
            name: null,
            occurredAt: "2026-07-11T11:45:00.000Z",
          }),
          expect.objectContaining({
            providerNodeId: `checks:${headOid}`,
            outcome: "started",
            count: 1,
            name: "build",
            occurredAt: "2026-07-11T12:30:00.000Z",
          }),
        ]),
      );
      expect(rows.map((row) => row.occurredAt)).not.toContain("2026-07-11T10:30:00.000Z");
    });

    it("refreshes the head commit's checks row on a newer page without any new events", async () => {
      const headOid = "b".repeat(40);
      const result = await readTimeline([], {
        lane: "newer",
        headRollup: {
          state: "FAILURE",
          contexts: {
            totalCount: 1,
            nodes: [failedCheckRun("CR_late", "deploy", "2026-07-11T12:55:00.000Z")],
          },
        },
      });

      expect(result.items).toMatchObject([
        { kind: "checks", providerNodeId: `checks:${headOid}`, outcome: "failed", occurredAt: "2026-07-11T12:55:00.000Z" },
      ]);
    });

    it("gives a fully passing commit no checks row", async () => {
      const passing = {
        state: "SUCCESS",
        contexts: {
          totalCount: 1,
          nodes: [{ ...failedCheckRun("CR_ok", "unit", "2026-07-11T11:00:00.000Z"), conclusion: "SUCCESS" }],
        },
      };
      const result = await readTimeline([timelineCommit("C_head", "b".repeat(40), passing)], { headRollup: passing });

      expect(result.items.some((item) => item.kind === "checks")).toBe(false);
    });
  });

  it("marks every truncated Timeline prose shape as byte-bounded", async () => {
    const longBody = "x".repeat(PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH + 1);
    const reviewComment = {
      id: "RC_timeline",
      author: actor("U_reviewer", "reviewer"),
      body: longBody,
      createdAt: "2026-07-11T11:20:00.000Z",
      updatedAt: "2026-07-11T11:20:00.000Z",
      url: "https://github.com/Mzeey-Empire/mcode/pull/42#discussion_r1",
    };
    const nodes = [
      {
        __typename: "PullRequestReview",
        id: "R_timeline",
        state: "COMMENTED",
        body: longBody,
        submittedAt: "2026-07-11T11:00:00.000Z",
        createdAt: "2026-07-11T11:00:00.000Z",
        url: "https://github.com/Mzeey-Empire/mcode/pull/42#pullrequestreview-1",
        author: actor("U_reviewer", "reviewer"),
        commit: null,
      },
      {
        __typename: "IssueComment",
        id: "IC_timeline",
        author: actor(),
        body: longBody,
        createdAt: "2026-07-11T11:10:00.000Z",
        updatedAt: "2026-07-11T11:10:00.000Z",
        url: "https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-1",
      },
      {
        __typename: "PullRequestReviewThread",
        id: "RT_timeline",
        path: "apps/web/src/App.tsx",
        line: 20,
        startLine: 18,
        diffSide: "RIGHT",
        startDiffSide: "RIGHT",
        originalLine: 19,
        originalStartLine: 17,
        subjectType: "LINE",
        isResolved: false,
        isOutdated: false,
        comments: { totalCount: 1, nodes: [reviewComment] },
      },
    ];
    const run = vi.fn(async (_args: readonly string[]) => ({
      stdout: JSON.stringify({
        data: {
          repositoryNode: repositoryNode({
            id: "PR_node",
            number: 42,
            url: "https://github.com/Mzeey-Empire/mcode/pull/42",
            createdAt: "2026-07-11T10:00:00.000Z",
            updatedAt: "2026-07-11T12:00:00.000Z",
            author: actor(),
            headRefOid: "a".repeat(40),
            timelineItems: {
              nodes,
              pageInfo: {
                startCursor: "timeline-start",
                endCursor: "timeline-end",
                hasPreviousPage: true,
                hasNextPage: false,
              },
            },
            commits: {
              nodes: [{
                commit: {
                  oid: "a".repeat(40),
                  committedDate: "2026-07-11T12:00:00.000Z",
                  statusCheckRollup: null,
                },
              }],
            },
          }),
        },
      }),
      stderr: "",
    }));
    const result = await new GithubPullRequestClient({ run }).listTimeline({
      viewer: viewer(),
      identity: identity(),
      lane: "initial",
      limit: 10,
      signal: new AbortController().signal,
    });

    expect(result.boundedData).toEqual({ reason: "byte_limit" });
    const review = result.items.find((item) => item.kind === "review");
    const issueComment = result.items.find((item) => item.kind === "issue_comment");
    const reviewThread = result.items.find((item) => item.kind === "review_thread");
    expect(review?.kind === "review" && review.body).toHaveLength(
      PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH,
    );
    expect(issueComment?.kind === "issue_comment" && issueComment.body).toHaveLength(
      PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH,
    );
    expect(
      reviewThread?.kind === "review_thread" && reviewThread.comments[0]?.body,
    ).toHaveLength(PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH);
  });

  it("sends Code-tab files directly and projects raw metadata without returning patch text", async () => {
    const calls: readonly string[][] = [];
    const run = vi.fn(async (args: readonly string[]) => {
      (calls as string[][]).push([...args]);
      if (args.includes("graphql")) {
        return {
          stdout: JSON.stringify({ data: { repositoryNode: repositoryNode({
            number: 42,
            baseRefOid: "b".repeat(40),
            headRefOid: "a".repeat(40),
          }) } }),
          stderr: "",
        };
      }
      return {
        stdout: JSON.stringify([{
          sha: "c".repeat(40),
          filename: "src/renamed.ts",
          status: "renamed",
          additions: 4,
          deletions: 2,
          changes: 6,
          previous_filename: "src/original.ts",
          patch: "@@ -1 +1 @@\n-old\n+new",
        }]),
        stderr: "",
      };
    });

    const fallback = { run: vi.fn<GithubPullRequestCommandRunner["run"]>().mockResolvedValue({ stdout: "test-token", stderr: "" }) };
    const fetcher = vi.fn(async (url: string) => {
      const response = await run(url.endsWith("/graphql") ? ["graphql"] : ["files"]);
      return new Response(response.stdout);
    });
    const result = await new GithubPullRequestClient(new GithubDirectRunner(fallback, fetcher)).listFiles({
      viewer: viewer(),
      identity: identity(),
      page: 1,
      baseOid: "b".repeat(40),
      headOid: "a".repeat(40),
      signal: new AbortController().signal,
    });

    expect(result).toMatchObject({
      page: 1,
      baseOid: "b".repeat(40),
      headOid: "a".repeat(40),
      hasNextPage: false,
      providerLimitReached: false,
      items: [{ globalPosition: 0, path: "src/renamed.ts", changeType: "renamed" }],
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0][0]).toBe("https://api.github.com/repos/Mzeey-Empire/mcode/pulls/42/files?per_page=100&page=1");
    expect(fallback.run.mock.calls.map(([args]) => args)).toEqual([["auth", "token", "--hostname", "github.com"]]);
    expect(calls[0]).not.toContain("graphql");
    expect(calls[1]).toContain("graphql");
    const restArgs = calls.find((args) => !args.includes("graphql"))!;
    expect(restArgs).not.toContain("--jq");
    expect(result.items[0]).toMatchObject({ hasPatch: true });
    expect(result.items[0]).not.toHaveProperty("patch");
  });

  it("hands back the snapshot it read after REST when the comparison changed during loading, so the service sees the push", async () => {
    let snapshotReadCount = 0;
    let filesLoaded = false;
    const run = vi.fn(async (args: readonly string[]) => {
      if (args.includes("graphql")) {
        snapshotReadCount += 1;
        return {
          stdout: JSON.stringify({ data: { repositoryNode: repositoryNode({
            number: 42,
            baseRefOid: (filesLoaded ? "d" : "b").repeat(40),
            headRefOid: (filesLoaded ? "e" : "a").repeat(40),
          }) } }),
          stderr: "",
        };
      }
      filesLoaded = true;
      return {
        stdout: JSON.stringify([{
          sha: "c".repeat(40),
          filename: "src/file.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          changes: 2,
          has_patch: true,
        }]),
        stderr: "",
      };
    });

    const page = await new GithubPullRequestClient({ run }).listFiles({
      viewer: viewer(),
      identity: identity(),
      page: 1,
      baseOid: "b".repeat(40),
      headOid: "a".repeat(40),
      signal: new AbortController().signal,
    });

    expect(page).toMatchObject({ baseOid: "d".repeat(40), headOid: "e".repeat(40) });
    expect(snapshotReadCount).toBe(1);
  });

  it("validates a global-position patch and uses immutable attributes for generated state", async () => {
    const rawFile = {
      sha: "c".repeat(40),
      filename: "src/generated.ts",
      status: "modified",
      additions: 1,
      deletions: 1,
      changes: 2,
      has_patch: true,
    };
    const file = normalizeGithubPullRequestFile(rawFile, 7)!;
    const locator = decodePullRequestFileLocator(createPullRequestFileLocator(file))!;
    const run = vi.fn(async (args: readonly string[]) => {
      const joined = args.join(" ");
      if (args.includes("graphql") && joined.includes("PullRequestCodeEvidence")) {
        return {
          stdout: JSON.stringify({ data: { repositoryNode: repositoryNode({
            number: 42,
            baseRefOid: "b".repeat(40),
            headRefOid: "a".repeat(40),
          }, {
            attribute0: {
              byteSize: 35,
              isBinary: false,
              text: "src/*.ts linguist-generated=true",
            },
          }) } }),
          stderr: "",
        };
      }
      if (args.includes("graphql")) {
        return {
          stdout: JSON.stringify({ data: { repositoryNode: repositoryNode({
            number: 42,
            baseRefOid: "b".repeat(40),
            headRefOid: "a".repeat(40),
          }) } }),
          stderr: "",
        };
      }
      return {
        stdout: JSON.stringify([{ ...rawFile, patch: "@@ -1 +1 @@\n-old\n+new" }]),
        stderr: "",
      };
    });

    const result = await new GithubPullRequestClient({ run }).getPatch({
      viewer: viewer(),
      identity: identity(),
      baseOid: "b".repeat(40),
      headOid: "a".repeat(40),
      position: locator.position,
      fingerprint: locator.fingerprint,
      signal: new AbortController().signal,
    });

    expect(result).toMatchObject({
      kind: "patch",
      status: "generated",
      patch: "@@ -1 +1 @@\n-old\n+new",
      parsedLineCount: 3,
      file: { path: "src/generated.ts", globalPosition: 7 },
    });
  });

  it("reconstructs bounded text from blob evidence when GitHub omits a patch", async () => {
    const rawFile = {
      sha: "c".repeat(40),
      filename: "src/file.ts",
      status: "modified",
      additions: 1,
      deletions: 1,
      changes: 2,
      has_patch: false,
    };
    const file = normalizeGithubPullRequestFile(rawFile, 3)!;
    const locator = decodePullRequestFileLocator(createPullRequestFileLocator(file))!;
    const snapshot = {
      number: 42,
      baseRefOid: "b".repeat(40),
      headRefOid: "a".repeat(40),
    };
    const run = vi.fn(async (args: readonly string[]) => {
      const joined = args.join(" ");
      if (args.includes("graphql") && joined.includes("PullRequestCodeEvidence")) {
        return {
          stdout: JSON.stringify({ data: { repositoryNode: repositoryNode(snapshot, {
            oldBlob: { byteSize: 3, isBinary: false, text: "old" },
            newBlob: { byteSize: 3, isBinary: false, text: "new" },
            attribute0: null,
          }) } }),
          stderr: "",
        };
      }
      if (args.includes("graphql")) {
        return {
          stdout: JSON.stringify({ data: { repositoryNode: repositoryNode(snapshot) } }),
          stderr: "",
        };
      }
      return {
        stdout: JSON.stringify([{ ...rawFile, patch: null }]),
        stderr: "",
      };
    });

    const result = await new GithubPullRequestClient({ run }).getPatch({
      viewer: viewer(),
      identity: identity(),
      baseOid: snapshot.baseRefOid,
      headOid: snapshot.headRefOid,
      position: locator.position,
      fingerprint: locator.fingerprint,
      signal: new AbortController().signal,
    });

    expect(result).toMatchObject({
      kind: "patch",
      status: "available",
      patch: "@@ -1,1 +1,1 @@\n-old\n+new",
      parsedLineCount: 3,
    });
  });

  it("maps cancellation and rate-limit diagnostics to typed safe errors", async () => {
    const controller = new AbortController();
    const cancellingRunner: GithubPullRequestCommandRunner = {
      run: (_args, options) => new Promise((_, reject) => {
        options.signal.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted with sensitive args"), {
            name: "AbortError",
            code: "ABORT_ERR",
          }));
        }, { once: true });
      }),
    };
    const cancellingClient = new GithubPullRequestClient(cancellingRunner);
    const pending = cancellingClient.listPage(request({ signal: controller.signal }));
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      code: "cancelled",
      message: "The pull request request was cancelled.",
    });

    const limitedClient = new GithubPullRequestClient({
      run: async () => {
        throw new Error("API rate limit exceeded for token secret-value");
      },
    });
    await expect(limitedClient.listPage(request())).rejects.toEqual(
      expect.objectContaining<Partial<GithubPullRequestClientError>>({
        code: "rate_limited",
        message: "GitHub rate limited the pull request request.",
      }),
    );

    const invalidFieldClient = new GithubPullRequestClient({
      run: async () => {
        throw new Error("Field id is invalid; command included authoredCursor");
      },
    });
    await expect(invalidFieldClient.listPage(request())).rejects.toEqual(
      expect.objectContaining<Partial<GithubPullRequestClientError>>({
        code: "remote_unavailable",
      }),
    );
  });
});
