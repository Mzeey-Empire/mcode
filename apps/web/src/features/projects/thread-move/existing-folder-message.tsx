import type { ReactNode } from "react";
import type { ThreadMovePreflight } from "@mcode/contracts/ws/methods";
import { MoveMessage } from "./MoveStepFrame";
import { FOLDER_CHECK_FAILED, FOLDER_CHECKING } from "./move-failure-copy";
import type { MoveStepContext } from "./move-step-context";
import { preflightOf } from "./useMovePreflight";

/** What the user is told about the old folder: it is deleted after the date, or once the other threads in it are done. */
function oldFolderLine({ deadline, otherThreadsInFolder }: ThreadMovePreflight): string {
  if (otherThreadsInFolder.count > 0) return "Old folder deleted once unused";
  const date = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" }).format(new Date(deadline));
  return `Old folder deleted after ${date}`;
}

/**
 * The lines a step that moves into an existing project says about the thread's folder. A check that is running or
 * failed comes first, because no move starts without it; then the step's own error; then, when the folder holds files, when they
 * are deleted, since one Enter on a row is enough to leave them behind. The step's error never takes that line's
 * place: a list that failed leaves rows, such as a new worktree, that still move.
 */
export function existingFolderMessage({ preflight }: Pick<MoveStepContext, "preflight">, own: ReactNode = null): ReactNode {
  const ready = preflightOf(preflight.read);
  return (
    <>
      {preflight.read.status === "pending" ? <MoveMessage tone="quiet">{FOLDER_CHECKING}</MoveMessage> : null}
      {preflight.read.status === "failed" ? <MoveMessage tone="error" action={{ label: "Retry", onClick: preflight.retry }}>{FOLDER_CHECK_FAILED}</MoveMessage> : null}
      {own}
      {ready?.hasFiles ? <MoveMessage tone="quiet">{oldFolderLine(ready)}</MoveMessage> : null}
    </>
  );
}
