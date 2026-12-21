import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import { Data, Effect, Result } from "effect";
import { getMcodeDir, logger, validateBranchName, validateWorktreeName } from "@mcode/shared";
import { runBoundary } from "@mcode/shared/effect";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import type { WorktreeInfo } from "@mcode/contracts/git";
import { pathExists } from "../../../shared/filesystem/path-existence.js";
import { WorkspaceRepo } from "../persistence/workspace-repo.js";
import { WorktreeDirectoryRemover } from "../worktrees/worktree-directory-remover.js";
import type { GitExecOptions, GitExecutor, GitExecResult } from "./execution/index.js";
import { GitRepositoryService } from "./git-repository-service.js";
import {
  ensureManagedWorktreeBaseDir,
  getManagedWorktreeBaseDir,
} from "./managed-worktree-paths.js";
import { NonCanonicalManagedWorktreePathError, WorktreeSafetyService } from "./worktree-safety-service.js";

/** Options controlling the removal of a managed or registered worktree. */
export interface RemoveWorktreeOptions {
  /** Exact branch name to delete after removal. */
  branchName?: string;
  /** Whether removal should delete the associated branch. */
  deleteBranch?: boolean;
  /** Exact filesystem path to remove instead of the derived managed path. */
  worktreePath?: string;
  /** Require the supplied path to be a canonical descendant of managed storage. */
  managedCanonicalOnly?: boolean;
  /** Force removal of an unmerged branch after its sandbox checkout is removed. */
  forceDeleteBranch?: boolean;
}

const PARENT_RMDIR_MAX_RETRIES = 5;
const PARENT_RMDIR_RETRY_DELAY_MS = 300;
const WORKTREE_ADD_TIMEOUT_MS = 120_000;

type WorktreeCreationRequest = {
  branch: string;
  name: string;
  path: string;
  repoPath: string;
  options: { branchless?: boolean; baseRef?: string; startPoint?: string; moveId?: string; onPathClaimed?: () => Promise<void> };
};

type WorktreeRemovalRequest = {
  branch: string | null;
  forceDeleteBranch: boolean;
  path: string;
  /** The caller's path before canonical resolution, kept to prove the resolution has not moved. */
  requestedPath: string;
  /** Filesystem identity of `path` when the request was validated, compared again before deletion. */
  identity: string;
  managedCanonicalOnly: boolean;
};

/** Worktree failure retaining the exact error exposed to Promise callers. */
export class GitWorktreeError extends Data.TaggedError("GitWorktreeError")<{
  readonly cause: unknown;
}> {}

async function runWorktreeEffect<A>(operation: Effect.Effect<A, GitWorktreeError>): Promise<A> {
  const result = await runBoundary(Effect.result(operation));
  if (Result.isFailure(result)) throw result.failure.cause;
  return result.success;
}

function worktreeOperation<A>(operation: () => A) {
  return Effect.try({ try: operation, catch: (cause) => new GitWorktreeError({ cause }) });
}

function worktreePromise<A>(operation: () => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: (cause) => new GitWorktreeError({ cause }) });
}

/** Creates, discovers, and removes Mcode-managed Git worktrees. */
export class GitWorktreeService {
  private readonly worktreeDirectoryRemover: WorktreeDirectoryRemover;
  private readonly worktreeSafety: WorktreeSafetyService;

  constructor(
    private readonly workspaceRepo: WorkspaceRepo,
    private readonly gitExecutor: GitExecutor,
    private readonly hostRuntime: HostRuntime,
    worktreeDirectoryRemover?: WorktreeDirectoryRemover,
    worktreeSafety?: WorktreeSafetyService,
    _gitRepository?: GitRepositoryService,
  ) {
    this.worktreeDirectoryRemover = worktreeDirectoryRemover
      ?? new WorktreeDirectoryRemover({ platform: this.hostRuntime.platform });
    this.worktreeSafety = worktreeSafety ?? new WorktreeSafetyService(gitExecutor, this.hostRuntime);
  }

  /** List Git worktrees registered for a workspace. */
  async listWorktrees(workspaceId: string): Promise<WorktreeInfo[]> {
    return this.listWorktreesAt(this.requireWorkspace(workspaceId).path);
  }

  /** Check whether a path is registered as a worktree for a repository. */
  async isRegisteredWorktreePath(repoPath: string, worktreePath: string): Promise<boolean> {
    const target = await normalizeWorktreePath(worktreePath);
    const worktrees = await this.listWorktreesAt(repoPath);
    // An unreadable sibling can only fail to match the target, so it must not block removing a different worktree.
    const identities = await Promise.all(worktrees.map((worktree) => normalizeWorktreePath(worktree.path, "lexical")));
    return identities.includes(target);
  }

  /** Create a managed worktree and, unless detached, its branch when needed. */
  async createWorktree(
    repoPath: string,
    name: string,
    branchName?: string,
    options: WorktreeCreationRequest["options"] = {},
  ): Promise<WorktreeInfo & { createdBranch: boolean; warnings: string[] }> {
    return runWorktreeEffect(this.createWorktreeEffect(repoPath, name, branchName, options));
  }

  /** Create a checkout in the caller's fiber, rolling back an interrupted Git add. */
  createWorktreeEffect(
    repoPath: string,
    name: string,
    branchName?: string,
    options: WorktreeCreationRequest["options"] = {},
  ): Effect.Effect<WorktreeInfo & { createdBranch: boolean; warnings: string[] }, GitWorktreeError> {
    return Effect.gen({ self: this }, function* () {
      const request = yield* worktreePromise(() => this.createWorktreeRequest(repoPath, name, branchName, options));
      const createdBranch = yield* this.shouldCreateBranch(request);
      return yield* Effect.uninterruptibleMask((restore) => Effect.gen({ self: this }, function* () {
        // Claim and acknowledge together so recovery never loses an owned directory.
        if (options.onPathClaimed) {
          yield* worktreePromise(() => NodeFSPromises.mkdir(request.path));
          yield* worktreePromise(options.onPathClaimed);
        } else {
          // The branch lookup awaited Git, so the destination may have appeared since the first check.
          yield* worktreePromise(() => assertDestinationAbsent(request.path));
        }
        yield* restore(this.execEffect(createWorktreeArgs(request, createdBranch), { timeout: WORKTREE_ADD_TIMEOUT_MS })).pipe(
          Effect.onInterrupt(() => this.rollbackInterruptedCreation(request, createdBranch)),
        );
        return { name: request.name, path: request.path, branch: request.branch, managed: true, createdBranch, warnings: [] };
      }));
    });
  }

  /** Remove a clean checkout only when its Git registration proves the move owns it. */
  async removeProvisionedWorktree(
    repoPath: string | undefined, move: ProvisionedMoveCheckout, recordCheckoutCreated: () => Promise<void>,
  ): Promise<"unclaimed" | "missing" | "unowned" | "kept" | "removed"> {
    return runWorktreeEffect(Effect.gen({ self: this }, function* () {
      if (!move.pathClaimed) return "unclaimed";
      const { worktreePath } = move;
      const entry = yield* worktreePromise(() => statIfPresent(worktreePath));
      if (!entry) return "missing";
      if (!entry.isDirectory()) return "unowned";
      const gitEntry = yield* worktreePromise(() => statIfPresent(NodePath.join(worktreePath, ".git")));
      if (!gitEntry?.isFile()) {
        return move.checkoutCreated ? "unowned" : yield* worktreePromise(() => removeClaimedDirectory(worktreePath));
      }
      if (!repoPath) return yield* Effect.fail(new GitWorktreeError({ cause: new Error("Destination repository is unavailable") }));
      return yield* this.removeRegisteredMoveCheckout(repoPath, move, recordCheckoutCreated);
    }));
  }

  /** Release the Git lock from a checkout after its ownership has been recorded. */
  async unlockWorktree(repoPath: string, worktreePath: string): Promise<void> {
    await runWorktreeEffect(this.execEffect(["-C", repoPath, "worktree", "unlock", worktreePath]));
  }

  /** Remove a worktree and, when requested, its branch. */
  async removeWorktree(
    repoPath: string,
    name: string,
    options: RemoveWorktreeOptions = {},
  ): Promise<boolean> {
    return runWorktreeEffect(this.removeWorktreeEffect(repoPath, name, options));
  }

  /** Remove a checkout in the caller's fiber, including its cancellable cosmetic retries. */
  removeWorktreeEffect(repoPath: string, name: string, options: RemoveWorktreeOptions = {}) {
    return Effect.gen({ self: this }, function* () {
      const request = yield* this.createWorktreeRemovalRequest(repoPath, name, options);
      // Once removal starts, finish registration cleanup before observing interruption.
      const removed = yield* Effect.uninterruptible(Effect.gen({ self: this }, function* () {
        yield* this.tryGitWorktreeRemoval(repoPath, request.path);
        yield* this.tryFallbackWorktreeRemoval(request);
        if (yield* worktreePromise(() => pathExists(request.path))) {
          logger.error("Worktree directory could not be removed", { wtPath: request.path });
          return false;
        }
        yield* this.tryPruneWorktrees(repoPath);
        return true;
      }));
      if (!removed) return false;
      // A stuck empty parent dir is a cosmetic leftover; it must not report
      // the already-removed worktree as a cleanup failure.
      yield* this.removeEmptyManagedParentDirs(request.path);
      yield* this.tryDeleteWorktreeBranch(repoPath, request.branch, request.forceDeleteBranch);
      return true;
    });
  }

  /** Resolve the working directory for a direct or worktree-backed thread. */
  resolveWorkingDir(
    workspacePath: string,
    threadMode: string | null,
    worktreePath: string | null,
  ): string {
    return threadMode === "worktree" && worktreePath ? worktreePath : workspacePath;
  }

  /** Read the source checkout's committed HEAD without changing its refs or files. */
  async resolveHeadCommit(workspaceId: string, mode: string, worktreePath: string | null): Promise<string> {
    const workspace = this.workspaceRepo.findById(workspaceId);
    if (!workspace) throw new Error("Source workspace was not found");
    const cwd = this.resolveWorkingDir(workspace.path, mode, worktreePath);
    const { stdout } = await runWorktreeEffect(this.execEffect(["-C", cwd, "rev-parse", "--verify", "HEAD^{commit}"]));
    return stdout.trim();
  }

  /**
   * List Git worktrees registered for an arbitrary repository path. Throws when git fails:
   * an empty list would tell callers that every worktree is gone.
   */
  async listWorktreesAt(repoPath: string): Promise<WorktreeInfo[]> {
    return runWorktreeEffect(this.listWorktreesEffect(repoPath));
  }

  private listWorktreesEffect(repoPath: string) {
    return Effect.gen({ self: this }, function* () {
      const { stdout: output } = yield* this.execEffect(
        ["-C", repoPath, "worktree", "list", "--porcelain"],
      );

      const listed: Array<{ path: string; branch: string }> = [];
      let currentPath = "";
      let currentBranch = "";
      const appendCurrentWorktree = () => {
        if (!currentPath || !currentBranch) return;
        listed.push({ path: currentPath, branch: currentBranch });
      };

      for (const line of output.split("\n")) {
        if (line.startsWith("worktree ")) {
          appendCurrentWorktree();
          currentPath = line.slice("worktree ".length).trim();
          currentBranch = "";
        } else if (line.startsWith("branch ")) {
          currentBranch = line.slice("branch ".length).trim().replace("refs/heads/", "");
        } else if (line === "detached") {
          currentBranch = "(detached)";
        } else if (line.trim() === "") {
          appendCurrentWorktree();
          currentPath = "";
          currentBranch = "";
        }
      }
      appendCurrentWorktree();

      const [worktreesDirectory, normalizedRepository, identities] = yield* worktreePromise(() => Promise.all([
        normalizeWorktreePath(getManagedWorktreeBaseDir(repoPath)),
        normalizeWorktreePath(repoPath),
        Promise.all(listed.map((worktree) => normalizeWorktreePath(worktree.path, "lexical"))),
      ]));
      const worktrees: WorktreeInfo[] = [];
      listed.forEach(({ path, branch }, index) => {
        const normalizedPath = identities[index]!;
        if (normalizedPath === normalizedRepository) return;
        const name = path.replace(/\\/g, "/").split("/").pop() || path;
        const managed = normalizedPath.startsWith(`${worktreesDirectory}/`);
        worktrees.push({ name, path, branch, managed });
      });
      return worktrees;
    });
  }

  private assertRemovableWorktreePath(
    repoPath: string,
    worktreePath: string,
    managedCanonicalOnly: boolean,
  ) {
    return Effect.gen({ self: this }, function* () {
      if (managedCanonicalOnly) return;

      const managedRoot = NodePath.resolve(getMcodeDir(), "worktrees");
      const relativePath = NodePath.relative(managedRoot, NodePath.resolve(worktreePath));
      const isManagedPath = !(relativePath.startsWith("..") || NodePath.isAbsolute(relativePath));
      if (isManagedPath) return;

      const target = yield* worktreePromise(() => normalizeWorktreePath(worktreePath));
      const worktrees = yield* this.listWorktreesEffect(repoPath);
      const identities = yield* worktreePromise(() => Promise.all(
        worktrees.map((worktree) => normalizeWorktreePath(worktree.path, "lexical")),
      ));
      if (!identities.includes(target)) {
        return yield* Effect.fail(new GitWorktreeError({ cause: new Error(`worktreePath is not a managed or registered worktree: ${worktreePath}`) }));
      }
    });
  }

  private async createWorktreeRequest(
    repoPath: string,
    name: string,
    branchName: string | undefined,
    options: WorktreeCreationRequest["options"],
  ): Promise<WorktreeCreationRequest> {
    validateWorktreeName(name);
    if (!(await pathExists(repoPath))) throw new Error(`Repository path does not exist: ${repoPath}`);
    const branch = branchName ?? `mcode/${name}`;
    validateBranchName(branch);
    if (options.baseRef) validateBranchName(options.baseRef);
    const path = NodePath.join(await ensureManagedWorktreeBaseDir(repoPath), name);
    if (!options.onPathClaimed) await assertDestinationAbsent(path);
    return { branch, name, path, repoPath, options };
  }

  private shouldCreateBranch(request: WorktreeCreationRequest) {
    if (request.options.branchless) return Effect.succeed(false);
    return this.execEffect(["-C", request.repoPath, "rev-parse", "--verify", request.branch]).pipe(
      Effect.as(false), Effect.catch(() => Effect.succeed(true)),
    );
  }

  private rollbackInterruptedCreation(request: WorktreeCreationRequest, createdBranch: boolean) {
    return Effect.gen({ self: this }, function* () {
      // A concurrent Git client may have created the branch before our add started.
      const worktrees = yield* this.listWorktreesEffect(request.repoPath);
      const [target, identities] = yield* worktreePromise(() => Promise.all([
        normalizeWorktreePath(request.path),
        Promise.all(worktrees.map((worktree) => normalizeWorktreePath(worktree.path))),
      ]));
      const ownsCheckout = worktrees.some((worktree, index) =>
        identities[index] === target
        && worktree.branch === (request.options.branchless ? "(detached)" : request.branch),
      );
      if (!ownsCheckout) {
        if (request.options.onPathClaimed) yield* worktreePromise(() => removeClaimedDirectory(request.path));
        return;
      }
      const removalRequest = yield* this.createWorktreeRemovalRequest(request.repoPath, request.name, {
        worktreePath: request.path, deleteBranch: false,
      });
      yield* this.tryGitWorktreeRemoval(request.repoPath, request.path);
      yield* this.tryFallbackWorktreeRemoval(removalRequest);
      if (request.options.onPathClaimed) yield* worktreePromise(() => removeClaimedDirectory(request.path));
      yield* this.tryPruneWorktrees(request.repoPath);
      if (createdBranch) yield* this.tryDeleteWorktreeBranch(request.repoPath, request.branch, true);
    }).pipe(Effect.orDie);
  }

  private removeRegisteredMoveCheckout(
    repoPath: string, move: ProvisionedMoveCheckout, recordCheckoutCreated: () => Promise<void>,
  ): Effect.Effect<"unowned" | "kept" | "removed", GitWorktreeError> {
    return Effect.gen({ self: this }, function* () {
      const { id, worktreePath, checkoutCreated } = move;
      const { stdout } = yield* this.execEffect(["-C", repoPath, "worktree", "list", "--porcelain", "-z"]);
      const checkout = yield* worktreePromise(() => findCheckoutRecord(stdout, worktreePath));
      if (!checkout) return "unowned";
      const lock = checkout.find((field) => field === "locked" || field.startsWith("locked "));
      const lockReason = moveWorktreeLockReason(id);
      const ownsLock = lock === `locked ${lockReason}`;
      const matches = matchesMoveCheckout(checkout, move);
      const ownsCheckout = lock ? ownsLock : checkoutCreated && matches;
      if (!ownsCheckout) return "unowned";

      const [{ stdout: expectedCommonDir }, { stdout: actualCommonDir }] = yield* Effect.all([
        this.execEffect(["-C", repoPath, "rev-parse", "--path-format=absolute", "--git-common-dir"]),
        this.execEffect(["-C", worktreePath, "rev-parse", "--path-format=absolute", "--git-common-dir"]),
      ]);
      if (NodePath.relative(expectedCommonDir.trimEnd(), actualCommonDir.trimEnd()) !== "") return "unowned";

      // Git's worktree remove also deletes ignored files, so check before giving up the move lock.
      const { stdout: status } = yield* this.execEffect([
        "-C", worktreePath, "status", "--porcelain=v1", "-z",
        "--ignored=matching", "--untracked-files=all", "--ignore-submodules=none",
      ]);
      if (status.length > 0) return "kept";

      // Preserve the acknowledged ownership across unlock, removal and relocking on failure.
      yield* Effect.uninterruptible(Effect.gen({ self: this }, function* () {
        if (ownsLock) {
          // Keep ownership durable if removal fails or the server stops after unlocking.
          if (!checkoutCreated) yield* worktreePromise(recordCheckoutCreated);
          yield* this.execEffect(["-C", repoPath, "worktree", "unlock", worktreePath]);
        }
        yield* this.execEffect(["-C", repoPath, "worktree", "remove", worktreePath], { timeout: 30_000 }).pipe(
          Effect.catch((error) => Effect.gen({ self: this }, function* () {
            // An incomplete checkout may still need its lock to prove ownership on the next retry.
            if (ownsLock && !matches) {
              yield* this.execEffect(["-C", repoPath, "worktree", "lock", "--reason", lockReason, worktreePath]);
            }
            return yield* Effect.fail(error);
          })),
        );
      }));
      return "removed";
    });
  }

  private createWorktreeRemovalRequest(
    repoPath: string,
    name: string,
    options: RemoveWorktreeOptions,
  ): Effect.Effect<WorktreeRemovalRequest, GitWorktreeError> {
    return Effect.gen({ self: this }, function* () {
      yield* worktreeOperation(() => validateWorktreeName(name));
      const managedCanonicalOnly = options.managedCanonicalOnly === true;
      const requestedPath = options.worktreePath ?? NodePath.join(getManagedWorktreeBaseDir(repoPath), name);
      const path = managedCanonicalOnly
        ? yield* worktreePromise(() => this.worktreeSafety.resolveManagedWorktreeRemovalPath(requestedPath))
        : requestedPath;
      const branch = yield* worktreeOperation(() => resolveWorktreeBranch(name, options));
      yield* this.assertRemovableWorktreePath(repoPath, path, managedCanonicalOnly);
      const identity = yield* worktreePromise(() => normalizeWorktreePath(path));
      return { branch, forceDeleteBranch: options.forceDeleteBranch === true, path, requestedPath, identity, managedCanonicalOnly };
    });
  }

  private assertRemovalPathUnchanged(request: WorktreeRemovalRequest) {
    return Effect.gen({ self: this }, function* () {
      if (request.managedCanonicalOnly) {
        const current = yield* worktreePromise(() =>
          this.worktreeSafety.resolveManagedWorktreeRemovalPath(request.requestedPath),
        );
        if (current !== request.path) {
          return yield* Effect.fail(new GitWorktreeError({
            cause: new NonCanonicalManagedWorktreePathError(request.requestedPath),
          }));
        }
        return true;
      }
      // A link or junction at the path, or a swapped ancestor, would point the recursive delete elsewhere.
      const entry = yield* worktreePromise(() => statIfPresent(request.path));
      if (!entry) return false;
      const identity = yield* worktreePromise(() => normalizeWorktreePath(request.path));
      if (entry.isSymbolicLink() || !entry.isDirectory() || identity !== request.identity) {
        return yield* Effect.fail(new GitWorktreeError({
          cause: new Error(`Worktree path changed before removal: ${request.path}`),
        }));
      }
      return true;
    });
  }

  private tryGitWorktreeRemoval(repoPath: string, worktreePath: string) {
    return this.execEffect(
      ["-C", repoPath, "worktree", "remove", worktreePath, "--force", "--force"],
      { timeout: 30_000 },
    ).pipe(Effect.asVoid, Effect.catch((error) => Effect.sync(() => {
      logger.warn("git worktree remove failed", { wtPath: worktreePath, error: gitErrorMessage(error.cause) });
    })));
  }

  private tryFallbackWorktreeRemoval(request: WorktreeRemovalRequest) {
    return Effect.gen({ self: this }, function* () {
      const worktreePath = request.path;
      if (!(yield* worktreePromise(() => pathExists(worktreePath)))) return;
      logger.warn(
        "Worktree directory still exists after git remove, falling back to bounded child removal",
        { wtPath: worktreePath },
      );
      const removal = this.worktreeDirectoryRemover.removeEffect
        ? this.worktreeDirectoryRemover.removeEffect(worktreePath).pipe(
          Effect.mapError((error) => new GitWorktreeError({ cause: error.cause })),
        )
        : worktreePromise(() => this.worktreeDirectoryRemover.remove(worktreePath));
      yield* Effect.gen({ self: this }, function* () {
        // Git removal awaited up to its timeout; prove the path still resolves where it did before deleting it.
        if (!(yield* this.assertRemovalPathUnchanged(request))) return;
        yield* removal;
      }).pipe(
        Effect.tapError((error) => Effect.sync(() => {
          logger.error("Fallback worktree removal failed", { wtPath: worktreePath, error: gitErrorMessage(error.cause) });
        })),
      );
    });
  }

  private tryPruneWorktrees(repoPath: string) {
    return this.execEffect(["-C", repoPath, "worktree", "prune"], { timeout: 10_000 }).pipe(
      Effect.asVoid, Effect.catch((error) => Effect.sync(() => {
        logger.warn("git worktree prune failed", { error: gitErrorMessage(error.cause) });
      })),
    );
  }

  private tryDeleteWorktreeBranch(
    repoPath: string,
    branch: string | null,
    forceDeleteBranch: boolean,
  ) {
    if (!branch) return Effect.void;
    return this.execEffect(
      ["-C", repoPath, "branch", forceDeleteBranch ? "-D" : "-d", branch],
      { timeout: 10_000 },
    ).pipe(Effect.asVoid, Effect.catch((error) => Effect.sync(() => {
      logger.warn("Branch deletion failed (may not exist)", { branch, error: gitErrorMessage(error.cause) });
    })));
  }

  private removeEmptyManagedParentDirs(worktreePath: string) {
    return Effect.gen({ self: this }, function* () {
      const managedRoot = NodePath.resolve(getMcodeDir(), "worktrees");
      if (!isManagedWorktreeDescendant(managedRoot, worktreePath)) return true;

      let current = NodePath.dirname(NodePath.resolve(worktreePath));
      while (current !== managedRoot) {
        const result = yield* Effect.result(this.rmdirWithRetry(current));
        if (Result.isSuccess(result)) {
          logger.info("Removed empty managed worktree parent dir", { path: current });
          current = NodePath.dirname(current);
        } else {
          const error = result.failure.cause;
          const outcome = managedParentRemovalOutcome(error);
          if (outcome === "stop") break;
          if (outcome === "continue") {
            current = NodePath.dirname(current);
            continue;
          }
          logger.warn("Failed to remove empty managed worktree parent dir", {
            path: current,
            error: gitErrorMessage(error),
          });
          return false;
        }
      }
      return true;
    });
  }

  private rmdirWithRetry(directory: string) {
    return Effect.gen(function* () {
      for (let attempt = 0; ; attempt += 1) {
        const result = yield* Effect.result(worktreePromise(() => NodeFSPromises.rmdir(directory)));
        if (Result.isSuccess(result)) return;
        const code = errorCode(result.failure.cause);
        if ((code === "EBUSY" || code === "EPERM") && attempt < PARENT_RMDIR_MAX_RETRIES - 1) {
          yield* Effect.sleep(PARENT_RMDIR_RETRY_DELAY_MS);
          continue;
        }
        return yield* Effect.fail(result.failure);
      }
    });
  }

  private execEffect(args: string[], options?: GitExecOptions): Effect.Effect<GitExecResult, GitWorktreeError> {
    return this.gitExecutor.execEffect
      ? this.gitExecutor.execEffect(args, options).pipe(Effect.mapError((error) => new GitWorktreeError({ cause: error.cause })))
      : worktreePromise(() => options === undefined ? this.gitExecutor.exec(args) : this.gitExecutor.exec(args, options));
  }

  private requireWorkspace(workspaceId: string) {
    const workspace = this.workspaceRepo.findById(workspaceId);
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`);
    return workspace;
  }
}

async function normalizeWorktreePath(path: string, unreadable: "throw" | "lexical" = "throw"): Promise<string> {
  const resolvedPath = NodePath.resolve(path);
  // Only absence keeps the lexical identity for a removal prerequisite; any other failure must stop it, not read as
  // unregistered. A plain listing still shows an entry it cannot read rather than failing the whole repository.
  const identityPath = await NodeFSPromises.realpath(resolvedPath).catch((error: NodeJS.ErrnoException) => {
    if (unreadable === "lexical" || error.code === "ENOENT" || error.code === "ENOTDIR") return resolvedPath;
    throw error;
  });
  return identityPath.replace(/\\/g, "/").toLowerCase().replace(/\/+$/, "");
}

type ProvisionedMoveCheckout = { id: string; worktreePath: string; branch: string; detachedCommit: string | null; pathClaimed: boolean; checkoutCreated: boolean };

function moveWorktreeLockReason(moveId: string): string {
  return `mcode-move ${moveId}`;
}

function matchesMoveCheckout(checkout: string[], { branch, detachedCommit }: ProvisionedMoveCheckout): boolean {
  return detachedCommit === null
    ? checkout.includes(`branch refs/heads/${branch}`)
    : checkout.includes("detached") && checkout.includes(`HEAD ${detachedCommit}`);
}

async function findCheckoutRecord(output: string, worktreePath: string): Promise<string[] | undefined> {
  const realPath = await NodeFSPromises.realpath(worktreePath);
  for (const record of output.split("\0\0")) {
    const [entry, ...checkout] = record.split("\0");
    if (!entry?.startsWith("worktree ")) continue;
    const registeredPath = entry.slice("worktree ".length);
    if (NodePath.relative(worktreePath, registeredPath) === "" || NodePath.relative(realPath, registeredPath) === "") return checkout;
  }
  return undefined;
}

function createWorktreeArgs(request: WorktreeCreationRequest, createdBranch: boolean): string[] {
  const args = ["-C", request.repoPath, "worktree", "add"];
  if (request.options.moveId) args.push("--lock", "--reason", moveWorktreeLockReason(request.options.moveId));
  if (request.options.branchless) return [...args, "--detach", request.path, request.options.startPoint ?? request.branch];
  if (!createdBranch) return [...args, request.path, request.branch];
  args.push(request.path, "-b", request.branch);
  if (request.options.baseRef) args.push(request.options.baseRef);
  return args;
}

function resolveWorktreeBranch(name: string, options: RemoveWorktreeOptions): string | null {
  if (options.deleteBranch === false) return null;
  const branch = options.branchName ?? `mcode/${name}`;
  validateBranchName(branch);
  return branch;
}

function isManagedWorktreeDescendant(managedRoot: string, worktreePath: string): boolean {
  const relativePath = NodePath.relative(managedRoot, NodePath.resolve(worktreePath));
  return !relativePath.startsWith("..") && !NodePath.isAbsolute(relativePath);
}

function managedParentRemovalOutcome(error: unknown): "stop" | "continue" | "fail" {
  const code = errorCode(error);
  if (code === "ENOTEMPTY" || code === "EEXIST") return "stop";
  if (code === "ENOENT") return "continue";
  return "fail";
}

function errorCode(error: unknown): string {
  if (!error || typeof error !== "object" || !("code" in error)) return "";
  return String((error as NodeJS.ErrnoException).code);
}

async function assertDestinationAbsent(path: string): Promise<void> {
  if (await pathExists(path)) throw new Error(`Worktree directory already exists: ${path}`);
}

async function statIfPresent(path: string) {
  try {
    return await NodeFSPromises.lstat(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    return null;
  }
}

async function removeClaimedDirectory(path: string): Promise<"removed" | "missing" | "unowned"> {
  // Another Git client can use the empty directory between mkdir and worktree add.
  try {
    await NodeFSPromises.rmdir(path);
    return "removed";
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return "missing";
    if (code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOTDIR") return "unowned";
    throw error;
  }
}

function gitErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
