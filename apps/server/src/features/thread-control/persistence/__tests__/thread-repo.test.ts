import { createMockThreadPullRequest } from "@mcode/contracts/testing";
import "reflect-metadata";
import { linkThreadPullRequest } from "../../../pull-requests/links/pull-request-link-funnel.js";
import { describe, it, expect, beforeEach } from "vitest";

import type { Database } from "bun:sqlite";
import { openMemoryDatabase } from "../../../../runtime/persistence/sqlite/database.js";
import { ThreadStore as ThreadRepo, MAX_ACTIVE_WORKTREE_OWNERSHIP_PATHS } from "../thread-store.js";
import { ThreadProviderSessionStore } from "../thread-provider-session-store.js";
import { TurnSnapshotStore as TurnSnapshotRepo } from "../../../agents/turns/persistence/turn-snapshot-store.js";
import { WorkspaceStore as WorkspaceRepo } from "../../../projects/persistence/workspace-store.js";

describe("ThreadRepo has_file_changes", () => {
  let db: Database;
  let threadRepo: ThreadRepo;
  let workspaceId: string;

  beforeEach(() => {
    db = openMemoryDatabase();


    threadRepo = new ThreadRepo(db);
    const workspaceRepo = new WorkspaceRepo(db);
    const ws = workspaceRepo.create("test-ws", "/tmp/ws", false);
    workspaceId = ws.id;
  });

  it("creates a thread with has_file_changes = false by default", () => {
    const t = threadRepo.create(workspaceId, "t", "direct", "main");
    expect(t.has_file_changes).toBe(false);
    const reloaded = threadRepo.findById(t.id);
    expect(reloaded?.has_file_changes).toBe(false);
  });

  it("rowToThread coerces 1 to true and 0 to false", () => {
    const t = threadRepo.create(workspaceId, "t", "direct", "main");
    db.prepare("UPDATE threads SET has_file_changes = 1 WHERE id = ?").run(t.id);
    const reloaded = threadRepo.findById(t.id);
    expect(reloaded?.has_file_changes).toBe(true);

    db.prepare("UPDATE threads SET has_file_changes = 0 WHERE id = ?").run(t.id);
    const reloaded2 = threadRepo.findById(t.id);
    expect(reloaded2?.has_file_changes).toBe(false);
  });
});

describe("ThreadRepo active worktree ownership paths", () => {
  it("caps retained sibling paths and reports truncation", () => {
    const db = openMemoryDatabase();
    const workspaceRepo = new WorkspaceRepo(db);
    const threadRepo = new ThreadRepo(db);
    const workspace = workspaceRepo.create("bounded", "/tmp/bounded", true);
    const source = threadRepo.create(
      workspace.id,
      "source",
      "worktree",
      "feature/source",
    );
    threadRepo.updateWorktreePath(source.id, "/tmp/worktrees/source");
    const now = new Date().toISOString();
    const insert = db.prepare(
      `INSERT INTO threads
        (id, workspace_id, title, branch, mode, status, worktree_path, worktree_managed, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'worktree', 'active', ?, 0, ?, ?)`,
    );
    db.transaction(() => {
      for (let index = 0; index <= MAX_ACTIVE_WORKTREE_OWNERSHIP_PATHS; index++) {
        insert.run(
          `sibling-${index}`,
          workspace.id,
          `Sibling ${index}`,
          `feature/${index}`,
          `/tmp/worktrees/${index}`,
          now,
          now,
        );
      }
    })();

    const paths = threadRepo.listActiveSiblingWorktreePaths(source.id);

    expect(paths.paths).toHaveLength(MAX_ACTIVE_WORKTREE_OWNERSHIP_PATHS);
    expect(paths.truncated).toBe(true);
    db.close();
  });
});

describe("ThreadRepo worktree path cleanup ownership", () => {
  it("rejects worktree path changes after cleanup owns a thread", () => {
    const db = openMemoryDatabase();
    const workspace = new WorkspaceRepo(db).create("cleanup", "/tmp/cleanup", true);
    const threadRepo = new ThreadRepo(db);
    const deletedThread = threadRepo.create(workspace.id, "deleted", "worktree", "feature/deleted");
    const runningThread = threadRepo.create(workspace.id, "running", "worktree", "feature/running");
    const deletedPath = "/tmp/worktrees/deleted";
    const runningPath = "/tmp/worktrees/running";

    expect(threadRepo.updateWorktreePath(deletedThread.id, deletedPath)).toBe(true);
    expect(threadRepo.updateWorktreePath(runningThread.id, runningPath)).toBe(true);
    threadRepo.softDelete(deletedThread.id);
    db.prepare("UPDATE threads SET cleanup_state = 'running' WHERE id = ?").run(runningThread.id);

    expect(threadRepo.updateWorktreePath(deletedThread.id, "/tmp/worktrees/new-deleted")).toBe(false);
    expect(threadRepo.clearWorktreePath(deletedThread.id)).toBe(false);
    expect(threadRepo.updateWorktreePath(runningThread.id, "/tmp/worktrees/new-running")).toBe(false);
    expect(threadRepo.clearWorktreePath(runningThread.id)).toBe(false);
    expect(threadRepo.findById(deletedThread.id)?.worktree_path).toBe(deletedPath);
    expect(threadRepo.findById(runningThread.id)?.worktree_path).toBe(runningPath);
    db.close();
  });
});

describe("ThreadRepo.updateCheckoutToNamedBranch", () => {
  let threadRepo: ThreadRepo;
  let workspaceId: string;

  beforeEach(() => {
    const db = openMemoryDatabase();


    threadRepo = new ThreadRepo(db);
    const workspaceRepo = new WorkspaceRepo(db);
    const ws = workspaceRepo.create("test-ws", "/tmp/ws", false);
    workspaceId = ws.id;
  });

  it("preserves base_branch when a branchless checkout becomes a named branch", () => {
    const thread = threadRepo.create(
      workspaceId,
      "branchless",
      "worktree",
      "release",
      true,
      "claude",
      undefined,
      "branchless",
      "release",
    );

    const updated = threadRepo.updateCheckoutToNamedBranch(thread.id, "feat/named");

    expect(updated?.thread.checkout_state).toBe("named");
    expect(updated?.thread.branch).toBe("feat/named");
    expect(updated?.thread.base_branch).toBe("release");
    expect(threadRepo.findById(thread.id)?.base_branch).toBe("release");
  });
});

describe("ThreadRepo.updateCheckoutFromHead", () => {
  let threadRepo: ThreadRepo;
  let db: Database;
  let workspaceId: string;

  beforeEach(() => {
    db = openMemoryDatabase();


    threadRepo = new ThreadRepo(db);
    const workspaceRepo = new WorkspaceRepo(db);
    const ws = workspaceRepo.create("test-ws", "/tmp/ws", false);
    workspaceId = ws.id;
  });

  it("promotes a branchless checkout to a named branch, preserves base_branch, and preserves linked PRs", () => {
    const thread = threadRepo.create(workspaceId, "t", "worktree", "release", true, "claude", undefined, "branchless", "release");
    linkThreadPullRequest(db, thread.id, createMockThreadPullRequest({ number: 12, url: "https://github.com/o/r/pull/12" }), "manual");

    const result = threadRepo.updateCheckoutFromHead(thread.id, "feat/new", "named", null, null);

    expect(result?.changed).toBe(true);
    expect(result?.thread).toMatchObject({
      branch: "feat/new",
      checkout_state: "named",
      base_branch: "release",
      pull_requests: [expect.objectContaining({ number: 12 })],
    });
  });

  it("updates a named checkout to another named branch", () => {
    const thread = threadRepo.create(workspaceId, "t", "worktree", "feat/old");

    const result = threadRepo.updateCheckoutFromHead(thread.id, "feat/new", "named", null, null);

    expect(result?.changed).toBe(true);
    expect(result?.thread.branch).toBe("feat/new");
    expect(result?.thread.checkout_state).toBe("named");
  });

  it("updates a named checkout to detached HEAD with previous branch as base", () => {
    const thread = threadRepo.create(workspaceId, "t", "worktree", "feat/base");

    const result = threadRepo.updateCheckoutFromHead(thread.id, "HEAD", "branchless", "feat/base", null);

    expect(result?.changed).toBe(true);
    expect(result?.thread).toMatchObject({
      branch: "HEAD",
      checkout_state: "branchless",
      base_branch: "feat/base",
    });
  });

  it("does not clear PR metadata when checkout branch and state are unchanged", () => {
    const thread = threadRepo.create(workspaceId, "t", "worktree", "feat/same");
    linkThreadPullRequest(db, thread.id, createMockThreadPullRequest({ number: 34, url: "https://github.com/o/r/pull/34" }), "manual");

    const result = threadRepo.updateCheckoutFromHead(thread.id, "feat/same", "named", null, null);

    expect(result?.changed).toBe(false);
    expect(result?.thread.pull_requests[0]?.number).toBe(34);
    expect(result?.thread.pull_requests[0]?.state).toBe("open");
  });

  it("reports a detached HEAD that moved to another commit and keeps the PR metadata", () => {
    const thread = threadRepo.create(workspaceId, "t", "worktree", "release", true, "claude", undefined, "branchless", "release");
    threadRepo.updateCheckoutFromHead(thread.id, "HEAD", "branchless", "release", "aaaaaaa");
    linkThreadPullRequest(db, thread.id, createMockThreadPullRequest({ number: 56, url: "https://github.com/o/r/pull/56" }), "manual");

    const result = threadRepo.updateCheckoutFromHead(thread.id, "HEAD", "branchless", "release", "bbbbbbb");

    expect(result?.changed).toBe(true);
    expect(result?.thread).toMatchObject({ head_sha: "bbbbbbb", pull_requests: [createMockThreadPullRequest({ number: 56, state: "open", url: "https://github.com/o/r/pull/56" })] });
  });

  it("does not report a detached HEAD that stayed on the same commit", () => {
    const thread = threadRepo.create(workspaceId, "t", "worktree", "release", true, "claude", undefined, "branchless", "release");
    threadRepo.updateCheckoutFromHead(thread.id, "HEAD", "branchless", "release", "aaaaaaa");

    const result = threadRepo.updateCheckoutFromHead(thread.id, "HEAD", "branchless", "release", "aaaaaaa");

    expect(result?.changed).toBe(false);
  });

  it("drops the commit hash once the checkout is back on a named branch", () => {
    const thread = threadRepo.create(workspaceId, "t", "worktree", "release", true, "claude", undefined, "branchless", "release");
    threadRepo.updateCheckoutFromHead(thread.id, "HEAD", "branchless", "release", "aaaaaaa");

    const result = threadRepo.updateCheckoutFromHead(thread.id, "feat/new", "named", null, null);

    expect(result?.thread.head_sha).toBeNull();
  });
});

describe("ThreadRepo canonical child retention", () => {
  it("preserves active user-visible descendants but deletes active canonical children", () => {
    const db = openMemoryDatabase();
    const workspaceRepo = new WorkspaceRepo(db);
    const threadRepo = new ThreadRepo(db);
    const workspace = workspaceRepo.create("active-child-retention", "/tmp/active-child-retention", false);
    const parent = threadRepo.create(workspace.id, "parent", "direct", "main");
    const userVisibleChild = threadRepo.create(workspace.id, "user-visible child", "direct", "main");
    const canonicalChild = threadRepo.create(workspace.id, "Sub-agent", "direct", "main");
    db.prepare("UPDATE threads SET parent_thread_id = ? WHERE id IN (?, ?)")
      .run(parent.id, userVisibleChild.id, canonicalChild.id);
    const now = new Date().toISOString();
    const insertCanonicalThread = db.prepare(`
      INSERT INTO canonical_agent_threads (
        id, workspace_id, parent_thread_id, root_thread_id, owning_parent_thread_id,
        provider_id, provider_identities_json, activity_state, conversation_revision,
        roster_revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'codex', '[]', 'Idle', 1, 0, ?, ?)
    `);
    insertCanonicalThread.run(parent.id, workspace.id, null, parent.id, null, now, now);
    insertCanonicalThread.run(
      canonicalChild.id,
      workspace.id,
      parent.id,
      parent.id,
      parent.id,
      now,
      now,
    );
    db.prepare(`
      INSERT INTO canonical_agent_turns (
        id, thread_id, execution_id, status, trigger_json, permission_mode,
        provider_identities_json, started_at, ended_at, created_at, updated_at
      ) VALUES ('active-child-turn', ?, 'child-execution', 'Completed', '{"kind":"child"}', 'full', '[]', ?, ?, ?, ?)
    `).run(canonicalChild.id, now, now, now, now);
    db.prepare(`
      INSERT INTO canonical_agent_items (
        id, thread_id, turn_id, kind, provider_identities_json, payload_json, created_at, updated_at
      ) VALUES ('active-child-item', ?, 'active-child-turn', 'message', '[]', '{"projection":"message"}', ?, ?)
    `).run(canonicalChild.id, now, now);
    db.prepare(`
      INSERT INTO canonical_collaboration_actions (
        id, kind, source_thread_id, source_turn_id, source_item_id, target_thread_id,
        status, delivery_unknown, provider_identities_json, created_at, updated_at
      ) VALUES ('active-child-action', 'delegate', ?, 'parent-turn', 'parent-item', ?, 'Dispatched', 0, '[]', ?, ?)
    `).run(parent.id, canonicalChild.id, now, now);

    expect(threadRepo.hardDelete(parent.id, { preserveActiveDescendants: true })).toBe(true);
    expect(threadRepo.findById(userVisibleChild.id)).toMatchObject({
      parent_thread_id: null,
      forked_from_message_id: null,
    });
    expect(threadRepo.findById(canonicalChild.id)).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS count FROM canonical_agent_turns WHERE id = 'active-child-turn'").get())
      .toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM canonical_agent_items WHERE id = 'active-child-item'").get())
      .toEqual({ count: 0 });
    db.close();
  });

  it("hard-deletes canonical descendants and their collaboration records with the parent", () => {
    const db = openMemoryDatabase();
    const workspaceRepo = new WorkspaceRepo(db);
    const threadRepo = new ThreadRepo(db);
    const workspace = workspaceRepo.create("child-retention", "/tmp/child-retention", false);
    const parent = threadRepo.create(workspace.id, "parent", "direct", "main");
    const child = threadRepo.create(workspace.id, "child", "direct", "main");
    db.prepare("UPDATE threads SET parent_thread_id = ? WHERE id = ?").run(parent.id, child.id);
    const now = new Date().toISOString();
    const insertCanonicalThread = db.prepare(`
      INSERT INTO canonical_agent_threads (
        id, workspace_id, parent_thread_id, root_thread_id, owning_parent_thread_id,
        provider_id, provider_identities_json, activity_state, conversation_revision,
        roster_revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'codex', '[]', 'Idle', 1, 1, ?, ?)
    `);
    insertCanonicalThread.run(parent.id, workspace.id, null, parent.id, null, now, now);
    insertCanonicalThread.run(child.id, workspace.id, parent.id, parent.id, parent.id, now, now);
    db.prepare(`
      INSERT INTO canonical_agent_turns (
        id, thread_id, execution_id, status, trigger_json, permission_mode,
        provider_identities_json, started_at, ended_at, created_at, updated_at
      ) VALUES ('child-turn', ?, 'child-execution', 'Completed', '{"kind":"child"}', 'full', '[]', ?, ?, ?, ?)
    `).run(child.id, now, now, now, now);
    db.prepare(`
      INSERT INTO canonical_agent_items (
        id, thread_id, turn_id, kind, provider_identities_json, payload_json, created_at, updated_at
      ) VALUES ('child-item', ?, 'child-turn', 'message', '[]', '{"projection":"message"}', ?, ?)
    `).run(child.id, now, now);
    db.prepare(`
      INSERT INTO canonical_collaboration_actions (
        id, kind, source_thread_id, source_turn_id, source_item_id, target_thread_id,
        status, delivery_unknown, provider_identities_json, created_at, updated_at
      ) VALUES ('child-action', 'delegate', ?, 'child-turn', 'child-item', ?, 'Acknowledged', 0, '[]', ?, ?)
    `).run(parent.id, child.id, now, now);

    expect(threadRepo.hardDelete(parent.id)).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS count FROM canonical_agent_threads WHERE id = ?").get(child.id))
      .toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM canonical_agent_turns WHERE id = 'child-turn'").get())
      .toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM canonical_agent_items WHERE id = 'child-item'").get())
      .toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM canonical_collaboration_actions WHERE id = 'child-action'").get())
      .toEqual({ count: 0 });
    expect(threadRepo.findById(child.id)).toBeNull();
    db.close();
  });

  it("hard-deletes retained legacy descendants and their message history with the parent", () => {
    // Regression: retained legacy children have no canonical row, but remain owned by the parent.
    const db = openMemoryDatabase();
    const workspaceRepo = new WorkspaceRepo(db);
    const threadRepo = new ThreadRepo(db);
    const workspace = workspaceRepo.create("legacy-child-delete", "/tmp/legacy-child-delete", false);
    const parent = threadRepo.create(workspace.id, "parent", "direct", "main");
    const child = threadRepo.create(workspace.id, "legacy child", "direct", "main");
    db.prepare("UPDATE threads SET parent_thread_id = ? WHERE id = ?").run(parent.id, child.id);
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO messages (id, thread_id, role, content, timestamp, sequence) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("legacy-child-message", child.id, "assistant", "retained legacy history", now, 1);
    db.prepare(
      "INSERT INTO turn_snapshots (id, message_id, thread_id, ref_before, ref_after, files_changed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("legacy-child-snapshot", "legacy-child-message", child.id, "before", "after", "[]", now);

    expect(threadRepo.hardDelete(parent.id)).toBe(true);
    expect(threadRepo.findById(child.id)).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS count FROM messages WHERE id = ?").get("legacy-child-message"))
      .toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM turn_snapshots WHERE id = ?").get("legacy-child-snapshot"))
      .toEqual({ count: 0 });
    db.close();
  });

  it("soft-deletes a parent without removing normal or canonical child history", () => {
    const db = openMemoryDatabase();
    const workspaceRepo = new WorkspaceRepo(db);
    const threadRepo = new ThreadRepo(db);
    const workspace = workspaceRepo.create("child-archive", "/tmp/child-archive", false);
    const parent = threadRepo.create(workspace.id, "parent", "direct", "main");
    const child = threadRepo.create(workspace.id, "child", "direct", "main");
    db.prepare("UPDATE threads SET parent_thread_id = ? WHERE id = ?").run(parent.id, child.id);
    const now = new Date().toISOString();
    const insertCanonicalThread = db.prepare(`
      INSERT INTO canonical_agent_threads (
        id, workspace_id, parent_thread_id, root_thread_id, owning_parent_thread_id,
        provider_id, provider_identities_json, activity_state, conversation_revision,
        roster_revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'codex', '[]', 'Idle', 1, 0, ?, ?)
    `);
    insertCanonicalThread.run(parent.id, workspace.id, null, parent.id, null, now, now);
    insertCanonicalThread.run(child.id, workspace.id, parent.id, parent.id, parent.id, now, now);
    db.prepare(`
      INSERT INTO canonical_agent_turns (
        id, thread_id, execution_id, status, trigger_json, permission_mode,
        provider_identities_json, started_at, ended_at, created_at, updated_at
      ) VALUES ('archived-child-turn', ?, 'archived-child-execution', 'Completed', '{"kind":"child"}', 'full', '[]', ?, ?, ?, ?)
    `).run(child.id, now, now, now, now);
    db.prepare(`
      INSERT INTO canonical_agent_items (
        id, thread_id, turn_id, kind, provider_identities_json, payload_json, created_at, updated_at
      ) VALUES ('archived-child-item', ?, 'archived-child-turn', 'message', '[]', '{"projection":"message"}', ?, ?)
    `).run(child.id, now, now);

    expect(threadRepo.softDelete(parent.id)).toBe(true);
    expect(threadRepo.findById(child.id)).not.toBeNull();
    expect(db.prepare("SELECT status, deleted_at FROM threads WHERE id = ?").get(parent.id))
      .toMatchObject({ status: "deleted" });
    expect(db.prepare("SELECT COUNT(*) AS count FROM canonical_agent_items WHERE thread_id = ?")
      .get(child.id)).toEqual({ count: 1 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM canonical_agent_threads WHERE id = ?")
      .get(child.id)).toEqual({ count: 1 });
    db.close();
  });

  it("hard-deletes every nested descendant across bounded child batches", () => {
    // Regression: a bounded delete must not leave descendants beyond its batch or at a nested depth.
    const db = openMemoryDatabase();
    const workspaceRepo = new WorkspaceRepo(db);
    const threadRepo = new ThreadRepo(db);
    const workspace = workspaceRepo.create("child-delete-batches", "/tmp/child-delete-batches", false);
    const parent = threadRepo.create(workspace.id, "parent", "direct", "main");
    const now = new Date().toISOString();
    const insertCanonicalThread = db.prepare(`
      INSERT INTO canonical_agent_threads (
        id, workspace_id, parent_thread_id, root_thread_id, owning_parent_thread_id,
        provider_id, provider_identities_json, activity_state, conversation_revision,
        roster_revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'codex', '[]', 'Idle', 1, 0, ?, ?)
    `);
    insertCanonicalThread.run(parent.id, workspace.id, null, parent.id, null, now, now);
    for (let index = 0; index < 70; index += 1) {
      const child = threadRepo.create(workspace.id, `child-${index}`, "direct", "main");
      db.prepare("UPDATE threads SET parent_thread_id = ? WHERE id = ?").run(parent.id, child.id);
      insertCanonicalThread.run(child.id, workspace.id, parent.id, parent.id, parent.id, now, now);
      if (index < 3) {
        const grandchild = threadRepo.create(workspace.id, `grandchild-${index}`, "direct", "main");
        db.prepare("UPDATE threads SET parent_thread_id = ? WHERE id = ?").run(child.id, grandchild.id);
        insertCanonicalThread.run(grandchild.id, workspace.id, child.id, parent.id, parent.id, now, now);
      }
    }

    expect(threadRepo.hardDelete(parent.id)).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS count FROM threads WHERE workspace_id = ?").get(workspace.id))
      .toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM canonical_agent_threads WHERE workspace_id = ?")
      .get(workspace.id)).toEqual({ count: 0 });
    db.close();
  });
});

describe("ThreadRepo.search", () => {
  let db: Database;
  let threadRepo: ThreadRepo;
  let workspaceRepo: WorkspaceRepo;

  beforeEach(() => {
    db = openMemoryDatabase();


    threadRepo = new ThreadRepo(db);
    workspaceRepo = new WorkspaceRepo(db);
  });

  it.each([
    ["title", "audit cache"],
    ["project name", "Caravan"],
    ["project path", "client-app"],
    ["provider", "codex"],
    ["branch", "sidebar-polish"],
    ["worktree path", "quiet-lantern"],
  ])("matches a term present only in %s", (_field, query) => {
    const workspace = workspaceRepo.create("Caravan", "/src/client-app", true);
    const thread = threadRepo.create(
      workspace.id,
      "Audit cache",
      "worktree",
      "feature/sidebar-polish",
      true,
      "codex",
    );
    threadRepo.updateWorktreePath(thread.id, "/worktrees/quiet-lantern");

    expect(threadRepo.search({ query }).threads.map((item) => item.id)).toEqual([thread.id]);
  });

  it("treats SQL wildcard characters as literal search text", () => {
    const workspace = workspaceRepo.create("percent_100%", "/src/literal", true);
    const matching = threadRepo.create(workspace.id, "Literal marker", "direct", "main");
    const otherWorkspace = workspaceRepo.create("plain", "/src/plain", true);
    threadRepo.create(otherWorkspace.id, "Other", "direct", "main");

    expect(threadRepo.search({ query: "_100%" }).threads.map((item) => item.id)).toEqual([
      matching.id,
    ]);
  });

  it("filters search results to the owning external integration", () => {
    const workspace = workspaceRepo.create("owned", "/src/owned", true);
    const owned = threadRepo.create(workspace.id, "Owned", "direct", "main");
    const otherOwned = threadRepo.create(workspace.id, "Other", "direct", "main");
    const unowned = threadRepo.create(workspace.id, "Unowned", "direct", "main");
    threadRepo.updateExternalCreator(owned.id, "integration-a");
    threadRepo.updateExternalCreator(otherOwned.id, "integration-b");

    expect(threadRepo.search({ query: "", createdByIntegrationId: "integration-a" }).threads.map((item) => item.id)).toEqual([
      owned.id,
    ]);
    expect(threadRepo.findById(owned.id, { createdByIntegrationId: "integration-b" })).toBeNull();
    expect(threadRepo.findById(unowned.id, { createdByIntegrationId: "integration-a" })).toBeNull();
  });
});

describe("Migration 019 backfill", () => {
  it("backfills has_file_changes = 1 for threads with non-empty file changes in any snapshot", () => {
    const db = openMemoryDatabase();


    const threadRepo = new ThreadRepo(db);
    const snapshotRepo = new TurnSnapshotRepo(db);
    const workspaceRepo = new WorkspaceRepo(db);
    const ws = workspaceRepo.create("test-ws", "/tmp/ws", false);

    const tWithChanges = threadRepo.create(ws.id, "with", "direct", "main");
    const tEmptySnaps = threadRepo.create(ws.id, "empty", "direct", "main");
    const tNoSnaps = threadRepo.create(ws.id, "none", "direct", "main");

    // Disable FK checks for snapshot inserts: message_id references messages(id)
    // but the test uses fabricated IDs — only the backfill SQL correctness matters here.
    db.run("PRAGMA foreign_keys = OFF");
    snapshotRepo.create({
      messageId: "m1",
      threadId: tWithChanges.id,
      refBefore: "abc",
      refAfter: "def",
      filesChanged: ["src/a.ts"],
      worktreePath: null,
    });
    snapshotRepo.create({
      messageId: "m2",
      threadId: tEmptySnaps.id,
      refBefore: "abc",
      refAfter: "def",
      filesChanged: [],
      worktreePath: null,
    });
    db.run("PRAGMA foreign_keys = ON");

    // Reset the flag to 0 to simulate pre-migration state, then re-run the backfill SQL.
    db.prepare("UPDATE threads SET has_file_changes = 0").run();
    db.prepare(
      `UPDATE threads
       SET has_file_changes = 1
       WHERE id IN (
         SELECT DISTINCT thread_id
         FROM turn_snapshots
         WHERE json_array_length(files_changed) > 0
       )`,
    ).run();

    expect(threadRepo.findById(tWithChanges.id)?.has_file_changes).toBe(true);
    expect(threadRepo.findById(tEmptySnaps.id)?.has_file_changes).toBe(false);
    expect(threadRepo.findById(tNoSnaps.id)?.has_file_changes).toBe(false);
  });
});

describe("ThreadRepo per-provider sessions", () => {
  let db: Database;
  let threadRepo: ThreadRepo;
  let sessions: ThreadProviderSessionStore;
  let threadId: string;

  function legacySessionId(): string | null {
    return threadRepo.findById(threadId)?.sdk_session_id ?? null;
  }

  beforeEach(() => {
    db = openMemoryDatabase();
    threadRepo = new ThreadRepo(db);
    sessions = new ThreadProviderSessionStore(db);
    const workspace = new WorkspaceRepo(db).create("sessions-ws", "/tmp/sessions-ws", false);
    threadId = threadRepo.create(workspace.id, "t", "direct", "main").id;
    threadRepo.updateProvider(threadId, "claude");
  });

  it("writes the row under the reported provider and leaves the active provider's session alone", () => {
    threadRepo.updateSdkSessionId(threadId, "claude", "claude-session");

    threadRepo.updateSdkSessionId(threadId, "codex", "codex-session");

    expect(legacySessionId()).toBe("claude-session");
    expect(sessions.find(threadId, "claude")?.sessionId).toBe("claude-session");
    expect(sessions.find(threadId, "codex")).toMatchObject({ sessionId: "codex-session", lastSeenSequence: 0 });
  });

  it("mirrors a cursor into the legacy column only for the provider that owns the thread", () => {
    threadRepo.updateSdkSessionId(threadId, "claude", "claude-session");
    expect(legacySessionId()).toBe("claude-session");

    threadRepo.updateProvider(threadId, "codex");
    threadRepo.updateSdkSessionId(threadId, "codex", "codex-session");
    expect(legacySessionId()).toBe("codex-session");
  });

  it("clearing one provider removes only its row, and the legacy column only when it owns the thread", () => {
    threadRepo.updateSdkSessionId(threadId, "claude", "claude-session");
    threadRepo.updateSdkSessionId(threadId, "codex", "codex-session");

    threadRepo.clearSdkSessionId(threadId, "codex");
    expect(sessions.find(threadId, "codex")).toBeNull();
    expect(sessions.find(threadId, "claude")?.sessionId).toBe("claude-session");
    expect(legacySessionId()).toBe("claude-session");

    threadRepo.clearSdkSessionId(threadId, "claude");
    expect(sessions.find(threadId, "claude")).toBeNull();
    expect(legacySessionId()).toBeNull();
  });

  it("reports false for a thread that does not exist", () => {
    expect(threadRepo.updateSdkSessionId("missing", "claude", "s")).toBe(false);
    expect(threadRepo.clearSdkSessionId("missing", "claude")).toBe(false);
  });

  it("keeps the watermark when the same session id is reported again", () => {
    threadRepo.updateSdkSessionId(threadId, "claude", "claude-session");
    sessions.markSeen(threadId, "claude", "claude-session", 4);

    threadRepo.updateSdkSessionId(threadId, "claude", "claude-session");

    expect(sessions.find(threadId, "claude")?.lastSeenSequence).toBe(4);
  });

  it("restarts the watermark at 0 when the provider reports a new session", () => {
    threadRepo.updateSdkSessionId(threadId, "claude", "first");
    sessions.markSeen(threadId, "claude", "first", 4);

    threadRepo.updateSdkSessionId(threadId, "claude", "second");

    expect(sessions.find(threadId, "claude")).toMatchObject({ sessionId: "second", lastSeenSequence: 0 });
  });

  it("clears the active session when the provider changes but keeps the old provider's row", () => {
    threadRepo.updateSdkSessionId(threadId, "claude", "claude-session");

    threadRepo.updateSettings(threadId, { provider: "codex" });

    expect(legacySessionId()).toBeNull();
    expect(sessions.find(threadId, "claude")?.sessionId).toBe("claude-session");
  });

  it("clears the active session when updateProvider changes the provider", () => {
    threadRepo.updateSdkSessionId(threadId, "claude", "claude-session");

    threadRepo.updateProvider(threadId, "codex");

    expect(legacySessionId()).toBeNull();
  });

  it("keeps the active session when a settings write names the provider it already has", () => {
    threadRepo.updateSdkSessionId(threadId, "claude", "claude-session");

    threadRepo.updateSettings(threadId, { provider: "claude", model: "opus" });

    expect(legacySessionId()).toBe("claude-session");
  });

  it("markSeen only moves forward", () => {
    threadRepo.updateSdkSessionId(threadId, "claude", "claude-session");

    sessions.markSeen(threadId, "claude", "claude-session", 5);
    sessions.markSeen(threadId, "claude", "claude-session", 3);

    expect(sessions.find(threadId, "claude")?.lastSeenSequence).toBe(5);
  });

  it("markSeen ignores a provider without a row and a row that names another session", () => {
    threadRepo.updateSdkSessionId(threadId, "claude", "claude-session");

    sessions.markSeen(threadId, "codex", "claude-session", 5);
    sessions.markSeen(threadId, "claude", "some-other-session", 5);

    expect(sessions.find(threadId, "codex")).toBeNull();
    expect(sessions.find(threadId, "claude")?.lastSeenSequence).toBe(0);
  });

  it("removes a thread's provider sessions when the thread is hard-deleted", () => {
    threadRepo.updateSdkSessionId(threadId, "claude", "claude-session");
    threadRepo.updateSdkSessionId(threadId, "codex", "codex-session");

    threadRepo.hardDelete(threadId);

    expect(sessions.listForThread(threadId)).toEqual([]);
  });

  describe("commitProviderSwitch", () => {
    const HANDOFF_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

    it("moves the thread to the target and points the legacy column at the target's own session", async () => {
      threadRepo.updateSdkSessionId(threadId, "claude", "claude-session");
      threadRepo.updateSdkSessionId(threadId, "codex", "codex-session");

      await threadRepo.commitProviderSwitch(threadId, { provider: "codex", model: "gpt-5", reasoning_level: "high" }, null, "claude", HANDOFF_ID);

      const thread = threadRepo.findById(threadId);
      expect(thread).toMatchObject({ provider: "codex", model: "gpt-5", reasoning_level: "high", sdk_session_id: "codex-session" });
      expect(sessions.find(threadId, "claude")?.sessionId).toBe("claude-session");
    });

    it("leaves the legacy column empty when the only target row is the stale session a fresh start replaces", async () => {
      threadRepo.updateSdkSessionId(threadId, "claude", "claude-session");
      threadRepo.updateSdkSessionId(threadId, "codex", "stale-codex-session");

      await threadRepo.commitProviderSwitch(threadId, { provider: "codex", model: "gpt-5" }, "stale-codex-session", "claude", HANDOFF_ID);

      expect(legacySessionId()).toBeNull();
    });

    it("adopts a fresh session the target reported before the commit", async () => {
      threadRepo.updateSdkSessionId(threadId, "claude", "claude-session");
      threadRepo.updateSdkSessionId(threadId, "codex", "stale-codex-session");
      threadRepo.updateSdkSessionId(threadId, "codex", "new-codex-session");

      await threadRepo.commitProviderSwitch(threadId, { provider: "codex", model: "gpt-5" }, "stale-codex-session", "claude", HANDOFF_ID);

      expect(legacySessionId()).toBe("new-codex-session");
    });
  });

  describe("resolve", () => {
    it("returns the legacy column for the active provider, with the row's watermark when it names the same session", () => {
      threadRepo.updateSdkSessionId(threadId, "claude", "claude-session");
      sessions.markSeen(threadId, "claude", "claude-session", 6);

      expect(sessions.resolve(threadId, "claude")).toEqual({ sessionId: "claude-session", lastSeenSequence: 6 });
    });

    it("lets the legacy column win and reports unknown coverage when the row names a different session", () => {
      threadRepo.updateSdkSessionId(threadId, "claude", "claude-session");
      sessions.markSeen(threadId, "claude", "claude-session", 6);
      db.prepare("UPDATE threads SET sdk_session_id = 'rewritten-by-older-build' WHERE id = ?").run(threadId);

      expect(sessions.resolve(threadId, "claude")).toEqual({ sessionId: "rewritten-by-older-build", lastSeenSequence: 0 });
    });

    it("has no active session when the legacy column is empty, even if a row remains", () => {
      threadRepo.updateSdkSessionId(threadId, "claude", "claude-session");
      db.prepare("UPDATE threads SET sdk_session_id = NULL WHERE id = ?").run(threadId);

      expect(sessions.resolve(threadId, "claude")).toBeNull();
    });

    it("returns the row for a provider that does not own the thread", () => {
      threadRepo.updateSdkSessionId(threadId, "codex", "codex-session");
      sessions.markSeen(threadId, "codex", "codex-session", 2);

      expect(sessions.resolve(threadId, "codex")).toEqual({ sessionId: "codex-session", lastSeenSequence: 2 });
      expect(sessions.resolve(threadId, "cursor")).toBeNull();
    });
  });
});
