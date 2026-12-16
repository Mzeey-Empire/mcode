import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { getMcodeDir, logger, validateWorktreeName } from "@mcode/shared";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import { pathExists } from "../../../shared/filesystem/path-existence.js";
import { normalizePathForComparisonAsync } from "../../../shared/filesystem/path-identity.js";
import { WorktreeDirectoryRemover } from "../worktrees/worktree-directory-remover.js";
import type { GitExecOptions, GitExecutor } from "./execution/index.js";
import {
  GitRepositoryService,
  normalizeRemoteIdentity,
  normalizedRepositoryKey,
  type NormalizedGitRemote,
} from "./git-repository-service.js";
import {
  ensureManagedWorktreeBaseDir,
  getManagedWorktreeBaseDir,
  isPathWithin,
} from "./managed-worktree-paths.js";
import { RepositoryGitMutationLock } from "./repository-git-mutation-lock.js";

/** Immutable pull request head needed for local Review worktree setup. */
export interface PullRequestReviewGitSource {
  repositoryNodeId: string;
  pullRequestNumber: number;
  baseRepositoryUrl: string;
  headRepositoryNodeId: string;
  headRepositoryUrl: string;
  headOwner: string;
  headRef: string;
  headOid: string;
}

/** Registered compatible worktree offered through an opaque server-issued ID. */
export interface PullRequestReviewGitCandidate {
  candidateId: string;
  name: string;
  path: string;
  branch: string;
  managed: boolean;
}

/** Receives safe progress text for one pull request Review checkout operation. */
export interface PullRequestReviewGitObserver {
  output(content: string): void;
}

/** Result of provisioning or explicitly reusing a local Review worktree. */
export type PullRequestReviewGitProvisionResult =
  | { kind: "requires_reuse"; candidate: PullRequestReviewGitCandidate }
  | {
      kind: "ready";
      disposition: "created" | "reused";
      path: string;
      name: string;
      branch: string;
      managed: boolean;
      pushRemote: string;
      pushRef: string;
      managedRemoteName: string | null;
      rollback: () => Promise<void>;
    };

/** Confirmed choice for creating or reusing a Review worktree. */
export type PullRequestReviewGitProvisionRequest =
  | { action: "create_new"; worktreeName: string }
  | { action: "reuse_existing"; candidateId: string };

/** Typed local Git failure translated to a pull request RPC error. */
export class PullRequestReviewGitError extends Error {
  constructor(
    readonly code: "workspace_mapping_missing" | "head_missing" | "branch_occupied" | "branch_diverged" | "path_collision" | "conflict",
    message: string,
  ) {
    super(message);
    this.name = "PullRequestReviewGitError";
  }
}

interface ReviewBranchRecord {
  name: string;
  oid: string;
  upstream: string;
  worktreePath: string;
}

interface ReviewProvisionAttempt {
  repoPath: string;
  remoteName: string;
  createdRemote: boolean;
  remoteTrackingRef: string;
  previousRemoteTrackingOid: string | null;
  fetchedOid: string;
  immutableRef: string;
  createdImmutableRef: boolean;
  /**
   * Destination this attempt made with mkdir, held until Git adds a checkout there. It stays set
   * after a failed add whether or not Git registered the path before failing.
   */
  claimedWorktreePath: string | null;
  createdWorktreePath: string | null;
  createdBranch: string | null;
}

function safeReviewRefComponent(value: string): string {
  const readable = value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  const hash = NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 10);
  return `${readable.slice(0, 30) || "repository"}-${hash}`;
}

function sanitizeReviewBranchPart(value: string): string {
  return value.replace(/[^A-Za-z0-9._/-]+/g, "-").replace(/\.{2,}/g, ".").replace(/[/.]+$/g, "").replace(/^[-/.]+/g, "") || "review";
}

function sanitizeReviewBranchAtom(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/\.{2,}/g, ".").replace(/^[-.]+|[-.]+$/g, "") || "review";
}

function assertSafeReviewBranch(value: string, label: string): void {
  if (value.length === 0 || value.length > 255 || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) || value.includes("..") || value.includes("@{") || value.endsWith("/") || value.endsWith(".") || value.includes("//")) {
    throw new PullRequestReviewGitError("head_missing", `${label} is not a safe Git branch ref.`);
  }
}

function hasInvalidPullRequestReviewSource(source: PullRequestReviewGitSource): boolean {
  return hasInvalidRepositoryNodeIds(source)
    || hasInvalidPullRequestNumber(source.pullRequestNumber)
    || !/^[0-9a-f]{40,64}$/i.test(source.headOid)
    || !normalizedRepositoryKey(source.baseRepositoryUrl)
    || !normalizedRepositoryKey(source.headRepositoryUrl);
}

function hasInvalidRepositoryNodeIds(source: PullRequestReviewGitSource): boolean {
  return !source.repositoryNodeId
    || source.repositoryNodeId.length > 256
    || !source.headRepositoryNodeId
    || source.headRepositoryNodeId.length > 256;
}

function hasInvalidPullRequestNumber(pullRequestNumber: number): boolean {
  return !Number.isInteger(pullRequestNumber)
    || pullRequestNumber <= 0
    || pullRequestNumber > 2_147_483_647;
}

function isCompatibleReviewBranch(
  branch: ReviewBranchRecord,
  source: PullRequestReviewGitSource,
  expectedUpstream: string,
): boolean {
  return branch.oid.toLowerCase() === source.headOid.toLowerCase()
    && branch.upstream === expectedUpstream
    && branch.worktreePath.length > 0;
}

function reviewImmutableRef(source: PullRequestReviewGitSource): string {
  return `refs/mcode/pull-requests/${safeReviewRefComponent(source.repositoryNodeId)}/${source.pullRequestNumber}/${source.headOid.toLowerCase()}`;
}

function reviewBranchCandidates(source: PullRequestReviewGitSource): string[] {
  const candidates = [exactReviewHeadBranchName(source)];
  const fallback = fallbackReviewBranchName(source);
  for (let suffix = 1; suffix <= 99; suffix += 1) {
    candidates.push(suffixedReviewBranchName(fallback, suffix));
  }
  return candidates.filter((candidate): candidate is string => candidate !== null);
}

function exactReviewHeadBranchName(source: PullRequestReviewGitSource): string | null {
  const baseKey = normalizedRepositoryKey(source.baseRepositoryUrl);
  const headKey = normalizedRepositoryKey(source.headRepositoryUrl);
  return baseKey === headKey && source.headRef.length <= 100 ? source.headRef : null;
}

function fallbackReviewBranchName(source: PullRequestReviewGitSource): string {
  return sanitizeReviewBranchPart(
    `mcode/pr-${source.pullRequestNumber}-${sanitizeReviewBranchAtom(source.headOwner)}-${sanitizeReviewBranchAtom(source.headRef)}-${source.headOid.slice(0, 7)}`,
  ).slice(0, 100);
}

function suffixedReviewBranchName(fallback: string, suffix: number): string {
  const suffixText = suffix === 1 ? "" : `-${suffix}`;
  return `${fallback.slice(0, 100 - suffixText.length)}${suffixText}`;
}

function isReusableReviewBranch(
  branch: ReviewBranchRecord,
  source: PullRequestReviewGitSource,
  remoteName: string,
): boolean {
  return !branch.worktreePath
    && branch.oid.toLowerCase() === source.headOid.toLowerCase()
    && branch.upstream === `${remoteName}/${source.headRef}`;
}

/**
 * Awaited form of `fs.realpathSync`. The promise API resolves through libuv and expands Windows 8.3 aliases,
 * which would change the path an existing Review candidate shows and reuses.
 */
function realpathKeepingShortNames(path: string): Promise<string> {
  return NodeUtil.promisify(NodeFS.realpath)(path);
}

function unavailableReviewBranchError(sawDivergence: boolean): PullRequestReviewGitError {
  return new PullRequestReviewGitError(
    sawDivergence ? "branch_diverged" : "branch_occupied",
    sawDivergence
      ? "Every safe Review branch candidate is occupied by different history or tracking."
      : "No safe local Review branch name is available.",
  );
}

/** Provisions and validates Review worktrees for immutable pull request heads. */
export class PullRequestReviewGitService {
  private readonly worktreeDirectoryRemover: WorktreeDirectoryRemover;
  private readonly repositoryMutationLock: RepositoryGitMutationLock;
  private readonly gitRepository: GitRepositoryService;

  constructor(
    private readonly gitExecutor: GitExecutor,
    gitRepository: GitRepositoryService,
    private readonly hostRuntime: HostRuntime,
    worktreeDirectoryRemover?: WorktreeDirectoryRemover,
    repositoryMutationLock?: RepositoryGitMutationLock,
  ) {
    this.worktreeDirectoryRemover = worktreeDirectoryRemover
      ?? new WorktreeDirectoryRemover({ platform: this.hostRuntime.platform });
    this.repositoryMutationLock = repositoryMutationLock
      ?? new RepositoryGitMutationLock(this.hostRuntime);
    this.gitRepository = gitRepository;
  }

  /** Resolve a server-owned Review worktree leaf beneath the managed worktree root. */
  async getReviewWorktreeDestination(repoPath: string, worktreeName: string): Promise<string> {
    validateWorktreeName(worktreeName);
    const base = NodePath.resolve(getManagedWorktreeBaseDir(repoPath));
    const destination = NodePath.resolve(base, worktreeName);
    const [within, baseIdentity, destinationIdentity] = await Promise.all([
      isPathWithin(base, destination, this.hostRuntime.platform),
      normalizePathForComparisonAsync(base, this.hostRuntime.platform),
      normalizePathForComparisonAsync(destination, this.hostRuntime.platform),
    ]);
    if (!within || baseIdentity === destinationIdentity) {
      throw new PullRequestReviewGitError(
        "path_collision",
        "The Review worktree destination is outside managed storage.",
      );
    }
    return destination;
  }

  /** Find existing registered worktrees that exactly track the immutable pull request head. */
  async findCompatiblePullRequestReviewWorktrees(
    repoPath: string,
    source: PullRequestReviewGitSource,
    observer?: PullRequestReviewGitObserver,
  ): Promise<PullRequestReviewGitCandidate[]> {
    this.validatePullRequestReviewSource(source);
    observer?.output("Checking compatible Review worktrees.\n");
    const remotes = await this.gitRepository.listNormalizedRemotes(
      repoPath,
      this.gitOutputCallbacks(observer),
    );
    const headKey = normalizedRepositoryKey(source.headRepositoryUrl);
    if (!headKey) return [];
    const matchingRemotes = remotes.filter(
      (item) => normalizedRepositoryKey(item.webUrl) === headKey,
    );
    const safeRemotes: NormalizedGitRemote[] = [];
    for (const remote of matchingRemotes) {
      if (await this.remotePushTargetMatches(repoPath, remote, headKey, observer)) {
        safeRemotes.push(remote);
      }
    }
    if (safeRemotes.length === 0) return [];
    const branches = await this.listReviewBranches(repoPath, observer);
    const matches = safeRemotes.flatMap((remote) =>
      branches
        .filter((branch) =>
          branch.oid.toLowerCase() === source.headOid.toLowerCase()
          && branch.upstream === `${remote.name}/${source.headRef}`
          && branch.worktreePath.length > 0,
        )
        .map((branch) => ({ remote, branch })),
    ).slice(0, 20);
    const candidates = await Promise.all(matches.map(({ remote, branch }) =>
      this.toReviewCandidate(repoPath, source, remote.name, branch),
    ));
    return candidates.filter((candidate): candidate is PullRequestReviewGitCandidate => candidate !== null);
  }

  /**
   * Fetch and verify an exact pull request head, then create or explicitly reuse
   * a compatible worktree without changing the Workspace checkout.
   */
  async provisionPullRequestReviewWorktree(
    repoPath: string,
    source: PullRequestReviewGitSource,
    request: PullRequestReviewGitProvisionRequest,
    observer?: PullRequestReviewGitObserver,
  ): Promise<PullRequestReviewGitProvisionResult> {
    return this.withReviewWorktreeMutationLock(repoPath, () =>
      this.provisionPullRequestReviewWorktreeLocked(repoPath, source, request, observer),
    );
  }

  /** Hold the repository mutation lock through provisioning and caller persistence. */
  async provisionPullRequestReviewWorktreeAndCommit<T>(
    repoPath: string,
    source: PullRequestReviewGitSource,
    request: PullRequestReviewGitProvisionRequest,
    commit: (
      provisioned: Extract<PullRequestReviewGitProvisionResult, { kind: "ready" }>,
    ) => Promise<T> | T,
    observer?: PullRequestReviewGitObserver,
    rollbackOnCommitFailure: (error: unknown) => boolean = () => true,
  ): Promise<
    | Extract<PullRequestReviewGitProvisionResult, { kind: "requires_reuse" }>
    | { kind: "committed"; value: T }
  > {
    return this.withReviewWorktreeMutationLock(repoPath, async () => {
      const provisioned = await this.provisionPullRequestReviewWorktreeLocked(
        repoPath,
        source,
        request,
        observer,
      );
      if (provisioned.kind === "requires_reuse") return provisioned;
      try {
        return { kind: "committed" as const, value: await commit(provisioned) };
      } catch (error) {
        if (rollbackOnCommitFailure(error)) await provisioned.rollback();
        throw error;
      }
    });
  }

  private async provisionPullRequestReviewWorktreeLocked(
    repoPath: string,
    source: PullRequestReviewGitSource,
    request: PullRequestReviewGitProvisionRequest,
    observer?: PullRequestReviewGitObserver,
  ): Promise<PullRequestReviewGitProvisionResult> {
    this.validatePullRequestReviewSource(source);
    const attempt = await this.preparePullRequestReviewFetch(repoPath, source, observer);
    let completed = false;

    try {
      const result = await this.provisionReviewWorktreeForAttempt(repoPath, source, request, attempt, observer);
      completed = true;
      return result;
    } catch (error) {
      if (!completed) await this.rollbackPullRequestReviewAttempt(attempt, observer);
      throw error;
    }
  }

  /**
   * Push one linked Review branch to its persisted explicit target without force.
   * `source` is HEAD for a branch push, or the exact SHA a commit request made, so a
   * checkout switched while the push waited cannot change what is pushed.
   */
  async pushPullRequestReviewBranch(
    repoPath: string,
    pushRemote: string,
    pushRef: string,
    expectedHeadRepositoryUrl: string,
    source = "HEAD",
  ): Promise<void> {
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(pushRemote)) {
      throw new Error("Invalid Review push remote.");
    }
    if (source !== "HEAD" && !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(source)) {
      throw new Error("Invalid Review push source.");
    }
    assertSafeReviewBranch(pushRef, "Review push ref");
    const expectedRepositoryKey = normalizedRepositoryKey(expectedHeadRepositoryUrl);
    const remote = (await this.gitRepository.listNormalizedRemotes(repoPath)).find(
      (item) => item.name === pushRemote,
    );
    if (
      !expectedRepositoryKey
      || !remote
      || normalizedRepositoryKey(remote.webUrl) !== expectedRepositoryKey
      || !(await this.remotePushTargetMatches(repoPath, remote, expectedRepositoryKey))
    ) {
      throw new PullRequestReviewGitError(
        "conflict",
        "The Review push remote no longer targets the pull request head repository.",
      );
    }
    await this.gitExecutor.exec(
      ["-C", repoPath, "fetch", "--no-tags", pushRemote, `refs/heads/${pushRef}`],
      { timeout: 60_000 },
    );
    try {
      await this.gitExecutor.exec(
        ["-C", repoPath, "merge-base", "--is-ancestor", "FETCH_HEAD", source],
        { timeout: 10_000 },
      );
    } catch {
      throw new PullRequestReviewGitError(
        "branch_diverged",
        "The remote pull request branch advanced outside this local branch.",
      );
    }
    await this.gitExecutor.exec(
      ["-C", repoPath, "push", pushRemote, `${source}:refs/heads/${pushRef}`],
      { timeout: 60_000 },
    );
  }

  /** Serialize Review provisioning and cleanup mutations for one repository. */
  async withReviewWorktreeMutationLock<T>(
    repoPath: string,
    work: () => Promise<T>,
  ): Promise<T> {
    return this.repositoryMutationLock.run(repoPath, work);
  }

  /** Run one Review Git command and stream output only when the caller requests observation. */
  private async execReviewGit(
    args: string[],
    options: GitExecOptions,
    observer?: PullRequestReviewGitObserver,
    displayLine?: string,
  ) {
    if (displayLine) observer?.output(displayLine);
    return await this.gitExecutor.exec(args, {
      ...options,
      ...this.gitOutputCallbacks(observer),
    });
  }

  private gitOutputCallbacks(
    observer?: PullRequestReviewGitObserver,
  ): Pick<GitExecOptions, "onStdout" | "onStderr"> {
    if (!observer) return {};
    return {
      onStdout: (content) => observer.output(content),
      onStderr: (content) => observer.output(content),
    };
  }

  private validatePullRequestReviewSource(source: PullRequestReviewGitSource): void {
    if (hasInvalidPullRequestReviewSource(source)) {
      throw new PullRequestReviewGitError(
        "head_missing",
        "The pull request head metadata is invalid.",
      );
    }
    assertSafeReviewBranch(source.headRef, "Pull request head ref");
  }

  private async provisionReviewWorktreeForAttempt(
    repoPath: string,
    source: PullRequestReviewGitSource,
    request: PullRequestReviewGitProvisionRequest,
    attempt: ReviewProvisionAttempt,
    observer?: PullRequestReviewGitObserver,
  ): Promise<PullRequestReviewGitProvisionResult> {
    observer?.output("Checking the selected Review worktree.\n");
    const branches = await this.listReviewBranches(repoPath, observer);
    const compatibleWorktrees = await this.compatibleReviewWorktrees(repoPath, source, attempt.remoteName, branches);
    if (request.action === "reuse_existing") {
      return this.reuseReviewWorktree(request, source, attempt, compatibleWorktrees, observer);
    }
    if (compatibleWorktrees.length > 0) {
      await this.rollbackPullRequestReviewAttempt(attempt, observer);
      return { kind: "requires_reuse", candidate: compatibleWorktrees[0]! };
    }
    return this.createReviewWorktree(repoPath, source, request, attempt, branches, observer);
  }

  private async compatibleReviewWorktrees(
    repoPath: string,
    source: PullRequestReviewGitSource,
    remoteName: string,
    branches: readonly ReviewBranchRecord[],
  ): Promise<PullRequestReviewGitCandidate[]> {
    const expectedUpstream = `${remoteName}/${source.headRef}`;
    const compatibleBranches = branches.filter((branch) => isCompatibleReviewBranch(branch, source, expectedUpstream));
    const candidates = await Promise.all(
      compatibleBranches.map((branch) => this.toReviewCandidate(repoPath, source, remoteName, branch)),
    );
    return candidates.filter((candidate): candidate is PullRequestReviewGitCandidate => candidate !== null);
  }

  private async reuseReviewWorktree(
    request: Extract<PullRequestReviewGitProvisionRequest, { action: "reuse_existing" }>,
    source: PullRequestReviewGitSource,
    attempt: ReviewProvisionAttempt,
    candidates: readonly PullRequestReviewGitCandidate[],
    observer?: PullRequestReviewGitObserver,
  ): Promise<Extract<PullRequestReviewGitProvisionResult, { kind: "ready" }>> {
    const candidate = candidates.find((item) => item.candidateId === request.candidateId);
    if (!candidate) {
      throw new PullRequestReviewGitError(
        "conflict",
        "The selected Review worktree is no longer compatible with this pull request head.",
      );
    }
    observer?.output("Reusing the compatible Review worktree.\n");
    await this.deleteReviewImmutableRef(attempt, observer);
    return this.reviewWorktreeReadyResult("reused", source, attempt, candidate, observer);
  }

  private async createReviewWorktree(
    repoPath: string,
    source: PullRequestReviewGitSource,
    request: Extract<PullRequestReviewGitProvisionRequest, { action: "create_new" }>,
    attempt: ReviewProvisionAttempt,
    branches: ReviewBranchRecord[],
    observer?: PullRequestReviewGitObserver,
  ): Promise<Extract<PullRequestReviewGitProvisionResult, { kind: "ready" }>> {
    const destination = await this.getReviewWorktreeDestination(repoPath, request.worktreeName);
    const selected = await this.selectReviewBranch(repoPath, source, attempt.remoteName, branches, observer);
    // After branch selection, so a directory that appears during it is refused, not adopted.
    await this.claimFreshManagedReviewDestination(repoPath, destination, attempt);
    const canonicalDestination = await this.addReviewWorktree(repoPath, source, attempt, destination, selected, observer);
    await this.deleteReviewImmutableRef(attempt, observer);
    return this.reviewWorktreeReadyResult("created", source, attempt, {
      path: canonicalDestination,
      name: request.worktreeName,
      branch: selected.name,
      managed: true,
    }, observer);
  }

  private async addReviewWorktree(
    repoPath: string,
    source: PullRequestReviewGitSource,
    attempt: ReviewProvisionAttempt,
    destination: string,
    selected: { name: string; created: boolean },
    observer?: PullRequestReviewGitObserver,
  ): Promise<string> {
    if (selected.created) {
      attempt.createdBranch = selected.name;
      await this.execReviewGit(
        ["-C", repoPath, "worktree", "add", "-b", selected.name, destination, attempt.immutableRef],
        { timeout: 60_000 },
        observer,
        "Preparing the Review checkout.\n",
      );
    } else {
      await this.execReviewGit(
        ["-C", repoPath, "worktree", "add", destination, selected.name],
        { timeout: 60_000 },
        observer,
        "Preparing the Review checkout.\n",
      );
    }
    attempt.claimedWorktreePath = null;
    attempt.createdWorktreePath = destination;
    const canonicalDestination = await this.assertReviewWorktreeDestination(repoPath, destination);
    attempt.createdWorktreePath = canonicalDestination;
    if (selected.created) await this.setReviewBranchUpstream(repoPath, source, attempt.remoteName, selected.name, observer);
    return canonicalDestination;
  }

  private async assertReviewWorktreeDestination(repoPath: string, destination: string): Promise<string> {
    const canonicalDestination = await NodeFSPromises.realpath(destination);
    const canonicalBase = await NodeFSPromises.realpath(getManagedWorktreeBaseDir(repoPath));
    if (!(await isPathWithin(canonicalBase, canonicalDestination, this.hostRuntime.platform))) {
      throw new PullRequestReviewGitError("path_collision", "The created Review worktree escaped managed storage.");
    }
    return canonicalDestination;
  }

  private async setReviewBranchUpstream(
    repoPath: string,
    source: PullRequestReviewGitSource,
    remoteName: string,
    branchName: string,
    observer?: PullRequestReviewGitObserver,
  ): Promise<void> {
    await this.execReviewGit(
      ["-C", repoPath, "branch", `--set-upstream-to=${remoteName}/${source.headRef}`, branchName],
      { timeout: 10_000 },
      observer,
      "Setting the Review branch upstream.\n",
    );
  }

  private reviewWorktreeReadyResult(
    disposition: "created" | "reused",
    source: PullRequestReviewGitSource,
    attempt: ReviewProvisionAttempt,
    candidate: Pick<PullRequestReviewGitCandidate, "path" | "name" | "branch" | "managed">,
    observer?: PullRequestReviewGitObserver,
  ): Extract<PullRequestReviewGitProvisionResult, { kind: "ready" }> {
    return {
      kind: "ready",
      disposition,
      ...candidate,
      pushRemote: attempt.remoteName,
      pushRef: source.headRef,
      managedRemoteName: attempt.createdRemote ? attempt.remoteName : null,
      rollback: this.createReviewRollback(attempt, observer),
    };
  }

  private async listReviewBranches(
    repoPath: string,
    observer?: PullRequestReviewGitObserver,
  ): Promise<ReviewBranchRecord[]> {
    let stdout: string;
    try {
      ({ stdout } = await this.execReviewGit(
        [
          "-C",
          repoPath,
          "for-each-ref",
          "--format=%(refname:short)%09%(objectname)%09%(upstream:short)%09%(worktreepath)",
          "refs/heads",
        ],
        { timeout: 10_000 },
        observer,
      ));
    } catch {
      return [];
    }
    return stdout
      .split("\n")
      .slice(0, 1_024)
      .flatMap((line) => {
        if (!line) return [];
        const [name = "", oid = "", upstream = "", worktreePath = ""] = line.split("\t");
        if (!name || !/^[0-9a-f]{40,64}$/i.test(oid)) return [];
        return [{ name, oid, upstream, worktreePath }];
      });
  }

  private async toReviewCandidate(
    repoPath: string,
    source: PullRequestReviewGitSource,
    remoteName: string,
    branch: ReviewBranchRecord,
  ): Promise<PullRequestReviewGitCandidate | null> {
    if (!branch.worktreePath) return null;
    let canonicalPath: string;
    try {
      canonicalPath = await realpathKeepingShortNames(branch.worktreePath);
    } catch {
      return null;
    }
    const [normalizedPath, normalizedRepoPath] = await Promise.all([
      normalizePathForComparisonAsync(canonicalPath, this.hostRuntime.platform),
      normalizePathForComparisonAsync(repoPath, this.hostRuntime.platform),
    ]);
    const candidateId = NodeCrypto.createHash("sha256")
      .update([
        normalizedRepoPath,
        source.repositoryNodeId,
        String(source.pullRequestNumber),
        source.headOid.toLowerCase(),
        remoteName,
        branch.name,
        normalizedPath,
      ].join("\0"))
      .digest("base64url");
    let managed = false;
    const managedRoot = getManagedWorktreeBaseDir(repoPath);
    try {
      const canonicalManagedRoot = await NodeFSPromises.realpath(managedRoot);
      managed = await isPathWithin(canonicalManagedRoot, canonicalPath, this.hostRuntime.platform);
    } catch {
      managed = false;
    }
    return {
      candidateId,
      name: (NodePath.basename(canonicalPath) || "worktree").slice(0, 100),
      path: canonicalPath,
      branch: branch.name,
      managed,
    };
  }

  private async preparePullRequestReviewFetch(
    repoPath: string,
    source: PullRequestReviewGitSource,
    observer?: PullRequestReviewGitObserver,
  ): Promise<ReviewProvisionAttempt> {
    await this.assertReviewRepositoryAvailable(repoPath);
    observer?.output("Resolving a remote for the pull request head.\n");
    const remotes = await this.gitRepository.listNormalizedRemotes(
      repoPath,
      this.gitOutputCallbacks(observer),
    );
    const baseKey = normalizedRepositoryKey(source.baseRepositoryUrl)!;
    const headKey = normalizedRepositoryKey(source.headRepositoryUrl)!;
    const baseRemote = this.requireBaseReviewRemote(remotes, baseKey);
    const remote = await this.resolveReviewRemote(repoPath, source, remotes, baseRemote, baseKey, headKey, observer);
    const attempt = await this.createReviewProvisionAttempt(repoPath, source, remote, observer);
    return this.fetchPullRequestReviewHead(attempt, source, observer);
  }

  private async assertReviewRepositoryAvailable(repoPath: string): Promise<void> {
    if (!(await pathExists(repoPath))) {
      throw new PullRequestReviewGitError(
        "workspace_mapping_missing",
        "The mapped Workspace repository is unavailable.",
      );
    }
  }

  private requireBaseReviewRemote(
    remotes: readonly NormalizedGitRemote[],
    baseKey: string,
  ): NormalizedGitRemote {
    const baseRemote = remotes.find((remote) => normalizedRepositoryKey(remote.webUrl) === baseKey);
    if (!baseRemote) {
      throw new PullRequestReviewGitError(
        "workspace_mapping_missing",
        "The mapped Workspace no longer has a matching repository remote.",
      );
    }
    return baseRemote;
  }

  private async resolveReviewRemote(
    repoPath: string,
    source: PullRequestReviewGitSource,
    remotes: readonly NormalizedGitRemote[],
    baseRemote: NormalizedGitRemote,
    baseKey: string,
    headKey: string,
    observer?: PullRequestReviewGitObserver,
  ): Promise<{ remote: NormalizedGitRemote; created: boolean }> {
    const existing = await this.findReviewHeadRemote(repoPath, remotes, headKey, observer);
    if (existing) return { remote: existing, created: false };
    if (baseKey === headKey && await this.remotePushTargetMatches(repoPath, baseRemote, headKey, observer)) {
      return { remote: baseRemote, created: false };
    }
    return this.createReviewHeadRemote(repoPath, source, observer);
  }

  private async findReviewHeadRemote(
    repoPath: string,
    remotes: readonly NormalizedGitRemote[],
    headKey: string,
    observer?: PullRequestReviewGitObserver,
  ): Promise<NormalizedGitRemote | null> {
    for (const remote of remotes) {
      if (normalizedRepositoryKey(remote.webUrl) !== headKey) continue;
      if (await this.remotePushTargetMatches(repoPath, remote, headKey, observer)) return remote;
    }
    return null;
  }

  private async createReviewHeadRemote(
    repoPath: string,
    source: PullRequestReviewGitSource,
    observer?: PullRequestReviewGitObserver,
  ): Promise<{ remote: NormalizedGitRemote; created: true }> {
    const remoteName = `mcode-pr-${NodeCrypto.createHash("sha256")
      .update(source.headRepositoryNodeId)
      .digest("hex")
      .slice(0, 12)}`;
    try {
      await this.execReviewGit(
        ["-C", repoPath, "remote", "add", remoteName, source.headRepositoryUrl],
        { timeout: 10_000 },
        observer,
      );
    } catch {
      throw new PullRequestReviewGitError(
        "conflict",
        `The managed remote ${remoteName} already exists with another repository URL.`,
      );
    }
    return {
      remote: { name: remoteName, rawUrl: source.headRepositoryUrl, ...normalizeRemoteIdentity(source.headRepositoryUrl)! },
      created: true,
    };
  }

  private async createReviewProvisionAttempt(
    repoPath: string,
    source: PullRequestReviewGitSource,
    remote: { remote: NormalizedGitRemote; created: boolean },
    observer?: PullRequestReviewGitObserver,
  ): Promise<ReviewProvisionAttempt> {
    const remoteTrackingRef = `refs/remotes/${remote.remote.name}/${source.headRef}`;
    return {
      repoPath,
      remoteName: remote.remote.name,
      createdRemote: remote.created,
      remoteTrackingRef,
      previousRemoteTrackingOid: await this.readReviewRefOid(repoPath, remoteTrackingRef, observer),
      fetchedOid: source.headOid.toLowerCase(),
      immutableRef: reviewImmutableRef(source),
      createdImmutableRef: false,
      claimedWorktreePath: null,
      createdWorktreePath: null,
      createdBranch: null,
    };
  }

  private async fetchPullRequestReviewHead(
    attempt: ReviewProvisionAttempt,
    source: PullRequestReviewGitSource,
    observer?: PullRequestReviewGitObserver,
  ): Promise<ReviewProvisionAttempt> {
    try {
      await this.execReviewGit(
        ["-C", attempt.repoPath, "fetch", "--no-tags", attempt.remoteName, `+refs/heads/${source.headRef}:${attempt.remoteTrackingRef}`],
        { timeout: 60_000 },
        observer,
        "Fetching the pull request head.\n",
      );
      observer?.output("Verifying the fetched pull request head.\n");
      const fetchedOid = await this.requireFetchedPullRequestHead(attempt.repoPath, source.headOid, observer);
      observer?.output("Recording the verified pull request ref.\n");
      await this.ensureImmutableReviewRef(attempt, fetchedOid, observer);
      return attempt;
    } catch (error) {
      await this.rollbackPullRequestReviewAttempt(attempt, observer);
      throw error;
    }
  }

  private async requireFetchedPullRequestHead(
    repoPath: string,
    expectedHeadOid: string,
    observer?: PullRequestReviewGitObserver,
  ): Promise<string> {
    const fetchedOid = await this.readReviewRefOid(repoPath, "FETCH_HEAD", observer);
    if (!fetchedOid || fetchedOid.toLowerCase() !== expectedHeadOid.toLowerCase()) {
      throw new PullRequestReviewGitError(
        "conflict",
        "The pull request head changed while the Review worktree was being prepared.",
      );
    }
    return fetchedOid;
  }

  private async ensureImmutableReviewRef(
    attempt: ReviewProvisionAttempt,
    fetchedOid: string,
    observer?: PullRequestReviewGitObserver,
  ): Promise<void> {
    const existingOid = await this.readReviewRefOid(attempt.repoPath, attempt.immutableRef, observer);
    if (existingOid) return this.assertImmutableReviewRefMatches(existingOid, fetchedOid);
    try {
      await this.execReviewGit(
        ["-C", attempt.repoPath, "update-ref", attempt.immutableRef, fetchedOid, ""],
        { timeout: 10_000 },
        observer,
      );
      attempt.createdImmutableRef = true;
    } catch {
      const racedOid = await this.readReviewRefOid(attempt.repoPath, attempt.immutableRef, observer);
      if (!racedOid || racedOid.toLowerCase() !== fetchedOid.toLowerCase()) {
        throw new PullRequestReviewGitError(
          "conflict",
          "Another Review worktree setup changed the immutable pull request ref.",
        );
      }
    }
  }

  private assertImmutableReviewRefMatches(existingOid: string, fetchedOid: string): void {
    if (existingOid.toLowerCase() !== fetchedOid.toLowerCase()) {
      throw new PullRequestReviewGitError(
        "conflict",
        "The immutable pull request ref is already owned by another head.",
      );
    }
  }

  private async readReviewRefOid(
    repoPath: string,
    ref: string,
    observer?: PullRequestReviewGitObserver,
  ): Promise<string | null> {
    try {
      const { stdout } = await this.execReviewGit(
        ["-C", repoPath, "rev-parse", "--verify", `${ref}^{commit}`],
        { timeout: 5_000 },
        observer,
      );
      const oid = stdout.trim();
      return /^[0-9a-f]{40,64}$/i.test(oid) ? oid : null;
    } catch {
      return null;
    }
  }

  private async selectReviewBranch(
    repoPath: string,
    source: PullRequestReviewGitSource,
    remoteName: string,
    branches: ReviewBranchRecord[],
    observer?: PullRequestReviewGitObserver,
  ): Promise<{ name: string; created: boolean }> {
    let sawDivergence = false;
    for (const name of new Set(reviewBranchCandidates(source))) {
      const selected = await this.reviewBranchSelection(repoPath, source, remoteName, branches, name, observer);
      if (selected.kind === "selected") return selected.branch;
      if (selected.kind === "diverged") sawDivergence = true;
    }
    throw unavailableReviewBranchError(sawDivergence);
  }

  private async reviewBranchSelection(
    repoPath: string,
    source: PullRequestReviewGitSource,
    remoteName: string,
    branches: readonly ReviewBranchRecord[],
    name: string,
    observer?: PullRequestReviewGitObserver,
  ): Promise<{ kind: "invalid" | "diverged" } | { kind: "selected"; branch: { name: string; created: boolean } }> {
    if (!(await this.isValidReviewBranchName(repoPath, name, observer))) return { kind: "invalid" };
    const existing = branches.find((branch) => branch.name === name);
    if (!existing) return { kind: "selected", branch: { name, created: true } };
    if (isReusableReviewBranch(existing, source, remoteName)) {
      return { kind: "selected", branch: { name, created: false } };
    }
    return { kind: "diverged" };
  }

  private async isValidReviewBranchName(
    repoPath: string,
    name: string,
    observer?: PullRequestReviewGitObserver,
  ): Promise<boolean> {
    try {
      assertSafeReviewBranch(name, "Review branch");
      await this.execReviewGit(
        ["-C", repoPath, "check-ref-format", "--branch", name],
        { timeout: 5_000 },
        observer,
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Git accepts an existing empty directory, so a non-recursive mkdir claims the destination
   * atomically: anything that appears there while the Git queue waits lands in a directory
   * this attempt owns, and rollback can tell it apart from the claim.
   */
  private async claimFreshManagedReviewDestination(
    repoPath: string,
    destination: string,
    attempt: ReviewProvisionAttempt,
  ): Promise<void> {
    const managedRoot = NodePath.resolve(getMcodeDir(), "worktrees");
    await NodeFSPromises.mkdir(managedRoot, { recursive: true });
    const base = await ensureManagedWorktreeBaseDir(repoPath);
    const [realManagedRoot, realBase] = await Promise.all([
      NodeFSPromises.realpath(managedRoot),
      NodeFSPromises.realpath(base),
    ]);
    const [baseInRoot, destinationInBase] = await Promise.all([
      isPathWithin(realManagedRoot, realBase, this.hostRuntime.platform),
      isPathWithin(realBase, destination, this.hostRuntime.platform),
    ]);
    if (!baseInRoot || !destinationInBase) {
      throw new PullRequestReviewGitError(
        "path_collision",
        "The Review worktree destination escapes managed storage.",
      );
    }
    try {
      await NodeFSPromises.mkdir(destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new PullRequestReviewGitError(
        "path_collision",
        "The Review worktree destination already exists.",
      );
    }
    attempt.claimedWorktreePath = destination;
  }

  private async deleteReviewImmutableRef(
    attempt: ReviewProvisionAttempt,
    observer?: PullRequestReviewGitObserver,
  ): Promise<void> {
    if (!attempt.createdImmutableRef) return;
    try {
      await this.execReviewGit(
        [
          "-C",
          attempt.repoPath,
          "update-ref",
          "-d",
          attempt.immutableRef,
          attempt.fetchedOid,
        ],
        { timeout: 10_000 },
        observer,
      );
      attempt.createdImmutableRef = false;
    } catch (error) {
      logger.warn("Failed to remove attempt-owned immutable pull request ref", {
        ref: attempt.immutableRef,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private createReviewRollback(
    attempt: ReviewProvisionAttempt,
    observer?: PullRequestReviewGitObserver,
  ): () => Promise<void> {
    let rolledBack = false;
    return async () => {
      if (rolledBack) return;
      rolledBack = true;
      await this.withReviewWorktreeMutationLock(attempt.repoPath, () =>
        this.rollbackPullRequestReviewAttempt(attempt, observer),
      );
    };
  }

  /** Undo a claim whose checkout failed, deleting only a checkout Git lists there or the empty claim. */
  private async releaseReviewDestinationClaim(
    attempt: ReviewProvisionAttempt,
    observer?: PullRequestReviewGitObserver,
  ): Promise<void> {
    const claimed = attempt.claimedWorktreePath;
    if (!claimed) return;
    attempt.claimedWorktreePath = null;
    try {
      // Git registers the checkout before populating it, so a failed add can leave one behind.
      await this.execReviewGit(
        ["-C", attempt.repoPath, "worktree", "remove", claimed, "--force", "--force"],
        { timeout: 30_000 },
        observer,
      );
      return;
    } catch {
      // A failed removal does not say whether Git registered the claim, so ask Git below.
    }
    // Git refuses to add into a non-empty directory before it registers anything, so a
    // registered claim holds only this attempt's checkout and may be removed recursively.
    if (await this.isRegisteredReviewWorktree(attempt.repoPath, claimed, observer)) {
      await this.forceRemoveReviewCheckout(attempt.repoPath, claimed, observer);
      return;
    }
    await this.removeEmptyReviewClaim(claimed);
  }

  private async isRegisteredReviewWorktree(
    repoPath: string,
    path: string,
    observer?: PullRequestReviewGitObserver,
  ): Promise<boolean> {
    let stdout: string;
    try {
      ({ stdout } = await this.execReviewGit(
        ["-C", repoPath, "worktree", "list", "--porcelain", "-z"],
        { timeout: 10_000 },
        observer,
      ));
    } catch (error) {
      // Without Git's answer the files may not be ours, so only the non-recursive removal runs.
      logger.warn("Could not list worktrees while releasing a claimed Review worktree destination", {
        path,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
    const platform = this.hostRuntime.platform;
    const target = await normalizePathForComparisonAsync(path, platform);
    const registered = await Promise.all(stdout
      .split("\0")
      .filter((field) => field.startsWith("worktree "))
      .map((field) => normalizePathForComparisonAsync(field.slice("worktree ".length), platform)));
    return registered.includes(target);
  }

  /** Delete a claim no one registered, keeping it when it holds files or cannot be removed. */
  private async removeEmptyReviewClaim(claimed: string): Promise<void> {
    try {
      await NodeFSPromises.rmdir(claimed);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      // Rollback must still reach the ref cleanup and rethrow the preparation error, so a claim
      // that cannot be removed is reported and left in place.
      logger.warn(
        code === "ENOTEMPTY" || code === "EEXIST"
          ? "Kept a claimed Review worktree destination that holds files Git did not register"
          : "Could not remove a claimed Review worktree destination",
        { path: claimed, code, error: error instanceof Error ? error.message : String(error) },
      );
    }
  }

  /** Remove the checkout Git registered for this attempt. */
  private async removeCreatedReviewWorktree(
    attempt: ReviewProvisionAttempt,
    observer?: PullRequestReviewGitObserver,
  ): Promise<void> {
    if (!attempt.createdWorktreePath) return;
    try {
      await this.execReviewGit(
        [
          "-C",
          attempt.repoPath,
          "worktree",
          "remove",
          attempt.createdWorktreePath,
          "--force",
          "--force",
        ],
        { timeout: 30_000 },
        observer,
      );
    } catch {
      await this.forceRemoveReviewCheckout(attempt.repoPath, attempt.createdWorktreePath, observer);
    }
    attempt.createdWorktreePath = null;
  }

  /** Bounded recursive removal of a managed checkout this attempt registered that Git would not remove. */
  private async forceRemoveReviewCheckout(
    repoPath: string,
    checkoutPath: string,
    observer?: PullRequestReviewGitObserver,
  ): Promise<void> {
    if (!(await isPathWithin(getManagedWorktreeBaseDir(repoPath), checkoutPath, this.hostRuntime.platform))) return;
    await this.worktreeDirectoryRemover.remove(checkoutPath).catch(() => undefined);
    await this.execReviewGit(
      ["-C", repoPath, "worktree", "remove", checkoutPath, "--force", "--force"],
      { timeout: 10_000 },
      observer,
    ).catch(() => undefined);
  }

  private async rollbackPullRequestReviewAttempt(
    attempt: ReviewProvisionAttempt,
    observer?: PullRequestReviewGitObserver,
  ): Promise<void> {
    await this.releaseReviewDestinationClaim(attempt, observer);
    await this.removeCreatedReviewWorktree(attempt, observer);
    if (attempt.createdBranch) {
      await this.execReviewGit(
        ["-C", attempt.repoPath, "update-ref", "-d", `refs/heads/${attempt.createdBranch}`, attempt.fetchedOid],
        { timeout: 10_000 },
        observer,
      ).catch(() => undefined);
      attempt.createdBranch = null;
    }
    await this.deleteReviewImmutableRef(attempt, observer);

    const currentTrackingOid = await this.readReviewRefOid(
      attempt.repoPath,
      attempt.remoteTrackingRef,
      observer,
    );
    if (currentTrackingOid?.toLowerCase() === attempt.fetchedOid.toLowerCase()) {
      if (attempt.previousRemoteTrackingOid) {
        await this.execReviewGit(
          [
            "-C",
            attempt.repoPath,
            "update-ref",
            attempt.remoteTrackingRef,
            attempt.previousRemoteTrackingOid,
            attempt.fetchedOid,
          ],
          { timeout: 10_000 },
          observer,
        ).catch(() => undefined);
      } else {
        await this.execReviewGit(
          ["-C", attempt.repoPath, "update-ref", "-d", attempt.remoteTrackingRef, attempt.fetchedOid],
          { timeout: 10_000 },
          observer,
        ).catch(() => undefined);
      }
    }

    if (attempt.createdRemote && !(await this.isReviewRemoteReferenced(attempt.repoPath, attempt.remoteName, observer))) {
      await this.execReviewGit(
        ["-C", attempt.repoPath, "remote", "remove", attempt.remoteName],
        { timeout: 10_000 },
        observer,
      ).catch(() => undefined);
      attempt.createdRemote = false;
    }
  }

  private async isReviewRemoteReferenced(
    repoPath: string,
    remoteName: string,
    observer?: PullRequestReviewGitObserver,
  ): Promise<boolean> {
    try {
      const { stdout } = await this.execReviewGit(
        ["-C", repoPath, "config", "--get-regexp", "^branch\\..*\\.remote$"],
        { timeout: 5_000 },
        observer,
      );
      return stdout
        .split("\n")
        .slice(0, 1_024)
        .some((line) => line.trim().endsWith(` ${remoteName}`));
    } catch {
      return false;
    }
  }

  private async remotePushTargetMatches(
    repoPath: string,
    remote: NormalizedGitRemote,
    expectedRepositoryKey: string,
    observer?: PullRequestReviewGitObserver,
  ): Promise<boolean> {
    let pushUrls: string[] = [];
    try {
      const { stdout } = await this.execReviewGit(
        ["-C", repoPath, "config", "--get-all", `remote.${remote.name}.pushurl`],
        { timeout: 5_000 },
        observer,
      );
      pushUrls = stdout
        .split("\n")
        .map((value) => value.trim())
        .filter(Boolean)
        .slice(0, 8);
    } catch {
      pushUrls = [];
    }
    const effectiveUrls = pushUrls.length > 0 ? pushUrls : [remote.rawUrl];
    return effectiveUrls.every(
      (url) => normalizedRepositoryKey(url) === expectedRepositoryKey,
    );
  }

}
