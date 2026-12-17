import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockBackgroundCommand, createMockMessage } from "@mcode/contracts/testing";
import type { ToolCallRecord } from "@mcode/contracts/models/tool-call-record";
import { useBackgroundCommandStore } from "@/features/background-commands/backgroundCommandStore";
import { entry, seed } from "../../narrative/__tests__/subagent-fixtures";
import { CLOSE_MS, FADE_MS, FINISHED_HOLD_MS, useOutlivedWork, type OutlivedWorkInput } from "../useOutlivedWork";

const NOW = new Date("2026-10-10T10:01:00.000Z");
const finished = { status: "finished", endedAt: "2026-10-10T10:00:50.000Z" } as const;

function answer(id: string) {
  return createMockMessage({ id, role: "assistant", thread_id: "parent", content: "Done" });
}

function input(overrides: Partial<OutlivedWorkInput> = {}): OutlivedWorkInput {
  return {
    threadId: "parent", messages: [answer("message")], runningTurnMessageId: undefined,
    persistedNarrativeByMessage: {}, currentTurn: undefined, ...overrides,
  };
}

function seedCommands(commands: ReturnType<typeof createMockBackgroundCommand>[]) {
  useBackgroundCommandStore.setState({ loads: new Map([["parent", { kind: "ready", commands }]]) });
}

function recordWith(toolCallId: string): NonNullable<OutlivedWorkInput["persistedNarrativeByMessage"][string]> {
  const tool = { id: toolCallId } as ToolCallRecord;
  return { tools: [tool], thoughts: [], hooks: [], approvals: [] };
}

const ids = (work: ReturnType<typeof useOutlivedWork>, messageId = "message") => (work[messageId] ?? []).map((member) => member.id);

describe("useOutlivedWork", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    seed([]);
    seedCommands([]);
  });
  afterEach(() => { vi.useRealTimers(); });

  it("lists a subagent still running when its turn settled", () => {
    seed([entry("agent-1")]);
    const { result } = renderHook(() => useOutlivedWork(input()));
    expect(result.current["message"]).toEqual([expect.objectContaining({ kind: "agent", id: "call:agent-1" })]);
  });

  it("keeps a turn's agents in its log while the turn still runs", () => {
    seed([entry("agent-1")]);
    const { result } = renderHook(() => useOutlivedWork(input({ runningTurnMessageId: "message" })));
    expect(result.current).toEqual({});
  });

  it("keeps staged anchors in the running turn while older turns remain in Still running", () => {
    seed([entry("current"), entry("older", { sourceMessageId: "older-answer" })]);
    const messages = [answer("older-answer"), answer("message")];
    const { result, rerender } = renderHook(({ running }: { running: boolean }) => useOutlivedWork(input({
      messages, runningTurnMessageId: undefined, runningTurnMessageIds: running ? ["message"] : undefined,
    })), { initialProps: { running: true } });
    expect(ids(result.current)).toEqual([]);
    expect(ids(result.current, "older-answer")).toEqual(["call:older"]);
    rerender({ running: false });
    expect(ids(result.current)).toEqual(["call:current"]);
  });

  it("lists agents and commands in start order, and leaves out agents of another turn and nested agents", () => {
    seed([
      entry("late", { startedAt: "2026-10-10T10:00:30.000Z" }),
      entry("early", { startedAt: "2026-10-10T10:00:10.000Z" }),
      entry("other", { sourceMessageId: "elsewhere" }),
      entry("nested", { parentEntryId: "call:early" }),
    ]);
    seedCommands([createMockBackgroundCommand({ toolCallId: "build", startedAt: "2026-10-10T10:00:20.000Z" })]);
    const { result } = renderHook(() => useOutlivedWork(input({ persistedNarrativeByMessage: { message: recordWith("build") } })));
    expect(ids(result.current)).toEqual(["call:early", "build", "call:late"]);
  });

  it("appends work that arrives later below the rows already shown, even when it started earlier", () => {
    seed([entry("sleep", { startedAt: "2026-10-10T10:00:30.000Z" })]);
    const { result } = renderHook(() => useOutlivedWork(input()));
    expect(ids(result.current)).toEqual(["call:sleep"]);
    act(() => { seed([entry("sleep", { startedAt: "2026-10-10T10:00:30.000Z" }), entry("child", { startedAt: "2026-10-10T10:00:10.000Z" })]); });
    expect(ids(result.current)).toEqual(["call:sleep", "call:child"]);
  });

  it("takes a running command of the settled current turn from its live calls", () => {
    seedCommands([createMockBackgroundCommand({ toolCallId: "live-build" })]);
    const currentTurn = { messageId: "message", toolCalls: [{ id: "live-build", toolName: "Bash", toolInput: {}, output: "", isError: false, isComplete: false }] };
    const { result } = renderHook(() => useOutlivedWork(input({ currentTurn })));
    expect(ids(result.current)).toEqual(["live-build"]);
  });

  it("holds a finished agent as Finished for 1.5s, fades it for 180ms, closes its row for 200ms, then drops it", () => {
    seed([entry("agent-1")]);
    const { result } = renderHook(() => useOutlivedWork(input()));
    act(() => seed([entry("agent-1", finished)], 2));
    expect(result.current["message"]).toEqual([expect.objectContaining({ id: "call:agent-1", finishedAt: NOW.getTime() })]);
    expect(result.current["message"]?.[0]?.exit).toBeUndefined();
    act(() => { vi.advanceTimersByTime(FINISHED_HOLD_MS - 1); });
    expect(result.current["message"]?.[0]?.exit).toBeUndefined();
    act(() => { vi.advanceTimersByTime(1); });
    expect(result.current["message"]?.[0]?.exit).toBe("fade");
    act(() => { vi.advanceTimersByTime(FADE_MS); });
    expect(result.current["message"]?.[0]?.exit).toBe("close");
    act(() => { vi.advanceTimersByTime(CLOSE_MS); });
    expect(result.current).toEqual({});
  });

  // A continuation turn arriving keeps the main thread busy, so timers set up front all come due at once and the fade
  // and the close never paint: the row vanished in one frame. Each beat must wait for the one before it.
  it("spaces the fade, the close and the drop out when a stalled main thread runs every due timer at once", () => {
    seed([entry("agent-1")]);
    const { result } = renderHook(() => useOutlivedWork(input()));
    act(() => seed([entry("agent-1", finished)], 2));

    act(() => { vi.runOnlyPendingTimers(); });
    expect(result.current["message"]?.[0]?.exit).toBe("fade");
    act(() => { vi.runOnlyPendingTimers(); });
    expect(result.current["message"]?.[0]?.exit).toBe("close");
    act(() => { vi.runOnlyPendingTimers(); });
    expect(result.current).toEqual({});
  });

  // The tile closing a beat after a continuation's answer landed slid that answer up by the tile's height. A tile still
  // held when the answer settles ends in that render instead, so the answer paints where it will rest.
  describe("when a newer answer settles below a held tile", () => {
    type Props = { readonly messages: ReturnType<typeof answer>[]; readonly running?: string; readonly liveAnswer?: boolean };
    const first = answer("message");
    const next = answer("next");
    const mountHeld = () => {
      seed([entry("agent-1")]);
      const hook = renderHook(({ messages, running, liveAnswer }: Props) => useOutlivedWork(input({ messages, runningTurnMessageId: running, liveAnswer })), {
        initialProps: { messages: [first] } as Props,
      });
      act(() => seed([entry("agent-1", finished)], 2));
      return hook;
    };

    it("ends the tile in that render, with no fade or close beat, and drops it right after", () => {
      const { result, rerender } = mountHeld();
      act(() => { vi.advanceTimersByTime(FINISHED_HOLD_MS / 2); });
      rerender({ messages: [first, next], running: "next" });
      expect(result.current["message"]?.[0]?.exit).toBeUndefined();

      rerender({ messages: [first, next] });
      expect(result.current["message"]?.[0]?.exit).toBe("cut");
      act(() => { vi.advanceTimersByTime(0); });
      expect(result.current).toEqual({});
      act(() => { vi.advanceTimersByTime(FINISHED_HOLD_MS + FADE_MS + CLOSE_MS); });
      expect(result.current).toEqual({});
    });

    it("cuts a tile that is already fading, so a close cannot start under the answer", () => {
      const { result, rerender } = mountHeld();
      act(() => { vi.advanceTimersByTime(FINISHED_HOLD_MS); });
      expect(result.current["message"]?.[0]?.exit).toBe("fade");

      rerender({ messages: [first, next] });
      expect(result.current["message"]?.[0]?.exit).toBe("cut");
      act(() => { vi.advanceTimersByTime(0); });
      expect(result.current).toEqual({});
    });

    it("does not cut for an answer that arrives already settled, nor for one that has no text yet", () => {
      const { result, rerender } = mountHeld();
      rerender({ messages: [first, next], running: "next" });
      rerender({ messages: [first, next], running: "next" });
      expect(result.current["message"]?.[0]?.exit).toBeUndefined();
    });

    // The live answer row paints with its first text; settling comes later, so waiting for it moves that text.
    it("ends the tile in the render where the live answer first shows text", () => {
      const { result, rerender } = mountHeld();
      rerender({ messages: [first, next], running: "next" });
      expect(result.current["message"]?.[0]?.exit).toBeUndefined();

      rerender({ messages: [first, next], running: "next", liveAnswer: true });
      expect(result.current["message"]?.[0]?.exit).toBe("cut");
      act(() => { vi.advanceTimersByTime(0); });
      expect(result.current).toEqual({});
    });

    it("ends work that finishes while the live answer shows with no glide under it", () => {
      seed([entry("agent-1")]);
      const { result } = renderHook(() => useOutlivedWork(input({ messages: [first, next], runningTurnMessageId: "next", liveAnswer: true })));
      expect(ids(result.current)).toEqual(["call:agent-1"]);
      act(() => seed([entry("agent-1", finished)], 2));
      expect(result.current["message"]?.[0]?.exit).toBe("cut");
    });

    it("leaves a tile that finishes after the answer on the usual timeline", () => {
      seed([entry("agent-1")]);
      const { result } = renderHook(() => useOutlivedWork(input({ messages: [first, next] })));
      act(() => seed([entry("agent-1", finished)], 2));
      act(() => { vi.advanceTimersByTime(FINISHED_HOLD_MS - 1); });
      expect(result.current["message"]?.[0]?.exit).toBeUndefined();
      act(() => { vi.advanceTimersByTime(1); });
      expect(result.current["message"]?.[0]?.exit).toBe("fade");
    });
  });

  it("holds a finished agent as long as a finished command, even when the agent's result already shows as a wake-up", () => {
    seed([entry("call-1", { id: "task:t1" })]);
    seedCommands([createMockBackgroundCommand({ toolCallId: "build" })]);
    const wake = createMockMessage({
      id: "wake", role: "user", thread_id: "parent", content: "Reports from delegated agents follow.",
      systemNotice: { kind: "delegated-task", presentation: "timeline",
        delegatedTasks: [{ taskId: "t1", threadId: "child", title: "Replay child", providerId: "claude", status: "completed" }] },
    });
    const messages = [answer("message"), wake];
    const { result } = renderHook(() => useOutlivedWork(input({ messages, persistedNarrativeByMessage: { message: recordWith("build") } })));
    act(() => { seed([entry("call-1", { id: "task:t1", ...finished })], 2); seedCommands([]); });
    act(() => { vi.advanceTimersByTime(FINISHED_HOLD_MS - 1); });
    expect((result.current["message"] ?? []).map((member) => [member.id, member.finishedAt !== undefined, member.exit]))
      .toEqual(expect.arrayContaining([["task:t1", true, undefined], ["build", true, undefined]]));
    act(() => { vi.advanceTimersByTime(1); });
    expect((result.current["message"] ?? []).map((member) => member.exit)).toEqual(["fade", "fade"]);
    act(() => { vi.advanceTimersByTime(FADE_MS + CLOSE_MS); });
    expect(result.current).toEqual({});
  });

  it("neither restarts nor duplicates a held tile when a reconnect redelivers the roster", () => {
    seed([entry("agent-1")]);
    const { result } = renderHook(() => useOutlivedWork(input()));
    act(() => seed([entry("agent-1", finished)], 2));
    act(() => { vi.advanceTimersByTime(1_000); });
    act(() => seed([entry("agent-1", finished)], 3, "new-boot"));
    expect(ids(result.current)).toEqual(["call:agent-1"]);
    act(() => { vi.advanceTimersByTime(500); });
    expect(result.current["message"]?.[0]?.exit).toBe("fade");
    act(() => { vi.advanceTimersByTime(FADE_MS + CLOSE_MS); });
    expect(result.current).toEqual({});
  });

  it("shows a tile again, without exiting, when its agent needs the user after a reconnect", () => {
    seed([entry("agent-1")]);
    const { result } = renderHook(() => useOutlivedWork(input()));
    act(() => seed([entry("agent-1", finished)], 2));
    act(() => seed([entry("agent-1", { status: "needs-you" })], 3));
    act(() => { vi.advanceTimersByTime(FINISHED_HOLD_MS + FADE_MS + CLOSE_MS); });
    expect(result.current["message"]).toEqual([expect.objectContaining({ id: "call:agent-1" })]);
    expect(result.current["message"]?.[0]?.exit).toBeUndefined();
    expect(result.current["message"]?.[0]?.finishedAt).toBeUndefined();
  });

  it("keeps a group per turn, so one turn's tile leaving leaves the other turn's alone", () => {
    seed([entry("first", { sourceMessageId: "one" }), entry("second", { sourceMessageId: "two" })]);
    const messages = [answer("one"), answer("two")];
    const { result } = renderHook(() => useOutlivedWork(input({ messages })));
    expect(ids(result.current, "one")).toEqual(["call:first"]);
    expect(ids(result.current, "two")).toEqual(["call:second"]);
    act(() => seed([entry("first", { sourceMessageId: "one", ...finished }), entry("second", { sourceMessageId: "two" })], 2));
    act(() => { vi.advanceTimersByTime(FINISHED_HOLD_MS + FADE_MS + CLOSE_MS); });
    expect(result.current["one"]).toBeUndefined();
    expect(ids(result.current, "two")).toEqual(["call:second"]);
  });

  it("holds a command that left the running list, with its end time", () => {
    seedCommands([createMockBackgroundCommand({ toolCallId: "build" })]);
    const { result } = renderHook(() => useOutlivedWork(input({ persistedNarrativeByMessage: { message: recordWith("build") } })));
    act(() => seedCommands([]));
    expect(result.current["message"]).toEqual([expect.objectContaining({ kind: "command", id: "build", label: "bun run build", finishedAt: NOW.getTime() })]);
    act(() => { vi.advanceTimersByTime(FINISHED_HOLD_MS + FADE_MS + CLOSE_MS); });
    expect(result.current).toEqual({});
  });

  it("returns the same groups while only a running agent's latest step changes", () => {
    seed([entry("agent-1", { latestStep: "Reading" })]);
    const { result } = renderHook(() => useOutlivedWork(input()));
    const first = result.current;
    act(() => seed([entry("agent-1", { latestStep: "Writing" })], 2));
    expect(result.current).toBe(first);
  });
});
