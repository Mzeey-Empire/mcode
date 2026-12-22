import { describe, expect, it } from "vitest";
import { filterMenuCommands, readMenuTrigger, slashMenuReducer, type SlashMenuState } from "../menu-trigger";

const CLOSED: SlashMenuState = { status: "closed", dismissed: null };

function caret(state: SlashMenuState, nodeKey: string, textBeforeCaret: string): SlashMenuState {
  return slashMenuReducer(state, { type: "caretMoved", trigger: readMenuTrigger(nodeKey, textBeforeCaret) });
}

describe("readMenuTrigger", () => {
  it("finds a slash at the start of a word", () => {
    expect(readMenuTrigger("n1", "please /rev")).toEqual({
      anchor: { nodeKey: "n1", start: 7, key: "/" },
      query: "rev",
      scope: "all",
    });
  });

  it("ignores a slash inside a word", () => {
    expect(readMenuTrigger("n1", "a/b")).toBeNull();
  });

  it("leaves money as text", () => {
    expect(readMenuTrigger("n1", "pay $5")).toBeNull();
    expect(readMenuTrigger("n1", "£20")).toBeNull();
    expect(readMenuTrigger("n1", "₦1,000")).toBeNull();
  });

  it.each(["$", "£", "₦"])("opens skills and plugins from %s", (key) => {
    expect(readMenuTrigger("n1", `ask ${key}rev`)).toEqual({
      anchor: { nodeKey: "n1", start: 4, key },
      query: "rev",
      scope: "skills",
    });
  });

  it("keeps a slash search going across spaces", () => {
    expect(readMenuTrigger("n1", "please /review code")).toEqual({
      anchor: { nodeKey: "n1", start: 7, key: "/" },
      query: "review code",
      scope: "all",
    });
    expect(readMenuTrigger("n1", "/review ")?.query).toBe("review ");
  });

  it("takes the last slash of the line as the search being typed", () => {
    expect(readMenuTrigger("n1", "/review code /co")).toEqual({
      anchor: { nodeKey: "n1", start: 13, key: "/" },
      query: "co",
      scope: "all",
    });
  });

  it("starts no search from a slash followed by a space, and none runs past the line", () => {
    expect(readMenuTrigger("n1", "10 / 2")).toBeNull();
    expect(readMenuTrigger("n1", "/ ")).toBeNull();
    expect(readMenuTrigger("n1", "/review\ncode")).toBeNull();
  });

  it("keeps a currency key to one word", () => {
    expect(readMenuTrigger("n1", "$review code")).toBeNull();
  });
});

describe("slashMenuReducer", () => {
  it("stays closed after Escape while the same word keeps growing", () => {
    const open = caret(CLOSED, "n1", "/re");
    expect(open.status).toBe("open");
    const escaped = slashMenuReducer(open, { type: "escaped" });

    expect(caret(escaped, "n1", "/review").status).toBe("closed");
  });

  it("opens again for a trigger at a new anchor", () => {
    const escaped = slashMenuReducer(caret(CLOSED, "n1", "/re"), { type: "escaped" });

    const reopened = caret(escaped, "n1", "/re /co");

    expect(reopened).toEqual({
      status: "open",
      trigger: { anchor: { nodeKey: "n1", start: 4, key: "/" }, query: "co", scope: "all" },
    });
  });

  describe("a space after a word that lists nothing", () => {
    const typed = (state: SlashMenuState, text: string, listsNothing: boolean) =>
      slashMenuReducer(state, { type: "caretMoved", trigger: readMenuTrigger("n1", text), listsNothing });

    it("closes the menu and keeps it closed while the search grows", () => {
      const open = typed(CLOSED, "/zzz", true);
      expect(open.status).toBe("open");

      const closed = typed(open, "/zzz ", true);
      expect(closed.status).toBe("closed");
      expect(typed(closed, "/zzz yy", true).status).toBe("closed");
    });

    it("leaves the menu open after a space when the words still list rows", () => {
      expect(typed(typed(CLOSED, "/review", false), "/review ", false).status).toBe("open");
    });

    it("opens again once the trigger has gone and a new one is typed", () => {
      const closed = typed(typed(CLOSED, "/zzz", true), "/zzz ", true);
      expect(typed(typed(closed, "", false), "/co", false).status).toBe("open");
    });
  });

  it("forgets the dismissed word once the caret leaves every trigger", () => {
    const escaped = slashMenuReducer(caret(CLOSED, "n1", "/re"), { type: "escaped" });
    const left = caret(escaped, "n1", "");

    expect(caret(left, "n1", "/").status).toBe("open");
  });
});

describe("filterMenuCommands", () => {
  const commands = [
    { name: "plan", namespace: "mcode" },
    { name: "review", namespace: "command" },
    { name: "review-pr", namespace: "skill" },
    { name: "github-review", namespace: "plugin" },
  ] as const;

  it("keeps every kind for /", () => {
    expect(filterMenuCommands(commands, { query: "rev", scope: "all" }).map((command) => command.name))
      .toEqual(["review", "review-pr", "github-review"]);
  });

  it("ranks the exact name first and then shorter names", () => {
    const skills = [
      { name: "babysit-pr", namespace: "skill" },
      { name: "pr", namespace: "skill" },
      { name: "check-pr", namespace: "skill" },
      { name: "principle-fix-root-causes", namespace: "skill" },
    ];
    expect(filterMenuCommands(skills, { query: "pr", scope: "all" }).map((command) => command.name))
      .toEqual(["pr", "check-pr", "babysit-pr", "principle-fix-root-causes"]);
  });

  it("finds a name typed in another case or without its separators, and by its initials", () => {
    const skills = [
      { name: "poteto-mode", namespace: "skill" },
      { name: "gh-stack", namespace: "skill" },
      { name: "verify-mcode-web", namespace: "skill" },
    ];
    const find = (query: string) => filterMenuCommands(skills, { query, scope: "all" }).map((command) => command.name);
    expect(find("PotetoMode")).toEqual(["poteto-mode"]);
    expect(find("gh_stack")).toEqual(["gh-stack"]);
    expect(find("vmw")).toEqual(["verify-mcode-web"]);
    expect(find("zzqx")).toEqual([]);
  });

  it("finds a misspelt name, after the names that match as typed", () => {
    const skills = [
      { name: "council", namespace: "skill" },
      { name: "unslop", namespace: "skill" },
      { name: "deslop", namespace: "skill" },
      { name: "slop-check", namespace: "skill" },
    ];
    const find = (query: string) => filterMenuCommands(skills, { query, scope: "all" }).map((command) => command.name);
    expect(find("cuoncil")).toEqual(["council"]);
    expect(find("unslpo")).toEqual(["unslop"]);
    expect(find("slop")).toEqual(["slop-check", "unslop", "deslop"]);
  });

  it("keeps each namespace together and lists the one with the best match first", () => {
    const mixed = [
      { name: "compact-plan", namespace: "mcode" },
      { name: "plan-review", namespace: "mcode" },
      { name: "plan", namespace: "skill" },
      { name: "plan-b", namespace: "skill" },
    ];
    expect(filterMenuCommands(mixed, { query: "plan", scope: "all" }).map((command) => command.name))
      .toEqual(["plan", "plan-b", "plan-review", "compact-plan"]);
  });

  it("matches a plugin skill by the name the tray shows and by its plugin", () => {
    const plugin = [
      { name: "anthropic-skills:skill-creator", namespace: "plugin" },
      { name: "anthropic-skills:docx", namespace: "plugin" },
    ];
    const find = (query: string) => filterMenuCommands(plugin, { query, scope: "all" }).map((command) => command.name);
    expect(find("creator")).toEqual(["anthropic-skills:skill-creator"]);
    expect(find("anthropic")).toEqual(["anthropic-skills:docx", "anthropic-skills:skill-creator"]);
  });

  describe("with descriptions and several words", () => {
    const described = [
      { name: "code-review", namespace: "skill", description: "Review the changes since a fixed point" },
      { name: "gh-stack", namespace: "skill", description: "Manages stacked PRs; rebase, push and merge them" },
      { name: "review-pr", namespace: "skill", description: "Reads a pull request" },
      { name: "plan", namespace: "mcode", description: "Explore the work and propose a plan" },
      { name: "html-wireframe", namespace: "skill", description: "Low-fidelity wireframes for layout" },
    ];
    const find = (query: string, rows: readonly { name: string; namespace: string; description?: string }[] = described) =>
      filterMenuCommands(rows, { query, scope: "all" }).map((command) => command.name);

    it("finds a command by a word of its description, below the names that match", () => {
      expect(find("rebase")).toEqual(["gh-stack"]);
      expect(find("review")).toEqual(["review-pr", "code-review"]);
      expect(find("changes")).toEqual(["code-review"]);
    });

    it("lists a description match after every name match of its namespace", () => {
      const rows = [
        { name: "alpha", namespace: "skill", description: "Does the testing" },
        { name: "tester", namespace: "skill", description: "Nothing" },
        { name: "retest", namespace: "skill" },
        { name: "typo-tset", namespace: "skill" },
      ];
      expect(find("test", rows)).toEqual(["tester", "retest", "typo-tset", "alpha"]);
    });

    it("keeps a group together when its only match is a description, and lists it by its best row", () => {
      const rows = [
        { name: "alpha", namespace: "mcode", description: "Plans the work" },
        { name: "plan-b", namespace: "skill", description: "Unrelated" },
        { name: "beta", namespace: "skill", description: "A plan too" },
      ];
      expect(find("plan", rows)).toEqual(["plan-b", "beta", "alpha"]);
    });

    it("finds a command whose name and description hold different words of the query", () => {
      expect(find("review code")).toEqual(["code-review"]);
      expect(find("code review")).toEqual(["code-review"]);
      expect(find("stack rebase")).toEqual(["gh-stack"]);
      expect(find("wireframe fidelity")).toEqual(["html-wireframe"]);
      expect(find("stack zzqx")).toEqual([]);
    });

    it("never matches inside a description word, a typo, initials, or a word under three letters", () => {
      expect(find("ebase")).toEqual([]);
      expect(find("rebsae")).toEqual([]);
      expect(find("mrp")).toEqual([]);
      expect(find("wo")).toEqual([]);
    });

    it("only reads a description when the command has one", () => {
      expect(find("explore", [{ name: "plan", namespace: "mcode" }])).toEqual([]);
    });
  });

  describe("with recent picks", () => {
    const quality = [
      { name: "ux-quality", namespace: "skill" },
      { name: "code-quality", namespace: "skill" },
      { name: "architecture-quality", namespace: "skill" },
    ];
    const names = (rows: readonly { name: string; namespace: string; description?: string }[], query: string, recent: readonly string[]) =>
      filterMenuCommands(rows, { query, scope: "all" }, recent).map((command) => command.name);

    it("lists a command picked lately before equally good matches, newest pick first", () => {
      expect(names(quality, "quality", [])).toEqual(["ux-quality", "code-quality", "architecture-quality"]);
      expect(names(quality, "quality", ["architecture-quality", "code-quality"]))
        .toEqual(["architecture-quality", "code-quality", "ux-quality"]);
    });

    it("keeps a stronger match above a recent weaker one, and a name match above a recent description match", () => {
      const rows = [
        { name: "plan", namespace: "mcode" },
        { name: "request-refactor-plan", namespace: "skill" },
        { name: "roadmap", namespace: "skill", description: "Turns a goal into a plan" },
      ];
      expect(names(rows, "plan", ["roadmap", "request-refactor-plan"])).toEqual(["plan", "request-refactor-plan", "roadmap"]);
    });

    it("keeps each namespace together, with the namespace of a recent pick first", () => {
      const fixes = [
        { name: "lint-fix", namespace: "command" },
        { name: "auto-fix", namespace: "skill" },
        { name: "quick-fix", namespace: "plugin" },
      ];
      expect(names(fixes, "fix", [])).toEqual(["lint-fix", "auto-fix", "quick-fix"]);
      expect(names(fixes, "fix", ["quick-fix"])).toEqual(["quick-fix", "lint-fix", "auto-fix"]);
    });

    it("lifts a recent command among equals for several words, not past a weaker word", () => {
      const rows = [
        { name: "code-review", namespace: "skill", description: "Review the changes" },
        { name: "review-the-code-base", namespace: "skill" },
        { name: "review", namespace: "skill", description: "Looks over code" },
      ];
      expect(names(rows, "code review", ["review-the-code-base"])).toEqual(["review-the-code-base", "code-review", "review"]);
    });

    it("lists the picks first as their own block with no query, and leaves the namespaces as they were", () => {
      const rows = [
        { name: "plan", namespace: "mcode" },
        { name: "goal", namespace: "mcode" },
        { name: "compact", namespace: "command" },
        { name: "alpha", namespace: "skill" },
        { name: "workflows", namespace: "skill" },
        { name: "github", namespace: "plugin" },
      ];
      expect(names(rows, "", ["workflows", "compact"])).toEqual(["workflows", "compact", "plan", "goal", "alpha", "github"]);
    });

    it("marks the block, lists the five newest picks only, and shows no row twice", () => {
      const rows = ["a", "b", "c", "d", "e", "f", "g"].map((name) => ({ name, namespace: "skill" }));
      const listed = filterMenuCommands(rows, { query: "", scope: "all" }, ["g", "gone", "f", "e", "d", "c", "b"]);
      expect(listed.map((row) => row.name)).toEqual(["g", "f", "e", "d", "c", "a", "b"]);
      expect(listed.map((row) => (row as { recent?: boolean }).recent === true)).toEqual([true, true, true, true, true, false, false]);
    });

    it("keeps a typed query free of the block", () => {
      const listed = filterMenuCommands([{ name: "plan", namespace: "mcode" }], { query: "pl", scope: "all" }, ["plan"]);
      expect(listed.map((row) => (row as { recent?: boolean }).recent)).toEqual([undefined]);
    });

    it("leaves the order given when no pick is listed any more", () => {
      const rows = [
        { name: "alpha", namespace: "skill" },
        { name: "plan", namespace: "mcode" },
        { name: "beta", namespace: "skill" },
      ];
      expect(names(rows, "", ["deleted-skill"])).toEqual(["alpha", "plan", "beta"]);
    });
  });

  it("drops command rows for a currency key", () => {
    expect(filterMenuCommands(commands, { query: "", scope: "skills" }).map((command) => command.name))
      .toEqual(["review-pr", "github-review"]);
  });
});
