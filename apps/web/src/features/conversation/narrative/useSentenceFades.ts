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

/** Tracks only newly revealed sentences, preserving their clocks across repaints. */
export function useSentenceFades(content: string, isStreaming: boolean): readonly SentenceFade[] {
  const reducedMotion = usePrefersReducedMotion();
  const [state, setState] = useState<{ text: string; ranges: SentenceFade[] }>({ text: "", ranges: [] });
  if (state.text !== content) {
    const continues = content.startsWith(state.text);
    const start = continues ? state.text.length : content.length;
    const ranges = continues ? state.ranges : [];
    const added = isStreaming && !reducedMotion ? newSentenceFades(content, start) : [];
    setState({ text: content, ranges: [...ranges, ...added] });
  }
  useEffect(() => {
    if (!isStreaming || reducedMotion || !state.ranges.length) return;
    const remaining = Math.max(0, Math.min(...state.ranges.map((range) => range.startedAt + 280 - Date.now())));
    const timer = window.setTimeout(() => {
      setState((current) => ({ ...current, ranges: current.ranges.filter((range) => range.startedAt + 280 > Date.now()) }));
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [state.ranges, isStreaming, reducedMotion]);
  return isStreaming && !reducedMotion ? state.ranges : [];
}
