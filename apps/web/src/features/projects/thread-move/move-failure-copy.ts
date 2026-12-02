import type { ThreadMoveResult } from "@mcode/contracts/ws/methods";
import type { WorkspaceMoveCopyLeftover } from "@mcode/contracts/ws/workspace-move";
import { rpcFailureMessage } from "@/transport/rpc-failure-message";
import type { MoveBlock } from "./move-thread-store";
import { failureIsAboutLocation, type NewProjectRun } from "./new-project-run";

/** A sentence that may name a path in the code font between its two halves. */
export interface FailureText {
  readonly lead: string;
  readonly path?: string;
  readonly tail?: string;
}

/**
 * What the dialog says when a move did not finish: one line, and the server's own words behind Details. `body` is
 * for a state the dialog can only be closed from, where the line alone leaves the user without a next step.
 */
export interface FailureCopy {
  readonly line: FailureText;
  readonly body?: FailureText;
  readonly raw: string | null;
}

/** A thread in the folder that cannot move yet, and why. */
export interface BusyThread {
  readonly title: string;
  readonly reason: MoveBlock;
  readonly isOpenThread: boolean;
}

/** Says why Create is not offered while a thread in the folder is busy, and what ends the wait. */
export function busyLine({ title, reason }: BusyThread): string {
  switch (reason) {
    case "running":
      return `“${title}” is running. Create the project once it stops.`;
    case "needs-approval":
      return `“${title}” needs approval. Create the project once you answer it.`;
    case "background":
      return `“${title}” has work running in the background. Create the project once that work stops.`;
    default:
      throw new Error(`Unhandled move block reason: ${reason satisfies never}`);
  }
}

/** A failed move into an existing project. `retryable` is false when trying the same project again cannot work. */
export interface ExistingMoveFailure {
  readonly copy: FailureCopy;
  readonly retryable: boolean;
  /** Nothing is left to try: the dialog can only be closed. */
  readonly closeOnly: boolean;
}

function plain(line: string, raw: string | null = null): FailureCopy {
  return { line: { lead: line }, raw };
}

function retryable(copy: FailureCopy): ExistingMoveFailure {
  return { copy, retryable: true, closeOnly: false };
}

/** The words for a request the server answered without moving the thread. */
export function describeRefusal(result: Exclude<ThreadMoveResult, { status: "moved" }>): ExistingMoveFailure {
  switch (result.status) {
    case "busy":
      switch (result.reason) {
        case "running":
          return retryable(plain("This thread is running. You can move it once it stops."));
        case "needs-approval":
          return retryable(plain("This thread needs approval. You can move it once you answer it."));
        case "background":
          return retryable(plain("This thread has work running in the background. You can move it once that work stops."));
        default:
          throw new Error(`Unhandled move block reason: ${result.reason satisfies never}`);
      }
    case "destination-missing":
      return { copy: plain("That project is no longer in Mcode. Choose another project."), retryable: false, closeOnly: false };
    case "not-no-project":
      return { copy: plain("This thread is no longer in No project, so there is nothing to move."), retryable: false, closeOnly: false };
    case "unconfirmed":
      return {
        copy: { line: { lead: "Mcode could not confirm the move." }, body: { lead: "Check the sidebar to see where the thread is." }, raw: result.error },
        retryable: false,
        closeOnly: true,
      };
    case "failed":
      return retryable(plain(result.cause === "database-busy" ? "Mcode's database was busy. Try again in a moment." : "Try again in a moment.", result.error));
  }
}

/** A request that never answered may still have committed, so this cannot promise that nothing changed. */
export function describeException(error: unknown): ExistingMoveFailure {
  return retryable(plain("Mcode could not confirm the move. The thread stays in No project here until Mcode hears that it moved.", rpcFailureMessage(error)));
}

type FailedRun = Extract<NewProjectRun, { kind: "failed" | "rollback-pending" | "result-unknown" }>;
type RolledBackRun = Extract<NewProjectRun, { kind: "failed" }>;

/** What a cross-drive copy left behind, as the ending of the failure's line. */
function leftoverText(lead: string, copy: WorkspaceMoveCopyLeftover | null): FailureText {
  if (copy === null || copy.kind === "removed") return { lead };
  switch (copy.kind) {
    case "kept":
      return { lead: `${lead} A partial copy is at`, path: copy.path, tail: ". Delete it to free up space." };
    case "foreign-staging":
      return { lead: `${lead} A folder Mcode didn't create is at`, path: copy.path, tail: ". Delete it if you don't need it." };
    default:
      throw new Error(`Unhandled copy cleanup outcome: ${copy satisfies never}`);
  }
}

function locationLine({ cause, copy }: RolledBackRun): FailureText {
  switch (cause.kind) {
    case "cancelled":
      return leftoverText("Copy cancelled. Your files are still in the old folder.", copy);
    case "no-space":
      return leftoverText(`${cause.drive} is full. Free up space on ${cause.drive}, or choose another location.`, copy);
    case "permission":
      return leftoverText("Permission denied. Choose a location you can write to.", copy);
    case "other":
    case "in-use":
      return leftoverText("Couldn't copy the folder there. Try again, or choose another location.", copy);
    default:
      throw new Error(`Unhandled move failure cause: ${cause satisfies never}`);
  }
}

function folderLine(run: RolledBackRun): FailureText {
  if (run.cause.kind === "cancelled") return leftoverText("Copy cancelled. Your files are still in the old folder.", run.copy);
  if (run.cause.kind === "in-use") return leftoverText("A file in the old folder is in use. Close any app using it, then try again.", run.copy);
  return { lead: "Your files are still in the old folder. Try again in a moment." };
}

const ROLLBACK_RESTART = "The threads in this folder can't run until Mcode finishes. It tries again when it restarts.";

function rollbackPendingCopy({ folder, copyPath, error }: Extract<FailedRun, { kind: "rollback-pending" }>): FailureCopy {
  if (copyPath !== null) {
    return { line: { lead: "Mcode couldn't remove the copy at", path: copyPath, tail: ". Your files are still in the old folder." }, body: { lead: ROLLBACK_RESTART }, raw: error };
  }
  const body: FailureText = folder === null
    ? { lead: ROLLBACK_RESTART }
    : { lead: "Your files are in", path: folder, tail: `. ${ROLLBACK_RESTART}` };
  return { line: { lead: "Mcode couldn't put the folder back." }, body, raw: error };
}

/**
 * The words for a new-project move that did not finish. A failure about the destination names the destination; any
 * other says the files are still where they were.
 */
export function describeRunFailure(run: FailedRun): FailureCopy {
  if (run.kind === "result-unknown") return { line: { lead: "Couldn't get the result of the move" }, body: { lead: "Check the sidebar to see where the thread is." }, raw: null };
  if (run.kind === "rollback-pending") return rollbackPendingCopy(run);
  return { line: failureIsAboutLocation(run) ? locationLine(run) : folderLine(run), raw: run.error };
}

/** Copy for a check of the thread's folder that failed, which keeps Create away until it succeeds. */
export const FOLDER_CHECK_FAILED = "Couldn't check this thread's folder.";

/** Copy for the check while it runs, which holds every row that moves. */
export const FOLDER_CHECKING = "Checking folder";
