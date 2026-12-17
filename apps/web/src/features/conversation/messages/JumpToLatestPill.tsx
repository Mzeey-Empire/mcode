import { ArrowDown } from "lucide-react";

/** Props for {@link JumpToLatestPill}. */
export interface JumpToLatestPillProps {
  /** Moves the transcript to its newest row. */
  readonly onJumpToLatest: () => void;
  /** An answer landed below while the reader was away, so the pill names what waits instead of the destination. */
  readonly newReply?: boolean;
}

/**
 * Neutral pill that returns a reader who scrolled away from the tail to the newest row.
 * The fill is opaque because the pill floats over transcript text.
 */
export function JumpToLatestPill({ onJumpToLatest, newReply = false }: JumpToLatestPillProps) {
  return (
    <button
      type="button"
      onClick={onJumpToLatest}
      className="pointer-events-auto inline-flex h-8 items-center gap-1.5 rounded-full border border-border bg-selected-solid pr-3 pl-2.5 text-xs font-medium text-ink shadow-floating focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-focus"
    >
      <ArrowDown size={14} aria-hidden />
      {newReply ? "New reply" : "Jump to latest"}
    </button>
  );
}
