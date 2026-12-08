import { useEffect, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronRight, Circle, CircleAlert, CirclePause, CircleX, Minus, Wrench } from "lucide-react";
import type { ThreadStartup, ThreadStartupKind } from "@mcode/contracts/thread-startup";
import type { WorkspaceEnvironmentActionRun } from "@mcode/contracts/models/workspace-environment";
import type { StartupFix } from "@mcode/contracts/startup-fix";
import { Spinner } from "@/components/ui/spinner";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { OriginFetchActions } from "./OriginFetchActions";
import { ThreadLink } from "./StartupFixLinks";
import type { EndedStartupFix } from "./state/startup-fix-store";
import { setupFixTrailView } from "./startup-fix-outcome";
import { useEndedSetupFix, useRunningSetupFix, useStartFix, useStopFix } from "./useStartupFix";
import { StartupSetupOutput } from "./StartupSetupOutput";
import { useStartupCancel, useStartupFetchDecision, useStartupSetupDecision, useStartupSetupView, type SetupDecisionAction } from "./useStartupActions";
import {
  formatStartupDuration,
  placeholderTrailRows,
  latestStartedStep,
  startupDecision,
  startupTrailVisible,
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

/** Label colours by tone; the stopped-action note reuses the trail's failed label. */
export const LABEL_CLASS: Record<TrailRowTone, string> = {
  done: "text-muted",
  live: "font-medium text-ink",
  pending: "text-muted",
  failed: "font-medium text-error",
  approval: "font-medium text-ink",
  skipped: "text-muted",
  cancelled: "font-medium text-muted",
};

/** The trail's status glyph for a tone. */
export function StatusMark({ tone }: { readonly tone: TrailRowTone }) {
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

/** The fixed-width slot that keeps every row's label on one edge. */
export function MarkSlot({ children }: { readonly children: ReactNode }) {
  return <span aria-hidden className="flex size-4 shrink-0 items-center justify-center">{children}</span>;
}

const META_CLASS = "text-fade min-w-0 font-mono text-caption text-muted";

/** A mono meta segment; a shortened argument reveals its full value, such as the worktree path, on hover. */
export function MetaText({ children, fullValue, wrap = false }: { readonly children: ReactNode; readonly fullValue?: string; readonly wrap?: boolean }) {
  const className = wrap ? "min-w-0 whitespace-pre-wrap wrap-anywhere font-mono text-caption text-muted sm:text-fade" : META_CLASS;
  if (!fullValue) return <span className={className}>{children}</span>;
  return (
    <Tooltip>
      <TooltipTrigger render={<span className={className}>{children}</span>} />
      <TooltipContent side="top" className="font-mono text-caption">{fullValue}</TooltipContent>
    </Tooltip>
  );
}

function TrailRow({ row, expanded, onToggle }: {
  readonly row: StartupTrailRow;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const wrapCommand = row.phase === "setup" && row.tone === "live";
  return (
    <div data-testid={`startup-step-${row.phase}`} data-tone={row.tone} className={cn("flex h-6 items-center gap-2 text-caption", wrapCommand && "max-sm:h-auto max-sm:min-h-6", row.tone === "pending" && "opacity-86")}>
      <MarkSlot><StatusMark tone={row.tone} /></MarkSlot>
      <span className={cn("shrink-0", LABEL_CLASS[row.tone])}>{row.label}</span>
      {row.meta.map((part, index) => <MetaText key={index} fullValue={index === 0 ? row.title : undefined} wrap={wrapCommand}>{part}</MetaText>)}
      {row.metrics ? <span className="shrink-0 whitespace-nowrap font-mono text-caption tabular-nums text-muted">{row.tone === "failed" && row.meta.length > 0 ? " · " : null}{row.metrics}</span> : null}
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
export function useLiveNow(live: boolean): number {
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
export const TEXT_ACTION_CLASS = "px-2 text-caption text-muted hover:text-ink";

/** While one decision is in flight its button shows loading and stays focusable; the others disable. */
function blocksOtherActions(pending: SetupDecisionAction | null): (action: SetupDecisionAction) => boolean {
  return (action) => pending !== null && pending !== action;
}

function ShowOutputToggle({ open, onToggle }: { readonly open: boolean; readonly onToggle: () => void }) {
  return (
    <Button type="button" variant="ghost" size="compact" className="-ml-[7px] -mt-1 mb-1 h-6 w-fit gap-2.5 px-2 text-caption text-muted hover:text-ink aria-expanded:bg-transparent aria-expanded:hover:bg-hover" aria-expanded={open} onClick={onToggle}>
      {open ? <ChevronDown className="size-3" aria-hidden /> : <ChevronRight className="size-3" aria-hidden />}
      {open ? "Hide output" : "Show output"}
    </Button>
  );
}

/**
 * While a fix runs the thread can still go on without Setup, which stops the fix first so two agents never edit one
 * worktree, or stop the fix. Retry setup stays hidden: Setup scripts must not run under a live fix agent.
 */
function FixingActions({ threadId, view }: { readonly threadId: string; readonly view: StartupSetupView }) {
  const stop = useStopFix(threadId);
  const decision = useStartupSetupDecision(threadId, view.pending);
  return (
    <div className="-ml-[9px] flex flex-wrap items-center gap-1">
      <Button type="button" variant="ghost" size="compact" className={TEXT_ACTION_CLASS} disabled={stop.pending} loading={decision.pending === "skip"} onClick={() => decision.run("skip")}>Continue without setup</Button>
      <Button type="button" variant="ghost" size="compact" className={TEXT_ACTION_CLASS} disabled={decision.pending !== null} loading={stop.pending} onClick={stop.run}>Stop fix</Button>
    </div>
  );
}

function SetupFailedChoices({ threadId, view }: { readonly threadId: string; readonly view: StartupSetupView }) {
  const decision = useStartupSetupDecision(threadId, view.pending);
  const fix = useStartFix(threadId);
  const blocks = blocksOtherActions(decision.pending);
  return (
    <>
      <Button type="button" variant="recovery" size="compact" className="px-3 text-caption" disabled={decision.pending !== null} loading={fix.pending} onClick={fix.run}>
        <Wrench className="size-3.5" aria-hidden />
        Fix with agent
      </Button>
      <div className="-ml-[9px] flex flex-wrap items-center gap-1">
        <Button type="button" variant="ghost" size="compact" className={TEXT_ACTION_CLASS} disabled={blocks("skip") || fix.pending} loading={decision.pending === "skip"} onClick={() => decision.run("skip")}>Continue without setup</Button>
        <Button type="button" variant="ghost" size="compact" className={TEXT_ACTION_CLASS} disabled={blocks("retry") || fix.pending} loading={decision.pending === "retry"} onClick={() => decision.run("retry")}>Retry setup</Button>
      </div>
    </>
  );
}

function SetupFailedActions({ threadId, view }: { readonly threadId: string; readonly view: StartupSetupView }) {
  const fixing = useRunningSetupFix(threadId);
  return fixing ? <FixingActions threadId={threadId} view={view} /> : <SetupFailedChoices threadId={threadId} view={view} />;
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

function offersOutputToggle(startup: ThreadStartup | undefined): startup is ThreadStartup & { readonly threadId: string } {
  return startupDecision(startup) === "setup-failed" && startup?.threadId !== undefined;
}

/** What a fix repaired: Setup, or a stopped action named in mono. */
function FixSubject({ actionName }: { readonly actionName: string | undefined }) {
  return actionName === undefined ? <>setup</> : <span className="font-mono">{actionName}</span>;
}

/**
 * The row while a fix thread works: Setup's step row, or a stopped action's note for an action fix. Its title is the link,
 * and a fix thread this client has not loaded reads without one.
 */
export function FixingRow({ fix, now, actionName }: { readonly fix: StartupFix; readonly now: number; readonly actionName?: string }) {
  const fixThread = useWorkspaceStore((state) => fix.fixThreadId ? state.threads.find((thread) => thread.id === fix.fixThreadId) : undefined);
  return (
    <div data-testid={actionName === undefined ? "startup-step-setup" : "action-fix-running"} data-tone="live" className="flex h-6 items-center gap-2 text-caption">
      <MarkSlot><StatusMark tone="live" /></MarkSlot>
      <span className={cn("shrink-0", LABEL_CLASS.live)}>
        Fixing <FixSubject actionName={actionName} />
        {fixThread ? <> in <ThreadLink threadId={fixThread.id} className="font-normal">{fixThread.title}</ThreadLink></> : null}
      </span>
      <MetaText>{formatStartupDuration(now - Date.parse(fix.createdAt))}</MetaText>
    </div>
  );
}

const OUTCOME_ROW: Record<EndedStartupFix["state"], { readonly label: string; readonly mark: ReactNode; readonly labelClass: string }> = {
  completed: { label: "Fixed", mark: <Check size={12} className="text-muted" />, labelClass: "text-muted" },
  failed: { label: "Fix failed", mark: <CircleAlert size={14} className="text-error" />, labelClass: "font-medium text-ink" },
  stopped: { label: "Fix stopped", mark: <CirclePause size={14} className="text-muted" />, labelClass: "text-muted" },
};

/**
 * What the fix did, above the Setup step or a stopped action's note: Fixed setup (or the action's name), Fix failed or Fix stopped,
 * with the fix thread as the link and how long it ran.
 */
export function FixOutcomeRow({ fix, actionName }: { readonly fix: EndedStartupFix; readonly actionName?: string }) {
  const fixThread = useWorkspaceStore((state) => fix.fixThreadId ? state.threads.find((thread) => thread.id === fix.fixThreadId) : undefined);
  const row = OUTCOME_ROW[fix.state];
  return (
    <div data-testid="startup-fix-outcome" data-state={fix.state} className="flex h-6 items-center gap-2 text-caption">
      <MarkSlot>{row.mark}</MarkSlot>
      <span className={cn("shrink-0", row.labelClass)}>
        {row.label}
        {fix.state === "completed" ? <> <FixSubject actionName={actionName} /></> : null}
        {fixThread ? <> in <ThreadLink threadId={fixThread.id} className="font-normal">{fixThread.title}</ThreadLink></> : null}
      </span>
      <MetaText>{formatStartupDuration(Date.parse(fix.endedAt) - Date.parse(fix.createdAt))}</MetaText>
    </div>
  );
}

function TrailSteps({ startup, kind, view, outputOpen, onToggleOutput, outputCard, stopPhase, decision, fixing, outcome }: Pick<StartupStepsTrailProps, "startup" | "kind"> & {
  readonly fixing: StartupFix | undefined;
  readonly outcome: EndedStartupFix | undefined;
  readonly view: StartupSetupView;
  readonly outputOpen: boolean;
  readonly onToggleOutput: () => void;
  readonly outputCard: ReactNode;
  /** The step a stopped startup stopped at, which carries the decision under it. */
  readonly stopPhase: TrailPhase | undefined;
  readonly decision: ReactNode;
}) {
  const now = useLiveNow(startupHasLiveStep(startup) || fixing !== undefined);
  const rows = startup ? startupTrailRows(startup, { now, setupCommand: view.commands.at(-1), failedAction: view.failedActionName, rerunningSetup: outcome?.state === "completed" }) : placeholderTrailRows(kind);
  return rows.map((row) => (
    <div key={row.phase} className="flex flex-col gap-0.5">
      {outcome && row.phase === "setup" && !fixing ? <FixOutcomeRow fix={outcome} /> : null}
      {fixing && row.phase === "setup" ? <FixingRow fix={fixing} now={now} /> : <TrailRow row={row} expanded={outputOpen} onToggle={onToggleOutput} />}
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

function StartupDecisionBlock({ startup, view, outputOpen, onToggleOutput, outputCard, actions, onCancel, fixing }: {
  readonly startup: ThreadStartup | undefined;
  readonly fixing: boolean;
  readonly view: StartupSetupView;
  readonly outputOpen: boolean;
  readonly onToggleOutput: () => void;
  readonly outputCard: ReactNode;
  readonly actions: ReactNode;
  readonly onCancel: (() => void) | undefined;
}) {
  const toggleUnderCause = offersOutputToggle(startup) && !fixing;
  return (
    <>
      {fixing ? null : <StartupDetailLine startup={startup} pending={view.pending} />}
      {toggleUnderCause ? <ShowOutputToggle open={outputOpen} onToggle={onToggleOutput} /> : null}
      {toggleUnderCause ? outputCard : null}
      <TrailActions startup={startup} view={view} actions={actions} onCancel={onCancel} />
    </>
  );
}

/** Paper sets a decision right under the step it stopped at, so pending steps stay below it. */
function trailAnnouncement(fixing: StartupFix | undefined, override: string | undefined, startup: ThreadStartup | undefined): string {
  if (fixing) return "Fixing setup";
  return override ?? startupTrailAnnouncement(startup);
}

function decisionStopPhase(startup: ThreadStartup | undefined): TrailPhase | undefined {
  return startup && startupDecision(startup) ? latestStartedStep(startup)?.phase : undefined;
}

/**
 * Renders one thread startup as a quiet trail of steps under the first user message.
 *
 * A completed startup stays visible when setup was skipped, so returning readers can see it never ran.
 * A stopped startup shows the Paper 04f decision for its state, and none of them offers Cancel.
 */
export function StartupStepsTrail({ startup: recorded, startupId, kind, actions, onOpenTerminal, onEditScript }: StartupStepsTrailProps) {
  const view = useStartupSetupView(recorded);
  const cancel = useStartupCancel(recorded, startupId);
  const [outputOpen, setOutputOpen] = useState(false);
  const toggleOutput = () => setOutputOpen((open) => !open);
  const parentId = recorded?.threadId;
  const runningFix = useRunningSetupFix(parentId);
  const fixView = setupFixTrailView(recorded, useEndedSetupFix(parentId));
  const startup = fixView.shown;
  const stopPhase = decisionStopPhase(startup);
  const fixing = startupDecision(startup) === "setup-failed" ? runningFix : undefined;
  const outputCard = <SetupOutputCard startup={startup} view={view} open={outputOpen} onOpenTerminal={onOpenTerminal} onEditScript={onEditScript} />;
  const decision = (
    <StartupDecisionBlock
      startup={startup}
      view={view}
      outputOpen={outputOpen}
      onToggleOutput={toggleOutput}
      outputCard={outputCard}
      fixing={fixing !== undefined}
      actions={actions}
      onCancel={recorded?.state === "blocked" ? undefined : cancel}
    />
  );
  if (recorded && !startupTrailVisible(recorded)) return null;
  return (
    <section aria-label="Thread startup" data-testid="startup-trail" className="flex flex-col gap-0.5 pl-2">
      <p role="status" className="sr-only">{trailAnnouncement(fixing, fixView.announcement, startup)}</p>
      <TrailSteps startup={startup} kind={kind} view={view} fixing={fixing} outcome={fixView.outcome} outputOpen={outputOpen} onToggleOutput={toggleOutput} outputCard={offersOutputToggle(startup) ? null : outputCard} stopPhase={stopPhase} decision={decision} />
      {stopPhase ? null : decision}
    </section>
  );
}
