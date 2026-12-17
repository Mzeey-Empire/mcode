import {
  compileQuery,
  fuzzyDescriptionScore,
  fuzzyScore,
  fuzzyScorePath,
  NO_MATCH,
  rankGroups,
  type FuzzyQuery,
  type Scored,
} from "@/lib/fuzzy-match";
import type { MentionSuggestion } from "./useFileAutocomplete";

const MAX_SUGGESTIONS = 100;

function fileSuggestion(path: string): MentionSuggestion {
  return { id: `file:${path}`, kind: "file", group: "Files", label: path, path };
}

/** An agent or plugin scores by its name, and only when the name misses by its description, as the weakest match. */
function scoreNamed(query: FuzzyQuery, suggestion: MentionSuggestion): number {
  const byName = fuzzyScore(query, suggestion.label);
  if (byName !== NO_MATCH || !("description" in suggestion) || !suggestion.description) return byName;
  return fuzzyDescriptionScore(query, suggestion.description);
}

function scoreNamedGroup(query: FuzzyQuery, suggestions: readonly MentionSuggestion[]): Scored<MentionSuggestion>[] {
  const rows: Scored<MentionSuggestion>[] = [];
  for (const suggestion of suggestions) {
    const score = scoreNamed(query, suggestion);
    if (score !== NO_MATCH) rows.push({ item: suggestion, score });
  }
  return rows;
}

/**
 * The best `limit` paths for the query, best first, ties in the order given. Scoring allocates nothing and only the
 * winners become suggestions, because this runs over every file in the workspace on each keystroke.
 */
function scoreFiles(query: FuzzyQuery, files: readonly string[], limit: number): Scored<MentionSuggestion>[] {
  const paths: string[] = [];
  const scores: number[] = [];
  for (const path of files) {
    const score = fuzzyScorePath(query, path);
    if (score === NO_MATCH || (paths.length === limit && score <= scores[limit - 1])) continue;
    let at = paths.length;
    while (at > 0 && scores[at - 1] < score) at -= 1;
    paths.splice(at, 0, path);
    scores.splice(at, 0, score);
    if (paths.length > limit) {
      paths.pop();
      scores.pop();
    }
  }
  return paths.map((path, index) => ({ item: fileSuggestion(path), score: scores[index] }));
}

/**
 * Lists the @ picker rows for `query`: agents and plugins, then files. A typed query fuzzy-matches names, so
 * separators, case, initials and skipped letters do not matter. Rows stay in their group and the group with the best
 * row comes first; with no query the groups keep their caps and order.
 */
export function filterMentionSuggestions(
  files: readonly string[],
  agents: readonly MentionSuggestion[],
  plugins: readonly MentionSuggestion[],
  query: string,
): MentionSuggestion[] {
  const compiled = compileQuery(query);
  if (compiled === null) {
    return [...agents.slice(0, 20), ...plugins.slice(0, 20), ...files.slice(0, 80).map(fileSuggestion)];
  }
  return rankGroups([
    scoreNamedGroup(compiled, agents),
    scoreNamedGroup(compiled, plugins),
    scoreFiles(compiled, files, MAX_SUGGESTIONS),
  ]).slice(0, MAX_SUGGESTIONS);
}
