/**
 * GitHub PR operations service.
 * Wraps the `gh` CLI for pull request lookups and listing.
 * Extracted from apps/desktop/src/main/github.ts.
 */

import { injectable, inject } from "tsyringe";
import type { BoundaryRunner } from "@mcode/shared/effect";
import { GithubRemote, makeGithubRemote, runGithubRemote } from "./github-direct-runner.js";
import type { PrInfo, ChecksStatus, CheckRun, PullRequestTargetsListParams, PullRequestTargetsListResult } from "@mcode/contracts/github";
import { newestGithubCheckRuns } from "./github-check-runs.js";
import { normalizeGithubCheckConclusion, parseGithubBranchPullRequests, parseGithubThreadPullRequest } from "./github-pull-request-normalizers.js";
import { GitRepositoryService } from "../../projects/git/git-repository-service.js";
import { GithubPullRequestClient, GithubPullRequestClientError } from "./github-pull-request-client.js";
import { logger } from "@mcode/shared";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";

const MAX_PULL_REQUESTS_PER_WATCH_BATCH = 25;
const MAX_CHECK_CONTEXTS_PER_PULL_REQUEST = 100;

function githubOriginIdentity(webUrl: string | null): { owner: string; name: string } | null {
  if (!webUrl) return null;
  const url = new URL(webUrl);
  const match = url.pathname.match(/^\/([^/]+)\/([^/]+)$/);
  if (url.hostname !== "github.com" || !match?.[1] || !match[2]) return null;
  return { owner: match[1], name: match[2] };
}

/** One linked thread whose pull request lifecycle and checks need refreshing. */
export interface PullRequestWatchTarget {
  threadId: string;
  prNumber: number;
  repoPath: string;
  repository?: string | null;
}

/** One watched pull request snapshot returned from GitHub. */
export interface PullRequestWatchSnapshot {
  threadId: string;
  prNumber: number;
  state: PrInfo["state"];
  title: string;
  url: string;
  checks: ChecksStatus;
}

/**
 * Handles GitHub PR lookups and listing via the `gh` CLI.
 *
 * Rate-limit strategy:
 * - `resolveRepoSlug` results are cached per path with a 30-minute TTL.
 * - A semaphore (`maxConcurrent = 3`) caps the number of live `gh` subprocesses at any time.
 */
@injectable()
export class GithubService {
  /** Slug cache TTL in milliseconds (30 minutes). Evicted on expiry to handle repo renames. */
  private static readonly SLUG_TTL_MS = 30 * 60 * 1000;
  private readonly slugCache = new Map<string, { promise: Promise<string>; expiresAt: number }>();

  /** Active batched watch requests, including repository work waiting for a worker. */
  private readonly pullRequestWatchRequests = new Set<PullRequestWatchRequest>();

  /** Maximum number of gh subprocesses that may run concurrently. */
  private readonly maxConcurrent = 3;
  private remote = makeGithubRemote();
  private effectRunner?: BoundaryRunner<never>;

  constructor(
    @inject(WorkspaceRepo) private readonly workspaceRepo: Pick<WorkspaceRepo, "findById">,
    @inject("HostRuntime") private readonly hostRuntime: HostRuntime,
    @inject(GitRepositoryService) private readonly gitRepository: GitRepositoryService,
    @inject(GithubPullRequestClient) private readonly pullRequestClient: GithubPullRequestClient,
  ) {}

  /** Bind the existing facade to the server's scoped GitHub owner and runner. */
  useRemote(remote: typeof GithubRemote.Service, runner: BoundaryRunner<never>): void {
    this.remote = remote;
    this.effectRunner = runner;
  }

  private runCommand(args: readonly string[], cwd: string, timeoutMs: number, maxBuffer = 1024 * 1024) {
    return runGithubRemote(this.remote.command(args, { cwd, timeoutMs, maxBuffer }), this.effectRunner);
  }

  /**
   * Cancel every tracked gh subprocess running from a repository path.
   * This is a broader cleanup hook for worktree removal and shutdown paths.
   */
  async cancelForRepoPath(repoPath: string): Promise<void> {
    const normalized = normalizeRepoPath(repoPath);
    if (normalized) {
      for (const request of this.pullRequestWatchRequests) {
        request.cancelledRepoPaths.add(normalized);
      }
    }
    await runGithubRemote(this.remote.cancel(repoPath, this.hostRuntime.platform), this.effectRunner);
  }

  /** Cancel every in-flight gh subprocess owned by this service. */
  async cancelAllInFlight(): Promise<void> {
    for (const request of this.pullRequestWatchRequests) {
      request.cancelled = true;
    }
    await runGithubRemote(this.remote.cancel(undefined, this.hostRuntime.platform), this.effectRunner);
  }

  /** Look up the PR associated with a branch in the given working directory. */
  async getBranchPr(branch: string, cwd: string): Promise<PrInfo | null> {
    try {
      const { stdout } = await this.runCommand(["pr", "view", branch, "--json", "number,title,url,state,isDraft"], cwd, 10_000);
      return stdout ? parseGithubThreadPullRequest(JSON.parse(stdout)) : null;
    } catch { return null; }
  }

  /**
   * Discover every PR opened from this checkout's origin on a branch, including drafts and
   * terminal PRs, across GitHub pages.
   */
  async listBranchPrs(branch: string, cwd: string): Promise<PrInfo[]> {
    const slug = await this.resolveRepoSlug(cwd);
    const [owner, repository] = slug.split("/");
    if (!owner || !repository) throw new Error(`Unexpected repository slug: ${slug}`);
    const origin = githubOriginIdentity((await this.gitRepository.getRemoteUrl(cwd)).webUrl);
    const headRepository = origin ? `${origin.owner}/${origin.name}` : slug;
    const stdout = await this.fetchBranchPullRequests(cwd, owner, repository, branch);
    return parseGithubBranchPullRequests(JSON.parse(stdout), headRepository);
  }

  private fetchBranchPullRequests(cwd: string, owner: string, repository: string, branch: string): Promise<string> {
    const query = `query BranchPullRequests($owner: String!, $repository: String!, $branch: String!, $endCursor: String) {
      repository(owner: $owner, name: $repository) {
        pullRequests(headRefName: $branch, states: [OPEN, CLOSED, MERGED], first: 100, after: $endCursor) {
          nodes { number state isDraft title url headRepository { nameWithOwner } }
          pageInfo { hasNextPage endCursor }
        }
      }
    }`;
    return this.runCommand(["api", "graphql", "--paginate", "--slurp",
        "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `repository=${repository}`, "-f", `branch=${branch}`],
      cwd, 15_000, 8 * 1024 * 1024).then(({ stdout }) => stdout);
  }

  /** Page PR targets in the requested repository, defaulting to origin. */
  async listPullRequestTargets(params: PullRequestTargetsListParams): Promise<PullRequestTargetsListResult> {
    const workspace = this.workspaceRepo.findById(params.workspaceId);
    if (!workspace) throw new Error(`Workspace not found: ${params.workspaceId}`);
    const identity = params.repository
      ? githubOriginIdentity(`https://github.com/${params.repository}`)
      : githubOriginIdentity((await this.gitRepository.getRemoteUrl(workspace.path)).webUrl);
    if (!identity) {
      return { ok: false, error: { code: "remote_not_github", message: "The origin remote is not a GitHub repository." } };
    }
    try {
      return await this.pullRequestClient.listRepositoryOpenPullRequests({
        ...params, ...identity, signal: new AbortController().signal,
      });
    } catch (error) {
      if (!(error instanceof GithubPullRequestClientError)) throw error;
      return { ok: false, error: {
        code: error.code, message: error.message,
        ...(error.resetAt === undefined ? {} : { resetAt: error.resetAt }),
        ...(error.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: error.retryAfterSeconds }),
      } };
    }
  }

  /**
   * Create a GitHub pull request via the gh CLI.
   * Returns the new PR's number and URL.
   */
  async createPr(input: {
    cwd: string;
    title: string;
    body: string;
    baseBranch: string;
    isDraft: boolean;
  }): Promise<{ number: number; url: string }> {
    const args = [
      "pr",
      "create",
      "--title",
      input.title,
      "--body",
      input.body,
      "--base",
      input.baseBranch,
    ];
    if (input.isDraft) {
      args.push("--draft");
    }

    const { stdout } = await this.runCommand(args, input.cwd, 30_000);
    // gh may print warning lines before the created PR's URL.
    const prUrlMatch = stdout.match(/https:\/\/[^\s]*\/pull\/(\d+)/);
    if (!prUrlMatch) throw new Error(`Unexpected gh pr create output: ${stdout.trim()}`);
    return { number: parseInt(prUrlMatch[1], 10), url: prUrlMatch[0] };
  }

  /**
   * Fetch lifecycle state and check runs for many linked threads in bounded GraphQL batches.
   * Threads in the same repository share one GitHub request per batch, and duplicate PR
   * identities are queried once before their result is fanned back out to each thread.
   */
  async getPullRequestWatchSnapshots(
    targets: readonly PullRequestWatchTarget[],
  ): Promise<PullRequestWatchSnapshot[]> {
    if (targets.length === 0) return [];
    for (const target of targets) {
      if (
        target.threadId.length === 0
        || !Number.isInteger(target.prNumber)
        || target.prNumber <= 0
        || target.repoPath.length === 0
      ) {
        throw new Error("Pull request watch targets require a thread, PR number, and repository path");
      }
    }

    const repositoryGroups = groupWatchTargetsByRepository(targets);
    const request: PullRequestWatchRequest = {
      cancelled: false,
      cancelledRepoPaths: new Set(),
    };
    const groupResults = Array.from<PullRequestWatchSnapshot[] | undefined>(
      { length: repositoryGroups.length },
    );
    let nextGroupIndex = 0;
    this.pullRequestWatchRequests.add(request);

    try {
      const workerCount = Math.min(this.maxConcurrent, repositoryGroups.length);
      await Promise.all(Array.from({ length: workerCount }, async () => {
        while (!request.cancelled) {
          const groupIndex = nextGroupIndex++;
          const group = repositoryGroups[groupIndex];
          if (!group) return;
          if (this.isPullRequestWatchCancelled(request, group.repoPath)) continue;

          try {
            if (this.isPullRequestWatchCancelled(request, group.repoPath)) continue;
            groupResults[groupIndex] = await this.fetchRepositoryWatchSnapshots(group, request);
          } catch (error) {
            if (!this.isPullRequestWatchCancelled(request, group.repoPath)) {
              logger.debug("Pull request watch batch failed", {
                repoPath: group.repoPath,
                error: String(error),
              });
            }
          }
        }
      }));
      return groupResults.flatMap((result) => result ?? []);
    } finally {
      this.pullRequestWatchRequests.delete(request);
    }
  }

  private async fetchRepositoryWatchSnapshots(
    group: PullRequestWatchRepositoryGroup,
    request: PullRequestWatchRequest,
  ): Promise<PullRequestWatchSnapshot[]> {
    if (this.isPullRequestWatchCancelled(request, group.repoPath)) return [];
    const slug = group.repository ?? await this.resolveRepoSlug(group.repoPath);
    if (this.isPullRequestWatchCancelled(request, group.repoPath)) return [];
    const [owner, repository] = slug.split("/");
    if (!owner || !repository) throw new Error(`Unexpected repository slug: ${slug}`);
    const targetsByPullRequest = watchTargetsByPullRequest(group.targets);
    return this.fetchRepositoryWatchBatches(
      group.repoPath,
      owner,
      repository,
      targetsByPullRequest,
      request,
    );
  }

  private async fetchRepositoryWatchBatches(
    repoPath: string,
    owner: string,
    repository: string,
    targetsByPullRequest: Map<number, PullRequestWatchTarget[]>,
    request: PullRequestWatchRequest,
  ): Promise<PullRequestWatchSnapshot[]> {
    const uniquePullRequestNumbers = [...targetsByPullRequest.keys()];
    const snapshots: PullRequestWatchSnapshot[] = [];
    for (
      let offset = 0;
      offset < uniquePullRequestNumbers.length;
      offset += MAX_PULL_REQUESTS_PER_WATCH_BATCH
    ) {
      if (this.isPullRequestWatchCancelled(request, repoPath)) return [];
      const batchNumbers = uniquePullRequestNumbers.slice(
        offset,
        offset + MAX_PULL_REQUESTS_PER_WATCH_BATCH,
      );
      const snapshotsByNumber = await this.runPullRequestWatchBatch(
        repoPath,
        owner,
        repository,
        batchNumbers,
        request,
      );
      if (this.isPullRequestWatchCancelled(request, repoPath)) return [];
      for (const [prNumber, snapshot] of snapshotsByNumber) {
        for (const target of targetsByPullRequest.get(prNumber) ?? []) {
          snapshots.push({ ...snapshot, threadId: target.threadId });
        }
      }
    }
    return snapshots;
  }

  private async runPullRequestWatchBatch(
    repoPath: string,
    owner: string,
    repository: string,
    prNumbers: readonly number[],
    request: PullRequestWatchRequest,
  ): Promise<Map<number, Omit<PullRequestWatchSnapshot, "threadId">>> {
    const query = buildPullRequestWatchQuery(prNumbers.length);
    const args = [
      "api",
      "graphql",
      "-f",
      `query=${query}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `repository=${repository}`,
    ];
    for (const [index, prNumber] of prNumbers.entries()) {
      args.push("-F", `number${index}=${prNumber}`);
    }

    if (this.isPullRequestWatchCancelled(request, repoPath)) return new Map();
    let output: string;
    let commandError: unknown;
    try {
      ({ stdout: output } = await this.runCommand(args, repoPath, 15_000, 2 * 1024 * 1024));
    } catch (error) {
      commandError = error;
      output = error instanceof Error && "stdout" in error && typeof error.stdout === "string" ? error.stdout : "";
    }
    try {
      // GraphQL can return usable aliases alongside errors and a non-zero gh exit.
      return parsePullRequestWatchBatch(output, prNumbers);
    } catch (parseError) { throw commandError ?? parseError; }
  }

  private isPullRequestWatchCancelled(
    request: PullRequestWatchRequest,
    repoPath: string,
  ): boolean {
    const normalized = normalizeRepoPath(repoPath);
    return request.cancelled
      || (normalized !== null && request.cancelledRepoPaths.has(normalized));
  }

  /**
   * Resolve the GitHub owner/repo slug for a local repository path.
   * Results are cached for 30 minutes (SLUG_TTL_MS) to handle repo renames gracefully.
   * Validates the returned value matches `owner/repo` format before caching.
   */
  resolveRepoSlug(repoPath: string): Promise<string> {
    const cached = this.slugCache.get(repoPath);
    // H2: Honour TTL - evict expired entries so renamed repos get fresh slugs.
    if (cached && Date.now() < cached.expiresAt) return cached.promise;
    if (cached) this.slugCache.delete(repoPath);

    const pending = this.runCommand(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], repoPath, 10_000)
      .then(({ stdout }) => {
        if (!stdout.trim()) throw new Error("Failed to resolve repo slug");
        const trimmed = stdout.trim();
        if (!/^[^/]+\/[^/]+$/.test(trimmed)) throw new Error(`Unexpected slug format: ${trimmed}`);
        return trimmed;
      }).catch((error: unknown) => {
        this.slugCache.delete(repoPath);
        throw error;
      });

    this.slugCache.set(repoPath, { promise: pending, expiresAt: Date.now() + GithubService.SLUG_TTL_MS });
    return pending;
  }

}

interface PullRequestWatchRepositoryGroup {
  repoPath: string;
  repository?: string | null;
  targets: PullRequestWatchTarget[];
}

interface PullRequestWatchRequest {
  cancelled: boolean;
  cancelledRepoPaths: Set<string>;
}

interface RawWatchCheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

function normalizeRepoPath(repoPath: string | null | undefined): string | null {
  if (!repoPath) return null;
  const normalized = repoPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const isWindowsStyle = repoPath.includes("\\")
    || /^[A-Za-z]:\//.test(normalized)
    || normalized.startsWith("//");
  return isWindowsStyle ? normalized.toLowerCase() : normalized;
}

function groupWatchTargetsByRepository(
  targets: readonly PullRequestWatchTarget[],
): PullRequestWatchRepositoryGroup[] {
  const groups = new Map<string, PullRequestWatchRepositoryGroup>();
  for (const target of targets) {
    const key = JSON.stringify([normalizeRepoPath(target.repoPath) ?? target.repoPath, target.repository ?? null]);
    const group = groups.get(key) ?? { repoPath: target.repoPath, repository: target.repository, targets: [] };
    group.targets.push(target);
    groups.set(key, group);
  }
  return [...groups.values()];
}

function watchTargetsByPullRequest(
  targets: readonly PullRequestWatchTarget[],
): Map<number, PullRequestWatchTarget[]> {
  const grouped = new Map<number, PullRequestWatchTarget[]>();
  for (const target of targets) {
    const matchingTargets = grouped.get(target.prNumber) ?? [];
    matchingTargets.push(target);
    grouped.set(target.prNumber, matchingTargets);
  }
  return grouped;
}

function buildPullRequestWatchQuery(prCount: number): string {
  const numberVariables = Array.from(
    { length: prCount },
    (_, index) => `$number${index}: Int!`,
  ).join("\n");
  const pullRequests = Array.from({ length: prCount }, (_, index) => `
    pr${index}: pullRequest(number: $number${index}) {
      number
      state
      isDraft
      title
      url
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first: ${MAX_CHECK_CONTEXTS_PER_PULL_REQUEST}) {
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    databaseId
                    status
                    conclusion
                    startedAt
                    completedAt
                    checkSuite { databaseId app { databaseId } workflowRun { workflow { databaseId } } }
                  }
                }
              }
            }
          }
        }
      }
    }`).join("\n");

  return `query PullRequestWatchBatch(
    $owner: String!
    $repository: String!
    ${numberVariables}
  ) {
    repository(owner: $owner, name: $repository) {${pullRequests}
    }
  }`;
}

function parsePullRequestWatchBatch(
  stdout: string,
  expectedPrNumbers: readonly number[],
): Map<number, Omit<PullRequestWatchSnapshot, "threadId">> {
  const envelope = JSON.parse(stdout) as unknown;
  if (!isRecord(envelope) || !isRecord(envelope.data) || !isRecord(envelope.data.repository)) {
    throw new Error("GitHub returned an invalid pull request watch response");
  }

  const erroredAliases = readWatchErroredAliases(envelope.errors);
  const fetchedAt = Date.now();
  const snapshots = new Map<number, Omit<PullRequestWatchSnapshot, "threadId">>();
  for (const [index, expectedPrNumber] of expectedPrNumbers.entries()) {
    const alias = `pr${index}`;
    if (erroredAliases.has(alias)) continue;
    const pullRequest = envelope.data.repository[alias];
    if (pullRequest === null) continue;
    if (!isRecord(pullRequest)) {
      throw new Error(`GitHub returned invalid data for pull request ${expectedPrNumber}`);
    }
    const pr = parseGithubThreadPullRequest(pullRequest);
    if (!pr || pr.number !== expectedPrNumber) {
      throw new Error(`GitHub returned mismatched data for pull request ${expectedPrNumber}`);
    }

    const rawChecks = readWatchCheckRuns(pullRequest);
    snapshots.set(expectedPrNumber, {
      prNumber: expectedPrNumber,
      state: pr.state,
      title: pr.title,
      url: pr.url,
      checks: summarizeWatchCheckRuns(rawChecks, fetchedAt),
    });
  }
  return snapshots;
}

function readWatchErroredAliases(errors: unknown): Set<string> {
  const aliases = new Set<string>();
  if (errors === undefined) return aliases;
  if (!Array.isArray(errors)) {
    throw new Error("GitHub returned invalid pull request watch errors");
  }
  for (const error of errors) {
    if (!isRecord(error) || !Array.isArray(error.path)
      || error.path[0] !== "repository" || typeof error.path[1] !== "string"
      || !/^pr\d+$/.test(error.path[1])) {
      throw new Error("GitHub returned an unscoped pull request watch error");
    }
    aliases.add(error.path[1]);
  }
  return aliases;
}

function readWatchCheckRuns(pullRequest: Record<string, unknown>): RawWatchCheckRun[] {
  const commits = isRecord(pullRequest.commits) && Array.isArray(pullRequest.commits.nodes)
    ? pullRequest.commits.nodes
    : [];
  const latestCommit = commits.at(0);
  if (!isRecord(latestCommit) || !isRecord(latestCommit.commit)) return [];
  const rollup = latestCommit.commit.statusCheckRollup;
  if (!isRecord(rollup) || !isRecord(rollup.contexts) || !Array.isArray(rollup.contexts.nodes)) {
    return [];
  }

  return newestGithubCheckRuns(rollup.contexts.nodes).flatMap((node) => {
    const run = parseWatchCheckRun(node);
    return run ? [run] : [];
  });
}

function parseWatchCheckRun(value: unknown): RawWatchCheckRun | null {
  if (!isRecord(value)) return null;
  if (value.__typename !== "CheckRun") return null;
  if (typeof value.name !== "string") return null;
  return {
    name: value.name,
    status: watchRecordString(value.status) ?? "IN_PROGRESS",
    conclusion: watchRecordString(value.conclusion),
    startedAt: watchRecordString(value.startedAt),
    completedAt: watchRecordString(value.completedAt),
  };
}

function watchRecordString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function summarizeWatchCheckRuns(
  rawChecks: readonly RawWatchCheckRun[],
  fetchedAt: number,
): ChecksStatus {
  const runs = rawChecks.map<CheckRun>((check) => {
    const status: CheckRun["status"] = check.status === "COMPLETED"
      ? "completed"
      : check.status === "QUEUED"
        ? "queued"
        : "in_progress";
    const conclusion = normalizeGithubCheckConclusion(check.conclusion);
    const durationMs = status === "completed" && check.startedAt && check.completedAt
      ? new Date(check.completedAt).getTime() - new Date(check.startedAt).getTime()
      : null;
    return { name: check.name, status, conclusion, durationMs, startedAt: check.startedAt };
  });

  let aggregate: ChecksStatus["aggregate"];
  if (runs.length === 0) {
    aggregate = "no_checks";
  } else if (runs.some((run) => run.conclusion === "failure" || run.conclusion === "timed_out")) {
    aggregate = "failing";
  } else if (runs.some((run) => run.status !== "completed")) {
    aggregate = "pending";
  } else if (runs.some((run) => run.conclusion === "success")) {
    aggregate = "passing";
  } else {
    aggregate = "no_checks";
  }
  return { aggregate, runs, fetchedAt };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
