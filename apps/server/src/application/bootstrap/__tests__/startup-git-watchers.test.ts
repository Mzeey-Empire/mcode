import { expect, it, vi } from "vitest";
import { startGitWatchersAtStartup, type StartupWatcherThread } from "../startup-git-watchers.js";

const workspace = (id: string, kind = "project") => ({ id, path: `/repos/${id}`, kind });
const worktreeThread = (id: string, worktree_path: string | null): StartupWatcherThread => ({ id, mode: "worktree", worktree_path });

it("keeps starting the other checkouts when one HEAD probe fails, and reports only that one", async () => {
  const started: string[] = [];
  const gitWatcherService = {
    watchWorkspace: vi.fn(async (id: string) => {
      if (id === "ws-broken") throw Object.assign(new Error("input/output error"), { code: "EIO" });
      started.push(id);
    }),
    watchThreadWorktree: vi.fn(async (id: string) => {
      if (id === "t-broken") throw Object.assign(new Error("input/output error"), { code: "EIO" });
      started.push(id);
    }),
  };
  const warn = vi.fn();
  const threads: Record<string, StartupWatcherThread[]> = {
    "ws-a": [worktreeThread("t-ok", "/wt/ok"), worktreeThread("t-broken", "/wt/broken")],
    "ws-broken": [worktreeThread("t-after", "/wt/after")],
    "ws-b": [],
  };

  await startGitWatchersAtStartup([workspace("ws-a"), workspace("ws-broken"), workspace("ws-b")], {
    gitWatcherService,
    listThreads: (id) => threads[id] ?? [],
    warn,
  });

  expect(started.sort()).toEqual(["t-after", "t-ok", "ws-a", "ws-b"]);
  expect(warn).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenCalledWith("Could not start a Git watcher at startup", expect.objectContaining({ workspaceId: "ws-broken" }));
  expect(warn).toHaveBeenCalledWith(
    "Could not start a Git watcher at startup",
    expect.objectContaining({ workspaceId: "ws-a", threadId: "t-broken" }),
  );
});

it("starts every watcher before any probe finishes, so startup does not wait on them one by one", async () => {
  const release: Array<() => void> = [];
  const probing: string[] = [];
  const pending = (id: string) => {
    probing.push(id);
    return new Promise<void>((resolve) => release.push(resolve));
  };
  const gitWatcherService = { watchWorkspace: vi.fn(async (id: string) => pending(id)), watchThreadWorktree: vi.fn(async (id: string) => pending(id)) };

  const done = startGitWatchersAtStartup([workspace("ws-a"), workspace("ws-b")], {
    gitWatcherService,
    listThreads: (id) => (id === "ws-a" ? [worktreeThread("t-1", "/wt/1")] : []),
    warn: vi.fn(),
  });
  await Promise.resolve();

  expect(probing.sort()).toEqual(["t-1", "ws-a", "ws-b"]);
  release.forEach((resolve) => resolve());
  await done;
});

it("skips no_project workspaces and threads that are not worktree checkouts", async () => {
  const gitWatcherService = { watchWorkspace: vi.fn(async () => {}), watchThreadWorktree: vi.fn(async () => {}) };

  await startGitWatchersAtStartup([workspace("ws-none", "no_project"), workspace("ws-a")], {
    gitWatcherService,
    listThreads: () => [{ id: "t-local", mode: "local", worktree_path: "/wt/ignored" }, worktreeThread("t-missing", null)],
    warn: vi.fn(),
  });

  expect(gitWatcherService.watchWorkspace.mock.calls).toEqual([["ws-a", "/repos/ws-a"]]);
  expect(gitWatcherService.watchThreadWorktree).not.toHaveBeenCalled();
});
