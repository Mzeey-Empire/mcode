import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSubagentPresentation } from "@mcode/contracts/models/tool-call-record";
import { SubagentStatusSchema, type SubagentRosterEntry } from "@mcode/contracts/models/subagent-roster";
import { createMockSubagentRosterEntry } from "@mcode/contracts/testing";
import type { ToolCall } from "@/transport/types";
import { useSubagentRosterStore } from "@/features/subagents/state/subagentRosterStore";
import { NarrativeRow } from "../NarrativeRow";
import { SubagentRow } from "../SubagentRow";
import { SubagentProviderScope } from "../subagent-provider";
import type { SubagentActivity } from "../types";

function agent(id = "agent-1", overrides: Partial<ToolCall> = {}): ToolCall {
  return { id, toolName: "Agent", toolInput: { agentName: "Untrusted raw identity" }, output: "Private summary",
    isError: false, isComplete: false,
    subagentPresentation: createSubagentPresentation({ description: "Provisional task" }, id), ...overrides };
}

function entry(id = "agent-1", overrides: Partial<SubagentRosterEntry> = {}): SubagentRosterEntry {
  return createMockSubagentRosterEntry({
    id: `call:${id}`, prompt: "Private prompt", subagentType: "Explore", stepCount: 2, tier: "steps",
    startedAt: "2026-10-10T10:00:00.000Z", sourceToolCallId: id, sourceMessageId: "message", ...overrides,
  });
}

function seed(entries: SubagentRosterEntry[], revision = 1, epoch = "chips-boot"): void {
  useSubagentRosterStore.setState({ loads: new Map([["parent", { kind: "ready", roster: {
    owningParentThreadId: "parent", epoch, revision, entries, truncated: false,
  } }]]) });
}

function activity(call: ToolCall): SubagentActivity {
  return { toolCall: call, participants: [call], lifecycle: "started", children: [], hooks: [] };
}

function mount(call = agent(), onSelect = vi.fn()) {
  render(<SubagentProviderScope threadId="parent">
    <SubagentRow participants={[call]} onSubagentSelect={onSelect} />
  </SubagentProviderScope>);
  return onSelect;
}

function mountParallel(calls: ToolCall[], onOpen = vi.fn()) {
  render(<SubagentProviderScope threadId="parent">
    <SubagentRow participants={calls} activities={calls.map(activity)} onOpenSubagents={onOpen} />
  </SubagentProviderScope>);
  return onOpen;
}

const START = "2026-10-10T10:00:00.000Z";
const tile = (title = "Read detection module") => screen.getByRole("button", { name: new RegExp(`^${title}(,|$)`) });
const hasBadge = (el: HTMLElement) => el.querySelector("[data-status-mark]") !== null;

describe("SubagentRow authoritative roster", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-10T10:00:48.000Z"));
    seed([entry()]);
  });
  afterEach(() => { vi.useRealTimers(); });

  it("takes title, per-entry provider and status from the roster despite conflicting raw call state", () => {
    seed([entry("agent-1", { provider: "codex" })]);
    mount(agent("agent-1", { isComplete: true, isError: true }));
    expect(tile()).toBeEnabled();
    expect(tile()).toHaveAccessibleName("Read detection module, Running, Codex, 48s");
    expect(screen.getByRole("status")).toHaveTextContent("Running");
    expect(document.querySelector('[data-provider-icon="codex"]')).toBeInTheDocument();
    expect(screen.queryByText("Untrusted raw identity")).not.toBeInTheDocument();
    expect(screen.queryByText("Private prompt")).not.toBeInTheDocument();
    expect(screen.queryByText("Private summary")).not.toBeInTheDocument();
  });

  it.each([
    ["needs-you", "Needs you", true], ["setting-up", "Setting up", false], ["running", "Running", false],
    ["failed", "Failed", true], ["stopped", "Stopped", false], ["finished", "Finished", false],
  ] as const)("shows %s as %s with its own badge, and a visible word only where one is due", (status, word, visibleWord) => {
    seed([entry("agent-1", { status, endedAt: status === "running" || status === "setting-up" || status === "needs-you" ? null : "2026-10-10T10:00:30.000Z" })]);
    mount();
    expect(screen.getByRole("status")).toHaveTextContent(word);
    expect(tile()).toHaveAccessibleName(new RegExp(`^Read detection module, ${word}, Claude, `));
    expect(hasBadge(tile()) || tile().querySelector("svg") !== null).toBe(true);
    expect(within(tile()).queryByText(word) !== null).toBe(visibleWord);
    // Setting up is the one status whose badge is a wrench.
    expect(tile().querySelector(".lucide-wrench") !== null).toBe(status === "setting-up");
  });

  it("keeps a badge glyph per status distinct", () => {
    const glyphs = SubagentStatusSchema.options.map((status) => {
      seed([entry("agent-1", { status })]);
      const { container, unmount } = render(<SubagentProviderScope threadId="parent">
        <SubagentRow participants={[agent()]} />
      </SubagentProviderScope>);
      const badge = container.querySelector("button span.rounded-full svg");
      const markup = badge?.outerHTML ?? "";
      unmount();
      return markup;
    });
    expect(new Set(glyphs).size).toBe(glyphs.length);
  });

  it("tints only a Needs you tile", () => {
    seed([entry("one", { title: "Waiting", status: "needs-you" }), entry("two", { title: "Busy" }), entry("three", { title: "Broke", status: "failed" })]);
    mountParallel([agent("one"), agent("two")]);
    expect(tile("Waiting").className).toContain("border-primary");
    expect(tile("Busy").className).not.toContain("border-primary");
    expect(tile("Waiting")).toHaveTextContent("Needs you");
  });

  it("ticks a running tile's time and freezes a settled tile's time", () => {
    seed([entry("run", { title: "Live" }), entry("done", { title: "Done", status: "finished", endedAt: "2026-10-10T10:01:12.000Z" })]);
    mountParallel([agent("run"), agent("done")]);
    expect(tile("Live")).toHaveTextContent("48s");
    expect(tile("Done")).toHaveTextContent("1m 12s");
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(tile("Live")).toHaveTextContent("53s");
    expect(tile("Done")).toHaveTextContent("1m 12s");
  });

  it("shows the latest step as the second line while running, and no line when none is known", () => {
    seed([entry("agent-1", { latestStep: "Reading auth.ts" })]);
    mount();
    expect(tile()).toHaveTextContent("Reading auth.ts");
    expect(tile()).toHaveAccessibleName("Read detection module, Running, Claude, 48s, Reading auth.ts");
    act(() => seed([entry("agent-1", { latestStep: null })], 2));
    expect(tile()).toHaveTextContent(/^Read detection module48s$/);
    expect(tile()).toHaveAccessibleName("Read detection module, Running, Claude, 48s");
  });

  it("shows a settled agent's result as the second line, and none when it reported nothing", () => {
    const settled = { status: "finished", endedAt: "2026-10-10T10:00:30.000Z" } as const;
    seed([entry("agent-1", { ...settled, resultSummary: "Fixed the build" })]);
    mount();
    expect(tile()).toHaveTextContent("Fixed the build");
    expect(tile()).toHaveAccessibleName("Read detection module, Finished, Claude, 30s, Fixed the build");
    act(() => seed([entry("agent-1", { ...settled, resultSummary: null })], 2));
    expect(tile()).toHaveTextContent(/^Read detection module30s$/);
  });

  it("names model and effort after the provider and skips what is unknown", () => {
    seed([entry("agent-1", { model: "claude-opus-4-7", reasoningEffort: "high", latestStep: "Grep detect" })]);
    mount();
    expect(tile()).toHaveAccessibleName(/^Read detection module, Running, Claude, [^,]*Opus[^,]*High[^,]*, 48s, Grep detect$/i);
  });

  it("opens from a click and from Enter, with the target of its status", async () => {
    // user-event waits on real timers, so this test leaves the fake clock the others use.
    vi.useRealTimers();
    const user = userEvent.setup();
    const onSelect = mount();
    await user.click(tile());
    tile().focus();
    await user.keyboard("{Enter}");
    expect(onSelect.mock.calls).toEqual([["call:agent-1", "active"], ["call:agent-1", "active"]]);
  });

  it("is one button with no Stop or Open control", () => {
    seed([entry("agent-1", { canStop: true, childThreadId: "child" })]);
    mount();
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("shows each subagent under its own provider after the thread switched providers", () => {
    seed([entry("one", { title: "Claude task", provider: "claude" }), entry("two", { title: "Codex task", provider: "codex" })]);
    mountParallel([agent("one"), agent("two")]);
    expect(tile("Claude task").querySelector("[data-provider-icon]")).toHaveAttribute("data-provider-icon", "claude");
    expect(tile("Codex task").querySelector("[data-provider-icon]")).toHaveAttribute("data-provider-icon", "codex");
  });

  it("follows the roster's word after a reconnect reseeds a new epoch", () => {
    seed([entry("agent-1", { status: "running" })], 4, "epoch-a");
    mount();
    expect(screen.getByRole("status")).toHaveTextContent("Running");
    act(() => seed([entry("agent-1", { status: "finished", endedAt: "2026-10-10T10:00:20.000Z" })], 1, "epoch-b"));
    expect(screen.getByRole("status")).toHaveTextContent("Finished");
  });

  it("opens the stable entry id before and after a canonical child arrives", () => {
    const onSelect = mount();
    fireEvent.click(tile());
    act(() => seed([entry("agent-1", { provider: "codex", tier: "transcript", childThreadId: "child-42" })], 2));
    fireEvent.click(tile());
    expect(onSelect.mock.calls).toEqual([["call:agent-1", "active"], ["call:agent-1", "active"]]);
  });

  it("ignores a fake provider alias and resolves an old nested marker through its exact parent call", () => {
    seed([entry("root", { provider: "devin" })]);
    const onSelect = mount(agent("nested", {
      parentToolCallId: "root",
      subagentPresentation: createSubagentPresentation({ nativeThreadId: "fake-native" }, "nested"),
    }));
    fireEvent.click(tile());
    expect(onSelect.mock.calls).toEqual([["call:root", "active"]]);
  });

  it("opens a finished entry with the finished target", () => {
    seed([entry("agent-1", { provider: "cursor", tier: "meta", status: "finished", endedAt: "2026-10-10T10:00:30.000Z" })]);
    const onSelect = mount();
    fireEvent.click(tile());
    expect(onSelect.mock.calls).toEqual([["call:agent-1", "finished"]]);
  });

  it("shows only the title until the roster has the entry", () => {
    seed([]);
    mount();
    const pending = screen.getByRole("button", { name: "Provisional task" });
    expect(pending).toBeDisabled();
    expect(pending).toHaveTextContent(/^Provisional task$/);
    expect(document.querySelector("[data-provider-icon]")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("");
    act(() => seed([entry()], 2));
    expect(tile()).toBeEnabled();
  });

  it("renders no child rows", () => {
    const parent = agent("agent-1");
    const read: ToolCall = { id: "child-read", toolName: "Read", toolInput: { file_path: "src/detect.ts" },
      output: "contents", isError: false, isComplete: true, parentToolCallId: "agent-1" };
    const grep: ToolCall = { id: "child-grep", toolName: "Grep", toolInput: { pattern: "detect" },
      output: "matches", isError: false, isComplete: true, parentToolCallId: "agent-1" };
    const { container } = render(<SubagentProviderScope threadId="parent">
      <NarrativeRow rowId="row" item={{
        type: "subagent", lifecycle: "started", toolCall: parent, participants: [parent], children: [read, grep], hooks: [],
      }} />
    </SubagentProviderScope>);
    expect(screen.getAllByRole("button").map((button) => button.getAttribute("aria-label")))
      .toEqual(["Read detection module, Running, Claude, 48s"]);
    for (const childText of ["Grep", "src/detect.ts", "contents", "matches", "detect\""]) {
      expect(container.textContent).not.toContain(childText);
    }
    expect(container.querySelector('[data-tool-call-id="child-read"], [data-tool-call-id="child-grep"]')).toBeNull();
  });

  it("keeps two tiles and aggregates the rest as working and finished", () => {
    seed([
      entry("one", { title: "First" }), entry("two", { title: "Second" }),
      entry("three", { title: "Third" }), entry("four", { title: "Fourth" }),
      entry("five", { title: "Fifth", status: "finished", endedAt: "2026-10-10T10:00:30.000Z" }),
    ]);
    const onOpen = mountParallel(["one", "two", "three", "four", "five"].map((id) => agent(id)));
    expect(tile("First")).toBeInTheDocument();
    expect(tile("Second")).toBeInTheDocument();
    expect(screen.queryByText("Third")).not.toBeInTheDocument();
    const overflow = screen.getByRole("button", { name: "Open full Subagents roster, +2 working, 1 finished" });
    expect(overflow).toHaveTextContent("+2 working, 1 finished");
    fireEvent.click(overflow);
    expect(onOpen.mock.calls).toEqual([["active"]]);
  });

  it("drops the plus sign from finished when nothing remaining is working", () => {
    seed([
      entry("one", { title: "First" }), entry("two", { title: "Second" }),
      entry("three", { title: "Third", status: "stopped", endedAt: START }),
      entry("four", { title: "Fourth", status: "finished", endedAt: START }),
    ]);
    const onOpen = mountParallel(["one", "two", "three", "four"].map((id) => agent(id)));
    fireEvent.click(screen.getByRole("button", { name: "Open full Subagents roster, +2 finished" }));
    expect(onOpen.mock.calls).toEqual([["finished"]]);
  });
});