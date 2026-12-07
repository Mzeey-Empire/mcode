import type { PullRequestCommit, PullRequestError } from "@mcode/contracts/pull-requests";
import type {
  PullRequestComparisonChoice,
  PullRequestSinceReviewBaseline,
  PullRequestSinceReviewState,
} from "@/features/pull-requests/state/pullRequestCommitsStore";

/** What the Code tab compares once the picked comparison is known. */
export type PullRequestComparisonTarget =
  | { readonly kind: "all" }
  | { readonly kind: "commit"; readonly commit: PullRequestCommit }
  | { readonly kind: "since_review"; readonly baseline: PullRequestSinceReviewBaseline };

/**
 * Where the picked comparison stands. Each state says what the Code tab shows:
 * - `ready`: the comparison's base is known, and the diff loads.
 * - `resolving`: the read that names its base is on its way.
 * - `missing`: the commit is not in the pull request any more (a force-push), so All commits stays on screen
 *   under a notice instead of the choice silently reverting.
 * - `unlisted`: the commit is not among the newest commits the picker keeps in memory, so whether the pull request
 *   still has it is unknown. It is not `missing`: All commits stays on screen under a notice with a way back.
 * - `error`: that read failed, and the choice is kept so Retry can finish it.
 */
export type PullRequestComparisonResolution =
  | { readonly status: "ready"; readonly target: PullRequestComparisonTarget }
  | { readonly status: "resolving"; readonly choice: PullRequestComparisonChoice }
  | { readonly status: "missing"; readonly oid: string }
  | { readonly status: "unlisted"; readonly oid: string }
  | { readonly status: "error"; readonly choice: PullRequestComparisonChoice; readonly error: PullRequestError };

/** What the commit list says about itself. */
export interface CommitListView {
  readonly commits: readonly PullRequestCommit[];
  /** Every page is loaded, or the in-memory bound is reached. */
  readonly complete: boolean;
  /** The in-memory bound stopped the list while older commits remain on GitHub. */
  readonly truncated: boolean;
  /** The page read failed; the commits already loaded stay. */
  readonly error: PullRequestError | null;
}

const ALL_COMMITS: PullRequestComparisonResolution = { status: "ready", target: { kind: "all" } };

function resolveCommit(oid: string, list: CommitListView): PullRequestComparisonResolution {
  const commit = list.commits.find((item) => item.oid === oid);
  if (commit) return { status: "ready", target: { kind: "commit", commit } };
  if (list.truncated) return { status: "unlisted", oid };
  if (list.complete) return { status: "missing", oid };
  const choice: PullRequestComparisonChoice = { kind: "commit", oid };
  return list.error ? { status: "error", choice, error: list.error } : { status: "resolving", choice };
}

function resolveSinceReview(state: PullRequestSinceReviewState): PullRequestComparisonResolution {
  const choice: PullRequestComparisonChoice = { kind: "since_review" };
  switch (state.status) {
    case "available":
      return { status: "ready", target: { kind: "since_review", baseline: state.baseline } };
    case "none":
      // GitHub says there is nothing to review since, so the option is gone and All commits is what remains.
      return ALL_COMMITS;
    case "error":
      return { status: "error", choice, error: state.error };
    case "idle":
    case "loading":
      return { status: "resolving", choice };
  }
}

/** Resolve the comparison a pull request picked against what the commit list and the review baseline hold. */
export function resolvePullRequestComparison(
  choice: PullRequestComparisonChoice | null,
  list: CommitListView,
  sinceReview: PullRequestSinceReviewState,
): PullRequestComparisonResolution {
  if (!choice) return ALL_COMMITS;
  return choice.kind === "commit" ? resolveCommit(choice.oid, list) : resolveSinceReview(sinceReview);
}
