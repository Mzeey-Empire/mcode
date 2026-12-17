import { type ReactNode } from "react";
import { TURN_PROSE_MEASURE_CLASS } from "./narrative-layout";
import { cn } from "@/lib/utils";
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

/**
 * Flattens narration markdown, keeping a blank line between paragraphs so each can be revealed in turn. Each
 * paragraph ends in the space that completes its last sentence, so appending a paragraph only appends text.
 */
function narrationParagraphs(text: string): string {
  return text.split(/\r?\n[ \t]*\r?\n/).map(narrationLineText).filter(Boolean).map((paragraph) => `${paragraph} `).join("\n\n");
}

interface NarrationLineProps {
  /** The agent's own account of what it is doing, as it wrote it. */
  text: string;
  /** True while text still arrives. */
  isStreaming: boolean;
  /** Identifies this narration among the thread's reveals, so another narration never continues its progress. */
  revealKey?: string;
}

function useRevealedNarration(text: string, isStreaming: boolean, revealKey: string | undefined) {
  const full = narrationParagraphs(isStreaming ? committedStreamingText(text).committed : text);
  const { text: shown, fades, finish } = useSentenceFades(full, isStreaming, { threadId: useSubagentThreadId(), revealKey });
  // The space that ends each paragraph is there for sentence detection, not for display.
  const line = full.slice(0, shown.length).trimEnd();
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
export function NarrationLine({ text, isStreaming, revealKey }: NarrationLineProps) {
  const { revealed, finish } = useRevealedNarration(text, isStreaming, revealKey);

  return (
    <div className={cn("min-w-0 max-w-full break-words text-prose text-ink", TURN_PROSE_MEASURE_CLASS)} onClick={finish}>
      {revealed}
    </div>
  );
}
