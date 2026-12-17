import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { TurnMetaLine, turnMetaLabel } from "../TurnMetaLine";

afterEach(cleanup);

describe("turnMetaLabel", () => {
  it.each([
    [{ steps: 7, subagents: 1 }, "7 steps · 1 sub-agent"],
    [{ steps: 1, subagents: 0 }, "1 step"],
    [{ steps: 3, subagents: 2 }, "3 steps · 2 sub-agents"],
    [{ steps: 0, subagents: 0 }, ""],
  ])("formats %o as %s", (counts, label) => {
    expect(turnMetaLabel(counts)).toBe(label);
  });
});

describe("TurnMetaLine", () => {
  it("shows only the duration for a tool-free continuation, never a zero step count", () => {
    const { getByTestId } = render(<TurnMetaLine steps={0} subagents={0} durationMs={3_000} />);
    expect(getByTestId("turn-meta-line").textContent).toBe("Worked for 3s");
  });
  it("keeps counts out of the header variant", () => {
    const { getByTestId } = render(<TurnMetaLine steps={3} subagents={1} durationMs={3_000} header />);
    expect(getByTestId("turn-meta-line").textContent).toBe("Worked for 3s");
  });
  it.each([
    ["cancelled", 4_000, "Stopped after 4s"],
    ["interrupted", 4_000, "Interrupted after 4s"],
    ["errored", 4_000, "Failed after 4s"],
    ["cancelled", undefined, "Stopped"],
    ["interrupted", undefined, "Interrupted"],
    ["errored", undefined, "Failed"],
  ] as const)("names a %s header turn as %s", (outcome, durationMs, label) => {
    const { getByTestId } = render(<TurnMetaLine steps={0} subagents={0} durationMs={durationMs} header outcome={outcome} />);
    expect(getByTestId("turn-meta-line").textContent).toBe(label);
  });
  it("shows only the counts", () => {
    const { getByTestId } = render(<TurnMetaLine steps={4} subagents={1} />);
    expect(getByTestId("turn-meta-line").textContent).toBe("4 steps · 1 sub-agent");
  });

  it("renders nothing for a turn with no steps", () => {
    const { container } = render(<TurnMetaLine steps={0} subagents={0} />);
    expect(container).toBeEmptyDOMElement();
  });
});
