import { useEffect, useState } from "react";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { completedSentenceEnds } from "./streaming-blocks";

/** A sentence's source range and its original animation start. */
export interface SentenceFade {
  start: number;
  end: number;
  startedAt: number;
}

function newSentenceFades(content: string, start: number): SentenceFade[] {
  const added: SentenceFade[] = [];
  for (const end of completedSentenceEnds(content)) {
    if (end <= start) continue;
    let sentenceEnd = end;
    while (sentenceEnd > start && /\s/.test(content[sentenceEnd - 1] ?? "")) sentenceEnd -= 1;
    const previousEnd = start;
    for (const boundary of content.slice(start, sentenceEnd).matchAll(/\r?\n[ \t]*\r?\n/g)) {
      start = previousEnd + boundary.index + boundary[0].length;
    }
    added.push({ start, end, startedAt: Date.now() });
    start = end;
  }
  return added;
}

// Closing releases the text held back as unfinished, so it fades in with the sentences before it.
function closingFades(content: string, start: number): SentenceFade[] {
  const added = newSentenceFades(content, start);
  const from = added.at(-1)?.end ?? start;
  const tailStart = from + (content.slice(from).length - content.slice(from).trimStart().length);
  if (tailStart >= content.trimEnd().length) return added;
  return [...added, { start: tailStart, end: content.length, startedAt: Date.now() }];
}

interface FadeState {
  text: string;
  ranges: SentenceFade[];
  live: boolean;
}

function nextFadeState(state: FadeState, content: string, isStreaming: boolean, animate: boolean): FadeState {
  const continues = content.startsWith(state.text);
  const start = continues ? state.text.length : content.length;
  const ranges = continues ? state.ranges : [];
  const fades = isStreaming ? newSentenceFades : closingFades;
  const added = animate ? fades(content, start) : [];
  return { text: content, ranges: [...ranges, ...added], live: state.live || isStreaming };
}

/**
 * Tracks only newly revealed sentences, preserving their clocks across repaints.
 *
 * Text that streamed while this row was mounted keeps its fades when it closes: providers often send a
 * chunk whole and close it a moment later, and dropping the fade then made the chunk pop in. Text that
 * mounts already settled, such as history, never fades.
 */
export function useSentenceFades(content: string, isStreaming: boolean): readonly SentenceFade[] {
  const reducedMotion = usePrefersReducedMotion();
  const [state, setState] = useState<FadeState>({ text: "", ranges: [], live: false });
  const live = state.live || isStreaming;
  if (state.text !== content || state.live !== live) setState(nextFadeState(state, content, isStreaming, live && !reducedMotion));
  useEffect(() => {
    if (!live || reducedMotion || !state.ranges.length) return;
    const remaining = Math.max(0, Math.min(...state.ranges.map((range) => range.startedAt + 280 - Date.now())));
    const timer = window.setTimeout(() => {
      setState((current) => ({ ...current, ranges: current.ranges.filter((range) => range.startedAt + 280 > Date.now()) }));
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [state.ranges, live, reducedMotion]);
  return live && !reducedMotion ? state.ranges : [];
}
