/**
 * Thread data access layer.
 * Provides CRUD and lifecycle operations for thread records in SQLite.
 */

import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { z } from "zod";
import { readLinks, pullRequestWatchProjection } from "../../pull-requests/links/pull-request-link-funnel.js";
import { rankPullRequests, ThreadPullRequestSchema } from "@mcode/contracts/models/thread-pull-request";
import { PROVIDER_CATALOG } from "@mcode/contracts/providers/catalog";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { MessageStore } from "../../agents/conversation/persistence/message-store.js";
import { WorkspaceStore } from "../../projects/persistence/workspace-store.js";
import { WorkspaceEnvironmentAutomaticStore } from "../../projects/environment/workspace-environment-automatic-store.js";
import { normalizeWorktreePath } from "../../projects/git/worktree-path.js";
import { ThreadStartupStore } from "../../thread-startup/persistence/thread-startup-store.js";
import { ThreadStartupStateStore } from "../../thread-startup/thread-startup-state-store.js";
import type { ThreadMoveMarker } from "@mcode/contracts/models/message";
import type { Database } from "bun:sqlite";
import { and, asc, desc, eq, getTableColumns, gt, inArray, isNotNull, isNull, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { DevinModeSchema } from "@mcode/contracts/models/enums";
import { PlanPhaseSchema, type PlanPhase } from "@mcode/contracts/models/thread";
import { ReasoningLevelSchema } from "@mcode/contracts/models/settings";
import { ScheduledTurnResumeSchema } from "@mcode/contracts/models/turn-recovery";
import { type AcknowledgeSeenResult } from "@mcode/contracts/models/thread-attention";
import { restartFailureNoticeSql } from "../attention/restart-failure-notice-sql.js";
import { type TurnOutcome } from "@mcode/contracts/models/turn-outcome";
import type { DevinMode, ThreadMode, ThreadStatus, InteractionMode, OrchestrationMode, PermissionMode } from "@mcode/contracts/models/enums";
import type { Thread, RecentThread } from "@mcode/contracts/models/thread";
import type { Workspace } from "@mcode/contracts/models/workspace";
import type { ReasoningLevel } from "@mcode/contracts/models/settings";
import {
  canonicalAgentThreads,
  canonicalAgentTurns,
  cleanupJobs,
  messages,
  pullRequestReviewLinks,
  threadMoveWorktrees,
  threadStartups,
  threads,
  turnResumeSchedules,
  workspaces,
} from "../../../runtime/persistence/sqlite/schema.js";
import { runChanges } from "../../../runtime/persistence/sqlite/drizzle-changes.js";
import { normalizePathForComparisonAsync } from "../../../shared/filesystem/path-identity.js";
import { transcriptMessageVisibility } from "../../agents/conversation/persistence/transcript-visibility.js";
import { SequenceAheadError } from "../attention/sequence-ahead-error.js";
import { ThreadProviderSessionStore } from "./thread-provider-session-store.js";
import type { ThreadMovePlacement } from "./thread-write-operations.js";
import { advanceThreadActivity } from "./thread-activity.js";

/** Durable checkout ownership for a thread move. */
export type ThreadMoveWorktree = typeof threadMoveWorktrees.$inferSelect;

function threadMoveMarker(projectName: string, placement: ThreadMovePlacement): ThreadMoveMarker {
  if (placement.kind === "new-worktree") return { projectName, target: placement.kind, source: placement.source };
  if (placement.kind === "existing-worktree") return { projectName, target: placement.kind, branch: placement.branch };
  return { projectName, target: placement.kind };
}

function matchesMovePlacement(thread: Thread, placement: ThreadMovePlacement): boolean {
  const worktreePath = placement.kind === "local" ? null : placement.worktreePath;
  return thread.branch === placement.branch
    && thread.mode === (worktreePath === null ? "direct" : "worktree")
    && thread.worktree_path === worktreePath
    && thread.worktree_managed === (placement.kind === "new-worktree");
}

type ThreadRow = typeof threads.$inferSelect & {
  scheduledResume: typeof turnResumeSchedules.$inferSelect | null;
  pullRequests: string;
};

const threadSelection = {
  ...getTableColumns(threads), scheduledResume: turnResumeSchedules,
  pullRequests: sql<string>`(SELECT json_group_array(json_object(
    'number', number, 'state', state, 'title', title, 'url', url,
    'repository', repository, 'source', source, 'linkedAt', linked_at,
    'headRepository', head_repository, 'headBranch', head_branch, 'baseBranch', base_branch,
    'linkVersion', CAST(link_generation AS TEXT), 'watch', json(${pullRequestWatchProjection})
  )) FROM thread_pull_requests WHERE thread_id = threads.id AND repository IS NOT NULL)`,
};

const linkedPrsSchema = z.array(ThreadPullRequestSchema());

function linkedPullRequests(row: ThreadRow): Thread["pull_requests"] {
  const prs = linkedPrsSchema.parse(JSON.parse(row.pullRequests));
  return rankPullRequests(prs);
}

function providerDisplayName(providerId: string): string {
  const provider = PROVIDER_CATALOG.find((entry) => entry.id === providerId);
  return provider?.name ?? providerId;
}

const subagentVisibility = sql`${threads.delegationCoordinatorThreadId} IS NULL AND NOT EXISTS (
  SELECT 1
  FROM ${canonicalAgentThreads} canonical_child
  WHERE canonical_child.id = ${threads.id}
    AND canonical_child.parent_thread_id IS NOT NULL
)`;

function independentThreadClause(alias: string): string {
  return `NOT EXISTS (
    SELECT 1
    FROM canonical_collaboration_actions delegation
    WHERE delegation.target_thread_id = ${alias}.id
      AND delegation.kind = 'delegate'
  )`;
}

const CANONICAL_CHILD_DELETE_BATCH_SIZE = 64;

/** Normalizes legacy reasoning values and rejects corrupted persisted state at the DB boundary. */
function parseStoredReasoningLevel(value: string | null): ReasoningLevel | null {
  if (value === null) return null;
  const parsed = ReasoningLevelSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const CLEANUP_STATES = new Set(["queued", "running", "retrying", "blocked"]);

function lastActivityAt(row: ThreadRow): string {
  let latest = row.createdAt;
  for (const at of [row.lastActivityAt, row.lastTurnEndedAt]) {
    if (at !== null && Date.parse(at) > Date.parse(latest)) latest = at;
  }
  return latest;
}

function parseCleanupState(value: string | null): Thread["cleanup_state"] {
  return CLEANUP_STATES.has(value ?? "")
    ? value as NonNullable<Thread["cleanup_state"]>
    : null;
}

function rowToThread(row: ThreadRow): Thread {
  const schedule = row.scheduledResume;
  return {
    scheduled_resume: schedule ? ScheduledTurnResumeSchema().parse({ turnId: schedule.turnId, at: schedule.runAt }) : null,
    last_activity_at: lastActivityAt(row),
    pull_requests: linkedPullRequests(row),
    auto_complete_on_merge: row.autoCompleteOnMerge === null ? null : row.autoCompleteOnMerge === 1,
    auto_complete_paused_at: row.autoCompletePausedAt,
    ...rowToThreadIdentity(row),
    ...rowToThreadLifecycle(row),
    ...rowToThreadPreferences(row),
    ...rowToThreadProviderSettings(row),
  };
}

function rowToThreadIdentity(row: ThreadRow): Pick<Thread,
  "id" | "workspace_id" | "title" | "status" | "mode" | "worktree_path" | "branch"
  | "checkout_state" | "base_branch" | "head_sha" | "worktree_managed" | "issue_number"
  | "sdk_session_id" | "model" | "provider" | "providers_used" | "created_at" | "updated_at"
> {
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    title: row.title,
    status: row.status as ThreadStatus,
    mode: row.mode as ThreadMode,
    worktree_path: row.worktreePath,
    branch: row.branch,
    checkout_state: row.checkoutState === "branchless" ? "branchless" : "named",
    base_branch: row.baseBranch ?? null,
    head_sha: row.headSha ?? null,
    worktree_managed: row.worktreeManaged === 1,
    issue_number: row.issueNumber,
    sdk_session_id: row.sdkSessionId,
    model: row.model ?? null,
    provider: row.provider,
    providers_used: row.providersUsed === null ? null : z.array(z.string()).parse(JSON.parse(row.providersUsed)),
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

function rowToThreadLifecycle(row: ThreadRow): Pick<Thread,
  "deleted_at" | "user_completed_at" | "scheduled_deletion_at" | "cleanup_state" | "cleanup_reason"
  | "last_context_tokens" | "context_window" | "parent_thread_id" | "forked_from_message_id"
  | "last_compact_summary" | "has_file_changes" | "delegation_coordinator_thread_id"
> {
  return {
    deleted_at: row.deletedAt,
    user_completed_at: row.userCompletedAt,
    scheduled_deletion_at: row.scheduledDeletionAt,
    cleanup_state: parseCleanupState(row.cleanupState),
    cleanup_reason: row.cleanupReason,
    last_context_tokens: row.lastContextTokens ?? null,
    context_window: row.contextWindow ?? null,
    parent_thread_id: row.parentThreadId,
    delegation_coordinator_thread_id: row.delegationCoordinatorThreadId,
    forked_from_message_id: row.forkedFromMessageId,
    last_compact_summary: row.lastCompactSummary,
    has_file_changes: row.hasFileChanges === 1,
  };
}

function rowToThreadPreferences(row: ThreadRow): Pick<Thread,
  "reasoning_level" | "interaction_mode" | "plan_phase" | "orchestration_mode" | "permission_mode"
> {
  return {
    reasoning_level: parseStoredReasoningLevel(row.reasoningLevel),
    interaction_mode: (row.interactionMode ?? null) as InteractionMode | null,
    plan_phase: PlanPhaseSchema.nullable().parse(row.planPhase),
    orchestration_mode: (row.orchestrationMode ?? null) as OrchestrationMode | null,
    permission_mode: (row.permissionMode ?? null) as PermissionMode | null,
  };
}

function rowToThreadProviderSettings(row: ThreadRow): Pick<Thread,
  "thinking" | "fast_mode" | "devin_mode" | "default_open_in_app"
> {
  return {
    thinking: row.thinking == null ? null : row.thinking === 1,
    fast_mode:
      row.fastMode == null ? null : row.fastMode === 1,
    devin_mode: parseStoredDevinMode(row.devinMode),
    default_open_in_app: row.defaultOpenInApp ?? null,
  };
}

/** Rejects corrupted persisted Devin modes at the DB boundary. */
function parseStoredDevinMode(value: string | null): DevinMode | null {
  if (value === null) return null;
  const parsed = DevinModeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Trusted creation provenance, persisted atomically with the thread. */
export type ThreadCreateLineage = {
  parentThreadId?: string;
  forkedFromMessageId?: string;
  delegation?: {
    coordinatorThreadId: string;
    creatorTurnId: string;
    creatorToolCallId: string;
  };
};

function delegationColumns(delegation: ThreadCreateLineage["delegation"]) {
  if (!delegation) return {};
  return {
    delegationCoordinatorThreadId: delegation.coordinatorThreadId,
    delegationCreatorTurnId: delegation.creatorTurnId,
    delegationCreatorToolCallId: delegation.creatorToolCallId,
    delegationCreationKind: "thread_delegation",
  };
}

type ThreadCreateRecordInput = {
  id: string;
  workspaceId: string;
  title: string;
  mode: ThreadMode;
  branch: string;
  worktreeManaged: boolean;
  provider: string;
  lineage: ThreadCreateLineage | undefined;
  checkoutState: "named" | "branchless";
  baseBranch: string | null;
  now: string;
};

function createThreadRecord(input: ThreadCreateRecordInput): Thread {
  return {
    id: input.id,
    workspace_id: input.workspaceId,
    title: input.title,
    status: "active",
    mode: input.mode,
    worktree_path: null,
    branch: input.branch,
    checkout_state: input.checkoutState,
    base_branch: input.baseBranch,
    head_sha: null,
    worktree_managed: input.worktreeManaged,
    issue_number: null,
    pull_requests: [],
    sdk_session_id: null,
    model: null,
    provider: input.provider,
    created_at: input.now,
    updated_at: input.now,
    last_activity_at: input.now,
    deleted_at: null,
    user_completed_at: null,
    auto_complete_on_merge: null,
    auto_complete_paused_at: null,
    scheduled_deletion_at: null,
    scheduled_resume: null,
    cleanup_state: null,
    cleanup_reason: null,
    last_context_tokens: null,
    context_window: null,
    reasoning_level: null,
    interaction_mode: null,
    plan_phase: null,
    orchestration_mode: null,
    permission_mode: null,
    thinking: null,
    fast_mode: null,
    devin_mode: null,
    default_open_in_app: null,
    parent_thread_id: input.lineage?.parentThreadId ?? null,
    delegation_coordinator_thread_id: input.lineage?.delegation?.coordinatorThreadId ?? null,
    forked_from_message_id: input.lineage?.forkedFromMessageId ?? null,
    last_compact_summary: null,
    has_file_changes: false,
  };
}

type ThreadSearchOptions = {
  query: string;
  filters?: { status?: string[]; provider?: string[] };
  workspaceIds?: string[];
  excludeThreadId?: string;
  createdByIntegrationId?: string;
  sort?: { field: "updated_at" | "created_at" | "title"; direction: "asc" | "desc" };
  limit?: number;
};

function searchQueryCondition(query: string): SQL | undefined {
  if (!query) return undefined;
  const escapedQuery = query.replace(/[%_]/g, "\\$&");
  const pattern = `%${escapedQuery}%`;
  return or(
    sql`${threads.title} LIKE ${pattern} ESCAPE '\\' COLLATE NOCASE`,
    sql`${workspaces.name} LIKE ${pattern} ESCAPE '\\' COLLATE NOCASE`,
    sql`${workspaces.path} LIKE ${pattern} ESCAPE '\\' COLLATE NOCASE`,
    sql`${threads.provider} LIKE ${pattern} ESCAPE '\\' COLLATE NOCASE`,
    sql`${threads.branch} LIKE ${pattern} ESCAPE '\\' COLLATE NOCASE`,
    sql`COALESCE(${threads.worktreePath}, '') LIKE ${pattern} ESCAPE '\\' COLLATE NOCASE`,
  );
}

const SEARCH_SORT_COLUMNS = {
  updated_at: threads.updatedAt,
  created_at: threads.createdAt,
  title: threads.title,
} as const;

function validatedSearchSort(sort: ThreadSearchOptions["sort"]): { field: keyof typeof SEARCH_SORT_COLUMNS; direction: "asc" | "desc" } {
  const field = sort?.field ?? "updated_at";
  const direction = sort?.direction ?? "desc";
  if (!SEARCH_SORT_COLUMNS[field] || (direction !== "asc" && direction !== "desc")) {
    throw new Error(`Invalid sort parameters: ${field} ${direction}`);
  }
  return { field, direction };
}

function resolveSearchOrder(sort: ThreadSearchOptions["sort"]): SQL[] {
  const { field, direction } = validatedSearchSort(sort);
  const order = direction === "asc" ? asc(SEARCH_SORT_COLUMNS[field]) : desc(SEARCH_SORT_COLUMNS[field]);
  return field === "updated_at" && direction === "desc" ? [order, asc(threads.id)] : [order];
}

function searchScopeConditions(opts: ThreadSearchOptions): (SQL | undefined)[] {
  return [
    opts.workspaceIds?.length ? inArray(threads.workspaceId, opts.workspaceIds) : undefined,
    opts.excludeThreadId ? ne(threads.id, opts.excludeThreadId) : undefined,
    opts.createdByIntegrationId === undefined ? undefined : eq(threads.createdByIntegrationId, opts.createdByIntegrationId),
  ];
}

function searchConditions(opts: ThreadSearchOptions): (SQL | undefined)[] {
  const filters = opts.filters ?? {};
  return [
    isNull(threads.deletedAt),
    isNull(workspaces.deletedAt),
    subagentVisibility,
    searchQueryCondition(opts.query),
    filters.status?.length ? inArray(threads.status, filters.status) : undefined,
    filters.provider?.length ? inArray(threads.provider, filters.provider) : undefined,
    ...searchScopeConditions(opts),
  ];
}

function createSearchResult(
  rows: Array<ThreadRow & { wId: string; wName: string; wPath: string }>,
): { threads: Thread[]; workspaces: { id: string; name: string; path: string }[] } {
  const workspaceMap = new Map<string, { id: string; name: string; path: string }>();
  for (const row of rows) {
    if (!workspaceMap.has(row.wId)) {
      workspaceMap.set(row.wId, { id: row.wId, name: row.wName, path: row.wPath });
    }
  }
  return { threads: rows.map(rowToThread), workspaces: [...workspaceMap.values()] };
}

function resolveNextBaseBranch(
  current: Thread,
  checkoutState: "named" | "branchless",
  baseBranch: string | null,
): string | null {
  return checkoutState === "named" && current.checkout_state === "branchless" && baseBranch === null
    ? current.base_branch
    : baseBranch;
}

function serializeBooleanOverride(value: boolean | null): number | null {
  return value == null ? null : value ? 1 : 0;
}

type ThreadSettings = {
  model?: string;
  provider?: string;
  reasoning_level?: string;
  interaction_mode?: string;
  orchestration_mode?: string;
  permission_mode?: string;
  thinking?: boolean | null;
  fast_mode?: boolean | null;
  auto_complete_on_merge?: boolean | null;
  devin_mode?: string | null;
  default_open_in_app?: string | null;
};

const TEXT_SETTING_COLUMNS = [
  ["model", "model"],
  ["provider", "provider"],
  ["reasoning_level", "reasoningLevel"],
  ["interaction_mode", "interactionMode"],
  ["orchestration_mode", "orchestrationMode"],
  ["permission_mode", "permissionMode"],
  ["devin_mode", "devinMode"],
  ["default_open_in_app", "defaultOpenInApp"],
] as const satisfies readonly (readonly [keyof ThreadSettings, keyof typeof threads.$inferInsert])[];

const BOOLEAN_SETTING_COLUMNS = [
  ["thinking", "thinking"],
  ["fast_mode", "fastMode"],
  ["auto_complete_on_merge", "autoCompleteOnMerge"],
] as const satisfies readonly (readonly [keyof ThreadSettings, keyof typeof threads.$inferInsert])[];

function buildSettingsSet(settings: ThreadSettings): Partial<typeof threads.$inferInsert> {
  const set: Record<string, unknown> = {};
  if (settings.interaction_mode !== undefined && settings.interaction_mode !== "plan") set.planPhase = null;
  for (const [key, column] of TEXT_SETTING_COLUMNS) {
    const value = settings[key];
    if (value !== undefined) set[column] = value;
  }
  for (const [key, column] of BOOLEAN_SETTING_COLUMNS) {
    const value = settings[key];
    if (value !== undefined) set[column] = serializeBooleanOverride(value as boolean | null);
  }
  // Builds before migration 0098 read only the legacy column; see the schema comment.
  if (set.fastMode !== undefined) set.codexFastMode = set.fastMode;
  return set as Partial<typeof threads.$inferInsert>;
}

/**
 * SQL value for `sdk_session_id` when the thread's provider is set to `provider`: kept when the provider
 * is unchanged, cleared when it changes. The old provider's row in `thread_provider_sessions` stays, so
 * the session id is never carried to a provider that did not create it.
 */
function keepSessionOnlyForProvider(provider: string) {
  return sql<string | null>`case when ${threads.provider} = ${provider} then ${threads.sdkSessionId} else null end`;
}

/** Maximum active sibling paths considered during one worktree ownership decision. */
export const MAX_ACTIVE_WORKTREE_OWNERSHIP_PATHS = 512;

/** Bounded active sibling paths used for canonical filesystem identity checks. */
export interface ActiveWorktreePathSet {
  paths: string[];
  truncated: boolean;
}

/** Completion timestamps used to calculate retention deadlines. */
export interface CompletedThreadRetentionRecord {
  id: string;
  userCompletedAt: string;
  scheduledDeletionAt: string | null;
}

/** Compare-and-set update for one completed thread's deletion deadline. */
export interface CompletedThreadDeadlineUpdate extends CompletedThreadRetentionRecord {
  nextScheduledDeletionAt: string | null;
}

export function isOpenNoProjectThread(thread: Thread | null, workspace: Workspace | null): thread is Thread {
  return thread !== null && workspace?.kind === "no_project" && thread.deleted_at === null && thread.user_completed_at === null
    && thread.status !== "archived" && thread.status !== "deleted";
}

/** Repository for thread lifecycle operations against SQLite. */
export class ThreadStore {
  private readonly orm: BunSQLiteDatabase;
  private readonly providerSessions: ThreadProviderSessionStore;

  constructor(private readonly db: Database) {
    this.orm = drizzle(db);
    this.providerSessions = new ThreadProviderSessionStore(db);
  }

  /** Create a new thread and return the fully-populated record. */
  create(
    workspaceId: string,
    title: string,
    mode: ThreadMode,
    branch: string,
    worktreeManaged = true,
    provider = "claude",
    lineage: ThreadCreateLineage = {},
    checkoutState: "named" | "branchless" = "named",
    baseBranch: string | null = null,
  ): Thread {
    if (new WorkspaceStore(this.db).hasUnfinishedMove(workspaceId)) {
      throw new Error("The workspace is moving to a project");
    }
    const id = NodeCrypto.randomUUID();
    const now = new Date().toISOString();
    const managedInt = worktreeManaged ? 1 : 0;

    this.orm.insert(threads).values({
      id,
      workspaceId,
      title,
      status: "active",
      mode,
      branch,
      checkoutState,
      baseBranch,
      worktreeManaged: managedInt,
      provider,
      parentThreadId: lineage.parentThreadId ?? null,
      forkedFromMessageId: lineage.forkedFromMessageId ?? null,
      ...delegationColumns(lineage.delegation),
      createdAt: now,
      updatedAt: now,
    }).run();

    return createThreadRecord({
      id,
      workspaceId,
      title,
      mode,
      branch,
      worktreeManaged,
      provider,
      lineage,
      checkoutState,
      baseBranch,
      now,
    });
  }

  /** Find a thread by its primary key, optionally constrained to one external owner. */
  findById(id: string, options: { createdByIntegrationId?: string } = {}): Thread | null {
    const row = this.orm
      .select(threadSelection)
      .from(threads)
      .leftJoin(turnResumeSchedules, eq(turnResumeSchedules.threadId, threads.id))
      .where(and(
        eq(threads.id, id),
        options.createdByIntegrationId === undefined
          ? undefined
          : eq(threads.createdByIntegrationId, options.createdByIntegrationId),
      ))
      .get();

    return row ? rowToThread(row) : null;
  }

  /** Include delegated and child threads when reconciling automatic completion. */
  listAutoCompleteCandidates(): Thread[] {
    return this.orm.select(threadSelection).from(threads)
      .leftJoin(turnResumeSchedules, eq(turnResumeSchedules.threadId, threads.id))
      .where(isNull(threads.deletedAt)).all().map(rowToThread);
  }

  /** Whether an undelivered PR notice still owns work for this thread. */
  hasPendingPullRequestNotices(id: string): boolean {
    return this.db.query("SELECT 1 FROM pull_request_watches WHERE thread_id = ? AND (pending_notices <> '[]' OR notice_claim IS NOT NULL) LIMIT 1").get(id) !== null;
  }

  /** Whether a link kept for launch repair still blocks automatic completion. */
  hasUnrepairedPullRequestLinks(id: string): boolean {
    return this.db.query("SELECT 1 FROM thread_pull_requests WHERE thread_id = ? AND repository IS NULL LIMIT 1").get(id) !== null;
  }

  /** List every non-deleted independent thread across workspaces without a cap. */
  listAll(): Thread[] {
    const rows = this.orm.select(threadSelection).from(threads)
      .leftJoin(turnResumeSchedules, eq(turnResumeSchedules.threadId, threads.id))
      .where(and(isNull(threads.deletedAt), subagentVisibility, sql.raw(independentThreadClause("threads"))))
      .orderBy(desc(threads.createdAt)).all();
    return rows.map(rowToThread);
  }

  /** List non-deleted threads for a workspace, most recent first. */
  listByWorkspace(workspaceId: string, limit = 100): Thread[] {
    const clampedLimit = Math.max(1, Math.min(1000, limit));

    const rows = this.orm
      .select(threadSelection)
      .from(threads)
      .leftJoin(turnResumeSchedules, eq(turnResumeSchedules.threadId, threads.id))
      .where(and(
        eq(threads.workspaceId, workspaceId),
        isNull(threads.deletedAt),
        subagentVisibility,
      ))
      .orderBy(desc(threads.createdAt))
      .limit(clampedLimit)
      .all();

    return rows.map(rowToThread);
  }

  /**
   * List the most recently active non-deleted threads across all workspaces,
   * joined with the parent workspace's name + path. Used by the landing's
   * "Recent threads" section to surface continuation candidates regardless of
   * which workspace is currently active.
   *
   * Sorted by `updated_at` (last activity), not `created_at`, so a long-lived
   * thread with recent traffic outranks a freshly-created idle one.
   */
  listRecent(limit = 12): RecentThread[] {
    const clampedLimit = Math.max(1, Math.min(50, limit));

    const rows = this.orm
      .select({
        ...threadSelection,
        workspaceName: workspaces.name,
        workspacePath: workspaces.path,
      })
      .from(threads)
      .innerJoin(workspaces, eq(workspaces.id, threads.workspaceId))
      .leftJoin(turnResumeSchedules, eq(turnResumeSchedules.threadId, threads.id))
      .where(and(
        isNull(threads.deletedAt),
        isNull(threads.userCompletedAt),
        subagentVisibility,
      ))
      .orderBy(desc(threads.updatedAt))
      .limit(clampedLimit)
      .all();

    return rows.map((row) => ({
      ...rowToThread(row),
      workspace_name: row.workspaceName,
      workspace_path: row.workspacePath,
    }));
  }

  /** Search non-deleted threads across title, project, provider, and checkout metadata. */
  search(opts: ThreadSearchOptions): { threads: Thread[]; workspaces: { id: string; name: string; path: string }[] } {
    const clampedLimit = Math.max(1, Math.min(200, opts.limit ?? 100));

    const rows = this.orm
      .select({
        ...threadSelection,
        wId: workspaces.id,
        wName: workspaces.name,
        wPath: workspaces.path,
      })
      .from(threads)
      .innerJoin(workspaces, eq(workspaces.id, threads.workspaceId))
      .leftJoin(turnResumeSchedules, eq(turnResumeSchedules.threadId, threads.id))
      .where(and(...searchConditions(opts)))
      .orderBy(...resolveSearchOrder(opts.sort))
      .limit(clampedLimit)
      .all();

    return createSearchResult(rows);
  }

  /** Update a thread's lifecycle status. Returns true if a row was changed. */
  updateStatus(id: string, status: ThreadStatus): boolean {
    const now = new Date().toISOString();
    const result = runChanges(this.orm
      .update(threads)
      .set({ status, updatedAt: now })
      .where(eq(threads.id, id))
      );

    return result.changes > 0;
  }

  /** Persist a terminal outcome at the newest visible message, including an unanswered prompt. */
  recordTurnOutcome(id: string, outcome: TurnOutcome, endedAt: string): boolean {
    return this.db.transaction(() => {
      const changed = runChanges(this.orm, sql`
      UPDATE threads SET status = ${outcome === "cancelled" ? "interrupted" : outcome}, updated_at = ${endedAt}, last_turn_outcome = ${outcome},
        plan_phase = CASE WHEN plan_phase <> 'planning' OR plan_phase IS NULL THEN plan_phase
          WHEN EXISTS (SELECT 1 FROM plans WHERE thread_id = ${id} AND status IN ('draft', 'ready')) THEN 'ready'
          WHEN ${outcome} = 'completed' THEN 'no_plan'
          ELSE NULL END,
        last_turn_ended_at = ${endedAt}, last_turn_sequence = (
          SELECT MAX(sequence) FROM messages WHERE thread_id = ${id} AND ${transcriptMessageVisibility}
        )
      WHERE id = ${id} AND (last_turn_ended_at IS NULL OR julianday(last_turn_ended_at) <= julianday(${endedAt}))
      `).changes > 0;
      if (changed) advanceThreadActivity(this.db, id, endedAt);
      return changed;
    })();
  }

  /** Record admission independently of lifecycle and preference writes. */
  advanceActivity(id: string, at: string): boolean {
    return advanceThreadActivity(this.db, id, at);
  }

  /** Compare and advance inside the writer transaction so concurrent clients cannot regress it. */
  acknowledgeSeen(id: string, throughSequence: number): AcknowledgeSeenResult {
    return this.db.transaction(() => {
      const row = this.orm.select({ sequence: threads.seenThroughSequence, at: threads.seenAt })
        .from(threads).where(and(eq(threads.id, id), isNull(threads.deletedAt))).get();
      if (!row) throw new Error("Thread not found");
      const newest = this.orm.select({ sequence: sql<number | null>`MAX(sequence)` }).from(
        sql`(
          SELECT sequence FROM messages WHERE thread_id = ${id} AND outcome IS NOT NULL AND ${transcriptMessageVisibility}
          UNION ALL SELECT last_turn_sequence FROM threads WHERE id = ${id}
          UNION ALL SELECT m.sequence FROM messages m JOIN threads t ON t.id = m.thread_id
            WHERE m.thread_id = ${id} AND m.sequence > COALESCE(t.last_turn_sequence, -1) AND ${sql.raw(restartFailureNoticeSql("m"))}
        )`,
      ).get()?.sequence;
      if (newest == null || throughSequence > newest) {
        throw new SequenceAheadError();
      }
      const previous = row;
      if (previous.sequence !== null && throughSequence <= previous.sequence) return { previous, current: previous };
      const current = { sequence: throughSequence, at: new Date().toISOString() };
      this.db.query(`UPDATE threads SET seen_through_sequence = ?, seen_at = ?,
        status = CASE WHEN status = 'completed' THEN 'paused' ELSE status END
        WHERE id = ?`).run(current.sequence, current.at, id);
      return { previous, current };
    })();
  }

  /** Persist the first user-completion timestamp and its deletion deadline. */
  complete(id: string, completedAt: string, scheduledDeletionAt: string | null): Thread | null {
    return this.db.transaction(() => {
      this.orm
        .update(threads)
        .set({
          userCompletedAt: sql`COALESCE(${threads.userCompletedAt}, ${completedAt})`,
          scheduledDeletionAt: sql`CASE
            WHEN ${threads.userCompletedAt} IS NULL THEN ${scheduledDeletionAt}
            ELSE ${threads.scheduledDeletionAt}
          END`,
          updatedAt: sql`CASE WHEN ${threads.userCompletedAt} IS NULL THEN ${completedAt} ELSE ${threads.updatedAt} END`,
        })
        .where(and(eq(threads.id, id), isNull(threads.deletedAt)))
        .run();
      this.db.query(`UPDATE pull_request_watches SET pending_notices = '[]', notice_claim = NULL,
        ended_reason = COALESCE(ended_reason, 'thread-closed') WHERE thread_id = ?
        AND EXISTS (SELECT 1 FROM threads WHERE id = ? AND user_completed_at IS NOT NULL AND deleted_at IS NULL)`).run(id, id);
      return this.findById(id);
    })();
  }

  /** List one bounded page of completed threads for retention-policy calculation. */
  listCompletedRetentionRecords(
    afterId: string | null = null,
    limit = 100,
  ): CompletedThreadRetentionRecord[] {
    const boundedLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    const rows = this.orm
      .select({
        id: threads.id,
        userCompletedAt: threads.userCompletedAt,
        scheduledDeletionAt: threads.scheduledDeletionAt,
      })
      .from(threads)
      .where(and(
        isNotNull(threads.userCompletedAt),
        isNull(threads.deletedAt),
        afterId === null ? undefined : gt(threads.id, afterId),
      ))
      .orderBy(asc(threads.id))
      .limit(boundedLimit)
      .all();
    return rows.map((row) => ({
      id: row.id,
      userCompletedAt: row.userCompletedAt!,
      scheduledDeletionAt: row.scheduledDeletionAt,
    }));
  }

  /** Apply deadline changes only while each completion record still matches its source state. */
  updateCompletedThreadDeadlines(updates: readonly CompletedThreadDeadlineUpdate[]): Thread[] {
    if (updates.length === 0) return [];
    const changedIds = this.orm.transaction((tx) => {
      const changed: string[] = [];
      for (const entry of updates) {
        const result = runChanges(tx.update(threads)
          .set({
            scheduledDeletionAt: entry.nextScheduledDeletionAt,
            cleanupState: sql`CASE WHEN ${threads.cleanupState} = 'blocked' THEN 'blocked' ELSE NULL END`,
            cleanupReason: sql`CASE WHEN ${threads.cleanupState} = 'blocked' THEN ${threads.cleanupReason} ELSE NULL END`,
          })
          .where(and(
            eq(threads.id, entry.id),
            eq(threads.userCompletedAt, entry.userCompletedAt),
            sql`${threads.scheduledDeletionAt} IS ${entry.scheduledDeletionAt}`,
            isNull(threads.deletedAt),
            sql`${threads.cleanupState} IS NOT 'running'`,
          )));
        if (result.changes > 0) changed.push(entry.id);
      }
      for (const id of changed) {
        tx.delete(cleanupJobs)
          .where(and(eq(cleanupJobs.threadId, id), eq(cleanupJobs.kind, "retention")))
          .run();
      }
      return changed;
    });
    return changedIds
      .map((id) => this.findById(id))
      .filter((thread): thread is Thread => thread !== null);
  }

  /** Clear user-completion metadata in one transaction-safe statement. */
  reopen(id: string, reopenedAt = new Date().toISOString()): Thread | null {
    return this.orm.transaction((tx) => {
      if (!tx.select({ id: threads.id }).from(threads).where(eq(threads.id, id)).get()) return null;
      const holdSnapshot = {
        heldAt: reopenedAt,
          pullRequests: readLinks(this.db, id).map(({ number, repository, state }) => ({ number, repository, state })),
      };
      const result = runChanges(tx.update(threads)
        .set({
          userCompletedAt: null,
          autoCompletePausedAt: reopenedAt,
          autoCompleteHoldPullRequests: JSON.stringify(holdSnapshot),
          scheduledDeletionAt: null,
          cleanupState: null,
          cleanupReason: null,
          updatedAt: sql`CASE WHEN ${threads.userCompletedAt} IS NULL THEN ${threads.updatedAt} ELSE ${reopenedAt} END`,
        })
        .where(and(
          eq(threads.id, id),
          isNull(threads.deletedAt),
          sql`${threads.cleanupState} IS NOT 'running'`,
          sql`NOT (
            ${threads.cleanupState} = 'blocked'
            AND EXISTS (
              SELECT 1 FROM ${cleanupJobs}
              WHERE ${cleanupJobs.threadId} = ${threads.id}
                AND ${cleanupJobs.kind} = 'retention'
            )
          )`,
        ))
        );
      if (result.changes === 0) return null;
      tx.delete(cleanupJobs)
        .where(and(eq(cleanupJobs.threadId, id), eq(cleanupJobs.kind, "retention")))
        .run();
      return this.findById(id);
    });
  }

  /** Claim one queued retention cleanup immediately before destructive work starts. */
  claimRetentionCleanup(id: string, nowIso: string): Thread | null {
    const result = runChanges(this.orm.update(threads)
      .set({ cleanupState: "running", cleanupReason: null })
      .where(and(
        eq(threads.id, id),
        isNull(threads.deletedAt),
        isNotNull(threads.userCompletedAt),
        isNotNull(threads.scheduledDeletionAt),
        lte(threads.scheduledDeletionAt, nowIso),
        inArray(threads.cleanupState, ["queued", "retrying", "running"]),
      ))
      );
    return result.changes > 0 ? this.findById(id) : null;
  }

  /** Clear a stale queued state after its deadline or completion state changed. */
  releaseRetentionCleanup(id: string): void {
    this.orm.update(threads)
      .set({ cleanupState: null, cleanupReason: null })
      .where(and(
        eq(threads.id, id),
        inArray(threads.cleanupState, ["queued", "retrying"]),
      ))
      .run();
  }

  /** Persist a user-safe terminal reason while retaining the completed thread. */
  blockRetentionCleanup(id: string, reason: string): Thread | null {
    this.orm.update(threads)
      .set({ cleanupState: "blocked", cleanupReason: reason.slice(0, 240) })
      .where(and(
        eq(threads.id, id),
        isNull(threads.deletedAt),
        isNotNull(threads.userCompletedAt),
      ))
      .run();
    return this.findById(id);
  }

  /** Return a failed retention cleanup to the persisted retry queue. */
  retryRetentionCleanup(id: string, reason: string): Thread | null {
    this.orm.update(threads)
      .set({
        cleanupState: sql`CASE
          WHEN ${threads.cleanupState} = 'running' THEN 'running'
          ELSE 'retrying'
        END`,
        cleanupReason: reason.slice(0, 240),
      })
      .where(and(
        eq(threads.id, id),
        isNull(threads.deletedAt),
        isNotNull(threads.userCompletedAt),
      ))
      .run();
    return this.findById(id);
  }

  /** Check whether blocked finalization still owns a persisted retention job. */
  hasRetentionCleanupJob(id: string): boolean {
    const row = this.orm
      .select({ found: sql<number>`1` })
      .from(cleanupJobs)
      .where(and(eq(cleanupJobs.threadId, id), eq(cleanupJobs.kind, "retention")))
      .limit(1)
      .get();
    return row?.found === 1;
  }

  /** Set the worktree filesystem path for a thread unless cleanup owns the thread. */
  updateWorktreePath(id: string, worktreePath: string): boolean {
    const now = new Date().toISOString();
    const result = runChanges(this.orm.update(threads)
      .set({ worktreePath, updatedAt: now })
      .where(and(
        eq(threads.id, id),
        isNull(threads.deletedAt),
        sql`${threads.cleanupState} IS NOT 'running'`,
      ))
      );

    return result.changes > 0;
  }

  /** Clear a thread's worktree filesystem path unless cleanup owns the thread. */
  clearWorktreePath(id: string): boolean {
    const now = new Date().toISOString();
    const result = runChanges(this.orm.update(threads)
      .set({ worktreePath: null, updatedAt: now })
      .where(and(
        eq(threads.id, id),
        isNull(threads.deletedAt),
        sql`${threads.cleanupState} IS NOT 'running'`,
      ))
      );

    return result.changes > 0;
  }

  /** Mark a thread as a named-branch checkout after creating a branch in place. */
  updateCheckoutToNamedBranch(id: string, branch: string): { thread: Thread; pullRequestsChanged: boolean } | null {
    return this.db.transaction(() => this.persistNamedCheckout(id, branch))();
  }

  private persistNamedCheckout(id: string, branch: string): { thread: Thread; pullRequestsChanged: boolean } | null {
    const current = this.findById(id);
    if (!current) return null;
    const pullRequestsChanged = false;
    const now = new Date().toISOString();
    const result = runChanges(this.orm.update(threads)
      .set({ branch, checkoutState: "named", headSha: null, updatedAt: now })
      .where(eq(threads.id, id))
      );
    if (result.changes === 0) return null;
    const thread = this.findById(id);
    return thread ? { thread, pullRequestsChanged } : null;
  }

  /**
   * Persist an externally observed checkout state for a worktree thread.
   * Clears stale PR metadata only when the branch or checkout discriminator changed.
   * A moved detached HEAD reports `changed` so clients refresh the label, but keeps the PR metadata.
   */
  updateCheckoutFromHead(
    id: string,
    branch: string,
    checkoutState: "named" | "branchless",
    baseBranch: string | null,
    headSha: string | null,
  ): { thread: Thread; changed: boolean; pullRequestsChanged: boolean } | null {
    return this.db.transaction(() => this.persistCheckoutFromHead(id, branch, checkoutState, baseBranch, headSha))();
  }

  private persistCheckoutFromHead(
    id: string,
    branch: string,
    checkoutState: "named" | "branchless",
    baseBranch: string | null,
    headSha: string | null,
  ): { thread: Thread; changed: boolean; pullRequestsChanged: boolean } | null {
    const current = this.findById(id);
    if (!current) return null;

    const refChanged =
      current.branch !== branch || current.checkout_state !== checkoutState;
    const nextBaseBranch = resolveNextBaseBranch(current, checkoutState, baseBranch);
    const headMoved = current.head_sha !== headSha;
    const changed = refChanged || headMoved;
    if (
      !changed &&
      current.base_branch === nextBaseBranch
    ) {
      return { thread: current, changed: false, pullRequestsChanged: false };
    }

    const now = new Date().toISOString();
    const pullRequestsChanged = false;
    this.orm
      .update(threads)
      .set({
        branch,
        checkoutState,
        baseBranch: nextBaseBranch,
        headSha,
        updatedAt: now,
      })
      .where(eq(threads.id, id))
      .run();

    const thread = this.findById(id);
    return thread ? { thread, changed, pullRequestsChanged } : null;
  }

  /** Soft-delete a thread by setting deleted_at and status to "deleted". */
  softDelete(id: string): boolean {
    const now = new Date().toISOString();
    return this.orm.transaction((tx) => {
      const result = runChanges(tx
        .update(threads)
        .set({ deletedAt: now, status: "deleted", updatedAt: now })
        .where(eq(threads.id, id))
        );
      if (result.changes > 0) {
        tx.delete(turnResumeSchedules).where(eq(turnResumeSchedules.threadId, id)).run();
        tx.update(pullRequestReviewLinks)
          .set({ primaryThreadId: null, updatedAt: now })
          .where(eq(pullRequestReviewLinks.primaryThreadId, id))
          .run();
        tx.update(threads)
          .set({ delegationCoordinatorThreadId: null, updatedAt: now })
          .where(and(
            eq(threads.delegationCoordinatorThreadId, id),
            sql`${threads.workspaceId} != (SELECT workspace_id FROM threads WHERE id = ${id})`,
          ))
          .run();
      }
      return result.changes > 0;
    });
  }

  /** Permanently remove a thread record from the database. */
  hardDelete(id: string, options: { preserveActiveDescendants?: boolean } = {}): boolean {
    return this.db.transaction(() => {
      if (options.preserveActiveDescendants) this.detachActiveDescendants(id);
      // TEMP queue lives only on this connection, so it stays outside the drizzle schema.
      this.db.exec(`
        DROP TABLE IF EXISTS canonical_thread_delete_queue;
        CREATE TEMP TABLE canonical_thread_delete_queue (
          id TEXT PRIMARY KEY NOT NULL,
          child_cursor TEXT
        )
      `);
      const enqueue = this.db.prepare(
        "INSERT OR IGNORE INTO canonical_thread_delete_queue (id, child_cursor) VALUES (?, NULL)",
      );
      enqueue.run(id);
      const selectBatch = this.db.prepare(`
        SELECT id, child_cursor
        FROM canonical_thread_delete_queue
        ORDER BY id
        LIMIT ?
      `);
      const selectChildren = this.db.prepare(`
        SELECT id
        FROM threads
        WHERE parent_thread_id = ?
          AND (? IS NULL OR id > ?)
        ORDER BY id
        LIMIT ?
      `);
      const deleteActions = this.db.prepare(`
        DELETE FROM canonical_collaboration_actions
        WHERE source_thread_id = ? OR target_thread_id = ?
      `);
      const deleteThread = this.db.prepare("DELETE FROM threads WHERE id = ?");
      const dequeue = this.db.prepare("DELETE FROM canonical_thread_delete_queue WHERE id = ?");
      const updateCursor = this.db.prepare(
        "UPDATE canonical_thread_delete_queue SET child_cursor = ? WHERE id = ?",
      );
      let deletedRoot = false;
      while (true) {
        const batch = selectBatch.all(CANONICAL_CHILD_DELETE_BATCH_SIZE) as Array<{
          id: string;
          child_cursor: string | null;
        }>;
        if (batch.length === 0) break;
        for (const row of batch) {
          const children = selectChildren.all(
            row.id,
            row.child_cursor,
            row.child_cursor,
            CANONICAL_CHILD_DELETE_BATCH_SIZE,
          ) as Array<{ id: string }>;
          for (const child of children) enqueue.run(child.id);
          if (children.length === CANONICAL_CHILD_DELETE_BATCH_SIZE) {
            updateCursor.run(children[children.length - 1]!.id, row.id);
            continue;
          }
          deleteActions.run(row.id, row.id);
          const result = deleteThread.run(row.id);
          deletedRoot ||= row.id === id && result.changes > 0;
          dequeue.run(row.id);
        }
      }
      return deletedRoot;
    })();
  }

  // Self-referencing recursive CTE stays raw; drizzle has no readable equivalent.
  private detachActiveDescendants(rootThreadId: string): void {
    const activeDescendants = this.db.prepare(
      `WITH RECURSIVE descendants(id) AS (
         SELECT id FROM threads WHERE parent_thread_id = ?
         UNION
         SELECT child.id
         FROM threads AS child
         JOIN descendants AS parent ON child.parent_thread_id = parent.id
       ), active_descendants(id) AS (
         SELECT thread.id
         FROM threads AS thread
         JOIN descendants ON descendants.id = thread.id
         WHERE thread.deleted_at IS NULL
           AND thread.user_completed_at IS NULL
           AND ${independentThreadClause("thread")}
       )
       SELECT active.id
       FROM active_descendants AS active
       JOIN threads AS thread ON thread.id = active.id
       WHERE thread.parent_thread_id NOT IN (SELECT id FROM active_descendants)`,
    ).all(rootThreadId) as Array<{ id: string }>;
    if (activeDescendants.length === 0) return;

    const ids = activeDescendants.map((thread) => thread.id);
    const now = new Date().toISOString();
    this.orm.update(threads)
      .set({ parentThreadId: null, forkedFromMessageId: null, updatedAt: now })
      .where(inArray(threads.id, ids))
      .run();
    this.orm.update(canonicalAgentThreads)
      .set({
        parentThreadId: null,
        rootThreadId: sql`${canonicalAgentThreads.id}`,
        owningParentThreadId: null,
        updatedAt: now,
      })
      .where(inArray(canonicalAgentThreads.id, ids))
      .run();
  }

  /** Update the provider associated with a thread. Returns true if a row was changed. */
  updateProvider(id: string, provider: string): boolean {
    const now = new Date().toISOString();
    const result = runChanges(this.orm
      .update(threads)
      .set({ provider, sdkSessionId: keepSessionOnlyForProvider(provider), updatedAt: now })
      .where(eq(threads.id, id))
      );

    return result.changes > 0;
  }

  /** Update the model associated with a thread. Returns true if a row was changed. */
  updateModel(id: string, model: string): boolean {
    const now = new Date().toISOString();
    const result = runChanges(this.orm
      .update(threads)
      .set({ model, updatedAt: now })
      .where(eq(threads.id, id))
      );

    return result.changes > 0;
  }

  /**
   * Record the session a provider reported for the thread. The per-provider row is always written under
   * the given provider. The legacy `threads.sdk_session_id` column is the active provider's session, so
   * it is mirrored only when that provider owns the thread now. Returns false when the thread is gone.
   */
  updateSdkSessionId(id: string, providerId: string, sdkSessionId: string): boolean {
    return this.db.transaction(() => {
      const activeProvider = this.providerOf(id);
      if (activeProvider === null) return false;
      if (activeProvider === providerId) {
        runChanges(this.orm
          .update(threads)
          .set({ sdkSessionId, updatedAt: new Date().toISOString() })
          .where(eq(threads.id, id)));
      }
      this.recordProviderSession(id, providerId, sdkSessionId);
      return true;
    })();
  }

  /**
   * Forget the provider's session on the thread. The legacy column is cleared only when that provider
   * owns the thread now; another provider's session is never touched. Returns false when the thread is gone.
   */
  clearSdkSessionId(id: string, providerId: string): boolean {
    return this.db.transaction(() => {
      const activeProvider = this.providerOf(id);
      if (activeProvider === null) return false;
      if (activeProvider === providerId) {
        runChanges(this.orm
          .update(threads)
          .set({ sdkSessionId: null, updatedAt: new Date().toISOString() })
          .where(eq(threads.id, id)));
      }
      this.providerSessions.remove(id, providerId);
      return true;
    })();
  }

  private providerOf(threadId: string): string | null {
    return this.orm.select({ provider: threads.provider }).from(threads).where(eq(threads.id, threadId)).get()?.provider ?? null;
  }

  /**
   * Remember the provider's session. A repeated cursor for the session already recorded keeps its
   * watermark. A new session starts at 0 because a cursor report proves nothing about coverage; only a
   * completed turn does, and it advances the mark through `markSeen`. A stale low mark costs one resend.
   */
  private recordProviderSession(threadId: string, providerId: string, sessionId: string): void {
    if (this.providerSessions.find(threadId, providerId)?.sessionId === sessionId) return;
    this.providerSessions.upsert({ threadId, providerId, sessionId, lastSeenSequence: 0 });
  }

  /** Persist the latest context window usage for a thread.
   * Window-only probes preserve the previous occupancy. */
  updateContextUsage(id: string, lastContextTokens: number | undefined, contextWindow?: number): boolean {
    const now = new Date().toISOString();
    const result = runChanges(this.orm
      .update(threads)
      .set({
        ...(lastContextTokens === undefined ? {} : { lastContextTokens }),
        ...(contextWindow === undefined ? {} : { contextWindow }),
        updatedAt: now,
      })
      .where(eq(threads.id, id))
      );
    return result.changes > 0;
  }

  /** Persist model, provider, and supplied composer settings in one atomic update. */
  updateSettings(id: string, settings: ThreadSettings): boolean {
    const set = buildSettingsSet(settings);
    if (Object.keys(set).length === 0) return false;
    const sessionAfterProviderChange = settings.provider === undefined
      ? {}
      : { sdkSessionId: keepSessionOnlyForProvider(settings.provider) };

    const result = runChanges(this.orm
      .update(threads)
      .set({ ...set, ...sessionAfterProviderChange, updatedAt: new Date().toISOString() })
      .where(eq(threads.id, id))
      );
    return result.changes > 0;
  }

  /**
   * Make `settings.provider` the thread's provider once that provider accepted a switching turn.
   *
   * The legacy `sdk_session_id` column follows the new provider's own row. A fresh target may hold an
   * older row from before the switch (`staleSessionId`); that session is not the one just started, so
   * the column stays empty until the new session reports and overwrites the row.
   * Admission reserves the marker's sequence before dispatch so a delayed save still precedes the assistant.
   */
  commitProviderSwitch(id: string, settings: ThreadSettings & { provider: string }, staleSessionId: string | null, fromProvider: string, handoffId: string, markerSequence?: number) {
    return this.db.transaction(() => {
      const thread = this.findById(id);
      if (!thread) throw new Error(`Thread not found: ${id}`);
      const priorProviders = (thread.providers_used ?? [fromProvider]).filter((provider) => provider !== settings.provider);
      const providersUsed = [...priorProviders, settings.provider];
      const row = this.providerSessions.find(id, settings.provider);
      const sdkSessionId = row && row.sessionId !== staleSessionId ? row.sessionId : null;
      runChanges(this.orm
        .update(threads)
        .set({ ...buildSettingsSet(settings), sdkSessionId, providersUsed: JSON.stringify(providersUsed), updatedAt: new Date().toISOString() })
        .where(eq(threads.id, id)));
      const messages = new MessageStore(this.db);
      const fromName = providerDisplayName(fromProvider);
      const toName = providerDisplayName(settings.provider);
      const marker = messages.createProviderSwitch(id, `Switched from ${fromName} to ${toName}`,
        markerSequence ?? messages.getLatestSequenceIncludingInternal(id) + 1, { fromProvider, toProvider: settings.provider, handoffId });
      return { providersUsed, marker };
    })();
  }

  /** Read the relocation state without exposing it in the thread summary. */
  readRelocation(id: string) {
    const row = this.orm.select({
      workspaceId: threads.relocationWorkspaceId,
      freshSession: threads.relocationFreshSession,
      noteGeneration: threads.relocationNoteGeneration,
      notePending: threads.relocationNotePending,
    }).from(threads).where(eq(threads.id, id)).get();
    return row && row.noteGeneration !== null ? { ...row, noteGeneration: row.noteGeneration } : null;
  }

  /** Tie the hidden payload to the execution that can consume it on success. */
  recordRelocationTurn(id: string, use: NonNullable<typeof threads.$inferSelect.relocationTurn>): void {
    this.orm.update(threads).set({ relocationTurn: use }).where(eq(threads.id, id)).run();
  }

  /** Clear only the relocation state used by this completed execution. */
  completeRelocationTurn(id: string, executionId: string): void {
    const row = this.orm.select({
      use: threads.relocationTurn,
      noteGeneration: threads.relocationNoteGeneration,
    }).from(threads).where(eq(threads.id, id)).get();
    if (row?.use?.executionId !== executionId) return;
    const { use, noteGeneration } = row;
    this.orm.update(threads).set({
      relocationTurn: null,
      ...(use.freshSession ? { relocationFreshSession: false } : {}),
      ...(use.noteGeneration !== null && use.noteGeneration === noteGeneration ? { relocationNotePending: false } : {}),
    }).where(eq(threads.id, id)).run();
  }

  /** Change placement, retention, session ownership, and the timeline together. */
  moveToProject(id: string, destination: Pick<Workspace, "id" | "path" | "is_git_repo">, placement: ThreadMovePlacement, now: string) {
    const detachedBase = placement.kind === "new-worktree" && placement.source.kind === "branch" ? placement.source.branch : null;
    const newCheckoutState = detachedBase === null ? "named" : "branchless";
    const checkout = placement.kind !== "local"
      ? {
        mode: "worktree" as const, worktreePath: placement.worktreePath,
        checkoutState: placement.kind === "existing-worktree" ? placement.checkoutState : newCheckoutState,
        baseBranch: placement.kind === "existing-worktree" ? placement.baseBranch : detachedBase,
      }
      : { mode: "direct" as const, checkoutState: "named" as const, worktreePath: null, baseBranch: null };

    return this.db.transaction(() => {
      const thread = this.findById(id);
      const workspaces = new WorkspaceStore(this.db);
      if (!isOpenNoProjectThread(thread, thread && workspaces.findById(thread.workspace_id))) {
        return { status: "not-no-project" as const };
      }
      const project = workspaces.findById(destination.id);
      if (project?.kind !== "project") return { status: "destination-missing" as const };
      if (project.path !== destination.path || project.is_git_repo !== destination.is_git_repo) {
        return { status: "failed" as const, cause: "other" as const, error: "The destination project changed while the move was preparing." };
      }
      this.orm.update(threads).set({
        workspaceId: project.id, branch: placement.branch, ...checkout,
        worktreeManaged: placement.kind === "new-worktree" ? 1 : 0, headSha: null,
        sdkSessionId: null, updatedAt: now,
        relocationWorkspaceId: thread.workspace_id, relocationFreshSession: true,
        relocationNoteGeneration: sql`coalesce(${threads.relocationNoteGeneration}, 0) + 1`,
        relocationNotePending: true, relocationTurn: null,
      }).where(eq(threads.id, id)).run();
      // The source workspace's retention sweep cascades through canonical threads.
      this.orm.update(canonicalAgentThreads).set({ workspaceId: project.id })
        .where(eq(canonicalAgentThreads.id, id)).run();
      workspaces.recordNoProjectMoveOut(thread.workspace_id, now);
      this.providerSessions.removeAll(id);
      const marker = new MessageStore(this.db).createThreadMove(id, threadMoveMarker(project.name, placement), now);
      const startup = placement.kind === "new-worktree" ? this.bindMoveWorktree(id, project.id, placement, now) : undefined;
      const updated = this.findById(id);
      if (!updated) throw new Error(`Moved thread not found: ${id}`);
      return { status: "moved" as const, thread: updated, marker, startup };
    })();
  }

  /** Read the placement and marker written by this move's transaction. */
  findCommittedProjectMove(id: string, workspaceId: string, placement: ThreadMovePlacement, timestamp: string) {
    const thread = this.findById(id);
    if (thread?.workspace_id !== workspaceId || !matchesMovePlacement(thread, placement)) return undefined;
    const marker = this.findMoveMarker(id, timestamp);
    if (marker?.threadMove?.target !== placement.kind) return undefined;
    const result = { status: "moved" as const, thread, marker };
    if (placement.kind !== "new-worktree") return { ...result, startup: undefined };
    const startup = new ThreadStartupStore(this.db).findById(placement.moveId);
    if (startup?.threadId !== id) return undefined;
    return { ...result, startup };
  }

  private findMoveMarker(id: string, timestamp: string) {
    const row = this.orm.select({ id: messages.id }).from(messages)
      .where(and(eq(messages.threadId, id), eq(messages.timestamp, timestamp), isNotNull(messages.threadMove)))
      .orderBy(desc(messages.sequence)).get();
    return row && new MessageStore(this.db).findById(row.id);
  }

  /** Match the recorded path and the canonical spelling returned by Git. */
  async hasOtherThreadAtWorktree(threadId: string, worktreePath: string): Promise<boolean> {
    const { platform } = hostRuntime;
    const candidates = this.orm.select({ path: threads.worktreePath }).from(threads)
      .where(and(ne(threads.id, threadId), isNotNull(threads.worktreePath))).all();
    const paths = [normalizeWorktreePath(worktreePath, platform), await normalizePathForComparisonAsync(worktreePath, platform)];
    for (const { path } of candidates) {
      if (path === null) continue;
      if (paths.includes(normalizeWorktreePath(path, platform))) return true;
      if (paths.includes(await normalizePathForComparisonAsync(path, platform))) return true;
    }
    return false;
  }

  /** Reset sessions for sharers and re-arm corrected folder notes in the conversion transaction. */
  convertWorkspaceSharers(workspaceId: string, projectName: string, branch: string, now: string) {
    this.orm.update(threads).set({
      relocationNoteGeneration: sql`coalesce(${threads.relocationNoteGeneration}, 0) + 1`,
      relocationNotePending: true,
    }).where(eq(threads.relocationWorkspaceId, workspaceId)).run();

    const messages = new MessageStore(this.db);
    const sharers = this.listAllByWorkspace(workspaceId).filter((thread) => thread.deleted_at === null);
    return sharers.map((thread) => {
      this.providerSessions.removeAll(thread.id);
      this.orm.update(threads).set({
        branch, mode: "direct", worktreePath: null, worktreeManaged: 0,
        checkoutState: "named", baseBranch: null, headSha: null, sdkSessionId: null, updatedAt: now,
        relocationWorkspaceId: null, relocationFreshSession: true,
        relocationNoteGeneration: 0, relocationNotePending: false, relocationTurn: null,
      }).where(eq(threads.id, thread.id)).run();
      const marker = messages.createThreadMove(thread.id, { target: "new-project", projectName }, now);
      const updated = this.findById(thread.id);
      if (!updated) throw new Error(`Moved thread not found: ${thread.id}`);
      return { thread: updated, marker };
    });
  }

  /** Persist the exact checkout that may need cleanup after interruption. */
  recordMoveWorktree(move: Omit<ThreadMoveWorktree, "pathClaimed" | "state" | "updatedAt">): void {
    this.orm.insert(threadMoveWorktrees).values({
      ...move, state: "provisioning", updatedAt: move.createdAt,
    }).run();
  }

  /** Record that mkdir succeeded, so an empty directory can be cleaned up. */
  markMoveWorktreePathClaimed(id: string, now: string): void {
    const result = runChanges(this.orm.update(threadMoveWorktrees)
      .set({ pathClaimed: true, updatedAt: now })
      .where(and(eq(threadMoveWorktrees.id, id), eq(threadMoveWorktrees.state, "provisioning"))));
    if (result.changes !== 1) throw new Error("The move's worktree record is missing");
  }

  /** Record checkout ownership after Git successfully creates the worktree. */
  markMoveWorktreeCreated(id: string, now: string): void {
    const result = runChanges(this.orm.update(threadMoveWorktrees)
      .set({ state: "checkout-created", updatedAt: now })
      .where(and(eq(threadMoveWorktrees.id, id), eq(threadMoveWorktrees.state, "provisioning"), eq(threadMoveWorktrees.pathClaimed, true))));
    if (result.changes !== 1) throw new Error("The move's worktree record is missing");
  }

  /** Read worktree moves that have yet to commit their thread binding. */
  listProvisioningMoveWorktrees(): ThreadMoveWorktree[] {
    return this.orm.select().from(threadMoveWorktrees)
      .where(ne(threadMoveWorktrees.state, "bound")).all();
  }

  /** Discard a provisioning record after its checkout has been handled. */
  deleteProvisioningMoveWorktree(id: string): void {
    this.orm.delete(threadMoveWorktrees).where(and(
      eq(threadMoveWorktrees.id, id), ne(threadMoveWorktrees.state, "bound"),
    )).run();
  }

  private bindMoveWorktree(threadId: string, workspaceId: string, placement: Extract<ThreadMovePlacement, { kind: "new-worktree" }>, now: string) {
    const { moveId, worktreePath, branch } = placement;
    const bound = runChanges(this.orm.update(threadMoveWorktrees)
      .set({ state: "bound", updatedAt: now })
      .where(and(
        eq(threadMoveWorktrees.id, moveId), eq(threadMoveWorktrees.threadId, threadId),
        eq(threadMoveWorktrees.workspaceId, workspaceId), eq(threadMoveWorktrees.state, "checkout-created"),
        eq(threadMoveWorktrees.worktreePath, worktreePath), eq(threadMoveWorktrees.branch, branch),
      )));
    if (bound.changes !== 1) throw new Error("The move's worktree record is missing");

    const startups = new ThreadStartupStateStore(new ThreadStartupStore(this.db), () => new Date(now));
    startups.start({ startupId: moveId, workspaceId, kind: "managed-worktree" });
    startups.bindThread(moveId, threadId);
    startups.advance(moveId, "thread");
    startups.advance(moveId, "worktree", { phase: "worktree", mode: "created", folderName: NodePath.basename(worktreePath), path: worktreePath });
    new WorkspaceEnvironmentAutomaticStore(this.db, () => now).queueSetup(threadId);
    return startups.advance(moveId, "setup");
  }

  /** Change planning progress only while Plan mode still owns the thread. */
  updatePlanPhase(id: string, phase: PlanPhase | null): boolean {
    return this.db.prepare(`UPDATE threads SET plan_phase = ?, updated_at = ?
      WHERE id = ? AND plan_phase IS NOT ? AND (? IS NULL OR interaction_mode = 'plan')`)
      .run(phase, new Date().toISOString(), id, phase, phase).changes > 0;
  }

  /** Update a thread's display title. Returns true if a row was changed. */
  updateTitle(id: string, title: string): boolean {
    const now = new Date().toISOString();
    const result = runChanges(this.orm
      .update(threads)
      .set({ title, updatedAt: now })
      .where(eq(threads.id, id))
      );

    return result.changes > 0;
  }

  /** Replace a seed title only while it remains unchanged. */
  replaceTitleIfUnchanged(id: string, expectedTitle: string, title: string): boolean {
    return runChanges(this.orm.update(threads).set({ title })
      .where(and(eq(threads.id, id), eq(threads.title, expectedTitle)))).changes > 0;
  }

  /** Persist the latest compaction summary for a thread. Overwrites any previous value. */
  updateCompactSummary(threadId: string, summary: string): void {
    this.orm
      .update(threads)
      .set({ lastCompactSummary: summary, updatedAt: new Date().toISOString() })
      .where(eq(threads.id, threadId))
      .run();
  }

  /**
   * Count active (non-deleted) threads for each workspace id in the list.
   * Returns a Map keyed by workspace id. Workspace ids with no active threads are omitted.
   */
  countActiveByWorkspaceIds(ids: string[]): Map<string, number> {
    if (ids.length === 0) return new Map();
    const rows = this.orm
      .select({ id: threads.workspaceId, n: sql<number>`COUNT(*)` })
      .from(threads)
      .where(and(
        inArray(threads.workspaceId, ids),
        isNull(threads.deletedAt),
        isNull(threads.userCompletedAt),
        subagentVisibility,
      ))
      .groupBy(threads.workspaceId)
      .all();
    return new Map(rows.map((r) => [r.id, r.n]));
  }

  /** Set lineage fields on a thread. Used when thread creation is handled by ThreadService. */
  updateLineage(id: string, parentThreadId: string, forkedFromMessageId: string): boolean {
    const now = new Date().toISOString();
    const result = runChanges(this.orm
      .update(threads)
      .set({ parentThreadId, forkedFromMessageId, updatedAt: now })
      .where(eq(threads.id, id))
      );
    return result.changes > 0;
  }

  /** Read delegated children before deleting their coordinator and task receipts. */
  listDelegatedChildren(coordinatorThreadId: string): Thread[] {
    return this.orm.select(threadSelection).from(threads)
      .leftJoin(turnResumeSchedules, eq(turnResumeSchedules.threadId, threads.id))
      .where(eq(threads.delegationCoordinatorThreadId, coordinatorThreadId)).all().map(rowToThread);
  }

  /**
   * Detach delegated children with pending or running turns, or with an unfinished startup and no
   * turn yet, so deleting their coordinator preserves unfinished work. Activity is the child's turn
   * and startup state, not user completion, because a hidden delegated child is never completed by
   * the user. Once a turn exists it decides, as in `deriveTaskState`, so a stale startup record
   * cannot keep a finished child.
   */
  detachActiveDelegatedChildren(coordinatorThreadId: string): string[] {
    const anyTurn = this.orm.select({ id: canonicalAgentTurns.id }).from(canonicalAgentTurns)
      .where(eq(canonicalAgentTurns.threadId, threads.id));
    const runningTurn = this.orm.select({ id: canonicalAgentTurns.id }).from(canonicalAgentTurns)
      .where(and(eq(canonicalAgentTurns.threadId, threads.id), inArray(canonicalAgentTurns.status, ["Pending", "Running"])));
    const unfinishedStartup = this.orm.select({ id: threadStartups.startupId }).from(threadStartups)
      .where(and(eq(threadStartups.threadId, threads.id), inArray(threadStartups.state, ["pending", "running", "blocked"])));
    return this.orm.update(threads)
      .set({ delegationCoordinatorThreadId: null, updatedAt: new Date().toISOString() })
      .where(and(eq(threads.delegationCoordinatorThreadId, coordinatorThreadId), isNull(threads.deletedAt),
        or(sql`EXISTS ${runningTurn}`, and(sql`EXISTS ${unfinishedStartup}`, sql`NOT EXISTS ${anyTurn}`))))
      .returning({ id: threads.id }).all().map((row) => row.id);
  }

  /** Persist ownership for a thread created by a paired external integration. */
  updateExternalCreator(id: string, integrationId: string): boolean {
    return runChanges(this.orm
      .update(threads)
      .set({ createdByIntegrationId: integrationId, updatedAt: new Date().toISOString() })
      .where(eq(threads.id, id))).changes > 0;
  }

  /** Count active capacity owned by one paired external integration. */
  countActiveByIntegration(integrationId: string): number {
    const row = this.orm
      .select({ count: sql<number>`COUNT(*)` })
      .from(threads)
      .where(and(
        eq(threads.createdByIntegrationId, integrationId),
        isNull(threads.deletedAt),
        inArray(threads.status, ["active", "paused"]),
        subagentVisibility,
      ))
      .get();
    return row!.count;
  }

  /**
   * Find all threads in a workspace that have a worktree_path set (both active and deleted).
   * Used during workspace deletion to know which threads need filesystem cleanup.
   */
  findWorktreeThreadsByWorkspace(workspaceId: string): Thread[] {
    const rows = this.orm
      .select(threadSelection)
      .from(threads)
      .leftJoin(turnResumeSchedules, eq(turnResumeSchedules.threadId, threads.id))
      .where(and(eq(threads.workspaceId, workspaceId), isNotNull(threads.worktreePath)))
      .all();
    return rows.map(rowToThread);
  }

  /**
   * List ALL threads for a workspace regardless of deletion status.
   * Used during workspace hard-delete reconciliation.
   */
  listAllByWorkspace(workspaceId: string): Thread[] {
    const rows = this.orm
      .select(threadSelection)
      .from(threads)
      .leftJoin(turnResumeSchedules, eq(turnResumeSchedules.threadId, threads.id))
      .where(eq(threads.workspaceId, workspaceId))
      .all();
    return rows.map(rowToThread);
  }

  /**
   * Nullify parent_thread_id and forked_from_message_id on threads in OTHER workspaces
   * that reference threads in the given workspace. Prevents dangling references
   * when a workspace is deleted.
   */
  nullifyExternalLineage(workspaceId: string): number {
    const result = runChanges(this.orm
      .update(threads)
      .set({
        parentThreadId: null,
        forkedFromMessageId: null,
        delegationCoordinatorThreadId: null,
        updatedAt: new Date().toISOString(),
      })
      .where(and(
        sql`${threads.parentThreadId} IN (SELECT id FROM threads WHERE workspace_id = ${workspaceId})`,
        ne(threads.workspaceId, workspaceId),
      ))
      );
    return result.changes;
  }

  /**
   * Count active (non-deleted) threads on a given branch in the same workspace,
   * excluding a specific thread. Used to decide whether a branch is safe to delete.
   */
  countActiveByBranch(threadId: string, branch: string): number {
    const row = this.orm
      .select({ count: sql<number>`COUNT(*)` })
      .from(threads)
      .where(and(
        sql`${threads.workspaceId} = (SELECT workspace_id FROM threads WHERE id = ${threadId})`,
        eq(threads.branch, branch),
        ne(threads.id, threadId),
        isNull(threads.deletedAt),
        subagentVisibility,
      ))
      .get();
    return row!.count;
  }

  /** List bounded active sibling worktree paths for canonical ownership checks. */
  listActiveSiblingWorktreePaths(
    threadId: string,
    limit = MAX_ACTIVE_WORKTREE_OWNERSHIP_PATHS,
  ): ActiveWorktreePathSet {
    const boundedLimit = Math.max(
      1,
      Math.min(MAX_ACTIVE_WORKTREE_OWNERSHIP_PATHS, Math.trunc(limit)),
    );
    const rows = this.orm
      .select({ worktreePath: threads.worktreePath })
      .from(threads)
      .where(and(
        sql`${threads.workspaceId} = (SELECT workspace_id FROM threads WHERE id = ${threadId})`,
        ne(threads.id, threadId),
        isNull(threads.deletedAt),
        isNotNull(threads.worktreePath),
      ))
      .limit(boundedLimit + 1)
      .all();
    return {
      paths: rows.slice(0, boundedLimit).map((row) => row.worktreePath!),
      truncated: rows.length > boundedLimit,
    };
  }
}
