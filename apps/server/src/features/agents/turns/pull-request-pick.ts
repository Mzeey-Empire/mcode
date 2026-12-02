import { logger } from "@mcode/shared";
import type { PullRequestPick, ThreadPullRequest } from "@mcode/contracts/models/thread-pull-request";
import type { GitRepositoryService } from "../../projects/git/git-repository-service.js";
import type { GithubPullRequestClient } from "../../pull-requests/github/github-pull-request-client.js";
import type { PullRequestLinkFunnel } from "../../pull-requests/links/pull-request-link-funnel.js";

/** Why the server refused to start a thread from a picked pull request. */
export type PullRequestPickErrorCode = "pull_request_repository_mismatch" | "pull_request_unreadable";

/** A picked pull request that cannot start a thread; raised before any startup, fetch, thread, or turn exists. */
export class PullRequestPickError extends Error {
  constructor(readonly code: PullRequestPickErrorCode, message: string) {
    super(message);
    this.name = "PullRequestPickError";
  }
}

/** Outside capabilities a picked-pull-request start needs; absent where nothing can pick one. */
export interface PullRequestPickPorts {
  readonly links: Pick<PullRequestLinkFunnel, "link">;
  readonly targets: Pick<GithubPullRequestClient, "getExactPullRequestTarget">;
}

/** A pick checked against the workspace repository, ready to fetch and link. */
export interface VerifiedPullRequestPick {
  readonly pick: PullRequestPick;
  /** Where to fetch the pull request head from, read once with the repository check. */
  readonly remoteUrl: string;
  /** The link written before the first turn. */
  readonly link: ThreadPullRequest;
}

/**
 * Checks a pick against the workspace's current repository and reads the pull request, so a stale pick fails
 * before the startup records anything. A repository the client had right when the user picked can have changed
 * since, so the client's check is a courtesy and this one decides.
 */
export async function verifyPullRequestPick(
  pick: PullRequestPick,
  workspacePath: string,
  git: Pick<GitRepositoryService, "resolveOriginRepository">,
  targets: PullRequestPickPorts["targets"],
): Promise<VerifiedPullRequestPick> {
  const origin = await git.resolveOriginRepository(workspacePath);
  const repository = pick.repository.toLowerCase();
  if (origin?.repository !== repository) {
    throw new PullRequestPickError(
      "pull_request_repository_mismatch",
      origin
        ? `#${pick.number} is in ${pick.repository}, but this project's repository is ${origin.repository}.`
        : `#${pick.number} is in ${pick.repository}, but this project's origin is not a GitHub repository.`,
    );
  }
  const [owner, name] = repository.split("/") as [string, string];
  const target = await readTarget(targets, { owner, name, number: pick.number });
  return {
    pick: { repository, number: pick.number },
    remoteUrl: origin.remoteUrl,
    link: {
      number: pick.number,
      state: target.state,
      title: target.title,
      url: `https://github.com/${repository}/pull/${pick.number}`,
      repository,
      headBranch: target.headRefName,
    },
  };
}

async function readTarget(
  targets: PullRequestPickPorts["targets"],
  { owner, name, number }: { owner: string; name: string; number: number },
) {
  const unreadable = () => new PullRequestPickError(
    "pull_request_unreadable",
    `Could not read #${number} in ${owner}/${name} from GitHub.`,
  );
  const target = await targets.getExactPullRequestTarget({
    owner, name, query: String(number), states: ["open", "closed", "merged"], signal: AbortSignal.timeout(20_000),
  }).catch((error: unknown) => {
    logger.warn("Could not read a picked pull request", { owner, name, number, error: String(error) });
    throw unreadable();
  });
  if (!target) throw unreadable();
  return target;
}
