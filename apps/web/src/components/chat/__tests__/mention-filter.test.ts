import { describe, expect, it } from "vitest";
import { filterMentionSuggestions } from "../mention-filter";
import type { MentionSuggestion } from "../useFileAutocomplete";

function agent(name: string, description?: string): MentionSuggestion {
  return { id: `agent:${name}`, kind: "agent", group: "Agents", label: name, name, path: `/agents/${name}`, provider: "codex", ...(description ? { description } : {}) };
}

function plugin(name: string, description?: string): MentionSuggestion {
  return { id: `plugin:${name}`, kind: "plugin", group: "Plugins", label: name, name, path: `plugin://${name}`, ...(description ? { description } : {}) };
}

const paths = (rows: readonly MentionSuggestion[]) => rows.map((row) => row.path);

describe("filterMentionSuggestions", () => {
  it("keeps the caps and the group order for an empty query", () => {
    const agents = Array.from({ length: 25 }, (_, index) => agent(`agent-${index}`));
    const files = Array.from({ length: 200 }, (_, index) => `src/file-${index}.ts`);
    const rows = filterMentionSuggestions(files, agents, [plugin("github")], "");
    expect(rows.map((row) => row.group)).toEqual([
      ...Array<string>(20).fill("Agents"),
      "Plugins",
      ...Array<string>(80).fill("Files"),
    ]);
    expect(paths(rows).slice(21, 23)).toEqual(["src/file-0.ts", "src/file-1.ts"]);
  });

  it("lists an exact file name before its test and before a folder of that name", () => {
    const files = [
      "src/useFileAutocomplete/index.ts",
      "src/components/chat/useFileAutocomplete.test.ts",
      "src/components/chat/useFileAutocomplete.ts",
    ];
    expect(paths(filterMentionSuggestions(files, [], [], "usefileautocomplete"))).toEqual([
      "src/components/chat/useFileAutocomplete.ts",
      "src/components/chat/useFileAutocomplete.test.ts",
      "src/useFileAutocomplete/index.ts",
    ]);
  });

  it("finds a file without its separators or by its initials", () => {
    const files = ["src/components/chat/menu-trigger.ts", "src/components/chat/SlashCommandTray.tsx", "README.md"];
    expect(paths(filterMentionSuggestions(files, [], [], "menutrigger"))).toEqual(["src/components/chat/menu-trigger.ts"]);
    expect(paths(filterMentionSuggestions(files, [], [], "slashcmdtray"))).toEqual(["src/components/chat/SlashCommandTray.tsx"]);
  });

  it("puts the group with the best match first and keeps each group together", () => {
    const rows = filterMentionSuggestions(["src/plan.ts", "src/planning/notes.md"], [agent("planner")], [], "plan");
    expect(rows.map((row) => row.group)).toEqual(["Files", "Files", "Agents"]);
    expect(paths(rows)).toEqual(["src/plan.ts", "src/planning/notes.md", "/agents/planner"]);
  });

  it("keeps the agents first when an agent and a file match equally well", () => {
    const rows = filterMentionSuggestions(["src/explorer.ts"], [agent("explorer")], [], "explorer");
    expect(paths(rows)).toEqual(["/agents/explorer", "src/explorer.ts"]);
  });

  it("finds a description only when no name matches, and lists it after a name match", () => {
    const rows = filterMentionSuggestions(
      [],
      [agent("alpha", "Reviews a pull request")],
      [plugin("pulley"), plugin("beta", "Unrelated")],
      "pull",
    );
    expect(paths(rows)).toEqual(["plugin://pulley", "/agents/alpha"]);
  });

  it("finds a file by words in its folders and name, in any order", () => {
    const files = [
      "src/components/chat/menu-trigger.ts",
      "src/components/chat/mention-filter.ts",
      "src/components/palette/CommandPalette.logic.ts",
      "src/lib/menu.ts",
    ];
    expect(paths(filterMentionSuggestions(files, [], [], "chat menu trigger"))).toEqual(["src/components/chat/menu-trigger.ts"]);
    expect(paths(filterMentionSuggestions(files, [], [], "trigger menu chat"))).toEqual(["src/components/chat/menu-trigger.ts"]);
    expect(paths(filterMentionSuggestions(files, [], [], "logic palette command"))).toEqual(["src/components/palette/CommandPalette.logic.ts"]);
    expect(paths(filterMentionSuggestions(files, [], [], "chat menu zzqx"))).toEqual([]);
  });

  it("keeps every file that has all the words, however many files match one of them", () => {
    // Far more files hold "chat" than the list's cap, and only the last one also holds "trigger".
    const files = Array.from({ length: 250 }, (_, index) => `src/chat/file-${index}.ts`);
    files.push("src/chat/trigger.ts");
    expect(paths(filterMentionSuggestions(files, [], [], "chat trigger"))).toEqual(["src/chat/trigger.ts"]);
  });

  it("finds a file by several words when one is misspelt", () => {
    const files = ["src/components/chat/menu-trigger.ts", "src/components/chat/mention-filter.ts", "src/lib/fuzzy-match.ts"];
    expect(paths(filterMentionSuggestions(files, [], [], "chat triger menu"))).toEqual(["src/components/chat/menu-trigger.ts"]);
    expect(paths(filterMentionSuggestions(files, [], [], "filter chat menton"))).toEqual(["src/components/chat/mention-filter.ts"]);
    expect(paths(filterMentionSuggestions(files, [], [], "chat triger zzqx"))).toEqual([]);
  });

  it("finds an agent or plugin by words of its name and description together", () => {
    const rows = filterMentionSuggestions(
      [],
      [agent("planner", "Breaks a goal into steps"), agent("explorer", "Searches the codebase")],
      [plugin("github", "Pull requests and issues")],
      "github issues",
    );
    expect(paths(rows)).toEqual(["plugin://github"]);
    expect(paths(filterMentionSuggestions([], [agent("planner", "Breaks a goal into steps")], [], "steps goal"))).toEqual(["/agents/planner"]);
    expect(paths(filterMentionSuggestions([], [agent("planner", "Breaks a goal into steps")], [], "goa"))).toEqual(["/agents/planner"]);
    expect(paths(filterMentionSuggestions([], [agent("planner", "Breaks a goal into steps")], [], "oal"))).toEqual([]);
  });

  it("finds an agent, a plugin and a file by a misspelt name", () => {
    const files = ["src/components/chat/useFileAutocomplete.ts", "src/lib/fuzzy-match.ts"];
    expect(paths(filterMentionSuggestions(files, [agent("explorer")], [plugin("github")], "explroer"))).toEqual(["/agents/explorer"]);
    expect(paths(filterMentionSuggestions(files, [agent("explorer")], [plugin("github")], "gihtub"))).toEqual(["plugin://github"]);
    expect(paths(filterMentionSuggestions(files, [], [], "usefliautocomplete"))).toEqual(["src/components/chat/useFileAutocomplete.ts"]);
  });

  it("leaves a file that only resembles the query out when another file holds it", () => {
    expect(paths(filterMentionSuggestions(["src/plna.ts", "src/plan.ts"], [], [], "plan"))).toEqual(["src/plan.ts"]);
  });

  it("caps the list and finds nothing for letters no row has", () => {
    const files = Array.from({ length: 300 }, (_, index) => `src/chat-${index}.ts`);
    expect(filterMentionSuggestions(files, [], [], "chat")).toHaveLength(100);
    expect(filterMentionSuggestions(files, [agent("planner")], [plugin("github")], "zzqx")).toEqual([]);
  });
});
