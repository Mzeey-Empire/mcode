import type { GitWatcherService } from "../../features/projects/git/git-watcher-service.js";

/** A persisted workspace as startup needs it to place Git watchers. */
export interface StartupWatcherWorkspace {
  readonly id: string;
  readonly path: string;
  readonly kind: string;
}

/** A persisted thread as startup needs it to place a worktree watcher. */
export interface StartupWatcherThread {
  readonly id: string;
  readonly mode: string;
  readonly worktree_path?: string | null;
}

/** What startup needs to place Git watchers and report the ones that fail. */
export interface StartupGitWatcherDeps {
  readonly gitWatcherService: Pick<GitWatcherService, "watchThreadWorktree" | "watchWorkspace">;
  readonly listThreads: (workspaceId: string) => readonly StartupWatcherThread[];
  readonly warn: (message: string, context: Record<string, string>) => void;
}

/**
 * Starts the Git watcher of every persisted workspace and worktree thread, all at once.
 * Each watcher waits on its own git process, so starting them one by one would delay listening
 * by the sum of those waits. A checkout whose HEAD probe fails only loses its own watcher, as
 * createWorkspace does at runtime, so it cannot keep the server from starting.
 */
export async function startGitWatchersAtStartup(
  workspaces: readonly StartupWatcherWorkspace[],
  deps: StartupGitWatcherDeps,
): Promise<void> {
  const attempt = async (start: () => Promise<void>, context: Record<string, string>): Promise<void> => {
    try {
      await start();
    } catch (error) {
      deps.warn("Could not start a Git watcher at startup", { ...context, error: String(error) });
    }
  };
  await Promise.all(
    workspaces
      .filter((workspace) => workspace.kind !== "no_project")
      .flatMap((workspace) => [
        attempt(() => deps.gitWatcherService.watchWorkspace(workspace.id, workspace.path), { workspaceId: workspace.id }),
        ...deps.listThreads(workspace.id).flatMap((thread) => {
          const worktreePath = thread.worktree_path;
          if (thread.mode !== "worktree" || !worktreePath) return [];
          return [
            attempt(() => deps.gitWatcherService.watchThreadWorktree(thread.id, worktreePath), {
              workspaceId: workspace.id,
              threadId: thread.id,
            }),
          ];
        }),
      ]),
  );
}
