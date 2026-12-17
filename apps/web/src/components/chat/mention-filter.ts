import {
  compileQuery,
  fuzzyDescriptionScore,
  FUZZY_STRONG_PATH_SCORE,
  fuzzyScore,
  fuzzyScorePath,
  fuzzyTypoScorePath,
  NO_MATCH,
  rankGroups,
  typoPathCandidates,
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

/** The best paths so far for the query, best first, and their scores. */
interface TopPaths {
  readonly paths: string[];
  readonly scores: number[];
}

/** Puts `path` at its place among the top `limit`, after the paths that score as much, and drops the one past the limit. */
function insertTop(top: TopPaths, path: string, score: number, limit: number): void {
  const { paths, scores } = top;
  if (paths.length === limit && score <= scores[limit - 1]) return;
  let at = paths.length;
  while (at > 0 && scores[at - 1] < score) at -= 1;
  paths.splice(at, 0, path);
  scores.splice(at, 0, score);
  if (paths.length > limit) {
    paths.pop();
    scores.pop();
  }
}

/**
 * The best `limit` paths for the query, best first, ties in the order given. Plain scoring reuses scratch buffers and
 * only the winners become suggestions, because this runs over every file in the workspace on each keystroke.
 */
function scoreFiles(query: FuzzyQuery, files: readonly string[], limit: number): Scored<MentionSuggestion>[] {
  const top: TopPaths = { paths: [], scores: [] };
  for (const path of files) {
    const score = fuzzyScorePath(query, path);
    if (score !== NO_MATCH) insertTop(top, path, score, limit);
  }
  // A second round for typos, only when no file name or folder holds the query: a misspelt name still finds its file,
  // and a query that is already right never pays for it. Few names have the letters, so few are read.
  if (query.edits > 0 && (top.paths.length === 0 || top.scores[0] < FUZZY_STRONG_PATH_SCORE)) {
    for (const at of typoPathCandidates(query, files)) {
      const score = fuzzyTypoScorePath(query, files[at]);
      if (score === NO_MATCH) continue;
      const held = top.paths.indexOf(files[at]);
      if (held >= 0) {
        // Already listed by a weaker kind of match: list it once, at the better score.
        if (top.scores[held] >= score) continue;
        top.paths.splice(held, 1);
        top.scores.splice(held, 1);
      }
      insertTop(top, files[at], score, limit);
    }
  }
  return top.paths.map((path, index) => ({ item: fileSuggestion(path), score: top.scores[index] }));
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
