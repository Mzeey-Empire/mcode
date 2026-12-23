import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NarrationLine, narrationLineText } from "../NarrationLine";
import { ENTRANCE_MS, observeParagraphThread, recordOpenParagraphResponses, REVEAL_STEP_MS } from "../paragraph-reveal";
import { SubagentProviderScope } from "../subagent-provider";
import { createEmptyThreadRecord } from "@/stores/thread-record";
import { resetThreadStoreForTests } from "@/stores/thread-store-test-utils";

const THREE_PARAGRAPHS = "One sentence.\n\nTwo sentence.\n\nThree sentence.\n\n";
// One element per paragraph shown, so a reader sees them as separate lines.
const shown = (container: HTMLElement) => [...(container.firstElementChild?.children ?? [])].map((paragraph) => paragraph.textContent).join(" ");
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
  it("holds a paragraph until it is complete, and enters it whole when the line closes", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<NarrationLine text="First partial" isStreaming />);
    expect(container.textContent).toBe("");
    rerender(<NarrationLine text="First sentence. More partial" isStreaming />);
    expect(container.textContent).toBe("");
    rerender(<NarrationLine text="First sentence. More partial" isStreaming={false} />);
    expect(container.textContent).toBe("First sentence. More partial");
    expect(screen.getByText("First sentence. More partial")).toHaveClass("animate-block-reveal");
  });

  it("takes no space while its first paragraph is still being written, and gives it back to the paragraph once it shows", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<NarrationLine text="" isStreaming />);
    const line = () => container.firstElementChild!;
    // The usual narration is one paragraph that a tool call ends, so nothing shows for the whole stream.
    rerender(<NarrationLine text="Reading the file to see how it is wired" isStreaming />);
    expect(line()).toHaveAttribute("data-reveal-empty");
    expect(line()).toHaveClass("data-[reveal-empty]:hidden");
    expect(container.textContent).toBe("");
    rerender(<NarrationLine text="Reading the file to see how it is wired" isStreaming={false} />);
    expect(line()).not.toHaveAttribute("data-reveal-empty");
    expect(container.textContent).toBe("Reading the file to see how it is wired");
  });

  it("keeps the entrance of a block that is on screen when the line closes, and enters the one it releases a step later", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<NarrationLine text="" isStreaming />);
    rerender(<NarrationLine text={"One sentence.\n\nTwo sentence. Three"} isStreaming />);
    const entering = () => [...container.querySelectorAll(".animate-block-reveal")].map((node) => node.textContent?.trim());
    expect(entering()).toEqual(["One sentence."]);
    act(() => vi.advanceTimersByTime(100));
    rerender(<NarrationLine text={"One sentence.\n\nTwo sentence. Three"} isStreaming={false} />);
    expect(container.textContent).toBe("One sentence.");
    expect(entering()).toEqual(["One sentence."]);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS - 100));
    expect(shown(container)).toBe("One sentence. Two sentence. Three");
    expect(entering()).toEqual(["One sentence.", "Two sentence. Three"]);
  });

  it("does not fade a line that mounts already settled", () => {
    const { container } = render(<NarrationLine text="Earlier sentence. Done." isStreaming={false} />);
    expect(container.textContent).toBe("Earlier sentence. Done.");
    expect(container.querySelector(".animate-block-reveal")).toBeNull();
  });

  it("shows a chunk that arrives whole one paragraph per step", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<NarrationLine text="" isStreaming />);
    rerender(<NarrationLine text={THREE_PARAGRAPHS} isStreaming />);
    expect(shown(container)).toBe("One sentence.");
    expect(screen.getByText("One sentence.")).toHaveClass("animate-block-reveal");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS - 1));
    expect(shown(container)).toBe("One sentence.");
    act(() => vi.advanceTimersByTime(1));
    expect(shown(container)).toBe("One sentence. Two sentence.");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(container)).toBe("One sentence. Two sentence. Three sentence.");
  });

  it("keeps the pace when the chunk closes mid-reveal", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<NarrationLine text="" isStreaming />);
    rerender(<NarrationLine text={THREE_PARAGRAPHS} isStreaming />);
    rerender(<NarrationLine text={THREE_PARAGRAPHS} isStreaming={false} />);
    expect(shown(container)).toBe("One sentence.");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(container)).toBe("One sentence. Two sentence. Three sentence.");
  });

  it("continues from what a row it replaces had shown", () => {
    vi.useFakeTimers();
    const first = render(inThread("narration-continues", <NarrationLine text="" isStreaming />));
    first.rerender(inThread("narration-continues", <NarrationLine text={THREE_PARAGRAPHS} isStreaming />));
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(first.container)).toBe("One sentence. Two sentence.");
    first.unmount();
    const second = render(inThread("narration-continues", <NarrationLine text={THREE_PARAGRAPHS} isStreaming />));
    expect(shown(second.container)).toBe("One sentence. Two sentence.");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(second.container)).toBe("One sentence. Two sentence. Three sentence.");
  });

  it("starts its own reveal when another narration that opens the same way is still revealing", () => {
    vi.useFakeTimers();
    const first = render(inThread("narration-segments", <NarrationLine text="" isStreaming revealKey="first" />));
    first.rerender(inThread("narration-segments", <NarrationLine text={THREE_PARAGRAPHS} isStreaming revealKey="first" />));
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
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
    // The first block entered just now, so the next two wait their steps.
    expect(shown(container)).toBe("One sentence.");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(container)).toBe("One sentence. Two sentence.");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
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

  describe("a narration that is already settled when its row first renders, as when a tool call follows it at once", () => {
    const settled = (threadId: string, revealKey: string) => inThread(threadId, <NarrationLine text={THREE_PARAGRAPHS} isStreaming={false} revealKey={revealKey} />);
    // The view that holds the thread opened it before this narration existed.
    const open = (threadId: string, keys: string[]) => {
      const leave = observeParagraphThread(threadId);
      recordOpenParagraphResponses(threadId, keys);
      return leave;
    };

    it("enters its paragraphs one per step when it began after the thread opened", () => {
      vi.useFakeTimers();
      const leave = open("narration-settled-new", []);
      const { container } = render(settled("narration-settled-new", "narration:1"));
      expect(shown(container)).toBe("One sentence.");
      expect(screen.getByText("One sentence.")).toHaveClass("animate-block-reveal");
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
      expect(shown(container)).toBe("One sentence. Two sentence.");
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
      expect(shown(container)).toBe("One sentence. Two sentence. Three sentence.");
      leave();
    });

    it("shows a narration that existed when the thread opened whole, with no entrance", () => {
      const leave = open("narration-settled-old", ["narration:1"]);
      const { container } = render(settled("narration-settled-old", "narration:1"));
      expect(shown(container)).toBe("One sentence. Two sentence. Three sentence.");
      expect(container.querySelector(".animate-block-reveal")).toBeNull();
      leave();
    });

    it("shows a saved narration whole even though its key began after the thread opened, as when its records load late", () => {
      vi.useFakeTimers();
      const leave = open("narration-saved-late", []);
      const { container } = render(inThread("narration-saved-late", <NarrationLine text={THREE_PARAGRAPHS} isStreaming={false} revealKey="narration:1" saved />));
      expect(shown(container)).toBe("One sentence. Two sentence. Three sentence.");
      expect(container.querySelector(".animate-block-reveal")).toBeNull();
      leave();
    });

    it("lets a saved narration take over from the live row that was revealing it, without showing a paragraph again", () => {
      vi.useFakeTimers();
      const leave = open("narration-saved-takeover", []);
      const live = render(inThread("narration-saved-takeover", <NarrationLine text={THREE_PARAGRAPHS} isStreaming revealKey="narration:1" />));
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
      act(() => vi.advanceTimersByTime(100));
      expect(shown(live.container)).toBe("One sentence. Two sentence.");
      live.unmount();
      const saved = render(inThread("narration-saved-takeover", <NarrationLine text={THREE_PARAGRAPHS} isStreaming={false} revealKey="narration:1" saved />));
      expect(shown(saved.container)).toBe("One sentence. Two sentence.");
      // Only the paragraph that was still entering carries on, from where it had got to; the first one is not shown again.
      expect([...saved.container.querySelectorAll(".animate-block-reveal")].map((node) => node.textContent)).toEqual(["Two sentence."]);
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS - 100));
      expect(shown(saved.container)).toBe("One sentence. Two sentence. Three sentence.");
      leave();
    });

    it("does not play its entrance again when its row remounts after the reveal ended", () => {
      vi.useFakeTimers();
      const leave = open("narration-settled-remount", []);
      const first = render(settled("narration-settled-remount", "narration:1"));
      for (const ms of [REVEAL_STEP_MS, REVEAL_STEP_MS, ENTRANCE_MS]) act(() => vi.advanceTimersByTime(ms));
      expect(shown(first.container)).toBe("One sentence. Two sentence. Three sentence.");
      first.unmount();
      const second = render(settled("narration-settled-remount", "narration:1"));
      expect(shown(second.container)).toBe("One sentence. Two sentence. Three sentence.");
      expect(second.container.querySelector(".animate-block-reveal")).toBeNull();
      leave();
    });

    it("carries on from the paragraphs shown when its row remounts mid-reveal", () => {
      vi.useFakeTimers();
      const leave = open("narration-settled-midway", []);
      const first = render(settled("narration-settled-midway", "narration:1"));
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
      expect(shown(first.container)).toBe("One sentence. Two sentence.");
      first.unmount();
      const second = render(settled("narration-settled-midway", "narration:1"));
      expect(shown(second.container)).toBe("One sentence. Two sentence.");
      act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
      expect(shown(second.container)).toBe("One sentence. Two sentence. Three sentence.");
      leave();
    });
  });

  it("shows a chunk that mounts settled at once", () => {
    vi.useFakeTimers();
    const { container } = render(<NarrationLine text={THREE_PARAGRAPHS} isStreaming={false} />);
    expect(shown(container)).toBe("One sentence. Two sentence. Three sentence.");
    expect(container.querySelector(".animate-block-reveal")).toBeNull();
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
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(container)).toBe("One sentence. Two sentence. Three sentence.");
  });

  it("reveals each item of a list as its own line, one per step", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<NarrationLine text="" isStreaming />);
    rerender(<NarrationLine text={"- first\n- second\n- third\n\n"} isStreaming />);
    expect(shown(container)).toBe("first");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    // The second item is a line of its own with its own entrance, not more words in the first.
    expect(container.firstElementChild?.children).toHaveLength(2);
    expect(shown(container)).toBe("first second");
    expect(screen.getByText("second")).toHaveClass("animate-block-reveal");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS));
    expect(shown(container)).toBe("first second third");
  });

  it("never shows part of a list item that is still being written", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<NarrationLine text="" isStreaming />);
    rerender(<NarrationLine text={"- first\n- sec"} isStreaming />);
    expect(shown(container)).toBe("first");
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS * 3));
    expect(shown(container)).toBe("first");
  });

  it("loses no paragraph when one opens with a tilde fence that never closes", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<NarrationLine text="" isStreaming />);
    rerender(<NarrationLine text={"~~~ a note\n\nTwo.\n\nThree.\n\n"} isStreaming />);
    expect(container.textContent).toBe("");
    rerender(<NarrationLine text={"~~~ a note\n\nTwo.\n\nThree.\n\n"} isStreaming={false} />);
    act(() => vi.advanceTimersByTime(REVEAL_STEP_MS * 3));
    expect(container.textContent).toContain("Two.");
    expect(container.textContent).toContain("Three.");
  });

  it("flattens markdown into plain text", () => {
    expect(narrationLineText("## Plan\n- **Read** the `file`\n- Then edit")).toBe("Plan Read the file Then edit");
  });
});
