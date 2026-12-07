/** One piece of a review comment: prose, or a GitHub suggested change. */
export type PullRequestCommentSegment =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "suggestion"; readonly lines: readonly string[] };

const SUGGESTION_FENCE = /(^|\n)(`{3,})suggestion[^\n]*\n([\s\S]*?)(?:\n\2[ \t]*(?=\n|$)|$)/g;

/**
 * Split a comment body at its suggestion fences. GitHub marks a suggested change with a fenced block whose info
 * string is `suggestion`; the fenced lines replace the lines the comment sits on. A body without a fence comes back
 * as one text segment.
 */
export function splitCommentSuggestions(body: string): PullRequestCommentSegment[] {
  const segments: PullRequestCommentSegment[] = [];
  let cursor = 0;
  for (const match of body.matchAll(SUGGESTION_FENCE)) {
    const fenceStart = match.index + match[1].length;
    const before = body.slice(cursor, match.index);
    if (before.trim() !== "") segments.push({ kind: "text", text: before });
    // An empty fence means "delete these lines".
    const content = match[3];
    segments.push({ kind: "suggestion", lines: content === "" ? [] : content.split("\n") });
    cursor = fenceStart + (match[0].length - match[1].length);
  }
  const rest = body.slice(cursor);
  if (rest.trim() !== "" || segments.length === 0) segments.push({ kind: "text", text: rest });
  return segments;
}

/** True when the body holds at least one suggested change. */
export function hasCommentSuggestion(body: string): boolean {
  return splitCommentSuggestions(body).some((segment) => segment.kind === "suggestion");
}
