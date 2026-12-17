import { createContext, useCallback, useDeferredValue, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { isLiveSubagentStatus, type SubagentRosterEntry, type SubagentStatus } from "@mcode/contracts/models/subagent-roster";
import { ProviderIcon } from "@/components/ui/provider-icon";
import { STATUS_LABEL_TEXT_CLASS } from "@/components/ui/status-mark";
import { createTooltipHandle, Tooltip, TooltipContent, type TooltipChangeDetails, type TooltipHandle } from "@/components/ui/tooltip";
import { useElementWidth } from "@/hooks/useElementWidth";
import { elapsed, useNow, useStamp } from "@/features/subagents/live-duration";
import { subagentRunSummary } from "@/features/subagents/subagent-kind";
import { subagentStatusLabel } from "@/features/subagents/subagent-status";
import { SubagentStatusMark } from "@/features/subagents/SubagentStatusMark";
import type { PreviewScrollGuard } from "@/lib/preview-scroll-guard";
import { cn } from "@/lib/utils";
import { useEscapeLatch } from "./useEscapeLatch";

/** At this transcript width and below the tiles stack on a phone-sized column, where a hover card has no room. */
export const SUBAGENT_PREVIEW_MAX_NARROW_PX = 560;

/** The transcript's preview handle. Null outside a transcript, where tiles render without a card. */
export const SubagentPreviewHandleContext = createContext<TooltipHandle<SubagentRosterEntry> | null>(null);

// Running reads blue here although the tile keeps its spinner neutral; Setting up and Stopped stay muted.
const STATUS_WORD_CLASS: Record<SubagentStatus, string> = {
  "needs-you": STATUS_LABEL_TEXT_CLASS.attention,
  "setting-up": STATUS_LABEL_TEXT_CLASS.running,
  running: STATUS_LABEL_TEXT_CLASS.info,
  failed: STATUS_LABEL_TEXT_CLASS.error,
  stopped: STATUS_LABEL_TEXT_CLASS.running,
  finished: STATUS_LABEL_TEXT_CLASS.success,
};

/** A finger has no hover, and a tap would open and close the card in one gesture. */
function isTouchPointer(): boolean {
  return window.matchMedia("(pointer: coarse)").matches;
}

/**
 * The one preview card a transcript renders, and the handle its tiles bind to. Mounting a tile never mounts a tooltip
 * root. `rootRef` is the transcript's own box, whose width decides whether a card fits at all.
 */
export function SubagentPreviewScope({ guard, rootRef, children }: {
  readonly guard: PreviewScrollGuard;
  readonly rootRef: RefObject<HTMLElement | null>;
  readonly children: ReactNode;
}) {
  const [handle] = useState(() => createTooltipHandle<SubagentRosterEntry>());
  // Zero is a box that has not been measured yet, so it counts as wide.
  const width = useElementWidth(rootRef);
  const narrow = width > 0 && width <= SUBAGENT_PREVIEW_MAX_NARROW_PX;
  return (
    <SubagentPreviewHandleContext.Provider value={handle}>
      {children}
      <SubagentPreviewTooltip handle={handle} guard={guard} narrow={narrow} />
    </SubagentPreviewHandleContext.Provider>
  );
}

function SubagentPreviewTooltip({ handle, guard, narrow }: {
  readonly handle: TooltipHandle<SubagentRosterEntry>;
  readonly guard: PreviewScrollGuard;
  readonly narrow: boolean;
}) {
  const untrackRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => untrackRef.current?.(), []);
  useEffect(() => {
    if (narrow) handle.close();
  }, [narrow, handle]);
  const latch = useEscapeLatch();
  const onOpenChange = useCallback((open: boolean, details: TooltipChangeDetails) => {
    if (open && (narrow || isTouchPointer() || !guard.allowsOpen(details.reason) || latch.refuses(details.trigger))) {
      details.cancel();
      return;
    }
    latch.observe(open, details);
    untrackRef.current?.();
    // A scroll closes the card however it opened, so a keyboard card does not float over rows that moved.
    untrackRef.current = open ? guard.trackHoverOpen(() => handle.close()) : undefined;
  }, [guard, handle, latch, narrow]);
  return (
    <Tooltip handle={handle} onOpenChange={onOpenChange}>
      {({ payload }) => payload ? <SubagentPreviewContent entry={payload} /> : null}
    </Tooltip>
  );
}

/**
 * With a card open, Base UI switches the payload inside the next tile's mouseenter. Deferring the body keeps that event
 * to moving the anchor, so the tile's hover paints first. Until the body catches up the card is empty and invisible.
 */
function SubagentPreviewContent({ entry }: { readonly entry: SubagentRosterEntry }) {
  const shown = useDeferredValue<SubagentRosterEntry | null>(entry, null);
  const body = shown?.id === entry.id ? shown : null;
  return (
    <TooltipContent
      role="tooltip"
      side="bottom"
      align="start"
      sideOffset={8}
      className={cn("w-80 max-w-[calc(100vw-16px)] items-stretch p-3 motion-reduce:transition-none", !body && "invisible")}
    >
      {body ? <SubagentPreviewBody entry={body} /> : null}
    </TooltipContent>
  );
}

function SubagentPreviewBody({ entry }: { readonly entry: SubagentRosterEntry }) {
  const now = useNow(isLiveSubagentStatus(entry.status), entry.childThreadId ?? undefined);
  const stamp = useStamp(entry.childThreadId ?? undefined);
  const run = subagentRunSummary(entry);
  const time = elapsed(entry, now, stamp);
  return (
    <div data-testid={`subagent-preview-${entry.id}`} className="flex w-full min-w-0 flex-col gap-2 text-ink">
      <div className="text-fade-lines-2 min-w-0 shrink-0 text-label font-semibold [overflow-wrap:anywhere]">{entry.title}</div>
      <div className="grid gap-1.5 text-xs text-muted">
        {run && (
          <div className="flex min-w-0 items-center gap-2">
            <ProviderIcon provider={entry.provider} size={14} />
            <span className="min-w-0 [overflow-wrap:anywhere]">{run}</span>
          </div>
        )}
        <div className="flex min-w-0 items-center gap-2">
          <SubagentStatusMark status={entry.status} />
          <span className={STATUS_WORD_CLASS[entry.status]}>{subagentStatusLabel(entry.status)}</span>
          {time && <span className="ml-auto shrink-0 font-mono tabular-nums">{time}</span>}
        </div>
      </div>
    </div>
  );
}
