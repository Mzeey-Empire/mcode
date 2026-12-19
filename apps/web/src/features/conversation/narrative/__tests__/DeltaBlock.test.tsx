import type { ReactElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DeltaBlock } from "../DeltaBlock";
import { NarrationLine } from "../NarrationLine";
import { ENTRANCE_MS, observeParagraphThread, recordOpenParagraphResponses, REVEAL_DRAIN_MS, REVEAL_MIN_STEP_MS, REVEAL_STEP_MS } from "../paragraph-reveal";
import { SubagentProviderScope } from "../subagent-provider";

const THREE_PARAGRAPHS = "One.\n\nTwo.\n\nThree.\n\n";
const shown = (container: HTMLElement) => container.textContent?.replace(/\s+/g, " ").trim();
// Each step schedules the next timer from an effect, which act flushes only when it returns.
const advance = (ms: number, chunk: number) => {
  for (let elapsed = 0; elapsed < ms; elapsed += chunk) act(() => vi.advanceTimersByTime(chunk));
};
// Timers fire on whole milliseconds, so each of a long backlog's steps may round up by 1 ms.
const TIMER_ROUNDING_MS = 25;
// Each entering block, as its text and where its entrance already is.
const entering = (container: HTMLElement) => container.querySelector('[data-testid="markdown-content"]')?.getAttribute("data-entering");
const blocks = (count: number) => Array.from({ length: count }, (_, index) => `P${index + 1}.\n\n`).join("");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

vi.mock("@/components/chat/MarkdownContent", () => ({
  __esModule: true,
  default: ({ content, isStreaming, blockEntrances = [] }: { content: string; isStreaming?: boolean; blockEntrances?: readonly { start: number; end: number; delayMs: number }[] }) => (
    <div data-testid="markdown-content" data-streaming={String(isStreaming)}
      data-entering={blockEntrances.map(({ start, end, delayMs }) => `${content.slice(start, end).trim()}@${delayMs}`).join("|")}>
      <p>{content}</p>
    </div>
  ),
}));

describe("DeltaBlock", () => {
  it("hides every streamed plan prefix before the reveal or code skeleton can render it", async () => {
    const summary = "A short summary.\n\n";
    const fence = "````mcode-plan\n# Hidden\n```ts\nsecret();\n```\n````";
    const { container, rerender } = render(<DeltaBlock text={summary} isStreaming />);
    await waitFor(() => expect(container.textContent).toBe(summary));
    for (let end = 1; end <= fence.length; end++) {
      rerender(<DeltaBlock text={summary + fence.slice(0, end)} isStreaming />);
      expect(container.textContent).toBe(summary);
      expect(container.querySelector('[data-testid="streaming-skeleton"]')).toBeNull();
    }
    rerender(<DeltaBlock text={summary + fence} isStreaming={false} />);
    await waitFor(() => expect(container.textContent).toBe(summary));
  });
  it("hides an unfinished paragraph while streaming", () => {
    const { container } = render(<DeltaBlock text="Still typing the first par" isStreaming />);

    expect(container.textContent).toBe("");
    expect(screen.queryByTestId("markdown-content")).toBeNull();
  });

  it("shows nothing of a paragraph until it is complete, however many sentences it holds", () => {
    const { container, rerender } = render(<DeltaBlock text="First sentence. Second sentence. Third" isStreaming />);
    expect(container.textContent).toBe("");
    rerender(<DeltaBlock text={"First sentence. Second sentence. Third sentence.\n\nNext"} isStreaming />);
    expect(shown(container)).toBe("First sentence. Second sentence. Third sentence.");
  });

  it("marks itself empty until a paragraph shows, so the row around it can give up its space", async () => {
    const { container, rerender } = render(<DeltaBlock text="Still typing the first par" isStreaming />);
    const marked = () => container.querySelector("[data-reveal-empty]") !== null;
    expect(marked()).toBe(true);
    rerender(<DeltaBlock text={"First paragraph.\n\nSecond par"} isStreaming />);
    await waitFor(() => expect(marked()).toBe(false));
  });

  it("renders finished paragraphs through markdown and holds back the one still streaming", async () => {
    render(<DeltaBlock text={"**First** paragraph.\n\nSecond par"} isStreaming />);

    const markdown = await screen.findByTestId("markdown-content");
    expect(markdown.textContent).toBe("**First** paragraph.\n\n");
    expect(markdown.getAttribute("data-streaming")).toBe("false");
  });

  it("shows everything once the stream settles", async () => {
    const text = "First paragraph.\n\nSecond par";
    const { rerender } = render(<DeltaBlock text={text} isStreaming />);
    await screen.findByTestId("markdown-content");

    rerender(<DeltaBlock text={text} isStreaming={false} />);

    await waitFor(() => expect(screen.getByTestId("markdown-content").textContent).toBe(text));
  });

  it("shows a skeleton for a code fence still streaming in the tail", async () => {
    render(<DeltaBlock text={"Intro.\n\n```ts\nconst a = 1;\n\nconst b"} isStreaming />);

    const skeleton = await screen.findByTestId("streaming-skeleton");
    expect(skeleton.getAttribute("aria-label")).toBe("ts assembling");
    expect((await screen.findByTestId("markdown-content")).textContent).toBe("Intro.\n\n");
  });

  it("shows a skeleton for a mermaid fence still streaming", async () => {
    render(<DeltaBlock text={"intro\n```mermaid\ngraph TD; A--"} isStreaming />);

    const skeleton = await screen.findByTestId("streaming-skeleton");
    expect(skeleton.getAttribute("aria-label")).toBe("diagram assembling");
  });

  it("shows a skeleton for a table still receiving rows", async () => {
    render(<DeltaBlock text={"lead\n| A | B |\n| - | - |\n| 1 |"} isStreaming />);

    const skeleton = await screen.findByTestId("streaming-skeleton");
    expect(skeleton.getAttribute("aria-label")).toBe("table assembling");
  });

  it("swaps a trailing assembling skeleton for settled content once the stream ends", async () => {
    const text = "| A | B |\n| - | - |\n| 1 | 2 |";
    const { rerender } = render(<DeltaBlock text={text} isStreaming />);
    await screen.findByTestId("streaming-skeleton");

    rerender(<DeltaBlock text={text} isStreaming={false} />);

    const settled = await screen.findByTestId("markdown-content");
    await waitFor(() => expect(settled.textContent).toBe(text));
    expect(screen.queryByTestId("streaming-skeleton")).toBeNull();
  });

  it("streams finished paragraphs without a typing caret", async () => {
    const { container } = render(<DeltaBlock text={"Finished paragraph.\n\nStill typ"} isStreaming />);

    const markdown = await screen.findByTestId("markdown-content");
    expect(markdown.textContent).toBe("Finished paragraph.\n\n");
    expect(container.querySelector(".typing-cursor")).toBeNull();
  });
});

describe("DeltaBlock block reveal", () => {
  beforeAll(async () => {
    const warm = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} />);
    await screen.findByTestId("markdown-content");
    warm.unmount();
  });

  it("shows text that arrives whole one block per step", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming />);
    expect(shown(container)).toBe("One.");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS - 1));
    expect(shown(container)).toBe("One.");
    act(() => vi.advanceTimersByTime(1));
    expect(shown(container)).toBe("One. Two.");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(container)).toBe("One. Two. Three.");
  });

  it("adds the block released when the stream closes to the reveal in progress", () => {
    vi.useFakeTimers();
    const text = "One.\n\nTwo.\n\nThree.";
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={text} isStreaming />);
    expect(shown(container)).toBe("One.");
    rerender(<DeltaBlock text={text} isStreaming={false} />);
    expect(shown(container)).toBe("One.");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(container)).toBe("One. Two.");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(container)).toBe("One. Two. Three.");
  });

  it("spaces a single new block one step after the one before it, and shows it at once after a pause", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"One.\n\n"} isStreaming />);
    expect(shown(container)).toBe("One.");
    act(() => vi.advanceTimersByTime(50));
    rerender(<DeltaBlock text={"One.\n\nTwo.\n\n"} isStreaming />);
    expect(shown(container)).toBe("One.");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS - 50));
    expect(shown(container)).toBe("One. Two.");
    act(() => vi.advanceTimersByTime(2000));
    rerender(<DeltaBlock text={"One.\n\nTwo.\n\nThree.\n\n"} isStreaming />);
    expect(shown(container)).toBe("One. Two. Three.");
  });

  it(`drains a backlog of 25 blocks within ${REVEAL_DRAIN_MS} ms`, () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={blocks(25)} isStreaming />);
    expect(shown(container)).toBe("P1.");
    advance(REVEAL_DRAIN_MS - 100, 1);
    expect(shown(container)).not.toContain("P25.");
    advance(100 + TIMER_ROUNDING_MS, 1);
    expect(shown(container)).toContain("P25.");
  });

  it(`never shows blocks closer than ${REVEAL_MIN_STEP_MS} ms, however long the backlog`, () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={blocks(100)} isStreaming />);
    advance(REVEAL_MIN_STEP_MS * 10, 1);
    expect(shown(container)).toContain("P11.");
    expect(shown(container)).not.toContain("P12.");
  });

  it("continues from what the block it replaces had shown", () => {
    vi.useFakeTimers();
    const first = render(<DeltaBlock text="" isStreaming revealThreadId="delta-continues" />);
    first.rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming revealThreadId="delta-continues" />);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(first.container)).toBe("One. Two.");
    first.unmount();
    const second = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} revealThreadId="delta-continues" />);
    expect(shown(second.container)).toBe("One. Two.");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(second.container)).toBe("One. Two. Three.");
  });

  it("continues in the enclosing thread when no thread is passed", () => {
    vi.useFakeTimers();
    const inScope = (block: ReactElement) => <SubagentProviderScope threadId="delta-scope">{block}</SubagentProviderScope>;
    const first = render(inScope(<DeltaBlock text="" isStreaming />));
    first.rerender(inScope(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming />));
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    first.unmount();
    const second = render(inScope(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} />));
    expect(shown(second.container)).toBe("One. Two.");
  });

  it("keeps the schedule of a reveal it continues between steps, so the backlog still drains on time", () => {
    vi.useFakeTimers();
    const paragraphs = blocks(25);
    const first = render(<DeltaBlock text="" isStreaming revealThreadId="delta-pace" />);
    first.rerender(<DeltaBlock text={paragraphs} isStreaming revealThreadId="delta-pace" />);
    for (let elapsed = 0; elapsed < 500; elapsed += 50) act(() => vi.advanceTimersByTime(50));
    act(() => vi.advanceTimersByTime(25));
    first.unmount();
    // A 25-block backlog steps by 48 ms: block 11 entered at 480 ms, and block 12 is due at 528 ms.
    const second = render(<DeltaBlock text={paragraphs} isStreaming={false} revealThreadId="delta-pace" />);
    expect(shown(second.container)).toContain("P11.");
    expect(shown(second.container)).not.toContain("P12.");
    advance(25, 5);
    expect(shown(second.container)).toContain("P12.");
    for (let elapsed = 50; elapsed < 700; elapsed += 50) act(() => vi.advanceTimersByTime(50));
    expect(shown(second.container)).toContain("P25.");
  });

  it("does not continue a reveal once its thread was left", () => {
    vi.useFakeTimers();
    const first = render(<DeltaBlock text="" isStreaming revealThreadId="delta-left" />);
    first.rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming revealThreadId="delta-left" />);
    first.unmount();
    act(() => vi.advanceTimersByTime(200));
    const again = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} revealThreadId="delta-left" />);
    expect(shown(again.container)).toBe("One. Two. Three.");
  });

  it("reveals text that arrives already settled in a thread this client is watching", () => {
    vi.useFakeTimers();
    render(<DeltaBlock text={"Working on it.\n\n"} isStreaming revealThreadId="delta-watched" />);
    const { container } = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} revealThreadId="delta-watched" />);
    expect(shown(container)).toBe("One.");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(container)).toBe("One. Two. Three.");
  });

  it("does not continue a reveal that belongs to another thread", () => {
    vi.useFakeTimers();
    const first = render(<DeltaBlock text="" isStreaming revealThreadId="delta-owner" />);
    first.rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming revealThreadId="delta-owner" />);
    first.unmount();
    const other = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} revealThreadId="delta-other" />);
    expect(shown(other.container)).toBe("One. Two. Three.");
  });

  it("shows text that mounts settled at once, with no entrance", () => {
    vi.useFakeTimers();
    const { container } = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} revealThreadId="delta-settled" />);
    expect(shown(container)).toBe("One. Two. Three.");
    expect(entering(container)).toBe("");
  });

  it("shows a live row's text at once when it mounts in a thread nobody watched text arrive in", () => {
    vi.useFakeTimers();
    const { container } = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming revealThreadId="delta-unwatched" />);
    expect(shown(container)).toBe("One. Two. Three.");
    expect(entering(container)).toBe("");
  });

  it("reveals an answer again when a second run of the thread repeats it", () => {
    vi.useFakeTimers();
    const first = render(<DeltaBlock text="" isStreaming revealThreadId="delta-rerun" revealKey="first-run" />);
    first.rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} revealThreadId="delta-rerun" revealKey="first-run" />);
    advance(REVEAL_STEP_MS * 3, REVEAL_STEP_MS);
    expect(shown(first.container)).toBe("One. Two. Three.");
    render(<SubagentProviderScope threadId="delta-rerun"><NarrationLine text={"Looking again.\n\n"} isStreaming /></SubagentProviderScope>);
    const again = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} revealThreadId="delta-rerun" revealKey="second-run" />);
    expect(shown(again.container)).toBe("One.");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(again.container)).toBe("One. Two. Three.");
  });

  it("shows an answer whole once a row with its key showed it, even after other text arrived live", () => {
    vi.useFakeTimers();
    const first = render(<DeltaBlock text="" isStreaming revealThreadId="delta-shown-key" revealKey="answer" />);
    first.rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} revealThreadId="delta-shown-key" revealKey="answer" />);
    // Long enough for the last entrance to end too.
    advance(REVEAL_STEP_MS * 5, REVEAL_STEP_MS);
    expect(shown(first.container)).toBe("One. Two. Three.");
    render(<SubagentProviderScope threadId="delta-shown-key"><NarrationLine text={"Looking again.\n\n"} isStreaming /></SubagentProviderScope>);
    const again = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} revealThreadId="delta-shown-key" revealKey="answer" />);
    expect(shown(again.container)).toBe("One. Two. Three.");
    expect(entering(again.container)).toBe("");
  });

  it("keeps a jump that lands mid-reveal within the bound on the row that replaces it at once", () => {
    vi.useFakeTimers();
    const first = render(<DeltaBlock text="" isStreaming revealThreadId="delta-repace-handoff" />);
    first.rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming revealThreadId="delta-repace-handoff" />);
    act(() => vi.advanceTimersByTime(60));
    first.rerender(<DeltaBlock text={THREE_PARAGRAPHS + blocks(22)} isStreaming revealThreadId="delta-repace-handoff" />);
    first.unmount();
    const second = render(<DeltaBlock text={THREE_PARAGRAPHS + blocks(22)} isStreaming={false} revealThreadId="delta-repace-handoff" />);
    expect(shown(second.container)).toBe("One. Two.");
    advance(REVEAL_DRAIN_MS + TIMER_ROUNDING_MS, 1);
    expect(shown(second.container)).toContain("P22.");
  });

  it("keeps the bound when the extra blocks first appear on the row that replaces it", () => {
    vi.useFakeTimers();
    const first = render(<DeltaBlock text="" isStreaming revealThreadId="delta-handoff-grows" />);
    first.rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming revealThreadId="delta-handoff-grows" />);
    act(() => vi.advanceTimersByTime(60));
    first.unmount();
    const second = render(<DeltaBlock text={THREE_PARAGRAPHS + blocks(22)} isStreaming={false} revealThreadId="delta-handoff-grows" />);
    expect(shown(second.container)).toBe("One.");
    advance(REVEAL_DRAIN_MS + TIMER_ROUNDING_MS, 1);
    expect(shown(second.container)).toContain("P22.");
  });

  it("keeps a second jump that lands mid-reveal within the bound", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming />);
    act(() => vi.advanceTimersByTime(60));
    rerender(<DeltaBlock text={THREE_PARAGRAPHS + blocks(22)} isStreaming />);
    advance(REVEAL_DRAIN_MS + TIMER_ROUNDING_MS, 1);
    expect(shown(container)).toContain("P22.");
  });

  it("reveals a response that began after its thread opened, however soon after", () => {
    vi.useFakeTimers();
    observeParagraphThread("delta-new-response");
    recordOpenParagraphResponses("delta-new-response", ["earlier-answer"]);
    // No time has passed since the thread opened: what tells this answer from history is its key, not the clock.
    const { container } = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming revealThreadId="delta-new-response" revealKey="new-answer" />);
    expect(shown(container)).toBe("One.");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(container)).toBe("One. Two.");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(container)).toBe("One. Two. Three.");
  });

  it("shows a live row whole when its response existed when the thread opened, however late it mounts", () => {
    vi.useFakeTimers();
    observeParagraphThread("delta-existing-response");
    recordOpenParagraphResponses("delta-existing-response", ["live-answer"]);
    act(() => vi.advanceTimersByTime(5000));
    const { container } = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming revealThreadId="delta-existing-response" revealKey="live-answer" />);
    expect(shown(container)).toBe("One. Two. Three.");
    expect(entering(container)).toBe("");
  });

  it("shows a live row whole in a thread whose open responses were never recorded", () => {
    vi.useFakeTimers();
    observeParagraphThread("delta-unrecorded");
    const { container } = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming revealThreadId="delta-unrecorded" revealKey="some-answer" />);
    expect(shown(container)).toBe("One. Two. Three.");
  });

  it("shows text that arrives whole at once with reduced motion, with no entrance", () => {
    vi.useFakeTimers();
    vi.stubGlobal("matchMedia", (query: string): MediaQueryList => ({
      matches: true, media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
    }));
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming />);
    expect(shown(container)).toBe("One. Two. Three.");
    expect(entering(container)).toBe("");
  });

  it("shows the rest at once when the revealing text is clicked", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming />);
    fireEvent.click(container.firstElementChild!);
    expect(shown(container)).toBe("One. Two. Three.");
  });

  it("shows no skeleton for a fence the stream has only just opened on the line", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"One.\n```ts"} isStreaming />);
    expect(container.querySelector('[data-testid="streaming-skeleton"]')).toBeNull();
    expect(shown(container)).toBe("");
    rerender(<DeltaBlock text={"One.\n```ts\n"} isStreaming />);
    expect(shown(container)).toBe("One. ts assembling");
  });

  it("holds a code skeleton back until the blocks before it have been shown", () => {
    vi.useFakeTimers();
    const text = "One.\n\nTwo.\n\n```ts\nconst a";
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={text} isStreaming />);
    expect(container.querySelector('[data-testid="streaming-skeleton"]')).toBeNull();
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(container)).toBe("One. Two. ts assembling");
  });
});

describe("DeltaBlock block entrance", () => {
  beforeAll(async () => {
    const warm = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} />);
    await screen.findByTestId("markdown-content");
    warm.unmount();
  });

  it("enters each block as it is shown, and retires it once the next step lands", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming />);
    expect(entering(container)).toBe("One.@0");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(entering(container)).toBe("One.@0|Two.@0");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    // One began 320 ms ago, longer than an entrance lasts.
    expect(entering(container)).toBe("Two.@0|Three.@0");
  });

  it("hands the entrance of a block to the row that replaces its row, where it already was", () => {
    vi.useFakeTimers();
    const first = render(<DeltaBlock text="" isStreaming revealThreadId="delta-entrance-handoff" />);
    first.rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming revealThreadId="delta-entrance-handoff" />);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS + 1));
    first.unmount();
    const second = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} revealThreadId="delta-entrance-handoff" />);
    // One began 161 ms ago and Two 1 ms ago; neither starts over.
    expect(entering(second.container)).toBe(`One.@-${REVEAL_STEP_MS + 1}|Two.@-1`);
  });

  it("ends every entrance when the text is clicked, the blocks already entering and the ones it shows", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming />);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(entering(container)).toBe("One.@0|Two.@0");
    fireEvent.click(container.firstElementChild!);
    expect(shown(container)).toBe("One. Two. Three.");
    expect(entering(container)).toBe("");
  });

  it("ends the entrance of the last block when it is clicked after every block is shown", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming revealThreadId="delta-click-last" />);
    rerender(<DeltaBlock text={"One.\n\n"} isStreaming revealThreadId="delta-click-last" />);
    expect(entering(container)).toBe("One.@0");
    fireEvent.click(container.firstElementChild!);
    expect(entering(container)).toBe("");
    // The row that takes over finds the block already shown plainly, not partway through an entrance.
    const saved = render(<DeltaBlock text={"One.\n\n"} isStreaming={false} revealThreadId="delta-click-last" />);
    expect(entering(saved.container)).toBe("");
  });

  it("does not end an entrance on a click once it has played", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"One.\n\n"} isStreaming />);
    act(() => vi.advanceTimersByTime(ENTRANCE_MS));
    expect(entering(container)).toBe("");
    fireEvent.click(container.firstElementChild!);
    expect(shown(container)).toBe("One.");
  });

  it("does not enter a block again on the row that replaces a row that showed it long ago", () => {
    vi.useFakeTimers();
    const first = render(<DeltaBlock text="" isStreaming revealThreadId="delta-no-replay" />);
    first.rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming revealThreadId="delta-no-replay" />);
    advance(REVEAL_STEP_MS * 2 + 500, REVEAL_STEP_MS);
    first.unmount();
    const second = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} revealThreadId="delta-no-replay" />);
    expect(shown(second.container)).toBe("One. Two. Three.");
    expect(entering(second.container)).toBe("");
  });
});
