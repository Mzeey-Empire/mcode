/**
 * Module-scoped per-thread scrollTop memory used by MessageList to restore
 * scroll position when returning to a thread. Lives outside React so it
 * survives MessageList re-renders without coupling to component state.
 *
 * Entries are not bounded — the message LRU cache governs lifecycle of
 * cached threads, and {@link forgetScrollTop} is called when a thread is
 * deleted or evicted.
 */
/** Saved viewport posture for one thread transcript. */
export interface ThreadScrollPosition {
  scrollTop: number;
  atTail: boolean;
  anchorMessageId?: string;
  anchorTop?: number;
  rowAnchor?: { key: string; offset: number };
  expandedGroups?: ReadonlySet<string>;
}

const positions = new Map<string, ThreadScrollPosition>();
const EXPANDED_GROUPS_STORAGE_KEY = "mcode-transcript-expanded-groups";

function readExpandedGroups(): Map<string, string[]> {
  try {
    const parsed: unknown = JSON.parse(sessionStorage.getItem(EXPANDED_GROUPS_STORAGE_KEY) ?? "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return new Map();
    const groups = new Map<string, string[]>();
    for (const [threadId, value] of Object.entries(parsed)) {
      if (Array.isArray(value) && value.every((key: unknown): key is string => typeof key === "string")) {
        groups.set(threadId, value);
      }
    }
    return new Map([...groups].slice(-50));
  } catch {
    // Reload restoration is optional when browser storage is unavailable or corrupt.
    return new Map();
  }
}

function writeExpandedGroups(groups: Map<string, string[]>): void {
  try {
    sessionStorage.setItem(EXPANDED_GROUPS_STORAGE_KEY, JSON.stringify(Object.fromEntries([...groups].slice(-50))));
  } catch {
    // Storage limits must not prevent opening output in the current viewport.
  }
}

/** Persist the latest scrollTop for a thread. Ignores non-finite/negative values. */
export function rememberScrollTop(
  threadId: string,
  scrollTop: number,
  atTail = false,
  anchor?: { messageId: string; top: number },
  rowAnchor?: { key: string; offset: number },
  expandedGroups?: ReadonlySet<string>,
): void {
  if (!Number.isFinite(scrollTop) || scrollTop < 0) return;
  positions.set(threadId, {
    scrollTop,
    atTail,
    anchorMessageId: anchor?.messageId,
    anchorTop: anchor?.top,
    ...(rowAnchor ? { rowAnchor } : {}),
    ...(expandedGroups ? { expandedGroups } : {}),
  });
  if (expandedGroups) {
    const groups = readExpandedGroups();
    groups.delete(threadId);
    groups.set(threadId, [...expandedGroups]);
    writeExpandedGroups(groups);
  }
}

/** Recall the most recently saved scrollTop for a thread, or undefined. */
export function recallScrollTop(threadId: string): number | undefined {
  return positions.get(threadId)?.scrollTop;
}

/** Recall the full saved viewport posture for a thread, or undefined. */
export function recallScrollPosition(threadId: string): ThreadScrollPosition | undefined {
  const position = positions.get(threadId);
  if (position) return position;
  const expandedGroups = readExpandedGroups().get(threadId);
  return expandedGroups ? { scrollTop: 0, atTail: true, expandedGroups: new Set(expandedGroups) } : undefined;
}

/** Drop the saved scroll position for a thread. */
export function forgetScrollTop(threadId: string): void {
  positions.delete(threadId);
  const groups = readExpandedGroups();
  groups.delete(threadId);
  writeExpandedGroups(groups);
}

/** Drop all saved scroll positions. Used by tests and on full reset. */
export function clearScrollMemory(): void {
  positions.clear();
  writeExpandedGroups(new Map());
}
