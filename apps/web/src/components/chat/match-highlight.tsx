import { Fragment, type ReactNode } from "react";
import { descriptionPositions, fileNameStart, fileStemEnd, fuzzyMatch, type FuzzyQuery } from "@/lib/fuzzy-match";
import type { MentionSuggestion } from "./useFileAutocomplete";

/**
 * The indices in `label` of the letters the menu matched for `query`, or an empty list. The caller passes the label as
 * the row shows it, so a typo, initials or a prefix the row adds ("@" on a plugin) still line up with what is drawn.
 */
export function labelPositions(query: FuzzyQuery | null, label: string): readonly number[] {
  return query ? (fuzzyMatch(query, label)?.positions ?? NO_POSITIONS) : NO_POSITIONS;
}

const NO_POSITIONS: readonly number[] = [];

/** The indices of the matched letters in a row's name and, when it matched there, in its description. */
export interface RowPositions {
  readonly name: readonly number[];
  readonly description: readonly number[];
}

const NO_ROW_POSITIONS: RowPositions = { name: NO_POSITIONS, description: NO_POSITIONS };

const ascending = (positions: readonly number[]): number[] => [...new Set(positions)].sort((left, right) => left - right);

/**
 * Each word of `query` as a query of its own, so a word can be placed where it matched best: a row answers different
 * words in different fields, and a text matched by the whole query only shows the words it holds itself.
 */
function eachWord(query: FuzzyQuery): FuzzyQuery[] {
  return query.words.map((word) => ({ words: [word], typos: query.typos }));
}

/**
 * The matched letters of every word of `query` in a row's `label` as drawn, and for a word the label does not hold,
 * in its `description`. A word the name answers is not set again in the description, which the menu only reads for
 * a word the name does not answer.
 */
export function rowPositions(query: FuzzyQuery | null, label: string, description?: string): RowPositions {
  if (!query) return NO_ROW_POSITIONS;
  const name: number[] = [];
  const described: number[] = [];
  for (const word of eachWord(query)) {
    const match = fuzzyMatch(word, label);
    if (match) name.push(...match.positions);
    else if (description) described.push(...descriptionPositions(word, description));
  }
  return { name: ascending(name), description: ascending(described) };
}

/**
 * The matched letters in what a mention row shows: the path for a file, the label and description for an agent, the
 * label for a plugin. Each word of a file is set where it matched first: in the file name without extension, in the
 * name, or in the whole path, so the bold letters sit in the file name when they can, even where the menu ranked the
 * row by a stronger match elsewhere.
 */
export function mentionPositions(query: FuzzyQuery | null, item: MentionSuggestion): RowPositions {
  if (!query) return NO_ROW_POSITIONS;
  if (item.kind === "agent") return rowPositions(query, item.label, item.description);
  if (item.kind === "plugin") return rowPositions(query, item.label);
  const path = item.path;
  const nameStart = fileNameStart(path);
  const stemEnd = fileStemEnd(path, nameStart);
  const letters: number[] = [];
  for (const word of eachWord(query)) {
    const byStem = fuzzyMatch(word, path.slice(nameStart, stemEnd));
    if (byStem) {
      letters.push(...byStem.positions.map((position) => position + nameStart));
      continue;
    }
    const byName = stemEnd < path.length ? fuzzyMatch(word, path.slice(nameStart)) : null;
    if (byName) letters.push(...byName.positions.map((position) => position + nameStart));
    else letters.push(...(fuzzyMatch(word, path)?.positions ?? NO_POSITIONS));
  }
  return { name: ascending(letters), description: NO_POSITIONS };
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
