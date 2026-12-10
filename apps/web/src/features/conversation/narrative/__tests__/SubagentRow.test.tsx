import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSubagentPresentation } from "@mcode/contracts/models/tool-call-record";
import { SubagentStatusSchema, type SubagentRosterEntry } from "@mcode/contracts/models/subagent-roster";
import type { ToolCall } from "@/transport/types";
import { NarrativeRow } from "../NarrativeRow";
import { SubagentRow } from "../SubagentRow";
import { SubagentProviderScope } from "../subagent-provider";
import type { SubagentDisclosure } from "../subagent-disclosure";
import { activity, agent, entry, seed } from "./subagent-fixtures";

function mount(call = agent(), onSelect = vi.fn()) {
  render(<SubagentProviderScope threadId="parent">
    <SubagentRow participants={[call]} onSubagentSelect={onSelect} />
  </SubagentProviderScope>);
  return onSelect;
}

function mountParallel(calls: ToolCall[], disclosure?: SubagentDisclosure) {
  render(<SubagentProviderScope threadId="parent">
    <SubagentRow participants={calls} activities={calls.map(activity)} disclosure={disclosure} />
  </SubagentProviderScope>);
}

const tile = (title = "Read detection module") => screen.getByRole("button", { name: new RegExp(`^${title}(,|$)`) });
const hasBadge = (el: HTMLElement) => el.querySelector("[data-status-mark]") !== null;

describe("subagent tile arrival", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    seed([entry("one", { title: "First" }), entry("two", { title: "Second" }), entry("three", { title: "Third" })]);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function group(ids: string[], isLive = true) {
    const calls = ids.map((id) => agent(id));
    return <SubagentProviderScope threadId="parent" isLive={isLive}>
      <SubagentRow participants={calls} activities={calls.map(activity)} />
    </SubagentProviderScope>;
  }

  it("glides only a tile arriving after mount and finishes without replaying on rerender or remount", () => {
    const { container, rerender, unmount } = render(group(["one", "two"]));
    fireEvent.click(screen.getByRole("button", { name: /^Subagents,/ }));
    expect(container.querySelector(".animate-block-glide")).toBeNull();
    rerender(group(["one", "two", "three"]));
    const arriving = tile("Third").closest(".animate-block-glide");
    expect(arriving).not.toBeNull();
    expect(container.querySelectorAll(".animate-block-glide")).toHaveLength(1);
    act(() => vi.advanceTimersByTime(100));
    rerender(group(["one", "two", "three"]));
    expect(tile("Third").closest(".animate-block-glide")).toBe(arriving);
    act(() => vi.advanceTimersByTime(100));
    expect(container.querySelector(".animate-block-glide")).toBeNull();
    rerender(group(["one", "two", "three"]));
    expect(container.querySelector(".animate-block-glide")).toBeNull();
    unmount();
    const remounted = render(group(["one", "two", "three"]));
    expect(remounted.container.querySelector(".animate-block-glide")).toBeNull();
  });

  it("does not glide tiles added outside a live turn", () => {
    const { container, rerender } = render(group(["one", "two"], false));
    fireEvent.click(screen.getByRole("button", { name: /^Subagents,/ }));
    rerender(group(["one", "two", "three"], false));
    expect(tile("Third")).toBeEnabled();
    expect(container.querySelector(".animate-block-glide")).toBeNull();
  });

  it("shows a newly arriving live tile without a glide under reduced motion", () => {
    vi.stubGlobal("matchMedia", (query: string): MediaQueryList => ({
      matches: true, media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
    }));
    const { container, rerender } = render(group(["one", "two"]));
    fireEvent.click(screen.getByRole("button", { name: /^Subagents,/ }));
    rerender(group(["one", "two", "three"]));
    expect(tile("Third")).toBeEnabled();
    expect(container.querySelector(".animate-block-glide")).toBeNull();
  });
});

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
    fireEvent.click(screen.getByRole("button", { name: /^Subagents,/ }));
    expect(tile("Waiting").className).toContain("border-primary");
    expect(tile("Busy").className).not.toContain("border-primary");
    expect(tile("Waiting")).toHaveTextContent("Needs you");
  });

  it("ticks a running tile's time and freezes a settled tile's time", () => {
    seed([entry("run", { title: "Live" }), entry("done", { title: "Done", status: "finished", endedAt: "2026-10-10T10:01:12.000Z" })]);
    mountParallel([agent("run"), agent("done")]);
    fireEvent.click(screen.getByRole("button", { name: /^Subagents,/ }));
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
    fireEvent.click(screen.getByRole("button", { name: /^Subagents,/ }));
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

  describe("a turn's subagents", () => {
    const ids = ["one", "two", "three", "four", "five", "six", "seven"];
    const agentName = (id: string) => `Agent ${ids.indexOf(id) + 1}`;
    const stamp = (second: number) => `2026-10-10T10:00:${String(second).padStart(2, "0")}.000Z`;
    function seedMany(count: number, overrides: Record<string, Partial<SubagentRosterEntry>> = {}) {
      seed(ids.slice(0, count).map((id, index) => entry(id, { title: agentName(id), startedAt: stamp(index), ...overrides[id] })));
    }
    const mountMany = (count: number, disclosure?: SubagentDisclosure) => mountParallel(ids.slice(0, count).map((id) => agent(id)), disclosure);
    const header = () => screen.getByRole("button", { name: /^Subagents,/ });
    const tileTitles = () => screen.getAllByRole("button")
      .flatMap((button) => /^Agent \d/.exec(button.getAttribute("aria-label") ?? "") ?? []);
    const settled = { status: "finished", endedAt: stamp(40) } as const;
    const avatarProviders = () => [...header().querySelectorAll("[data-provider-icon]")].map((icon) => icon.getAttribute("data-provider-icon"));

    it("draws one agent as its tile alone, with no header", () => {
      seedMany(1);
      mountMany(1);
      expect(screen.queryByRole("button", { name: /^Subagents,/ })).not.toBeInTheDocument();
      expect(tile("Agent 1")).toBeInTheDocument();
    });

    it("counts two lineage calls that resolve to one roster entry as one agent", () => {
      seedMany(1);
      mountParallel([agent("one"), agent("nested", { parentToolCallId: "one" })]);
      expect(screen.queryByRole("button", { name: /^Subagents,/ })).not.toBeInTheDocument();
    });

    it("heads two or more agents with one row that is the group's toggle", () => {
      seedMany(2);
      mountMany(2);
      expect(header()).toHaveAttribute("aria-expanded", "false");
      expect(header()).not.toHaveTextContent("Subagents");
      expect(screen.queryByRole("button", { name: /^Agent 1/ })).not.toBeInTheDocument();
      fireEvent.click(header());
      expect(header()).toHaveAttribute("aria-expanded", "true");
      expect(header()).toHaveTextContent("Subagents");
      expect(tileTitles()).toEqual(["Agent 1", "Agent 2"]);
      fireEvent.click(header());
      expect(header()).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByRole("button", { name: /^Agent 1/ })).not.toBeInTheDocument();
    });

    it("lists tiles and avatars in start order whatever order the roster and the calls come in", () => {
      seed([
        entry("late", { title: "Late", provider: "cursor", startedAt: stamp(30) }),
        entry("first", { title: "First", provider: "claude", startedAt: stamp(5) }),
        entry("middle", { title: "Middle", provider: "codex", startedAt: stamp(10) }),
      ]);
      mountParallel([agent("late"), agent("middle"), agent("first")]);
      expect(avatarProviders()).toEqual(["claude", "codex", "cursor"]);
      fireEvent.click(header());
      const order = screen.getAllByRole("button").map((button) => button.getAttribute("aria-label")?.split(",")[0]);
      expect(order).toEqual(["Subagents", "First", "Middle", "Late"]);
    });

    it("says in words only what needs the user, and nothing when nothing does", () => {
      seedMany(4, { one: { status: "needs-you" }, two: { status: "needs-you" }, three: { status: "failed", endedAt: stamp(30) } });
      mountMany(4);
      expect(header()).toHaveTextContent("2 needs you");
      expect(header()).toHaveTextContent("1 failed");
      act(() => seedMany(4, { one: { status: "stopped", endedAt: stamp(30) }, two: settled }));
      expect(header()).not.toHaveTextContent(/needs you|failed/);
    });

    it("shows the group's wall clock, which runs from the first start while any agent runs", () => {
      seed([entry("one", { title: "A", startedAt: stamp(0), ...settled, endedAt: stamp(10) }), entry("two", { title: "B", startedAt: stamp(20) })]);
      mountParallel([agent("one"), agent("two")]);
      expect(header()).toHaveTextContent("48s");
      act(() => { vi.advanceTimersByTime(5_000); });
      expect(header()).toHaveTextContent("53s");
    });

    it("freezes the group's clock at the last end once every agent has ended", () => {
      seed([entry("one", { title: "A", startedAt: stamp(0), ...settled, endedAt: stamp(10) }), entry("two", { title: "B", startedAt: stamp(20), ...settled, endedAt: stamp(45) })]);
      mountParallel([agent("one"), agent("two")]);
      expect(header()).toHaveTextContent("45s");
      act(() => { vi.advanceTimersByTime(5_000); });
      expect(header()).toHaveTextContent("45s");
    });

    it("stays collapsed while agents run, need you, or settle until the user opens it", () => {
      seedMany(2, { two: { status: "needs-you" }, one: settled });
      mountMany(2);
      expect(header()).toHaveAttribute("aria-expanded", "false");
      act(() => seedMany(2, { one: settled, two: settled }));
      expect(header()).toHaveAttribute("aria-expanded", "false");
    });

    it("keeps the user's choice when agent status changes", () => {
      seedMany(2);
      mountMany(2);
      fireEvent.click(header());
      act(() => seedMany(2, { one: settled, two: settled }));
      expect(header()).toHaveAttribute("aria-expanded", "true");
      fireEvent.click(header());
      act(() => seed([entry("one", { title: "Agent 1", ...settled }), entry("two", { title: "Agent 2", ...settled })], 3));
      expect(header()).toHaveAttribute("aria-expanded", "false");
    });

    it("hands its open state to the row's owner, so it survives the row unmounting", () => {
      seedMany(2);
      const disclosure = { groupOpen: false, moreOpen: false, onGroupChange: vi.fn(), onMoreToggle: vi.fn() } satisfies SubagentDisclosure;
      mountMany(2, disclosure);
      expect(header()).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(header());
      expect(disclosure.onGroupChange.mock.calls).toEqual([[true]]);
    });

    it("moves the toggle's motion off for the keyboard and on for a click", () => {
      seedMany(2);
      mountMany(2);
      const chevron = () => header().querySelector("svg.lucide-chevron-right");
      fireEvent.click(header(), { detail: 1 });
      expect(chevron()).not.toHaveClass("transition-none");
      fireEvent.click(header(), { detail: 0 });
      expect(chevron()).toHaveClass("transition-none");
    });

    it("shows five tiles and a plus tile that counts the other two when seven agents ran", () => {
      seedMany(7);
      mountMany(7);
      fireEvent.click(header());
      expect(tileTitles()).toEqual(["Agent 1", "Agent 2", "Agent 3", "Agent 4", "Agent 5"]);
      expect(screen.getByRole("button", { name: "+2 working" })).toBeInTheDocument();
    });

    it("shows all six tiles with no plus tile at the cap", () => {
      seedMany(6);
      mountMany(6);
      fireEvent.click(header());
      expect(tileTitles()).toHaveLength(6);
      expect(screen.queryByRole("button", { name: /^\+\d/ })).not.toBeInTheDocument();
    });

    it("promotes a hidden failed agent into view in place of the latest ordinary tile", () => {
      seedMany(7, { seven: { status: "failed", endedAt: stamp(30) } });
      mountMany(7);
      fireEvent.click(header());
      expect(tileTitles()).toEqual(["Agent 1", "Agent 2", "Agent 3", "Agent 4", "Agent 7"]);
      expect(screen.getByRole("button", { name: "+2 working" })).toBeInTheDocument();
    });

    it("expands the plus tile in place into every tile and a Show fewer tile, and folds back", () => {
      seedMany(7, { six: settled, seven: { status: "stopped", endedAt: stamp(30) } });
      mountMany(7);
      fireEvent.click(header());
      fireEvent.click(screen.getByRole("button", { name: "+1 stopped, 1 finished" }));
      expect(tileTitles()).toHaveLength(7);
      expect(screen.getAllByRole("button").at(-1)).toHaveAccessibleName("Show fewer");
      fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
      expect(tileTitles()).toHaveLength(5);
      expect(screen.getByRole("button", { name: /^\+/ })).toBeInTheDocument();
    });

    it("keeps the plus tile open in the owner's state", () => {
      seedMany(7);
      const disclosure = { groupOpen: true, moreOpen: true, onGroupChange: vi.fn(), onMoreToggle: vi.fn() } satisfies SubagentDisclosure;
      mountMany(7, disclosure);
      expect(tileTitles()).toHaveLength(7);
      fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
      expect(disclosure.onMoreToggle).toHaveBeenCalledTimes(1);
    });

    describe("in a narrow column", () => {
      const rect = (width: number) => ({ x: 0, y: 0, width, height: 32, top: 0, left: 0, right: width, bottom: 32, toJSON: () => ({}) });
      afterEach(() => { vi.restoreAllMocks(); });

      it("draws five avatars and a plus count when wide, and three when the column is 390 wide or less", () => {
        seedMany(7);
        vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect(1280));
        mountMany(7);
        expect(avatarProviders()).toHaveLength(5);
        expect(header()).toHaveTextContent("+2");
        cleanup();
        vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect(390));
        mountMany(7);
        expect(avatarProviders()).toHaveLength(3);
        expect(header()).toHaveTextContent("+4");
      });

      it("drops avatars one at a time, to one, before the words, time and chevron lose room", () => {
        seedMany(7);
        vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect(390));
        vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(135);
        mountMany(7);
        expect(avatarProviders()).toHaveLength(2);
        cleanup();
        vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(180);
        mountMany(7);
        expect(avatarProviders()).toHaveLength(1);
        expect(header()).toHaveTextContent("+6");
      });
    });
  });
});
