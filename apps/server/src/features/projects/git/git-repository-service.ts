import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { inject, injectable } from "tsyringe";
import { logger, validateBranchName } from "@mcode/shared";
import type { GitBranch, GitRemoteUrl, GitRefsListParams, GitRefsListResult } from "@mcode/contracts/git";
import { buildRefPage } from "./git-ref-targets.js";
import { gitCommandFailureSchema, gitListError } from "./git-list-error.js";
import { WorkspaceRepo } from "../persistence/workspace-repo.js";
import type { GitExecOptions, GitExecutor } from "./execution/index.js";

/** Normalized configured remote used for repository-identity matching. */
export interface NormalizedGitRemote {
  name: string;
  rawUrl: string;
  host: string;
  repositoryPath: string;
  webUrl: string;
}

/** The GitHub repository `origin` points at, and the configured URL to fetch it from. */
export interface OriginRepository {
  /** Lowercase `owner/name`. */
  repository: string;
  remoteUrl: string;
}

/** A pull request head to fetch and the local branch that settles on it. */
export interface PullRequestHeadFetch {
  /** URL of the repository that owns the pull request, read once so the fetch cannot follow a later change. */
  remoteUrl: string;
  number: number;
  branch: string;
}

/** Convert a configured remote URL into a stable repository-identity key. */
export function normalizedRepositoryKey(url: string): string | null {
  const normalized = normalizeRemoteIdentity(url);
  return normalized
    ? `${normalized.host}/${normalized.repositoryPath}`
    : null;
}

function assertSafeBranchCreationName(name: string): void {
  validateBranchName(name);
  if (!/^(?!-)[A-Za-z0-9._/-]+$/.test(name) || name.includes("..") || name === "HEAD") {
    throw new Error(`Branch name contains invalid characters: ${name}`);
  }
}

/** Failure categories the origin-start flow can explain and recover from. */
export type OriginFetchErrorCode = "no_origin" | "branch_missing" | "network_or_auth" | "timed_out";

/** Git fetch failure with a readable explanation and the final stderr line. */
export class OriginFetchError extends Error {
  constructor(readonly code: OriginFetchErrorCode, message: string, readonly detail?: string) {
    super(message);
    this.name = "OriginFetchError";
  }
}

/**
 * Git ends many fetch failures with generic advice ("Please make sure you have the correct access rights /
 * and the repository exists."), so the first `fatal:` or `error:` line is the one that names the cause.
 */
function originFetchDetail(output: string): string {
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const cause = lines.find((line) => /^(fatal|error):/i.test(line)) ?? lines.at(-1) ?? "";
  return cause.slice(0, 2000);
}

function originFetchError(error: unknown, branch: string): OriginFetchError {
  const parsed = gitCommandFailureSchema.safeParse(error);
  const failure = parsed.success ? parsed.data : {};
  const stderr = (failure.stderr ?? "").trim();
  const detail = originFetchDetail(stderr || failure.message || String(error));
  if (failure.killed || failure.code === "ETIMEDOUT") {
    return new OriginFetchError("timed_out", "Fetching from origin timed out.", detail);
  }
  if (/no such remote/i.test(stderr)) {
    return new OriginFetchError("no_origin", "This project has no origin remote.", detail);
  }
  if (/couldn't find remote ref/i.test(stderr)) {
    return new OriginFetchError("branch_missing", `Branch "${branch}" does not exist on origin.`, detail);
  }
  return new OriginFetchError("network_or_auth", "Could not fetch from origin. Check your connection and Git access.", detail);
}

function fallbackRemoteUrl(repoPath: string): GitRemoteUrl {
  return {
    webUrl: null,
    label: NodePath.basename(repoPath) || repoPath,
  };
}

function normalizeRemotePath(pathname: string): string | null {
  const trimmed = pathname.trim().replace(/^\/+/, "").replace(/\/+$/, "");
  const withoutGitSuffix = trimmed.replace(/\.git$/i, "");
  if (!withoutGitSuffix || /[\s\\?#]/.test(withoutGitSuffix)) {
    return null;
  }
  const segments = withoutGitSuffix.split("/").filter(Boolean);
  if (segments.length < 2 || segments.some((segment) => segment === "." || segment === "..")) {
    return null;
  }
  return segments.join("/");
}

function isSafeRemoteHost(host: string): boolean {
  const match = /^(?:[A-Za-z0-9-]+\.)*[A-Za-z0-9-]+(?::(?<port>\d{1,5}))?$/.exec(host);
  if (!match) return false;
  const port = match.groups?.port;
  return port === undefined || Number(port) <= 65_535;
}

function buildHttpsRemote(host: string, remotePath: string): GitRemoteUrl | null {
  const normalizedPath = normalizeRemotePath(remotePath);
  if (!host || !isSafeRemoteHost(host) || !normalizedPath) return null;
  try {
    const parsed = new URL(`https://${host}/${normalizedPath}`);
    if (parsed.username || parsed.password) return null;
    return {
      webUrl: parsed.toString().replace(/\/$/, ""),
      label: normalizedPath,
    };
  } catch {
    return null;
  }
}

function normalizeRemoteUrl(remote: string): GitRemoteUrl | null {
  const trimmed = remote.trim();
  if (!trimmed) return null;

  return normalizeScpRemoteUrl(trimmed) ?? normalizeStandardRemoteUrl(trimmed);
}

function normalizeScpRemoteUrl(remote: string): GitRemoteUrl | null {
  const match = /^(?<user>[^@\s]+)@(?<host>[^@:\s/]+):(?<path>.+)$/.exec(remote);
  if (!match?.groups) return null;
  return buildHttpsRemote(match.groups.host ?? "", match.groups.path ?? "");
}

function normalizeStandardRemoteUrl(remote: string): GitRemoteUrl | null {
  try {
    const parsed = new URL(remote);
    if (!isSupportedRemoteProtocol(parsed.protocol)) return null;
    const host = parsed.protocol === "ssh:" ? parsed.hostname : parsed.host;
    return buildHttpsRemote(host, parsed.pathname);
  } catch {
    return null;
  }
}

function isSupportedRemoteProtocol(protocol: string): boolean {
  return protocol === "https:" || protocol === "http:" || protocol === "ssh:";
}

/** Normalize a configured remote URL to its repository identity fields. */
export function normalizeRemoteIdentity(
  remote: string,
): Omit<NormalizedGitRemote, "name" | "rawUrl"> | null {
  const normalized = normalizeRemoteUrl(remote);
  if (!normalized?.webUrl) return null;
  const parsed = new URL(normalized.webUrl);
  const repositoryPath = normalizeRemotePath(parsed.pathname);
  if (!repositoryPath) return null;
  return {
    host: parsed.host.toLowerCase(),
    repositoryPath: repositoryPath.toLowerCase(),
    webUrl: normalized.webUrl,
  };
}

/** Performs repository-level Git commands and remote identity normalization. */
@injectable()
export class GitRepositoryService {
  private readonly defaultBranchCache = new Map<string, string | null>();

  constructor(
    @inject(WorkspaceRepo) private readonly workspaceRepo: Pick<WorkspaceRepo, "findById">,
    @inject("GitExecutor") private readonly gitExecutor: GitExecutor,
  ) {}

  /** Get the current branch name for a workspace. */
  async getCurrentBranch(workspaceId: string): Promise<string | null> {
    return this.getCurrentBranchAt(this.requireWorkspace(workspaceId).path);
  }

  /** Get the current branch name for an arbitrary repository path. */
  async getCurrentBranchAt(repoPath: string): Promise<string | null> {
    try {
      const { stdout } = await this.gitExecutor.exec(
        ["-C", repoPath, "rev-parse", "--abbrev-ref", "HEAD"],
      );
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  /** Get the abbreviated commit hash HEAD points at, or null when Git cannot resolve it. */
  async getHeadShaAt(repoPath: string): Promise<string | null> {
    try {
      const { stdout } = await this.gitExecutor.exec(
        ["-C", repoPath, "rev-parse", "--short", "HEAD"],
      );
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  /** Get the repository's default branch, or null when Git cannot identify one. */
  async getDefaultBranchAt(repoPath: string): Promise<string | null> {
    const cached = this.defaultBranchCache.get(repoPath);
    if (cached !== undefined) return cached;
    const branch = await this.resolveDefaultBranch(repoPath);
    this.defaultBranchCache.set(repoPath, branch);
    return branch;
  }

  /** Checkout an existing branch in a workspace repository. */
  async checkout(workspaceId: string, branch: string): Promise<void> {
    validateBranchName(branch);
    await this.gitExecutor.exec(["-C", this.requireWorkspace(workspaceId).path, "checkout", branch]);
  }

  /** Create and checkout a new branch in the repository at the supplied path. */
  async createBranch(repoPath: string, name: string): Promise<string> {
    assertSafeBranchCreationName(name);
    await this.gitExecutor.exec(["-C", repoPath, "checkout", "-b", name]);
    return name;
  }

  /** Resolve the origin remote as a normalized HTTPS URL and UI label. */
  async getRemoteUrl(repoPath: string): Promise<GitRemoteUrl> {
    try {
      const { stdout } = await this.gitExecutor.exec(
        ["-C", repoPath, "remote", "get-url", "origin"],
        { timeout: 5_000 },
      );
      return normalizeRemoteUrl(stdout) ?? fallbackRemoteUrl(repoPath);
    } catch {
      return fallbackRemoteUrl(repoPath);
    }
  }

  /** List bounded configured remotes normalized to repository identities. */
  async listNormalizedRemotes(
    repoPath: string,
    output?: Pick<GitExecOptions, "onStdout" | "onStderr">,
  ): Promise<NormalizedGitRemote[]> {
    let stdout: string;
    try {
      ({ stdout } = await this.gitExecutor.exec(
        ["-C", repoPath, "config", "--get-regexp", "^remote\\..*\\.url$"],
        { timeout: 5_000, ...output },
      ));
    } catch {
      return [];
    }

    const remotes: NormalizedGitRemote[] = [];
    for (const line of stdout.split("\n").slice(0, 64)) {
      const separator = line.search(/\s/);
      if (separator <= 0) continue;
      const key = line.slice(0, separator);
      const rawUrl = line.slice(separator).trim();
      const match = /^remote\.([A-Za-z0-9._-]{1,100})\.url$/.exec(key);
      if (!match?.[1] || rawUrl.length === 0 || rawUrl.length > 2_048) continue;
      const normalized = normalizeRemoteIdentity(rawUrl);
      if (!normalized) continue;
      remotes.push({ name: match[1], rawUrl, ...normalized });
    }
    return remotes;
  }

  /** Resolve the GitHub repository `origin` points at, with the URL to fetch it from. Null when origin is not GitHub. */
  async resolveOriginRepository(repoPath: string): Promise<OriginRepository | null> {
    let rawUrl: string;
    try {
      ({ stdout: rawUrl } = await this.gitExecutor.exec(["-C", repoPath, "remote", "get-url", "origin"], { timeout: 5_000 }));
    } catch {
      return null;
    }
    const remoteUrl = rawUrl.trim();
    const identity = normalizeRemoteIdentity(remoteUrl);
    if (!identity || identity.host !== "github.com" || identity.repositoryPath.split("/").length !== 2) return null;
    return { repository: identity.repositoryPath, remoteUrl };
  }

  /** Fetch a pull request's head for a workspace and settle the local branch on it. */
  async fetchPullRequestHead(workspaceId: string, request: PullRequestHeadFetch): Promise<string> {
    return this.fetchPullRequestHeadAt(this.requireWorkspace(workspaceId).path, request);
  }

  /** Fetch only the selected remote-tracking ref, leaving every local branch untouched. */
  async fetchOriginTrackingBranch(repoPath: string, branch: string): Promise<string> {
    validateBranchName(branch);
    const trackingRef = `refs/remotes/origin/${branch}`;
    try {
      await this.gitExecutor.exec(["-C", repoPath, "remote", "get-url", "origin"]);
      // Ignore configured fetch mappings and tag following: neither may write other refs.
      await this.gitExecutor.exec([
        "-C", repoPath, "fetch", "--no-tags", "--refmap=", "origin", `+refs/heads/${branch}:${trackingRef}`,
      ], { timeout: 60_000, env: { GIT_TERMINAL_PROMPT: "0" } });
      const result = await this.gitExecutor.exec(["-C", repoPath, "rev-parse", "--verify", trackingRef]);
      return result.stdout.trim();
    } catch (error) {
      throw originFetchError(error, branch);
    }
  }

  /** Resolve only a local branch, returning null when its ref does not exist. */
  async resolveLocalBranchCommit(repoPath: string, branch: string): Promise<string | null> {
    validateBranchName(branch);
    try {
      const { stdout } = await this.gitExecutor.exec([
        "-C", repoPath, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`,
      ]);
      return stdout.trim();
    } catch (error) {
      const failure = gitCommandFailureSchema.safeParse(error);
      if (failure.success && failure.data.code === 1) return null;
      throw error;
    }
  }

  /**
   * Fetch a pull request's head from the given repository URL into a ref only this attempt uses, and settle
   * `branch` on that commit. The attempt ref, not FETCH_HEAD, names the commit: FETCH_HEAD is shared by every
   * fetch in the checkout, so a concurrent fetch could otherwise change the commit the thread starts from.
   * Returns the fetched commit.
   */
  async fetchPullRequestHeadAt(repoPath: string, request: PullRequestHeadFetch): Promise<string> {
    validateBranchName(request.branch);
    const attemptRef = `refs/mcode/pull-request-fetch/${NodeCrypto.randomUUID()}`;
    try {
      // Fetch only the attempt ref: other configured refspecs and tag following may not write refs here.
      await this.gitExecutor.exec([
        "-C", repoPath, "fetch", "--no-tags", "--",
        request.remoteUrl, `refs/pull/${request.number}/head:${attemptRef}`,
      ], { timeout: 60_000, env: { GIT_TERMINAL_PROMPT: "0" } });
      const { stdout } = await this.gitExecutor.exec(["-C", repoPath, "rev-parse", "--verify", `${attemptRef}^{commit}`]);
      const commit = stdout.trim();
      await this.settleBranchOnFetchedHead(repoPath, request.branch, commit, attemptRef);
      return commit;
    } finally {
      await this.gitExecutor.exec(["-C", repoPath, "update-ref", "-d", attemptRef]).catch((error: unknown) => {
        logger.warn("Could not delete a pull request fetch ref", { attemptRef, error: String(error) });
      });
    }
  }

  /** Create the branch at the fetched commit, or move it forward only when no local-only commit would be lost. */
  private async settleBranchOnFetchedHead(repoPath: string, branch: string, commit: string, attemptRef: string): Promise<void> {
    const localRef = `refs/heads/${branch}`;
    if (!(await this.branchExists(repoPath, localRef))) {
      await this.gitExecutor.exec(["-C", repoPath, "branch", branch, commit]);
      return;
    }
    // Ahead or equal: the local tip already contains the fetched head.
    if (await this.isAncestor(repoPath, commit, localRef)) return;
    if (!(await this.isAncestor(repoPath, localRef, commit))) {
      throw new Error(
        `Local branch "${branch}" has diverged from the pull request head; refusing to overwrite local-only commits`,
      );
    }
    // Strictly behind: a non-forced refspec moves the branch atomically. It applies only a fast-forward and
    // refuses a ref checked out in any worktree, so a concurrent local commit rejects instead of being dropped.
    await this.gitExecutor.exec(["-C", repoPath, "fetch", "--no-tags", ".", `${attemptRef}:${localRef}`]);
  }

  /** Check whether `ancestor` is an ancestor commit of `descendant`. */
  private async isAncestor(
    repoPath: string,
    ancestor: string,
    descendant: string,
  ): Promise<boolean> {
    try {
      await this.gitExecutor.exec(
        ["-C", repoPath, "merge-base", "--is-ancestor", ancestor, descendant],
      );
      return true;
    } catch {
      return false;
    }
  }

  /** Push a branch to origin and establish its upstream tracking ref. */
  async push(repoPath: string, branch: string): Promise<void> {
    validateBranchName(branch);
    await this.gitExecutor.exec(
      ["-C", repoPath, "push", "--set-upstream", "origin", branch],
      { timeout: 60_000 },
    );
  }

  /** Check whether a branch ref exists in the repository. */
  async branchExists(repoPath: string, branch: string): Promise<boolean> {
    try {
      await this.gitExecutor.exec(["-C", repoPath, "rev-parse", "--verify", branch]);
      return true;
    } catch {
      return false;
    }
  }

  /** List qualified targets in the supplied checkout, preserving Git failures. */
  async listRefsAt(
    repoPath: string,
    options: Omit<GitRefsListParams, "workspaceId" | "threadId">,
  ): Promise<GitRefsListResult> {
    try {
      const [refs, worktrees, defaultBranch] = await Promise.all([
        this.gitExecutor.exec([
          "-C", repoPath, "for-each-ref",
          "--format=%(refname)%00%(refname:short)%00%(objectname)%00%(HEAD)%00%(worktreepath)%00%(committerdate:iso-strict)%00%(symref)",
          "refs/heads", "refs/remotes",
        ]),
        this.gitExecutor.exec(["-C", repoPath, "worktree", "list", "--porcelain", "-z"]),
        this.getDefaultBranchAt(repoPath),
      ]);
      if (refs.stderr.trim()) throw Object.assign(new Error("Git could not list every ref"), { stderr: refs.stderr });
      return buildRefPage(refs.stdout, worktrees.stdout, repoPath, options, defaultBranch);
    } catch (error) {
      return { ok: false, error: gitListError(error) };
    }
  }

  /** List all branches for an arbitrary repository path. */
  async listBranchesAt(repoPath: string): Promise<GitBranch[]> {
    let output: string;
    try {
      const { stdout } = await this.gitExecutor.exec([
        "-C",
        repoPath,
        "branch",
        "-a",
        "--format=%(refname)|||%(refname:short)|||%(objectname:short)|||%(HEAD)|||%(worktreepath)",
      ]);
      output = stdout;
    } catch {
      return [];
    }

    const branches: GitBranch[] = [];
    for (const line of output.split("\n")) {
      const branch = parseBranchLine(line);
      if (branch) branches.push(branch);
    }
    return branches.sort(compareBranches);
  }

  private async resolveDefaultBranch(repoPath: string): Promise<string | null> {
    try {
      return (await this.gitExecutor.exec(
        ["-C", repoPath, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
        { timeout: 5_000 },
      )).stdout.trim().replace(/^[^/]+\//, "");
    } catch (error) {
      logger.debug("[getDefaultBranchAt] origin/HEAD not set, trying set-head", {
        repoPath,
        err: error,
      });
    }
    try {
      await this.gitExecutor.exec(
        ["-C", repoPath, "remote", "set-head", "origin", "--auto"],
        { timeout: 1_500 },
      );
      return (await this.gitExecutor.exec(
        ["-C", repoPath, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
        { timeout: 5_000 },
      )).stdout.trim().replace(/^[^/]+\//, "");
    } catch (error) {
      logger.debug("[getDefaultBranchAt] set-head failed, trying local defaults", {
        repoPath,
        err: error,
      });
    }
    for (const branchName of ["main", "master", "develop", "trunk"]) {
      try {
        await this.gitExecutor.exec(
          ["-C", repoPath, "show-ref", "--verify", "--quiet", `refs/heads/${branchName}`],
          { timeout: 5_000 },
        );
        return branchName;
      } catch {
        continue;
      }
    }
    logger.debug("[getDefaultBranchAt] no default branch detected", { repoPath });
    return null;
  }

  private requireWorkspace(workspaceId: string) {
    const workspace = this.workspaceRepo.findById(workspaceId);
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`);
    return workspace;
  }
}

function parseBranchLine(line: string): GitBranch | null {
  const [fullRefname, refname, shortSha, head, worktreepath] = line.trim().split("|||");
  if (!fullRefname || !refname) return null;
  if (fullRefname.endsWith("/HEAD")) return null;
  if (fullRefname === "(no branch)" || refname === "(no branch)") return null;
  return {
    name: refname,
    shortSha: shortSha ?? "",
    type: getBranchType(fullRefname, worktreepath),
    isCurrent: head === "*",
  };
}

function getBranchType(fullRefname: string, worktreepath: string | undefined): GitBranch["type"] {
  if (worktreepath) return "worktree";
  return fullRefname.startsWith("refs/remotes/") ? "remote" : "local";
}

function compareBranches(left: GitBranch, right: GitBranch): number {
  if (left.isCurrent !== right.isCurrent) return left.isCurrent ? -1 : 1;
  const typeOrder: Record<GitBranch["type"], number> = { local: 0, worktree: 1, remote: 2 };
  const orderDiff = typeOrder[left.type] - typeOrder[right.type];
  return orderDiff === 0 ? left.name.localeCompare(right.name) : orderDiff;
}
