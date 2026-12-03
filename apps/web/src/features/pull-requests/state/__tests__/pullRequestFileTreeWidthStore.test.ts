// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  clampPullRequestFileTreeWidth,
  PULL_REQUEST_FILE_TREE_DEFAULT_WIDTHS,
  usePullRequestFileTreeWidthStore,
} from "../pullRequestFileTreeWidthStore";

const STORAGE_KEY = "mcode-pull-request-file-tree-width";

function storeStoredWidths(widths: unknown): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ state: { widths }, version: 0 }));
}

beforeEach(() => {
  localStorage.clear();
  usePullRequestFileTreeWidthStore.setState({ widths: { ...PULL_REQUEST_FILE_TREE_DEFAULT_WIDTHS } });
});

describe("clampPullRequestFileTreeWidth", () => {
  it.each([
    [100, 1000, 160],
    [300, 1000, 300],
    [900, 1000, 640],
    [500, 700, 460],
    [500, 400, 240],
    [Number.NaN, 1000, 160],
  ])("%s px in a %s px container on the screen is %s px", (width, container, expected) => {
    expect(clampPullRequestFileTreeWidth(width, container, "screen")).toBe(expected);
  });

  it("keeps the diff at least 240px wide beside a widened tree", () => {
    expect(clampPullRequestFileTreeWidth(900, 800, "screen")).toBe(560);
  });

  it("never caps the tree below its surface's old fixed width, however narrow the pane", () => {
    expect(clampPullRequestFileTreeWidth(900, 300, "screen")).toBe(240);
    expect(clampPullRequestFileTreeWidth(900, 300, "panel")).toBe(200);
    expect(clampPullRequestFileTreeWidth(100, 300, "panel")).toBe(160);
  });
});

describe("usePullRequestFileTreeWidthStore", () => {
  it("remembers a width for each surface on its own, and resets one surface alone", () => {
    usePullRequestFileTreeWidthStore.getState().setWidth("screen", 300);
    usePullRequestFileTreeWidthStore.getState().setWidth("panel", 180);
    expect(usePullRequestFileTreeWidthStore.getState().widths).toEqual({ screen: 300, panel: 180 });

    usePullRequestFileTreeWidthStore.getState().resetWidth("screen");
    expect(usePullRequestFileTreeWidthStore.getState().widths).toEqual({ screen: 240, panel: 180 });
  });

  it("restores stored widths after a restart", async () => {
    storeStoredWidths({ screen: 310, panel: 170 });

    await usePullRequestFileTreeWidthStore.persist.rehydrate();

    expect(usePullRequestFileTreeWidthStore.getState().widths).toEqual({ screen: 310, panel: 170 });
  });

  it("does not let stored data it cannot use size the tree", async () => {
    storeStoredWidths({ screen: "wide", panel: 9_000_000 });

    await usePullRequestFileTreeWidthStore.persist.rehydrate();

    expect(usePullRequestFileTreeWidthStore.getState().widths).toEqual({ screen: 240, panel: 640 });
  });
});
