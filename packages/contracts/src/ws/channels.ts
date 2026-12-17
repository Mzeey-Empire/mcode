import { z } from "zod";
import { ReplayGenerationSchema, ReplayStatusSchema } from "../models/replay.js";
import { TurnFileEvidenceEventSchema } from "../models/turn-file-evidence.js";
import { ThreadPullRequestSchema } from "../models/thread-pull-request.js";
import { TurnRevertedEventSchema } from "../models/turn-revert.js";
import { ThreadAttentionSchema } from "../models/thread-attention.js";
import { CanonicalAgentProgressFrameSchema } from "../models/canonical-agent-progress.js";
import { ThreadStatusSchema } from "../models/enums.js";
import { ThreadSchema } from "../models/thread.js";
import { ProviderIdSchema, SettingsSchema } from "../models/settings.js";
import { PlanQuestionSchema } from "../models/plan-questions.js";
import { PlanVersionSchema, PlanCommentSchema, PendingPlanImplementSchema } from "../models/plan.js";
import { LinkChecksSchema } from "../github.js";
import { ApprovalRequestSchema, ApprovalOutcomeSchema } from "../models/approval.js";
import { ProviderAvailabilitySchema } from "../providers/availability.js";
import { ProviderStatusSchema } from "../providers/provider-status.js";
import { lazySchema } from "../utils/lazySchema.js";
import { ThreadProviderSwitchedEventSchema } from "../models/message.js";
import { ThreadMovedToProjectEventSchema } from "./methods.js";
import { WorkspaceMoveFrameSchema } from "./workspace-move.js";
import { ThreadResumeScheduledSchema } from "../models/turn-recovery.js";
import { ProjectIconSchema } from "../models/project-icon.js";
import {
  BrowserAutomationHostDispatchTargetSchema,
  BrowserAutomationHostDispatchSchema,
  BrowserAutomationRequestSchema,
} from "../models/browser-automation.js";
import { TurnFileEffectSummarySchema } from "../models/file-effect.js";
import { TurnOutcomeSchema } from "../models/turn-outcome.js";
import { TurnSavingStatusSchema } from "../models/turn-runtime.js";
import { ProviderCatalogChangeSchema } from "../providers/capability-catalog.js";
import { ProviderModelInfoSchema } from "../providers/models.js";
import { WorkspaceEnvironmentActionRunSchema, WorkspaceEnvironmentLoopbackUrlSchema } from "../models/workspace-environment.js";
import { ThreadStartupSchema } from "../thread-startup.js";
import { StartupFixSchema } from "../startup-fix.js";
import { VisualPreviewRequestSchema } from "./visual-preview.js";

/** Maximum canonical semantic events published in one durable batch. */
export const CANONICAL_AGENT_EVENT_BATCH_MAX = 256;

/** Replay push schemas registered only by the development replay runtime. */
export const ReplayChannels = /* @__PURE__ */ lazySchema(() => ({
  "replay.status": ReplayStatusSchema(),
}));

/** Production push channel definitions keyed by channel name. */
export const WS_CHANNELS = {
  /** Directs an offscreen HTML render to a connected desktop host. */
  "visualPreview.request": VisualPreviewRequestSchema(),
  "thread.resumeScheduled": ThreadResumeScheduledSchema(),
  "thread.attention": ThreadAttentionSchema(),
  /** A replayed thread's push carries its replay generation, which the client must accept or it never reloads. */
  "backgroundCommand.changed": z.object({ threadId: z.string().min(1).max(256), replay: ReplayGenerationSchema().optional() }).strict(),
  /** Invalidates the owning parent's unified subagent roster. */
  "subagents.changed": z.object({
    threadId: z.string().min(1), epoch: z.string().min(1), revision: z.number().int().nonnegative(),
    replay: ReplayGenerationSchema().optional(),
  }).strict(),
  /** Directs browser creation to a host when no visible target exists yet. */
  "browserAutomation.bootstrap": z
    .object({
      hostId: z.string().min(1).max(256),
      generation: z.number().int().positive(),
      request: BrowserAutomationRequestSchema().refine(
        (request) => request.operation === "open",
        "Browser bootstrap only accepts open requests",
      ),
    })
    .strict(),
  /** Directs one scoped browser operation to a single registered renderer host. */
  "browserAutomation.request": z
    .object({
      hostId: z.string().min(1).max(256),
      generation: z.number().int().positive(),
      dispatch: BrowserAutomationHostDispatchSchema(),
    })
    .strict(),
  /** Directs cancellation of one in-flight browser operation to its renderer host. */
  "browserAutomation.cancel": z
    .object({
      hostId: z.string().min(1).max(256),
      generation: z.number().int().positive(),
      target: BrowserAutomationHostDispatchTargetSchema().optional(),
      requestId: z.string().min(1).max(256),
      sequence: z.number().int().nonnegative(),
      reason: z.enum(["deadline-exceeded", "client-disconnected", "provider-cancelled", "user-stopped"]),
    })
    .strict(),
  /** Settles every tab owned or claimed by one terminated provider session. */
  "browserAutomation.sessionRelease": z
    .object({
      hostId: z.string().min(1).max(256),
      generation: z.number().int().positive(),
      providerSessionId: z.string().min(1).max(256),
      reason: z.enum(["credential-revoked", "provider-session-ended"]),
    })
    .strict(),
  /** Accepted progress and acknowledged saved state share one ordered identity stream. */
  "agent.canonical": CanonicalAgentProgressFrameSchema(),
  "thread.status": z.object({
    threadId: z.string(),
    status: ThreadStatusSchema,
  }),
  /** Publishes a complete authoritative startup snapshot after each lifecycle change. */
  "thread.startup.updated": ThreadStartupSchema(),
  "startupFix.updated": StartupFixSchema(),
  /**
   * Publishes the latest retained result for one Project Action slot.
   *
   * `openPreview` is a one-time instruction, never part of the retained run, so reconnecting or
   * replaying state cannot reopen a tab.
   */
  "workspace.environment.action.updated": z.object({
    threadId: z.string().min(1).max(256),
    actionId: z.string().min(1).max(256),
    runId: z.string().min(1).max(256),
    run: WorkspaceEnvironmentActionRunSchema(),
    openPreview: z.object({ url: WorkspaceEnvironmentLoopbackUrlSchema() }).strict().optional(),
  }).strict(),
  /** Synchronizes durable user completion or reopen changes across clients. */
  "thread.lifecycleChanged": z.object({
    thread: ThreadSchema(),
    /** Present only when automatic completion on PR merge completed the thread. */
    completedBy: z.literal("auto").optional(),
  }),
  "thread.created": z.object({
    thread: ThreadSchema(),
  }),
  /** A thread's worktree path was saved after `thread.created`, or cleared (null). */
  "thread.worktreeChanged": z.object({
    threadId: z.string(),
    worktreePath: z.string().nullable(),
  }),
  /** A thread's persisted title changed. */
  "thread.titleChanged": z.object({ threadId: z.string(), title: z.string() }),
  "thread.activity": z.object({
    threadId: z.string(),
    at: z.string().datetime(),
  }),
  /** Removes a thread after successful automatic retention cleanup. */
  "thread.deleted": z.object({
    threadId: z.string(),
  }),
  "thread.pullRequests": z.object({
    threadId: z.string(),
    pullRequests: z.array(ThreadPullRequestSchema()),
  }),
  "thread.checksUpdated": z.object({
    threadId: z.string(),
    ...LinkChecksSchema().shape,
  }),
  /** Identity-wide invalidation from an existing pull request watcher observation. */
  "pullRequest.changed": lazySchema(() => z.object({
    owner: z.string().min(1), repository: z.string().min(1), repositoryNodeId: z.string().optional(),
    number: z.number().int().positive(), revision: z.number().int().nonnegative(),
    changed: z.array(z.enum(["detail", "checks", "comments", "timeline", "head"])),
  }))(),
  /** Emitted after the thread row's model (and active provider) are persisted for a send. */
  "thread.modelUpdated": z.object({
    threadId: z.string(),
    model: z.string(),
    provider: z.string(),
  }),
  /** Emitted once a provider switch commits, with the timeline marker it wrote. */
  "thread.providerSwitched": ThreadProviderSwitchedEventSchema(),
  "thread.movedToProject": ThreadMovedToProjectEventSchema(),
  /** Progress and outcome for a project creation, keyed by operation ID. */
  "workspace.move.progress": WorkspaceMoveFrameSchema(),
  "thread.checkoutChanged": lazySchema(() =>
    z.object({
      threadId: z.string(),
      workspaceId: z.string(),
      branch: z.string(),
      checkoutState: z.enum(["named", "branchless"]),
      baseBranch: z.string().nullable(),
      headSha: z.string().nullable(),
    }),
  )(),
  "files.changed": z.object({
    workspaceId: z.string(),
    threadId: z.string().optional(),
    changedPaths: z.array(z.string()).max(100).optional(),
    wholeWorkspace: z.boolean().optional(),
  }).strict(),
  "settings.changed": SettingsSchema(),
  /** Invalidates only providers backed by the shared filesystem catalog. */
  "skills.changed": z.object({
    providerIds: z.array(ProviderIdSchema).min(1).max(6),
  }).strict(),
  /** Identity-based catalog changes produced by a completed background refresh. */
  "provider.catalogChanged": ProviderCatalogChangeSchema(),
  /** Emitted when a model-cache refresh detects a changed list; replaces the client entry. */
  "provider.modelsChanged": z
    .object({
      providerId: ProviderIdSchema,
      models: z.array(ProviderModelInfoSchema()).max(512),
    })
    .strict(),
  /** Full-list broadcast of provider availability. Replaces the client cache. */
  "providers.availability": z.array(ProviderAvailabilitySchema()),
  /** One provider's status changed. Carries no threadId, so every client receives it. */
  "providers.statusChanged": ProviderStatusSchema(),
  "branch.changed": lazySchema(() =>
    z.object({ workspaceId: z.string(), branch: z.string().nullable() }),
  )(),
  "workspace.gitStatusChanged": lazySchema(() =>
    z.object({ workspaceId: z.string(), isGitRepo: z.boolean() }),
  )(),
  /** Sidebar project order changed on the server; clients should refresh `workspace.list`. */
  "workspace.orderChanged": z.object({}),
  /** A project's icon changed; replaces the client's entry for that workspace. */
  "workspace.iconChanged": lazySchema(() =>
    z.object({ workspaceId: z.string(), icon: ProjectIconSchema() }),
  )(),
  "turn.diffChanged": z.object({ threadId: z.string() }),
  "turn.reverted": TurnRevertedEventSchema(),
  "turn.persisted": lazySchema(() => z.object({
    threadId: z.string(),
    turnId: z.string().nullable().optional(),
    messageId: z.string().nullable(),
    settledMessage: z.object({ id: z.string(), sequence: z.number().int().nonnegative() }).nullable(),
    toolCallCount: z.number(),
    outcome: TurnOutcomeSchema.optional(),
    executionId: z.string().nullable().optional(),
  }))(),
  /** Reports whether live assistant text remains recoverable or needs explicit risk acceptance. */
  "turn.savingStatus": TurnSavingStatusSchema(),
  "turn.fileEvidence": TurnFileEvidenceEventSchema(),
  /** Live net file effects attributed to explicit agent mutation tools. */
  "turn.fileEffectsUpdated": z.object({
    threadId: z.string(),
    turnId: z.string(),
    summary: TurnFileEffectSummarySchema(),
  }),
  /** Emitted when the model proposes a batch of clarifying questions in plan mode. */
  "plan.questions": z.object({
    threadId: z.string(),
    questions: z.array(PlanQuestionSchema()),
  }),
  /**
   * Emitted after the user submits answers and the plan-questions answered
   * marker is committed. Lets multi-tab clients on the same thread hide the
   * wizard without a full reload. Carries the "submission" semantics so the
   * AnsweredSummary marker can play its one-shot echo on receipt.
   */
  "plan.answered": z.object({
    threadId: z.string(),
    assistantMessageId: z.string(),
  }),
  /**
   * Emitted when the user dismisses the wizard via cancel. Settles the batch
   * on the receiving client (same answered-set update as `plan.answered`)
   * but intentionally distinct so the celebratory echo animation does NOT
   * play on other tabs — the user did not submit, they cancelled.
   */
  "plan.dismissed": z.object({
    threadId: z.string(),
    assistantMessageId: z.string(),
  }),
  /** A captured, saved or transitioned plan version. */
  "plan.versionUpserted": z.object({
    threadId: z.string(),
    version: PlanVersionSchema(),
  }),
  /** Source plan reservation while Implement waits for Setup. */
  "plan.implementPending": z.object({
    threadId: z.string(), pending: PendingPlanImplementSchema().nullable(),
  }),
  /** Comment changes committed by saves, captures, edits or turn admission. */
  "plan.commentsChanged": z.object({
    threadId: z.string().min(1).max(256), upserted: z.array(PlanCommentSchema()), deletedIds: z.array(z.string().uuid()),
  }),
  /** A validated approval request awaiting a user decision. */
  "approval.requested": ApprovalRequestSchema(),
  /** Notification that an approval request has been settled. */
  "approval.resolved": z.object({
    requestId: z.string(),
    threadId: z.string(),
    outcome: ApprovalOutcomeSchema(),
  }),
  /** Emitted when a workspace is fully hard-deleted (all cleanup complete). */
  "workspace.deleted": z.object({ workspaceId: z.string() }),
  /** Emitted when a workspace deletion is permanently stuck after max retries. */
  "workspace.deleteFailed": z.object({
    workspaceId: z.string(),
    workspacePath: z.string(),
    reason: z.string(),
  }),
} as const;

/** Union of all push channel names. */
export type WsChannelName = keyof typeof WS_CHANNELS | keyof ReturnType<typeof ReplayChannels>;

/** Identity-wide invalidation emitted by existing pull request watchers. */
export type PullRequestChanged = z.infer<typeof WS_CHANNELS["pullRequest.changed"]>;
