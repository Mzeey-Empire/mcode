import type { ReactNode } from "react";
import { ScrollArea } from "@/components/ui/scroll-area";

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
 * The scrolling middle of a move dialog. In a short window its scrollbar shows that more of the form sits below; an
 * edge fade would dim the recovery advice that often ends a failure notice. Being the only cue, the thumb uses the
 * control border colour, which stands out from the dialog, instead of the scroll area's faint default. The area reaches into the dialog's side
 * padding so the scrollbar sits in that gutter, not on the fields, and pads its content back; the extra block margin
 * and padding give focus rings room, because a scroll container clips whatever it draws outside its box.
 */
export function MoveDialogBody({ busy = false, children }: MoveDialogBodyProps) {
  return (
    <ScrollArea
      aria-busy={busy || undefined}
      className="-mx-5 -my-1 flex min-h-0 flex-col has-[[data-slot=scroll-area-viewport]:empty]:hidden [&_[data-slot=scroll-area-thumb]]:bg-control-border"
      viewportClassName="min-h-0 flex-1 px-5 py-1"
    >
      {children}
    </ScrollArea>
  );
}
