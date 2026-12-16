/**
 * Workspace CRUD service.
 * Orchestrates two-phase workspace deletion: soft-delete + async cleanup.
 */

import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { injectable, inject, delay } from "tsyringe";
import { Data, Effect, Result } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { Workspace } from "@mcode/contracts/models/workspace";
import type { WorkspaceCreateErrorCode, WorkspaceCreateResult } from "@mcode/contracts/ws/methods";
import { WorkspaceRepo } from "../persistence/workspace-repo.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { AttachmentService } from "../../attachments/storage/attachment-service.js";
import { ThreadDeletionTeardownService, type ThreadDeletionFence } from "../../thread-control/lifecycle/thread-deletion-teardown-service.js";
import { logger } from "@mcode/shared";
import type { GitExecutor } from "../git/execution/index.js";
import { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { projectLifecycleWriteOperations } from "./project-lifecycle-write-operations.js";
import { noProjectFolderName } from "./no-project-folder-name.js";
import { isTooBroadFolder, isWithinWorkspaceRoot, resolveNoProjectRoot } from "./workspace-path.js";
import { TerminalBackend, TERMINAL_BACKEND_TOKEN } from "../../terminal/backends/terminal-backend.js";

/** Workspace lifecycle failure retaining the error exposed to Promise callers. */
export class WorkspaceLifecycleError extends Data.TaggedError("WorkspaceLifecycleError")<{
  readonly cause: unknown;
}> {}

function workspacePromise<A>(operation: () => Promise<A>) {
  // Writes and teardown must settle before the caller can observe interruption.
  return Effect.tryPromise({ try: operation, catch: (cause) => new WorkspaceLifecycleError({ cause }) }).pipe(Effect.uninterruptible);
}

async function runWorkspaceEffect<A>(operation: Effect.Effect<A, WorkspaceLifecycleError>, runner: BoundaryRunner<never>): Promise<A> {
  const result = await runner.run(Effect.result(operation));
  if (Result.isFailure(result)) throw result.failure.cause;
  return result.success;
}

/** Handles workspace creation, rename, listing, and two-phase deletion. */
@injectable()
export class WorkspaceService {
  private readonly noProjectRoot: string;

  constructor(
    @inject(WorkspaceRepo) private readonly workspaceRepo: WorkspaceRepo,
    @inject(ThreadRepo) private readonly threadRepo: ThreadRepo,
    @inject(ApplicationDatabaseWriter) private readonly writer: ApplicationDatabaseWriter,
    @inject(AttachmentService) private readonly attachmentService: Pick<AttachmentService, "removeForThread">,
    @inject(delay(() => ThreadDeletionTeardownService)) private readonly threadDeletion: Pick<ThreadDeletionTeardownService, "beginDeletion" | "teardownThread" | "deletePersistentData" | "notifyThreadsHidden">,
    @inject("GitExecutor") private readonly gitExecutor: GitExecutor,
    @inject(TERMINAL_BACKEND_TOKEN) private readonly terminals: Pick<TerminalBackend, "killByThread">,
    @inject("McodeDir") mcodeDir: string,
    @inject("EffectRunner", { isOptional: true })
    private readonly effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {
    this.noProjectRoot = NodePath.join(mcodeDir, "no-project");
  }

  /**
   * Create a new workspace, or return the existing one (`reused: true`) if the path is already
   * registered. Rejects a path that is not an absolute, readable, specific folder with a typed
   * error instead of throwing. The name defaults to the folder name.
   * Detects whether the path is a git repository and stores the result.
   * If a soft-deleted workspace occupies the path and cleanup has finished (no threads
   * remain), it is evicted automatically. If cleanup is still in progress, force-deletes
   * the stale workspace so the user can re-add immediately.
   */
  async create(name: string | undefined, requestedPath: string): Promise<WorkspaceCreateResult> {
    return runWorkspaceEffect(this.createEffect(name, requestedPath), this.effectRunner);
  }

  /** Validate and register a project while preserving acknowledged write ordering. */
  createEffect(name: string | undefined, requestedPath: string) {
    return workspacePromise(async (): Promise<WorkspaceCreateResult> => {
      const validated = await validateWorkspacePath(requestedPath, this.noProjectRoot);
      if (!validated.ok) return validated;
      const { path } = validated;
      const existing = this.workspaceRepo.findByPath(path) ?? await this.findLegacyAlias(path);
      if (existing) {
        if (existing.kind === "no_project") return reservedFolder();
        const current = await this.writer.execute(projectLifecycleWriteOperations.reuseWorkspace, [existing.id]);
        if (!current) throw new Error("Workspace was deleted while it was being reopened");
        return { ok: true, workspace: current, reused: true };
      }

      // A soft-deleted workspace may still occupy this path. findByPath filters those
      // out, but the UNIQUE constraint will block the insert. The repo-level create
      // evicts only if no threads remain; if it can't, force-delete here.
      const stale = this.workspaceRepo.findDeletingByPath(path);
      if (stale) {
        if (stale.kind === "no_project") return reservedFolder();
        await this.forceDelete(stale.id);
      }

      const isGitRepo = await this.detectGitRepo(path);
      const workspace = await this.workspaceRepo.create(name ?? NodePath.basename(path), path, isGitRepo);
      return { ok: true, workspace, reused: false };
    });
  }

  /** Create the isolated workspace for a no-project thread with a fresh UUID. */
  async createNoProject(id: string, nameHint: string | undefined, onInserted?: () => void): Promise<Workspace> {
    return runWorkspaceEffect(this.createNoProjectEffect(id, nameHint, onInserted), this.effectRunner);
  }

  /** Create the isolated workspace without interrupting its filesystem and writer sequence. */
  createNoProjectEffect(id: string, nameHint: string | undefined, onInserted?: () => void) {
    return workspacePromise(async () => {
      const name = noProjectFolderName(id, nameHint, new Date());
      const path = NodePath.join(this.noProjectRoot, name);
      if (NodePath.dirname(path) !== this.noProjectRoot || NodePath.basename(path) !== name) {
        throw new Error("Invalid no-project folder name");
      }
      if (this.workspaceRepo.findByIdIncludeDeleted(id)) {
        throw new Error(`Workspace ID already exists: ${id}`);
      }
      await NodeFSPromises.mkdir(this.noProjectRoot, { recursive: true });
      const root = await resolveNoProjectRoot(this.noProjectRoot);

      const { workspace } = await this.workspaceRepo.createNoProject(id, path);
      try {
        await NodeFSPromises.mkdir(path);
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
        await this.workspaceRepo.hardDelete(id);
        throw new Error("No project folder still exists from an earlier creation.", { cause: error });
      }
      if (await NodeFSPromises.realpath(path) !== NodePath.join(root, name)) {
        throw new Error("No project folder does not match its expected path");
      }
      onInserted?.();
      return workspace;
    });
  }

  /**
   * Persist a new sidebar index for a workspace (zero-based). Other connected
   * clients receive `workspace.orderChanged` and should refresh the list.
   */
  async reorder(id: string, newIndex: number): Promise<void> {
    await runWorkspaceEffect(this.reorderEffect(id, newIndex), this.effectRunner);
  }

  /** Persist sidebar ordering through the existing repository Promise seam. */
  reorderEffect(id: string, newIndex: number) {
    return workspacePromise(() => this.workspaceRepo.reorderToIndex(id, newIndex));
  }

  /** List all workspaces ordered by ascending sidebar `sort_order`. */
  list(): Workspace[] {
    return this.workspaceRepo.listAll();
  }

  /** Rename an existing workspace without changing its filesystem path. */
  async rename(id: string, name: string): Promise<Workspace> {
    return runWorkspaceEffect(this.renameEffect(id, name), this.effectRunner);
  }

  /** Rename a workspace with its existing missing-workspace error. */
  renameEffect(id: string, name: string) {
    return workspacePromise(async () => {
      const workspace = await this.workspaceRepo.rename(id, name);
      if (!workspace) {
        throw new Error(`Workspace not found: ${id}`);
      }
      return workspace;
    });
  }

  /**
   * Two-phase workspace deletion.
   * Phase 1: soft-delete workspace + threads, enqueue cleanup jobs, and stop their runtimes.
   * Phase 2 (async via CleanupWorker): drain jobs, then hard-delete workspace.
   *
   * Returns false if the workspace does not exist.
   */
  async delete(id: string, inheritedFence?: ThreadDeletionFence): Promise<boolean> {
    return runWorkspaceEffect(this.deleteEffect(id, inheritedFence), this.effectRunner);
  }

  /** Settle teardown and acknowledged deletion before returning to the caller. */
  deleteEffect(id: string, inheritedFence?: ThreadDeletionFence) {
    return workspacePromise(async () => {
      const fence = inheritedFence ?? this.threadDeletion.beginDeletion(this.threadRepo.listAllByWorkspace(id).map((thread) => thread.id));
      try {
        await fence.ready;
      const admitted = await this.writer.execute(projectLifecycleWriteOperations.beginWorkspaceDeletion, [id]);
      if (!admitted) return false;
      // Teardown can wait on a session stop or fail, and the hidden threads must not hold install-when-idle until then.
      this.threadDeletion.notifyThreadsHidden(admitted.threadIds);
      await this.terminals.killByThread(id);
      for (const threadId of admitted.threadIds) await this.threadDeletion.teardownThread(threadId, fence);
      const deleted = await this.threadDeletion.deletePersistentData(admitted.threadIds,
        () => this.writer.execute(projectLifecycleWriteOperations.finishWorkspaceDeletion, [id]), fence);
      for (const threadId of deleted) this.attachmentService.removeForThread(threadId);
      // Browser notes saved before a thread exists stage their images under the workspace id.
      this.attachmentService.removeForThread(id);
      return true;
      } finally {
        if (!inheritedFence) fence.release();
      }
    });
  }

  /**
   * Force-delete a workspace, abandoning any pending filesystem cleanup.
   * Stops owned runtimes and settles their active saves before removing DB records.
   * Orphaned worktree directories may remain on disk.
   */
  async forceDelete(id: string, inheritedFence?: ThreadDeletionFence): Promise<boolean> {
    return runWorkspaceEffect(this.forceDeleteEffect(id, inheritedFence), this.effectRunner);
  }

  /** Force deletion through the same writer and teardown Promise seams. */
  forceDeleteEffect(id: string, inheritedFence?: ThreadDeletionFence) {
    return workspacePromise(async () => {
      const threads = this.threadRepo.listAllByWorkspace(id);
      const fence = inheritedFence ?? this.threadDeletion.beginDeletion(threads.map((thread) => thread.id));
      try {
        await fence.ready;
      await this.terminals.killByThread(id);
      for (const thread of threads) await this.threadDeletion.teardownThread(thread.id, fence);
      const committed = await this.threadDeletion.deletePersistentData(threads.map((thread) => thread.id),
        () => this.writer.execute(projectLifecycleWriteOperations.forceDeleteWorkspace, [id]), fence);
      for (const threadId of committed.threadIds) this.attachmentService.removeForThread(threadId);
      if (committed.deleted) this.attachmentService.removeForThread(id);
      return committed.deleted;
      } finally {
        if (!inheritedFence) fence.release();
      }
    });
  }

  /** Find a workspace by its primary key. Returns null if not found. */
  findById(id: string): Workspace | null {
    return this.workspaceRepo.findById(id);
  }

  /** Bump updated_at for a workspace so it sorts to the top of the recent list. */
  async touch(id: string): Promise<void> {
    await runWorkspaceEffect(this.touchEffect(id), this.effectRunner);
  }

  /** Persist recency through the existing repository Promise seam. */
  touchEffect(id: string) {
    return workspacePromise(() => this.workspaceRepo.touch(id));
  }

  /** Update the is_git_repo flag on a workspace record. */
  async setIsGitRepo(id: string, isGitRepo: boolean): Promise<void> {
    await runWorkspaceEffect(this.setIsGitRepoEffect(id, isGitRepo), this.effectRunner);
  }

  /** Persist Git detection through the existing repository Promise seam. */
  setIsGitRepoEffect(id: string, isGitRepo: boolean) {
    return workspacePromise(() => this.workspaceRepo.setIsGitRepo(id, isGitRepo));
  }

  /**
   * Rows registered before paths were canonicalized may hold a symlink, junction, or differently
   * cased alias of `canonicalPath`. Only runs when the exact lookup misses.
   */
  private async findLegacyAlias(canonicalPath: string): Promise<Workspace | null> {
    for (const workspace of this.workspaceRepo.listAll()) {
      if (workspace.kind !== "project") continue;
      const resolved = await NodeFSPromises.realpath(workspace.path).catch(() => null);
      if (resolved === canonicalPath) return workspace;
    }
    return null;
  }

  /** Check whether a filesystem path is inside a git repository. */
  private async detectGitRepo(path: string): Promise<boolean> {
    try {
      await this.gitExecutor.exec(["-C", path, "rev-parse", "--git-dir"]);
      return true;
    } catch {
      // Fall back to filesystem check when git is unavailable or fails to run
      // (e.g. git not in PATH in the server process on some platforms).
      if (NodeFS.existsSync(NodePath.join(path, ".git"))) {
        return true;
      }
      logger.info("WorkspaceService: path is not a git repo", { path });
      return false;
    }
  }
}

function registrationFailure(code: WorkspaceCreateErrorCode, message: string): Extract<WorkspaceCreateResult, { ok: false }> {
  return { ok: false, error: { code, message } };
}

function reservedFolder(): Extract<WorkspaceCreateResult, { ok: false }> {
  return registrationFailure("reserved_folder", "This folder belongs to a No project thread.");
}

async function validateWorkspacePath(requestedPath: string, noProjectRoot: string): Promise<
  { ok: true; path: string } | Extract<WorkspaceCreateResult, { ok: false }>
> {
  const expandedPath = requestedPath.replace(/^~(?=$|[\\/])/, NodeOS.homedir());
  if (!NodePath.isAbsolute(expandedPath)) {
    return registrationFailure("path_not_absolute", "Choose an absolute folder path.");
  }
  if (isWithinWorkspaceRoot(noProjectRoot, expandedPath)) return reservedFolder();

  try {
    const details = await NodeFSPromises.stat(expandedPath);
    if (!details.isDirectory()) {
      return registrationFailure("not_a_directory", "That's a file, not a folder.");
    }
    const path = await NodeFSPromises.realpath(expandedPath);
    const canonicalRoot = await NodeFSPromises.realpath(noProjectRoot).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return noProjectRoot;
      throw error;
    });
    if (isWithinWorkspaceRoot(canonicalRoot, path)) return reservedFolder();
    if (await isTooBroadFolder(path)) {
      return registrationFailure("too_broad", "Choose a project folder, not your home folder or a filesystem root.");
    }
    await NodeFSPromises.access(path, NodeFS.constants.R_OK);
    return { ok: true, path };
  } catch (error) {
    return registrationFilesystemError(error);
  }
}

function registrationFilesystemError(error: unknown): Extract<WorkspaceCreateResult, { ok: false }> {
  if (!(error instanceof Error) || !("code" in error)) throw error;
  switch (error.code) {
    case "ENOENT": return registrationFailure("path_not_found", "This folder doesn't exist.");
    case "ENOTDIR": return registrationFailure("not_a_directory", "That's a file, not a folder.");
    case "EACCES":
    case "EPERM": return registrationFailure("permission_denied", "Mcode can't read this folder.");
    default: throw error;
  }
}
