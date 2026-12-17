import { describe, expect, it } from "vitest";
import {
  compileQuery,
  fuzzyDescriptionScore,
  fuzzyMatch,
  fuzzyScore,
  fuzzyScorePath,
  NO_MATCH,
  rankGroups,
  typoPathCandidates,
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

  it("finds nothing for letters the path does not have", () => {
    expect(fuzzyScorePath(query("zzqx"), "src/components/chat/menu-trigger.ts")).toBe(NO_MATCH);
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

  it("scores like fuzzyScore and returns null where there is no match", () => {
    expect(fuzzyMatch(query("mode"), "poteto-mode")?.score).toBe(fuzzyScore(query("mode"), "poteto-mode"));
    expect(fuzzyMatch(query("zzqx"), "poteto-mode")).toBeNull();
  });
});

describe("fuzzyDescriptionScore", () => {
  it("finds a description that contains the query, below every name match", () => {
    const compiled = query("pullrequest");
    expect(fuzzyDescriptionScore(compiled, "Reviews a pull request")).toBeGreaterThan(NO_MATCH);
    expect(fuzzyDescriptionScore(compiled, "Reviews a pull request")).toBeLessThan(fuzzyScore(query("vmw"), "verify-mcode-web"));
    expect(fuzzyDescriptionScore(compiled, "Lints code")).toBe(NO_MATCH);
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
