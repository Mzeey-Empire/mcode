import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type Ref, type RefObject } from "react";
import { ChevronDown, GitFork } from "lucide-react";
import type { Message } from "@mcode/contracts/models/message";
import type { SelectedTextComment } from "@mcode/contracts/models/selected-text-comment";
import type { ThreadStartup, ThreadStartupKind } from "@mcode/contracts/thread-startup";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { CopyButton } from "@/components/ui/copy-button";
import { Notice } from "@/components/ui/notice";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { describeCliError, isCliError } from "@/components/chat/cli-error";
import { CollapsibleError } from "@/components/chat/CollapsibleError";
import { ConversationHoldOverlay } from "@/components/chat/ConversationHoldOverlay";
import { HeaderActions } from "@/components/chat/HeaderActions";
import { ThreadTitleEditor } from "@/components/chat/ThreadTitleEditor";
import { CanvasBreadcrumb } from "@/components/shell/CanvasBreadcrumb";
import { CanvasHeader } from "@/components/shell/CanvasHeader";
import { NoProjectMark } from "@/features/projects/icons/ProjectIcon";
import { useIsNoProjectWorkspace } from "@/features/projects/state/workspace-selectors";
import { selectNewThreadIsNoProject, useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useToastStore } from "@/stores/toastStore";
import { DevThreadToolbar, useDevThreadTools, useReadOnlyProject, useReadOnlyThread } from "@/stores/dev-thread-tools";
import { RestartingReplay } from "../../turn-ending/RestartingReplay";
import type { SelectedTextCommentEditorDraft } from "@/stores/composerDraftStore";
import { PRIMARY_CONTENT_RAIL_CLASS } from "@/lib/layout-rails";
import { OverviewLayer } from "@/features/thread-overview/overview-layer";
import { startingThreadOverviewScope, threadOverviewScope, useCanvasOverview } from "@/features/thread-overview/overview-presentation";
import type { ViewportInsets } from "@/components/ui/virtual-viewport";
import { OVERVIEW_CANVAS_RESERVE_CSS, OVERVIEW_CARD_TOP } from "@/lib/composer-layout";
import { StartupStepsTrail, editStartupMessage, editStartupSetupScript, openStartupSetupTerminal, startupDecision, startupTrailVisible, useAcknowledgeStartupFailure, useFirstSendMotion, useLoadStartupFixes, useStartingThread, useStartupAgentRetry, useThreadStartup } from "@/features/thread-startup";
import { useThreadStartupLookup, useThreadStartupStore } from "@/features/thread-startup/state/thread-startup-store";
import { type WorkspaceThread, type ClientPreparingContext } from "@/lib/workspace-thread";
import type { PendingStartup } from "@/features/projects/state/workspaceStore";
import { ThreadDeleteDialog, useThreadDeletion } from "@/features/projects/sidebar/thread-deletion";
import { ThreadOptionsMenu, type ThreadMenuActions } from "@/features/projects/sidebar/thread-menu";
import type { ContextMenuItem } from "@/components/ui/context-menu";
import { openRightPanelTab } from "@/lib/right-panel-layout";
import type { SubagentRosterTarget } from "../../narrative";
import { Composer } from "../../composer/Composer";
import type { ComposerStartingThread } from "../../composer/useComposerStartup";
import { TurnSavingNotice } from "../../saving/TurnSavingNotice";
import { MessageBubble } from "../MessageBubble";
import { MessageList, type SelectedTextCommentSourceNavigationRequest } from "../MessageList";
import type { ThreadForkPoint } from "../fork-point";
import { tryGetConversationResidency } from "../../residency/conversation-residency";
import { TurnRevertAnnouncer } from "../../turn-revert/TurnRevertAnnouncer";
import type { ChatViewState } from "./useChatViewState";
import { NewThreadOverview, NewThreadStartColumn } from "./NewThreadStartColumn";
import { ReadOnlyProjectCanvas } from "./ReadOnlyProjectCanvas";

/** Actions that the visual chat surface routes to stores, transport, and composer state. */
export interface ChatViewInteractions {
  /** Opens inline fork mode from a transcript message. */
  onBranch: (message: Message) => void;
  /** Starts a selected-text comment in the composer. */
  onSelectedTextComment: (comment: SelectedTextComment) => void;
  /** Removes one saved selected-text comment from the active Composer draft. */
  onDeleteSelectedTextComment: (comment: SelectedTextComment) => void;
  /** Clears a consumed selected-text comment deletion. */
  onSelectedTextCommentDeletionConsumed: () => void;
  /** Clears the composer selected-text comment after it is consumed. */
  onSelectedTextCommentConsumed: () => void;
  /** Stores transcript editor changes in the active ComposerDraft. */
  onSelectedTextCommentEditorChange: (editor: SelectedTextCommentEditorDraft | undefined) => void;
  /** Clears a consumed transcript editor update. */
  onSelectedTextCommentEditorChangeConsumed: () => void;
  /** Starts transcript-owned navigation for one aggregate card source. */
  onOpenSelectedTextCommentSource: (comment: SelectedTextComment) => void;
  /** Starts transcript-owned navigation that opens one source marker's editor. */
  onOpenSelectedTextCommentEditor: (comment: SelectedTextComment) => void;
  /** Installs a source-anchored editor after its active request reconstructs canonically. */
  onSelectedTextCommentSourceOpened: (request: SelectedTextCommentSourceNavigationRequest) => void;
  /** Installs a card-anchored fallback when its active aggregate-card request fails. */
  onSelectedTextCommentSourceUnavailable: (request: SelectedTextCommentSourceNavigationRequest) => void;
  /** Moves a restored source editor to its card when source loading fails. */
  onSelectedTextCommentEditorSourceUnavailable: (editor: SelectedTextCommentEditorDraft) => void;
  /** Dismisses the active CLI error. */
  onDismissCliError: () => void;
  /** Opens the model settings section. */
  onOpenSettings: () => void;
  /** Changes the current title. */
  onSaveTitle: (title: string) => void;
  /** Leaves inline fork mode. */
  onExitForkMode: () => void;
}

/** Props for the root chat visual surface. */
export interface ChatViewSurfaceProps {
  /** Current selection and message display state. */
  state: ChatViewState;
  /** Chat UI actions. */
  interactions: ChatViewInteractions;
  /** Current inline title editing state. */
  editingThreadId: string | null;
  /** Updates inline title editing state. */
  onEditingThreadIdChange: (threadId: string | null) => void;
  /** Pending composer comment from selected transcript text. */
  pendingSelectedTextComment: SelectedTextComment | null;
  /** Pending deletion for one saved transcript comment. */
  pendingSelectedTextCommentDeletion: SelectedTextComment | null;
  /** Pending transcript editor mutation for the active ComposerDraft. */
  pendingSelectedTextCommentEditor?: { editor: SelectedTextCommentEditorDraft | undefined };
  /** Restored open-editor state for the active ComposerDraft. */
  selectedTextCommentEditor?: SelectedTextCommentEditorDraft;
  /** Source navigation request for the active virtualized transcript. */
  selectedTextCommentSourceNavigation?: SelectedTextCommentSourceNavigationRequest;
  /** Cards whose source failed to load or reconstruct for this active thread. */
  unavailableSelectedTextCommentIds: readonly string[];
  /** Opens a selected canonical child through the composition root. */
  onSubagentSelect?: (id: string, target: SubagentRosterTarget) => void;
  /** Error dismissed within the active thread. */
  dismissedError: string | null;
}

/** Startup kind for placeholder rows drawn before the server returns the record. */
function startupKind(context: ClientPreparingContext | undefined, startup: ReturnType<typeof useThreadStartup>): ThreadStartupKind {
  if (startup) return startup.kind;
  if (context === "new-existing-worktree" || context === "branch-existing-worktree") return "attached-worktree";
  if (context === "new-worktree" || context === "branch-worktree") return "managed-worktree";
  return "direct";
}

const TEXT_ACTION_CLASS = "px-2 text-caption text-ink";

function EditMessageAction({ thread, startup, pendingStartup }: {
  readonly thread: WorkspaceThread;
  readonly startup: ThreadStartup;
  readonly pendingStartup: PendingStartup | undefined;
}) {
  const [editing, setEditing] = useState(false);
  const edit = () => {
    setEditing(true);
    editStartupMessage(thread, startup, pendingStartup?.queuedMessage).catch((error: unknown) => {
      setEditing(false);
      useToastStore.getState().show({ kind: "failed", title: "Could not edit the message", meta: error instanceof Error ? error.message : undefined });
    });
  };
  return <Button type="button" variant="ghost" size="compact" className={TEXT_ACTION_CLASS} loading={editing} onClick={edit}>Edit message</Button>;
}

/**
 * Keep thread for a cancelled startup. A thread this client was still creating shows as a local
 * placeholder under its own id, so keeping it first swaps in the durable thread the server made.
 */
function KeepThreadAction({ thread, startup }: { readonly thread: WorkspaceThread; readonly startup: ThreadStartup }) {
  const [keeping, setKeeping] = useState(false);
  const keep = () => {
    if (!thread.clientError) {
      useThreadStartupStore.getState().dismissStartup(startup.startupId);
      return;
    }
    setKeeping(true);
    useWorkspaceStore.getState().adoptPreparingThread(thread.id).then(
      () => useThreadStartupStore.getState().dismissStartup(startup.startupId),
      (error: unknown) => {
        setKeeping(false);
        useToastStore.getState().show({ kind: "failed", title: "Could not keep the thread", meta: error instanceof Error ? error.message : undefined });
      },
    );
  };
  return <Button type="button" variant="ghost" size="compact" className={TEXT_ACTION_CLASS} loading={keeping} onClick={keep}>Keep thread</Button>;
}

function AgentRetryAction({ threadId, startup }: { readonly threadId: string; readonly startup: ThreadStartup }) {
  const agentRetry = useStartupAgentRetry(startup, threadId);
  if (!agentRetry) return null;
  return <Button type="button" variant="ghost" size="compact" className={TEXT_ACTION_CLASS} loading={agentRetry.pending} onClick={agentRetry.retry}>Retry</Button>;
}

/** Thread-scoped actions for a stopped startup; the trail renders the setup and fetch decisions itself. */
function ThreadStartupActions({ thread, startup, pendingStartup }: {
  readonly thread: WorkspaceThread;
  readonly startup: ThreadStartup;
  readonly pendingStartup: PendingStartup | undefined;
}) {
  switch (startupDecision(startup)) {
    case "cancelled":
      return (
        <>
          <EditMessageAction thread={thread} startup={startup} pendingStartup={pendingStartup} />
          {/* A startup cancelled before the server made its thread leaves nothing to keep. */}
          {startup.threadId ? <KeepThreadAction thread={thread} startup={startup} /> : null}
        </>
      );
    case "creation-failed":
      return (
        <>
          {/* Only this client's pending creation can be replayed, so a reloaded failure offers Edit message alone. */}
          {thread.clientError ? <Button type="button" variant="ghost" size="compact" className={TEXT_ACTION_CLASS} onClick={() => { void useWorkspaceStore.getState().retryPreparingThread(thread.id); }}>Retry</Button> : null}
          <EditMessageAction thread={thread} startup={startup} pendingStartup={pendingStartup} />
        </>
      );
    case "agent-failed":
      return <AgentRetryAction threadId={thread.id} startup={startup} />;
    default:
      return null;
  }
}

/** The thread's startup trail with the recovery actions for its current state. */
function ThreadStartupTrail({ thread, startup, pendingStartup }: {
  readonly thread: WorkspaceThread;
  readonly startup: ReturnType<typeof useThreadStartup>;
  readonly pendingStartup: PendingStartup | undefined;
}) {
  const threadId = startup?.threadId;
  // A dismissed startup keeps its trail as history but no longer asks for a decision.
  const dismissed = useThreadStartupStore((s) => startup ? s.dismissedStartupIds.has(startup.startupId) : false);
  useAcknowledgeStartupFailure(thread.id, startup);
  return (
    <StartupStepsTrail
      startup={startup}
      startupId={pendingStartup?.startupId ?? startup?.startupId}
      kind={startupKind(pendingStartup?.context, startup)}
      actions={startup && !dismissed ? <ThreadStartupActions thread={thread} startup={startup} pendingStartup={pendingStartup} /> : undefined}
      onOpenTerminal={threadId ? (terminalSessionId) => openStartupSetupTerminal(thread.workspace_id, threadId, terminalSessionId) : undefined}
      onEditScript={threadId ? () => editStartupSetupScript(thread.workspace_id, threadId) : undefined}
    />
  );
}

/** One row laid out like a MessageList row, so the durable thread opens without a jump. */
function PreparingTranscriptRow({ children, ref }: { readonly children: ReactNode; readonly ref?: Ref<HTMLDivElement> }) {
  return <div ref={ref} className="w-full px-4 py-2 sm:px-[var(--chat-gutter,--spacing(8))]"><div className={cn(PRIMARY_CONTENT_RAIL_CLASS, "min-w-0")}>{children}</div></div>;
}

/**
 * The thread surface's preparing variant, shown while the server creates or starts the thread.
 *
 * It mounts no conversation hooks because the selected id may still be a client placeholder.
 */
function PreparingThreadSurface({
  thread,
  state,
  startup,
  pendingStartup,
  startingThread,
}: {
  thread: WorkspaceThread;
  state: ChatViewState;
  startup: ReturnType<typeof useThreadStartup>;
  pendingStartup: PendingStartup | undefined;
  startingThread: ComposerStartingThread | undefined;
}) {
  const echoedStartup = useEchoedPendingStartup(thread, pendingStartup);
  const motion = useFirstSendMotion(thread.id);
  const paneRef = useRef<HTMLDivElement>(null);
  // The thread has no durable Overview yet, so the card the user sent from stays docked, keeping its reserve
  // and the column width the same from the start column through to the running thread.
  const noProject = useIsNoProjectWorkspace(thread.workspace_id);
  const overviewScope = useMemo(() => (noProject ? null : startingThreadOverviewScope(thread)), [noProject, thread]);
  const { overview } = useCanvasOverview(paneRef, overviewScope, thread.id);
  const overviewDocked = overview.presentation === "docked";
  const overviewReserve = overviewDocked ? OVERVIEW_CANVAS_RESERVE_CSS : undefined;
  return (
    <div ref={paneRef} className={cn("@container relative flex h-full flex-col bg-background", overviewDocked && "[--chat-gutter:--spacing(6)]")} data-testid="thread-preparing-shell" data-thread-view>
      <OverviewLayer>
        <ThreadHeader state={state} actions={overviewScope ? <NewThreadOverview scope={overviewScope} overview={overview} readOnly /> : undefined} />
        <div className="min-h-0 flex-1 overflow-y-auto pt-4" style={{ paddingRight: overviewReserve }}>
          <PreparingTranscriptRow ref={motion.message}>
            <MessageBubble message={preparingUserMessage(thread, echoedStartup)} />
          </PreparingTranscriptRow>
          <PreparingTranscriptRow ref={motion.steps}>
            {/* A creation error the server never recorded as a stopped startup has no trail state to show. */}
            {thread.clientError && !startupDecision(startup)
              ? <CollapsibleError error={thread.clientError} onRetry={() => { void useWorkspaceStore.getState().retryPreparingThread(thread.id); }} onDismiss={() => useWorkspaceStore.getState().dismissPreparingThread(thread.id)} />
              : <ThreadStartupTrail thread={thread} startup={startup} pendingStartup={pendingStartup} />}
          </PreparingTranscriptRow>
        </div>
        <div ref={motion.composer} data-testid="chat-composer-stage" style={{ paddingRight: overviewReserve }}>
          <Composer threadId={thread.id} workspaceId={state.activeWorkspaceId ?? undefined} startingThread={startingThread} />
        </div>
      </OverviewLayer>
    </div>
  );
}

// A completed startup clears its pending entry, which can happen before the durable message arrives or the placeholder id is replaced.
// The surface keeps echoing that startup's first message while the selected thread still owns it, so the bubble does not fall back to the title.
// Any other terminal state either returns the message to the composer or stops after it was persisted, so no echo is needed.
function useEchoedPendingStartup(thread: WorkspaceThread, pendingStartup: PendingStartup | undefined): PendingStartup | undefined {
  const [retained, setRetained] = useState(pendingStartup ? { threadId: thread.id, pendingStartup } : undefined);
  const retainedRecord = useThreadStartupStore((s) => retained ? s.recordsByStartupId[retained.pendingStartup.startupId] : undefined);
  if (pendingStartup && pendingStartup !== retained?.pendingStartup) setRetained({ threadId: thread.id, pendingStartup });
  if (pendingStartup) return pendingStartup;
  return retained && threadOwnsCompletedEcho(thread, retained.threadId, retainedRecord) ? retained.pendingStartup : undefined;
}

function threadOwnsCompletedEcho(thread: WorkspaceThread, echoThreadId: string, record: ThreadStartup | undefined): boolean {
  return record?.state === "completed" && (echoThreadId === thread.id || record.threadId === thread.id);
}

// The durable bubble's footer and message parts add height, so the preparing surface draws the same bubble to keep the trail still at hand-off.
function preparingUserMessage(thread: WorkspaceThread, pendingStartup: PendingStartup | undefined): Message {
  return {
    id: `preparing-${thread.id}`,
    thread_id: thread.id,
    role: "user",
    // An attachment-only first message has empty text, and the durable bubble keeps it empty.
    content: pendingStartup ? pendingStartup.queuedMessage : thread.title,
    tool_calls: null,
    files_changed: null,
    cost_usd: null,
    tokens_used: null,
    timestamp: thread.created_at,
    sequence: 0,
    attachments: null,
    ...pendingStartup?.queuedMessageParts,
  };
}

/** Renders the selected-row shell when no matching workspace thread remains. */
function MissingThreadSurface() {
  return (
    <div className="flex h-full flex-col bg-background">
      <CanvasHeader />
      <div className="flex flex-1 items-center justify-center"><div className="text-center"><h2 className="text-lg font-medium text-ink">Select a thread</h2><p className="mt-1 text-sm text-muted">Choose a thread from the sidebar or create a new one.</p></div></div>
    </div>
  );
}

/** Title editing for a durable thread; a preparing thread has nothing to rename yet. */
interface ThreadHeaderRename {
  readonly editingThreadId: string | null;
  readonly onEditingThreadIdChange: (threadId: string | null) => void;
  readonly onSaveTitle: (title: string) => void;
  readonly onBranch: (message: Message) => void;
}

/** Renders the thread header for both surface variants; the preparing variant omits `rename` and `paneWidth` and passes its own `actions`. */
function ThreadHeader({ state, rename, forkPoint, paneWidth, actions }: { state: ChatViewState; rename?: ThreadHeaderRename; forkPoint?: ThreadForkPoint | null; paneWidth?: number; actions?: ReactNode }) {
  const thread = state.activeThread!;
  const readOnly = useReadOnlyThread(thread.id);
  const noProject = useIsNoProjectWorkspace(thread.workspace_id);
  return (
    <CanvasHeader>
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <CanvasBreadcrumb projectName={state.activeWorkspaceName || undefined} workspaceId={thread.workspace_id} icon={noProject ? <NoProjectMark size={14} /> : undefined}>
          {rename && !readOnly ? (
            <ThreadHeaderTitle thread={thread} rename={rename} forkPoint={forkPoint ?? null} />
          ) : (
            <span data-testid="chat-header-title" className="text-fade text-label text-ink">{thread.title}</span>
          )}
        </CanvasBreadcrumb>
        {thread.parent_thread_id && state.parentThreadExists && (
          <Tooltip>
            <TooltipTrigger render={<button type="button" onClick={() => state.setActiveThread(thread.parent_thread_id!)} className="flex items-center gap-1 rounded-full border border-primary/20 bg-primary/5 px-2 py-0.5 text-xs font-medium text-primary/80 transition-colors hover:border-primary/40 hover:bg-primary/10 hover:text-primary"><GitFork size={10} /><span>Forked</span></button>} />
            <TooltipContent side="bottom" className="text-xs">Go to parent thread</TooltipContent>
          </Tooltip>
        )}
      </div>
      {paneWidth !== undefined ? <HeaderActions thread={thread} threadPaneWidth={paneWidth} /> : actions}
    </CanvasHeader>
  );
}

const NO_FORKABLE_REPLY = "No finished agent reply to fork from yet";
const NEWER_REPLY_NOT_LOADED = "Scroll to the latest reply to fork";

function forkDisabledReason(point: ThreadForkPoint | null, threadId: string): string | null {
  if (point === null || point.threadId !== threadId) return NO_FORKABLE_REPLY;
  if (point.kind === "newer-not-loaded") return NEWER_REPLY_NOT_LOADED;
  return point.kind === "ready" ? null : NO_FORKABLE_REPLY;
}

function ThreadHeaderTitle({ thread, rename, forkPoint }: { thread: WorkspaceThread; rename: ThreadHeaderRename; forkPoint: ThreadForkPoint | null }) {
  const workspacePath = useWorkspaceStore((s) => s.workspaces.find((workspace) => workspace.id === thread.workspace_id)?.path ?? "");
  const deletion = useThreadDeletion();
  const { onEditingThreadIdChange, onBranch, editingThreadId } = rename;
  const openDeletion = deletion.open;
  const actions = useMemo<ThreadMenuActions>(() => ({
    onRename: (target) => onEditingThreadIdChange(target.threadId),
    onDelete: (target) => openDeletion({ threadId: target.threadId, threadTitle: target.threadTitle, worktreePath: target.worktreePath }),
    // The header's thread is already the active one, so only the panel tab needs opening.
    onOpenProjectSettings: (target, workspaceId) => openRightPanelTab(workspaceId, target.threadId, "environment"),
    renamingThreadId: editingThreadId,
  }), [onEditingThreadIdChange, openDeletion, editingThreadId]);
  const leadingItems = useMemo<readonly ContextMenuItem[]>(() => [
    {
      label: "Fork thread",
      icon: <GitFork />,
      disabledReason: forkDisabledReason(forkPoint, thread.id),
      onClick: () => { if (forkPoint?.kind === "ready" && forkPoint.threadId === thread.id) onBranch(forkPoint.message); },
    },
    { label: "", onClick: () => {}, divider: true },
  ], [forkPoint, onBranch, thread.id]);
  const target = { threadId: thread.id, threadTitle: thread.title, workspacePath, worktreePath: thread.worktree_path ?? null };
  const dialog = (
    <ThreadDeleteDialog
      dialog={deletion.dialog}
      deleteWorktree={deletion.deleteWorktree}
      isDeleting={deletion.isDeleting}
      onDeleteWorktreeChange={deletion.setDeleteWorktree}
      onClose={deletion.close}
      onConfirm={deletion.confirm}
    />
  );
  if (rename.editingThreadId === thread.id) {
    return (
      <>
        <div className="window-no-drag flex min-w-0">
          <ThreadTitleEditor title={thread.title} isEditing onSave={rename.onSaveTitle} onCancel={() => onEditingThreadIdChange(null)} />
        </div>
        {dialog}
      </>
    );
  }
  return (
    <>
      <ThreadOptionsMenu
        target={target}
        actions={actions}
        leadingItems={leadingItems}
        align="start"
        trigger={
          <button
            type="button"
            data-testid="chat-header-title"
            onDoubleClick={() => onEditingThreadIdChange(thread.id)}
            className="window-no-drag -mx-1 flex min-w-0 items-center gap-1 rounded-sm px-1 outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-focus"
          >
            <span className="text-fade text-label text-ink">{thread.title}</span>
            <ChevronDown size={12} className="shrink-0 text-muted" aria-hidden />
          </button>
        }
      />
      {dialog}
    </>
  );
}

/** Renders the worktree hook warning banner. */
function ActiveThreadBanners({ state }: { state: ChatViewState }) {
  const thread = state.activeThread!;
  return thread.clientWarnings?.length ? <div className="mx-auto w-full max-w-3xl px-4 pt-2"><Notice tone="warning" collapsible title="Post-checkout hook encountered an error" detail={<WarningOutput lines={thread.clientWarnings} />} onDismiss={() => useWorkspaceStore.getState().dismissWarnings(thread.id)} dismissLabel="Dismiss warning" /></div> : null;
}

/** Command output in the Paper code inset. */
function WarningOutput({ lines }: { lines: readonly string[] }) {
  return <div className="space-y-2">{lines.map((line, i) => <pre key={i} className="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded-md bg-background p-3 font-mono text-caption text-muted">{line}</pre>)}</div>;
}

/** Provider CLI setup notice above the composer. */
function CliErrorNotice({ error, onDismiss, onOpenSettings }: { error: string; onDismiss: () => void; onOpenSettings: () => void }) {
  const { headline, installCommand, settingsHint } = describeCliError(error);
  const detail = installCommand || settingsHint ? (
    <div className="space-y-2">
      {settingsHint ? <p>{settingsHint}</p> : null}
      {installCommand ? (
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 rounded-md bg-background p-3 font-mono text-caption text-muted">{installCommand}</code>
          <CopyButton text={installCommand} label="Copy command" />
        </div>
      ) : null}
    </div>
  ) : undefined;
  return <Notice tone="warning" title={headline} detail={detail} action={settingsHint ? { label: "Open Settings", onClick: onOpenSettings, emphasis: "neutral" } : undefined} onDismiss={onDismiss} dismissLabel="Dismiss error" className="mx-3 mb-2" />;
}

type ConversationStage = "hold" | "transition" | "error" | "messages";

/** Checks whether a retained outgoing transcript must remain visible. */
function hasConversationHold(state: ChatViewState): boolean {
  return state.displayHoldThreadId !== null && !state.targetPaintable;
}

/** Checks whether the selected conversation still needs its hydration shell. */
function hasConversationTransition(state: ChatViewState): boolean {
  const conversationLoading = state.hydratedThreadId !== state.activeThreadId || state.historyLoading;
  return conversationLoading && !state.targetPaintable && !state.isAgentRunning;
}

/** Checks whether a hydration failure replaces the transcript stage. */
function hasFullConversationError(state: ChatViewState): boolean {
  return hasConversationLoadError(state)
    && state.messageCount === 0
    && !state.isAgentRunning;
}

/** Checks for a hydration failure; turn errors render in the transcript and send failures raise a toast. */
function hasConversationLoadError(state: ChatViewState): boolean {
  return isConversationError(state.sessionError)
    && state.sessionErrorSource !== "turn"
    && state.sessionErrorSource !== "send";
}

/** Checks whether an error belongs in the conversation rather than the CLI banner. */
function isConversationError(error: string | null): boolean {
  return error !== null && !isCliError(error);
}

/** Checks whether an undisposed CLI error should remain visible. */
function isVisibleCliError(error: string | null, dismissedError: string | null): boolean {
  return error !== null && isCliError(error) && error !== dismissedError;
}

/** Whether the CLI setup notice shows. A recording that failed reports that once, under its turn, and a CLI setup notice cannot help a replay. */
function useCliErrorVisible(threadId: string, error: string | null, dismissedError: string | null): boolean {
  return !useReadOnlyThread(threadId) && isVisibleCliError(error, dismissedError);
}

/** Selects the visible conversation stage while MessageList remains the scroll owner. */
function getConversationStage(state: ChatViewState): ConversationStage {
  if (hasConversationHold(state)) return "hold";
  if (hasConversationTransition(state)) return "transition";
  if (hasFullConversationError(state)) return "error";
  return "messages";
}

/** Renders one retained transcript and holds a display lease while it is hidden. */
function KeptAliveTranscript({
  threadId,
  selected,
  visible,
  leadingContent,
  afterFirstUserContent,
  messageListProps,
}: {
  threadId: string;
  selected: boolean;
  visible: boolean;
  leadingContent: ReactNode;
  afterFirstUserContent: ReactNode;
  messageListProps: Omit<ComponentProps<typeof MessageList>, "leadingContent" | "afterFirstUserContent" | "displayThreadId">;
}) {
  // The lease keeps a hidden transcript's record resident and self-heals it after
  // cache eviction; releasing on selection is a no-op while the thread is current.
  useEffect(() => {
    if (selected) return;
    const residency = tryGetConversationResidency();
    if (!residency) return;
    void residency.mountDisplayConversation(threadId);
    return () => residency.unmountDisplayConversation(threadId);
  }, [selected, threadId]);
  // display:none would collapse the virtualized viewport to zero height and make
  // the virtualizer destroy every row, so hidden transcripts stay laid out but
  // unpainted; revealing one is a style flip instead of a DOM rebuild.
  return (
    <div
      className="absolute inset-0"
      style={{ visibility: visible ? "visible" : "hidden" }}
      inert={!visible}
      aria-hidden={!visible}
    >
      <MessageList {...messageListProps} onForkPointChange={selected ? messageListProps.onForkPointChange : undefined} displayThreadId={threadId} leadingContent={leadingContent} afterFirstUserContent={afterFirstUserContent} />
    </div>
  );
}

/** Renders the hold, transition, or error overlay above the retained transcripts. */
function ConversationStageOverlay({ stage, state, thread }: { stage: ConversationStage; state: ChatViewState; thread: WorkspaceThread }) {
  switch (stage) {
    case "hold":
      return <ConversationHoldOverlay targetTitle={thread.title || "Conversation"} />;
    case "transition":
      return <ConversationTransitionState threadId={thread.id} threadTitle={thread.title || "Conversation"} />;
    case "error":
      return <ConversationErrorState error={state.sessionError ?? ""} />;
    default:
      return null;
  }
}

/** Renders retained transcripts and swaps visibility instead of remounting on switches. */
function ConversationStageContent({
  stage,
  state,
  thread,
  leadingContent,
  afterFirstUserContent,
  messageListProps,
}: {
  stage: ConversationStage;
  state: ChatViewState;
  thread: WorkspaceThread;
  leadingContent: ReactNode;
  afterFirstUserContent: ReactNode;
  messageListProps: Omit<ComponentProps<typeof MessageList>, "leadingContent" | "afterFirstUserContent" | "displayThreadId">;
}) {
  const visibleThreadId =
    stage === "hold" ? state.displayHoldThreadId
    : stage === "messages" ? state.activeThreadId
    : null;
  const transcripts = state.recentThreadIds.map((id) => (
    <KeptAliveTranscript
      key={id}
      threadId={id}
      selected={id === state.activeThreadId}
      visible={id === visibleThreadId}
      leadingContent={id === state.activeThreadId ? leadingContent : undefined}
      afterFirstUserContent={id === state.activeThreadId ? afterFirstUserContent : undefined}
      messageListProps={messageListProps}
    />
  ));
  return (
    <div className="relative h-full" aria-busy={stage === "hold" || stage === "transition"} data-conversation-stage={stage} data-thread-id={state.activeThreadId ?? undefined}>
      <div className={stage === "messages" ? "relative h-full" : "pointer-events-none relative h-full"} inert={stage !== "messages"}>{transcripts}</div>
      <ConversationStageOverlay stage={stage} state={state} thread={thread} />
    </div>
  );
}

function startupHoldsShell(startup: ThreadStartup, state: ChatViewState, startupDismissed: boolean): boolean {
  // A cancelled startup leaves an ordinary empty thread behind: keep the record
  // visible with its actions until the user dismisses it or starts a new turn.
  if (startup.state === "cancelled") return !startupDismissed && !state.isAgentRunning;
  // A startup whose agent failed has a durable first message, so the transcript shows it with the trail and its Retry.
  return !state.targetPaintable || (startup.state !== "completed" && startupDecision(startup) !== "agent-failed");
}

function shouldKeepPreparingShell(
  thread: WorkspaceThread,
  state: ChatViewState,
  startup: ReturnType<typeof useThreadStartup>,
  startupResolving: boolean,
  pendingStartup: PendingStartup | undefined,
  startupDismissed: boolean,
): boolean {
  if (thread.clientPreparing || thread.clientError) return true;
  if (hasConversationHold(state)) return false;
  if (startup !== undefined) return startupHoldsShell(startup, state, startupDismissed);
  return pendingStartup !== undefined && startupResolving;
}

function ChatMessageStage({ state, interactions, startupTrail, leadingContent, contentPaddingRight, chromeInsets, entrance, selectedTextCommentEditor, selectedTextCommentSourceNavigation, onSubagentSelect, onForkPointChange }: Pick<ChatViewSurfaceProps, "state" | "interactions" | "selectedTextCommentEditor" | "selectedTextCommentSourceNavigation" | "onSubagentSelect"> & { readonly startupTrail: ReactNode; readonly leadingContent: ReactNode; readonly contentPaddingRight: string | undefined; readonly chromeInsets: ViewportInsets; readonly entrance: boolean; readonly onForkPointChange: (point: ThreadForkPoint) => void }) {
  const thread = state.activeThread!;
  const messageListProps = {
    contentPaddingRight,
    chromeInsets,
    onBranch: interactions.onBranch,
    onForkPointChange,
    onSelectedTextComment: interactions.onSelectedTextComment,
    onDeleteSelectedTextComment: interactions.onDeleteSelectedTextComment,
    onSelectedTextCommentEditorChange: interactions.onSelectedTextCommentEditorChange,
    selectedTextCommentEditor,
    selectedTextCommentSourceNavigation,
    onSelectedTextCommentSourceOpened: interactions.onSelectedTextCommentSourceOpened,
    onOpenSelectedTextCommentEditor: interactions.onOpenSelectedTextCommentEditor,
    onSelectedTextCommentSourceUnavailable: interactions.onSelectedTextCommentSourceUnavailable,
    onSelectedTextCommentEditorSourceUnavailable: interactions.onSelectedTextCommentEditorSourceUnavailable,
    selectedTextCommentEditorScope: {
      workspaceId: state.activeWorkspaceId ?? undefined,
      providerId: thread.provider,
    },
    onSubagentSelect,
  };
  return (
    <div data-testid="chat-message-stage" className={cn("absolute inset-0", entrance && "animate-fade-up-in")}>
      <ConversationStageContent stage={getConversationStage(state)} state={state} thread={thread} leadingContent={leadingContent} afterFirstUserContent={startupTrail} messageListProps={messageListProps} />
      <TurnRevertAnnouncer threadId={thread.id} />
    </div>
  );
}

/** Renders the composer and plan question wizard for an active thread. */
function ActiveThreadComposer({ state, interactions, pendingSelectedTextComment, pendingSelectedTextCommentDeletion, pendingSelectedTextCommentEditor, unavailableSelectedTextCommentIds, startingThread, paddingRight }: Pick<ChatViewSurfaceProps, "state" | "interactions" | "pendingSelectedTextComment" | "pendingSelectedTextCommentDeletion" | "pendingSelectedTextCommentEditor" | "unavailableSelectedTextCommentIds"> & { readonly startingThread: ComposerStartingThread | undefined; readonly paddingRight: string | undefined }) {
  const thread = state.activeThread!;
  const readOnly = useReadOnlyThread(thread.id);
  if (readOnly) return null;
  return (
    <div data-testid="chat-composer-stage" style={{ paddingRight }}>
      <Composer threadId={thread.id} workspaceId={state.activeWorkspaceId ?? undefined} branchFromMessageId={state.branchFromMessageId} branchFromMessageContent={state.branchFromMessageContent} selectedTextComment={pendingSelectedTextComment ?? undefined} onSelectedTextCommentConsumed={interactions.onSelectedTextCommentConsumed} selectedTextCommentDeletion={pendingSelectedTextCommentDeletion ?? undefined} onSelectedTextCommentDeletionConsumed={interactions.onSelectedTextCommentDeletionConsumed} selectedTextCommentEditorUpdate={pendingSelectedTextCommentEditor} onSelectedTextCommentEditorUpdateConsumed={interactions.onSelectedTextCommentEditorChangeConsumed} onOpenSelectedTextCommentSource={interactions.onOpenSelectedTextCommentSource} unavailableSelectedTextCommentIds={unavailableSelectedTextCommentIds} onBranchModeExit={interactions.onExitForkMode} startingThread={startingThread} />
    </div>
  );
}

/** Shows the selected conversation's non-provider hydration failure. */
function ConversationErrorState({ error }: { error: string }) {
  return <div data-testid="conversation-error" role="alert" className="flex h-full items-center justify-center px-4"><div className="max-w-md space-y-1 text-center"><p className="font-medium text-ink">Could not load conversation</p><p className="text-sm text-muted">{error}</p></div></div>;
}

/** Keeps a cold switch target visible without rendering stale transcript content. */
function ConversationTransitionState({ threadId, threadTitle }: { threadId: string; threadTitle: string }) {
  return <div data-testid="conversation-transition-shell" data-thread-id={threadId} role="status" aria-label={`Loading ${threadTitle}`} className="flex h-full items-center justify-center px-4"><div className="flex items-center gap-2 text-sm text-muted"><Spinner size={16} /><span>{threadTitle}</span></div></div>;
}

function useChromeInsets(top: RefObject<HTMLElement | null>, bottom: RefObject<HTMLElement | null>): ViewportInsets {
  const [insets, setInsets] = useState<ViewportInsets>({ top: 0, bottom: 0 });
  // A layout effect lands the first measurement before paint, so rows never flash under the chrome.
  useLayoutEffect(() => {
    const topElement = top.current;
    const bottomElement = bottom.current;
    if (!topElement || !bottomElement) return;
    const measure = () => setInsets((current) => {
      const next = { top: topElement.offsetHeight, bottom: bottomElement.offsetHeight };
      return next.top === current.top && next.bottom === current.bottom ? current : next;
    });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(topElement);
    observer.observe(bottomElement);
    return () => observer.disconnect();
  }, [top, bottom]);
  return insets;
}

/** The restart placeholder for a recording's Retry, shown only while the transcript has no message to draw. */
function useRestartingReplay(threadId: string, messageCount: number): ReactNode {
  const restart = useDevThreadTools((tools) => tools.threads.get(threadId)?.restart);
  return restart && messageCount === 0 ? <RestartingReplay prompt={restart.prompt} /> : undefined;
}

/** Renders the fully active conversation surface. */
function ActiveThreadSurface(props: ChatViewSurfaceProps & { readonly startup: ReturnType<typeof useThreadStartup>; readonly startingThread: ComposerStartingThread | undefined; readonly handedOff: boolean }) {
  const {
    state,
    interactions,
    editingThreadId,
    onEditingThreadIdChange,
    pendingSelectedTextComment,
    pendingSelectedTextCommentDeletion,
    pendingSelectedTextCommentEditor,
    selectedTextCommentEditor,
    selectedTextCommentSourceNavigation,
    unavailableSelectedTextCommentIds,
    onSubagentSelect,
    dismissedError,
    startup,
    startingThread,
    handedOff,
  } = props;
  const thread = state.activeThread!;
  const showConversationLoadError = (state.messageCount > 0 || state.isAgentRunning) && hasConversationLoadError(state);
  const showCliError = useCliErrorVisible(thread.id, state.sessionError, dismissedError);
  const readOnly = useReadOnlyThread(thread.id);
  const restarting = useRestartingReplay(thread.id, state.messageCount);
  const paneRef = useRef<HTMLDivElement>(null);
  const { canvasWidth: paneWidth, overview } = useCanvasOverview(paneRef, threadOverviewScope(thread), thread.id);
  const overviewDocked = overview.presentation === "docked";
  const overviewReserve = overviewDocked ? OVERVIEW_CANVAS_RESERVE_CSS : undefined;
  const topChromeRef = useRef<HTMLDivElement>(null);
  const bottomChromeRef = useRef<HTMLDivElement>(null);
  const chromeInsets = useChromeInsets(topChromeRef, bottomChromeRef);
  const [forkPoint, setForkPoint] = useState<ThreadForkPoint | null>(null);
  useLoadStartupFixes(thread.id);
  return (
    // The docked card's reserve takes the right gutter's room, so rows and the composer use 24px
    // gutters while docked. That keeps the composer at 520 or wider down to OVERVIEW_DOCK_MIN_CANVAS.
    <div ref={paneRef} className={cn("@container relative flex h-full flex-col bg-background", overviewDocked && "[--chat-gutter:--spacing(6)]")} data-testid="chat-view" data-thread-view>
      <OverviewLayer topInset={readOnly ? Math.max(0, chromeInsets.top - OVERVIEW_CARD_TOP) : 0}>
        {/* The transcript fills the pane and scrolls under both chrome blocks. The top block takes the
            sticky layer so it paints over the transcript that follows it in the DOM. */}
        <div ref={topChromeRef} className="relative z-(--layer-sticky)">
          <ThreadHeader state={state} rename={{ editingThreadId, onEditingThreadIdChange, onSaveTitle: interactions.onSaveTitle, onBranch: interactions.onBranch }} forkPoint={forkPoint} paneWidth={paneWidth} />
          <ActiveThreadBanners state={state} />
          <DevThreadToolbar key={thread.id} threadId={thread.id} />
          {showConversationLoadError ? <div className="mx-3 mb-2 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3"><p data-testid="conversation-error-banner" role="alert" className="text-sm text-destructive">Could not refresh conversation: {state.sessionError}</p></div> : null}
          <TurnSavingNotice lostProgress={state.lostProgress} />
        </div>
        <ChatMessageStage state={state} interactions={interactions} leadingContent={restarting} contentPaddingRight={overviewReserve} chromeInsets={chromeInsets} entrance={!handedOff} startupTrail={startup && startupTrailVisible(startup) ? <ThreadStartupTrail thread={thread} startup={startup} pendingStartup={undefined} /> : undefined} selectedTextCommentEditor={selectedTextCommentEditor} selectedTextCommentSourceNavigation={selectedTextCommentSourceNavigation} onSubagentSelect={onSubagentSelect} onForkPointChange={setForkPoint} />
        <div ref={bottomChromeRef} className="relative mt-auto">
          {showCliError && <CliErrorNotice error={state.sessionError!} onDismiss={interactions.onDismissCliError} onOpenSettings={interactions.onOpenSettings} />}
          <ActiveThreadComposer state={state} interactions={interactions} pendingSelectedTextComment={pendingSelectedTextComment} pendingSelectedTextCommentDeletion={pendingSelectedTextCommentDeletion} pendingSelectedTextCommentEditor={pendingSelectedTextCommentEditor} unavailableSelectedTextCommentIds={unavailableSelectedTextCommentIds} startingThread={startingThread} paddingRight={overviewReserve} />
        </div>
      </OverviewLayer>
    </div>
  );
}

/** The canvas for a selection with no thread: the new-thread start, or a plain note in a project whose threads a development tool owns. */
function ThreadlessCanvas({ state }: { readonly state: ChatViewState }) {
  const noProject = useWorkspaceStore(selectNewThreadIsNoProject);
  const readOnlyProject = useReadOnlyProject(state.activeWorkspaceId ?? "");
  // On No project the hidden workspace may be active after a failed send; it is not a project to name or run in.
  if (readOnlyProject && !noProject) return <ReadOnlyProjectCanvas projectName={state.activeWorkspaceName || undefined} workspaceId={state.activeWorkspaceId ?? undefined} />;
  return <NewThreadStartColumn projectName={noProject ? undefined : state.activeWorkspaceName || undefined} workspaceId={noProject ? undefined : state.activeWorkspaceId ?? undefined} draftId={state.activeDraftId} noProject={noProject} />;
}

/** Selects the visual chat shell for the current workspace selection. */
export function ChatViewSurface(props: ChatViewSurfaceProps) {
  const { state } = props;
  const { pendingStartup, startup, startingThread, keepPreparingShell } = useSelectedThreadStartup(state);
  const handedOff = useHandedOffThread(state.activeThread?.id, startup?.threadId, keepPreparingShell);
  if (!state.activeThreadId) return <ThreadlessCanvas state={state} />;
  if (!state.activeThread) return <MissingThreadSurface />;
  if (keepPreparingShell) return <PreparingThreadSurface thread={state.activeThread} state={state} startup={startup} pendingStartup={pendingStartup} startingThread={startingThread} />;
  return <ActiveThreadSurface {...props} startup={startup} startingThread={startingThread} handedOff={handedOff} />;
}

/** The selected thread's startup, and whether it still holds the preparing shell. */
function useSelectedThreadStartup(state: ChatViewState) {
  const pendingStartup = useWorkspaceStore((s) =>
    state.activeThread ? s.pendingStartupByThreadId[state.activeThread.id] : undefined);
  const startupLookup = useThreadStartupLookup({
    startupId: pendingStartup?.startupId,
    threadId: state.activeThread?.id,
    workspaceId: state.activeThread?.workspace_id,
    enabled: Boolean(state.activeThread),
  });
  const startup = startupLookup.startup;
  const startupDismissed = useThreadStartupStore((s) => startup ? s.dismissedStartupIds.has(startup.startupId) : false);
  const startingThread = useStartingThread(startup, pendingStartup);
  const keepPreparingShell = state.activeThread
    ? shouldKeepPreparingShell(state.activeThread, state, startup, startupLookup.resolving, pendingStartup, startupDismissed)
    : false;
  return { pendingStartup, startup, startingThread, keepPreparingShell };
}

// The preparing shell already shows the first message where the transcript draws it, so the transcript that
// replaces it must paint at once: the stage's entrance fade would start from a blank frame. Remembers the thread
// the shell last showed, under both its placeholder and its durable id.
function useHandedOffThread(threadId: string | undefined, durableThreadId: string | undefined, preparing: boolean): boolean {
  const [shown, setShown] = useState<readonly (string | undefined)[]>([]);
  if (preparing && (shown[0] !== threadId || shown[1] !== durableThreadId)) setShown([threadId, durableThreadId]);
  return threadId !== undefined && shown.includes(threadId);
}
