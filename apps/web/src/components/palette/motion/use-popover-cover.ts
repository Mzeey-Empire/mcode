import { useEffect, useState, type CSSProperties, type RefObject } from "react";

/** The footer button's fade-out under an opening popover: half of the fast token, as a CSS value. */
export const COVERED_BUTTON_FADE_CSS = "calc(var(--duration-fast) * 0.5)";

/** What a popover does to the button under it, and how the popover waits for that. */
export interface PopoverCover {
  /** The open popover is over the button, which fades out while this is true. */
  readonly covers: boolean;
  /** For the popover's content: holds its fade-in at the first frame until the covered button has gone. */
  readonly popupStyle: CSSProperties | undefined;
}

function intersects(a: DOMRect, b: DOMRect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/**
 * Keeps a button from showing through a popover that opens over it. The popover is measured one frame after it opens,
 * once it has been placed. A popover that clears the button is revealed at once and leaves the button alone. One that
 * covers it waits, invisible, while the button fades out, and fades in only when that has finished, so no frame shows
 * the button through the popover's surface. Closing needs no wait: the button comes back after the popover has gone.
 */
export function usePopoverCover(open: boolean, popupSelector: string, buttonRef: RefObject<HTMLElement | null>): PopoverCover {
  // Whether the open popover is over the button: unknown until it is measured.
  const [over, setOver] = useState<boolean | null>(null);
  const [revealed, setRevealed] = useState(false);
  useEffect(() => {
    if (!open) return undefined;
    const frame = requestAnimationFrame(() => {
      const popup = document.querySelector(popupSelector);
      const button = buttonRef.current;
      setOver(popup !== null && button !== null && intersects(popup.getBoundingClientRect(), button.getBoundingClientRect()));
    });
    return () => {
      cancelAnimationFrame(frame);
      setOver(null);
      setRevealed(false);
    };
  }, [open, popupSelector, buttonRef]);
  useEffect(() => {
    if (over === null) return undefined;
    const button = buttonRef.current;
    // This runs once the button's covered style is in the DOM, and reading its animations applies that style, so its
    // fade-out exists to be waited on. The button's own transition says when it has gone, so a slowed fade is waited for.
    if (!over || button === null || typeof button.getAnimations !== "function") {
      setRevealed(true);
      return undefined;
    }
    let cancelled = false;
    void Promise.all(button.getAnimations().map((animation) => animation.finished.catch(() => undefined))).then(() => {
      if (!cancelled) setRevealed(true);
    });
    return () => {
      cancelled = true;
    };
  }, [over, buttonRef]);
  // A paused animation shows its first keyframe, which is transparent. It is lifted on close, so the exit still plays.
  return { covers: over === true, popupStyle: open && !revealed ? { animationPlayState: "paused" } : undefined };
}
