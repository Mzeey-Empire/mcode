import type { PullRequestBoundedDataMarker, PullRequestTimelineItem } from "@mcode/contracts/pull-requests";
import { type Virtualizer, useVirtualizer } from "@tanstack/react-virtual";
import { ErrorIcon } from "@/components/ui/icon-map";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Spinner } from "@/components/ui/spinner";
import {
  buildTimelineRows,
  type PullRequestTimelineRow,
  timelineRowMemberIds,
} from "../lib/pull-request-timeline-view";
import { NO_SCROLL_REQUEST, type PullRequestScrollRequest } from "./pull-request-scroll-request";
import {
  type PullRequestTimelineRepository,
  type ShowTimelineThreadInCode,
  TimelineRowView,
  type TimelineRowContext,
} from "./PullRequestTimelineRows";

const VIRTUALIZATION_THRESHOLD = 30;
const TIMELINE_OVERSCAN = 4;
const ESTIMATED_ROW_HEIGHT = 70;
const ANCHOR_DRIFT_TOLERANCE = 2;
const REQUIRED_STABLE_ANCHOR_FRAMES = 3;
const MAX_ANCHOR_STABILIZATION_FRAMES = 8;

function measureTimelineRow(
  _element: HTMLLIElement,
  entry: ResizeObserverEntry | undefined,
): number {
  const borderBox = entry?.borderBoxSize[0];
  if (borderBox) return Math.round(borderBox.blockSize);
  if (entry) return Math.round(entry.contentRect.height);
  return ESTIMATED_ROW_HEIGHT;
}

/** Viewport-relative position used to preserve the visible row after prepending events. */
export interface PullRequestTimelinePrependAnchor {
  /** Stable remote identity of the first visible Timeline event. */
  providerNodeId: string;
  /** Event offset from the top edge of the Timeline viewport. */
  offsetTop: number;
}

/** Props for the read-only pull request Timeline. */
export interface PullRequestTimelineProps {
  /** Loaded remote events, which may arrive out of order. */
  items: readonly PullRequestTimelineItem[];
  /** The repository the pull request belongs to; a force-push needs it to link GitHub's comparison. */
  repository?: PullRequestTimelineRepository;
  /** Opens a line comment's thread in Code. Without it a line comment's file is plain text. */
  onShowInCode?: ShowTimelineThreadInCode;
  onReply?: TimelineRowContext["onReply"];
  hasMoreOlder?: boolean;
  hasMoreNewer?: boolean;
  boundedData?: PullRequestBoundedDataMarker | null;
  stale?: boolean;
  initialLoading?: boolean;
  initialFailed?: boolean;
  loadingOlder?: boolean;
  loadingNewer?: boolean;
  /** Requests an older page with an anchor that the owner can restore after prepend. */
  onLoadOlder?: (
    anchor: PullRequestTimelinePrependAnchor | null,
  ) => Promise<void> | void;
  /** Requests remote events newer than the current Timeline window. */
  onLoadNewer?: () => void;
  /**
   * Asks the Timeline to show its newest event, as a comment just posted does. It stays pending until a row
   * arrives, because the new event only lands once the read that follows the post completes.
   */
  scrollToEnd?: PullRequestScrollRequest;
}

function boundedMessage(marker: PullRequestBoundedDataMarker): string {
  if (marker.reason === "catch_up_limit") {
    return "Refresh limit reached. Newer remote activity remains.";
  }
  if (marker.reason === "record_limit") {
    return "Record limit reached. Additional remote activity is not shown.";
  }
  return "Data limit reached. Additional remote activity is not shown.";
}

function TimelineStaleNotice({ stale }: { stale: boolean }) {
  if (!stale) return null;

  return (
    <p
      role="status"
      className="flex items-center gap-2 bg-primary/8 px-4 py-2 text-xs text-muted"
    >
      <ErrorIcon size={13} aria-hidden className="shrink-0 text-primary/80" />
      Stale data. Showing the last successful Timeline.
    </p>
  );
}

function TimelineOlderActivityControl({
  hasMoreOlder,
  loadingOlder,
  onLoadOlder,
  onLoad,
}: {
  hasMoreOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: PullRequestTimelineProps["onLoadOlder"];
  onLoad: () => Promise<void>;
}) {
  if (!hasMoreOlder || !onLoadOlder) return null;

  return (
    <Button
      type="button"
      variant="ghost"
      size="compact"
      className="mx-4 my-2 text-xs text-muted"
      disabled={loadingOlder}
      onClick={onLoad}
    >
      {loadingOlder ? "Loading older activity" : "Load older activity"}
    </Button>
  );
}

function TimelineEmptyState({
  initialLoading,
  initialFailed,
}: {
  initialLoading: boolean;
  initialFailed: boolean;
}) {
  if (initialLoading) {
    return (
      <div className="flex items-center justify-center gap-2 px-4 py-12 text-xs text-muted">
        <Spinner size={12} aria-hidden />
        <span role="status">Loading Timeline activity</span>
      </div>
    );
  }
  if (initialFailed) {
    return (
      <div className="px-4 py-12 text-center">
        <ErrorIcon aria-hidden className="mx-auto size-4 text-destructive/70" />
        <p className="mt-2 text-xs text-muted">
          Timeline activity is unavailable.
        </p>
      </div>
    );
  }
  return (
    <div className="px-4 py-12 text-center">
      <span aria-hidden className="font-mono text-lg text-muted/45">
        ∅
      </span>
      <p className="mt-1 text-xs text-muted">No remote activity</p>
    </div>
  );
}

/**
 * Which folded rows are open. Kept here, above the rows, so a row that scrolls out of the virtual window or
 * arrives on a later page keeps the state the reader gave it.
 */
function useTimelineExpansion(): {
  isExpanded: (row: PullRequestTimelineRow) => boolean;
  toggle: (row: PullRequestTimelineRow) => void;
} {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const isExpanded = useCallback(
    (row: PullRequestTimelineRow) => timelineRowMemberIds(row).some((id) => open.has(id)),
    [open],
  );
  const toggle = useCallback((row: PullRequestTimelineRow) => {
    const ids = timelineRowMemberIds(row);
    setOpen((current) => {
      const next = new Set(current);
      const wasOpen = ids.some((id) => next.has(id));
      for (const id of ids) {
        if (wasOpen) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }, []);
  return { isExpanded, toggle };
}

function TimelineList({
  rows,
  virtualized,
  virtualizer,
  initialLoading,
  initialFailed,
  repository,
  onShowInCode,
  onReply,
}: {
  rows: readonly PullRequestTimelineRow[];
  virtualized: boolean;
  virtualizer: Virtualizer<HTMLDivElement, HTMLLIElement>;
  initialLoading: boolean;
  initialFailed: boolean;
  repository: PullRequestTimelineRepository | undefined;
  onShowInCode: ShowTimelineThreadInCode | undefined;
  onReply: TimelineRowContext["onReply"];
}) {
  const { isExpanded, toggle } = useTimelineExpansion();
  if (rows.length === 0) {
    return (
      <TimelineEmptyState
        initialLoading={initialLoading}
        initialFailed={initialFailed}
      />
    );
  }
  if (!virtualized) {
    return (
      <ol
        aria-label="Pull request timeline"
        className="mx-auto w-full max-w-5xl list-none py-3 pl-0 pr-0"
      >
        {rows.map((row, index) => (
          <TimelineRowView
            key={row.id}
            row={row}
            index={index}
            total={rows.length}
            expanded={isExpanded(row)}
            onToggle={toggle}
            repository={repository}
            onShowInCode={onShowInCode}
            onReply={onReply}
          />
        ))}
      </ol>
    );
  }
  return (
    <ol
      aria-label="Pull request timeline"
      className="relative mx-auto w-full max-w-5xl list-none p-0"
      style={{
        height: virtualizer.getTotalSize(),
        contain: "layout paint style",
      }}
    >
      {virtualizer.getVirtualItems().map((virtualItem) => {
        const row = rows[virtualItem.index];
        if (!row) return null;
        return (
          <TimelineRowView
            key={virtualItem.key}
            row={row}
            index={virtualItem.index}
            total={rows.length}
            expanded={isExpanded(row)}
            onToggle={toggle}
            repository={repository}
            onShowInCode={onShowInCode}
            onReply={onReply}
            className="absolute left-0 top-0 w-full"
            style={{ transform: `translateY(${virtualItem.start}px)` }}
            measureRef={(element) => {
              if (element) virtualizer.measureElement(element);
            }}
          />
        );
      })}
    </ol>
  );
}

function TimelineNewerActivityNotice({
  hasMoreNewer,
  loadingNewer,
  onLoadNewer,
}: {
  hasMoreNewer: boolean;
  loadingNewer: boolean;
  onLoadNewer: (() => void) | undefined;
}) {
  if (!hasMoreNewer) return null;

  return (
    <div className="mx-4 mb-2 bg-page/55 px-3 py-2.5">
      <p className="text-xs text-muted">Newer activity remains.</p>
      {onLoadNewer && (
        <Button
          type="button"
          variant="ghost"
          size="compact"
          className="mt-1 w-full text-xs text-muted"
          disabled={loadingNewer}
          onClick={onLoadNewer}
        >
          {loadingNewer ? "Loading newer activity" : "Load newer activity"}
        </Button>
      )}
    </div>
  );
}

function TimelineBoundedDataNotice({
  boundedData,
}: {
  boundedData: PullRequestBoundedDataMarker | null;
}) {
  if (!boundedData) return null;

  return (
    <p
      role="status"
      data-bounded-reason={boundedData.reason}
      className="mx-4 mb-2 flex items-start gap-2 bg-hover/30 px-3 py-2 text-xs text-muted"
    >
      <ErrorIcon
        size={13}
        aria-hidden
        className="mt-0.5 shrink-0 text-primary/80"
      />
      {boundedMessage(boundedData)}
    </p>
  );
}

function useTimelineVirtualization(
  items: readonly PullRequestTimelineItem[],
): {
  viewportRef: React.RefObject<HTMLDivElement | null>;
  rows: readonly PullRequestTimelineRow[];
  virtualized: boolean;
  virtualizer: Virtualizer<HTMLDivElement, HTMLLIElement>;
} {
  const viewportRef = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => buildTimelineRows(items), [items]);
  const virtualized = rows.length > VIRTUALIZATION_THRESHOLD;
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLLIElement>({
    count: virtualized ? rows.length : 0,
    getScrollElement: () => viewportRef.current,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    measureElement: measureTimelineRow,
    getItemKey: (index) => rows[index]?.id ?? index,
    overscan: TIMELINE_OVERSCAN,
    useFlushSync: false,
  });

  return { viewportRef, rows, virtualized, virtualizer };
}

function useTimelineScrollToEnd(
  request: PullRequestScrollRequest,
  viewportRef: React.RefObject<HTMLDivElement | null>,
  rowCount: number,
): void {
  const rowsWhenRequested = useRef<number | null>(null);
  useEffect(() => {
    if (!request.requested) {
      rowsWhenRequested.current = null;
      return;
    }
    rowsWhenRequested.current ??= rowCount;
    const viewport = viewportRef.current;
    if (viewport) viewport.scrollTop = viewport.scrollHeight;
    if (rowCount > rowsWhenRequested.current) request.onHandled();
  }, [request, rowCount, viewportRef]);
}

function useTimelinePrependLoader({
  viewportRef,
  rows,
  virtualizer,
  onLoadOlder,
}: {
  viewportRef: React.RefObject<HTMLDivElement | null>;
  rows: readonly PullRequestTimelineRow[];
  virtualizer: Virtualizer<HTMLDivElement, HTMLLIElement>;
  onLoadOlder: PullRequestTimelineProps["onLoadOlder"];
}): () => Promise<void> {
  const rowsRef = useRef(rows);
  const virtualizerRef = useRef(virtualizer);
  rowsRef.current = rows;
  virtualizerRef.current = virtualizer;

  const capturePrependAnchor = (): PullRequestTimelinePrependAnchor | null => {
    const viewport = viewportRef.current;
    if (!viewport) return null;
    const viewportBounds = viewport.getBoundingClientRect();
    const rowElements = viewport.querySelectorAll<HTMLLIElement>(
      "li[data-provider-node-id]",
    );
    for (const row of rowElements) {
      const bounds = row.getBoundingClientRect();
      if (
        bounds.bottom >= viewportBounds.top &&
        bounds.top <= viewportBounds.bottom
      ) {
        const providerNodeId = row.dataset.providerNodeId;
        if (!providerNodeId) return null;
        return { providerNodeId, offsetTop: bounds.top - viewportBounds.top };
      }
    }
    return null;
  };

  const restorePrependAnchor = (
    anchor: PullRequestTimelinePrependAnchor,
  ): void => {
    const currentRows = rowsRef.current;
    const anchorIndex = currentRows.findIndex(
      (row) => row.id === anchor.providerNodeId,
    );
    if (currentRows.length > VIRTUALIZATION_THRESHOLD && anchorIndex >= 0) {
      virtualizerRef.current.scrollToIndex(anchorIndex, { align: "start" });
    }

    let checkedFrames = 0;
    let stableFrames = 0;

    const scheduleRead = (): void => {
      requestAnimationFrame(() => {
        checkedFrames += 1;
        const viewport = viewportRef.current;
        if (!viewport) {
          stableFrames = 0;
          if (checkedFrames < MAX_ANCHOR_STABILIZATION_FRAMES) scheduleRead();
          return;
        }
        const rowElements = viewport.querySelectorAll<HTMLLIElement>(
          "li[data-provider-node-id]",
        );
        const anchoredRow = Array.from(rowElements).find(
          (row) => row.dataset.providerNodeId === anchor.providerNodeId,
        );
        if (!anchoredRow) {
          stableFrames = 0;
          if (checkedFrames < MAX_ANCHOR_STABILIZATION_FRAMES) scheduleRead();
          return;
        }

        const viewportTop = viewport.getBoundingClientRect().top;
        const anchoredRowTop = anchoredRow.getBoundingClientRect().top;
        const offsetDelta = anchoredRowTop - viewportTop - anchor.offsetTop;
        if (Math.abs(offsetDelta) > ANCHOR_DRIFT_TOLERANCE) {
          stableFrames = 0;
          requestAnimationFrame(() => {
            if (viewportRef.current === viewport)
              viewport.scrollTop += offsetDelta;
            if (checkedFrames < MAX_ANCHOR_STABILIZATION_FRAMES) scheduleRead();
          });
          return;
        } else {
          stableFrames += 1;
        }

        if (
          checkedFrames < MAX_ANCHOR_STABILIZATION_FRAMES &&
          stableFrames < REQUIRED_STABLE_ANCHOR_FRAMES
        ) {
          scheduleRead();
        }
      });
    };

    scheduleRead();
  };

  return async (): Promise<void> => {
    if (!onLoadOlder) return;
    const anchor = capturePrependAnchor();
    await onLoadOlder(anchor);
    if (anchor) restorePrependAnchor(anchor);
  };
}

function PullRequestTimelineComponent({
  items,
  repository,
  onShowInCode,
  onReply,
  hasMoreOlder = false,
  hasMoreNewer = false,
  boundedData = null,
  stale = false,
  initialLoading = false,
  initialFailed = false,
  loadingOlder = false,
  loadingNewer = false,
  onLoadOlder,
  onLoadNewer,
  scrollToEnd = NO_SCROLL_REQUEST,
}: PullRequestTimelineProps) {
  const { viewportRef, rows, virtualized, virtualizer } =
    useTimelineVirtualization(items);
  useTimelineScrollToEnd(scrollToEnd, viewportRef, rows.length);
  const handleLoadOlder = useTimelinePrependLoader({
    viewportRef,
    rows,
    virtualizer,
    onLoadOlder,
  });

  return (
    <section
      aria-label="Pull request Timeline"
      className="flex min-h-0 flex-1 flex-col bg-background"
    >
      <TimelineStaleNotice stale={stale} />
      <TimelineOlderActivityControl
        hasMoreOlder={hasMoreOlder}
        loadingOlder={loadingOlder}
        onLoadOlder={onLoadOlder}
        onLoad={handleLoadOlder}
      />

      <ScrollArea
        className="min-h-0 flex-1"
        viewportRef={viewportRef}
        viewportProps={{ "aria-label": "Pull request Timeline viewport" }}
      >
        <TimelineList
          rows={rows}
          virtualized={virtualized}
          virtualizer={virtualizer}
          initialLoading={initialLoading}
          initialFailed={initialFailed}
          repository={repository}
          onShowInCode={onShowInCode}
          onReply={onReply}
        />
      </ScrollArea>

      <TimelineNewerActivityNotice
        hasMoreNewer={hasMoreNewer}
        loadingNewer={loadingNewer}
        onLoadNewer={onLoadNewer}
      />
      <TimelineBoundedDataNotice boundedData={boundedData} />
    </section>
  );
}

/**
 * Pull request activity, oldest first, so the newest event sits just above the comment box. Commits by one
 * author read as one push, a run of low-signal events as one counted row, and a GitHub-hidden comment as a
 * folded row; the list is virtualized once it passes thirty rows.
 */
export const PullRequestTimeline = memo(PullRequestTimelineComponent);

PullRequestTimeline.displayName = "PullRequestTimeline";
