import { describe, expect, it } from "vitest";
import type { StillRunningMember } from "../../narrative/outlived-work";
import type { MessageListItem } from "../message-list-virtualization";
import { runningWorkMarker, runningWorkWindow, sameRunningWorkMarker, type RowEdges } from "../running-work-marker";

const command = (id: string, finishedAt?: number): StillRunningMember => ({
  kind: "command", id, startedAt: "2026-08-11T12:00:00.000Z", label: `run ${id}`, ...(finishedAt === undefined ? {} : { finishedAt }),
});
const block = (messageId: string, members: StillRunningMember[]): MessageListItem => ({
  key: `still-running:${messageId}`, type: "still-running", messageId, members,
});

// A 225px scroller below a 44px pinned prompt band, as at 200% zoom.
const WINDOW = { top: 36, bottom: 117 };
const at = (rows: Record<string, RowEdges>) => (key: string) => rows[key];

describe("the window a reader sees", () => {
  // 200% zoom, sleep 50 running: the pinned prompt is 37px, and its solid strip runs on to 91px to hide the Still running
  // heading whole. The block sits at -2..91 from the inset's edge, so all of it is under the band.
  const block91 = [block("a1", [command("c1")])];
  const edges = at({ "still-running:a1": { top: -2, bottom: 91 } });

  it("counts the strip under the pinned prompt as covered, so a block hidden there raises the marker", () => {
    const window = runningWorkWindow({ bandCover: 37 + 54, insetGap: 16, visibleHeight: 225 });
    expect(runningWorkMarker({ items: block91, edgesOf: edges, window })).toEqual({ count: 1, rowKey: "still-running:a1", direction: "above" });
  });

  it("reads the same block as in view when only the band's own height is known", () => {
    // What the window was before the strip counted: the block's 70px below the band's edge passed for visible.
    const window = runningWorkWindow({ bandCover: 37, insetGap: 16, visibleHeight: 225 });
    expect(runningWorkMarker({ items: block91, edgesOf: edges, window })).toBeNull();
  });

  it("starts at the top inset when no band is up", () => {
    expect(runningWorkWindow({ bandCover: undefined, insetGap: 16, visibleHeight: 225 })).toEqual({ top: 0, bottom: 225 });
  });
});

describe("the running work marker", () => {
  it("shows while a command runs and its block sits above the window, pointing up at it", () => {
    const marker = runningWorkMarker({
      items: [block("a1", [command("c1")])],
      edgesOf: at({ "still-running:a1": { top: -140, bottom: -64 } }),
      window: WINDOW,
    });
    expect(marker).toEqual({ count: 1, rowKey: "still-running:a1", direction: "above" });
  });

  it("points down when the block lies past the window's bottom", () => {
    const marker = runningWorkMarker({
      items: [block("a1", [command("c1")])],
      edgesOf: at({ "still-running:a1": { top: 300, bottom: 376 } }),
      window: WINDOW,
    });
    expect(marker?.direction).toBe("below");
  });

  it("stays away while the block is in view", () => {
    const marker = runningWorkMarker({
      items: [block("a1", [command("c1")])],
      edgesOf: at({ "still-running:a1": { top: 40, bottom: 116 } }),
      window: WINDOW,
    });
    expect(marker).toBeNull();
  });

  it("counts a sliver of the heading as out of view, so the chat does not look finished", () => {
    // 30px of the block shows above the composer, as in the frame where the pill covered it.
    const marker = runningWorkMarker({
      items: [block("a1", [command("c1")])],
      edgesOf: at({ "still-running:a1": { top: 87, bottom: 163 } }),
      window: WINDOW,
    });
    expect(marker).toMatchObject({ count: 1, direction: "below" });
  });

  it("points up when only a sliver of the block's foot shows below the pinned prompt", () => {
    // The block's last 10px sit in the window, so it is out of view but its bottom edge is below the window's top.
    const marker = runningWorkMarker({
      items: [block("a1", [command("c1")])],
      edgesOf: at({ "still-running:a1": { top: -66, bottom: 46 } }),
      window: WINDOW,
    });
    expect(marker).toMatchObject({ count: 1, direction: "above" });
  });

  it("goes away once every row has finished, even while a finished row waits to leave", () => {
    const marker = runningWorkMarker({
      items: [block("a1", [command("c1", 1_000), command("c2", 1_000)])],
      edgesOf: at({ "still-running:a1": { top: -140, bottom: -64 } }),
      window: WINDOW,
    });
    expect(marker).toBeNull();
  });

  it("counts only the rows still running, across every turn's block, and leads to the newest block", () => {
    const marker = runningWorkMarker({
      items: [
        block("a1", [command("c1"), command("c2", 1_000)]),
        block("a2", [command("c3"), command("c4")]),
      ],
      edgesOf: at({
        "still-running:a1": { top: -400, bottom: -324 },
        "still-running:a2": { top: -140, bottom: -64 },
      }),
      window: WINDOW,
    });
    expect(marker).toEqual({ count: 3, rowKey: "still-running:a2", direction: "above" });
  });

  it("stays away when any block with running work is in view", () => {
    const marker = runningWorkMarker({
      items: [block("a1", [command("c1")]), block("a2", [command("c2")])],
      edgesOf: at({
        "still-running:a1": { top: -400, bottom: -324 },
        "still-running:a2": { top: 40, bottom: 116 },
      }),
      window: WINDOW,
    });
    expect(marker).toBeNull();
  });

  it("is absent when no turn left work behind", () => {
    expect(runningWorkMarker({ items: [], edgesOf: at({}), window: WINDOW })).toBeNull();
  });

  it("compares markers by what they say, so an unchanged frame renders nothing", () => {
    const marker = { count: 1, rowKey: "k", direction: "above" } as const;
    expect(sameRunningWorkMarker(marker, { ...marker })).toBe(true);
    expect(sameRunningWorkMarker(marker, { ...marker, count: 2 })).toBe(false);
    expect(sameRunningWorkMarker(marker, null)).toBe(false);
    expect(sameRunningWorkMarker(null, null)).toBe(true);
  });
});
