import { useEffect, useRef } from "react";
import { InboxIcon, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Notice } from "@/components/ui/notice";
import { BreakablePath } from "./BreakablePath";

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
 * move dialog's own header, now naming the project in ink because nothing is left to choose. Retry sits on the failure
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
      <DialogContent role="alertdialog" className="sm:max-w-[50rem]">
        {/* pl-9 matches the close button's inset, as the move dialog's header does, so the title centres on the dialog. */}
        <DialogHeader className="min-w-0 items-center pl-9 text-center">
          <span className="flex max-w-full min-w-0 items-center gap-2 text-body-small text-muted">
            <InboxIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="min-w-0 text-fade">{threadTitle}</span>
          </span>
          {/* The same layout as the move dialog's heading: a long name fades on the title's line and wraps only when "Move to" leaves it under 12rem. */}
          <DialogTitle aria-label={`Move to ${projectName}`} className="flex max-w-full min-w-0 flex-wrap justify-center text-xl tracking-[-0.02em] text-ink">
            <span>Move to&nbsp;</span>
            <span className="max-w-fit min-w-[12rem] flex-[1_1_0] text-fade">{projectName}</span>
          </DialogTitle>
          <DialogDescription className="sr-only">The project exists and the thread is in it.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          <Notice appearance="inline" tone="success" title="Project created" detail="The thread now runs in it." />
          {git.kind === "started" ? (
            <Notice appearance="inline" tone="success" title="Git repo started" />
          ) : (
            <GitFailureNotice error={git.error} projectPath={projectPath} retrying={git.retrying} onRetry={onRetry} />
          )}
        </div>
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
  const reason = PERMISSION_DENIED.test(error) ? "Permission denied in" : "Git failed in";
  return (
    <Notice
      appearance="inline"
      tone="error"
      title="Couldn't start a git repo"
      detail={
        <>
          {reason} <BreakablePath path={projectPath} className="text-ink" />. The project works without git.
        </>
      }
      action={{ label: "Retry", onClick: onRetry, emphasis: "outline", loading: retrying, icon: <RotateCcw aria-hidden data-icon="inline-start" /> }}
      more={error}
    />
  );
}
