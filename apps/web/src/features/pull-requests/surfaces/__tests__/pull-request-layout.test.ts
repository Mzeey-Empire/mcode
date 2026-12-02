import { createMockPullRequestChecks } from "@mcode/contracts/testing";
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
  it("says No checks for a pull request without any", () => {
    expect(pullRequestChecksStatus({ checks: createMockPullRequestChecks("passing", { passing: 0 }), checkCount: 0 })).toEqual({ kind: "none", label: "No checks" });
  });

  it("reads the failing count from the summary before any check page has loaded", () => {
    const checks = createMockPullRequestChecks("failing", { failing: 1, running: 3, passing: 9 });
    expect(pullRequestChecksStatus({ checks, checkCount: 13 })).toEqual({ kind: "failing", label: "1 of 13 failing" });
  });

  it("reads the running count from the summary when nothing fails", () => {
    const checks = createMockPullRequestChecks("pending", { failing: 0, running: 2, passing: 11 });
    expect(pullRequestChecksStatus({ checks, checkCount: 13 })).toEqual({ kind: "running", label: "2 of 13 running" });
  });

  it("says All N passed when none fail or run", () => {
    const checks = createMockPullRequestChecks("passing", { passing: 13 });
    expect(pullRequestChecksStatus({ checks, checkCount: 13 })).toEqual({ kind: "passed", label: "All 13 passed" });
  });

  it("falls back to the plain count for a neutral or unknown rollup with nothing failing or running", () => {
    expect(pullRequestChecksStatus({ checks: createMockPullRequestChecks("neutral"), checkCount: 1 })).toEqual({ kind: "other", label: "1 check" });
    expect(pullRequestChecksStatus({ checks: createMockPullRequestChecks("unknown"), checkCount: 3 })).toEqual({ kind: "other", label: "3 checks" });
  });
});
