import { useState } from "react";
import type { Workspace } from "@mcode/contracts/models/workspace";
import type { ThreadMoveInput } from "@mcode/contracts/ws/methods";
import { newThreadTargetLabel } from "@/features/conversation/composer/execution/new-thread-target-copy";
import type { BranchRefTarget, PullRequestBranchTarget } from "@/features/conversation/composer/execution/targets/branch-target";
import { useEffectiveBranch, type TargetBranch } from "@/features/conversation/composer/execution/useTargetBranch";
import { readRememberedStartFromOrigin } from "@/lib/start-from-origin-preference";

export type MoveTarget = ThreadMoveInput["target"];

/** What a new worktree can start from: a branch, or a pull request's head. */
export type WorktreeSource = BranchRefTarget | PullRequestBranchTarget;

interface MovePicks {
  readonly branch: string;
  readonly branchRemote: string | null;
  readonly source: "branch" | "pr";
  /** Set only when `source` is `pr`. */
  readonly pullRequestNumber: number | undefined;
  readonly startFromOrigin: boolean;
}

export interface MoveTargetState {
  /** The branch a new worktree starts from: the user's pick, else the project's checked-out or default branch. */
  readonly branch: TargetBranch;
  readonly source: MovePicks["source"];
  readonly pullRequestNumber: number | undefined;
  /** Whether a new worktree starts from the fetched remote copy of {@link branch}. A pull request never does. */
  readonly fromOrigin: boolean;
  /** Whether Start from origin is on for the next branch picked: the project's last choice, or forced. */
  readonly originOn: boolean;
  /** A remote-only `origin` branch has no local copy to start from, so Start from origin cannot be turned off. */
  readonly originForced: boolean;
  /** What the New worktree row says it starts from, such as `main`, `main (remote)` or `#412`. Empty until known. */
  readonly baseLabel: string;
  readonly setStartFromOrigin: (on: boolean) => void;
  /** Records the pick, so a retry after a failure and the New worktree row start from the same source. */
  readonly select: (source: WorktreeSource) => void;
  /** Null until the base branch is known. Without an argument it uses the recorded pick. */
  readonly newWorktree: (source?: WorktreeSource) => MoveTarget | null;
  readonly existingWorktree: (worktreePath: string) => MoveTarget;
  /** A detached worktree has no branch of its own, so the move records the base branch the user picked. */
  readonly detachedWorktree: (worktreePath: string, base: BranchRefTarget) => MoveTarget;
}

/** Local needs no pick: the thread joins the project's own checkout. */
export const LOCAL_TARGET: MoveTarget = { kind: "local" };

function initialPicks(workspaceId: string | undefined): MovePicks {
  return { branch: "", branchRemote: null, source: "branch", pullRequestNumber: undefined, startFromOrigin: readRememberedStartFromOrigin(workspaceId ?? null) };
}

/** The picks for one project. Choosing another project starts them over, so a branch never crosses projects. */
function useMovePicks(workspaceId: string | undefined): { readonly picks: MovePicks; readonly update: (change: Partial<MovePicks>) => void } {
  const [held, setHeld] = useState<{ readonly workspaceId: string | undefined; readonly picks: MovePicks }>(() => ({ workspaceId, picks: initialPicks(workspaceId) }));
  const picksFor = (state: typeof held) => (state.workspaceId === workspaceId ? state.picks : initialPicks(workspaceId));
  const update = (change: Partial<MovePicks>) => setHeld((previous) => ({ workspaceId, picks: { ...picksFor(previous), ...change } }));
  return { picks: picksFor(held), update };
}

/** The remote-only ref `origin/x` names the branch `x` to the server, as it does for a new thread. */
function withoutRemote(branch: TargetBranch): string {
  const prefix = branch.remote ? `${branch.remote}/` : null;
  return prefix && branch.name.startsWith(prefix) ? branch.name.slice(prefix.length) : branch.name;
}

function branchWorktree(branch: TargetBranch, fromOrigin: boolean): MoveTarget | null {
  if (!branch.name) return null;
  return { kind: "new-worktree", source: { kind: "branch", baseBranch: fromOrigin ? withoutRemote(branch) : branch.name, startFromOrigin: fromOrigin } };
}

function pullRequestWorktree(headRefName: string, pullRequestNumber: number): MoveTarget {
  return { kind: "new-worktree", source: { kind: "pr", branch: headRefName, pullRequestNumber } };
}

/** A pick as the picks record it. A pull request has no remote and no origin choice. */
function asPicks(source: WorktreeSource): Pick<MovePicks, "branch" | "branchRemote" | "source" | "pullRequestNumber"> {
  return source.kind === "pull-request"
    ? { branch: source.headRefName, branchRemote: null, source: "pr", pullRequestNumber: source.number }
    : { branch: source.name, branchRemote: source.remote, source: "branch", pullRequestNumber: undefined };
}

/** The new worktree a source asks for. Without one, the recorded pick decides, and nothing is known until it names a branch. */
function newWorktreeFor(picks: MovePicks, branch: TargetBranch, fromOrigin: boolean, source: WorktreeSource | undefined): MoveTarget | null {
  if (source?.kind === "pull-request") return pullRequestWorktree(source.headRefName, source.number);
  if (source) return branchWorktree({ name: source.name, remote: source.remote, unknown: null }, source.remote === "origin" || picks.startFromOrigin);
  if (picks.source === "pr") return picks.pullRequestNumber === undefined || !branch.name ? null : pullRequestWorktree(branch.name, picks.pullRequestNumber);
  return branchWorktree(branch, fromOrigin);
}

/**
 * The picks for the destination project, kept apart from the new-thread draft so opening the dialog never changes it.
 * A pick is also the move, so the hook hands out requests for a choice instead of holding a choice to submit later.
 * Start from origin begins as the project's last new worktree thread had it, as in the composer.
 */
export function useMoveTarget(workspace: Workspace | undefined): MoveTargetState {
  const { picks, update } = useMovePicks(workspace?.id);
  const branch = useEffectiveBranch(picks.branch, picks.branchRemote, workspace?.is_git_repo ? { workspaceId: workspace.id } : null);
  const originForced = picks.source === "branch" && branch.remote === "origin";
  const fromOrigin = picks.source === "branch" && (originForced || picks.startFromOrigin);

  return {
    branch,
    source: picks.source,
    pullRequestNumber: picks.pullRequestNumber,
    fromOrigin,
    originOn: originForced || picks.startFromOrigin,
    originForced,
    baseLabel: newThreadTargetLabel({ mode: "worktree", branch: branch.name, remote: branch.remote, pullRequestNumber: picks.pullRequestNumber, fromOrigin })?.name ?? "",
    setStartFromOrigin: (on) => update({ startFromOrigin: on }),
    select: (source) => update(asPicks(source)),
    newWorktree: (source) => newWorktreeFor(picks, branch, fromOrigin, source),
    existingWorktree: (worktreePath) => ({ kind: "existing-worktree", worktreePath }),
    detachedWorktree: (worktreePath, base) => ({ kind: "existing-worktree", worktreePath, baseBranch: base.name }),
  };
}
