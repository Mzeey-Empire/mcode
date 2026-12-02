import { cn } from "@/lib/utils";

/** Props for one suggested change drawn as the lines it removes and the lines it adds. */
export interface PullRequestSuggestedChangeProps {
  /** The lines the comment sits on, when the diff can supply them. Null draws only what the suggestion adds. */
  removed: readonly string[] | null;
  added: readonly string[];
}

function ChangeLine({ marker, text, tone }: { marker: string; text: string; tone: "add" | "remove" }) {
  return (
    <div
      data-suggestion-line={tone}
      className={cn(
        "flex min-w-0 font-code text-xs leading-5",
        tone === "add"
          ? "bg-[var(--diff-add-bg)] text-[var(--diff-add-text)] shadow-[inset_3px_0_var(--diff-add-gutter)]"
          : "bg-[var(--diff-remove-bg)] text-[var(--diff-remove-text)] shadow-[inset_3px_0_var(--diff-remove-gutter)]",
      )}
    >
      <span aria-hidden className="w-6 shrink-0 select-none text-center">
        {marker}
      </span>
      <code className="min-w-0 flex-1 overflow-x-auto whitespace-pre pr-3">{text === "" ? " " : text}</code>
    </div>
  );
}

/**
 * A reviewer's suggested change as removed and added lines. It has no Apply: applying a suggestion writes a commit to
 * the author's branch, which Mcode does not do from this view.
 */
export function PullRequestSuggestedChange({ removed, added }: PullRequestSuggestedChangeProps) {
  return (
    <figure
      aria-label="Suggested change"
      className="mt-2 min-w-0 overflow-hidden rounded-md border border-border"
    >
      <figcaption className="bg-[var(--diff-band)] px-3 py-0.5 text-caption text-muted">Suggested change</figcaption>
      {(removed ?? []).map((line, index) => (
        <ChangeLine key={`remove:${index}`} marker="−" text={line} tone="remove" />
      ))}
      {added.map((line, index) => (
        <ChangeLine key={`add:${index}`} marker="+" text={line} tone="add" />
      ))}
    </figure>
  );
}
