import { createContext, useCallback, useContext, useEffect, useMemo, useRef, type ReactNode, type RefObject } from "react";

/** The identity shared by every row of one hunk, so those rows scroll sideways together. */
export function hunkKeyOf(row: { path: string; hunkIndex: number }): string {
  return `${row.path}\u0000${row.hunkIndex}`;
}

/** Sideways scroll shared by the rows of one hunk. Rows are virtualized, so the offset outlives any one row. */
export interface HunkScrollSync {
  /** A row mounted: give it the hunk's offset and set its fade. */
  attach: (hunkKey: string, node: HTMLElement) => void;
  /** A row scrolled: carry its offset to every other mounted row of the hunk and refresh each fade. */
  scrolled: (hunkKey: string, node: HTMLElement) => void;
  /** The viewport changed width: every fade may have changed. */
  refreshAll: () => void;
}

const HunkScrollSyncContext = createContext<HunkScrollSync | null>(null);

/** Provides the hunk scroll sync to the rows of one diff. */
export const HunkScrollSyncProvider = HunkScrollSyncContext.Provider;

function atEnd(node: HTMLElement): boolean {
  // One pixel of slack: scrollLeft is fractional on scaled displays and would otherwise never read as the end.
  return node.scrollLeft + node.clientWidth >= node.scrollWidth - 1;
}

function markEnd(node: HTMLElement): void {
  node.dataset.atEnd = String(atEnd(node));
}

function scrollersOf(root: HTMLElement | null, hunkKey?: string): HTMLElement[] {
  if (!root) return [];
  const all = Array.from(root.querySelectorAll<HTMLElement>("[data-hunk-scroller]"));
  return hunkKey === undefined ? all : all.filter((node) => node.dataset.hunkScroller === hunkKey);
}

/**
 * Keeps the rows of one hunk at the same sideways offset. Each row scrolls its own long line, so a hunk reads as one
 * block that moves together, and the page itself never scrolls sideways: thread boxes and file headers stay put.
 */
export function useHunkScrollSync(viewportRef: RefObject<HTMLElement | null>): HunkScrollSync {
  const offsets = useRef(new Map<string, number>());
  const attach = useCallback((hunkKey: string, node: HTMLElement) => {
    const offset = offsets.current.get(hunkKey) ?? 0;
    if (node.scrollLeft !== offset) node.scrollLeft = offset;
    markEnd(node);
  }, []);
  const scrolled = useCallback(
    (hunkKey: string, node: HTMLElement) => {
      const offset = node.scrollLeft;
      offsets.current.set(hunkKey, offset);
      for (const other of scrollersOf(viewportRef.current, hunkKey)) {
        if (other !== node && other.scrollLeft !== offset) other.scrollLeft = offset;
        markEnd(other);
      }
    },
    [viewportRef],
  );
  const refreshAll = useCallback(() => {
    for (const node of scrollersOf(viewportRef.current)) markEnd(node);
  }, [viewportRef]);
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(refreshAll);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [refreshAll, viewportRef]);
  return useMemo(() => ({ attach, scrolled, refreshAll }), [attach, scrolled, refreshAll]);
}

/**
 * The scrolling code area of one diff row. It scrolls with its hunk's other rows, hides its own scrollbar, and fades
 * its right edge until the longest line has been scrolled into view.
 */
export function HunkScroller({ hunkKey, children }: { hunkKey: string; children: ReactNode }) {
  const sync = useContext(HunkScrollSyncContext);
  const ref = useCallback(
    (node: HTMLDivElement | null) => {
      if (node) sync?.attach(hunkKey, node);
    },
    [hunkKey, sync],
  );
  return (
    <div
      ref={ref}
      tabIndex={-1}
      data-hunk-scroller={hunkKey}
      className="pr-hunk-scroller min-w-0 flex-1 overflow-x-auto"
      onScroll={(event) => sync?.scrolled(hunkKey, event.currentTarget)}
    >
      {children}
    </div>
  );
}
