import { createMockPullRequestStackMembership, createMockThreadPullRequest } from "@mcode/contracts/testing";
import { describe, expect, it } from "vitest";
import { indexStackMemberships, stackReadKey, stackReadTargets } from "../pull-request-stack-memberships";

const link = (number: number, overrides = {}) =>
  createMockThreadPullRequest({ number, repository: "acme/app", ...overrides });

describe("stackReadTargets", () => {
  it("asks only about unmerged links that name their repository", () => {
    const targets = stackReadTargets([
      link(1),
      link(2, { state: "draft" }),
      link(3, { state: "merged" }),
      link(4, { state: "closed" }),
      link(5, { repository: null }),
      link(6, { repository: "no-slash" }),
    ]);

    expect(targets).toEqual([
      { owner: "acme", repository: "app", number: 1 },
      { owner: "acme", repository: "app", number: 2 },
    ]);
  });

  it("keeps the same key for the same pull requests in any order, and a new key once one merges", () => {
    const open = [link(1), link(2)];
    expect(stackReadKey(stackReadTargets(open))).toBe(stackReadKey(stackReadTargets([...open].reverse())));
    expect(stackReadKey(stackReadTargets([link(1), link(2, { state: "merged" })]))).not.toBe(stackReadKey(stackReadTargets(open)));
  });
});

describe("indexStackMemberships", () => {
  it("keys the stack under every member the thread links", () => {
    const stack = createMockPullRequestStackMembership([1, 2, 3], { number: 9 });
    const memberships = indexStackMemberships([link(1), link(2)], {
      ok: true,
      stacks: [{ owner: "acme", repository: "app", stack }],
    });

    expect(memberships.get(1)).toBe(stack);
    expect(memberships.get(2)).toBe(stack);
  });

  it("leaves out a number that two linked repositories share, so one repository cannot order the other's pull request", () => {
    const stack = createMockPullRequestStackMembership([7, 8]);
    const memberships = indexStackMemberships(
      [link(7), link(7, { repository: "acme/other" }), link(8)],
      { ok: true, stacks: [{ owner: "acme", repository: "app", stack }] },
    );

    expect(memberships.has(7)).toBe(false);
    expect(memberships.get(8)).toBe(stack);
  });

  it("does not let a stack of another repository claim a linked number", () => {
    const stack = createMockPullRequestStackMembership([7, 8]);
    const memberships = indexStackMemberships([link(7)], {
      ok: true,
      stacks: [{ owner: "acme", repository: "other", stack }],
    });

    expect(memberships.has(7)).toBe(false);
  });
});
