import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { preloadMarkdownContent } from "@/components/chat/LazyMarkdownContent";
import { DeltaBlock } from "../DeltaBlock";
import { REVEAL_STEP_MS } from "../paragraph-reveal";

// The app holds the chat canvas until the renderer is loaded (see AwaitMarkdownContent), so streamed text never
// mounts before it. Mirror that: a DeltaBlock mounted cold suspends on a load that finishes outside act().
beforeAll(async () => {
  await preloadMarkdownContent();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const THREE_PARAGRAPHS = "One.\n\nTwo.\n\nThree.\n\n";
const shown = (container: HTMLElement) => container.textContent?.replace(/\s+/g, " ").trim();
// What a reader sees enter: the text of every element that carries the entrance.
const entering = (container: HTMLElement) => [...container.querySelectorAll(".animate-block-reveal")].map((node) => node.textContent?.trim());

describe("answer text entering one block at a time", () => {
  it("never puts a partial paragraph in the document while the text streams in", async () => {
    const text = "First paragraph, with a full stop. And more words.\n\nSecond paragraph, still unfinished";
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    for (let end = 1; end <= text.length; end++) {
      rerender(<DeltaBlock text={text.slice(0, end)} isStreaming />);
      const visible = container.textContent?.trim() ?? "";
      // Either nothing, or the whole of the first paragraph: never a piece of either.
      expect(["", "First paragraph, with a full stop. And more words."]).toContain(visible);
    }
  });

  it("shows a completed paragraph whole, as one element with the entrance", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"A whole paragraph, two sentences. Here is the second.\n\nNext"} isStreaming />);
    expect(container.querySelectorAll("p")).toHaveLength(1);
    expect(entering(container)).toEqual(["A whole paragraph, two sentences. Here is the second."]);
    expect(container.querySelector("p")).toHaveClass("animate-block-reveal");
  });

  it("enters several blocks that arrive at once one per step, each on its own element", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming />);
    expect(container.querySelectorAll("p")).toHaveLength(1);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(container.querySelectorAll("p")).toHaveLength(2);
    expect(entering(container)).toEqual(["One.", "Two."]);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(container.querySelectorAll("p")).toHaveLength(3);
    // The first has been showing for longer than an entrance lasts, so it no longer carries one.
    expect(entering(container)).toEqual(["Two.", "Three."]);
  });

  it("keeps an element it entered, so its entrance runs on instead of restarting", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming />);
    const first = container.querySelector("p");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS * 2));
    expect(container.querySelector("p")).toBe(first);
  });

  it("enters each list item on its own, inside one list", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"Steps:\n\n- first\n- second\n- third\n- fourth"} isStreaming />);
    const items = () => container.querySelectorAll("li");
    expect(container.querySelectorAll("ul")).toHaveLength(0);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(container.querySelectorAll("ul")).toHaveLength(1);
    expect(items()).toHaveLength(1);
    expect(entering(container)).toEqual(["Steps:", "first"]);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(items()).toHaveLength(2);
    expect(container.querySelectorAll("ul")).toHaveLength(1);
    expect(entering(container)).toEqual(["first", "second"]);
  });

  it("enters a closed code block whole, and shows a skeleton for one still open", () => {
    vi.useFakeTimers();
    const code = "```ts\nconst answer = 42;\n```\n";
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"Intro.\n\n```ts\nconst answ"} isStreaming />);
    expect(screen.getByLabelText("ts assembling")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    rerender(<DeltaBlock text={`Intro.\n\n${code}Outro.`} isStreaming />);
    expect(screen.queryByLabelText("ts assembling")).toBeNull();
    expect(container.querySelector("pre")?.textContent).toContain("const answer = 42;");
    expect(entering(container).some((text) => text?.includes("const answer = 42;"))).toBe(true);
  });

  it("enters a table whole once its last row is followed by something", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"| A | B |\n| - | - |\n| 1 | 2 |"} isStreaming />);
    expect(container.querySelector("table")).toBeNull();
    rerender(<DeltaBlock text={"| A | B |\n| - | - |\n| 1 | 2 |\n\nAfter."} isStreaming />);
    expect(container.querySelectorAll("tr")).toHaveLength(2);
    expect(entering(container)).toHaveLength(1);
  });

  it("shows text that mounts settled whole, with no entrance", () => {
    const { container } = render(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming={false} />);
    expect(shown(container)).toBe("One. Two. Three.");
    expect(entering(container)).toEqual([]);
  });

  it("shows blocks with no entrance under reduced motion", () => {
    vi.useFakeTimers();
    vi.stubGlobal("matchMedia", (query: string): MediaQueryList => ({
      matches: true, media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
    }));
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={THREE_PARAGRAPHS} isStreaming />);
    expect(shown(container)).toBe("One. Two. Three.");
    expect(entering(container)).toEqual([]);
  });

  it("keeps Markdown formatting in a block that enters", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"Use **bold** and `code. text` here.\n\nNext"} isStreaming />);
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(container.querySelector("code")?.textContent).toBe("code. text");
    expect(entering(container)).toEqual(["Use bold and code. text here."]);
  });
});
