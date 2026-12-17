import type { TurnOutcome } from "@mcode/contracts/models/turn-outcome";
import { WORK_HEADER_ROW_CLASS, workFoldLabel } from "./WorkFold";

/** Props for {@link TurnMetaLine}. */
export interface TurnMetaLineProps {
  /** Top-level tool calls in the turn. Sub-agents count as steps too. */
  steps: number;
  /** Top-level Agent tool calls in the turn. */
  subagents: number;
  /** Elapsed work for a turn with no tool steps. */
  durationMs?: number;
  /** The variant above the answer: it carries the time of a turn with nothing to fold, never counts. */
  header?: boolean;
  /** How the turn ended, for the header's label: a stopped answer reads "Stopped after 4s", not "Worked". */
  outcome?: TurnOutcome;
}

/** Formats "7 steps · 1 sub-agent", omitting zero counts, or "Worked for 3s" for the header variant. */
export function turnMetaLabel({ steps, subagents, durationMs, header, outcome }: TurnMetaLineProps): string {
  // A header without a time yet reads "Worked", as a fold does until its time arrives.
  if (header) return workFoldLabel(outcome ?? "completed", durationMs ?? null);
  const labels: string[] = [];
  if (durationMs !== undefined) labels.push(workFoldLabel("completed", durationMs));
  if (steps > 0) labels.push(`${steps} ${steps === 1 ? "step" : "steps"}`);
  if (subagents > 0) labels.push(`${subagents} ${subagents === 1 ? "sub-agent" : "sub-agents"}`);
  return labels.join(" · ");
}

/** Closes a worked turn with its counts, or, as the header variant, opens a turn with nothing to fold with its time in the work header's style. */
export function TurnMetaLine(props: TurnMetaLineProps) {
  const label = turnMetaLabel(props);
  if (!label) return null;
  // The header stands where a running turn's "Working for" row stood, so it shares that row's markup.
  if (props.header) {
    return (
      <div className={WORK_HEADER_ROW_CLASS} data-testid="turn-meta-line">
        <span>{label}</span>
      </div>
    );
  }
  return (
    <div className="flex h-6 items-center gap-3" data-testid="turn-meta-line">
      <span className="shrink-0 font-mono text-caption text-muted">{label}</span>
      <span className="h-px flex-1 bg-border" aria-hidden="true" />
    </div>
  );
}
