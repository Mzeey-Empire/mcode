import "reflect-metadata";
import { describe, expect, it } from "vitest";
import { createMockPullRequestObservation } from "@mcode/contracts/testing";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import { createThreadPersistenceTestRuntime } from "../../../thread-control/testing/thread-persistence-test-runtime.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { PullRequestLinkFunnel, readLinks } from "../pull-request-link-funnel.js";
import { parsePullRequestUrl } from "../pull-request-link-identity.js";

async function setup() {
  const runtime = createThreadPersistenceTestRuntime();
  const threads = new ThreadRepo(runtime.reader, runtime.writer);
  const workspace = await new WorkspaceRepo(runtime.reader, runtime.writer).create("PR links", "/fixture");
  const thread = await threads.create(workspace.id, "Feature", "worktree", "feature");
  const published: ThreadPullRequest[][] = [];
  const watchSets: number[][] = [];
  const funnel = new PullRequestLinkFunnel(runtime.writer, (id, prs) => {
    expect(threads.findById(id)?.pull_requests).toEqual(prs);
    published.push(prs);
  }, (_id, numbers) => watchSets.push(numbers));
  threads.pullRequests = funnel;
  return { ...runtime, threads, thread, funnel, published, watchSets };
}

describe("PullRequestLinkFunnel", () => {
  it("replaces a row kept for repair with an explicit link and a fresh generation", async () => {
    const { funnel, thread, threads, database } = await setup();
    database.exec("DROP TRIGGER pr_links_ignore_unresolved_insert");
    database.query(`INSERT INTO thread_pull_requests (thread_id, number, state, source, observed_at, link_generation)
      VALUES (?, 42, 'unresolved', 'imported', 'now', 7)`).run(thread.id);
    database.exec("UPDATE pull_request_link_generation SET generation = 7 WHERE id = 1");
    const result = await funnel.link(thread.id, createMockPullRequestObservation({ url: "https://github.com/o/r/pull/42" }), "manual");
    expect(result.outcome).toBe("linked");
    expect(threads.findById(thread.id)?.pull_requests).toMatchObject([{ number: 42, repository: "o/r", linkVersion: "8" }]);
    expect(database.query("SELECT count(*) AS count FROM thread_pull_requests WHERE thread_id = ? AND repository IS NULL").get(thread.id)).toEqual({ count: 0 });
  });

  it("unlinks a row kept for repair", async () => {
    const { funnel, thread, database } = await setup();
    database.exec("DROP TRIGGER pr_links_ignore_unresolved_insert");
    database.query(`INSERT INTO thread_pull_requests (thread_id, number, state, source, observed_at)
      VALUES (?, 42, 'unresolved', 'imported', 'now')`).run(thread.id);
    await funnel.unlink(thread.id, 42);
    expect(readLinks(database, thread.id)).toEqual([]);
    expect(database.query("SELECT count(*) AS count FROM thread_pull_requests WHERE thread_id = ?").get(thread.id)).toEqual({ count: 0 });
  });

  it("hides unrepaired links from observation while retaining them for retry", async () => {
    const { funnel, thread, database } = await setup();
    await funnel.link(thread.id, createMockPullRequestObservation({ url: "https://github.com/o/r/pull/42" }), "manual");
    await funnel.link(thread.id, createMockPullRequestObservation({ number: 43, url: "https://github.com/o/r/pull/43" }), "manual");
    // Retained rows predate the trigger that rejects new links without an identity.
    database.query("UPDATE thread_pull_requests SET repository = NULL WHERE thread_id = ? AND number = 43").run(thread.id);

    expect(readLinks(database, thread.id).map((link) => link.number)).toEqual([42]);
    expect(database.query("SELECT number FROM thread_pull_requests WHERE repository IS NULL").all())
      .toEqual([{ number: 43 }]);
  });

  it("links and refreshes individual rows without deleting existing links", async () => {
    const { funnel, thread, threads, database } = await setup();
    const pr = createMockPullRequestObservation({ url: "https://github.com/o/r/pull/42" });
    await funnel.link(thread.id, pr, "manual");
    const version = threads.findById(thread.id)?.pull_requests[0]?.linkVersion ?? "missing";
    database.exec("CREATE TRIGGER reject_pr_delete BEFORE DELETE ON thread_pull_requests BEGIN SELECT RAISE(ABORT, 'unexpected delete'); END");
    await funnel.link(thread.id, { ...pr, number: 43, url: "https://github.com/o/r/pull/43" }, "manual");
    await funnel.refresh(thread.id, { ...pr, state: "merged" }, version);
    expect(threads.findById(thread.id)?.pull_requests.map(({ number, state }) => ({ number, state })))
      .toEqual([{ number: 43, state: "open" }, { number: 42, state: "merged" }]);
  });
  it("rolls back the snapshot if watch settlement fails and publishes nothing", async () => {
    const { funnel, thread, threads, database, published } = await setup();
    const pr = createMockPullRequestObservation({ url: "https://github.com/o/r/pull/42" });
    await funnel.link(thread.id, pr, "manual");
    const version = threads.findById(thread.id)?.pull_requests[0]?.linkVersion ?? "missing";
    database.query(`INSERT INTO pull_request_watches (instance, thread_id, number, repository, until, started_at)
      VALUES ('active', ?, 42, 'o/r', 'checks', 'now')`).run(thread.id);
    database.exec("CREATE TRIGGER reject_watch_update BEFORE UPDATE ON pull_request_watches BEGIN SELECT RAISE(ABORT, 'rejected'); END");
    published.length = 0;
    await expect(funnel.refresh(thread.id, { ...pr, state: "merged" }, version)).rejects.toThrow();
    expect(threads.findById(thread.id)?.pull_requests).toMatchObject([{ state: "open", watch: { endedReason: null } }]);
    expect(published).toEqual([]);
  });
  it("keeps a reopen hold across same-repository relinks but releases it for a different repository", async () => {
    const { funnel, thread, threads, database } = await setup();
    const pr = createMockPullRequestObservation({ state: "merged", url: "https://github.com/o/r/pull/42" });
    await funnel.link(thread.id, pr, "manual");
    database.query("UPDATE threads SET auto_complete_paused_at = 'held' WHERE id = ?").run(thread.id);
    await funnel.unlink(thread.id, 42);
    await funnel.link(thread.id, pr, "manual");
    expect(threads.findById(thread.id)?.auto_complete_paused_at).toBe("held");
    await funnel.unlink(thread.id, 42);
    await funnel.link(thread.id, { ...pr, url: "https://github.com/other/repo/pull/42" }, "manual");
    expect(threads.findById(thread.id)?.auto_complete_paused_at).toBeNull();
  });
  it.each(["merged", "closed"] as const)("commits a focus refresh and its %s watch settlement together", async (state) => {
    const { funnel, thread, threads, database, published } = await setup();
    const pr = createMockPullRequestObservation({ url: "https://github.com/o/r/pull/42" });
    await funnel.link(thread.id, pr, "manual");
    const version = threads.findById(thread.id)?.pull_requests[0]?.linkVersion ?? "missing";
    database.query(`INSERT INTO pull_request_watches (instance, thread_id, number, repository, until, started_at, pending_notices, notice_claim)
      VALUES ('active', ?, 42, 'o/r', 'checks', 'now', '[{}]', 'claimed')`).run(thread.id);
    database.query(`INSERT INTO pull_request_watches (instance, thread_id, number, repository, until, started_at, ended_reason, pending_notices)
      VALUES ('old', ?, 42, 'o/r', 'checks', 'before', 'until-reached', '[{}]')`).run(thread.id);
    await funnel.refresh(thread.id, { ...pr, state }, version);
    expect(published.at(-1)).toMatchObject([{ state, watch: { endedReason: state } }]);
    if (state === "merged") {
      expect(database.query("SELECT pending_notices, notice_claim FROM pull_request_watches ORDER BY instance").all())
        .toEqual([{ pending_notices: "[]", notice_claim: null }, { pending_notices: "[]", notice_claim: null }]);
    } else {
      expect(readLinks(database, thread.id)[0]?.watch?.terminalNoticePending).toBe(true);
      const row = database.query("SELECT pending_notices FROM pull_request_watches WHERE instance = 'active'").get();
      expect(row).toEqual({ pending_notices: JSON.stringify([{}, {
        number: 42, repository: "o/r", watchInstance: "active", changeKind: "closed", failedCheckCount: 0, failedCheckNames: [], endReason: "closed",
      }]) });
    }
  });


  it.each([
    ["https://github.com/Owner/Repo/pull/42/files?q=1#top", { repository: "owner/repo", number: 42 }],
    ["https://example.com/o/r/pull/42", null], ["http://github.com/o/r/pull/42", null],
    ["https://github.com/o/r/issues/42", null], ["https://github.com/o/r/pull/42oops", null],
  ])("parses only GitHub pull URLs: %s", (url, expected) => {
    expect(parsePullRequestUrl(url)).toEqual(expected);
  });
  it("drops a stale refresh after unlink and relink and ignores legacy mirrors after cutover", async () => {
    const { funnel, thread, threads, database } = await setup();
    const pr = createMockPullRequestObservation({ url: "https://github.com/Owner/Repo/pull/42" });
    await funnel.link(thread.id, pr, "manual");
    const version = threads.findById(thread.id)?.pull_requests[0]?.linkVersion ?? "missing";
    await funnel.unlink(thread.id, 42);
    database.query("UPDATE threads SET pr_number = 42 WHERE id = ?").run(thread.id);
    expect(threads.findById(thread.id)?.pull_requests).toEqual([]);
    expect(readLinks(database, thread.id)).toEqual([]);
    await funnel.link(thread.id, pr, "agent");
    await funnel.refresh(thread.id, { ...pr, state: "merged" }, version);
    expect(threads.findById(thread.id)?.pull_requests).toMatchObject([{ state: "open", repository: "owner/repo", source: "agent" }]);
    expect(threads.findById(thread.id)?.pull_requests[0]?.linkVersion).not.toBe(version);
  });


  it("reads a link a later release converted to the imported source", async () => {
    const { thread, database, threads } = await setup();
    database.query(`INSERT INTO thread_pull_requests (thread_id, number, state, url, repository, source, observed_at, link_generation)
      VALUES (?, 42, 'open', 'https://github.com/o/r/pull/42', 'o/r', 'imported', 'now', 1)`).run(thread.id);
    expect(threads.findById(thread.id)?.pull_requests).toMatchObject([{ number: 42, repository: "o/r", source: "imported" }]);
  });
  it("keeps the first PR when a second arrives", async () => {
    const { funnel, thread, threads, published } = await setup();
    await funnel.link(thread.id, createMockPullRequestObservation({ number: 10, state: "merged", url: "https://github.com/o/r/pull/10" }), "manual");
    await funnel.link(thread.id, createMockPullRequestObservation({ number: 20, state: "draft", url: "https://github.com/o/r/pull/20" }), "manual");
    expect(threads.findById(thread.id)?.pull_requests.map((pr) => pr.number)).toEqual([20, 10]);
    expect(published.map((prs) => prs.map((pr) => pr.number))).toEqual([[10], [20, 10]]);
    expect(threads.findById(thread.id)?.last_activity_at).toBe(thread.last_activity_at);
  });


  it("keeps merged sticky and preserves metadata from a fuller observation", async () => {
    const { funnel, thread, threads, published } = await setup();
    const pr = createMockPullRequestObservation({ state: "merged", title: "Feature", url: "https://github.com/o/r/pull/42" });
    await funnel.link(thread.id, pr, "manual");
    const version = threads.findById(thread.id)?.pull_requests[0]?.linkVersion ?? "missing";
    await funnel.refresh(thread.id, createMockPullRequestObservation({ state: "open" }), version);
    expect(threads.findById(thread.id)?.pull_requests).toMatchObject([pr]);
    expect(published).toMatchObject([[pr], [pr]]);
  });

  it("watches only open and draft PR numbers", async () => {
    const { funnel, thread, watchSets } = await setup();
    for (const [number, state] of [[1, "open"], [2, "draft"], [3, "merged"], [4, "closed"]] as const) {
      await funnel.link(thread.id, createMockPullRequestObservation({ number, state, url: `https://github.com/o/r/pull/${number}` }), "manual");
    }
    expect(watchSets).toEqual([[1], [1, 2], [1, 2], [1, 2]]);
  });

  it("does not publish a failed transaction", async () => {
    const { funnel, thread, database, threads, published, watchSets } = await setup();
    database.exec(`CREATE TRIGGER reject_link BEFORE INSERT ON thread_pull_requests
      BEGIN SELECT RAISE(ABORT, 'rejected'); END;`);
    await expect(funnel.link(thread.id, createMockPullRequestObservation({ url: "https://github.com/o/r/pull/42" }), "manual")).rejects.toThrow();
    expect(threads.findById(thread.id)?.pull_requests).toEqual([]);
    expect(published).toEqual([]);
    expect(watchSets).toEqual([]);
  });

  it("preserves links and watch sets when the checkout changes", async () => {
    const { funnel, thread, threads, published, watchSets } = await setup();
    await funnel.link(thread.id, createMockPullRequestObservation({ url: "https://github.com/o/r/pull/42" }), "manual");
    await threads.updateCheckoutFromHead(thread.id, "new-feature", "named", null, null);
    expect(threads.findById(thread.id)?.branch).toBe("new-feature");
    expect(threads.findById(thread.id)?.pull_requests).toMatchObject([createMockPullRequestObservation({ url: "https://github.com/o/r/pull/42" })]);
    expect(published).toMatchObject([[createMockPullRequestObservation({ url: "https://github.com/o/r/pull/42" })]]);
    expect(watchSets).toEqual([[42]]);
  });
});
