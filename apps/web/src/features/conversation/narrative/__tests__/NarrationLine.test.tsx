import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NarrationLine, narrationLineText } from "../NarrationLine";

afterEach(() => {
  vi.useRealTimers();
});

describe("NarrationLine", () => {
  it("reveals completed sentences and finishes an interrupted line without a fade", () => {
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
    expect(container.querySelector(".animate-sentence-fade")).toBeNull();
  });

  it("flattens markdown into plain text", () => {
    expect(narrationLineText("## Plan\n- **Read** the `file`\n- Then edit")).toBe("Plan Read the file Then edit");
  });
});
