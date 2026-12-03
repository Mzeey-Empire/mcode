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
const headOid = "a".repeat(40);
const baselineOid = "9".repeat(40);
const signal = new AbortController().signal;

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
  return { provider: "github", repositoryNodeId: "R_repo", owner: "Mzeey-Empire", repository: "mcode", number: 42 };
}

function repositoryNode(pullRequest: unknown) {
  return { id: "R_repo", name: "mcode", owner: { login: "Mzeey-Empire" }, pullRequest };
}

describe("GithubPullRequestClient net range comparison", () => {
  const rawFile = {
    sha: "d".repeat(40),
    filename: "src/net-edit.ts",
    status: "modified",
    additions: 1,
    deletions: 1,
    changes: 2,
    has_patch: true,
  };

  it("lists the net files of GitHub's comparison, one commit deep, and slices the page itself", async () => {
    const run = vi.fn(async (_args: readonly string[]) => ({
      stdout: JSON.stringify({ files: [...Array(100).fill({ ...rawFile, filename: "skip.ts" }), rawFile] }),
      stderr: "",
    }));

    const page = await new GithubPullRequestClient({ run }).listFiles({
      viewer: viewer(),
      identity: identity(),
      page: 2,
      baseOid: baselineOid,
      headOid,
      range: { baseOid: baselineOid, headOid },
      signal,
    });

    expect(run).toHaveBeenCalledTimes(1);
    const args = run.mock.calls[0][0];
    expect(args).toContain(`repos/Mzeey-Empire/mcode/compare/${baselineOid}...${headOid}`);
    // GitHub pages commits; the client slices the raw file array itself.
    expect(args).toContain("per_page=1");
    expect(args).not.toContain("--jq");
    expect(page).toMatchObject({
      baseOid: baselineOid,
      headOid,
      items: [{ path: "src/net-edit.ts", globalPosition: 100 }],
    });
  });

  it("reads a range patch from the same comparison without asking for the pull request's own snapshot", async () => {
    const file = normalizeGithubPullRequestFile(rawFile, 0)!;
    const locator = decodePullRequestFileLocator(createPullRequestFileLocator(file))!;
    const run = vi.fn(async (args: readonly string[]) => {
      if (args.includes("graphql")) {
        return {
          stdout: JSON.stringify({
            data: { repositoryNode: repositoryNode({ number: 42, baseRefOid: parentOid, headRefOid: headOid }) },
          }),
          stderr: "",
        };
      }
      return { stdout: JSON.stringify({ files: [{ ...rawFile, patch: "@@ -1 +1 @@\n-old\n+new" }] }), stderr: "" };
    });

    const result = await new GithubPullRequestClient({ run }).getPatch({
      viewer: viewer(),
      identity: identity(),
      baseOid: baselineOid,
      headOid,
      position: locator.position,
      fingerprint: locator.fingerprint,
      rangeScoped: true,
      signal,
    });

    expect(result).toMatchObject({ kind: "patch", baseOid: baselineOid, headOid, patch: "@@ -1 +1 @@\n-old\n+new" });
    const rest = run.mock.calls.map(([args]) => args).find((args) => !args.includes("graphql"))!;
    expect(rest).toContain(`repos/Mzeey-Empire/mcode/compare/${baselineOid}...${headOid}`);
    expect(rest).not.toContain("--jq");
  });
});

describe("GithubPullRequestClient Since your last review", () => {
  function review(overrides: Record<string, unknown> = {}) {
    return {
      number: 42,
      headRefOid: headOid,
      viewerDidAuthor: false,
      viewerLatestReview: { state: "COMMENTED", submittedAt: "2026-07-10T12:00:00Z", commit: { oid: baselineOid } },
      ...overrides,
    };
  }

  function comparison(status: string, totalCommits: number, files = 2) {
    return JSON.stringify({ status, total_commits: totalCommits, files: Array(files).fill({}) });
  }

  /** A runner that answers the review query, then the comparison with `rest` (a payload, or an Error to throw). */
  function runner(pullRequest: unknown, rest: string | Error) {
    return vi.fn(async (args: readonly string[]) => {
      if (args.includes("graphql")) {
        return { stdout: JSON.stringify({ data: { repositoryNode: repositoryNode(pullRequest) } }), stderr: "" };
      }
      if (rest instanceof Error) throw rest;
      return { stdout: rest, stderr: "" };
    });
  }

  const read = (run: ReturnType<typeof runner>) =>
    new GithubPullRequestClient({ run }).readSinceReview({ viewer: viewer(), identity: identity(), signal });

  it("returns the reviewed commit with the commit count GitHub reports, not the length of a capped list", async () => {
    const run = runner(review(), comparison("ahead", 312, 300));

    await expect(read(run)).resolves.toEqual({
      headOid,
      baseline: { oid: baselineOid, commitCount: 312, changedFiles: 300 },
    });
    const rest = run.mock.calls.map(([args]) => args).find((args) => !args.includes("graphql"))!;
    expect(rest).toContain(`repos/Mzeey-Empire/mcode/compare/${baselineOid}...${headOid}`);
    expect(rest).toContain("per_page=1");
  });

  it.each([
    [299, 299],
    [300, 300],
    [301, 300],
  ])("reports %i comparison files as %i, so the client can tell GitHub's cap was reached", async (listed, reported) => {
    const run = runner(review(), comparison("ahead", 5, listed));

    await expect(read(run)).resolves.toMatchObject({ baseline: { changedFiles: reported } });
  });

  it.each([undefined, null])("defaults missing comparison files (%s) to an empty list", async (files) => {
    const run = runner(review(), JSON.stringify({ status: "ahead", total_commits: 2, files }));
    await expect(read(run)).resolves.toMatchObject({ baseline: { changedFiles: 0, commitCount: 2 } });
  });

  it.each([
    ["an author", review({ viewerDidAuthor: true })],
    ["a viewer with no review", review({ viewerLatestReview: null })],
    [
      "a viewer whose latest review is still a draft",
      review({ viewerLatestReview: { state: "PENDING", submittedAt: null, commit: { oid: baselineOid } } }),
    ],
    [
      "a review whose commit GitHub no longer has",
      review({ viewerLatestReview: { state: "APPROVED", submittedAt: "2026-07-10T12:00:00Z", commit: null } }),
    ],
    [
      "a review of the current head",
      review({ viewerLatestReview: { state: "APPROVED", submittedAt: "2026-07-10T12:00:00Z", commit: { oid: headOid } } }),
    ],
  ])("offers no baseline to %s, and never calls the comparison", async (_name, pullRequest) => {
    const run = runner(pullRequest, comparison("ahead", 3));

    await expect(read(run)).resolves.toEqual({ headOid, baseline: null });
    expect(run.mock.calls.some(([args]) => !args.includes("graphql"))).toBe(false);
  });

  it.each(["diverged", "behind", "identical"])("offers no baseline when GitHub says the head is %s", async (status) => {
    await expect(read(runner(review(), comparison(status, 3)))).resolves.toEqual({ headOid, baseline: null });
  });

  it.each(["HTTP 404", "HTTP 422"])(
    "treats a force-push that removed the reviewed commit (%s) as no baseline",
    async (code) => {
      const gone = Object.assign(new Error("Command failed"), { stderr: `gh: Not Found (${code})` });

      await expect(read(runner(review(), gone))).resolves.toEqual({ headOid, baseline: null });
    },
  );

  it("still reports an outage as a failure rather than hiding the option silently", async () => {
    const down = Object.assign(new Error("Command failed"), { stderr: "gh: Bad gateway (HTTP 502)" });

    await expect(read(runner(review(), down))).rejects.toMatchObject({ code: "remote_unavailable" });
  });
});
