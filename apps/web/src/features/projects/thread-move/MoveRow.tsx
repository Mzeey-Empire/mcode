import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { CommandItem } from "@/components/ui/command";
import { cn } from "@/lib/utils";

interface MoveRowProps {
  /** The cmdk value: what the keyboard highlights and the footer reads to name Enter. */
  readonly id: string;
  /** A 16px slot: a project avatar or a 14px glyph. */
  readonly lead: ReactNode;
  readonly label: ReactNode;
  /** Muted words at the row's end, such as the branch a move starts on. */
  readonly meta?: ReactNode;
  /** `start` fades the left edge of a long meta, so the end of a path stays visible. The name keeps its own width. */
  readonly metaFade?: "start";
  /** `hover` shows the chevron on the highlighted row only; `always` keeps it, for a row that opens a step. */
  readonly chevron?: "hover" | "always";
  /** Branch names and paths read in the code font. */
  readonly mono?: boolean;
  readonly trailing?: ReactNode;
  /** A row the keyboard skips and a click does not act on, such as a worktree whose base branch is not known yet. */
  readonly disabled?: boolean;
  readonly onSelect: () => void;
}

/**
 * One row of the move palette: a lead, a name that fades at the edge, optional muted words, and a chevron when the row
 * opens another step. The same row serves every step, so lead, name and chevron share one left and right edge.
 */
export function MoveRow({ id, lead, label, meta, metaFade, chevron, mono = false, trailing, disabled = false, onSelect }: MoveRowProps) {
  return (
    <CommandItem value={id} disabled={disabled} onSelect={onSelect} className="group/row gap-2 px-2 py-1.5 text-body-small">
      <span className="flex size-4 shrink-0 items-center justify-center text-muted group-aria-selected/row:text-ink">{lead}</span>
      <span className={cn("text-fade text-ink group-aria-selected/row:font-medium", mono && "font-mono", metaFade && "max-w-[60%] shrink-0")}>{label}</span>
      {meta ? (
        <>
          {/* The literal space keeps the row's accessible name readable: flex gaps are not words. */}
          {" "}
          <span className={cn("ml-auto min-w-0 pl-2 text-caption text-muted", metaFade === "start" ? "text-fade-start" : "text-fade")}>
            {metaFade === "start" ? <bdi dir="ltr">{meta}</bdi> : meta}
          </span>
        </>
      ) : <span className="ml-auto" />}
      {trailing}
      {chevron ? (
        <ChevronRight
          aria-hidden
          className={cn("size-[1.4rem] shrink-0 text-muted", chevron === "hover" && "hidden group-aria-selected/row:block")}
        />
      ) : null}
    </CommandItem>
  );
}

/** The line a list shows when nothing matches. cmdk's own empty state never fires, because a pinned row is always there. */
export function EmptyNote({ children }: { readonly children: ReactNode }) {
  return <p className="px-2.5 py-6 text-center text-body-small text-muted">{children}</p>;
}

/** Where the user is inside a project, between the back arrow and the input: each step as an icon and a name, divided by slashes. */
export function Crumbs({ trail }: { readonly trail: readonly { readonly key: string; readonly lead: ReactNode; readonly label: string }[] }) {
  return (
    <span className="flex min-w-0 shrink items-center gap-1.5 text-body-small">
      {trail.map((crumb, index) => (
        <span key={crumb.key} className="flex min-w-0 items-center gap-1.5">
          {index > 0 ? <span aria-hidden className="shrink-0 text-muted">/</span> : null}
          <span className="flex size-4 shrink-0 items-center justify-center text-muted">{crumb.lead}</span>
          <span className="text-fade font-medium text-ink">{crumb.label}</span>
        </span>
      ))}
    </span>
  );
}
