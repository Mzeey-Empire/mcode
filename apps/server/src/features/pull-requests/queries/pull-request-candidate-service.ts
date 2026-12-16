import type {
  PullRequestCandidatesRequest,
  PullRequestError,
  PullRequestLabelCandidatesResult,
  PullRequestReviewerCandidatesResult,
} from "@mcode/contracts/pull-requests";
import { GithubPullRequestClientError } from "../github/github-pull-request-client.js";
import type { PullRequestRemoteCandidateClient } from "../github/pull-request-remote.js";
import { resolvePullRequestCapabilities } from "./pull-request-service.js";
import type { BoundaryRunner } from "@mcode/shared/effect";
import { runPullRequestQuery, type PullRequestQueryScope } from "./pull-request-query-scope.js";

const CANDIDATE_TTL_MS = 5 * 60_000;
const CANDIDATE_CACHE_MAX_ENTRIES = 64;

interface CandidateServiceOptions {
  runner?: BoundaryRunner<PullRequestQueryScope>;
  now?: () => number;
  ttlMs?: number;
  maxEntries?: number;
}

interface CachedCandidates<T> {
  value: T;
  fetchedAtMs: number;
}

function safeError(error: unknown): PullRequestError {
  if (error instanceof GithubPullRequestClientError) {
    return {
      code: error.code,
      message: error.message.slice(0, 512),
      ...(error.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: error.retryAfterSeconds }),
      ...(error.resetAt === undefined ? {} : { resetAt: error.resetAt }),
    };
  }
  return { code: "remote_unavailable", message: "Pull request data is unavailable." };
}

/**
 * Reads the first 100 assignable users, organization teams, and labels of a repository for the Summary menus.
 * Each list is cached per viewer and repository for five minutes, because one repository's candidates change
 * rarely and a menu opens often. The client filters as the user types, so nothing here searches. A failed read
 * is never cached.
 */
export class PullRequestCandidateService {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly reviewerCache = new Map<string, CachedCandidates<PullRequestReviewerCandidatesResult & { ok: true }>>();
  private readonly labelCache = new Map<string, CachedCandidates<PullRequestLabelCandidatesResult & { ok: true }>>();

  constructor(
    private readonly client: PullRequestRemoteCandidateClient,
    private readonly options: CandidateServiceOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.ttlMs = Math.max(1, options.ttlMs ?? CANDIDATE_TTL_MS);
    this.maxEntries = Math.max(1, options.maxEntries ?? CANDIDATE_CACHE_MAX_ENTRIES);
  }

  /** The users and teams the viewer can ask to review a pull request of this repository. */
  async reviewerCandidates(request: PullRequestCandidatesRequest): Promise<PullRequestReviewerCandidatesResult> {
    return runPullRequestQuery(new AbortController(), async (signal) => {
      try {
        const viewer = await this.client.getViewer(signal);
        const key = cacheKey(viewer.actor.providerNodeId, request.identity.repositoryNodeId);
        const cached = this.fresh(this.reviewerCache, key);
        if (cached) return cached;
        const includeTeams = resolvePullRequestCapabilities(viewer).teamRequests.allowed;
        const candidates = await this.client.listReviewerCandidates({ identity: request.identity, includeTeams, signal });
        if (signal.aborted) throw new GithubPullRequestClientError("cancelled", "The pull request request was cancelled.");
        const value = { ok: true as const, candidates, teamsOmitted: !includeTeams, fetchedAt: new Date(this.now()).toISOString() };
        this.store(this.reviewerCache, key, value);
        return value;
      } catch (error) {
        return { ok: false, error: safeError(error) };
      }
    }, this.options.runner);
  }

  /** The labels of this pull request's repository. */
  async labelCandidates(request: PullRequestCandidatesRequest): Promise<PullRequestLabelCandidatesResult> {
    return runPullRequestQuery(new AbortController(), async (signal) => {
      try {
        const viewer = await this.client.getViewer(signal);
        const key = cacheKey(viewer.actor.providerNodeId, request.identity.repositoryNodeId);
        const cached = this.fresh(this.labelCache, key);
        if (cached) return cached;
        const labels = await this.client.listLabelCandidates({ identity: request.identity, signal });
        if (signal.aborted) throw new GithubPullRequestClientError("cancelled", "The pull request request was cancelled.");
        const value = { ok: true as const, labels, fetchedAt: new Date(this.now()).toISOString() };
        this.store(this.labelCache, key, value);
        return value;
      } catch (error) {
        return { ok: false, error: safeError(error) };
      }
    }, this.options.runner);
  }

  private fresh<T>(cache: Map<string, CachedCandidates<T>>, key: string): T | null {
    const entry = cache.get(key);
    if (!entry) return null;
    if (this.now() - entry.fetchedAtMs >= this.ttlMs) {
      cache.delete(key);
      return null;
    }
    return entry.value;
  }

  private store<T>(cache: Map<string, CachedCandidates<T>>, key: string, value: T): void {
    cache.delete(key);
    cache.set(key, { value, fetchedAtMs: this.now() });
    while (cache.size > this.maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
}

function cacheKey(viewerNodeId: string, repositoryNodeId: string): string {
  return `${viewerNodeId}\0${repositoryNodeId}`;
}
