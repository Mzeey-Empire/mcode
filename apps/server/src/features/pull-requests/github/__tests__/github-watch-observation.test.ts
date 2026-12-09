import "reflect-metadata";
import { describe, expect, it, vi } from "vitest";
import { GithubPullRequestClient, type GithubPullRequestCommandRunner } from "../github-pull-request-client.js";
import { readGithubWatchObservation } from "../github-watch-observation.js";
import { advanceWatch, initialWatchBaseline, watchBaselineSchema } from "../../status/pull-request-watch-state.js";

it("observes only the latest run of each workflow across pages", async () => {
  const run = (databaseId: number, conclusion: string, workflow = 1, name = "PR Title") => ({
    __typename: "CheckRun", name, status: "COMPLETED", conclusion, databaseId,
    checkSuite: { databaseId, app: { databaseId: 10 }, workflowRun: { workflow: { databaseId: workflow } } },
  });
  const observe = async (latest: string) => readGithubWatchObservation(
    { repository: "o/r", number: 42, viewer: "me" },
    async (path) => path.includes("?") ? [] : { state: "open", draft: false, merged_at: null, head: { sha: "head" }, mergeable_state: "clean" },
    async (_query, variables) => ({ repository: { pullRequest: { headRefOid: "head", commits: { nodes: [{ commit: {
      statusCheckRollup: { contexts: {
        nodes: variables.cursor ? [run(3, latest), run(4, "SUCCESS", 2, "Test"), run(5, "SUCCESS", 2)] : [run(1, "CANCELLED"), run(2, "SUCCESS")],
        pageInfo: { hasNextPage: !variables.cursor, endCursor: variables.cursor ? null : "next" },
      } },
    } }] } } } }),
  );
  const passed = await observe("SUCCESS");
  expect(passed.checks).toBe("passed");
  expect(passed.failedNames).toEqual([]);
  expect(JSON.parse(passed.checkFingerprint)).toEqual([
    { name: "PR Title", state: "SUCCESS" }, { name: "PR Title", state: "SUCCESS" }, { name: "Test", state: "SUCCESS" },
  ]);
  const failed = await observe("FAILURE");
  expect(failed.checks).toBe("failed");
  expect(failed.failedNames).toEqual(["PR Title"]);
});

describe("incremental remarks", () => {
  const input = { repository: "o/r", number: 42, viewer: "me" };
  const pull = { state: "open", draft: false, merged_at: null, head: { sha: "head" }, mergeable_state: "clean" };
  const checks = async () => ({ repository: { pullRequest: { headRefOid: "head", commits: { nodes: [] } } } });
  const comment = (id: number, author = "them") => ({ id, user: { login: author }, html_url: `https://github.com/o/r/pull/42#${id}`, updated_at: "2026-12-02T10:00:00Z" });

  it.each(["/pulls/42/comments", "/issues/42/comments"])("finds a second comment in the same second in %s", async (bucket) => {
    let entries = [comment(10)];
    const api = async (path: string) => {
      if (!path.includes("?")) return pull;
      if (!path.includes(bucket)) return [];
      const since = new URL(`https://api.github.com/${path}`).searchParams.get("since");
      return entries.filter((entry) => !since || Date.parse(entry.updated_at) > Date.parse(since));
    };
    const first = await readGithubWatchObservation(input, api, checks);
    entries = [comment(10), comment(11)];
    const next = await readGithubWatchObservation({ ...input, marks: first.remarkMarks }, api, checks);
    expect(next.remarks.map((entry) => entry.id)).toEqual([`${bucket.includes("issues") ? "issue-comments" : "comments"}:11`]);
  });

  it.each(["deleted pending", "late submission"])("finds submitted reviews once after %s", async (scenario) => {
    let entries = [{ ...comment(10), state: "PENDING" }, { ...comment(20), state: "APPROVED" }];
    const api = async (path: string) => !path.includes("?") ? pull : path.includes("/reviews?") ? entries : [];
    const first = await readGithubWatchObservation(input, api, checks);
    entries = scenario === "deleted pending"
      ? [{ ...comment(20), state: "APPROVED" }, { ...comment(30), state: "APPROVED" }]
      : [{ ...comment(10), state: "APPROVED" }, { ...comment(20), state: "APPROVED" }];
    const next = await readGithubWatchObservation({ ...input, marks: first.remarkMarks }, api, checks);
    const baseline = initialWatchBaseline("g", first, 0);
    expect(advanceWatch({ instance: "w", number: 42, repository: "o/r", until: "merged" }, baseline, next, 1).notices)
      .toMatchObject([{ changeKind: "review", url: `https://github.com/o/r/pull/42#${scenario === "deleted pending" ? 30 : 10}` }]);
    const quiet = await readGithubWatchObservation({ ...input, marks: next.remarkMarks }, api, checks);
    expect(quiet.remarks).toEqual([]);
  });

  it.each(["count", "legacy ids", "legacy without ids"])("upgrades %s without replaying old reviews", async (legacy) => {
    const api = async (path: string) => !path.includes("?") ? pull : path.includes("/reviews?") ? [{ ...comment(10), state: "APPROVED" }] : [];
    const first = await readGithubWatchObservation(input, api, checks);
    const baseline = initialWatchBaseline("g", first, 0);
    const previous = watchBaselineSchema.parse({ ...baseline, observation: { ...first,
      remarks: legacy === "legacy without ids" ? [{ id: "old-review", kind: "review", author: "them", url: "https://github.com/o/r/pull/42#10" }] : first.remarks,
      remarkMarks: legacy === "count" ? { ...first.remarkMarks, reviews: 1 } : undefined } });
    const next = await readGithubWatchObservation({ ...input, marks: previous.observation.remarkMarks }, api, checks);
    expect(next.remarks).toEqual([]);
    expect(next.remarkMarks?.reviews).toEqual([10]);
  });

  it("keeps review marks unchanged when a later reviews page fails", async () => {
    const first = await readGithubWatchObservation(input, async (path) => !path.includes("?") ? pull : [], checks);
    const marks = structuredClone(first.remarkMarks);
    await expect(readGithubWatchObservation({ ...input, marks: first.remarkMarks }, async (path) => {
      if (!path.includes("?")) return pull;
      if (path.endsWith("page=2")) throw new Error("failed page");
      return Array.from({ length: 100 }, (_, i) => ({ ...comment(i + 1), state: "APPROVED" }));
    }, checks)).rejects.toThrow();
    expect(first.remarkMarks).toEqual(marks);
  });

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
