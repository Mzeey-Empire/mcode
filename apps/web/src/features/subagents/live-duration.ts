import { useEffect, useState } from "react";
import { isLiveSubagentStatus, type SubagentRosterEntry } from "@mcode/contracts/models/subagent-roster";
import { formatLiveDuration } from "./subagent-status";
import { useDevThreadTools } from "@/stores/dev-thread-tools";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useSubagentThreadId } from "@/features/conversation/narrative/subagent-provider";

const LIVE_TICK_MS = 1_000;
/**
 * A replay's clock moves with the transport, which reads whole seconds. A label that re-reads it only once a
 * second shows a value up to a second old, so beside the transport it gains or loses a second between frames.
 */
const REPLAY_TICK_MS = 250;

const wallTime = (wallMs: number): number => wallMs;

function useThreadTools(threadId?: string) {
  const inheritedThreadId = useSubagentThreadId();
  const owner = useWorkspaceStore((state) => threadId ?? inheritedThreadId ?? state.activeThreadId);
  return useDevThreadTools((state) => owner ? state.threads.get(owner) : undefined);
}

/**
 * Re-renders once a second (four times a second in a replay) only while something is live, so an idle surface
 * costs nothing. A replayed thread reads the transport's clock, so pass every timestamp through {@link useStamp}
 * before subtracting it.
 */
export function useNow(live: boolean, threadId?: string): number {
  const tools = useThreadTools(threadId);
  const ticking = live && (tools?.playing ?? true);
  const replayed = tools !== undefined;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setNow(Date.now()), replayed ? REPLAY_TICK_MS : LIVE_TICK_MS);
    return () => window.clearInterval(timer);
  }, [ticking, replayed]);
  return tools?.now() ?? now;
}

/** Puts a timestamp the thread recorded on the clock {@link useNow} reads: a no-op outside a replay. */
export function useStamp(threadId?: string): (wallMs: number) => number {
  return useThreadTools(threadId)?.stamp ?? wallTime;
}

/**
 * A settled span's length for its label. A replay counts it between the transport positions of its two ends,
 * because the recorded length is wall time and pausing or seeking pulls that away from the transport. Without
 * bounds, or outside a replay, it is the recorded length.
 * A replay's length is unknown until the transport has reported the position of the span's end: counting from
 * the latest position instead would show a number that grows once the next position arrives. Until then
 * `pending` is true and the length is null, so a label can keep counting live instead of reading a placeholder.
 */
export function useSpanDuration(durationMs: number | null | undefined, startedAt: number | undefined, endedAt: number | undefined): { durationMs: number | null | undefined; pending: boolean } {
  const tools = useThreadTools();
  const bounded = startedAt !== undefined && endedAt !== undefined;
  const pending = bounded && tools !== undefined && !tools.reached(endedAt);
  // Ticks only while pending, to read the position the transport reports next.
  useNow(pending);
  if (!bounded) return { durationMs, pending: false };
  if (pending) return { durationMs: null, pending: true };
  const stamp = tools?.stamp ?? wallTime;
  return { durationMs: Math.max(0, stamp(endedAt) - stamp(startedAt)), pending: false };
}

/**
 * A group's clock: wall time from its first agent's start to now while any agent is live, otherwise to the
 * last end, so it can read longer than any one agent's clock when the agents did not run side by side.
 */
export function groupElapsed(entries: readonly SubagentRosterEntry[], now: number, stamp = wallTime): string | null {
  if (entries.length === 0) return null;
  const start = stamp(Math.min(...entries.map((entry) => Date.parse(entry.startedAt))));
  const ends = entries.flatMap((entry) => entry.endedAt ? [stamp(Date.parse(entry.endedAt))] : []);
  const end = entries.some((entry) => isLiveSubagentStatus(entry.status)) ? now : ends.length > 0 ? Math.max(...ends) : undefined;
  return end === undefined ? null : formatLiveDuration(end - start);
}

/** Only a running entry reads the clock; a finished entry without an end time has no honest duration. */
export function elapsed(row: SubagentRosterEntry, now: number, stamp = wallTime): string | null {
  // A replay's clock starts at 0, so a missing end is told apart from one by type, not truthiness.
  const end = isLiveSubagentStatus(row.status) ? now : row.endedAt ? stamp(Date.parse(row.endedAt)) : undefined;
  return end === undefined || Number.isNaN(end) ? null : formatLiveDuration(end - stamp(Date.parse(row.startedAt)));
}
