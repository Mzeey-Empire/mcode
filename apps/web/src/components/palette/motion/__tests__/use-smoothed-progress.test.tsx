import { act, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSmoothedProgress } from "../use-smoothed-progress";
import { installFakeAnimate } from "./fake-animate";

function Progress({ percent }: { readonly percent: number }) {
  const bar = useRef<HTMLSpanElement>(null);
  const label = useRef<HTMLSpanElement>(null);
  useSmoothedProgress(percent, bar, label);
  return (
    <>
      <span data-testid="bar" ref={bar} />
      <span data-testid="label" ref={label} />
    </>
  );
}

const widthOf = (container: HTMLElement) => Number.parseFloat((container.querySelector<HTMLElement>("[data-testid=bar]")?.style.width) ?? "NaN");
const labelOf = (container: HTMLElement) => container.querySelector("[data-testid=label]")?.textContent;

describe("useSmoothedProgress", () => {
  let restore = () => {};
  beforeEach(() => vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] }));
  afterEach(() => {
    restore();
    vi.useRealTimers();
  });

  it("steps straight to each value where the document cannot animate", () => {
    const { container, rerender } = render(<Progress percent={10} />);
    rerender(<Progress percent={80} />);
    expect(widthOf(container)).toBe(80);
    expect(labelOf(container)).toBe("80%");
  });

  it("eases the bar from the shown value to a jump, and lands on it exactly", () => {
    const fake = installFakeAnimate();
    restore = fake.restore;
    const { container, rerender } = render(<Progress percent={10} />);
    expect(widthOf(container)).toBe(10);
    rerender(<Progress percent={90} />);
    act(() => { vi.advanceTimersByTime(48); });
    const midway = widthOf(container);
    expect(midway).toBeGreaterThan(10);
    expect(midway).toBeLessThan(90);
    act(() => { vi.advanceTimersByTime(3000); });
    expect(widthOf(container)).toBe(90);
    expect(labelOf(container)).toBe("90%");
  });

  it("stops its frames once the target is reached", () => {
    const fake = installFakeAnimate();
    restore = fake.restore;
    const { rerender } = render(<Progress percent={0} />);
    rerender(<Progress percent={50} />);
    act(() => { vi.advanceTimersByTime(3000); });
    expect(vi.getTimerCount()).toBe(0);
  });
});
