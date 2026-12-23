import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { preloadMarkdownContent } from "@/components/chat/LazyMarkdownContent";
import { DeltaBlock } from "../DeltaBlock";
import { ENTRANCE_MS, REVEAL_STEP_MS } from "../paragraph-reveal";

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

  it("shows a skeleton for a code block still open, then enters the block whole when it is due", () => {
    vi.useFakeTimers();
    const code = "```ts\nconst answer = 42;\n```\n";
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"Intro.\n\n```ts\nconst answ"} isStreaming />);
    expect(screen.getByLabelText("ts assembling")).toBeInTheDocument();
    // The fence stays open well past the step, so its block is due the moment it closes.
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS * 3));
    rerender(<DeltaBlock text={`Intro.\n\n${code}Outro.`} isStreaming />);
    expect(screen.queryByLabelText("ts assembling")).toBeNull();
    expect(container.querySelector("pre")?.textContent).toContain("const answer = 42;");
    expect(entering(container).some((text) => text?.includes("const answer = 42;"))).toBe(true);
  });

  it("holds the skeleton of a code block that closes right after the block above it, until its step, so the row does not collapse and grow back", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"Intro.\n\n```ts\nconst a = 1;"} isStreaming />);
    const skeletons = () => container.querySelectorAll('[data-testid="streaming-skeleton"]').length;
    const blocks = () => container.querySelectorAll("pre").length;
    expect(skeletons()).toBe(1);
    // Intro. entered a moment ago, so the code block is not due for a step yet.
    act(() => vi.advanceTimersByTime(1));
    rerender(<DeltaBlock text={"Intro.\n\n```ts\nconst a = 1;\n```\n"} isStreaming />);
    for (let elapsed = 1; elapsed < REVEAL_STEP_MS; elapsed++) {
      // At every instant the spot holds exactly one of them, and the code block is not there before its step.
      expect([skeletons(), blocks()]).toEqual([1, 0]);
      act(() => vi.advanceTimersByTime(1));
    }
    expect([skeletons(), blocks()]).toEqual([0, 1]);
    expect(entering(container).some((text) => text?.includes("const a = 1;"))).toBe(true);
  });

  it("paces a code block behind a paragraph that arrives with it, since no skeleton was standing in for it", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"Intro.\n\n```ts\nconst a = 1;\n```\n"} isStreaming />);
    expect(container.querySelectorAll("p")).toHaveLength(1);
    expect(container.querySelectorAll("pre")).toHaveLength(0);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(container.querySelectorAll("pre")).toHaveLength(1);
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

  it("drops the entrance of the last block once it has played, with no more text, using one timer", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"One.\n\nNext"} isStreaming />);
    const paragraph = container.querySelector("p");
    expect(entering(container)).toEqual(["One."]);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
    act(() => vi.advanceTimersByTime(ENTRANCE_MS - 1));
    expect(entering(container)).toEqual(["One."]);
    act(() => vi.advanceTimersByTime(1));
    expect(entering(container)).toEqual([]);
    // The block keeps its element, so dropping the class cannot play the entrance again.
    expect(container.querySelector("p")).toBe(paragraph);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("what counts as one block", () => {
  it("enters a heading and the paragraph written right under it one after the other", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"## Title\nText under it.\n\nNext"} isStreaming />);
    expect(container.querySelectorAll("h2")).toHaveLength(1);
    expect(container.querySelectorAll("p")).toHaveLength(0);
    expect(entering(container)).toEqual(["Title"]);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(entering(container)).toEqual(["Title", "Text under it."]);
  });

  it("keeps a paragraph whole while the delimiter row under its pipe row has too few cells for it to be a table", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"Intro\n| A | B |\n| - |\n"} isStreaming />);
    // One unfinished paragraph: none of it shows, and its first line does not leave ahead of the rest.
    expect(container.textContent).toBe("");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS * 3));
    expect(container.textContent).toBe("");
    rerender(<DeltaBlock text={"Intro\n| A | B |\n| - |\n\nNext"} isStreaming />);
    expect(container.querySelectorAll("p")).toHaveLength(1);
    expect(container.querySelector("table")).toBeNull();
    expect(container.querySelector("p")?.textContent).toContain("Intro");
    expect(container.querySelector("p")?.textContent).toContain("| - |");
  });

  it("enters a setext heading and the paragraph under its underline one after the other", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"Title\n---\nBody\n\n"} isStreaming />);
    expect(container.querySelectorAll("h2")).toHaveLength(1);
    expect(container.querySelectorAll("p")).toHaveLength(0);
    expect(entering(container)).toEqual(["Title"]);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(container.querySelectorAll("p")).toHaveLength(1);
    expect(entering(container)).toEqual(["Title", "Body"]);
  });

  it("enters the paragraph above a thematic break, the break and the paragraph below it one per step", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"Above\n***\nBelow\n\n"} isStreaming />);
    expect(container.querySelectorAll("p")).toHaveLength(1);
    expect(container.querySelectorAll("hr")).toHaveLength(0);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(container.querySelectorAll("hr")).toHaveLength(1);
    expect(container.querySelectorAll("p")).toHaveLength(1);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(container.querySelectorAll("p")).toHaveLength(2);
    expect(container.querySelector("hr")).toHaveClass("animate-block-reveal");
  });

  it("shows a paragraph written right above a code fence while the fence is still assembling", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"Here is the fix:\n```ts\nconst a = 1;"} isStreaming />);
    expect(container.querySelector("p")?.textContent).toBe("Here is the fix:");
    expect(screen.getByLabelText("ts assembling")).toBeInTheDocument();
    rerender(<DeltaBlock text={"Here is the fix:\n```ts\nconst a = 1;\n```\nDone."} isStreaming />);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(screen.queryByLabelText("ts assembling")).toBeNull();
    expect(container.querySelector("pre")?.textContent).toContain("const a = 1;");
  });

  it("shows a paragraph written right above a table while the table is still receiving rows", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"Results:\n| A | B |\n| - | - |\n| 1 | 2 |"} isStreaming />);
    expect(container.querySelector("p")?.textContent).toBe("Results:");
    expect(container.querySelector("table")).toBeNull();
    rerender(<DeltaBlock text={"Results:\n| A | B |\n| - | - |\n| 1 | 2 |\n\nAfter."} isStreaming />);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(container.querySelectorAll("tr")).toHaveLength(2);
    expect(entering(container)).toHaveLength(2);
  });

  it("never releases part of an indented code block, however many blank lines are inside it", () => {
    vi.useFakeTimers();
    const text = "Intro.\n\n    first line\n\n    second line\n\nAfter.";
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    const codeSeen = new Set<string>();
    for (let end = 1; end <= text.length; end++) {
      rerender(<DeltaBlock text={text.slice(0, end)} isStreaming />);
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
      codeSeen.add(container.querySelector("code")?.textContent?.trim() ?? "");
    }
    expect([...codeSeen].sort()).toEqual(["", "first line\n\nsecond line"]);
  });

  it("gives a list item nested in an entering item its own entrance", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    rerender(<DeltaBlock text={"- parent\n  - child\n  - sibling\n\nEnd"} isStreaming />);
    expect(container.querySelectorAll("li")).toHaveLength(1);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    // The parent began its entrance one step ago and is still on it when the child begins its own.
    const entered = [...container.querySelectorAll<HTMLElement>("li.animate-block-reveal")];
    expect(entered).toHaveLength(2);
    expect(entered[0]).toContainElement(entered[1]!);
  });
});

describe("text that grows after a block is on screen", () => {
  /** Streams `text` a character at a time, letting a reveal step pass after each, and returns what the document held after each one. */
  function streamByCharacter(text: string) {
    vi.useFakeTimers();
    const { container, rerender } = render(<DeltaBlock text="" isStreaming />);
    const frames: { visible: string; codes: string[]; skeletons: string[] }[] = [];
    for (let end = 1; end <= text.length; end++) {
      rerender(<DeltaBlock text={text.slice(0, end)} isStreaming />);
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
      frames.push({
        visible: shown(container) ?? "",
        codes: [...container.querySelectorAll("pre code")].map((code) => code.textContent?.trim() ?? ""),
        skeletons: [...container.querySelectorAll("[data-testid=streaming-skeleton]")].map((node) => node.getAttribute("aria-label") ?? ""),
      });
    }
    return { container, frames };
  }

  it("keeps a paragraph hidden while the marker under it could still become a heading, and never takes it back", () => {
    const { frames } = streamByCharacter("Alpha\n#tag and more\n\nOmega.");
    const visible = frames.map((frame) => frame.visible);
    // The marker "#" alone is not enough to say Alpha ended: "#tag" is the same paragraph.
    expect(visible).not.toContain("Alpha");
    expect(new Set(visible)).toEqual(new Set(["", "Alpha #tag and more"]));
    // Once shown, a block stays shown.
    expect(visible.lastIndexOf("")).toBeLessThan(visible.indexOf("Alpha #tag and more"));
  });

  it("still releases the paragraph once the marker is a heading", () => {
    const { frames } = streamByCharacter("Alpha\n# Title\n\nOmega.");
    const visible = frames.map((frame) => frame.visible);
    expect(visible).toContain("Alpha");
    expect(visible.at(-1)).toBe("Alpha Title");
  });

  it("shows a paragraph and the numbered lines under it as one paragraph when the numbering does not start at 1", () => {
    const { frames } = streamByCharacter("Intro:\n2. foo\n3. bar\n\nOmega.");
    expect(new Set(frames.map((frame) => frame.visible))).toEqual(new Set(["", "Intro: 2. foo 3. bar"]));
  });

  it("never shows half of an indented code block inside a list item, however many blank lines are in it", () => {
    const { frames, container } = streamByCharacter("- item\n\n      first\n\n      second\n\n- next\n\nEnd.");
    // Nothing of the code, or all of it: the blank line after "first" must not release it.
    expect(new Set(frames.flatMap((frame) => frame.codes))).toEqual(new Set(["first\n\nsecond"]));
    expect(container.querySelectorAll("pre")).toHaveLength(1);
  });

  it("keeps a code block indented under a list item hidden, with a skeleton, until it closes whole", () => {
    const { frames, container } = streamByCharacter("Steps:\n\n1. Run it:\n\n    ```sh\n    a\n\n    b\n    ```\n\n2. Next.\n\nEnd.");
    // Never part of the code: nothing, or all of it.
    expect(new Set(frames.flatMap((frame) => frame.codes))).toEqual(new Set(["a\n\nb"]));
    expect(frames.filter((frame) => frame.codes.length > 0 && frame.codes[0] !== "a\n\nb")).toEqual([]);
    // While it assembles, a skeleton stands in for it, and the item above it is already shown.
    const assembling = frames.filter((frame) => frame.skeletons.includes("sh assembling"));
    expect(assembling.length).toBeGreaterThan(0);
    expect(assembling.every((frame) => frame.visible.includes("Run it:") && frame.codes.length === 0)).toBe(true);
    expect(container.querySelectorAll("pre")).toHaveLength(1);
  });
});
