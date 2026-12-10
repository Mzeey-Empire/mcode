import { useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { useIsClipped } from "@/hooks/useIsClipped";
import { cn } from "@/lib/utils";
import { committedStreamingText } from "./streaming-blocks";
import { useSentenceFades } from "./useSentenceFades";

/** Flattens narration markdown into the single line its row shows. */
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
  /** True while text still arrives; a streaming line is never clickable. */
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
  return { line, revealed };
}

/**
 * One line of the agent's narration. It fades at the right edge instead of wrapping. Once it settles, a
 * line that is clipped shows a chevron on hover or focus, and a click wraps the full text. A line that
 * fits is plain text with nothing to click.
 */
export function NarrationLine({ text, isStreaming }: NarrationLineProps) {
  const { line, revealed } = useRevealedNarration(text, isStreaming);
  const { ref, clipped } = useIsClipped<HTMLDivElement>(line);
  const [wrapped, setWrapped] = useState(false);
  // Wrapping removes the clip, so an opened line stays toggleable by its own state.
  const canWrap = !isStreaming && (clipped || wrapped);
  const toggle = () => setWrapped((current) => !current);

  return (
    <div className="group/narration flex min-w-0 max-w-full items-start gap-1.5 text-body-small text-ink">
      {/* The click is a pointer convenience; the chevron button is the keyboard and screen reader control. */}
      <div
        ref={ref}
        onClick={canWrap ? toggle : undefined}
        className={cn("min-w-0 flex-1", wrapped ? "break-words" : "whitespace-nowrap text-fade", canWrap && "cursor-pointer")}
      >
        {revealed}
      </div>
      {canWrap ? (
        <button
          type="button"
          onClick={toggle}
          aria-expanded={wrapped}
          aria-label={wrapped ? "Show one line of narration" : "Show full narration"}
          className="flex h-5 shrink-0 items-center opacity-0 outline-none focus-visible:opacity-100 group-hover/narration:opacity-100 aria-expanded:opacity-100"
        >
          <ChevronRight
            className={cn("size-3.5 text-muted transition-transform duration-(--duration-standard) ease-(--ease-standard) motion-reduce:transition-none", wrapped && "rotate-90")}
            aria-hidden="true"
          />
        </button>
      ) : null}
    </div>
  );
}
