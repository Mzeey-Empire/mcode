import { describe, expect, it } from "vitest";
import {
  arrangeByStack,
  deriveStacks,
  stackContaining,
  stackMergeNumbers,
  stackPosition,
  type PullRequestStackMembership,
  type StackCandidate,
} from "../models/pull-request-stack.js";

const REPO = "acme/app";

function pr(number: number, head: string, base: string, extra: Partial<StackCandidate> = {}): StackCandidate {
  return { number, repository: REPO, headRepository: REPO, headBranch: head, baseBranch: base, state: "open", ...extra };
}

function numbers(candidates: readonly StackCandidate[], memberships?: Map<number, PullRequestStackMembership>) {
  return deriveStacks(candidates, memberships).map((stack) => stack.entries.map((entry) => entry.number));
}

describe("derived stack chains", () => {
  it("orders a chain from its base up, whatever order the pull requests arrive in", () => {
    const prs = [pr(417, "c", "b"), pr(412, "a", "main"), pr(415, "b", "a")];
    expect(numbers(prs)).toEqual([[412, 415, 417]]);
  });

  it("leaves pull requests that target the default branch alone", () => {
    expect(numbers([pr(1, "a", "main"), pr(2, "b", "main")])).toEqual([]);
  });

  it("keeps a merged base in the chain so its children still nest under it", () => {
    const stacks = deriveStacks([pr(1, "a", "main", { state: "merged" }), pr(2, "b", "a")]);
    expect(stacks[0]?.entries.map((entry) => [entry.number, entry.state])).toEqual([[1, "merged"], [2, "open"]]);
  });

  it("does not chain a closed pull request", () => {
    expect(numbers([pr(1, "a", "main", { state: "closed" }), pr(2, "b", "a")])).toEqual([]);
  });

  it("does not chain a pull request whose refs are unknown", () => {
    const unknown = { number: 3, state: "unresolved" } as const;
    expect(numbers([pr(1, "a", "main"), { ...pr(2, "b", "a"), headRepository: null }, unknown])).toEqual([]);
  });

  it("matches repositories without regard to case but branches exactly", () => {
    const lower = pr(1, "feature", "main", { repository: "Acme/App", headRepository: "Acme/App" });
    expect(numbers([lower, pr(2, "next", "feature")])).toEqual([[1, 2]]);
    expect(numbers([pr(1, "Feature", "main"), pr(2, "next", "feature")])).toEqual([]);
  });
});

describe("ambiguous, cyclic and look-alike groups stay flat", () => {
  it("stays flat when two pull requests could be the base", () => {
    const prs = [pr(1, "shared", "main"), pr(2, "shared", "main"), pr(3, "child", "shared")];
    expect(numbers(prs)).toEqual([]);
  });

  it("stays flat when two pull requests sit on one branch, even though each has a single base", () => {
    expect(numbers([pr(1, "a", "main"), pr(2, "b", "a"), pr(3, "c", "a")])).toEqual([]);
  });

  it("stays flat for a loop, where each pull request targets the other's branch", () => {
    expect(numbers([pr(1, "a", "b"), pr(2, "b", "a")])).toEqual([]);
  });

  it("keeps an unrelated clean chain next to a flat ambiguous group", () => {
    const prs = [pr(1, "x", "main"), pr(2, "y", "x"), pr(10, "s", "main"), pr(11, "s", "main"), pr(12, "t", "s")];
    expect(numbers(prs)).toEqual([[1, 2]]);
  });

  it("does not treat equal branch names in different head repositories as one branch", () => {
    // #1 comes from a fork's `feature`; #2 targets `feature` in the base repository, which is another branch.
    const fromFork = pr(1, "feature", "main", { headRepository: "someone/app" });
    expect(numbers([fromFork, pr(2, "next", "feature")])).toEqual([]);
  });

  it("is not made ambiguous by a fork pull request that shares the branch name with the real base", () => {
    const own = pr(1, "feature", "main");
    const fromFork = pr(2, "feature", "main", { headRepository: "someone/app" });
    expect(numbers([own, fromFork, pr(3, "next", "feature")])).toEqual([[1, 3]]);
  });

  it("does not chain pull requests whose base repositories differ", () => {
    const other = pr(2, "next", "feature", { repository: "acme/other", headRepository: "acme/other" });
    expect(numbers([pr(1, "feature", "main"), other])).toEqual([]);
  });
});

describe("GitHub stack membership", () => {
  const membership: PullRequestStackMembership = {
    number: 9,
    baseRefName: "main",
    members: [
      { number: 20, state: "merged", draft: false, readiness: "ready" },
      { number: 21, state: "open", draft: false, readiness: "ready" },
      { number: 22, state: "open", draft: true, readiness: "blocked" },
    ],
  };

  it("takes the order GitHub reports over what the branches say", () => {
    // By branch, #22 would sit under #21; GitHub says the reverse, and GitHub wins.
    const prs = [pr(21, "x", "y"), pr(22, "y", "main")];
    const memberships = new Map([[21, membership], [22, membership]]);
    expect(numbers(prs, memberships)).toEqual([[20, 21, 22]]);
  });

  it("marks members the thread does not link, without inventing links", () => {
    const stack = deriveStacks([pr(21, "x", "main")], new Map([[21, membership]]))[0];
    expect(stack?.entries.map((entry) => [entry.number, entry.linked])).toEqual([[20, false], [21, true], [22, false]]);
  });

  it("falls back to branches for a pull request GitHub does not list", () => {
    const prs = [pr(21, "x", "main"), pr(30, "p", "main"), pr(31, "q", "p")];
    expect(numbers(prs, new Map([[21, membership]]))).toEqual([[20, 21, 22], [30, 31]]);
  });

  it("ignores a membership that does not list the pull request it was read for", () => {
    const stranger = pr(99, "a", "main");
    expect(numbers([stranger, pr(100, "b", "a")], new Map([[99, membership]]))).toEqual([[99, 100]]);
  });

  it("reports a draft member as a draft", () => {
    const stack = deriveStacks([pr(21, "x", "main")], new Map([[21, membership]]))[0];
    expect(stack?.entries.find((entry) => entry.number === 22)?.state).toBe("draft");
  });
});

describe("stack position and merge scope", () => {
  const membership: PullRequestStackMembership = {
    number: 1,
    baseRefName: "main",
    members: [
      { number: 10, state: "merged", draft: false, readiness: "ready" },
      { number: 11, state: "open", draft: false, readiness: "ready" },
      { number: 12, state: "open", draft: false, readiness: "ready" },
      { number: 13, state: "open", draft: false, readiness: "ready" },
    ],
  };
  const stack = deriveStacks([pr(12, "m", "main")], new Map([[12, membership]]))[0]!;

  it("counts only the unmerged members", () => {
    expect(stackPosition(stack, 11)).toEqual({ position: 1, size: 3 });
    expect(stackPosition(stack, 13)).toEqual({ position: 3, size: 3 });
    expect(stackPosition(stack, 10)).toBeNull();
  });

  it("takes everything below the chosen pull request, and the whole stack takes everything", () => {
    expect(stackMergeNumbers(stack, 12, "pull-request")).toEqual([11, 12]);
    expect(stackMergeNumbers(stack, 12, "stack")).toEqual([11, 12, 13]);
    expect(stackMergeNumbers(stack, 11, "pull-request")).toEqual([11]);
  });

  it("names no pull requests for one outside the stack", () => {
    expect(stackMergeNumbers(stack, 10, "stack")).toEqual([]);
    expect(stackContaining([stack], 50)).toBeNull();
  });

  it("reports no position once only one member is left", () => {
    const solo = deriveStacks([pr(2, "b", "a"), pr(1, "a", "main", { state: "merged" })])[0]!;
    expect(stackPosition(solo, 2)).toBeNull();
  });
});

describe("arrangeByStack", () => {
  it("keeps a stack together, bottom first, where its best-ranked member sat", () => {
    const ranked = [pr(5, "e", "main"), pr(417, "c", "b"), pr(6, "f", "main"), pr(412, "a", "main"), pr(415, "b", "a")];
    const rows = arrangeByStack(ranked);
    expect(rows.map((row) => [row.item.number, row.depth, row.parent])).toEqual([
      [5, 0, null],
      [412, 0, null],
      [415, 1, 412],
      [417, 2, 415],
      [6, 0, null],
    ]);
  });

  it("nests under the nearest unmerged pull request and says which one it sits on", () => {
    const rows = arrangeByStack([pr(2, "b", "a"), pr(1, "a", "main", { state: "merged" })]);
    expect(rows.map((row) => [row.item.number, row.depth, row.parent])).toEqual([[1, 0, null], [2, 1, null]]);
  });

  it("names a parent the thread does not link", () => {
    const membership: PullRequestStackMembership = {
      number: 3,
      baseRefName: "main",
      members: [
        { number: 40, state: "open", draft: false, readiness: "ready" },
        { number: 41, state: "open", draft: false, readiness: "ready" },
      ],
    };
    const rows = arrangeByStack([pr(41, "x", "main")], new Map([[41, membership]]));
    expect(rows.map((row) => [row.item.number, row.depth, row.parent])).toEqual([[41, 0, 40]]);
  });

  it("returns every pull request exactly once, flat ones included", () => {
    const rows = arrangeByStack([pr(1, "s", "main"), pr(2, "s", "main"), pr(3, "c", "s")]);
    expect(rows.map((row) => row.item.number)).toEqual([1, 2, 3]);
    expect(rows.every((row) => row.depth === 0 && row.parent === null && row.stack === null)).toBe(true);
  });
});
