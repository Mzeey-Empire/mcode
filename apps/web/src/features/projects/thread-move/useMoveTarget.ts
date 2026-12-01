import { useState } from "react";
import type { Workspace } from "@mcode/contracts/models/workspace";
import type { ThreadMoveInput } from "@mcode/contracts/ws/methods";
import type { BranchRefTarget, BranchTarget } from "@/features/conversation/composer/execution/targets/branch-target";
import { useEffectiveBranch, type TargetBranch } from "@/features/conversation/composer/execution/useTargetBranch";
import { readRememberedStartFromOrigin } from "@/lib/start-from-origin-preference";
import { attachedWorktreeFromTarget, isDetachedWorktree, type AttachedWorktree } from "@/lib/worktree";

export type MoveTarget = ThreadMoveInput["target"];

/** A target that is a checkout the project already has: a branch held by a worktree, or a detached worktree. */
export type WorktreeChoice = Extract<BranchTarget, { kind: "branch" | "detached-worktree" }>;

interface MovePicks {
  readonly branch: string;
  readonly branchRemote: string | null;
  readonly startFromOrigin: boolean;
}

export interface MoveTargetState {
  /** The branch a new worktree starts from: the user's pick, else the project's checked-out or default branch. */
  readonly branch: TargetBranch;
  /** Whether a new worktree starts from the fetched remote copy of {@link branch}. */
  readonly fromOrigin: boolean;
  /** Records the branch the user chose, so a retry after a failure starts from the same one. */
  readonly selectBranch: (branch: BranchRefTarget) => void;
  /** Null until the base branch is known. */
  readonly newWorktree: (branch?: BranchRefTarget) => MoveTarget | null;
  /** Null for a detached worktree until the base branch it is recorded against is known. */
  readonly existingWorktree: (choice: WorktreeChoice) => MoveTarget | null;
}

/** Local needs no pick: the thread joins the project's own checkout. */
export const LOCAL_TARGET: MoveTarget = { kind: "local" };

function initialPicks(workspaceId: string | undefined): MovePicks {
  return { branch: "", branchRemote: null, startFromOrigin: readRememberedStartFromOrigin(workspaceId ?? null) };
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

/** A remote-only `origin` ref has no local branch to start from, so it always starts from origin. */
function startsFromOrigin(branch: TargetBranch, preferred: boolean): boolean {
  return branch.remote === "origin" || preferred;
}

function newWorktreeRequest(branch: TargetBranch, fromOrigin: boolean): MoveTarget | null {
  if (!branch.name) return null;
  return { kind: "new-worktree", source: { kind: "branch", baseBranch: fromOrigin ? withoutRemote(branch) : branch.name, startFromOrigin: fromOrigin } };
}

function existingWorktreeRequest(worktree: AttachedWorktree, branch: TargetBranch): MoveTarget | null {
  if (!isDetachedWorktree(worktree)) return { kind: "existing-worktree", worktreePath: worktree.path };
  // A detached worktree has no branch of its own, so the move records the base branch the project is on.
  return branch.name ? { kind: "existing-worktree", worktreePath: worktree.path, baseBranch: branch.name } : null;
}

/**
 * The picks for the destination project, kept apart from the new-thread draft so opening the dialog never changes it.
 * A pick is also the move, so the hook hands out requests for a choice instead of holding a choice to submit later.
 */
export function useMoveTarget(workspace: Workspace | undefined): MoveTargetState {
  const gitWorkspaceId = workspace?.is_git_repo ? workspace.id : undefined;
  const { picks, update } = useMovePicks(workspace?.id);
  const branch = useEffectiveBranch(picks.branch, picks.branchRemote, gitWorkspaceId ? { workspaceId: gitWorkspaceId } : null);
  const fromOrigin = startsFromOrigin(branch, picks.startFromOrigin);

  return {
    branch,
    fromOrigin,
    selectBranch: (target) => update({ branch: target.name, branchRemote: target.remote }),
    newWorktree: (target) => {
      if (!target) return newWorktreeRequest(branch, fromOrigin);
      const chosen: TargetBranch = { name: target.name, remote: target.remote, unknown: null };
      return newWorktreeRequest(chosen, startsFromOrigin(chosen, picks.startFromOrigin));
    },
    existingWorktree: (choice) => existingWorktreeRequest(attachedWorktreeFromTarget(choice), branch),
  };
}
