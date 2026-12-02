import { act, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFinishSequence } from "../use-finish-sequence";
import { installFakeAnimate } from "./fake-animate";

function Running({ active, onDone }: { readonly active: boolean; readonly onDone: () => void }) {
  const frame = useRef<HTMLDivElement>(null);
  const moved = useFinishSequence(active, frame, onDone);
  return (
    <div data-palette-panel>
      <div ref={frame}>
        <p data-palette-heading><span data-heading-word>{moved ? "Moved" : "Move"}</span><span> to docs</span></p>
        <p data-view-part="subject"><span data-subject-word>{moved ? "Moved" : "Moving"}</span><span> a thread</span></p>
      </div>
    </div>
  );
}

describe("useFinishSequence", () => {
  let restore = () => {};
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    restore();
    vi.useRealTimers();
  });

  it("is done at once where the document cannot animate", () => {
    const onDone = vi.fn();
    render(<Running active onDone={onDone} />);
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("holds the checks, changes the words, holds the result, and only then is done", async () => {
    const fake = installFakeAnimate(true);
    restore = fake.restore;
    const onDone = vi.fn();
    const { container } = render(<Running active onDone={onDone} />);
    expect(container.querySelector("[data-heading-word]")?.textContent).toBe("Move");
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(container.querySelector("[data-heading-word]")?.textContent).toBe("Move");
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(container.querySelector("[data-heading-word]")?.textContent).toBe("Moved");
    expect(container.querySelector("[data-subject-word]")?.textContent).toBe("Moved");
    expect(onDone).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("is never done when the move ends before the sequence does", async () => {
    const fake = installFakeAnimate(true);
    restore = fake.restore;
    const onDone = vi.fn();
    const { rerender } = render(<Running active onDone={onDone} />);
    rerender(<Running active={false} onDone={onDone} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(onDone).not.toHaveBeenCalled();
  });
});
