import { memo, useCallback, useMemo, type CSSProperties } from "react";
import { useShallow } from "zustand/shallow";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { KeyboardCode, useDndContext, useDroppable, type DraggableSyntheticListeners } from "@dnd-kit/core";
import { ChevronRight, GitBranchMinus, Plus, SquarePen } from "lucide-react";
import { rankPullRequests } from "@mcode/contracts/models/thread-pull-request";
import { paintedChecksFor, type LinkChecksCache } from "@/features/pull-requests/checks/link-checks";
import { Button } from "@/components/ui/button";
import { MoreIcon } from "@/components/ui/icon-map";
import { Spinner } from "@/components/ui/spinner";
import { IconOnlyStatus, SidebarLabelTrigger, useSidebarNarrow } from "./sidebar-label-tooltip";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { NoProjectMark, ProjectIcon } from "@/features/projects/icons/ProjectIcon";
import { threadRowLook } from "@/features/thread-attention/thread-row-presentation";
import { STATUS_LABEL_TEXT_CLASS } from "@/components/ui/status-mark";
import { useRolledUpThreadRowState } from "@/features/thread-attention/thread-rollup";
import type { ThreadRowState } from "@/features/thread-attention/thread-row-state";
import { getCiVisual } from "@/lib/ci-status";
import { FILE_EXPLORER_ID } from "@/lib/resolveDefaultOpenInApp";
import { cn } from "@/lib/utils";
import type { WorkspaceThread } from "@/lib/workspace-thread";
import { useThreadDraftStore } from "@/stores/threadDraftStore";
import { useToastStore } from "@/stores/toastStore";
import { getTransport } from "@/transport";
import type { Workspace } from "@/transport/types";
import { useWorkspaceStore } from "../state/workspaceStore";
import { useReadOnlyProject } from "@/stores/dev-thread-tools";
import { useSidebarScope } from "./ScopeBar";
import { NO_PROJECT_NAME, isInClosedScope, type SidebarItem } from "./sidebar-model";
import { useCompletionStore } from "./completion-store";
import type { SidebarRowContext } from "./sidebar-row-context";
import type { SidebarScope } from "./sidebar-ui-store";
import { HOVER_ROW_PROPS } from "./hover-glide";
import { isThreadDrag, projectDragData } from "./thread-move-drag";

type ProjectItem = Extract<SidebarItem, { kind: "project" }>;

/** Which edge of a project header a dragged project would land on. */
export type DropEdge = "top" | "bottom";

const NO_THREADS: readonly WorkspaceThread[] = Object.freeze([]);

function workspaceThreads(threads: readonly WorkspaceThread[], workspaceId: string): readonly WorkspaceThread[] {
  const owned = threads.filter((thread) => thread.workspace_id === workspaceId);
  return owned.length === 0 ? NO_THREADS : owned;
}

function inScope(thread: WorkspaceThread, scope: SidebarScope, completions: ReadonlyMap<string, unknown>): boolean {
  return isInClosedScope(thread.user_completed_at !== null, completions.has(thread.id)) === (scope === "completed");
}

type SortableAttributes = ReturnType<typeof useSortable>["attributes"];

/** Sortable metadata safe for the focusable header: role and tabIndex are set explicitly, and
 * aria-pressed and aria-disabled are only valid on buttons. */
function headerSortableAttributes(attributes: SortableAttributes | undefined) {
  if (!attributes) return undefined;
  const {
    role: _role,
    tabIndex: _tabIndex,
    "aria-pressed": _pressed,
    "aria-disabled": _disabled,
    ...rest
  } = attributes;
  return rest;
}

/** A recent-list project header that drags to reorder projects. */
export const SortableProjectRow = memo(function SortableProjectRow({
  item,
  ctx,
  dropEdge,
}: {
  item: ProjectItem;
  ctx: SidebarRowContext;
  dropEdge: DropEdge | null;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging, isOver, active } = useSortable({ id: item.workspaceId, data: projectDragData(item.workspaceId) });
  const style: CSSProperties = {
    transform: transform ? CSS.Translate.toString(transform) : undefined,
    transition,
    ...(isDragging ? { opacity: 0.35, zIndex: "var(--layer-sticky)" } : {}),
  };
  return (
    <div ref={setNodeRef} style={style} className="relative">
      {dropEdge !== null && (
        <div
          data-testid="drop-indicator"
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute inset-x-0 z-(--layer-dropdown) h-1 rounded-full bg-primary",
            dropEdge === "top" ? "top-0" : "bottom-0",
          )}
        />
      )}
      <ProjectHeader item={item} ctx={ctx} isDragging={isDragging} moveTarget={isOver && isThreadDrag(active)} sortableListeners={listeners} sortableAttributes={attributes} />
    </div>
  );
});

/**
 * An Older-section project header. It takes a dropped thread like a recent header does, but it is not
 * sortable, so it accepts drops only while a thread is dragged and stays out of a project reorder's targets.
 */
export const DroppableProjectRow = memo(function DroppableProjectRow({ item, ctx }: { item: ProjectItem; ctx: SidebarRowContext }) {
  const threadDragging = isThreadDrag(useDndContext().active);
  const { setNodeRef, isOver } = useDroppable({ id: item.key, data: projectDragData(item.workspaceId), disabled: !threadDragging });
  return (
    <div ref={setNodeRef}>
      <ProjectHeader item={item} ctx={ctx} moveTarget={isOver} />
    </div>
  );
});

interface ProjectHeaderProps {
  item: ProjectItem;
  ctx: SidebarRowContext;
  isDragging?: boolean;
  moveTarget?: boolean;
  sortableListeners?: DraggableSyntheticListeners;
  sortableAttributes?: SortableAttributes;
}

/** A project header: icon, name, roll-ups, and the hover actions. Also the drag overlay's clone. */
export const ProjectHeader = memo(function ProjectHeader({ item, ctx, isDragging = false, moveTarget = false, sortableListeners, sortableAttributes }: ProjectHeaderProps) {
  const workspace = useWorkspaceStore((state) => state.workspaces.find((candidate) => candidate.id === item.workspaceId));
  const threads = useWorkspaceStore(useShallow((state) => workspaceThreads(state.threads, item.workspaceId)));
  // Only headers roll up CI, so only they subscribe; a checks poll must not re-render thread rows.
  const linkChecks = useWorkspaceStore((state) => state.linkChecks);
  const scope = useSidebarScope();
  const { scopedThreads, collapsedStatus } = useGroupRollup(threads, item.collapsed);
  if (!workspace) return null;
  return (
    <>
      <ProjectWorkspaceRow
        workspace={workspace}
        item={item}
        isProjectDragging={isDragging}
        moveTarget={moveTarget}
        sortableListeners={sortableListeners}
        sortableAttributes={sortableAttributes}
        linkChecks={linkChecks}
        collapsedStatus={collapsedStatus}
        scopedThreads={scopedThreads}
        ctx={ctx}
      />
      <ProjectEmptyNote item={item} scope={scope} />
    </>
  );
});

function useGroupRollup(threads: readonly WorkspaceThread[], collapsed: boolean): { scopedThreads: readonly WorkspaceThread[]; collapsedStatus: ThreadRowState } {
  const scope = useSidebarScope();
  const completions = useCompletionStore((state) => state.entries);
  const scopedThreads = useMemo(() => threads.filter((thread) => inScope(thread, scope, completions)), [threads, scope, completions]);
  const selectedThreadId = useWorkspaceStore((state) => state.activeThreadId);
  const hiddenThreads = useMemo(
    () => (collapsed ? scopedThreads.filter((thread) => thread.id !== selectedThreadId) : NO_THREADS),
    [collapsed, scopedThreads, selectedThreadId],
  );
  return { scopedThreads, collapsedStatus: useRolledUpThreadRowState(hiddenThreads) };
}

function ProjectEmptyNote({ item, scope }: { item: ProjectItem; scope: SidebarScope }) {
  const hasDrafts = useThreadDraftStore((state) => Object.values(state.drafts).some((draft) => draft.workspaceId === item.workspaceId));
  if (item.collapsed || item.count > 0 || item.section !== "recent" || (scope === "active" && hasDrafts)) return null;
  return (
    <p data-testid={`project-empty-${item.workspaceId}`} className="px-9 py-1 font-mono text-sm text-muted/70">
      {scope === "completed" ? "No closed threads" : "No open threads"}
    </p>
  );
}

interface ProjectWorkspaceRowProps {
  workspace: Workspace;
  item: ProjectItem;
  isProjectDragging: boolean;
  moveTarget: boolean;
  sortableListeners: DraggableSyntheticListeners | undefined;
  sortableAttributes: SortableAttributes | undefined;
  linkChecks: LinkChecksCache;
  collapsedStatus: ThreadRowState;
  /** The project's threads in the current scope, as the rollup counts them. */
  scopedThreads: readonly WorkspaceThread[];
  ctx: SidebarRowContext;
}

function useProjectActions(workspace: Workspace, section: ProjectItem["section"], ctx: SidebarRowContext) {
  const toggle = useCallback(() => ctx.onToggleProject(workspace.id, section), [ctx, workspace.id, section]);
  const createThread = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
    ctx.onCreateThread(workspace.id);
  }, [ctx, workspace.id]);
  const deleteProject = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
    ctx.onDeleteProject(workspace.id);
  }, [ctx, workspace.id]);
  const renameProject = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
    ctx.onRenameProject(workspace);
  }, [ctx, workspace]);
  const openInExplorer = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
    void getTransport().openIn(FILE_EXPLORER_ID, workspace.path).catch((error: unknown) => {
      useToastStore.getState().show({
        kind: "failed",
        title: "Couldn't open File Explorer",
        meta: error instanceof Error ? error.message : String(error),
      });
    });
  }, [workspace.path]);
  return { toggle, createThread, deleteProject, renameProject, openInExplorer };
}

function ProjectWorkspaceRow({
  workspace,
  item,
  isProjectDragging,
  moveTarget,
  sortableListeners,
  sortableAttributes,
  linkChecks,
  collapsedStatus,
  scopedThreads,
  ctx,
}: ProjectWorkspaceRowProps) {
  const actions = useProjectActions(workspace, item.section, ctx);
  return (
    <div
      // The sortable metadata (roledescription, keyboard-instructions ref)
      // must sit on the focusable activator, not an unfocusable wrapper, or
      // screen readers never announce the drag affordance. role stays "group"
      // because the row contains nested buttons; the DragOverlay clone gets no
      // sortable attributes and drops out of the tab order.
      {...HOVER_ROW_PROPS}
      {...headerSortableAttributes(sortableAttributes)}
      role="group"
      tabIndex={sortableAttributes ? 0 : -1}
      aria-label={projectGroupLabel(workspace, item.count)}
      data-testid={`project-row-${workspace.id}`}
      onClick={actions.toggle}
      className={cn(
        "group/ws relative flex h-8 cursor-pointer items-center gap-1 rounded-lg pr-2 pl-1 text-body font-medium text-muted touch-none outline-none focus-visible:ring-2 focus-visible:ring-focus/70 has-[[data-project-title]:focus-visible]:ring-2 has-[[data-project-title]:focus-visible]:ring-focus/70",
        isProjectDragging && "cursor-grabbing",
        moveTarget && "bg-selected inset-ring-[1.5px] inset-ring-primary",
      )}
      {...sortableListeners}
    >
      <ProjectDisclosure name={workspace.name} isExpanded={!item.collapsed} onToggle={actions.toggle} />
      <ProjectIcon workspaceId={workspace.id} name={workspace.name} size={16} />
      <ProjectTitle workspace={workspace} onClick={actions.toggle} />
      <ProjectGitStatus isGitRepository={workspace.is_git_repo} />
      <WorkspaceCiRollupChip threads={scopedThreads} linkChecks={linkChecks} />
      <ProjectCollapsedStatus status={collapsedStatus} />
      {moveTarget ? <MoveDropHint /> : (
        <ProjectRowActions
          workspace={workspace}
          onOpenInExplorer={actions.openInExplorer}
          onRename={actions.renameProject}
          onDelete={actions.deleteProject}
          onCreateThread={actions.createThread}
        />
      )}
    </div>
  );
}

function MoveDropHint() {
  return <span className="shrink-0 pr-1 text-body-small whitespace-nowrap text-muted">Move to project…</span>;
}

// Counts the same threads as the visible number: those this section lists for the project.
function projectGroupLabel(workspace: Workspace, count: number): string {
  return `${workspace.name} project, ${count} ${count === 1 ? "thread" : "threads"}`;
}

/**
 * Workspace-row CI roll-up chip.
 *
 * Silent-on-healthy: renders nothing when all threads are green (or none have CI).
 * Surfaces a single chip when any thread is failing or pending, so a collapsed
 * project row still shouts when something needs attention but stays quiet when
 * nothing does. Uses the shared CI chrome so it stays consistent with the
 * chat-header button and overview popover.
 */
const WorkspaceCiRollupChip = memo(function WorkspaceCiRollupChip({
  threads,
  linkChecks,
}: {
  threads: readonly WorkspaceThread[];
  linkChecks: LinkChecksCache;
}) {
  const rollup = workspaceCiRollup(threads, linkChecks);
  if (!rollup) return null;
  const { icon: Icon, chromeClass } = getCiVisual(rollup.aggregate);

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            aria-label={rollup.label}
            className={cn(
              "shrink-0 inline-flex items-center gap-0.5 px-1 h-5 rounded-[3px] border group-hover/ws:hidden group-focus-within/ws:hidden",
              // The 20px body-small line would overflow the badge's 18px interior.
              "text-body-small leading-none font-medium tabular-nums",
              chromeClass,
            )}
          >
            {Icon === null ? (
              <Spinner size={14} className="text-current" />
            ) : (
              <Icon size={11} className="shrink-0" />
            )}
            <span>{rollup.count}</span>
          </span>
        }
      />
      <TooltipContent>{rollup.label}</TooltipContent>
    </Tooltip>
  );
});

function workspaceCiRollup(
  threads: readonly WorkspaceThread[],
  linkChecks: LinkChecksCache,
): { aggregate: "failing" | "pending"; count: number; label: string } | null {
  let failingCount = 0;
  let pendingCount = 0;
  for (const thread of threads) {
    // The chip keeps its ranking: the thread counts by the checks of its highest-ranked link.
    const checks = paintedChecksFor(linkChecks, thread.id, rankPullRequests(thread.pull_requests)[0]);
    if (!checks || checks.aggregate === "no_checks") continue;
    if (checks.aggregate === "failing") failingCount += 1;
    if (checks.aggregate === "pending") pendingCount += 1;
  }
  if (failingCount > 0) return ciRollupStatus("failing", failingCount);
  if (pendingCount > 0) return ciRollupStatus("pending", pendingCount);
  return null;
}

function ciRollupStatus(
  aggregate: "failing" | "pending",
  count: number,
): { aggregate: "failing" | "pending"; count: number; label: string } {
  const noun = count === 1 ? "thread" : "threads";
  const label = aggregate === "failing"
    ? `${count} ${noun} failing`
    : `${count} ${noun} with checks running`;
  return { aggregate, count, label };
}

// The KeyboardSensor's default start keys. Stopping them keeps a nested button's Enter or Space
// from starting a keyboard drag on the row; every other key, Escape above all, must still reach
// the document, where the PointerSensor listens for it to cancel a pointer drag.
const DRAG_START_CODES: ReadonlySet<string> = new Set([KeyboardCode.Enter, KeyboardCode.Space]);

function stopDragStartKeys(event: React.KeyboardEvent): void {
  if (DRAG_START_CODES.has(event.code)) event.stopPropagation();
}

function ProjectTitle({ workspace, onClick }: { workspace: Workspace; onClick: () => void }) {
  // A title tooltip opened by hover would otherwise ride along with the drag and clip at the edge.
  const dragging = useDndContext().active !== null;
  return (
    <Tooltip disabled={dragging}>
      <TooltipTrigger render={
        <Button data-project-title type="button" variant="ghost" size="compact" aria-label={`Open project ${workspace.name}`} onKeyDown={stopDragStartKeys} onClick={(event) => { event.stopPropagation(); onClick(); }} className="h-auto min-w-0 flex-1 shrink justify-start rounded-sm p-0 text-left text-body font-medium text-muted hover:bg-transparent hover:text-muted focus-visible:outline-none dark:hover:bg-transparent">
          <span className="flex-1 text-fade">{workspace.name}</span>
        </Button>
      } />
      <TooltipContent side="right" className="text-xs">{workspace.name}</TooltipContent>
    </Tooltip>
  );
}

function ProjectGitStatus({ isGitRepository }: { isGitRepository: boolean }) {
  if (isGitRepository) return null;
  return <Tooltip><TooltipTrigger render={<GitBranchMinus size={14} className="shrink-0 text-muted/45" aria-label="Not a git repository" />} /><TooltipContent side="right" className="text-xs">Not a git repository</TooltipContent></Tooltip>;
}

function ProjectCollapsedStatus({ status }: { status: ThreadRowState }) {
  const look = threadRowLook(status);
  const narrow = useSidebarNarrow();
  if (!look) return null;
  return (
    // Under the pointer or focus the label gives way to the actions and the icon stays, named in the
    // shared tooltip, so the roll-up keeps its meaning. Hidden parts take no width; nothing crossfades.
    <span className="ml-auto flex shrink-0 items-center gap-1 pl-1 text-body-small whitespace-nowrap">
      <IconOnlyStatus look={look} />
      {!narrow && <span aria-hidden className={cn("font-medium group-hover/ws:hidden group-focus-within/ws:hidden", STATUS_LABEL_TEXT_CLASS[look.state])}>{look.label}</span>}
    </span>
  );
}

function ProjectDisclosure({ name, isExpanded, onToggle }: { name: string; isExpanded: boolean; onToggle: () => void }) {
  return (
    <Button type="button" variant="ghost" size="icon-compact" aria-label={`Toggle threads for ${name}`} aria-expanded={isExpanded} onKeyDown={stopDragStartKeys} onClick={(event) => { event.stopPropagation(); onToggle(); }} className="mr-1 size-4 shrink-0 text-muted hover:bg-transparent hover:text-ink active:bg-transparent aria-expanded:bg-transparent dark:hover:bg-transparent">
      <ChevronRight aria-hidden className={cn("size-4 transition-transform duration-150 motion-reduce:transition-none", isExpanded && "rotate-90")} />
    </Button>
  );
}

const PROJECT_ACTION_CLASS = "inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted outline-none hover:bg-selected hover:text-ink focus-visible:ring-2 focus-visible:ring-focus/70 dark:hover:bg-selected";

function ProjectRowActions({
  workspace,
  onOpenInExplorer,
  onRename,
  onDelete,
  onCreateThread,
}: { workspace: Workspace; onOpenInExplorer: (event: React.MouseEvent) => void; onRename: (event: React.MouseEvent) => void; onDelete: (event: React.MouseEvent) => void; onCreateThread: (event: React.MouseEvent) => void }) {
  const readOnly = useReadOnlyProject(workspace.id);
  if (readOnly) return null;
  return (
    <div data-testid={`project-row-actions-${workspace.id}`} className="hidden shrink-0 items-center justify-end gap-1 group-hover/ws:flex group-focus-within/ws:flex has-data-popup-open:flex">
      <Tooltip>
        <TooltipTrigger
          render={<Button variant="ghost" size="icon-compact" aria-label={`New thread in ${workspace.name}`} onKeyDown={stopDragStartKeys} onClick={onCreateThread} className={PROJECT_ACTION_CLASS}><SquarePen aria-hidden className="size-4" /></Button>}
        />
        <TooltipContent>{`New thread in ${workspace.name}`}</TooltipContent>
      </Tooltip>
      <DropdownMenu>
        <DropdownMenuTrigger aria-label={`Project options for ${workspace.name}`} onKeyDown={stopDragStartKeys} onClick={(event) => event.stopPropagation()} className={PROJECT_ACTION_CLASS}><MoreIcon aria-hidden size={16} /></DropdownMenuTrigger>
        <DropdownMenuContent align="end" sideOffset={4}>
          <DropdownMenuItem label="Open in Explorer" onClick={onOpenInExplorer} />
          <DropdownMenuItem label="Rename project" onClick={onRename} />
          <DropdownMenuSeparator />
          <DropdownMenuItem label="Delete project" destructive onClick={onDelete} />
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function noProjectThreadsOf(state: { workspaces: readonly Workspace[]; threads: readonly WorkspaceThread[] }): readonly WorkspaceThread[] {
  const hidden = new Set(state.workspaces.filter((workspace) => workspace.kind === "no_project").map((workspace) => workspace.id));
  const owned = state.threads.filter((thread) => hidden.has(thread.workspace_id));
  return owned.length === 0 ? NO_THREADS : owned;
}

/** The No project group header: collapse and new-thread controls only. */
export const NoProjectHeader = memo(function NoProjectHeader({ item, ctx }: { item: ProjectItem; ctx: SidebarRowContext }) {
  const threads = useWorkspaceStore(useShallow(noProjectThreadsOf));
  const { collapsedStatus } = useGroupRollup(threads, item.collapsed);
  const toggle = useCallback(() => ctx.onToggleProject(item.workspaceId, item.section), [ctx, item.workspaceId, item.section]);
  const createThread = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
    ctx.onCreateNoProjectThread();
  }, [ctx]);
  return (
    <div
      {...HOVER_ROW_PROPS}
      role="group"
      tabIndex={-1}
      aria-label={`${NO_PROJECT_NAME}, ${item.count} ${item.count === 1 ? "thread" : "threads"}`}
      data-testid="no-project-row"
      onClick={toggle}
      className="group/ws relative flex h-8 cursor-pointer items-center gap-1 rounded-lg pr-2 pl-1 text-body font-medium text-muted outline-none"
    >
      <ProjectDisclosure name={NO_PROJECT_NAME} isExpanded={!item.collapsed} onToggle={toggle} />
      <NoProjectMark size={16} />
      <span className="min-w-0 flex-1 text-fade font-medium">{NO_PROJECT_NAME}</span>
      <ProjectCollapsedStatus status={collapsedStatus} />
      <div className="hidden shrink-0 items-center justify-end gap-1 group-hover/ws:flex group-focus-within/ws:flex has-data-popup-open:flex">
        <SidebarLabelTrigger label="New thread without a project">
          <Button variant="ghost" size="icon-compact" aria-label="New thread without a project" onClick={createThread} className={PROJECT_ACTION_CLASS}><Plus aria-hidden className="size-4" /></Button>
        </SidebarLabelTrigger>
      </div>
    </div>
  );
});
