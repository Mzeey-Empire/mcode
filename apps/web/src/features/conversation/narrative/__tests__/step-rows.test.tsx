import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolCall } from "@/transport/types";
import { ToolCallDetailRow, ToolSummaryLine } from "../ToolSummaryLine";
import type { ToolGroup } from "../types";

const NOW = 100_000;

function call(id: string, toolName: string, toolInput: Record<string, unknown>, overrides: Partial<ToolCall> = {}): ToolCall {
  return { id, toolName, toolInput, output: "ok", isError: false, isComplete: true, startedAt: NOW - 10_000, ...overrides };
}

const read = (name: string, overrides: Partial<ToolCall> = {}) => call(`read-${name}`, "Read", { file_path: `src/${name}` }, overrides);
const grep = (pattern: string) => call(`grep-${pattern}`, "Grep", { pattern });

describe("a step's live row", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("names the running call in place, ticks, and settles into the summary", () => {
    const first = read("a.ts");
    const running = read("b.ts", { isComplete: false, output: null, startedAt: NOW - 4_000 });
    const view = render(<ToolSummaryLine group={{ calls: [first, running] }} live={running} />);

    const live = screen.getByRole("button", { name: /Reading files/ });
    expect(live).toHaveTextContent(/^Reading filesb\.ts4s$/);
    expect(live.querySelector("[data-slot='spinner']")).not.toBeNull();
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(live).toHaveTextContent("6s");

    // The search starts after the read it follows, as a real run does.
    const next = { ...grep("TODO"), startedAt: NOW };
    view.rerender(<ToolSummaryLine group={{ calls: [first, { ...running, isComplete: true }, { ...next, isComplete: false }] }} live={{ ...next, isComplete: false, startedAt: NOW }} />);
    expect(screen.getByRole("button", { name: /Searching the codebase/ })).toBe(live);

    view.rerender(<ToolSummaryLine group={{ calls: [first, { ...running, isComplete: true }, next] }} />);
    const summary = screen.getByRole("button", { name: /Read 2 files, searched a pattern/ });
    expect(summary).toBe(live);
    expect(summary).toHaveClass("w-fit");
  });
});

describe("a settled step's children", () => {
  it.each([false, true])("discloses recorded read output when isError is %s", (isError) => {
    const toolCall = read("output.ts", { isError, output: "Recorded file content" });
    render(<ul><ToolCallDetailRow toolCall={toolCall} /></ul>);
    const toggle = screen.getByRole("button", { name: /^Read/ });
    expect(screen.queryByRole("region", { name: "Tool output" })).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByRole("region", { name: "Tool output" })).toHaveTextContent("Recorded file content");
    fireEvent.click(toggle);
    expect(screen.queryByRole("region", { name: "Tool output" })).toBeNull();
  });

  it("leaves a read without recorded output non-interactive with its chevron slot reserved", () => {
    render(<ul><ToolCallDetailRow toolCall={read("empty.ts", { output: null })} /></ul>);
    expect(screen.queryByRole("button")).toBeNull();
    const row = screen.getByText("empty.ts").closest("div.min-h-6");
    expect(row?.lastElementChild).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByRole("region", { name: "Tool output" })).toBeNull();
  });

  function open(group: ToolGroup) {
    render(<ToolSummaryLine group={group} />);
    fireEvent.click(screen.getByRole("button", { name: /^(Read|Searched|Ran|Edited)/ }), { detail: 1 });
  }

  it.each([2, 4])("discloses each merged call's recorded output in a group of %s reads", (count) => {
    const reads = Array.from({ length: count }, (_, index) => read(`output-${index}.ts`, {
      output: index === 0 ? "Recorded merged file content" : null,
    }));
    open({ calls: reads });

    const stepList = screen.getByRole("list");
    const mergedRow = within(stepList).getByRole("button", {
      name: count === 2 ? /^Read.*output-0\.ts.*output-1\.ts$/ : /^Read ?4 files$/,
    });
    fireEvent.click(mergedRow);
    const mergedCalls = within(stepList).getByRole("list");
    expect(screen.queryByRole("region", { name: "Tool output" })).toBeNull();
    fireEvent.click(within(mergedCalls).getByRole("button", { name: /^Read.*output-0\.ts$/ }));
    expect(screen.getByRole("region", { name: "Tool output" })).toHaveTextContent("Recorded merged file content");
    expect(within(mergedCalls).queryByRole("button", { name: /^Read.*output-1\.ts$/ })).toBeNull();
  });

  it("coalesces 27 reads and searches into two rows and wraps the names on request", () => {
    const reads = Array.from({ length: 19 }, (_, index) => read(`file-${index}.ts`));
    const searches = Array.from({ length: 8 }, (_, index) => grep(`pattern-${index}`));
    open({ calls: [...reads.slice(0, 10), ...searches, ...reads.slice(10)] });

    const readRow = screen.getByRole("button", { name: /^Read ?19 files$/ });
    const searchRow = screen.getByRole("button", { name: /^Searched ?8 patterns$/ });
    expect(readRow).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("file-3.ts").closest("[inert]")).not.toBeNull();

    fireEvent.click(readRow, { detail: 1 });
    expect(readRow).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("file-3.ts").closest("[inert]")).toBeNull();
    expect(screen.getByText("file-18.ts")).toBeVisible();
    expect(searchRow).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps up to three names inline in the closed disclosure", () => {
    open({ calls: [read("a.ts"), read("b.ts"), read("a.ts", { id: "read-a-again" }), grep("TODO")] });

    const row = screen.getByRole("button", { name: /^Read.*a\.ts.*b\.ts$/ });
    expect(row).toHaveTextContent(/^Readsrc\/a\.tssrc\/b\.ts$/);
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText('"TODO"')).toBeVisible();
  });

  it("keeps a failed read on its own row with the word failed", () => {
    open({ calls: [read("a.ts"), read("b.ts"), read("bad.ts", { isError: true, output: "ENOENT" })] });

    expect(screen.getByRole("button", { name: /^Read 3 files ?· 1 failed$/ })).toBeInTheDocument();
    expect(screen.getAllByText("failed")).toHaveLength(1);
    expect(screen.getByText("failed")).toHaveClass("text-status-label-error");
    expect(screen.getByText("bad.ts")).toBeVisible();
  });

  it("shows a duration only when the record holds one", () => {
    open({ calls: [call("c1", "Edit", { file_path: "a.ts" }, { durationMs: 12_000 }), call("c2", "Edit", { file_path: "b.ts" })] });

    expect(screen.getByText("12s")).toBeVisible();
    expect(screen.getAllByText(/^\d+s$/)).toHaveLength(1);
  });
});

describe("parallel calls", () => {
  const at = (name: string, startedAt: number, over: Partial<ToolCall> = {}) =>
    read(name, { startedAt, isComplete: false, output: null, ...over });
  const runningBatch = () => [at("a.ts", NOW - 5_000), at("b.ts", NOW - 4_000), at("c.ts", NOW - 3_000)];
  const settledBatch = () => runningBatch().map((entry) => ({ ...entry, isComplete: true, output: "ok", durationMs: 2_000 }));
  const FOLD_BEAT_MS = 1_200;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("shows three overlapping reads under one Running 3 at once row, each with its own spinner and clock", () => {
    const calls = runningBatch();
    render(<ToolSummaryLine group={{ calls }} live={calls[2]} />);

    const row = screen.getByRole("button", { name: /Running 3 at once/ });
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(row.querySelector("[data-slot='spinner']")).not.toBeNull();
    const children = screen.getAllByRole("listitem");
    expect(children).toHaveLength(3);
    expect(children.map((child) => child.querySelector("[data-slot='spinner']") !== null)).toEqual([true, true, true]);
    expect(children[0]).toHaveTextContent("5s");
    expect(children[2]).toHaveTextContent("3s");
  });

  it("goes muted in place as each child settles, with the row still reading Running 3 at once", () => {
    const [first, second, third] = runningBatch();
    const calls = [{ ...first!, isComplete: true, output: "ok", durationMs: 2_500 }, second!, third!];
    render(<ToolSummaryLine group={{ calls }} live={third} />);

    expect(screen.getByRole("button", { name: /Running 3 at once/ })).toBeInTheDocument();
    const children = screen.getAllByRole("listitem");
    expect(children[0]?.querySelector("[data-slot='spinner']")).toBeNull();
    expect(children[1]?.querySelector("[data-slot='spinner']")).not.toBeNull();
  });

  it("keeps two sequential reads as an ordinary summary", () => {
    const first = read("a.ts", { startedAt: NOW - 5_000, durationMs: 1_000 });
    const second = read("b.ts", { startedAt: NOW - 3_000, durationMs: 1_000 });
    render(<ToolSummaryLine group={{ calls: [first, second] }} />);

    expect(screen.queryByText(/at once/)).toBeNull();
    expect(screen.getByRole("button", { name: /^Read 2 files$/ })).toHaveAttribute("aria-expanded", "false");
  });

  it("becomes the summary row and folds 1.2s after the last child settles, keeping its children", () => {
    const running = runningBatch();
    const view = render(<ToolSummaryLine group={{ calls: running }} live={running[2]} />);
    const row = screen.getByRole("button", { name: /Running 3 at once/ });

    view.rerender(<ToolSummaryLine group={{ calls: settledBatch() }} />);
    expect(screen.getByRole("button", { name: /^Read 3 files$/ })).toBe(row);
    expect(row).toHaveAttribute("aria-expanded", "true");
    act(() => { vi.advanceTimersByTime(FOLD_BEAT_MS - 1); });
    expect(row).toHaveAttribute("aria-expanded", "true");
    act(() => { vi.advanceTimersByTime(1); });
    expect(row).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(row, { detail: 1 });
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(screen.getByRole("button", { name: /^Read 3 files$/ })).toBe(row);
  });

  it("does not fold a group the user closed first", () => {
    const running = runningBatch();
    const view = render(<ToolSummaryLine group={{ calls: running }} live={running[2]} />);
    const row = screen.getByRole("button", { name: /Running 3 at once/ });
    fireEvent.click(row, { detail: 1 });
    expect(row).toHaveAttribute("aria-expanded", "false");

    view.rerender(<ToolSummaryLine group={{ calls: settledBatch() }} />);
    act(() => { vi.advanceTimersByTime(FOLD_BEAT_MS * 3); });
    expect(row).toHaveAttribute("aria-expanded", "false");
  });

  it("does not fold a group the user toggled during the beat", () => {
    const running = runningBatch();
    const view = render(<ToolSummaryLine group={{ calls: running }} live={running[2]} />);
    view.rerender(<ToolSummaryLine group={{ calls: settledBatch() }} />);
    const row = screen.getByRole("button", { name: /^Read 3 files$/ });

    act(() => { vi.advanceTimersByTime(500); });
    fireEvent.click(row, { detail: 1 });
    fireEvent.click(row, { detail: 1 });
    expect(row).toHaveAttribute("aria-expanded", "true");
    act(() => { vi.advanceTimersByTime(FOLD_BEAT_MS * 3); });
    expect(row).toHaveAttribute("aria-expanded", "true");
  });

  it("stays closed for a group that was already settled when it mounted", () => {
    render(<ToolSummaryLine group={{ calls: settledBatch() }} />);

    expect(screen.getByRole("button", { name: /^Read 3 files$/ })).toHaveAttribute("aria-expanded", "false");
  });
});
