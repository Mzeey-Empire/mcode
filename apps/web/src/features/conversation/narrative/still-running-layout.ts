import type { StillRunningMember } from "./outlived-work";

/** Tiles Still running shows without a "+N" tile; past this, one fewer shows and the tile holds the rest. */
export const MAX_STILL_RUNNING_TILES = 4;

/** The tiles drawn, and the ones the "+N" tile stands for. */
export interface StillRunningLayout<T> {
  readonly visible: readonly T[];
  readonly hidden: readonly T[];
}

/**
 * Chooses the tiles. Up to {@link MAX_STILL_RUNNING_TILES} all show. Past that, one fewer shows and a "+N" tile
 * holds the rest, except that a hidden tile that needs the user takes the slot of the latest visible one that does not.
 * `tiles` arrive in arrival order and both halves keep it.
 */
export function layoutStillRunning<T>(tiles: readonly T[], needsYou: (tile: T) => boolean): StillRunningLayout<T> {
  if (tiles.length <= MAX_STILL_RUNNING_TILES) return { visible: tiles, hidden: [] };
  const visible = tiles.slice(0, MAX_STILL_RUNNING_TILES - 1);
  const hidden = tiles.slice(MAX_STILL_RUNNING_TILES - 1);
  for (const tile of hidden.filter(needsYou)) {
    const demoted = visible.map((shown) => !needsYou(shown)).lastIndexOf(true);
    if (demoted < 0) break;
    hidden[hidden.indexOf(tile)] = visible[demoted]!;
    visible[demoted] = tile;
  }
  const inStartOrder = (a: T, b: T) => tiles.indexOf(a) - tiles.indexOf(b);
  return { visible: visible.sort(inStartOrder), hidden: hidden.sort(inStartOrder) };
}

/** The "+N" tile's words, such as "+2 working, 1 finished". A member that has ended counts as finished. */
export function hiddenWorkSummary(hidden: readonly StillRunningMember[]): string {
  const finished = hidden.filter((member) => member.finishedAt !== undefined).length;
  const parts = [[hidden.length - finished, "working"], [finished, "finished"]] as const;
  const words = parts.filter(([count]) => count > 0).map(([count, word]) => `${count} ${word}`);
  return words.length > 0 ? `+${words.join(", ")}` : "";
}
