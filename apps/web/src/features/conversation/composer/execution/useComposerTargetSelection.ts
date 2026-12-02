import { useMemo } from "react";
import type { ComposerMode } from "./composer-mode";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { attachedWorktreeFromTarget, isDetachedWorktree, normalizeWorktreePath, type AttachedWorktree } from "@/lib/worktree";
import type { BranchTargetList } from "./BranchTargetPicker";
import { newThreadTargetLabel, placeholderTargetLabel, type TargetLabel } from "./new-thread-target-copy";
import { pullRequestPickProblem, type PullRequestPickProblem } from "./pull-request-pick";
import { useWorkspaceRepository } from "./useWorkspaceRepository";
import type { BranchTarget, BranchTargetValue } from "./targets/branch-target";
import { useForkTargetBranch, useNewThreadTargetBranch, type ForkSourceThread, type TargetBranch } from "./useTargetBranch";

/** The product flow that owns an execution target. */
export type ComposerTargetScope = "new-thread" | "branch";

/** Props for shared branch and worktree target selection. Rendered only for a git project. */
export type ComposerTargetSelectionProps =
  | {
    scope: "new-thread";
    mode: ComposerMode;
    workspaceId: string | undefined;
  }
  | {
    scope: "branch";
    mode: ComposerMode;
    sourceThread: ForkSourceThread | undefined;
  };

/** The "Start from origin" switch under a New worktree branch list. */
export interface OriginSwitch {
  readonly checked: boolean;
  /** A remote-only origin row has no local branch to start from, so the switch stays on. */
  readonly forced: boolean;
  readonly set: (on: boolean) => void;
}

/** The pull request a New worktree pick holds, with what the rail needs to show it and take it back. */
export interface PickedPullRequest {
  readonly number: number;
  /** Why the pick cannot start a thread, or null when it can. */
  readonly problem: PullRequestPickProblem | null;
  /** Removes the pick in one step; the thread then starts from the project's default branch. */
  readonly clear: () => void;
}

/** One trigger and the picker list it opens. */
export interface TargetPick {
  readonly label: TargetLabel;
  readonly list: BranchTargetList;
  readonly value: BranchTargetValue | null;
  readonly select: (target: BranchTarget) => void;
  /** Present only where a pick creates a new worktree from a branch. */
  readonly origin?: OriginSwitch;
  /** Present only while a pull request is picked. */
  readonly pullRequest?: PickedPullRequest;
}

/** State and actions that drive a Composer execution target picker. */
export interface ComposerTargetSelectionState {
  /** Undefined until a project is chosen; nothing is listed without one. */
  readonly workspaceId: string | undefined;
  /** The persisted thread whose checkout decides the current branch; absent for a new thread. */
  readonly contextThreadId: string | undefined;
  readonly target: TargetPick;
  /** The branch a detached worktree starts from; null unless a detached worktree is attached. */
  readonly baseBranch: TargetPick | null;
}

type BranchPickMode = "direct" | "worktree";

function unknownBranchLabel(branch: TargetBranch): TargetLabel {
  return placeholderTargetLabel(branch.unknown === "loading" ? "Loading branches" : "Choose branch");
}

type SelectBranch = (name: string, remote: string | null) => void;

function branchPick(mode: BranchPickMode, branch: TargetBranch, select: SelectBranch): TargetPick {
  return {
    label: newThreadTargetLabel({ mode, branch: branch.name }) ?? unknownBranchLabel(branch),
    list: "branches",
    value: branch.name ? { kind: "branch", name: branch.name } : null,
    select: (target) => {
      if (target.kind === "branch") select(target.name, target.remote);
    },
  };
}

function worktreePick(worktree: AttachedWorktree | null, path: string, select: (worktree: AttachedWorktree) => void): TargetPick {
  return {
    label: newThreadTargetLabel({ mode: "existing-worktree", worktree }) ?? placeholderTargetLabel("Choose worktree"),
    list: "worktrees",
    value: path ? { kind: "worktree", path } : null,
    select: (target) => {
      if (target.kind !== "pull-request") select(attachedWorktreeFromTarget(target));
    },
  };
}

interface PullRequestSource {
  readonly pick: PickedPullRequest | undefined;
  readonly select: (headRefName: string, pullRequest: { number: number; repository?: string }) => void;
}

/** New worktree also offers pull requests; a picked one names the trigger and the selected row by number. */
function newWorktreePick(
  branch: TargetBranch,
  pullRequest: PullRequestSource,
  selectBranch: SelectBranch,
  origin: OriginSwitch,
): TargetPick {
  const branchTarget = branchPick("worktree", branch, selectBranch);
  const number = pullRequest.pick?.number;
  const fromOrigin = number === undefined && origin.checked;
  return {
    origin,
    pullRequest: pullRequest.pick,
    label: newThreadTargetLabel({
      mode: "worktree",
      branch: branch.name,
      remote: branch.remote,
      pullRequestNumber: number,
      fromOrigin,
    })
      ?? unknownBranchLabel(branch),
    list: "branches-and-pull-requests",
    value: number === undefined ? branchTarget.value : { kind: "pull-request", number },
    select: (target) => {
      if (target.kind === "pull-request") {
        pullRequest.select(target.headRefName, { number: target.number, repository: target.repository ?? undefined });
      } else {
        branchTarget.select(target);
      }
    },
  };
}

/** Owns a new thread's target trigger: copy, picker list, selected row, and how a pick lands in the store. */
export function useNewThreadTargetSelection(workspaceId: string | undefined, mode: ComposerMode): ComposerTargetSelectionState {
  const branch = useNewThreadTargetBranch(workspaceId);
  const branchSource = useWorkspaceStore((state) => state.newThreadBranchSource);
  const pullRequestNumber = useWorkspaceStore((state) => state.newThreadPullRequestNumber);
  const pullRequestRepository = useWorkspaceStore((state) => state.newThreadPullRequestRepository);
  const pullRequestRejected = useWorkspaceStore((state) => state.newThreadPullRequestRejected);
  const clearNewThreadPullRequest = useWorkspaceStore((state) => state.clearNewThreadPullRequest);
  const pickedNumber = branchSource === "pr" ? pullRequestNumber : undefined;
  const workspaceRepository = useWorkspaceRepository(workspaceId, pickedNumber !== undefined);
  const selectedWorktree = useWorkspaceStore((state) => state.selectedWorktree);
  const startFromOrigin = useWorkspaceStore((state) => state.newThreadStartFromOrigin);
  const setNewThreadStartFromOrigin = useWorkspaceStore((state) => state.setNewThreadStartFromOrigin);
  const setNewThreadBranch = useWorkspaceStore((state) => state.setNewThreadBranch);
  const setNewThreadBranchFromPr = useWorkspaceStore((state) => state.setNewThreadBranchFromPr);
  const setSelectedWorktree = useWorkspaceStore((state) => state.setSelectedWorktree);
  const base = { workspaceId, contextThreadId: undefined };

  if (mode === "existing-worktree") {
    return {
      ...base,
      target: worktreePick(selectedWorktree, selectedWorktree?.path ?? "", setSelectedWorktree),
      baseBranch: isDetachedWorktree(selectedWorktree) ? branchPick("worktree", branch, setNewThreadBranch) : null,
    };
  }
  if (mode === "worktree") {
    const pullRequest: PullRequestSource = {
      pick: pickedNumber === undefined ? undefined : {
        number: pickedNumber,
        problem: pullRequestPickProblem(
          { number: pickedNumber, repository: pullRequestRepository, rejected: pullRequestRejected },
          workspaceRepository,
        ),
        clear: clearNewThreadPullRequest,
      },
      select: setNewThreadBranchFromPr,
    };
    const forced = branchSource === "branch" && branch.remote === "origin";
    const origin = { checked: forced || startFromOrigin, forced, set: setNewThreadStartFromOrigin };
    return { ...base, target: newWorktreePick(branch, pullRequest, setNewThreadBranch, origin), baseBranch: null };
  }
  return { ...base, target: branchPick("direct", branch, setNewThreadBranch), baseBranch: null };
}

/** Owns a fork's target trigger, listing from the checkout the parent thread runs in. */
export function useForkTargetSelection(sourceThread: ForkSourceThread | undefined, mode: ComposerMode): ComposerTargetSelectionState {
  const branch = useForkTargetBranch(sourceThread);
  const branchWorktreePath = useWorkspaceStore((state) => state.branchWorktreePath);
  const worktrees = useWorkspaceStore((state) => state.worktreeListing.worktrees);
  const setBranchTargetBranch = useWorkspaceStore((state) => state.setBranchTargetBranch);
  const setBranchWorktreePath = useWorkspaceStore((state) => state.setBranchWorktreePath);
  const worktree = useMemo(() => {
    const normalizedPath = normalizeWorktreePath(branchWorktreePath);
    return worktrees.find((candidate) => normalizeWorktreePath(candidate.path) === normalizedPath) ?? null;
  }, [branchWorktreePath, worktrees]);
  const base = { workspaceId: sourceThread?.workspace_id, contextThreadId: sourceThread?.id };

  if (mode === "existing-worktree") {
    return {
      ...base,
      target: worktreePick(worktree, branchWorktreePath, (picked) => setBranchWorktreePath(picked.path)),
      baseBranch: isDetachedWorktree(worktree) ? branchPick("worktree", branch, setBranchTargetBranch) : null,
    };
  }
  return { ...base, target: branchPick(mode, branch, setBranchTargetBranch), baseBranch: null };
}
