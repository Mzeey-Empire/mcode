import type { MessageListItem } from "./message-list-virtualization";

/** Where a row sits, measured from the top inset's edge of the transcript's scroller. */
export interface RowEdges {
  readonly top: number;
  readonly bottom: number;
}

/** The stretch of the scroller a reader can see: below the pinned prompt band, above the composer's clearance. */
export interface VisibleWindow {
  readonly top: number;
  readonly bottom: number;
}

/**
 * The visible window, measured from the top inset's edge. `bandCover` is how far down the pinned prompt band paints
 * solid, or undefined while no band is up. What the band covers is not in view, so a block it hides reads as off screen.
 */
export function runningWorkWindow({ bandCover, insetGap, visibleHeight }: {
  readonly bandCover: number | undefined;
  /** How far the first row rests below the top inset's edge, which the band's cover already includes. */
  readonly insetGap: number;
  readonly visibleHeight: number;
}): VisibleWindow {
  return { top: bandCover === undefined ? 0 : Math.max(0, bandCover - insetGap), bottom: visibleHeight };
}

/** What the marker says and where it leads. */
export interface RunningWorkMarker {
  /** Members of Still running that have not finished, across every turn. */
  readonly count: number;
  /** The Still running row the marker scrolls to: the newest one that holds running work. */
  readonly rowKey: string;
  /** Which way the row lies from the visible window, for the marker's arrow. */
  readonly direction: "above" | "below";
}

/**
 * A row that shows less than this of itself is not in view. At 200% zoom the held turn leaves only the heading's
 * edge of Still running above the composer, which reads as no work at all, so a sliver does not count.
 */
const MIN_VISIBLE_PX = 40;

function isInView(edges: RowEdges, window: VisibleWindow): boolean {
  const overlap = Math.min(edges.bottom, window.bottom) - Math.max(edges.top, window.top);
  return overlap >= Math.min(MIN_VISIBLE_PX, edges.bottom - edges.top);
}

/**
 * Which side of the window a row that is out of view lies on. A row can be out of view while its edge still overlaps
 * the window (a sliver of it shows), so comparing one edge to the window's edge reads such a row as lying on the far
 * side. The side the row's middle falls on is the side most of it is.
 */
function lies(edges: RowEdges, window: VisibleWindow): "above" | "below" {
  return edges.top + edges.bottom < window.top + window.bottom ? "above" : "below";
}

/**
 * The marker a reader needs when background work still runs and no Still running row that holds it is in view.
 * A turn held under the pinned prompt, or a reader who scrolled on, can leave the block off screen while the chat
 * looks finished. Returns null when nothing runs (a finished row waiting to leave does not count), or when a
 * row with running work is in view, since that row already says so.
 */
export function runningWorkMarker({ items, edgesOf, window }: {
  readonly items: readonly MessageListItem[];
  readonly edgesOf: (key: string) => RowEdges | undefined;
  readonly window: VisibleWindow;
}): RunningWorkMarker | null {
  let count = 0;
  const rows: { readonly key: string; readonly edges: RowEdges }[] = [];
  for (const item of items) {
    if (item.type !== "still-running") continue;
    const running = item.members.filter((member) => member.finishedAt === undefined).length;
    if (running === 0) continue;
    count += running;
    const edges = edgesOf(item.key);
    if (edges) rows.push({ key: item.key, edges });
  }
  const target = rows.at(-1);
  if (count === 0 || !target || rows.some((row) => isInView(row.edges, window))) return null;
  return { count, rowKey: target.key, direction: lies(target.edges, window) };
}

/** Whether two markers say the same thing, so a layout frame that changes nothing renders nothing. */
export function sameRunningWorkMarker(a: RunningWorkMarker | null, b: RunningWorkMarker | null): boolean {
  return a === b || (a !== null && b !== null && a.count === b.count && a.rowKey === b.rowKey && a.direction === b.direction);
}
