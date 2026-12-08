// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolCall } from "@/transport/types";
import { useToolCallTransitions } from "../useToolCallTransitions";
import { expandTranscriptNarrative } from "../transcript-narrative-items";

const call = (id: string, isComplete = false): ToolCall => ({
  id, toolName: "Bash", toolInput: { command: "echo fixture" }, output: null, isComplete, isError: false,
});

describe("live tool presentation transitions", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("animates a new call and keeps one step row as its calls run and settle", () => {
    const initialCalls: ToolCall[] = [];
    const { result, rerender } = renderHook(({ calls }: { calls: ToolCall[] }) => ({
      transitions: useToolCallTransitions(calls),
      calls,
    }), { initialProps: { calls: initialCalls } });
    const rows = () => expandTranscriptNarrative([{
      type: "narrative-flow", key: "live", toolCalls: result.current.calls,
      approvals: [], hooks: [], thoughtSegments: [], streamingText: "", isAgentRunning: true, startTime: 1,
    }], {}, new Set(), undefined, result.current.transitions);
    rerender({ calls: [call("one")] });
    expect(result.current.transitions.get("one")?.phase).toBe("entering");
    act(() => vi.advanceTimersByTime(250));
    expect(result.current.transitions.size).toBe(0);
    const running = rows()[0];
    rerender({ calls: [call("one", true)] });
    expect(rows()[0]).toMatchObject({ key: running.key, item: { type: "tool-group", group: { calls: [{ id: "one", isComplete: true }] } } });

    rerender({ calls: [call("one", true), call("two")] });
    act(() => vi.advanceTimersByTime(250));
    expect(rows()).toHaveLength(1);
    rerender({ calls: [call("one", true), call("two", true)] });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ key: running.key, item: { type: "tool-group", group: { calls: [{ id: "one" }, { id: "two" }] } } });
  });

  it("removes transitions when calls disappear or reduced motion is enabled", () => {
    const { result, rerender } = renderHook(({ calls }) => useToolCallTransitions(calls), {
      initialProps: { calls: [call("one")] },
    });
    rerender({ calls: [call("one", true)] });
    rerender({ calls: [] });
    expect(result.current.size).toBe(0);
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    vi.spyOn(window, "matchMedia").mockReturnValue({ ...media, matches: true });
    rerender({ calls: [call("two")] });
    act(() => vi.advanceTimersByTime(0));
    expect(result.current.size).toBe(0);
  });
});
