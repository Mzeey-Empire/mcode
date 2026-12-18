import { Brain, ChevronRight, PenLine } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { TurnOutcome } from "@mcode/contracts/models/turn-outcome";
import type { RunStatus } from "../narrative/run-status";
import { formatDuration } from "@/lib/time";
import { useNow, useStamp } from "@/features/subagents/live-duration";
import { cn } from "@/lib/utils";
import { RunStatusIcon } from "../narrative/NarrativeIndicator";
import { toolKindIcon, toolPresentation } from "@/components/chat/tool-renderers/constants";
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
  // Whole seconds are floored, like the live "Working for" clock and a replay's transport, so the label never reads
  // a second more than either did. A sub-second turn still reads as work done, so it shows one second.
  const duration = formatDuration(Math.max(1, Math.floor(durationMs / 1000)));
  return outcome == null || outcome === "completed"
    ? `Worked for ${duration}`
    : `${ENDED_LABELS[outcome]} after ${duration}`;
}

/**
 * Row classes of a work header. A settled turn with nothing to fold reuses them, so its
 * "Working for" line becomes "Worked for" as a text change, with nothing moving or changing type.
 */
export const WORK_HEADER_ROW_CLASS = "flex h-7 w-full items-center gap-1.5 text-left text-body-small text-muted";

/**
 * Keyboard focus ring of a fold header. It sits inside the box it outlines because the transcript clips
 * horizontal overflow, so an outset ring would lose its left edge.
 */
const FOLD_FOCUS_RING_CLASS = "rounded-sm outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-focus";

/**
 * A settled header's ring wraps its label with a little room, not the whole row, so it does not touch the first letter.
 * The button keeps the full-width hit target. The negative margin cancels the padding so the label stays on the column's
 * left edge. The transcript rail's clip begins 6px left of the column, so the ring's left side shows.
 */
const FOLD_LABEL_RING_CLASS = "-mx-1.5 inline-flex h-6 items-center gap-1.5 rounded-sm px-1.5 group-focus-visible/fold:outline-2 group-focus-visible/fold:-outline-offset-2 group-focus-visible/fold:outline-solid group-focus-visible/fold:outline-focus";

/** Props for {@link WorkFold}. */
export interface WorkFoldProps {
  /** Text from {@link workFoldLabel}, or a live step count. */
  label: string;
  /** A running turn keeps this header mounted while its clock counts up. It opens like a settled fold once work has folded under it. */
  clock?: { startTime: number | undefined; foldable?: boolean };
  /** Whether the turn's narrative rows are showing. */
  expanded: boolean;
  /** Opens or closes the turn's narrative rows. */
  onToggle: () => void;
  /** What the hidden work holds for the user. Shown only while the fold is closed, because open rows say it themselves. */
  attention?: TurnAttention;
  /** A live block keeps its failure count visible when its steps open. */
  alwaysShowAttention?: boolean;
  /** The assistant message the fold belongs to, so a tile leaving Still running can hand focus back to its header. */
  turnId?: string;
  /**
   * DOM ids of the transcript rows this fold opened, space separated. The rows are siblings of the header in the
   * virtual list, so a container the button controls owns them for assistive technology.
   */
  ownedRowIds?: string;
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

function FoldAttention({ attention, visible }: { attention: TurnAttention | undefined; visible: boolean }) {
  if (!visible || !attention || (attention.failed === 0 && attention.needsYou === 0)) return null;
  // A text-node space keeps the accessible name readable across flex children.
  return <>{" "}<AttentionWords attention={attention} /></>;
}

/**
 * The live "Working for" clock, also held by a replayed settled header until the transport reports its end.
 * It reads "Working for 0s" from the first frame, not a bare "Working" that grows to "Working for 1s" a second later:
 * the header holds one form, so its width does not flip while the reader looks at it. Without a start time there is
 * no clock to name, so it reads a bare "Working".
 */
export function WorkClock({ startTime }: { startTime: number | undefined }) {
  const now = useNow(true);
  const stamp = useStamp();
  const seconds = startTime === undefined ? 0 : Math.max(0, Math.floor((now - stamp(startTime)) / 1000));
  return startTime === undefined ? <>Working</> : <>Working for {formatDuration(seconds)}</>;
}

function openedRows(open: boolean, rowIds: string | undefined): string | undefined {
  return open ? rowIds : undefined;
}

/** Empty and zero-height: it only names the opened rows, siblings of the header, as the fold's contents. */
function FoldRows({ id, labelledBy, rowIds }: { id: string; labelledBy: string; rowIds: string }) {
  return <div id={id} role="list" aria-labelledby={labelledBy} aria-owns={rowIds} />;
}

/** Collapsed summary of a turn's work. Its narrative rows are separate virtual rows. */
export function WorkFold({ label, clock, expanded, onToggle, attention, alwaysShowAttention, turnId, ownedRowIds }: WorkFoldProps) {
  const opens = clock === undefined || clock.foldable === true;
  const buttonId = useId();
  const groupId = useId();
  const rows = openedRows(opens && expanded, ownedRowIds);
  return (
    <>
    <button
      id={buttonId}
      type="button"
      onClick={onToggle}
      disabled={!opens}
      aria-expanded={opens ? expanded : undefined}
      aria-controls={rows ? groupId : undefined}
      className={cn(WORK_HEADER_ROW_CLASS, "group/fold outline-none transition-colors hover:text-ink focus-visible:text-ink")}
      data-testid="work-fold"
      data-turn-id={turnId}
    >
      <span className={FOLD_LABEL_RING_CLASS}>
        <span className="shrink-0">{clock ? <WorkClock startTime={clock.startTime} /> : label}</span>
        <FoldAttention attention={attention} visible={!expanded || alwaysShowAttention === true} />
        {opens && <ChevronRight
          size={14}
          aria-hidden="true"
          className={cn("shrink-0 motion-safe:transition-transform motion-safe:duration-150", expanded && "rotate-90")}
        />}
      </span>
    </button>
    {rows && <FoldRows id={groupId} labelledBy={buttonId} rowIds={rows} />}
    </>
  );
}

/** Props for {@link LiveWorkFold}. */
// No failure count here: the live row says what runs now, and failures show on the chunk once it settles.
export interface LiveWorkFoldProps extends Omit<WorkFoldProps, "label" | "attention" | "alwaysShowAttention"> {
  /** One sentence describing the current work. */
  status: RunStatus;
  /** The turn's top-level steps so far, named beside the label in the footer's style. */
  stepCount: number;
  /** The latest finished step, shown after the count while the model thinks again. It is the only part of the row that gives way: the label and the count keep their width, and this takes none when there is no room. */
  lastStep?: string;
  /** Whether opening the row shows anything: the current chunk has rows of its own. Steps already folded under the header do not count. */
  canOpen: boolean;
}

function LiveActivityIcon({ status }: { status: RunStatus }) {
  if (status.icon !== "layers") return <RunStatusIcon icon={status.icon} />;
  const ActivityIcon = status.kind === "thinking" ? Brain
    // Writing the reply is not a tool call, so it must not borrow the tool wrench.
    : status.kind === "answering" ? PenLine
    : status.tool ? toolPresentation(status.tool).icon : toolKindIcon(status.kind ?? "tool");
  return <ActivityIcon className="size-3.5 shrink-0 text-muted" aria-hidden="true" />;
}

function LiveWorkContent({ status, stepCount, lastStep, canOpen, expanded }: Pick<LiveWorkFoldProps, "status" | "stepCount" | "lastStep" | "canOpen" | "expanded">) {
  return <>
    <LiveActivityIcon status={status} />
    <span className="relative shrink-0 whitespace-nowrap" data-testid="live-status-label">
      <span className="text-muted">{status.label}</span>
      {status.icon !== "dot" && <span aria-hidden="true" className="startup-activity-shimmer absolute inset-0">{status.label}</span>}
    </span>
    {/* Beside the label, with the settled footer's spacing and type, so settling changes the words and not the place. The last step's negative margin cancels the row's gap, so the spaces around the dot are the footer's own. */}
    {stepCount > 0 && <>{" "}<span className="ml-2 shrink-0 whitespace-nowrap text-body-small text-muted" data-testid="live-step-count">
      {stepCount} {stepCount === 1 ? "step" : "steps"}
    </span>{lastStep && <>{" "}<span className="-ml-1.5 min-w-0 text-fade whitespace-pre text-body-small text-muted" data-testid="live-last-step">{" · "}{lastStep}</span></>}</>}
    {/* Last, as on every other disclosure row, so it reads as the toggle for the whole row and not a divider between two labels. */}
    {canOpen && <ChevronRight
      size={14}
      aria-hidden="true"
      className={cn("shrink-0 motion-safe:transition-transform motion-safe:duration-150", expanded && "-rotate-90")}
    />}
  </>;
}

/** Current work and its chunk's disclosure share one row. */
export function LiveWorkFold({ status, stepCount, lastStep, canOpen, expanded, onToggle }: LiveWorkFoldProps) {
  const [pending, setPending] = useState<boolean>();
  const feedback = pending ?? expanded;
  const frame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  const toggle = () => {
    if (pending !== undefined) return;
    setPending(!expanded);
    cancelAnimationFrame(frame.current);
    // Paint the disclosure's feedback before mounting the work list.
    frame.current = requestAnimationFrame(() => {
      frame.current = requestAnimationFrame(() => {
        setPending(undefined);
        onToggle();
      });
    });
  };
  const content = <LiveWorkContent status={status} stepCount={stepCount} lastStep={lastStep} canOpen={canOpen} expanded={feedback} />;
  // The preceding virtual row ends above this row's 8px padding; the rail meets the icon's top edge.
  const className = cn("relative flex h-8 min-w-0 w-full items-center gap-1.5 text-left text-body-small text-ink focus-visible:text-primary", FOLD_FOCUS_RING_CLASS, expanded && canOpen && "before:pointer-events-none before:absolute before:-top-2 before:left-[7px] before:h-[17px] before:w-px before:bg-tree");
  return canOpen ? (
    <button type="button" data-testid="live-work-block" className={className} aria-expanded={feedback} onClick={toggle}>{content}</button>
  ) : (
    <div data-testid="live-work-block" className={className}>{content}</div>
  );
}

/** The approval-review sentence shown as the first row inside an open work fold. */
export function WorkFoldNote({ text }: { text: string }) {
  return <p className="text-body-small text-muted" data-testid="approval-review">{text}</p>;
}
