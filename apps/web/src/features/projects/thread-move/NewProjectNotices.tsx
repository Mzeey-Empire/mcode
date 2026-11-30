import type { ReactNode } from "react";
import type { WorkspaceMoveCopyLeftover } from "@mcode/contracts/ws/workspace-move";
import { FieldError } from "@/components/ui/field-error";
import { Notice, RawDetails } from "@/components/ui/notice";
import { BreakablePath } from "./BreakablePath";
import type { MoveBlock } from "./move-thread-store";
import { failureIsAboutLocation, type NewProjectRun } from "./new-project-run";

/** A thread in the folder that cannot move yet, and why. */
export interface BusyThread {
  readonly title: string;
  readonly reason: MoveBlock;
  readonly isOpenThread: boolean;
}

export function BusyNotice({ busy }: { readonly busy: BusyThread }) {
  const wait = {
    running: "You can move once it stops.",
    "needs-approval": "You can move once you answer it.",
    background: "You can move once that work stops.",
  }[busy.reason];
  const state = { running: "is running", "needs-approval": "needs approval", background: "has work running in the background" }[busy.reason];
  return (
    <Notice
      tone="info"
      title={`“${busy.title}” ${state}`}
      detail={`${busy.isOpenThread ? "" : "It works in this folder, so it moves with the new project. "}${wait}`}
    />
  );
}

/** Says which other threads the new project takes along. A new project takes the whole folder. */
export function SharersNotice({ titles, count }: { readonly titles: readonly string[]; readonly count: number }) {
  const title = count === 1 ? "1 other thread works in this folder and moves with it" : `${count} other threads work in this folder and move with it`;
  return (
    <Notice
      tone="info"
      title={title}
      detail={
        <ul className="grid gap-0.5">
          {titles.map((threadTitle, index) => <li key={`${index}:${threadTitle}`} className="min-w-0 text-fade">{threadTitle}</li>)}
        </ul>
      }
    />
  );
}

/** Shown when the move was started but nothing could say how it ended. */
export function ResultUnknownNotice() {
  return <Notice appearance="inline" tone="error" title="Couldn't get the result of the move" detail="Check the sidebar to see where the thread is." />;
}

export type FolderMoveFailure = Extract<NewProjectRun, { kind: "failed" | "rollback-pending" }>;

type FailedMove = Extract<NewProjectRun, { kind: "failed" }>;
type RolledBackMove = Extract<FailedMove, { outcome: "rolled-back" }>;
type RollbackPendingMove = Extract<NewProjectRun, { kind: "rollback-pending" }>;

function unconfirmedDetail(threadCount: number): string {
  return `No answer came back. ${threadCount > 1 ? "The threads stay" : "The thread stays"} in No project here until Mcode hears how the move ended.`;
}

const OLD_FOLDER = "Your files are still in the old folder.";

/** Where the user's files are, then what a copy to another drive left behind. A failed move never moves the files. */
function leftoverNote(copy: WorkspaceMoveCopyLeftover | null): ReactNode {
  if (copy === null) return OLD_FOLDER;
  switch (copy.kind) {
    case "removed":
      return `${OLD_FOLDER} Mcode deleted the partial copy.`;
    case "kept":
      return (
        <>
          {OLD_FOLDER} Mcode couldn't safely remove the copy at <BreakablePath path={copy.path} className="text-ink" />, so it kept it.
          Delete the copy if you don't need it.
        </>
      );
    case "foreign-staging":
      return (
        <>
          {OLD_FOLDER} A folder Mcode didn't create was in the way at <BreakablePath path={copy.path} className="text-ink" />, so Mcode
          left it alone. Delete it if you don't need it.
        </>
      );
    default:
      throw new Error(`Unhandled copy cleanup outcome: ${copy satisfies never}`);
  }
}

/**
 * The error line under Location. Only a full drive names the drive. A file in use is never about Location, so only
 * an unknown failure of a copy reaches the generic line; `in-use` shares it to keep the switch exhaustive.
 */
function locationHeadline({ cause }: RolledBackMove): string {
  switch (cause.kind) {
    case "no-space":
      return `${cause.drive} is full. Free up space, or choose another location.`;
    case "permission":
      return "Permission denied. Choose a location you can write to.";
    case "other":
    case "in-use":
      return "The folder couldn't be copied there. Try again, or choose another location.";
    default:
      throw new Error(`Unhandled move failure cause: ${cause satisfies never}`);
  }
}

/** What to do after a failure that is not about Location. */
function folderMoveAdvice({ cause }: RolledBackMove): string {
  return cause.kind === "in-use" ? "Close any app using files in the folder, then try again." : "Try again in a moment.";
}

interface FailureText {
  readonly title: string;
  readonly detail: ReactNode;
}

function failureText(failure: FolderMoveFailure, projectName: string, threadCount: number): FailureText {
  const folderTitle = projectName === "" ? "Couldn't move the folder" : `Couldn't move the folder to ${projectName}`;
  if (failure.kind === "rollback-pending") return { title: folderTitle, detail: rollbackPendingDetail(failure) };
  if (failure.outcome === "unconfirmed") return { title: "Couldn't confirm the move", detail: unconfirmedDetail(threadCount) };
  return { title: folderTitle, detail: <>{leftoverNote(failure.copy)} {folderMoveAdvice(failure)}</> };
}

/** A failure about the destination, as an error line on the Location field with what is left and where, and the raw error behind Details. */
function LocationFailure({ failure }: { readonly failure: RolledBackMove }) {
  return (
    <div role="alert" className="grid justify-items-start gap-1.5">
      <FieldError>{locationHeadline(failure)}</FieldError>
      <div className="grid justify-items-start gap-1.5 pl-6 text-caption text-muted">
        <p>{leftoverNote(failure.copy)}</p>
        <RawDetails>{failure.error}</RawDetails>
      </div>
    </div>
  );
}

const ROLLBACK_RESTART = "The threads in this folder can't run until Mcode finishes. It tries again when it restarts.";

function rollbackPendingDetail({ folder, copyPath }: RollbackPendingMove): ReactNode {
  if (copyPath !== null) {
    return (
      <>
        Mcode couldn't remove the copy at <BreakablePath path={copyPath} className="text-ink" /> yet.
        Your files are still in the old folder. {ROLLBACK_RESTART}
      </>
    );
  }
  return (
    <>
      Mcode couldn't put the folder back.{" "}
      {folder === null ? null : <>Your files are in <BreakablePath path={folder} className="text-ink" />. </>}
      {ROLLBACK_RESTART}
    </>
  );
}

interface MoveFailureNoticeProps {
  readonly failure: FolderMoveFailure;
  /** The name the user gave the project, or "" when there is none to name. */
  readonly projectName: string;
  /** How many threads were in the folder, this one included. */
  readonly threadCount: number;
}

/**
 * What went wrong with the folder move, what is left where, and the server's own words behind Details. A failure
 * about the destination is the Location's error line, to sit under that field; any other is an inline notice.
 */
export function MoveFailureNotice({ failure, projectName, threadCount }: MoveFailureNoticeProps) {
  if (failure.kind === "failed" && failure.outcome === "rolled-back" && failureIsAboutLocation(failure)) return <LocationFailure failure={failure} />;
  const { title, detail } = failureText(failure, projectName, threadCount);
  return <Notice appearance="inline" tone="error" title={title} detail={detail} more={failure.error} />;
}
