import "reflect-metadata";
import { describe, expect, it, vi } from "vitest";
import type { PullRequestIdentity } from "@mcode/contracts/pull-requests";
import { GithubPullRequestClient } from "../github-pull-request-client.js";
import {
  createPullRequestFileLocator,
  decodePullRequestFileLocator,
  normalizeGithubPullRequestFile,
} from "../github-pull-request-file-normalizers.js";
import type { PullRequestViewerContext } from "../pull-request-remote.js";

const parentOid = "b".repeat(40);
const commitOid = "c".repeat(40);
const headOid = "a".repeat(40);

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

function identity(): PullRequestIdentity {
  return {
    provider: "github",
    repositoryNodeId: "R_repo",
    owner: "Mzeey-Empire",
    repository: "mcode",
    number: 42,
  };
}

function repositoryNode(pullRequest: unknown) {
  return { id: "R_repo", name: "mcode", owner: { login: "Mzeey-Empire" }, pullRequest };
}

function commitNode(index: number) {
  const oid = index.toString(16).padStart(40, "0");
  return {
    commit: {
      oid,
      abbreviatedOid: oid.slice(0, 7),
      messageHeadline: `Commit ${index}`,
      committedDate: "2026-07-10T12:00:00Z",
      additions: index,
      deletions: 0,
      changedFilesIfAvailable: 1,
      parents: { nodes: [{ oid: (index - 1).toString(16).padStart(40, "0") }] },
    },
  };
}

const signal = new AbortController().signal;

describe("GithubPullRequestClient commit and Viewed reads", () => {
  it("lists a page of commits newest first and hands back the cursor for the older page", async () => {
    const run = vi.fn(async () => ({
      stdout: JSON.stringify({ data: { repositoryNode: repositoryNode({
        number: 42,
        headRefOid: headOid,
        commits: {
          pageInfo: { hasPreviousPage: true, startCursor: "cursor-older" },
          nodes: [commitNode(3), commitNode(4), commitNode(5)],
        },
      }) } }),
      stderr: "",
    }));

    const page = await new GithubPullRequestClient({ run }).listCommits({
      viewer: viewer(), identity: identity(), limit: 3, signal,
    });

    expect(page.items.map((item) => item.subject)).toEqual(["Commit 5", "Commit 4", "Commit 3"]);
    expect(page.items[0]).toMatchObject({ parentOid: (4).toString(16).padStart(40, "0"), changedFiles: 1 });
    expect(page.nextCursor).toBe("cursor-older");
    expect(page.headOid).toBe(headOid);
  });

  it("ends paging on the oldest page and leaves out a commit with no parent", async () => {
    const parentless = { commit: { ...commitNode(1).commit, parents: { nodes: [] } } };
    const run = vi.fn(async () => ({
      stdout: JSON.stringify({ data: { repositoryNode: repositoryNode({
        number: 42,
        headRefOid: headOid,
        commits: {
          pageInfo: { hasPreviousPage: false, startCursor: "MQ" },
          nodes: [parentless, commitNode(2)],
        },
      }) } }),
      stderr: "",
    }));

    const page = await new GithubPullRequestClient({ run }).listCommits({
      viewer: viewer(), identity: identity(), limit: 30, signal,
    });

    expect(page.items.map((item) => item.subject)).toEqual(["Commit 2"]);
    expect(page.nextCursor).toBeNull();
  });

  it("reports only files in the exact Viewed state, not ones changed since they were viewed", async () => {
    const run = vi.fn(async () => ({
      stdout: JSON.stringify({ data: { repositoryNode: repositoryNode({
        number: 42,
        headRefOid: headOid,
        files: {
          pageInfo: { hasNextPage: true, endCursor: "next" },
          nodes: [
            { path: "src/viewed.ts", viewerViewedState: "VIEWED" },
            { path: "src/changed-since.ts", viewerViewedState: "DISMISSED" },
            { path: "src/new.ts", viewerViewedState: "UNVIEWED" },
          ],
        },
      }) } }),
      stderr: "",
    }));

    const page = await new GithubPullRequestClient({ run }).listViewedFiles({
      viewer: viewer(), identity: identity(), signal,
    });

    expect(page).toEqual({ paths: ["src/viewed.ts"], nextCursor: "next", headOid });
  });
});

describe("GithubPullRequestClient Viewed writes", () => {
  const base = {
    pullRequestProviderNodeId: "PR_42",
    path: "src/a.ts",
    clientMutationId: "11111111-1111-4111-8111-111111111111",
    signal,
  };
  const respondWith = (data: unknown) => vi.fn(async (args: readonly string[], options: { stdin?: string }) => {
    expect(args).toEqual(["api", "graphql", "--input", "-"]);
    return { stdout: JSON.stringify({ data }), stderr: "", received: options.stdin };
  });
  const sent = (run: ReturnType<typeof respondWith>) =>
    JSON.parse(run.mock.calls[0][1].stdin ?? "{}") as { query: string; variables: { input: Record<string, unknown> } };

  it("marks and unmarks through the matching mutation with the file path", async () => {
    const mark = respondWith({ markFileAsViewed: { pullRequest: { id: "PR_42" } } });
    await new GithubPullRequestClient({ run: mark }).setFileViewed({ ...base, viewed: true });
    expect(sent(mark).query).toContain("markFileAsViewed");
    expect(sent(mark).variables.input).toMatchObject({ pullRequestId: "PR_42", path: "src/a.ts" });

    const unmark = respondWith({ unmarkFileAsViewed: { pullRequest: { id: "PR_42" } } });
    await new GithubPullRequestClient({ run: unmark }).setFileViewed({ ...base, viewed: false });
    expect(sent(unmark).query).toContain("unmarkFileAsViewed");
  });

  it("treats a receipt for another pull request as an unknown outcome, never a saved one", async () => {
    const run = respondWith({ markFileAsViewed: { pullRequest: { id: "PR_other" } } });
    await expect(new GithubPullRequestClient({ run }).setFileViewed({ ...base, viewed: true }))
      .rejects.toMatchObject({ outcome: "unknown" });
  });
});

describe("GithubPullRequestClient single-commit comparison", () => {
  const rawFile = {
    sha: "d".repeat(40),
    filename: "src/only-in-commit.ts",
    status: "modified",
    additions: 1,
    deletions: 1,
    changes: 2,
    has_patch: true,
  };

  it("reads the commit's own file list and never asks GitHub for the pull request's base and head", async () => {
    const run = vi.fn(async (_args: readonly string[]) => ({
      stdout: JSON.stringify({ files: [rawFile] }),
      stderr: "",
    }));

    const page = await new GithubPullRequestClient({ run }).listFiles({
      viewer: viewer(),
      identity: identity(),
      page: 1,
      baseOid: parentOid,
      headOid: commitOid,
      commit: { baseOid: parentOid, headOid: commitOid },
      signal,
    });

    expect(run).toHaveBeenCalledTimes(1);
    const args = run.mock.calls[0][0];
    expect(args).toContain(`repos/Mzeey-Empire/mcode/commits/${commitOid}`);
    expect(args).not.toContain("--jq");
    expect(page).toMatchObject({
      baseOid: parentOid,
      headOid: commitOid,
      items: [{ path: "src/only-in-commit.ts", globalPosition: 0 }],
    });
  });

  it("returns a commit's patch even though the pull request's own head is different", async () => {
    const file = normalizeGithubPullRequestFile(rawFile, 0)!;
    const locator = decodePullRequestFileLocator(createPullRequestFileLocator(file))!;
    const run = vi.fn(async (args: readonly string[]) => {
      if (args.includes("graphql")) {
        return {
          stdout: JSON.stringify({ data: { repositoryNode: repositoryNode({
            number: 42, baseRefOid: parentOid, headRefOid: headOid,
          }) } }),
          stderr: "",
        };
      }
      return { stdout: JSON.stringify({ files: [{ ...rawFile, patch: "@@ -1 +1 @@\n-old\n+new" }] }), stderr: "" };
    });

    const result = await new GithubPullRequestClient({ run }).getPatch({
      viewer: viewer(),
      identity: identity(),
      baseOid: parentOid,
      headOid: commitOid,
      position: locator.position,
      fingerprint: locator.fingerprint,
      commitScoped: true,
      signal,
    });

    expect(result).toMatchObject({ kind: "patch", headOid: commitOid, patch: "@@ -1 +1 @@\n-old\n+new" });
    const rest = run.mock.calls.map(([args]) => args).find((args) => !args.includes("graphql"))!;
    expect(rest).toContain(`repos/Mzeey-Empire/mcode/commits/${commitOid}`);
  });
});
