import type {
  WorkspaceMoveCopyLeftover,
  WorkspaceMoveFailureCause,
  WorkspaceMoveFrame,
  WorkspaceMovePhase,
} from "@mcode/contracts/ws/workspace-move";
import { dirname } from "@/lib/path";
import type { FieldProblem, NewProjectValues } from "./new-project-fields";
import type { MoveBlock } from "./move-thread-store";

/** A refusal that leaves the form open: one field the user can fix, or a thread that must stop first. */
export type FormRefusal =
  /** Holds only for the values it answered, so editing either field clears it. */
  | { readonly kind: "field"; readonly problem: FieldProblem; readonly values: NewProjectValues }
  | { readonly kind: "busy"; readonly threadId: string; readonly reason: MoveBlock };

export interface CopyProgress {
  readonly copiedBytes: number;
  readonly totalBytes: number;
}

/**
 * Where a new-project move stands. One value rather than flags, so the dialog cannot show a spinner and a failure
 * together. `revision` orders the frames of one operation, so a stale read never replaces a newer one.
 */
export type NewProjectRun =
  | { readonly kind: "form"; readonly refusal: FormRefusal | null }
  | {
    readonly kind: "moving";
    readonly operationId: string | null;
    readonly revision: number;
    /** The server's checkpoint, which the steps follow. Null until the first frame arrives. */
    readonly phase: WorkspaceMovePhase | null;
    readonly copy: CopyProgress | null;
    readonly destination: string | null;
  }
  /** The folder and the threads are back where they were. `copy` describes what a cross-drive move left behind. */
  | {
    readonly kind: "failed";
    readonly error: string;
    readonly cause: WorkspaceMoveFailureCause;
    readonly copy: WorkspaceMoveCopyLeftover | null;
  }
  /**
   * The rollback itself failed. `folder` holds the files, or is null when the server could not say where.
   */
  | {
    readonly kind: "rollback-pending";
    readonly operationId: string;
    readonly revision: number;
    readonly error: string;
    readonly folder: string | null;
    readonly copyPath: string | null;
    readonly destination: string | null;
  }
  /**
   * The status of a move that was started could not be read, and no frame arrived to say how it ended. Nothing is
   * known about where the thread is, so the user is sent to the sidebar rather than offered a retry that could
   * start a second move. The operation is unknown when the request's own reply was lost.
   */
  | { readonly kind: "result-unknown"; readonly operationId: string | null; readonly revision: number; readonly destination: string | null }
  | { readonly kind: "created"; readonly workspaceId: string };

export const FORM_RUN: NewProjectRun = { kind: "form", refusal: null };

export type NewProjectRunAction =
  /** `destination` is the name the user asked for, which the running view names. A move found by lookup has none. */
  | { readonly type: "submitted"; readonly destination: string }
  | { readonly type: "reset" }
  | { readonly type: "refused"; readonly refusal: FormRefusal }
  | { readonly type: "failed"; readonly error: string; readonly cause: WorkspaceMoveFailureCause }
  | { readonly type: "started"; readonly operationId: string }
  | { readonly type: "result-unreadable"; readonly operationId: string | null }
  | { readonly type: "frame"; readonly frame: WorkspaceMoveFrame }
  | { readonly type: "adopted"; readonly frame: WorkspaceMoveFrame };

function copyOfFrame({ copiedBytes, totalBytes }: WorkspaceMoveFrame): CopyProgress | null {
  return copiedBytes !== null && totalBytes !== null ? { copiedBytes, totalBytes } : null;
}

/**
 * Whether a failed move is about where the user chose to put the project, so the dialog marks Location and puts the
 * notice under it. A full drive and a refused write are about the destination wherever they happen. `other` is about
 * it only for a copy to another drive, where the unknown failure came from writing there; a file in use is about the
 * folder being moved.
 */
export function failureIsAboutLocation(failure: Extract<NewProjectRun, { kind: "failed" }>): boolean {
  switch (failure.cause.kind) {
    case "no-space":
    case "permission":
      return true;
    case "other":
      return failure.copy !== null;
    case "in-use":
    case "cancelled":
      return false;
    default:
      throw new Error(`Unhandled move failure cause: ${failure.cause satisfies never}`);
  }
}

/** The name the user asked for, which only the dialog that started the move knows. */
function destinationOf(run: NewProjectRun): string | null {
  return run.kind === "moving" || run.kind === "rollback-pending" || run.kind === "result-unknown" ? run.destination : null;
}

function runOfFrame(frame: WorkspaceMoveFrame, destination: string | null): NewProjectRun {
  const { result } = frame;
  if (!result) return { kind: "moving", operationId: frame.operationId, revision: frame.revision, phase: frame.phase, copy: copyOfFrame(frame), destination };
  switch (result.status) {
    case "created":
      return { kind: "created", workspaceId: result.workspaceId };
    case "failed":
      return { kind: "failed", error: result.error, cause: result.cause, copy: result.copy };
    case "rollback-pending":
      // The server records where the marker file is; the files are in the folder that holds it.
      return {
        kind: "rollback-pending",
        operationId: frame.operationId,
        revision: frame.revision,
        error: result.error,
        folder: result.markerPath === null ? null : dirname(result.markerPath),
        copyPath: result.copyPath,
        destination,
      };
    default:
      throw new Error(`Unhandled move result: ${result satisfies never}`);
  }
}

function followed(run: NewProjectRun): { readonly operationId: string; readonly revision: number } | null {
  if ((run.kind === "moving" || run.kind === "rollback-pending" || run.kind === "result-unknown") && run.operationId !== null) {
    return { operationId: run.operationId, revision: run.revision };
  }
  return null;
}

/**
 * The operation a copy can still be cancelled on, or null. The server accepts a cancel only until the copy ends, so
 * the checkpoints after `copying` offer none.
 */
export function cancellableOperation(run: NewProjectRun): string | null {
  return run.kind === "moving" && run.phase === "copying" ? run.operationId : null;
}

export function followedOperation(run: NewProjectRun): string | null {
  return followed(run)?.operationId ?? null;
}

/**
 * Whether the thread has left No project, or is about to, while the dialog still has a result to show. The dialog
 * closes on a thread that left No project for any other reason, so these states must say they are the reason.
 */
export function followsMove(run: NewProjectRun): boolean {
  return run.kind === "moving" || run.kind === "rollback-pending" || run.kind === "result-unknown";
}

function applyFrame(run: NewProjectRun, frame: WorkspaceMoveFrame): NewProjectRun {
  const current = followed(run);
  if (!current || current.operationId !== frame.operationId || frame.revision < current.revision) return run;
  if (frame.revision === current.revision && run.kind !== "result-unknown") return run;
  return runOfFrame(frame, destinationOf(run));
}

function runAfterUnreadableStatus(run: NewProjectRun, operationId: string | null): NewProjectRun {
  return run.kind === "moving" && run.operationId === operationId
    ? { kind: "result-unknown", operationId, revision: run.revision, destination: run.destination }
    : run;
}

type FollowUpAction = Extract<NewProjectRunAction, { type: "frame" | "adopted" | "result-unreadable" }>;

function followUp(run: NewProjectRun, action: FollowUpAction): NewProjectRun {
  switch (action.type) {
    case "result-unreadable":
      return runAfterUnreadableStatus(run, action.operationId);
    case "frame":
      return applyFrame(run, action.frame);
    case "adopted":
      // The lookup finds a move that was already running, so it is followed from whatever the run shows by now. A
      // run that already follows that operation keeps whichever frame is newer.
      return followedOperation(run) === action.frame.operationId ? applyFrame(run, action.frame) : runOfFrame(action.frame, run.kind === "moving" && run.operationId === null ? run.destination : null);
  }
}

/**
 * Leaving a step lets go of a failure, but not of a field refusal: that one holds for the name and location it was
 * given and stops applying the moment either changes, so walking to the folder list and back must not offer the same
 * Create the server already refused.
 */
function resetRun(run: NewProjectRun): NewProjectRun {
  if (run.kind === "form" && run.refusal?.kind === "field") return run;
  return run.kind === "failed" || run.kind === "form" ? FORM_RUN : run;
}

function respond(run: NewProjectRun, action: Exclude<NewProjectRunAction, FollowUpAction>): NewProjectRun {
  switch (action.type) {
    case "submitted":
      return { kind: "moving", operationId: null, revision: -1, phase: null, copy: null, destination: action.destination };
    case "reset":
      return resetRun(run);
    case "refused":
      return { kind: "form", refusal: action.refusal };
    case "failed":
      // A request that failed before any frame arrived copied nothing, so `copy` is null.
      return { kind: "failed", error: action.error, cause: action.cause, copy: null };
    case "started":
      return run.kind === "moving" && run.operationId === null ? { ...run, operationId: action.operationId } : run;
  }
}

export function newProjectRunReducer(run: NewProjectRun, action: NewProjectRunAction): NewProjectRun {
  switch (action.type) {
    case "frame":
    case "adopted":
    case "result-unreadable":
      return followUp(run, action);
    default:
      return respond(run, action);
  }
}
