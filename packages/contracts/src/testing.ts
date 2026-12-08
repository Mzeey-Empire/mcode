import type { ApprovalRequest } from "./models/approval.js";
import type { Workspace } from "./models/workspace.js";
import type { Thread } from "./models/thread.js";
import type { Message } from "./models/message.js";
import type { PullRequestObservation, ThreadPullRequest } from "./models/thread-pull-request.js";
import type { ThreadAttention } from "./models/thread-attention.js";
import type { ThreadStartup } from "./thread-startup.js";
import type { BackgroundCommand } from "./models/tool-call-record.js";
import type { ReviewState } from "./models/review-comparison.js";
import type { CheckRun, ChecksStatus, LinkChecks } from "./github.js";
import type { PullRequestStackMembership } from "./models/pull-request-stack.js";
import type { PullRequestChecksSummary } from "./pull-requests.js";
import type { SubagentRosterEntry } from "./models/subagent-roster.js";

const DEFAULT_TIMESTAMP = "2026-01-01T00:00:00.000Z";

/** Build a pending direct startup with valid defaults for contract consumers' tests. */
export function createMockThreadStartup(overrides: Partial<ThreadStartup> = {}): ThreadStartup {
  return {
    startupId: crypto.randomUUID(),
    workspaceId: "workspace-1",
    kind: "direct",
    state: "pending",
    phase: "thread",
    steps: [{ phase: "thread", state: "pending" }, { phase: "agent", state: "pending" }],
    transcript: [],
    cancellation: "none",
    revision: 1,
    failureSeenAt: null,
    createdAt: DEFAULT_TIMESTAMP,
    updatedAt: DEFAULT_TIMESTAMP,
    ...overrides,
  };
}

/** Build Review state for a clean Git checkout with no published branch or comparison base. */
export function createMockGitReviewState(
  overrides?: Partial<Extract<ReviewState, { isGitRepo: true }>>,
): Extract<ReviewState, { isGitRepo: true }> {
  return {
    isGitRepo: true,
    head: "a".repeat(40),
    branch: "main",
    uncommitted: { staged: 0, unstaged: 0, untracked: 0 },
    commitsAhead: null,
    published: null,
    branchDefault: { unavailable: "no-base" },
    ...overrides,
  };
}

/** Build a linked PR with valid defaults for contract consumers' tests. */
export function createMockThreadPullRequest(overrides: Partial<ThreadPullRequest> = {}): ThreadPullRequest {
  return {
    number: 42, state: "open", title: null, url: "https://github.com/o/r/pull/42",
    repository: "o/r", source: "manual", linkVersion: "1", ...overrides,
  };
}

/** Build what one GitHub read says about a pull request, the input of a link write. */
export function createMockPullRequestObservation(overrides: Partial<PullRequestObservation> = {}): PullRequestObservation {
  return { number: 42, state: "open", title: null, url: "https://github.com/o/r/pull/42", ...overrides };
}

/**
 * Build the stack GitHub reports for pull requests given bottom first. Every member is open and ready until
 * `overrides` says otherwise.
 */
export function createMockPullRequestStackMembership(
  numbers: readonly number[],
  overrides: Partial<PullRequestStackMembership> = {},
): PullRequestStackMembership {
  return {
    number: 1,
    baseRefName: "main",
    members: numbers.map((number) => ({ number, state: "open", draft: false, readiness: "ready" })),
    ...overrides,
  };
}

/**
 * Build the checks of one link. `counts` expands to that many failing, running and passing runs, and the
 * aggregate follows them the way the server computes it (failing first, then running).
 */
export function createMockChecksStatus(
  counts: { failing?: number; running?: number; passing?: number } = {},
  fetchedAt = 1,
): ChecksStatus {
  const { failing = 0, running = 0, passing = 0 } = counts;
  const run = (name: string, status: CheckRun["status"], conclusion: CheckRun["conclusion"]): CheckRun =>
    ({ name, status, conclusion, durationMs: null, startedAt: null });
  const runs = [
    ...Array.from({ length: failing }, (_, index) => run(`failing-${index}`, "completed", "failure")),
    ...Array.from({ length: running }, (_, index) => run(`running-${index}`, "in_progress", null)),
    ...Array.from({ length: passing }, (_, index) => run(`passing-${index}`, "completed", "success")),
  ];
  const aggregate = failing > 0 ? "failing" : running > 0 ? "pending" : passing > 0 ? "passing" : "no_checks";
  return { aggregate, runs, fetchedAt };
}

/**
 * Build the checks summary of a Pull requests screen row. The counts default to one run in the group the
 * state names (neutral and unknown have none) and `counts` overrides them.
 */
export function createMockPullRequestChecks(
  state: PullRequestChecksSummary["state"] = "passing",
  counts: Partial<Pick<PullRequestChecksSummary, "failing" | "running" | "passing">> = {},
): PullRequestChecksSummary {
  return {
    state,
    failing: state === "failing" ? 1 : 0,
    running: state === "pending" ? 1 : 0,
    passing: state === "passing" ? 1 : 0,
    ...counts,
  };
}

/** Build one link's checks read at generation `g1` unless a test names another. */
export function createMockLinkChecks(overrides: Partial<LinkChecks> = {}): LinkChecks {
  return { prNumber: 42, linkVersion: "g1", checks: createMockChecksStatus(), ...overrides };
}

/** Build quiet thread attention: no wait, no settled turn, nothing running after the turn. */
export function createMockThreadAttention(overrides: Partial<ThreadAttention> = {}): ThreadAttention {
  return {
    threadId: "thread-1", waiting: null, lastTurn: null, seen: { sequence: null, at: null },
    descendants: "none", restartFailure: null, ...overrides,
  };
}

/** Build a running Claude subagent roster entry whose optional facts are all unknown. */
export function createMockSubagentRosterEntry(overrides: Partial<SubagentRosterEntry> = {}): SubagentRosterEntry {
  return {
    id: "call:agent-1", provider: "claude", title: "Read detection module", prompt: null, subagentType: null,
    model: null, reasoningEffort: null, stepCount: 0, latestStep: null, resultSummary: null, status: "running",
    startedAt: DEFAULT_TIMESTAMP, endedAt: null, tier: "meta", canStop: false,
    sourceToolCallId: "agent-1", childThreadId: null, sourceMessageId: null, parentEntryId: null,
    ...overrides,
  };
}

/** Build a running, unawaited background command. */
export function createMockBackgroundCommand(overrides: Partial<BackgroundCommand> = {}): BackgroundCommand {
  return {
    toolCallId: "tool-1", taskId: "task-1", label: "bun run build", startedAt: DEFAULT_TIMESTAMP,
    status: "running", awaited: false, ...overrides,
  };
}

/** A valid approval used to arrange transport and store tests. */
export function createMockApproval(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    requestId: "req-1", threadId: "thread-1", providerId: "codex", requestedAt: "2026-10-10T10:00:00Z",
    subject: { kind: "command", command: "git status" },
    choices: [{ id: "allow", intent: "allow_once", label: "Allow once" }, { id: "deny", intent: "deny", label: "Deny" }],
    origin: { kind: "agent" }, ...overrides,
  };
}

/**
 * Build a mock {@link Workspace} with stable defaults for tests.
 * Override any field via the `overrides` argument; the returned object is a
 * fresh shallow copy so callers can freely mutate it without affecting siblings.
 */
export function createMockWorkspace(
  overrides?: Partial<Workspace>,
): Workspace {
  return {
    id: crypto.randomUUID(),
    name: "test-project",
    path: "/tmp/test-project",
    kind: "project",
    provider_config: {},
    is_git_repo: true,
    created_at: DEFAULT_TIMESTAMP,
    updated_at: DEFAULT_TIMESTAMP,
    pinned: false,
    last_opened_at: null,
    sort_order: 0,
    deleted_at: null,
    icon_path: null,
    ...overrides,
  };
}

/** Build a mock `Thread` with stable defaults for tests. */
export function createMockThread(overrides?: Partial<Thread>): Thread {
  return {
    id: crypto.randomUUID(),
    workspace_id: crypto.randomUUID(),
    title: "Test Thread",
    status: "active",
    mode: "direct",
    worktree_path: null,
    branch: "main",
    checkout_state: "named",
    base_branch: null,
    head_sha: null,
    worktree_managed: false,
    issue_number: null,
    pull_requests: [],
    sdk_session_id: null,
    created_at: DEFAULT_TIMESTAMP,
    updated_at: DEFAULT_TIMESTAMP,
    last_activity_at: DEFAULT_TIMESTAMP,
    model: null,
    provider: "claude",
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
    orchestration_mode: null,
    permission_mode: null,
    thinking: null,
    fast_mode: null,
    devin_mode: null,
    default_open_in_app: null,
    parent_thread_id: null,
    delegation_coordinator_thread_id: null,
    forked_from_message_id: null,
    last_compact_summary: null,
    plan_phase: null,
    has_file_changes: false,
    ...overrides,
  };
}

/** Build a mock {@link Message} with stable defaults for tests. */
export function createMockMessage(overrides?: Partial<Message>): Message {
  return {
    id: crypto.randomUUID(),
    thread_id: crypto.randomUUID(),
    role: "user",
    content: "Hello",
    tool_calls: null,
    files_changed: null,
    cost_usd: null,
    tokens_used: null,
    timestamp: DEFAULT_TIMESTAMP,
    sequence: 1,
    attachments: null,
    ...overrides,
  };
}
