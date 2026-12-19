import { blockEnds, committedStreamingText } from "./streaming-blocks";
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

interface NarrationLineProps {
  /** The agent's own account of what it is doing, as it wrote it. */
  text: string;
  /** True while text still arrives. */
  isStreaming: boolean;
  /** Identifies this narration among the thread's reveals, so another narration never continues its progress. */
  revealKey?: string;
  /** The line shows a narration read back from the thread's records, which is history however late it loaded. */
  saved?: boolean;
}

/** The raw text up to each block end, flattened to one plain line per block, so each can be revealed in turn. */
function narrationParagraphs(text: string): string[] {
  const paragraphs: string[] = [];
  let start = 0;
  for (const end of blockEnds(text)) {
    const paragraph = narrationLineText(text.slice(start, end));
    if (paragraph !== "") paragraphs.push(paragraph);
    start = end;
  }
  return paragraphs;
}

/**
 * Where each paragraph ends in the flattened text, which joins them with one blank line. They hold no newline of
 * their own, so this splits the text the way narrationParagraphs built it and re-reads no Markdown.
 */
function paragraphEnds(joined: string): number[] {
  if (joined === "") return [];
  const ends: number[] = [];
  let end = 0;
  for (const paragraph of joined.split("\n\n")) {
    end += paragraph.length;
    ends.push(end);
    end += "\n\n".length;
  }
  return ends;
}

function useRevealedNarration(text: string, isStreaming: boolean, revealKey: string | undefined, saved: boolean | undefined) {
  const paragraphs = narrationParagraphs(isStreaming ? committedStreamingText(text).committed : text);
  const { shown, entering, finish } = useBlockReveal(paragraphs.join("\n\n"), isStreaming, { threadId: useSubagentThreadId(), revealKey, saved }, paragraphEnds);
  const revealed = paragraphs.slice(0, shown).map((paragraph, index) => {
    const entrance = entering.find((block) => block.index === index);
    return (
      <div key={index} className={entrance ? BLOCK_REVEAL_CLASS : undefined} style={entrance && entrance.delayMs < 0 ? { animationDelay: `${entrance.delayMs}ms` } : undefined}>
        {paragraph}
      </div>
    );
  });
  return { revealed, finish, empty: shown === 0 };
}

/** The agent's narration, always shown in full with wrapping. */
export function NarrationLine({ text, isStreaming, revealKey, saved }: NarrationLineProps) {
  const { revealed, finish, empty } = useRevealedNarration(text, isStreaming, revealKey, saved);

  // Until a paragraph shows there is nothing to read, so the line takes no space and the transcript row around it drops its padding.
  return (
    <div className="min-w-0 max-w-full break-words text-prose text-ink data-[reveal-empty]:hidden" onClick={finish} data-reveal-empty={empty ? "" : undefined}>
      {revealed}
    </div>
  );
}
