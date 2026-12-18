import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { LiveWorkFold, WorkFold, workFoldLabel } from "../WorkFold";
import { deriveRunStatus } from "../../narrative/run-status";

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

  it("floors whole seconds, as the live clock does", () => {
    expect(workFoldLabel("completed", 6_900)).toBe("Worked for 6s");
    expect(workFoldLabel("errored", 7_999)).toBe("Failed after 7s");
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

describe("WorkFold grouping", () => {
  const OWNED = "transcript-row-step-1 transcript-row-step-2";

  it("names the rows it opened as its contents: the button controls a list the button labels", () => {
    const { getByRole } = render(<WorkFold label="Worked for 16s" expanded onToggle={vi.fn()} ownedRowIds={OWNED} />);
    const button = getByRole("button", { name: "Worked for 16s" });
    const group = getByRole("list", { name: "Worked for 16s" });
    expect(button.getAttribute("aria-controls")).toBe(group.id);
    // The rows are siblings in the virtual list; the group takes them over for assistive technology.
    expect(group).toHaveAttribute("aria-owns", OWNED);
  });

  it("controls nothing while closed, or when it opened no rows", () => {
    const closed = render(<WorkFold label="Worked for 16s" expanded={false} onToggle={vi.fn()} ownedRowIds={OWNED} />);
    expect(closed.getByRole("button")).not.toHaveAttribute("aria-controls");
    expect(closed.queryByRole("list")).toBeNull();
    closed.unmount();
    const empty = render(<WorkFold label="Worked for 16s" expanded onToggle={vi.fn()} />);
    expect(empty.getByRole("button")).not.toHaveAttribute("aria-controls");
    expect(empty.queryByRole("list")).toBeNull();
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

describe("turn header", () => {
  it("counts up and becomes the settled disclosure without replacing its header", () => {
    vi.setSystemTime(1000);
    const onToggle = vi.fn();
    const { getByText, getAllByRole, rerender } = render(<WorkFold label="" clock={{ startTime: 1000 }} expanded={false} onToggle={onToggle} />);
    const header = getAllByRole("button")[0];
    // One form from the first frame, so the header's width does not flip when the first second passes.
    expect(getByText("Working for 0s")).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(999); });
    expect(getByText("Working for 0s")).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1); });
    expect(getByText("Working for 1s")).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(getByText("Working for 2s")).toBeInTheDocument();
    expect(getAllByRole("button")).toHaveLength(1);
    expect(header).toBeDisabled();
    rerender(<WorkFold label="Worked for 2s" expanded={false} onToggle={onToggle} />);
    expect(getAllByRole("button")).toEqual([header]);
    expect(getByText("Worked for 2s")).toBeInTheDocument();
    fireEvent.click(header!);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});

describe("LiveWorkFold", () => {
  it("opens with Enter and closes with Space while keeping focus and aria-expanded", async () => {
    vi.useRealTimers();
    const user = userEvent.setup();
    function Disclosure() {
      const [expanded, setExpanded] = useState(false);
      return <LiveWorkFold
        status={{ label: "Thinking", icon: "layers" }}
        stepCount={3} canOpen
        expanded={expanded}
        onToggle={() => setExpanded((value) => !value)}
      />;
    }
    const { getByRole } = render(<Disclosure />);
    const button = getByRole("button", { name: "Thinking 3 steps" });
    await user.tab();
    expect(button).toHaveFocus();
    await user.keyboard("{Enter}");
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    expect(button).toHaveAttribute("aria-expanded", "true");
    await user.keyboard(" ");
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button).toHaveFocus();
  });

  it("puts the count and live sentence in one toggle and paints feedback before mounting steps", () => {
    const onToggle = vi.fn();
    const { getByRole, getAllByTestId, getByTestId, rerender } = render(<LiveWorkFold status={{ label: "Checking the tests", icon: "layers" }} stepCount={25} canOpen expanded={false} onToggle={onToggle} />);
    expect(getAllByTestId("live-work-block")).toHaveLength(1);
    const button = getByRole("button", { name: "Checking the tests 25 steps" });
    expect(getByTestId("live-work-block")).toHaveTextContent("Checking the tests");
    expect(button).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(onToggle).toHaveBeenCalledTimes(0);
    act(() => { vi.advanceTimersToNextFrame(); });
    expect(onToggle).toHaveBeenCalledTimes(0);
    act(() => { vi.advanceTimersToNextFrame(); });
    expect(onToggle).toHaveBeenCalledTimes(1);
    rerender(<LiveWorkFold status={{ label: "Checking the tests", icon: "layers" }} stepCount={25} canOpen expanded onToggle={onToggle} />);
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "false");
    act(() => { vi.advanceTimersToNextFrame(); });
    expect(onToggle).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersToNextFrame(); });
    expect(onToggle).toHaveBeenCalledTimes(2);
  });

  it("names only the step count and the live activity", () => {
    const { getByRole } = render(<LiveWorkFold status={{ label: "Running tests", icon: "layers" }} stepCount={25} canOpen expanded={false} onToggle={vi.fn()} />);
    expect(getByRole("button", { name: "Running tests 25 steps" })).toBeInTheDocument();
  });

  it("shows only live activity with no count or chevron when no steps have finished", () => {
    const { getByTestId, queryByRole, queryByText } = render(<LiveWorkFold status={{ label: "Thinking", icon: "layers" }} stepCount={0} canOpen={false} expanded={false} onToggle={vi.fn()} />);
    const row = getByTestId("live-work-block");
    expect(row).toHaveTextContent("Thinking");
    expect(queryByText(/steps?/)).not.toBeInTheDocument();
    expect(queryByRole("button")).not.toBeInTheDocument();
    expect(row.querySelector("svg.lucide-chevron-right")).toBeNull();
    expect(row.querySelector('[data-steps-icon]')).toBeNull();
    expect(row.querySelector("svg")).not.toBeNull();
  });

  it("puts the step count beside the label in the settled footer's type, and not at the row's far edge", () => {
    const { getByRole, getByTestId } = render(<LiveWorkFold status={{ label: "Thinking", icon: "layers", kind: "thinking" }} stepCount={3} canOpen expanded={false} onToggle={vi.fn()} />);
    const button = getByRole("button", { name: "Thinking 3 steps" });
    expect(button.firstElementChild?.matches("svg.lucide-brain")).toBe(true);
    expect(getByTestId("live-step-count").previousElementSibling).toHaveTextContent("Thinking");
    expect(getByTestId("live-step-count")).toHaveTextContent("3 steps");
    // The settled footer's count is plain text of its own style, so the live one carries no glyph and no auto margin.
    expect(button.querySelector("[data-steps-icon]")).toBeNull();
    expect(getByTestId("live-step-count").className).not.toMatch(/ml-auto/);
    expect(getByTestId("live-step-count").className).toMatch(/text-body-small/);
  });

  it("names the latest finished step after the count, and truncates it before the label", () => {
    const { getByRole, getByTestId, rerender } = render(<LiveWorkFold status={{ label: "Thinking", icon: "layers", kind: "thinking" }} stepCount={2} lastStep="Read replay-approval.txt" canOpen expanded={false} onToggle={vi.fn()} />);
    expect(getByRole("button", { name: /^Thinking 2 steps\s+·\s+Read replay-approval\.txt$/ })).toBeInTheDocument();
    expect(getByTestId("live-step-count").nextElementSibling).toBe(getByTestId("live-last-step"));
    // The footer reads "3 steps · label"; the dot's leading space must survive, which nowrap alone would collapse.
    expect(getByTestId("live-last-step").textContent).toBe(" · Read replay-approval.txt");    // Only this span may give way, so a long command never pushes the label or the count out of the row.
    expect(getByTestId("live-last-step").className).toMatch(/min-w-0/);
    expect(getByTestId("live-step-count").className).toMatch(/shrink-0/);
    rerender(<LiveWorkFold status={{ label: "Thinking", icon: "layers", kind: "thinking" }} stepCount={2} canOpen expanded={false} onToggle={vi.fn()} />);
    expect(getByRole("button", { name: "Thinking 2 steps" })).toBeInTheDocument();
  });

  it("keeps the label and the count at full width and lets only the last step truncate", () => {
    const { getByTestId, getByRole } = render(<LiveWorkFold status={{ label: "Waiting on subagents", icon: "layers", kind: "thinking" }} stepCount={3} lastStep="Ran Get-PSDrive -PSProvider FileSystem" canOpen expanded={false} onToggle={vi.fn()} />);
    const label = getByTestId("live-status-label");
    expect(label).toHaveTextContent("Waiting on subagents");
    // In a narrow column the label must never shrink or fade out ("Waiting on subage"); the count never shrinks either.
    expect(label.className).toMatch(/\bshrink-0\b/);
    expect(label.className).not.toMatch(/min-w-0|text-fade/);
    expect(getByTestId("live-step-count").className).toMatch(/\bshrink-0\b/);
    expect(getByTestId("live-step-count").className).not.toMatch(/min-w-0|text-fade/);
    // The last step is the one truncating element in the row: it can shrink to nothing, and its fade replaces a hard clip.
    expect([...getByRole("button").querySelectorAll(".text-fade")]).toEqual([getByTestId("live-last-step")]);
    expect(getByTestId("live-last-step").className).toMatch(/min-w-0/);
    expect(getByTestId("live-last-step").className).not.toMatch(/\bshrink-0\b/);
  });

  it("has no truncating element when there is no last step", () => {
    const { getByRole } = render(<LiveWorkFold status={{ label: "Thinking", icon: "layers", kind: "thinking" }} stepCount={3} canOpen expanded={false} onToggle={vi.fn()} />);
    expect(getByRole("button").querySelector(".text-fade")).toBeNull();
  });

  it.each(["Answering", "Working"])("shows the count but no chevron or button when the row has nothing to open (%s)", (label) => {
    const { getByTestId, queryByRole } = render(<LiveWorkFold status={{ label, icon: "layers" }} stepCount={2} canOpen={false} expanded={false} onToggle={vi.fn()} />);
    const row = getByTestId("live-work-block");
    expect(row).toHaveTextContent(`${label} 2 steps`);
    expect(row.querySelector("svg.lucide-chevron-right")).toBeNull();
    expect(queryByRole("button")).not.toBeInTheDocument();
  });

  it("ends the row with its chevron, so it reads as the toggle for the label and the steps and not a divider between them", () => {
    const { getByRole } = render(<LiveWorkFold status={{ label: "Thinking", icon: "layers", kind: "thinking" }} stepCount={3} lastStep="Listed targets" canOpen expanded={false} onToggle={vi.fn()} />);
    const button = getByRole("button");
    expect(button.lastElementChild?.matches("svg.lucide-chevron-right")).toBe(true);
  });

  it("shows a chevron whenever the row can open, even before any step has finished", () => {
    const { getByRole } = render(<LiveWorkFold status={{ label: "Thinking", icon: "layers" }} stepCount={0} canOpen expanded={false} onToggle={vi.fn()} />);
    expect(getByRole("button").querySelector("svg.lucide-chevron-right")).not.toBeNull();
  });

  it.each([
    ["Bash", "Running bun run lint", "lucide-terminal"],
    ["Edit", "Editing app.ts", "lucide-pencil"],
    ["mcp__mcode__task_status", "Checking a task", "lucide-list-checks"],
    ["mcp__mcode__task_cancel", "Cancelling a task", "lucide-circle-slash"],
    [undefined, "Thinking", "lucide-brain"],
  ])("shows the activity icon for %s beside its live label", (toolName, label, iconClass) => {
    const status = deriveRunStatus({
      stopPending: false, compacting: false, subagentsRunning: false, answering: false,
      activeTool: toolName ? { id: "tool", toolName, toolInput: { command: "bun run lint", file_path: "app.ts" }, output: null, isError: false, isComplete: false } : undefined,
    });
    const { getByTestId } = render(<LiveWorkFold status={status} stepCount={0} canOpen={false} expanded={false} onToggle={vi.fn()} />);
    const row = getByTestId("live-work-block");
    const icon = row.querySelector(`svg.${iconClass}`);
    expect(icon).not.toBeNull();
    expect(icon?.nextElementSibling).toHaveTextContent(label);
  });

  it("shows a writing icon, not the tool wrench, while the reply streams", () => {
    const status = deriveRunStatus({ stopPending: false, compacting: false, subagentsRunning: false, answering: true });
    const { getByTestId } = render(<LiveWorkFold status={status} stepCount={0} canOpen={false} expanded={false} onToggle={vi.fn()} />);
    const row = getByTestId("live-work-block");
    expect(row).toHaveTextContent("Answering");
    expect(row.querySelector("svg.lucide-pen-line")).not.toBeNull();
    expect(row.querySelector("svg.lucide-wrench")).toBeNull();
  });
});
