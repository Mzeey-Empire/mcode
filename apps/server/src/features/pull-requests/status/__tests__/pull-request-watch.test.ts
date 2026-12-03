import "reflect-metadata";
import * as NodeCrypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockThreadPullRequest } from "@mcode/contracts/testing";
import { z } from "zod";
import { createThreadPersistenceTestRuntime } from "../../../thread-control/testing/thread-persistence-test-runtime.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { PullRequestLinkFunnel, readLinks } from "../../links/pull-request-link-funnel.js";
import { PullRequestWatchService } from "../pull-request-watch-service.js";
import { activeWatch, watchWriteOperations } from "../pull-request-watch-store.js";
import { pendingWatchNoticesSchema, type WatchObservation } from "../pull-request-watch-state.js";
import { openReadOnlyDatabase } from "../../../../runtime/persistence/sqlite/read-only-database.js";
import { CiWatcherService } from "../ci-watcher.js";
import { PullRequestWakeService } from "../pull-request-wake-service.js";
import { CanonicalParentTurnWrite } from "../../../agents/canonical/canonical-parent-turn-write.js";
import { MessageStore } from "../../../agents/conversation/persistence/message-store.js";

afterEach(() => vi.useRealTimers());
const noticesRowSchema = z.object({ pending_notices: z.string() });
const databasePathSchema = z.object({ file: z.string() });

async function setup(onChanged?: ConstructorParameters<typeof PullRequestWatchService>[4]) {
  const runtime = createThreadPersistenceTestRuntime();
  const threads = new ThreadRepo(runtime.reader, runtime.writer);
  const workspace = await new WorkspaceRepo(runtime.reader, runtime.writer).create("Watch", "/fixture");
  const thread = await threads.create(workspace.id, "Watch", "worktree", "feature");
  const published: unknown[] = [];
  const funnel = new PullRequestLinkFunnel(runtime.writer, (_id, links) => published.push(links), () => undefined);
  threads.pullRequests = funnel;
  await funnel.link(thread.id, createMockThreadPullRequest({ number: 42, url: "https://github.com/o/r/pull/42" }), "agent");
  let observation: WatchObservation = { state: "open", head: "a", conflicted: false, viewer: "me", checks: "pending",
    checkFingerprint: "pending", failedNames: [], remarks: [] };
  let fail = false;
  const service = new PullRequestWatchService(runtime.reader, runtime.writer, {
    getWatchObservation: async () => {
      if (fail) throw new Error("unavailable");
      const result = observation;
      observation = { ...observation, remarks: [] };
      return result;
    },
  }, funnel, onChanged);
  const link = readLinks(runtime.reader, thread.id)[0];
  if (!link?.linkVersion) throw new Error("Missing link");
  const entry = { threadId: thread.id, prNumber: 42, repository: "o/r", linkVersion: link.linkVersion, repoPath: "/fixture", cache: null };
  const notices = () => runtime.database.query("SELECT pending_notices FROM pull_request_watches ORDER BY started_at").all()
    .flatMap((row) => pendingWatchNoticesSchema.parse(JSON.parse(noticesRowSchema.parse(row).pending_notices)));
  return { ...runtime, threads, thread, funnel, published, service, entry, notices,
    change: (patch: Partial<WatchObservation>) => { observation = { ...observation, ...patch }; },
    fail: () => { fail = true; }, poll: () => service.poll([entry]),
    watch: (until: "checks" | "merged" = "checks") => service.watch(thread.id, { number: 42 }, until),
    current: () => readLinks(runtime.reader, thread.id)[0]?.watch,
  };
}

describe("durable PR watches", () => {
  it("publishes one combined head and checks change per sweep and nothing for an unchanged sweep", async () => {
    const changes: unknown[] = [];
    const f = await setup((batch) => changes.push(batch));
    await f.watch("merged");
    await f.poll();
    expect(changes).toEqual([]);
    f.change({ head: "b", checks: "passed", checkFingerprint: "passed" });
    await f.poll();
    expect(changes).toEqual([[{ repository: "o/r", number: 42,
      changed: ["head", "detail", "checks", "comments", "timeline"] }]]);
    await f.poll();
    expect(changes).toHaveLength(1);
  });
  function wakeSource(f: Awaited<ReturnType<typeof setup>>) {
    return new PullRequestWakeService(f.reader, f.writer, f.funnel);
  }

  function admit(f: Awaited<ReturnType<typeof setup>>, wakeId: string, batch: Awaited<ReturnType<PullRequestWakeService["claim"]>>) {
    return new CanonicalParentTurnWrite(f.database, () => {}).start({
      thread: { id: f.thread.id, workspaceId: f.thread.workspace_id, providerId: "codex", createdAt: f.thread.created_at },
      turnId: NodeCrypto.randomUUID(), executionId: NodeCrypto.randomUUID(), permissionMode: "supervised", providerIdentities: [],
      userMessage: { kind: "create", messageId: wakeId, content: batch.content, sequence: 1,
        systemNotice: { kind: "delegated-task", presentation: "timeline" }, pullRequestWake: batch.entries },
    });
  }

  it.each(["unwatch", "unlink", "close", "merge"])("fences %s committed after payload construction inside canonical admission", async (cancel) => {
    const f = await setup();
    await f.watch("merged");
    f.change({ remarks: [{ id: "comment", kind: "comment", author: "reviewer", url: "https://github.com/o/r/pull/42#comment" }] });
    await f.poll();
    const source = wakeSource(f);
    const batch = await source.claim(f.thread.id, "wake");
    expect(batch.entries.map((entry) => entry.changeKind)).toEqual(["comment"]);
    if (cancel === "unwatch") await f.service.unwatch(f.thread.id, { number: 42 });
    if (cancel === "unlink") await f.funnel.unlink(f.thread.id, 42);
    if (cancel === "close") f.database.query("UPDATE threads SET user_completed_at = 'closed' WHERE id = ?").run(f.thread.id);
    if (cancel === "merge") { f.change({ state: "merged" }); await f.poll(); }
    expect(() => admit(f, "wake", batch)).toThrow();
    expect(new MessageStore(f.database).findById("wake")).toBeUndefined();
    await source.finish("wake", false);
    expect((await source.claim(f.thread.id, "retry")).entries).toEqual([]);
  });

  it("splits 33 persisted notices across restart without losing provenance or settling the remainder", async () => {
    const f = await setup();
    await f.watch("merged");
    f.change({ remarks: Array.from({ length: 33 }, (_, index) => ({ id: String(index), kind: "comment", author: `author-${index}`, url: `https://github.com/o/r/pull/42#${index}` })) });
    await f.poll();
    const source = wakeSource(f);
    const first = await source.claim(f.thread.id, "first");
    expect(first.entries).toHaveLength(32);
    expect(first.hasMore).toBe(true);
    admit(f, "first", first);
    const restarted = wakeSource(f);
    expect(restarted.receipts()).toEqual([{ threadId: f.thread.id, wakeId: "first" }]);
    await restarted.finish("first", true);
    await restarted.finish("first", true);
    const last = await restarted.claim(f.thread.id, "last");
    expect(last.entries).toEqual([{ number: 42, repository: "o/r", watchInstance: first.entries[0]?.watchInstance,
      changeKind: "comment", failedCheckCount: 0, failedCheckNames: [], endReason: null }]);
    expect(last.content).toContain("author-32");
    expect(last.content).toContain("https://github.com/o/r/pull/42#32");
    expect(new MessageStore(f.database).findById("first")).toMatchObject({ content: first.content, pullRequestWake: first.entries,
      systemNotice: { kind: "delegated-task", presentation: "timeline" } });
    await restarted.finish("last", false);
    const returned = await wakeSource(f).claim(f.thread.id, "returned");
    expect(returned.entries).toEqual(last.entries);
    admit(f, "returned", returned);
    await restarted.finish("returned", true);
    expect(restarted.receipts()).toEqual([]);
  });

  it("rewatch preserves only the completed instance's terminal entry and rejects a stale combined claim", async () => {
    const f = await setup();
    await f.watch();
    f.change({ checks: "passed", checkFingerprint: "passed", remarks: [{ id: "comment", kind: "comment", author: "reviewer", url: "https://github.com/o/r/pull/42#1" }] });
    await f.poll();
    const source = wakeSource(f);
    const old = await source.claim(f.thread.id, "old");
    expect(old.entries.map((entry) => entry.changeKind)).toEqual(["checks-passed", "comment"]);
    f.change({ checks: "pending", checkFingerprint: "new" });
    await f.watch();
    expect(() => admit(f, "old", old)).toThrow();
    await source.finish("old", false);
    const fresh = await source.claim(f.thread.id, "fresh");
    expect(fresh.entries.map((entry) => [entry.changeKind, entry.endReason])).toEqual([["comment", "until-reached"]]);
    admit(f, "fresh", fresh);
    await source.finish("fresh", true);
    expect(f.current()?.terminalNoticePending).toBe(false);
  });

  it("an older terminal claim cannot settle a newer instance and publishes pending until both settle", async () => {
    const f = await setup();
    await f.watch();
    f.change({ checks: "passed", checkFingerprint: "passed" });
    await f.poll();
    const source = wakeSource(f);
    const old = await source.claim(f.thread.id, "old");
    f.change({ checks: "pending", checkFingerprint: "new" });
    await f.watch();
    f.change({ checks: "failed", checkFingerprint: "failed", failedNames: ["lint"] });
    await f.poll();
    admit(f, "old", old);
    await source.finish("old", true);
    expect(f.current()?.terminalNoticePending).toBe(true);
    expect(f.published.at(-1)).toMatchObject([{ watch: { terminalNoticePending: true } }]);
    const next = await wakeSource(f).claim(f.thread.id, "next");
    expect(next.entries.map((entry) => entry.changeKind)).toEqual(["checks-failed"]);
    await source.finish("old", true);
    expect(f.notices().map((entry) => entry.changeKind)).toEqual(["checks-failed"]);
    await source.finish("next", true);
    expect(f.published.at(-1)).toMatchObject([{ watch: { terminalNoticePending: false } }]);
  });

  it("rolls back the wake message if canonical turn admission fails", async () => {
    const f = await setup();
    await f.watch();
    f.change({ checks: "failed", checkFingerprint: "failed", failedNames: ["lint"] });
    await f.poll();
    const source = wakeSource(f);
    const batch = await source.claim(f.thread.id, "atomic");
    f.database.exec("CREATE TRIGGER reject_turn BEFORE INSERT ON canonical_agent_turns BEGIN SELECT RAISE(ABORT, 'injected crash'); END");
    expect(() => admit(f, "atomic", batch)).toThrow();
    expect(new MessageStore(f.database).findById("atomic")).toBeUndefined();
    await source.finish("atomic", false);
    expect((await source.claim(f.thread.id, "retry")).entries).toEqual(batch.entries);
  });
  it("uses the existing CI polling loop to commit durable watch changes", async () => {
    const f = await setup();
    await f.watch();
    const watcher = new CiWatcherService({ getPullRequestWatchSnapshots: async () => [],
      cancelForRepoPath: async () => undefined, cancelAllInFlight: async () => undefined },
      () => undefined, undefined, undefined, (entries) => f.service.poll(entries));
    try {
      watcher.watch(f.thread.id, 42, "/fixture", f.entry, { skipInitialFetch: true });
      f.change({ checks: "passed", checkFingerprint: "passed" });
      await watcher.bump(f.thread.id);
      await vi.waitFor(() => expect(f.current()?.endedReason).toBe("until-reached"));
      expect(f.current()?.endedReason).toBe("until-reached");
      expect(f.notices().map((notice) => notice.changeKind)).toEqual(["checks-passed"]);
    } finally {
      await watcher.dispose();
    }
  });
  it.each(["merged", "closed", "passed", "failed"] as const)("starts nothing for an immediate %s result", async (state) => {
    const f = await setup();
    if (state === "merged" || state === "closed") f.change({ state });
    else f.change({ checks: state });
    expect(await f.watch()).toEqual({ outcome: state === "passed" || state === "failed" ? "until-reached" : state });
    expect(activeWatch(f.reader, f.thread.id, 42)).toBeUndefined();
    expect(f.notices()).toEqual([]);
  });

  it.each(["until-reached", "no-checks", "checks-stalled", "read-failures", "comment-only-limit", "merged", "closed"] as const)("ends on %s with a fake clock", async (reason) => {
    const f = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    if (reason === "no-checks") f.change({ checks: "none" });
    await f.watch();
    await reachEndCondition(f, reason);
    await f.poll();
    expect(f.current()?.endedReason).toBe(reason);
    expect(f.current()?.terminalNoticePending).toBe(reason !== "merged");
    expect(f.notices().filter((notice) => notice.endReason === reason).length).toBe(reason === "merged" ? 0 : 1);
  });

  async function reachEndCondition(f: Awaited<ReturnType<typeof setup>>, reason: string) {
    switch (reason) {
      case "until-reached": f.change({ checks: "passed", checkFingerprint: "passed" }); break;
      case "no-checks": vi.setSystemTime(Date.now() + 15 * 60_000); break;
      case "checks-stalled": vi.setSystemTime(Date.now() + 60 * 60_000); break;
      case "read-failures":
        f.fail();
        for (let i = 0; i < 7; i++) await f.poll();
        expect(f.current()?.endedReason).toBeNull();
        break;
      case "comment-only-limit":
        await sendComments(f);
        break;
      case "merged": case "closed": f.change({ state: reason }); break;
    }
  }

  async function sendComments(f: Awaited<ReturnType<typeof setup>>) {
    for (let i = 0; i < 10; i++) {
      f.change({ remarks: [{ id: String(i), kind: "comment", author: "them", url: `https://github.com/o/r/pull/42#${i}` }] });
      await f.poll();
    }
  }

  it("ignores viewer remarks and retains author and permalink after reopening storage", async () => {
    const f = await setup();
    await f.watch("merged");
    f.change({ remarks: [
      { id: "own", kind: "comment", author: "me", url: "https://github.com/o/r/pull/42#own" },
      { id: "review", kind: "changes-requested", author: "reviewer", url: "https://github.com/o/r/pull/42#review" },
    ] });
    await f.poll();
    expect(f.notices()).toEqual([{ number: 42, repository: "o/r", watchInstance: activeWatch(f.reader, f.thread.id, 42)?.instance,
      changeKind: "changes-requested", failedCheckCount: 0, failedCheckNames: [], endReason: null,
      author: "reviewer", url: "https://github.com/o/r/pull/42#review" }]);
    await f.poll();
    expect(f.notices()).toHaveLength(1);
    const path = databasePathSchema.parse(f.database.query("PRAGMA database_list").get()).file;
    const restartedReader = openReadOnlyDatabase(path);
    try {
      const observation = activeWatch(restartedReader, f.thread.id, 42)?.baseline;
      expect(observation).toBe(activeWatch(f.reader, f.thread.id, 42)?.baseline);
      const restored = noticesRowSchema.parse(restartedReader.query("SELECT pending_notices FROM pull_request_watches").get());
      expect(pendingWatchNoticesSchema.parse(JSON.parse(restored.pending_notices))[0]).toMatchObject({
        author: "reviewer", url: "https://github.com/o/r/pull/42#review",
      });
    } finally {
      restartedReader.close(true);
    }
  });

  it("rolls back the baseline when notice persistence fails, then records the change exactly once", async () => {
    const f = await setup();
    await f.watch();
    const before = activeWatch(f.reader, f.thread.id, 42)?.baseline;
    f.change({ checks: "failed", checkFingerprint: "failed", failedNames: Array.from({ length: 20 }, (_, i) => `${i}${"x".repeat(300)}`) });
    f.database.exec("CREATE TRIGGER reject_notice BEFORE UPDATE OF pending_notices ON pull_request_watches BEGIN SELECT RAISE(ABORT, 'injected crash'); END");
    await expect(f.poll()).rejects.toThrow();
    expect(activeWatch(f.reader, f.thread.id, 42)?.baseline).toBe(before);
    expect(f.notices()).toEqual([]);
    f.database.exec("DROP TRIGGER reject_notice");
    await f.poll();
    await f.poll();
    expect(f.notices()).toHaveLength(1);
    expect(f.notices()[0]).toMatchObject({ failedCheckCount: 20, failedCheckNames: Array.from({ length: 16 }, (_, i) => `${i}${"x".repeat(300)}`.slice(0, 256)) });
  });

  it("rejects stale instances and generations and preserves terminal notices across rewatch", async () => {
    const f = await setup();
    await f.watch();
    const old = activeWatch(f.reader, f.thread.id, 42);
    if (!old?.baseline) throw new Error("Missing watch");
    f.change({ checks: "passed", checkFingerprint: "passed" });
    await f.poll();
    f.change({ checks: "pending", checkFingerprint: "pending" });
    await f.watch();
    expect(f.notices()).toHaveLength(1);
    expect(await f.writer.execute(watchWriteOperations.poll, { threadId: f.thread.id, number: 42,
      generation: f.entry.linkVersion, instance: old.instance, previous: old.baseline, observation: null, now: Date.now() })).toBeNull();
    const current = activeWatch(f.reader, f.thread.id, 42);
    if (!current?.baseline) throw new Error("Missing new watch");
    expect(await f.writer.execute(watchWriteOperations.poll, { threadId: f.thread.id, number: 42,
      generation: "stale", instance: current.instance, previous: current.baseline, observation: null, now: Date.now() })).toBeNull();
    expect(f.current()).toMatchObject({ endedReason: null, terminalNoticePending: true });
  });

  it("matches URL repositories and unwatch cancels completed terminal notices while keeping the link", async () => {
    const f = await setup();
    expect(await f.service.watch(f.thread.id, { url: "https://github.com/else/repo/pull/42" })).toEqual({ outcome: "notLinked" });
    await f.watch();
    f.change({ checks: "passed", checkFingerprint: "passed" });
    await f.poll();
    expect(await f.service.unwatch(f.thread.id, { url: "https://github.com/else/repo/pull/42" })).toEqual({ outcome: "notLinked" });
    expect(f.notices()).toHaveLength(1);
    expect(await f.service.unwatch(f.thread.id, { number: 42 })).toEqual({ outcome: "wasWatching" });
    expect(f.notices()).toEqual([]);
    expect(readLinks(f.reader, f.thread.id)).toHaveLength(1);
    expect(f.current()?.terminalNoticePending).toBe(false);
  });

  it("a merge clears pending and claimed notices across instances atomically without a wake", async () => {
    const f = await setup();
    await f.watch();
    f.change({ checks: "passed", checkFingerprint: "passed" });
    await f.poll();
    f.change({ checks: "pending", checkFingerprint: "pending" });
    await f.watch("merged");
    f.database.query("UPDATE pull_request_watches SET notice_claim = 'claimed' WHERE ended_reason IS NOT NULL").run();
    f.change({ state: "merged" });
    f.database.exec("CREATE TRIGGER reject_merge BEFORE UPDATE OF state ON thread_pull_requests WHEN NEW.state = 'merged' BEGIN SELECT RAISE(ABORT, 'injected crash'); END");
    await expect(f.poll()).rejects.toThrow();
    expect(f.current()?.endedReason).toBeNull();
    expect(f.notices()).toHaveLength(1);
    f.database.exec("DROP TRIGGER reject_merge");
    await f.poll();
    expect(f.current()).toMatchObject({ endedReason: "merged", terminalNoticePending: false });
    expect(f.notices()).toEqual([]);
    expect(f.database.query("SELECT notice_claim FROM pull_request_watches ORDER BY started_at").all()).toEqual([{ notice_claim: null }, { notice_claim: null }]);
    expect(readLinks(f.reader, f.thread.id)[0]?.state).toBe("merged");
  });

  it("unlink deletes watches and closing the thread cancels them", async () => {
    const f = await setup();
    await f.watch();
    await f.threads.complete(f.thread.id, new Date().toISOString(), new Date().toISOString());
    expect(f.current()?.endedReason).toBe("thread-closed");
    await f.funnel.unlink(f.thread.id, 42);
    expect(f.database.query("SELECT instance FROM pull_request_watches").all()).toEqual([]);
  });
});
