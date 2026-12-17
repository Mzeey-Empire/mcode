import type { MentionSuggestion } from "./useFileAutocomplete";

/** Lists the @ picker rows for `query`: agents and plugins first, then files. */
export function filterMentionSuggestions(
  files: readonly string[],
  agents: readonly MentionSuggestion[],
  plugins: readonly MentionSuggestion[],
  query: string,
): MentionSuggestion[] {
  const fileSuggestions: MentionSuggestion[] = files.map((filePath) => ({
    id: `file:${filePath}`,
    kind: "file",
    group: "Files",
    label: filePath,
    path: filePath,
  }));
  if (query.length === 0) {
    return [...agents.slice(0, 20), ...plugins.slice(0, 20), ...fileSuggestions.slice(0, 80)];
  }
  return [...agents, ...plugins, ...fileSuggestions].filter((suggestion) => {
    const haystack = suggestion.kind === "agent" || suggestion.kind === "plugin"
      ? `${suggestion.label} ${suggestion.description ?? ""}`.toLowerCase()
      : suggestion.path.toLowerCase();
    return haystack.includes(query);
  }).slice(0, 100);
}
