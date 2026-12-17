import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StickyUserMessage, isShortTranscript, promptOverflows, stickyUserMessageHeight } from "../StickyUserMessage";
import type { UserMessagePreview } from "../user-message-preview";

const plain = (text: string): UserMessagePreview => ({ kind: "plain", text });

describe("StickyUserMessage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders the preview and jumps when the jump control is clicked", () => {
    const onJumpToMessage = vi.fn();
    render(
      <StickyUserMessage
        preview={plain("Refactor the scroll container")}
        visible
        onJumpToMessage={onJumpToMessage}
      />,
    );

    expect(screen.getByTestId("sticky-user-message")).toBeInTheDocument();
    expect(screen.getByText("Refactor the scroll container")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Jump to your message" }));
    expect(onJumpToMessage).toHaveBeenCalledTimes(1);
  });

  function overflowWhenTaller(heights: { scroll: number; client?: number }) {
    class ManualResizeObserver implements ResizeObserver {
      static readonly all: ManualResizeObserver[] = [];
      constructor(readonly callback: ResizeObserverCallback) { ManualResizeObserver.all.push(this); }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", ManualResizeObserver);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => heights.scroll);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => heights.client ?? 52);
    return (width?: number) => act(() => ManualResizeObserver.all.forEach((observer) =>
      observer.callback(width === undefined ? [] : [{ contentRect: { width } } as ResizeObserverEntry], observer)));
  }

  it("offers no Show all when the prompt fits", () => {
    overflowWhenTaller({ scroll: 40 });
    render(<StickyUserMessage preview={plain("Short prompt")} visible onJumpToMessage={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Show full message" })).toBeNull();
  });

  it("offers Show all once a narrower transcript makes the prompt overflow", () => {
    const heights = { scroll: 40 };
    const resize = overflowWhenTaller(heights);
    render(<StickyUserMessage preview={plain("word ".repeat(60))} visible onJumpToMessage={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Show full message" })).toBeNull();
    heights.scroll = 120;
    resize();
    expect(screen.getByRole("button", { name: "Show full message" })).toBeInTheDocument();
  });

  it("offers no Show full message for a prompt that fits but reads a pixel over from rounding", () => {
    expect(promptOverflows(53, 52)).toBe(false);
    expect(promptOverflows(72, 52)).toBe(true);
    overflowWhenTaller({ scroll: 53 });
    render(<StickyUserMessage preview={plain("Two lines that fit")} visible onJumpToMessage={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Show full message" })).toBeNull();
  });

  it("keeps the bar's height when Show full message itself changes the text's height", () => {
    const heights = { scroll: 120, client: 74 };
    const resize = overflowWhenTaller(heights);
    render(<StickyUserMessage preview={plain("word ".repeat(60))} visible onJumpToMessage={vi.fn()} />);
    resize(280);
    expect(screen.getByRole("button", { name: "Show full message" })).toBeInTheDocument();

    // The controls move under the text, which now reads as fitting its own box. The width it wraps at has not moved.
    heights.scroll = 46;
    heights.client = 46;
    resize(280);
    expect(screen.getByRole("button", { name: "Show full message" })).toBeInTheDocument();

    // A wider transcript lets it fit for real.
    resize(420);
    expect(screen.queryByRole("button", { name: "Show full message" })).toBeNull();
  });

  it("toggles an overflowing prompt between Show all and Show less without jumping", () => {
    overflowWhenTaller({ scroll: 120 });
    const onJumpToMessage = vi.fn();
    render(<StickyUserMessage preview={plain("word ".repeat(60))} visible onJumpToMessage={onJumpToMessage} />);

    const showAll = screen.getByRole("button", { name: "Show full message" });
    expect(showAll).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(showAll);
    const showLess = screen.getByRole("button", { name: "Show less" });
    expect(showLess).toHaveAttribute("aria-expanded", "true");
    expect(onJumpToMessage).not.toHaveBeenCalled();

    fireEvent.click(showLess);
    expect(screen.getByRole("button", { name: "Show full message" })).toHaveAttribute("aria-expanded", "false");
  });

  it("holds a long prompt to the same two lines with only the jump control when compact", () => {
    overflowWhenTaller({ scroll: 120 });
    const onJumpToMessage = vi.fn();
    render(<StickyUserMessage preview={plain("word ".repeat(60))} visible compact onJumpToMessage={onJumpToMessage} />);

    // Growing the bar would take the reading space compact mode exists to protect.
    expect(screen.queryByRole("button", { name: "Show full message" })).toBeNull();
    // The text wraps and clamps as it does in the full bar, so a prompt does not change shape with the window.
    const text = screen.getByText(/^word/);
    expect(text).not.toHaveClass("text-fade");
    expect(text).toHaveClass("overflow-hidden");
    fireEvent.click(screen.getByRole("button", { name: "Jump to your message" }));
    expect(onJumpToMessage).toHaveBeenCalledTimes(1);
  });

  // The clip sits at the box's padding edge, so padding under line two shows the top of line three. Rem is 10px here
  // and leading-5 is 20px, so a clip of top padding plus two lines is exactly 4.6rem with no bottom padding.
  it.each([
    ["the full bar", false],
    ["a compact bar", true],
  ])("clips the pinned prompt to exactly two lines in %s, with no padding under line two", (_name, compact) => {
    overflowWhenTaller({ scroll: 120 });
    render(<StickyUserMessage preview={plain("word ".repeat(60))} visible compact={compact} onJumpToMessage={vi.fn()} />);
    const classes = Array.from(screen.getByText(/^word/).classList);
    const px = (token: string) => Number(/^(?:max-h-\[|p[tb]-)([\d.]+)/.exec(token)?.[1]);

    const clipRem = classes.find((c) => /^max-h-\[[\d.]+rem\]$/.test(c));
    const topPadding = classes.find((c) => /^pt-[\d.]+$/.test(c));
    expect(clipRem).toBeDefined();
    expect(topPadding).toBeDefined();
    expect(px(clipRem!) * 10).toBe(px(topPadding!) * 4 + 2 * 20);
    expect(classes.filter((c) => /^(?:py|pb)-/.test(c))).toEqual([]);
    // The fade covers line two, whose bottom is the box's bottom now that nothing pads beneath it.
    expect(classes).toContain("after:bottom-0");
  });

  it("hides an open expansion while the bar is compact", () => {
    overflowWhenTaller({ scroll: 120 });
    const props = { preview: plain("word ".repeat(60)), visible: true, onJumpToMessage: vi.fn() };
    const { rerender } = render(<StickyUserMessage {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Show full message" }));
    expect(screen.getByRole("button", { name: "Show less" })).toBeInTheDocument();

    rerender(<StickyUserMessage {...props} compact />);
    expect(screen.queryByRole("button", { name: "Show less" })).toBeNull();
    rerender(<StickyUserMessage {...props} />);
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
  });

  it("puts the jump arrow on the prompt's last line when nothing needs Show full message", () => {
    overflowWhenTaller({ scroll: 40 });
    render(<StickyUserMessage preview={plain("Short prompt")} visible onJumpToMessage={vi.fn()} />);
    const text = screen.getByText("Short prompt");
    const arrow = screen.getByRole("button", { name: "Jump to your message" });
    // One row holds both, so the arrow does not get a row of its own under the text.
    expect(arrow.closest(".flex.items-end")).toBe(text.parentElement);
  });

  it("gives the arrow a row under the text only when Show full message shares it", () => {
    overflowWhenTaller({ scroll: 120 });
    render(<StickyUserMessage preview={plain("word ".repeat(60))} visible onJumpToMessage={vi.fn()} />);
    const text = screen.getByText(/^word/);
    const toggle = screen.getByRole("button", { name: "Show full message" });
    const arrow = screen.getByRole("button", { name: "Jump to your message" });
    expect(toggle.parentElement).toBe(arrow.parentElement);
    expect(arrow.closest(".flex.items-end")).toBeNull();
    expect(arrow.parentElement).not.toBe(text.parentElement);
  });

  it("goes compact only in a transcript too short to spare the full bar", () => {
    expect(isShortTranscript(300)).toBe(true);
    expect(isShortTranscript(600)).toBe(false);
    // A transcript that is not laid out yet reports no height and must keep the full bar.
    expect(isShortTranscript(0)).toBe(false);
    expect(stickyUserMessageHeight(true)).toBeLessThan(stickyUserMessageHeight(false));
  });

  it("unmounts when hidden so focused controls are not aria-hidden", () => {
    const onJumpToMessage = vi.fn();
    const { rerender } = render(
      <StickyUserMessage
        preview={plain("Short prompt")}
        visible
        onJumpToMessage={onJumpToMessage}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Jump to your message" }));
    rerender(
      <StickyUserMessage
        preview={plain("Short prompt")}
        visible={false}
        onJumpToMessage={onJumpToMessage}
      />,
    );

    expect(screen.queryByTestId("sticky-user-message")).not.toBeInTheDocument();
  });

  it("takes no pointer events on its band, so wheel and clicks beside the card reach the transcript", () => {
    render(<StickyUserMessage preview={plain("Short prompt")} visible onJumpToMessage={vi.fn()} />);
    const band = screen.getByTestId("sticky-user-message");

    expect(band).toHaveClass("pointer-events-none");
    expect(band.closest(".pointer-events-auto")).toBeNull();
    // The card, with its text and controls, still takes input.
    expect(screen.getByText("Short prompt").closest(".pointer-events-auto")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Jump to your message" }).closest(".pointer-events-auto")).not.toBeNull();
  });

  it("renders mention previews as entity tokens instead of raw text", () => {
    render(
      <StickyUserMessage
        preview={{
          kind: "mentions",
          text: "/architect review @README.md",
          mentions: [
            { id: "command:skill:architect", kind: "command", label: "architect", namespace: "skill", range: { start: 0, end: 10 } },
            { id: "file-1", kind: "file", label: "README.md", path: "README.md", range: { start: 18, end: 28 } },
          ],
        }}
        visible
        onJumpToMessage={vi.fn()}
      />,
    );

    const bar = screen.getByTestId("sticky-user-message");
    expect(bar.querySelector('[data-entity-token="skill"]')).toHaveTextContent("architect");
    expect(bar.querySelector('[data-entity-token="file"]')).not.toBeNull();
    expect(bar).not.toHaveTextContent("/architect");
  });
});
