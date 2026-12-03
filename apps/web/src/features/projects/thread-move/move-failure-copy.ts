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
 * What the dialog says when a move did not finish, in the one pattern every outcome shares: a lead that says what
 * happened, a muted line for where things are now and what to do, and the server's own words behind Details. `info`
 * is for an outcome the user chose, such as a cancelled copy, and is not drawn as an error.
 */
export interface FailureCopy {
  readonly tone: "error" | "info";
  readonly lead: FailureText;
  readonly sub: FailureText | null;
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
  /** The failed request asked for a new worktree, so another base branch is a way past a failure the server did not explain. */
  readonly pickBranch: boolean;
}

function plain(lead: string, sub: string | null, raw: string | null = null): FailureCopy {
  return { tone: "error", lead: { lead }, sub: sub === null ? null : { lead: sub }, raw };
}

function retryable(copy: FailureCopy, pickBranch = false): ExistingMoveFailure {
  return { copy, retryable: true, closeOnly: false, pickBranch };
}

function settled(copy: FailureCopy): ExistingMoveFailure {
  return { copy, retryable: false, closeOnly: false, pickBranch: false };
}

const NOT_MOVED = "The thread hasn't moved.";

function describeBusy(reason: Extract<ThreadMoveResult, { status: "busy" }>["reason"]): ExistingMoveFailure {
  switch (reason) {
    case "running":
      return retryable(plain("This thread is running.", "You can move it once it stops."));
    case "needs-approval":
      return retryable(plain("This thread needs approval.", "You can move it once you answer it."));
    case "background":
      return retryable(plain("This thread has work running in the background.", "You can move it once that work stops."));
    default:
      throw new Error(`Unhandled move block reason: ${reason satisfies never}`);
  }
}

/** The one place a lost connection is described, for a move into an existing project and into a new one. */
function lostContactCopy(where: string): FailureCopy {
  return { tone: "error", lead: { lead: "Lost contact during the move." }, sub: { lead: `If it finished, the thread is in ${where}. If not, it's still in No project. Check the sidebar once Mcode reconnects.` }, raw: null };
}

/**
 * The words for a request the server answered without moving the thread. `worktree` says the request asked for a
 * new worktree, which a failure the server did not explain may have come from. `destination` names the project the
 * thread may already be in when the server could not confirm the move.
 */
export function describeRefusal(result: Exclude<ThreadMoveResult, { status: "moved" }>, worktree: boolean, destination: string | null): ExistingMoveFailure {
  switch (result.status) {
    case "busy":
      return describeBusy(result.reason);
    case "destination-missing":
      return settled(plain("That project is no longer in Mcode.", "Choose another project."));
    case "not-no-project":
      return settled(plain("This thread is no longer in No project.", "There is nothing to move."));
    case "unconfirmed":
      return { copy: lostContactCopy(destination ?? "that project"), retryable: false, closeOnly: true, pickBranch: false };
    case "failed":
      if (result.cause === "database-busy") return retryable(plain("Mcode's database was busy.", `${NOT_MOVED} Try again in a moment.`, result.error));
      return retryable(plain("Couldn't move the thread.", `${NOT_MOVED} ${worktree ? "Check Details, then try again or pick another branch." : "Check Details, then try again."}`, result.error), worktree);
  }
}

/** A request that never answered may still have committed, so this cannot promise that nothing changed. */
export function describeException(error: unknown): ExistingMoveFailure {
  return retryable(plain("Mcode could not confirm the move.", "The thread stays in No project here until Mcode hears that it moved.", rpcFailureMessage(error)));
}

type FailedRun = Extract<NewProjectRun, { kind: "failed" | "rollback-pending" | "result-unknown" }>;
type RolledBackRun = Extract<NewProjectRun, { kind: "failed" }>;

const STILL_IN_OLD_FOLDER = "Your files are still in the old folder.";

/** What a cross-drive copy left behind, as the ending of the muted line. */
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

function cancelledCopy({ copy }: RolledBackRun): FailureCopy {
  // Only the server says whether a partial copy was written and then removed.
  const removed = copy?.kind === "removed" ? "The partial copy was removed. " : "";
  return { tone: "info", lead: { lead: "Copy cancelled." }, sub: leftoverText(`${removed}${STILL_IN_OLD_FOLDER}`, copy), raw: null };
}

function locationCopy({ cause, copy, error }: RolledBackRun): FailureCopy {
  switch (cause.kind) {
    case "no-space":
      return { tone: "error", lead: { lead: `${cause.drive} is full.` }, sub: leftoverText(`${STILL_IN_OLD_FOLDER} Free up space, or choose another location.`, copy), raw: error };
    case "permission":
      return { tone: "error", lead: { lead: "Permission denied." }, sub: leftoverText(`${STILL_IN_OLD_FOLDER} Choose a location you can write to.`, copy), raw: error };
    default:
      return { tone: "error", lead: { lead: "Couldn't copy the folder there." }, sub: leftoverText(`${STILL_IN_OLD_FOLDER} Try again, or choose another location.`, copy), raw: error };
  }
}

function folderCopy({ cause, copy, error }: RolledBackRun): FailureCopy {
  if (cause.kind === "in-use") {
    return { tone: "error", lead: { lead: "A file in the old folder is in use." }, sub: leftoverText(`${STILL_IN_OLD_FOLDER} Close any app using it, then try again.`, copy), raw: error };
  }
  return { tone: "error", lead: { lead: "The move failed." }, sub: leftoverText(`${STILL_IN_OLD_FOLDER} Check Details, then try again.`, copy), raw: error };
}

const ROLLBACK_RESTART = "The threads in this folder can't run until Mcode finishes. It tries again when it restarts.";

function rollbackPendingCopy({ folder, copyPath, error }: Extract<FailedRun, { kind: "rollback-pending" }>): FailureCopy {
  if (copyPath !== null) {
    return { tone: "error", lead: { lead: "Mcode couldn't remove the copy at", path: copyPath, tail: "." }, sub: { lead: `${STILL_IN_OLD_FOLDER} ${ROLLBACK_RESTART}` }, raw: error };
  }
  const sub: FailureText = folder === null
    ? { lead: ROLLBACK_RESTART }
    : { lead: "Your files are in", path: folder, tail: `. ${ROLLBACK_RESTART}` };
  return { tone: "error", lead: { lead: "Mcode couldn't put the folder back." }, sub, raw: error };
}

/**
 * The words for a new-project move that did not finish. A failure about the destination names the destination; any
 * other says the files are still where they were.
 */
export function describeRunFailure(run: FailedRun): FailureCopy {
  if (run.kind === "result-unknown") {
    return lostContactCopy(run.destination ?? "the new project");
  }
  if (run.kind === "rollback-pending") return rollbackPendingCopy(run);
  if (run.cause.kind === "cancelled") return cancelledCopy(run);
  return failureIsAboutLocation(run) ? locationCopy(run) : folderCopy(run);
}

/** Copy for a check of the thread's folder that failed, which keeps Create away until it succeeds. */
export const FOLDER_CHECK_FAILED = "Couldn't check this thread's folder.";

/** Copy for the check while it runs, which holds every row that moves. */
export const FOLDER_CHECKING = "Checking folder";
