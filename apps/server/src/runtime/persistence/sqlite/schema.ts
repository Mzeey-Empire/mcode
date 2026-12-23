/**
 * Drizzle ORM schema for the Mcode SQLite database (single source of truth).
 * Edit here and run `bun run db:generate` to emit SQL migrations.
 */

import type { ToolKind, ToolSubject } from "@mcode/contracts/models/tool-kind";
import { sql } from "drizzle-orm";
import { asc, desc } from "drizzle-orm";
import { type AnySQLiteColumn, check, index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { WorkspaceMovePhase, WorkspaceMoveResult } from "@mcode/contracts/ws/workspace-move";

const timestampDefault = sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;

/** Linked PR observations, owned by the pull-request link funnel. */
export const threadPullRequests = sqliteTable("thread_pull_requests", {
  threadId: text("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
  number: integer("number").notNull(),
  state: text("state", { enum: ["open", "draft", "merged", "closed", "unresolved"] }).notNull(),
  title: text("title"),
  url: text("url"),
  observedAt: text("observed_at").notNull(),
  repository: text("repository"),
  source: text("source", { enum: ["created", "review", "agent", "manual", "shell", "imported"] }),
  linkedAt: text("linked_at"),
  headRepository: text("head_repository"),
  headBranch: text("head_branch"),
  baseBranch: text("base_branch"),
  linkGeneration: integer("link_generation"),
  unlinking: integer("unlinking").notNull().default(0),
}, (table) => [
  primaryKey({ columns: [table.threadId, table.number] }),
  index("idx_thread_pull_requests_state").on(table.state, table.threadId),
]);

/** Monotonic link identities survive deletion and older builds' replacement writes. */
export const pullRequestLinkGeneration = sqliteTable("pull_request_link_generation", {
  id: integer("id").primaryKey(),
  generation: integer("generation").notNull().default(0),
});

/** Presence of the singleton row turns off legacy branch following and mirrors. */
export const pullRequestLinkCutover = sqliteTable("pull_request_link_cutover", {
  id: integer("id").primaryKey(),
});

/** Watch instances outlive their link snapshot and retain undelivered notices. */
export const pullRequestWatches = sqliteTable("pull_request_watches", {
  instance: text("instance").primaryKey(),
  threadId: text("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
  number: integer("number").notNull(),
  repository: text("repository").notNull(),
  until: text("until", { enum: ["checks", "merged"] }).notNull(),
  startedAt: text("started_at").notNull(),
  endedReason: text("ended_reason"),
  pendingNotices: text("pending_notices").notNull().default("[]"),
  noticeClaim: text("notice_claim"),
  baseline: text("baseline"),
});

export const workspaces = sqliteTable(
  "workspaces",
  {
    id: text("id").primaryKey().notNull(),
    name: text("name").notNull(),
    path: text("path").notNull().unique(),
    kind: text("kind", { enum: ["project", "no_project"] }).notNull().default("project"),
    providerConfig: text("provider_config").notNull().default("{}"),
    createdAt: text("created_at").notNull().default(timestampDefault),
    updatedAt: text("updated_at").notNull().default(timestampDefault),
    pinned: integer("pinned").notNull().default(0),
    lastOpenedAt: integer("last_opened_at"),
    sortOrder: integer("sort_order").notNull().default(0),
    isGitRepo: integer("is_git_repo").notNull().default(1),
    deletedAt: text("deleted_at"),
    iconPath: text("icon_path"),
    movedOutAt: text("moved_out_at"),
    retainUntil: text("retain_until"),
  },
  (table) => [
    index("idx_workspaces_sort_order").on(asc(table.sortOrder)),
    index("idx_workspaces_pinned_last_opened").on(
      desc(table.pinned),
      desc(table.lastOpenedAt),
    ),
  ],
);

/** Explicit workspace-only Terminal default-profile overrides. */
export const workspaceTerminalPreferences = sqliteTable("workspace_terminal_preferences", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .notNull()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  defaultProfileId: text("default_profile_id").notNull(),
  updatedAt: text("updated_at").notNull().default(timestampDefault),
});

/** Durable process identities used to reap hosted Terminal sessions after a crash. */
export const terminalCleanupLedger = sqliteTable("terminal_cleanup_ledger", {
  sessionId: text("session_id").primaryKey().notNull(),
  hostGeneration: text("host_generation").notNull(),
  rootPid: integer("root_pid").notNull(),
  processGroupId: text("process_group_id").notNull(),
  containment: text("containment", {
    enum: ["job-object", "process-group"],
  }).notNull(),
  createdAt: text("created_at").notNull().default(timestampDefault),
  updatedAt: text("updated_at").notNull().default(timestampDefault),
});

/** Server-only stable identities for registered worktrees in each workspace. */
export const workspaceWorktrees = sqliteTable(
  "workspace_worktrees",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    canonicalPath: text("canonical_path").notNull(),
    label: text("label").notNull(),
    branch: text("branch"),
    baseRef: text("base_ref"),
    managed: integer("managed").notNull().default(0),
    lastSeenAt: text("last_seen_at").notNull().default(timestampDefault),
    stale: integer("stale").notNull().default(0),
  },
  (table) => [
    uniqueIndex("idx_workspace_worktrees_path").on(table.workspaceId, table.canonicalPath),
    index("idx_workspace_worktrees_workspace").on(table.workspaceId, table.stale),
  ],
);

/** Keeps a move's planned Git checkout durable until the thread is rebound. */
export const threadMoveWorktrees = sqliteTable("thread_move_worktrees", {
  id: text("id").primaryKey().notNull(),
  threadId: text("thread_id").notNull(),
  workspaceId: text("workspace_id").notNull(),
  worktreePath: text("worktree_path").notNull(),
  branch: text("branch").notNull(),
  detachedCommit: text("detached_commit"),
  pathClaimed: integer("path_claimed", { mode: "boolean" }).notNull().default(false),
  state: text("state", { enum: ["provisioning", "checkout-created", "bound"] }).notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/** Records folder ownership and the last committed checkpoint across a server restart. */
export const workspaceMoves = sqliteTable("workspace_moves", {
  id: text("id").primaryKey().notNull(),
  workspaceId: text("workspace_id").notNull(),
  name: text("name").notNull(),
  sourcePath: text("source_path").notNull(),
  destinationPath: text("destination_path").notNull(),
  stagingPath: text("staging_path"),
  claimReleased: integer("claim_released", { mode: "boolean" }).notNull().default(false),
  copiedBytes: integer("copied_bytes"),
  totalBytes: integer("total_bytes"),
  sourceRetainUntil: text("source_retain_until"),
  tombstonePath: text("tombstone_path"),
  deleteStagingStarted: integer("delete_staging_started", { mode: "boolean" }).notNull().default(false),
  cleanupError: text("cleanup_error"),
  phase: text("phase").$type<WorkspaceMovePhase>().notNull(),
  revision: integer("revision").notNull(),
  result: text("result", { mode: "json" }).$type<WorkspaceMoveResult>(),
  cleanup: text("cleanup", { enum: ["done", "pending", "kept"] }).notNull(),
  error: text("error"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  completionSequence: integer("completion_sequence"),
}, (table) => [
  uniqueIndex("idx_workspace_moves_unfinished").on(table.workspaceId).where(sql`${table.phase} <> 'done'`),
]);

/** Copy evidence and root metadata live outside both folders. */
export const workspaceMoveManifests = sqliteTable("workspace_move_manifests", {
  moveId: text("move_id").primaryKey().notNull().references(() => workspaceMoves.id, { onDelete: "cascade" }),
  entries: text("entries", { mode: "json" }).notNull(),
});

export const threads = sqliteTable(
  "threads",
  {
    id: text("id").primaryKey().notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    status: text("status").notNull().default("active"),
    seenThroughSequence: integer("seen_through_sequence"),
    seenAt: text("seen_at"),
    lastTurnOutcome: text("last_turn_outcome"),
    lastTurnEndedAt: text("last_turn_ended_at"),
    lastActivityAt: text("last_activity_at"),
    lastTurnSequence: integer("last_turn_sequence"),
    mode: text("mode").notNull().default("direct"),
    worktreePath: text("worktree_path"),
    branch: text("branch").notNull(),
    checkoutState: text("checkout_state").notNull().default("named"),
    baseBranch: text("base_branch"),
    headSha: text("head_sha"),
    issueNumber: integer("issue_number"),
    prNumber: integer("pr_number"),
    prStatus: text("pr_status"),
    createdAt: text("created_at").notNull().default(timestampDefault),
    updatedAt: text("updated_at").notNull().default(timestampDefault),
    deletedAt: text("deleted_at"),
    userCompletedAt: text("user_completed_at"),
    autoCompleteOnMerge: integer("auto_complete_on_merge"),
    autoCompletePausedAt: text("auto_complete_paused_at"),
    autoCompleteHoldPullRequests: text("auto_complete_hold_pull_requests"),
    scheduledDeletionAt: text("scheduled_deletion_at"),
    cleanupState: text("cleanup_state"),
    cleanupReason: text("cleanup_reason"),
    model: text("model"),
    worktreeManaged: integer("worktree_managed").notNull().default(1),
    sdkSessionId: text("sdk_session_id"),
    relocationWorkspaceId: text("relocation_workspace_id"),
    relocationFreshSession: integer("relocation_fresh_session", { mode: "boolean" }),
    relocationNoteGeneration: integer("relocation_note_generation"),
    relocationNotePending: integer("relocation_note_pending", { mode: "boolean" }),
    relocationTurn: text("relocation_turn", { mode: "json" })
      .$type<{ executionId: string; freshSession: boolean; noteGeneration: number | null }>(),
    lastContextTokens: integer("last_context_tokens"),
    contextWindow: integer("context_window"),
    provider: text("provider").notNull().default("claude"),
    providersUsed: text("providers_used"),
    reasoningLevel: text("reasoning_level"),
    interactionMode: text("interaction_mode"),
    planPhase: text("plan_phase"),
    orchestrationMode: text("orchestration_mode"),
    permissionMode: text("permission_mode"),
    parentThreadId: text("parent_thread_id"),
    forkedFromMessageId: text("forked_from_message_id"),
    delegationCoordinatorThreadId: text("delegation_coordinator_thread_id").references((): AnySQLiteColumn => threads.id, { onDelete: "set null" }),
    delegationCreatorTurnId: text("delegation_creator_turn_id"),
    delegationCreatorToolCallId: text("delegation_creator_tool_call_id"),
    delegationCreationKind: text("delegation_creation_kind"),
    createdByIntegrationId: text("created_by_integration_id"),
    lastCompactSummary: text("last_compact_summary"),
    /** Devin-only: native session mode (normal|accept-edits|smart|bypass|plan). */
    devinMode: text("devin_mode"),
    // Stable and nightly share this database; removal needs a later contract migration.
    contextWindowMode: text("context_window_mode"),
    thinking: integer("thinking"),
    /**
     * 1 = Fast mode, 0 = standard, null = inherit the global default. Sent only to models that declare
     * `supportsFastMode`; Codex maps it to `serviceTier: priority`.
     */
    fastMode: integer("fast_mode"),
    /**
     * Legacy copy of `fast_mode` that builds before migration 0098 read. Stable and nightly share one
     * database, so every write sets both columns until the compatibility floor passes 0098, and the
     * 0098 triggers copy writes from older builds into `fast_mode`. Drop the triggers before the column.
     */
    codexFastMode: integer("codex_fast_mode"),
    /** Thread-scoped default open-in app id (ADR-0005 tier 1); null = no override. */
    defaultOpenInApp: text("default_open_in_app"),
    hasFileChanges: integer("has_file_changes").notNull().default(0),
    /** Provider notice session selected by the last provider.session.started boundary. */
    currentNoticeSessionId: text("current_notice_session_id"),
  },
  (table) => [
    index("idx_threads_workspace").on(table.workspaceId),
    index("idx_threads_workspace_deleted").on(table.workspaceId, table.deletedAt),
    index("idx_threads_workspace_completed").on(table.workspaceId, table.userCompletedAt),
    index("idx_threads_cleanup_due").on(table.cleanupState, table.scheduledDeletionAt),
    index("idx_threads_workspace_recency").on(table.workspaceId, desc(table.updatedAt)),
    index("idx_threads_status").on(table.status),
    index("idx_threads_parent_thread_id").on(table.parentThreadId),
    index("idx_threads_forked_from_message_id").on(table.forkedFromMessageId),
    index("idx_threads_delegation_coordinator").on(table.delegationCoordinatorThreadId),
    index("idx_threads_created_by_integration").on(table.createdByIntegrationId),
  ],
);

/** Background command calls a thread is waiting for. */
export const backgroundCommandAwaits = sqliteTable("background_command_awaits", {
  threadId: text("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
  toolCallId: text("tool_call_id").notNull(),
  awaitedAt: text("awaited_at").notNull(),
}, (table) => [primaryKey({ columns: [table.threadId, table.toolCallId] })]);

/** One user-authorized resume deadline per thread. */
export const turnResumeSchedules = sqliteTable("turn_resume_schedules", {
  threadId: text("thread_id").primaryKey().notNull().references(() => threads.id, { onDelete: "cascade" }),
  turnId: text("turn_id").notNull(),
  executionId: text("execution_id").notNull(),
  runAt: text("run_at").notNull(),
  createdAt: text("created_at").notNull(),
});

/**
 * One native provider session per provider that has run a thread. `last_seen_sequence` is the newest
 * message sequence that session has seen, so a later switch back can send only the missed delta.
 * `threads.sdk_session_id` stays the active provider's session and is mirrored here.
 */
export const threadProviderSessions = sqliteTable(
  "thread_provider_sessions",
  {
    threadId: text("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
    providerId: text("provider_id").notNull(),
    sessionId: text("session_id").notNull(),
    lastSeenSequence: integer("last_seen_sequence").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.threadId, table.providerId] })],
);

/** Server-owned startup lifecycle records that can exist before their thread. */
export const threadStartups = sqliteTable(
  "thread_startups",
  {
    startupId: text("startup_id").primaryKey().notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    state: text("state").notNull(),
    phase: text("phase").notNull(),
    stepsJson: text("steps_json").notNull(),
    transcriptJson: text("transcript_json").notNull(),
    cancellation: text("cancellation").notNull().default("none"),
    revision: integer("revision").notNull(),
    requestFingerprint: text("request_fingerprint"),
    threadId: text("thread_id").references(() => threads.id, { onDelete: "set null" }),
    errorJson: text("error_json"),
    blockJson: text("block_json"),
    failureSeenAt: text("failure_seen_at"),
    createdAt: text("created_at").notNull().default(timestampDefault),
    updatedAt: text("updated_at").notNull().default(timestampDefault),
  },
  (table) => [
    index("idx_thread_startups_workspace_updated").on(table.workspaceId, desc(table.updatedAt)),
    index("idx_thread_startups_state").on(table.state),
  ],
);

/** Retry receipts pin delegated launches before their startup or approval exists. */
export const delegatedTasks = sqliteTable("delegated_tasks", {
  taskId: text("task_id").primaryKey().notNull(),
  coordinatorThreadId: text("coordinator_thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
  clientRequestId: text("client_request_id").notNull(),
  inputFingerprint: text("input_fingerprint").notNull(),
  planJson: text("plan_json").notNull(),
  createdAt: integer("created_at").notNull(),
  noticeDelivered: text("notice_delivered"),
  noticeClaim: text("notice_claim"),
}, (table) => [uniqueIndex("idx_delegated_tasks_coordinator_request").on(table.coordinatorThreadId, table.clientRequestId)]);

/** Durable human approvals for protected delegated-thread creation mutations. */
export const threadControlApprovals = sqliteTable(
  "thread_control_approvals",
  {
    id: text("id").primaryKey().notNull(),
    threadId: text("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    prompt: text("prompt").notNull(),
    executionJson: text("execution_json").notNull(),
    placementJson: text("placement_json").notNull(),
    turnId: text("turn_id").notNull(),
    callerId: text("caller_id"),
    sourceThreadId: text("source_thread_id"),
    sourceTurnId: text("source_turn_id"),
    sourceProviderId: text("source_provider_id"),
    operation: text("operation").notNull().default("thread_create_batch"),
    operationPhase: text("operation_phase").notNull().default("pre_provision"),
    status: text("status").notNull().default("pending"),
    processingStartedAt: text("processing_started_at"),
    createdAt: text("created_at").notNull().default(timestampDefault),
    resolvedAt: text("resolved_at"),
  },
  (table) => [
    index("idx_thread_control_approvals_thread").on(table.threadId, table.status),
  ],
);

/** Bounded lifecycle records for thread-control operations. */
export const threadControlAudit = sqliteTable(
  "thread_control_audit",
  {
    id: text("id").primaryKey().notNull(),
    callerId: text("caller_id").notNull(),
    sourceThreadId: text("source_thread_id"),
    workspaceId: text("workspace_id"),
    threadId: text("thread_id"),
    operation: text("operation").notNull(),
    outcome: text("outcome").notNull(),
    createdAt: text("created_at").notNull().default(timestampDefault),
  },
  (table) => [index("idx_thread_control_audit_thread").on(table.threadId, table.createdAt)],
);

/** Durable credentials and server-owned policy for paired external MCP clients. */
export const externalThreadControlPairings = sqliteTable(
  "external_thread_control_pairings",
  {
    pairingId: text("pairing_id").primaryKey().notNull(),
    integrationId: text("integration_id").notNull(),
    credentialHash: text("credential_hash").notNull().unique(),
    workspaceIdsJson: text("workspace_ids_json").notNull().default("[]"),
    scopesJson: text("scopes_json").notNull().default("[]"),
    callsPerMinute: integer("calls_per_minute").notNull(),
    maxActiveThreads: integer("max_active_threads").notNull(),
    status: text("status").notNull().default("active"),
    authorityEpoch: integer("authority_epoch").notNull(),
    createdAt: text("created_at").notNull().default(timestampDefault),
    updatedAt: text("updated_at").notNull().default(timestampDefault),
    replacedByPairingId: text("replaced_by_pairing_id"),
    replacesPairingId: text("replaces_pairing_id"),
  },
  (table) => [
    index("idx_external_thread_control_pairings_integration").on(table.integrationId, table.status),
    uniqueIndex("idx_external_thread_control_active_integration").on(table.integrationId).where(sql`status = 'active'`),
  ],
);

/** Durable replay outcomes and reservations for external MCP deliveries. */
export const externalThreadControlDeliveries = sqliteTable(
  "external_thread_control_deliveries",
  {
    pairingId: text("pairing_id").notNull(),
    authorityEpoch: integer("authority_epoch").notNull(),
    deliveryId: text("delivery_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
    status: text("status").notNull().default("in_flight"),
    resultJson: text("result_json"),
    createdAt: text("created_at").notNull().default(timestampDefault),
    updatedAt: text("updated_at").notNull().default(timestampDefault),
    expiresAt: text("expires_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_external_thread_control_delivery_identity").on(
      table.pairingId,
      table.authorityEpoch,
      table.deliveryId,
    ),
    index("idx_external_thread_control_delivery_retention").on(table.pairingId, table.status, table.expiresAt),
  ],
);

export const pullRequestReviewLinks = sqliteTable(
  "pull_request_review_links",
  {
    worktreeId: text("worktree_id").primaryKey().notNull(),
    provider: text("provider").notNull(),
    repositoryNodeId: text("repository_node_id").notNull(),
    pullRequestNumber: integer("pull_request_number").notNull(),
    pullRequestUrl: text("pr_url").notNull(),
    pullRequestState: text("pr_state").notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    worktreePath: text("worktree_path").notNull(),
    worktreeManaged: integer("worktree_managed").notNull().default(1),
    headRepositoryNodeId: text("head_repository_node_id").notNull(),
    headRepositoryOwner: text("head_repository_owner").notNull(),
    headRepositoryName: text("head_repository_name").notNull(),
    headRef: text("head_ref").notNull(),
    headOid: text("head_oid").notNull(),
    localBranch: text("local_branch").notNull(),
    pushRemote: text("push_remote").notNull(),
    pushRef: text("push_ref").notNull(),
    managedRemoteName: text("managed_remote_name"),
    primaryThreadId: text("primary_thread_id").references(() => threads.id, {
      onDelete: "set null",
    }),
    createdAt: text("created_at").notNull().default(timestampDefault),
    updatedAt: text("updated_at").notNull().default(timestampDefault),
  },
  (table) => [
    uniqueIndex("idx_pull_request_review_links_identity").on(
      table.provider,
      table.repositoryNodeId,
      table.pullRequestNumber,
    ),
    uniqueIndex("idx_pull_request_review_links_primary_thread").on(
      table.primaryThreadId,
    ),
    index("idx_pull_request_review_links_workspace").on(table.workspaceId),
    index("idx_pull_request_review_links_worktree_path").on(table.worktreePath),
  ],
);

export const messages = sqliteTable(
  "messages",
  {
    id: text("id").primaryKey().notNull(),
    threadId: text("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    content: text("content").notNull(),
    toolCalls: text("tool_calls"),
    filesChanged: text("files_changed"),
    costUsd: real("cost_usd"),
    tokensUsed: integer("tokens_used"),
    timestamp: text("timestamp").notNull().default(timestampDefault),
    sequence: integer("sequence").notNull(),
    attachments: text("attachments"),
    previewAnnotations: text("preview_annotations"),
    mentions: text("mentions"),
    selectedTextComments: text("selected_text_comments"),
    replyToMessageId: text("reply_to_message_id").references((): AnySQLiteColumn => messages.id, { onDelete: "set null" }),
    quotedText: text("quoted_text"),
    /**
     * Model identifier active when this assistant message was produced
     * (e.g. "claude-opus-4-7", "cursor-agent", "gpt-4.1"). Nullable for
     * user messages and for assistant messages persisted before this column
     * existed — the UI falls back gracefully when absent.
     */
    model: text("model"),
    provider: text("provider"),
    originType: text("origin_type").notNull().default("legacy"),
    sourceThreadId: text("source_thread_id"),
    sourceTurnId: text("source_turn_id"),
    sourceProviderId: text("source_provider_id"),
    /** Exact source lineage retained for messages imported from legacy history. */
    legacyProvenance: text("legacy_provenance"),
    /** Full parent-agent lineage for materialized canonical messages. */
    parentAgentProvenance: text("parent_agent_provenance"),
    /**
     * When 1, this message is internal to mcode (e.g. a hidden handoff request
     * on a Cursor parent thread) and must not render in the chat UI. The
     * provider's session state still contains the message; mcode hides only
     * the user-visible rendering.
     */
    isInternal: integer("is_internal").notNull().default(0),
    /** Durable terminal outcome for the assistant message. */
    outcome: text("outcome"),
    /** Exact execution identity for retrying an interrupted or errored turn. */
    outcomeExecutionId: text("outcome_execution_id"),
    /** Bounded typed provider notice metadata for durable system messages. */
    systemNotice: text("system_notice"),
    providerSwitch: text("provider_switch"),
    threadMove: text("thread_move"),
    pullRequestWake: text("pull_request_wake"),
    actionStop: text("action_stop"),
    /** JSON HtmlVisual shown by a system message in the timeline. */
    visual: text("visual"),
  },
  (table) => [
    index("idx_messages_thread").on(table.threadId),
    index("idx_messages_sequence").on(table.threadId, table.sequence),
    index("idx_messages_thread_sequence_id").on(table.threadId, table.sequence, table.id),
    index("idx_messages_outcome_execution").on(table.outcomeExecutionId),
    index("idx_messages_notice_session_sequence").on(
      table.threadId,
      sql`json_extract(${table.systemNotice}, '$.sessionId')`,
      desc(table.sequence),
    ),
  ],
);

/** Durable automatic Setup gate for the first Turn in each managed New worktree. */
export const workspaceEnvironmentSetupGates = sqliteTable("workspace_environment_setup_gates", {
  threadId: text("thread_id").primaryKey().notNull().references(() => threads.id, { onDelete: "cascade" }),
  state: text("state").notNull(),
  attemptId: text("attempt_id"),
  createdAt: text("created_at").notNull().default(timestampDefault),
  updatedAt: text("updated_at").notNull().default(timestampDefault),
});

/** Immutable result rows for automatic Setup attempts. */
export const workspaceEnvironmentAutomaticSetupAttempts = sqliteTable(
  "workspace_environment_automatic_setup_attempts",
  {
    id: text("id").primaryKey().notNull(),
    threadId: text("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
    state: text("state").notNull(),
    reason: text("reason"),
    failedActionId: text("failed_action_id"),
    createdAt: text("created_at").notNull().default(timestampDefault),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
  },
  (table) => [index("idx_workspace_environment_automatic_setup_attempts_thread").on(table.threadId, desc(table.createdAt))],
);

/** Durable Turn payload and claim state while automatic Setup holds dispatch. */
export const workspaceEnvironmentQueuedTurns = sqliteTable(
  "workspace_environment_queued_turns",
  {
    id: text("id").primaryKey().notNull(),
    threadId: text("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
    messageId: text("message_id").notNull(),
    queuePosition: integer("queue_position").notNull().default(0),
    state: text("state").notNull(),
    submissionJson: text("submission_json").notNull(),
    createdAt: text("created_at").notNull().default(timestampDefault),
    releasedAt: text("released_at"),
    dispatchingAt: text("dispatching_at"),
    dispatchedAt: text("dispatched_at"),
  },
  (table) => [
    index("idx_workspace_environment_queued_turns_state").on(table.state, table.createdAt),
    index("idx_workspace_environment_queued_turns_thread_state_position").on(table.threadId, table.state, table.queuePosition),
  ],
);

/** System-local storage choice for one Project environment document. */
export const workspaceEnvironmentStorageSettings = sqliteTable("workspace_environment_storage_settings", {
  workspaceId: text("workspace_id").primaryKey().notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  storageMode: text("storage_mode").notNull(),
  updatedAt: text("updated_at").notNull().default(timestampDefault),
});

/** Content-bound approvals for shared Project Setup and Action commands. */
export const workspaceEnvironmentCommandApprovals = sqliteTable(
  "workspace_environment_command_approvals",
  {
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    commandId: text("command_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
    approvedAt: text("approved_at").notNull().default(timestampDefault),
  },
  (table) => [uniqueIndex("idx_workspace_environment_command_approvals_command").on(table.workspaceId, table.commandId)],
);

/** Latest retained Project Action result for each stable Thread and Action slot. */
export const projectActionRuns = sqliteTable(
  "project_action_runs",
  {
    threadId: text("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
    actionId: text("action_id").notNull(),
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    runId: text("run_id").notNull(),
    revision: integer("revision").notNull().default(0),
    terminalSessionId: text("terminal_session_id"),
    trigger: text("trigger").notNull().default("manual"),
    portJson: text("port_json"),
    actionName: text("action_name").notNull(),
    status: text("status").notNull(),
    snapshotJson: text("snapshot_json").notNull(),
    createdAt: text("created_at").notNull(),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
    exitCode: integer("exit_code"),
  },
  (table) => [
    uniqueIndex("idx_project_action_runs_slot").on(table.threadId, table.actionId),
    index("idx_project_action_runs_thread").on(table.threadId),
  ],
);

/** Durable links from failed startup actions to ordinary repair Threads. */
export const startupActionFixes = sqliteTable(
  "startup_action_fixes",
  {
    id: text("id").primaryKey().notNull(),
    parentThreadId: text("parent_thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
    fixThreadId: text("fix_thread_id").references(() => threads.id, { onDelete: "set null" }),
    clientRequestId: text("client_request_id").notNull(),
    target: text("target", { enum: ["setup", "action"] }).notNull(),
    actionId: text("action_id").notNull(),
    setupAttemptId: text("setup_attempt_id"),
    actionRunId: text("action_run_id"),
    state: text("state", { enum: ["running", "completed", "failed", "stopped"] }).notNull(),
    stopCause: text("stop_cause", { enum: ["user", "continued", "thread-deleted"] }),
    followUp: text("follow_up", { enum: ["pending", "done"] }),
    revision: integer("revision").notNull().default(0),
    createdAt: text("created_at").notNull().default(timestampDefault),
    endedAt: text("ended_at"),
  },
  (table) => [
    uniqueIndex("idx_startup_action_fixes_active").on(table.parentThreadId).where(sql`${table.state} = 'running'`),
    uniqueIndex("idx_startup_action_fixes_thread").on(table.fixThreadId),
    uniqueIndex("idx_startup_action_fixes_request").on(table.parentThreadId, table.clientRequestId),
    check("startup_action_fixes_state", sql`${table.state} IN ('running', 'completed', 'failed', 'stopped')`),
    check("startup_action_fixes_stop_cause", sql`${table.stopCause} IS NULL OR ${table.stopCause} IN ('user', 'continued', 'thread-deleted')`),
    check("startup_action_fixes_follow_up", sql`${table.followUp} IS NULL OR ${table.followUp} IN ('pending', 'done')`),
    check("startup_action_fixes_completed", sql`(${table.state} = 'completed') = (${table.followUp} IS NOT NULL)`),
    check("startup_action_fixes_running", sql`(${table.state} = 'running') = (${table.endedAt} IS NULL)`),
    check("startup_action_fixes_target", sql`(${table.target} = 'setup' AND ${table.setupAttemptId} IS NOT NULL AND ${table.actionRunId} IS NULL) OR (${table.target} = 'action' AND ${table.actionRunId} IS NOT NULL AND ${table.setupAttemptId} IS NULL)`),
  ],
);

export const toolCallRecords = sqliteTable(
  "tool_call_records",
  {
    id: text("id").primaryKey().notNull(),
    messageId: text("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    parentToolCallId: text("parent_tool_call_id"),
    toolName: text("tool_name").notNull(),
    kind: text("kind").$type<ToolKind>(),
    subject: text("subject", { mode: "json" }).$type<ToolSubject>(),
    displayName: text("display_name"),
    providerAgentKey: text("provider_agent_key"),
    subagentIdentityKey: text("subagent_identity_key"),
    subagentProviderName: text("subagent_provider_name"),
    subagentPrompt: text("subagent_prompt"),
    subagentType: text("subagent_type"),
    subagentAgentId: text("subagent_agent_id"),
    subagentDurationMs: integer("subagent_duration_ms"),
    model: text("model"),
    reasoningEffort: text("reasoning_effort"),
    inputSummary: text("input_summary").notNull().default(""),
    outputSummary: text("output_summary").notNull().default(""),
    outputTruncated: integer("output_truncated").notNull().default(0),
    outputTotalBytes: integer("output_total_bytes"),
    outputArtifactPath: text("output_artifact_path"),
    exitCode: integer("exit_code"),
    status: text("status").notNull().default("running"),
    phase: text("phase"),
    /** The provider kept this call running after its turn ended, so its end is not the turn's. */
    background: integer("background", { mode: "boolean" }).notNull().default(false),
    startedAt: text("started_at").notNull().default(timestampDefault),
    completedAt: text("completed_at"),
    sortOrder: integer("sort_order").notNull().default(0),
  },
  (table) => [
    index("idx_tool_call_records_message_sort_order_id").on(table.messageId, table.sortOrder, table.id),
    index("idx_tool_call_records_parent").on(table.parentToolCallId),
  ],
);

export const thoughtSegments = sqliteTable(
  "thought_segments",
  {
    id: text("id").primaryKey().notNull(),
    messageId: text("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    startedAt: text("started_at").notNull().default(timestampDefault),
    endedAt: text("ended_at"),
    sortOrder: integer("sort_order").notNull().default(0),
    /**
     * Non-zero when this segment is the assistant's final user-facing response
     * (set by the provider stream tag or the persistTurn suffix-match safeguard).
     * The client suppresses rendering these as ThoughtBlock rows to avoid
     * duplicating text that already appears in the assistant message body.
     */
    isFinalResponse: integer("is_final_response").notNull().default(0),
    /** Provider reasoning is never final-response text; rows written before this column read as narration. */
    kind: text("kind", { enum: ["narration", "reasoning"] }).notNull().default("narration"),
  },
  (table) => [
    index("idx_thought_segments_message_final_sort_order_id")
      .on(table.messageId, table.isFinalResponse, table.sortOrder, table.id),
    index("idx_thought_segments_final_message_sort_order_id")
      .on(table.messageId, table.sortOrder, table.id)
      .where(sql`${table.isFinalResponse} <> 0`),
  ],
);

/** Durable provider decisions sharing their assistant message's narrative order. */
export const approvalReceipts = sqliteTable("approval_receipts", {
  id: text("id").primaryKey().notNull(),
  messageId: text("message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
  toolCallId: text("tool_call_id"),
  kind: text("kind").notNull(),
  subjectLabel: text("subject_label").notNull(),
  outcome: text("outcome").notNull(),
  origin: text("origin"),
  decidedAt: text("decided_at").notNull().default(timestampDefault),
  sortOrder: integer("sort_order").notNull(),
}, (table) => [index("idx_approval_receipts_message_sort_order_id").on(table.messageId, table.sortOrder, table.id)]);

export const hookExecutions = sqliteTable(
  "hook_executions",
  {
    id: text("id").primaryKey().notNull(),
    messageId: text("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    hookName: text("hook_name").notNull(),
    toolName: text("tool_name"),
    phase: text("phase").notNull(),
    payload: text("payload").notNull().default("{}"),
    durationMs: integer("duration_ms"),
    didBlock: integer("did_block").notNull().default(0),
    startedAt: text("started_at").notNull().default(timestampDefault),
    endedAt: text("ended_at"),
    sortOrder: integer("sort_order").notNull().default(0),
  },
  (table) => [
    index("idx_hook_executions_message_sort_order_id").on(table.messageId, table.sortOrder, table.id),
  ],
);

/** Durable revert journal; raw pre and planned states precede every worktree write. */
export const turnReverts = sqliteTable("turn_reverts", {
  id: text("id").primaryKey().notNull(),
  requestId: text("request_id").notNull().unique(),
  requestParams: text("request_params").notNull(),
  threadId: text("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
  targetMessageId: text("target_message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
  fromMessageId: text("from_message_id").references(() => messages.id, { onDelete: "cascade" }),
  kind: text("kind", { enum: ["turn", "file", "undo"] }).notNull(),
  path: text("path"),
  undoesRevertId: text("undoes_revert_id").references((): AnySQLiteColumn => turnReverts.id, { onDelete: "set null" }),
  undoneByRevertId: text("undone_by_revert_id"),
  state: text("state", { enum: ["prepared", "committed", "rolled_back", "recovery_failed"] }).notNull(),
  files: text("files").notNull(),
  recoveryRef: text("recovery_ref"),
  failure: text("failure"),
  receiptMessageId: text("receipt_message_id").references(() => messages.id, { onDelete: "cascade" }),
  agentNotifiedAt: text("agent_notified_at"),
  createdAt: text("created_at").notNull().default(timestampDefault),
  updatedAt: text("updated_at").notNull().default(timestampDefault),
}, (table) => [
  index("idx_turn_reverts_thread").on(table.threadId, table.createdAt),
  index("idx_turn_reverts_target").on(table.targetMessageId),
  index("idx_turn_reverts_unfinished").on(table.state).where(sql`${table.state} IN ('prepared', 'recovery_failed')`),
]);

export const turnSnapshots = sqliteTable(
  "turn_snapshots",
  {
    id: text("id").primaryKey().notNull(),
    messageId: text("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    threadId: text("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    refBefore: text("ref_before").notNull(),
    refAfter: text("ref_after").notNull(),
    filesChanged: text("files_changed").notNull().default("[]"),
    fileEffects: text("file_effects").notNull().default('{"revision":0,"fileCount":0,"additions":0,"deletions":0,"effects":[]}'),
    worktreePath: text("worktree_path"),
    createdAt: text("created_at").notNull().default(timestampDefault),
  },
  (table) => [
    index("idx_turn_snapshots_message").on(table.messageId),
    index("idx_turn_snapshots_thread").on(table.threadId),
  ],
);

/**
 * The single identity row of this database file. Its id namespaces the Git refs that pin this
 * database's snapshots, so a copied or moved file mints a new id instead of sharing refs.
 */
export const storeIdentity = sqliteTable("store_identity", {
  storeId: text("store_id").notNull(),
  databasePath: text("database_path").notNull(),
  createdAt: text("created_at").notNull(),
  inheritedBefore: text("inherited_before"),
});

/** One settled native turn-diff record per assistant message. */
export const turnDiffSnapshots = sqliteTable(
  "turn_diff_snapshots",
  {
    id: text("id").primaryKey().notNull(),
    messageId: text("message_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
    threadId: text("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
    state: text("state").notNull(),
    source: text("source").notNull(),
    fidelity: text("fidelity").notNull(),
    patch: text("patch"),
    revision: integer("revision"),
    createdAt: text("created_at").notNull().default(timestampDefault),
  },
  (table) => [
    uniqueIndex("idx_turn_diff_snapshots_message").on(table.messageId),
    index("idx_turn_diff_snapshots_thread").on(table.threadId),
  ],
);

/** Canonical runtime-neutral thread records. */
export const canonicalAgentThreads = sqliteTable(
  "canonical_agent_threads",
  {
    id: text("id").primaryKey().notNull().references(() => threads.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    parentThreadId: text("parent_thread_id"),
    rootThreadId: text("root_thread_id").notNull(),
    owningParentThreadId: text("owning_parent_thread_id"),
    providerId: text("provider_id").notNull(),
    providerIdentitiesJson: text("provider_identities_json").notNull().default("[]"),
    activityState: text("activity_state").notNull(),
    conversationRevision: integer("conversation_revision").notNull().default(0),
    rosterRevision: integer("roster_revision").notNull().default(0),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_canonical_agent_threads_workspace").on(table.workspaceId),
    index("idx_canonical_agent_threads_root").on(table.rootThreadId),
  ],
);

/** Canonical execution-round records. */
export const canonicalAgentTurns = sqliteTable(
  "canonical_agent_turns",
  {
    id: text("id").primaryKey().notNull(),
    threadId: text("thread_id").notNull().references(() => canonicalAgentThreads.id, { onDelete: "cascade" }),
    executionId: text("execution_id").notNull(),
    attemptOf: text("attempt_of"),
    status: text("status").notNull(),
    triggerJson: text("trigger_json").notNull(),
    permissionMode: text("permission_mode").notNull(),
    approvalReviewMode: text("approval_review_mode").notNull().default("manual"),
    approvalReviewReason: text("approval_review_reason").notNull().default("manual-requested"),
    providerIdentitiesJson: text("provider_identities_json").notNull().default("[]"),
    startedAt: text("started_at"),
    providerStartedAt: text("provider_started_at"),
    endedAt: text("ended_at"),
    endingJson: text("ending_json"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_canonical_agent_turns_execution").on(table.executionId),
    index("idx_canonical_agent_turns_attempt_of").on(table.attemptOf),
    index("idx_canonical_agent_turns_thread").on(table.threadId, table.createdAt),
  ],
);

/** Canonical semantic items stored once under their owning turn. */
export const canonicalAgentItems = sqliteTable(
  "canonical_agent_items",
  {
    id: text("id").primaryKey().notNull(),
    threadId: text("thread_id").notNull().references(() => canonicalAgentThreads.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull().references(() => canonicalAgentTurns.id, { onDelete: "cascade" }),
    parentItemId: text("parent_item_id"),
    kind: text("kind").notNull(),
    providerIdentitiesJson: text("provider_identities_json").notNull().default("[]"),
    payloadJson: text("payload_json").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_canonical_agent_items_turn").on(table.turnId, table.createdAt),
    index("idx_canonical_agent_items_turn_kind").on(table.turnId, table.kind, table.createdAt),
    index("idx_canonical_agent_items_thread").on(table.threadId, table.createdAt),
    index("idx_canonical_agent_items_thread_message").on(
      table.threadId,
      sql`json_extract(${table.payloadJson}, '$.message.id')`,
      table.createdAt,
    ).where(sql`json_valid(${table.payloadJson}) AND json_extract(${table.payloadJson}, '$.projection') = 'message'`),
    index("idx_canonical_agent_items_created_id").on(table.createdAt, table.id),
  ],
);

/**
 * Streamed text appended to a canonical item since its row was last written whole.
 * Rows are only inserted, so a delta costs O(delta) on disk; a whole write of the item
 * folds them into its row and deletes them. `text_json` holds `JSON.stringify(text)`,
 * because bun:sqlite turns a lone surrogate bound as TEXT into U+FFFD and a delta can
 * split a surrogate pair. The migration declares the table WITHOUT ROWID.
 */
export const canonicalAgentItemContentAppends = sqliteTable(
  "canonical_agent_item_content_appends",
  {
    itemId: text("item_id").notNull().references(() => canonicalAgentItems.id, { onDelete: "cascade" }),
    offset: integer("offset").notNull(),
    textJson: text("text_json").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.itemId, table.offset] })],
);

/** Resumable startup materialization position for canonical conversation items. */
export const conversationDisplayMaterializationState = sqliteTable(
  "conversation_display_materialization_state",
  {
    id: integer("id").primaryKey().notNull(),
    lastSourceCreatedAt: text("last_source_created_at"),
    lastSourceId: text("last_source_id"),
    completedVersion: integer("completed").notNull().default(0),
    updatedAt: text("updated_at").notNull().default(timestampDefault),
  },
);

/** Canonical-to-display identities keep child materialization idempotent without copying content. */
export const canonicalConversationDisplayMappings = sqliteTable(
  "canonical_conversation_display_mappings",
  {
    sourceItemId: text("source_item_id")
      .primaryKey()
      .notNull()
      .references(() => canonicalAgentItems.id, { onDelete: "cascade" }),
    targetKind: text("target_kind").notNull(),
    targetId: text("target_id").notNull(),
    sourceUpdatedAt: text("source_updated_at").notNull(),
    createdAt: text("created_at").notNull().default(timestampDefault),
    updatedAt: text("updated_at").notNull().default(timestampDefault),
  },
  (table) => [
    index("idx_canonical_conversation_display_mappings_target").on(table.targetKind, table.targetId),
  ],
);

/** Canonical directional collaboration-delivery records. */
export const canonicalCollaborationActions = sqliteTable(
  "canonical_collaboration_actions",
  {
    id: text("id").primaryKey().notNull(),
    kind: text("kind").notNull(),
    sourceThreadId: text("source_thread_id").notNull(),
    sourceTurnId: text("source_turn_id").notNull(),
    sourceItemId: text("source_item_id").notNull(),
    targetThreadId: text("target_thread_id").notNull(),
    targetTurnId: text("target_turn_id"),
    status: text("status").notNull(),
    deliveryUnknown: integer("delivery_unknown").notNull().default(0),
    message: text("message"),
    providerIdentitiesJson: text("provider_identities_json").notNull().default("[]"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_canonical_collaboration_source").on(table.sourceThreadId, table.createdAt),
    index("idx_canonical_collaboration_target").on(table.targetThreadId, table.createdAt),
  ],
);

/** Accepted canonical events with independent accepted and durable ordering. */
export const canonicalAgentEvents = sqliteTable(
  "canonical_agent_events",
  {
    eventId: text("event_id").primaryKey().notNull(),
    threadId: text("thread_id").notNull().references(() => canonicalAgentThreads.id, { onDelete: "cascade" }),
    turnId: text("turn_id"),
    executionId: text("execution_id").notNull(),
    acceptedSequence: integer("accepted_sequence").notNull(),
    durableRevision: integer("durable_revision").notNull(),
    rosterRevision: integer("roster_revision"),
    envelopeJson: text("envelope_json").notNull(),
    acceptedAt: text("accepted_at").notNull(),
    persistedAt: text("persisted_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_canonical_agent_events_execution_sequence").on(table.executionId, table.acceptedSequence),
    index("idx_canonical_agent_events_thread_revision").on(table.threadId, table.durableRevision),
  ],
);

/** Writer receipts survive a lost worker reply and follow their canonical turn on deletion. */
export const canonicalWriterOperationReceipts = sqliteTable(
  "canonical_writer_operation_receipts",
  {
    executionId: text("execution_id").notNull()
      .references(() => canonicalAgentTurns.executionId, { onDelete: "cascade" }),
    operationId: text("operation_id").notNull(),
    kind: text("kind").notNull(),
    inputHash: text("input_hash").notNull(),
    receiptJson: text("receipt_json").notNull(),
    createdAt: text("created_at").notNull().default(timestampDefault),
  },
  (table) => [primaryKey({ columns: [table.executionId, table.operationId] })],
);

/** Thread-owned receipts replay publications without inventing a canonical turn. */
export const canonicalWriterThreadOperationReceipts = sqliteTable(
  "canonical_writer_thread_operation_receipts",
  {
    executionId: text("execution_id").notNull(),
    threadId: text("thread_id").notNull().references(() => canonicalAgentThreads.id, { onDelete: "cascade" }),
    operationId: text("operation_id").notNull(),
    kind: text("kind").notNull(),
    inputHash: text("input_hash").notNull(),
    receiptJson: text("receipt_json").notNull(),
    createdAt: text("created_at").notNull().default(timestampDefault),
  },
  (table) => [
    primaryKey({ columns: [table.executionId, table.operationId] }),
    index("idx_canonical_writer_thread_receipts_thread").on(table.threadId),
    check("canonical_writer_thread_receipts_append_only", sql`${table.kind} = 'append-accepted'`),
  ],
);

/** Monotonic live publication identity survives execution changes and receipt pruning. */
export const canonicalWriterLivePublicationHeads = sqliteTable(
  "canonical_writer_live_publication_heads",
  {
    threadId: text("thread_id").primaryKey().notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    lastSequence: integer("last_sequence").notNull(),
  },
);

/** Durable accepted and committed progress for one canonical execution. */
export const canonicalAgentIngestCheckpoints = sqliteTable(
  "canonical_agent_ingest_checkpoints",
  {
    executionId: text("execution_id").primaryKey().notNull(),
    threadId: text("thread_id").notNull().references(() => canonicalAgentThreads.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull().references(() => canonicalAgentTurns.id, { onDelete: "cascade" }),
    lastAcceptedSequence: integer("last_accepted_sequence").notNull(),
    lastDurableSequence: integer("last_durable_sequence").notNull(),
    nativeCursorJson: text("native_cursor_json"),
    phase: text("phase").notNull(),
    terminalOutcome: text("terminal_outcome"),
    error: text("error"),
    recoveryIncidentId: text("recovery_incident_id"),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_canonical_agent_checkpoints_thread").on(table.threadId, table.updatedAt),
    index("idx_canonical_agent_checkpoints_turn_terminal").on(table.turnId, table.terminalOutcome),
    index("idx_canonical_agent_checkpoints_recovery_incident").on(table.recoveryIncidentId, table.updatedAt),
  ],
);

/** Durable file observation owned by a dispatched execution, including turns without a reply. */
export const turnFileEvidence = sqliteTable("turn_file_evidence", {
  executionId: text("execution_id").primaryKey().notNull().references(() => canonicalAgentIngestCheckpoints.executionId, { onDelete: "cascade" }),
  threadId: text("thread_id").notNull(),
  turnId: text("turn_id").notNull(),
  state: text("state").notNull(),
  evidenceJson: text("evidence_json").notNull(),
  recordedAt: text("recorded_at").notNull(),
}, (table) => [index("idx_turn_file_evidence_thread").on(table.threadId)]);

/** Temporary durable text headers for unfinished parent assistant responses. */
export const parentAssistantTextCheckpoints = sqliteTable(
  "parent_assistant_text_checkpoints",
  {
    executionId: text("execution_id").primaryKey().notNull(),
    threadId: text("thread_id").notNull().references(() => canonicalAgentThreads.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull().references(() => canonicalAgentTurns.id, { onDelete: "cascade" }),
    lastSequence: integer("last_sequence").notNull(),
    retainedBytes: integer("retained_bytes").notNull(),
    retainedChunks: integer("retained_chunks").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("idx_parent_assistant_text_checkpoints_thread").on(table.threadId, table.updatedAt)],
);

/** Append-only durable text chunks for unfinished parent assistant responses. */
export const parentAssistantTextCheckpointChunks = sqliteTable(
  "parent_assistant_text_checkpoint_chunks",
  {
    executionId: text("execution_id")
      .notNull()
      .references(() => parentAssistantTextCheckpoints.executionId, { onDelete: "cascade" }),
    firstSequence: integer("first_sequence").notNull(),
    lastSequence: integer("last_sequence").notNull(),
    text: text("text").notNull(),
    byteLength: integer("byte_length").notNull(),
  },
  (table) => [
    uniqueIndex("idx_parent_assistant_text_checkpoint_chunks_sequence").on(
      table.executionId,
      table.firstSequence,
    ),
  ],
);

/** Durable cursor for the bounded legacy parent-conversation migration. */
export const canonicalLegacyMigrationCheckpoints = sqliteTable(
  "canonical_legacy_migration_checkpoints",
  {
    version: integer("version").primaryKey().notNull(),
    status: text("status").notNull().default("pending"),
    migratedMessages: integer("migrated_messages").notNull().default(0),
    ambiguousMessages: integer("ambiguous_messages").notNull().default(0),
    updatedAt: text("updated_at").notNull().default(timestampDefault),
    completedAt: text("completed_at"),
  },
);

/** Source-to-canonical provenance for each retained legacy message row. */
export const canonicalLegacyMessageProvenance = sqliteTable(
  "canonical_legacy_message_provenance",
  {
    messageId: text("message_id")
      .primaryKey()
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    migrationVersion: integer("migration_version").notNull(),
    mappingStatus: text("mapping_status").notNull(),
    canonicalThreadId: text("canonical_thread_id"),
    canonicalTurnId: text("canonical_turn_id"),
    canonicalItemId: text("canonical_item_id"),
    reason: text("reason"),
    createdAt: text("created_at").notNull().default(timestampDefault),
  },
  (table) => [
    index("idx_canonical_legacy_message_mapping").on(
      table.mappingStatus,
      table.messageId,
    ),
  ],
);

export const threadTasks = sqliteTable("thread_tasks", {
  threadId: text("thread_id")
    .primaryKey()
    .notNull()
    .references(() => threads.id, { onDelete: "cascade" }),
  tasksJson: text("tasks_json").notNull(),
  updatedAt: text("updated_at").notNull().default(timestampDefault),
});

export const cleanupJobs = sqliteTable(
  "cleanup_jobs",
  {
    id: text("id").primaryKey().notNull(),
    threadId: text("thread_id").notNull().unique(),
    workspacePath: text("workspace_path").notNull(),
    worktreePath: text("worktree_path"),
    branch: text("branch"),
    kind: text("kind").notNull().default("explicit"),
    attempts: integer("attempts").notNull().default(0),
    nextRetryAt: integer("next_retry_at").notNull().default(0),
    lastError: text("last_error"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_cleanup_jobs_retry").on(
      table.nextRetryAt,
      table.attempts,
      table.createdAt,
    ),
  ],
);

export const providerModelCache = sqliteTable("provider_model_cache", {
  providerId: text("provider_id").primaryKey().notNull(),
  modelsJson: text("models_json").notNull(),
  fetchedAt: text("fetched_at").notNull().default(timestampDefault),
  modelCount: integer("model_count").notNull().default(0),
});

/** Durable model discovery and acknowledgement history, independent of cache invalidation. */
export const providerModelSightings = sqliteTable("provider_model_sightings", {
  providerId: text("provider_id").notNull(),
  modelId: text("model_id").notNull(),
  firstSeenAt: text("first_seen_at").notNull(),
  acknowledgedAt: text("acknowledged_at"),
}, (table) => [primaryKey({ columns: [table.providerId, table.modelId] })]);

/** Last known provider catalog snapshots, isolated by provider and realized context. */
export const providerCatalogSnapshots = sqliteTable(
  "provider_catalog_snapshots",
  {
    contextKey: text("context_key").primaryKey().notNull(),
    providerId: text("provider_id").notNull(),
    workspaceId: text("workspace_id")
      .references(() => workspaces.id, { onDelete: "cascade" }),
    cwd: text("cwd"),
    snapshotJson: text("snapshot_json").notNull(),
    updatedAt: text("updated_at").notNull().default(timestampDefault),
  },
  (table) => [
    index("idx_provider_catalog_snapshots_workspace").on(table.workspaceId),
    index("idx_provider_catalog_snapshots_provider").on(table.providerId),
  ],
);

/** Version-owned comments retain their sent identity after message compaction. */
export const planComments = sqliteTable("plan_comments", {
  id: text("id").primaryKey().notNull(),
  threadId: text("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
  versionId: text("version_id").notNull().references(() => plans.id, { onDelete: "cascade" }),
  body: text("body").notNull(),
  anchorJson: text("anchor_json").notNull(),
  status: text("status").notNull(),
  sentMessageId: text("sent_message_id"),
  carriedFromCommentId: text("carried_from_comment_id"),
  createdAt: text("created_at").notNull().default(timestampDefault),
  updatedAt: text("updated_at").notNull().default(timestampDefault),
  resolvedAt: text("resolved_at"),
}, table => [index("idx_plan_comments_version_status").on(table.versionId, table.status)]);

export const planQuestionAnswers = sqliteTable(
  "plan_question_answers",
  {
    id: text("id").primaryKey().notNull(),
    assistantMessageId: text("assistant_message_id")
      .unique()
      .references(() => messages.id, { onDelete: "cascade" }),
    threadId: text("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    answeredAt: text("answered_at").notNull().default(timestampDefault),
    nativeBatchJson: text("native_batch_json"),
    status: text("status").notNull().default("answered"),
  },
  (table) => [
    index("idx_plan_question_answers_thread_answered_at").on(table.threadId, table.answeredAt),
  ],
);

/** Durable Implement snapshot and its atomic turn-admission outcome. */
export const planImplementRequests = sqliteTable("plan_implement_requests", {
  requestId: text("request_id").primaryKey().notNull(),
  sourceThreadId: text("source_thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
  fingerprint: text("fingerprint").notNull(),
  versionId: text("version_id").notNull(),
  version: integer("version").notNull(),
  revision: integer("revision").notNull(),
  title: text("title").notNull(),
  wireText: text("wire_text").notNull(),
  target: text("target").notNull(),
  sourceCommit: text("source_commit"),
  targetThreadId: text("target_thread_id"),
  startupId: text("startup_id"),
  messageId: text("message_id").notNull(),
  status: text("status").notNull(),
  failureCode: text("failure_code"),
  nativePlanFileJson: text("native_plan_file_json"),
  turnId: text("turn_id"),
  executionId: text("execution_id"),
  createdAt: text("created_at").notNull().default(timestampDefault),
  updatedAt: text("updated_at").notNull().default(timestampDefault),
}, table => [
  uniqueIndex("idx_plan_implement_preparing_thread").on(table.sourceThreadId).where(sql`${table.status} = 'preparing'`),
]);

export const plans = sqliteTable(
  "plans",
  {
    id: text("id").primaryKey().notNull(),
    threadId: text("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    messageId: text("message_id")
      .references(() => messages.id, { onDelete: "cascade" }),
    version: integer("version").notNull().default(1),
    title: text("title").notNull(),
    contentMd: text("content_md").notNull(),
    author: text("author").notNull(),
    providerId: text("provider_id"),
    captureSource: text("capture_source").notNull(),
    baseVersionId: text("base_version_id"),
    revision: integer("revision").notNull().default(0),
    nativePlanFileJson: text("native_plan_file_json"),
    status: text("status").notNull().default("draft"),
    createdAt: text("created_at").notNull().default(timestampDefault),
    updatedAt: text("updated_at").notNull().default(timestampDefault),
    acceptedAt: text("accepted_at"),
  },
  (table) => [
    index("idx_plans_thread").on(table.threadId),
    uniqueIndex("idx_plans_thread_version").on(table.threadId, table.version),
  ],
);

/**
 * One row per Review commit click. The row, not a HEAD check, is what lets a replayed
 * requestId return the commit it already made instead of committing twice.
 */
export const gitCommitRequests = sqliteTable(
  "git_commit_requests",
  {
    requestId: text("request_id").primaryKey().notNull(),
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    threadId: text("thread_id").references(() => threads.id, { onDelete: "set null" }),
    repoPath: text("repo_path").notNull(),
    inputsHash: text("inputs_hash").notNull(),
    originalHead: text("original_head"),
    /** Branch checked out when the request was prepared; null when detached. Replays report it. */
    branch: text("branch"),
    state: text("state").notNull(),
    commitSha: text("commit_sha"),
    rejection: text("rejection"),
    pushDestination: text("push_destination"),
    pushState: text("push_state").notNull(),
    pushFailure: text("push_failure"),
    preparedAt: text("prepared_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_git_commit_requests_state").on(table.state),
    index("idx_git_commit_requests_prepared_at").on(table.preparedAt),
    check("git_commit_requests_state", sql`${table.state} IN ('prepared', 'committed', 'rejected', 'unknown')`),
    check("git_commit_requests_push_state", sql`${table.pushState} IN ('skipped', 'pending', 'pushed', 'failed')`),
  ],
);

/**
 * One row per Send now steer, written before the adapter call. The provider can hold
 * the message before Mcode hears back, so this row, not the provider, decides whether
 * the message may ever be sent again (decision P8).
 */
export const turnSteers = sqliteTable(
  "turn_steers",
  {
    messageId: text("message_id").primaryKey().notNull(),
    threadId: text("thread_id").notNull().references(() => threads.id, { onDelete: "cascade" }),
    turnExecutionId: text("turn_execution_id").notNull(),
    inputsHash: text("inputs_hash").notNull(),
    payload: text("payload").notNull(),
    state: text("state").notNull(),
    rejection: text("rejection"),
    /** Id the Send again resend is admitted under; claimed once by turn admission. */
    replacementMessageId: text("replacement_message_id").unique(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_turn_steers_state").on(table.state),
    check("turn_steers_state",
      sql`${table.state} IN ('pending', 'delivered', 'rejected', 'delivery_unknown', 'resend_queued', 'closed')`),
  ],
);

/**
 * The oldest build allowed to open this database: one whose newest migration is at least
 * `floor_when`. A contract migration raises it in its own SQL to the `when` of its `expandedIn`
 * migration, so an older build can tell a database it can still read from one it cannot.
 * `id` is pinned to 1 by a CHECK so a second row is impossible.
 */
export const mcodeSchemaCompatibility = sqliteTable(
  "mcode_schema_compatibility",
  {
    id: integer("id").primaryKey().notNull().default(1),
    floorWhen: integer("floor_when").notNull(),
    raisedBy: text("raised_by").notNull(),
  },
  (table) => [check("mcode_schema_compatibility_single_row", sql`${table.id} = 1`)],
);
