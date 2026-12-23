import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { TurnMetaLine, turnCountsLabel } from "../TurnMetaLine";

afterEach(cleanup);

describe("turnCountsLabel", () => {
  it.each([
    [{ steps: 7, subagents: 1 }, "7 steps · 1 sub-agent"],
    [{ steps: 1, subagents: 0 }, "1 step"],
    [{ steps: 3, subagents: 2 }, "3 steps · 2 sub-agents"],
    [{ steps: 0, subagents: 0 }, ""],
  ])("formats %o as %s", (counts, label) => {
    expect(turnCountsLabel(counts)).toBe(label);
  });
});

describe("TurnMetaLine", () => {
  it("shows the time of a turn with nothing to fold", () => {
    const { getByTestId } = render(<TurnMetaLine durationMs={3_000} />);
    expect(getByTestId("turn-meta-line").textContent).toBe("Worked for 3s");
  });
  it.each([
    ["cancelled", 4_000, "Stopped after 4s"],
    ["interrupted", 4_000, "Interrupted after 4s"],
    ["errored", 4_000, "Failed after 4s"],
    ["cancelled", undefined, "Stopped"],
    ["interrupted", undefined, "Interrupted"],
    ["errored", undefined, "Failed"],
  ] as const)("names a %s turn as %s", (outcome, durationMs, label) => {
    const { getByTestId } = render(<TurnMetaLine durationMs={durationMs} outcome={outcome} />);
    expect(getByTestId("turn-meta-line").textContent).toBe(label);
  });
});
