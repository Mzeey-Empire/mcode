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

  it("finds the theme files for \"the\" but not a file that holds those letters inside a word", () => {
    const files = ["src/other.ts", "src/hooks/useTheme.ts", "src/theme/index.ts", "src/hooks/thread.ts"];
    expect(paths(filterMentionSuggestions(files, [], [], "the")).sort()).toEqual(["src/hooks/useTheme.ts", "src/theme/index.ts"]);
    expect(paths(filterMentionSuggestions(files, [], [], "ther"))).toContain("src/other.ts");
  });

  describe("with recent picks", () => {
    it("lists a file picked lately first among equally good matches, even one a bounded list would cut", () => {
      const files = Array.from({ length: 150 }, (_, index) => `src/chat-${index}.ts`);
      const picked = "src/components/chat/chat-composer-with-a-long-name.ts";
      const rows = filterMentionSuggestions([...files, picked], [], [], "chat", [`file:${picked}`]);
      expect(rows).toHaveLength(100);
      expect(paths(rows)[0]).toBe(picked);
      expect(paths(filterMentionSuggestions([...files, picked], [], [], "chat")).includes(picked)).toBe(false);
    });

    it("never lifts a file past a stronger match", () => {
      const files = ["src/plan.ts", "src/lib/ultra-planning-notes.ts"];
      expect(paths(filterMentionSuggestions(files, [], [], "plan", ["file:src/lib/ultra-planning-notes.ts"]))).toEqual(files);
    });

    it("lists an agent or plugin picked lately first within its group, and its group by its best row", () => {
      const agents = [agent("interviewer"), agent("reviewer"), agent("previewer")];
      const files = ["src/xview.ts"];
      expect(paths(filterMentionSuggestions(files, agents, [plugin("github")], "view")))
        .toEqual(["src/xview.ts", "/agents/reviewer", "/agents/previewer", "/agents/interviewer"]);
      expect(paths(filterMentionSuggestions(files, agents, [plugin("github")], "view", ["agent:interviewer"])))
        .toEqual(["/agents/interviewer", "/agents/reviewer", "/agents/previewer", "src/xview.ts"]);
    });

    it("lists up to five picks first as a Recent group with no query, then the usual groups without them", () => {
      const files = Array.from({ length: 200 }, (_, index) => `src/file-${index}.ts`);
      const agents = Array.from({ length: 25 }, (_, index) => agent(`agent-${index}`));
      const rows = filterMentionSuggestions(files, agents, [plugin("github"), plugin("sentry")], "", [
        "file:src/file-150.ts",
        "agent:agent-22",
        "plugin:sentry",
        "file:src/deleted.ts",
        "file:src/file-3.ts",
      ]);
      expect(rows.map((row) => row.group)).toEqual([
        ...Array<string>(4).fill("Recent"),
        ...Array<string>(20).fill("Agents"),
        "Plugins",
        ...Array<string>(79).fill("Files"),
      ]);
      expect(paths(rows).slice(0, 4)).toEqual(["src/file-150.ts", "/agents/agent-22", "plugin://sentry", "src/file-3.ts"]);
      expect(paths(rows).slice(4, 6)).toEqual(["/agents/agent-0", "/agents/agent-1"]);
      expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
    });

    it("keeps the usual groups as they were when no pick is listed any more", () => {
      const agents = [agent("reviewer")];
      expect(filterMentionSuggestions(["src/a.ts"], agents, [], "", ["file:src/gone.ts", "agent:deleted"]))
        .toEqual(filterMentionSuggestions(["src/a.ts"], agents, [], ""));
    });

    it("stops the block at five rows, newest first", () => {
      const files = ["a", "b", "c", "d", "e", "f", "g"].map((name) => `src/${name}.ts`);
      const newestFirst = [...files].reverse();
      const rows = filterMentionSuggestions(files, [], [], "", newestFirst.map((path) => `file:${path}`));
      expect(rows.filter((row) => row.group === "Recent").map((row) => row.path)).toEqual(newestFirst.slice(0, 5));
      expect(rows).toHaveLength(7);
    });
  });
});
