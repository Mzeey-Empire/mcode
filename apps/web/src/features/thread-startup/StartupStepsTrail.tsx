import { useEffect, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronRight, Circle, CircleAlert, CircleX, Minus, Wrench } from "lucide-react";
import type { ThreadStartup, ThreadStartupKind } from "@mcode/contracts/thread-startup";
import type { WorkspaceEnvironmentActionRun } from "@mcode/contracts/models/workspace-environment";
import { Spinner } from "@/components/ui/spinner";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { OriginFetchActions } from "./OriginFetchActions";
import { StartupSetupOutput } from "./StartupSetupOutput";
import { useStartupCancel, useStartupFetchDecision, useStartupSetupDecision, useStartupSetupView, type SetupDecisionAction } from "./useStartupActions";
import {
  placeholderTrailRows,
  latestStartedStep,
  startupDecision,
  startupHasLiveStep,
  startupTrailRows,
  startupTrailAnnouncement,
  type StartupSetupView,
  type StartupTrailRow,
  type TrailPhase,
  type TrailRowTone,
} from "./startup-step-copy";

/** Props for the startup steps trail under the first user message. */
export interface StartupStepsTrailProps {
  /** Server-authoritative record; absent until the server creates it. */
  readonly startup?: ThreadStartup;
  /** Startup identity used for cancellation before the record arrives. */
  readonly startupId?: string;
  /** Kind used to draw pending placeholder rows before the record arrives. */
  readonly kind: ThreadStartupKind;
  /**
   * Thread-scoped recovery controls for the action row. The trail renders the setup and fetch
   * decisions itself, since they act on the startup alone.
   */
  readonly actions?: ReactNode;
  readonly onOpenTerminal?: (terminalSessionId: string) => void;
  readonly onEditScript?: () => void;
}

const LABEL_CLASS: Record<TrailRowTone, string> = {
  done: "text-muted",
  live: "font-medium text-ink",
  pending: "text-muted",
  failed: "font-medium text-error",
  approval: "font-medium text-ink",
  skipped: "text-muted",
  cancelled: "font-medium text-muted",
};

function StatusMark({ tone }: { readonly tone: TrailRowTone }) {
  switch (tone) {
    case "done":
      return <Check size={12} className="text-muted" />;
    case "live":
      return <Spinner size={16} className="text-primary" />;
    case "pending":
      // Hollow, so "not started" does not read as a bullet; the check replaces it when the step finishes.
      return <Circle size={12} className="text-muted" />;
    case "failed":
      return <CircleAlert size={14} className="text-error" />;
    case "approval":
      return <CircleAlert size={14} className="text-muted" />;
    case "skipped":
      return <Minus size={12} className="text-muted" />;
    case "cancelled":
      return <CircleX size={14} className="text-muted" />;
  }
}

function MarkSlot({ children }: { readonly children: ReactNode }) {
  return <span aria-hidden className="flex size-4 shrink-0 items-center justify-center">{children}</span>;
}

const META_CLASS = "text-fade min-w-0 font-mono text-caption text-muted";

/** A mono meta segment; a shortened argument reveals its full value, such as the worktree path, on hover. */
function MetaText({ children, fullValue }: { readonly children: ReactNode; readonly fullValue?: string }) {
  if (!fullValue) return <span className={META_CLASS}>{children}</span>;
  return (
    <Tooltip>
      <TooltipTrigger render={<span className={META_CLASS}>{children}</span>} />
      <TooltipContent side="top" className="font-mono text-caption">{fullValue}</TooltipContent>
    </Tooltip>
  );
}

function TrailRow({ row, expanded, onToggle }: {
  readonly row: StartupTrailRow;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  return (
    <div data-testid={`startup-step-${row.phase}`} data-tone={row.tone} className={cn("flex h-6 items-center gap-2 text-caption", row.tone === "pending" && "opacity-86")}>
      <MarkSlot><StatusMark tone={row.tone} /></MarkSlot>
      <span className={cn("shrink-0", LABEL_CLASS[row.tone])}>{row.label}</span>
      {row.meta.map((part, index) => <MetaText key={index} fullValue={index === 0 ? row.title : undefined}>{part}</MetaText>)}
      {row.expandable ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={expanded ? "Hide setup output" : "Show setup output"}
          onClick={onToggle}
          className="flex size-4 shrink-0 items-center justify-center rounded-sm text-muted hover:text-ink"
        >
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </button>
      ) : null}
    </div>
  );
}

/** Ticks once a second only while a step is live, so idle trails hold no timer. */
function useLiveNow(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const interval = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(interval);
  }, [live]);
  return now;
}

/** The whole script, since Run setup approves every line of it and not just the first. */
function approvalDetail(startup: ThreadStartup | undefined, pending: WorkspaceEnvironmentActionRun | undefined): string | undefined {
  const script = pending?.snapshot.script?.trim();
  return script ? `$ ${script}` : startup?.block?.message;
}

function detailText(startup: ThreadStartup | undefined, pending: WorkspaceEnvironmentActionRun | undefined): string | undefined {
  if (startupDecision(startup) === "setup-approval") return approvalDetail(startup, pending);
  const reason = startup?.block ?? startup?.error;
  return reason?.detail ?? reason?.message;
}

/** A failed setup's cause is the one line the user must read, so it steps up from the caption rows to code-small in ink. */
function StartupDetailLine({ startup, pending }: { readonly startup: ThreadStartup | undefined; readonly pending: WorkspaceEnvironmentActionRun | undefined }) {
  const detail = detailText(startup, pending);
  if (!detail) return null;
  const cause = startupDecision(startup) === "setup-failed";
  return (
    <p
      role="alert"
      data-testid="startup-detail"
      className={cn("whitespace-pre-wrap break-words pl-6 font-mono", cause ? "pb-1.5 pt-0.5 text-code-small text-ink" : "pb-2 pt-1 text-caption text-muted")}
    >
      {detail}
    </p>
  );
}

/** A quiet text action: a compact ghost button in muted caption text that turns ink on hover. */
const TEXT_ACTION_CLASS = "px-2 text-caption text-muted hover:text-ink";

/** The recovery action: error text on a faint error tint, the press shown by a 2px inset error ring. Never amber or solid red. */
const FIX_ACTION_CLASS = "px-3 text-caption text-error bg-[color-mix(in_oklch,var(--color-error)_14%,transparent)] hover:bg-[color-mix(in_oklch,var(--color-error)_22%,transparent)] active:bg-[color-mix(in_oklch,var(--color-error)_22%,transparent)] active:inset-ring-2 active:inset-ring-error";

/** While one decision is in flight its button shows loading and stays focusable; the others disable. */
function blocksOtherActions(pending: SetupDecisionAction | null): (action: SetupDecisionAction) => boolean {
  return (action) => pending !== null && pending !== action;
}

/**
 * Show output sits directly under the cause line and the box opens below it, so the toggle does not move.
 * The chevron hangs into the mark column, like the rows above it.
 */
function ShowOutputToggle({ open, onToggle }: { readonly open: boolean; readonly onToggle: () => void }) {
  return (
    <Button type="button" variant="ghost" size="compact" className="-ml-[7px] -mt-1 h-6 w-fit gap-2.5 px-2 text-caption text-muted hover:text-ink" aria-expanded={open} onClick={onToggle}>
      {open ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
      {open ? "Hide output" : "Show output"}
    </Button>
  );
}

/**
 * Fix with agent leads, then the two ways to unblock the thread. Fix with agent has no handler in this layer, so it is disabled.
 * The quiet pair hangs 9px (border plus padding) into the gutter so a wrapped line starts on the Fix edge.
 */
function SetupFailedActions({ threadId, view }: { readonly threadId: string; readonly view: StartupSetupView }) {
  const decision = useStartupSetupDecision(threadId, view.pending);
  const blocks = blocksOtherActions(decision.pending);
  return (
    <>
      <Button type="button" variant="ghost" size="compact" className={FIX_ACTION_CLASS} disabled>
        <Wrench size={14} aria-hidden />
        Fix with agent
      </Button>
      <div className="-ml-[9px] flex flex-wrap items-center gap-1">
        <Button type="button" variant="ghost" size="compact" className={TEXT_ACTION_CLASS} disabled={blocks("skip")} loading={decision.pending === "skip"} onClick={() => decision.run("skip")}>Continue without setup</Button>
        <Button type="button" variant="ghost" size="compact" className={TEXT_ACTION_CLASS} disabled={blocks("retry")} loading={decision.pending === "retry"} onClick={() => decision.run("retry")}>Retry setup</Button>
      </div>
    </>
  );
}

function SetupApprovalActions({ threadId, view }: { readonly threadId: string; readonly view: StartupSetupView }) {
  const decision = useStartupSetupDecision(threadId, view.pending);
  const blocks = blocksOtherActions(decision.pending);
  return (
    <>
      <Button type="button" variant="default" size="compact" className="px-3 text-caption" disabled={blocks("approve") || !view.pending} loading={decision.pending === "approve"} onClick={() => decision.run("approve")}>Run setup</Button>
      <Button type="button" variant="ghost" size="compact" className={TEXT_ACTION_CLASS} disabled={blocks("skip")} loading={decision.pending === "skip"} onClick={() => decision.run("skip")}>Continue without setup</Button>
    </>
  );
}

/** A startup action that never exits (a dev server, a watcher) holds the first turn until the user skips it. */
function SetupRunningActions({ threadId, view }: { readonly threadId: string; readonly view: StartupSetupView }) {
  const decision = useStartupSetupDecision(threadId, view.pending);
  return (
    <Button type="button" variant="ghost" size="compact" className={TEXT_ACTION_CLASS} loading={decision.pending === "skip"} onClick={() => decision.run("skip")}>Continue without setup</Button>
  );
}

function runsSetup(startup: ThreadStartup | undefined): startup is ThreadStartup & { readonly threadId: string } {
  return startup?.state === "running" && startup.phase === "setup" && startup.threadId !== undefined;
}

function FetchFailedActions({ startup }: { readonly startup: ThreadStartup }) {
  const decision = useStartupFetchDecision(startup);
  return decision ? <OriginFetchActions decision={decision} /> : null;
}

/** The startup-scoped decision the trail offers itself, ahead of any thread-scoped host actions. */
function StartupDecisionActions({ startup, view }: { readonly startup: ThreadStartup; readonly view: StartupSetupView }) {
  const decision = startupDecision(startup);
  if (decision === "fetch-failed") return <FetchFailedActions startup={startup} />;
  if (!startup.threadId) return null;
  if (runsSetup(startup)) return <SetupRunningActions threadId={startup.threadId} view={view} />;
  if (decision === "setup-failed") return <SetupFailedActions threadId={startup.threadId} view={view} />;
  if (decision === "setup-approval") return <SetupApprovalActions threadId={startup.threadId} view={view} />;
  return null;
}

function offersOwnDecision(startup: ThreadStartup | undefined): startup is ThreadStartup {
  const decision = startupDecision(startup);
  if (decision === "fetch-failed" || runsSetup(startup)) return true;
  return (decision === "setup-failed" || decision === "setup-approval") && startup?.threadId !== undefined;
}

/** Whether a stopped setup offers Show output under its cause line, which also carries the output box below it. */
function offersOutputToggle(startup: ThreadStartup | undefined): startup is ThreadStartup & { readonly threadId: string } {
  return startupDecision(startup) === "setup-failed" && startup?.threadId !== undefined;
}

function TrailSteps({ startup, kind, view, outputOpen, onToggleOutput, outputCard, stopPhase, decision }: Pick<StartupStepsTrailProps, "startup" | "kind"> & {
  readonly view: StartupSetupView;
  readonly outputOpen: boolean;
  readonly onToggleOutput: () => void;
  /** The output box, set under the setup row; absent when the stopped setup carries it under its toggle. */
  readonly outputCard: ReactNode;
  /** The step a stopped startup stopped at, which carries the decision under it. */
  readonly stopPhase: TrailPhase | undefined;
  readonly decision: ReactNode;
}) {
  const now = useLiveNow(startupHasLiveStep(startup));
  const rows = startup ? startupTrailRows(startup, { now, setupCommand: view.commands.at(-1), failedAction: view.failedActionName }) : placeholderTrailRows(kind);
  return rows.map((row) => (
    <div key={row.phase} className="flex flex-col gap-0.5">
      <TrailRow row={row} expanded={outputOpen} onToggle={onToggleOutput} />
      {row.phase === "setup" ? outputCard : null}
      {row.phase === stopPhase ? decision : null}
    </div>
  ));
}

function TrailActions({ startup, view, actions, onCancel }: {
  readonly startup: ThreadStartup | undefined;
  readonly view: StartupSetupView;
  readonly actions: ReactNode;
  readonly onCancel: (() => void) | undefined;
}) {
  const ownDecision = offersOwnDecision(startup) ? startup : undefined;
  if (!ownDecision && !actions && !onCancel) return null;
  // Paper indents the approval row to the label column and packs its filled button tighter. A failed setup does
  // the same, with room between Fix with agent and the quiet pair.
  const decision = startupDecision(startup);
  const gutter = decision === "setup-approval" ? "gap-1 pl-6" : decision === "setup-failed" ? "gap-x-3 gap-y-1 pl-6" : "pl-4";
  return (
    <div data-testid="startup-actions" className={cn("flex flex-wrap items-center", gutter)}>
      {ownDecision ? <StartupDecisionActions startup={ownDecision} view={view} /> : null}
      {actions}
      {onCancel ? <Button type="button" variant="ghost" size="compact" className={TEXT_ACTION_CLASS} onClick={onCancel}>Cancel</Button> : null}
    </div>
  );
}

/** The output box, indented to the label column; closed, or before the record arrives, it draws nothing. */
function SetupOutputCard({ startup, view, open, onOpenTerminal, onEditScript }: Pick<StartupStepsTrailProps, "startup" | "onOpenTerminal" | "onEditScript"> & {
  readonly view: StartupSetupView;
  readonly open: boolean;
}) {
  if (!startup || !open) return null;
  const { terminalSessionId } = view;
  const openTerminal = onOpenTerminal && terminalSessionId !== null ? () => onOpenTerminal(terminalSessionId) : undefined;
  return (
    <div className="pb-1.5 pl-6 pt-1">
      <StartupSetupOutput commands={view.commands} transcript={startup.transcript} since={startup.steps.find((step) => step.phase === "setup")?.startedAt} onOpenTerminal={openTerminal} onEditScript={onEditScript} />
    </div>
  );
}

/** The cause line, then for a stopped setup Show output with its box below it, then the actions. */
function StartupDecisionBlock({ startup, view, outputOpen, onToggleOutput, outputCard, actions, onCancel }: {
  readonly startup: ThreadStartup | undefined;
  readonly view: StartupSetupView;
  readonly outputOpen: boolean;
  readonly onToggleOutput: () => void;
  readonly outputCard: ReactNode;
  readonly actions: ReactNode;
  readonly onCancel: (() => void) | undefined;
}) {
  const toggleUnderCause = offersOutputToggle(startup);
  return (
    <>
      <StartupDetailLine startup={startup} pending={view.pending} />
      {toggleUnderCause ? <ShowOutputToggle open={outputOpen} onToggle={onToggleOutput} /> : null}
      {toggleUnderCause ? outputCard : null}
      <TrailActions startup={startup} view={view} actions={actions} onCancel={onCancel} />
    </>
  );
}

/** Paper sets a decision right under the step it stopped at, so pending steps stay below it. */
function decisionStopPhase(startup: ThreadStartup | undefined): TrailPhase | undefined {
  return startup && startupDecision(startup) ? latestStartedStep(startup)?.phase : undefined;
}

/**
 * Renders one thread startup as a quiet trail of steps under the first user message.
 *
 * A completed startup renders nothing.
 * A stopped startup shows the Paper 04f decision for its state, and none of them offers Cancel.
 */
export function StartupStepsTrail({ startup, startupId, kind, actions, onOpenTerminal, onEditScript }: StartupStepsTrailProps) {
  const view = useStartupSetupView(startup);
  const cancel = useStartupCancel(startup, startupId);
  const [outputOpen, setOutputOpen] = useState(false);
  const toggleOutput = () => setOutputOpen((open) => !open);
  const stopPhase = decisionStopPhase(startup);
  const outputCard = <SetupOutputCard startup={startup} view={view} open={outputOpen} onOpenTerminal={onOpenTerminal} onEditScript={onEditScript} />;
  const decision = (
    <StartupDecisionBlock
      startup={startup}
      view={view}
      outputOpen={outputOpen}
      onToggleOutput={toggleOutput}
      outputCard={outputCard}
      actions={actions}
      onCancel={startup?.state === "blocked" ? undefined : cancel}
    />
  );
  if (startup?.state === "completed") return null;
  return (
    <section aria-label="Thread startup" data-testid="startup-trail" className="flex flex-col gap-0.5">
      <p role="status" className="sr-only">{startupTrailAnnouncement(startup)}</p>
      <TrailSteps startup={startup} kind={kind} view={view} outputOpen={outputOpen} onToggleOutput={toggleOutput} outputCard={offersOutputToggle(startup) ? null : outputCard} stopPhase={stopPhase} decision={decision} />
      {stopPhase ? null : decision}
    </section>
  );
}
