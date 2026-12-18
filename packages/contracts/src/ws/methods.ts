import { z } from "zod";
import { ReplayCommandSchema, ReplayStatusSchema } from "../models/replay.js";
import {
  CreateProjectFromFolderInputSchema, CreateProjectFromFolderResultSchema,
  CancelProjectMoveInputSchema, CancelProjectMoveResultSchema,
  WorkspaceMoveFrameSchema, WorkspaceMoveStatusInputSchema,
} from "./workspace-move.js";
import { ThreadPullRequestLinkParamsSchema, ThreadPullRequestLinkResultSchema, ThreadPullRequestUnlinkParamsSchema, ThreadPullRequestUnlinkResultSchema, ThreadPullRequestWatchParamsSchema, ThreadPullRequestWatchResultSchema } from "../thread-pull-request-links.js";
import { HandoffAuditMetadataSchema } from "../handoff.js";
import { BuildStageSchema } from "../build-stage.js";
import { GitSearchCommitsParamsSchema, GitSearchCommitsResultSchema } from "../git.js";
import {
  ListHeldSteersResultSchema, SettleUnknownSteerParamsSchema, SettleUnknownSteerResultSchema,
  TurnSteerParamsSchema, TurnSteerResultSchema,
  type ListHeldSteersResult, type SettleUnknownSteerParams, type SettleUnknownSteerResult,
  type TurnSteerParams, type TurnSteerResult,
} from "../models/turn-steer.js";
import { AcknowledgeSeenResultSchema, ThreadAttentionSchema } from "../models/thread-attention.js";
import { AgentProgressPositionSchema, AgentThreadIdSchema } from "../compat/agent-model.js";
import { WorkspaceSchema, WorkspaceEnrichmentSchema } from "../models/workspace.js";
import { PROJECT_ICON_PATH_MAX_CHARS, PROJECT_ICON_RESOLVE_MAX_IDS, PROJECT_ICON_CANDIDATES_MAX_LIMIT, ProjectIconSchema } from "../models/project-icon.js";
import { WorkspaceFileListSchema, WorkspaceFileChangesSchema, FileReadResultSchema, FileChangedLinesSchema } from "../models/workspace-file.js";
import {
  WorkspaceEnvironmentReadResultSchema,
  WorkspaceEnvironmentReadInputSchema,
  WorkspaceEnvironmentSaveInputSchema,
  WorkspaceEnvironmentStorageSetInputSchema,
  WorkspaceEnvironmentCommandApproveInputSchema,
  WorkspaceEnvironmentCommandForgetInputSchema,
  WorkspaceEnvironmentAutomaticSetupSnapshotSchema,
  WorkspaceEnvironmentAutomaticSetupContinueInputSchema,
  WorkspaceEnvironmentAutomaticSetupRetryInputSchema,
  WorkspaceEnvironmentActionGetResultSchema,
  WorkspaceEnvironmentActionListInputSchema,
  WorkspaceEnvironmentActionListResultSchema,
  WorkspaceEnvironmentActionRunSchema,
  WorkspaceEnvironmentActionSlotInputSchema,
  WorkspaceEnvironmentActionRestartInputSchema,
  WorkspaceEnvironmentActionStartInputSchema,
} from "../models/workspace-environment.js";
import type {
  WorkspaceEnvironmentReadResult,
  WorkspaceEnvironmentReadInput,
  WorkspaceEnvironmentSaveInput,
  WorkspaceEnvironmentStorageSetInput,
  WorkspaceEnvironmentCommandApproveInput,
  WorkspaceEnvironmentCommandForgetInput,
  WorkspaceEnvironmentAutomaticSetupSnapshot,
  WorkspaceEnvironmentAutomaticSetupContinueInput,
  WorkspaceEnvironmentAutomaticSetupRetryInput,
  WorkspaceEnvironmentActionGetResult,
  WorkspaceEnvironmentActionListInput,
  WorkspaceEnvironmentActionListResult,
  WorkspaceEnvironmentActionRun,
  WorkspaceEnvironmentActionSlotInput,
  WorkspaceEnvironmentActionStartInput,
} from "../models/workspace-environment.js";
import { ThreadSchema, RecentThreadSchema } from "../models/thread.js";
import { PullRequestPickSchema } from "../models/thread-pull-request.js";
import { ApprovalReviewModeSchema, DevinModeSchema, ThreadModeSchema, PermissionModeSchema, InteractionModeSchema, OrchestrationModeSchema } from "../models/enums.js";
import { MessageSchema, PaginatedMessagesSchema, type PaginatedMessages } from "../models/message.js";
import { MessageMentionsSchema } from "../models/mention.js";
import { SelectedTextCommentsSchema } from "../models/selected-text-comment.js";
import { ConversationNarrativeBatchSchema, ConversationPageSchema } from "../models/conversation-page.js";
import {
  ConversationOlderPageRequestSchema,
  ConversationOlderPageSchema,
} from "../models/conversation-older-page.js";
import type {
  ConversationOlderPage,
  ConversationOlderPageRequest,
} from "../models/conversation-older-page.js";
import {
  ConversationNewerPageRequestSchema,
  ConversationNewerPageSchema,
} from "../models/conversation-newer-page.js";
import type {
  ConversationNewerPage,
  ConversationNewerPageRequest,
} from "../models/conversation-newer-page.js";
import {
  CONVERSATION_TAIL_THREAD_ID_MAX_LENGTH,
  ConversationTailParamsSchema,
  ConversationTailSchema,
} from "../models/conversation-tail.js";
import { AttachmentMetaSchema } from "../models/attachment.js";
import { PullRequestStageAttachmentRequestSchema, PullRequestStageAttachmentResultSchema } from "../pull-request-attachments.js";
import { StagedDraftImageSchema } from "../models/next-message-draft.js";
import { MAX_ATTACHMENTS } from "../models/file-types.js";
import { BackgroundCommandSchema, ToolCallRecordSchema, type ToolCallRecord } from "../models/tool-call-record.js";
import { NarrativeEntrySchema, TurnRangeSchema } from "../models/narrative-entry.js";
import { WorktreeSchema, BranchComparisonSchema, GitRefNameSchema, GitRemoteUrlSchema, GitBranchNameSchema, GitRefsListParamsSchema, GitRefsListResultSchema } from "../git.js";
import { GitCommitSchema } from "../models/git-commit.js";
import {
  GitCommitParamsSchema,
  GitCommitResultSchema,
  GitGenerateCommitMessageParamsSchema,
  GitGenerateCommitMessageResultSchema,
} from "../git-commit.js";
import { PrInfoSchema, PrDraftSchema, CreatePrResultSchema, ThreadChecksSchema, PullRequestTargetsListParamsSchema, PullRequestTargetsListResultSchema } from "../github.js";
import { TurnSnapshotSchema } from "../models/turn-snapshot.js";
import { TurnRevertScopeSchema, TurnRevertPreviewSchema, TurnRevertResultSchema } from "../models/turn-revert.js";
import { AgentStopResultSchema, TurnRuntimeSnapshotSchema } from "../models/turn-runtime.js";
import { CanonicalSubagentStopRequestSchema, CanonicalSubagentStopResultSchema } from "../models/canonical-subagent-roster.js";
import {
  ScheduledTurnResumeSchema,
  TurnResumeParamsSchema,
  TurnResumeResultSchema,
  TurnRetryParamsSchema,
  TurnRetryResultSchema,
  TurnResumeScheduleParamsSchema,
  TurnResumeUnscheduleParamsSchema,
} from "../models/turn-recovery.js";
import { PlanAnswerSchema } from "../models/plan-questions.js";
import { PlanSaveVersionSchema, PlanVersionSchema, PlanImplementSchema, PlanImplementReceiptSchema, PlanSnapshotSchema,
  PlanCommentSchema, PlanCommentCreateSchema, PlanCommentUpdateSchema, PlanCommentSetStatusSchema,
  PlanCommentDeleteSchema, PlanCommentIdsSchema } from "../models/plan.js";
import { DiffStatsSchema } from "../models/diff-stats.js";
import { ReviewComparisonResultSchema, ReviewComparisonUnavailableSchema, ReviewFileDiffResultSchema, ReviewTurnSchema, ReviewStateSchema } from "../models/review-comparison.js";
import {
  SettingsSchema,
  PartialSettingsSchema,
  ReasoningLevelSchema,
  ProviderIdSchema,
} from "../models/settings.js";
import { lazySchema } from "../utils/lazySchema.js";
import { VisualPreviewResponseSchema } from "./visual-preview.js";
import { TerminalBackendCapabilitiesSchema } from "../models/terminal-backend.js";
import { LegacyTerminalMethods } from "./terminal-legacy.js";
import { TERMINAL_V1_METHODS, type TerminalV1MethodName } from "./terminal.js";
import { ProviderModelInfoSchema } from "../providers/models.js";
import { ProviderUsageInfoSchema } from "../providers/usage.js";
import { ProviderAvailabilitySchema } from "../providers/availability.js";
import { ProviderStatusSchema } from "../providers/provider-status.js";
import {
  ProviderCatalogRequestSchema,
  ProviderCatalogSnapshotSchema,
} from "../providers/capability-catalog.js";
import {
  ApprovalRespondResultSchema,
  ApprovalRequestSchema,
  ApprovalAnswersSchema,
} from "../models/approval.js";
import { GoalLookupResultSchema, GoalObjectiveSchema } from "../models/goal.js";
import {
  CanonicalAgentRevisionSchema,
} from "../models/canonical-agent-reconnect.js";
import { CanonicalAgentProgressRecoverySchema } from "../models/canonical-agent-progress.js";
import {
} from "../models/canonical-subagent-roster.js";
import { SubagentRosterRequestSchema, SubagentRosterSchema, SubagentDetailRequestSchema, SubagentDetailSchema } from "../models/subagent-roster.js";
import { PreviewAnnotationBundleSchema } from "../models/browser-preview.js";
import {
  PullRequestCapabilitiesRequestSchema,
  PullRequestCapabilitiesResultSchema,
  PullRequestListRequestSchema,
  PullRequestListResultSchema,
  PullRequestGetRequestSchema,
  PullRequestGetResultSchema,
  PullRequestTimelineRequestSchema,
  PullRequestTimelineResultSchema,
  PullRequestFilesRequestSchema,
  PullRequestFilesResultSchema,
  PullRequestPatchRequestSchema,
  PullRequestPatchResultSchema,
  PullRequestCommitsRequestSchema,
  PullRequestCommitsResultSchema,
  PullRequestSinceReviewRequestSchema,
  PullRequestSinceReviewResultSchema,
  PullRequestViewedFilesRequestSchema,
  PullRequestViewedFilesResultSchema,
  PullRequestSetFileViewedRequestSchema,
  PullRequestSetFileViewedResultSchema,
  PullRequestCancelRequestSchema,
  PullRequestCancelResultSchema,
  PullRequestCreateReviewTaskRequestSchema,
  PullRequestCreateReviewTaskResultSchema,
  PullRequestReviewLinkRequestSchema,
  PullRequestReviewLinkResultSchema,
  PullRequestPostCommentRequestSchema,
  PullRequestPostCommentResultSchema,
  PullRequestSubmitReviewRequestSchema,
  PullRequestSubmitReviewResultSchema,
  PullRequestSetReadinessRequestSchema,
  PullRequestSetReadinessResultSchema,
  PullRequestCloseRequestSchema,
  PullRequestCloseResultSchema,
  PullRequestReopenRequestSchema,
  PullRequestReopenResultSchema,
  PullRequestResolveRequestSchema,
  PullRequestResolveResultSchema,
  PullRequestSetThreadResolvedRequestSchema,
  PullRequestSetThreadResolvedResultSchema,
  PullRequestReplyToThreadRequestSchema,
  PullRequestReplyToThreadResultSchema,
  PullRequestMergeRequestSchema,
  PullRequestMergeResultSchema,
  PullRequestMergeStackRequestSchema,
  PullRequestMergeStackResultSchema,
  PullRequestStacksRequestSchema,
  PullRequestStacksResultSchema,
  PullRequestEnableAutoMergeRequestSchema,
  PullRequestEnableAutoMergeResultSchema,
  PullRequestDisableAutoMergeRequestSchema,
  PullRequestDisableAutoMergeResultSchema,
  PullRequestCandidatesRequestSchema,
  PullRequestReviewerCandidatesResultSchema,
  PullRequestLabelCandidatesResultSchema,
  PullRequestRequestReviewRequestSchema,
  PullRequestRequestReviewResultSchema,
  PullRequestRemoveReviewRequestRequestSchema,
  PullRequestRemoveReviewRequestResultSchema,
  PullRequestAddLabelRequestSchema,
  PullRequestAddLabelResultSchema,
  PullRequestRemoveLabelRequestSchema,
  PullRequestRemoveLabelResultSchema,
} from "../pull-requests.js";
import { StartupFixSchema, StartupFixStartInputSchema, StartupFixStopInputSchema, StartupFixListInputSchema, StartupFixListResultSchema } from "../startup-fix.js";
import {
  ThreadStartupAcknowledgeFailureInputSchema,
  ThreadStartupCancelInputSchema,
  ThreadStartupResolveInputSchema,
  ThreadStartupGetInputSchema,
  ThreadStartupRetryAgentInputSchema,
  ThreadStartupListInputSchema,
  ThreadStartupListResultSchema,
  ThreadStartupSchema,
} from "../thread-startup.js";
import {
  BrowserAutomationHostRegistrationSchema,
  BrowserAutomationHostDispatchTargetSchema,
  BrowserAutomationResponseSchema,
} from "../models/browser-automation.js";

/** Expected reasons a thread completion cannot commit. */
export const ThreadCompletionRefusalSchema = z.enum(["running", "approval-pending", "busy", "cancelled"]);

/** The outcome of a user completion request. */
export const ThreadCompletionResultSchema = lazySchema(() => z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), thread: ThreadSchema() }),
  z.object({ ok: z.literal(false), refusal: ThreadCompletionRefusalSchema }),
]));

/** A completion refusal that callers can surface without parsing an error. */
export type ThreadCompletionRefusal = z.infer<typeof ThreadCompletionRefusalSchema>;
/** A committed completion or an expected refusal. */
export type ThreadCompletionResult = z.infer<ReturnType<typeof ThreadCompletionResultSchema>>;

export const ThreadMoveTargetSchema = lazySchema(() => z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("local") }),
  z.object({
    kind: z.literal("new-worktree"),
    source: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("branch"),
        baseBranch: z.string().min(1),
        startFromOrigin: z.boolean(),
      }),
      z.object({
        kind: z.literal("pr"),
        branch: z.string().min(1),
        pullRequestNumber: z.number().int().positive(),
      }),
    ]),
  }),
  z.object({
    kind: z.literal("existing-worktree"),
    worktreePath: z.string().min(1),
    baseBranch: z.string().min(1).optional(),
  }),
]));

/** Request to move one No project thread into an existing project. */
export const ThreadMoveInputSchema = lazySchema(() => z.object({
  threadId: z.string(),
  workspaceId: z.string(),
  target: ThreadMoveTargetSchema(),
}));

export type ThreadMoveInput = z.infer<ReturnType<typeof ThreadMoveInputSchema>>;

/** The confirmed or unconfirmed outcome of moving a thread. */
export const ThreadMoveResultSchema = lazySchema(() => z.discriminatedUnion("status", [
  z.object({ status: z.literal("moved"), thread: ThreadSchema() }),
  z.object({ status: z.literal("busy"), reason: z.enum(["running", "needs-approval", "background"]) }),
  z.object({ status: z.literal("not-no-project") }),
  z.object({ status: z.literal("destination-missing") }),
  z.object({ status: z.literal("unconfirmed"), error: z.string() }),
  z.object({ status: z.literal("failed"), cause: z.enum(["database-busy", "other"]), error: z.string() }),
]));

export type ThreadMoveResult = z.infer<ReturnType<typeof ThreadMoveResultSchema>>;

/**
 * What the move dialog shows before the user commits. It is display only: the move rechecks everything.
 * It says whether the old folder holds files and never lists or counts them.
 */
export const ThreadMovePreflightSchema = lazySchema(() => z.object({
  hasFiles: z.boolean(),
  /** Other live threads that still work in the old folder; they keep it from being deleted. */
  otherThreadsInFolder: z.object({ count: z.number().int().nonnegative(), titles: z.array(z.string()) }),
  /** When Mcode would delete the old folder if this thread were its last, 7 days from now. */
  deadline: z.string().datetime(),
  suggestedName: z.string().optional(),
  defaultLocation: z.string().optional(),
}));

export type ThreadMovePreflight = z.infer<ReturnType<typeof ThreadMovePreflightSchema>>;

/** Committed placement and its persisted timeline marker. */
export const ThreadMovedToProjectEventSchema = lazySchema(() => z.object({
  threadId: z.string(),
  thread: ThreadSchema(),
  marker: MessageSchema(),
}));

const ExternalThreadControlScopeSchema = z.enum([
  "projects:read",
  "worktrees:read",
  "threads:create",
  "threads:read-owned",
  "threads:read-project",
  "threads:send-owned",
  "threads:send-project",
  "threads:stop-owned",
  "threads:stop-project",
  "worktrees:create",
  "execution:full",
]);

const ExternalThreadControlPairingInputSchema = z.object({
  integrationId: z.string().trim().min(1).max(128),
  workspaceIds: z.array(z.string().trim().min(1).max(128)).max(100).default([]),
  scopes: z.array(ExternalThreadControlScopeSchema).max(11).default([]),
  callsPerMinute: z.number().int().positive().max(10_000).default(60),
  maxActiveThreads: z.number().int().positive().max(1_000).default(5),
}).strict();

const ExternalThreadControlPairingResultSchema = z.object({
  pairingId: z.string().min(1),
  integrationId: z.string().min(1),
  credential: z.string().min(1).optional(),
  workspaceIds: z.array(z.string().min(1)),
  scopes: z.array(ExternalThreadControlScopeSchema),
  callsPerMinute: z.number().int().positive(),
  maxActiveThreads: z.number().int().positive(),
  status: z.enum(["active", "revoked"]),
  authorityEpoch: z.number().int().positive(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  replacedByPairingId: z.string().min(1).optional(),
  replacesPairingId: z.string().min(1).optional(),
  externalMcpEndpoint: z.string().url().or(z.string().startsWith("/")),
}).strict();

/** Maximum recap input messages accepted by recap.generate. */
export const RECAP_MAX_MESSAGES = 80;
/** Maximum characters accepted per recap input message. */
export const RECAP_MAX_MESSAGE_CONTENT_CHARS = 4_000;
/** Maximum characters accepted for the previous recap hint. */
export const RECAP_MAX_PREVIOUS_RECAP_CHARS = 500;

/** Maximum number of thread subscriptions replaced in one atomic request. */
export const MAX_THREAD_SUBSCRIPTIONS = 100;

/** Thread identifier schema shared by atomic push subscription updates. */
const ThreadSubscriptionIdSchema = z.string().trim().min(1).max(CONVERSATION_TAIL_THREAD_ID_MAX_LENGTH);

/** Maximum identity length for a settled UUID or native Live comparison. */
const TURN_DIFF_COMPARISON_ID_MAX_LENGTH = 512;

/** Complete desired push subscription set for one WebSocket connection. */
export const SetThreadSubscriptionsSchema = lazySchema(() =>
  z.object({
    threadIds: z.array(ThreadSubscriptionIdSchema).max(MAX_THREAD_SUBSCRIPTIONS).superRefine((threadIds, context) => {
      if (new Set(threadIds).size !== threadIds.length) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: "threadIds must be unique" });
      }
    }),
    /**
     * Retained progress cursor from this renderer, including its server epoch. `liveShown` says the renderer showed
     * live text after `sequence`; live text has no position of its own, so this is the only way a server that died
     * before saving it can learn it was lost. It can only raise a loss notice, never supply text.
     */
    progressCursors: z.record(ThreadSubscriptionIdSchema, AgentProgressPositionSchema.extend({
      ownerThreadId: ThreadSubscriptionIdSchema.optional(),
      liveShown: z.literal(true).optional(),
    }).strict())
      .superRefine((cursors, context) => {
        if (Object.keys(cursors).length > MAX_THREAD_SUBSCRIPTIONS) {
          context.addIssue({ code: z.ZodIssueCode.custom, message: "Too many progress cursors" });
        }
      }).optional(),
    /** Last installed canonical revisions per desired thread. */
    revisions: z.record(
      ThreadSubscriptionIdSchema,
      CanonicalAgentRevisionSchema(),
    ).superRefine((revisions, context) => {
      if (Object.keys(revisions).length > MAX_THREAD_SUBSCRIPTIONS) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `revisions must contain at most ${MAX_THREAD_SUBSCRIPTIONS} entries`,
        });
      }
    }).optional(),
  }),
);

/** Input accepted by `push.setThreadSubscriptions`. */
export type SetThreadSubscriptionsInput = z.infer<ReturnType<typeof SetThreadSubscriptionsSchema>>;

/** Result of an atomic subscription replacement and any synchronous replay. */
export const SetThreadSubscriptionsResultSchema = lazySchema(() =>
  z.object({
    canonicalRecoveries: z.array(CanonicalAgentProgressRecoverySchema())
      .max(MAX_THREAD_SUBSCRIPTIONS),
  }),
);

/** Replay outcome returned by `push.setThreadSubscriptions`. */
export type SetThreadSubscriptionsResult = z.infer<ReturnType<typeof SetThreadSubscriptionsResultSchema>>;

/** Schema for creating a new thread. */
export const CreateThreadSchema = lazySchema(() =>
  z.object({
    workspaceId: z.string(),
    title: z.string(),
    mode: ThreadModeSchema,
    branch: z.string(),
  }),
);

/** Schema for sending a message to an existing thread. */
export const SendMessageSchema = lazySchema(() => z.object({
    threadId: z.string(),
    content: z.string(),
    /** Client identity for the optimistic user row, when the sender has one. */
    messageId: z.string().uuid().optional(),
    /** Durable images leased and copied into this message during admission. */
    stagedDraftImageIds: z.array(z.string().uuid()).max(MAX_ATTACHMENTS).optional(),
    /**
     * When set, persisted user row uses this transcript while {@link content}
     * flows to providers (injections and hidden metadata fences).
     */
    displayContent: z.string().optional(),
    model: z.string().optional(),
    permissionMode: PermissionModeSchema.optional(),
    approvalReviewMode: ApprovalReviewModeSchema.optional(),
    attachments: z.array(AttachmentMetaSchema()).max(MAX_ATTACHMENTS).optional(),
    /** Structured Preview Annotation bundle, counted separately from normal attachments. */
    previewAnnotations: PreviewAnnotationBundleSchema().optional(),
    /** Typed metadata for selected composer mentions. Plain @text is omitted. */
    mentions: MessageMentionsSchema().optional(),
    /** Saved selected-text comments sent with the current composer draft. */
    selectedTextComments: SelectedTextCommentsSchema().optional(),
    reasoningLevel: ReasoningLevelSchema.optional(),
    provider: ProviderIdSchema.optional(),
    /** When "plan", the server wraps the message with the plan-mode question prompt. */
    interactionMode: InteractionModeSchema.optional(),
    /** Provider-agnostic proactive delegation mode for this turn. */
    orchestrationMode: OrchestrationModeSchema.optional(),
    /** Boolean thinking toggle. Honored only by models with a thinking toggle (Haiku 4.5). */
    thinking: z.boolean().optional(),
    /**
     * Fast mode for this message. When set, persisted on the thread like other
     * per-send composer overrides. Undefined uses the thread row, then the
     * global default. Sent only to models that declare `supportsFastMode`.
     */
    fastMode: z.boolean().optional(),
    /**
     * Devin: native session mode for this message. When set, persisted on the
     * thread like other per-send composer overrides.
     */
    devinMode: DevinModeSchema.optional(),
    /** ID of the message being replied to. */
    replyToMessageId: z.string().uuid().optional(),
    /** Highlighted text excerpt from the original message. Absent for full-message replies. */
    quotedText: z.string().max(2000).optional(),
    /** Saved plan comments to send with this message, read under the admitted turn. */
    planCommentIds: PlanCommentIdsSchema().optional(),
    /** Objective installed as a provider goal immediately before this turn dispatches. */
    goalObjective: GoalObjectiveSchema().optional(),
    /**
     * Set only when sending the resend of an uncertain steer. Admission claims the
     * held steer once, or fails with `steer_resend_closed` and starts no turn.
     */
    resendOfSteerId: z.string().uuid().optional(),
}));

/** Validated command for sending a message to an existing thread. */
export type SendMessageInput = z.infer<ReturnType<typeof SendMessageSchema>>;

const createAndSendFields = lazySchema(() =>
  z.object({
    workspaceId: z.string(),
    /** Client-generated identity for a persisted startup lifecycle. */
    startupId: z.string().uuid().optional(),
    content: z.string(),
    displayContent: z.string().optional(),
    model: z.string(),
    permissionMode: PermissionModeSchema.optional(),
    approvalReviewMode: ApprovalReviewModeSchema.optional(),
    mode: ThreadModeSchema.optional(),
    branch: z.string().optional(),
    /** Fetch the selected origin branch before creating a new detached worktree. */
    startFromOrigin: z.boolean().optional(),
    /**
     * Pull request the thread starts from. Its head is fetched before the thread prepares, and the thread
     * links it as a manual link before its first turn.
     */
    pullRequest: PullRequestPickSchema().optional(),
    worktreeBranchMode: z.enum(["branchless", "named"]).optional(),
    existingWorktreePath: z.string().min(1).optional(),
    existingWorktreeBaseBranch: GitBranchNameSchema.optional(),
    attachments: z.array(AttachmentMetaSchema()).max(MAX_ATTACHMENTS).optional(),
    /** Structured Preview Annotation bundle, counted separately from normal attachments. */
    previewAnnotations: PreviewAnnotationBundleSchema().optional(),
    /** Typed metadata for selected composer mentions. Plain @text is omitted. */
    mentions: MessageMentionsSchema().optional(),
    /** Saved selected-text comments sent with the current composer draft. */
    selectedTextComments: SelectedTextCommentsSchema().optional(),
    reasoningLevel: ReasoningLevelSchema.optional(),
    provider: ProviderIdSchema.optional(),
    /** When "plan", the server wraps the message with the plan-mode question prompt. */
    interactionMode: InteractionModeSchema.optional(),
    orchestrationMode: OrchestrationModeSchema.optional(),
    /** Boolean thinking toggle. Honored only by models with a thinking toggle (Haiku 4.5). */
    thinking: z.boolean().optional(),
    /**
     * Persist Fast mode on the new thread before the first message.
     * Undefined leaves `fast_mode` null (inherit global on each turn).
     */
    fastMode: z.boolean().optional(),
    /**
     * Devin: persist the native session mode on the new thread before the
     * first message. Undefined leaves `devin_mode` null (Devin CLI default).
     */
    devinMode: DevinModeSchema.optional(),
    /** Objective installed as a provider goal immediately before the first turn dispatches. */
    goalObjective: GoalObjectiveSchema().optional(),
    /** Source thread ID when branching from an existing thread. */
    parentThreadId: z.string().optional(),
    /** Fork-point message ID in the parent thread. Defaults to last persisted message. */
    forkedFromMessageId: z.string().optional(),
  }),
);

/** Validated command for creating a thread and sending its first message. */
export type CreateAndSendInput = z.infer<ReturnType<typeof createAndSendFields>>;

/** Schema for creating a thread and sending a message in one call. */
export const CreateAndSendSchema: () => z.ZodType<CreateAndSendInput, z.ZodTypeDef, z.input<ReturnType<typeof createAndSendFields>>> = lazySchema(() =>
  createAndSendFields().refine(
    (d) => !d.forkedFromMessageId || d.parentThreadId,
    { message: "forkedFromMessageId requires parentThreadId", path: ["forkedFromMessageId"] },
  // An existing worktree's branch comes from its checkout, so only a new worktree must name one.
  ).refine((d) => d.mode !== "worktree" || d.existingWorktreePath !== undefined || Boolean(d.branch?.trim()), {
    message: "Worktree mode requires a non-empty branch", path: ["branch"],
  }).superRefine((d, context) => {
    if (!d.startFromOrigin) return;
    if (d.mode !== "worktree") context.addIssue({ code: "custom", message: "Start from origin requires worktree mode", path: ["mode"] });
    if (d.pullRequest !== undefined) context.addIssue({ code: "custom", message: "Start from origin cannot target a pull request", path: ["pullRequest"] });
    if (d.existingWorktreePath !== undefined) context.addIssue({ code: "custom", message: "Start from origin requires a new worktree", path: ["existingWorktreePath"] });
    if (d.parentThreadId !== undefined) context.addIssue({ code: "custom", message: "Start from origin cannot branch from a parent thread", path: ["parentThreadId"] });
  }).superRefine((d, context) => {
    if (d.pullRequest === undefined) return;
    // A pick fetches its head into a new checkout; an attached worktree or a fork has no fetch step to carry it.
    if (d.existingWorktreePath !== undefined) context.addIssue({ code: "custom", message: "A pull request needs a new checkout", path: ["existingWorktreePath"] });
    if (d.parentThreadId !== undefined) context.addIssue({ code: "custom", message: "A pull request cannot start a branched thread", path: ["parentThreadId"] });
  }),
);

/** Result schema for agent.createAndSend: a Thread, runtime handshake, and optional warnings. */
export const CreateAndSendResultSchema = lazySchema(() =>
  ThreadSchema().extend({
    /** Authoritative runtime identity captured after the first turn starts. */
    runtimeSnapshot: TurnRuntimeSnapshotSchema(),
    warnings: z.array(z.string()).optional(),
  }),
);

/** Thread with optional non-fatal warnings from worktree creation. */
export type CreateAndSendResult = z.infer<ReturnType<typeof CreateAndSendResultSchema>>;

/** Development-only driver methods for process-level recordings. */
export const ProviderReplayMethods = lazySchema(() => ({
  "providerReplay.list": { params: z.object({}).strict(), result: z.array(z.object({ id: z.string(), rootThread: z.string() })) },
  "providerReplay.play": { params: z.object({ id: z.string().min(1), workspaceId: z.string().min(1) }).strict(), result: CreateAndSendResultSchema() },
}));

const ConversationOlderPageMethod: {
  params: z.ZodType<ConversationOlderPageRequest>;
  result: z.ZodType<ConversationOlderPage>;
} = {
  params: ConversationOlderPageRequestSchema(),
  result: ConversationOlderPageSchema(),
};

const ConversationNewerPageMethod: {
  params: z.ZodType<ConversationNewerPageRequest>;
  result: z.ZodType<ConversationNewerPage>;
} = {
  params: ConversationNewerPageRequestSchema(),
  result: ConversationNewerPageSchema(),
};

const SetThreadSubscriptionsMethod: {
  params: z.ZodType<SetThreadSubscriptionsInput>;
  // Recoveries carry canonical turns whose defaulted fields make the wire input differ from the parsed output.
  result: z.ZodType<SetThreadSubscriptionsResult, z.ZodTypeDef, unknown>;
} = {
  params: SetThreadSubscriptionsSchema(),
  result: SetThreadSubscriptionsResultSchema(),
};

type TerminalV1WsMethodName = Extract<
  TerminalV1MethodName,
  `terminal.profile.${string}`
    | `terminal.workspacePreferences.${string}`
    | `terminal.preferences.${string}`
>;

const terminalV1SessionMethods = () => {
  return {
    "terminal.profile.list": TERMINAL_V1_METHODS["terminal.profile.list"],
    "terminal.profile.create": TERMINAL_V1_METHODS["terminal.profile.create"],
    "terminal.profile.update": TERMINAL_V1_METHODS["terminal.profile.update"],
    "terminal.profile.delete": TERMINAL_V1_METHODS["terminal.profile.delete"],
    "terminal.profile.setDefault": TERMINAL_V1_METHODS["terminal.profile.setDefault"],
    "terminal.workspacePreferences.get": TERMINAL_V1_METHODS["terminal.workspacePreferences.get"],
    "terminal.workspacePreferences.update": TERMINAL_V1_METHODS["terminal.workspacePreferences.update"],
    "terminal.workspacePreferences.reset": TERMINAL_V1_METHODS["terminal.workspacePreferences.reset"],
    "terminal.preferences.reset": TERMINAL_V1_METHODS["terminal.preferences.reset"],
    "terminal.preferences.update": TERMINAL_V1_METHODS["terminal.preferences.update"],
  } satisfies Record<TerminalV1WsMethodName, { params: z.ZodTypeAny; result: z.ZodTypeAny }>;
};

type ThreadCleanupWsMethodName = "thread.cleanupBlockedCount" | "thread.retryCleanup";

const ThreadCleanupBlockedCountParamsSchema = z.object({}).strict();
const ThreadCleanupBlockedCountResultSchema = z.object({ count: z.number().int().nonnegative() }).strict();
const ThreadRetryCleanupParamsSchema = z.object({ threadId: z.string() }).strict();

const threadCleanupLifecycleMethods = (): Record<
  ThreadCleanupWsMethodName,
  { params: z.ZodTypeAny; result: z.ZodTypeAny }
> => ({
  /** Return the number of completed retention candidates currently blocked. */
  "thread.cleanupBlockedCount": {
    params: ThreadCleanupBlockedCountParamsSchema,
    result: ThreadCleanupBlockedCountResultSchema,
  },
  /** Requeue one blocked completed thread for retention cleanup. */
  "thread.retryCleanup": {
    params: ThreadRetryCleanupParamsSchema,
    result: ThreadSchema(),
  },
});

type WorkspaceEnvironmentSetupWsMethodName =
  | "workspace.environment.storage.set"
  | "workspace.environment.command.approve"
  | "workspace.environment.command.forget"
  | "workspace.environment.automaticSetup.continue"
  | "workspace.environment.automaticSetup.retry";

const workspaceEnvironmentSetupMethods = (): Record<
  WorkspaceEnvironmentSetupWsMethodName,
  { params: z.ZodTypeAny; result: z.ZodTypeAny }
> => ({
  "workspace.environment.storage.set": {
    params: WorkspaceEnvironmentStorageSetInputSchema() as z.ZodType<WorkspaceEnvironmentStorageSetInput>,
    result: WorkspaceEnvironmentReadResultSchema() as z.ZodType<WorkspaceEnvironmentReadResult>,
  },
  "workspace.environment.command.approve": {
    params: WorkspaceEnvironmentCommandApproveInputSchema() as z.ZodType<WorkspaceEnvironmentCommandApproveInput>,
    result: z.void(),
  },
  "workspace.environment.command.forget": {
    params: WorkspaceEnvironmentCommandForgetInputSchema() as z.ZodType<WorkspaceEnvironmentCommandForgetInput>,
    result: z.void(),
  },
  "workspace.environment.automaticSetup.continue": {
    params: WorkspaceEnvironmentAutomaticSetupContinueInputSchema() as z.ZodType<WorkspaceEnvironmentAutomaticSetupContinueInput>,
    result: WorkspaceEnvironmentAutomaticSetupSnapshotSchema() as z.ZodType<WorkspaceEnvironmentAutomaticSetupSnapshot>,
  },
  "workspace.environment.automaticSetup.retry": {
    params: WorkspaceEnvironmentAutomaticSetupRetryInputSchema() as z.ZodType<WorkspaceEnvironmentAutomaticSetupRetryInput>,
    result: WorkspaceEnvironmentAutomaticSetupSnapshotSchema() as z.ZodType<WorkspaceEnvironmentAutomaticSetupSnapshot>,
  },
});

type WorkspaceEnvironmentActionWsMethodName =
  | "workspace.environment.action.list"
  | "workspace.environment.action.get"
  | "workspace.environment.action.start"
  | "workspace.environment.action.stop"
  | "workspace.environment.action.restart";

const workspaceEnvironmentActionMethods = (): Record<
  WorkspaceEnvironmentActionWsMethodName,
  { params: z.ZodTypeAny; result: z.ZodTypeAny }
> => ({
  "workspace.environment.action.list": {
    params: WorkspaceEnvironmentActionListInputSchema() as z.ZodType<WorkspaceEnvironmentActionListInput>,
    result: WorkspaceEnvironmentActionListResultSchema() as z.ZodType<WorkspaceEnvironmentActionListResult>,
  },
  "workspace.environment.action.get": {
    params: WorkspaceEnvironmentActionSlotInputSchema() as z.ZodType<WorkspaceEnvironmentActionSlotInput>,
    result: WorkspaceEnvironmentActionGetResultSchema() as z.ZodType<WorkspaceEnvironmentActionGetResult>,
  },
  "workspace.environment.action.start": {
    params: WorkspaceEnvironmentActionStartInputSchema() as z.ZodType<WorkspaceEnvironmentActionStartInput>,
    result: WorkspaceEnvironmentActionRunSchema() as z.ZodType<WorkspaceEnvironmentActionRun>,
  },
  "workspace.environment.action.stop": {
    params: WorkspaceEnvironmentActionSlotInputSchema() as z.ZodType<WorkspaceEnvironmentActionSlotInput>,
    result: WorkspaceEnvironmentActionGetResultSchema() as z.ZodType<WorkspaceEnvironmentActionGetResult>,
  },
  "workspace.environment.action.restart": {
    params: WorkspaceEnvironmentActionRestartInputSchema(),
    result: WorkspaceEnvironmentActionRunSchema() as z.ZodType<WorkspaceEnvironmentActionRun>,
  },
});

type WsMethodDefinition = { params: z.ZodTypeAny; result: z.ZodTypeAny };

/** Reasons a folder cannot be registered as a workspace. */
export const WorkspaceCreateErrorCodeSchema = lazySchema(() => z.enum([
  "path_not_absolute",
  "path_not_found",
  "not_a_directory",
  "too_broad",
  "permission_denied",
  "reserved_folder",
]));

/** Stable registration failure codes for client-side copy. */
export type WorkspaceCreateErrorCode = z.infer<ReturnType<typeof WorkspaceCreateErrorCodeSchema>>;

/** Registration either opens a workspace or explains why the folder is invalid. */
export const WorkspaceCreateResultSchema = lazySchema(() => z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), workspace: WorkspaceSchema(), reused: z.boolean() }),
  z.object({
    ok: z.literal(false),
    error: z.object({ code: WorkspaceCreateErrorCodeSchema(), message: z.string().min(1).max(512) }),
  }),
]));

/** Result of registering or reopening a workspace folder. */
export type WorkspaceCreateResult = z.infer<ReturnType<typeof WorkspaceCreateResultSchema>>;

/** One folder listing for the add-project folder picker. */
export const FilesystemBrowseResultSchema = lazySchema(() => z.object({
  path: z.string(),
  parent: z.string().nullable(),
  entries: z.array(z.object({ name: z.string(), isDir: z.boolean() })),
  /**
   * What the requested path names on disk. Only `folder` lists the path itself; `file` lists its
   * folder and `missing` lists the nearest existing ancestor.
   */
  requestedPath: z.enum(["folder", "file", "missing"]),
  /** The listed folder is home or a filesystem root, which `workspace.create` refuses. */
  isTooBroad: z.boolean(),
}));

/** Result of browsing a folder in the add-project folder picker. */
export type FilesystemBrowseResult = z.infer<ReturnType<typeof FilesystemBrowseResultSchema>>;

// TS7056: without an explicit type, tsc refuses to serialize the registry's inferred declaration.
const threadResultSchema: () => z.ZodType<import("../models/thread.js").Thread, z.ZodTypeDef, z.input<ReturnType<typeof ThreadSchema>>> = lazySchema(() => ThreadSchema());
const threadMoveInputSchema: () => z.ZodType<ThreadMoveInput> = ThreadMoveInputSchema;
const threadMoveResultSchema: () => z.ZodType<ThreadMoveResult, z.ZodTypeDef, z.input<ReturnType<typeof ThreadMoveResultSchema>>> = ThreadMoveResultSchema;
const toolCallRecordListResultSchema: () => z.ZodType<ToolCallRecord[], z.ZodTypeDef, z.input<ReturnType<typeof ToolCallRecordSchema>>[]> = lazySchema(() => z.array(ToolCallRecordSchema()));
const messageListResultSchema: () => z.ZodType<PaginatedMessages, z.ZodTypeDef, z.input<ReturnType<typeof PaginatedMessagesSchema>>> = PaginatedMessagesSchema;

/**
 * The move dialog's read, declared as a named type so the registry's inferred declaration stays under the
 * compiler's serialization limit (TS7056).
 */
export interface ThreadMovePreflightMethod {
  readonly params: z.ZodType<{ threadId: string }>;
  readonly result: z.ZodType<ThreadMovePreflight | null, z.ZodTypeDef, z.input<ReturnType<typeof ThreadMovePreflightSchema>> | null>;
}

const threadMovePreflightMethod = lazySchema((): ThreadMovePreflightMethod => ({
  params: z.object({ threadId: z.string() }),
  result: ThreadMovePreflightSchema().nullable(),
}));

/** Replay RPC schemas constructed only by the development replay router. */
export const ReplayMethods = /* @__PURE__ */ lazySchema(() => ({
  "replay.list": { params: z.object({}).strict(), result: z.array(ReplayStatusSchema()) },
  "replay.status": { params: z.object({ fixtureId: z.string().min(1).max(256) }).strict(), result: ReplayStatusSchema() },
  "replay.command": { params: z.object({ fixtureId: z.string().min(1).max(256), command: ReplayCommandSchema() }).strict(), result: ReplayStatusSchema() },
}));

/** Shared replay RPC names, independent of production runtime registration. */
export type ReplayMethodName = keyof ReturnType<typeof ReplayMethods>;

/** All production WebSocket methods with runtime-validating parameter and result schemas. */
export const WS_METHODS = lazySchema(() => ({
  /** Registers this connection as a desktop HTML preview host. */
  "visualPreview.host.register": { params: z.object({}).strict(), result: z.object({}).strict() },
  /** Completes one preview that was directed to this host. */
  "visualPreview.host.respond": { params: VisualPreviewResponseSchema(), result: z.void() },
  /** Registers this WebSocket as a visible-browser automation host. */
  "browserAutomation.host.register": {
    params: z.object({ registration: BrowserAutomationHostRegistrationSchema() }).strict(),
    result: z
      .object({
        generation: z.number().int().positive(),
        desktopInstanceId: z.string().min(1).max(256),
      })
      .strict(),
  },
  /** Replaces the exact desktop-main-derived targets owned by this host connection. */
  "browserAutomation.host.updateTargets": {
    params: z
      .object({
        hostId: z.string().min(1).max(256),
        generation: z.number().int().positive(),
        targets: z.array(BrowserAutomationHostDispatchTargetSchema()).max(64),
      })
      .strict(),
    result: z.void(),
  },
  /** Resolves one browser request previously directed to this host. */
  "browserAutomation.host.respond": {
    params: z
      .object({
        hostId: z.string().min(1).max(256),
        generation: z.number().int().positive(),
        response: BrowserAutomationResponseSchema(),
        target: BrowserAutomationHostDispatchTargetSchema().optional(),
      })
      .strict(),
    result: z.void(),
  },
  /** Renews liveness for a registered browser host. */
  "browserAutomation.host.heartbeat": {
    params: z
      .object({
        hostId: z.string().min(1).max(256),
        generation: z.number().int().positive(),
        observedAt: z.number().int().nonnegative(),
      })
      .strict(),
    result: z.void(),
  },
  /** Interrupts one in-flight browser request owned by this host. */
  "browserAutomation.host.cancel": {
    params: z
      .object({
        hostId: z.string().min(1).max(256),
        generation: z.number().int().positive(),
        requestId: z.string().min(1).max(256),
        sequence: z.number().int().nonnegative(),
        reason: z.enum(["human-interrupted", "user-stopped", "host-shutdown"]),
      })
      .strict(),
    result: z.void(),
  },
  "workspace.list": {
    params: z.object({}),
    result: z.array(WorkspaceSchema()),
  },
  "workspace.create": {
    params: z.object({
      path: z.string().trim().min(1).max(4096),
      name: z.string().trim().min(1).max(120).optional(),
    }),
    result: WorkspaceCreateResultSchema(),
  },
  "workspace.createNoProject": {
    params: z.object({
      id: z.string().uuid(),
      /** The start of the thread's first message, used only to name the folder. */
      nameHint: z.string().max(200).optional(),
    }),
    result: WorkspaceSchema(),
  },
  /** Rename a workspace without changing its filesystem path. */
  "workspace.rename": {
    params: z.object({
      id: z.string(),
      name: z.string().trim().min(1).max(120),
    }),
    result: WorkspaceSchema(),
  },
  "workspace.environment.read": {
    params: WorkspaceEnvironmentReadInputSchema() as z.ZodType<WorkspaceEnvironmentReadInput>,
    result: WorkspaceEnvironmentReadResultSchema() as z.ZodType<WorkspaceEnvironmentReadResult>,
  },
  "workspace.environment.save": {
    params: WorkspaceEnvironmentSaveInputSchema() as z.ZodType<WorkspaceEnvironmentSaveInput>,
    result: WorkspaceEnvironmentReadResultSchema() as z.ZodType<WorkspaceEnvironmentReadResult>,
  },
  ...workspaceEnvironmentSetupMethods(),
  ...workspaceEnvironmentActionMethods(),
  "workspace.delete": {
    params: z.object({ id: z.string().min(1).max(256) }),
    result: z.boolean(),
  },
  /** Hard-delete a workspace and all its data immediately, bypassing the cleanup queue. */
  "workspace.forceDelete": {
    params: z.object({ id: z.string().min(1).max(256) }),
    result: z.boolean(),
  },
  /** Pin or unpin a workspace in the project selector. */
  "workspace.pin": {
    params: z.object({ id: z.string(), pinned: z.boolean() }),
    result: z.object({ ok: z.literal(true) }),
  },
  /** Remove a workspace from the recent/pinned list without deleting it. */
  "workspace.removeRecent": {
    params: z.object({ id: z.string() }),
    result: z.object({ ok: z.literal(true) }),
  },
  /** Record that a workspace was just opened, updating its recency timestamp. */
  "workspace.touchLastOpened": {
    params: z.object({ id: z.string() }),
    result: z.object({ ok: z.literal(true) }),
  },
  /** Move a workspace to a new zero-based index in the sidebar order. */
  "workspace.reorder": {
    params: z.object({ id: z.string(), newIndex: z.number().int().nonnegative() }),
    result: z.object({ ok: z.literal(true) }),
  },
  /** Batch-fetch git + thread enrichment for up to 200 workspace ids. */
  "workspace.enrich": {
    params: z.object({ ids: z.array(z.string()).max(200) }),
    result: z.object({ items: z.array(WorkspaceEnrichmentSchema()) }),
  },
  /** Resolve the icon each project shows; unknown or deleted workspace ids are omitted. */
  "workspace.icon.resolve": {
    params: z.object({ workspaceIds: z.array(z.string()).max(PROJECT_ICON_RESOLVE_MAX_IDS) }),
    result: z.object({ icons: z.array(ProjectIconSchema()) }),
  },
  /** Store a workspace-relative icon file, or null to return to automatic detection. */
  "workspace.icon.set": {
    params: z.object({ workspaceId: z.string(), iconPath: z.string().max(PROJECT_ICON_PATH_MAX_CHARS).nullable() }),
    result: ProjectIconSchema(),
  },
  /** List selectable image files under the workspace root, with the count before limiting. */
  "workspace.icon.candidates": {
    params: z.object({
      workspaceId: z.string(),
      query: z.string().max(PROJECT_ICON_PATH_MAX_CHARS).optional(),
      limit: z.number().int().min(1).max(PROJECT_ICON_CANDIDATES_MAX_LIMIT).optional(),
    }),
    result: z.object({
      files: z.array(z.string().max(PROJECT_ICON_PATH_MAX_CHARS)).max(PROJECT_ICON_CANDIDATES_MAX_LIMIT),
      total: z.number().int().nonnegative(),
    }),
  },
  /** Browse the host filesystem starting at the given path, for the folder picker. */
  "filesystem.browse": {
    params: z.object({ path: z.string() }),
    result: FilesystemBrowseResultSchema(),
  },
  "thread.listAll": {
    params: z.object({}),
    result: z.array(threadResultSchema()),
  },
  /**
   * List the most recently active threads across ALL workspaces. Joined with
   * workspace name + path so the landing can render project context per row
   * without a follow-up enrich call.
   */
  "thread.recent": {
    params: z.object({ limit: z.number().int().positive().max(50).optional() }),
    result: z.array(RecentThreadSchema()),
  },
  "thread.create": {
    params: CreateThreadSchema(),
    result: threadResultSchema(),
  },
  "thread.delete": {
    params: z.object({
      threadId: z.string().min(1).max(256),
      cleanupWorktree: z.boolean(),
    }),
    result: z.boolean(),
  },
  "thread.actionStop.dismiss": {
    params: z.object({
      threadId: z.string().min(1).max(256),
      messageId: z.string().min(1).max(256),
    }).strict(),
    result: z.void(),
  },
  /** Persist explicit user completion and release thread-owned runtime resources. */
  "thread.complete": {
    params: z.object({
      threadId: z.string(),
      holdMs: z.number().int().nonnegative().transform((value) => Math.min(value, 5000)).optional(),
    }),
    result: ThreadCompletionResultSchema(),
  },
  /** Clear explicit user completion and cancel pending automatic deletion. */
  "thread.reopen": {
    params: z.object({ threadId: z.string() }),
    result: ThreadSchema(),
  },
  ...threadCleanupLifecycleMethods(),
  "thread.updateTitle": {
    params: z.object({ threadId: z.string(), title: z.string() }),
    result: z.boolean(),
  },
  "thread.moveToProject": {
    params: threadMoveInputSchema(),
    result: threadMoveResultSchema(),
  },
  /** Reads what the move dialog shows. Null when the thread is not an open No project thread. */
  "thread.moveToProjectPreflight": threadMovePreflightMethod(),
  "thread.createProjectFromFolder": {
    params: CreateProjectFromFolderInputSchema(),
    result: CreateProjectFromFolderResultSchema(),
  },
  "thread.cancelProjectMove": {
    params: CancelProjectMoveInputSchema(),
    result: CancelProjectMoveResultSchema(),
  },
  "workspace.move.status": {
    params: WorkspaceMoveStatusInputSchema(),
    result: WorkspaceMoveFrameSchema().nullable(),
  },
  "thread.updateSettings": {
    params: z.object({
      threadId: z.string(),
      reasoningLevel: ReasoningLevelSchema.optional(),
      interactionMode: InteractionModeSchema.optional(),
      orchestrationMode: OrchestrationModeSchema.optional(),
      permissionMode: PermissionModeSchema.optional(),
      /** Boolean thinking toggle persisted on the thread. Honored only for Haiku-class models. Pass null to clear. */
      thinking: z.boolean().nullable().optional(),
      /**
       * Fast mode override. True = fast, false = standard, null clears so the thread
       * inherits the global default (`settings.provider.codex.fastMode`).
       */
      fastMode: z.boolean().nullable().optional(),
      /**
       * Devin native session mode persisted on the thread. Pass null to clear
       * back to the Devin CLI default (normal).
       */
      devinMode: DevinModeSchema.nullable().optional(),
      /**
       * Thread-scoped default open-in app id (ADR-0005 tier 1). Pass null to clear
       * the override so the thread inherits the global default.
       */
      defaultOpenInApp: z.string().nullable().optional(),
      /** Null restores the global merge completion preference. */
      autoCompleteOnMerge: z.boolean().nullable().optional(),
    }).refine(
      (data) =>
        data.reasoningLevel !== undefined ||
        data.interactionMode !== undefined ||
        data.orchestrationMode !== undefined ||
        data.permissionMode !== undefined ||
        data.thinking !== undefined ||
        data.fastMode !== undefined ||
        data.devinMode !== undefined ||
        data.defaultOpenInApp !== undefined ||
        data.autoCompleteOnMerge !== undefined,
      { message: "Must provide at least one setting to update" },
    ),
    result: z.boolean(),
  },
  "thread.listAttention": {
    params: z.object({}).strict(),
    result: z.array(ThreadAttentionSchema()),
  },
  "thread.acknowledgeSeen": {
    params: z.object({ threadId: z.string().min(1).max(256), throughSequence: z.number().int().nonnegative() }).strict(),
    result: AcknowledgeSeenResultSchema(),
  },
  /** Return the active open goal for a thread without starting provider work. */
  "thread.goal.get": {
    params: z.object({ threadId: z.string() }),
    result: GoalLookupResultSchema(),
  },
  /** Clear the active goal for a thread without sending a chat message. */
  "thread.goal.clear": {
    params: z.object({ threadId: z.string() }),
    result: GoalLookupResultSchema(),
  },
  "thread.syncPrs": {
    params: z.object({}).strict(),
    result: z.object({ checked: z.number().int().nonnegative() }).strict(),
  },
  /** Search threads across title, project, provider, branch, and worktree metadata. */
  "thread.search": {
    params: z.object({
      query: z.string().max(500),
      filters: z.object({
        status: z.array(z.string()).max(20).optional(),
        provider: z.array(z.string()).max(20).optional(),
      }).optional(),
      sort: z.object({
        field: z.enum(["updated_at", "created_at", "title"]),
        direction: z.enum(["asc", "desc"]),
      }).optional(),
      limit: z.number().int().positive().max(200).optional(),
    }),
    result: z.object({
      threads: z.array(threadResultSchema()),
      workspaces: z.array(z.object({
        id: z.string(),
        name: z.string(),
        path: z.string(),
      })),
    }),
  },
  "git.refs.list": {
    params: GitRefsListParamsSchema(),
    result: GitRefsListResultSchema(),
  },
  "git.searchCommits": {
    params: GitSearchCommitsParamsSchema(),
    result: GitSearchCommitsResultSchema(),
  },
  "git.currentBranch": {
    params: z.object({ workspaceId: z.string() }),
    result: z.string().nullable(),
  },
  "git.checkout": {
    params: z.object({ workspaceId: z.string(), branch: GitRefNameSchema }),
    result: z.void(),
  },
  "git.createBranch": {
    params: z.object({
      workspaceId: z.string(),
      threadId: z.string().optional(),
      name: GitBranchNameSchema,
    }),
    result: z.object({ branch: z.string() }),
  },
  "git.listWorktrees": {
    params: z.object({ workspaceId: z.string() }),
    result: z.array(WorktreeSchema()),
  },
  "git.getRemoteUrl": {
    params: z.object({
      workspaceId: z.string(),
      threadId: z.string().optional(),
    }),
    result: GitRemoteUrlSchema(),
  },
  "git.log": {
    params: z.object({
      workspaceId: z.string(),
      branch: GitRefNameSchema.optional(),
      baseBranch: GitRefNameSchema.optional(),
      limit: z.number().int().min(1).max(500).optional(),
      skip: z.number().int().min(0).optional(),
      includeStats: z.boolean().optional(),
      threadId: z.string().optional(),
    }),
    result: z.array(GitCommitSchema()),
  },
  "git.commitDiff": {
    params: z.object({
      /** Hide whitespace changes in Git diffs; omitted means false. */
      ignoreWhitespace: z.boolean().optional(),
      workspaceId: z.string(),
      sha: z.string(),
      filePath: z.string().optional(),
      maxLines: z.number().int().positive().optional(),
    }),
    result: z.string(),
  },
  "git.commitFiles": {
    params: z.object({
      workspaceId: z.string(),
      sha: z.string(),
    }),
    result: z.array(z.string()),
  },
  "git.workingTreeDiff": {
    params: z.object({
      /** Hide whitespace changes in Git diffs; omitted means false. */
      ignoreWhitespace: z.boolean().optional(),
      workspaceId: z.string(),
      staged: z.boolean(),
      untracked: z.boolean().optional(),
      filePath: z.string().optional(),
      previousPath: z.string().optional(),
      maxLines: z.number().int().positive().optional(),
      threadId: z.string().optional(),
    }),
    result: z.string(),
  },
  "git.fileAtRef": {
    params: z.object({
      workspaceId: z.string(),
      /** Revision to read; "" reads the staged index blob, "A...B" reads at the merge base. */
      ref: z.string(),
      filePath: z.string(),
      threadId: z.string().optional(),
    }),
    result: z.string(),
  },
  "git.branchDiff": {
    params: z.object({
      /** Hide whitespace changes in Git diffs; omitted means false. */
      ignoreWhitespace: z.boolean().optional(),
      workspaceId: z.string(),
      /** Base ref of the comparison; omit to use the detected default branch. */
      base: GitRefNameSchema.optional(),
      /** Target ref of the comparison; omit to use HEAD. */
      target: GitRefNameSchema.optional(),
      filePath: z.string().optional(),
      maxLines: z.number().int().positive().optional(),
      threadId: z.string().optional(),
    }),
    result: z.string(),
  },
  "git.branchComparison": {
    params: z.object({
      workspaceId: z.string(),
      threadId: z.string().optional(),
    }),
    result: BranchComparisonSchema(),
  },
  /** Probe repository state for Review availability and dirty defaults. */
  "git.reviewState": {
    params: z.object({
      workspaceId: z.string(),
      threadId: z.string().optional(),
    }),
    result: ReviewStateSchema(),
  },
  /** Resolve file metadata and totals for one Review comparison in one RPC. */
  "git.reviewComparison": {
    params: z.object({
      /** Hide whitespace changes in Git diffs; omitted means false. */
      ignoreWhitespace: z.boolean().optional(),
      workspaceId: z.string(),
      view: z.enum(["unstaged", "staged", "branch", "commit", "uncommitted"]),
      base: GitRefNameSchema.optional(),
      compare: GitRefNameSchema.optional(),
      sha: z.string().optional(),
      threadId: z.string().optional(),
    }),
    result: ReviewComparisonResultSchema(),
  },
  "agent.send": {
    params: SendMessageSchema() as z.ZodType<SendMessageInput>,
    result: z.void(),
  },
  /**
   * Waits for in-flight agent.send admissions with this messageId in this server
   * process to settle, then reports whether the thread holds that user message.
   * After a restart no admission is in flight, so the answer is final.
   */
  "agent.confirmMessage": {
    params: z.object({ threadId: z.string().min(1), messageId: z.string().uuid() }).strict(),
    result: z.object({ admitted: z.boolean() }).strict(),
  },
  /** Add a message to the running turn without stopping it. Replays with the same messageId never resend. */
  "agent.steer": {
    params: TurnSteerParamsSchema() as z.ZodType<TurnSteerParams>,
    result: TurnSteerResultSchema() as z.ZodType<TurnSteerResult>,
  },
  /** Every steer held because its delivery is unknown or its resend is queued. */
  "agent.listHeldSteers": {
    params: z.object({}).strict(),
    result: ListHeldSteersResultSchema() as z.ZodType<ListHeldSteersResult>,
  },
  /** Send again or remove one held steer. */
  "agent.settleUnknownSteer": {
    params: SettleUnknownSteerParamsSchema() as z.ZodType<SettleUnknownSteerParams>,
    result: SettleUnknownSteerResultSchema() as z.ZodType<SettleUnknownSteerResult>,
  },
  /** Retry an errored attempt on the thread's existing provider session. */
  "turn.retry": {
    params: TurnRetryParamsSchema(),
    result: TurnRetryResultSchema(),
  },
  "turn.resume.schedule": {
    params: TurnResumeScheduleParamsSchema(),
    result: ScheduledTurnResumeSchema(),
  },
  "turn.resume.unschedule": {
    params: TurnResumeUnscheduleParamsSchema(),
    result: z.void(),
  },
  /** Resume an interrupted attempt, natively when possible, otherwise from a seeded session. */
  "turn.resume": {
    params: TurnResumeParamsSchema(),
    result: TurnResumeResultSchema(),
  },
  "agent.createAndSend": {
    params: CreateAndSendSchema(),
    result: CreateAndSendResultSchema(),
  },
  /** Start an ordinary fix thread for the current failed startup action. */
  "startupFix.start": {
    params: StartupFixStartInputSchema(),
    result: StartupFixSchema(),
  },
  /** Stop the active fix belonging to this parent thread. */
  "startupFix.stop": {
    params: StartupFixStopInputSchema(),
    result: StartupFixSchema().nullable(),
  },
  /** Read fix relationships in either direction. */
  "startupFix.list": {
    params: StartupFixListInputSchema(),
    result: StartupFixListResultSchema(),
  },
  /** Get the authoritative startup snapshot for one client-generated startup ID. */
  "thread.startup.get": {
    params: ThreadStartupGetInputSchema(),
    result: ThreadStartupSchema().nullable(),
  },
  /** List authoritative startup snapshots for one workspace. */
  "thread.startup.list": {
    params: ThreadStartupListInputSchema(),
    result: ThreadStartupListResultSchema(),
  },
  /** Cancel startup and stop bound managed Project Setup before terminalization. */
  "thread.startup.cancel": {
    params: ThreadStartupCancelInputSchema(),
    result: ThreadStartupSchema(),
  },
  /** Resolve a blocked origin fetch before a thread exists. */
  "thread.startup.resolve": {
    params: ThreadStartupResolveInputSchema(),
    result: ThreadStartupSchema(),
  },
  /** Send a startup's saved first message again when its agent failed before admitting a turn. */
  "thread.startup.retryAgent": {
    params: ThreadStartupRetryAgentInputSchema(),
    result: ThreadStartupSchema(),
  },
  /** Record that the user saw a failed or interrupted startup. */
  "thread.startup.acknowledgeFailure": {
    params: ThreadStartupAcknowledgeFailureInputSchema(),
    result: ThreadStartupSchema().nullable(),
  },
  /** Create one external thread-control pairing and return its credential once. */
  "threadControl.pairing.create": {
    params: ExternalThreadControlPairingInputSchema,
    result: ExternalThreadControlPairingResultSchema,
  },
  /** Revoke an external thread-control pairing and all authority derived from it. */
  "threadControl.pairing.revoke": {
    params: z.object({ pairingId: z.string().trim().min(1).max(128) }).strict(),
    result: ExternalThreadControlPairingResultSchema,
  },
  /** Replace one pairing atomically, returning the successor credential once. */
  "threadControl.pairing.replace": {
    params: z.object({
      pairingId: z.string().trim().min(1).max(128),
      integrationId: z.string().trim().min(1).max(128),
      workspaceIds: z.array(z.string().trim().min(1).max(128)).max(100).default([]),
      scopes: z.array(ExternalThreadControlScopeSchema).max(11).default([]),
      callsPerMinute: z.number().int().positive().max(10_000).default(60),
      maxActiveThreads: z.number().int().positive().max(1_000).default(5),
    }).strict(),
    result: ExternalThreadControlPairingResultSchema,
  },
  "agent.stop": {
    params: z.object({ threadId: z.string() }),
    result: AgentStopResultSchema(),
  },
  "agent.retrySave": {
    params: z.object({ threadId: z.string().min(1).max(256) }).strict(),
    result: z.object({ retried: z.boolean() }).strict(),
  },
  "agent.activeCount": {
    params: z.object({}),
    result: z.number(),
  },
  "agent.listRunning": {
    params: z.object({}),
    result: z.array(TurnRuntimeSnapshotSchema()),
  },
  "push.subscribeThread": {
    params: z.object({ threadId: z.string() }),
    result: z.void(),
  },
  "push.unsubscribeThread": {
    params: z.object({ threadId: z.string() }),
    result: z.void(),
  },
  "push.setThreadSubscriptions": SetThreadSubscriptionsMethod,
  "agent.answerQuestions": {
    params: z.object({
      threadId: z.string(),
      answers: z.array(PlanAnswerSchema()),
      permissionMode: PermissionModeSchema.optional(),
      reasoningLevel: ReasoningLevelSchema.optional(),
      thinking: z.boolean().optional(),
    }),
    result: z.void(),
  },
  /**
   * Durably mark the latest plan-questions batch for a thread as
   * settled without submitting answers. Used by the wizard's `cancel`
   * action so the wizard does NOT re-appear on subsequent reloads /
   * thread switches.
   */
  "agent.dismissPlanQuestions": {
    params: z.object({ threadId: z.string() }),
    result: z.void(),
  },
  "plan.saveVersion": {
    params: PlanSaveVersionSchema(),
    result: PlanVersionSchema(),
  },
  "plan.implement": {
    params: PlanImplementSchema(),
    result: PlanImplementReceiptSchema(),
  },
  "plan.snapshot": {
    params: z.object({
      threadId: z.string(),
    }),
    result: PlanSnapshotSchema(),
  },
  "plan.comment.create": { params: PlanCommentCreateSchema(), result: PlanCommentSchema() },
  "plan.comment.update": { params: PlanCommentUpdateSchema(), result: PlanCommentSchema() },
  "plan.comment.setStatus": { params: PlanCommentSetStatusSchema(), result: PlanCommentSchema() },
  "plan.comment.delete": { params: PlanCommentDeleteSchema(), result: z.void() },
  "approval.respond": {
    params: z.object({
      requestId: z.string(),
      choiceId: z.string().min(1).max(200),
      note: z.string().trim().min(1).max(4_000).optional(),
      answers: ApprovalAnswersSchema().optional(),
    }),
    result: ApprovalRespondResultSchema(),
  },
  /** Lists pending approvals app-wide, or for one thread; the client hydrates from it on connect and reconnect. */
  "approval.listPending": {
    params: z.object({ threadId: z.string().optional() }),
    result: z.array(ApprovalRequestSchema()).max(500),
  },
  "message.list": {
    params: z.object({
      threadId: z.string(),
      limit: z.number().int().min(1).max(1000),
      before: z.number().int().optional(),
    }),
    result: messageListResultSchema(),
  },
  "conversation.page": {
    params: z.object({
      threadId: z.string(),
      limit: z.number().int().min(1).max(1000),
      before: z.number().int().optional(),
    }),
    result: ConversationPageSchema(),
  },
  /** Read the canonical descendant roster rooted at one owning parent thread. */
  "subagent.detail": { params: SubagentDetailRequestSchema(), result: SubagentDetailSchema() },
  "subagent.roster": {
    params: SubagentRosterRequestSchema(),
    result: SubagentRosterSchema(),
  },
  /** Stop one active canonical child without closing its provider session. */
  "agent.child.stop": {
    params: CanonicalSubagentStopRequestSchema() as z.ZodTypeAny,
    result: CanonicalSubagentStopResultSchema() as z.ZodTypeAny,
  },
  /** List background commands still running in this thread. */
  "backgroundCommand.list": {
    params: z.object({ threadId: z.string().min(1).max(256) }).strict(),
    result: z.array(BackgroundCommandSchema()),
  },
  /** Request a stop against the provider task recorded for this tool call. */
  "backgroundCommand.stop": {
    params: z.object({ threadId: z.string().min(1).max(256), toolCallId: z.string().min(1).max(512) }).strict(),
    result: z.enum(["stopped", "not-running"]),
  },
  "conversation.olderPage": {
    ...ConversationOlderPageMethod,
  },
  "conversation.newerPage": {
    ...ConversationNewerPageMethod,
  },
  "conversation.tail": {
    params: ConversationTailParamsSchema(),
    result: ConversationTailSchema(),
  },
  "file.list": {
    params: z.object({
      workspaceId: z.string(),
      threadId: z.string().optional(),
    }),
    result: WorkspaceFileListSchema(),
  },
  "file.changes": {
    params: z.object({ workspaceId: z.string(), threadId: z.string().optional() }),
    result: WorkspaceFileChangesSchema(),
  },
  "file.read": {
    params: z.object({
      workspaceId: z.string(),
      relativePath: z.string(),
      threadId: z.string().optional(),
      as: z.literal("text").optional(),
    }),
    result: FileReadResultSchema(),
  },
  "file.changedLines": {
    params: z.object({
      workspaceId: z.string(),
      relativePath: z.string(),
      threadId: z.string().optional(),
    }),
    result: FileChangedLinesSchema(),
  },
  "file.refresh": {
    params: z.object({
      workspaceId: z.string(),
      threadId: z.string().optional(),
    }),
    result: z.void(),
  },
  "thread.pullRequest.link": {
    params: ThreadPullRequestLinkParamsSchema(),
    result: ThreadPullRequestLinkResultSchema(),
  },
  "thread.pullRequest.unlink": {
    params: ThreadPullRequestUnlinkParamsSchema(),
    result: ThreadPullRequestUnlinkResultSchema(),
  },
  "thread.pullRequest.watch": {
    params: ThreadPullRequestWatchParamsSchema(),
    result: ThreadPullRequestWatchResultSchema(),
  },
  "thread.pullRequest.unwatch": {
    params: ThreadPullRequestUnlinkParamsSchema(),
    result: ThreadPullRequestWatchResultSchema(),
  },
  "github.branchPr": {
    params: z.object({ branch: z.string(), cwd: z.string() }),
    result: PrInfoSchema().nullable(),
  },
  "github.pullRequestTargets.list": {
    params: PullRequestTargetsListParamsSchema(),
    result: PullRequestTargetsListResultSchema(),
  },
  "pullRequest.capabilities": {
    params: PullRequestCapabilitiesRequestSchema(),
    result: PullRequestCapabilitiesResultSchema(),
  },
  "pullRequest.list": {
    params: PullRequestListRequestSchema(),
    result: PullRequestListResultSchema(),
  },
  "pullRequest.get": {
    params: PullRequestGetRequestSchema(),
    result: PullRequestGetResultSchema(),
  },
  "pullRequest.resolve": {
    params: PullRequestResolveRequestSchema(),
    result: PullRequestResolveResultSchema(),
  },
  "pullRequest.timeline": {
    params: PullRequestTimelineRequestSchema(),
    result: PullRequestTimelineResultSchema(),
  },
  "pullRequest.files": {
    params: PullRequestFilesRequestSchema(),
    result: PullRequestFilesResultSchema(),
  },
  "pullRequest.patch": {
    params: PullRequestPatchRequestSchema(),
    result: PullRequestPatchResultSchema(),
  },
  "pullRequest.commits": {
    params: PullRequestCommitsRequestSchema(),
    result: PullRequestCommitsResultSchema(),
  },
  "pullRequest.sinceReview": {
    params: PullRequestSinceReviewRequestSchema(),
    result: PullRequestSinceReviewResultSchema(),
  },
  "pullRequest.viewedFiles": {
    params: PullRequestViewedFilesRequestSchema(),
    result: PullRequestViewedFilesResultSchema(),
  },
  "pullRequest.setFileViewed": {
    params: PullRequestSetFileViewedRequestSchema(),
    result: PullRequestSetFileViewedResultSchema(),
  },
  "pullRequest.cancel": {
    params: PullRequestCancelRequestSchema(),
    result: PullRequestCancelResultSchema(),
  },
  "pullRequest.createReviewTask": {
    params: PullRequestCreateReviewTaskRequestSchema(),
    result: PullRequestCreateReviewTaskResultSchema(),
  },
  "pullRequest.reviewLink": {
    params: PullRequestReviewLinkRequestSchema(),
    result: PullRequestReviewLinkResultSchema(),
  },
  "pullRequest.postComment": {
    params: PullRequestPostCommentRequestSchema(),
    result: PullRequestPostCommentResultSchema(),
  },
  /** Binary upload: one frame of a file staged for the next comment. Answers on the upload's request id. */
  "pullRequest.stageAttachment": {
    params: PullRequestStageAttachmentRequestSchema(),
    result: PullRequestStageAttachmentResultSchema(),
  },
  "pullRequest.submitReview": {
    params: PullRequestSubmitReviewRequestSchema(),
    result: PullRequestSubmitReviewResultSchema(),
  },
  "pullRequest.setReadiness": {
    params: PullRequestSetReadinessRequestSchema(),
    result: PullRequestSetReadinessResultSchema(),
  },
  "pullRequest.close": {
    params: PullRequestCloseRequestSchema(),
    result: PullRequestCloseResultSchema(),
  },
  "pullRequest.reopen": {
    params: PullRequestReopenRequestSchema(),
    result: PullRequestReopenResultSchema(),
  },
  "pullRequest.setThreadResolved": {
    params: PullRequestSetThreadResolvedRequestSchema(),
    result: PullRequestSetThreadResolvedResultSchema(),
  },
  "pullRequest.replyToThread": {
    params: PullRequestReplyToThreadRequestSchema(),
    result: PullRequestReplyToThreadResultSchema(),
  },
  "pullRequest.merge": {
    params: PullRequestMergeRequestSchema(),
    result: PullRequestMergeResultSchema(),
  },
  "pullRequest.mergeStack": {
    params: PullRequestMergeStackRequestSchema(),
    result: PullRequestMergeStackResultSchema(),
  },
  "pullRequest.stacks": {
    params: PullRequestStacksRequestSchema(),
    result: PullRequestStacksResultSchema(),
  },
  "pullRequest.enableAutoMerge": {
    params: PullRequestEnableAutoMergeRequestSchema(),
    result: PullRequestEnableAutoMergeResultSchema(),
  },
  "pullRequest.disableAutoMerge": {
    params: PullRequestDisableAutoMergeRequestSchema(),
    result: PullRequestDisableAutoMergeResultSchema(),
  },
  "pullRequest.reviewerCandidates": {
    params: PullRequestCandidatesRequestSchema(),
    result: PullRequestReviewerCandidatesResultSchema(),
  },
  "pullRequest.labelCandidates": {
    params: PullRequestCandidatesRequestSchema(),
    result: PullRequestLabelCandidatesResultSchema(),
  },
  "pullRequest.requestReview": {
    params: PullRequestRequestReviewRequestSchema(),
    result: PullRequestRequestReviewResultSchema(),
  },
  "pullRequest.removeReviewRequest": {
    params: PullRequestRemoveReviewRequestRequestSchema(),
    result: PullRequestRemoveReviewRequestResultSchema(),
  },
  "pullRequest.addLabel": {
    params: PullRequestAddLabelRequestSchema(),
    result: PullRequestAddLabelResultSchema(),
  },
  "pullRequest.removeLabel": {
    params: PullRequestRemoveLabelRequestSchema(),
    result: PullRequestRemoveLabelResultSchema(),
  },
  "git.push": {
    params: z.object({
      workspaceId: z.string(),
      branch: GitRefNameSchema,
      /** Active thread lets linked Review tasks use their persisted explicit push target. */
      threadId: z.string().optional(),
    }),
    result: z.object({ success: z.boolean() }),
  },
  /** Generate a commit subject and body from the selected Review paths with the utility model. */
  "git.generateCommitMessage": {
    params: GitGenerateCommitMessageParamsSchema(),
    result: GitGenerateCommitMessageResultSchema(),
  },
  /** Commit the selected paths once per requestId, then optionally push the new SHA. */
  "git.commit": {
    params: GitCommitParamsSchema(),
    result: GitCommitResultSchema(),
  },
  "github.generatePrDraft": {
    params: z.object({
      workspaceId: z.string(),
      threadId: z.string(),
      baseBranch: z.string(),
    }),
    result: PrDraftSchema(),
  },
  "github.createPr": {
    params: z.object({
      workspaceId: z.string(),
      threadId: z.string(),
      title: z.string().max(256),
      body: z.string().max(65536),
      baseBranch: z.string(),
      isDraft: z.boolean().default(false),
    }),
    result: CreatePrResultSchema(),
  },
  "github.checkStatus": {
    params: z.object({
      threadId: z.string(),
      /** Bypass the watcher's staleness guard and read every link's checks live. */
      force: z.boolean().optional(),
    }),
    result: ThreadChecksSchema(),
  },
  "config.discover": {
    params: z.object({ workspacePath: z.string() }),
    result: z.record(z.unknown()),
  },
  /** Returns provider capabilities for one validated discovery context. */
  "provider.catalog": {
    params: ProviderCatalogRequestSchema(),
    result: ProviderCatalogSnapshotSchema(),
  },
  "terminal.capabilities": {
    params: z.object({}).strict(),
    result: TerminalBackendCapabilitiesSchema(),
  },
  ...terminalV1SessionMethods(),
  ...LegacyTerminalMethods(),
  "app.version": {
    params: z.object({}),
    result: z.string(),
  },
  /** Returns the build stage so every client labels the same data the server is using. */
  "app.stage": {
    params: z.object({}),
    result: BuildStageSchema(),
  },
  "toolCallRecord.list": {
    params: z.object({ messageId: z.string() }),
    result: toolCallRecordListResultSchema(),
  },
  "toolCallRecord.listByParent": {
    params: z.object({ parentToolCallId: z.string() }),
    result: toolCallRecordListResultSchema(),
  },
  /**
   * Single-source hydration for a thread's persisted narrative: returns one
   * chronologically-ordered list of entries (assistant message bodies, tool
   * calls, narration segments, hooks) interleaved by (sequence, sortOrder).
   * Replaces the race-prone `message.list` + `narrative.list` pair so reloaded
   * turns render in source order (Tool calls never precede the assistant body).
   */
  "turn.load": {
    params: z.object({ threadId: z.string(), range: TurnRangeSchema().optional() }),
    result: z.array(NarrativeEntrySchema()),
  },
  /** Replay the full persisted narrative (tools, thoughts, hooks) for an assistant message. */
  "narrative.list": {
    params: z.object({ messageId: z.string() }),
    result: ConversationNarrativeBatchSchema(),
  },
  "thread.getTasks": {
    params: z.object({ threadId: z.string() }),
    result: z
      .array(z.object({
        // Harness-assigned task id (Task* tool family). Optional so legacy
        // TodoWrite/update_plan tasks without an id still round-trip.
        id: z.string().optional(),
        content: z.string(),
        status: z.enum(["pending", "in_progress", "completed", "cancelled"]),
        // Present-continuous label shown while the task is in_progress.
        activeForm: z.string().optional(),
        group: z.string().optional(),
      }))
      .nullable(),
  },
  "turnDiff.listTurns": {
    params: z.object({ threadId: AgentThreadIdSchema }),
    result: z.array(ReviewTurnSchema()),
  },
  "turnDiff.getComparison": {
    params: z.object({
      /** Hide whitespace changes in Git diffs only; omitted means false. */
      ignoreWhitespace: z.boolean().optional(),
      threadId: AgentThreadIdSchema,
      includeLive: z.boolean().optional(),
      messageId: z.string().min(1).max(512).optional(),
    }),
    result: ReviewComparisonResultSchema(),
  },
  "turnDiff.getFileDiff": {
    params: z.object({
      threadId: AgentThreadIdSchema,
      comparisonId: z.string().min(1).max(TURN_DIFF_COMPARISON_ID_MAX_LENGTH),
      filePath: z.string().min(1).max(4096),
      /** Hide whitespace changes in Git diffs only; omitted means false. */
      ignoreWhitespace: z.boolean().optional(),
    }),
    result: ReviewFileDiffResultSchema(),
  },
  "turn.revert.preview": {
    params: z.object({ threadId: z.string().min(1).max(256), messageId: z.string().min(1).max(256), scope: TurnRevertScopeSchema() }),
    result: TurnRevertPreviewSchema(),
  },
  "turn.revert.apply": {
    params: z.object({ threadId: z.string().min(1).max(256), messageId: z.string().min(1).max(256), scope: TurnRevertScopeSchema(), previewToken: z.string().min(1).max(128), requestId: z.string().uuid() }),
    result: TurnRevertResultSchema(),
  },
  "turn.revert.undo": {
    params: z.object({ threadId: z.string().min(1).max(256), revertId: z.string().min(1).max(64), requestId: z.string().uuid() }),
    result: TurnRevertResultSchema(),
  },
  "snapshot.getDiff": {
    params: z.object({
      snapshotId: z.string(),
      filePath: z.string().optional(),
      maxLines: z.number().int().positive().optional(),
    }),
    result: ReviewFileDiffResultSchema(),
  },
  "snapshot.getDiffStats": {
    params: z.object({ snapshotId: z.string() }),
    result: z.union([z.array(DiffStatsSchema()), ReviewComparisonUnavailableSchema()]),
  },
  "snapshot.cleanup": {
    params: z.object({}),
    result: z.object({ removed: z.number() }),
  },
  "snapshot.listByThread": {
    params: z.object({ threadId: z.string() }),
    result: z.array(TurnSnapshotSchema()),
  },
  "snapshot.getCumulativeDiff": {
    params: z.object({
      /** Hide whitespace changes in Git diffs; omitted means false. */
      ignoreWhitespace: z.boolean().optional(),
      threadId: z.string(),
      filePath: z.string().optional(),
      maxLines: z.number().int().positive().optional(),
      /** Keep only whole turns whose latest attempt settled after this message sequence. */
      afterSequence: z.number().int().nonnegative().optional(),
    }),
    result: ReviewFileDiffResultSchema(),
  },
  "snapshot.getCumulativeDiffStats": {
    params: z.object({
      /** Hide whitespace changes in Git diffs; omitted means false. */
      ignoreWhitespace: z.boolean().optional(),
      threadId: z.string(),
      /** Keep only whole turns whose latest attempt settled after this message sequence. */
      afterSequence: z.number().int().nonnegative().optional(),
    }),
    result: ReviewComparisonResultSchema(),
  },
  "clipboard.saveFile": {
    params: z.object({
      /**
       * Base64-encoded file content. Optional when using binary WebSocket upload
       * (the payload arrives as a separate binary frame).
       */
      data: z.string().min(1).max(45_000_000).optional(),
      /** MIME type of the file (e.g. "application/pdf", "text/plain"). */
      mimeType: z.string().min(1).max(127),
      /** Display name for the file (e.g. "document.pdf"). No path separators allowed. */
      fileName: z
        .string()
        .min(1)
        .max(255)
        .refine(
          (v) => !/[/\\\0]/.test(v),
          "fileName must not contain path separators or null bytes",
        ),
    }),
    result: AttachmentMetaSchema(),
  },
  "attachments.stageDraft": {
    params: z.object({ threadId: z.string().min(1), attachment: AttachmentMetaSchema() }),
    result: StagedDraftImageSchema(),
  },
  "settings.get": {
    params: z.object({}),
    result: SettingsSchema(),
  },
  "settings.update": {
    params: PartialSettingsSchema(),
    result: SettingsSchema(),
  },
  "provider.listModels": {
    params: z.object({ providerId: ProviderIdSchema }),
    result: z.array(ProviderModelInfoSchema()),
  },
  /** Returns the provider-native mode ids this account advertises, or `null` when unknown. */
  "provider.listModes": {
    params: z.object({ providerId: ProviderIdSchema }),
    result: z.array(z.string()).nullable(),
  },
  "provider.getUsage": {
    params: z.object({ providerId: ProviderIdSchema }),
    result: ProviderUsageInfoSchema(),
  },
  "memory.setBackground": {
    params: z.object({ background: z.boolean() }),
    result: z.void(),
  },
  "providers.listAvailability": {
    params: z.object({}),
    result: z.array(ProviderAvailabilitySchema()),
  },
  /** Sign-in and rate-limit status for enabled providers. `force` skips the 10-minute cache. */
  "providers.listStatus": {
    params: z.object({ force: z.boolean().optional() }),
    result: z.array(ProviderStatusSchema()),
  },
  /** Updates the discovered npm-owned CLI and returns its refreshed status. */
  "providers.updateCli": {
    params: z.object({ providerId: ProviderIdSchema }),
    result: ProviderStatusSchema(),
  },
  "providers.acknowledgeModels": {
    params: z.object({ providerId: ProviderIdSchema }).strict(),
    result: z.void(),
  },
  /**
   * Read the latest handoff artifact for a child thread.
   * Returns null when no handoff exists for the given thread.
   */
  "handoff.readLatest": {
    params: z.object({ threadId: z.string() }),
    result: z.object({
      markdown: z.string(),
      meta: HandoffAuditMetadataSchema(),
    }).nullable(),
  },
  /** Generate a stateless one-line conversational recap from caller-supplied messages. */
  "recap.generate": {
    params: z.object({
      threadId: z.string(),
      messages: z.array(z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().max(RECAP_MAX_MESSAGE_CONTENT_CHARS),
      })).min(1).max(RECAP_MAX_MESSAGES),
      previousRecap: z.string().max(RECAP_MAX_PREVIOUS_RECAP_CHARS).nullable(),
    }),
    result: z.object({
      text: z.string(),
    }),
  },
}) satisfies Record<string, WsMethodDefinition>);

/** Union of production RPC method names; development replay methods have their own registry. */
export type WsMethodName = keyof ReturnType<typeof WS_METHODS>;
