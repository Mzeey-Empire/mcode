import { RpcError } from "@/transport/ws-transport";

/** Whether the server refused a send because the picked pull request is not in the project's repository. */
export function isPullRequestRepositoryMismatch(error: unknown): boolean {
  return error instanceof RpcError && error.code === "pull_request_repository_mismatch";
}

/** The pull request a new thread is set to start from, as the composer holds it. */
export interface NewThreadPullRequestPick {
  readonly number: number;
  /** Absent for a draft saved before picks carried their repository. */
  readonly repository: string | undefined;
  /** The server refused this pick at Send because the project's repository no longer matches it. */
  readonly rejected: boolean;
}

/** Why a picked pull request cannot start a thread, with the sentence its pill shows on hover. */
export interface PullRequestPickProblem {
  readonly reason: "missing-repository" | "other-repository";
  readonly message: string;
}

/**
 * Whether the pick can start a thread. `workspaceRepository` is the project's GitHub repository (lowercase),
 * `null` when its origin is not on GitHub, and `undefined` until it has been read. Only a known repository that
 * differs makes a pick stale; otherwise the server, which checks again at Send, decides.
 */
export function pullRequestPickProblem(
  pick: NewThreadPullRequestPick,
  workspaceRepository: string | null | undefined,
): PullRequestPickProblem | null {
  if (pick.repository === undefined) {
    return { reason: "missing-repository", message: `#${pick.number} was saved without its repository. Pick it again.` };
  }
  const elsewhere = pick.rejected
    || (typeof workspaceRepository === "string" && pick.repository.toLowerCase() !== workspaceRepository);
  return elsewhere
    ? { reason: "other-repository", message: `#${pick.number} is in another repository. Pick it again.` }
    : null;
}

/** The `owner/name` (lowercase) of a repository's GitHub web URL; null for any other host or shape. */
export function githubRepositoryOfWebUrl(webUrl: string | null): string | null {
  if (!webUrl) return null;
  try {
    const url = new URL(webUrl);
    if (url.host.toLowerCase() !== "github.com") return null;
    const segments = url.pathname.split("/").filter(Boolean);
    return segments.length === 2 ? segments.join("/").toLowerCase() : null;
  } catch {
    return null;
  }
}

/** The `owner/name` a pull request URL names, as GitHub spells it; null when the URL is not a pull request. */
export function repositoryOfPullRequestUrl(url: string): string | null {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+(?:[/?#]|$)/.exec(url);
  return match?.[1] ?? null;
}
