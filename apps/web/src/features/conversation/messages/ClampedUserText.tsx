import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** Eight lines of the bubble's 24px body leading. A longer prompt would push the live work off the screen. */
const CLAMP_MAX_HEIGHT_CLASS = "max-h-[19.2rem]";

/** Props for {@link ClampedUserText}. */
export interface ClampedUserTextProps {
  /** The prompt's rendered text. */
  children: ReactNode;
}

/**
 * Holds a sent prompt to about eight lines, with a toggle for the rest. The toggle shows only when text is
 * hidden, so a short prompt looks the same as before. The height is measured, so a window resize that
 * reflows the text adds or removes the toggle.
 */
export function ClampedUserText({ children }: ClampedUserTextProps) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box || expanded) return;
    const measure = () => setOverflows(box.scrollHeight > box.clientHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    // The box stops growing at its cap, so the content is watched too: markdown arrives after its fallback.
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    if (contentRef.current) observer.observe(contentRef.current);
    return () => observer.disconnect();
  }, [expanded]);

  const clamped = !expanded && overflows;
  return (
    <>
      <div
        ref={boxRef}
        data-testid="user-message-text"
        className={cn(!expanded && CLAMP_MAX_HEIGHT_CLASS, !expanded && "overflow-hidden", clamped && "[mask-image:linear-gradient(to_bottom,black_calc(100%-4.8rem),transparent)]")}
      >
        <div ref={contentRef}>{children}</div>
      </div>
      {(overflows || expanded) && (
        <Button
          type="button"
          variant="ghost"
          size="compact"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className="-ml-2 mt-1 h-7 px-2 text-muted hover:bg-ink/5 hover:text-ink"
        >
          {expanded ? "Show less" : "Show full message"}
        </Button>
      )}
    </>
  );
}
