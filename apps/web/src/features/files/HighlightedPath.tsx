import type { ReactNode } from "react";

/** Props for {@link HighlightedPath}. */
export interface HighlightedPathProps {
  readonly text: string;
  /** Start of the slice of `text` to show. */
  readonly from: number;
  /** End of the slice of `text` to show, exclusive. */
  readonly to: number;
  /** Indices into `text` of the characters a search matched,. */
  readonly matches: readonly number[];
}

/** A slice of a path with the characters a file search matched set apart in the ink colour. */
export function HighlightedPath({ text, from, to, matches }: HighlightedPathProps) {
  const matched = new Set(matches);
  const parts: ReactNode[] = [];
  let runStart = from;
  for (let index = from; index <= to; index += 1) {
    const boundary = index === to || matched.has(index) !== matched.has(runStart);
    if (!boundary) continue;
    const slice = text.slice(runStart, index);
    parts.push(matched.has(runStart) ? <mark key={runStart} className="bg-transparent font-medium text-ink">{slice}</mark> : slice);
    runStart = index;
  }
  return <>{parts}</>;
}
