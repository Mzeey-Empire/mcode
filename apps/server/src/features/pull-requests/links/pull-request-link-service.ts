import { inject, injectable } from "tsyringe";
import type { ThreadPullRequestLinkResult } from "@mcode/contracts/thread-pull-request-links";
import type { PullRequestTarget } from "@mcode/contracts/github";
import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import { GitRepositoryService } from "../../projects/git/git-repository-service.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { GithubPullRequestClient } from "../github/github-pull-request-client.js";
import { PullRequestLinkFunnel } from "./pull-request-link-funnel.js";
import { parsePullRequestUrl } from "./pull-request-link-identity.js";
import { PullRequestWatchService } from "../status/pull-request-watch-service.js";

/** Validates intentional links for both RPC and session-scoped tools. */
@injectable()
export class PullRequestLinkService {
  constructor(
    @inject(ThreadRepo) private readonly threads: Pick<ThreadRepo, "findById">,
    @inject(WorkspaceRepo) private readonly workspaces: Pick<WorkspaceRepo, "findById">,
    @inject(GitRepositoryService) private readonly git: Pick<GitRepositoryService, "getRemoteUrl">,
    @inject(GithubPullRequestClient) private readonly github: Pick<GithubPullRequestClient, "getExactPullRequestTarget">,
    @inject(PullRequestLinkFunnel) private readonly funnel: PullRequestLinkFunnel,
    @inject(PullRequestWatchService, { isOptional: true }) private readonly watches?: PullRequestWatchService,
  ) {}

  /** Watch calls refuse delegated children even when a tool name is called directly. */
  watch(threadId: string, input: { url: string } | { number: number }, until: "checks" | "merged" = "checks") {
    if (this.threads.findById(threadId)?.delegation_coordinator_thread_id) throw new Error("Delegated children cannot watch pull requests");
    if (!this.watches) throw new Error("PR watch service is unavailable");
    return this.watches.watch(threadId, input, until);
  }

  /** Cancel a watch or any completed instance's undelivered terminal notice. */
  unwatch(threadId: string, input: { url: string } | { number: number }) {
    if (this.threads.findById(threadId)?.delegation_coordinator_thread_id) throw new Error("Delegated children cannot watch pull requests");
    if (!this.watches) throw new Error("PR watch service is unavailable");
    return this.watches.unwatch(threadId, input);
  }

  /** Read links only from the authenticated caller's thread. */
  list(threadId: string) {
    const thread = this.threads.findById(threadId);
    if (!thread) throw new Error("Thread not found");
    return thread.pull_requests;
  }

  /** Validate repository and remote readability before using the single write funnel. */
  async link(threadId: string, url: string, source: "manual" | "agent", signal?: AbortSignal): Promise<ThreadPullRequestLinkResult> {
    const identity = parsePullRequestUrl(url);
    if (!identity) return { outcome: "invalid", reason: "Expected a GitHub pull request URL." };
    const existing = this.existingResult(threadId, identity);
    if (existing) return existing;
    const repository = await this.workspaceRepository(threadId);
    if (repository !== identity.repository) {
      return { outcome: "otherRepository", reason: `PR must belong to the workspace repository (${repository ?? "no GitHub origin"}).` };
    }
    const lookup = await this.readTarget(identity, signal);
    signal?.throwIfAborted();
    if (!lookup.ok) return { outcome: "unreadable", reason: lookup.reason };
    const target = lookup.target;
    const canonicalUrl = `https://github.com/${identity.repository}/pull/${identity.number}`;
    const result = await this.funnel.link(threadId, { number: identity.number, url: canonicalUrl,
      title: target.title, state: target.state, headBranch: target.headRefName }, source);
    return this.linkResult(result, identity.number);
  }

  private existingResult(threadId: string, identity: { repository: string; number: number }): ThreadPullRequestLinkResult | null {
    const previous = this.list(threadId).find((link) => link.number === identity.number);
    if (!previous) return null;
    if (previous.repository !== identity.repository) return { outcome: "numberTaken", link: previous };
    return previous.source ? { outcome: "alreadyLinked", link: previous } : null;
  }

  private linkResult(result: { outcome: "linked" | "alreadyLinked" | "numberTaken" | "invalid"; links: ThreadPullRequest[] }, number: number): ThreadPullRequestLinkResult {
    const link = result.links.find((entry) => entry.number === number);
    if (result.outcome === "invalid" || !link) return { outcome: "invalid", reason: "Invalid pull request identity." };
    return { outcome: result.outcome, link };
  }

  private async workspaceRepository(threadId: string): Promise<string | null> {
    const thread = this.threads.findById(threadId);
    const workspace = thread && this.workspaces.findById(thread.workspace_id);
    if (!workspace) throw new Error("Workspace not found");
    const remote = await this.git.getRemoteUrl(workspace.path);
    const origin = remote.webUrl && parsePullRequestUrl(`${remote.webUrl}/pull/1`);
    return origin ? origin.repository : null;
  }

  private async readTarget(identity: { repository: string; number: number }, signal?: AbortSignal): Promise<
    { ok: true; target: PullRequestTarget } | { ok: false; reason: string }
  > {
    const [owner, name] = identity.repository.split("/");
    if (!owner || !name) throw new Error("Invalid repository");
    try {
      const target = await this.github.getExactPullRequestTarget({ owner, name, query: String(identity.number),
        states: ["open", "closed", "merged"], limit: 1, signal: signal ?? new AbortController().signal });
      return target ? { ok: true, target } : { ok: false, reason: "GitHub could not read this pull request." };
    } catch (error) {
      signal?.throwIfAborted();
      return { ok: false, reason: error instanceof Error ? error.message : "GitHub lookup failed." };
    }
  }

  /** URL removal matches the stored repository; numbers act within the thread. */
  async unlink(threadId: string, input: { url: string } | { number: number }) {
    const identity = "url" in input ? parsePullRequestUrl(input.url) : null;
    const number = "number" in input ? input.number : identity?.number;
    const link = this.list(threadId).find((entry) => entry.number === number);
    if (!link || ("url" in input && identity?.repository !== link.repository)) {
      return { outcome: "notLinked" as const };
    }
    await this.funnel.unlink(threadId, link.number);
    return { outcome: "wasLinked" as const };
  }
}
