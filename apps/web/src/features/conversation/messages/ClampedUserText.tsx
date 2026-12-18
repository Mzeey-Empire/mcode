import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { useShortTranscript, userPromptMaxHeight } from "./short-transcript";

/** Props for {@link ClampedUserText}. */
export interface ClampedUserTextProps {
  /** The prompt's rendered text. */
  children: ReactNode;
}

/**
 * Holds a sent prompt to eight whole lines (three in a short transcript), with a toggle for the rest. The cap is a multiple of the line height,
 * so the last line stays readable and the toggle alone says more exists. The toggle shows only when text is
 * hidden, so a short prompt looks the same as before. The height is measured, so a window resize that
 * reflows the text adds or removes the toggle.
 */
export function ClampedUserText({ children }: ClampedUserTextProps) {
  const short = useShortTranscript();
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

  return (
    <>
      <div
        ref={boxRef}
        data-testid="user-message-text"
        className={expanded ? undefined : "overflow-hidden"}
        style={expanded ? undefined : { maxHeight: userPromptMaxHeight(short) }}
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
