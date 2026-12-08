import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

/** Props for {@link SubagentMoreTile}. */
export interface SubagentMoreTileProps {
  /** What the tile says while closed, such as "+2 working, 1 finished". */
  readonly summary: string;
  readonly open: boolean;
  readonly onToggle: () => void;
}

/**
 * The quiet tile that holds the agents past the group's cap. It expands the group in place and then reads
 * "Show fewer"; it opens no roster, since the full list is already in the group.
 */
export function SubagentMoreTile({ summary, open, onToggle }: SubagentMoreTileProps) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className={cn(
        "flex w-full min-w-0 items-center gap-1.5 rounded-lg border border-dashed border-border px-3 py-1.5 text-left text-sm text-muted outline-none",
        "transition-colors duration-(--duration-fast) hover:border-control-border motion-reduce:transition-none",
        "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus",
      )}
    >
      <span className="min-w-0 flex-1 text-fade whitespace-nowrap">{open ? "Show fewer" : summary}</span>
      <ChevronRight aria-hidden className={cn("size-3.5 shrink-0", open ? "-rotate-90" : "rotate-90")} />
    </button>
  );
}
