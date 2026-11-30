import { useEffect, useRef } from "react";
import { InboxIcon, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Notice } from "@/components/ui/notice";
import { BreakablePath } from "./BreakablePath";
import { MOVE_DIALOG_CLASS, MoveDialogBody } from "./MoveDialogLayout";

const PERMISSION_DENIED = /EACCES|EPERM|permission denied/i;

/** Where git setup stands: still failing, with what git said, or started by a retry. */
export type GitSetupState =
  | { readonly kind: "failed"; readonly error: string; readonly retrying: boolean }
  | { readonly kind: "started" };

interface GitFailedDialogProps {
  readonly threadTitle: string;
  readonly projectName: string;
  readonly projectPath: string;
  readonly git: GitSetupState;
  readonly onRetry: () => void;
  readonly onDone: () => void;
}

/**
 * The move dialog after the project exists and the thread is in it, with only git setup left to report. It keeps the
 * move dialog's header layout, but reads "Moved to <project>" in ink because nothing is left to choose. Retry sits on the failure
 * line, so Done stays the one primary action. A retry that works swaps the failure for a success line and leaves
 * Done to close, so the user reads the outcome.
 */
export function GitFailedDialog({ threadTitle, projectName, projectPath, git, onRetry, onDone }: GitFailedDialogProps) {
  const doneRef = useRef<HTMLButtonElement>(null);
  const started = git.kind === "started";
  // The focused Retry button leaves with the failure, and focus would fall out of the dialog with it.
  useEffect(() => {
    if (started) doneRef.current?.focus();
  }, [started]);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onDone(); }}>
      <DialogContent role="alertdialog" className={MOVE_DIALOG_CLASS}>
        {/* pl-9 matches the close button's inset, as the move dialog's header does, so the title centres on the dialog. */}
        <DialogHeader className="min-w-0 items-center pl-9 text-center">
          <span className="flex max-w-full min-w-0 items-center gap-2 text-body-small text-muted">
            <InboxIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="min-w-0 text-fade">{threadTitle}</span>
          </span>
          {/* The name is the one thing this title reports, so a long one wraps onto a second line instead of fading.
              Its own inline block keeps it whole on that line; it only breaks inside when it is wider than the title. */}
          <DialogTitle aria-label={`Moved to ${projectName}`} className="max-w-full min-w-0 text-xl tracking-[-0.02em] break-words text-balance text-ink">
            Moved to <span className="inline-block max-w-full">{projectName}</span>
          </DialogTitle>
          <DialogDescription className="sr-only">The project exists and the thread is in it.</DialogDescription>
        </DialogHeader>
        <MoveDialogBody>
          <div className="grid gap-4">
            <Notice appearance="inline" tone="success" title="Project created" detail="The thread now runs in it." />
            {git.kind === "started" ? (
              <Notice appearance="inline" tone="success" title="Git repo started" />
            ) : (
              <GitFailureNotice error={git.error} projectPath={projectPath} retrying={git.retrying} onRetry={onRetry} />
            )}
          </div>
        </MoveDialogBody>
        <DialogFooter>
          <Button ref={doneRef} type="button" onClick={onDone}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface GitFailureNoticeProps {
  readonly error: string;
  readonly projectPath: string;
  readonly retrying: boolean;
  readonly onRetry: () => void;
}

function GitFailureNotice({ error, projectPath, retrying, onRetry }: GitFailureNoticeProps) {
  const permissionDenied = PERMISSION_DENIED.test(error);
  return (
    <Notice
      appearance="inline"
      tone="error"
      title="Couldn't start a git repo"
      detail={
        <div className="grid gap-1">
          <p>{permissionDenied ? "Mcode can't write to this folder:" : "Project folder:"}</p>
          <p className="select-text"><BreakablePath path={projectPath} /></p>
          <p>
            {permissionDenied
              ? "Check its permissions, then retry. The project works without git."
              : "See Details for git's error. The project works without git."}
          </p>
        </div>
      }
      action={{ label: "Retry", onClick: onRetry, emphasis: "outline", loading: retrying, icon: <RotateCcw aria-hidden data-icon="inline-start" /> }}
      more={error}
    />
  );
}
