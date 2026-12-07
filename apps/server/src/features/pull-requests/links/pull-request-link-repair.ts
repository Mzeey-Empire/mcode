import type { Database } from "bun:sqlite";
import * as Bun from "bun";
import type { PullRequestLinkRepair } from "@mcode/contracts/launch";
import { logger } from "@mcode/shared";
import { normalizeRemoteIdentity } from "../../projects/git/git-repository-service.js";

function repositoryForFolder(folder: string): string | null {
  for (const remote of ["upstream", "origin"]) {
    const result = Bun.spawnSync(["git", "-C", folder, "remote", "get-url", remote], {
      timeout: 5_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) continue;
    const identity = normalizeRemoteIdentity(result.stdout.toString().trim());
    if (identity?.host === "github.com" && identity.repositoryPath.split("/").length === 2) {
      return identity.repositoryPath.toLowerCase();
    }
  }
  return null;
}

/** Converts legacy number-only links using their thread's git remotes during launch migration. */
export function repairPullRequestLinks(db: Database, onProgress: (done: number, total: number) => void): PullRequestLinkRepair {
  const rows = db.query<{ threadId: string; number: number; worktreePath: string | null; workspacePath: string | null }, []>(`
    SELECT pr.thread_id AS threadId, pr.number, t.worktree_path AS worktreePath, w.path AS workspacePath
    FROM thread_pull_requests pr JOIN threads t ON t.id = pr.thread_id
    LEFT JOIN workspaces w ON w.id = t.workspace_id WHERE pr.repository IS NULL ORDER BY pr.rowid
  `).all();
  const counts = { repaired: 0, removed: 0 };
  if (rows.length === 0) return counts;
  const repositories = new Map<string, string | null>();
  onProgress(0, rows.length);
  for (const row of rows) {
    let repository: string | null = null;
    for (const folder of [row.worktreePath, row.workspacePath]) {
      if (!folder) continue;
      if (!repositories.has(folder)) repositories.set(folder, repositoryForFolder(folder));
      repository = repositories.get(folder) ?? null;
      if (repository) break;
    }
    if (repository) {
      db.query("UPDATE thread_pull_requests SET repository = ?, url = coalesce(url, ?) WHERE thread_id = ? AND number = ?")
        .run(repository, `https://github.com/${repository}/pull/${row.number}`, row.threadId, row.number);
      counts.repaired++;
    } else {
      db.query("UPDATE thread_pull_requests SET unlinking = 1 WHERE thread_id = ? AND number = ?").run(row.threadId, row.number);
      db.query("DELETE FROM thread_pull_requests WHERE thread_id = ? AND number = ?").run(row.threadId, row.number);
      logger.warn("Removed unresolved pull request link", { threadId: row.threadId, number: row.number });
      counts.removed++;
    }
    onProgress(counts.repaired + counts.removed, rows.length);
  }
  return counts;
}
