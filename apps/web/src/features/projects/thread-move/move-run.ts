import type { WorkspaceMovePhase } from "@mcode/contracts/ws/workspace-move";
import { windowsDriveOf } from "./new-project-fields";
import { describeRunFailure, type ExistingMoveFailure, type FailureCopy } from "./move-failure-copy";
import { failureIsAboutLocation, followsMove, type CopyProgress, type NewProjectRun } from "./new-project-run";

/** One line of the running view. `thread` is the move itself, which every move ends with. */
export interface RunStep {
  readonly id: "worktree" | "copy" | "thread";
  readonly label: string;
  readonly state: "done" | "running" | "todo";
  /** Whole percent copied, on the copy step only. */
  readonly percent?: number;
}

/**
 * Whether a move is running and how it ended, whichever way it started. It locks the dialog: while it runs nothing
 * responds, and after a move that cannot be retried only closing is left.
 *
 * A step shows as running only when the client can know it: a new project's steps follow the server's checkpoints,
 * and a move into an existing project has none, so its first step runs until the answer arrives.
 */
export type MoveRun =
  | { readonly kind: "idle" }
  | {
    readonly kind: "running";
    /** The name the heading says the thread is moving to. Null for a move this dialog did not start. */
    readonly destination: string | null;
    readonly steps: readonly RunStep[];
    /** Stops the copy. Null while there is none to stop, or once the server can no longer stop it. */
    readonly cancel: (() => void) | null;
  }
  /** The move ended well. Every step shows its check while the dialog says so, then the dialog closes. */
  | { readonly kind: "finished"; readonly destination: string | null; readonly steps: readonly RunStep[] }
  | {
    readonly kind: "failed";
    readonly copy: FailureCopy;
    readonly closeOnly: boolean;
    readonly destination: string | null;
    /** The new project's Location is what failed, so the form marks it. */
    readonly aboutLocation: boolean;
    /** The request that failed made a new worktree, so another base branch is a way past it. */
    readonly pickBranch: boolean;
  };

export const IDLE_RUN: MoveRun = { kind: "idle" };

/** Whole percent copied. It rounds down, so 100 means every byte is across and not only nearly all of them. */
export function copiedPercent({ copiedBytes, totalBytes }: CopyProgress): number {
  if (totalBytes === 0 || copiedBytes >= totalBytes) return 100;
  return Math.floor((copiedBytes / totalBytes) * 100);
}

const MOVE_THREAD = "Move thread";

function running(destination: string | null, steps: readonly RunStep[], cancel: (() => void) | null = null): MoveRun {
  return { kind: "running", destination, steps, cancel };
}

interface ExistingMoveRun {
  readonly moving: boolean;
  readonly failure: ExistingMoveFailure | null;
  /** The move asked for a new worktree, which is made before the thread moves. */
  readonly worktree: boolean;
  /** The project the thread is moving into. */
  readonly destination: string | null;
}

interface NewProjectMoveRun {
  readonly run: NewProjectRun;
  /** Whether the dialog is on the new project's steps, where its failure is shown. */
  readonly onItsSteps: boolean;
  readonly location: string;
  /** Stops the copy while the server still takes it. */
  readonly cancelCopy: (() => void) | null;
}

/** Where a server checkpoint puts the move: before any copy is known, copying, or past the copy. */
const STAGE_OF_PHASE: Record<WorkspaceMovePhase, "before" | "copying" | "after"> = {
  intent: "before",
  renamed: "before",
  copying: "copying",
  copied: "after",
  published: "after",
  converted: "after",
  done: "after",
};

function newProjectSteps(run: Extract<NewProjectRun, { kind: "moving" }>, location: string): readonly RunStep[] {
  const thread = (state: RunStep["state"]): RunStep => ({ id: "thread", label: MOVE_THREAD, state });
  // A move on the same drive has no copy, so until a checkpoint says there is one, the thread is all that moves.
  const stage = run.phase === null ? "before" : STAGE_OF_PHASE[run.phase];
  if (stage === "before") return [thread("running")];
  // A move this dialog did not start does not know the Location, so the drive is not named. The name stays the same
  // when the copy ends, so the line does not change under the user's eyes as it turns done.
  const drive = run.destination === null ? null : windowsDriveOf(location);
  const label = drive === null ? "Copy files" : `Copy files to ${drive}`;
  if (stage === "after") return [{ id: "copy", label, state: "done" }, thread("running")];
  return [{ id: "copy", label, state: "running", percent: run.copy ? copiedPercent(run.copy) : 0 }, thread("todo")];
}

function runOfNewProject({ run, location, cancelCopy }: NewProjectMoveRun): MoveRun {
  switch (run.kind) {
    case "form":
    case "created":
      return IDLE_RUN;
    case "moving":
      return running(run.destination, newProjectSteps(run, location), run.phase === "copying" ? cancelCopy : null);
    case "failed":
      return { kind: "failed", copy: describeRunFailure(run), closeOnly: false, destination: null, aboutLocation: failureIsAboutLocation(run), pickBranch: false };
    case "rollback-pending":
    case "result-unknown":
      return { kind: "failed", copy: describeRunFailure(run), closeOnly: true, destination: run.destination, aboutLocation: false, pickBranch: false };
  }
}

function runOfExisting({ moving, failure, worktree, destination }: ExistingMoveRun): MoveRun {
  if (moving) {
    const steps: RunStep[] = worktree
      ? [{ id: "worktree", label: "Create worktree", state: "running" }, { id: "thread", label: MOVE_THREAD, state: "todo" }]
      : [{ id: "thread", label: MOVE_THREAD, state: "running" }];
    return running(destination, steps);
  }
  if (!failure) return IDLE_RUN;
  return { kind: "failed", copy: failure.copy, closeOnly: failure.closeOnly, destination, aboutLocation: false, pickBranch: failure.pickBranch };
}

/**
 * The run of whichever move the dialog started: a new project, or the thread into an existing one. The new project's
 * run counts while a move is being followed, which can begin before the user reaches its steps, and while the dialog
 * is on its steps, so a failure left there cannot hide a later move into an existing project.
 */
export function moveRunOf(existing: ExistingMoveRun, newProject: NewProjectMoveRun): MoveRun {
  const fromNewProject = runOfNewProject(newProject);
  if (fromNewProject.kind !== "idle" && (newProject.onItsSteps || followsMove(newProject.run))) return fromNewProject;
  return runOfExisting(existing);
}

/**
 * How a move that ended well reads: the steps it had, all done. A move that was never seen running, such as one that
 * finished before the dialog looked, has only the thread to show.
 */
export function finishedRun(lastRunning: Extract<MoveRun, { kind: "running" }> | null): Extract<MoveRun, { kind: "finished" }> {
  const steps: readonly RunStep[] = lastRunning?.steps ?? [{ id: "thread", label: MOVE_THREAD, state: "running" }];
  return { kind: "finished", destination: lastRunning?.destination ?? null, steps: steps.map(({ id, label }) => ({ id, label, state: "done" as const })) };
}

/** Whether the dialog ignores the user: a move is running or just ended, or it ended where only closing is left. */
export function isLocked(run: MoveRun): boolean {
  return run.kind === "running" || run.kind === "finished" || (run.kind === "failed" && run.closeOnly);
}
