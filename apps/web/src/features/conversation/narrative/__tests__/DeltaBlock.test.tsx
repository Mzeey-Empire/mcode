import type { ReactElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DeltaBlock } from "../DeltaBlock";
import { NarrationLine } from "../NarrationLine";
import { REVEAL_CAP_MS } from "../paragraph-reveal";
import { SubagentProviderScope } from "../subagent-provider";

const THREE_PARAGRAPHS = "One.\n\nTwo.\n\nThree.\n\n";
const shown = (container: HTMLElement) => container.textContent?.replace(/\s+/g, " ").trim();
// Each step schedules the next timer from an effect, which act flushes only when it returns.
const advance = (ms: number, chunk: number) => {
  for (let elapsed = 0; elapsed < ms; elapsed += chunk) act(() => vi.advanceTimersByTime(chunk));
};
// A step is shorter than the 50 ms chunks the older tests advanced by, so these advance 1 ms at a time. Timers fire on
// whole milliseconds, so each of a long jump's steps may round up by 1 ms.
const TIMER_ROUNDING_MS = 25;
const fading = (container: HTMLElement) => container.querySelector('[data-testid="markdown-content"]')?.getAttribute("data-fading");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

vi.mock("@/components/chat/MarkdownContent", () => ({
  __esModule: true,
  default: ({ content, isStreaming, sentenceFades = [] }: { content: string; isStreaming?: boolean; sentenceFades?: readonly { start: number; end: number }[] }) => (
    <div data-testid="markdown-content" data-streaming={String(isStreaming)}
      data-fading={sentenceFades.map(({ start, end }) => content.slice(start, end).trim()).join("|")}>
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

describe("DeltaBlock paragraph reveal", () => {
  beforeAll(async () => {
    const warm = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} />);
    await screen.findByTestId("markdown-content");
    warm.unmount();
  });

  it("shows text that arrives whole one paragraph per step", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming />);
    expect(shown(container)).toBe("One.");
    act(() => vi.advanceTimersByTime(119));
    expect(shown(container)).toBe("One.");
    act(() => vi.advanceTimersByTime(1));
    expect(shown(container)).toBe("One. Two.");
    act(() => vi.advanceTimersByTime(120));
    expect(shown(container)).toBe("One. Two. Three.");
  });

  it("adds the paragraph released when the stream closes to the reveal in progress", () => {
    vi.useFakeTimers();
    const text = "One.\n\nTwo.\n\nThree.";
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={text} isStreaming />);
    expect(shown(container)).toBe("One.");
    rerender(<DeltaBlock text={text} isStreaming={false} />);
    expect(shown(container)).toBe("One.");
    act(() => vi.advanceTimersByTime(120));
    expect(shown(container)).toBe("One. Two.");
    act(() => vi.advanceTimersByTime(120));
    expect(shown(container)).toBe("One. Two. Three.");
  });

  it("does not pace text that grows by less than two paragraphs", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"One.\n\nTwo "} isStreaming />);
    expect(shown(container)).toBe("One.");
    rerender(<DeltaBlock text={"One.\n\nTwo. Next "} isStreaming />);
    expect(shown(container)).toBe("One. Two.");
  });

  it(`shortens the step so one jump never takes more than ${REVEAL_CAP_MS} ms`, () => {
    vi.useFakeTimers();
    const paragraphs = Array.from({ length: 25 }, (_, index) => `P${index + 1}.\n\n`).join("");
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={paragraphs} isStreaming />);
    expect(shown(container)).toBe("P1.");
    advance(REVEAL_CAP_MS - 50, 1);
    expect(shown(container)).not.toContain("P25.");
    advance(50 + TIMER_ROUNDING_MS, 1);
    expect(shown(container)).toContain("P25.");
  });

  it("continues from what the block it replaces had shown", () => {
    vi.useFakeTimers();
    const first = render(<DeltaBlock text="" isStreaming revealThreadId="delta-continues" />);
    first.rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming revealThreadId="delta-continues" />);
    act(() => vi.advanceTimersByTime(120));
    expect(shown(first.container)).toBe("One. Two.");
    first.unmount();
    const second = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} revealThreadId="delta-continues" />);
    expect(shown(second.container)).toBe("One. Two.");
    act(() => vi.advanceTimersByTime(120));
    expect(shown(second.container)).toBe("One. Two. Three.");
  });

  it("continues in the enclosing thread when no thread is passed", () => {
    vi.useFakeTimers();
    const inScope = (block: ReactElement) => <SubagentProviderScope threadId="delta-scope">{block}</SubagentProviderScope>;
    const first = render(inScope(<DeltaBlock text="" isStreaming />));
    first.rerender(inScope(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming />));
    act(() => vi.advanceTimersByTime(120));
    first.unmount();
    const second = render(inScope(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} />));
    expect(shown(second.container)).toBe("One. Two.");
  });

  it("keeps the schedule of a reveal it continues between steps, so the jump still ends on time", () => {
    vi.useFakeTimers();
    const paragraphs = Array.from({ length: 25 }, (_, index) => `P${index + 1}.\n\n`).join("");
    const first = render(<DeltaBlock text="" isStreaming revealThreadId="delta-pace" />);
    first.rerender(<DeltaBlock text={paragraphs} isStreaming revealThreadId="delta-pace" />);
    for (let elapsed = 0; elapsed < 500; elapsed += 50) act(() => vi.advanceTimersByTime(50));
    act(() => vi.advanceTimersByTime(25));
    first.unmount();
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
    render(<DeltaBlock text="Working on it. " isStreaming revealThreadId="delta-watched" />);
    const { container } = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} revealThreadId="delta-watched" />);
    expect(shown(container)).toBe("One.");
    act(() => vi.advanceTimersByTime(120));
    act(() => vi.advanceTimersByTime(120));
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

  it("shows text that mounts settled at once", () => {
    vi.useFakeTimers();
    const { container } = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} revealThreadId="delta-settled" />);
    expect(shown(container)).toBe("One. Two. Three.");
  });

  it("shows a live row's text at once when it mounts in a thread nobody watched text arrive in", () => {
    vi.useFakeTimers();
    const { container } = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming revealThreadId="delta-unwatched" />);
    expect(shown(container)).toBe("One. Two. Three.");
  });

  it("reveals an answer again when a second run of the thread repeats it", () => {
    vi.useFakeTimers();
    const first = render(<DeltaBlock text="" isStreaming revealThreadId="delta-rerun" revealKey="first-run" />);
    first.rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} revealThreadId="delta-rerun" revealKey="first-run" />);
    for (let elapsed = 0; elapsed < 600; elapsed += 120) act(() => vi.advanceTimersByTime(120));
    expect(shown(first.container)).toBe("One. Two. Three.");
    render(<SubagentProviderScope threadId="delta-rerun"><NarrationLine text="Looking again. " isStreaming /></SubagentProviderScope>);
    const again = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} revealThreadId="delta-rerun" revealKey="second-run" />);
    expect(shown(again.container)).toBe("One.");
    act(() => vi.advanceTimersByTime(120));
    act(() => vi.advanceTimersByTime(120));
    expect(shown(again.container)).toBe("One. Two. Three.");
  });

  it("shows an answer whole once a row with its key showed it, even after other text arrived live", () => {
    vi.useFakeTimers();
    const first = render(<DeltaBlock text="" isStreaming revealThreadId="delta-shown-key" revealKey="answer" />);
    first.rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} revealThreadId="delta-shown-key" revealKey="answer" />);
    advance(600, 120);
    expect(shown(first.container)).toBe("One. Two. Three.");
    render(<SubagentProviderScope threadId="delta-shown-key"><NarrationLine text="Looking again. " isStreaming /></SubagentProviderScope>);
    const again = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} revealThreadId="delta-shown-key" revealKey="answer" />);
    expect(shown(again.container)).toBe("One. Two. Three.");
  });

  it("keeps a jump that lands mid-reveal within the cap on the row that replaces it at once", () => {
    vi.useFakeTimers();
    const more = Array.from({ length: 22 }, (_, index) => `P${index + 1}.\n\n`).join("");
    const first = render(<DeltaBlock text="" isStreaming revealThreadId="delta-repace-handoff" />);
    first.rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming revealThreadId="delta-repace-handoff" />);
    act(() => vi.advanceTimersByTime(60));
    first.rerender(<DeltaBlock text={THREE_PARAGRAPHS + more} isStreaming revealThreadId="delta-repace-handoff" />);
    first.unmount();
    const second = render(<DeltaBlock text={THREE_PARAGRAPHS + more} isStreaming={false} revealThreadId="delta-repace-handoff" />);
    expect(shown(second.container)).toBe("One.");
    advance(REVEAL_CAP_MS + TIMER_ROUNDING_MS, 1);
    expect(shown(second.container)).toContain("P22.");
  });

  it("keeps the cap when the extra paragraphs first appear on the row that replaces it", () => {
    vi.useFakeTimers();
    const more = Array.from({ length: 22 }, (_, index) => `P${index + 1}.\n\n`).join("");
    const first = render(<DeltaBlock text="" isStreaming revealThreadId="delta-handoff-grows" />);
    first.rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming revealThreadId="delta-handoff-grows" />);
    act(() => vi.advanceTimersByTime(60));
    first.unmount();
    const second = render(<DeltaBlock text={THREE_PARAGRAPHS + more} isStreaming={false} revealThreadId="delta-handoff-grows" />);
    expect(shown(second.container)).toBe("One.");
    advance(REVEAL_CAP_MS + TIMER_ROUNDING_MS, 1);
    expect(shown(second.container)).toContain("P22.");
  });

  it("keeps a second jump that lands mid-reveal within the cap", () => {
    vi.useFakeTimers();
    const more = Array.from({ length: 22 }, (_, index) => `P${index + 1}.\n\n`).join("");
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming />);
    act(() => vi.advanceTimersByTime(60));
    rerender(<DeltaBlock text={THREE_PARAGRAPHS + more} isStreaming />);
    expect(shown(container)).toBe("One.");
    advance(REVEAL_CAP_MS + TIMER_ROUNDING_MS, 1);
    expect(shown(container)).toContain("P22.");
  });

  it("keeps the fades of a reveal it continues on their original clocks", () => {
    vi.useFakeTimers();
    const first = render(<DeltaBlock text="" isStreaming revealThreadId="delta-fade-handoff" />);
    first.rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming revealThreadId="delta-fade-handoff" />);
    act(() => vi.advanceTimersByTime(121));
    first.unmount();
    const second = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} revealThreadId="delta-fade-handoff" />);
    expect(fading(second.container)).toBe("One.|Two.");
    advance(278, 1);
    expect(fading(second.container)).toBe("Two.|Three.");
    advance(1, 1);
    expect(fading(second.container)).toBe("Three.");
  });

  it("reveals a live row that mounts whole in a thread already on screen", () => {
    vi.useFakeTimers();
    render(<DeltaBlock text="Earlier answer." isStreaming={false} revealThreadId="delta-on-screen" />);
    act(() => vi.advanceTimersByTime(500));
    const { container } = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming revealThreadId="delta-on-screen" />);
    expect(shown(container)).toBe("One.");
    act(() => vi.advanceTimersByTime(120));
    expect(shown(container)).toBe("One. Two.");
    act(() => vi.advanceTimersByTime(120));
    expect(shown(container)).toBe("One. Two. Three.");
  });

  it("shows a live row whole when it mounts while its thread is still opening", () => {
    vi.useFakeTimers();
    render(<DeltaBlock text="Earlier answer." isStreaming={false} revealThreadId="delta-opening" />);
    act(() => vi.advanceTimersByTime(100));
    const { container } = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming revealThreadId="delta-opening" />);
    expect(shown(container)).toBe("One. Two. Three.");
  });

  it("shows text that arrives whole at once with reduced motion", () => {
    vi.useFakeTimers();
    vi.stubGlobal("matchMedia", (query: string): MediaQueryList => ({
      matches: true, media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
    }));
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming />);
    expect(shown(container)).toBe("One. Two. Three.");
  });

  it("shows the rest at once when the revealing text is clicked", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming />);
    fireEvent.click(container.firstElementChild!);
    expect(shown(container)).toBe("One. Two. Three.");
  });

  it("holds a code skeleton back until the paragraphs before it have been shown", () => {
    vi.useFakeTimers();
    const text = "One.\n\nTwo.\n\n```ts\nconst a";
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={text} isStreaming />);
    expect(container.querySelector('[data-testid="streaming-skeleton"]')).toBeNull();
    act(() => vi.advanceTimersByTime(120));
    expect(shown(container)).toBe("One. Two. ts assembling");
  });
});
