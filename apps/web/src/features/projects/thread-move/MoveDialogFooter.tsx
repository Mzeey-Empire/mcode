import type { ReactNode } from "react";
import { DialogFooter } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

/**
 * A footer row as tall as a compact button (`h-8` in button.tsx). The footer's padding is the same in every state, so
 * a status row of this height makes the footer exactly as tall as one holding buttons, and the dialog does not resize
 * or re-centre when a move starts.
 */
export const FOOTER_ROW_CLASS = "flex min-h-8 items-center";

/** The step every move ends with, whether or not files were copied first: the thread itself is being moved. */
export function MovingStatus() {
  return (
    <p className={cn(FOOTER_ROW_CLASS, "gap-2 text-body-small text-ink")}>
      <Spinner size={16} className="text-ink" />
      Moving the thread
    </p>
  );
}

interface MoveDialogFooterProps {
  /** What the footer says while a move runs, or null while the dialog is idle. */
  readonly status: ReactNode;
  /** The footer's buttons and notes. They leave while a status shows. */
  readonly children: ReactNode;
}

/**
 * The dialog footer in every state. The status region stays in the accessibility tree from the first idle frame, so
 * the text that arrives when a move starts, and each phase after it, is announced; a region that appears together with
 * its text is often not. That is why the idle region is visually hidden rather than `display: none`. The dialog cannot
 * be dismissed mid-move, so no buttons show beside the status: a button that only looks pressable is worse than none.
 */
export function MoveDialogFooter({ status, children }: MoveDialogFooterProps) {
  const running = Boolean(status);
  return (
    <DialogFooter className={running ? "sm:justify-start" : undefined}>
      <div role="status" className={running ? "min-w-0 flex-1" : "sr-only"}>{status}</div>
      {running ? null : children}
    </DialogFooter>
  );
}
