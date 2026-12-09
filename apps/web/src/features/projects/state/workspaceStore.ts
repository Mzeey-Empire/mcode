import { create } from "zustand";
import { reportLaunchMark } from "@/transport/launch-marks";
import { type PullRequestPick, type ThreadPullRequest, type ThreadPullRequestState } from "@mcode/contracts/models/thread-pull-request";
import type { Workspace, Thread, PermissionMode, WorktreeInfo, AttachmentMeta } from "@/transport";
import {
  type WorkspaceThread,
  buildPlaceholderWorkspaceThread,
  type ClientPreparingContext,
  titleFromMessageContent,
} from "@/lib/workspace-thread";
import { ProviderIdSchema } from "@mcode/contracts/models/settings";
import { isDelegatedSubagent } from "@mcode/contracts/models/thread";
import type { LinkChecks, ThreadChecks } from "@mcode/contracts/github";
import {
  acceptLinkChecks, retainLinkChecks, withoutThreadChecks, type LinkChecksCache,
} from "@/features/pull-requests/checks/link-checks";
import { type CreateAndSendResult, type WorkspaceCreateResult } from "@mcode/contracts/ws/methods";
import { type MessageMention } from "@mcode/contracts/models/mention";
import { type PreviewAnnotationBundle } from "@mcode/contracts/models/browser-preview";
import { type SelectedTextComment } from "@mcode/contracts/models/selected-text-comment";
import { type ThreadStartup } from "@mcode/contracts/thread-startup";
import { getTransport } from "@/transport";
import { isPullRequestRepositoryMismatch } from "@/features/conversation/composer/execution/pull-request-pick";
import { useProjectIconStore } from "@/features/projects/icons/projectIconStore";
import { useThreadStartupStore } from "@/features/thread-startup/state/thread-startup-store";
import { scheduleDrainAfterEdit, useThreadStore } from "@/stores/threadStore";
import { deleteThreadRecord, patchThreadRecord } from "@/stores/thread-record";
import { getConversationResidency } from "@/features/conversation/residency/conversation-residency";
import { useTerminalStore } from "@/features/terminal/state/terminalStore";
import { useQueueStore } from "@/stores/queueStore";
import { useTaskStore } from "@/stores/taskStore";
import { useComposerDraftStore, type ComposerDraft } from "@/stores/composerDraftStore";
import { NO_PROJECT_DRAFT_WORKSPACE_ID, useThreadDraftStore } from "@/stores/threadDraftStore";
import { isNoProjectWorkspaceId, isProjectWorkspace, moveProjectRow, projectWorkspaces } from "./project-workspaces";
import { toComposerAttachmentMetas } from "@/features/conversation/composer/draft/composer-attachment-operations";
import { useDiffStore } from "@/stores/diffStore";
import { newThreadOverviewKey, useOverviewStore } from "@/stores/overviewStore";
import { useProjectActionStore } from "@/features/projects/environment/state/project-action-store";
import { usePreviewReferenceQueueStore } from "@/features/preview/state/previewReferenceQueueStore";
import { usePreviewTabsStore } from "@/features/preview/state/previewTabsStore";
import {
  releaseBrowserAutomationThreadScope,
  releaseBrowserAutomationWorkspaceScopes,
} from "@/features/preview/automation/browserAutomationStore";
import type { ApprovalReviewMode, DevinMode, InteractionMode, OrchestrationMode } from "@mcode/contracts/models/enums";
import type { ReasoningLevel } from "@mcode/contracts/models/settings";
import type { ScheduledTurnResume } from "@mcode/contracts/models/turn-recovery";
import type { TurnRuntimeSnapshot } from "@mcode/contracts/models/turn-runtime";
import type { Message } from "@mcode/contracts/models/message";
import { isDetachedWorktree, normalizeWorktreePath, type AttachedWorktree } from "@/lib/worktree";
import {
  emptyWorktreeListing, knownWorktreePaths, withFailedListing, withListedWorktrees, withReassignedPath, worktreeRetryDelayMs, type WorktreeListing,
} from "./worktree-listing";
import { readRememberedComposerMode } from "@/lib/composer-mode-preference";
import { readRememberedStartFromOrigin, rememberStartFromOrigin } from "@/lib/start-from-origin-preference";
import { recordThreadSelection } from "@/lib/thread-switch-telemetry";
import { readRememberedOpenThread, rememberOpenThread } from "@/lib/open-thread-memory";
import { useToastStore } from "@/stores/toastStore";

function unboundStartupResolution(state: ThreadStartup["state"]): "unbound" | "terminal" | "interrupted" {
  if (state === "interrupted") return "interrupted";
  return state === "failed" || state === "cancelled" ? "terminal" : "unbound";
}

const SYNC_THROTTLE_MS = 30_000;
let lastPrSyncTime: number | null = null;
let hydrationRequest = 0;
/** Only the first thread snapshot after a page load may reopen the remembered thread. */
let openThreadRestorePending = true;

async function syncThreadPrs(): Promise<void> {
  const now = Date.now();
  if (lastPrSyncTime !== null && now - lastPrSyncTime < SYNC_THROTTLE_MS) return;
  lastPrSyncTime = now;
  try {
    await getTransport().syncThreadPrs();
  } catch (error) {
    lastPrSyncTime = null;
    console.warn("[threads] PR sync failed", error);
  }
}

function mergeThreadSnapshot(incoming: Thread[], before: ReadonlyMap<string, WorkspaceThread>, current: WorkspaceThread[]): WorkspaceThread[] {
  const currentById = new Map(current.map((thread) => [thread.id, thread]));
  const merged = new Map<string, WorkspaceThread>();
  for (const thread of incoming) {
    const existing = currentById.get(thread.id);
    const atStart = before.get(thread.id);
    if (existing !== atStart) {
      if (existing) merged.set(thread.id, existing);
    } else {
      merged.set(thread.id, thread);
    }
  }
  for (const thread of current) {
    if (thread.clientPreparing || thread.clientError != null || thread !== before.get(thread.id)) {
      merged.set(thread.id, thread);
    }
  }
  return [...merged.values()].filter((thread) => !isDelegatedSubagent(thread));
}

async function clearPreviewResources(workspaceId: string, threadId: string): Promise<void> {
  await usePreviewTabsStore.getState().clearScope(workspaceId, threadId);
  usePreviewReferenceQueueStore.getState().clearThread(threadId);
}

/**
 * Latest title pushed per thread. A generated title can arrive before the creating client has the
 * thread row, and the create response or `thread.created` snapshot then carries the older seed title.
 */
const pushedTitlesByThreadId = new Map<string, string>();

function optimisticCreationSuccessState(
  state: Pick<WorkspaceState, "threads" | "activeThreadId" | "pendingStartupByThreadId">,
  placeholderId: string,
  thread: Omit<CreateAndSendResult, "runtimeSnapshot" | "warnings">,
  warnings: CreateAndSendResult["warnings"],
  pending: PendingThreadCreation | undefined,
) {
  const hydratedThread = hydrateCreatedThread(
    { ...thread, title: pushedTitlesByThreadId.get(thread.id) ?? thread.title },
    pending,
  );
  const createdThread = warnings?.length
    ? { ...hydratedThread, clientWarnings: warnings }
    : hydratedThread;
  const pendingStartupByThreadId = rekeyPendingStartup(
    state.pendingStartupByThreadId,
    placeholderId,
    thread.id,
  );
  return {
    threads: [createdThread, ...state.threads.filter((candidate) => candidate.id !== placeholderId && candidate.id !== thread.id)],
    activeThreadId: state.activeThreadId === placeholderId ? thread.id : state.activeThreadId,
    pendingStartupByThreadId,
    error: null,
  };
}

/** Moves the placeholder's pending-startup entry onto the durable thread id. */
function rekeyPendingStartup(
  map: Readonly<Record<string, PendingStartup>>,
  placeholderId: string,
  threadId: string,
): Readonly<Record<string, PendingStartup>> {
  const carried = map[placeholderId];
  // A missing placeholder entry means the startup already resolved before the
  // RPC returned (terminal pushes arrive ahead of the response on dispatch
  // paths). Rebuilding it would strand a resolved startup as still pending.
  if (!carried && !(threadId in map)) return map;
  const next = { ...map };
  delete next[placeholderId];
  if (carried) next[threadId] = carried;
  else delete next[threadId];
  return next;
}

function hydrateCreatedThread(
  thread: Omit<CreateAndSendResult, "runtimeSnapshot" | "warnings">,
  pending: PendingThreadCreation | undefined,
): WorkspaceThread {
  return {
    ...thread,
    ...createdThreadIdentitySettings(thread, pending),
    ...createdThreadModeSettings(thread, pending),
    ...createdThreadPreferenceSettings(thread, pending),
    ...createdThreadThinkingSettings(thread, pending),
    ...createdThreadProviderSettings(thread, pending),
  };
}

function createdThreadIdentitySettings(
  thread: Omit<CreateAndSendResult, "runtimeSnapshot" | "warnings">,
  pending: PendingThreadCreation | undefined,
) {
  return {
    model: pending?.model ?? thread.model ?? null,
    provider: pending?.provider ?? thread.provider ?? "claude",
  };
}

function createdThreadModeSettings(
  thread: Omit<CreateAndSendResult, "runtimeSnapshot" | "warnings">,
  pending: PendingThreadCreation | undefined,
) {
  return {
    reasoning_level: pending?.reasoningLevel ?? thread.reasoning_level ?? null,
    interaction_mode: pending?.interactionMode ?? thread.interaction_mode ?? null,
  };
}

function createdThreadPreferenceSettings(
  thread: Omit<CreateAndSendResult, "runtimeSnapshot" | "warnings">,
  pending: PendingThreadCreation | undefined,
) {
  return {
    permission_mode: pending?.permissionMode ?? thread.permission_mode ?? null,
  };
}

function createdThreadThinkingSettings(
  thread: Omit<CreateAndSendResult, "runtimeSnapshot" | "warnings">,
  pending: PendingThreadCreation | undefined,
) {
  return {
    thinking: pending?.thinking ?? thread.thinking ?? null,
  };
}

function createdThreadProviderSettings(
  thread: Omit<CreateAndSendResult, "runtimeSnapshot" | "warnings">,
  pending: PendingThreadCreation | undefined,
) {
  return {
    fast_mode: createdFastMode(thread, pending),
    devin_mode: createdDevinMode(thread, pending),
  };
}

function createdFastMode(
  thread: Omit<CreateAndSendResult, "runtimeSnapshot" | "warnings">,
  pending: PendingThreadCreation | undefined,
): boolean | null {
  return pending?.fastMode
    ?? thread.fast_mode
    ?? null;
}

function createdDevinMode(
  thread: Omit<CreateAndSendResult, "runtimeSnapshot" | "warnings">,
  pending: PendingThreadCreation | undefined,
): DevinMode | null {
  return (pending?.provider === "devin" ? pending.devinMode ?? null : null)
    ?? thread.devin_mode
    ?? null;
}

/** RPC payload remembered so a failed placeholder can retry. Used by Vitest only. */
export function __clearPendingThreadCreationsForTests(): void {
  pendingThreadCreationByPlaceholderId.clear();
  useWorkspaceStore.setState({ pendingStartupByThreadId: {} });
}

/**
 * Startup identity retained while a thread's startup lifecycle is unresolved.
 */
export interface PendingStartup {
  /** Client-generated identity matching `ThreadStartup.startupId`. */
  readonly startupId: string;
  /** UI copy context for the preparing shell. */
  readonly context: ClientPreparingContext;
  /** First message echoed at transcript position while startup runs. */
  readonly queuedMessage: string;
  /** The rest of the first message, drawn in the echoed bubble so it keeps its height when the durable message replaces it. */
  readonly queuedMessageParts?: QueuedMessageParts;
}

/** Every first-message field besides text that adds rows to a user bubble. */
export type QueuedMessageParts = Pick<Message, "attachments" | "mentions" | "previewAnnotations" | "selectedTextComments">;

/** Mirrors what the server persists for the first message, dropping local attachment source paths. */
function queuedMessageParts(attempt: PendingThreadCreation): QueuedMessageParts {
  return {
    attachments: attempt.attachments?.map(({ id, name, mimeType, sizeBytes }) => ({ id, name, mimeType, sizeBytes })) ?? null,
    mentions: attempt.mentions ?? null,
    previewAnnotations: attempt.previewAnnotations ?? null,
    selectedTextComments: attempt.selectedTextComments ?? null,
  };
}

/** Parameters to replay {@link McodeTransport.createAndSendMessage} after an optimistic insert. */
interface PendingThreadCreation {
  workspaceId: string;
  content: string;
  /** Persisted/UI caption when outbound `content` includes hidden augmentation. */
  displayContent?: string;
  /** Selected typed mentions with offsets into content. */
  mentions?: MessageMention[];
  /** Structured Preview Annotation bundle sent beside normal attachments. */
  previewAnnotations?: PreviewAnnotationBundle;
  /** Saved selected-text comments sent with the first turn. */
  selectedTextComments?: SelectedTextComment[];
  /** Complete Composer state restored while optimistic creation awaits persistence. */
  composerDraft?: ComposerDraft;
  model: string;
  permissionMode?: PermissionMode;
  approvalReviewMode?: ApprovalReviewMode;
  transportMode: "direct" | "worktree";
  branch: string;
  /** The picked pull request the thread starts from, with its repository. */
  pullRequest?: PullRequestPick;
  worktreeBranchMode?: "branchless" | "named";
  startFromOrigin?: boolean;
  existingWorktreePath?: string;
  existingWorktreeBaseBranch?: string;
  attachments?: AttachmentMeta[];
  reasoningLevel?: ReasoningLevel;
  provider?: string;
  interactionMode?: InteractionMode;
  orchestrationMode?: OrchestrationMode;
  sourceThreadId?: string;
  forkedFromMessageId?: string;
  thinking?: boolean;
  fastMode?: boolean;
  devinMode?: DevinMode;
  /** Goal objective installed atomically with this thread's first turn. */
  goalObjective?: string;
  /** Client-generated identity for the current authoritative startup attempt. */
  startupId?: string;
  /** UI context retained when placeholder identity transfers to the durable Thread. */
  clientPreparingContext?: ClientPreparingContext;
}

interface ThreadCreationTarget {
  transportMode: "direct" | "worktree";
  branch: string;
  pullRequest?: PullRequestPick;
  worktreeBranchMode?: "branchless" | "named";
  startFromOrigin?: boolean;
  existingWorktreePath?: string;
  existingWorktreeBaseBranch?: string;
}

interface BranchThreadParams {
  sourceThreadId: string;
  content: string;
  displayContent?: string;
  model: string;
  provider?: string;
  mode: "direct" | "worktree" | "existing-worktree";
  branch?: string;
  existingWorktreePath?: string;
  existingWorktreeBaseBranch?: string;
  forkedFromMessageId?: string;
  permissionMode?: PermissionMode;
  approvalReviewMode?: ApprovalReviewMode;
  reasoningLevel?: ReasoningLevel;
  attachments?: AttachmentMeta[];
  interactionMode?: InteractionMode;
  thinking?: boolean;
  fastMode?: boolean;
  devinMode?: DevinMode;
  mentions?: MessageMention[];
  previewAnnotations?: PreviewAnnotationBundle;
  selectedTextComments?: SelectedTextComment[];
  composerDraft?: ComposerDraft;
  goalObjective?: string;
  orchestrationMode?: OrchestrationMode;
}

function threadCreationContext(
  action: "new" | "branch",
  mode: "direct" | "worktree" | "existing-worktree",
): ClientPreparingContext {
  const contexts = {
    new: {
      direct: "new-direct",
      worktree: "new-worktree",
      "existing-worktree": "new-existing-worktree",
    },
    branch: {
      direct: "branch-direct",
      worktree: "branch-worktree",
      "existing-worktree": "branch-existing-worktree",
    },
  } as const;
  return contexts[action][mode];
}

function targetForAttachedWorktree(
  worktree: AttachedWorktree,
  selectedBranch: string,
  existingWorktreePath = worktree.path,
): ThreadCreationTarget {
  if (isDetachedWorktree(worktree)) {
    if (!selectedBranch) {
      throw new Error("Select a base branch before attaching a detached worktree");
    }
    return {
      transportMode: "worktree",
      branch: selectedBranch,
      existingWorktreePath,
      existingWorktreeBaseBranch: selectedBranch,
    };
  }
  return {
    transportMode: "worktree",
    branch: worktree.branch,
    existingWorktreePath,
  };
}

/**
 * Where the new-thread canvas starts its thread: in the active project, or in a hidden No project workspace.
 * The target carries no workspace id: each No project send makes its own, so a retry never reuses a row the
 * server may have swept.
 */
export type NewThreadTarget = { readonly kind: "project" } | { readonly kind: "no-project" };

const PROJECT_NEW_THREAD_TARGET: NewThreadTarget = { kind: "project" };
const NO_PROJECT_NEW_THREAD_TARGET: NewThreadTarget = { kind: "no-project" };

/**
 * Whether the new-thread canvas is on No project: the user chose it, the active workspace is a hidden No project
 * row, or a first run has no project to choose and nothing active.
 */
export function selectNewThreadIsNoProject(
  state: Pick<WorkspaceState, "newThreadTarget" | "workspaces" | "workspacesLoaded" | "activeWorkspaceId">,
): boolean {
  if (state.newThreadTarget.kind === "no-project") return true;
  if (isNoProjectWorkspaceId(state.workspaces, state.activeWorkspaceId)) return true;
  return state.workspacesLoaded
    && state.activeWorkspaceId === null
    && !state.workspaces.some(isProjectWorkspace);
}

/**
 * Whether the user is still on the No project new-thread canvas they were on when `draftId` was active:
 * no thread selected, and the canvas still on No project.
 */
function isOnNoProjectCanvas(
  state: Pick<WorkspaceState, "newThreadTarget" | "workspaces" | "workspacesLoaded" | "activeWorkspaceId" | "activeThreadId" | "activeDraftId">,
  draftId: string | null,
): boolean {
  return state.activeThreadId === null && state.activeDraftId === draftId && selectNewThreadIsNoProject(state);
}

/** The new-thread target fields that decide what a first send creates. */
export type NewThreadTargetState = Pick<
  WorkspaceState,
  | "newThreadMode"
  | "newThreadBranch"
  | "newThreadBranchSource"
  | "newThreadBranchRemote"
  | "newThreadPullRequestNumber"
  | "newThreadPullRequestRepository"
  | "newThreadPullRequestRejected"
  | "newThreadStartFromOrigin"
  | "selectedWorktree"
>;

/**
 * Whether a New worktree thread starts from the fetched `origin/<branch>`. A remote-only origin row has no
 * local branch to start from, so it always does; a pull request never does.
 */
export function newThreadStartsFromOrigin(state: NewThreadTargetState): boolean {
  if (state.newThreadMode !== "worktree" || state.newThreadBranchSource !== "branch") return false;
  return state.newThreadBranchRemote === "origin" || state.newThreadStartFromOrigin;
}

/** The branch a new worktree names to the server: a remote-only row's ref without its remote prefix. */
function newWorktreeBranch(state: NewThreadTargetState): string {
  const branch = requireBranch(state.newThreadBranch);
  const prefix = state.newThreadBranchRemote ? `${state.newThreadBranchRemote}/` : null;
  return prefix && branch.startsWith(prefix) ? branch.slice(prefix.length) : branch;
}

/**
 * The pull request a first send starts from. A pick without its repository, or one the server refused, cannot
 * be sent: the composer blocks Send for it, so reaching here is a caller bug, and dropping the pick would start
 * a thread without the link it was opened for.
 */
function pickedPullRequest(state: NewThreadTargetState): PullRequestPick | undefined {
  if (state.newThreadBranchSource !== "pr" || state.newThreadPullRequestNumber === undefined) return undefined;
  if (state.newThreadPullRequestRepository === undefined || state.newThreadPullRequestRejected) {
    throw new Error(`Pick #${state.newThreadPullRequestNumber} again before sending`);
  }
  return { repository: state.newThreadPullRequestRepository, number: state.newThreadPullRequestNumber };
}

function newThreadCreationTarget(state: NewThreadTargetState): ThreadCreationTarget {
  const branch = state.newThreadBranch;
  const branchSource = state.newThreadBranchSource;
  if (state.newThreadMode === "direct") {
    return { transportMode: "direct", branch, pullRequest: pickedPullRequest(state) };
  }
  if (state.newThreadMode === "worktree") {
    const startFromOrigin = newThreadStartsFromOrigin(state);
    return {
      transportMode: "worktree",
      branch: startFromOrigin ? newWorktreeBranch(state) : requireBranch(branch),
      pullRequest: pickedPullRequest(state),
      worktreeBranchMode: branchSource === "pr" ? "named" : "branchless",
      ...(startFromOrigin ? { startFromOrigin } : {}),
    };
  }
  if (!state.selectedWorktree) throw new Error("No worktree selected");
  return targetForAttachedWorktree(state.selectedWorktree, branch);
}

function branchThreadCreationTarget(
  params: BranchThreadParams,
  worktrees: readonly WorktreeInfo[],
): ThreadCreationTarget {
  const branch = params.branch ?? "";
  if (params.mode === "direct") return { transportMode: "direct", branch };
  if (params.mode === "worktree") return { transportMode: "worktree", branch: requireBranch(branch) };
  const existingWorktreePath = params.existingWorktreePath;
  if (!existingWorktreePath) {
    throw new Error("existingWorktreePath is required for existing-worktree mode");
  }
  const matchedWorktree = worktrees.find(
    (worktree) => normalizeWorktreePath(worktree.path) === normalizeWorktreePath(existingWorktreePath),
  );
  if (!matchedWorktree) {
    return {
      transportMode: "worktree",
      branch,
      existingWorktreePath,
      existingWorktreeBaseBranch: params.existingWorktreeBaseBranch,
    };
  }
  return targetForAttachedWorktree(
    matchedWorktree,
    params.existingWorktreeBaseBranch ?? params.branch ?? "",
    existingWorktreePath,
  );
}

/** A new worktree starts from a named branch; the Composer gates Send until one is known. */
function requireBranch(branch: string): string {
  if (!branch) throw new Error("Choose a branch before sending");
  return branch;
}

function placeholderWorktreeSettings(pending: PendingThreadCreation) {
  const usesExistingWorktree = pending.existingWorktreePath !== undefined;
  const checkoutState = usesExistingWorktree
    ? pending.existingWorktreeBaseBranch ? "branchless" : "named"
    : pending.worktreeBranchMode;
  return {
    checkoutState,
    baseBranch: pending.existingWorktreeBaseBranch ?? null,
    worktreePath: pending.existingWorktreePath ?? null,
    worktreeManaged: usesExistingWorktree ? false : undefined,
  };
}

function placeholderProviderSettings(pending: PendingThreadCreation) {
  return {
    fastMode: pending.fastMode ?? null,
    devinMode: pending.provider === "devin" ? (pending.devinMode ?? null) : null,
  };
}

function buildOptimisticThreadPlaceholder(
  placeholderId: string,
  pending: PendingThreadCreation,
): WorkspaceThread {
  const captionForUi = pending.displayContent ?? pending.content;
  return buildPlaceholderWorkspaceThread({
    id: placeholderId,
    workspaceId: pending.workspaceId,
    title: titleFromMessageContent(captionForUi),
    transportMode: pending.transportMode,
    branch: pending.branch,
    ...placeholderWorktreeSettings(pending),
    model: pending.model,
    provider: pending.provider,
    reasoningLevel: pending.reasoningLevel,
    interactionMode: pending.interactionMode,
    orchestrationMode: pending.orchestrationMode,
    permissionMode: pending.permissionMode,
    thinking: pending.thinking,
    ...placeholderProviderSettings(pending),
    parentThreadId: pending.sourceThreadId,
    forkedFromMessageId: pending.forkedFromMessageId,
  });
}

const pendingThreadCreationByPlaceholderId = new Map<string, PendingThreadCreation>();

/**
 * True when a placeholder row is still waiting to become this thread. The server can announce the thread
 * before its create call returns; adding it then would show the thread twice until that call swaps the
 * placeholder out, so the create result (or startup recovery) adds it instead.
 */
function isAwaitedByPlaceholder(threadId: string): boolean {
  const startupId = useThreadStartupStore.getState().startupIdByThreadId[threadId];
  if (!startupId) return false;
  for (const pending of pendingThreadCreationByPlaceholderId.values()) {
    if (pending.startupId === startupId) return true;
  }
  return false;
}

async function runCreateAndSend(pending: PendingThreadCreation): Promise<CreateAndSendResult> {
  return getTransport().createAndSendMessage({
    workspaceId: pending.workspaceId,
    startupId: pending.startupId,
    content: pending.content,
    model: pending.model,
    permissionMode: pending.permissionMode,
    approvalReviewMode: pending.approvalReviewMode,
    mode: pending.transportMode,
    // A project without git has no branch; the server records its own placeholder.
    branch: pending.branch || undefined,
    pullRequest: pending.pullRequest,
    worktreeBranchMode: pending.worktreeBranchMode,
    startFromOrigin: pending.startFromOrigin,
    existingWorktreePath: pending.existingWorktreePath,
    existingWorktreeBaseBranch: pending.existingWorktreeBaseBranch,
    attachments: pending.attachments,
    reasoningLevel: pending.reasoningLevel,
    provider: pending.provider === undefined ? undefined : ProviderIdSchema.parse(pending.provider),
    interactionMode: pending.interactionMode,
    parentThreadId: pending.sourceThreadId,
    forkedFromMessageId: pending.forkedFromMessageId,
    thinking: pending.thinking,
    fastMode: pending.fastMode,
    devinMode: pending.devinMode,
    displayContent: pending.displayContent,
    mentions: pending.mentions,
    previewAnnotations: pending.previewAnnotations,
    selectedTextComments: pending.selectedTextComments,
    goalObjective: pending.goalObjective,
    orchestrationMode: pending.orchestrationMode,
  });
}

function retryMessageForDraft(
  pending: PendingThreadCreation,
  draft: ComposerDraft,
): Pick<PendingThreadCreation, "content" | "displayContent"> | undefined {
  if (
    pending.displayContent === undefined
    || !pending.content.startsWith(pending.displayContent)
  ) {
    return undefined;
  }

  const displayContent = draft.input.trim();
  const hiddenContent = pending.content.slice(pending.displayContent.length);
  const contentWithHiddenContext = pending.displayContent === "" && displayContent && hiddenContent
    ? `${displayContent}\n\n${hiddenContent}`
    : `${displayContent}${hiddenContent}`;

  return { content: contentWithHiddenContext.trim(), displayContent };
}

function pendingCreationWithCurrentDraft(
  pending: PendingThreadCreation,
  draft: ComposerDraft | undefined,
): PendingThreadCreation {
  if (!draft) return pending;
  const message = retryMessageForDraft(pending, draft);
  if (!message) return pending;

  return {
    ...pending,
    ...message,
    mentions: draft.mentions,
    selectedTextComments: draft.selectedTextComments?.length
      ? draft.selectedTextComments
      : undefined,
    attachments: toComposerAttachmentMetas(draft.attachments),
    model: draft.modelId,
    provider: draft.provider,
    reasoningLevel: draft.reasoning,
    fastMode: draft.fastMode ?? undefined,
    devinMode: draft.provider === "devin" ? draft.devinMode ?? undefined : undefined,
    composerDraft: draft,
  };
}

/**
 * A reload is the first sign of an expired No project workspace when the client missed its
 * `workspace.deleted` push, so it keeps that workspace's unsent first messages the same way.
 */
async function keepSendsOfExpiredNoProjectWorkspaces(previous: readonly Workspace[], next: readonly Workspace[]): Promise<void> {
  const listed = new Set(next.map((workspace) => workspace.id));
  const expired = previous.filter((workspace) => workspace.kind === "no_project" && !listed.has(workspace.id));
  if (expired.length === 0) return;
  // Deferred import: the keeper reads this store, so a static import would be circular.
  const { keepExpiredNoProjectSends } = await import("@/features/thread-startup/edit-startup-message");
  for (const workspace of expired) keepExpiredNoProjectSends(workspace.id);
}

function draftChangedSinceSubmission(pending: PendingThreadCreation, draft: ComposerDraft | undefined): draft is ComposerDraft {
  if (!draft) return false;
  if (pending.composerDraft) return JSON.stringify(draft) !== JSON.stringify(pending.composerDraft);
  return draft.input.trim() !== (pending.displayContent ?? pending.content).trim();
}

/**
 * Drops a placeholder's kept first message once a retry or recovery makes its thread. The composer never holds a
 * copy of a placeholder's draft, so the kept draft owns its attachments and releases them unless they move with an
 * edited draft to the new thread. If the original send is still in flight and later confirms, it releases them
 * again; release is idempotent.
 */
function releasePlaceholderDraftUnlessMoved(placeholderId: string, movedDraft: ComposerDraft | undefined): void {
  const draftStore = useComposerDraftStore.getState();
  if (movedDraft) draftStore.removeDraftAfterAttachmentTransfer(placeholderId);
  else draftStore.clearDraft(placeholderId);
}

/**
 * Optional RPC dispatch callback used by workspace actions. Tests inject a
 * stub here; production code uses {@link getTransport} directly. The shape
 * mirrors the transport's `call` method so handlers can be swapped freely.
 */
export type WorkspaceRpcCall = (method: string, params: unknown) => Promise<unknown>;

/** Full state shape and action interface for the workspace store. */
interface WorkspaceState {
  workspaces: Workspace[];
  workspacesLoaded: boolean;
  activeWorkspaceId: string | null;
  threads: WorkspaceThread[];
  threadSnapshotEpoch: number;
  activeThreadId: string | null;
  /** Startup identity retained per thread until its startup lifecycle resolves. */
  pendingStartupByThreadId: Readonly<Record<string, PendingStartup>>;
  /** The draft entity bound to the new-thread composer, when one is open. */
  activeDraftId: string | null;
  pendingNewThread: boolean;
  /** New-thread canvas start: active project or No project. */
  newThreadTarget: NewThreadTarget;
  loading: boolean;
  error: string | null;
  newThreadMode: "direct" | "worktree" | "existing-worktree";
  newThreadBranch: string;
  newThreadBranchSource: "branch" | "pr";
  /** Remote of a remote-only branch pick, such as `origin` for `origin/x`; null for a local branch. */
  newThreadBranchRemote: string | null;
  newThreadPullRequestNumber: number | undefined;
  /** Repository of the picked pull request; undefined for a draft saved with only a number. */
  newThreadPullRequestRepository: string | undefined;
  /** The server refused the picked pull request because the project's repository no longer matches it. */
  newThreadPullRequestRejected: boolean;
  /** The "Start from origin" switch, remembered per project. Applies to New worktree mode only. */
  newThreadStartFromOrigin: boolean;
  /** The active project's git worktrees. Ask `worktreePresence` whether a thread's worktree exists. */
  worktreeListing: WorktreeListing;
  selectedWorktree: AttachedWorktree | null;
  /** In-memory map of thread ID → PR URL, populated immediately on PR creation so the header can link without waiting for the next poll. */
  prUrlsByThreadId: Record<string, string>;
  /**
   * Latest CI checks per thread and PR number, each tagged with the link generation it was read for.
   * Read it only through `paintedChecks`, which refuses a result whose generation differs from the link's.
   */
  linkChecks: LinkChecksCache;

  // Workspace actions
  loadWorkspaces: () => Promise<void>;
  /**
   * Reload the workspace list when `workspaceId` is not in it, as when a thread arrives from another client in a
   * hidden No project workspace this client has not heard of. Concurrent calls share one reload.
   */
  loadWorkspaceIfMissing: (workspaceId: string) => void;
  createWorkspace: (name: string | undefined, path: string) => Promise<WorkspaceCreateResult>;
  /** Rename a workspace and refresh its local record. */
  renameWorkspace: (id: string, name: string) => Promise<void>;
  deleteWorkspace: (id: string) => Promise<void>;
  /** Remove a workspace from local state immediately (used by push channel handlers). */
  removeWorkspaceFromState: (id: string) => void;
  /** Record a saved icon choice locally so a later "file is missing" line can name the path. */
  applyWorkspaceIconPath: (id: string, iconPath: string | null) => void;
  /**
   * Set the active workspace by ID. Clears the active thread if it belongs to a
   * different workspace, and bumps the workspace's last_opened_at locally so
   * the project selector re-sorts immediately. Pass an optional `call` to
   * route the touchLastOpened RPC through a custom dispatcher (used in tests).
   */
  setActiveWorkspace: (
    id: string | null,
    call?: WorkspaceRpcCall,
  ) => void;
  /** Pin or unpin a workspace. Optimistically updates local state; reverts on RPC failure. */
  pinWorkspace: (id: string, pinned: boolean, call?: WorkspaceRpcCall) => Promise<void>;
  /** Remove a workspace from the recents list. Clears last_opened_at and pinned locally; reverts on RPC failure. */
  removeRecent: (id: string, call?: WorkspaceRpcCall) => Promise<void>;
  /** Reorder a workspace in the sidebar (zero-based index). Optimistic update with RPC persistence. */
  reorderWorkspace: (id: string, newIndex: number, call?: WorkspaceRpcCall) => Promise<void>;

  // Thread actions
  /** Hydrate the whole index while retaining mutations received during the request. */
  hydrateThreads: () => Promise<void>;
  /** Refresh all projects’ PR links, throttled across hydration and focus. */
  syncThreadPrs: () => Promise<void>;
  /** Add a server-created thread even when its project has never been opened. */
  applyThreadCreated: (thread: Thread) => void;
  /** Revalidate the selected conversation after reconnect. */
  refreshActiveConversation: () => Promise<void>;
  createThread: (
    title: string,
    mode: "direct" | "worktree",
    branch: string,
  ) => Promise<Thread>;
  createAndSendMessage: (
    content: string,
    model: string,
    permissionMode?: PermissionMode,
    attachments?: AttachmentMeta[],
    reasoningLevel?: ReasoningLevel,
    provider?: string,
    interactionMode?: InteractionMode,
    thinking?: boolean,
    fastMode?: boolean,
    displayContent?: string,
    mentions?: MessageMention[],
    previewAnnotations?: PreviewAnnotationBundle,
    goalObjective?: string,
    orchestrationMode?: OrchestrationMode,
    selectedTextComments?: SelectedTextComment[],
    composerDraft?: ComposerDraft,
    approvalReviewMode?: ApprovalReviewMode,
    devinMode?: DevinMode,
    /**
     * The hidden workspace {@link WorkspaceState.activateNoProjectWorkspace} made for this send. When set, the thread
     * starts there in Direct mode with no branch, whatever workspace or new-thread target the store holds by now.
     */
    noProjectWorkspaceId?: string,
  ) => Promise<Thread>;
  /** Branch an existing thread into a new child with handoff context. */
  branchThread: (params: BranchThreadParams) => Promise<Thread>;
  /**
   * Re-run server creation for a placeholder thread after {@link WorkspaceThread.clientError}.
   */
  retryPreparingThread: (placeholderId: string) => Promise<Thread>;
  /** Resolve in-memory placeholders against authoritative startup records after reconnect. */
  recoverPreparingThreads: () => Promise<void>;
  /**
   * Replace a failed placeholder with the durable thread its startup made, and select it when the
   * placeholder was selected. Rejects when the startup has no thread the server can return.
   */
  adoptPreparingThread: (placeholderId: string) => Promise<Thread>;
  /** Remove a failed or abandoned placeholder row and drop selection when it was active. */
  dismissPreparingThread: (placeholderId: string) => void;
  /**
   * Drop pending-startup state once the startup lifecycle resolves. Matches by
   * durable thread id or by startup id so call order does not matter.
   */
  resolvePendingStartup: (ref: { threadId?: string; startupId?: string }) => void;
  deleteThread: (threadId: string, cleanupWorktree: boolean) => Promise<void>;
  /** Reopen a completed thread and cancel its pending automatic deletion. */
  reopenThread: (threadId: string) => Promise<void>;
  /** Retry cleanup for a blocked completed thread and apply its returned lifecycle state. */
  retryThreadCleanup: (threadId: string) => Promise<void>;
  /**
   * Sets a thread's "complete when PRs merge" override, null to inherit the global setting. The
   * value applies at once and is restored if the server does not save it; the error is rethrown.
   */
  setAutoCompleteOverride: (threadId: string, value: boolean | null) => Promise<void>;
  /** Apply a server-authoritative completion lifecycle push. */
  applyThreadLifecycle: (thread: Thread) => void;
  /**
   * Apply a No project thread's move into a project. The row changes workspace in place, and when it is the open
   * thread the active workspace follows it, as opening a thread in that project would.
   */
  applyThreadMovedToProject: (thread: Thread) => void;
  applyThreadActivity: (threadId: string, at: string) => void;
  /** Apply a server-saved worktree path to a thread already in the store. Null clears the path. */
  applyThreadWorktreePath: (threadId: string, worktreePath: string | null) => void;
  /** Apply a server-saved title (a generated title or another client's rename) to a thread already in the store. */
  applyThreadTitle: (threadId: string, title: string) => void;
  applyThreadPullRequests: (threadId: string, prs: ThreadPullRequest[]) => void;
  /** Stores one link's checks when the thread still holds that link at the result's generation. */
  applyLinkChecks: (threadId: string, checks: LinkChecks) => void;
  /** Stores every link's checks from one `github.checkStatus` read, with the same generation gate. */
  applyThreadChecks: (result: ThreadChecks) => void;
  /** Remove a thread after server-authoritative automatic cleanup. */
  applyThreadDeleted: (threadId: string) => void;
  /** Record a thread's committed resume schedule, or its removal. */
  applyScheduledResume: (threadId: string, resume: ScheduledTurnResume | null) => void;
  setActiveThread: (id: string | null) => void;
  /**
   * Enter a clean pending-thread composer, optionally selecting its project first. With no argument it keeps the
   * active project, or stays on No project when the active workspace is a hidden No project row.
   */
  beginNewThread: (workspaceId?: string | null) => void;
  /** Enter a clean pending-thread composer on No project: no active workspace, thread, or draft. */
  beginNoProjectThread: () => void;
  /** Moves the open draft to the chosen project, or starts a fresh composer when none is open. */
  chooseNewThreadProject: (workspaceId: string | null) => void;
  /**
   * Makes a hidden No project workspace under a fresh id for one first send, so a retry or an overlapping send
   * never shares a folder. Selects it only when the user is still on that canvas. `nameHint` names the folder.
   */
  activateNoProjectWorkspace: (nameHint?: string) => Promise<Workspace>;
  /** Opens a persisted new-thread draft in the composer, restoring its target config. */
  openThreadDraft: (workspaceId: string, draftId: string) => void;
  /** Deletes a draft entity and unbinds it when it is the open one. */
  discardThreadDraft: (draftId: string) => void;
  /** Binds the new-thread composer to a draft (or clears the binding). */
  setActiveDraftId: (draftId: string | null) => void;
  setPendingNewThread: (value: boolean) => void;
  updateThreadTitle: (threadId: string, title: string) => Promise<void>;
  /** Clear non-fatal warnings for a thread (user dismissed the warning banner). */
  dismissWarnings: (threadId: string) => void;

  // Branch actions
  getCurrentBranch: (workspaceId: string) => Promise<string | null>;
  checkoutBranch: (workspaceId: string, branch: string) => Promise<void>;
  setNewThreadMode: (mode: "direct" | "worktree" | "existing-worktree") => void;
  /** Picks a branch; `remote` is set only for a remote-only row such as `origin/x`. */
  setNewThreadBranch: (branch: string, remote: string | null) => void;
  setNewThreadBranchFromPr: (branch: string, pullRequest: { number: number; repository?: string }) => void;
  /** Removes the picked pull request in one step; the thread then starts from the project's default branch. */
  clearNewThreadPullRequest: () => void;

  // Worktree actions
  loadWorktrees: (workspaceId: string) => Promise<void>;
  setSelectedWorktree: (worktree: AttachedWorktree | null) => void;
  /** Sets the "Start from origin" switch and remembers it for the active project. */
  setNewThreadStartFromOrigin: (on: boolean) => void;

  // Branch-from-chat state (mirrors new-thread target fields)
  /** Execution mode chosen for the branched thread (direct, new worktree, existing worktree). */
  branchExecMode: "direct" | "worktree" | "existing-worktree";
  /** Base branch selected in the branch-from-chat branch picker. */
  branchTargetBranch: string;
  /** Path of the existing worktree to attach to when branchExecMode is "existing-worktree". */
  branchWorktreePath: string;

  // Branch-from-chat actions
  /** Initialize branch-mode state from the parent thread and user settings. */
  initBranchMode: (parentThread: Thread | undefined) => void;
  /** Set the execution mode for the branched thread. */
  setBranchExecMode: (mode: "direct" | "worktree" | "existing-worktree") => void;
  /** Set the base branch for the branched thread. */
  setBranchTargetBranch: (branch: string) => void;
  /** Set the existing worktree path for the branched thread. */
  setBranchWorktreePath: (path: string) => void;

  /**
   * Cache a newly created PR until the committed push reaches this client.
   */
  recordPrCreated: (threadId: string, prNumber: number, prUrl: string) => void;
  /**
   * Record a pull request's URL even when its thread has not been loaded yet, and carry its state onto the
   * link the thread already holds. The cached URL survives the subsequent thread-list load.
   */
  recordPullRequestLink: (
    threadId: string,
    prNumber: number,
    prUrl: string,
    prStatus: ThreadPullRequestState,
  ) => void;
}

/** Zustand store for workspace, thread, branch, and PR state management. */
/** True only for the active-to-completed transition, so snapshots and replayed pushes release nothing. */
function isConfirmedCompletion(previous: Thread | undefined, next: Thread): boolean {
  return previous?.user_completed_at === null && next.user_completed_at !== null;
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => {
  let activationQueued = false;
  let activationGeneration = 0;
  let missingWorkspaceLoad: Promise<void> | null = null;
  let workspaceLoadGeneration = 0;
  const reconcileSelectedConversation = () => {
    if (activationQueued) return;
    activationQueued = true;
    const queuedGeneration = ++activationGeneration;
    queueMicrotask(() => {
      if (!activationQueued || queuedGeneration !== activationGeneration) return;
      activationQueued = false;
      const { activeThreadId, threads } = get();
      void getConversationResidency().activate(activeThreadId, threads);
    });
  };
  // Direct selection must publish the resident transcript in the same task as
  // the sidebar selection so React does not spend a frame on a stale record.
  const activateSelectedConversation = () => {
    activationQueued = false;
    activationGeneration += 1;
    const { activeThreadId, threads } = get();
    void getConversationResidency().activate(activeThreadId, threads);
  };

  // A thread deleted or archived while open is gone or settled by the next load, so the
  // window falls back to New thread instead of reopening it.
  const reopenRememberedThread = () => {
    if (!openThreadRestorePending) return;
    openThreadRestorePending = false;
    const rememberedId = readRememberedOpenThread();
    if (!rememberedId) return;
    const { activeThreadId, activeDraftId, threads } = get();
    if (activeThreadId || activeDraftId) return;
    const thread = threads.find((candidate) => candidate.id === rememberedId);
    if (!thread || thread.status === "archived" || thread.status === "deleted") {
      rememberOpenThread(null);
      return;
    }
    get().setActiveWorkspace(thread.workspace_id);
    get().setActiveThread(thread.id);
    reportLaunchMark("threadReopened");
  };

  const applyOptimisticSuccess = (
    placeholderId: string,
    workspaceId: string,
    result: CreateAndSendResult,
    attachmentOwner: "submitting-composer" | "kept-draft",
  ) => {
    const { runtimeSnapshot, warnings, ...thread } = result;
    if (!pendingThreadCreationByPlaceholderId.has(placeholderId)) {
      return;
    }
    if (!get().workspaces.some((w) => w.id === workspaceId)) {
      abandonPendingThreadCreation(placeholderId);
      return;
    }
    const pending = pendingThreadCreationByPlaceholderId.get(placeholderId);
    pendingThreadCreationByPlaceholderId.delete(placeholderId);
    const draftStore = useComposerDraftStore.getState();
    const draft = draftStore.getDraft(placeholderId);
    const editedDraft = pending && draftChangedSinceSubmission(pending, draft) ? draft : undefined;
    if (attachmentOwner === "kept-draft") releasePlaceholderDraftUnlessMoved(placeholderId, editedDraft);
    else draftStore.removeDraftAfterAttachmentTransfer(placeholderId);
    // Apply the snapshot before the transfer so a pre-agent "idle" snapshot
    // cannot erase the optimistic running mark: the transfer then re-asserts
    // the placeholder's running phase onto the durable record.
    useThreadStore.getState().applyThreadRuntimeSnapshot(runtimeSnapshot);
    useThreadStore.getState().transferThreadRuntime(placeholderId, thread.id);
    useDiffStore.getState().hideRightPanel(workspaceId, thread.id);
    set((state) => optimisticCreationSuccessState(
      state,
      placeholderId,
      thread,
      warnings,
      pending,
    ));
    // The merged row now carries the pushed title, and later pushes update the row directly.
    pushedTitlesByThreadId.delete(thread.id);
    if (get().activeThreadId === thread.id) {
      void getConversationResidency().activate(thread.id, get().threads);
    }
    if (editedDraft) draftStore.saveDraft(thread.id, editedDraft);
  };

  const applyOptimisticFailure = (placeholderId: string, err: unknown, attempt: PendingThreadCreation) => {
    if (pendingThreadCreationByPlaceholderId.get(placeholderId) !== attempt) return;
    const msg = String(err);
    useThreadStore.setState((state) => {
      const nextRunning = new Set(state.runningThreadIds);
      nextRunning.delete(placeholderId);
      return {
        runningThreadIds: nextRunning,
        records: deleteThreadRecord(state.records, placeholderId),
      };
    });
    set((state) => ({
      threads: state.threads.map((t) =>
        t.id === placeholderId
          ? { ...t, clientPreparing: false, clientError: msg }
          : t,
      ),
      error: msg,
    }));
  };

  /**
   * Settles a failed create call. A refused pull request pick sends the message back to the composer as a draft,
   * because the thread never existed and only a new pick can fix it; any other failure keeps the failed placeholder.
   */
  const settleCreationFailure = async (placeholderId: string, err: unknown, attempt: PendingThreadCreation) => {
    if (attempt.pullRequest && isPullRequestRepositoryMismatch(err)) {
      const { returnRejectedPickToComposer } = await import("@/features/thread-startup/edit-startup-message");
      const stillCurrent = pendingThreadCreationByPlaceholderId.get(placeholderId) === attempt;
      if (stillCurrent && returnRejectedPickToComposer(placeholderId, {
        transportMode: attempt.transportMode,
        branch: attempt.branch,
        pullRequest: attempt.pullRequest,
      })) return;
    }
    applyOptimisticFailure(placeholderId, err, attempt);
  };

  const markPlaceholderRunning = (placeholderId: string) => {
    useThreadStore.setState((state) => ({
      runningThreadIds: new Set([...state.runningThreadIds, placeholderId]),
      records: patchThreadRecord(state.records, placeholderId, {
        agentStartTime: Date.now(),
        runtimePhase: "running",
      }),
    }));
  };

  const abandonPendingThreadCreation = (placeholderId: string) => {
    pendingThreadCreationByPlaceholderId.delete(placeholderId);
    useComposerDraftStore.getState().clearDraft(placeholderId);
  };

  const abandonPendingThreadCreationsForWorkspace = (workspaceId: string) => {
    for (const [placeholderId, pending] of pendingThreadCreationByPlaceholderId) {
      if (pending.workspaceId === workspaceId) abandonPendingThreadCreation(placeholderId);
    }
  };

  const beginOptimisticThreadCreation = (
    pending: PendingThreadCreation,
    clientPreparingContext: ClientPreparingContext,
  ) => {
    const placeholderId = crypto.randomUUID();
    const attempt = {
      ...pending,
      startupId: placeholderId,
      clientPreparingContext,
    };
    const placeholder = buildOptimisticThreadPlaceholder(
      placeholderId,
      attempt,
    );
    pendingThreadCreationByPlaceholderId.set(placeholderId, attempt);
    if (attempt.composerDraft) {
      useComposerDraftStore.getState().saveDraft(placeholderId, attempt.composerDraft);
    }
    useDiffStore.getState().hideRightPanel(attempt.workspaceId, placeholderId);
    set((state) => ({
      threads: [placeholder, ...state.threads],
      activeThreadId: placeholderId,
      pendingStartupByThreadId: {
        ...state.pendingStartupByThreadId,
        [placeholderId]: {
          startupId: placeholderId,
          context: clientPreparingContext,
          queuedMessage: attempt.displayContent ?? attempt.content,
          queuedMessageParts: queuedMessageParts(attempt),
        },
      },
      activeDraftId: null,
      pendingNewThread: false,
      // The thread exists now, so the canvas leaves No project; a later No project send makes a new hidden workspace.
      newThreadTarget: PROJECT_NEW_THREAD_TARGET,
      newThreadBranchSource: "branch",
      newThreadPullRequestNumber: undefined,
      newThreadPullRequestRepository: undefined,
      newThreadPullRequestRejected: false,
      error: null,
    }));
    reconcileSelectedConversation();
    markPlaceholderRunning(placeholderId);
    return { placeholderId, attempt };
  };

  const createPendingThread = async (
    pending: PendingThreadCreation,
    clientPreparingContext: ClientPreparingContext,
  ) => {
    const { placeholderId, attempt } = beginOptimisticThreadCreation(pending, clientPreparingContext);
    try {
      const result = await runCreateAndSend(attempt);
      applyOptimisticSuccess(
        placeholderId,
        attempt.workspaceId,
        result,
        "submitting-composer",
      );
      return result;
    } catch (error) {
      await settleCreationFailure(placeholderId, error, attempt);
      throw error;
    }
  };

  const applyRecoveredCreation = (placeholderId: string, thread: Thread, runtimeSnapshot: TurnRuntimeSnapshot | undefined) => {
    const pending = pendingThreadCreationByPlaceholderId.get(placeholderId);
    if (!pending || !get().workspaces.some((workspace) => workspace.id === pending.workspaceId)) return;
    const draftStore = useComposerDraftStore.getState();
    const draft = draftStore.getDraft(placeholderId);
    const editedDraft = draftChangedSinceSubmission(pending, draft) ? draft : undefined;
    pendingThreadCreationByPlaceholderId.delete(placeholderId);
    releasePlaceholderDraftUnlessMoved(placeholderId, editedDraft);
    // Without the create response, the server snapshot is the only source of the
    // execution identity that lets the turn's terminal event settle the record.
    if (runtimeSnapshot) useThreadStore.getState().applyThreadRuntimeSnapshot(runtimeSnapshot);
    useThreadStore.getState().transferThreadRuntime(placeholderId, thread.id, { runtimeKnown: runtimeSnapshot !== undefined });
    useDiffStore.getState().hideRightPanel(pending.workspaceId, thread.id);
    set((state) => optimisticCreationSuccessState(
      state,
      placeholderId,
      thread,
      undefined,
      pending,
    ));
    if (get().activeThreadId === thread.id) {
      void getConversationResidency().activate(thread.id, get().threads);
    }
    if (editedDraft) draftStore.saveDraft(thread.id, editedDraft);
    if (pending.transportMode === "worktree") {
      void get().loadWorktrees(pending.workspaceId);
    }
  };

  // A reconnect and a user Retry can race. Both must observe the same lookup.
  const creationLookups = new Map<string, Promise<"missing" | "unbound" | "terminal" | "interrupted" | Thread>>();
  const creationRetries = new Map<string, Promise<Thread>>();
  const reconcilePendingCreation = (placeholderId: string): Promise<"missing" | "unbound" | "terminal" | "interrupted" | Thread> => {
    const existing = creationLookups.get(placeholderId);
    if (existing) return existing;
    const lookup = (async () => {
      const pending = pendingThreadCreationByPlaceholderId.get(placeholderId);
      if (!pending?.startupId) return "unbound";
      const fetched = await getTransport().getThreadStartup(pending.startupId);
      if (!pendingThreadCreationByPlaceholderId.has(placeholderId)) return "unbound";
      if (fetched) useThreadStartupStore.getState().apply(fetched);
      // A binding push may have arrived while the lookup was in flight. The
      // startup store rejects stale revisions, so read its latest record.
      const startup = useThreadStartupStore.getState().recordsByStartupId[pending.startupId];
      if (!startup) return "missing";
      if (!startup.threadId) return unboundStartupResolution(startup.state);
      const [, runtimes] = await Promise.all([
        get().hydrateThreads(),
        getTransport().listRunning(),
      ]);
      const thread = get().threads.find((candidate) => candidate.id === startup.threadId);
      if (!thread) return "unbound";
      applyRecoveredCreation(placeholderId, thread, runtimes.find((runtime) => runtime.threadId === thread.id));
      return thread;
    })();
    creationLookups.set(placeholderId, lookup);
    void lookup.finally(() => creationLookups.delete(placeholderId)).catch(() => {});
    return lookup;
  };

  const prepareCreationRetry = async (placeholderId: string): Promise<
    | { kind: "recovered"; thread: Thread }
    | { kind: "retry"; pending: PendingThreadCreation & { startupId: string }; newStartup: boolean }
  > => {
    const pending = pendingThreadCreationByPlaceholderId.get(placeholderId);
    if (!pending?.startupId) throw new Error("No pending startup identity for this thread");
    const row = get().threads.find((thread) => thread.id === placeholderId);
    if (!row?.clientError) throw new Error("Thread is not in a retryable state");
    const recovered = await reconcilePendingCreation(placeholderId);
    if (typeof recovered !== "string") return { kind: "recovered", thread: recovered };
    if (recovered === "unbound") {
      throw new Error("This thread is still being prepared. Try again after it finishes.");
    }
    if (recovered === "interrupted") {
      throw new Error("Thread creation was interrupted before its thread could be confirmed. Inspect this workspace before starting again.");
    }
    // Only an authoritative terminal record proves a new lifecycle is needed.
    const newStartup = recovered === "terminal";
    const attempt = { ...pending, startupId: newStartup ? crypto.randomUUID() : pending.startupId };
    const withDraft = newStartup
      ? pendingCreationWithCurrentDraft(attempt, useComposerDraftStore.getState().getDraft(placeholderId))
      : attempt;
    return {
      kind: "retry",
      pending: { ...withDraft, startupId: attempt.startupId },
      newStartup,
    };
  };

  const clearThreadResources = (threadId: string) => {
    get().resolvePendingStartup({ threadId });
    useTerminalStore.getState().clearThread(threadId);
    useQueueStore.getState().clearQueue(threadId);
    useComposerDraftStore.getState().clearDraft(threadId);
    useTaskStore.getState().clearTasks(threadId);
    useDiffStore.getState().clearThread(threadId);
    useProjectActionStore.getState().clearThread(threadId);
  };

  const suppressQueueDrainForTeardown = (threadIds: readonly string[]) => {
    const queueStore = useQueueStore.getState();
    const previouslyEnabled = threadIds.filter(
      (threadId) => !queueStore.autoDrainSuppressedThreadIds.has(threadId),
    );
    for (const threadId of previouslyEnabled) queueStore.suppressAutoDrain(threadId);
    return previouslyEnabled;
  };

  const restoreQueueDrainAfterFailedTeardown = (threadIds: readonly string[]) => {
    const activeThreadIds = new Set(get().threads.map((thread) => thread.id));
    const queueStore = useQueueStore.getState();
    for (const threadId of threadIds) {
      if (!activeThreadIds.has(threadId)) continue;
      queueStore.resumeAutoDrain(threadId);
      scheduleDrainAfterEdit(threadId);
    }
  };

  const clearClientOnlyThread = async (workspaceId: string | undefined, threadId: string) => {
    if (!workspaceId) return;
    releaseBrowserAutomationThreadScope(workspaceId, threadId);
    await clearPreviewResources(workspaceId, threadId);
  };

  const deletePersistedThread = async (
    workspaceId: string | undefined,
    threadId: string,
    cleanupWorktree: boolean,
  ) => {
    if (workspaceId) await clearPreviewResources(workspaceId, threadId);
    await getTransport().deleteThread(threadId, cleanupWorktree);
    if (!workspaceId) return;
    releaseBrowserAutomationThreadScope(workspaceId, threadId);
  };

  const removeThreadFromWorkspace = (threadId: string) => {
    const didClearActiveThread = get().activeThreadId === threadId;
    set((state) => ({
      threads: state.threads.filter((thread) => thread.id !== threadId),
      activeThreadId: state.activeThreadId === threadId ? null : state.activeThreadId,
      prUrlsByThreadId: Object.fromEntries(
        Object.entries(state.prUrlsByThreadId).filter(([id]) => id !== threadId),
      ) as Record<string, string>,
      linkChecks: withoutThreadChecks(state.linkChecks, threadId),
    }));
    if (didClearActiveThread) reconcileSelectedConversation();
  };

  return {
  workspaces: [],
  workspacesLoaded: false,
  activeWorkspaceId: null,
  threads: [],
  threadSnapshotEpoch: 0,
  activeThreadId: null,
  pendingStartupByThreadId: {},
  activeDraftId: null,
  pendingNewThread: false,
  newThreadTarget: PROJECT_NEW_THREAD_TARGET,
  loading: false,
  error: null,
  newThreadMode: readRememberedComposerMode(),
  newThreadBranch: "",
  newThreadBranchSource: "branch" as const,
  newThreadBranchRemote: null,
  newThreadPullRequestNumber: undefined,
  newThreadPullRequestRepository: undefined,
  newThreadPullRequestRejected: false,
  newThreadStartFromOrigin: false,
  worktreeListing: emptyWorktreeListing(null),
  selectedWorktree: null,
  // Branch-from-chat fields — safe defaults; always reset by initBranchMode before use.
  branchExecMode: "direct" as const,
  branchTargetBranch: "",
  branchWorktreePath: "",
  prUrlsByThreadId: {},
  linkChecks: {},

  loadWorkspaces: async () => {
    set({ loading: true, error: null });
    // Only the newest reload applies: an older answer can predate a deletion, and the merge below would keep it.
    const generation = ++workspaceLoadGeneration;
    try {
      // Captured before the request: a workspace added while it is in flight is missing from the response
      // because it is newer, not because it expired, so it is kept rather than dropped.
      const previous = get().workspaces;
      const listed = await getTransport().listWorkspaces();
      if (generation !== workspaceLoadGeneration) return;
      await keepSendsOfExpiredNoProjectWorkspaces(previous, listed);
      if (generation !== workspaceLoadGeneration) return;
      const known = new Set([...previous, ...listed].map((workspace) => workspace.id));
      const workspaces = [...listed, ...get().workspaces.filter((workspace) => !known.has(workspace.id))];
      set({ workspaces, workspacesLoaded: true, loading: false });
      void useProjectIconStore.getState().resolve(workspaces.map((workspace) => workspace.id)).catch((error: unknown) => {
        console.error("Project icon resolution failed", error);
      });
      void window.desktopBridge?.preview?.profiles?.reconcile(workspaces.map((workspace) => workspace.id)).catch((error: unknown) => {
        console.error("Browser profile reconciliation failed", error);
      });
    } catch (e) {
      if (generation === workspaceLoadGeneration) set({ error: String(e), loading: false });
    }
  },

  loadWorkspaceIfMissing: (workspaceId) => {
    if (get().workspaces.some((workspace) => workspace.id === workspaceId)) return;
    missingWorkspaceLoad ??= get().loadWorkspaces().finally(() => {
      missingWorkspaceLoad = null;
    });
  },

  createWorkspace: async (name, path) => {
    set({ error: null });
    try {
      const result = await getTransport().createWorkspace(name, path);
      // A rejected folder is an expected outcome the caller shows inline, not a store error.
      if (!result.ok) return result;
      const { workspace } = result;
      // The server is idempotent on path: re-adding an existing folder returns
      // the live workspace (bumped to the top server-side). Dedupe by id before
      // prepending so a re-add moves the existing entry to the front instead of
      // rendering it twice.
      set((state) => ({
        workspaces: [
          workspace,
          ...state.workspaces.filter((w) => w.id !== workspace.id),
        ],
      }));
      return result;
    } catch (e) {
      set({ error: String(e) });
      throw e;
    }
  },

  renameWorkspace: async (id, name) => {
    set({ error: null });
    try {
      const workspace = await getTransport().renameWorkspace(id, name);
      set((state) => ({
        workspaces: state.workspaces.map((item) =>
          item.id === id ? workspace : item,
        ),
      }));
    } catch (e) {
      set({ error: String(e) });
      throw e;
    }
  },

  deleteWorkspace: async (id) => {
    set({ error: null });
    const deletedThreadIds = get()
      .threads.filter((t) => t.workspace_id === id)
      .map((t) => t.id);
    const previouslyEnabledQueueDrains = suppressQueueDrainForTeardown(deletedThreadIds);
    try {
      await Promise.all(deletedThreadIds.map((tid) => clearPreviewResources(id, tid)));
      await getTransport().deleteWorkspace(id);
      releaseBrowserAutomationWorkspaceScopes(id);
      abandonPendingThreadCreationsForWorkspace(id);
      useThreadDraftStore.getState().removeWorkspaceDrafts(id);
      const diffStore = useDiffStore.getState();
      for (const tid of deletedThreadIds) {
        clearThreadResources(tid);
      }
      // The right panel is workspace-global, so its state is dropped once per
      // workspace rather than per thread.
      diffStore.clearWorkspace(id);
      // ClearQueue has invalidated leases. Remove thread rows before
      // clearThreadState cancels timers so an in-flight callback also sees deletion.
      const deletedIdSet = new Set(deletedThreadIds);
      const didClearActiveThread = deletedIdSet.has(get().activeThreadId ?? "");
      set((state) => ({
        workspaces: state.workspaces.filter((w) => w.id !== id),
        activeWorkspaceId:
          state.activeWorkspaceId === id ? null : state.activeWorkspaceId,
        activeDraftId:
          state.activeWorkspaceId === id ? null : state.activeDraftId,
        threads: state.threads.filter((t) => t.workspace_id !== id),
        activeThreadId:
          state.activeThreadId &&
          deletedThreadIds.includes(state.activeThreadId)
            ? null
            : state.activeThreadId,
        linkChecks: withoutThreadChecks(state.linkChecks, ...deletedIdSet),
      }));
      if (didClearActiveThread) reconcileSelectedConversation();
      // One batched Zustand set() for all threads instead of N sequential calls.
      useThreadStore.getState().clearThreadStateMany(deletedThreadIds);
    } catch (e) {
      restoreQueueDrainAfterFailedTeardown(previouslyEnabledQueueDrains);
      set({ error: String(e) });
      throw e;
    }
  },

  applyWorkspaceIconPath: (id, iconPath) => {
    set((state) => ({
      workspaces: state.workspaces.map((item) => (item.id === id ? { ...item, icon_path: iconPath } : item)),
    }));
  },

  removeWorkspaceFromState: (id) => {
    releaseBrowserAutomationWorkspaceScopes(id);
    abandonPendingThreadCreationsForWorkspace(id);
    useThreadDraftStore.getState().removeWorkspaceDrafts(id);
    set((state) => {
      const removedThreadIds = new Set(
        state.threads.filter((t) => t.workspace_id === id).map((t) => t.id),
      );
      const pendingStartupByThreadId = Object.fromEntries(
        Object.entries(state.pendingStartupByThreadId).filter(
          ([threadId]) => !removedThreadIds.has(threadId),
        ),
      );
      return {
        workspaces: state.workspaces.filter((w) => w.id !== id),
        activeWorkspaceId: state.activeWorkspaceId === id ? null : state.activeWorkspaceId,
        activeDraftId: state.activeWorkspaceId === id ? null : state.activeDraftId,
        pendingStartupByThreadId,
      };
    });
  },

  setActiveWorkspace: (id, call) => {
    if (id === get().activeWorkspaceId) return;
    // Only clear activeThreadId if the current thread belongs to a different workspace
    const currentThread = get().threads.find(
      (t) => t.id === get().activeThreadId,
    );
    const shouldClearThread = currentThread
      ? currentThread.workspace_id !== id
      : true;
    set({
      activeWorkspaceId: id,
      activeDraftId: null,
      ...(shouldClearThread ? { activeThreadId: null } : {}),
      ...(id && !isNoProjectWorkspaceId(get().workspaces, id) ? { newThreadTarget: PROJECT_NEW_THREAD_TARGET } : {}),
      newThreadBranch: "",
      newThreadBranchRemote: null,
      newThreadStartFromOrigin: id ? readRememberedStartFromOrigin(id) : false,
      worktreeListing: emptyWorktreeListing(id, get().worktreeListing.requestId + 1),
      selectedWorktree: null,
    });
    reconcileSelectedConversation();
    if (id) {
      void get().syncThreadPrs();
      // Optimistically bump the local last_opened_at so the project selector
      // re-sorts immediately. Without this the row only moves to the top of
      // "Recent" after the next workspace list refresh, which feels laggy.
      const now = Date.now();
      set((s) => ({
        workspaces: s.workspaces.map((w) =>
          w.id === id ? { ...w, last_opened_at: now } : w
        ),
      }));
      // Record this as the last-opened workspace for recency ordering in the project selector.
      if (call) {
        call("workspace.touchLastOpened", { id }).catch(() => {});
      } else {
        getTransport().touchLastOpened(id).catch(() => {});
      }
    }
  },

  pinWorkspace: async (id, pinned, call) => {
    // Snapshot the prior pinned value so a retry/no-op (where the previous
    // value already matches `pinned`) reverts to the correct state instead of
    // toggling away from it.
    const prevPinned = get().workspaces.find((w) => w.id === id)?.pinned;
    // Optimistic update so the UI reflects the change instantly.
    set((s) => ({
      workspaces: s.workspaces.map((w) => w.id === id ? { ...w, pinned } : w),
    }));
    try {
      if (call) {
        await call("workspace.pin", { id, pinned });
      } else {
        await getTransport().pinWorkspace(id, pinned);
      }
    } catch (err) {
      // Revert the optimistic update on failure using the snapshot.
      if (prevPinned !== undefined) {
        set((s) => ({
          workspaces: s.workspaces.map((w) =>
            w.id === id ? { ...w, pinned: prevPinned } : w
          ),
        }));
      }
      throw err;
    }
  },

  removeRecent: async (id, call) => {
    // Snapshot the prior state so we can revert if the RPC fails — otherwise a
    // server error would silently strip the row from the UI's recents list.
    const prev = get().workspaces.find((w) => w.id === id);
    // Optimistic update: clear recency and pinned state locally.
    set((s) => ({
      workspaces: s.workspaces.map((w) =>
        w.id === id ? { ...w, pinned: false, last_opened_at: null } : w
      ),
    }));
    try {
      if (call) {
        await call("workspace.removeRecent", { id });
      } else {
        await getTransport().removeRecent(id);
      }
    } catch (err) {
      if (prev) {
        set((s) => ({
          workspaces: s.workspaces.map((w) =>
            w.id === id
              ? { ...w, pinned: prev.pinned, last_opened_at: prev.last_opened_at }
              : w
          ),
        }));
      }
      throw err;
    }
  },

  reorderWorkspace: async (id, newIndex, call) => {
    // `newIndex` counts project rows only, as the server's does; hidden No project rows keep their places.
    const prev = get().workspaces.slice();
    const projectCount = projectWorkspaces(prev).length;
    const oldIndex = projectWorkspaces(prev).findIndex((w) => w.id === id);
    if (oldIndex < 0) return;
    const bounded = Math.max(0, Math.min(newIndex, projectCount - 1));
    if (oldIndex === bounded) return;
    set({ workspaces: moveProjectRow(prev, id, bounded), error: null });
    try {
      if (call) {
        await call("workspace.reorder", { id, newIndex: bounded });
      } else {
        await getTransport().reorderWorkspace(id, bounded);
      }
    } catch (err) {
      set({ workspaces: prev, error: String(err) });
      throw err;
    }
  },

  syncThreadPrs,

  hydrateThreads: async () => {
    const request = ++hydrationRequest;
    const before = new Map(get().threads.map((thread) => [thread.id, thread]));
    try {
      const incoming = await getTransport().listAllThreads();
      if (request !== hydrationRequest) return;
      set((state) => ({ threads: mergeThreadSnapshot(incoming, before, state.threads), threadSnapshotEpoch: state.threadSnapshotEpoch + 1, loading: false, error: null }));
      reopenRememberedThread();
      void get().syncThreadPrs();
    } catch (error) {
      if (request === hydrationRequest) set({ error: String(error), loading: false });
    }
  },

  applyThreadCreated: (thread) => {
    if (isDelegatedSubagent(thread) || isAwaitedByPlaceholder(thread.id)) return;
    set((state) => {
      if (state.threads.some((existing) => existing.id === thread.id)) return state;
      const title = pushedTitlesByThreadId.get(thread.id) ?? thread.title;
      return { threads: [{ ...thread, title }, ...state.threads] };
    });
  },

  refreshActiveConversation: async () => {
    await getConversationResidency().refresh(get().activeThreadId, get().threads);
  },

  createThread: async (title, mode, branch) => {
    const { activeWorkspaceId } = get();
    if (!activeWorkspaceId) throw new Error("No active workspace");

    set({ error: null });
    try {
      const thread = await getTransport().createThread(
        activeWorkspaceId,
        title,
        mode,
        branch,
      );
      get().applyThreadCreated(thread);
      return thread;
    } catch (e) {
      set({ error: String(e) });
      throw e;
    }
  },

  createAndSendMessage: async (
    content,
    model,
    permissionMode,
    attachments,
    reasoningLevel,
    provider,
    interactionMode,
    thinking,
    fastMode,
    displayContent,
    mentions,
    previewAnnotations,
    goalObjective,
    orchestrationMode,
    selectedTextComments,
    composerDraft,
    approvalReviewMode,
    devinMode,
    noProjectWorkspaceId,
  ) => {
    const state = get();
    const workspaceId = noProjectWorkspaceId ?? state.activeWorkspaceId;
    if (!workspaceId) throw new Error("No workspace selected");
    const target: ThreadCreationTarget = noProjectWorkspaceId
      ? { transportMode: "direct", branch: "" }
      : newThreadCreationTarget(state);
    const pending: PendingThreadCreation = {
      workspaceId,
      content,
      displayContent,
      model,
      permissionMode,
      approvalReviewMode,
      ...target,
      attachments,
      reasoningLevel,
      provider,
      interactionMode,
      orchestrationMode,
      thinking,
      fastMode,
      devinMode,
      mentions,
      previewAnnotations,
      selectedTextComments,
      composerDraft,
      goalObjective,
    };

    return createPendingThread(pending, threadCreationContext("new", noProjectWorkspaceId ? "direct" : state.newThreadMode));
  },

  branchThread: async (params) => {
    const workspaceId = get().activeWorkspaceId;
    if (!workspaceId) throw new Error("No workspace selected");
    const target = branchThreadCreationTarget(params, get().worktreeListing.worktrees);
    const pending: PendingThreadCreation = {
      workspaceId,
      content: params.content,
      displayContent: params.displayContent,
      model: params.model,
      permissionMode: params.permissionMode,
      approvalReviewMode: params.approvalReviewMode,
      ...target,
      attachments: params.attachments,
      reasoningLevel: params.reasoningLevel,
      provider: params.provider,
      interactionMode: params.interactionMode,
      orchestrationMode: params.orchestrationMode,
      sourceThreadId: params.sourceThreadId,
      forkedFromMessageId: params.forkedFromMessageId,
      thinking: params.thinking,
      fastMode: params.fastMode,
      devinMode: params.devinMode,
      mentions: params.mentions,
      previewAnnotations: params.previewAnnotations,
      selectedTextComments: params.selectedTextComments,
      composerDraft: params.composerDraft,
      goalObjective: params.goalObjective,
    };

    return createPendingThread(pending, threadCreationContext("branch", params.mode));
  },

  retryPreparingThread: (placeholderId) => {
    const existing = creationRetries.get(placeholderId);
    if (existing) return existing;
    const operation = (async () => {
      const retry = await prepareCreationRetry(placeholderId);
      if (retry.kind === "recovered") return retry.thread;
      const currentPending = retry.pending;
      pendingThreadCreationByPlaceholderId.set(placeholderId, currentPending);
      set((state) => ({
        error: null,
        threads: state.threads.map((t) =>
          t.id === placeholderId
            ? { ...t, clientPreparing: true, clientError: null }
            : t,
        ),
        pendingStartupByThreadId: {
          ...state.pendingStartupByThreadId,
          [placeholderId]: {
            startupId: currentPending.startupId,
            context: currentPending.clientPreparingContext ?? state.pendingStartupByThreadId[placeholderId]?.context ?? "new-direct",
            queuedMessage: currentPending.displayContent ?? currentPending.content,
            queuedMessageParts: queuedMessageParts(currentPending),
          },
        },
      }));
      useThreadStore.setState((state) => ({
        runningThreadIds: new Set([...state.runningThreadIds, placeholderId]),
        records: patchThreadRecord(state.records, placeholderId, {
          agentStartTime: Date.now(),
          runtimePhase: "running",
        }),
      }));
      try {
        const result = await runCreateAndSend(currentPending);
        applyOptimisticSuccess(
          placeholderId,
          currentPending.workspaceId,
          result,
          // The first send failed, so the kept draft, not the submitting composer, owns the attachments now.
          "kept-draft",
        );
        return result;
      } catch (error) {
        await settleCreationFailure(placeholderId, error, currentPending);
        throw error;
      }
    })();
    creationRetries.set(placeholderId, operation);
    void operation.finally(() => creationRetries.delete(placeholderId)).catch(() => {});
    return operation;
  },

  adoptPreparingThread: async (placeholderId) => {
    const recovered = await reconcilePendingCreation(placeholderId);
    if (typeof recovered === "string") throw new Error("The server has no thread for this startup yet");
    return recovered;
  },

  recoverPreparingThreads: async () => {
    await Promise.all([...pendingThreadCreationByPlaceholderId].map(async ([placeholderId, pending]) => {
      try {
        const recovered = await reconcilePendingCreation(placeholderId);
        if ((recovered === "missing" || recovered === "terminal" || recovered === "interrupted")
          && get().threads.some((thread) => thread.id === placeholderId && thread.clientPreparing)) {
          const message = recovered === "interrupted"
            ? "Thread creation was interrupted before its thread could be confirmed. Inspect this workspace before starting again."
            : recovered === "terminal"
              ? "Thread creation ended before a thread was made. Retry to start again."
              : "Thread creation was not confirmed. Retry to continue.";
          applyOptimisticFailure(placeholderId, new Error(message), pending);
        }
      } catch {
        // A failed lookup proves nothing about whether the server created the thread.
      }
    }));
  },

  resolvePendingStartup: ({ threadId, startupId }) => {
    if (!threadId && !startupId) return;
    set((state) => {
      const entries = Object.entries(state.pendingStartupByThreadId).filter(
        ([id, pending]) => (startupId ? pending.startupId !== startupId : id !== threadId),
      );
      if (entries.length === Object.keys(state.pendingStartupByThreadId).length) return state;
      return { pendingStartupByThreadId: Object.fromEntries(entries) };
    });
  },

  dismissPreparingThread: (placeholderId) => {
    const workspaceId = pendingThreadCreationByPlaceholderId.get(placeholderId)?.workspaceId ??
      get().threads.find((thread) => thread.id === placeholderId)?.workspace_id;
    if (workspaceId) releaseBrowserAutomationThreadScope(workspaceId, placeholderId);
    abandonPendingThreadCreation(placeholderId);
    clearThreadResources(placeholderId);
    useThreadStore.getState().clearThreadState(placeholderId);
    const didClearActiveThread = get().activeThreadId === placeholderId;
    set((state) => ({
      threads: state.threads.filter((t) => t.id !== placeholderId),
      activeThreadId: state.activeThreadId === placeholderId ? null : state.activeThreadId,
    }));
    if (didClearActiveThread) reconcileSelectedConversation();
  },


  deleteThread: async (threadId, cleanupWorktree) => {
    set({ error: null });
    const previouslyEnabledQueueDrains = suppressQueueDrainForTeardown([threadId]);
    try {
      pendingThreadCreationByPlaceholderId.delete(threadId);
      const row = get().threads.find((t) => t.id === threadId);
      const workspaceIdForEpoch = row?.workspace_id;
      const isClientOnly = !!(row?.clientPreparing || row?.clientError);
      if (isClientOnly) {
        await clearClientOnlyThread(workspaceIdForEpoch, threadId);
      } else {
        await deletePersistedThread(workspaceIdForEpoch, threadId, cleanupWorktree);
      }
      // Remove from threads[] FIRST so any in-flight dequeue timer callback's
      // threadExists guard sees the thread as deleted before clearThreadState
      // cancels the timer. This closes the race window between the timer
      // callback checking membership and the timer being cancelled.
      clearThreadResources(threadId);
      removeThreadFromWorkspace(threadId);
      useThreadStore.getState().clearThreadState(threadId);
    } catch (e) {
      restoreQueueDrainAfterFailedTeardown(previouslyEnabledQueueDrains);
      set({ error: String(e) });
      throw e;
    }
  },

  reopenThread: async (threadId) => {
    set({ error: null });
    try {
      const reopened = await getTransport().reopenThread(threadId);
      get().applyThreadLifecycle(reopened);
    } catch (e) {
      set({ error: String(e) });
      throw e;
    }
  },

  setAutoCompleteOverride: async (threadId, value) => {
    const previous = get().threads.find((thread) => thread.id === threadId)?.auto_complete_on_merge ?? null;
    const write = (next: boolean | null) => set((state) => ({
      threads: state.threads.map((thread) => thread.id === threadId ? { ...thread, auto_complete_on_merge: next } : thread),
    }));
    write(value);
    try {
      const saved = await getTransport().updateThreadSettings(threadId, { autoCompleteOnMerge: value });
      if (!saved) throw new Error("The setting was not saved");
    } catch (error) {
      write(previous);
      throw error;
    }
  },

  retryThreadCleanup: async (threadId) => {
    set({ error: null });
    try {
      const retried = await getTransport().retryThreadCleanup(threadId);
      get().applyThreadLifecycle(retried);
    } catch (e) {
      set({ error: String(e) });
      throw e;
    }
  },

  applyThreadLifecycle: (thread) => {
    const confirmsCompletion = isConfirmedCompletion(get().threads.find((candidate) => candidate.id === thread.id), thread);
    set((state) => {
      if (isDelegatedSubagent(thread)) {
        return { threads: state.threads.filter((candidate) => candidate.id !== thread.id) };
      }
      const existing = state.threads.find((candidate) => candidate.id === thread.id);
      if (!existing && isAwaitedByPlaceholder(thread.id)) return state;
      const lastActivity = existing && Date.parse(existing.last_activity_at) > Date.parse(thread.last_activity_at)
        ? existing.last_activity_at
        : thread.last_activity_at;
      const nextThread = { ...existing, ...thread, last_activity_at: lastActivity };
      return {
        threads: existing
          ? state.threads.map((candidate) => candidate.id === thread.id ? nextThread : candidate)
          : [nextThread, ...state.threads],
      };
    });
    if (confirmsCompletion) {
      releaseBrowserAutomationThreadScope(thread.workspace_id, thread.id);
      void clearPreviewResources(thread.workspace_id, thread.id);
      useTerminalStore.getState().clearThread(thread.id);
      useDiffStore.getState().clearRightPanel(thread.workspace_id, thread.id);
    }
  },

  applyThreadMovedToProject: (thread) => {
    get().applyThreadLifecycle(thread);
    if (get().activeThreadId === thread.id) get().setActiveWorkspace(thread.workspace_id);
  },

  applyThreadPullRequests: (threadId, prs) => {
    set((state) => ({
      threads: state.threads.map((thread) => thread.id === threadId ? { ...thread, pull_requests: prs } : thread),
      // An unlinked PR, or one relinked under a new generation, must not keep checks read for the old link.
      linkChecks: retainLinkChecks(state.linkChecks, threadId, prs),
    }));
  },

  applyLinkChecks: (threadId, checks) => {
    set((state) => {
      const thread = state.threads.find((candidate) => candidate.id === threadId);
      if (!thread) return state;
      const linkChecks = acceptLinkChecks(state.linkChecks, threadId, thread.pull_requests, checks);
      return linkChecks === state.linkChecks ? state : { linkChecks };
    });
  },

  applyThreadChecks: ({ threadId, links }) => {
    set((state) => {
      const thread = state.threads.find((candidate) => candidate.id === threadId);
      if (!thread) return state;
      const linkChecks = links.reduce(
        (cache, entry) => acceptLinkChecks(cache, threadId, thread.pull_requests, entry),
        state.linkChecks,
      );
      return linkChecks === state.linkChecks ? state : { linkChecks };
    });
  },

  applyThreadActivity: (threadId, at) => {
    set((state) => {
      const existing = state.threads.find((thread) => thread.id === threadId);
      if (!existing || Date.parse(existing.last_activity_at) >= Date.parse(at)) return state;
      return { threads: state.threads.map((thread) => thread.id === threadId ? { ...thread, last_activity_at: at } : thread) };
    });
  },

  applyThreadWorktreePath: (threadId, worktreePath) => {
    const existing = get().threads.find((thread) => thread.id === threadId);
    if (!existing || existing.worktree_path === worktreePath) return;
    const threads = get().threads.map((thread) => thread.id === threadId ? { ...thread, worktree_path: worktreePath } : thread);
    const listing = get().worktreeListing;
    if (!worktreePath || listing.workspaceId !== existing.workspace_id) {
      set({ threads });
      return;
    }
    set({ threads, worktreeListing: withReassignedPath(listing, worktreePath) });
    // A listing already in flight may have run before this directory existed; the newer request replaces its answer.
    void get().loadWorktrees(existing.workspace_id);
  },

  applyThreadTitle: (threadId, title) => {
    pushedTitlesByThreadId.set(threadId, title);
    const existing = get().threads.find((thread) => thread.id === threadId);
    if (!existing || existing.title === title) return;
    set({ threads: get().threads.map((thread) => thread.id === threadId ? { ...thread, title } : thread) });
  },

  applyScheduledResume: (threadId, resume) => {
    const existing = get().threads.find((thread) => thread.id === threadId);
    if (!existing) return;
    // A thread list fetched before this change would otherwise restore the old schedule.
    set((state) => ({
      threads: state.threads.map((thread) => thread.id === threadId ? { ...thread, scheduled_resume: resume } : thread),
    }));
  },

  applyThreadDeleted: (threadId) => {
    const existing = get().threads.find((thread) => thread.id === threadId);
    if (!existing) return;
    releaseBrowserAutomationThreadScope(existing.workspace_id, threadId);
    void clearPreviewResources(existing.workspace_id, threadId);
    useTerminalStore.getState().clearThread(threadId);
    useQueueStore.getState().clearQueue(threadId);
    useComposerDraftStore.getState().clearDraft(threadId);
    useTaskStore.getState().clearTasks(threadId);
    useDiffStore.getState().clearThread(threadId);
    useProjectActionStore.getState().clearThread(threadId);
    const didClearActiveThread = get().activeThreadId === threadId;
    set((state) => ({
      threads: state.threads.filter((thread) => thread.id !== threadId),
      activeThreadId: state.activeThreadId === threadId ? null : state.activeThreadId,
      pendingStartupByThreadId: Object.fromEntries(
        Object.entries(state.pendingStartupByThreadId).filter(([id]) => id !== threadId),
      ),
      prUrlsByThreadId: Object.fromEntries(
        Object.entries(state.prUrlsByThreadId).filter(([id]) => id !== threadId),
      ),
      linkChecks: withoutThreadChecks(state.linkChecks, threadId),
    }));
    if (didClearActiveThread) reconcileSelectedConversation();
    useThreadStore.getState().clearThreadState(threadId);
  },

  /** Select a conversation; attention owns acknowledgement after the focused dwell. */
  setActiveThread: (id) => {
    if (id) recordThreadSelection(id);
    set({
      activeThreadId: id,
      activeDraftId: null,
      ...(id ? { pendingNewThread: false } : {}),
    });

    activateSelectedConversation();
  },

  beginNewThread: (workspaceId) => {
    if (isNoProjectWorkspaceId(get().workspaces, workspaceId ?? get().activeWorkspaceId)) {
      get().beginNoProjectThread();
      return;
    }
    if (workspaceId && get().activeWorkspaceId !== workspaceId) {
      get().setActiveWorkspace(workspaceId);
    }
    get().setActiveThread(null);
    get().setPendingNewThread(true);
    set({ activeDraftId: null, newThreadTarget: PROJECT_NEW_THREAD_TARGET });
    // Each new thread starts with its targets in view, even after the user closed the card on the last one.
    const activeWorkspaceId = get().activeWorkspaceId;
    if (activeWorkspaceId) useOverviewStore.getState().reopen(newThreadOverviewKey(activeWorkspaceId));
  },

  beginNoProjectThread: () => {
    get().setActiveWorkspace(null);
    get().setActiveThread(null);
    get().setPendingNewThread(true);
    set({ activeDraftId: null, newThreadTarget: NO_PROJECT_NEW_THREAD_TARGET });
  },

  chooseNewThreadProject: (workspaceId) => {
    const draftId = get().activeDraftId;
    const draft = draftId ? useThreadDraftStore.getState().drafts[draftId] : undefined;
    if (!draft) {
      if (workspaceId === null) get().beginNoProjectThread();
      else get().beginNewThread(workspaceId);
      return;
    }
    const targetWorkspaceId = workspaceId ?? NO_PROJECT_DRAFT_WORKSPACE_ID;
    if (draft.workspaceId === targetWorkspaceId) return;
    useThreadDraftStore.getState().moveDraft(draft.id, targetWorkspaceId, {
      mode: readRememberedComposerMode(),
      branch: "",
      branchSource: "branch",
      branchRemote: null,
      startFromOrigin: readRememberedStartFromOrigin(workspaceId),
      selectedWorktree: null,
    });
    get().openThreadDraft(targetWorkspaceId, draft.id);
  },

  activateNoProjectWorkspace: async (nameHint) => {
    const draftId = get().activeDraftId;
    const workspace = await getTransport().createNoProjectWorkspace(crypto.randomUUID(), nameHint);
    set((state) => ({
      workspaces: state.workspaces.some((item) => item.id === workspace.id)
        ? state.workspaces.map((item) => (item.id === workspace.id ? workspace : item))
        : [...state.workspaces, workspace],
      // Not setActiveWorkspace: the canvas keeps its draft, and a hidden row needs no recency bump or PR sync.
      // A user who moved on during the await keeps their selection; the send still goes to this workspace.
      ...(isOnNoProjectCanvas(state, draftId) ? { activeWorkspaceId: workspace.id } : {}),
    }));
    return workspace;
  },

  setActiveDraftId: (draftId) => {
    set({ activeDraftId: draftId });
  },

  openThreadDraft: (workspaceId, draftId) => {
    const entity = useThreadDraftStore.getState().drafts[draftId];
    if (!entity || entity.workspaceId !== workspaceId) return;
    const isNoProject = workspaceId === NO_PROJECT_DRAFT_WORKSPACE_ID;
    if (isNoProject) get().setActiveWorkspace(null);
    else if (get().activeWorkspaceId !== workspaceId) get().setActiveWorkspace(workspaceId);
    get().setActiveThread(null);
    if (!isNoProject) useDiffStore.getState().hideRightPanel(workspaceId, null);
    // Mirrors setPendingNewThread(true) but restores the draft's target
    // instead of resetting it.
    set({
      pendingNewThread: true,
      activeDraftId: draftId,
      newThreadTarget: isNoProject ? NO_PROJECT_NEW_THREAD_TARGET : PROJECT_NEW_THREAD_TARGET,
      newThreadMode: entity.target.mode,
      newThreadBranch: entity.target.branch,
      newThreadBranchSource: entity.target.branchSource,
      newThreadBranchRemote: entity.target.branchRemote,
      newThreadPullRequestNumber: entity.target.pullRequestNumber,
      newThreadPullRequestRepository: entity.target.pullRequestRepository,
      newThreadPullRequestRejected: entity.target.pullRequestRejected === true,
      newThreadStartFromOrigin: entity.target.startFromOrigin,
      selectedWorktree: entity.target.selectedWorktree,
    });
    if (!isNoProject) useOverviewStore.getState().reopen(newThreadOverviewKey(workspaceId));
  },

  discardThreadDraft: (draftId) => {
    useThreadDraftStore.getState().removeDraft(draftId);
    if (get().activeDraftId === draftId) set({ activeDraftId: null });
  },

  setPendingNewThread: (value) => {
    const workspaceId = get().activeWorkspaceId;
    if (value && workspaceId) {
      useDiffStore.getState().hideRightPanel(workspaceId, null);
    }
    set({
      pendingNewThread: value,
      ...(value
        ? {
            newThreadMode: readRememberedComposerMode(),
            newThreadBranch: "",
            newThreadBranchSource: "branch" as const,
            newThreadBranchRemote: null,
            newThreadPullRequestNumber: undefined,
            newThreadPullRequestRepository: undefined,
            newThreadPullRequestRejected: false,
            newThreadStartFromOrigin: readRememberedStartFromOrigin(workspaceId),
            selectedWorktree: null,
          }
        : {}),
    });
  },

  updateThreadTitle: async (threadId, title) => {
    set({ error: null });
    try {
      await getTransport().updateThreadTitle(threadId, title);
      set((state) => ({
        threads: state.threads.map((t) =>
          t.id === threadId ? { ...t, title } : t
        ),
      }));
    } catch (e) {
      set({ error: String(e) });
      throw e;
    }
  },

  dismissWarnings: (threadId) => {
    set((state) => ({
      threads: state.threads.map((t) =>
        t.id === threadId ? { ...t, clientWarnings: null } : t,
      ),
    }));
  },

  getCurrentBranch: async (workspaceId) => {
    return getTransport().getCurrentBranch(workspaceId);
  },

  checkoutBranch: async (workspaceId, branch) => {
    await getTransport().checkoutBranch(workspaceId, branch);
  },

  setNewThreadMode: (mode) => {
    set({ newThreadMode: mode });
  },

  setNewThreadBranch: (branch, remote) => {
    set({
      newThreadBranch: branch,
      newThreadBranchSource: "branch",
      newThreadBranchRemote: remote,
      newThreadPullRequestNumber: undefined,
      newThreadPullRequestRepository: undefined,
      newThreadPullRequestRejected: false,
    });
  },

  setNewThreadBranchFromPr: (branch, pullRequest) => {
    // A fresh pick always clears a refusal: picking again is how the red pill is fixed.
    set({
      newThreadBranch: branch,
      newThreadBranchSource: "pr",
      newThreadBranchRemote: null,
      newThreadPullRequestNumber: pullRequest.number,
      newThreadPullRequestRepository: pullRequest.repository,
      newThreadPullRequestRejected: false,
    });
  },

  clearNewThreadPullRequest: () => {
    // An empty branch follows the project's current-else-default branch, so no PR branch name lingers.
    get().setNewThreadBranch("", null);
  },

  loadWorktrees: async (workspaceId) => {
    if (get().activeWorkspaceId !== workspaceId) return;
    const requestId = get().worktreeListing.requestId + 1;
    const worktreePathsKnownAtRequestStart = knownWorktreePaths(get().threads, workspaceId);
    set((state) => ({
      worktreeListing: { ...state.worktreeListing, workspaceId, requestedPaths: worktreePathsKnownAtRequestStart, requestId },
      error: null,
    }));
    const isLatest = () => {
      const listing = get().worktreeListing;
      return listing.workspaceId === workspaceId && listing.requestId === requestId;
    };
    try {
      const worktrees = await getTransport().listWorktrees(workspaceId);
      if (!isLatest()) return;
      set((state) => ({
        worktreeListing: withListedWorktrees(state.worktreeListing, worktrees, worktreePathsKnownAtRequestStart),
        error: null,
      }));
    } catch (e) {
      if (!isLatest()) return;
      set((state) => ({ worktreeListing: withFailedListing(state.worktreeListing), error: String(e) }));
      setTimeout(() => {
        if (isLatest()) void get().loadWorktrees(workspaceId);
      }, worktreeRetryDelayMs(get().worktreeListing.failedAttempts));
    }
  },

  setSelectedWorktree: (worktree) => set({ selectedWorktree: worktree }),
  setNewThreadStartFromOrigin: (on) => {
    const workspaceId = get().activeWorkspaceId;
    if (workspaceId) rememberStartFromOrigin(workspaceId, on);
    set({ newThreadStartFromOrigin: on });
  },
  initBranchMode: (parentThread) => {
    const defaultExecMode: "direct" | "worktree" | "existing-worktree" =
      parentThread?.mode === "worktree" ? "existing-worktree" : "direct";
    set({
      branchExecMode: defaultExecMode,
      branchTargetBranch: parentThread?.branch ?? "",
      branchWorktreePath: parentThread?.worktree_path ?? "",
    });
  },
  setBranchExecMode: (mode) => set({ branchExecMode: mode }),
  setBranchTargetBranch: (branch) => set({ branchTargetBranch: branch }),
  setBranchWorktreePath: (path) => set({ branchWorktreePath: path }),

  recordPullRequestLink: (threadId, prNumber, prUrl, prStatus) => {
    set((state) => ({
      // A new link is the server's to make: only it knows the repository, source and link version, and it pushes
      // the link as soon as it commits. This only moves the state of a link the thread already holds.
      threads: state.threads.map((thread) => {
        if (thread.id !== threadId) return thread;
        return { ...thread, pull_requests: thread.pull_requests.map((pr) =>
          pr.number === prNumber ? { ...pr, state: pr.state === "merged" ? "merged" : prStatus } : pr) };
      }),
      prUrlsByThreadId: { ...state.prUrlsByThreadId, [threadId]: prUrl },
    }));
  },
  recordPrCreated: (threadId, prNumber, prUrl) => {
    if (!get().threads.some((thread) => thread.id === threadId)) return;
    const thread = get().threads.find((candidate) => candidate.id === threadId);
    const existing = thread?.pull_requests.find((pr) => pr.number === prNumber);
    get().recordPullRequestLink(threadId, prNumber, prUrl, existing?.state ?? "open");
  },
};
});

// Several paths assign activeThreadId directly, such as a new thread's placeholder
// becoming its durable id, so the store change itself is what gets remembered.
useWorkspaceStore.subscribe((state, previous) => {
  if (state.activeThreadId !== previous.activeThreadId) rememberOpenThread(state.activeThreadId);
  if (state.activeThreadId !== previous.activeThreadId && previous.activeThreadId) {
    useToastStore.getState().dismissByKey(`stop-failure:${previous.activeThreadId}`);
  }
});
