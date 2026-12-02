import { PullRequestWatchEndReasonSchema, type ThreadPullRequestWatch } from "@mcode/contracts/models/thread-pull-request";
import { createMockThreadPullRequest } from "@mcode/contracts/testing";
import { describe, expect, it } from "vitest";
import { isWatchEyeVisible, watchEndedLabel, watchMenuAction } from "../pull-request-watch";

const watch = (overrides: Partial<ThreadPullRequestWatch>): ThreadPullRequestWatch => ({
  until: "checks",
  startedAt: "2026-12-01T10:00:00.000Z",
  endedReason: null,
  terminalNoticePending: false,
  ...overrides,
});

describe("isWatchEyeVisible", () => {
  it.each([
    ["no watch", null, false],
    ["a watch that was never published", undefined, false],
    ["an active watch", watch({}), true],
    ["an active watch with an older notice pending", watch({ terminalNoticePending: true }), true],
    ["an ended watch with its notice pending", watch({ endedReason: "until-reached", terminalNoticePending: true }), true],
    ["an ended watch whose notice was delivered or cancelled", watch({ endedReason: "until-reached" }), false],
    ["a cancelled watch", watch({ endedReason: "unwatched" }), false],
    ["a merged watch, whose notices the merge dropped", watch({ endedReason: "merged" }), false],
  ])("is %s", (_name, value, visible) => {
    expect(isWatchEyeVisible(value)).toBe(visible);
  });
});

describe("watchMenuAction", () => {
  it.each([
    ["an open PR with no watch starts one", { state: "open" as const }, "start"],
    ["a draft PR with no watch starts one", { state: "draft" as const }, "start"],
    ["an open PR whose watch ended starts a new one", { state: "open" as const, watch: watch({ endedReason: "checks-stalled" }) }, "start"],
    ["an open PR with an active watch stops it", { state: "open" as const, watch: watch({}) }, "stop"],
    ["an open PR with a pending notice stops it rather than restarting", { state: "open" as const, watch: watch({ endedReason: "until-reached", terminalNoticePending: true }) }, "stop"],
    ["a closed PR with a pending notice can still cancel it", { state: "closed" as const, watch: watch({ endedReason: "closed", terminalNoticePending: true }) }, "stop"],
    ["a closed PR with nothing pending offers nothing", { state: "closed" as const, watch: watch({ endedReason: "closed" }) }, null],
    ["a merged PR offers nothing", { state: "merged" as const, watch: watch({ endedReason: "merged" }) }, null],
    ["an unverified legacy link offers nothing", { state: "unresolved" as const }, null],
  ])("%s", (_name, overrides, action) => {
    expect(watchMenuAction(createMockThreadPullRequest(overrides))).toBe(action);
  });

  it("offers nothing for a pull request the thread does not link", () => {
    expect(watchMenuAction(null)).toBeNull();
  });
});

describe("watchEndedLabel", () => {
  it("gives every end reason its own words, so a tooltip never hides which reason ended the watch", () => {
    const labels = PullRequestWatchEndReasonSchema.options.map(watchEndedLabel);

    expect(new Set(labels).size).toBe(labels.length);
    expect(labels.every((label) => label.startsWith("Watch ended: "))).toBe(true);
  });
});
