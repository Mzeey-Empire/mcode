import { ArrowDown, ArrowUp } from "lucide-react";
import type { RunningWorkMarker as Marker } from "./running-work-marker";

/** Props for {@link RunningWorkMarkerButton}. */
export interface RunningWorkMarkerButtonProps {
  readonly marker: Marker;
  /** Scrolls the transcript to the Still running block. */
  readonly onShow: () => void;
}

/**
 * Names background work that still runs while its Still running block is out of view, and leads to it.
 * It shares the jump pill's look and place, and is static: the block it points at already animates the work.
 */
export function RunningWorkMarkerButton({ marker, onShow }: RunningWorkMarkerButtonProps) {
  const Arrow = marker.direction === "above" ? ArrowUp : ArrowDown;
  return (
    <button
      type="button"
      onClick={onShow}
      className="pointer-events-auto inline-flex h-8 items-center gap-1.5 rounded-full border border-border bg-selected-solid pr-3 pl-2.5 text-xs font-medium text-ink shadow-floating focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-focus"
    >
      <Arrow size={14} aria-hidden />
      {marker.count} {marker.count === 1 ? "task" : "tasks"} running
    </button>
  );
}
