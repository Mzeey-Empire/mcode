import { useCallback, useEffect, useRef } from "react";
import type { TooltipChangeDetails } from "@/components/ui/tooltip";

/** What {@link useEscapeLatch} reads from a tooltip's open change. */
export interface EscapeLatch {
  /** Whether an open for `trigger` must be refused because Escape closed its card and it has not been left since. */
  refuses: (trigger: Element | undefined) => boolean;
  /** Feeds every accepted open change in, so an Escape close can latch the trigger that was open. */
  observe: (open: boolean, details: TooltipChangeDetails) => void;
}

/**
 * Keeps a tooltip shut for the trigger Escape closed. The trigger still has the pointer over it and focus on it, so
 * Base UI would reopen the card on the next pointer move. The latch lifts when the pointer or focus leaves the trigger.
 */
export function useEscapeLatch(): EscapeLatch {
  const latchedRef = useRef<Element | null>(null);
  const openRef = useRef<Element | null>(null);
  const releaseRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => releaseRef.current?.(), []);
  const latch = useCallback((trigger: Element) => {
    releaseRef.current?.();
    latchedRef.current = trigger;
    const release = () => {
      latchedRef.current = null;
      trigger.removeEventListener("mouseleave", release);
      trigger.removeEventListener("blur", release);
    };
    releaseRef.current = release;
    trigger.addEventListener("mouseleave", release);
    trigger.addEventListener("blur", release);
  }, []);
  const refuses = useCallback((trigger: Element | undefined) => trigger !== undefined && trigger === latchedRef.current, []);
  const observe = useCallback((open: boolean, details: TooltipChangeDetails) => {
    if (open) openRef.current = details.trigger ?? null;
    else if (details.reason === "escape-key" && openRef.current) latch(openRef.current);
  }, [latch]);
  return { refuses, observe };
}
