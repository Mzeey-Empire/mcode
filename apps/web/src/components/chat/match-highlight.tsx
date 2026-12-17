import { Fragment, type ReactNode } from "react";
import { fuzzyMatch, type FuzzyQuery } from "@/lib/fuzzy-match";
import type { MentionSuggestion } from "./useFileAutocomplete";

/**
 * The indices in `label` of the letters the menu matched for `query`, or an empty list. The caller passes the label as
 * the row shows it, so a typo, initials or a prefix the row adds ("@" on a plugin) still line up with what is drawn.
 */
export function labelPositions(query: FuzzyQuery | null, label: string): readonly number[] {
  return query ? (fuzzyMatch(query, label)?.positions ?? NO_POSITIONS) : NO_POSITIONS;
}

const NO_POSITIONS: readonly number[] = [];

/**
 * The indices of the matched letters in what a mention row shows: the path for a file, the label for an agent or a
 * plugin. A file is read by its name without extension, then its name, then its whole path, the order the menu ranks
 * them in, so the bold letters are the ones that made the row match.
 */
export function mentionPositions(query: FuzzyQuery | null, item: MentionSuggestion): readonly number[] {
  if (!query) return NO_POSITIONS;
  if (item.kind !== "file") return labelPositions(query, item.label);
  const path = item.path;
  const nameStart = path.lastIndexOf("/") + 1;
  const name = path.slice(nameStart);
  const dot = name.lastIndexOf(".");
  // A leading dot belongs to the name (".gitignore"), so only a later one starts an extension.
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const byStem = fuzzyMatch(query, stem);
  if (byStem) return byStem.positions.map((position) => position + nameStart);
  const byName = dot > 0 ? fuzzyMatch(query, name) : null;
  if (byName) return byName.positions.map((position) => position + nameStart);
  return fuzzyMatch(query, path)?.positions ?? NO_POSITIONS;
}

/** The [start, end) ranges of `text` covered by `positions` (ascending, shifted by `offset`), neighbours joined. */
function runsOf(positions: readonly number[], offset: number, length: number): [number, number][] {
  const runs: [number, number][] = [];
  for (const position of positions) {
    const at = position - offset;
    if (at < 0 || at >= length) continue;
    const last = runs.at(-1);
    if (last && last[1] === at) last[1] = at + 1;
    else runs.push([at, at + 1]);
  }
  return runs;
}

/**
 * `text` with the letters at `positions` (ascending indices into `text`) in semibold, one element per run of
 * neighbours. `offset` is where `text` starts in the string the positions index, for a row split in two parts.
 */
export function HighlightedText({
  text,
  positions,
  offset = 0,
}: {
  text: string;
  positions: readonly number[];
  offset?: number;
}): ReactNode {
  const runs = runsOf(positions, offset, text.length);
  if (runs.length === 0) return text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const [start, end] of runs) {
    parts.push(text.slice(cursor, start), <b key={start} className="font-semibold">{text.slice(start, end)}</b>);
    cursor = end;
  }
  parts.push(text.slice(cursor));
  return parts.map((part, at) => <Fragment key={at}>{part}</Fragment>);
}
