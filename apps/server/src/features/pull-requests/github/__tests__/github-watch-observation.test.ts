import "reflect-metadata";
import { describe, expect, it } from "vitest";
import { GithubPullRequestClient, type GithubPullRequestCommandRunner } from "../github-pull-request-client.js";

function fakeClient(options: { failedPage?: boolean; unknown?: boolean } = {}) {
  const runner: GithubPullRequestCommandRunner = { run: async (args) => {
    let body: unknown;
    if (args.includes("user")) body = { node_id: "viewer", login: "me", avatar_url: null, html_url: null };
    else if (args.includes("graphql")) {
      const second = args.includes("cursor=next");
      body = { data: { repository: { pullRequest: { headRefOid: "head", commits: { nodes: [{ commit: {
        statusCheckRollup: { contexts: {
          nodes: second ? [{ __typename: "StatusContext", context: "last", state: options.unknown ? "UNKNOWN" : "FAILURE" }]
            : Array.from({ length: 100 }, (_, i) => ({ __typename: "CheckRun", name: `check ${i}`, status: "COMPLETED", conclusion: "SUCCESS" })),
          pageInfo: { hasNextPage: !second, endCursor: second ? null : "next" },
        } },
      } }] } } } } };
    } else {
      const path = args[1] ?? "";
      if (path === "repos/o/r/pulls/42") body = { state: "open", draft: false, merged_at: null, head: { sha: "head" }, mergeable_state: "dirty" };
      else if (path.includes("/issues/42/comments")) {
        body = commentPage(path, options.failedPage);
      } else body = [];
    }
    return { stdout: JSON.stringify(body), stderr: "" };
  } };
  return new GithubPullRequestClient(runner);
}

function commentPage(path: string, fail: boolean | undefined) {
  if (path.endsWith("page=2") && fail) throw new Error("page failed");
  return path.endsWith("page=2") ? [{ id: 101, user: { login: "reviewer" }, html_url: "https://github.com/o/r/pull/42#last" }]
    : Array.from({ length: 100 }, (_, i) => ({ id: i, user: { login: "me" }, html_url: `https://github.com/o/r/pull/42#${i}` }));
}

describe("GitHub watch observations", () => {
  it("reads the full check rollup and remark pages through the existing client fake", async () => {
    const result = await fakeClient().getWatchObservation("o/r", 42, new AbortController().signal);
    expect(result.checks).toBe("failed");
    expect(result.failedNames).toEqual(["last"]);
    expect(result.conflicted).toBe(true);
    expect(result.remarks).toHaveLength(101);
    expect(result.remarks[100]).toEqual({ id: "issue-comments:101", kind: "comment", author: "reviewer", url: "https://github.com/o/r/pull/42#last" });
  });
  it("fails the whole PR when a later remark page fails", async () => {
    await expect(fakeClient({ failedPage: true }).getWatchObservation("o/r", 42, new AbortController().signal)).rejects.toThrow();
  });
  it("keeps unknown checks unknown instead of declaring success", async () => {
    const result = await fakeClient({ unknown: true }).getWatchObservation("o/r", 42, new AbortController().signal);
    expect(result.checks).toBe("unknown");
    expect(result.failedNames).toEqual([]);
  });
});
