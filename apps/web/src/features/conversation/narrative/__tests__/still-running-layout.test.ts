import { describe, expect, it } from "vitest";
import type { StillRunningMember } from "../outlived-work";
import { hiddenWorkSummary, layoutStillRunning } from "../still-running-layout";

const tiles = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `t${index}`, needsYou: false }));
const needs = (tile: { needsYou: boolean }) => tile.needsYou;
const ids = (list: readonly { id: string }[]) => list.map((tile) => tile.id);

describe("layoutStillRunning", () => {
  it("shows up to four tiles with no \"+N\" tile", () => {
    const { visible, hidden } = layoutStillRunning(tiles(4), needs);
    expect(visible).toHaveLength(4);
    expect(hidden).toEqual([]);
  });

  it("shows three tiles and holds the rest past four", () => {
    const { visible, hidden } = layoutStillRunning(tiles(6), needs);
    expect(ids(visible)).toEqual(["t0", "t1", "t2"]);
    expect(ids(hidden)).toEqual(["t3", "t4", "t5"]);
  });

  it("promotes a hidden tile that needs the user over the latest visible one that does not, keeping start order", () => {
    const list = tiles(6);
    list[5]!.needsYou = true;
    const { visible, hidden } = layoutStillRunning(list, needs);
    expect(ids(visible)).toEqual(["t0", "t1", "t5"]);
    expect(ids(hidden)).toEqual(["t2", "t3", "t4"]);
  });
});

describe("hiddenWorkSummary", () => {
  const member = (id: string, finishedAt?: number): StillRunningMember => ({ kind: "agent", id, startedAt: "2026-10-10T10:00:00.000Z", finishedAt });

  it("counts working and finished members apart", () => {
    expect(hiddenWorkSummary([member("a"), member("b"), member("c", 1)])).toBe("+2 working, 1 finished");
  });

  it("names only the state that has members", () => {
    expect(hiddenWorkSummary([member("a"), member("b")])).toBe("+2 working");
    expect(hiddenWorkSummary([member("a", 1)])).toBe("+1 finished");
  });
});
