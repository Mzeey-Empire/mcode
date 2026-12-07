// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { BranchComparison } from "@mcode/contracts/git";
import type { RightPanelState } from "../stores/diffStore";
import { reviewViewAvailability } from "../lib/review-views";
import {
  useDiffStore,
  COMPOSER_MIN_WIDTH,
  PANEL_MIN_WIDTH,
  PANEL_SPLIT_GAP_PX,
  maxPanelWidthInSplit,
  getDefaultPanelWidthPx,
  createDefaultRightPanelState,
  createRightPanelState,
  effectiveBranchOperands,
} from "../stores/diffStore";

describe("diffStore", () => {
  beforeEach(() => {
    useDiffStore.setState({
      previewUrlByThread: {},
      rightPanelByThread: {},
      rightPanelFallbackByWorkspace: {},
      reviewFilesVisibleByScope: {},
      snapshotsByThread: {},
      snapshotsLoadingByThread: {},
      reviewTurnsByThread: {},
      selectedTurnByThread: {},
      viewMode: "turn",
      reviewViewByThread: {},
      reviewViewManuallySelectedByThread: {},
      selectedCommitSha: null,
      renderMode: "unified",
      lineWrapByThread: {},
      inlineDiffCache: {},
      diffRevisionByScope: {},
      branchComparison: null,
      branchComparisonKey: null,
      branchSelectionByScope: {},
      branchResolvedRevisionByScope: {},
    });
  });

  describe("Review Files visibility", () => {
    it("starts closed per scope and persists only explicit choices", () => {
      const store = useDiffStore.getState();

      expect(store.getReviewFilesVisible("thread-1")).toBe(false);
      store.setReviewFilesVisible("thread-1", true);

      expect(useDiffStore.getState().getReviewFilesVisible("thread-1")).toBe(true);
      expect(useDiffStore.getState().getReviewFilesVisible("thread-2")).toBe(false);
      expect(localStorage.getItem("mcode.review-files-visible.v1")).toContain('"thread-1":true');
    });
  });

  describe("commit picker operand", () => {
    it("resets the picked commit when the active view changes", () => {
      const { setSelectedCommitSha, setViewMode } = useDiffStore.getState();
      setSelectedCommitSha("abc1234");
      setViewMode("commit");
      expect(useDiffStore.getState().selectedCommitSha).toBeNull();
    });
  });

  describe("per-thread Review view default + sticky override", () => {
    const clean = { hasTurnChanges: false, isDirty: false } as const;
    // Unknown probe and turn list: every view counts as available.
    const all = reviewViewAvailability("thread", null, null);

    it("resolves the change-state default until the user picks a view", () => {
      const { getReviewView } = useDiffStore.getState();
      expect(getReviewView("thread-1", { hasTurnChanges: true, isDirty: false }, all)).toBe("turn");
      expect(getReviewView("thread-1", { hasTurnChanges: false, isDirty: true }, all)).toBe("unstaged");
      expect(getReviewView("thread-1", clean, all)).toBe("branch");
    });

    it("re-evaluates live as change state changes while no pick is made", () => {
      const { getReviewView } = useDiffStore.getState();
      expect(getReviewView("thread-1", clean, all)).toBe("branch");
      expect(getReviewView("thread-1", { hasTurnChanges: true, isDirty: false }, all)).toBe("turn");
    });

    it("sticks to the user's pick and stops re-evaluating change state", () => {
      const { setReviewViewForThread, getReviewView } = useDiffStore.getState();
      setReviewViewForThread("thread-1", "cumulative");
      expect(useDiffStore.getState().viewMode).toBe("cumulative");
      expect(getReviewView("thread-1", { hasTurnChanges: true, isDirty: true }, all)).toBe("cumulative");
    });

    it("keeps the override per thread — a sibling keeps its own default", () => {
      const { setReviewViewForThread, getReviewView } = useDiffStore.getState();
      setReviewViewForThread("thread-1", "staged");
      expect(getReviewView("thread-1", { hasTurnChanges: true, isDirty: false }, all)).toBe("staged");
      expect(getReviewView("thread-2", { hasTurnChanges: true, isDirty: false }, all)).toBe("turn");
    });

    it("drops both the picked view and the override flag on clearThread", () => {
      const { setReviewViewForThread, clearThread, getReviewView } = useDiffStore.getState();
      setReviewViewForThread("thread-1", "staged");
      clearThread("thread-1");
      const state = useDiffStore.getState();
      expect(state.reviewViewByThread["thread-1"]).toBeUndefined();
      expect(state.reviewViewManuallySelectedByThread["thread-1"]).toBeUndefined();
      expect(getReviewView("thread-1", clean, all)).toBe("branch");
    });

    it("clearThread leaves a sibling thread's override intact", () => {
      const { setReviewViewForThread, clearThread, getReviewView } = useDiffStore.getState();
      setReviewViewForThread("thread-1", "staged");
      setReviewViewForThread("thread-2", "branch");
      clearThread("thread-1");
      expect(getReviewView("thread-2", { hasTurnChanges: true, isDirty: false }, all)).toBe("branch");
    });
  });

  describe("Turn view operand", () => {
    it("stores a pinned turn and a return to following per thread", () => {
      const { setReviewTurnForThread } = useDiffStore.getState();
      setReviewTurnForThread("thread-1", "msg-2");
      setReviewTurnForThread("thread-2", "latest");
      expect(useDiffStore.getState().selectedTurnByThread).toEqual({ "thread-1": "msg-2", "thread-2": "latest" });
      setReviewTurnForThread("thread-1", "latest");
      expect(useDiffStore.getState().selectedTurnByThread["thread-1"]).toBe("latest");
    });

    it("drops the thread's selection on clearThread", () => {
      const { setReviewTurnForThread, clearThread } = useDiffStore.getState();
      setReviewTurnForThread("thread-1", "msg-2");
      setReviewTurnForThread("thread-2", "msg-9");
      clearThread("thread-1");
      expect(useDiffStore.getState().selectedTurnByThread).toEqual({ "thread-2": "msg-9" });
    });
  });

  describe("Branch operands", () => {
    const comparison = (overrides: Partial<BranchComparison> = {}): BranchComparison => ({
      base: "refs/remotes/origin/main",
      compare: "refs/heads/feature",
      isUnborn: false,
      isComparisonAvailable: true,
      ...overrides,
    });
    const key = "ws-1:thread-1";
    const operands = () => {
      const state = useDiffStore.getState();
      return effectiveBranchOperands(state.branchComparison, state.branchSelectionByScope[key]);
    };

    it("diffs the resolved default until the user picks", () => {
      useDiffStore.getState().resolveBranchComparison(comparison(), key, 1);
      expect(operands()).toEqual({ base: "refs/remotes/origin/main", compare: "refs/heads/feature" });
    });

    it("names no base when the default comparison is unavailable", () => {
      useDiffStore.getState().resolveBranchComparison(
        comparison({ base: "refs/heads/main", compare: "refs/heads/main", isComparisonAvailable: false }),
        key,
        1,
      );
      expect(operands()).toBeNull();
    });

    it("keeps a picked pair across a revision-bump re-resolve", () => {
      const { resolveBranchComparison, setBranchSelection } = useDiffStore.getState();
      resolveBranchComparison(comparison(), key, 1);
      setBranchSelection(key, { base: "refs/heads/mcode-3f2a", compare: "refs/remotes/origin/main" });

      resolveBranchComparison(comparison(), key, 2);

      expect(operands()).toEqual({ base: "refs/heads/mcode-3f2a", compare: "refs/remotes/origin/main" });
      expect(useDiffStore.getState().branchResolvedRevisionByScope[key]).toBe(2);
    });

    it("does not carry a pick into another scope", () => {
      const { resolveBranchComparison, setBranchSelection } = useDiffStore.getState();
      resolveBranchComparison(comparison(), key, 1);
      setBranchSelection(key, { base: "refs/heads/mcode-3f2a", compare: "refs/remotes/origin/main" });

      resolveBranchComparison(comparison(), "ws-1:thread-2", 1);
      const state = useDiffStore.getState();

      expect(effectiveBranchOperands(state.branchComparison, state.branchSelectionByScope["ws-1:thread-2"])).toEqual({
        base: "refs/remotes/origin/main",
        compare: "refs/heads/feature",
      });
    });

    it("drops the scope's pick on clearThread", () => {
      const { resolveBranchComparison, setBranchSelection, clearThread } = useDiffStore.getState();
      resolveBranchComparison(comparison(), key, 1);
      setBranchSelection(key, { base: "refs/heads/main", compare: "refs/heads/feature" });

      clearThread("thread-1");

      const state = useDiffStore.getState();
      expect(state.branchSelectionByScope[key]).toBeUndefined();
      expect(state.branchResolvedRevisionByScope[key]).toBeUndefined();
    });

    it("drops the scope's pick on clearWorkspace", () => {
      const { resolveBranchComparison, setBranchSelection, clearWorkspace } = useDiffStore.getState();
      resolveBranchComparison(comparison(), key, 1);
      setBranchSelection(key, { base: "refs/heads/main", compare: "refs/heads/feature" });

      clearWorkspace("ws-1");

      const state = useDiffStore.getState();
      expect(state.branchSelectionByScope[key]).toBeUndefined();
      expect(state.branchResolvedRevisionByScope[key]).toBeUndefined();
    });
  });

  describe("line wrap", () => {
    it("defaults to wrapped for threads with no stored preference", () => {
      const { getLineWrap } = useDiffStore.getState();
      expect(getLineWrap("thread-1")).toBe(true);
    });

    it("toggles and stores preference per thread", () => {
      const { toggleLineWrap, getLineWrap } = useDiffStore.getState();
      expect(getLineWrap("thread-1")).toBe(true);
      toggleLineWrap("thread-1");
      expect(getLineWrap("thread-1")).toBe(false);
      expect(getLineWrap("thread-2")).toBe(true);
      toggleLineWrap("thread-1");
      expect(getLineWrap("thread-1")).toBe(true);
    });

    it("clears stored preference when the thread is cleared", () => {
      const { toggleLineWrap, getLineWrap, clearThread } = useDiffStore.getState();
      toggleLineWrap("thread-1");
      expect(getLineWrap("thread-1")).toBe(false);
      clearThread("thread-1");
      expect(getLineWrap("thread-1")).toBe(true);
      expect(useDiffStore.getState().lineWrapByThread["thread-1"]).toBeUndefined();
    });
  });

  describe("hide whitespace", () => {
    beforeEach(() => {
      localStorage.clear();
      useDiffStore.setState({ ignoreWhitespaceByThread: {} });
    });

    it("survives a reload per thread and forgets a cleared thread", async () => {
      useDiffStore.getState().toggleIgnoreWhitespace("thread-1");
      useDiffStore.getState().toggleIgnoreWhitespace("thread-2");
      useDiffStore.getState().clearThread("thread-2");

      vi.resetModules();
      const { useDiffStore: reloaded } = await import("../stores/diffStore");
      expect(reloaded.getState().getIgnoreWhitespace("thread-1")).toBe(true);
      expect(reloaded.getState().getIgnoreWhitespace("thread-2")).toBe(false);
      expect(reloaded.getState().getIgnoreWhitespace("thread-3")).toBe(false);
    });

    it("forgets the preference once turned back off", async () => {
      useDiffStore.getState().toggleIgnoreWhitespace("thread-1");
      useDiffStore.getState().toggleIgnoreWhitespace("thread-1");

      vi.resetModules();
      const { useDiffStore: reloaded } = await import("../stores/diffStore");
      expect(reloaded.getState().getIgnoreWhitespace("thread-1")).toBe(false);
    });
  });

  describe("diff revisions", () => {
    it("increments per mutable diff scope", () => {
      const { bumpDiffRevision } = useDiffStore.getState();
      bumpDiffRevision("thread-1");
      bumpDiffRevision("thread-1");
      bumpDiffRevision("workspace-1");

      expect(useDiffStore.getState().diffRevisionByScope["thread-1"]).toBe(2);
      expect(useDiffStore.getState().diffRevisionByScope["workspace-1"]).toBe(1);
    });

    it("evicts inline diff cache entries for the refreshed mutable scope", () => {
      const { cacheInlineDiff, bumpDiffRevision } = useDiffStore.getState();
      cacheInlineDiff("thread-1", "branch", "origin/main...feat/x", "src/a.ts", "diff-a", 1);
      cacheInlineDiff("thread-2", "branch", "origin/main...feat/y", "src/b.ts", "diff-b", 1);

      bumpDiffRevision("thread-1");

      const state = useDiffStore.getState();
      expect(state.inlineDiffCache["thread-1:branch:origin/main...feat/x:1:src/a.ts"]).toBeUndefined();
      expect(state.inlineDiffCache["thread-2:branch:origin/main...feat/y:1:src/b.ts"]).toBe("diff-b");
    });

    it("keeps revisions of the same file under distinct keys", () => {
      const { cacheInlineDiff } = useDiffStore.getState();
      cacheInlineDiff("thread-1", "branch", "origin/main...feat/x", "src/a.ts", "diff-v1", 1);
      cacheInlineDiff("thread-1", "branch", "origin/main...feat/x", "src/a.ts", "diff-v2", 2);

      const state = useDiffStore.getState();
      expect(state.inlineDiffCache["thread-1:branch:origin/main...feat/x:1:src/a.ts"]).toBe("diff-v1");
      expect(state.inlineDiffCache["thread-1:branch:origin/main...feat/x:2:src/a.ts"]).toBe("diff-v2");
    });

    it("evicts cumulative inline diff cache when snapshots refresh", () => {
      const { cacheInlineDiff, setSnapshots } = useDiffStore.getState();
      cacheInlineDiff("thread-1", "cumulative", "thread-1", "src/a.ts", "old", 0);
      cacheInlineDiff("thread-1", "snapshot", "s1", "src/a.ts", "snapshot", 0);

      setSnapshots("thread-1", []);

      const state = useDiffStore.getState();
      expect(state.inlineDiffCache["thread-1:cumulative:thread-1:0:src/a.ts"]).toBeUndefined();
      expect(state.inlineDiffCache["thread-1:snapshot:s1:0:src/a.ts"]).toBe("snapshot");
    });
  });

  describe("getRightPanel", () => {
    it("should return defaults for unknown workspace", () => {
      const { getRightPanel } = useDiffStore.getState();
      expect(getRightPanel("unknown")).toEqual(createDefaultRightPanelState());
    });

    it("should return stored state for known workspace", () => {
      const { showRightPanel, getRightPanel } = useDiffStore.getState();
      showRightPanel("ws-1");
      expect(getRightPanel("ws-1").visible).toBe(true);
    });
  });

  describe("toggleRightPanel", () => {
    it("should flip visibility for one workspace", () => {
      const { toggleRightPanel, getRightPanel } = useDiffStore.getState();
      toggleRightPanel("ws-1");
      expect(getRightPanel("ws-1").visible).toBe(true);
      toggleRightPanel("ws-1");
      expect(getRightPanel("ws-1").visible).toBe(false);
    });

    it("should not affect other workspaces", () => {
      const { toggleRightPanel, getRightPanel } = useDiffStore.getState();
      toggleRightPanel("ws-1");
      expect(getRightPanel("ws-2").visible).toBe(false);
    });
  });

  describe("showRightPanel / hideRightPanel", () => {
    it("showRightPanel sets visible true without affecting width", () => {
      const { showRightPanel, setRightPanelWidth, getRightPanel } = useDiffStore.getState();
      setRightPanelWidth("ws-1", null, 500);
      showRightPanel("ws-1");
      const panel = getRightPanel("ws-1");
      expect(panel.visible).toBe(true);
      expect(panel.width).toBe(500);
    });

    it("hideRightPanel sets visible false without affecting tab", () => {
      const { showRightPanel, hideRightPanel, setRightPanelTab, getRightPanel } = useDiffStore.getState();
      showRightPanel("ws-1");
      setRightPanelTab("ws-1", null, "changes");
      hideRightPanel("ws-1");
      const panel = getRightPanel("ws-1");
      expect(panel.visible).toBe(false);
      expect(panel.activeTab).toBe("changes");
    });
  });

  describe("setRightPanelWidth", () => {
    it("should update width for one workspace", () => {
      const { setRightPanelWidth, getRightPanel } = useDiffStore.getState();
      setRightPanelWidth("ws-1", null, 500);
      expect(getRightPanel("ws-1").width).toBe(500);
      expect(getRightPanel("ws-2").width).toBe(getDefaultPanelWidthPx());
    });

    it("should clamp width to PANEL_MIN_WIDTH", () => {
      const { setRightPanelWidth, getRightPanel } = useDiffStore.getState();
      setRightPanelWidth("ws-1", null, 100);
      expect(getRightPanel("ws-1").width).toBe(PANEL_MIN_WIDTH);
    });

    it("preserves store identity when the effective width and source are unchanged", () => {
      const { setRightPanelWidth } = useDiffStore.getState();
      setRightPanelWidth("ws-1", null, 500, "user");
      const previousState = useDiffStore.getState();
      const subscriber = vi.fn();
      const unsubscribe = useDiffStore.subscribe(subscriber);

      setRightPanelWidth("ws-1", null, 500, "user");

      expect(useDiffStore.getState()).toBe(previousState);
      expect(subscriber).not.toHaveBeenCalled();
      unsubscribe();
    });
  });

  describe("maxPanelWidthInSplit", () => {
    it("reserves the composer's minimum from the row width", () => {
      const split = 1200;
      expect(maxPanelWidthInSplit(split)).toBe(
        split - COMPOSER_MIN_WIDTH - PANEL_SPLIT_GAP_PX,
      );
    });

    it("never returns below PANEL_MIN_WIDTH", () => {
      expect(maxPanelWidthInSplit(500)).toBe(PANEL_MIN_WIDTH);
    });
  });

  describe("setRightPanelTab", () => {
    it("keeps one Terminal tool however many terminal records the scope holds", () => {
      const { ensureRightPanelTab, setRightPanelTab, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", "thread-1", "preview");
      ensureRightPanelTab("ws-1", "thread-1", "terminal");
      ensureRightPanelTab("ws-1", "thread-1", "terminal");
      setRightPanelTab("ws-1", "thread-1", "terminal");

      expect(getRightPanel("ws-1", "thread-1")).toMatchObject({
        tabInstances: [
          { id: "singleton:preview", type: "preview" },
          { id: "singleton:terminal", type: "terminal" },
        ],
        activeTabId: "singleton:terminal",
      });
    });

    it("opens a tool in the background without stealing focus", () => {
      const { ensureRightPanelTab, setRightPanelTab, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", "thread-1", "preview");

      ensureRightPanelTab("ws-1", "thread-1", "terminal");

      expect(getRightPanel("ws-1", "thread-1")).toMatchObject({
        activeTabId: "singleton:preview",
        openTabs: ["preview", "terminal"],
      });
    });

    it("migrates per-terminal rail instances to one Terminal tool at the first position", () => {
      // Built at runtime: the retired type name must not appear as a literal in source.
      const legacyActionType = ["action", "terminal"].join("-");
      const panel = createRightPanelState({
        visible: true,
        width: 500,
        tabInstances: [
          { id: "singleton:preview", type: "preview" },
          { id: "terminal:pty-1", type: "terminal" },
          { id: "singleton:changes", type: "changes" },
          { id: `${legacyActionType}:build`, type: legacyActionType },
          { id: "terminal:pty-2", type: "terminal" },
          { id: "singleton:retired", type: "retired" },
        ],
        activeTabId: `${legacyActionType}:build`,
      });

      expect(panel.tabInstances).toEqual([
        { id: "singleton:preview", type: "preview" },
        { id: "singleton:terminal", type: "terminal" },
        { id: "singleton:changes", type: "changes" },
      ]);
      expect(panel.activeTabId).toBe("singleton:terminal");
      expect(panel.activeTab).toBe("terminal");
    });

    it("drops the active selection when it pointed at a dropped tool", () => {
      const panel = createRightPanelState({
        visible: true,
        width: 500,
        tabInstances: [
          { id: "singleton:changes", type: "changes" },
          { id: "singleton:retired", type: "retired" },
        ],
        activeTabId: "singleton:retired",
      });

      expect(panel.tabInstances).toEqual([{ id: "singleton:changes", type: "changes" }]);
      expect(panel.activeTabId).toBeNull();
    });

    it("keeps canonical instance arrays by identity", () => {
      const tabInstances = [
        { id: "singleton:preview", type: "preview" },
        { id: "singleton:terminal", type: "terminal" },
      ] as const;
      const panel = createRightPanelState({ visible: true, width: 500, tabInstances, activeTabId: "singleton:terminal" });

      expect(panel.tabInstances).toBe(tabInstances);
    });

    it("preserves an explicit canonical null over a stale compatibility active tab", () => {
      const panel = createRightPanelState({
        visible: true,
        width: 500,
        tabInstances: [{ id: "singleton:changes", type: "changes" }],
        activeTabId: null,
        activeTab: "changes",
      });

      expect(panel.activeTabId).toBeNull();
      expect(panel.activeTab).toBe("tasks");
      expect(panel.openTabs).toEqual(["changes"]);
    });

    it("normalizes conflicting fallback and thread records from canonical instance state", () => {
      const conflictingFallback = {
        ...createDefaultRightPanelState(),
        visible: true,
        tabInstances: [{ id: "singleton:changes", type: "changes" }] as const,
        activeTabId: "singleton:changes",
        openTabs: [] as const,
        activeTab: "tasks" as const,
      } satisfies RightPanelState;
      const conflictingThread = {
        ...createDefaultRightPanelState(),
        visible: true,
        tabInstances: [{ id: "singleton:terminal", type: "terminal" }] as const,
        activeTabId: "singleton:terminal",
        openTabs: ["preview"] as const,
        activeTab: "preview" as const,
      } satisfies RightPanelState;
      useDiffStore.setState({
        rightPanelFallbackByWorkspace: { "ws-1": conflictingFallback },
        rightPanelByThread: { "thread-1": conflictingThread },
      });

      const { getRightPanel } = useDiffStore.getState();
      expect(getRightPanel("ws-1", "thread-untouched")).toMatchObject({
        tabInstances: [{ id: "singleton:changes", type: "changes" }],
        activeTabId: "singleton:changes",
        openTabs: ["changes"],
        activeTab: "changes",
      });
      expect(getRightPanel("ws-1", "thread-1")).toMatchObject({
        tabInstances: [{ id: "singleton:terminal", type: "terminal" }],
        activeTabId: "singleton:terminal",
        openTabs: ["terminal"],
        activeTab: "terminal",
      });
    });

    it("should update active tab for one workspace only", () => {
      const { setRightPanelTab, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", null, "changes");
      expect(getRightPanel("ws-1").activeTab).toBe("changes");
      expect(getRightPanel("ws-2").activeTab).toBe("tasks");
    });

    it("should support preview tab", () => {
      const { setRightPanelTab, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", null, "preview");
      expect(getRightPanel("ws-1").activeTab).toBe("preview");
    });

    it("defaults to no open tabs (empty-state card grid)", () => {
      const { getRightPanel } = useDiffStore.getState();
      expect(getRightPanel("ws-fresh").openTabs).toEqual([]);
    });

    it("opens a tab (adds it to openTabs) when first activated", () => {
      const { setRightPanelTab, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", null, "preview");
      expect(getRightPanel("ws-1").openTabs).toEqual(["preview"]);
      expect(getRightPanel("ws-1").activeTab).toBe("preview");
    });

    it("accumulates open tabs in open order without duplicating", () => {
      const { setRightPanelTab, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", null, "preview");
      setRightPanelTab("ws-1", null, "terminal");
      setRightPanelTab("ws-1", null, "preview"); // refocus, not reopen
      expect(getRightPanel("ws-1").openTabs).toEqual(["preview", "terminal"]);
      expect(getRightPanel("ws-1").activeTab).toBe("preview");
    });

    it("creates deterministic singleton instances in insertion order", () => {
      const { setRightPanelTab, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", null, "terminal");
      setRightPanelTab("ws-1", null, "preview");
      setRightPanelTab("ws-1", null, "changes");

      expect(getRightPanel("ws-1").tabInstances).toEqual([
        { id: "singleton:terminal", type: "terminal" },
        { id: "singleton:preview", type: "preview" },
        { id: "singleton:changes", type: "changes" },
      ]);
      expect(getRightPanel("ws-1").activeTabId).toBe("singleton:changes");
    });

    it("selects a tool by stable instance identity", () => {
      const { setRightPanelTab, setRightPanelTabInstance, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", null, "terminal");
      setRightPanelTab("ws-1", null, "preview");

      setRightPanelTabInstance("ws-1", null, "singleton:terminal");

      expect(getRightPanel("ws-1").activeTabId).toBe("singleton:terminal");
      expect(getRightPanel("ws-1").tabInstances).toEqual([
        { id: "singleton:terminal", type: "terminal" },
        { id: "singleton:preview", type: "preview" },
      ]);
    });
  });

  describe("reorderRightPanelTab", () => {
    it("moves instances without regrouping types and stops at boundaries", () => {
      const { setRightPanelTab, reorderRightPanelTab, getRightPanel } =
        useDiffStore.getState();
      setRightPanelTab("ws-1", null, "terminal");
      setRightPanelTab("ws-1", null, "preview");
      setRightPanelTab("ws-1", null, "changes");

      reorderRightPanelTab("ws-1", null, "singleton:changes", -1);
      expect(getRightPanel("ws-1").openTabs).toEqual([
        "terminal",
        "changes",
        "preview",
      ]);

      reorderRightPanelTab("ws-1", null, "singleton:terminal", -1);
      expect(getRightPanel("ws-1").openTabs).toEqual([
        "terminal",
        "changes",
        "preview",
      ]);
    });

    it("keeps thread and workspace fallback non-Terminal order independent", () => {
      const { setRightPanelTab, reorderRightPanelTab, getRightPanel } =
        useDiffStore.getState();
      for (const tab of ["terminal", "preview", "changes"] as const) {
        setRightPanelTab("ws-1", null, tab);
      }
      // ADR-0020 keeps workspace Terminal instances out of an untouched
      // thread, so reorder the surviving non-Terminal tabs in that scope.
      reorderRightPanelTab("ws-1", "thread-1", "singleton:changes", -1);

      expect(getRightPanel("ws-1", "thread-1").openTabs).toEqual([
        "changes",
        "preview",
      ]);
      expect(getRightPanel("ws-1").openTabs).toEqual([
        "terminal",
        "preview",
        "changes",
      ]);
    });
  });

  describe("closeRightPanelTab", () => {
    it("removes a tab from the open set", () => {
      const { setRightPanelTab, closeRightPanelTab, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", null, "preview");
      setRightPanelTab("ws-1", null, "terminal");
      closeRightPanelTab("ws-1", null, "preview");
      expect(getRightPanel("ws-1").openTabs).toEqual(["terminal"]);
    });

    it("moves focus to the most-recently-opened survivor when the active tab closes", () => {
      const { setRightPanelTab, closeRightPanelTab, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", null, "preview");
      setRightPanelTab("ws-1", null, "terminal"); // terminal is active
      closeRightPanelTab("ws-1", null, "terminal");
      expect(getRightPanel("ws-1").openTabs).toEqual(["preview"]);
      expect(getRightPanel("ws-1").activeTab).toBe("preview");
    });

    it("selects the item now at the removed index, then the previous item", () => {
      const {
        setRightPanelTab,
        closeRightPanelTabInstance,
        getRightPanel,
      } = useDiffStore.getState();
      setRightPanelTab("ws-1", null, "terminal");
      setRightPanelTab("ws-1", null, "preview");
      setRightPanelTab("ws-1", null, "changes");
      setRightPanelTab("ws-1", null, "preview");

      closeRightPanelTabInstance("ws-1", null, "singleton:preview");
      expect(getRightPanel("ws-1").activeTabId).toBe("singleton:changes");

      closeRightPanelTabInstance("ws-1", null, "singleton:changes");
      expect(getRightPanel("ws-1").activeTabId).toBe("singleton:terminal");
    });

    it("leaves the active tab unchanged when closing an inactive tab", () => {
      const { setRightPanelTab, closeRightPanelTab, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", null, "preview");
      setRightPanelTab("ws-1", null, "terminal"); // terminal is active
      closeRightPanelTab("ws-1", null, "preview");
      expect(getRightPanel("ws-1").activeTab).toBe("terminal");
    });

    it("closes the panel with its last tab and reopens on the empty state", () => {
      const { setRightPanelTab, closeRightPanelTab, getRightPanel, getRightPanelVisible, showRightPanel } =
        useDiffStore.getState();
      setRightPanelTab("ws-1", null, "preview");
      setRightPanelTab("ws-1", null, "terminal");
      showRightPanel("ws-1", null);
      closeRightPanelTab("ws-1", null, "preview");
      expect(getRightPanelVisible("ws-1", null)).toBe(true);

      closeRightPanelTab("ws-1", null, "terminal");
      expect(getRightPanel("ws-1").openTabs).toEqual([]);
      expect(getRightPanelVisible("ws-1", null)).toBe(false);

      showRightPanel("ws-1", null);
      expect(getRightPanelVisible("ws-1", null)).toBe(true);
      expect(getRightPanel("ws-1").openTabs).toEqual([]);
    });

    it("is a no-op when the tab is not open", () => {
      const { setRightPanelTab, closeRightPanelTab, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", null, "preview");
      closeRightPanelTab("ws-1", null, "terminal");
      expect(getRightPanel("ws-1").openTabs).toEqual(["preview"]);
      expect(getRightPanel("ws-1").activeTab).toBe("preview");
    });

    it("affects only the target workspace", () => {
      const { setRightPanelTab, closeRightPanelTab, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", null, "preview");
      setRightPanelTab("ws-2", null, "preview");
      closeRightPanelTab("ws-1", null, "preview");
      expect(getRightPanel("ws-1").openTabs).toEqual([]);
      expect(getRightPanel("ws-2").openTabs).toEqual(["preview"]);
    });
  });

  describe("subagent tabs", () => {
    const ids = () => useDiffStore.getState().getRightPanel("ws-1", "thread-1").tabInstances.map((tab) => tab.id);

    it("groups subagent tabs after the Subagents tool and opens Subagents when absent", () => {
      const { setRightPanelTab, openSubagentTab, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", "thread-1", "preview");
      openSubagentTab("ws-1", "thread-1", "a");
      setRightPanelTab("ws-1", "thread-1", "changes");
      openSubagentTab("ws-1", "thread-1", "b");

      expect(ids()).toEqual([
        "singleton:preview",
        "singleton:subagents",
        "subagent:a",
        "subagent:b",
        "singleton:changes",
      ]);
      const panel = getRightPanel("ws-1", "thread-1");
      expect(panel.activeTabId).toBe("subagent:b");
      expect(panel.activeTab).toBe("subagents");
      expect(panel.openTabs).toEqual(["preview", "subagents", "changes"]);
    });

    it("focuses an already open subagent tab instead of adding a second", () => {
      const { openSubagentTab, setRightPanelTab, getRightPanel } = useDiffStore.getState();
      openSubagentTab("ws-1", "thread-1", "a");
      setRightPanelTab("ws-1", "thread-1", "preview");
      openSubagentTab("ws-1", "thread-1", "a");

      expect(ids()).toEqual(["singleton:subagents", "subagent:a", "singleton:preview"]);
      expect(getRightPanel("ws-1", "thread-1").activeTabId).toBe("subagent:a");
    });

    it("caps the group at eight by dropping the oldest inactive tab", () => {
      const { openSubagentTab, setRightPanelTabInstance } = useDiffStore.getState();
      for (const entry of ["1", "2", "3", "4", "5", "6", "7", "8"]) openSubagentTab("ws-1", "thread-1", entry);
      setRightPanelTabInstance("ws-1", "thread-1", "subagent:1");
      openSubagentTab("ws-1", "thread-1", "9");

      expect(ids()).toEqual([
        "singleton:subagents",
        "subagent:1",
        "subagent:3",
        "subagent:4",
        "subagent:5",
        "subagent:6",
        "subagent:7",
        "subagent:8",
        "subagent:9",
      ]);
    });

    it("caps by opening order, not rail position, after a reorder", () => {
      const { openSubagentTab, reorderRightPanelTab } = useDiffStore.getState();
      for (const entry of ["1", "2", "3", "4", "5", "6", "7", "8"]) openSubagentTab("ws-1", "thread-1", entry);
      reorderRightPanelTab("ws-1", "thread-1", "subagent:2", -1);
      openSubagentTab("ws-1", "thread-1", "9");

      expect(ids()).toEqual([
        "singleton:subagents",
        "subagent:2",
        "subagent:3",
        "subagent:4",
        "subagent:5",
        "subagent:6",
        "subagent:7",
        "subagent:8",
        "subagent:9",
      ]);
    });

    it("closes every subagent tab with the Subagents tool and hides the panel with the last tab", () => {
      const { openSubagentTab, closeRightPanelTabInstance, showRightPanel, getRightPanel, getRightPanelVisible } =
        useDiffStore.getState();
      openSubagentTab("ws-1", "thread-1", "a");
      openSubagentTab("ws-1", "thread-1", "b");
      showRightPanel("ws-1", "thread-1");

      closeRightPanelTabInstance("ws-1", "thread-1", "subagent:b");
      expect(getRightPanel("ws-1", "thread-1").activeTabId).toBe("subagent:a");

      closeRightPanelTabInstance("ws-1", "thread-1", "singleton:subagents");
      expect(ids()).toEqual([]);
      expect(getRightPanelVisible("ws-1", "thread-1")).toBe(false);
    });

    it("reorders subagent tabs only within their group and moves tools past the group", () => {
      const { setRightPanelTab, openSubagentTab, reorderRightPanelTab } = useDiffStore.getState();
      openSubagentTab("ws-1", "thread-1", "a");
      openSubagentTab("ws-1", "thread-1", "b");
      setRightPanelTab("ws-1", "thread-1", "preview");

      reorderRightPanelTab("ws-1", "thread-1", "subagent:a", -1);
      expect(ids()).toEqual(["singleton:subagents", "subagent:a", "subagent:b", "singleton:preview"]);

      reorderRightPanelTab("ws-1", "thread-1", "subagent:b", -1);
      expect(ids()).toEqual(["singleton:subagents", "subagent:b", "subagent:a", "singleton:preview"]);

      reorderRightPanelTab("ws-1", "thread-1", "singleton:preview", -1);
      expect(ids()).toEqual(["singleton:preview", "singleton:subagents", "subagent:b", "subagent:a"]);
    });

    it("keeps subagent tabs per thread and out of the workspace fallback", () => {
      const { openSubagentTab, getRightPanel } = useDiffStore.getState();
      openSubagentTab("ws-1", "thread-1", "a");
      openSubagentTab("ws-1", "thread-2", "b");

      expect(ids()).toEqual(["singleton:subagents", "subagent:a"]);
      expect(getRightPanel("ws-1", "thread-2").tabInstances.map((tab) => tab.id))
        .toEqual(["singleton:subagents", "subagent:b"]);
      expect(getRightPanel("ws-1", "thread-3").tabInstances.some((tab) => tab.type === "subagent")).toBe(false);
      expect(getRightPanel("ws-1").tabInstances.some((tab) => tab.type === "subagent")).toBe(false);
    });
  });

  describe("pull request tabs", () => {
    const ids = (threadId = "thread-1") =>
      useDiffStore.getState().getRightPanel("ws-1", threadId).tabInstances.map((tab) => tab.id);

    it("groups PR tabs after the Pull requests list, opens the list when absent, and keeps the groups apart", () => {
      const { setRightPanelTab, openPullRequestTab, openSubagentTab, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", "thread-1", "preview");
      openSubagentTab("ws-1", "thread-1", "a");
      openPullRequestTab("ws-1", "thread-1", "acme/app#12");
      openPullRequestTab("ws-1", "thread-1", "acme/app#13");

      expect(ids()).toEqual([
        "singleton:preview",
        "singleton:subagents",
        "subagent:a",
        "singleton:pull-requests",
        "pull-request:acme/app#12",
        "pull-request:acme/app#13",
      ]);
      const panel = getRightPanel("ws-1", "thread-1");
      expect(panel.activeTabId).toBe("pull-request:acme/app#13");
      expect(panel.activeTab).toBe("pull-requests");
    });

    it("focuses the tab a PR already has instead of adding a second", () => {
      const { openPullRequestTab, setRightPanelTab, getRightPanel } = useDiffStore.getState();
      openPullRequestTab("ws-1", "thread-1", "acme/app#12");
      setRightPanelTab("ws-1", "thread-1", "preview");
      openPullRequestTab("ws-1", "thread-1", "acme/app#12");

      expect(ids()).toEqual(["singleton:pull-requests", "pull-request:acme/app#12", "singleton:preview"]);
      expect(getRightPanel("ws-1", "thread-1").activeTabId).toBe("pull-request:acme/app#12");
    });

    it("keeps its tabs when the user leaves the thread and returns", () => {
      const { openPullRequestTab, getRightPanel } = useDiffStore.getState();
      openPullRequestTab("ws-1", "thread-1", "acme/app#12");
      openPullRequestTab("ws-1", "thread-2", "acme/app#99");

      expect(getRightPanel("ws-1", "thread-2").tabInstances.map((tab) => tab.id))
        .toEqual(["singleton:pull-requests", "pull-request:acme/app#99"]);
      expect(ids("thread-1")).toEqual(["singleton:pull-requests", "pull-request:acme/app#12"]);
      expect(getRightPanel("ws-1").tabInstances.some((tab) => tab.type === "pull-request")).toBe(false);
    });

    it("closes a PR tab but never the list, even when asked by id", () => {
      const { openPullRequestTab, closeRightPanelTabInstance, closeRightPanelTab, getRightPanel } = useDiffStore.getState();
      openPullRequestTab("ws-1", "thread-1", "acme/app#12");
      openPullRequestTab("ws-1", "thread-1", "acme/app#13");

      closeRightPanelTabInstance("ws-1", "thread-1", "pull-request:acme/app#13");
      expect(getRightPanel("ws-1", "thread-1").activeTabId).toBe("pull-request:acme/app#12");

      closeRightPanelTabInstance("ws-1", "thread-1", "singleton:pull-requests");
      closeRightPanelTab("ws-1", "thread-1", "pull-requests");
      expect(ids()).toEqual(["singleton:pull-requests", "pull-request:acme/app#12"]);

      closeRightPanelTabInstance("ws-1", "thread-1", "pull-request:acme/app#12");
      expect(ids()).toEqual(["singleton:pull-requests"]);
      expect(getRightPanel("ws-1", "thread-1").activeTabId).toBe("singleton:pull-requests");
    });

    it("caps the group at eight by dropping the oldest inactive PR tab", () => {
      const { openPullRequestTab, setRightPanelTabInstance } = useDiffStore.getState();
      for (let number = 1; number <= 8; number += 1) openPullRequestTab("ws-1", "thread-1", `acme/app#${number}`);
      setRightPanelTabInstance("ws-1", "thread-1", "pull-request:acme/app#1");
      openPullRequestTab("ws-1", "thread-1", "acme/app#9");

      expect(ids()).toEqual([
        "singleton:pull-requests",
        "pull-request:acme/app#1",
        ...[3, 4, 5, 6, 7, 8, 9].map((number) => `pull-request:acme/app#${number}`),
      ]);
    });

    it("reorders PR tabs only within their group", () => {
      const { openPullRequestTab, openSubagentTab, reorderRightPanelTab } = useDiffStore.getState();
      openSubagentTab("ws-1", "thread-1", "a");
      openPullRequestTab("ws-1", "thread-1", "acme/app#12");
      openPullRequestTab("ws-1", "thread-1", "acme/app#13");

      reorderRightPanelTab("ws-1", "thread-1", "pull-request:acme/app#13", -1);
      expect(ids()).toEqual([
        "singleton:subagents",
        "subagent:a",
        "singleton:pull-requests",
        "pull-request:acme/app#13",
        "pull-request:acme/app#12",
      ]);
      // Already first in its group: another step up must not leap past the list into the Subagents group.
      reorderRightPanelTab("ws-1", "thread-1", "pull-request:acme/app#13", -1);
      expect(ids()[3]).toBe("pull-request:acme/app#13");
    });
  });

  // The threadless Browser/Terminal shell writes to one workspace-level fallback
  // record, which must survive having no thread active and persist across
  // navigation. See ADR-0020.
  describe("workspace fallback (threadless shell)", () => {
    it("retains visibility, width, and tab with no active thread", () => {
      const { showRightPanel, setRightPanelWidth, setRightPanelTab, getRightPanel } =
        useDiffStore.getState();
      showRightPanel("ws-1");
      setRightPanelWidth("ws-1", null, 520);
      setRightPanelTab("ws-1", null, "preview");

      const panel = getRightPanel("ws-1");
      expect(panel.visible).toBe(true);
      expect(panel.width).toBe(520);
      expect(panel.activeTab).toBe("preview");
    });

    it("writes threadless changes to the workspace fallback, never a thread record", () => {
      const { showRightPanel, setRightPanelTab } = useDiffStore.getState();
      showRightPanel("ws-1");
      setRightPanelTab("ws-1", null, "preview");

      const state = useDiffStore.getState();
      expect(state.rightPanelFallbackByWorkspace["ws-1"].visible).toBe(true);
      expect(state.rightPanelByThread).toEqual({});
    });

    it("keeps the fallback record when a thread is cleared", () => {
      const { showRightPanel, setRightPanelTab, clearThread, getRightPanel } =
        useDiffStore.getState();
      showRightPanel("ws-1");
      setRightPanelTab("ws-1", null, "changes");

      // Clearing a thread drops only that thread's record, not the fallback.
      clearThread("thread-1");

      const panel = getRightPanel("ws-1");
      expect(panel.visible).toBe(true);
      expect(panel.activeTab).toBe("changes");
    });
  });

  // The whole panel record is per-thread, read copy-on-write: a thread inherits
  // scope-neutral workspace fallback state until it writes its own entry, then
  // diverges. See ADR-0012 and ADR-0020.
  describe("per-thread panel state with workspace fallback (ADR-0012/0026)", () => {
    it("getRightPanelVisible defaults to closed for an unknown thread", () => {
      const { getRightPanelVisible } = useDiffStore.getState();
      expect(getRightPanelVisible("ws-1", "thread-1")).toBe(false);
    });

    it("showRightPanel with a thread opens only that thread", () => {
      const { showRightPanel, getRightPanelVisible } = useDiffStore.getState();
      showRightPanel("ws-1", "thread-1");
      expect(getRightPanelVisible("ws-1", "thread-1")).toBe(true);
      // thread-2 has no record and the fallback is closed, so it stays closed.
      expect(getRightPanelVisible("ws-1", "thread-2")).toBe(false);
    });

    it("hideRightPanel with a thread closes only that thread", () => {
      const { showRightPanel, hideRightPanel, getRightPanelVisible } = useDiffStore.getState();
      showRightPanel("ws-1", "thread-1");
      showRightPanel("ws-1", "thread-2");
      hideRightPanel("ws-1", "thread-1");
      expect(getRightPanelVisible("ws-1", "thread-1")).toBe(false);
      expect(getRightPanelVisible("ws-1", "thread-2")).toBe(true);
    });

    it("toggleRightPanel with a thread flips only that thread", () => {
      const { toggleRightPanel, getRightPanelVisible } = useDiffStore.getState();
      toggleRightPanel("ws-1", "thread-1");
      expect(getRightPanelVisible("ws-1", "thread-1")).toBe(true);
      toggleRightPanel("ws-1", "thread-1");
      expect(getRightPanelVisible("ws-1", "thread-1")).toBe(false);
    });

    it("an uncustomized thread inherits the workspace fallback record", () => {
      const { showRightPanel, setRightPanelWidth, setRightPanelTab, getRightPanel } =
        useDiffStore.getState();
      // Seed the fallback through the threadless shell.
      showRightPanel("ws-1");
      setRightPanelWidth("ws-1", null, 540);
      setRightPanelTab("ws-1", null, "preview");

      // A thread that has never written reads scope-neutral fallback state.
      const panel = getRightPanel("ws-1", "thread-untouched");
      expect(panel.visible).toBe(true);
      expect(panel.width).toBe(540);
      expect(panel.activeTab).toBe("preview");
    });

    it("does not leak the workspace Terminal tool into an untouched thread or its first write", () => {
      const { showRightPanel, setRightPanelWidth, setRightPanelTab, getRightPanel } =
        useDiffStore.getState();
      showRightPanel("ws-1");
      setRightPanelWidth("ws-1", null, 540, "user");
      setRightPanelTab("ws-1", null, "preview");
      setRightPanelTab("ws-1", null, "terminal");
      setRightPanelTab("ws-1", null, "changes");

      const untouched = getRightPanel("ws-1", "thread-untouched");
      expect(untouched).toMatchObject({
        visible: true,
        width: 540,
        widthSource: "user",
        tabInstances: [
          { id: "singleton:preview", type: "preview" },
          { id: "singleton:changes", type: "changes" },
        ],
        activeTabId: "singleton:changes",
        activeTab: "changes",
      });

      setRightPanelTab("ws-1", "thread-untouched", "terminal");

      expect(getRightPanel("ws-1", "thread-untouched").tabInstances).toEqual([
        { id: "singleton:preview", type: "preview" },
        { id: "singleton:changes", type: "changes" },
        { id: "singleton:terminal", type: "terminal" },
      ]);
      expect(getRightPanel("ws-1").tabInstances).toEqual([
        { id: "singleton:preview", type: "preview" },
        { id: "singleton:terminal", type: "terminal" },
        { id: "singleton:changes", type: "changes" },
      ]);
    });

    it("chooses the nearest surviving right tab when an inherited Terminal is active", () => {
      useDiffStore.setState({
        rightPanelFallbackByWorkspace: {
          "ws-1": createRightPanelState({
            visible: true,
            width: 440,
            tabInstances: [
              { id: "singleton:preview", type: "preview" },
              { id: "singleton:terminal", type: "terminal" },
              { id: "singleton:changes", type: "changes" },
            ],
            activeTabId: "singleton:terminal",
          }),
        },
      });

      expect(useDiffStore.getState().getRightPanel("ws-1", "thread-1")).toMatchObject({
        openTabs: ["preview", "changes"],
        activeTabId: "singleton:changes",
        activeTab: "changes",
      });
    });

    it("chooses the nearest surviving left tab when no right tab remains", () => {
      useDiffStore.setState({
        rightPanelFallbackByWorkspace: {
          "ws-1": createRightPanelState({
            visible: true,
            width: 440,
            tabInstances: [
              { id: "singleton:preview", type: "preview" },
              { id: "singleton:terminal", type: "terminal" },
            ],
            activeTabId: "singleton:terminal",
          }),
        },
      });

      expect(useDiffStore.getState().getRightPanel("ws-1", "thread-1")).toMatchObject({
        openTabs: ["preview"],
        activeTabId: "singleton:preview",
        activeTab: "preview",
      });
    });

    it("clears active selection when an inherited panel contains only the Terminal tool", () => {
      useDiffStore.setState({
        rightPanelFallbackByWorkspace: {
          "ws-1": createRightPanelState({
            visible: true,
            width: 440,
            tabInstances: [
              { id: "singleton:terminal", type: "terminal" },
            ],
            activeTabId: "singleton:terminal",
          }),
        },
      });

      expect(useDiffStore.getState().getRightPanel("ws-1", "thread-1")).toMatchObject({
        openTabs: [],
        activeTabId: null,
        activeTab: "tasks",
      });
    });

    it("preserves the order and active Terminal of an existing thread-owned record", () => {
      useDiffStore.setState({
        rightPanelByThread: {
          "thread-1": createRightPanelState({
            visible: true,
            width: 440,
            tabInstances: [
              { id: "singleton:terminal", type: "terminal" },
              { id: "singleton:changes", type: "changes" },
            ],
            activeTabId: "singleton:terminal",
          }),
        },
        rightPanelFallbackByWorkspace: {
          "ws-1": createRightPanelState({
            visible: true,
            width: 440,
            tabInstances: [{ id: "singleton:terminal", type: "terminal" }],
            activeTabId: "singleton:terminal",
          }),
        },
      });

      expect(useDiffStore.getState().getRightPanel("ws-1", "thread-1")).toMatchObject({
        tabInstances: [
          { id: "singleton:terminal", type: "terminal" },
          { id: "singleton:changes", type: "changes" },
        ],
        activeTabId: "singleton:terminal",
        activeTab: "terminal",
      });
    });

    it("a thread diverges into its own record on first write, leaving the fallback intact", () => {
      const { setRightPanelWidth, getRightPanel } = useDiffStore.getState();
      setRightPanelWidth("ws-1", null, 540); // seed the fallback
      setRightPanelWidth("ws-1", "thread-1", 700); // thread-1 diverges

      expect(getRightPanel("ws-1", "thread-1").width).toBe(700);
      // The fallback is untouched, so the threadless shell and a sibling thread
      // both still read 540.
      expect(getRightPanel("ws-1").width).toBe(540);
      expect(getRightPanel("ws-1", "thread-2").width).toBe(540);
    });

    it("keeps per-thread records independent across threads", () => {
      const { setRightPanelTab, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", "thread-1", "preview");
      setRightPanelTab("ws-1", "thread-2", "changes");
      expect(getRightPanel("ws-1", "thread-1").activeTab).toBe("preview");
      expect(getRightPanel("ws-1", "thread-2").activeTab).toBe("changes");
    });

    it("opening a thread does not open the threadless shell", () => {
      const { showRightPanel, getRightPanelVisible } = useDiffStore.getState();
      showRightPanel("ws-1", "thread-1");
      // The threadless shell reads the fallback, which is still closed.
      expect(getRightPanelVisible("ws-1")).toBe(false);
    });

    it("clearThread drops the thread's whole panel record", () => {
      const { showRightPanel, setRightPanelTab, clearThread, getRightPanelVisible } =
        useDiffStore.getState();
      showRightPanel("ws-1", "thread-1");
      setRightPanelTab("ws-1", "thread-1", "preview");
      clearThread("thread-1");
      expect(getRightPanelVisible("ws-1", "thread-1")).toBe(false);
      expect(useDiffStore.getState().rightPanelByThread["thread-1"]).toBeUndefined();
    });
  });

  // Copy-on-write divergence timing: a thread inherits the fallback *live* until
  // its first write, then snapshots and stops tracking it. See ADR-0020.
  describe("copy-on-write divergence timing (ADR-0012/0026)", () => {
    it("an undiverged thread tracks later fallback edits without Terminal instances", () => {
      const { setRightPanelTab, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", null, "preview");
      expect(getRightPanel("ws-1", "thread-1").activeTab).toBe("preview");

      // The thread has still not written, so a later fallback edit is reflected.
      setRightPanelTab("ws-1", null, "terminal");
      expect(getRightPanel("ws-1", "thread-1").activeTab).toBe("preview");
      expect(getRightPanel("ws-1", "thread-1").tabInstances).toEqual([
        { id: "singleton:preview", type: "preview" },
      ]);
      expect(useDiffStore.getState().rightPanelByThread["thread-1"]).toBeUndefined();
    });

    it("a diverged thread is frozen from later fallback edits", () => {
      const { setRightPanelTab, setRightPanelWidth, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", null, "preview");
      // The first write diverges thread-1, snapshotting the fallback's tab.
      setRightPanelWidth("ws-1", "thread-1", 650);

      // A later fallback edit must not leak into the now-independent thread.
      setRightPanelTab("ws-1", null, "changes");
      const panel = getRightPanel("ws-1", "thread-1");
      expect(panel.activeTab).toBe("preview");
      expect(panel.width).toBe(650);
      expect(getRightPanel("ws-1").activeTab).toBe("changes");
    });

    it("opening a thread copies scope-neutral fallback state without Terminal instances", () => {
      const { setRightPanelWidth, setRightPanelTab, showRightPanel, getRightPanel } =
        useDiffStore.getState();
      setRightPanelWidth("ws-1", null, 520);
      setRightPanelTab("ws-1", null, "terminal");

      // Diverging via visibility inherits the fallback's width and tab.
      showRightPanel("ws-1", "thread-1");
      const panel = getRightPanel("ws-1", "thread-1");
      expect(panel.visible).toBe(true);
      expect(panel.width).toBe(520);
      expect(panel.openTabs).toEqual([]);
      expect(panel.activeTabId).toBeNull();
      // The fallback itself stays hidden.
      expect(getRightPanel("ws-1").visible).toBe(false);
    });

    it("treats threadId undefined and null alike as the threadless fallback", () => {
      const { setRightPanelTab, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", undefined, "preview");
      expect(getRightPanel("ws-1").activeTab).toBe("preview");
      setRightPanelTab("ws-1", null, "terminal");
      expect(getRightPanel("ws-1").activeTab).toBe("terminal");
      expect(useDiffStore.getState().rightPanelByThread).toEqual({});
    });
  });

  describe("clearWorkspace", () => {
    it("drops the fallback but keeps a diverged thread's record", () => {
      const { setRightPanelTab, clearWorkspace, getRightPanel } = useDiffStore.getState();
      setRightPanelTab("ws-1", null, "preview"); // fallback
      setRightPanelTab("ws-1", "thread-1", "changes"); // thread-1 diverged

      clearWorkspace("ws-1");

      // The fallback is gone, but the thread keeps its own record; an
      // uncustomized thread reverts to defaults.
      expect(useDiffStore.getState().rightPanelFallbackByWorkspace["ws-1"]).toBeUndefined();
      expect(getRightPanel("ws-1", "thread-1").activeTab).toBe("changes");
      expect(getRightPanel("ws-1", "thread-2")).toEqual(createDefaultRightPanelState());
    });

    it("removes the fallback record for the given workspace", () => {
      const { showRightPanel, setRightPanelTab, clearWorkspace, getRightPanel } =
        useDiffStore.getState();
      showRightPanel("ws-1");
      setRightPanelTab("ws-1", null, "preview");

      clearWorkspace("ws-1");

      expect(useDiffStore.getState().rightPanelFallbackByWorkspace["ws-1"]).toBeUndefined();
      expect(getRightPanel("ws-1")).toEqual(createDefaultRightPanelState());
    });

    it("does not affect other workspaces", () => {
      const { showRightPanel, clearWorkspace, getRightPanel } = useDiffStore.getState();
      showRightPanel("ws-1");
      showRightPanel("ws-2");

      clearWorkspace("ws-1");

      expect(getRightPanel("ws-2").visible).toBe(true);
    });

    it("is a no-op for an unknown workspace", () => {
      const { clearWorkspace } = useDiffStore.getState();
      expect(() => clearWorkspace("nope")).not.toThrow();
      expect(useDiffStore.getState().rightPanelFallbackByWorkspace["nope"]).toBeUndefined();
    });
  });

  describe("setPreviewUrlForThread", () => {
    it("does not notify subscribers when the url is unchanged", () => {
      const { setPreviewUrlForThread } = useDiffStore.getState();
      setPreviewUrlForThread("thread-1", "https://a.test");
      const previewUrls = useDiffStore.getState().previewUrlByThread;
      const subscriber = vi.fn();
      const unsubscribe = useDiffStore.subscribe(subscriber);

      setPreviewUrlForThread("thread-1", "https://a.test");

      unsubscribe();
      expect(useDiffStore.getState().previewUrlByThread).toBe(previewUrls);
      expect(subscriber).not.toHaveBeenCalled();
    });
  });

  describe("clearThread", () => {
    it("should remove all per-thread entries", () => {
      const {
        setSnapshots,
        setSnapshotsLoading,
        setPreviewUrlForThread,
        clearThread,
      } =
        useDiffStore.getState();
      setSnapshots("thread-1", [{ id: "s1" } as never]);
      setSnapshotsLoading("thread-1", true);
      setPreviewUrlForThread("thread-1", "https://example.com");

      clearThread("thread-1");

      const state = useDiffStore.getState();
      expect(state.previewUrlByThread["thread-1"]).toBeUndefined();
      expect(state.snapshotsByThread["thread-1"]).toBeUndefined();
      expect(state.snapshotsLoadingByThread["thread-1"]).toBeUndefined();
    });

    it("should not affect other threads", () => {
      const { setSnapshots, setSnapshotsLoading, clearThread } =
        useDiffStore.getState();
      setSnapshots("thread-1", [{ id: "s1" } as never]);
      setSnapshots("thread-2", [{ id: "s2" } as never]);
      setSnapshotsLoading("thread-2", true);

      clearThread("thread-1");

      const state = useDiffStore.getState();
      expect(state.snapshotsByThread["thread-2"]).toHaveLength(1);
      expect(state.snapshotsLoadingByThread["thread-2"]).toBe(true);
    });
  });

  describe("reviewTurnsByThread", () => {
    it("is cleared by clearThread without touching other threads", () => {
      const turn = { messageId: "m1", ordinal: 1, createdAt: "2026-01-01T00:00:00Z", phase: "settled" as const,
        fileCount: 1, additions: 1, deletions: 0, evidence: "git" as const, availability: "available" as const };
      useDiffStore.getState().setReviewTurns("thread-1", [turn]);
      useDiffStore.getState().setReviewTurns("thread-2", [turn]);
      useDiffStore.getState().clearThread("thread-1");
      expect(useDiffStore.getState().reviewTurnsByThread["thread-1"]).toBeUndefined();
      expect(useDiffStore.getState().reviewTurnsByThread["thread-2"]).toHaveLength(1);
    });
  });

});
