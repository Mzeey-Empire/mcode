import { useEffect, useState } from "react";
import { isLiveSubagentStatus, type SubagentRosterEntry } from "@mcode/contracts/models/subagent-roster";
import { formatLiveDuration } from "./subagent-status";
import { useDevThreadTools } from "@/stores/dev-thread-tools";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useSubagentThreadId } from "@/features/conversation/narrative/subagent-provider";

const LIVE_TICK_MS = 1_000;

/** Re-renders once a second only while something is live, so an idle surface costs nothing. */
export function useNow(live: boolean, threadId?: string): number {
  const inheritedThreadId = useSubagentThreadId();
  const owner = useWorkspaceStore((state) => threadId ?? inheritedThreadId ?? state.activeThreadId);
  const tools = useDevThreadTools((state) => owner ? state.threads.get(owner) : undefined);
  const ticking = live && (tools?.playing ?? true);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setNow(Date.now()), LIVE_TICK_MS);
    return () => window.clearInterval(timer);
  }, [ticking]);
  return tools?.now() ?? now;
}

/**
 * A group's clock: wall time from its first agent's start to now while any agent is live, otherwise to the
 * last end, so it can read longer than any one agent's clock when the agents did not run side by side.
 */
export function groupElapsed(entries: readonly SubagentRosterEntry[], now: number): string | null {
  if (entries.length === 0) return null;
  const start = Math.min(...entries.map((entry) => Date.parse(entry.startedAt)));
  const ends = entries.flatMap((entry) => entry.endedAt ? [Date.parse(entry.endedAt)] : []);
  const end = entries.some((entry) => isLiveSubagentStatus(entry.status)) ? now : ends.length > 0 ? Math.max(...ends) : undefined;
  return end === undefined ? null : formatLiveDuration(end - start);
}

/** Only a running entry reads the clock; a finished entry without an end time has no honest duration. */
export function elapsed(row: SubagentRosterEntry, now: number): string | null {
  const end = isLiveSubagentStatus(row.status) ? now : row.endedAt && Date.parse(row.endedAt);
  return end ? formatLiveDuration(end - Date.parse(row.startedAt)) : null;
}
