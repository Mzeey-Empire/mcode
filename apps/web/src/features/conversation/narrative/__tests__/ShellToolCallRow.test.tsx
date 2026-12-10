import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ToolCall } from "@/transport/types";
import { ShellToolCallRow } from "../ShellToolCallRow";
import { ActiveToolRow } from "../ActiveToolRow";
import { ToolSummaryLine } from "../ToolSummaryLine";

const call: ToolCall = {
  id: "command", toolName: "Bash", toolInput: { command: "echo hello" },
  output: "hello", isError: false, isComplete: false,
};

// The tooltip repeats the same words while it is open, so read the button's own announcement.
function copyStatus(label: string): HTMLElement {
  return within(screen.getByRole("button", { name: label })).getByRole("status");
}

async function openShellPanel(toggle: HTMLElement): Promise<void> {
  await act(async () => {
    fireEvent.click(toggle);
  });
}

describe("ShellToolCallRow automatic expansion", () => {
  it.each([
    ["queued", "Queued command"],
    ["waiting", "Waiting for approval"],
    ["denied", "Denied command"],
  ] satisfies [NonNullable<ToolCall["status"]>, string][])("shows %s without claiming execution", async (status, label) => {
    render(<ShellToolCallRow toolCall={{ ...call, status, isComplete: status === "denied", durationMs: 20_000 }} />);
    const toggle = screen.getByRole("button", { name: new RegExp(`^${label}`) });
    expect(toggle).toHaveTextContent(`${label}echo hello`);
    expect(toggle).not.toHaveTextContent("20s");
    await openShellPanel(toggle);
    expect(within(screen.getByRole("region", { name: "Shell output" })).queryByText(/exit code/)).toBeNull();
    expect(screen.queryByText("Running command")).toBeNull();
  });

  it("counts denied commands separately from commands that ran", () => {
    render(<ToolSummaryLine group={{ calls: [
      { ...call, id: "allowed", isComplete: true },
      { ...call, id: "denied", status: "denied", isComplete: true },
    ] }} />);
    expect(screen.getByRole("button")).toHaveTextContent(/^Ran 1 command · 1 denied$/);
  });

  it("does not construct a completed transcript before disclosure", async () => {
    const { container } = render(<ShellToolCallRow toolCall={{ ...call, isComplete: true }} />);
    const toggle = screen.getByRole("button", { name: /^Ran command/ });
    expect(screen.queryByRole("region", { name: "Shell output" })).toBeNull();
    expect(toggle).not.toHaveAttribute("aria-controls");
    expect(container.querySelector('[data-slot="tooltip-trigger"]')).toBeNull();
    fireEvent.pointerEnter(screen.getByText("echo hello"));
    expect(container.querySelector('[data-slot="tooltip-trigger"]')).toHaveTextContent("echo hello");
    await openShellPanel(toggle);
    const panel = screen.getByRole("region", { name: "Shell output" });
    expect(panel).toBeVisible();
    expect(toggle).toHaveAttribute("aria-controls", panel.id);
  });

  it("stays collapsed while running until clicked", async () => {
    render(<ShellToolCallRow toolCall={call} />);
    const toggle = screen.getByRole("button", { name: /^Running command/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("region", { name: "Shell output" })).toBeNull();
    await openShellPanel(toggle);
    expect(screen.getByRole("region", { name: "Shell output" })).toBeVisible();
  });

  it("keeps a manual open when output arrives", async () => {
    const { rerender } = render(<ShellToolCallRow toolCall={{ ...call, output: null }} />);
    await openShellPanel(screen.getByRole("button", { name: /^Running command/ }));
    rerender(<ShellToolCallRow toolCall={{ ...call, output: "more output" }} />);
    await act(async () => {});
    expect(screen.getByRole("button", { name: /^Running command/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("more output")).toBeVisible();
  });

  it("keeps a completed transcript through its collapse transition", () => {
    const { container } = render(<ShellToolCallRow toolCall={{ ...call, isComplete: true }} />);
    const toggle = screen.getByRole("button", { name: /^Ran command/ });
    fireEvent.click(toggle, { detail: 1 });
    fireEvent.click(toggle, { detail: 1 });
    const panel = container.querySelector<HTMLElement>('[aria-label="Shell output"]');
    expect(panel).not.toBeNull();
    expect(toggle).toHaveAttribute("aria-controls", panel?.id);
    const collapsible = container.querySelector(".grid");
    if (!collapsible) throw new Error("Expected shell collapsible.");
    fireEvent.transitionEnd(collapsible, { propertyName: "grid-template-rows" });
    expect(container.querySelector('[aria-label="Shell output"]')).toBeNull();
    expect(toggle).not.toHaveAttribute("aria-controls");
  });

  it("unmounts a closed transcript at once for a keyboard toggle", () => {
    render(<ShellToolCallRow toolCall={{ ...call, isComplete: true }} />);
    const toggle = screen.getByRole("button", { name: /^Ran command/ });
    fireEvent.click(toggle, { detail: 0 });
    fireEvent.click(toggle, { detail: 0 });

    expect(screen.queryByRole("region", { name: "Shell output" })).toBeNull();
    expect(toggle).not.toHaveAttribute("aria-controls");
  });

  it("unmounts a closed transcript immediately when reduced motion is enabled", () => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const matchMedia = vi.spyOn(window, "matchMedia").mockReturnValue({ ...media, matches: true });
    render(<ShellToolCallRow toolCall={{ ...call, isComplete: true }} />);
    const toggle = screen.getByRole("button", { name: /^Ran command/ });
    fireEvent.click(toggle);
    fireEvent.click(toggle);

    expect(screen.queryByRole("region", { name: "Shell output" })).toBeNull();
    expect(toggle).not.toHaveAttribute("aria-controls");
    matchMedia.mockRestore();
  });

  it("reads a finished command as command then duration", () => {
    render(<ShellToolCallRow toolCall={{ ...call, isComplete: true, durationMs: 2_000 }} />);
    expect(screen.getByRole("button", { name: /^Ran command/ })).toHaveTextContent(/^Ran commandecho hello2s$/);
  });

  it.each(["Bash", "command_execution"])("labels a failed %s command and preserves its exit code in the transcript", async (toolName) => {
    render(<ShellToolCallRow toolCall={{ ...call, toolName, isComplete: true, isError: true, exitCode: 3, durationMs: 3_000 }} />);
    const toggle = screen.getByRole("button", { name: /^Ran command/ });
    expect(toggle).toHaveTextContent(/^Ran commandecho hellofailed3s$/);
    await openShellPanel(toggle);
    expect(within(screen.getByRole("region", { name: "Shell output" })).getByText("exit code 3", { exact: true })).toBeVisible();
  });

  it("shows no duration for a running command", () => {
    render(<ActiveToolRow toolCall={{ ...call, durationMs: 4_000 }} />);
    expect(screen.getByRole("button", { name: /^Running command/ })).toHaveTextContent(/^Running commandecho hello$/);
  });
});

describe("Shell transcript controls", () => {
  it("copies command and output separately without changing whitespace", async () => {
    const user = userEvent.setup();
    const command = "printf 'a  b'\n\techo end";
    const output = "a  b\n\tend\n";
    render(<ShellToolCallRow toolCall={{ ...call, toolInput: { command }, output }} />);
    await user.click(screen.getByRole("button", { name: /^Running command/ }));
    await user.click(screen.getByRole("button", { name: "Copy command" }));
    expect(await navigator.clipboard.readText()).toBe(command);
    await user.click(screen.getByRole("button", { name: "Copy output" }));
    expect(await navigator.clipboard.readText()).toBe(output);
    expect(copyStatus("Copy command")).toHaveTextContent("Copied");
    expect(copyStatus("Copy output")).toHaveTextContent("Copied");
  });

  it("reports a clipboard failure without claiming success and lets the user retry", async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("Denied"));
    render(<ShellToolCallRow toolCall={call} />);
    await user.click(screen.getByRole("button", { name: /^Running command/ }));
    await user.click(screen.getByRole("button", { name: "Copy output" }));
    await waitFor(() => expect(copyStatus("Copy output")).toHaveTextContent("Copy failed. Try again."));
    await user.click(screen.getByRole("button", { name: "Copy output" }));
    expect(await navigator.clipboard.readText()).toBe(call.output);
    expect(copyStatus("Copy output")).toHaveTextContent("Copied");
    write.mockRestore();
  });

  it.each([
    ["exit code 0", { isComplete: true, exitCode: 0 }],
    ["exit code 2", { isComplete: true, isError: true, exitCode: 2 }],
  ])("shows %s only when the record holds it", async (label, state) => {
    render(<ShellToolCallRow toolCall={{ ...call, ...state }} />);
    await openShellPanel(screen.getByRole("button", { name: /^Ran command/ }));
    expect(within(screen.getByRole("region", { name: "Shell output" })).getByText(label)).toBeVisible();
  });

  it.each([
    ["running", { isComplete: false }],
    ["finished without an exit code", { isComplete: true }],
    ["cancelled", { isComplete: true, isCancelled: true }],
  ])("invents no exit code or outcome footer for a command that is %s", async (_name, state) => {
    render(<ShellToolCallRow toolCall={{ ...call, ...state }} />);
    await openShellPanel(screen.getByRole("button", { name: /^(Running|Ran) command/ }));
    const panel = screen.getByRole("region", { name: "Shell output" });
    expect(within(panel).queryByText(/exit code|Success|Running|cancelled/)).toBeNull();
  });

  it("renders output-only content without a synthetic command or command copy action", async () => {
    const user = userEvent.setup();
    render(<ShellToolCallRow toolCall={{ ...call, toolInput: {}, output: "Completion event capture ready" }} />);
    await user.click(screen.getByRole("button", { name: /^Running command/ }));
    expect(screen.getByText("Completion event capture ready")).toBeVisible();
    expect(screen.queryByText("Command unavailable")).toBeNull();
    expect(screen.queryByText("$")).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy command" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Copy output" }));
    expect(await navigator.clipboard.readText()).toBe("Completion event capture ready");
  });
});
