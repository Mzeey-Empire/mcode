import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NarrationLine, narrationLineText } from "../NarrationLine";

afterEach(() => {
  vi.useRealTimers();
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

  it("flattens markdown into plain text", () => {
    expect(narrationLineText("## Plan\n- **Read** the `file`\n- Then edit")).toBe("Plan Read the file Then edit");
  });
});
