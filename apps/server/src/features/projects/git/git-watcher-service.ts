/**
 * Git HEAD file watcher service.
 * Watches each workspace's .git/HEAD file for changes and broadcasts a
 * `branch.changed` push event when the active branch switches.
 */

import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { logger } from "@mcode/shared";
import { Effect, Exit, Fiber, Scope } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { broadcast } from "../../../application/transport/push.js";
import { WorkspaceRepo } from "../persistence/workspace-repo.js";
import type { GitExecutor } from "./execution/index.js";
import { GitRepositoryService } from "./git-repository-service.js";
import { HandoffCheckoutService } from "../../handoff/index.js";

/** Debounce delay in milliseconds to batch rapid HEAD file writes (e.g., during rebase). */
const DEBOUNCE_MS = 200;

/** Internal state for a single active workspace watcher. */
interface WatcherEntry {
  readonly scope: Scope.Closeable;
  debounce: Fiber.Fiber<void> | null;
}

/**
 * Watches workspace `.git/HEAD` files for changes and broadcasts
 * `branch.changed` push events to connected clients.
 */
export class GitWatcherService {
  private readonly watchers = new Map<string, WatcherEntry>();
  private readonly threadWatchers = new Map<string, WatcherEntry>();
  private onThreadCheckoutChanged: ((threadId: string) => void) | null = null;

  constructor(
    private readonly workspaceRepo: WorkspaceRepo,
    private readonly gitExecutor: GitExecutor,
    private readonly gitRepository: GitRepositoryService,
    private readonly handoffCheckoutService: HandoffCheckoutService,
    private readonly effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /** Register a callback invoked after a thread checkout branch/state changes. */
  setThreadCheckoutChangedListener(listener: ((threadId: string) => void) | null): void {
    this.onThreadCheckoutChanged = listener;
  }

  /**
   * Resolve the absolute path to the HEAD file for the given workspace path.
   * Uses `git rev-parse --git-dir` to handle both main repos and worktrees.
   * Returns null if the path is not a git repository or the HEAD file is missing.
   */
  private async resolveHeadFile(workspacePath: string): Promise<string | null> {
    let gitDir: string;
    try {
      const { stdout } = await this.gitExecutor.exec(
        ["-C", workspacePath, "rev-parse", "--git-dir"],
      );
      gitDir = stdout.trim();
    } catch {
      logger.warn("GitWatcherService: not a git repo, skipping watcher", {
        workspacePath,
      });
      return null;
    }

    // `git rev-parse --git-dir` returns a relative path (`.git`) for the main
    // worktree and an absolute path for linked worktrees.
    const resolvedGitDir = gitDir.startsWith("/") || /^[A-Za-z]:[\\/]/.test(gitDir)
      ? gitDir
      : NodePath.join(workspacePath, gitDir);

    const headFile = NodePath.join(resolvedGitDir, "HEAD");
    try {
      await NodeFSPromises.access(headFile);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EACCES" && code !== "EPERM") throw error;
      logger.warn("GitWatcherService: HEAD file not found, skipping watcher", {
        headFile,
      });
      return null;
    }

    return headFile;
  }

  /**
   * Start watching the HEAD file for the given workspace.
   * A duplicate call for the same `workspaceId` is a no-op (existing watcher is kept).
   */
  async watchWorkspace(workspaceId: string, workspacePath: string): Promise<void> {
    await this.watchHead(this.watchers, workspaceId, workspacePath, () =>
      Effect.tryPromise(() => this.gitRepository.getCurrentBranchAt(workspacePath)).pipe(
        Effect.map((branch) => {
          logger.info("GitWatcherService: branch changed", {
            workspaceId,
            branch,
          });
          broadcast("branch.changed", { workspaceId, branch });
        }),
        Effect.catch((err) => Effect.sync(() => {
          logger.warn("GitWatcherService: failed to read branch after HEAD change", {
            workspaceId,
            error: err instanceof Error ? err.message : String(err),
          });
        })),
      ),
    );
  }

  /**
   * Start watching a worktree thread's HEAD file for external checkout changes.
   */
  async watchThreadWorktree(threadId: string, worktreePath: string): Promise<void> {
    const entry = await this.watchHead(this.threadWatchers, threadId, worktreePath, (entry) =>
      Effect.promise(() => this.publishCheckoutSync(
        threadId,
        this.handoffCheckoutService.syncCheckoutFromHead(threadId),
        () => this.threadWatchers.get(threadId) === entry,
      )),
    );
    if (!entry) return;

    // A detached thread created before `head_sha` existed has no HEAD event coming to fill it in.
    await this.effectRunner.run(Effect.forkIn(Effect.promise(() => this.publishCheckoutSync(
      threadId,
      this.handoffCheckoutService.backfillDetachedHeadSha(threadId),
      () => this.threadWatchers.get(threadId) === entry,
    )), entry.scope, { startImmediately: true }).pipe(Effect.flatMap(Fiber.await), Effect.asVoid));
  }

  private async watchHead(
    watchers: Map<string, WatcherEntry>,
    id: string,
    workspacePath: string,
    onChange: (entry: WatcherEntry) => Effect.Effect<void>,
  ): Promise<WatcherEntry | null> {
    if (watchers.has(id)) return null;
    const entry: WatcherEntry = { scope: Scope.makeUnsafe(), debounce: null };
    watchers.set(id, entry);
    let headFile: string | null;
    try {
      headFile = await this.resolveHeadFile(workspacePath);
    } catch (error) {
      if (watchers.get(id) === entry) this.stopWatching(watchers, id);
      throw error;
    }
    if (watchers.get(id) !== entry) return null;
    if (!headFile) {
      this.stopWatching(watchers, id);
      return null;
    }

    // Git atomically replaces HEAD, so watch its directory rather than its inode.
    const headDir = NodePath.dirname(headFile);
    const headName = NodePath.basename(headFile);
    const watching = await this.effectRunner.run(Effect.acquireRelease(
      Effect.try(() => {
        const watcher = NodeFS.watch(headDir, (_, filename) => {
          if ((filename ?? headName) !== headName || watchers.get(id) !== entry) return;
          if (entry.debounce) this.effectRunner.start(Fiber.interrupt(entry.debounce));
          this.effectRunner.start(Effect.forkIn(
            Effect.sleep(DEBOUNCE_MS).pipe(Effect.andThen(() => onChange(entry))),
            entry.scope,
            { startImmediately: true },
          ).pipe(Effect.map((fiber) => { entry.debounce = fiber; })));
        });
        watcher.on("error", (err) => {
          logger.warn("GitWatcherService: watcher error, stopping watch", { id, headDir, error: err.message });
          if (watchers.get(id) === entry) this.stopWatching(watchers, id);
        });
        return watcher;
      }),
      (watcher) => Effect.sync(() => {
        try {
          watcher.close();
        } catch {
          // Closing an already failed watcher is best effort.
        }
      }),
    ).pipe(
      Scope.provide(entry.scope),
      Effect.map(() => true),
      Effect.catch((err) => Effect.sync(() => {
        logger.warn("GitWatcherService: fs.watch failed, degrading gracefully", {
          id, headDir, error: err instanceof Error ? err.message : String(err),
        });
        return false;
      })),
    ));
    if (!watching) {
      if (watchers.get(id) === entry) this.stopWatching(watchers, id);
      return null;
    }
    logger.info("GitWatcherService: watching HEAD", { id, headDir, headName });
    return entry;
  }

  /** Notify listeners and clients when a checkout sync changed the thread row. */
  private async publishCheckoutSync(
    threadId: string,
    sync: Promise<Awaited<ReturnType<HandoffCheckoutService["syncCheckoutFromHead"]>>>,
    isActive: () => boolean,
  ): Promise<void> {
    try {
      const result = await sync;
      if (!result?.changed || !isActive()) return;
      const { thread } = result;
      try {
        this.onThreadCheckoutChanged?.(thread.id);
      } catch (err) {
        logger.warn("GitWatcherService: checkout-change listener failed", {
          threadId: thread.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      if (!isActive()) return;
      broadcast("thread.checkoutChanged", {
        threadId: thread.id,
        workspaceId: thread.workspace_id,
        branch: thread.branch,
        checkoutState: thread.checkout_state,
        baseBranch: thread.base_branch,
        headSha: thread.head_sha,
      });
    } catch (err) {
      logger.warn("GitWatcherService: failed to sync thread checkout", {
        threadId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Attempt to start watching a workspace that was previously detected as non-git.
   * Returns true if the workspace is now a git repo and the watcher was started.
   */
  async retryWatch(workspaceId: string, workspacePath: string): Promise<boolean> {
    if (this.watchers.has(workspaceId)) return true;

    const headFile = await this.resolveHeadFile(workspacePath);
    if (!headFile) return false;

    // The folder is now a git repo — update the DB, start watching, notify clients.
    await this.workspaceRepo.setIsGitRepo(workspaceId, true);
    await this.watchWorkspace(workspaceId, workspacePath);

    logger.info("GitWatcherService: non-git workspace became a git repo", {
      workspaceId,
    });

    broadcast("workspace.gitStatusChanged", {
      workspaceId,
      isGitRepo: true,
    });

    return true;
  }

  /**
   * Stop watching the HEAD file for the given workspace.
   * Safe to call when no watcher exists for the workspace.
   */
  unwatchWorkspace(workspaceId: string): void {
    this.stopWatching(this.watchers, workspaceId);
    logger.info("GitWatcherService: stopped watching", { workspaceId });
  }

  /** Stop watching a thread worktree HEAD file. */
  unwatchThreadWorktree(threadId: string): void {
    this.stopWatching(this.threadWatchers, threadId);
    logger.info("GitWatcherService: stopped watching thread", { threadId });
  }

  private stopWatching(watchers: Map<string, WatcherEntry>, id: string): void {
    const entry = watchers.get(id);
    if (!entry) return;
    watchers.delete(id);
    this.effectRunner.start(Scope.close(entry.scope, Exit.void));
  }

  /** Close all active watchers. Called on server shutdown. */
  dispose(): void {
    const ids = [...this.watchers.keys()];
    for (const id of ids) {
      this.unwatchWorkspace(id);
    }
    const threadIds = [...this.threadWatchers.keys()];
    for (const id of threadIds) {
      this.unwatchThreadWorktree(id);
    }
    logger.info("GitWatcherService: all watchers disposed");
  }
}
