// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { useCallback, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PARALLEL_FOLD_DELAY_MS } from "../../narrative/useParallelFold";
import type { ToolCall } from "@/transport/types";
import { parallelGroupEntries, type TranscriptNarrativeItem } from "../transcript-narrative-items";
import { useTranscriptParallelFold } from "../useTranscriptParallelFold";

const GROUP_KEY = "narrative:turn:tool:a:0";

function call(id: string, over: Partial<ToolCall> = {}): ToolCall {
  return { id, toolName: "Read", toolInput: { file_path: `src/${id}.ts` }, output: "ok", isError: false, isComplete: true, startedAt: 1_000, ...over };
}

function stepRow(calls: ToolCall[]): TranscriptNarrativeItem {
  return {
    type: "narrative-row", key: GROUP_KEY, index: 0,
    item: { type: "tool-group", group: { calls }, hasError: false, hasCancelled: false },
  };
}

const running = () => [call("a", { isComplete: false, output: null }), call("b", { isComplete: false, output: null, startedAt: 1_100 })];
const settled = () => [call("a", { durationMs: 500 }), call("b", { durationMs: 500, startedAt: 1_100 })];

/** The transcript's expanded set, with the user's toggle going through the returned touch like MessageList does. */
function useTranscript(calls: ToolCall[], initial: string[] = []) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(initial));
  const toggle = useCallback((key: string) => setExpanded((previous) => {
    const next = new Set(previous);
    if (!next.delete(key)) next.add(key);
    return next;
  }), []);
  const touch = useTranscriptParallelFold([stepRow(calls)], expanded, toggle);
  return { expanded, userToggle: (key: string) => { touch(key); toggle(key); }, toggle };
}

describe("parallelGroupEntries", () => {
  it("lists only steps with parallel calls, with the keys of their calls", () => {
    const sequential = { ...stepRow([call("x", { durationMs: 10 }), call("y", { startedAt: 5_000, durationMs: 10 })]), key: "other" };

    const entries = parallelGroupEntries([sequential, stepRow(running())]);

    expect([...entries.keys()]).toEqual([GROUP_KEY]);
    expect(entries.get(GROUP_KEY)).toEqual({ phase: "running", callKeys: ["tool-call:a", "tool-call:b"] });
  });
});

describe("the transcript's parallel fold", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("opens a running step and folds it 1.2s after it settles", () => {
    const { result, rerender } = renderHook(({ calls }) => useTranscript(calls), { initialProps: { calls: running() } });
    expect(result.current.expanded.has(GROUP_KEY)).toBe(true);

    rerender({ calls: settled() });
    act(() => { vi.advanceTimersByTime(PARALLEL_FOLD_DELAY_MS); });
    expect(result.current.expanded.has(GROUP_KEY)).toBe(false);
  });

  it("does not fold a step the user closed and reopened", () => {
    const { result, rerender } = renderHook(({ calls }) => useTranscript(calls), { initialProps: { calls: running() } });
    act(() => result.current.userToggle(GROUP_KEY));
    act(() => result.current.userToggle(GROUP_KEY));
    rerender({ calls: settled() });
    act(() => { vi.advanceTimersByTime(PARALLEL_FOLD_DELAY_MS * 3); });

    expect(result.current.expanded.has(GROUP_KEY)).toBe(true);
  });

  it("does not hide a call output the user opened inside the step", () => {
    const { result, rerender } = renderHook(({ calls }) => useTranscript(calls), { initialProps: { calls: running() } });
    act(() => result.current.toggle("tool-call:a"));
    rerender({ calls: settled() });
    act(() => { vi.advanceTimersByTime(PARALLEL_FOLD_DELAY_MS * 3); });

    expect(result.current.expanded.has(GROUP_KEY)).toBe(true);
    expect(result.current.expanded.has("tool-call:a")).toBe(true);
  });

  it("leaves a reloaded, already settled step closed", () => {
    const { result } = renderHook(() => useTranscript(settled()));
    act(() => { vi.advanceTimersByTime(PARALLEL_FOLD_DELAY_MS * 3); });

    expect(result.current.expanded.size).toBe(0);
  });
});
