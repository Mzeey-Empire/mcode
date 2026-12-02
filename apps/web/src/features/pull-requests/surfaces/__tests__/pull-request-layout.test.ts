import { describe, expect, it } from "vitest";
import { pullRequestChecksStatus } from "../PullRequestDetailTabsRow";
import { shouldHideOwnRepository } from "../pull-request-identity-fit";
import { bodyMinHeight, collapsedHeadHeight } from "../usePullRequestHeadCollapse";

describe("collapsedHeadHeight", () => {
  it("gives way one pixel per scrolled pixel and stops at zero", () => {
    expect(collapsedHeadHeight(120, 0)).toBe(120);
    expect(collapsedHeadHeight(120, 45)).toBe(75);
    expect(collapsedHeadHeight(120, 400)).toBe(0);
  });

  it("ignores a negative scroll from an overscroll bounce", () => {
    expect(collapsedHeadHeight(120, -30)).toBe(120);
  });
});

describe("bodyMinHeight", () => {
  it("asks a short tab for enough content to scroll the whole head away", () => {
    // 600px pane, 100px of pinned rows, 120px head: the body viewport is 500px with the head, 620px without it.
    expect(bodyMinHeight(600, 100, 120)).toBe(620);
  });

  it("never goes below zero", () => {
    expect(bodyMinHeight(50, 400, 0)).toBe(0);
  });
});

describe("shouldHideOwnRepository", () => {
  const measure = { titleNaturalWidth: 300, titleVisibleWidth: 400, repositoryWidth: 150 };

  it("keeps the name while the title fits", () => {
    expect(shouldHideOwnRepository({ ...measure, hidden: false })).toBe(false);
  });

  it("hides the name once the title would be cut", () => {
    expect(shouldHideOwnRepository({ ...measure, titleVisibleWidth: 299, hidden: false })).toBe(true);
  });

  it("returns the name only when the title still fits with the name beside it", () => {
    expect(shouldHideOwnRepository({ ...measure, titleVisibleWidth: 449, hidden: true })).toBe(true);
    expect(shouldHideOwnRepository({ ...measure, titleVisibleWidth: 450, hidden: true })).toBe(false);
  });
});

describe("pullRequestChecksStatus", () => {
  const checks = [{ state: "failing" as const }, { state: "passing" as const }, { state: "pending" as const }, { state: "pending" as const }];

  it("says No checks for a pull request without any", () => {
    expect(pullRequestChecksStatus({ checks: { state: "passing" }, checkCount: 0 }, [], true)).toEqual({ kind: "none", label: "No checks" });
  });

  it("counts failing checks once every page is loaded", () => {
    expect(pullRequestChecksStatus({ checks: { state: "failing" }, checkCount: 4 }, checks, true)).toEqual({ kind: "failing", label: "1 of 4 failing" });
  });

  it("counts running checks once every page is loaded", () => {
    expect(pullRequestChecksStatus({ checks: { state: "pending" }, checkCount: 4 }, checks, true)).toEqual({ kind: "running", label: "2 of 4 running" });
  });

  it("names the state without a count while pages are still loading, because a partial count would be wrong", () => {
    expect(pullRequestChecksStatus({ checks: { state: "failing" }, checkCount: 13 }, [], false)).toEqual({ kind: "failing", label: "Checks failing" });
    expect(pullRequestChecksStatus({ checks: { state: "pending" }, checkCount: 13 }, [], false)).toEqual({ kind: "running", label: "Checks running" });
  });

  it("says All N passed for passing checks", () => {
    expect(pullRequestChecksStatus({ checks: { state: "passing" }, checkCount: 13 }, [], false)).toEqual({ kind: "passed", label: "All 13 passed" });
  });

  it("falls back to the plain count for any other state", () => {
    expect(pullRequestChecksStatus({ checks: { state: "neutral" }, checkCount: 1 }, [], true)).toEqual({ kind: "other", label: "1 check" });
    expect(pullRequestChecksStatus({ checks: { state: "neutral" }, checkCount: 3 }, [], true)).toEqual({ kind: "other", label: "3 checks" });
  });
});
