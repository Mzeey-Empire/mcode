import type { ToolCall } from "@/transport/types";

/** Where a step's overlapping calls stand: some still run, or every call of the step has settled. */
export type ParallelPhase = "running" | "settled";

interface RunInterval {
  readonly call: ToolCall;
  readonly start: number;
  readonly end: number;
}

/** A call that is executing now. A call still waiting for approval or queued has not started. */
export function isCallRunning(call: ToolCall): boolean {
  return !call.isComplete && !call.isError && call.status !== "waiting" && call.status !== "queued" && call.status !== "denied";
}

/**
 * The span a call ran, or nothing when the records cannot place it. The start is the provider's own
 * event time when the live store has one, otherwise the saved start, so a live step and its reload
 * measure on the same clock. A running call has no end yet. A settled call with no duration ran for
 * an instant: it can still be proven to have started inside another call's span.
 */
function runInterval(call: ToolCall): RunInterval | undefined {
  if (!mayRunBesideStep(call)) return undefined;
  const start = call.eventStartedAt ?? call.startedAt;
  // A saved record with no start time reads as 0, which proves nothing.
  if (start === undefined || !Number.isFinite(start) || start <= 0) return undefined;
  return { call, start, end: call.isComplete ? start + settledDurationMs(call) : Number.POSITIVE_INFINITY };
}

/** A background call outlives its step by design, and one that never ran has no span; neither can join a group. */
function mayRunBesideStep(call: ToolCall): boolean {
  return call.background !== true && call.status !== "denied" && call.status !== "waiting" && call.status !== "queued";
}

function settledDurationMs(call: ToolCall): number {
  return call.durationMs !== undefined && Number.isFinite(call.durationMs) ? Math.max(0, call.durationMs) : 0;
}

/**
 * Groups of calls that ran at the same time, each with two calls or more, in start order. A call
 * joins a group when it starts while a call of that group is still running, so touching spans are
 * sequential. Pure over the calls' own timestamps: a live step and a reloaded one agree.
 */
export function parallelClusters(calls: readonly ToolCall[]): ToolCall[][] {
  const intervals = calls.flatMap((call) => runInterval(call) ?? []).sort((left, right) => left.start - right.start);
  const clusters: RunInterval[][] = [];
  let clusterEnd = Number.NEGATIVE_INFINITY;
  for (const interval of intervals) {
    const current = clusters.at(-1);
    if (current && interval.start < clusterEnd) {
      current.push(interval);
      clusterEnd = Math.max(clusterEnd, interval.end);
    } else {
      clusters.push([interval]);
      clusterEnd = interval.end;
    }
  }
  return clusters.filter((cluster) => cluster.length > 1).map((cluster) => cluster.map((interval) => interval.call));
}

/** Ids of the calls that ran beside another call of their step. */
export function parallelCallIds(calls: readonly ToolCall[]): ReadonlySet<string> {
  return new Set(parallelClusters(calls).flat().map((call) => call.id));
}

/** How many calls ran together in the groups that still have a call running; 0 when none do. */
export function runningParallelCount(calls: readonly ToolCall[]): number {
  return parallelClusters(calls)
    .filter((cluster) => cluster.some(isCallRunning))
    .reduce((total, cluster) => total + cluster.length, 0);
}

/**
 * The phase of a step that has parallel calls, or nothing for a sequential step. It stays running
 * until every call of the step settles, so a sequential call after the batch does not fold it early.
 */
export function parallelPhase(calls: readonly ToolCall[]): ParallelPhase | undefined {
  if (parallelClusters(calls).length === 0) return undefined;
  return calls.some((call) => !call.isComplete && call.background !== true) ? "running" : "settled";
}
