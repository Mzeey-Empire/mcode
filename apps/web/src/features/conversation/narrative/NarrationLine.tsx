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

/** The agent's narration, always shown in full with wrapping. */
export function NarrationLine({ text }: NarrationLineProps) {
  const line = narrationLineText(text);

  return (
    <div className="min-w-0 max-w-full break-words text-body-small text-ink">
      {line}
    </div>
  );
}
