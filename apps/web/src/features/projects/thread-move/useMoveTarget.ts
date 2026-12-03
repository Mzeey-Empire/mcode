import { useState } from "react";
import type { Workspace } from "@mcode/contracts/models/workspace";
import type { ThreadMoveInput } from "@mcode/contracts/ws/methods";
import type { ComposerMode } from "@/features/conversation/composer/execution/composer-mode";
import type { BranchRefTarget, PullRequestBranchTarget } from "@/features/conversation/composer/execution/targets/branch-target";
import { useEffectiveBranch, type TargetBranch } from "@/features/conversation/composer/execution/useTargetBranch";
import { readRememberedStartFromOrigin } from "@/lib/start-from-origin-preference";

export type MoveTarget = ThreadMoveInput["target"];

/** What a new worktree can start from: a branch, or a pull request's head. */
export type WorktreeSource = BranchRefTarget | PullRequestBranchTarget;

/** Where the thread runs in the project: Local, its own checkout, or a new worktree. An existing worktree is not offered. */
export type MoveMode = Extract<ComposerMode, "direct" | "worktree">;

interface MovePicks {
  readonly mode: MoveMode;
  readonly branch: string;
  readonly branchRemote: string | null;
  readonly source: "branch" | "pr";
  /** Set only when `source` is `pr`. */
  readonly pullRequestNumber: number | undefined;
  readonly startFromOrigin: boolean;
}

export interface MoveTargetState {
  readonly mode: MoveMode;
  readonly setMode: (mode: MoveMode) => void;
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
  /** What the base-branch trigger says: `From main`, `From origin/main` or `From PR #412`. */
  readonly baseLabel: string;
  readonly setStartFromOrigin: (on: boolean) => void;
  /** Records the pick the base-branch popover made. Nothing moves until Move. */
  readonly select: (source: WorktreeSource) => void;
  /** What Move sends for the chosen mode. Null while a new worktree has no base branch to start from yet. */
  readonly request: () => MoveTarget | null;
}

/** Local needs no pick: the thread joins the project's own checkout. */
export const LOCAL_TARGET: MoveTarget = { kind: "local" };

function initialPicks(workspaceId: string | undefined): MovePicks {
  return { mode: "direct", branch: "", branchRemote: null, source: "branch", pullRequestNumber: undefined, startFromOrigin: readRememberedStartFromOrigin(workspaceId ?? null) };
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

/** The new worktree the recorded pick asks for. Nothing is known until the pick names a branch. */
function newWorktreeFor(picks: MovePicks, branch: TargetBranch, fromOrigin: boolean): MoveTarget | null {
  if (picks.source === "pr") return picks.pullRequestNumber === undefined || !branch.name ? null : pullRequestWorktree(branch.name, picks.pullRequestNumber);
  return branchWorktree(branch, fromOrigin);
}

/**
 * The trigger's words, in the composer's own: `From main`, `From origin/main` for a remote base, `From PR #412`.
 * Before a base is known it says why instead of naming one.
 */
export function baseTriggerLabel(base: { readonly branch: TargetBranch; readonly pullRequestNumber: number | undefined; readonly fromOrigin: boolean }): string {
  const { branch, pullRequestNumber, fromOrigin } = base;
  if (pullRequestNumber !== undefined) return `From PR #${pullRequestNumber}`;
  if (!branch.name) return branch.unknown === "loading" ? "Loading branches" : "Choose branch";
  // A remote-only ref already reads `origin/x`; a local branch with Start from origin on gains the prefix.
  return fromOrigin && !branch.remote ? `From origin/${branch.name}` : `From ${branch.name}`;
}

/**
 * The picks for the destination project, kept apart from the new-thread draft so opening the dialog never changes it.
 * Start from origin begins as the project's last new worktree thread had it, as in the composer.
 */
export function useMoveTarget(workspace: Workspace | undefined): MoveTargetState {
  const { picks, update } = useMovePicks(workspace?.id);
  const branch = useEffectiveBranch(picks.branch, picks.branchRemote, workspace?.is_git_repo ? { workspaceId: workspace.id } : null);
  const originForced = picks.source === "branch" && branch.remote === "origin";
  const fromOrigin = picks.source === "branch" && (originForced || picks.startFromOrigin);

  return {
    mode: picks.mode,
    setMode: (mode) => update({ mode }),
    branch,
    source: picks.source,
    pullRequestNumber: picks.pullRequestNumber,
    fromOrigin,
    originOn: originForced || picks.startFromOrigin,
    originForced,
    baseLabel: baseTriggerLabel({ branch, pullRequestNumber: picks.pullRequestNumber, fromOrigin }),
    setStartFromOrigin: (on) => update({ startFromOrigin: on }),
    select: (source) => update(asPicks(source)),
    request: () => (picks.mode === "direct" ? LOCAL_TARGET : newWorktreeFor(picks, branch, fromOrigin)),
  };
}
