import type { PullRequestCheck, PullRequestDetail } from "@mcode/contracts/pull-requests";
import { createMockPullRequestChecks } from "@mcode/contracts/testing";
import { describe, expect, it } from "vitest";
import { createPullRequestDetail, createPullRequestMergeState } from "../../__tests__/fixtures";
import {
  allowedPullRequestMergeMethods,
  derivePullRequestMergeBar,
  pullRequestArmedMergeLabel,
  resolvePullRequestMergeMethod,
  type PullRequestMergeBarInput,
} from "../pull-request-merge-bar";

function check(name: string, overrides: Partial<PullRequestCheck> = {}): PullRequestCheck {
  return {
    providerNodeId: `check-${name}`,
    kind: "check_run",
    name,
    state: "failing",
    isRequired: true,
    detailsUrl: null,
    startedAt: null,
    completedAt: null,
    updatedAt: "2026-07-11T12:00:00.000Z",
    ...overrides,
  };
}

function bar(
  detail: Partial<PullRequestDetail>,
  input: Partial<Omit<PullRequestMergeBarInput, "detail">> = {},
) {
  return derivePullRequestMergeBar({
    detail: createPullRequestDetail(detail),
    selectedMethod: null,
    mergeCapabilityAllowed: true,
    readinessCapabilityAllowed: true,
    checks: null,
    merging: false,
    ...input,
  });
}

const failing = createMockPullRequestChecks("failing", { failing: 1, passing: 3 });
const running = createMockPullRequestChecks("pending", { running: 2, passing: 2 });

describe("derivePullRequestMergeBar", () => {
  it("has no bar for a merged or closed pull request or a server without merge state", () => {
    expect(bar({ state: "merged", mergeState: createPullRequestMergeState() })).toBeNull();
    expect(bar({ state: "closed", mergeState: createPullRequestMergeState() })).toBeNull();
    expect(bar({ mergeState: undefined })).toBeNull();
  });

  it.each(["clean", "has_hooks", "unstable"] as const)("offers the normal merge when GitHub reports %s", (status) => {
    const result = bar({ mergeState: createPullRequestMergeState({ status }) });
    expect(result?.status).toMatchObject({ text: "Ready to merge", tone: "ok" });
    expect(result?.action).toEqual({ kind: "merge", style: "primary", label: "Squash and merge", disabledReason: null });
  });

  it("keeps optional running and failing checks on the left of a ready bar", () => {
    const result = bar({
      mergeState: createPullRequestMergeState({ status: "unstable" }),
      checks: createMockPullRequestChecks("failing", { failing: 1, running: 1, passing: 2 }),
      reviewers: [],
    });
    expect(result?.status.subText).toBe("No approvals yet · 1 check running · 1 check failed");
    expect(result?.action).toMatchObject({ kind: "merge", style: "primary" });
  });

  it("says nothing about approvals once somebody approved", () => {
    const reviewer = { target: { kind: "user", login: "ak" }, state: "approved", submittedAt: null } as unknown as PullRequestDetail["reviewers"][number];
    expect(bar({ mergeState: createPullRequestMergeState(), reviewers: [reviewer] })?.status.subText).toBeNull();
  });

  it("offers no merge action to a read-only viewer, or while the token cannot merge", () => {
    expect(bar({ mergeState: createPullRequestMergeState({ viewerCanMerge: false }) })?.action).toEqual({ kind: "none" });
    expect(bar({ mergeState: createPullRequestMergeState() }, { mergeCapabilityAllowed: false })?.action).toEqual({ kind: "none" });
  });

  it("offers a read-only viewer no Merge when ready or Merge now while required checks run", () => {
    const pending = (state: Parameters<typeof createPullRequestMergeState>[0]) => ({
      mergeState: createPullRequestMergeState({ status: "blocked", ...state }),
      checks: running,
      viewerCanBypassMergeRequirements: true,
    });
    expect(bar(pending({ viewerCanMerge: false }))?.action).toEqual({ kind: "none" });
    expect(bar(pending({}), { mergeCapabilityAllowed: false })?.action).toEqual({ kind: "none" });
    expect(bar({ ...pending({ viewerCanMerge: false }), checks: failing })?.action).toEqual({ kind: "none" });
  });

  it("words every button with the selected allowed method", () => {
    const detail = { mergeState: createPullRequestMergeState(), mergeMethods: ["merge" as const, "rebase" as const], defaultMergeMethod: "rebase" as const };
    expect(bar(detail)?.action).toMatchObject({ label: "Rebase and merge" });
    expect(bar(detail, { selectedMethod: "merge" })?.action).toMatchObject({ label: "Merge" });
    expect(bar(detail, { selectedMethod: "squash" })?.method).toBe("rebase");
  });

  it("lists the allowed methods with their descriptions", () => {
    const methods = allowedPullRequestMergeMethods(createPullRequestDetail({ mergeMethods: ["rebase", "squash", "merge"] }));
    expect(methods.map((entry) => [entry.menu, entry.description])).toEqual([
      ["Squash", "One commit on the base branch"],
      ["Merge commit", "Keep every commit"],
      ["Rebase", "Replay commits onto the base branch"],
    ]);
    expect(allowedPullRequestMergeMethods(createPullRequestDetail({ mergeMethods: ["merge"], defaultMergeMethod: "merge" })).map((entry) => entry.menu)).toEqual(["Merge commit"]);
  });

  it("reads Behind, Conflicts and unknown without a merge action that would work", () => {
    expect(bar({ mergeState: createPullRequestMergeState({ status: "behind" }) })).toMatchObject({
      status: { text: "Behind the base branch" },
      action: { kind: "none" },
    });
    expect(bar({ mergeState: createPullRequestMergeState({ status: "dirty" }) })).toMatchObject({
      status: { text: "Conflicts with the base branch" },
      action: { kind: "none" },
    });
    expect(bar({ mergeState: createPullRequestMergeState({ status: "unknown" }) })).toMatchObject({
      status: { text: "Checking whether it can merge" },
      action: { kind: "merge", disabledReason: "Checking whether it can merge" },
    });
  });

  it("offers Ready for review on a draft when the token may change readiness", () => {
    const detail = { readiness: "draft" as const, mergeState: createPullRequestMergeState({ status: "blocked" }) };
    expect(bar(detail)).toMatchObject({ status: { text: "Draft" }, action: { kind: "ready-for-review" } });
    expect(bar(detail, { readinessCapabilityAllowed: false })?.action).toEqual({ kind: "none" });
  });

  it("shows the base and number while merging, with no action", () => {
    expect(bar({ mergeState: createPullRequestMergeState() }, { merging: true })).toMatchObject({
      status: { text: "Merging into main", subText: "#42" },
      action: { kind: "none" },
    });
  });

  describe("blocked by a failing required check", () => {
    const blocked = (canBypass: boolean, state: Parameters<typeof createPullRequestMergeState>[0] = {}) => ({
      mergeState: createPullRequestMergeState({ status: "blocked", ...state }),
      checks: failing,
      viewerCanBypassMergeRequirements: canBypass,
    });

    it("gives a viewer who can bypass the outline anyway button, with or without auto-merge", () => {
      for (const autoMergeAllowed of [true, false]) {
        const result = bar(blocked(true, { autoMergeAllowed }), { checks: [check("lint")] });
        expect(result?.status).toMatchObject({ text: "lint failed", tone: "error", glyph: "failed" });
        expect(result?.action).toEqual({ kind: "merge", style: "bypass", label: "Squash and merge anyway", disabledReason: null });
      }
    });

    it("gives anyone else Merge when ready only if they can enable auto-merge", () => {
      expect(bar(blocked(false), { checks: [check("lint")] })).toMatchObject({
        status: { text: "Blocked by lint" },
        action: { kind: "schedule", label: "Merge when ready", allowMergeNow: false },
      });
      expect(bar(blocked(false, { viewerCanEnableAutoMerge: false }))?.action).toEqual({ kind: "none" });
      expect(bar(blocked(false, { autoMergeAllowed: false }))?.action).toEqual({ kind: "none" });
    });

    it("names two failing checks and counts the rest", () => {
      const names = ["lint", "unit", "e2e", "types"].map((name) => check(name));
      expect(bar(blocked(true), { checks: names })?.status.text).toBe("lint, unit and 2 more failed");
    });

    it("falls back to the count while the check list is not loaded", () => {
      expect(bar(blocked(true))?.status.text).toBe("1 check failed");
    });

    it("does not treat a failing check GitHub does not require as the blocker", () => {
      const optional = check("flaky", { isRequired: false });
      const result = bar(blocked(true), { checks: [optional] });
      expect(result?.status.text).toBe("Review required");
      expect(result?.action).toMatchObject({ kind: "schedule", allowMergeNow: true });
    });
  });

  describe("blocked while checks run or reviews are missing", () => {
    const pending = (state: Parameters<typeof createPullRequestMergeState>[0] = {}, bypass = false) => ({
      mergeState: createPullRequestMergeState({ status: "blocked", ...state }),
      checks: running,
      viewerCanBypassMergeRequirements: bypass,
    });

    it("schedules a merge for a viewer who can enable auto-merge, with Merge now only for bypass", () => {
      expect(bar(pending())).toMatchObject({
        status: { text: "2 checks running", glyph: "running" },
        action: { kind: "schedule", allowMergeNow: false },
      });
      expect(bar(pending({}, true))?.action).toMatchObject({ kind: "schedule", allowMergeNow: true });
    });

    it("gives a bypass viewer the outline Merge now split button when auto-merge is off or not permitted", () => {
      const off = bar(pending({ autoMergeAllowed: false }, true));
      expect(off?.status.text).toBe("Auto-merge is off in this repository");
      expect(off?.action).toEqual({ kind: "merge-now", label: "Merge now, without waiting" });
      const noPermission = bar(pending({ viewerCanEnableAutoMerge: false }, true));
      expect(noPermission?.status.text).toBe("2 checks running");
      expect(noPermission?.action).toEqual({ kind: "merge-now", label: "Merge now, without waiting" });
    });

    it("gives nobody else a merge action when auto-merge is unavailable", () => {
      expect(bar(pending({ autoMergeAllowed: false }))?.action).toEqual({ kind: "none" });
      expect(bar(pending({ viewerCanEnableAutoMerge: false }))?.action).toEqual({ kind: "none" });
    });

    it("says what review is missing when no check is running", () => {
      const noChecks = { mergeState: createPullRequestMergeState({ status: "blocked" }), checks: createMockPullRequestChecks("passing") };
      expect(bar({ ...noChecks, reviewDecision: "review_required" })?.status.text).toBe("Review required");
      expect(bar({ ...noChecks, reviewDecision: "changes_requested" })?.status.text).toBe("Changes requested");
    });
  });

  describe("scheduled auto-merge", () => {
    const scheduled = (method: "squash" | "merge" | "rebase", state: Parameters<typeof createPullRequestMergeState>[0] = {}) => ({
      mergeState: createPullRequestMergeState({ status: "blocked", autoMerge: { method }, ...state }),
    });

    it("says it is on with the scheduled method's verb and offers Cancel", () => {
      expect(bar(scheduled("rebase"), { selectedMethod: "squash" })).toMatchObject({
        status: { text: "Auto-merge is on", subText: "Rebases when checks pass" },
        action: { kind: "cancel-auto-merge" },
        method: "rebase",
      });
    });

    it("offers no Cancel to a viewer GitHub does not let cancel", () => {
      expect(bar(scheduled("squash", { viewerCanDisableAutoMerge: false }))?.action).toEqual({ kind: "none" });
    });
  });

  it("offers no merge action on a queue-required base, whatever else is true", () => {
    const queue = { queueRequired: true };
    expect(bar({ mergeState: createPullRequestMergeState({ ...queue }) })).toMatchObject({
      status: { text: "Ready to merge" },
      action: { kind: "none" },
    });
    expect(bar({ mergeState: createPullRequestMergeState({ status: "blocked", ...queue }), checks: failing, viewerCanBypassMergeRequirements: true })?.action).toEqual({ kind: "none" });
    expect(bar({ mergeState: createPullRequestMergeState({ status: "blocked", autoMerge: { method: "squash" }, ...queue }) })?.action).toEqual({ kind: "none" });
  });
});

describe("pull request merge methods", () => {
  it("falls back to the default when the chosen method is no longer allowed", () => {
    const detail = createPullRequestDetail({ mergeMethods: ["merge"], defaultMergeMethod: "merge" });
    expect(resolvePullRequestMergeMethod(detail, "squash")).toBe("merge");
    expect(resolvePullRequestMergeMethod(detail, null)).toBe("merge");
  });

  it("words the armed button", () => {
    expect(pullRequestArmedMergeLabel("Squash and merge", false)).toBe("Confirm squash and merge");
    expect(pullRequestArmedMergeLabel("Squash and merge anyway", false)).toBe("Confirm squash and merge anyway");
    expect(pullRequestArmedMergeLabel("Merge when ready", true)).toBe("Confirm merge now");
  });
});
