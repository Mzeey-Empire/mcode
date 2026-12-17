import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockBackgroundCommand, createMockMessage } from "@mcode/contracts/testing";
import type { ToolCallRecord } from "@mcode/contracts/models/tool-call-record";
import { useBackgroundCommandStore } from "@/features/background-commands/backgroundCommandStore";
import { useOutlivedWork, type OutlivedWorkInput } from "../../messages/useOutlivedWork";
import { SubagentRow } from "../SubagentRow";
import { StillRunning } from "../StillRunning";
import { stillRunningAgentIds, type StillRunningMember } from "../outlived-work";
import { StillRunningAgentsProvider } from "../still-running-agents";
import { SubagentProviderScope } from "../subagent-provider";
import { agent, entry, seed } from "./subagent-fixtures";

const NOW = new Date("2026-10-10T10:00:48.000Z");
const finished = { status: "finished", endedAt: "2026-10-10T10:00:40.000Z" } as const;
const START = "2026-10-10T10:00:00.000Z";
const SECTION_NAME = "Still running";

const member = (id: string, extra: Partial<Pick<StillRunningMember, "finishedAt" | "exit">> = {}): StillRunningMember => ({ kind: "agent", id: `call:${id}`, startedAt: START, ...extra });
const tileButton = (title: string) => screen.queryByRole("button", { name: new RegExp(`^${title}(,|$)`) });
const tileOf = (title: string) => tileButton(title)?.closest<HTMLElement>("[data-tile]");
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const expandAgents = () => fireEvent.click(screen.getByRole("button", { name: /^Subagents,/ }));

function mountStill(members: readonly StillRunningMember[], extra: { header?: boolean } = {}) {
  const ui = (list: readonly StillRunningMember[]) => (
    <div data-testid="transcript-viewport">
      <SubagentProviderScope threadId="parent">
        {extra.header && <button data-turn-id="answer">Worked</button>}
        <StillRunning members={list} turnId="answer" />
      </SubagentProviderScope>
    </div>
  );
  const view = render(ui(members));
  return { rerender: (list: readonly StillRunningMember[]) => view.rerender(ui(list)) };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  seed([]);
  useBackgroundCommandStore.setState({ loads: new Map([["parent", { kind: "ready", commands: [] }]]) });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("StillRunning", () => {
  const three = () => seed([entry("a", { title: "Alpha" }), entry("b", { title: "Beta" }), entry("c", { title: "Gamma" })]);

  it("keeps one agent as a single tile", () => {
    three();
    mountStill([member("a")]);
    expect(tileButton("Alpha")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Subagents,/ })).toBeNull();
  });

  it("collapses multiple agents under the stream's avatar-row header until expanded", () => {
    three();
    mountStill([member("a"), member("b"), member("c")]);
    const section = screen.getByRole("region", { name: "Still running" });
    expect(within(section).getAllByRole("button")).toHaveLength(1);
    expect(screen.getByRole("button", { name: /^Subagents, 3:/ })).toHaveAttribute("aria-expanded", "false");
    expect(tileButton("Alpha")).toBeNull();
    expandAgents();
    expect(within(section).getAllByRole("button").map((button) => button.getAttribute("aria-label")?.split(",")[0])).toEqual(["Subagents", "Alpha", "Beta", "Gamma"]);
    expect(within(section).getByText("Still running")).toBeInTheDocument();
  });

  it("shows three tiles and a \"+N working\" tile past four members", () => {
    seed(["a", "b", "c", "d", "e"].map((id) => entry(id, { title: id.toUpperCase() })));
    mountStill(["a", "b", "c", "d", "e"].map((id) => member(id)));
    expandAgents();
    expect(["A", "B", "C"].every((title) => tileButton(title))).toBe(true);
    expect(tileButton("D")).toBeNull();
    expect(screen.getByText("+2 working")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "+2 working" }));
    expect(tileButton("D")).toBeInTheDocument();
    expect(tileButton("E")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(tileButton("D")).toBeNull();
  });

  it("keeps background commands visible beside a collapsed agent group", () => {
    three();
    mountStill([member("a"), { kind: "command", id: "build", startedAt: START, label: "bun run build" }, member("b")]);
    expect(screen.getByRole("button", { name: /^Subagents, 2:/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("group", { name: /^bun run build, Running,/ })).toBeInTheDocument();
    expect(tileButton("Alpha")).toBeNull();
  });

  it("preserves command overflow independently of the collapsed agents", () => {
    three();
    const commands: StillRunningMember[] = ["one", "two", "three", "four", "five"].map((id) => ({
      kind: "command", id, startedAt: START, label: id,
    }));
    mountStill([member("a"), member("b"), ...commands]);
    expect(screen.getAllByRole("group").map((tile) => tile.getAttribute("aria-label")?.split(",")[0])).toEqual(["one", "two", "three"]);
    fireEvent.click(screen.getByRole("button", { name: "+2 working" }));
    expect(screen.getAllByRole("group").map((tile) => tile.getAttribute("aria-label")?.split(",")[0])).toEqual(["one", "two", "three", "four", "five"]);
    expect(screen.getByRole("button", { name: /^Subagents,/ })).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps focus when a single tile becomes a group and returns to one tile", () => {
    three();
    const { rerender } = mountStill([member("a")]);
    act(() => { tileButton("Alpha")?.focus(); });
    rerender([member("a"), member("b")]);
    expect(screen.getByRole("button", { name: /^Subagents,/ })).toHaveFocus();
    rerender([member("a")]);
    expect(tileButton("Alpha")).toHaveFocus();
  });

  it("returns focus from the collapsed header when all its agents leave", () => {
    three();
    const { rerender } = mountStill([member("a"), member("b")], { header: true });
    act(() => { screen.getByRole("button", { name: /^Subagents,/ }).focus(); });
    rerender([member("a", { exit: "fade" }), member("b", { exit: "fade" })]);
    expect(screen.getByRole("button", { name: "Worked" })).toHaveFocus();
  });

  it("draws a command as a tile that is not a button, and reads it Finished once it ended", () => {
    const command: StillRunningMember = { kind: "command", id: "build", startedAt: START, label: "bun run build" };
    const { rerender } = mountStill([command]);
    expect(screen.getByRole("group", { name: /^bun run build, Running, / })).toBeInTheDocument();
    rerender([{ ...command, finishedAt: NOW.getTime() }]);
    expect(screen.getByRole("group", { name: /^bun run build, Finished, / })).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("names every row's status in view, Running while it works and Finished once it ended, for an agent and a command alike", () => {
    seed([entry("a", { title: "Alpha", ...finished }), entry("b", { title: "Beta" })]);
    const command: StillRunningMember = { kind: "command", id: "build", startedAt: START, label: "bun run build" };
    mountStill([member("a", { finishedAt: NOW.getTime() }), member("b"), { ...command, finishedAt: NOW.getTime() }]);
    expandAgents();
    const visibleWord = (tile: HTMLElement | null | undefined) =>
      [...(tile?.querySelectorAll("span") ?? [])].find((span) => /^(Running|Finished)$/.test(span.textContent ?? "") && span.getAttribute("role") !== "status")?.textContent;
    expect(visibleWord(tileButton("Alpha"))).toBe("Finished");
    expect(visibleWord(tileButton("Beta"))).toBe("Running");
    expect(visibleWord(screen.getByRole("group", { name: /^bun run build, Finished, / }))).toBe("Finished");
    cleanup();
    mountStill([{ kind: "command", id: "serve", startedAt: START, label: "bun run serve" }]);
    expect(visibleWord(screen.getByRole("group", { name: /^bun run serve, Running, / }))).toBe("Running");
  });

  it("draws an agent's mark and a command's mark at one visual size", () => {
    seed([entry("a", { title: "Alpha" })]);
    const command: StillRunningMember = { kind: "command", id: "build", startedAt: START, label: "bun run build" };
    mountStill([member("a"), command]);
    const markOf = (tile: HTMLElement | null) => tile?.querySelector("svg");
    const agentMark = markOf(tileButton("Alpha"));
    const commandMark = markOf(screen.getByRole("group", { name: /^bun run build, Running, / }));
    // Claude's spark fills its box and the terminal glyph draws about 20px of its 24px box, so the spark gets a 20px box.
    expect(agentMark?.getAttribute("class")).toMatch(/\bsize-5\b/);
    expect(commandMark?.getAttribute("class")).toMatch(/\bsize-6\b/);
  });

  it("reads a finished agent Finished", () => {
    seed([entry("a", { title: "Alpha", ...finished })]);
    mountStill([member("a", { finishedAt: NOW.getTime() })]);
    expect(screen.getByRole("status")).toHaveTextContent("Finished");
  });

  it("keeps the heading Still running once every row is finished, without remounting the row", () => {
    seed([entry("a", { title: "Alpha" })]);
    const { rerender } = mountStill([member("a")]);
    const row = tileOf("Alpha");
    const section = screen.getByRole("region", { name: "Still running" });
    expect(within(section).getByText("Still running")).toBeInTheDocument();

    act(() => { seed([entry("a", { title: "Alpha", ...finished })], 2); });
    rerender([member("a", { finishedAt: NOW.getTime() })]);

    // The section is the group the answer outlived until it closes, so finishing the last row renames nothing.
    expect(screen.getByRole("region", { name: "Still running" })).toBe(section);
    expect(screen.queryByText("Background tasks")).toBeNull();
    // The finished row is the same node, so focus and its fade-out carry on.
    expect(tileOf("Alpha")).toBe(row);
  });

  it("keeps the heading Still running while any row runs, however finished rows and new ones come and go", () => {
    seed([entry("a", { title: "Alpha", ...finished }), entry("b", { title: "Beta" })]);
    const running = { kind: "command", id: "build", startedAt: START, label: "bun run build" } as const;
    const headings = () => screen.getAllByRole("region").map((region) => region.getAttribute("aria-label"));
    const { rerender } = mountStill([member("a", { finishedAt: NOW.getTime() }), member("b")]);
    expect(headings()).toEqual(["Still running"]);
    expect(screen.getByText("Still running")).toBeInTheDocument();
    expect(screen.queryByText("Background tasks")).toBeNull();

    // A finished agent beside a running command, and a running agent beside a finished command.
    rerender([member("a", { finishedAt: NOW.getTime() }), running]);
    expect(headings()).toEqual(["Still running"]);
    rerender([member("b"), { ...running, finishedAt: NOW.getTime() }]);
    expect(headings()).toEqual(["Still running"]);
    rerender([member("b"), running]);
    expect(headings()).toEqual(["Still running"]);
  });

  it("does not change the heading when a row finishes while another still runs, and reads each row's own status", () => {
    seed([entry("a", { title: "Alpha" }), entry("b", { title: "Beta" })]);
    const first = { kind: "command", id: "first", startedAt: START, label: "bun run first" } as const;
    const second = { kind: "command", id: "second", startedAt: START, label: "bun run second" } as const;
    const { rerender } = mountStill([first, second]);
    expect(screen.getByRole("group", { name: /^bun run first, Running, / })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: /^bun run second, Running, / })).toBeInTheDocument();
    const section = screen.getByRole("region", { name: "Still running" });

    rerender([{ ...first, finishedAt: NOW.getTime() }, second]);
    expect(screen.getByRole("region", { name: "Still running" })).toBe(section);
    expect(screen.getByRole("group", { name: /^bun run first, Finished, / })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: /^bun run second, Running, / })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Background tasks" })).toBeNull();

    rerender([{ ...first, finishedAt: NOW.getTime() }, { ...second, finishedAt: NOW.getTime() }]);
    expect(screen.getByRole("region", { name: "Still running" })).toBe(section);
    expect(screen.queryByRole("region", { name: "Background tasks" })).toBeNull();
  });

  it("shows a long command in full on hover, since the row cuts it", async () => {
    vi.useRealTimers();
    const command = "sleep 50; echo REPLAY_BACKGROUND_FINISHED; echo and then a great deal more output so the row runs out";
    mountStill([{ kind: "command", id: "long", startedAt: START, label: command }]);
    const row = screen.getByRole("group").querySelector<HTMLElement>(".font-mono")!;
    expect(row).toHaveTextContent(command);
    await userEvent.setup().hover(row);
    await waitFor(() => expect(screen.getAllByText(command)).toHaveLength(1));
  });

  it("cuts a long command in the middle, so the end that tells it apart stays in the row", () => {
    const command = "sleep 50; echo REPLAY_BACKGROUND_FINISHED; echo and then a great deal more output so the row runs out";
    mountStill([{ kind: "command", id: "long", startedAt: START, label: command }]);
    const end = screen.getByText("row runs out");
    // The end keeps its width while the start fades out.
    expect(end).toHaveClass("shrink-0");
    expect(end.previousElementSibling).toHaveClass("text-fade");
    expect(end.parentElement).toHaveTextContent(command);
  });

  it("shows a short command as one piece", () => {
    mountStill([{ kind: "command", id: "build", startedAt: START, label: "bun run build" }]);
    const text = screen.getByText("bun run build");
    expect(text).toHaveClass("text-fade");
    expect(text.nextElementSibling).toBeNull();
  });

  it("heads a finished command Still running too", () => {
    mountStill([{ kind: "command", id: "build", startedAt: START, label: "bun run build", finishedAt: NOW.getTime() }]);
    expect(screen.getByRole("region", { name: "Still running" })).toBeInTheDocument();
  });

  it("closes the section when the last tile leaves, then renders nothing once the owner drops it", () => {
    three();
    const { rerender } = mountStill([member("a")]);
    rerender([member("a", { exit: "fade" })]);
    expect(tileOf("Alpha")).toHaveAttribute("data-exit", "fade");
    expect(screen.getByRole("region", { name: "Still running", hidden: true })).toHaveClass("mt-5");
    rerender([member("a", { exit: "close" })]);
    expect(screen.getByRole("region", { name: "Still running", hidden: true })).toHaveClass("mt-0");
    rerender([]);
    expect(screen.queryByRole("region", { hidden: true })).toBeNull();
  });

  it("fades the heading with the last row and keeps its words, and leaves it alone while another row stays", () => {
    three();
    const heading = () => screen.getByText("Still running", { selector: "[data-heading]" });
    const { rerender } = mountStill([member("a"), member("b")]);
    expect(heading()).not.toHaveClass("opacity-0");
    // The first of two leaves: the section still names the group that remains.
    rerender([member("a", { exit: "fade" }), member("b")]);
    expect(heading()).not.toHaveClass("opacity-0");
    rerender([member("a", { exit: "close" }), member("b", { exit: "fade" })]);
    expect(heading()).toHaveClass("opacity-0");
    expect(heading()).toHaveTextContent("Still running");
    // The box stays through the close, so the words do not shrink away while they fade.
    rerender([member("a", { exit: "close" }), member("b", { exit: "close" })]);
    expect(heading()).toHaveClass("opacity-0", "h-6");
  });

  it("holds no padding outside the clipped box, so the closed section is as tall as nothing and its removal moves no row", () => {
    three();
    const { rerender } = mountStill([member("a")]);
    rerender([member("a", { exit: "close" })]);
    const section = screen.getByRole("region", { name: "Still running", hidden: true });
    expect(section).toHaveClass("grid-rows-[0fr]");
    expect(section.firstElementChild?.className).not.toMatch(/(^|\s)p[tblrxy]?-/);
  });

  describe("row order", () => {
    const command = (id: string, extra: Partial<Pick<StillRunningMember, "finishedAt" | "exit">> = {}): StillRunningMember =>
      ({ kind: "command", id, startedAt: START, label: id, ...extra });
    const names = () => screen.getAllByRole("group").map((tile) => tile.getAttribute("aria-label")?.split(",")[0]);
    const done = () => ({ finishedAt: NOW.getTime() });

    it("keeps a finished row where it was, so the rows below it do not move up before it leaves", () => {
      const { rerender } = mountStill([command("first"), command("second"), command("third")]);
      expect(names()).toEqual(["first", "second", "third"]);
      rerender([command("first", done()), command("second"), command("third")]);
      expect(names()).toEqual(["first", "second", "third"]);
      rerender([command("first", { ...done(), exit: "fade" }), command("second"), command("third")]);
      expect(names()).toEqual(["first", "second", "third"]);
    });

    it("keeps a finished agent above the command that still runs, through its hold, fade and close", () => {
      seed([entry("a", { title: "Alpha" })]);
      const { rerender } = mountStill([member("a"), command("serve")]);
      const aboveServe = () => Boolean(tileOf("Alpha")!.compareDocumentPosition(screen.getByRole("group", { name: /^serve,/ })) & Node.DOCUMENT_POSITION_FOLLOWING);
      expect(aboveServe()).toBe(true);
      act(() => { seed([entry("a", { title: "Alpha", ...finished })], 2); });
      for (const phase of [{}, { exit: "fade" as const }, { exit: "close" as const }]) {
        rerender([member("a", { ...done(), ...phase }), command("serve")]);
        expect(aboveServe()).toBe(true);
        // A lift would be CSS order, which moves no DOM node, so the DOM order alone cannot show it.
        expect(document.querySelector(".order-first")).toBeNull();
      }
    });

    it("keeps arrival order among running and finished rows alike", () => {
      mountStill([command("a", done()), command("b"), command("c", done()), command("d")]);
      expect(names()).toEqual(["a", "b", "c", "d"]);
    });
  });

  it("keeps the section open while another tile stays", () => {
    three();
    mountStill([member("a", { exit: "close" }), member("b")]);
    expect(screen.getByRole("region", { name: "Still running" })).toHaveClass("mt-5");
  });

  describe("focus on a leaving tile", () => {
    const focusButton = (title: string) => act(() => { tileButton(title)?.focus(); });

    it("moves to the next tile", () => {
      three();
      const { rerender } = mountStill([member("a"), member("b"), member("c")], { header: true });
      expandAgents();
      focusButton("Beta");
      rerender([member("a"), member("b", { exit: "fade" }), member("c")]);
      expect(tileButton("Gamma")).toHaveFocus();
      expect(tileOf("Beta")?.inert).toBe(true);
    });

    it("moves to the previous tile when none follows", () => {
      three();
      const { rerender } = mountStill([member("a"), member("b")], { header: true });
      expandAgents();
      focusButton("Beta");
      rerender([member("a"), member("b", { exit: "fade" })]);
      expect(tileButton("Alpha")).toHaveFocus();
    });

    it("skips a neighbour that is leaving too", () => {
      three();
      const { rerender } = mountStill([member("a"), member("b"), member("c")], { header: true });
      expandAgents();
      focusButton("Beta");
      rerender([member("a"), member("b", { exit: "fade" }), member("c", { exit: "fade" })]);
      expect(tileButton("Alpha")).toHaveFocus();
    });

    it("moves to the fold header when it was the only tile", () => {
      three();
      const { rerender } = mountStill([member("a")], { header: true });
      focusButton("Alpha");
      rerender([member("a", { exit: "fade" })]);
      expect(screen.getByRole("button", { name: "Worked" })).toHaveFocus();
    });

    it("moves to the transcript viewport when the fold header is virtualized out", () => {
      three();
      const { rerender } = mountStill([member("a")]);
      focusButton("Alpha");
      rerender([member("a", { exit: "fade" })]);
      expect(screen.getByTestId("transcript-viewport")).toHaveFocus();
      expect(tileOf("Alpha")?.inert).toBe(true);
    });

    it("leaves focus alone when it was elsewhere", () => {
      three();
      const { rerender } = mountStill([member("a"), member("b")], { header: true });
      act(() => { screen.getByRole("button", { name: "Worked" }).focus(); });
      rerender([member("a"), member("b", { exit: "fade" })]);
      expect(screen.getByRole("button", { name: "Worked" })).toHaveFocus();
    });
  });

  describe("under reduced motion", () => {
    beforeEach(() => {
      const media = window.matchMedia("(prefers-reduced-motion: reduce)");
      vi.spyOn(window, "matchMedia").mockReturnValue({ ...media, matches: true });
    });

    it("removes the tile at the start of its exit, with no fade or transition", () => {
      three();
      const { rerender } = mountStill([member("a"), member("b")]);
      expandAgents();
      rerender([member("a", { exit: "fade" }), member("b")]);
      const row = tileOf("Alpha");
      expect(row).toHaveClass("grid-rows-[0fr]");
      expect(row?.className).not.toMatch(/transition-|duration-/);
    });

    it("closes the section at once when the last tile starts leaving", () => {
      three();
      const { rerender } = mountStill([member("a")]);
      rerender([member("a", { exit: "fade" })]);
      expect(screen.getByRole("region", { name: "Still running", hidden: true })).toHaveClass("mt-0");
    });
  });
});

const input = (messages: ReturnType<typeof answer>[]): OutlivedWorkInput => ({
  threadId: "parent", messages, runningTurnMessageId: undefined, persistedNarrativeByMessage: {}, currentTurn: undefined,
});

function answer(id: string) {
  return createMockMessage({ id, role: "assistant", thread_id: "parent", content: "Done" });
}

/** The real hook, Still running and the log group in one tree, the way the transcript wires them. */
function Transcript({ messages, calls }: { readonly messages: ReturnType<typeof answer>[]; readonly calls: ReturnType<typeof agent>[] }) {
  const outlived = useOutlivedWork(input(messages));
  return (
    <SubagentProviderScope threadId="parent">
      <StillRunningAgentsProvider ids={stillRunningAgentIds(outlived)}>
        <button data-turn-id="message">Worked</button>
        {Object.entries(outlived).map(([messageId, members]) => <StillRunning key={messageId} members={members} turnId={messageId} />)}
        <div data-testid="log"><SubagentRow participants={calls} /></div>
      </StillRunningAgentsProvider>
    </SubagentProviderScope>
  );
}

describe("Still running with the log's Subagents group", () => {
  const mountTranscript = (messages = [answer("message")], calls = [agent("a")]) => render(<Transcript messages={messages} calls={calls} />);
  const inLog = (title: string) => within(screen.getByTestId("log")).queryByRole("button", { name: new RegExp(`^${title}(,|$)`) });

  beforeEach(() => { seed([entry("a", { title: "Alpha" })]); });

  it("shows an agent that outlived its answer under Still running and not in the log", () => {
    mountTranscript();
    expect(within(screen.getByRole("region", { name: "Still running" })).getByRole("button", { name: /^Alpha/ })).toBeInTheDocument();
    expect(inLog("Alpha")).toBeNull();
    expect(screen.getAllByRole("button", { name: /^Alpha/ })).toHaveLength(1);
  });

  it("holds a finished agent for 1.5s, fades it, closes the row, and only then hands it to the log", () => {
    mountTranscript();
    act(() => { seed([entry("a", { title: "Alpha", ...finished })], 2); });
    expect(screen.getByRole("status")).toHaveTextContent("Finished");
    advance(1499);
    expect(tileOf("Alpha")).not.toHaveAttribute("data-exit");
    advance(1);
    expect(tileOf("Alpha")).toHaveAttribute("data-exit", "fade");
    expect(inLog("Alpha")).toBeNull();
    advance(180);
    expect(tileOf("Alpha")).toHaveAttribute("data-exit", "close");
    advance(200);
    expect(screen.queryByRole("region", { name: SECTION_NAME, hidden: true })).toBeNull();
    expect(inLog("Alpha")).not.toBeNull();
    expect(screen.getAllByRole("button", { name: /^Alpha/ })).toHaveLength(1);
  });

  // The close a beat after the continuation's answer painted slid that answer up. A newer answer settling ends the held
  // tile in the same render, and the section is gone before it paints, with no fade or glide to run.
  it("closes a held tile at once, with no glide, when a newer answer settles below it", () => {
    const view = mountTranscript();
    act(() => { seed([entry("a", { title: "Alpha", ...finished })], 2); });
    advance(500);
    expect(tileOf("Alpha")).not.toHaveAttribute("data-exit");

    view.rerender(<Transcript messages={[answer("message"), answer("next")]} calls={[agent("a")]} />);
    expect(tileOf("Alpha")).toHaveAttribute("data-exit", "cut");
    const section = screen.getByRole("region", { name: SECTION_NAME, hidden: true });
    expect(section).toHaveClass("mt-0", "grid-rows-[0fr]");
    expect(section.className).not.toMatch(/transition-|duration-/);
    expect(tileOf("Alpha")?.className).not.toMatch(/transition-|duration-/);

    advance(0);
    expect(screen.queryByRole("region", { name: SECTION_NAME, hidden: true })).toBeNull();
    expect(inLog("Alpha")).not.toBeNull();
  });

  it("handles a finish that arrives long after the answer", () => {
    mountTranscript();
    advance(10 * 60_000);
    expect(tileButton("Alpha")).not.toBeNull();
    act(() => { seed([entry("a", { title: "Alpha", ...finished })], 2); });
    advance(1500 + 180 + 200);
    expect(screen.queryByRole("region", { name: SECTION_NAME, hidden: true })).toBeNull();
    expect(inLog("Alpha")).not.toBeNull();
  });

  it("keeps one group per turn", () => {
    seed([
      entry("a", { title: "Alpha", sourceMessageId: "first" }),
      entry("b", { title: "Beta", sourceMessageId: "second" }),
    ]);
    mountTranscript([answer("first"), answer("second")], [agent("a"), agent("b")]);
    const groups = screen.getAllByRole("region", { name: "Still running" });
    expect(groups).toHaveLength(2);
    expect(within(groups[0]!).getByRole("button", { name: /^Alpha/ })).toBeInTheDocument();
    expect(within(groups[1]!).getByRole("button", { name: /^Beta/ })).toBeInTheDocument();
  });

  it("neither duplicates nor drops the tile when a reconnect reloads the roster during the hold", () => {
    mountTranscript();
    act(() => { seed([entry("a", { title: "Alpha", ...finished })], 2); });
    advance(600);
    act(() => { seed([entry("a", { title: "Alpha", ...finished })], 1, "reconnected"); });
    expect(screen.getAllByRole("button", { name: /^Alpha/ })).toHaveLength(1);
    expect(inLog("Alpha")).toBeNull();
    advance(900);
    expect(tileOf("Alpha")).toHaveAttribute("data-exit", "fade");
    advance(380);
    expect(screen.queryByRole("region", { name: SECTION_NAME, hidden: true })).toBeNull();
    expect(screen.getAllByRole("button", { name: /^Alpha/ })).toHaveLength(1);
  });

  it("moves focus from the leaving tile to the fold header", () => {
    mountTranscript();
    act(() => { tileButton("Alpha")?.focus(); });
    act(() => { seed([entry("a", { title: "Alpha", ...finished })], 2); });
    advance(1500);
    expect(screen.getByRole("button", { name: "Worked" })).toHaveFocus();
  });

  it("lists a command that outlived the turn beside the agents, and drops it after its hold", () => {
    const tool = { id: "build" } as ToolCallRecord;
    const messages = [answer("message")];
    const withCommand = { ...input(messages), persistedNarrativeByMessage: { message: { tools: [tool], thoughts: [], hooks: [], approvals: [] } } };
    useBackgroundCommandStore.setState({ loads: new Map([["parent", { kind: "ready", commands: [createMockBackgroundCommand({ toolCallId: "build", label: "bun run build" })] }]]) });
    function WithCommand() {
      const outlived = useOutlivedWork(withCommand);
      return <SubagentProviderScope threadId="parent">{outlived["message"] && <StillRunning members={outlived["message"]} turnId="message" />}</SubagentProviderScope>;
    }
    render(<WithCommand />);
    expect(screen.getByRole("group", { name: /^bun run build, Running/ })).toBeInTheDocument();
    act(() => { useBackgroundCommandStore.setState({ loads: new Map([["parent", { kind: "ready", commands: [] }]]) }); });
    expect(screen.getByRole("group", { name: /^bun run build, Finished/ })).toBeInTheDocument();
    advance(1500 + 180 + 200);
    expect(screen.queryByRole("group", { hidden: true })).toBeNull();
  });
});
