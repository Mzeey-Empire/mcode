import { windowsDriveOf } from "./new-project-fields";
import { describeRunFailure, type ExistingMoveFailure, type FailureCopy } from "./move-failure-copy";
import { followsMove, type CopyProgress, type NewProjectRun } from "./new-project-run";

/**
 * Whether a move is running and how it ended, whichever way it started. It locks the dialog: while it runs nothing
 * responds, and after a move that cannot be retried only closing is left.
 */
export type MoveRun =
  | { readonly kind: "idle" }
  | { readonly kind: "moving" }
  | { readonly kind: "copying"; readonly percent: number; readonly drive: string | null }
  | { readonly kind: "failed"; readonly copy: FailureCopy; readonly closeOnly: boolean };

export const IDLE_RUN: MoveRun = { kind: "idle" };

/** Whole percent copied. It rounds down, so 100 means every byte is across and not only nearly all of them. */
export function copiedPercent({ copiedBytes, totalBytes }: CopyProgress): number {
  if (totalBytes === 0 || copiedBytes >= totalBytes) return 100;
  return Math.floor((copiedBytes / totalBytes) * 100);
}

interface ExistingMoveRun {
  readonly moving: boolean;
  readonly failure: ExistingMoveFailure | null;
}

interface NewProjectMoveRun {
  readonly run: NewProjectRun;
  /** Whether the dialog is on the new project's steps, where its failure is shown. */
  readonly onItsSteps: boolean;
  readonly location: string;
  readonly threadCount: number;
}

function runOfNewProject({ run, location, threadCount }: NewProjectMoveRun): MoveRun {
  switch (run.kind) {
    case "form":
    case "created":
      return IDLE_RUN;
    case "moving": {
      if (run.copy === null) return { kind: "moving" };
      const percent = copiedPercent(run.copy);
      // At 100% every byte is across and only the thread is left to move, as for any move.
      return percent === 100 ? { kind: "moving" } : { kind: "copying", percent, drive: windowsDriveOf(location) };
    }
    case "failed":
      return { kind: "failed", copy: describeRunFailure(run, threadCount), closeOnly: false };
    case "rollback-pending":
    case "result-unknown":
      return { kind: "failed", copy: describeRunFailure(run, threadCount), closeOnly: true };
  }
}

/**
 * The run of whichever move the dialog started: a new project, or the thread into an existing one. The new project's
 * run counts while a move is being followed, which can begin before the user reaches its steps, and while the dialog
 * is on its steps, so a failure left there cannot hide a later move into an existing project.
 */
export function moveRunOf(existing: ExistingMoveRun, newProject: NewProjectMoveRun): MoveRun {
  const fromNewProject = runOfNewProject(newProject);
  if (fromNewProject.kind !== "idle" && (newProject.onItsSteps || followsMove(newProject.run))) return fromNewProject;
  if (existing.moving) return { kind: "moving" };
  return existing.failure ? { kind: "failed", copy: existing.failure.copy, closeOnly: existing.failure.closeOnly } : IDLE_RUN;
}

/** Whether the dialog ignores the user: a move is running, or it ended where only closing is left. */
export function isLocked(run: MoveRun): boolean {
  return run.kind === "moving" || run.kind === "copying" || (run.kind === "failed" && run.closeOnly);
}
