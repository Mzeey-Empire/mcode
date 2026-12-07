import type { ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import { logger } from "@mcode/shared";
import type { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import type { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import type { GithubService } from "../github/github-service.js";
import type { PullRequestLinkFunnel } from "../links/pull-request-link-funnel.js";

/** Refreshes existing pull-request links after a turn is terminally published. */
export class TurnPullRequestCompletionEffect {
  constructor(
    private readonly threads: Pick<ThreadRepo, "findById">,
    private readonly workspaces: Pick<WorkspaceRepo, "findById">,
    private readonly github: Pick<GithubService, "getPullRequestWatchSnapshots">,
    private readonly funnel: Pick<PullRequestLinkFunnel, "refresh">,
  ) {}

  /** Start a non-blocking pull-request refresh for one completed turn. */
  schedule(threadId: string): void {
    void this.refresh(threadId).catch((error: unknown) => {
      logger.debug("PR lookup failed on completed turn", {
        threadId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private async refresh(threadId: string): Promise<void> {
    const target = this.target(threadId);
    if (!target) return;
    const snapshots = await this.github.getPullRequestWatchSnapshots(target.links.flatMap((link) =>
      link.repository && (link.state === "open" || link.state === "draft" || (link.state === "unresolved" && link.linkVersion))
        ? [{ threadId, prNumber: link.number, repository: link.repository, repoPath: target.workspacePath }] : []));
    for (const snapshot of snapshots) {
      const version = target.links.find((link) => link.number === snapshot.prNumber)?.linkVersion ?? null;
      await this.funnel.refresh(threadId, {
        number: snapshot.prNumber, state: snapshot.state, title: snapshot.title, url: snapshot.url,
      }, version);
    }
  }

  private target(threadId: string): {
    links: ThreadPullRequest[];
    workspacePath: string;
  } | null {
    const thread = this.threads.findById(threadId);
    if (!thread || thread.pull_requests.length === 0) return null;
    const workspace = this.workspaces.findById(thread.workspace_id);
    if (!workspace) return null;
    return {
      links: thread.pull_requests,
      workspacePath: workspace.path,
    };
  }
}
