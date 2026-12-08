import { describe, expect, it } from "vitest";
import type { ToolCall } from "@/transport/types";
import { parallelCallIds, parallelClusters, parallelPhase, runningParallelCount } from "../parallel-calls";

function read(id: string, startedAt: number | undefined, over: Partial<ToolCall> = {}): ToolCall {
  return {
    id, toolName: "Read", toolInput: { file_path: `src/${id}.ts` }, output: "ok", isError: false, isComplete: true,
    ...(startedAt !== undefined ? { startedAt } : {}), ...over,
  };
}

const ids = (calls: ToolCall[][]) => calls.map((cluster) => cluster.map((call) => call.id));

describe("parallelClusters", () => {
  it("groups settled calls whose spans overlap", () => {
    const calls = [read("a", 1_000, { durationMs: 500 }), read("b", 1_200, { durationMs: 500 }), read("c", 1_400, { durationMs: 500 })];

    expect(ids(parallelClusters(calls))).toEqual([["a", "b", "c"]]);
  });

  it("keeps calls that ran one after another sequential, even when one starts as the other ends", () => {
    const calls = [read("a", 1_000, { durationMs: 500 }), read("b", 1_500, { durationMs: 500 }), read("c", 3_000, { durationMs: 100 })];

    expect(parallelClusters(calls)).toEqual([]);
  });

  it("joins a call that starts while an earlier call still runs", () => {
    const calls = [read("a", 1_000, { isComplete: false, output: null }), read("b", 2_000, { isComplete: false, output: null })];

    expect(ids(parallelClusters(calls))).toEqual([["a", "b"]]);
  });

  it("never groups a call with no start time", () => {
    const calls = [read("a", undefined, { durationMs: 5_000 }), read("b", 1_000, { durationMs: 5_000 }), read("c", 0, { durationMs: 5_000 })];

    expect(parallelClusters(calls)).toEqual([]);
  });

  it("does not guess an end for a settled call with no duration", () => {
    expect(parallelClusters([read("a", 1_000), read("b", 1_100)])).toEqual([]);
  });

  it("still proves a durationless call started inside another call's span", () => {
    expect(ids(parallelClusters([read("a", 1_000, { durationMs: 900 }), read("b", 1_100)]))).toEqual([["a", "b"]]);
  });

  it("leaves a background call and a call awaiting approval out of the group", () => {
    const calls = [
      read("a", 1_000, { durationMs: 5_000 }),
      read("bg", 1_100, { isComplete: false, background: true, output: null }),
      read("wait", 1_200, { isComplete: false, status: "waiting", output: null }),
    ];

    expect(parallelClusters(calls)).toEqual([]);
  });

  it("prefers the provider's event time, so a live step and its reload agree", () => {
    const calls = [
      read("a", 5_000, { eventStartedAt: 1_000, durationMs: 500 }),
      read("b", 5_100, { eventStartedAt: 1_700, durationMs: 500 }),
    ];

    expect(parallelClusters(calls)).toEqual([]);
  });

  it("splits a step into separate groups around a sequential call", () => {
    const calls = [
      read("a", 1_000, { durationMs: 300 }), read("b", 1_100, { durationMs: 300 }),
      read("c", 2_000, { durationMs: 100 }),
      read("d", 3_000, { durationMs: 300 }), read("e", 3_100, { durationMs: 300 }),
    ];

    expect(ids(parallelClusters(calls))).toEqual([["a", "b"], ["d", "e"]]);
    expect([...parallelCallIds(calls)]).toEqual(["a", "b", "d", "e"]);
  });
});

describe("parallel phase", () => {
  const running = [read("a", 1_000, { isComplete: false, output: null }), read("b", 1_100, { isComplete: false, output: null })];

  it("counts the calls of the groups that still run", () => {
    expect(runningParallelCount(running)).toBe(2);
    expect(runningParallelCount([{ ...running[0]!, isComplete: true, durationMs: 400 }, { ...running[1]!, isComplete: true, durationMs: 400 }])).toBe(0);
  });

  it("is absent for a sequential step, running until every call settles, then settled", () => {
    const settled = running.map((call) => ({ ...call, isComplete: true, durationMs: 400 }));
    const sequentialAfter = read("c", 2_000, { isComplete: false, output: null });

    expect(parallelPhase([read("a", 1_000, { durationMs: 10 })])).toBeUndefined();
    expect(parallelPhase(running)).toBe("running");
    expect(parallelPhase([...settled, sequentialAfter])).toBe("running");
    expect(parallelPhase(settled)).toBe("settled");
  });
});
