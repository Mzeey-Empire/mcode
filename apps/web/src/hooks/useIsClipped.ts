import { useEffect, useRef, useState, type RefObject } from "react";

/**
 * Whether the element's content is wider than its box, re-measured when it resizes or its text changes.
 * It reads layout, so it reports false until the element has a width.
 */
export function useIsClipped<T extends HTMLElement>(content: string): { ref: RefObject<T | null>; clipped: boolean } {
  const ref = useRef<T>(null);
  const [clipped, setClipped] = useState(false);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = (): void => setClipped(element.scrollWidth > element.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [content]);

  return { ref, clipped };
}
