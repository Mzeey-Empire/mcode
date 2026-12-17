import {
  compileQuery,
  fuzzyRowScore,
  fuzzyScorePath,
  fuzzyTypoScorePath,
  isStrongPathScore,
  NO_MATCH,
  pathLetterMasks,
  rankGroups,
  recentBlock,
  recentRanks,
  typoPathCandidates,
  withRecentRank,
  type FuzzyQuery,
  type Scored,
} from "@/lib/fuzzy-match";
import type { MentionSuggestion } from "./useFileAutocomplete";

const MAX_SUGGESTIONS = 100;
const FILE_ID_PREFIX = "file:";

function fileSuggestion(path: string): MentionSuggestion {
  return { id: `${FILE_ID_PREFIX}${path}`, kind: "file", group: "Files", label: path, path };
}

const EMPTY_QUERY_CAPS = { agents: 20, plugins: 20, files: 80 } as const;

/**
 * The empty-query rows: up to five rows picked lately, newest first, as a "Recent" group, then agents, plugins and
 * files as they always were, each cut to its cap and without the rows already in the block.
 */
function emptyQueryRows(
  files: readonly string[],
  agents: readonly MentionSuggestion[],
  plugins: readonly MentionSuggestion[],
  recent: readonly string[],
): MentionSuggestion[] {
  const usual = [
    ...agents.slice(0, EMPTY_QUERY_CAPS.agents),
    ...plugins.slice(0, EMPTY_QUERY_CAPS.plugins),
    ...files.slice(0, EMPTY_QUERY_CAPS.files).map(fileSuggestion),
  ];
  if (recent.length === 0) return usual;
  const block = recentBlock(recent, recentFinder(files, agents, plugins, recent));
  if (block.length === 0) return usual;
  const shown = new Set(block.map((row) => row.id));
  return [...block.map((row) => ({ ...row, group: "Recent" as const })), ...usual.filter((row) => !shown.has(row.id))];
}

/** Resolves a picked id to its row if it is still listed. Files are found in one pass over the workspace. */
function recentFinder(
  files: readonly string[],
  agents: readonly MentionSuggestion[],
  plugins: readonly MentionSuggestion[],
  recent: readonly string[],
): (id: string) => MentionSuggestion | undefined {
  const wanted = new Set<string>();
  for (const id of recent) if (id.startsWith(FILE_ID_PREFIX)) wanted.add(id.slice(FILE_ID_PREFIX.length));
  const listed = new Set<string>();
  if (wanted.size > 0) {
    for (const path of files) {
      if (!wanted.has(path)) continue;
      listed.add(path);
      if (listed.size === wanted.size) break;
    }
  }
  const named = new Map<string, MentionSuggestion>();
  for (const row of [...agents, ...plugins]) if (!named.has(row.id)) named.set(row.id, row);
  return (id) => {
    if (!id.startsWith(FILE_ID_PREFIX)) return named.get(id);
    const path = id.slice(FILE_ID_PREFIX.length);
    return listed.has(path) ? fileSuggestion(path) : undefined;
  };
}

function scoreNamed(query: FuzzyQuery, suggestion: MentionSuggestion): number {
  const description = "description" in suggestion ? suggestion.description : undefined;
  return fuzzyRowScore(query, [{ text: suggestion.label }], description);
}

function scoreNamedGroup(
  query: FuzzyQuery,
  suggestions: readonly MentionSuggestion[],
  ranks: ReadonlyMap<string, number>,
): Scored<MentionSuggestion>[] {
  const rows: Scored<MentionSuggestion>[] = [];
  for (const suggestion of suggestions) {
    const score = scoreNamed(query, suggestion);
    if (score !== NO_MATCH) rows.push({ item: suggestion, score: withRecentRank(score, ranks.get(suggestion.id)) });
  }
  return rows;
}

function fileRanks(ranks: ReadonlyMap<string, number>): ReadonlyMap<string, number> {
  const byPath = new Map<string, number>();
  for (const [id, rank] of ranks) {
    if (id.startsWith(FILE_ID_PREFIX)) byPath.set(id.slice(FILE_ID_PREFIX.length), rank);
  }
  return byPath;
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
function scoreFiles(
  query: FuzzyQuery,
  files: readonly string[],
  limit: number,
  picked: ReadonlyMap<string, number>,
): Scored<MentionSuggestion>[] {
  const top: TopPaths = { paths: [], scores: [] };
  const letters = pathLetterMasks(files);
  for (let at = 0; at < files.length; at += 1) {
    const score = fuzzyScorePath(query, files[at], letters[at]);
    if (score !== NO_MATCH) insertTop(top, files[at], withRecentRank(score, picked.get(files[at])), limit);
  }
  // A second round for typos, only when no file name or folder holds the query: a misspelt name still finds its file,
  // and a query that is already right never pays for it. Few names have the letters, so few are read.
  if (query.typos && (top.paths.length === 0 || !isStrongPathScore(top.scores[0]))) {
    for (const at of typoPathCandidates(query, files)) {
      const typoScore = fuzzyTypoScorePath(query, files[at]);
      if (typoScore === NO_MATCH) continue;
      const score = withRecentRank(typoScore, picked.get(files[at]));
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
 * separators, case, initials and skipped letters do not matter, and each of several words may match a different part
 * of a row. Rows stay in their group and the group with the best row comes first, and of equally good rows the one
 * picked lately comes first. With no query the groups keep their caps and order, after a "Recent" group of up to five
 * rows picked lately, so one pick never pushes a whole group down. `recent` lists the ids of the rows picked lately,
 * newest first.
 */
export function filterMentionSuggestions(
  files: readonly string[],
  agents: readonly MentionSuggestion[],
  plugins: readonly MentionSuggestion[],
  query: string,
  recent: readonly string[] = [],
): MentionSuggestion[] {
  const compiled = compileQuery(query);
  if (compiled === null) return emptyQueryRows(files, agents, plugins, recent);
  const ranks = recentRanks(recent);
  const picked = fileRanks(ranks);
  return rankGroups([
    scoreNamedGroup(compiled, agents, ranks),
    scoreNamedGroup(compiled, plugins, ranks),
    scoreFiles(compiled, files, MAX_SUGGESTIONS, picked),
  ]).slice(0, MAX_SUGGESTIONS);
}
