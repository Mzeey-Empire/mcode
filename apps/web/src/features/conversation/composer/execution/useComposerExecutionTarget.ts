import { useCallback, useEffect, useMemo } from "react";
import type { Thread } from "@/transport";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { worktreePresence } from "@/features/projects/state/worktree-listing";
import { isDetachedWorktree, normalizeWorktreePath } from "@/lib/worktree";
import type { ComposerMode } from "./composer-mode";
import { newThreadComposerMode, selectNewThreadMode } from "./new-thread-mode";
import { pullRequestPickProblem, type NewThreadPullRequestPick, type PullRequestPickProblem } from "./pull-request-pick";
import { useForkTargetBranch, useNewThreadTargetBranch, type TargetBranch } from "./useTargetBranch";
import { useWorkspaceRepository } from "./useWorkspaceRepository";

/** The selected execution target for the current Composer session. */
export type ComposerExecutionTarget =
  | {
    kind: "new-thread";
    mode: ComposerMode;
    branch: string;
    branchSource: "branch" | "pr";
    /** Remote of a remote-only branch pick, such as `origin`; null for a local branch. */
    branchRemote: string | null;
    /** The picked pull request, present only while the branch source is a pull request. */
    pullRequest?: NewThreadPullRequestPick;
    hasWorktree: boolean;
  }
  | {
    kind: "branch";
    mode: ComposerMode;
    branch: string;
    worktreePath: string | null;
    worktreeIsDetached: boolean;
  }
  | {
    kind: "existing-thread";
    mode: ComposerMode;
  };

/** Inputs that identify the Composer execution flow. */
export interface UseComposerExecutionTargetOptions {
  activeThread?: Thread;
  branchFromMessageId?: string;
  isNewThread: boolean;
  workspaceId?: string;
  /** Allows a new No project thread to proceed with workspaceId unset. */
  noProject?: boolean;
}

/** Execution target state and operations for new-thread, branch, and existing-thread Composer flows. */
export interface ComposerExecutionTargetController {
  target: ComposerExecutionTarget;
  mode: ComposerMode;
  isGitRepo: boolean;
  needsWorkspace: boolean;
  isStaleWorktree: boolean;
  workspacePath?: string;
  selectedWorktree: ReturnType<typeof useWorkspaceStore.getState>["selectedWorktree"];
  newThreadBranch: string;
  newThreadBranchSource: "branch" | "pr";
  branchExecMode: ComposerMode;
  branchTargetBranch: string;
  branchWorktreePath: string | null;
  branchWorktreeIsDetached: boolean;
  /**
   * True while a new thread or fork in a git project has nothing to send to: Existing worktree has no worktree
   * chosen, or nothing is picked and the default branch is still loading or could not be read. Send waits
   * instead of guessing.
   */
  targetPending: boolean;
  /** Why the picked pull request cannot start a thread; Send waits until it is picked again. */
  pullRequestProblem: PullRequestPickProblem | null;
  setMode(mode: ComposerMode): void;
  setBranchMode(mode: ComposerMode): void;
  setNewThreadMode(mode: ComposerMode): void;
  setNewThreadBranch(branch: string, remote: string | null): void;
  setNewThreadBranchFromPullRequest(branch: string, pullRequest: { number: number; repository?: string }): void;
}

/** A new thread needs a workspace picked first, unless it goes to No project, which makes its own. */
function needsWorkspaceFor(isNewThread: boolean, workspaceId: string | undefined, noProject: boolean): boolean {
  return isNewThread && !workspaceId && !noProject;
}

/** Owns the Composer execution target selection and its workspace data lifecycle. */
export function useComposerExecutionTarget({
  activeThread,
  branchFromMessageId,
  isNewThread,
  workspaceId,
  noProject = false,
}: UseComposerExecutionTargetOptions): ComposerExecutionTargetController {
  const activeWorkspace = useWorkspaceStore((state) =>
    state.workspaces.find((workspace) => workspace.id === state.activeWorkspaceId),
  );
  const newThreadMode = useWorkspaceStore((state) => state.newThreadMode);
  const newThreadBranchSource = useWorkspaceStore((state) => state.newThreadBranchSource);
  const selectedWorktree = useWorkspaceStore((state) => state.selectedWorktree);
  const branchExecMode = useWorkspaceStore((state) => state.branchExecMode);
  const branchWorktreePath = useWorkspaceStore((state) => state.branchWorktreePath);
  const worktreeListing = useWorkspaceStore((state) => state.worktreeListing);
  const worktrees = worktreeListing.worktrees;
  const loadWorktrees = useWorkspaceStore((state) => state.loadWorktrees);
  const initBranchMode = useWorkspaceStore((state) => state.initBranchMode);
  const setBranchExecMode = useWorkspaceStore((state) => state.setBranchExecMode);
  const setNewThreadMode = useWorkspaceStore((state) => state.setNewThreadMode);
  const setNewThreadBranch = useWorkspaceStore((state) => state.setNewThreadBranch);
  const setNewThreadBranchFromPr = useWorkspaceStore((state) => state.setNewThreadBranchFromPr);
  const isGitRepo = activeWorkspace?.is_git_repo ?? false;
  const needsWorkspace = needsWorkspaceFor(isNewThread, workspaceId, noProject);
  const composerMode = isNewThread
    ? newThreadComposerMode(isGitRepo, newThreadMode)
    : (activeThread?.mode === "worktree" ? "worktree" : "direct");
  const branchSelectedWorktree = useMemo(() => {
    const normalizedPath = normalizeWorktreePath(branchWorktreePath);
    return worktrees.find((worktree) => normalizeWorktreePath(worktree.path) === normalizedPath) ?? null;
  }, [branchWorktreePath, worktrees]);
  const branchWorktreeIsDetached = isDetachedWorktree(branchSelectedWorktree);
  const { newThreadBranch, forkBranch } = useFlowBranches({ activeThread, branchFromMessageId, isNewThread, workspaceId });
  const isStaleWorktree = activeThread ? worktreePresence(worktreeListing, activeThread) === "missing" : false;

  const setMode = useCallback((mode: ComposerMode) => selectNewThreadMode(workspaceId, mode), [workspaceId]);

  useEffect(() => {
    if (!branchFromMessageId || !workspaceId) return;
    initBranchMode(activeThread);
    loadWorktrees(workspaceId);
  }, [activeThread, branchFromMessageId, initBranchMode, loadWorktrees, workspaceId]);

  const { pullRequest, pullRequestProblem } = useNewThreadPullRequest(isNewThread, workspaceId);

  const target = useMemo<ComposerExecutionTarget>(() => {
    if (isNewThread) {
      return {
        kind: "new-thread",
        mode: composerMode,
        branch: newThreadBranch.name,
        branchSource: newThreadBranchSource,
        branchRemote: newThreadBranch.remote,
        pullRequest,
        hasWorktree: selectedWorktree !== null,
      };
    }
    if (branchFromMessageId) {
      return {
        kind: "branch",
        mode: branchExecMode,
        branch: forkBranch.name,
        worktreePath: branchWorktreePath,
        worktreeIsDetached: branchWorktreeIsDetached,
      };
    }
    return { kind: "existing-thread", mode: composerMode };
  }, [branchExecMode, branchFromMessageId, forkBranch.name, branchWorktreeIsDetached, branchWorktreePath, composerMode, isNewThread, newThreadBranch.name, newThreadBranch.remote, newThreadBranchSource, pullRequest, selectedWorktree]);
  const targetPending = pullRequestProblem !== null || isTargetBranchPending({
    isGitRepo,
    target,
    newThreadWorktreeIsDetached: isDetachedWorktree(selectedWorktree),
    forkWorktreeIsDetached: branchWorktreeIsDetached,
  });

  return {
    target,
    mode: composerMode,
    isGitRepo,
    needsWorkspace,
    isStaleWorktree,
    workspacePath: activeWorkspace?.path,
    selectedWorktree,
    newThreadBranch: newThreadBranch.name,
    newThreadBranchSource,
    branchExecMode,
    branchTargetBranch: forkBranch.name,
    branchWorktreePath,
    branchWorktreeIsDetached,
    targetPending,
    pullRequestProblem,
    setMode,
    setBranchMode: setBranchExecMode,
    setNewThreadMode,
    setNewThreadBranch,
    setNewThreadBranchFromPullRequest: setNewThreadBranchFromPr,
  };
}

/** The pull request a new thread is set to start from, and why it cannot start one if it cannot. */
function useNewThreadPullRequest(isNewThread: boolean, workspaceId: string | undefined): {
  pullRequest: NewThreadPullRequestPick | undefined;
  pullRequestProblem: PullRequestPickProblem | null;
} {
  const branchSource = useWorkspaceStore((state) => state.newThreadBranchSource);
  const number = useWorkspaceStore((state) => state.newThreadPullRequestNumber);
  const repository = useWorkspaceStore((state) => state.newThreadPullRequestRepository);
  const rejected = useWorkspaceStore((state) => state.newThreadPullRequestRejected);
  const pullRequest = useMemo<NewThreadPullRequestPick | undefined>(() => (
    isNewThread && branchSource === "pr" && number !== undefined ? { number, repository, rejected } : undefined
  ), [isNewThread, branchSource, number, repository, rejected]);
  const workspaceRepository = useWorkspaceRepository(workspaceId, pullRequest !== undefined);
  return {
    pullRequest,
    pullRequestProblem: pullRequest ? pullRequestPickProblem(pullRequest, workspaceRepository) : null,
  };
}

/** Reads the branch of the flow on screen only, so the other flow fetches no default. */
function useFlowBranches(options: UseComposerExecutionTargetOptions): { newThreadBranch: TargetBranch; forkBranch: TargetBranch } {
  const newThreadBranch = useNewThreadTargetBranch(options.isNewThread ? options.workspaceId : undefined);
  const forkBranch = useForkTargetBranch(options.branchFromMessageId ? options.activeThread : undefined);
  return { newThreadBranch, forkBranch };
}

interface TargetBranchPendingInput {
  readonly isGitRepo: boolean;
  readonly target: ComposerExecutionTarget;
  readonly newThreadWorktreeIsDetached: boolean;
  readonly forkWorktreeIsDetached: boolean;
}

/**
 * A new thread or fork in a git project needs a branch unless it attaches to a worktree that has one checked out.
 * Existing worktree also needs the worktree itself, since the workspace menu only switches the mode.
 */
function isTargetBranchPending(input: TargetBranchPendingInput): boolean {
  const { isGitRepo, target } = input;
  if (!isGitRepo || target.kind === "existing-thread") return false;
  if (target.mode === "existing-worktree" && !hasChosenWorktree(target)) return true;
  if (target.branch !== "") return false;
  if (target.mode !== "existing-worktree") return true;
  return target.kind === "new-thread" ? input.newThreadWorktreeIsDetached : input.forkWorktreeIsDetached;
}

function hasChosenWorktree(target: Exclude<ComposerExecutionTarget, { kind: "existing-thread" }>): boolean {
  return target.kind === "new-thread" ? target.hasWorktree : Boolean(target.worktreePath);
}
