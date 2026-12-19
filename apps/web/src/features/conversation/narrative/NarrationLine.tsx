import { committedStreamingText } from "./streaming-blocks";
import { useSubagentThreadId } from "./subagent-provider";
import { BLOCK_REVEAL_CLASS } from "./block-reveal-markdown";
import { useBlockReveal } from "./useBlockReveal";

/** Flattens narration markdown into plain text. */
export function narrationLineText(text: string): string {
  return text
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/gm, "")
    .replace(/\*\*|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Flattens narration markdown, one plain line per paragraph, so each can be revealed in turn. */
function narrationParagraphs(text: string): string[] {
  return text.split(/\r?\n[ \t]*\r?\n/).map(narrationLineText).filter(Boolean);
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
  const paragraphs = narrationParagraphs(isStreaming ? committedStreamingText(text).committed : text);
  // Blank lines between the paragraphs are what make each one a block.
  const { shown, entering, finish } = useBlockReveal(paragraphs.join("\n\n"), isStreaming, { threadId: useSubagentThreadId(), revealKey });
  const revealed = paragraphs.slice(0, shown).map((paragraph, index) => {
    const entrance = entering.find((block) => block.index === index);
    return (
      <div key={index} className={entrance ? BLOCK_REVEAL_CLASS : undefined} style={entrance && entrance.delayMs < 0 ? { animationDelay: `${entrance.delayMs}ms` } : undefined}>
        {paragraph}
      </div>
    );
  });
  return { revealed, finish };
}

/** The agent's narration, always shown in full with wrapping. */
export function NarrationLine({ text, isStreaming, revealKey }: NarrationLineProps) {
  const { revealed, finish } = useRevealedNarration(text, isStreaming, revealKey);

  return (
    <div className="min-w-0 max-w-full break-words text-prose text-ink" onClick={finish}>
      {revealed}
    </div>
  );
}
