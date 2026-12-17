import { describe, expect, it } from "vitest";
import {
  compileQuery,
  descriptionPositions,
  fuzzyDescriptionScore,
  fuzzyMatch,
  fuzzyRowScore,
  fuzzyScore,
  fuzzyScorePath,
  fuzzyTypoScorePath,
  NO_MATCH,
  rankGroups,
  recentBlock,
  recentRanks,
  typoPathCandidates,
  withRecentRank,
} from "../fuzzy-match";

function query(text: string) {
  const compiled = compileQuery(text);
  if (!compiled) throw new Error(`"${text}" has no letters`);
  return compiled;
}

/** The texts the query matches, best first, as a menu would list them. */
function rank(text: string, candidates: readonly string[]): string[] {
  const compiled = query(text);
  return candidates
    .map((candidate, order) => ({ candidate, order, score: fuzzyScore(compiled, candidate) }))
    .filter((row) => row.score !== NO_MATCH)
    .sort((left, right) => right.score - left.score || left.order - right.order)
    .map((row) => row.candidate);
}

describe("fuzzyScore", () => {
  it("ranks the whole field, whole words, a prefix, a word prefix, an inner run and initials in that order", () => {
    expect(rank("mode", [
      "my-orange-dog-elk",
      "ultramode",
      "domain-modeling",
      "modernize",
      "poteto-mode",
      "mode",
    ])).toEqual(["mode", "poteto-mode", "modernize", "domain-modeling", "ultramode", "my-orange-dog-elk"]);
  });

  it("puts the shorter field first inside a tier and keeps the given order for equal fields", () => {
    expect(rank("pr", ["babysit-pr", "check-pr", "land-pr"])).toEqual(["land-pr", "check-pr", "babysit-pr"]);
    expect(rank("pr", ["bo-pr", "to-pr"])).toEqual(["bo-pr", "to-pr"]);
  });

  it("ignores case and separators in the query and the text", () => {
    const texts = ["poteto-mode", "Poteto_Mode", "PotetoMode", "poteto mode", "poteto.mode"];
    for (const typed of ["potetomode", "PotetoMode", "poteto-mode", "POTETO_MODE", "poteto:mode"]) {
      expect(texts.filter((text) => fuzzyScore(query(typed), text) === NO_MATCH)).toEqual([]);
    }
  });

  it("matches initials and letters that run on from a word start", () => {
    expect(rank("vmw", ["verify-mcode-web", "verify-mcode-api", "web"])).toEqual(["verify-mcode-web"]);
    expect(rank("bpr", ["babysit-pr", "check-pr"])).toEqual(["babysit-pr"]);
    expect(rank("wkflw", ["workflows", "wireframe"])).toEqual(["workflows"]);
    expect(rank("ufa", ["useFileAutocomplete", "usage"])).toEqual(["useFileAutocomplete"]);
  });

  it("finds a word of 1 to 3 letters only where a word of the text starts, and 4 letters anywhere in a word", () => {
    // "a" is in nearly every name; only the names with a word that starts with it answer.
    expect(rank("a", ["adhd", "brainstorm", "code-analysis", "poteto-mode"])).toEqual(["adhd", "code-analysis"]);
    expect(rank("the", ["other", "theme", "tidy-home-email"])).toEqual(["theme", "tidy-home-email"]);
    expect(rank("ther", ["other", "poteto-mode"])).toEqual(["other"]);
  });

  it("does not find a short word by skipping the letters of a word that starts with it", () => {
    // "the" runs on into "thread" only by skipping its r, which three letters cannot justify; four letters can.
    expect(rank("the", ["thread", "thr-ead"])).toEqual([]);
    expect(rank("thed", ["thread"])).toEqual(["thread"]);
  });

  it("finds nothing for letters that are not in the text, or only scattered through it", () => {
    expect(rank("zzqx", ["verify-mcode-web", "workflows", "poteto-mode"])).toEqual([]);
    // Every letter is there, in order, but the first is not a word start and the rest are far apart.
    expect(rank("eyd", ["verify-mcode-web"])).toEqual([]);
    expect(rank("vcw", ["verify-mcode-web"])).toEqual([]);
  });

  it("treats non-ASCII punctuation like any other separator, and non-ASCII letters as letters", () => {
    // A middle dot is no letter: "a·b" reads as the words "a" and "b", the same as "a-b".
    expect(fuzzyScore(query("ab"), "a·b")).toBe(fuzzyScore(query("ab"), "a-b"));
    expect(fuzzyScore(query("poteto·mode"), "poteto-mode")).toBe(fuzzyScore(query("potetomode"), "poteto-mode"));
    expect(fuzzyScore(query("naïve"), "Naïve-bayes")).not.toBe(NO_MATCH);
  });

  it("has no query for text that is only separators", () => {
    expect(compileQuery(" -_:./")).toBeNull();
    expect(compileQuery("")).toBeNull();
  });
});

describe("fuzzyScore with several words", () => {
  it("matches words in any order, and needs every one of them", () => {
    expect(rank("review code", ["code-review", "review-pr", "code-format"])).toEqual(["code-review"]);
    expect(rank("code review", ["code-review", "review-pr", "code-format"])).toEqual(["code-review"]);
    expect(rank("code zzqx", ["code-review"])).toEqual([]);
  });

  it("reads a separator inside a word as part of it, as for one word", () => {
    expect(fuzzyScore(query("code-review"), "code-review")).toBe(fuzzyScore(query("codereview"), "code-review"));
    expect(rank("code-review", ["review-code", "code-review"])).toEqual(["code-review"]);
  });

  it("counts a repeated word once", () => {
    expect(fuzzyScore(query("Code code"), "code-review")).toBe(fuzzyScore(query("code"), "code-review"));
  });

  it("ranks by the weakest word, then by the sum of the words", () => {
    // "pull" is a whole word in both; "view" starts a word in one and is inside a word in the other.
    expect(rank("pull view", ["pull-preview", "pull-viewer"])).toEqual(["pull-viewer", "pull-preview"]);
    // The same weakest word, so the stronger other word decides.
    expect(rank("rev xyz", ["xyz-rev", "xyzzy-rev"])).toEqual(["xyz-rev", "xyzzy-rev"]);
    // One strong and one weak word lose to two fair ones: the weakest word comes first.
    expect(rank("plan mode", ["plan-xmodex", "planning-modes"])).toEqual(["planning-modes", "plan-xmodex"]);
  });

  it("applies the typo and initials limits to each word alone", () => {
    expect(rank("verify dekstop", ["verify-mcode-desktop", "verify-mcode-web"])).toEqual(["verify-mcode-desktop"]);
    // Three letters take no typo, even beside a longer word.
    expect(rank("tsd review", ["tdd-review", "tsd-review"])).toEqual(["tsd-review"]);
    expect(rank("vmw review", ["verify-mcode-web-review", "verify-review"])).toEqual(["verify-mcode-web-review"]);
  });
});

describe("fuzzyScore typos", () => {
  it.each([
    ["swapped letters", "poteot", "poteto-mode"],
    ["a missing letter", "simplfy", "simplify"],
    ["an extra letter", "workfloows", "workflows"],
    ["a wrong letter", "councel", "council"],
  ])("finds a field typed with %s", (_kind, typed, field) => {
    expect(rank(typed, [field, "unrelated-name"])).toEqual([field]);
  });

  it("finds a word of a longer field, and marks the letters it shares with the query", () => {
    expect(rank("cuoncil", ["code-council-review", "unrelated-name"])).toEqual(["code-council-review"]);
    const positions = fuzzyMatch(query("cuoncil"), "code-council-review")?.positions ?? [];
    expect(positions).toHaveLength(6);
    expect(positions.every((position) => position >= 5 && position < 12)).toBe(true);
  });

  it("marks the start of a field that a typo matched", () => {
    const positions = fuzzyMatch(query("poteot"), "poteto-mode")?.positions ?? [];
    expect(positions).toHaveLength(5);
    expect(positions.every((position, index) => position < 6 && (index === 0 || position > positions[index - 1]))).toBe(true);
  });

  it("allows no typo under four letters, one up to six, and two from seven", () => {
    expect(rank("tsd", ["tdd", "tsd-x"])).toEqual(["tsd-x"]);
    expect(rank("plna", ["plan", "zzzz"])).toEqual(["plan"]);
    // Two edits from "review" are one too many for six letters ...
    expect(rank("rexiex", ["review"])).toEqual([]);
    // ... fine for seven, and three are too many for seven.
    expect(rank("rexiews", ["review"])).toEqual(["review"]);
    expect(rank("rxxiews", ["review"])).toEqual([]);
  });

  it("ranks every plain match above a typo, and one edit from a whole word above initials", () => {
    expect(rank("plan", [
      "plnaxyz",
      "pull-latest-new-all",
      "plna-extra",
      "plna",
      "replan",
      "planning",
      "x-plan",
      "plan",
    ])).toEqual(["plan", "x-plan", "planning", "replan", "plna", "plna-extra", "pull-latest-new-all", "plnaxyz"]);
  });

  it("finds no match for a nonsense query of any length", () => {
    expect(rank("qwzxkvb", ["verify-mcode-web", "workflows", "poteto-mode", "brainstorming"])).toEqual([]);
    expect(rank("qwzxkvbnmq", ["verify-mcode-web", "workflows", "poteto-mode", "brainstorming"])).toEqual([]);
  });
});

describe("fuzzyScorePath", () => {
  it("ranks an exact file name before its test, and both before a folder of that name", () => {
    const paths = [
      "src/useFileAutocomplete/index.ts",
      "src/components/chat/useFileAutocomplete.test.ts",
      "src/components/chat/useFileAutocomplete.ts",
    ];
    const compiled = query("usefileautocomplete");
    const ranked = [...paths].sort((left, right) => fuzzyScorePath(compiled, right) - fuzzyScorePath(compiled, left));
    expect(ranked).toEqual([
      "src/components/chat/useFileAutocomplete.ts",
      "src/components/chat/useFileAutocomplete.test.ts",
      "src/useFileAutocomplete/index.ts",
    ]);
  });

  it("matches across separators in the name, initials of its words, and its folders", () => {
    expect(fuzzyScorePath(query("menutrigger"), "src/components/chat/menu-trigger.ts")).not.toBe(NO_MATCH);
    expect(fuzzyScorePath(query("slashcmdtray"), "src/components/chat/SlashCommandTray.tsx")).not.toBe(NO_MATCH);
    expect(fuzzyScorePath(query("chat/menu"), "src/components/chat/menu-trigger.ts")).not.toBe(NO_MATCH);
    expect(fuzzyScorePath(query("gitignore"), ".gitignore")).not.toBe(NO_MATCH);
  });

  it("finds a word of 1 to 3 letters only where a file name, a folder or a word of them starts", () => {
    const typed = query("the");
    for (const path of ["src/theme/index.ts", "src/hooks/useTheme.ts", "src/theme.ts"]) {
      expect(fuzzyScorePath(typed, path)).not.toBe(NO_MATCH);
    }
    for (const path of ["src/lib/other.ts", "src/hooks/thread.ts", "src/__tests__/helpers/x.ts"]) {
      expect(fuzzyScorePath(typed, path)).toBe(NO_MATCH);
    }
    // The same letters in one file name still read as initials.
    expect(fuzzyScorePath(query("bpr"), "src/babysit-pr.ts")).not.toBe(NO_MATCH);
    expect(fuzzyScorePath(query("ther"), "src/lib/other.ts")).not.toBe(NO_MATCH);
  });

  it("finds nothing for letters the path does not have", () => {
    expect(fuzzyScorePath(query("zzqx"), "src/components/chat/menu-trigger.ts")).toBe(NO_MATCH);
  });

  it("matches several words in the folders and the name, in any order, and needs all of them", () => {
    const path = "src/components/chat/menu-trigger.ts";
    for (const typed of ["chat menu trigger", "trigger menu chat", "trigger chat", "components trigger"]) {
      expect(fuzzyScorePath(query(typed), path)).not.toBe(NO_MATCH);
    }
    expect(fuzzyScorePath(query("chat menu zzqx"), path)).toBe(NO_MATCH);
    expect(fuzzyScorePath(query("chat menu pull"), path)).toBe(NO_MATCH);
  });

  it("ranks the path whose name holds the words above one that only has them in its folders", () => {
    const typed = query("menu trigger");
    expect(fuzzyScorePath(typed, "src/chat/menu-trigger.ts")).toBeGreaterThan(fuzzyScorePath(typed, "src/menu/trigger/index.ts"));
  });
});

describe("typo paths with several words", () => {
  const paths = [
    "src/components/chat/menu-trigger.ts",
    "src/components/chat/mention-filter.ts",
    "src/components/palette/CommandPalette.ts",
    "README.md",
  ];

  it("offers only the paths that can hold every word once one of them is a typo", () => {
    expect(typoPathCandidates(query("chat menton filter"), paths)).toEqual([1]);
    // Nothing in this query is long enough for a typo.
    expect(typoPathCandidates(query("chat ui"), paths)).toEqual([]);
  });

  it("scores a path that has a misspelt word and no match without it", () => {
    const typed = query("chat menton filter");
    expect(fuzzyTypoScorePath(typed, paths[1])).not.toBe(NO_MATCH);
    expect(fuzzyTypoScorePath(typed, paths[0])).toBe(NO_MATCH);
    expect(fuzzyTypoScorePath(query("chat triger menu"), paths[0])).not.toBe(NO_MATCH);
  });
});

describe("typoPathCandidates", () => {
  it("answers for the list it is given, whichever lists it was asked about before", () => {
    const typed = query("simplfy");
    const first = ["src/simplify.ts", "src/other.ts", "src/third.ts"];
    const second = ["src/other.ts", "src/third.ts", "src/simplify.ts"];
    expect(typoPathCandidates(typed, first)).toEqual([0]);
    expect(typoPathCandidates(typed, second)).toEqual([2]);
    expect(typoPathCandidates(typed, first)).toEqual([0]);
  });
});

describe("fuzzyMatch", () => {
  it("points positions at the letters of the original text, skipping separators", () => {
    expect(fuzzyMatch(query("fullstop"), "full-stop")?.positions).toEqual([0, 1, 2, 3, 5, 6, 7, 8]);
    expect(fuzzyMatch(query("mode"), "poteto-mode")?.positions).toEqual([7, 8, 9, 10]);
  });

  it("points initials at the word starts they used, including camelCase humps", () => {
    expect(fuzzyMatch(query("vmw"), "verify-mcode-web")?.positions).toEqual([0, 7, 13]);
    expect(fuzzyMatch(query("ufa"), "useFileAutocomplete")?.positions).toEqual([0, 3, 7]);
  });

  it("marks the letters of every word that matched, in order, and none of those that did not", () => {
    expect(fuzzyMatch(query("trigger menu"), "menu-trigger")?.positions).toEqual([0, 1, 2, 3, 5, 6, 7, 8, 9, 10, 11]);
    expect(fuzzyMatch(query("menu pull"), "menu-trigger")?.positions).toEqual([0, 1, 2, 3]);
    expect(fuzzyMatch(query("pull zzqx"), "menu-trigger")).toBeNull();
  });

  it("scores like fuzzyScore and returns null where there is no match", () => {
    expect(fuzzyMatch(query("mode"), "poteto-mode")?.score).toBe(fuzzyScore(query("mode"), "poteto-mode"));
    expect(fuzzyMatch(query("zzqx"), "poteto-mode")).toBeNull();
  });
});

describe("fuzzyDescriptionScore", () => {
  it("finds whole words and the start of a word, in any order, and nothing else", () => {
    const description = "Reviews pull requests and lints changed code";
    expect(fuzzyDescriptionScore(query("pull"), description)).not.toBe(NO_MATCH);
    expect(fuzzyDescriptionScore(query("review"), description)).not.toBe(NO_MATCH);
    expect(fuzzyDescriptionScore(query("code pull"), description)).not.toBe(NO_MATCH);
    // Inside a word, scattered, misspelt, or missing one of the words.
    expect(fuzzyDescriptionScore(query("ints"), description)).toBe(NO_MATCH);
    expect(fuzzyDescriptionScore(query("pll"), description)).toBe(NO_MATCH);
    expect(fuzzyDescriptionScore(query("lnits"), description)).toBe(NO_MATCH);
    expect(fuzzyDescriptionScore(query("pull deploy"), description)).toBe(NO_MATCH);
  });

  it("matches inside one word of the description, never across two", () => {
    const description = "Deploy production builds";
    expect(fuzzyDescriptionScore(query("deploypro"), description)).toBe(NO_MATCH);
    expect(fuzzyDescriptionScore(query("deploy-pro"), description)).toBe(NO_MATCH);
    expect(fuzzyDescriptionScore(query("deploy produ"), description)).not.toBe(NO_MATCH);
    expect(fuzzyRowScore(query("deploypro"), [{ text: "lint" }], description)).toBe(NO_MATCH);
  });

  it("keeps a camelCase word of the description whole", () => {
    expect(fuzzyDescriptionScore(query("logql"), "Writes LogQL queries")).not.toBe(NO_MATCH);
    expect(fuzzyDescriptionScore(query("nuget"), "Installs NuGet packages")).not.toBe(NO_MATCH);
    expect(fuzzyDescriptionScore(query("prs"), "Reviews stacked PRs")).not.toBe(NO_MATCH);
  });

  it("finds a word further on when an earlier run of letters only spans two words", () => {
    const description = "ab cde abcdef";
    expect(fuzzyDescriptionScore(query("abc"), description)).not.toBe(NO_MATCH);
    expect(descriptionPositions(query("abc"), description)).toEqual([7, 8, 9]);
  });

  it("ignores query words under three letters, which prose is full of", () => {
    expect(fuzzyDescriptionScore(query("an"), "Reviews an app")).toBe(NO_MATCH);
    expect(fuzzyDescriptionScore(query("app"), "Reviews an app")).not.toBe(NO_MATCH);
    expect(fuzzyDescriptionScore(query("app an"), "Reviews an app")).toBe(NO_MATCH);
  });

  it("scores a whole word above the start of one", () => {
    expect(fuzzyDescriptionScore(query("pull"), "Opens a pull")).toBeGreaterThan(fuzzyDescriptionScore(query("pull"), "Opens pulling"));
  });
});

describe("fuzzyRowScore", () => {
  const names = [{ text: "code-review" }];

  it("lets each word match a different field, so a name and a description answer one query", () => {
    expect(fuzzyRowScore(query("review lint"), names, "Runs the linter")).not.toBe(NO_MATCH);
    expect(fuzzyRowScore(query("review zzqx"), names, "Runs the linter")).toBe(NO_MATCH);
    expect(fuzzyRowScore(query("lint"), names)).toBe(NO_MATCH);
  });

  it("ranks a row whose names held every word above one that needed its description, even by a typo", () => {
    const named = fuzzyRowScore(query("review"), [{ text: "pull-reviewer" }], "Something else");
    const byTypo = fuzzyRowScore(query("reivew"), [{ text: "review" }], "Something else");
    const byDescription = fuzzyRowScore(query("review"), [{ text: "lint" }], "Please review the diff");
    expect(byDescription).not.toBe(NO_MATCH);
    expect(named).toBeGreaterThan(byDescription);
    expect(byTypo).toBeGreaterThan(byDescription);
  });

  it("ranks a description that answers one word of two above one that answers both", () => {
    const one = fuzzyRowScore(query("code lint"), [{ text: "code-format" }], "Runs the linter and lint rules");
    const both = fuzzyRowScore(query("code lint"), [{ text: "format" }], "Formats code and runs lint rules");
    expect(one).toBeGreaterThan(both);
  });

  it("takes the best of a row's names, minus the penalty of a weaker one", () => {
    const full = [{ text: "creator" }, { text: "anthropic:skill-creator", penalty: 500 }];
    expect(fuzzyRowScore(query("anthropic creator"), full)).not.toBe(NO_MATCH);
    expect(fuzzyRowScore(query("creator"), full)).toBeGreaterThan(fuzzyRowScore(query("anthropic"), full));
  });
});

describe("rankGroups", () => {
  it("orders rows inside a group by score and groups by their best row, keeping the given order for ties", () => {
    const rows = (...scores: [string, number][]) => scores.map(([item, score]) => ({ item, score }));
    expect(rankGroups([
      rows(["a1", 100], ["a2", 300]),
      rows(["b1", 300], ["b2", 200]),
      [],
      rows(["c1", 500]),
    ])).toEqual(["c1", "a2", "a1", "b1", "b2"]);
  });
});

describe("recent picks", () => {
  const ranked = (typed: string, picks: readonly string[], candidates: readonly string[]) => {
    const compiled = query(typed);
    const ranks = recentRanks(picks);
    return candidates
      .map((text, order) => ({ text, order, score: withRecentRank(fuzzyScore(compiled, text), ranks.get(text)) }))
      .filter((row) => row.score !== NO_MATCH)
      .sort((left, right) => right.score - left.score || left.order - right.order)
      .map((row) => row.text);
  };

  it("lifts a picked text above shorter texts of its tier, the newest pick first", () => {
    const texts = ["ux-quality", "code-quality", "architecture-quality", "design-quality-review-board"];
    expect(ranked("quality", [], texts)).toEqual(["ux-quality", "code-quality", "architecture-quality", "design-quality-review-board"]);
    expect(ranked("quality", ["design-quality-review-board", "architecture-quality"], texts))
      .toEqual(["design-quality-review-board", "architecture-quality", "ux-quality", "code-quality"]);
  });

  it("never lifts a text past a stronger tier, however recent", () => {
    expect(ranked("plan", ["request-refactor-plan"], ["plan", "request-refactor-plan"])).toEqual(["plan", "request-refactor-plan"]);
    expect(ranked("plan", ["ultraplanner"], ["plan", "plan-review", "ultraplanner"])).toEqual(["plan", "plan-review", "ultraplanner"]);
    expect(ranked("plan", ["pln"], ["planner", "plan-b", "pln"])).toEqual(["plan-b", "planner", "pln"]);
  });

  it("lifts a text only past texts whose every word is in the same tier", () => {
    const texts = ["coder-reviewer", "code-review", "review-or-lint-code-base"];
    expect(ranked("code review", [], texts)).toEqual(["code-review", "review-or-lint-code-base", "coder-reviewer"]);
    expect(ranked("code review", ["review-or-lint-code-base"], texts)).toEqual(["review-or-lint-code-base", "code-review", "coder-reviewer"]);
    expect(ranked("code review", ["coder-reviewer"], texts)).toEqual(["code-review", "review-or-lint-code-base", "coder-reviewer"]);
  });

  it("counts only the first place of a repeated id and the latest 40", () => {
    const ranks = recentRanks(["a", "b", "a"]);
    expect(ranks.get("a")).toBeGreaterThan(ranks.get("b") ?? 0);
    const many = recentRanks(Array.from({ length: 50 }, (_, index) => `id-${index}`));
    expect(many.size).toBe(40);
    expect(many.has("id-40")).toBe(false);
  });

  it("takes the five newest picks that are still listed, skipping gone ids and repeats", () => {
    const listed = new Set(["a", "b", "c", "d", "e", "f", "g"]);
    const find = (id: string) => (listed.has(id) ? id : undefined);
    expect(recentBlock(["gone", "b", "a", "b", "g", "f", "e", "d", "c"], find)).toEqual(["b", "a", "g", "f", "e"]);
    expect(recentBlock(["gone"], find)).toEqual([]);
    expect(recentBlock([], find)).toEqual([]);
  });
});
