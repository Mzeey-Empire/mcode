import { describe, expect, it } from "vitest";
import { formatRelativeCompact } from "./format-relative";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

describe("formatRelativeCompact", () => {
  it.each([
    [0, "now"],
    [1, "1m"],
    [59, "59m"],
    [60, "1h"],
    [23 * 60 + 59, "23h"],
    [24 * 60, "1d"],
    [49 * 60, "2d"],
  ])("reads %i minutes as %s", (minutes, label) => {
    expect(formatRelativeCompact(minutesAgo(minutes), NOW)).toBe(label);
  });

  it("treats an unreadable timestamp as now", () => {
    expect(formatRelativeCompact("not a date", NOW)).toBe("now");
  });
});
