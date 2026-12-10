import { z } from "zod";
import { TERMINAL_MAX_PER_SCOPE, TerminalExecutableSchema, TerminalProfileArgumentsSchema } from "./terminal.js";
import { lazySchema } from "../utils/lazySchema.js";

/** Latest supported workspace environment document version. */
export const WORKSPACE_ENVIRONMENT_VERSION = "0.1.0" as const;
/** Document version readable by builds without action metadata support. */
export const WORKSPACE_ENVIRONMENT_LEGACY_VERSION = "0.0.1" as const;
const workspaceEnvironmentVersions = [
  WORKSPACE_ENVIRONMENT_LEGACY_VERSION,
  WORKSPACE_ENVIRONMENT_VERSION,
] as const;
/** Version of the canonical payload that binds an approval to a shared command. */
export const WORKSPACE_ENVIRONMENT_APPROVAL_CONTRACT_VERSION = "0.0.1" as const;
/** Maximum UTF-8 bytes accepted for one platform script. */
export const WORKSPACE_ENVIRONMENT_SCRIPT_MAX_BYTES = 32 * 1024;
/** Maximum UTF-8 bytes accepted for one platform command object. */
export const WORKSPACE_ENVIRONMENT_COMMAND_MAX_BYTES = 64 * 1024;
/** Maximum UTF-8 bytes accepted for the complete environment document. */
export const WORKSPACE_ENVIRONMENT_DOCUMENT_MAX_BYTES = 512 * 1024;
/** Maximum startup actions that can each retain a terminal in one scope. */
export const WORKSPACE_ENVIRONMENT_STARTUP_ACTIONS_MAX = TERMINAL_MAX_PER_SCOPE;

/** Stable validation reasons returned by the workspace environment boundary. */
export const WorkspaceEnvironmentValidationReasonSchema = z.enum([
  "unsupported_version",
  "empty_script",
  "script_too_large",
  "command_too_large",
  "document_too_large",
  "null_byte",
  "duplicate_action_id",
  "too_many_startup_actions",
  "invalid_value",
]);
export type WorkspaceEnvironmentValidationReason = z.infer<
  typeof WorkspaceEnvironmentValidationReasonSchema
>;

/** A structured field-level workspace environment validation issue. */
export const WorkspaceEnvironmentValidationIssueSchema = lazySchema(() => z.object({
  path: z.array(z.union([z.string(), z.number()])),
  code: z.string().min(1),
  reason: WorkspaceEnvironmentValidationReasonSchema,
  message: z.string().min(1),
}).strict());
export type WorkspaceEnvironmentValidationIssue = z.infer<
  ReturnType<typeof WorkspaceEnvironmentValidationIssueSchema>
>;

const scriptSchema = z.string().superRefine((value, ctx) => {
  if (value.includes("\0")) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Scripts must not contain null bytes",
      params: { code: "NULL_BYTE", reason: "null_byte" },
    });
  }
  if (new TextEncoder().encode(value).byteLength > WORKSPACE_ENVIRONMENT_SCRIPT_MAX_BYTES) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Scripts must be at most ${WORKSPACE_ENVIRONMENT_SCRIPT_MAX_BYTES} bytes`,
      params: { code: "SCRIPT_TOO_LARGE", reason: "script_too_large" },
    });
  }
});

/** A Platform command with optional default and operating-system scripts. */
export const WorkspaceEnvironmentCommandSchema = lazySchema(() =>
  z.object({
    default: scriptSchema.optional(),
    windows: scriptSchema.optional(),
    macos: scriptSchema.optional(),
    linux: scriptSchema.optional(),
  }).strict().superRefine((command, ctx) => {
    const scripts = Object.values(command).filter((script): script is string =>
      typeof script === "string" && script.trim().length > 0,
    );
    if (scripts.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["default"],
        message: "A command must contain at least one non-empty script",
        params: { code: "EMPTY_SCRIPT", reason: "empty_script" },
      });
    }
    const bytes = new TextEncoder().encode(JSON.stringify(command)).byteLength;
    if (bytes > WORKSPACE_ENVIRONMENT_COMMAND_MAX_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Commands must be at most ${WORKSPACE_ENVIRONMENT_COMMAND_MAX_BYTES} bytes`,
        params: { code: "COMMAND_TOO_LARGE", reason: "command_too_large" },
      });
    }
  }),
);
export type WorkspaceEnvironmentCommand = z.infer<
  ReturnType<typeof WorkspaceEnvironmentCommandSchema>
>;

/** Operating systems that can select a Platform command override. */
export const WorkspaceEnvironmentPlatformSchema = z.enum(["windows", "macos", "linux"]);
export type WorkspaceEnvironmentPlatform = z.infer<typeof WorkspaceEnvironmentPlatformSchema>;

/** The persisted location selected for one Project environment document. */
export const WorkspaceEnvironmentStorageModeSchema = z.enum(["system", "shared"]);
export type WorkspaceEnvironmentStorageMode = z.infer<typeof WorkspaceEnvironmentStorageModeSchema>;

/** Identifies one stable Project Action command. */
export const WorkspaceEnvironmentCommandTargetSchema = lazySchema(() =>
  z.object({ kind: z.literal("action"), actionId: WorkspaceEnvironmentActionIdSchema }).strict(),
);
export type WorkspaceEnvironmentCommandTarget = z.infer<
  ReturnType<typeof WorkspaceEnvironmentCommandTargetSchema>
>;

/** Exact shared command facts that require the user's approval before execution. */
export const WorkspaceEnvironmentCommandApprovalSchema = lazySchema(() =>
  z.object({
    target: WorkspaceEnvironmentCommandTargetSchema(),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict(),
);
export type WorkspaceEnvironmentCommandApproval = z.infer<
  ReturnType<typeof WorkspaceEnvironmentCommandApprovalSchema>
>;

function reportValidation(condition: boolean, context: z.RefinementCtx, path: (string | number)[], message: string): void {
  if (condition) context.addIssue({ code: z.ZodIssueCode.custom, path, message });
}

/** Public lifecycle states for one retained Project Action run. */
export const WorkspaceEnvironmentActionRunStatusSchema = z.enum([
  "awaiting-approval",
  "running",
  "completed",
  "failed",
  "interrupted",
  "unavailable",
]);
/** Public lifecycle state for one retained Project Action run. */
export type WorkspaceEnvironmentActionRunStatus = z.infer<
  typeof WorkspaceEnvironmentActionRunStatusSchema
>;

/** Immutable launch details retained for one Project Action run. */
export const WorkspaceEnvironmentActionLaunchSnapshotSchema = lazySchema(() =>
  z.object({
    platform: WorkspaceEnvironmentPlatformSchema,
    script: scriptSchema.nullable(),
    checkoutPath: z.string().min(1).max(32 * 1024).nullable(),
    terminal: z.object({
      executable: TerminalExecutableSchema(),
      arguments: TerminalProfileArgumentsSchema(),
    }).strict().nullable(),
    environmentNames: z.array(z.string().min(1).max(256)).max(512),
    approval: WorkspaceEnvironmentCommandApprovalSchema().nullable().optional(),
  }).strict(),
);
/** Immutable public launch details retained for one Project Action run. */
export type WorkspaceEnvironmentActionLaunchSnapshot = z.infer<
  ReturnType<typeof WorkspaceEnvironmentActionLaunchSnapshotSchema>
>;

/**
 * Who owns an action run: `startup` is owned by the Setup gate, and `manual` is every other launch
 * (a user click, or a run the server starts when a Turn settles).
 */
export const WorkspaceEnvironmentActionRunTriggerSchema = z.enum(["manual", "startup"]);

/** Hosts the port monitor can report, and the only hosts an automatic preview may open. */
const ACTION_PORT_HOSTS = ["localhost", "127.0.0.1", "::1", "0.0.0.0", "::"] as const;
const ACTION_URL_MAX_LENGTH = 2_048;

/**
 * An http or https URL on one of the port monitor's hosts, trimmed, 1 to 2048 characters.
 *
 * A shared environment document is repository content, so it must not be able to make the app
 * navigate to an arbitrary site without a click.
 */
export const WorkspaceEnvironmentLoopbackUrlSchema = lazySchema(() =>
  z.string().trim().min(1).max(ACTION_URL_MAX_LENGTH).superRefine((value, ctx) => {
    if (!isLoopbackUrl(value)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Use a localhost URL" });
    }
  }),
);

function isLoopbackUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  // WHATWG URL keeps the brackets on IPv6 hosts; the port host set does not.
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return ACTION_PORT_HOSTS.some((allowed) => allowed === host);
}

/** TCP reachability observed for a URL printed by an action run. */
export const WorkspaceEnvironmentActionPortSchema = lazySchema(() => z.object({
  runId: z.string().min(1).max(256),
  port: z.number().int().min(1).max(65_535),
  host: z.enum(ACTION_PORT_HOSTS),
  url: z.string().url().max(ACTION_URL_MAX_LENGTH),
  reachable: z.boolean(),
  detectedAt: z.string().datetime(),
}).strict());

/** A confirmed action URL, retained as history after its run ends. */
export type WorkspaceEnvironmentActionPort = z.infer<ReturnType<typeof WorkspaceEnvironmentActionPortSchema>>;

/** Latest retained result for the stable {threadId, actionId} Project Action slot. */
export const WorkspaceEnvironmentActionRunSchema = lazySchema(() =>
  z.object({
    threadId: z.string().min(1).max(256),
    workspaceId: z.string().min(1).max(256),
    actionId: z.string().min(1).max(256),
    runId: z.string().min(1).max(256),
    revision: z.number().int().nonnegative().max(2_147_483_647),
    terminalSessionId: z.string().min(1).max(256).nullable(),
    runSeq: z.number().int().nonnegative().optional(),
    trigger: WorkspaceEnvironmentActionRunTriggerSchema,
    port: WorkspaceEnvironmentActionPortSchema().nullable(),
    actionName: z.string().min(1).max(256),
    status: WorkspaceEnvironmentActionRunStatusSchema,
    snapshot: WorkspaceEnvironmentActionLaunchSnapshotSchema(),
    createdAt: z.string().datetime(),
    startedAt: z.string().datetime().nullable(),
    finishedAt: z.string().datetime().nullable(),
    exitCode: z.number().int().nullable(),
  }).strict().superRefine(validateWorkspaceActionRun),
);
/** Latest retained result for one stable Project Action slot. */
export type WorkspaceEnvironmentActionRun = z.infer<
  ReturnType<typeof WorkspaceEnvironmentActionRunSchema>
>;

type WorkspaceActionRunValidationInput = {
  readonly runId: string;
  readonly port: WorkspaceEnvironmentActionPort | null;
  readonly status: WorkspaceEnvironmentActionRunStatus;
  readonly snapshot: { readonly approval?: unknown | null };
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly exitCode: number | null;
};

function validateWorkspaceActionRun(run: WorkspaceActionRunValidationInput, context: z.RefinementCtx): void {
  reportValidation(hasInvalidLivePort(run), context, ["port"], "Reachable ports must belong to the current running Action");
  reportValidation(run.status === "running" && hasInvalidRunningActionLifecycle(run), context, [], "Running Action runs require an active lifecycle");
  reportValidation(run.status === "awaiting-approval" && hasInvalidApprovalActionLifecycle(run), context, [], "Approval-waiting Action runs require an approved command snapshot");
  reportValidation(!isActiveActionRun(run.status) && run.finishedAt === null, context, ["finishedAt"], "Completed Action runs require a finish time");
  reportValidation(run.status === "completed" && run.exitCode !== 0, context, ["exitCode"], "Completed Action runs require exit code zero");
  reportValidation(["interrupted", "unavailable"].includes(run.status) && run.exitCode !== null, context, ["exitCode"], "Interrupted and unavailable Action runs cannot include an exit code");
  reportValidation(["failed", "completed"].includes(run.status) && run.startedAt === null, context, ["startedAt"], "Exited Action runs require a start time");
}

function hasInvalidLivePort(run: WorkspaceActionRunValidationInput): boolean {
  return run.port?.reachable === true && (run.status !== "running" || run.port.runId !== run.runId);
}

function hasInvalidRunningActionLifecycle(run: WorkspaceActionRunValidationInput): boolean {
  return run.startedAt === null || run.finishedAt !== null || run.exitCode !== null;
}

function hasInvalidApprovalActionLifecycle(run: WorkspaceActionRunValidationInput): boolean {
  return run.startedAt !== null || run.finishedAt !== null || run.exitCode !== null || run.snapshot.approval == null;
}

function isActiveActionRun(status: WorkspaceEnvironmentActionRunStatus): boolean {
  return status === "running" || status === "awaiting-approval";
}

/** Request to list the retained Project Action results for one Thread. */
export const WorkspaceEnvironmentActionListInputSchema = lazySchema(() =>
  z.object({ threadId: z.string().min(1).max(256) }).strict(),
);
/** Request to list retained Project Action results for one Thread. */
export type WorkspaceEnvironmentActionListInput = z.infer<
  ReturnType<typeof WorkspaceEnvironmentActionListInputSchema>
>;

/** Bounded retained Project Action results for one Thread. */
export const WorkspaceEnvironmentActionListResultSchema = lazySchema(() =>
  z.object({ runs: z.array(WorkspaceEnvironmentActionRunSchema()).max(256) }).strict(),
);
/** Bounded retained Project Action results for one Thread. */
export type WorkspaceEnvironmentActionListResult = z.infer<
  ReturnType<typeof WorkspaceEnvironmentActionListResultSchema>
>;

/** Request to start, stop, or inspect the retained Action slot. */
export const WorkspaceEnvironmentActionSlotInputSchema = lazySchema(() =>
  z.object({
    threadId: z.string().min(1).max(256),
    actionId: z.string().min(1).max(256),
  }).strict(),
);
/** Request targeting one stable Project Action slot. */
export type WorkspaceEnvironmentActionSlotInput = z.infer<
  ReturnType<typeof WorkspaceEnvironmentActionSlotInputSchema>
>;

/** Request to restart an Action, optionally bound to the run shown by a stop note. */
export const WorkspaceEnvironmentActionRestartInputSchema = lazySchema(() =>
  WorkspaceEnvironmentActionSlotInputSchema().extend({
    expectedRunId: z.string().min(1).max(256).optional(),
  }).strict(),
);
/** Request to restart an Action, optionally bound to the run shown by a stop note. */
export type WorkspaceEnvironmentActionRestartInput = z.infer<ReturnType<typeof WorkspaceEnvironmentActionRestartInputSchema>>;

/**
 * Request to start one Project Action slot.
 *
 * `expectedRunId` binds the start to a run the caller saw waiting for approval. The server then
 * refuses to launch unless that run's terminal is still open, so a tab the user closed meanwhile
 * is not replaced by a new terminal running the approved command.
 */
export const WorkspaceEnvironmentActionStartInputSchema = lazySchema(() =>
  WorkspaceEnvironmentActionSlotInputSchema().extend({
    expectedRunId: z.string().min(1).max(256).optional(),
  }).strict(),
);
/** Request to start one Project Action slot, optionally bound to the run the caller approved. */
export type WorkspaceEnvironmentActionStartInput = z.infer<
  ReturnType<typeof WorkspaceEnvironmentActionStartInputSchema>
>;

/** Result for one retained Project Action slot request. */
export const WorkspaceEnvironmentActionGetResultSchema = lazySchema(() =>
  z.object({ run: WorkspaceEnvironmentActionRunSchema().nullable() }).strict(),
);
/** Result for one retained Project Action slot request. */
export type WorkspaceEnvironmentActionGetResult = z.infer<
  ReturnType<typeof WorkspaceEnvironmentActionGetResultSchema>
>;

/** Durable gate states for Turns in a managed New worktree. */
export const WorkspaceEnvironmentSetupGateStateSchema = z.enum([
  "blocked",
  "released-by-pass",
  "released-by-continue",
  "not-required",
]);
export type WorkspaceEnvironmentSetupGateState = z.infer<typeof WorkspaceEnvironmentSetupGateStateSchema>;

/** Durable lifecycle states for an automatic Project Setup attempt. */
export const WorkspaceEnvironmentAutomaticSetupAttemptStateSchema = z.enum([
  "awaiting-approval",
  "queued",
  "running",
  "passed",
  "failed",
  "interrupted",
]);
export type WorkspaceEnvironmentAutomaticSetupAttemptState = z.infer<
  typeof WorkspaceEnvironmentAutomaticSetupAttemptStateSchema
>;

/** Durable lifecycle states for a Turn queued behind automatic Setup. */
export const WorkspaceEnvironmentQueuedTurnStateSchema = z.enum([
  "queued",
  "released",
  "dispatching",
  "dispatched",
  "cancelled",
]);
export type WorkspaceEnvironmentQueuedTurnState = z.infer<
  typeof WorkspaceEnvironmentQueuedTurnStateSchema
>;

/** Safe reasons rendered for an automatic Setup gate that remains blocked. */
export const WorkspaceEnvironmentAutomaticSetupReasonSchema = z.enum([
  "setup_configuration_invalid",
  "setup_approval_required",
  "setup_unavailable",
  "setup_failed",
  "setup_interrupted",
]);
export type WorkspaceEnvironmentAutomaticSetupReason = z.infer<
  typeof WorkspaceEnvironmentAutomaticSetupReasonSchema
>;

/** Public durable result for one startup action sequence. */
export const WorkspaceEnvironmentAutomaticSetupAttemptSchema = lazySchema(() =>
  z.object({
    id: z.string().min(1).max(256),
    state: WorkspaceEnvironmentAutomaticSetupAttemptStateSchema,
    reason: WorkspaceEnvironmentAutomaticSetupReasonSchema.nullable(),
    failedActionId: WorkspaceEnvironmentActionIdSchema.nullable(),
    createdAt: z.string().datetime(),
    startedAt: z.string().datetime().nullable(),
    finishedAt: z.string().datetime().nullable(),
  }).strict().superRefine((attempt, ctx) => {
    const invalid = invalidAutomaticSetupLifecycle(attempt);
    if (invalid) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid startup attempt lifecycle" });
  }),
);
/** Durable startup action sequence, separate from its gate and action runs. */
export type WorkspaceEnvironmentAutomaticSetupAttempt = z.infer<
  ReturnType<typeof WorkspaceEnvironmentAutomaticSetupAttemptSchema>
>;

function invalidAutomaticSetupLifecycle(attempt: WorkspaceEnvironmentAutomaticSetupAttempt): boolean {
  const active = ["queued", "running", "awaiting-approval"].includes(attempt.state);
  if (active && (attempt.finishedAt !== null || attempt.failedActionId !== null)) return true;
  if (!active && attempt.finishedAt === null) return true;
  return invalidAutomaticSetupState(attempt);
}

function invalidAutomaticSetupState(attempt: WorkspaceEnvironmentAutomaticSetupAttempt): boolean {
  switch (attempt.state) {
    case "queued": return attempt.startedAt !== null || attempt.reason !== null;
    case "running": return attempt.startedAt === null || attempt.reason !== null;
    case "passed": return [attempt.startedAt === null, attempt.reason !== null, attempt.failedActionId !== null].includes(true);
    case "awaiting-approval": return attempt.reason !== "setup_approval_required";
    case "failed":
    case "interrupted": return attempt.reason === null;
  }
}

/** Public lifecycle record for one Turn held behind automatic Setup. */
export const WorkspaceEnvironmentQueuedTurnSchema = lazySchema(() =>
  z.object({
    id: z.string().min(1).max(256),
    messageId: z.string().min(1).max(256),
    state: WorkspaceEnvironmentQueuedTurnStateSchema,
    createdAt: z.string().datetime(),
    dispatchedAt: z.string().datetime().nullable(),
  }).strict().superRefine((queuedTurn, ctx) => {
    if (queuedTurn.state === "dispatched" && queuedTurn.dispatchedAt === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Dispatched queued Turns require a dispatch time" });
    }
    if (queuedTurn.state !== "dispatched" && queuedTurn.dispatchedAt !== null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Only dispatched queued Turns have a dispatch time" });
    }
  }),
);
export type WorkspaceEnvironmentQueuedTurn = z.infer<
  ReturnType<typeof WorkspaceEnvironmentQueuedTurnSchema>
>;

/** Reconnect-authoritative snapshot of the automatic Setup lifecycle for one Thread. */
export const WorkspaceEnvironmentAutomaticSetupSnapshotSchema = lazySchema(() =>
  z.object({
    gate: WorkspaceEnvironmentSetupGateStateSchema,
    attempt: WorkspaceEnvironmentAutomaticSetupAttemptSchema().nullable(),
    queuedTurns: z.array(WorkspaceEnvironmentQueuedTurnSchema()),
  }).strict(),
);
export type WorkspaceEnvironmentAutomaticSetupSnapshot = z.infer<
  ReturnType<typeof WorkspaceEnvironmentAutomaticSetupSnapshotSchema>
>;

/** Request to release queued Turns without rerunning Setup. */
export const WorkspaceEnvironmentAutomaticSetupContinueInputSchema = lazySchema(() =>
  z.object({ threadId: z.string().min(1).max(256) }).strict(),
);
export type WorkspaceEnvironmentAutomaticSetupContinueInput = z.infer<
  ReturnType<typeof WorkspaceEnvironmentAutomaticSetupContinueInputSchema>
>;

/** Request to stop the active automatic Setup attempt for one Thread. */
export const WorkspaceEnvironmentAutomaticSetupStopInputSchema = lazySchema(() =>
  z.object({ threadId: z.string().min(1).max(256) }).strict(),
);
export type WorkspaceEnvironmentAutomaticSetupStopInput = z.infer<
  ReturnType<typeof WorkspaceEnvironmentAutomaticSetupStopInputSchema>
>;

/** Request to create one new automatic Setup attempt from the current Project environment. */
export const WorkspaceEnvironmentAutomaticSetupRetryInputSchema = lazySchema(() =>
  z.object({ threadId: z.string().min(1).max(256) }).strict(),
);
export type WorkspaceEnvironmentAutomaticSetupRetryInput = z.infer<
  ReturnType<typeof WorkspaceEnvironmentAutomaticSetupRetryInputSchema>
>;

/** Stable action identity shared by documents and command targets. */
export const WorkspaceEnvironmentActionIdSchema = z.string().min(1).max(256);
/** Portable icon identifier, including icons introduced by newer builds. */
export const WorkspaceEnvironmentActionIconIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);

/** A named workspace environment action with an opaque stable identity. */
export const WorkspaceEnvironmentActionSchema = lazySchema(() =>
  z.object({
    id: WorkspaceEnvironmentActionIdSchema,
    name: z.string().trim().min(1).max(256),
    command: WorkspaceEnvironmentCommandSchema(),
    icon: WorkspaceEnvironmentActionIconIdSchema.optional(),
    runOnStartup: z.boolean().optional(),
    runOnCleanup: z.boolean().optional(),
    /** Only `false` is ever stored: absent keeps the blocking Setup gate. Inert without `runOnStartup`. */
    waitForExit: z.literal(false).optional(),
    runOnSettle: z.boolean().optional(),
    /** `true` opens the first URL the port monitor detects; a URL opens exactly that one. */
    openPreview: z.union([z.literal(true), WorkspaceEnvironmentLoopbackUrlSchema()]).optional(),
  }).passthrough(),
);
export type WorkspaceEnvironmentAction = z.infer<
  ReturnType<typeof WorkspaceEnvironmentActionSchema>
>;

/** How the Setup gate treats a startup action: `wait` holds it until exit zero, `release` lets it pass once the run is running. */
export type StartupGate = "wait" | "release";

/** When and how one Project action runs automatically. Derived, never stored. */
export interface ActionSchedule {
  /** null: not a Startup action. "release": the gate advances once the run is running. */
  readonly startup: null | { readonly gate: StartupGate };
  readonly settle: boolean;
  readonly cleanup: boolean;
  /** null: no automatic preview. url null: open the first URL the port monitor detects. */
  readonly preview: null | { readonly url: string | null };
}

/**
 * The server's single reader of an action's scheduling keys. Applies parent-off-means-inert and every
 * default, so callers never read `waitForExit` or `openPreview` directly.
 */
export function actionSchedule(action: WorkspaceEnvironmentAction): ActionSchedule {
  const startup = action.runOnStartup === true
    ? { gate: action.waitForExit === false ? "release" as const : "wait" as const }
    : null;
  return {
    startup,
    settle: action.runOnSettle === true,
    cleanup: action.runOnCleanup === true,
    preview: action.openPreview === undefined ? null : { url: action.openPreview === true ? null : action.openPreview },
  };
}

/**
 * Drops inert dependents and default values so stored bytes have one form per meaning. Other keys
 * keep their order, so saving a shared document does not reshuffle it.
 */
export function normalizeAction(action: WorkspaceEnvironmentAction): WorkspaceEnvironmentAction {
  const normalized = { ...action };
  if (!(action.waitForExit === false && action.runOnStartup === true)) delete normalized.waitForExit;
  if (action.runOnSettle !== true) delete normalized.runOnSettle;
  return normalized;
}

/** Message for a launch refused because the scope already holds the maximum number of terminals. */
export function terminalCapMessage(actionName: string): string {
  return `${TERMINAL_MAX_PER_SCOPE} terminals are open. Close one to run ${actionName}.`;
}

/** Versioned workspace environment document for local or shared storage. */
export const WorkspaceEnvironmentDocumentSchema = lazySchema(() =>
  z.object({
    version: z.string(),
    actions: z.array(WorkspaceEnvironmentActionSchema()).max(256),
  }).passthrough().superRefine((document, ctx) => {
    if (!workspaceEnvironmentVersions.some((version) => version === document.version)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["version"],
        message: `Unsupported workspace environment version: ${document.version}`,
        params: { code: "UNSUPPORTED_VERSION", reason: "unsupported_version" },
      });
    }
    if ("setup" in document) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ["setup"],
        message: "Move Setup into a startup action.",
        params: { code: "INVALID_VALUE", reason: "invalid_value" },
      });
    }
    if (document.actions.filter((action) => action.runOnStartup).length > WORKSPACE_ENVIRONMENT_STARTUP_ACTIONS_MAX) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ["actions"],
        message: `At most ${WORKSPACE_ENVIRONMENT_STARTUP_ACTIONS_MAX} actions can run on startup.`,
        params: { code: "TOO_MANY_STARTUP_ACTIONS", reason: "too_many_startup_actions" },
      });
    }
    const seen = new Set<string>();
    document.actions.forEach((action, index) => {
      if (seen.has(action.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["actions", index, "id"],
          message: `Action id must be unique: ${action.id}`,
          params: { code: "DUPLICATE_ACTION_ID", reason: "duplicate_action_id" },
        });
      }
      seen.add(action.id);
    });
    const bytes = new TextEncoder().encode(JSON.stringify(document)).byteLength;
    if (bytes > WORKSPACE_ENVIRONMENT_DOCUMENT_MAX_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Environment documents must be at most ${WORKSPACE_ENVIRONMENT_DOCUMENT_MAX_BYTES} bytes`,
        params: { code: "DOCUMENT_TOO_LARGE", reason: "document_too_large" },
      });
    }
  }),
);
export type WorkspaceEnvironmentDocument = z.infer<
  ReturnType<typeof WorkspaceEnvironmentDocumentSchema>
>;

/** Encodes the lowest compatible version and returns the exact document represented by its bytes. */
export function encodeEnvironmentDocument(document: WorkspaceEnvironmentDocument): {
  document: WorkspaceEnvironmentDocument;
  bytes: Uint8Array;
} {
  const actions = document.actions.map(normalizeAction);
  // Any action key beyond these three needs a build that reads 0.1.0; an undefined value is not serialized.
  const hasNewFields = Object.keys(document).some((key) => !["version", "actions"].includes(key))
    || actions.some((action) => Object.entries(action).some(
      ([key, value]) => value !== undefined && !["id", "name", "command"].includes(key),
    ));
  const encodedDocument = WorkspaceEnvironmentDocumentSchema().parse({
    ...document,
    actions,
    version: hasNewFields ? WORKSPACE_ENVIRONMENT_VERSION : WORKSPACE_ENVIRONMENT_LEGACY_VERSION,
  });
  return {
    document: encodedDocument,
    bytes: new TextEncoder().encode(JSON.stringify(encodedDocument)),
  };
}

/** Default document used before a workspace has a saved environment. */
export const DEFAULT_WORKSPACE_ENVIRONMENT_DOCUMENT: WorkspaceEnvironmentDocument = {
  version: WORKSPACE_ENVIRONMENT_LEGACY_VERSION,
  actions: [],
};

/** Result of reading a workspace environment, including its opaque revision. */
export const WorkspaceEnvironmentReadResultSchema = lazySchema(() =>
  z.object({
    document: WorkspaceEnvironmentDocumentSchema(),
    revision: z.string().nullable(),
    status: z.enum(["present", "absent"]),
    storageMode: WorkspaceEnvironmentStorageModeSchema.optional(),
    approvedActionIds: z.array(WorkspaceEnvironmentActionIdSchema).optional(),
  }).strict(),
);
export type WorkspaceEnvironmentReadResult = z.infer<
  ReturnType<typeof WorkspaceEnvironmentReadResultSchema>
>;

/** Request for replacing a workspace environment document. */
export const WorkspaceEnvironmentReadInputSchema = lazySchema(() =>
  z.object({
    workspaceId: z.string().min(1).max(256),
    threadId: z.string().min(1).max(256).optional(),
  }).strict(),
);
export type WorkspaceEnvironmentReadInput = z.infer<
  ReturnType<typeof WorkspaceEnvironmentReadInputSchema>
>;

/** Request for replacing a workspace environment document. */
export const WorkspaceEnvironmentSaveInputSchema = lazySchema(() =>
  z.object({
    workspaceId: z.string().min(1).max(256),
    threadId: z.string().min(1).max(256).optional(),
    sourceRevision: z.string().nullable(),
    document: WorkspaceEnvironmentDocumentSchema(),
  }).strict(),
);
export type WorkspaceEnvironmentSaveInput = z.infer<
  ReturnType<typeof WorkspaceEnvironmentSaveInputSchema>
>;

/** Request to select the exclusive persisted location for one Project environment. */
export const WorkspaceEnvironmentStorageSetInputSchema = lazySchema(() =>
  z.object({
    workspaceId: z.string().min(1).max(256),
    threadId: z.string().min(1).max(256).optional(),
    storageMode: WorkspaceEnvironmentStorageModeSchema,
  }).strict(),
);
export type WorkspaceEnvironmentStorageSetInput = z.infer<
  ReturnType<typeof WorkspaceEnvironmentStorageSetInputSchema>
>;

/** Request to approve the exact shared command that the user reviewed. */
export const WorkspaceEnvironmentCommandApproveInputSchema = lazySchema(() =>
  z.object({
    threadId: z.string().min(1).max(256),
    target: WorkspaceEnvironmentCommandTargetSchema(),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict(),
);
export type WorkspaceEnvironmentCommandApproveInput = z.infer<
  ReturnType<typeof WorkspaceEnvironmentCommandApproveInputSchema>
>;

/** Request to forget the stored approval for one Project action. */
export const WorkspaceEnvironmentCommandForgetInputSchema = lazySchema(() =>
  z.object({
    workspaceId: z.string().min(1).max(256),
    actionId: z.string().min(1).max(256),
  }).strict(),
);
/** Identifies the Project action whose approval should be forgotten. */
export type WorkspaceEnvironmentCommandForgetInput = z.infer<
  ReturnType<typeof WorkspaceEnvironmentCommandForgetInputSchema>
>;

/** Structured errors exposed by the workspace environment lifecycle boundary. */
export const WorkspaceEnvironmentErrorSchema = lazySchema(() => z.object({
  code: z.enum([
    "WORKSPACE_ENVIRONMENT_VALIDATION",
    "WORKSPACE_ENVIRONMENT_UNSUPPORTED_VERSION",
    "WORKSPACE_ENVIRONMENT_STALE",
    "WORKSPACE_ENVIRONMENT_NOT_FOUND",
    "WORKSPACE_ENVIRONMENT_SETUP_CAPACITY",
    "WORKSPACE_ENVIRONMENT_SETUP_UNAVAILABLE",
    "WORKSPACE_ENVIRONMENT_ACTION_RUNNING",
    "WORKSPACE_ENVIRONMENT_TERMINAL_CAP",
    "WORKSPACE_ENVIRONMENT_ACTION_NOT_FOUND",
    "WORKSPACE_ENVIRONMENT_APPROVAL_STALE",
    "WORKSPACE_ENVIRONMENT_APPROVAL_NOT_REQUIRED",
    "WORKSPACE_ENVIRONMENT_RUN_CLOSED",
  ]),
  message: z.string().min(1),
  issues: z.array(WorkspaceEnvironmentValidationIssueSchema()).optional(),
}).strict());

/** Convert a Zod result into the stable field-level error shape used by transport. */
export function workspaceEnvironmentValidationIssues(
  error: z.ZodError,
): WorkspaceEnvironmentValidationIssue[] {
  return error.issues.map((issue) => {
    const params = "params" in issue && issue.params && typeof issue.params === "object"
      ? issue.params as Record<string, unknown>
      : {};
    const reason = WorkspaceEnvironmentValidationReasonSchema.safeParse(params.reason).success
      ? params.reason as WorkspaceEnvironmentValidationReason
      : "invalid_value";
    const code = typeof params.code === "string"
      ? params.code
      : issue.code === "unrecognized_keys"
        ? "UNKNOWN_KEY"
        : issue.code.toUpperCase();
    return {
      path: issue.path,
      code,
      reason,
      message: issue.message,
    };
  });
}
