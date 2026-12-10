import { getThreadStartupPhases, type ThreadStartup, type ThreadStartupAction, type ThreadStartupKind, type ThreadStartupPhase, type ThreadStartupStep, type ThreadStartupStepState } from "@mcode/contracts/thread-startup";
import { type WorkspaceEnvironmentActionRun } from "@mcode/contracts/models/workspace-environment";
import { formatDuration } from "@/lib/time";

/** Keeps setup repair context visible after startup completes. */
export function startupTrailVisible(startup: ThreadStartup): boolean {
  return startup.state !== "completed" || startup.steps.some((step) => step.phase === "setup" && step.state === "skipped"
    && step.detail?.phase === "setup" && (step.detail.skipReason === "user-skipped" || step.detail.skipReason === "fixing-setup"));
}

/** Startup phases the trail draws. The "thread" phase is bookkeeping and never renders. */
export type TrailPhase = Exclude<ThreadStartupPhase, "thread">;

/** Visual treatment of one trail row, mapped from its step state. */
export type TrailRowTone = "done" | "live" | "pending" | "failed" | "approval" | "skipped" | "cancelled";

/** One rendered step of the startup trail. */
export interface StartupTrailRow {
  readonly phase: TrailPhase;
  readonly tone: TrailRowTone;
  readonly label: string;
  /** Mono arguments that may fade when the row runs out of room. */
  readonly meta: readonly string[];
  /** Exit code and duration stay visible even when the argument fades. */
  readonly metrics?: string;
  /** Full value behind a shortened argument, such as the worktree path. */
  readonly title?: string;
  /** Whether the row can expand into the setup output card. */
  readonly expandable: boolean;
}

/** Block code the server sets while a shared setup command waits for the user's approval. */
export const SETUP_APPROVAL_REQUIRED = "SETUP_APPROVAL_REQUIRED";

/** The decision a stopped startup asks of the user; each maps to one Paper 04f action row. */
export type StartupDecision =
  | "setup-approval"
  | "setup-failed"
  | "fetch-failed"
  | "creation-failed"
  | "agent-failed"
  | "cancelled";

interface StepVerbs {
  readonly pending: string;
  readonly running: string;
  readonly completed: string;
  readonly failed: string;
  readonly skipped: string;
  /** Subject for "{name} stopped". */
  readonly name: string;
}

const FETCH: StepVerbs = { pending: "Fetch", running: "Fetching", completed: "Fetched", failed: "Fetch failed", skipped: "Skipped fetch", name: "Fetch" };
const CREATE_WORKTREE: StepVerbs = { pending: "Create worktree", running: "Creating worktree", completed: "Created worktree", failed: "Worktree failed", skipped: "Skipped worktree", name: "Worktree" };
const OPEN_WORKTREE: StepVerbs = { pending: "Open worktree", running: "Opening worktree", completed: "Opened worktree", failed: "Worktree failed", skipped: "Skipped worktree", name: "Worktree" };
const SETUP: StepVerbs = { pending: "Run setup", running: "Running setup", completed: "Ran setup", failed: "Setup failed", skipped: "Skipped setup", name: "Setup" };
const AGENT: StepVerbs = { pending: "Start thread", running: "Starting thread", completed: "Started thread", failed: "Thread didn't start", skipped: "Skipped start", name: "Thread start" };

const TONE_BY_STATE: Record<ThreadStartupStepState, TrailRowTone> = {
  pending: "pending",
  running: "live",
  // The server blocks a startup only when setup fails or cannot launch, so a blocked step reads as failed.
  blocked: "failed",
  completed: "done",
  failed: "failed",
  // An interrupted step offers the failed-state actions, so it reads as failed.
  interrupted: "failed",
  skipped: "skipped",
  cancelled: "cancelled",
};

const SKIP_REASON_COPY: Record<Exclude<NonNullable<SetupDetail["skipReason"]>, "user-skipped">, string> = {
  delegation: "delegated task",
  "fixing-setup": "· fixing setup",
  "plan-implement": "implementing a plan",
  "not-configured": "not configured",
  "thread-running-here": "thread running here",
};

/** Formats elapsed milliseconds in words, such as `14s` or `1m 15s`, as the thread timeline does. */
export function formatStartupDuration(ms: number): string {
  return formatDuration(Math.max(0, Math.floor(ms / 1_000)));
}

/** The first command line of a setup script, which stands in for the whole script in one row. */
export function setupCommandLine(script: string | null | undefined): string | undefined {
  return script?.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
}

/** What the setup step shows of its startup actions, read from the retained action runs. */
export interface StartupSetupView {
  /** First script line of each launched action in sequence order, or the slot's action name once a manual rerun replaced its run. */
  readonly commands: readonly string[];
  /** The action run waiting for the user's approval, if any. */
  readonly pending: WorkspaceEnvironmentActionRun | undefined;
  /** Name of the startup action that failed, which the failed row shows before its exit code. Unset until its run has loaded. */
  readonly failedActionName: string | undefined;
  /** Terminal of the running action, else of the failed one, else of a released action still serving, for the card's Open terminal. */
  readonly terminalSessionId: string | null;
}

function isLaunchedBySequence(entry: ThreadStartupAction, run: WorkspaceEnvironmentActionRun): boolean {
  return entry.runId !== null && run.runId === entry.runId;
}

/** Joins the frozen startup actions with the runs the Project Action store retains. */
export function startupSetupView(
  actions: readonly ThreadStartupAction[],
  runs: Readonly<Record<string, WorkspaceEnvironmentActionRun>>,
): StartupSetupView {
  const launched = actions.flatMap((entry) => {
    const run = runs[entry.actionId];
    return run && isLaunchedBySequence(entry, run) ? [{ entry, run }] : [];
  });
  const failedEntry = actions.find((entry) => entry.outcome === "failed");
  const terminalOf = (outcome: ThreadStartupAction["outcome"]) =>
    launched.find(({ entry }) => entry.outcome === outcome)?.run.terminalSessionId ?? null;
  // A waitForExit:false action is "ready" while its process keeps running. A waited "ready" action has
  // exited, so its run is no longer "running" and its finished terminal stays out of the choice.
  const releasedTerminal =
    launched.find(({ entry, run }) => entry.outcome === "ready" && run.status === "running")?.run.terminalSessionId ?? null;
  return {
    commands: actions.flatMap((entry) => {
      const run = runs[entry.actionId];
      if (!run || entry.outcome === "pending") return [];
      return [isLaunchedBySequence(entry, run) ? setupCommandLine(run.snapshot.script) ?? run.actionName : run.actionName];
    }),
    pending: launched.find(({ run }) => run.status === "awaiting-approval")?.run,
    failedActionName: failedEntry ? runs[failedEntry.actionId]?.actionName : undefined,
    terminalSessionId: terminalOf("running") ?? terminalOf("failed") ?? releasedTerminal,
  };
}

function opensWorktree(kind: ThreadStartupKind, step: ThreadStartupStep): boolean {
  if (step.detail?.phase === "worktree") return step.detail.mode === "opened";
  return kind === "attached-worktree";
}

function verbsFor(kind: ThreadStartupKind, step: ThreadStartupStep & { phase: TrailPhase }): StepVerbs {
  switch (step.phase) {
    case "fetch":
      return FETCH;
    case "worktree":
      return opensWorktree(kind, step) ? OPEN_WORKTREE : CREATE_WORKTREE;
    case "setup":
      return SETUP;
    case "agent":
      return AGENT;
  }
}

const RUNNING_VERBS_BY_PHASE: Record<TrailPhase, StepVerbs> = { fetch: FETCH, worktree: CREATE_WORKTREE, setup: SETUP, agent: AGENT };

/**
 * The trail's running label for a startup phase, for surfaces that know the phase but not the step.
 * Without the step's detail a worktree reads as created, which is the common case.
 */
export function startupPhaseRunningLabel(phase: ThreadStartupPhase | null): string {
  return phase === null || phase === "thread" ? "Preparing thread" : RUNNING_VERBS_BY_PHASE[phase].running;
}

/** Maps one step to its visible label from the phase, state and detail. */
export function startupStepLabel(kind: ThreadStartupKind, step: ThreadStartupStep & { phase: TrailPhase }): string {
  const verbs = verbsFor(kind, step);
  switch (step.state) {
    case "pending":
    case "running":
    case "completed":
    case "failed":
    case "skipped":
      return verbs[step.state];
    case "blocked":
      return verbs.failed;
    case "cancelled":
      return "Cancelled";
    case "interrupted":
      return `${verbs.name} stopped`;
  }
}

type SetupDetail = Extract<NonNullable<ThreadStartupStep["detail"]>, { phase: "setup" }>;

/** A user-skipped setup needs no reason; the others explain why setup did not run. */
function skipReasonCopy(detail: SetupDetail | undefined): string | undefined {
  const reason = detail?.skipReason;
  return reason && reason !== "user-skipped" ? SKIP_REASON_COPY[reason] : undefined;
}

function setupArgument(step: ThreadStartupStep, setupCommand: string | undefined, failedAction: string | undefined): string | undefined {
  const detail = step.detail?.phase === "setup" ? step.detail : undefined;
  if (step.state === "skipped") return skipReasonCopy(detail);
  if ((step.state === "failed" || step.state === "blocked") && detail?.exitCode !== undefined) {
    return failedAction;
  }
  return step.state === "pending" ? undefined : setupCommand;
}

type FetchDetail = Extract<NonNullable<ThreadStartupStep["detail"]>, { phase: "fetch" }>;

/** A pull request fetch reads as `#1804 · branch`; its raw `pull/N/head` ref means nothing to the user. */
function fetchArgument(detail: FetchDetail): string {
  if (detail.pullRequestNumber === undefined) return detail.ref;
  return [`#${detail.pullRequestNumber}`, detail.branch].filter((part) => part !== undefined).join(" · ");
}

function stepArgument(step: ThreadStartupStep, setupCommand: string | undefined, failedAction: string | undefined): string | undefined {
  if (step.detail?.phase === "fetch") return fetchArgument(step.detail);
  if (step.detail?.phase === "worktree") return step.detail.folderName;
  return step.phase === "setup" ? setupArgument(step, setupCommand, failedAction) : undefined;
}

/** Steps that do no timed work show no duration: pending, skipped and an opened worktree. */
function showsDuration(kind: ThreadStartupKind, step: ThreadStartupStep): boolean {
  if (step.state === "pending" || step.state === "skipped") return false;
  return !(step.phase === "worktree" && opensWorktree(kind, step));
}

function stepDuration(kind: ThreadStartupKind, step: ThreadStartupStep, now: number): string | undefined {
  if (!step.startedAt || !showsDuration(kind, step)) return undefined;
  const end = step.endedAt ? Date.parse(step.endedAt) : step.state === "running" ? now : undefined;
  return end === undefined ? undefined : formatStartupDuration(end - Date.parse(step.startedAt));
}

function isTrailStep(step: ThreadStartupStep): step is ThreadStartupStep & { phase: TrailPhase } {
  return step.phase !== "thread";
}

function awaitsApproval(step: ThreadStartupStep, block: ThreadStartup["block"]): boolean {
  return step.phase === "setup" && step.state === "blocked" && block?.code === SETUP_APPROVAL_REQUIRED;
}

function stepMetrics(step: ThreadStartupStep, tone: TrailRowTone, duration: string | undefined): string {
  const exitCode = step.detail?.phase === "setup" && tone === "failed" ? step.detail.exitCode : undefined;
  return [exitCode === undefined ? undefined : `exit ${exitCode}`, duration].filter((part): part is string => part !== undefined).join(" · ");
}

/** Builds the visible trail rows for one startup record at wall-clock time `now`. */
export function startupTrailRows(
  startup: Pick<ThreadStartup, "kind" | "steps"> & Partial<Pick<ThreadStartup, "block">>,
  { now, setupCommand, failedAction, rerunningSetup = false }: { readonly now: number; readonly setupCommand?: string; readonly failedAction?: string; readonly rerunningSetup?: boolean },
): StartupTrailRow[] {
  return startup.steps.filter(isTrailStep).map((step) => {
    // Approval has not run anything yet, so the row carries no argument or duration; the command sits in the detail line.
    if (awaitsApproval(step, startup.block)) return { phase: step.phase, tone: "approval", label: "Setup needs approval", meta: [], expandable: false };
    const tone = TONE_BY_STATE[step.state];
    const argument = stepArgument(step, setupCommand, failedAction);
    const duration = stepDuration(startup.kind, step, now);
    const metrics = stepMetrics(step, tone, duration);
    return {
      phase: step.phase,
      tone,
      label: rerunningSetup && step.phase === "setup" && step.state === "running" ? "Rerunning setup" : startupStepLabel(startup.kind, step),
      meta: argument === undefined ? [] : [argument],
      ...(metrics ? { metrics } : {}),
      title: step.detail?.phase === "worktree" ? step.detail.path : undefined,
      // A stopped setup offers Show output in its action row instead of the chevron.
      expandable: step.phase === "setup" && step.state === "running",
    };
  });
}

function blockedDecision(startup: Pick<ThreadStartup, "phase" | "block">): StartupDecision | undefined {
  if (startup.phase === "fetch") return startup.block?.code === "start_from_origin_failed" ? "fetch-failed" : undefined;
  if (startup.phase !== "setup") return undefined;
  return startup.block?.code === SETUP_APPROVAL_REQUIRED ? "setup-approval" : "setup-failed";
}

/** Names the decision a stopped startup waits on, or nothing while it runs or after it started. */
export function startupDecision(startup: Pick<ThreadStartup, "state" | "phase" | "block"> | undefined): StartupDecision | undefined {
  switch (startup?.state) {
    case "cancelled":
      return "cancelled";
    case "blocked":
      return blockedDecision(startup);
    case "interrupted":
      // The server can retry or skip an interrupted setup the same way it does a failed one.
      if (startup.phase === "setup") return "setup-failed";
      return startup.phase === "agent" ? "agent-failed" : "creation-failed";
    case "failed":
      return startup.phase === "agent" ? "agent-failed" : "creation-failed";
    default:
      return undefined;
  }
}

/** What a screen reader hears when the trail changes state. It never includes a ticking duration. */
export function startupTrailAnnouncement(startup: Pick<ThreadStartup, "kind" | "steps"> & Partial<Pick<ThreadStartup, "block">> | undefined): string {
  if (!startup) return "Preparing thread";
  const current = latestStartedStep(startup);
  if (!current) return "Preparing thread";
  return awaitsApproval(current, startup.block) ? "Setup needs approval" : startupStepLabel(startup.kind, current);
}

/** The last step that has started, which is the one a stopped startup stopped at. */
export function latestStartedStep(startup: Pick<ThreadStartup, "steps">): (ThreadStartupStep & { phase: TrailPhase }) | undefined {
  return startup.steps.filter(isTrailStep).filter((step) => step.state !== "pending").at(-1);
}

/** Pending rows drawn before the server returns the first startup record. */
export function placeholderTrailRows(kind: ThreadStartupKind): StartupTrailRow[] {
  return startupTrailRows({
    kind,
    steps: getThreadStartupPhases(kind).map((phase) => ({ phase, state: "pending" })),
  }, { now: 0 });
}

/** Whether any step is running, which is the only time trail durations tick. */
export function startupHasLiveStep(startup: Pick<ThreadStartup, "steps"> | undefined): boolean {
  return startup?.steps.some((step) => step.state === "running") ?? false;
}
