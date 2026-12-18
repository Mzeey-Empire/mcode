import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MarkdownContent } from "@/components/chat/MarkdownContent";
import { committedStreamingText } from "../streaming-blocks";
import { useSentenceFades } from "../useSentenceFades";
import { DeltaBlock } from "../DeltaBlock";
import { preloadMarkdownContent } from "@/components/chat/LazyMarkdownContent";

function StreamingMarkdown({ text, streaming = true }: { text: string; streaming?: boolean }) {
  const content = streaming ? committedStreamingText(text).committed : text;
  const { text: shown, fades } = useSentenceFades(content, streaming);
  return <MarkdownContent content={shown} sentenceFades={fades} />;
}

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

describe("sentence reveal", () => {
  it("renders a completed list item and keeps a half list and open fence out of Markdown", async () => {
    const { container, rerender } = render(<DeltaBlock text={"- **First item**\n- **Partial"} isStreaming />);
    expect(await screen.findByText("First item")).toHaveProperty("tagName", "STRONG");
    expect(container.textContent?.trim()).toBe("First item");
    expect(container.querySelectorAll("li")).toHaveLength(1);
    rerender(<DeltaBlock text={"- **First item**\n\n```ts\nconst partial"} isStreaming />);
    expect(await screen.findByLabelText("ts assembling")).toBeInTheDocument();
    expect(container.querySelector("code")).toBeNull();
    expect(container.textContent?.replace(/\s+/g, " ").trim()).toBe("First item ts assembling");
  });
  it("continues a sentence fade on rerender, settles it, and only fades the next sentence", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<StreamingMarkdown text="First sentence. Next" />);
    const first = screen.getByText("First sentence.");
    expect(first).toHaveClass("animate-sentence-fade");
    act(() => vi.advanceTimersByTime(140));
    rerender(<StreamingMarkdown text="First sentence. Next sent" />);
    expect(screen.getByText("First sentence.")).toBe(first);
    act(() => vi.advanceTimersByTime(140));
    expect(container.querySelector(".animate-sentence-fade")).toBeNull();
    rerender(<StreamingMarkdown text="First sentence. Next sentence! More" />);
    expect(container.textContent).toBe("First sentence. Next sentence!");
    expect(container.querySelectorAll(".animate-sentence-fade")).toHaveLength(1);
    expect(container.querySelector(".animate-sentence-fade")?.textContent).toBe("Next sentence!");
  });

  it("fades only the newest fragment of a long sentence, so arrived lines stay readable", () => {
    vi.useFakeTimers();
    const sentence = "Replay fidelity refers to how accurately a recording captures and reproduces the exact conditions of the original execution, including timing and network state.";
    const { container } = render(<StreamingMarkdown text={`${sentence} Next`} />);

    const fading = [...container.querySelectorAll(".animate-sentence-fade")].map((node) => node.textContent ?? "");
    expect(container.textContent).toBe(sentence);
    expect(fading).toHaveLength(1);
    expect(fading[0]!.length).toBeLessThanOrEqual(64);
    // The fragment is the sentence's end, cut at a word.
    expect(sentence.endsWith(fading[0]!)).toBe(true);
    expect(sentence[sentence.length - fading[0]!.length - 1]).toBe(" ");
  });

  it("fades only the end of a batch of sentences that arrive together", () => {
    vi.useFakeTimers();
    const { container } = render(<StreamingMarkdown text="One short sentence here. Another short sentence follows it. A third one closes the batch. Next" />);

    const fading = [...container.querySelectorAll(".animate-sentence-fade")].map((node) => node.textContent ?? "");
    expect(container.textContent).toBe("One short sentence here. Another short sentence follows it. A third one closes the batch.");
    expect(fading.join("").length).toBeLessThanOrEqual(64);
    expect(fading.at(-1)).toBe("A third one closes the batch.");
    expect(fading).not.toContain("One short sentence here.");
  });

  it("completes closed text immediately and fades in what it released", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<StreamingMarkdown text="First sentence. Partial **bold" />);
    expect(container.querySelectorAll(".animate-sentence-fade")).toHaveLength(1);
    rerender(<StreamingMarkdown text="First sentence. Partial **bold" streaming={false} />);
    expect(container.textContent).toBe("First sentence. Partial **bold");
    const fading = [...container.querySelectorAll(".animate-sentence-fade")].map((node) => node.textContent).join("|");
    expect(fading).toContain("First sentence.");
    expect(fading).toContain("Partial");
    act(() => vi.advanceTimersByTime(280));
    expect(container.querySelector(".animate-sentence-fade")).toBeNull();
  });

  it("preserves inline Markdown while holding an unfinished construct", () => {
    const { container, rerender } = render(<StreamingMarkdown text="Use **bold** and `code. text` safely. Then **part" />);
    expect(container.textContent).toBe("Use bold and code. text safely.");
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(container.querySelector("code")?.textContent).toBe("code. text");
    rerender(<StreamingMarkdown text="Use **bold** and `code. text` safely. Then **partial** text. More" />);
    expect(container.querySelectorAll("strong")).toHaveLength(2);
    expect(container.textContent).toBe("Use bold and code. text safely. Then partial text.");
  });

  it("keeps sentence pacing with reduced motion and adds no fade", () => {
    vi.stubGlobal("matchMedia", (query: string): MediaQueryList => ({
      matches: true, media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
    }));
    const { container, rerender } = render(<StreamingMarkdown text="First sentence. Partial" />);
    expect(container.textContent).toBe("First sentence.");
    expect(container.querySelector(".animate-sentence-fade")).toBeNull();
    rerender(<StreamingMarkdown text="First sentence. Partial" streaming={false} />);
    expect(container.textContent).toBe("First sentence. Partial");
  });

  it("fades each paragraph in as its reveal step arrives", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<StreamingMarkdown text="" />);
    rerender(<StreamingMarkdown text={"One.\n\nTwo.\n\nThree.\n\n"} />);
    const fading = () => [...container.querySelectorAll(".animate-sentence-fade")].map((node) => node.textContent);
    const shown = () => container.textContent?.replace(/\s+/g, " ").trim();
    expect(shown()).toBe("One.");
    expect(fading()).toEqual(["One."]);
    act(() => vi.advanceTimersByTime(120));
    expect(shown()).toBe("One. Two.");
    expect(fading()).toEqual(["One.", "Two."]);
    act(() => vi.advanceTimersByTime(120));
    expect(shown()).toBe("One. Two. Three.");
    expect(fading()).toEqual(["One.", "Two.", "Three."]);
    act(() => vi.advanceTimersByTime(40));
    expect(fading()).toEqual(["Two.", "Three."]);
    act(() => vi.advanceTimersByTime(240));
    expect(container.querySelector(".animate-sentence-fade")).toBeNull();
  });

  describe("lag behind delivered text", () => {
    const paragraphs = (count: number) => Array.from({ length: count }, (_, index) => `Paragraph ${index + 1}.\n\n`).join("");
    const shownCount = (container: HTMLElement) => container.textContent?.match(/Paragraph \d+\./g)?.length ?? 0;
    // A reader sees the answer as still arriving when it trails by more than this; the reveal's own cap is half of it.
    const BOUND_MS = 600;
    // One act per tick, so each step's timer is armed before the next is due, as it is in the app.
    const run = (ms: number) => { for (let elapsed = 0; elapsed < ms; elapsed += 5) act(() => vi.advanceTimersByTime(5)); };

    it("shows a burst of paragraphs within the bound, however long it is", () => {
      vi.useFakeTimers();
      const { container, rerender } = render(<StreamingMarkdown text="" />);
      for (const count of [3, 12, 30]) {
        rerender(<StreamingMarkdown text={paragraphs(count)} />);
        run(BOUND_MS);
        expect(shownCount(container)).toBe(count);
      }
    });

    it("does not let chunks that arrive faster than the reveal pile up a backlog", () => {
      vi.useFakeTimers();
      const { container, rerender } = render(<StreamingMarkdown text="" />);
      for (let chunk = 1; chunk <= 10; chunk += 1) {
        rerender(<StreamingMarkdown text={paragraphs(chunk * 6)} />);
        run(100);
      }
      run(BOUND_MS);
      expect(shownCount(container)).toBe(60);
    });

    it("finishes within the bound after the stream ends, in the element already on screen", () => {
      vi.useFakeTimers();
      const { container, rerender } = render(<StreamingMarkdown text="" />);
      rerender(<StreamingMarkdown text={paragraphs(6)} />);
      expect(shownCount(container)).toBe(1);
      const first = container.querySelector("p");
      expect(first).not.toBeNull();
      // The settled text also carries a final paragraph that was still being written when streaming stopped.
      rerender(<StreamingMarkdown text={paragraphs(6) + "Paragraph 7."} streaming={false} />);
      run(BOUND_MS);
      expect(shownCount(container)).toBe(7);
      expect(container.querySelector("p")).toBe(first);
    });
  });

  it("maps entity and escape offsets to the new sentence without replaying earlier text", () => {
    vi.useFakeTimers();
    const { container, rerender } = render(<StreamingMarkdown text={"One &amp; two\\*. More"} />);
    act(() => vi.advanceTimersByTime(280));
    rerender(<StreamingMarkdown text={"One &amp; two\\*. More &lt; three. Tail"} />);
    expect(container.textContent).toBe("One & two*. More < three.");
    expect(container.querySelectorAll(".animate-sentence-fade")).toHaveLength(1);
    expect(container.querySelector(".animate-sentence-fade")?.textContent).toBe("More < three.");
  });
});
