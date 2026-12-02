import "reflect-metadata";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import { createMockThreadPullRequest } from "@mcode/contracts/testing";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import { createThreadPersistenceTestRuntime } from "../../../thread-control/testing/thread-persistence-test-runtime.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { PullRequestLinkFunnel, readLinks } from "../pull-request-link-funnel.js";
import { parsePullRequestUrl } from "../pull-request-link-identity.js";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { leaseWriterWorker } from "../../../../runtime/persistence/sqlite/testing/reusable-writer-worker.js";
import { CiWatcherService } from "../../status/ci-watcher.js";

const databasePathSchema = z.object({ file: z.string() });

async function setup() {
  const runtime = createThreadPersistenceTestRuntime();
  // Exercise the expand release and its guarded legacy writers before cutover.
  runtime.database.exec("DELETE FROM pull_request_link_cutover; DROP TRIGGER pr_links_ignore_legacy_insert; DROP TRIGGER pr_links_ignore_legacy_delete;");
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
  it.each([null, 8])("repairs a legacy row before a poll reads its stored repository (generation: %s)", async (generation) => {
    const { thread, threads, database, writer } = await setup();
    database.query(`INSERT INTO thread_pull_requests (thread_id, number, state, url, observed_at, link_generation)
      VALUES (?, 42, 'open', 'https://github.com/Owner/Repo/pull/42', 'now', ?)`).run(thread.id, generation);
    database.query("UPDATE pull_request_link_generation SET generation = coalesce(?, 0) WHERE id = 1").run(generation);
    const github = {
      getPullRequestWatchSnapshots: async (targets: readonly { repository?: string | null }[]) => {
        expect(targets.map((target) => target.repository)).toEqual(["owner/repo"]);
        return [{ threadId: thread.id, prNumber: 42, state: "open" as const, title: "Feature",
          url: "https://github.com/Owner/Repo/pull/42", checks: { aggregate: "passing" as const, runs: [], fetchedAt: 0 } }];
      },
      cancelForRepoPath: async () => undefined,
      cancelAllInFlight: async () => undefined,
    };
    const watcher = new CiWatcherService(github, () => undefined, undefined, async (id) => {
      await repairFunnel.refresh(id, null, null);
    });
    const repairFunnel = new PullRequestLinkFunnel(writer, (id, links) => {
      for (const link of links) {
        watcher.watch(id, link.number, "/changed-workspace", {
          repository: link.repository ?? null, linkVersion: link.linkVersion ?? null,
        }, { skipInitialFetch: true });
      }
    }, () => undefined);
    try {
      const snapshot = threads.findById(thread.id);
      if (!snapshot) throw new Error("Missing fixture thread");
      await watcher.seed([snapshot], new Map([[thread.workspace_id, "/changed-workspace"]]), () => thread.workspace_id);
      expect(watcher.getEntry(thread.id, 42)?.cache?.aggregate).toBe("passing");
      expect(readLinks(database, thread.id)[0]).toMatchObject({ repository: "owner/repo", linkVersion: generation === null ? "1" : "8" });
    } finally {
      await watcher.dispose();
    }
  });
  it("links and refreshes individual rows without deleting existing links", async () => {
    const { funnel, thread, threads, database } = await setup();
    const pr = createMockThreadPullRequest({ url: "https://github.com/o/r/pull/42" });
    await funnel.link(thread.id, pr, "manual");
    const version = threads.findById(thread.id)?.pull_requests[0]?.linkVersion ?? null;
    database.exec("CREATE TRIGGER reject_pr_delete BEFORE DELETE ON thread_pull_requests BEGIN SELECT RAISE(ABORT, 'unexpected delete'); END");
    await funnel.link(thread.id, { ...pr, number: 43, url: "https://github.com/o/r/pull/43" }, "manual");
    await funnel.refresh(thread.id, { ...pr, state: "merged" }, version);
    expect(threads.findById(thread.id)?.pull_requests.map(({ number, state }) => ({ number, state })))
      .toEqual([{ number: 43, state: "open" }, { number: 42, state: "merged" }]);
  });
  it("rolls back the snapshot if watch settlement fails and publishes nothing", async () => {
    const { funnel, thread, threads, database, published } = await setup();
    const pr = createMockThreadPullRequest({ url: "https://github.com/o/r/pull/42" });
    await funnel.link(thread.id, pr, "manual");
    const version = threads.findById(thread.id)?.pull_requests[0]?.linkVersion ?? null;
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
    database.exec("INSERT INTO pull_request_link_cutover VALUES (1)");
    const pr = createMockThreadPullRequest({ state: "merged", url: "https://github.com/o/r/pull/42" });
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
    const pr = createMockThreadPullRequest({ url: "https://github.com/o/r/pull/42" });
    await funnel.link(thread.id, pr, "manual");
    const version = threads.findById(thread.id)?.pull_requests[0]?.linkVersion ?? null;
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

  it("repairs older delete-and-insert writes once under competing funnel writes", async () => {
    const { funnel, thread, threads, database } = await setup();
    const pr = createMockThreadPullRequest({ url: "https://github.com/O/R/pull/42" });
    await funnel.followBranch(thread.id, [pr]);
    const oldVersion = threads.findById(thread.id)?.pull_requests[0]?.linkVersion;
    database.query("DELETE FROM thread_pull_requests WHERE thread_id = ?").run(thread.id);
    database.query("INSERT INTO thread_pull_requests (thread_id, number, state, url, observed_at) VALUES (?, 42, 'open', ?, 'now')").run(thread.id, pr.url);
    const path = databasePathSchema.parse(database.query("PRAGMA database_list").get()).file;
    const secondWriter = new ApplicationDatabaseWriter(path, leaseWriterWorker);
    const secondFunnel = new PullRequestLinkFunnel(secondWriter, () => undefined, () => undefined);
    try {
      await Promise.all([funnel.followBranch(thread.id, []), secondFunnel.followBranch(thread.id, [])]);
    } finally {
      await secondWriter.close();
    }
    const repaired = readLinks(database, thread.id)[0];
    expect(repaired).toMatchObject({ repository: "o/r", state: "open" });
    expect(repaired?.linkVersion).not.toBe(oldVersion);
    expect(repaired?.linkVersion).toBe(threads.findById(thread.id)?.pull_requests[0]?.linkVersion);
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
    database.exec("INSERT INTO pull_request_link_cutover VALUES (1)");
    const pr = createMockThreadPullRequest({ url: "https://github.com/Owner/Repo/pull/42" });
    await funnel.link(thread.id, pr, "manual");
    const version = threads.findById(thread.id)?.pull_requests[0]?.linkVersion ?? null;
    await funnel.unlink(thread.id, 42);
    database.query("UPDATE threads SET pr_number = 42 WHERE id = ?").run(thread.id);
    expect(threads.findById(thread.id)?.pull_requests).toEqual([]);
    expect(readLinks(database, thread.id)).toEqual([]);
    await funnel.link(thread.id, pr, "agent");
    await funnel.refresh(thread.id, { ...pr, state: "merged" }, version);
    expect(threads.findById(thread.id)?.pull_requests).toMatchObject([{ state: "open", repository: "owner/repo", source: "agent" }]);
    expect(threads.findById(thread.id)?.pull_requests[0]?.linkVersion).not.toBe(version);
  });

  it("promotes a resolved legacy row once and refuses a number-only link", async () => {
    const { funnel, thread, database, threads } = await setup();
    const pr = createMockThreadPullRequest({ url: "https://github.com/o/r/pull/42" });
    await funnel.followBranch(thread.id, [pr]);
    const version = threads.findById(thread.id)?.pull_requests[0]?.linkVersion;
    database.exec("INSERT INTO pull_request_link_cutover VALUES (1)");
    expect((await funnel.link(thread.id, pr, "manual")).outcome).toBe("linked");
    expect((await funnel.link(thread.id, pr, "agent")).outcome).toBe("alreadyLinked");
    expect(threads.findById(thread.id)?.pull_requests).toMatchObject([{ source: "manual", linkVersion: version }]);
    await funnel.unlink(thread.id, 42);
    database.query("INSERT INTO thread_pull_requests (thread_id, number, state, observed_at) VALUES (?, 42, 'unresolved', 'now')").run(thread.id);
    expect((await funnel.link(thread.id, pr, "manual")).outcome).toBe("numberTaken");
    expect(threads.findById(thread.id)?.pull_requests).toMatchObject([{ state: "unresolved", repository: null }]);
  });
  it("reads a link a later release converted to the imported source", async () => {
    const { thread, database, threads } = await setup();
    database.query(`INSERT INTO thread_pull_requests (thread_id, number, state, url, repository, source, observed_at, link_generation)
      VALUES (?, 42, 'open', 'https://github.com/o/r/pull/42', 'o/r', 'imported', 'now', 1)`).run(thread.id);
    expect(threads.findById(thread.id)?.pull_requests).toMatchObject([{ number: 42, repository: "o/r", source: "imported" }]);
  });
  it("keeps the first PR when a second arrives and projects the ranked primary into legacy columns", async () => {
    const { funnel, thread, threads, database, published } = await setup();
    await funnel.followBranch(thread.id, [createMockThreadPullRequest({ number: 10, state: "merged" })]);
    await funnel.followBranch(thread.id, [createMockThreadPullRequest({ number: 20, state: "draft" })]);
    expect(threads.findById(thread.id)?.pull_requests.map((pr) => pr.number)).toEqual([20, 10]);
    expect(database.query("SELECT pr_number, pr_status FROM threads WHERE id = ?").get(thread.id))
      .toEqual({ pr_number: 20, pr_status: "draft" });
    expect(published.map((prs) => prs.map((pr) => pr.number))).toEqual([[10], [20, 10]]);
    expect(threads.findById(thread.id)?.last_activity_at).toBe(thread.last_activity_at);
  });

  it("does not write or publish a repeated snapshot", async () => {
    const { funnel, thread, database, published, watchSets } = await setup();
    database.exec(`CREATE TABLE pr_write_audit (number INTEGER);
      CREATE TRIGGER audit_pr_insert AFTER INSERT ON thread_pull_requests
      BEGIN INSERT INTO pr_write_audit VALUES (new.number); END;
      CREATE TRIGGER audit_pr_delete AFTER DELETE ON thread_pull_requests
      BEGIN INSERT INTO pr_write_audit VALUES (old.number); END;`);
    const pr = createMockThreadPullRequest();
    await funnel.followBranch(thread.id, [pr]);
    await funnel.followBranch(thread.id, [pr]);
    expect(database.query("SELECT number FROM pr_write_audit").all()).toEqual([{ number: 42 }]);
    expect(published).toMatchObject([[pr]]);
    expect(watchSets).toEqual([[42]]);
  });

  it("keeps merged sticky and preserves metadata from a fuller observation", async () => {
    const { funnel, thread, threads, published } = await setup();
    const pr = createMockThreadPullRequest({ state: "merged", title: "Feature", url: "https://github.com/o/r/pull/42" });
    await funnel.followBranch(thread.id, [pr]);
    await funnel.followBranch(thread.id, [createMockThreadPullRequest({ state: "open" })]);
    expect(threads.findById(thread.id)?.pull_requests).toMatchObject([pr]);
    expect(published).toMatchObject([[pr]]);
  });

  it("watches only open and draft PR numbers and clears links on branch changes", async () => {
    const { funnel, thread, threads, watchSets, published } = await setup();
    await funnel.followBranch(thread.id, [
      createMockThreadPullRequest({ number: 1, state: "open" }),
      createMockThreadPullRequest({ number: 2, state: "draft" }),
      createMockThreadPullRequest({ number: 3, state: "merged" }),
      createMockThreadPullRequest({ number: 4, state: "closed" }),
      createMockThreadPullRequest({ number: 5, state: "unresolved" }),
    ]);
    expect(watchSets).toEqual([[1, 2]]);
    await funnel.forgetBranch(thread.id);
    expect(threads.findById(thread.id)?.pull_requests).toEqual([]);
    expect(threads.findById(thread.id)?.pull_requests).toEqual([]);
    expect(watchSets).toEqual([[1, 2], []]);
    expect(published.at(-1)).toEqual([]);
  });

  it("does not publish a failed transaction", async () => {
    const { funnel, thread, database, threads, published, watchSets } = await setup();
    database.exec(`CREATE TRIGGER reject_link BEFORE INSERT ON thread_pull_requests
      BEGIN SELECT RAISE(ABORT, 'rejected'); END;`);
    await expect(funnel.followBranch(thread.id, [createMockThreadPullRequest()])).rejects.toThrow();
    expect(threads.findById(thread.id)?.pull_requests).toEqual([]);
    expect(published).toEqual([]);
    expect(watchSets).toEqual([]);
  });

  it("preserves links and watch sets when the checkout changes", async () => {
    const { funnel, thread, threads, published, watchSets } = await setup();
    await funnel.followBranch(thread.id, [createMockThreadPullRequest()]);
    await threads.updateCheckoutFromHead(thread.id, "new-feature", "named", null, null);
    expect(threads.findById(thread.id)?.branch).toBe("new-feature");
    expect(threads.findById(thread.id)?.pull_requests).toMatchObject([createMockThreadPullRequest()]);
    expect(published).toMatchObject([[createMockThreadPullRequest()]]);
    expect(watchSets).toEqual([[42]]);
  });
});
