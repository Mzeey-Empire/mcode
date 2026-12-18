import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createSubagentPresentation } from "@mcode/contracts/models/tool-call-record";
import { createMockSubagentRosterEntry } from "@mcode/contracts/testing";
import type { ToolCall } from "@/transport/types";
import { useSubagentRosterStore } from "@/features/subagents/state/subagentRosterStore";
import { SubagentProviderScope } from "../../narrative/subagent-provider";
import type { NarrativeItem } from "../../narrative/types";
import { TranscriptNarrativeRow } from "../TranscriptNarrativeRow";
import {
  expandTranscriptToolGroups,
  isTranscriptGroupOpen,
  subagentDisclosureProps,
  toolCallDisclosureKey,
  type TranscriptNarrativeItem,
  type TranscriptToolItem,
} from "../transcript-narrative-items";
import { useTranscriptGroupExpansion } from "../useTranscriptGroupExpansion";

function shellCall(id: string, overrides: Partial<ToolCall> = {}): ToolCall {
  return {
    id,
    toolName: "Bash",
    toolInput: { command: `echo ${id}` },
    output: null,
    isError: false,
    isComplete: false,
    ...overrides,
  };
}

function narrativeRow(item: NarrativeItem, firstCallId: string): TranscriptNarrativeItem {
  return { type: "narrative-row", key: `narrative:live:tool:${firstCallId}:0`, item, index: 0 };
}

function toolGroupRow(calls: readonly ToolCall[], live?: ToolCall): TranscriptNarrativeItem {
  return narrativeRow({ type: "tool-group", group: { calls: [...calls] }, hasError: false, hasCancelled: false, ...(live ? { live } : {}) }, calls[0]!.id);
}

function activeRow(toolCall: ToolCall): TranscriptNarrativeItem {
  return toolGroupRow([toolCall], toolCall);
}

function isTranscriptRow(row: { type: string }): row is TranscriptNarrativeItem | TranscriptToolItem {
  return row.type === "narrative-row" || row.type === "tool-row";
}

/** Mirrors MessageList: one transcript-owned key set, with rows remounting as the items change. */
function Transcript({ items }: { items: readonly TranscriptNarrativeItem[] }) {
  const { expanded, present, toggle } = useTranscriptGroupExpansion(() => new Set());
  const rows = expandTranscriptToolGroups(items, present).filter(isTranscriptRow);
  return (
    <>
      {rows.map((row) => {
        const callKey = toolCallDisclosureKey(row);
        return (
          <TranscriptNarrativeRow
            key={`${row.type}:${row.key}`}
            row={row}
            threadId={null}
            expanded={isTranscriptGroupOpen(row, expanded)}
            callExpanded={callKey !== undefined && expanded.has(callKey)}
            {...subagentDisclosureProps(row, expanded)}
            onToggle={toggle}
          />
        );
      })}
    </>
  );
}

async function settleScrollAreas(): Promise<void> {
  await act(async () => {});
}

describe("TranscriptNarrativeRow call disclosure", () => {
  it("keeps a running shell's manual open after its output arrives and it completes", async () => {
    const view = render(<Transcript items={[activeRow(shellCall("tc-1"))]} />);
    fireEvent.click(screen.getByRole("button", { name: /Running command/ }));

    view.rerender(<Transcript items={[toolGroupRow([shellCall("tc-1", { isComplete: true, output: "first output" })])]} />);
    await settleScrollAreas();

    expect(screen.getByRole("button", { name: /Ran command/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("first output")).toBeVisible();
  });

  it("keeps an open lone shell listed and open when its group grows", async () => {
    const first = shellCall("tc-1", { isComplete: true, output: "first output" });
    const view = render(<Transcript items={[toolGroupRow([first])]} />);
    fireEvent.click(screen.getByRole("button", { name: /Ran command/ }));

    view.rerender(<Transcript items={[toolGroupRow([first, shellCall("tc-2", { isComplete: true, output: "second output" })])]} />);
    await settleScrollAreas();

    const firstChild = screen.getByRole("list", { name: "Tool call 1 of 2" });
    expect(within(firstChild).getByRole("button", { name: /Ran command/ })).toHaveAttribute("aria-expanded", "true");
    expect(within(firstChild).getByText("first output")).toBeVisible();
    expect(screen.queryByText("second output")).toBeNull();
  });

  it("keeps an open shell child open as its running step settles, and collapsing the step closes it", async () => {
    const read: ToolCall = { id: "read-1", toolName: "Read", toolInput: { file_path: "a.ts" }, output: "contents", isError: false, isComplete: true };
    const running = shellCall("tc-1");
    const view = render(<Transcript items={[toolGroupRow([read, running], running)]} />);
    fireEvent.click(screen.getByRole("button", { name: /Running a command/ }));
    fireEvent.click(screen.getByRole("button", { name: /Running command/ }));

    view.rerender(<Transcript items={[toolGroupRow([read, shellCall("tc-1", { isComplete: true, output: "first output" })])]} />);
    await settleScrollAreas();

    const shellChild = screen.getByRole("list", { name: "Tool call 2 of 2" });
    expect(within(shellChild).getByRole("button", { name: /Ran command/ })).toHaveAttribute("aria-expanded", "true");
    expect(within(shellChild).getByText("first output")).toBeVisible();

    const summary = screen.getByRole("button", { name: /Read a file, ran a command/ });
    expect(summary).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(summary);
    expect(screen.getByRole("button", { name: /Read a file, ran a command/ })).toHaveAttribute("aria-expanded", "false");
  });
});

describe("TranscriptNarrativeRow subagent disclosure", () => {
  const ids = ["one", "two", "three", "four", "five", "six", "seven"];
  const stamp = (second: number) => `2026-10-10T10:00:${String(second).padStart(2, "0")}.000Z`;
  const calls = ids.map((id): ToolCall => ({
    id, toolName: "Agent", toolInput: {}, output: null, isError: false, isComplete: false,
    subagentPresentation: createSubagentPresentation({ description: id }, id),
  }));

  function seedRoster(settled: boolean, revision: number): void {
    const entries = ids.map((id, index) => createMockSubagentRosterEntry({
      id: `call:${id}`, title: `Agent ${index + 1}`, sourceToolCallId: id, startedAt: stamp(index),
      ...(settled ? { status: "finished", endedAt: stamp(30) } : {}),
    }));
    useSubagentRosterStore.setState({ loads: new Map([["parent", { kind: "ready", roster: {
      owningParentThreadId: "parent", epoch: "transcript", revision, entries, truncated: false,
    } }]]) });
  }

  const row = narrativeRow({
    type: "subagent", lifecycle: "started", toolCall: calls[0]!, participants: [calls[0]!], children: [], hooks: [],
    activities: calls.map((call) => ({ toolCall: call, participants: [call], lifecycle: "started", children: [], hooks: [] })),
  }, "one");
  const mount = (items: readonly TranscriptNarrativeItem[]) => (
    <SubagentProviderScope threadId="parent"><Transcript items={items} /></SubagentProviderScope>
  );
  const header = () => screen.getByRole("button", { name: /^Subagents,/ });

  it("keeps the plus tile expanded when the row unmounts out of the virtual window and returns", () => {
    seedRoster(false, 1);
    const { rerender } = render(mount([row]));
    fireEvent.click(header());
    fireEvent.click(screen.getByRole("button", { name: "+2 working" }));
    rerender(mount([]));
    rerender(mount([row]));
    expect(screen.getByRole("button", { name: "Show fewer" })).toBeInTheDocument();
  });

  it("keeps the user's group choice across remounts and when the agents settle", () => {
    seedRoster(false, 1);
    const { rerender } = render(mount([row]));
    expect(header()).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(header());
    rerender(mount([]));
    rerender(mount([row]));
    expect(header()).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(header());
    act(() => seedRoster(true, 2));
    rerender(mount([]));
    rerender(mount([row]));
    expect(header()).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(header());
    expect(header()).toHaveAttribute("aria-expanded", "true");
  });
});
