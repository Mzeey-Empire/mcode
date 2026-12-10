import { z } from "zod";
import { lazySchema } from "./utils/lazySchema.js";
import { PullRequestRepositorySchema } from "./models/thread-pull-request.js";
import { WORKSPACE_ENVIRONMENT_STARTUP_ACTIONS_MAX, WorkspaceEnvironmentActionIdSchema } from "./models/workspace-environment.js";

/** Maximum retained output entries for one thread startup. */
export const THREAD_STARTUP_TRANSCRIPT_MAX_ENTRIES = 32;
/** Maximum characters in one retained startup output entry. */
export const THREAD_STARTUP_TRANSCRIPT_ENTRY_MAX_CHARS = 4_096;
/** Maximum characters retained across one startup transcript. */
export const THREAD_STARTUP_TRANSCRIPT_MAX_CHARS = 16_384;

/** Startup flow selected before a durable thread may exist. */
export const ThreadStartupKindSchema = z.enum([
  "direct",
  "managed-worktree",
  "attached-worktree",
  "pull-request-review",
]);
/** Startup flow selected before a durable thread may exist. */
export type ThreadStartupKind = z.infer<typeof ThreadStartupKindSchema>;

/** Ordered lifecycle phases shared by startup flows. */
export const ThreadStartupPhaseSchema = z.enum([
  "thread",
  "fetch",
  "worktree",
  "setup",
  "agent",
]);
/** Ordered lifecycle phases shared by startup flows. */
export type ThreadStartupPhase = z.infer<typeof ThreadStartupPhaseSchema>;

/** Overall startup lifecycle state. */
export const ThreadStartupStateSchema = z.enum([
  "pending",
  "running",
  "blocked",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
/** Overall startup lifecycle state. */
export type ThreadStartupState = z.infer<typeof ThreadStartupStateSchema>;

/** State of one ordered startup phase. */
export const ThreadStartupStepStateSchema = z.enum([
  "pending",
  "running",
  "blocked",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "skipped",
]);
/** State of one ordered startup phase. */
export type ThreadStartupStepState = z.infer<typeof ThreadStartupStepStateSchema>;

/** Intent to stop a startup flow. It does not imply process termination. */
export const ThreadStartupCancellationSchema = z.enum(["none", "requested"]);
/** Intent to stop a startup flow. It does not imply process termination. */
export type ThreadStartupCancellation = z.infer<typeof ThreadStartupCancellationSchema>;

const fetchFields = {
  ref: z.string().trim().min(1).max(256),
  pullRequestNumber: z.number().int().positive().optional(),
  /** Absent on startups recorded before a pick carried its repository; a retry of one needs a new pick. */
  pullRequestRepository: PullRequestRepositorySchema.optional(),
  branch: z.string().trim().min(1).max(256).optional(),
};

/**
 * One frozen startup action; scripts remain in the document and launch snapshot.
 *
 * `ready` means the action holds the gate no longer: a waiting action has exited cleanly, and an
 * action that does not wait for exit is running. It does not mean the process has finished.
 */
export const ThreadStartupActionSchema = lazySchema(() => z.object({
  actionId: WorkspaceEnvironmentActionIdSchema,
  scriptHash: z.string().regex(/^[a-f0-9]{64}$/),
  runId: z.string().min(1).max(256).nullable(),
  outcome: z.enum(["pending", "running", "ready", "failed", "skipped"]),
}).strict());
/** One action's readiness within the current startup sequence. */
export type ThreadStartupAction = z.infer<ReturnType<typeof ThreadStartupActionSchema>>;

/** Arguments and outcomes retained for one startup phase, without script text. */
export const ThreadStartupStepDetailSchema = lazySchema(() => z.discriminatedUnion("phase", [
  z.object({ phase: z.literal("fetch"), ...fetchFields }).strict(),
  z.object({
    phase: z.literal("worktree"),
    mode: z.enum(["created", "opened"]),
    folderName: z.string().trim().min(1).max(256),
    path: z.string().trim().min(1).max(4_096),
  }).strict(),
  z.object({
    phase: z.literal("setup"),
    actions: z.array(ThreadStartupActionSchema()).max(WORKSPACE_ENVIRONMENT_STARTUP_ACTIONS_MAX).optional(),
    exitCode: z.number().int().optional(),
    skipReason: z.enum(["not-configured", "thread-running-here", "user-skipped", "plan-implement", "delegation", "fixing-setup"]).optional(),
  }).strict(),
]));
/** Arguments and outcomes retained for one startup phase. */
export type ThreadStartupStepDetail = z.infer<ReturnType<typeof ThreadStartupStepDetailSchema>>;

/** One ordered phase snapshot within a startup record. */
export const ThreadStartupStepSchema = lazySchema(() =>
  z.object({
    phase: ThreadStartupPhaseSchema,
    state: ThreadStartupStepStateSchema,
    startedAt: z.string().datetime({ offset: true }).optional(),
    endedAt: z.string().datetime({ offset: true }).optional(),
    detail: ThreadStartupStepDetailSchema().optional(),
  }).strict(),
);
/** One ordered phase snapshot within a startup record. */
export type ThreadStartupStep = z.infer<ReturnType<typeof ThreadStartupStepSchema>>;

/** Bounded text retained from one startup phase. */
export const ThreadStartupTranscriptEntrySchema = lazySchema(() =>
  z.object({
    phase: ThreadStartupPhaseSchema,
    content: z.string().max(THREAD_STARTUP_TRANSCRIPT_ENTRY_MAX_CHARS),
    createdAt: z.string().datetime({ offset: true }),
  }).strict(),
);
/** Bounded text retained from one startup phase. */
export type ThreadStartupTranscriptEntry = z.infer<
  ReturnType<typeof ThreadStartupTranscriptEntrySchema>
>;

/** Structured startup failure detail. */
export const ThreadStartupErrorSchema = lazySchema(() =>
  z.object({
    code: z.string().trim().min(1).max(64),
    message: z.string().trim().min(1).max(512),
    retryable: z.boolean(),
    detail: z.string().trim().min(1).max(2_000).optional(),
  }).strict(),
);
/** Structured startup failure detail. */
export type ThreadStartupError = z.infer<ReturnType<typeof ThreadStartupErrorSchema>>;

/** Recoverable reason that keeps a startup waiting for a user decision. */
export const ThreadStartupBlockSchema = lazySchema(() =>
  z.object({
    code: z.string().trim().min(1).max(64),
    message: z.string().trim().min(1).max(512),
    actions: z.array(z.enum(["retry", "continue"])).min(1).max(2),
    detail: z.string().trim().min(1).max(2_000).optional(),
  }).strict(),
);
/** Recoverable reason that keeps a startup waiting for a user decision. */
export type ThreadStartupBlock = z.infer<ReturnType<typeof ThreadStartupBlockSchema>>;

const phasesByKind: Record<ThreadStartupKind, readonly ThreadStartupPhase[]> = {
  direct: ["thread", "agent"],
  "managed-worktree": ["thread", "worktree", "setup", "agent"],
  "attached-worktree": ["thread", "worktree", "setup", "agent"],
  "pull-request-review": ["thread", "worktree", "agent"],
};

/** Ordered phases fixed at startup creation; PR fetch also applies to direct starts. */
export function getThreadStartupPhases(kind: ThreadStartupKind, fetch = false): readonly ThreadStartupPhase[] {
  const phases = phasesByKind[kind];
  return fetch && (kind === "direct" || kind === "managed-worktree")
    ? ["thread", "fetch", ...phases.slice(1)]
    : phases;
}

/** Full server-authoritative startup lifecycle snapshot. */
export interface ThreadStartup {
  startupId: string;
  workspaceId: string;
  kind: ThreadStartupKind;
  state: ThreadStartupState;
  phase: ThreadStartupPhase;
  steps: ThreadStartupStep[];
  transcript: ThreadStartupTranscriptEntry[];
  cancellation: ThreadStartupCancellation;
  revision: number;
  threadId?: string;
  error?: ThreadStartupError;
  block?: ThreadStartupBlock;
  /** When the user saw this startup's failure. Null while unseen or outside failed and interrupted states. */
  failureSeenAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Full server-authoritative startup lifecycle snapshot. */
export const ThreadStartupSchema: () => z.ZodType<ThreadStartup> = lazySchema(() =>
  z.object({
    startupId: z.string().uuid(),
    workspaceId: z.string().trim().min(1).max(128),
    kind: ThreadStartupKindSchema,
    state: ThreadStartupStateSchema,
    phase: ThreadStartupPhaseSchema,
    steps: z.array(ThreadStartupStepSchema()).min(1).max(5),
    transcript: z.array(ThreadStartupTranscriptEntrySchema())
      .max(THREAD_STARTUP_TRANSCRIPT_MAX_ENTRIES),
    cancellation: ThreadStartupCancellationSchema,
    revision: z.number().int().positive(),
    threadId: z.string().uuid().optional(),
    error: ThreadStartupErrorSchema().optional(),
    block: ThreadStartupBlockSchema().optional(),
    failureSeenAt: z.string().datetime().nullable(),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
  }).strict().superRefine(validateThreadStartup) as z.ZodType<ThreadStartup>,
);

/** Command used by an integration to open or reuse one startup record. */
export const ThreadStartupStartInputSchema = lazySchema(() =>
  z.object({
    startupId: z.string().uuid(),
    workspaceId: z.string().trim().min(1).max(128),
    kind: ThreadStartupKindSchema,
    fetch: z.object(fetchFields).strict().optional(),
  }).strict().refine((input) => !input.fetch || input.kind === "direct" || input.kind === "managed-worktree", {
    path: ["fetch"], message: "Fetch applies only to direct and managed-worktree starts",
  }),
);
/** Command used by an integration to open or reuse one startup record. */
export type ThreadStartupStartInput = z.infer<ReturnType<typeof ThreadStartupStartInputSchema>>;

/** Request for one startup snapshot. */
export const ThreadStartupGetInputSchema = lazySchema(() =>
  z.object({ startupId: z.string().uuid() }).strict(),
);
/** Request for one startup snapshot. */
export type ThreadStartupGetInput = z.infer<ReturnType<typeof ThreadStartupGetInputSchema>>;

/** Acknowledge the revision of the startup failure shown to the user. */
export const ThreadStartupAcknowledgeFailureInputSchema = lazySchema(() =>
  ThreadStartupGetInputSchema().extend({ revision: z.number().int().positive() }),
);
/** The startup failure revision shown to the user. */
export type ThreadStartupAcknowledgeFailureInput = z.infer<ReturnType<typeof ThreadStartupAcknowledgeFailureInputSchema>>;

/** Request for startup snapshots in one workspace. */
export const ThreadStartupListInputSchema = lazySchema(() =>
  z.object({ workspaceId: z.string().trim().min(1).max(128) }).strict(),
);
/** Request for startup snapshots in one workspace. */
export type ThreadStartupListInput = z.infer<ReturnType<typeof ThreadStartupListInputSchema>>;

/** Recent startups and older startups needed for workspace recovery. */
export const ThreadStartupListResultSchema = lazySchema(() =>
  z.object({ records: z.array(ThreadStartupSchema()) }).strict(),
);
/** Recent startups and older startups needed for workspace recovery. */
export type ThreadStartupListResult = z.infer<ReturnType<typeof ThreadStartupListResultSchema>>;

/** Request to record cancellation intent for one startup. */
export const ThreadStartupCancelInputSchema = lazySchema(() =>
  z.object({ startupId: z.string().uuid() }).strict(),
);
/** Request to record cancellation intent for one startup. */
export type ThreadStartupCancelInput = z.infer<ReturnType<typeof ThreadStartupCancelInputSchema>>;

/** Request to send a startup's saved first message again after its agent failed before taking it. */
export const ThreadStartupRetryAgentInputSchema = lazySchema(() =>
  z.object({ startupId: z.string().uuid() }).strict(),
);
/** Request to send a startup's saved first message again after its agent failed before taking it. */
export type ThreadStartupRetryAgentInput = z.infer<ReturnType<typeof ThreadStartupRetryAgentInputSchema>>;

/** Decision that releases a blocked origin fetch before thread creation. */
export const ThreadStartupResolveInputSchema = lazySchema(() =>
  z.object({ startupId: z.string().uuid(), action: z.enum(["retry", "continue"]) }).strict(),
);
/** Decision that releases a blocked origin fetch before thread creation. */
export type ThreadStartupResolveInput = z.infer<ReturnType<typeof ThreadStartupResolveInputSchema>>;

function validateThreadStartup(value: ThreadStartup, context: z.RefinementCtx): void {
  const expectedPhases = getThreadStartupPhases(value.kind, value.steps.some((step) => step.phase === "fetch"));
  validateSteps(value, expectedPhases, context);
  validateTranscript(value, context);
  validateState(value, expectedPhases, context);
  validateError(value, context);
  validateBlock(value, context);
  validateCancellation(value, context);
}

function validateSteps(
  value: ThreadStartup,
  expectedPhases: readonly ThreadStartupPhase[],
  context: z.RefinementCtx,
): void {
  if (value.steps.length !== expectedPhases.length || value.steps.some((step, index) => step.phase !== expectedPhases[index])) {
    startupIssue(context, ["steps"], "Startup steps must match the ordered phases for its kind");
  }
  if (!expectedPhases.includes(value.phase)) {
    startupIssue(context, ["phase"], "Startup phase is not valid for its kind");
  }
  value.steps.forEach((step, index) => {
    if (step.detail && step.detail.phase !== step.phase) {
      startupIssue(context, ["steps", index, "detail"], "Step detail must describe its own phase");
    }
  });
}

function validateTranscript(value: ThreadStartup, context: z.RefinementCtx): void {
  const transcriptSize = value.transcript.reduce(
    (total, entry) => total + entry.content.length,
    0,
  );
  if (transcriptSize > THREAD_STARTUP_TRANSCRIPT_MAX_CHARS) {
    startupIssue(context, ["transcript"], "Startup transcript exceeds its retained character limit");
  }
}

function validateState(
  value: ThreadStartup,
  expectedPhases: readonly ThreadStartupPhase[],
  context: z.RefinementCtx,
): void {
  switch (value.state) {
    case "pending":
      validatePendingState(value, expectedPhases, context);
      return;
    case "running":
      validateRunningState(value, expectedPhases, context);
      return;
    case "blocked":
      validateBlockedState(value, expectedPhases, context);
      return;
    case "completed":
      validateCompletedState(value, expectedPhases, context);
      return;
    case "failed":
    case "cancelled":
    case "interrupted":
      validateTerminalState(value, expectedPhases, context);
  }
}

function validateBlockedState(
  value: ThreadStartup,
  expectedPhases: readonly ThreadStartupPhase[],
  context: z.RefinementCtx,
): void {
  const blockedIndex = value.steps.findIndex((step) => step.state === "blocked");
  if (blockedIndex < 0 || value.steps.findIndex((step, index) => index > blockedIndex && step.state === "blocked") >= 0) {
    startupIssue(context, [], "Blocked startup must have one blocked phase after completed phases");
    return;
  }
  if (!value.steps.slice(0, blockedIndex).every((step) => isFinishedStep(step.state))) {
    startupIssue(context, [], "Blocked startup must have one blocked phase after completed phases");
  }
  if (!value.steps.slice(blockedIndex + 1).every((step) => step.state === "pending")) {
    startupIssue(context, [], "Blocked startup must have one blocked phase after completed phases");
  }
  if (value.phase !== expectedPhases[blockedIndex]) {
    startupIssue(context, [], "Blocked startup must stop at its blocked phase");
  }
}

function validatePendingState(
  value: ThreadStartup,
  expectedPhases: readonly ThreadStartupPhase[],
  context: z.RefinementCtx,
): void {
  if (!value.steps.every((step) => step.state === "pending") || value.phase !== expectedPhases[0]) {
    startupIssue(context, [], "Pending startup must begin at its first pending phase");
  }
}

function validateRunningState(
  value: ThreadStartup,
  expectedPhases: readonly ThreadStartupPhase[],
  context: z.RefinementCtx,
): void {
  const activeIndex = value.steps.findIndex((step) => step.state === "running");
  if (activeIndex < 0 || value.steps.findIndex((step, index) => index > activeIndex && step.state === "running") >= 0) {
    startupIssue(context, [], "Running startup must have one active phase after completed phases");
    return;
  }
  if (!value.steps.slice(0, activeIndex).every((step) => isFinishedStep(step.state))) {
    startupIssue(context, [], "Running startup must have one active phase after completed phases");
  }
  if (!value.steps.slice(activeIndex + 1).every((step) => step.state === "pending")) {
    startupIssue(context, [], "Running startup must have one active phase after completed phases");
  }
  if (value.phase !== expectedPhases[activeIndex]) {
    startupIssue(context, [], "Running startup must have one active phase after completed phases");
  }
}

function validateCompletedState(
  value: ThreadStartup,
  expectedPhases: readonly ThreadStartupPhase[],
  context: z.RefinementCtx,
): void {
  if (value.phase !== expectedPhases.at(-1) || !value.steps.every((step) => isFinishedStep(step.state))) {
    startupIssue(context, [], "Completed startup must finish every phase");
  }
}

function validateTerminalState(
  value: ThreadStartup,
  expectedPhases: readonly ThreadStartupPhase[],
  context: z.RefinementCtx,
): void {
  const terminalIndex = value.steps.findIndex((step) => step.state === value.state);
  if (terminalIndex < 0) {
    startupIssue(context, [], "Terminal startup must stop at its active phase");
    return;
  }
  if (!value.steps.slice(0, terminalIndex).every((step) => isFinishedStep(step.state))) {
    startupIssue(context, [], "Terminal startup must stop at its active phase");
  }
  if (!value.steps.slice(terminalIndex + 1).every((step) => step.state === "pending")) {
    startupIssue(context, [], "Terminal startup must stop at its active phase");
  }
  if (value.phase !== expectedPhases[terminalIndex]) {
    startupIssue(context, [], "Terminal startup must stop at its active phase");
  }
}

function validateError(value: ThreadStartup, context: z.RefinementCtx): void {
  if (value.state === "failed" && !value.error) {
    startupIssue(context, ["error"], "Failed startup requires an error");
  }
  if (value.state !== "failed" && value.error) {
    startupIssue(context, ["error"], "Only failed startup may include an error");
  }
}

function validateBlock(value: ThreadStartup, context: z.RefinementCtx): void {
  if (value.state === "blocked" && !value.block) {
    startupIssue(context, ["block"], "Blocked startup requires a block reason");
  }
  if (value.state !== "blocked" && value.block) {
    startupIssue(context, ["block"], "Only blocked startup may include a block reason");
  }
}

function validateCancellation(value: ThreadStartup, context: z.RefinementCtx): void {
  if (value.state === "cancelled" && value.cancellation !== "requested") {
    startupIssue(context, ["cancellation"], "Cancelled startup requires cancellation intent");
  }
}

function startupIssue(context: z.RefinementCtx, path: Array<string | number>, message: string): void {
  context.addIssue({ code: "custom", path, message });
}

function isFinishedStep(state: ThreadStartupStepState): boolean {
  return state === "completed" || state === "skipped";
}
