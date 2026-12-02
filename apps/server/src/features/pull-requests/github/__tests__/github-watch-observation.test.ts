import "reflect-metadata";
import { describe, expect, it, vi } from "vitest";
import { GithubPullRequestClient, type GithubPullRequestCommandRunner } from "../github-pull-request-client.js";
import { readGithubWatchObservation } from "../github-watch-observation.js";
import { advanceWatch, initialWatchBaseline, watchBaselineSchema } from "../../status/pull-request-watch-state.js";

describe("incremental remarks", () => {
  const input = { repository: "o/r", number: 42, viewer: "me" };
  const pull = { state: "open", draft: false, merged_at: null, head: { sha: "head" }, mergeable_state: "clean" };
  const checks = async () => ({ repository: { pullRequest: { headRefOid: "head", commits: { nodes: [] } } } });
  const comment = (id: number, author = "them") => ({ id, user: { login: author }, html_url: `https://github.com/o/r/pull/42#${id}`, updated_at: "2026-12-02T10:00:00Z" });

  it.each([0, 250])("uses five calls for a quiet poll after %i old comments", async (count) => {
    let calls = 0;
    const api = async (path: string) => {
      calls++;
      if (!path.includes("?")) return pull;
      if (!path.includes("/issues/") || path.includes("since=")) return [];
      const page = Number(new URL(`https://api.github.com/${path}`).searchParams.get("page"));
      return Array.from({ length: count }, (_, i) => comment(i + 1)).slice((page - 1) * 100, page * 100);
    };
    const first = await readGithubWatchObservation(input, api, checks);
    calls = 0;
    const next = await readGithubWatchObservation({ ...input, marks: first.remarkMarks }, api, async () => { calls++; return checks(); });
    expect(calls).toBe(5);
    expect(next.remarks).toEqual([]);
  });

  it.each([false, true])("ignores edits and own comments and wakes for another author, legacy=%s", async (legacy) => {
    const first = await readGithubWatchObservation(input, async (path) => !path.includes("?") ? pull : path.includes("/issues/") ? [comment(1)] : [], checks);
    const baseline = initialWatchBaseline("g", first, 0);
    const previous = legacy ? watchBaselineSchema.parse({ ...baseline, observation: { ...first, remarkMarks: undefined } }) : baseline;
    const next = await readGithubWatchObservation({ ...input, marks: previous.observation.remarkMarks },
      async (path) => !path.includes("?") ? pull : path.includes("/issues/") ? [comment(1), comment(2, "me"), comment(3)] : [], checks);
    const result = advanceWatch({ instance: "w", number: 42, repository: "o/r", until: "merged" }, previous, next, 1);
    expect(result.notices.map(({ changeKind, author, url }) => ({ changeKind, author, url }))).toEqual([
      { changeKind: "comment", author: "them", url: "https://github.com/o/r/pull/42#3" },
    ]);
    expect(JSON.stringify(result.baseline)).not.toContain('"remarks"');
  });
});

function fakeClient(options: { failedPage?: boolean; unknown?: boolean; onCommand?: (args: readonly string[]) => void } = {}) {
  const runner: GithubPullRequestCommandRunner = { run: async (args) => {
    options.onCommand?.(args);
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
  it("reuses the viewer for ten minutes then refreshes it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let userReads = 0;
      const client = fakeClient({ onCommand: (args) => { if (args.includes("user")) userReads++; } });
      const signal = new AbortController().signal;
      const first = await client.getWatchObservation("o/r", 42, signal);
      await client.getWatchObservation("o/r", 42, signal, first.remarkMarks);
      expect(userReads).toBe(1);
      vi.setSystemTime(Date.now() + 10 * 60_000);
      expect((await client.getWatchObservation("o/r", 42, signal, first.remarkMarks)).viewer).toBe("me");
      expect(userReads).toBe(2);
    } finally { vi.useRealTimers(); }
  });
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
