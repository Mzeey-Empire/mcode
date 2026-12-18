import { useEffect, useRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { PreviewScrollGuard } from "@/lib/preview-scroll-guard";
import { SubagentRow } from "../SubagentRow";
import { SubagentPreviewScope } from "../SubagentPreview";
import { SubagentProviderScope } from "../subagent-provider";
import { agent, entry, seed } from "./subagent-fixtures";

const HOVER_DELAY_MS = 400;

function Harness({ calls }: { calls: ReturnType<typeof agent>[] }) {
  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [guard] = useState(() => new PreviewScrollGuard());
  useEffect(() => (scroller.current ? guard.attach(scroller.current) : undefined), [guard]);
  return (
    <TooltipProvider delay={HOVER_DELAY_MS}>
      <div ref={root}>
        <div ref={scroller} data-testid="scroller">
          <SubagentPreviewScope guard={guard} rootRef={root}>
            <SubagentProviderScope threadId="parent"><SubagentRow participants={calls} /></SubagentProviderScope>
          </SubagentPreviewScope>
        </div>
      </div>
    </TooltipProvider>
  );
}

const tile = (title: string) => screen.getByRole("button", { name: new RegExp(`^${title}(,|$)`) });
const card = () => screen.queryByRole("tooltip");
const settle = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function hover(element: HTMLElement): void {
  fireEvent.pointerOver(element, { pointerType: "mouse" });
  fireEvent.mouseEnter(element, { clientX: 40, clientY: 40 });
  fireEvent.mouseMove(element, { clientX: 41, clientY: 40 });
}

function seedEntries() {
  return [
    entry("one", { title: "First agent", model: "claude-opus-4-7", reasoningEffort: "high", startedAt: "2026-10-10T10:00:00.000Z" }),
    entry("two", { title: "Second agent", model: "claude-sonnet-4-6", reasoningEffort: "low", startedAt: "2026-10-10T10:00:10.000Z" }),
  ];
}

function media(query: string, matches: boolean): MediaQueryList {
  return { matches, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false };
}

describe("subagent tile preview card", () => {
  beforeEach(() => {
    // Real time also ticks, so findByRole's polling still runs under fake timers.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-10-10T10:00:48.000Z"));
    seed([entry("agent-1", { model: "claude-opus-4-7", reasoningEffort: "high" })]);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  let u: ReturnType<typeof userEvent.setup>;
  beforeEach(() => { u = userEvent.setup({ advanceTimers: vi.advanceTimersByTime }); });

  it("opens on keyboard focus with the agent's model and effort", async () => {
    render(<Harness calls={[agent()]} />);
    await act(() => u.tab());
    expect(await screen.findByRole("tooltip")).toHaveTextContent(/Opus.* · High/);
  });

  it("shows the title, status in words and a live time, with Running in the info colour", async () => {
    render(<Harness calls={[agent()]} />);
    await act(() => u.tab());
    const open = await screen.findByRole("tooltip");
    expect(within(open).getByText("Read detection module")).toBeInTheDocument();
    expect(within(open).getByText("Running")).toHaveClass("text-info");
    expect(within(open).getByText(/^\d+s$/)).toBeInTheDocument();
  });

  it("opens on hover only after the shared delay", async () => {
    render(<Harness calls={[agent()]} />);
    hover(tile("Read detection module"));
    await settle(HOVER_DELAY_MS - 100);
    expect(card()).toBeNull();
    await settle(200);
    expect(await screen.findByRole("tooltip")).toBeInTheDocument();
  });

  it("leaves out an unknown model or effort, and the whole line when both are unknown", async () => {
    seed([entry("agent-1", { model: "claude-opus-4-7", reasoningEffort: null })]);
    const view = render(<Harness calls={[agent()]} />);
    await act(() => u.tab());
    const modelOnly = await screen.findByRole("tooltip");
    expect(modelOnly).toHaveTextContent(/Opus/);
    expect(modelOnly).not.toHaveTextContent("·");
    view.unmount();

    seed([entry("agent-1", { model: null, reasoningEffort: null })]);
    render(<Harness calls={[agent()]} />);
    await act(() => u.tab());
    const bare = await screen.findByRole("tooltip");
    expect(bare.querySelector("[data-provider-icon]")).toBeNull();
    expect(bare).toHaveTextContent("Read detection module");
  });

  describe("with two tiles", () => {
    beforeEach(() => seed(seedEntries()));
    const mount = (calls = [agent("one"), agent("two")]) => {
      const view = render(<Harness calls={calls} />);
      fireEvent.click(screen.getByRole("button", { name: /^Subagents,/ }));
      return view;
    };
    // The first stop is the group's header, so the second lands on the first tile.
    const focusFirstTile = async () => { await act(() => u.tab()); await act(() => u.tab()); };

    it("moves the card to the next tile instead of opening a second one", async () => {
      mount();
      hover(tile("First agent"));
      await settle(HOVER_DELAY_MS + 100);
      expect(await screen.findByRole("tooltip")).toHaveTextContent("First agent");
      fireEvent.mouseLeave(tile("First agent"));
      hover(tile("Second agent"));
      await waitFor(() => expect(card()).toHaveTextContent("Second agent"));
      expect(screen.getAllByRole("tooltip")).toHaveLength(1);
    });

    it("closes on leave, blur and click", async () => {
      mount();
      hover(tile("First agent"));
      await settle(HOVER_DELAY_MS + 100);
      await screen.findByRole("tooltip");
      fireEvent.mouseLeave(tile("First agent"));
      await waitFor(() => expect(card()).toBeNull());

      await focusFirstTile();
      await screen.findByRole("tooltip");
      act(() => tile("First agent").blur());
      await waitFor(() => expect(card()).toBeNull());

      await focusFirstTile();
      await screen.findByRole("tooltip");
      await act(() => u.click(tile("First agent")));
      await waitFor(() => expect(card()).toBeNull());
    });

    it("stays shut after Escape, against the pointer too, until focus leaves the tile", async () => {
      mount();
      await focusFirstTile();
      await screen.findByRole("tooltip");
      await act(() => u.keyboard("{Escape}"));
      await waitFor(() => expect(card()).toBeNull());

      fireEvent.mouseMove(tile("First agent"), { clientX: 50, clientY: 44 });
      await settle(HOVER_DELAY_MS + 100);
      expect(card()).toBeNull();

      await act(() => u.tab());
      await waitFor(() => expect(card()).toHaveTextContent("Second agent"));
      await act(() => u.tab({ shift: true }));
      await waitFor(() => expect(card()).toHaveTextContent("First agent"));
    });

    it("stays shut after Escape while the pointer rests on the tile, and reopens once the pointer has left", async () => {
      mount();
      hover(tile("First agent"));
      await settle(HOVER_DELAY_MS + 100);
      await screen.findByRole("tooltip");
      await act(() => u.keyboard("{Escape}"));
      await waitFor(() => expect(card()).toBeNull());

      hover(tile("First agent"));
      fireEvent.mouseMove(tile("First agent"), { clientX: 60, clientY: 48 });
      await settle(HOVER_DELAY_MS + 100);
      expect(card()).toBeNull();

      fireEvent.mouseLeave(tile("First agent"));
      hover(tile("First agent"));
      await settle(HOVER_DELAY_MS + 100);
      expect(await screen.findByRole("tooltip")).toHaveTextContent("First agent");
    });

    it("closes when the transcript scrolls, even a card a keyboard opened", async () => {
      mount();
      await focusFirstTile();
      await screen.findByRole("tooltip");
      fireEvent.scroll(screen.getByTestId("scroller"));
      await waitFor(() => expect(card()).toBeNull());
    });

    it("closes a keyboard card on a scroll that follows an earlier scroll", async () => {
      mount();
      fireEvent.scroll(screen.getByTestId("scroller"));
      await focusFirstTile();
      await screen.findByRole("tooltip");
      fireEvent.scroll(screen.getByTestId("scroller"));
      await waitFor(() => expect(card()).toBeNull());
    });

    it("closes when its tile is removed", async () => {
      seed([...seedEntries(), entry("three", { title: "Third agent", startedAt: "2026-10-10T10:00:20.000Z" })]);
      const view = mount([agent("one"), agent("two"), agent("three")]);
      await focusFirstTile();
      expect(await screen.findByRole("tooltip")).toHaveTextContent("First agent");
      view.rerender(<Harness calls={[agent("two"), agent("three")]} />);
      await waitFor(() => expect(card()).toBeNull());
    });
  });

  it("opens no card on a touch pointer", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => media(query, query === "(pointer: coarse)"));
    render(<Harness calls={[agent()]} />);
    hover(tile("Read detection module"));
    await act(() => u.tab());
    await settle(HOVER_DELAY_MS + 100);
    expect(card()).toBeNull();
  });

  it.each([[560, false], [561, true]])("at a transcript %ipx wide, shows a card: %s", async (width, shown) => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, width, 400));
    render(<Harness calls={[agent()]} />);
    await act(() => u.tab());
    await settle(HOVER_DELAY_MS + 100);
    expect(card() !== null).toBe(shown);
  });
});
