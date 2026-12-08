import { type ReactNode } from "react";
import { committedStreamingText } from "./streaming-blocks";
import { useSentenceFades } from "./useSentenceFades";

/** Flattens narration markdown into plain text. */
export function narrationLineText(text: string): string {
  return text
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/gm, "")
    .replace(/\*\*|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

interface NarrationLineProps {
  /** The agent's own account of what it is doing, as it wrote it. */
  text: string;
  /** True while text still arrives. */
  isStreaming: boolean;
}

function useRevealedNarration(text: string, isStreaming: boolean) {
  const line = narrationLineText(isStreaming ? committedStreamingText(text).committed : text);
  const fades = useSentenceFades(line ? `${line} ` : "", isStreaming);
  const revealed: ReactNode[] = [];
  let cursor = 0;
  for (const range of fades) {
    revealed.push(line.slice(cursor, range.start));
    revealed.push(<span key={range.start} className="animate-sentence-fade" style={{ animationDelay: `-${Math.max(0, Date.now() - range.startedAt)}ms` }}>{line.slice(range.start, range.end)}</span>);
    cursor = range.end;
  }
  revealed.push(line.slice(cursor));
  return revealed;
}

/** The agent's narration, always shown in full with wrapping. */
export function NarrationLine({ text, isStreaming }: NarrationLineProps) {
  const revealed = useRevealedNarration(text, isStreaming);

  return (
    <div className="min-w-0 max-w-full break-words text-body-small text-ink">
      {revealed}
    </div>
  );
}
