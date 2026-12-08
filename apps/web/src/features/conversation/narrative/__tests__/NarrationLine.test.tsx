import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NarrationLine, narrationLineText } from "../NarrationLine";

const NARRATION = "Reading the transcript projection to see where the live row and the settled row diverge.";

/** Stands in for layout, which jsdom does not do: the line reports the widths a test sets. */
function stubLayout(widths: { natural: number; visible: number }) {
  vi.stubGlobal("ResizeObserver", class implements ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(widths.natural);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(widths.visible);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("NarrationLine", () => {
  it("reveals completed sentences and finishes an interrupted line without a fade", () => {
    vi.useFakeTimers();
    stubLayout({ natural: 200, visible: 400 });
    const { container, rerender } = render(<NarrationLine text="First partial" isStreaming />);
    expect(container.textContent).toBe("");
    rerender(<NarrationLine text="First sentence. More partial" isStreaming />);
    expect(container.textContent).toBe("First sentence.");
    expect(screen.getByText("First sentence.")).toHaveClass("animate-sentence-fade");
    act(() => vi.advanceTimersByTime(280));
    expect(container.querySelector(".animate-sentence-fade")).toBeNull();
    rerender(<NarrationLine text="First sentence. More partial" isStreaming={false} />);
    expect(container.textContent).toBe("First sentence. More partial");
    expect(container.querySelector(".animate-sentence-fade")).toBeNull();
  });
  it("flattens markdown into one line", () => {
    expect(narrationLineText("## Plan\n- **Read** the `file`\n- Then edit")).toBe("Plan Read the file Then edit");
  });

  it("offers no control for narration that fits", () => {
    stubLayout({ natural: 200, visible: 400 });
    render(<NarrationLine text={NARRATION} isStreaming={false} />);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("wraps and unwraps settled narration that is clipped", () => {
    stubLayout({ natural: 900, visible: 400 });
    render(<NarrationLine text={NARRATION} isStreaming={false} />);
    const line = screen.getByText(NARRATION);
    expect(line).toHaveClass("whitespace-nowrap", "text-fade");

    fireEvent.click(screen.getByRole("button", { name: "Show full narration" }));
    expect(line).toHaveClass("break-words");
    expect(line).not.toHaveClass("text-fade");

    fireEvent.click(screen.getByRole("button", { name: "Show one line of narration" }));
    expect(line).toHaveClass("text-fade");
  });

  it("wraps when the text itself is clicked", () => {
    stubLayout({ natural: 900, visible: 400 });
    render(<NarrationLine text={NARRATION} isStreaming={false} />);
    fireEvent.click(screen.getByText(NARRATION));
    expect(screen.getByRole("button", { name: "Show one line of narration" })).toHaveAttribute("aria-expanded", "true");
  });

  it("is not clickable while text still arrives", () => {
    stubLayout({ natural: 900, visible: 400 });
    render(<NarrationLine text={NARRATION} isStreaming />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
