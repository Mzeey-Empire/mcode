import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openMemoryDatabase } from "../../../../runtime/persistence/sqlite/database.js";
import { WorkspaceStore } from "../../../projects/persistence/workspace-store.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { createThreadPersistenceTestRuntime } from "../../testing/thread-persistence-test-runtime.js";
import * as push from "../../../../application/transport/push.js";
import { ThreadRepo } from "../thread-repo.js";
import { ThreadStore } from "../thread-store.js";

afterEach(() => vi.restoreAllMocks());

it("replaces only the unchanged seed title", () => {
  const db = openMemoryDatabase();
  try {
    const workspace = new WorkspaceStore(db).create("Fixture", "/fixture");
    const threads = new ThreadStore(db);
    const thread = threads.create(workspace.id, "Seed", "direct", "main");
    expect(threads.replaceTitleIfUnchanged(thread.id, "Seed", "Generated title")).toBe(true);
    expect(threads.findById(thread.id)?.title).toBe("Generated title");
    threads.updateTitle(thread.id, "User title");
    expect(threads.replaceTitleIfUnchanged(thread.id, "Seed", "Late title")).toBe(false);
    expect(threads.findById(thread.id)?.title).toBe("User title");
    expect(threads.replaceTitleIfUnchanged("missing", "Seed", "Generated title")).toBe(false);
  } finally {
    db.close(true);
  }
});

it.runIf(process.platform === "win32")("finds another thread at a Windows worktree with non-ASCII capitals", async () => {
  const db = openMemoryDatabase();
  try {
    const workspace = new WorkspaceStore(db).create("Fixture", "C:/Users/Élodie/repo");
    const threads = new ThreadStore(db);
    const moving = threads.create(workspace.id, "Moving thread", "direct", "main");
    const other = threads.create(workspace.id, "Other thread", "worktree", "main");
    threads.updateWorktreePath(other.id, "C:\\Users\\Élodie\\repo\\checkout\\");

    expect(await threads.hasOtherThreadAtWorktree(moving.id, "c:/users/élodie/REPO/checkout")).toBe(true);
    expect(await threads.hasOtherThreadAtWorktree(moving.id, "c:/users/élodie/repo/different")).toBe(false);
    expect(await threads.hasOtherThreadAtWorktree(other.id, "c:/users/élodie/repo/checkout")).toBe(false);
  } finally {
    db.close(true);
  }
});

it("recognizes shared real directories without matching unrelated paths or the same thread", async () => {
  const root = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "thread-path-"));
  const db = openMemoryDatabase();
  try {
    const checkout = NodePath.join(root, "Élodie checkout");
    const unrelated = NodePath.join(root, "unrelated");
    await NodeFSPromises.mkdir(checkout);
    await NodeFSPromises.mkdir(unrelated);
    const workspace = new WorkspaceStore(db).create("Fixture", root);
    const threads = new ThreadStore(db);
    const moving = threads.create(workspace.id, "Moving", "direct", "main");
    const other = threads.create(workspace.id, "Other", "worktree", "feature");
    threads.updateWorktreePath(other.id, checkout);
    const spelling = process.platform === "win32"
      ? `\\\\?\\${checkout.toUpperCase()}\\`
      : `${checkout}/child/..`;
    expect(await threads.hasOtherThreadAtWorktree(moving.id, spelling)).toBe(true);
    expect(await threads.hasOtherThreadAtWorktree(moving.id, unrelated)).toBe(false);
    expect(await threads.hasOtherThreadAtWorktree(other.id, spelling)).toBe(false);
  } finally {
    db.close(true);
    await NodeFSPromises.rm(root, { recursive: true, force: true });
  }
});

describe("whole thread index", () => {
  it("hides unrepaired links from thread reads while retaining identified links", () => {
    const db = openMemoryDatabase();
    try {
      const workspace = new WorkspaceStore(db).create("Repair", "/fixture");
      const threads = new ThreadStore(db);
      const thread = threads.create(workspace.id, "Pending repair", "direct", "main");
      db.query(`INSERT INTO thread_pull_requests (thread_id, number, state, observed_at, repository, link_generation, source, url)
        VALUES (?, 42, 'unresolved', 'now', 'o/r', 1, 'imported', 'https://github.com/o/r/pull/42'),
          (?, 43, 'open', 'now', 'o/r', 2, 'manual', 'https://github.com/o/r/pull/43')`)
        .run(thread.id, thread.id);
      // Retained rows predate the trigger that rejects new links without an identity.
      db.query("UPDATE thread_pull_requests SET repository = NULL WHERE thread_id = ? AND number = 42").run(thread.id);

      expect(threads.findById(thread.id)?.pull_requests.map((link) => link.number)).toEqual([43]);
      expect(threads.listAll()[0]?.pull_requests.map((link) => link.number)).toEqual([43]);
    } finally {
      db.close(true);
    }
  });

  it("ignores legacy mirror writes after cutover", () => {
    const db = openMemoryDatabase();
    try {
      const workspace = new WorkspaceStore(db).create("Legacy", "/legacy");
      const threads = new ThreadStore(db);
      const thread = threads.create(workspace.id, "Legacy PR", "worktree", "feature");
      db.query("UPDATE threads SET pr_number = ?, pr_status = ? WHERE id = ?").run(42, "MERGED", thread.id);
      expect(threads.findById(thread.id)?.pull_requests).toEqual([]);
      expect(threads.listAll()[0]?.pull_requests).toEqual([]);
    } finally {
      db.close(true);
    }
  });

  it("includes a 101st thread and threads in another workspace", () => {
    const db = openMemoryDatabase();
    try {
      const workspaces = new WorkspaceStore(db);
      const first = workspaces.create("First", "/first");
      const second = workspaces.create("Second", "/second");
      const threads = new ThreadStore(db);
      const expected = Array.from({ length: 101 }, (_, index) => threads.create(first.id, `Thread ${index}`, "direct", "main").id);
      expected.push(threads.create(second.id, "Other project", "direct", "main").id);
      expect(threads.listAll().map((thread) => thread.id).sort()).toEqual(expected.sort());
    } finally {
      db.close(true);
    }
  });

  it("excludes deleted and delegated threads while retaining completed threads and forks", () => {
    const db = openMemoryDatabase();
    try {
      const workspace = new WorkspaceStore(db).create("Index", "/fixture");
      const threads = new ThreadStore(db);
      const root = threads.create(workspace.id, "Root", "direct", "main");
      const fork = threads.create(workspace.id, "Fork", "direct", "main", false, "claude", { parentThreadId: root.id });
      threads.complete(root.id, "2030-01-01T00:00:00.000Z", null);
      threads.create(workspace.id, "Delegated", "direct", "main", false, "claude", {
        delegation: { coordinatorThreadId: root.id, creatorTurnId: "turn", creatorToolCallId: "tool" },
      });
      const removed = threads.create(workspace.id, "Deleted", "direct", "main");
      threads.softDelete(removed.id);
      expect(threads.listAll().map((thread) => thread.id).sort()).toEqual([root.id, fork.id].sort());
    } finally {
      db.close(true);
    }
  });

  it("pushes a server-created thread only after it is readable from the committed index", async () => {
    const runtime = createThreadPersistenceTestRuntime();
    const threads = new ThreadRepo(runtime.reader, runtime.writer);
    const workspace = await new WorkspaceRepo(runtime.reader, runtime.writer).create("Index", "/fixture");
    const committedIds: string[] = [];
    vi.spyOn(push, "broadcast").mockImplementation((channel) => {
      if (channel === "thread.created") committedIds.push(...threads.listAll().map((thread) => thread.id));
    });
    const created = await threads.create(workspace.id, "Created elsewhere", "direct", "main");
    expect(committedIds).toEqual([created.id]);
  });
});
