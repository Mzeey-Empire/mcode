import { useLayoutEffect, useRef, type RefObject } from "react";
import { canAnimate, prefersReducedMotion } from "./motion";

/** How long the shown value takes to cover about two thirds of the way to the latest one. */
const SMOOTHING_MS = 120;
/** Within this many percent of the target the bar snaps to it, so the loop ends instead of creeping forever. */
const SNAP_PERCENT = 0.05;

/**
 * Shows a copy's progress as steady motion although the updates arrive in uneven jumps. Each frame moves the bar and the
 * number a fraction of the way to the latest value. It writes only those two nodes and never renders React, and it
 * stops when the shown value reaches the target or the nodes leave. With reduced motion, or where the document cannot
 * animate, the bar steps straight to each value.
 *
 * The caller renders neither node's width nor text: the bar and the label are empty, and this owns them.
 */
export function useSmoothedProgress(target: number | null, bar: RefObject<HTMLElement | null>, label: RefObject<HTMLElement | null>): void {
  const shown = useRef<number | null>(null);
  useLayoutEffect(() => {
    const barElement = bar.current;
    const labelElement = label.current;
    if (target === null || !barElement || !labelElement) {
      shown.current = null;
      return undefined;
    }
    const paint = (value: number) => {
      barElement.style.width = `${value}%`;
      labelElement.textContent = `${Math.round(value)}%`;
    };
    if (shown.current === null || !canAnimate(barElement) || prefersReducedMotion()) {
      shown.current = target;
      paint(target);
      return undefined;
    }
    let previous = performance.now();
    let frame = 0;
    const step = (now: number) => {
      const from = shown.current ?? target;
      const eased = target - (target - from) * Math.exp(-(now - previous) / SMOOTHING_MS);
      previous = now;
      const next = Math.abs(target - eased) < SNAP_PERCENT ? target : eased;
      shown.current = next;
      paint(next);
      if (next !== target) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [target, bar, label]);
}
