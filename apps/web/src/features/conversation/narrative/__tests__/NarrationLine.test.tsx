import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NarrationLine, narrationLineText } from "../NarrationLine";
import { SubagentProviderScope } from "../subagent-provider";
import { createEmptyThreadRecord } from "@/stores/thread-record";
import { resetThreadStoreForTests } from "@/stores/thread-store-test-utils";

const THREE_PARAGRAPHS = "One sentence.\n\nTwo sentence.\n\nThree sentence.\n\n";
const shown = (container: HTMLElement) => container.textContent?.replace(/\s+/g, " ").trim();
const inThread = (threadId: string, line: ReturnType<typeof NarrationLine>) => (
  <SubagentProviderScope threadId={threadId}>{line}</SubagentProviderScope>
);

afterEach(() => {
  cleanup();
  resetThreadStoreForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("NarrationLine", () => {
  it("reveals completed sentences and fades in the rest when the line closes", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<NarrationLine text="First partial" isStreaming />);
    expect(container.textContent).toBe("");
    rerender(<NarrationLine text="First sentence. More partial" isStreaming />);
    expect(container.textContent).toBe("First sentence.");
    expect(screen.getByText("First sentence.")).toHaveClass("animate-sentence-fade");
    act(() => vi.advanceTimersByTime(280));
    expect(container.querySelector(".animate-sentence-fade")).toBeNull();
    rerender(<NarrationLine text="First sentence. More partial" isStreaming={false} />);
    expect(container.textContent).toBe("First sentence. More partial");
    expect(screen.getByText("More partial")).toHaveClass("animate-sentence-fade");
    act(() => vi.advanceTimersByTime(280));
    expect(container.querySelector(".animate-sentence-fade")).toBeNull();
  });

  it("keeps fading a chunk that arrives whole and closes before its fade ends", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<NarrationLine text="" isStreaming />);
    rerender(<NarrationLine text="One sentence. Two sentence. Three" isStreaming />);
    const fading = () => [...container.querySelectorAll(".animate-sentence-fade")].map((node) => node.textContent?.trim());
    expect(fading()).toEqual(["One sentence.", "Two sentence."]);
    act(() => vi.advanceTimersByTime(140));
    rerender(<NarrationLine text="One sentence. Two sentence. Three" isStreaming={false} />);
    expect(container.textContent).toBe("One sentence. Two sentence. Three");
    expect(fading()).toEqual(["One sentence.", "Two sentence.", "Three"]);
  });

  it("does not fade a line that mounts already settled", () => {
    const { container } = render(<NarrationLine text="Earlier sentence. Done." isStreaming={false} />);
    expect(container.textContent).toBe("Earlier sentence. Done.");
    expect(container.querySelector(".animate-sentence-fade")).toBeNull();
  });

  it("shows a chunk that arrives whole one paragraph per step", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<NarrationLine text="" isStreaming />);
    rerender(<NarrationLine text={THREE_PARAGRAPHS} isStreaming />);
    expect(shown(container)).toBe("One sentence.");
    expect(screen.getByText("One sentence.")).toHaveClass("animate-sentence-fade");
    act(() => vi.advanceTimersByTime(119));
    expect(shown(container)).toBe("One sentence.");
    act(() => vi.advanceTimersByTime(1));
    expect(shown(container)).toBe("One sentence. Two sentence.");
    act(() => vi.advanceTimersByTime(120));
    expect(shown(container)).toBe("One sentence. Two sentence. Three sentence.");
  });

  it("keeps the pace when the chunk closes mid-reveal", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<NarrationLine text="" isStreaming />);
    rerender(<NarrationLine text={THREE_PARAGRAPHS} isStreaming />);
    rerender(<NarrationLine text={THREE_PARAGRAPHS} isStreaming={false} />);
    expect(shown(container)).toBe("One sentence.");
    act(() => vi.advanceTimersByTime(120));
    act(() => vi.advanceTimersByTime(120));
    expect(shown(container)).toBe("One sentence. Two sentence. Three sentence.");
  });

  it("continues from what a row it replaces had shown", () => {
    vi.useFakeTimers();
    const first = render(inThread("narration-continues", <NarrationLine text="" isStreaming />));
    first.rerender(inThread("narration-continues", <NarrationLine text={THREE_PARAGRAPHS} isStreaming />));
    act(() => vi.advanceTimersByTime(120));
    expect(shown(first.container)).toBe("One sentence. Two sentence.");
    first.unmount();
    const second = render(inThread("narration-continues", <NarrationLine text={THREE_PARAGRAPHS} isStreaming />));
    expect(shown(second.container)).toBe("One sentence. Two sentence.");
    act(() => vi.advanceTimersByTime(120));
    expect(shown(second.container)).toBe("One sentence. Two sentence. Three sentence.");
  });

  it("starts its own reveal when another narration that opens the same way is still revealing", () => {
    vi.useFakeTimers();
    const first = render(inThread("narration-segments", <NarrationLine text="" isStreaming revealKey="first" />));
    first.rerender(inThread("narration-segments", <NarrationLine text={THREE_PARAGRAPHS} isStreaming revealKey="first" />));
    act(() => vi.advanceTimersByTime(120));
    expect(shown(first.container)).toBe("One sentence. Two sentence.");
    const second = render(inThread("narration-segments", <NarrationLine text={THREE_PARAGRAPHS} isStreaming revealKey="second" />));
    expect(shown(second.container)).toBe("One sentence.");
  });

  it("keeps revealing when paragraphs are appended to a line it already showed", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<NarrationLine text="" isStreaming />);
    rerender(<NarrationLine text={"One sentence.\n\n"} isStreaming />);
    expect(shown(container)).toBe("One sentence.");
    rerender(<NarrationLine text={THREE_PARAGRAPHS} isStreaming />);
    expect(shown(container)).toBe("One sentence. Two sentence.");
    act(() => vi.advanceTimersByTime(120));
    expect(shown(container)).toBe("One sentence. Two sentence. Three sentence.");
  });

  it("shows a settled narration that opens like the one revealing at once", () => {
    vi.useFakeTimers();
    const live = render(inThread("narration-history", <NarrationLine text="" isStreaming />));
    live.rerender(inThread("narration-history", <NarrationLine text={THREE_PARAGRAPHS} isStreaming />));
    expect(shown(live.container)).toBe("One sentence.");
    const history = render(inThread("narration-history", <NarrationLine text={"One sentence.\n\nOlder sentence.\n\n"} isStreaming={false} />));
    expect(shown(history.container)).toBe("One sentence. Older sentence.");
  });

  it("shows a chunk that mounts settled at once", () => {
    vi.useFakeTimers();
    const { container } = render(<NarrationLine text={THREE_PARAGRAPHS} isStreaming={false} />);
    expect(shown(container)).toBe("One sentence. Two sentence. Three sentence.");
    expect(container.querySelector(".animate-sentence-fade")).toBeNull();
  });

  it("shows history at once even in a thread this client is watching", () => {
    vi.useFakeTimers();
    render(inThread("narration-watched", <NarrationLine text="Working on it. " isStreaming />));
    const { container } = render(inThread("narration-watched", <NarrationLine text={THREE_PARAGRAPHS} isStreaming={false} />));
    expect(shown(container)).toBe("One sentence. Two sentence. Three sentence.");
  });

  it("shows a chunk that arrives whole at once with reduced motion", () => {
    vi.useFakeTimers();
    vi.stubGlobal("matchMedia", (query: string): MediaQueryList => ({
      matches: true, media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
    }));
    const { container, rerender } = render(<NarrationLine text="" isStreaming />);
    rerender(<NarrationLine text={THREE_PARAGRAPHS} isStreaming />);
    expect(shown(container)).toBe("One sentence. Two sentence. Three sentence.");
  });

  it("shows the rest at once when the line is clicked", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<NarrationLine text="" isStreaming />);
    rerender(<NarrationLine text={THREE_PARAGRAPHS} isStreaming />);
    fireEvent.click(container.firstElementChild!);
    expect(shown(container)).toBe("One sentence. Two sentence. Three sentence.");
  });

  it("shows the rest at once when the turn is stopped, with no answer on screen", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(inThread("narration-stopped", <NarrationLine text="" isStreaming />));
    rerender(inThread("narration-stopped", <NarrationLine text={THREE_PARAGRAPHS} isStreaming />));
    expect(shown(container)).toBe("One sentence.");
    act(() => resetThreadStoreForTests({ records: new Map([["narration-stopped", { ...createEmptyThreadRecord(), runtimePhase: "interrupted" }]]) }));
    expect(shown(container)).toBe("One sentence. Two sentence. Three sentence.");
    act(() => vi.advanceTimersByTime(120));
    expect(shown(container)).toBe("One sentence. Two sentence. Three sentence.");
  });

  it("flattens markdown into plain text", () => {
    expect(narrationLineText("## Plan\n- **Read** the `file`\n- Then edit")).toBe("Plan Read the file Then edit");
  });
});
