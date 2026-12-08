import { ChevronRight } from "lucide-react";
import type { TurnOutcome } from "@mcode/contracts/models/turn-outcome";
import { useNow } from "@/features/subagents/live-duration";
import { formatDuration } from "@/lib/time";
import { cn } from "@/lib/utils";
import type { TurnAttention } from "./turn-attention";

const ENDED_LABELS: Record<Exclude<TurnOutcome, "completed">, string> = {
  cancelled: "Stopped",
  interrupted: "Interrupted",
  errored: "Failed",
};

/** Names how a settled turn ended and how long it ran, for example "Worked for 1m 42s". */
export function workFoldLabel(outcome: TurnOutcome | null | undefined, durationMs: number | null): string {
  if (durationMs == null || durationMs < 0) {
    return outcome == null || outcome === "completed" ? "Worked" : ENDED_LABELS[outcome];
  }
  // A sub-second turn still reads as work done, so it rounds up to one second.
  const duration = formatDuration(Math.max(1, Math.round(durationMs / 1000)));
  return outcome == null || outcome === "completed"
    ? `Worked for ${duration}`
    : `${ENDED_LABELS[outcome]} after ${duration}`;
}

/** Names a running turn and its elapsed time, for example "Working for 1m 42s". */
export function liveWorkFoldLabel(startTime: number | undefined, now: number): string {
  return startTime === undefined ? "Working" : `Working for ${formatDuration(Math.max(0, Math.floor((now - startTime) / 1000)))}`;
}

/** Props for {@link WorkFold}. */
export interface WorkFoldProps {
  /** Text from {@link workFoldLabel} or {@link liveWorkFoldLabel}. */
  label: string;
  /** Whether the turn's narrative rows are showing below the fold. */
  expanded: boolean;
  /** Opens or closes the turn's narrative rows. */
  onToggle: () => void;
  /** What the hidden work holds for the user. Shown only while the fold is closed, because open rows say it themselves. */
  attention?: TurnAttention;
  /** The assistant message the fold belongs to, so a tile leaving Still running can hand focus back to its header. */
  turnId?: string;
}

function AttentionWords({ attention }: { attention: TurnAttention }) {
  return (
    <span className="ml-1 flex shrink-0 items-center gap-2.5 whitespace-nowrap font-medium">
      {attention.failed > 0 && <span className="text-error">{attention.failed} failed</span>}
      {attention.failed > 0 && attention.needsYou > 0 && " "}
      {attention.needsYou > 0 && <span className="text-status-label-attention">{attention.needsYou} needs you</span>}
    </span>
  );
}

/** Collapsed summary of a turn's work. Its narrative rows are separate virtual rows. */
export function WorkFold({ label, expanded, onToggle, attention, turnId }: WorkFoldProps) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      className="flex h-8 w-full items-center gap-1.5 border-b border-border text-left text-body-small text-muted outline-none transition-colors hover:text-ink focus-visible:text-ink"
      data-testid="work-fold"
      data-turn-id={turnId}
    >
      <span className="shrink-0">{label}</span>
      {!expanded && attention && (attention.failed > 0 || attention.needsYou > 0) && (
        // The space is a text node so the accessible name reads as the visible words; flex layout ignores it.
        <>{" "}<AttentionWords attention={attention} /></>
      )}
      <ChevronRight
        size={14}
        aria-hidden="true"
        className={cn("shrink-0 motion-safe:transition-transform motion-safe:duration-150", expanded && "rotate-90")}
      />
    </button>
  );
}

/** Props for {@link LiveWorkFold}. */
export interface LiveWorkFoldProps extends Omit<WorkFoldProps, "label"> {
  /** Epoch ms when the turn started. */
  startTime: number | undefined;
}

/** The fold of a running turn. It owns the turn's one clock and ticks once a second. */
export function LiveWorkFold({ startTime, ...fold }: LiveWorkFoldProps) {
  const now = useNow(true);
  return <WorkFold label={liveWorkFoldLabel(startTime, now)} {...fold} />;
}

/** The approval-review sentence shown as the first row inside an open work fold. */
export function WorkFoldNote({ text }: { text: string }) {
  return <p className="text-body-small text-muted" data-testid="approval-review">{text}</p>;
}
