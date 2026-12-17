import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp } from "lucide-react";
import { cn } from "@/lib/utils";
import { PRIMARY_CONTENT_RAIL_CLASS } from "@/lib/layout-rails";
import { Button } from "@/components/ui/button";
import { MentionedText } from "@/components/chat/MentionedText";
import type { UserMessagePreview } from "@/components/chat/user-message-preview";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

/**
 * Approximate height of the tallest collapsed bar (outer chrome, two-line preview, and footer
 * row; with no Show full message to offer, the jump arrow shares the text's line and the bar is shorter). The transcript treats a prompt that scrolls above it as the one the bar stands in for.
 */
export const STICKY_USER_MESSAGE_ESTIMATED_HEIGHT = 90;

/** Bar height when the preview and its controls share a row: outer chrome plus the two-line text box (52px). */
export const STICKY_USER_MESSAGE_COMPACT_HEIGHT = 64;

/** Room the band's edge takes below the full bar: a soft ramp and the longest line it hides, see {@link StickyUserMessage}. */
const STICKY_USER_MESSAGE_FADE_HEIGHT = 32;

/**
 * A visible transcript shorter than four full bars (bar plus its edge) gives the pinned prompt over a
 * quarter of the reading space, so it drops Show full message and sits on one row with its controls. Zoomed windows land here.
 */
const SHORT_TRANSCRIPT_MAX_PX = 4 * (STICKY_USER_MESSAGE_ESTIMATED_HEIGHT + STICKY_USER_MESSAGE_FADE_HEIGHT);

/**
 * Whether the visible transcript is too short to spare the full pinned prompt.
 * An unmeasured (zero) height is not short: a hidden transcript has nothing to protect.
 */
export function isShortTranscript(visibleHeight: number): boolean {
  return visibleHeight > 0 && visibleHeight < SHORT_TRANSCRIPT_MAX_PX;
}

/** Estimated height of the bar for the layout it is in. */
export function stickyUserMessageHeight(compact: boolean): number {
  return compact ? STICKY_USER_MESSAGE_COMPACT_HEIGHT : STICKY_USER_MESSAGE_ESTIMATED_HEIGHT;
}

/** Props for {@link StickyUserMessage}. */
export interface StickyUserMessageProps {
  /** Preview of the prompt for the turn in view. */
  preview: UserMessagePreview;
  /** When true, the chip is pinned above the scrolling transcript. */
  visible: boolean;
  /** Scrolls the transcript back to the original message bubble. */
  onJumpToMessage: () => void;
  /** Space reserved for Overview, shared with the transcript rows. */
  contentPaddingRight?: string;
  /** The controls beside the text and no Show full message, for a transcript too short to spare the full bar. */
  compact?: boolean;
}

/** The card's controls: Show full message when the text overflows, and the jump to the prompt's own bubble. */
function StickyControls({ beside, canToggle, open, onToggle, onJumpToMessage }: {
  /** The controls share the text's line instead of taking a row of their own. */
  beside: boolean;
  canToggle: boolean;
  open: boolean;
  onToggle: () => void;
  onJumpToMessage: () => void;
}) {
  return (
  <div className={cn("flex items-center justify-end gap-0.5 px-1", beside ? "shrink-0 pb-0.5" : "pb-1")}>
    {canToggle && (
      <Button
        type="button"
        variant="ghost"
        size="compact"
        aria-expanded={open}
        onClick={onToggle}
        className="h-7 px-2 text-muted hover:bg-ink/5 hover:text-ink"
      >
        {open ? "Show less" : "Show full message"}
      </Button>
    )}
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-inline"
            onClick={onJumpToMessage}
            className="text-muted hover:bg-ink/5 hover:text-ink"
            aria-label="Jump to your message"
          >
            <ArrowUp size={15} aria-hidden />
          </Button>
        }
      />
      <TooltipContent side="bottom" sideOffset={6} className="text-xs">
        Jump to message
      </TooltipContent>
    </Tooltip>
  </div>
  );
}

/**
 * Sub-pixel rounding lets scrollHeight read a pixel over clientHeight on a prompt that fits. A real overflow
 * hides a whole line, 20px, so this much slack never hides one.
 */
const OVERFLOW_TOLERANCE_PX = 2;

/** Whether the prompt's text runs past the height the bar holds it to, so only part of it shows. */
export function promptOverflows(scrollHeight: number, clientHeight: number): boolean {
  return scrollHeight - clientHeight > OVERFLOW_TOLERANCE_PX;
}

/** A compact bar never grows: its two lines are a pointer, and the jump control opens the full message. */
function promptDisclosure(compact: boolean, expanded: boolean, overflows: boolean) {
  const open = expanded && !compact;
  return { open, clamped: !open && overflows, canToggle: !compact && (overflows || open) };
}

/**
 * Classes of the prompt text for each layout. Every layout, compact or not, holds a cut prompt to two whole lines and
 * fades only the end of the second, where the text is cut, so every full line keeps its contrast and the same prompt
 * reads the same at any window size. The clip is the box's padding edge, so any padding under the second line would sit
 * inside it and show the top of a third. The box therefore carries only top padding and holds exactly that plus two
 * lines (6px + 2 x 20px = 4.6rem); a row that shares its line with the controls gets its bottom spacing as a margin,
 * outside the clip. Both layouts leave the jump control's width on the right, so the text wraps the same either way
 * and measuring overflow cannot flip the layout.
 */
function promptTextClass(beside: boolean, open: boolean, clamped: boolean): string {
  return cn(
    "pl-3 pt-1.5",
    beside ? "mb-1.5 flex-1 pr-3" : "pr-12",
    open ? "max-h-40 overflow-y-auto whitespace-pre-wrap" : "max-h-[4.6rem] overflow-hidden",
    clamped && "relative after:pointer-events-none after:absolute after:bottom-0 after:h-5 after:w-16 after:bg-gradient-to-r after:from-transparent after:to-selected-solid",
    clamped && (beside ? "after:right-3" : "after:right-12"),
  );
}

/**
 * Sticky chip that keeps the current turn's prompt visible while users read
 * long assistant output below it in the transcript. The chip owns a full-width band, so no
 * transcript line shows beside or under the card. The transcript snaps the band's edge to the bottom of the line
 * or tile it cuts (`snapPromptBandEdge`), so a row is hidden whole or shown whole and the short ramp below sits in
 * the space between rows.
 * The band only paints: it takes no pointer events, so wheel and clicks on its empty part reach the
 * transcript underneath, and only the card takes input.
 */
export function StickyUserMessage({
  preview,
  visible,
  onJumpToMessage,
  contentPaddingRight,
  compact = false,
}: StickyUserMessageProps) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const textRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (!visible) {
      // oxlint-disable-next-line react/set-state-in-effect -- A hidden sticky message must reopen collapsed.
      setExpanded(false);
    }
  }, [visible, preview]);

  useLayoutEffect(() => {
    const text = textRef.current;
    if (!visible || expanded || !text) return;
    let measuredWidth: number | undefined;
    const measure = (entry?: ResizeObserverEntry) => {
      // What the prompt wraps at is the width of its text, and only a new width or a new prompt can change whether it
      // overflows. Showing or hiding Show full message moves the text's height, not its width, so re-deciding on that
      // alone would let the bar grow and shrink under the reader.
      const width = entry?.contentRect.width;
      if (width !== undefined && width === measuredWidth) return;
      measuredWidth = width;
      setOverflows(promptOverflows(text.scrollHeight, text.clientHeight));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => measure(entries[0]));
    observer.observe(text);
    return () => observer.disconnect();
  }, [visible, expanded, preview]);

  const { open, clamped, canToggle } = promptDisclosure(compact, expanded, overflows);
  // With no Show full message to offer, the jump arrow sits on the prompt's last line instead of under it.
  const beside = compact || !canToggle;

  if (!visible) {
    return null;
  }

  return (
    <div
      // The right inset is the transcript scrollbar's track, so the opaque band never paints over its thumb.
      className="pointer-events-none absolute left-0 right-[var(--scrollbar-size)] top-0 z-(--layer-sticky) bg-background px-4 pb-2 pt-1 sm:px-[var(--chat-gutter,--spacing(8))]"
      data-testid="sticky-user-message"
      data-prompt-band
    >
      {/* Solid down to the bottom of the line or tile the band's edge cuts (set by snapPromptBandEdge), then a ramp that is
          short enough to sit in the space between rows. Unsnapped, as before the first layout, the cut is 0. */}
      <div aria-hidden className="pointer-events-none absolute inset-x-0 top-full">
        <div className="bg-background" style={{ height: "var(--prompt-band-cut, 0px)" }} />
        <div className="h-1.5 bg-gradient-to-b from-background to-transparent" />
      </div>
      <div className="w-full" style={{ paddingRight: contentPaddingRight }}>
      <div className={cn(PRIMARY_CONTENT_RAIL_CLASS, "min-w-0")}>
        <div className={cn("pointer-events-auto overflow-hidden rounded-lg bg-selected-solid text-sm text-ink", beside && "flex items-end")}>
          <p
            ref={textRef}
            className={cn("break-words leading-5", promptTextClass(beside, open, clamped))}
          >
            {preview.kind === "mentions" ? <MentionedText text={preview.text} mentions={preview.mentions} /> : preview.text}
          </p>
          <StickyControls beside={beside} canToggle={canToggle} open={open} onToggle={() => setExpanded((value) => !value)} onJumpToMessage={onJumpToMessage} />
        </div>
      </div>
      </div>
    </div>
  );
}
