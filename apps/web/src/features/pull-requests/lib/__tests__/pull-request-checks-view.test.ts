import type { PullRequestCheck, PullRequestCheckState } from "@mcode/contracts/pull-requests";
import { createMockPullRequestChecks } from "@mcode/contracts/testing";
import { describe, expect, it } from "vitest";
import { pullRequestChecksStatus } from "../../surfaces/PullRequestDetailTabsRow";
import {
  checkDurationLabel,
  checksFoldSummary,
  passedCheckCount,
  splitChecks,
} from "../pull-request-checks-view";

function check(name: string, state: PullRequestCheckState, overrides: Partial<PullRequestCheck> = {}): PullRequestCheck {
  return {
    providerNodeId: `node-${name}`,
    kind: "check_run",
    name,
    state,
    isRequired: null,
    detailsUrl: null,
    startedAt: null,
    completedAt: null,
    updatedAt: "2026-07-11T11:02:00.000Z",
    ...overrides,
  };
}

describe("splitChecks", () => {
  it("lists failures first, then running checks, and folds the passing ones away", () => {
    const { listed, passed } = splitChecks([
      check("lint", "passing"),
      check("e2e", "pending"),
      check("unit", "failing"),
      check("docs", "skipped"),
      check("build", "passing"),
      check("deploy", "cancelled"),
    ]);

    expect(listed.map((entry) => entry.name)).toEqual(["unit", "deploy", "e2e", "docs"]);
    expect(passed.map((entry) => entry.name)).toEqual(["lint", "build"]);
  });

  it("keeps the order GitHub returned for checks of the same rank", () => {
    const { listed } = splitChecks([check("b", "failing"), check("a", "failing"), check("c", "failing")]);

    expect(listed.map((entry) => entry.name)).toEqual(["b", "a", "c"]);
  });
});

describe("passedCheckCount", () => {
  it("reports the pull request's own count before any check page has loaded", () => {
    const detail = { checks: createMockPullRequestChecks("passing", { passing: 9 }), checkCount: 9 };

    expect(passedCheckCount(detail, 0)).toBe(9);
  });

  it("never reports fewer than the checks already loaded", () => {
    const detail = { checks: createMockPullRequestChecks("passing", { passing: 1 }), checkCount: 3 };

    expect(passedCheckCount(detail, 3)).toBe(3);
  });
});

describe("checksFoldSummary", () => {
  it.each([
    [{ checkCount: 0, checks: createMockPullRequestChecks("passing", { passing: 0 }) }, "None"],
    [{ checkCount: 13, checks: createMockPullRequestChecks("failing", { failing: 1, passing: 12 }) }, "1 failing"],
    [{ checkCount: 13, checks: createMockPullRequestChecks("pending", { running: 2, passing: 11 }) }, "2 running"],
    [{ checkCount: 9, checks: createMockPullRequestChecks("passing", { passing: 9 }) }, "9 passed"],
    [{ checkCount: 1, checks: createMockPullRequestChecks("unknown", { passing: 0 }) }, "1 check"],
    [{ checkCount: 3, checks: createMockPullRequestChecks("unknown", { passing: 0 }) }, "3 checks"],
  ] as const)("reads %j as %s", (detail, expected) => {
    expect(checksFoldSummary(detail)).toBe(expected);
  });

  it("agrees with the tab row's status on which kind of state the pull request is in", () => {
    const failing = { checkCount: 13, checks: createMockPullRequestChecks("failing", { failing: 3, passing: 10 }) };
    const running = { checkCount: 13, checks: createMockPullRequestChecks("pending", { running: 2, passing: 11 }) };

    expect(pullRequestChecksStatus(failing).label).toMatch(/^3 of 13 failing$/);
    expect(checksFoldSummary(failing)).toBe("3 failing");
    expect(pullRequestChecksStatus(running).label).toMatch(/^2 of 13 running$/);
    expect(checksFoldSummary(running)).toBe("2 running");
  });
});

describe("checkDurationLabel", () => {
  const ran = { startedAt: "2026-07-11T11:00:00.000Z", completedAt: "2026-07-11T11:02:14.000Z" };

  it("measures a finished check from its start to its finish", () => {
    expect(checkDurationLabel(check("unit", "failing", ran))).toBe("2m 14s");
  });

  it("gives a running check no duration, whatever times it carries", () => {
    expect(checkDurationLabel(check("e2e", "pending", ran))).toBeNull();
  });

  it("gives a check without both times no duration", () => {
    expect(checkDurationLabel(check("ctx", "passing", { startedAt: ran.startedAt }))).toBeNull();
    expect(checkDurationLabel(check("ctx", "passing"))).toBeNull();
  });

  it("gives a check that finished before it started no duration", () => {
    expect(
      checkDurationLabel(check("odd", "passing", { startedAt: ran.completedAt, completedAt: ran.startedAt })),
    ).toBeNull();
  });
});
