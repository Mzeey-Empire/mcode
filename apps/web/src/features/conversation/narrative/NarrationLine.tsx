import { type ReactNode } from "react";
import { committedStreamingText } from "./streaming-blocks";
import { useSubagentThreadId } from "./subagent-provider";
import { useSentenceFades } from "./useSentenceFades";

/** Flattens narration markdown into plain text. */
export function narrationLineText(text: string): string {
  return text
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/gm, "")
    .replace(/\*\*|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Flattens narration markdown, keeping a blank line between paragraphs so each can be revealed in turn. */
function narrationParagraphs(text: string): string {
  return text.split(/\r?\n[ \t]*\r?\n/).map(narrationLineText).filter(Boolean).join("\n\n");
}

interface NarrationLineProps {
  /** The agent's own account of what it is doing, as it wrote it. */
  text: string;
  /** True while text still arrives. */
  isStreaming: boolean;
}

function useRevealedNarration(text: string, isStreaming: boolean) {
  const full = narrationParagraphs(isStreaming ? committedStreamingText(text).committed : text);
  const { text: shown, fades, finish } = useSentenceFades(full ? `${full} ` : "", isStreaming, { threadId: useSubagentThreadId() });
  const line = full.slice(0, shown.length);
  const revealed: ReactNode[] = [];
  let cursor = 0;
  for (const range of fades) {
    revealed.push(line.slice(cursor, range.start));
    revealed.push(<span key={range.start} className="animate-sentence-fade" style={{ animationDelay: `-${Math.max(0, Date.now() - range.startedAt)}ms` }}>{line.slice(range.start, range.end)}</span>);
    cursor = range.end;
  }
  revealed.push(line.slice(cursor));
  return { revealed, finish };
}

/** The agent's narration, always shown in full with wrapping. */
export function NarrationLine({ text, isStreaming }: NarrationLineProps) {
  const { revealed, finish } = useRevealedNarration(text, isStreaming);

  return (
    <div className="min-w-0 max-w-full break-words text-body-small text-ink" onClick={finish}>
      {revealed}
    </div>
  );
}
