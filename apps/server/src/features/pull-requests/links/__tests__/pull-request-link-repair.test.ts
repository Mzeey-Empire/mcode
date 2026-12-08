import "reflect-metadata";
import * as Bun from "bun";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openMemoryDatabase } from "../../../../runtime/persistence/sqlite/database.js";
import { repairPullRequestLinks } from "../pull-request-link-repair.js";

const directories: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) NodeFS.rmSync(directory, { recursive: true, force: true });
});

function repository(remotes: Record<string, string>): string {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-link-repair-"));
  directories.push(folder);
  const commands = [["init"], ...Object.entries(remotes).map(([name, url]) => ["remote", "add", name, url])];
  for (const command of commands) {
    const result = Bun.spawnSync(["git", "-C", folder, ...command]);
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  }
  return folder;
}

describe("launch pull request link repair", () => {
  it("prefers upstream, falls back to workspace and origin, preserves URLs, and removes unresolvable links", () => {
    const upstream = repository({ upstream: "git@github.com:Owner/Upstream.git", origin: "https://github.com/owner/fork.git" });
    const origin = repository({ origin: "https://github.com/Owner/Origin.git" });
    const other = repository({ origin: "https://gitlab.com/owner/other.git" });
    const missing = NodePath.join(upstream, "missing");
    const db = openMemoryDatabase();
    try {
      db.exec("DROP TRIGGER pr_links_ignore_unresolved_insert");
      const cases = [
        { id: "upstream", folder: upstream, worktree: null, url: null },
        { id: "origin", folder: origin, worktree: null, url: null },
        { id: "fallback", folder: origin, worktree: missing, url: null },
        { id: "preserved", folder: upstream, worktree: null, url: "https://github.com/Owner/Upstream/pull/1" },
        { id: "other", folder: other, worktree: null, url: null },
        { id: "missing", folder: missing, worktree: null, url: null },
      ];
      for (const entry of cases) {
        db.query("INSERT OR IGNORE INTO workspaces (id, name, path) VALUES (?, 'Fixture', ?)").run(entry.id, entry.folder);
        db.query("INSERT INTO threads (id, workspace_id, title, branch, worktree_path) VALUES (?, (SELECT id FROM workspaces WHERE path = ?), 'Fixture', 'main', ?)").run(entry.id, entry.folder, entry.worktree);
        db.query("INSERT INTO thread_pull_requests (thread_id, number, state, source, observed_at, url) VALUES (?, 1, 'unresolved', 'imported', 'now', ?)").run(entry.id, entry.url);
      }
      const progress: number[][] = [];
      expect(repairPullRequestLinks(db, (done, total) => progress.push([done, total]))).toEqual({ repaired: 4, removed: 1 });
      expect(progress).toEqual([[0, 6], [1, 6], [2, 6], [3, 6], [4, 6], [5, 6], [6, 6]]);
      expect(db.query("SELECT thread_id, repository, url FROM thread_pull_requests ORDER BY thread_id").all()).toEqual([
        { thread_id: "fallback", repository: "owner/origin", url: "https://github.com/owner/origin/pull/1" },
        { thread_id: "missing", repository: null, url: null },
        { thread_id: "origin", repository: "owner/origin", url: "https://github.com/owner/origin/pull/1" },
        { thread_id: "preserved", repository: "owner/upstream", url: "https://github.com/Owner/Upstream/pull/1" },
        { thread_id: "upstream", repository: "owner/upstream", url: "https://github.com/owner/upstream/pull/1" },
      ]);
      const repeatProgress: number[][] = [];
      expect(repairPullRequestLinks(db, (done, total) => repeatProgress.push([done, total]))).toEqual({ repaired: 0, removed: 0 });
      expect(repeatProgress).toEqual([[0, 1], [1, 1]]);
      NodeFS.mkdirSync(missing);
      expect(Bun.spawnSync(["git", "-C", missing, "init"]).exitCode).toBe(0);
      expect(Bun.spawnSync(["git", "-C", missing, "remote", "add", "origin", "https://github.com/owner/recovered.git"]).exitCode).toBe(0);
      // An empty PATH falls back to the system's default search path on Linux, which still finds git.
      vi.stubEnv("PATH", NodePath.join(missing, "no-git-here"));
      expect(repairPullRequestLinks(db, () => {})).toEqual({ repaired: 0, removed: 0 });
      expect(db.query("SELECT repository, state FROM thread_pull_requests WHERE thread_id = 'missing'").get()).toEqual({ repository: null, state: "unresolved" });
      vi.unstubAllEnvs();
      expect(repairPullRequestLinks(db, () => {})).toEqual({ repaired: 1, removed: 0 });
      expect(db.query("SELECT repository, state FROM thread_pull_requests WHERE thread_id = 'missing'").get()).toEqual({ repository: "owner/recovered", state: "unresolved" });
    } finally {
      db.close(true);
    }
  });
});
