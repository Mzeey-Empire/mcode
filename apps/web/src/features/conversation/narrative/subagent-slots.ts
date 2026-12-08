import type { SubagentRosterEntry, SubagentStatus } from "@mcode/contracts/models/subagent-roster";
import type { SubagentTileView } from "./SubagentTile";

/** One subagent of a turn: the tile it draws and where it sits in the thread's roster. */
export interface SubagentSlot {
  /** Stable across renders, so React keeps the tile when the roster reorders. */
  readonly key: string;
  readonly view: SubagentTileView;
  /** Position in the roster, which breaks ties between agents that started together. Pending tiles have none. */
  readonly rosterIndex: number | undefined;
}

/** The tiles a group shows, and the agents its "+N" tile stands for. */
export interface SubagentSlotLayout {
  readonly visible: readonly SubagentSlot[];
  readonly hidden: readonly SubagentSlot[];
}

/** Tiles shown without a "+N" tile; past this the last slot holds the rest. */
export const MAX_SUBAGENT_TILES = 6;

function entryOf(slot: SubagentSlot): SubagentRosterEntry | undefined {
  return slot.view.kind === "resolved" ? slot.view.entry : undefined;
}

function needsAttention(slot: SubagentSlot): boolean {
  const status = entryOf(slot)?.status;
  return status === "needs-you" || status === "failed";
}

/** Start order: earliest first, roster order on a tie, and an agent the roster has not reported yet last. */
function compareStart(left: SubagentSlot, right: SubagentSlot): number {
  const a = entryOf(left);
  const b = entryOf(right);
  if (!a || !b) return a ? -1 : b ? 1 : 0;
  return Date.parse(a.startedAt) - Date.parse(b.startedAt) || (left.rosterIndex ?? 0) - (right.rosterIndex ?? 0);
}

/** Sorts slots by when their agents started. The sort is stable, so pending tiles keep the turn's order. */
export function sortByStart(slots: readonly SubagentSlot[]): SubagentSlot[] {
  return [...slots].sort(compareStart);
}

/**
 * Chooses which tiles stay visible. Up to {@link MAX_SUBAGENT_TILES} all show. Past that, five show
 * and a "+N" tile holds the rest, except that a hidden agent that needs the user or failed takes the
 * slot of the latest-started ordinary tile, since those two must never hide behind a count.
 */
export function layoutSubagentSlots(slots: readonly SubagentSlot[]): SubagentSlotLayout {
  const ordered = sortByStart(slots);
  if (ordered.length <= MAX_SUBAGENT_TILES) return { visible: ordered, hidden: [] };
  const visible = ordered.slice(0, MAX_SUBAGENT_TILES - 1);
  const hidden = ordered.slice(MAX_SUBAGENT_TILES - 1);
  for (const slot of hidden.filter(needsAttention)) {
    const demoted = visible.map((shown) => !needsAttention(shown)).lastIndexOf(true);
    if (demoted < 0) break;
    hidden[hidden.indexOf(slot)] = visible[demoted]!;
    visible[demoted] = slot;
  }
  return { visible: sortByStart(visible), hidden: sortByStart(hidden) };
}

const MORE_PARTS: readonly (readonly [string, ReadonlySet<SubagentStatus>])[] = [
  ["working", new Set<SubagentStatus>(["setting-up", "running", "needs-you"])],
  ["failed", new Set<SubagentStatus>(["failed"])],
  ["stopped", new Set<SubagentStatus>(["stopped"])],
  ["finished", new Set<SubagentStatus>(["finished"])],
];

/** The "+N" tile's words, such as "+2 working, 1 finished": what the hidden agents are doing, nonzero parts only. */
export function hiddenSummary(hidden: readonly SubagentSlot[]): string {
  const statuses = hidden.flatMap((slot) => entryOf(slot)?.status ?? []);
  // An agent the roster has not reported is on its way up, so it counts as working.
  const pending = hidden.length - statuses.length;
  const parts = MORE_PARTS.flatMap(([word, members], index) => {
    const count = statuses.filter((status) => members.has(status)).length + (index === 0 ? pending : 0);
    return count > 0 ? [`${count} ${word}`] : [];
  });
  return parts.length > 0 ? `+${parts.join(", ")}` : "";
}
