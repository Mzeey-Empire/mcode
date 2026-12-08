import type { SubagentRosterEntry } from "@mcode/contracts/models/subagent-roster";
import type { ToolCall, ToolCallRecord } from "@/transport/types";

/** One call's contribution to the fold header's attention words. */
export interface AttentionCall {
  readonly id: string;
  readonly failed: boolean;
  readonly needsYou: boolean;
}

/** What a closed fold header says about its hidden work. */
export interface TurnAttention {
  readonly failed: number;
  readonly needsYou: number;
}

/** A roster entry reduced to what attention counting reads. */
export type AttentionSubagent = Pick<SubagentRosterEntry, "id" | "sourceToolCallId" | "status">;

/** The counts of a turn with nothing to flag. */
export const NO_ATTENTION: TurnAttention = { failed: 0, needsYou: 0 };

/** A refused or cancelled call is not a failure; it carries its own outcome. */
export function liveCallAttention(call: ToolCall): AttentionCall {
  const ended = call.status === "denied" || call.status === "cancelled" || call.isCancelled === true;
  return {
    id: call.id,
    failed: call.status === "failed" || (call.isComplete && call.isError && !ended),
    needsYou: call.status === "waiting",
  };
}

/** Saved records use the same rules as live calls, so a reloaded turn reads as it did live. */
export function recordedCallAttention(record: ToolCallRecord): AttentionCall {
  return {
    id: record.id,
    failed: record.status === "failed",
    needsYou: record.status === "running" && record.phase === "waiting",
  };
}

/** Keeps only the calls that count, so an unremarkable turn carries nothing. */
export function attentionCallsOf<T>(calls: readonly T[], read: (call: T) => AttentionCall): AttentionCall[] {
  return calls.map(read).filter((call) => call.failed || call.needsYou);
}

/**
 * Counts what a turn needs the user to look at, once per call or subagent.
 * A call that failed and was retried still counts, because the header must not hide it.
 * A subagent whose launch call is already counted is not counted twice.
 */
export function turnAttention(calls: readonly AttentionCall[], subagents: readonly AttentionSubagent[] = []): TurnAttention {
  const all = [...calls, ...subagents.map(subagentAttention)];
  const failed = new Set(all.filter((call) => call.failed).map((call) => call.id));
  const needsYou = new Set(all.filter((call) => call.needsYou).map((call) => call.id));
  return failed.size === 0 && needsYou.size === 0 ? NO_ATTENTION : { failed: failed.size, needsYou: needsYou.size };
}

/** Keyed by the launch call when there is one, so the call and its subagent are one thing. */
function subagentAttention(subagent: AttentionSubagent): AttentionCall {
  return { id: subagent.sourceToolCallId ?? subagent.id, failed: subagent.status === "failed", needsYou: subagent.status === "needs-you" };
}
