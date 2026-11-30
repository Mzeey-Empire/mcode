import type { ReactNode } from "react";

/**
 * The move dialogs' popup: the shared dialog's width, a stack instead of its grid, and a height that never passes the
 * window. Capped like this the body scrolls and the header and footer stay in view, so a notice that makes the dialog
 * tall cannot push its recovery buttons off a short window.
 */
export const MOVE_DIALOG_CLASS = "flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-[50rem]";

interface MoveDialogBodyProps {
  /** Marks the fields as changing, while the footer's status region stays outside the busy subtree. */
  readonly busy?: boolean;
  readonly children: ReactNode;
}

/**
 * The scrolling middle of a move dialog. The small negative margin and padding give focus rings and field edges
 * room, because a scroll container clips whatever it draws outside its box.
 */
export function MoveDialogBody({ busy = false, children }: MoveDialogBodyProps) {
  return (
    <div aria-busy={busy || undefined} className="-m-1 min-h-0 overflow-y-auto p-1 empty:hidden">
      {children}
    </div>
  );
}
