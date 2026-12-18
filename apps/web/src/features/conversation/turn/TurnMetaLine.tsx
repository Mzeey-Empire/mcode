import type { TurnOutcome } from "@mcode/contracts/models/turn-outcome";
import { WORK_HEADER_ROW_CLASS, WorkClock, workFoldLabel } from "./WorkFold";

/** The step and sub-agent counts a settled turn reports, as one count rule for the live and the settled turn. */
export interface TurnCounts {
  /** Top-level tool calls in the turn. Sub-agents count as steps too. */
  steps: number;
  /** Top-level Agent tool calls in the turn. */
  subagents: number;
}

/** Formats "7 steps · 1 sub-agent", omitting zero counts. Empty when the turn made no calls. */
export function turnCountsLabel({ steps, subagents }: TurnCounts): string {
  const labels: string[] = [];
  if (steps > 0) labels.push(`${steps} ${steps === 1 ? "step" : "steps"}`);
  if (subagents > 0) labels.push(`${subagents} ${subagents === 1 ? "sub-agent" : "sub-agents"}`);
  return labels.join(" · ");
}

/** Props for {@link TurnMetaLine}. */
export interface TurnMetaLineProps {
  /** Elapsed work for a turn with no tool steps; absent while the current turn's time is unknown. */
  durationMs?: number;
  /** How the turn ended, for the label: a stopped answer reads "Stopped after 4s", not "Worked". */
  outcome?: TurnOutcome;
  /** A replay has not yet reported where the turn ended: the start to keep the live "Working for" clock counting from. */
  countingFrom?: number;
}

/**
 * Opens a turn with nothing to fold with its time in the work header's style. A header without a time yet
 * reads "Worked", as a fold does until its time arrives. The turn's counts live in the answer's action row.
 */
export function TurnMetaLine({ durationMs, outcome, countingFrom }: TurnMetaLineProps) {
  // The header stands where a running turn's "Working for" row stood, so it shares that row's markup.
  return (
    <div className={WORK_HEADER_ROW_CLASS} data-testid="turn-meta-line">
      <span>{countingFrom !== undefined ? <WorkClock startTime={countingFrom} /> : workFoldLabel(outcome ?? "completed", durationMs ?? null)}</span>
    </div>
  );
}
