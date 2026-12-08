// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { useMemo, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ParallelPhase } from "../parallel-calls";
import { PARALLEL_FOLD_DELAY_MS, useParallelFold } from "../useParallelFold";

const KEY = "group";

/** The owner of one group's open state, as a row or the transcript would be. */
function useOwner(phase: ParallelPhase | undefined, initiallyOpen = false) {
  const [open, setOpen] = useState(initiallyOpen);
  const phases = useMemo(() => new Map<string, ParallelPhase>(phase ? [[KEY, phase]] : []), [phase]);
  const touch = useParallelFold(phases, { isOpen: () => open, setOpen: (_key, next) => setOpen(next) });
  return { open, userToggle: () => { touch(KEY); setOpen((previous) => !previous); } };
}

describe("useParallelFold", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("opens a running group and folds it one beat after it settles", () => {
    const { result, rerender } = renderHook(({ phase }) => useOwner(phase), { initialProps: { phase: "running" as ParallelPhase } });
    expect(result.current.open).toBe(true);

    rerender({ phase: "settled" });
    act(() => { vi.advanceTimersByTime(PARALLEL_FOLD_DELAY_MS - 1); });
    expect(result.current.open).toBe(true);
    act(() => { vi.advanceTimersByTime(1); });
    expect(result.current.open).toBe(false);
  });

  it("waits out a late call: a group that runs again restarts its beat", () => {
    const { result, rerender } = renderHook(({ phase }) => useOwner(phase), { initialProps: { phase: "running" as ParallelPhase } });
    rerender({ phase: "settled" });
    act(() => { vi.advanceTimersByTime(800); });
    rerender({ phase: "running" });
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(result.current.open).toBe(true);

    rerender({ phase: "settled" });
    act(() => { vi.advanceTimersByTime(PARALLEL_FOLD_DELAY_MS); });
    expect(result.current.open).toBe(false);
  });

  it("leaves a group the user closed while it ran closed, and never reopens it", () => {
    const { result, rerender } = renderHook(({ phase }) => useOwner(phase), { initialProps: { phase: "running" as ParallelPhase } });
    act(() => result.current.userToggle());
    expect(result.current.open).toBe(false);

    rerender({ phase: "running" });
    rerender({ phase: "settled" });
    act(() => { vi.advanceTimersByTime(PARALLEL_FOLD_DELAY_MS * 3); });
    expect(result.current.open).toBe(false);
  });

  it("cancels the fold when the user toggles during the beat", () => {
    const { result, rerender } = renderHook(({ phase }) => useOwner(phase), { initialProps: { phase: "running" as ParallelPhase } });
    rerender({ phase: "settled" });
    act(() => { vi.advanceTimersByTime(PARALLEL_FOLD_DELAY_MS - 100); });
    act(() => result.current.userToggle());
    act(() => result.current.userToggle());
    expect(result.current.open).toBe(true);

    act(() => { vi.advanceTimersByTime(PARALLEL_FOLD_DELAY_MS * 3); });
    expect(result.current.open).toBe(true);
  });

  it("neither opens nor folds a group that was settled before it was ever seen running", () => {
    const closed = renderHook(() => useOwner("settled"));
    const opened = renderHook(() => useOwner("settled", true));
    act(() => { vi.advanceTimersByTime(PARALLEL_FOLD_DELAY_MS * 3); });

    expect(closed.result.current.open).toBe(false);
    expect(opened.result.current.open).toBe(true);
  });

  it("drops its timer on unmount", () => {
    const setOpen = vi.fn();
    const phases = new Map<string, ParallelPhase>([[KEY, "running"]]);
    const owner = { isOpen: () => true, setOpen };
    const { rerender, unmount } = renderHook(({ map }) => useParallelFold(map, owner), { initialProps: { map: phases } });
    rerender({ map: new Map<string, ParallelPhase>([[KEY, "settled"]]) });
    unmount();
    act(() => { vi.advanceTimersByTime(PARALLEL_FOLD_DELAY_MS * 3); });

    expect(setOpen).not.toHaveBeenCalled();
  });
});
