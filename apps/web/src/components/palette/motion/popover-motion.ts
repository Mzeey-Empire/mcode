import { cn } from "@/lib/utils";

/**
 * How the move palette's popovers open and close, over the shared fade: the surface and its contents fade as one
 * piece, opening in the fast duration with a 2 percent scale from the trigger's corner, closing in three fifths of it.
 * Reduced motion keeps the fade and drops the scale. Durations come from the app's tokens. A popover over a footer
 * button holds its fade-in until that button has gone (see `usePopoverCover`).
 */
export const PALETTE_POPOVER_MOTION_CLASS = cn(
  "origin-(--transform-origin) data-open:duration-(--duration-fast) data-closed:duration-[calc(var(--duration-fast)*0.6)]",
  "motion-safe:data-open:zoom-in-98 motion-safe:data-closed:zoom-out-98",
  "motion-reduce:data-open:animate-in motion-reduce:data-closed:animate-out",
);
