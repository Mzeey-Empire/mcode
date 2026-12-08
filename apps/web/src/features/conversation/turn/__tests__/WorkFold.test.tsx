import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { LiveWorkFold, WorkFold, liveWorkFoldLabel, workFoldLabel } from "../WorkFold";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("workFoldLabel", () => {
  it.each([
    ["completed", "Worked for 1m 42s"],
    ["cancelled", "Stopped after 1m 42s"],
    ["interrupted", "Interrupted after 1m 42s"],
    ["errored", "Failed after 1m 42s"],
    [undefined, "Worked for 1m 42s"],
  ] as const)("names a %s turn by how it ended", (outcome, label) => {
    expect(workFoldLabel(outcome, 102_000)).toBe(label);
  });

  it.each([
    ["cancelled", "Stopped"],
    ["interrupted", "Interrupted"],
    ["errored", "Failed"],
    ["completed", "Worked"],
  ] as const)("retains the %s outcome when wall time is unknown", (outcome, label) => {
    expect(workFoldLabel(outcome, null)).toBe(label);
    expect(workFoldLabel(outcome, -1)).toBe(label);
  });

  it("rounds a sub-second turn up to one second", () => {
    expect(workFoldLabel("completed", 300)).toBe("Worked for 1s");
  });
});

describe("WorkFold", () => {
  it("reports its open state and toggles on click", () => {
    const onToggle = vi.fn();
    const { getByRole, rerender } = render(<WorkFold label="Worked for 3s" expanded={false} onToggle={onToggle} />);

    const button = getByRole("button", { name: "Worked for 3s" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(button);
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(<WorkFold label="Worked for 3s" expanded onToggle={onToggle} />);
    expect(button).toHaveAttribute("aria-expanded", "true");
  });
});

describe("WorkFold attention", () => {
  const attention = { failed: 1, needsYou: 2 };

  it("says what the closed work holds, in the visible name", () => {
    const { getByRole } = render(<WorkFold label="Worked for 3s" expanded={false} onToggle={vi.fn()} attention={attention} />);
    expect(getByRole("button", { name: "Worked for 3s 1 failed 2 needs you" })).toBeInTheDocument();
  });

  it("leaves the words out of an open fold, because its rows say it", () => {
    const { getByRole } = render(<WorkFold label="Worked for 3s" expanded onToggle={vi.fn()} attention={attention} />);
    expect(getByRole("button", { name: "Worked for 3s" })).toBeInTheDocument();
  });

  it.each([
    [{ failed: 1, needsYou: 0 }, "Worked for 3s 1 failed"],
    [{ failed: 0, needsYou: 1 }, "Worked for 3s 1 needs you"],
    [{ failed: 0, needsYou: 0 }, "Worked for 3s"],
  ])("shows only the counts above zero for %j", (counts, name) => {
    const { getByRole } = render(<WorkFold label="Worked for 3s" expanded={false} onToggle={vi.fn()} attention={counts} />);
    expect(getByRole("button", { name })).toBeInTheDocument();
  });

  it("colours failures and waits with their own roles", () => {
    const { getByText } = render(<WorkFold label="Worked for 3s" expanded={false} onToggle={vi.fn()} attention={attention} />);
    expect(getByText("1 failed")).toHaveClass("text-error");
    expect(getByText("2 needs you")).toHaveClass("text-status-label-attention");
  });
});

describe("LiveWorkFold", () => {
  it("reads Working for from the turn start and ticks once a second", () => {
    vi.setSystemTime(10_000);
    const { getByRole } = render(<LiveWorkFold startTime={10_000} expanded onToggle={vi.fn()} />);
    expect(getByRole("button", { name: "Working for 0s" })).toHaveAttribute("aria-expanded", "true");
    act(() => { vi.advanceTimersByTime(3_000); });
    expect(getByRole("button", { name: "Working for 3s" })).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(getByRole("button", { name: "Working for 1m 3s" })).toBeInTheDocument();
  });

  it("counts a failure in the closed live header without waiting for the turn to end", () => {
    vi.setSystemTime(0);
    const { getByRole } = render(<LiveWorkFold startTime={0} expanded={false} onToggle={vi.fn()} attention={{ failed: 1, needsYou: 0 }} />);
    expect(getByRole("button", { name: "Working for 0s 1 failed" })).toBeInTheDocument();
  });

  it("shows no time before the turn has a start", () => {
    expect(liveWorkFoldLabel(undefined, 5_000)).toBe("Working");
  });
});
