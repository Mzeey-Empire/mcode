import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { CommandItem } from "@/components/ui/command";
import { cn } from "@/lib/utils";

interface MoveRowProps {
  /** The cmdk value: what the keyboard highlights. */
  readonly id: string;
  /** A 16px slot: a project avatar or a 14px glyph. */
  readonly lead: ReactNode;
  readonly label: ReactNode;
  /** Muted words at the row's end, such as the branch a move starts on. */
  readonly meta?: ReactNode;
  /** `start` fades the left edge of a long meta, so the end of a path stays visible. The name keeps its own width. */
  readonly metaFade?: "start";
  /** Shows a chevron, for a row that opens a step. */
  readonly chevron?: boolean;
  /** Sets the name at weight 500 whether or not the row is highlighted, for the row that stands apart from a list. */
  readonly pinned?: boolean;
  /** The id of the project the row's name glides into the heading as, once the row is picked. */
  readonly glideName?: string;
  readonly onSelect: () => void;
}

/**
 * One row of the move palette: a lead, a name that fades at the edge, optional muted words, and a chevron when the row
 * opens another step. The same row serves every list, so lead, name and chevron share one left and right edge.
 */
export function MoveRow({ id, lead, label, meta, metaFade, chevron = false, pinned = false, glideName, onSelect }: MoveRowProps) {
  return (
    // The shell tints a highlighted row by the hover fill for every palette; this one reads the selected fill, which the
    // prototype's rows use, so the highlight stays visible against the panel. A touch screen gets a 44px row.
    <CommandItem value={id} onSelect={onSelect} className="group/row gap-2 px-2 py-1.5 text-body-small aria-selected:bg-selected! max-[560px]:min-h-11">
      <span className="flex size-4 shrink-0 items-center justify-center text-muted group-aria-selected/row:text-ink">{lead}</span>
      <span data-glide-name={glideName} className={cn("text-fade text-ink group-aria-selected/row:font-medium", pinned && "font-medium", metaFade && "max-w-[60%] shrink-0")}>{label}</span>
      {meta ? (
        <>
          {/* The literal space keeps the row's accessible name readable: flex gaps are not words. */}
          {" "}
          <span className={cn("ml-auto min-w-0 pl-2 text-caption text-muted", metaFade === "start" ? "text-fade-start" : "text-fade")}>
            {metaFade === "start" ? <bdi dir="ltr">{meta}</bdi> : meta}
          </span>
        </>
      ) : <span className="ml-auto" />}
      {chevron ? <ChevronRight aria-hidden className="size-3 shrink-0 text-muted" /> : null}
    </CommandItem>
  );
}

/** The line a list shows when nothing matches. cmdk's own empty state never fires, because a pinned row is always there. */
export function EmptyNote({ children }: { readonly children: ReactNode }) {
  return <p role="status" className="block px-2 py-1.5 text-body-small font-medium text-ink">{children}</p>;
}
