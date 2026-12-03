import type { ReactNode } from "react";
import type { WorkspaceMoveCopyLeftover } from "@mcode/contracts/ws/workspace-move";
import { Notice } from "@/components/ui/notice";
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

/**
 * A path on its own line, so the user can read it whole and select it. It keeps the detail's colour: the code font
 * already sets it apart, and in ink it outweighed the advice around it.
 */
function PathLine({ path }: { readonly path: string }) {
  return <p className="select-text"><BreakablePath path={path} /></p>;
}

/**
 * Where the user's files are, then what a copy to another drive left behind. A failed move never moves the files.
 * A path the user may need to delete stands on its own line between the sentence that names it and the one that
 * says what to do with it.
 */
function leftoverNote(copy: WorkspaceMoveCopyLeftover | null): ReactNode {
  if (copy === null) return <p>{OLD_FOLDER}</p>;
  switch (copy.kind) {
    case "removed":
      return <p>{OLD_FOLDER} Mcode deleted the partial copy.</p>;
    case "kept":
      return (
        <>
          <p>{OLD_FOLDER} Mcode couldn't delete the partial copy:</p>
          <PathLine path={copy.path} />
          <p>Delete the partial copy to free up space.</p>
        </>
      );
    case "foreign-staging":
      return (
        <>
          <p>{OLD_FOLDER} A folder Mcode didn't create was in the way, so Mcode left it alone:</p>
          <PathLine path={copy.path} />
          <p>Delete it if you don't need it.</p>
        </>
      );
    default:
      throw new Error(`Unhandled copy cleanup outcome: ${copy satisfies never}`);
  }
}

interface FailureText {
  readonly title: string;
  readonly detail: ReactNode;
}

/** A failure's detail: what to do first, then what is left and where. Each is a block, so a path can stand alone. */
function FailureDetail({ advice, leftover }: { readonly advice: string; readonly leftover: ReactNode }) {
  return (
    <div className="grid gap-1">
      <p>{advice}</p>
      {leftover}
    </div>
  );
}

/**
 * A failure about the destination, worded for the Location it sits under. Only a full drive names the drive. A file
 * in use is never about Location, so only an unknown failure of a copy reaches the generic wording; `in-use`
 * shares it to keep the switch exhaustive.
 */
function locationFailureText({ cause, copy }: RolledBackMove): FailureText {
  const leftover = leftoverNote(copy);
  switch (cause.kind) {
    case "no-space":
      return { title: `${cause.drive} is full`, detail: <FailureDetail advice={`Free up space on ${cause.drive}, or choose another location.`} leftover={leftover} /> };
    case "permission":
      return { title: "Permission denied", detail: <FailureDetail advice="Choose a location you can write to." leftover={leftover} /> };
    case "other":
    case "in-use":
      return { title: "Couldn't copy the folder there", detail: <FailureDetail advice="Try again, or choose another location." leftover={leftover} /> };
    default:
      throw new Error(`Unhandled move failure cause: ${cause satisfies never}`);
  }
}

/**
 * A failure about the folder being moved. A file in use already says where the files are, so it needs no lead
 * sentence for them. An unknown failure that is not about Location happened before any copy, so no copy was left.
 */
function folderFailureText(failure: RolledBackMove, folderTitle: string): FailureText {
  if (failure.cause.kind === "in-use") {
    const advice = "A file in the old folder is in use. Close any app using it, then try again.";
    return { title: folderTitle, detail: failure.copy === null ? advice : <FailureDetail advice={advice} leftover={leftoverNote(failure.copy)} /> };
  }
  return { title: folderTitle, detail: `${OLD_FOLDER} Try again in a moment.` };
}

function failureText(failure: FolderMoveFailure, projectName: string, threadCount: number): FailureText {
  const folderTitle = projectName === "" ? "Couldn't move the folder" : `Couldn't move the folder to ${projectName}`;
  if (failure.kind === "rollback-pending") return { title: folderTitle, detail: rollbackPendingDetail(failure) };
  if (failure.outcome === "unconfirmed") return { title: "Couldn't confirm the move", detail: unconfirmedDetail(threadCount) };
  return failureIsAboutLocation(failure) ? locationFailureText(failure) : folderFailureText(failure, folderTitle);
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
  /** The id of the title, for the Location field to name when the failure is about it. */
  readonly titleId?: string;
}

/**
 * What went wrong with the folder move, what is left where, and the server's own words behind Details. Every failure
 * looks the same; one about the destination is worded for the Location and sits under that field.
 */
export function MoveFailureNotice({ failure, projectName, threadCount, titleId }: MoveFailureNoticeProps) {
  const { title, detail } = failureText(failure, projectName, threadCount);
  return <Notice appearance="inline" tone="error" title={title} titleId={titleId} detail={detail} more={failure.error} />;
}
