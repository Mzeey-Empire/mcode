import { useRef, useEffect, useLayoutEffect, useCallback, useMemo, useState, type MutableRefObject, type ReactNode, type RefObject } from "react";
import { VirtualRows } from "@/components/ui/VirtualRows";
import { ShortTranscriptContext } from "./short-transcript";
import { cn } from "@/lib/utils";
import { recordThreadPositioned } from "@/lib/thread-switch-telemetry";
import { rememberScrollTop, recallScrollPosition } from "@/components/chat/scrollPositionMemory";
import { isShortTranscript, stickyUserMessageHeight } from "@/components/chat/StickyUserMessage";
import { registerCommand } from "@/lib/command-registry";
import { PRIMARY_CONTENT_RAIL_CLASS } from "@/lib/layout-rails";
import type { SelectedTextComment } from "@mcode/contracts/models/selected-text-comment";
import type { SelectedTextCommentEditorDraft } from "@/stores/composerDraftStore";
import type { HistoryPageLoadResult } from "@/stores/threadStore";
import type { SubagentRosterTarget } from "../narrative";
import { SubagentProviderScope } from "../narrative/subagent-provider";
import { SubagentPreviewScope } from "../narrative/SubagentPreview";
import { StillRunningAgentsProvider } from "../narrative/still-running-agents";
import { PreviewScrollGuard } from "@/lib/preview-scroll-guard";
import { TranscriptNarrativeRow } from "./TranscriptNarrativeRow";
import { narrativeRowMargin } from "../narrative/NarrativeRows";
import { findSelectedTextCommentContent, lastVisibleRangeRect, reconstructCanonicalMessageRange } from "./selected-text-projection";
import { isMessageListPerformanceBuild, measureMessageListPerformance } from "@/performance/message-list-performance";
import { TranscriptItemRenderer } from "./timeline/TranscriptItemRenderer";
import { WorkFoldNote } from "../turn/WorkFold";
import { JUMP_TO_LATEST_CLEARANCE, MessageListOverlays } from "./MessageListOverlays";
import type { SelectedTextCommentEditorScope } from "./selection/SelectedTextCommentControls";
import { findViewportMessageAnchor } from "./message-list-scroll";
import { useMessageListData, type MessageListData } from "./useMessageListData";
import { useMessageListItems } from "./useMessageListItems";
import { useBlockGlide } from "../narrative/useBlockGlides";
import { useTranscriptRowGlides } from "./useTranscriptRowGlides";
import { useTranscriptGroupExpansion } from "./useTranscriptGroupExpansion";
import { useTranscriptParallelFold } from "./useTranscriptParallelFold";
import { foldRowKeys, isTranscriptGroupOpen, isWorkFoldOpen, subagentDisclosureProps, toolCallDisclosureKey, type TranscriptNarrativeItem, type TranscriptToolItem } from "./transcript-narrative-items";
import { resolveUserMessagePreview } from "@/components/chat/user-message-preview";
import { estimateMessageListItemHeight, type MessageListItem } from "./message-list-virtualization";
import { TranscriptViewport, transcriptRowElementId, type TranscriptHost, type TranscriptPosition } from "./transcript-viewport";
import type { ViewportInsets, VirtualRow } from "@/components/ui/virtual-viewport";
import { useToastStore } from "@/stores/toastStore";
import { useMessageRevealStore, type MessageRevealRequest } from "./message-reveal-store";
import { useFollowOnSend } from "./transcript-follow-request";
import { endCapForRows, endFloors, hasLeavingWork, heldTurnLine, holdsRestThroughSettle, newAnswerLanded, startsNewTurn, stillRunningLine } from "./settled-reply";
import { runningWorkMarker, runningWorkWindow, sameRunningWorkMarker, type RunningWorkMarker } from "./running-work-marker";
import { promptBandCover, promptBandPinned, snapPromptBandEdge } from "@/components/chat/prompt-band-edge";
import { latestForkableReply, threadForkPoint, type ThreadForkPoint } from "./fork-point";
import { usePlanStore } from "@/stores/planStore";
import type { Message } from "@/transport";

const SOURCE_NAVIGATION_MAX_FRAMES = 20;
const FILL_VIEWPORT_RATIO = 1.5;
const MAX_FILL_PAGES = 3;
/** Bounds a Show in chat search so a message that history no longer holds ends in a miss, not endless paging. */
const MAX_REVEAL_PAGES = 20;
const TRANSCRIPT_TOP_GAP = 16;
/** A strip this thin under the composer holds a row's bottom spacing, not text the reader missed. */
const END_IN_VIEW_SLACK = 8;
/**
 * Row edges are measured from the top inset's edge, TRANSCRIPT_TOP_GAP below the sticky message's top,
 * so a prompt whose row starts above this line is the one the sticky message stands in for.
 * The line follows the bar's height, which shrinks in a short transcript (no Show full message row).
 */
const stickyBoundary = (compact: boolean) => stickyUserMessageHeight(compact) - TRANSCRIPT_TOP_GAP;
/**
 * The pinned prompt band as laid out, which a held turn must rest below. The bar's estimate stands in while no band is up:
 * a one-line prompt, a full bar and an opened message differ by tens of px, so a constant is right only for the case it was
 * measured on.
 */
function promptBandHeight(root: HTMLElement | null, compact: boolean): number {
  const band = root?.querySelector<HTMLElement>("[data-prompt-band]");
  return band ? band.getBoundingClientRect().height : stickyUserMessageHeight(compact);
}
/** How far down the pinned prompt band hides the transcript: the band and the strip under it that keeps a cut row whole. */
function promptBandCoverage(root: HTMLElement | null, compact: boolean): number {
  const band = root?.querySelector<HTMLElement>("[data-prompt-band]");
  return band ? promptBandCover(band) : stickyUserMessageHeight(compact);
}
const NO_CHROME: ViewportInsets = { top: 0, bottom: 0 };
/** How far above the header's bottom edge the transcript starts to show. */
const HEADER_EDGE_FADE_PX = 12;

/** A card source request that MessageList resolves through its resident transcript. */
export interface SelectedTextCommentSourceNavigationRequest {
  readonly id: number;
  readonly comment: SelectedTextComment;
  readonly intent?: "edit";
}

interface SourceNavigationTarget {
  readonly key: string;
  readonly source: SelectedTextComment["source"];
  readonly request?: SelectedTextCommentSourceNavigationRequest;
  readonly restoredEditor?: SelectedTextCommentEditorDraft;
}

interface SourceNavigationCallbacks {
  readonly onOpened?: (target: SourceNavigationTarget) => void;
  readonly onUnavailable?: (target: SourceNavigationTarget) => void;
}

function sourceNavigationTarget(
  explicitRequest: SelectedTextCommentSourceNavigationRequest | undefined,
  selectedTextCommentEditor: SelectedTextCommentEditorDraft | undefined,
  renderedThreadId: string | null | undefined,
): SourceNavigationTarget | null {
  if (explicitRequest) {
    const source = explicitRequest.comment.source;
    return source.threadId === renderedThreadId
      ? { key: `request:${explicitRequest.id}`, source, request: explicitRequest }
      : null;
  }
  return restoredSourceNavigationTarget(selectedTextCommentEditor, renderedThreadId);
}

function restoredSourceNavigationTarget(
  editor: SelectedTextCommentEditorDraft | undefined,
  renderedThreadId: string | null | undefined,
): SourceNavigationTarget | null {
  if (!editor || editor.anchor !== "source" || editor.source.threadId !== renderedThreadId) return null;
  const source = editor.source;
  return {
    key: `editor:${source.threadId}:${source.messageId}:${source.start}:${source.end}:${editor.commentId ?? "new"}`,
    source,
    restoredEditor: editor,
  };
}

function markSourceUnavailable(
  target: SourceNavigationTarget,
  callbacks: SourceNavigationCallbacks,
): void {
  callbacks.onUnavailable?.(target);
}

function sourceNavigationCallbacks(
  onOpened: ((request: SelectedTextCommentSourceNavigationRequest) => void) | undefined,
  onUnavailable: ((request: SelectedTextCommentSourceNavigationRequest) => void) | undefined,
  onRestoredEditorUnavailable: ((editor: SelectedTextCommentEditorDraft) => void) | undefined,
): SourceNavigationCallbacks {
  return {
    onOpened: (target) => {
      if (target.request) onOpened?.(target.request);
    },
    onUnavailable: (target) => {
      if (target.request) onUnavailable?.(target.request);
      else if (target.restoredEditor) onRestoredEditorUnavailable?.(target.restoredEditor);
    },
  };
}

function useSourceNavigationCallbacks(
  target: SourceNavigationTarget | null,
  renderedThreadId: string | null | undefined,
  completedNavigationKeyRef: MutableRefObject<string | null>,
  onOpened: ((request: SelectedTextCommentSourceNavigationRequest) => void) | undefined,
  onUnavailable: ((request: SelectedTextCommentSourceNavigationRequest) => void) | undefined,
  onRestoredEditorUnavailable: ((editor: SelectedTextCommentEditorDraft) => void) | undefined,
): SourceNavigationCallbacks {
  const activeNavigationRef = useRef<{
    key: string | null;
    threadId: string | null | undefined;
  }>({ key: null, threadId: null });
  activeNavigationRef.current = { key: target?.key ?? null, threadId: renderedThreadId };
  const callbacks = useMemo(() => sourceNavigationCallbacks(
    onOpened,
    onUnavailable,
    onRestoredEditorUnavailable,
  ), [onOpened, onRestoredEditorUnavailable, onUnavailable]);
  const complete = useCallback((
    completedTarget: SourceNavigationTarget,
    callback: ((navigationTarget: SourceNavigationTarget) => void) | undefined,
  ) => {
    const active = activeNavigationRef.current;
    if (active.key !== completedTarget.key || active.threadId !== completedTarget.source.threadId) return;
    completedNavigationKeyRef.current = completedTarget.key;
    callback?.(completedTarget);
  }, [completedNavigationKeyRef]);
  return useMemo<SourceNavigationCallbacks>(() => ({
    onOpened: (completedTarget) => complete(completedTarget, callbacks.onOpened),
    onUnavailable: (completedTarget) => complete(completedTarget, callbacks.onUnavailable),
  }), [callbacks, complete]);
}

/** Progress of paging history for one reveal request. */
interface RevealSearch {
  readonly request: MessageRevealRequest;
  direction: "older" | "newer";
  pages: number;
  inFlight: boolean;
}

/** Ends a reveal whose message history no longer holds, so the request cannot fire a later surprise jump. */
function missReveal(request: MessageRevealRequest): void {
  // A later reveal replaced this one; its outstanding page load must not report a miss for it.
  if (useMessageRevealStore.getState().request !== request) return;
  useMessageRevealStore.getState().consume(request);
  useToastStore.getState().show({ kind: "failed", title: "Couldn't find that reply in the chat" });
}

type RevealHistory = Pick<MessageListData, "hasMore" | "hasNewer" | "loadOlderMessages" | "loadNewerMessages">;

/** Loads the next history page toward a reveal's message, or ends the search once both directions are spent. */
function pageRevealSearch(search: RevealSearch, history: RevealHistory, onPageSettled: () => void): void {
  if (search.inFlight) return;
  // The history window evicts as it pages, so its flags flip back; one pass older, then one newer, ends the search.
  if (search.direction === "older" && !history.hasMore) search.direction = "newer";
  if ((search.direction === "newer" && !history.hasNewer) || search.pages >= MAX_REVEAL_PAGES) {
    missReveal(search.request);
    return;
  }
  const loadPage = search.direction === "older" ? history.loadOlderMessages : history.loadNewerMessages;
  search.pages += 1;
  search.inFlight = true;
  void loadPage(search.request.threadId).then(
    (result) => {
      search.inFlight = false;
      if (result === "failed") missReveal(search.request);
      // A skip means another load owns the page. That load, or one that landed before this
      // settled, can render while the search still looks in flight, so look again either way.
      else onPageSettled();
    },
    () => missReveal(search.request),
  );
}

function requestMissingSourceHistory({
  itemIndex,
  target,
  hasMore,
  hasNewer,
  isLoadingMore,
  isLoadingNewer,
  loadOlderMessages,
  loadNewerMessages,
  callbacks,
}: {
  readonly itemIndex: number;
  readonly target: SourceNavigationTarget;
  readonly hasMore: boolean;
  readonly hasNewer: boolean;
  readonly isLoadingMore: boolean;
  readonly isLoadingNewer: boolean;
  readonly loadOlderMessages: (threadId: string) => Promise<HistoryPageLoadResult>;
  readonly loadNewerMessages: (threadId: string) => Promise<HistoryPageLoadResult>;
  readonly callbacks: SourceNavigationCallbacks;
}): boolean {
  if (itemIndex !== -1) return false;
  if (isLoadingMore || isLoadingNewer) return true;
  if (hasMore) {
    void loadOlderMessages(target.source.threadId)
      .then((result) => {
        if (result === "failed") markSourceUnavailable(target, callbacks);
      })
      .catch(() => markSourceUnavailable(target, callbacks));
    return true;
  }
  if (hasNewer) {
    void loadNewerMessages(target.source.threadId)
      .then((result) => {
        if (result === "failed") markSourceUnavailable(target, callbacks);
      })
      .catch(() => markSourceUnavailable(target, callbacks));
    return true;
  }
  markSourceUnavailable(target, callbacks);
  return true;
}

function isAnySourceTextVisible(
  viewport: HTMLElement | null,
  source: SelectedTextComment["source"],
  renderedThreadId: string | null | undefined,
): boolean {
  const content = viewport ? findSelectedTextCommentContent(source, viewport, renderedThreadId) : null;
  const range = content ? reconstructCanonicalMessageRange(content, source.start, source.end, source.quote) : null;
  return Boolean(viewport && range && lastVisibleRangeRect(range, viewport));
}

function inspectScrolledSource({
  containerRef,
  target,
  renderedThreadId,
  callbacks,
}: {
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly target: SourceNavigationTarget;
  readonly renderedThreadId: string | null | undefined;
  readonly callbacks: SourceNavigationCallbacks;
}): () => void {
  let frame = 0;
  let animationFrame = 0;
  const inspectSource = () => {
    const viewport = containerRef.current;
    const content = viewport
      ? findSelectedTextCommentContent(target.source, viewport, renderedThreadId)
      : null;
    if (!content) {
      if (frame++ < SOURCE_NAVIGATION_MAX_FRAMES) {
        animationFrame = requestAnimationFrame(inspectSource);
        return;
      }
      markSourceUnavailable(target, callbacks);
      return;
    }
    if (reconstructCanonicalMessageRange(content, target.source.start, target.source.end, target.source.quote)) {
      callbacks.onOpened?.(target);
      return;
    }
    markSourceUnavailable(target, callbacks);
  };
  animationFrame = requestAnimationFrame(inspectSource);
  return () => cancelAnimationFrame(animationFrame);
}

/** Props for the virtualized conversation transcript. */
export interface MessageListProps {
  /** Thread whose resident transcript is rendered while the selected thread hydrates. */
  displayThreadId?: string;
  /** Content that must appear before all persisted transcript messages. */
  leadingContent?: ReactNode;
  /** Content inserted immediately after the first persisted user message. */
  afterFirstUserContent?: ReactNode;
  /** Called when the user clicks the branch icon on a message. */
  onBranch?: (message: Message) => void;
  /** Reports the reply the thread header forks from whenever its identity changes. */
  onForkPointChange?: (point: ThreadForkPoint) => void;
  /** Adds one selected-text comment to the active Composer draft. */
  onSelectedTextComment?: (comment: SelectedTextComment) => void;
  /** Removes one saved selected-text comment from the active Composer draft. */
  onDeleteSelectedTextComment?: (comment: SelectedTextComment) => void;
  /** Persists open selected-text editor changes in the active ComposerDraft. */
  onSelectedTextCommentEditorChange?: (editor: SelectedTextCommentEditorDraft | undefined) => void;
  /** Restored selected-text editor state for the rendered thread. */
  selectedTextCommentEditor?: SelectedTextCommentEditorDraft;
  /** Card source navigation awaiting transcript loading and virtualized mounting. */
  selectedTextCommentSourceNavigation?: SelectedTextCommentSourceNavigationRequest;
  /** Opens the source editor after its active request reconstructs canonically. */
  onSelectedTextCommentSourceOpened?: (request: SelectedTextCommentSourceNavigationRequest) => void;
  /** Navigates a saved source marker before opening its editor. */
  onOpenSelectedTextCommentEditor?: (comment: SelectedTextComment) => void;
  /** Opens the affected card editor after its active request cannot load or reconstruct. */
  onSelectedTextCommentSourceUnavailable?: (request: SelectedTextCommentSourceNavigationRequest) => void;
  /** Moves a restored source editor to its card after source loading fails. */
  onSelectedTextCommentEditorSourceUnavailable?: (editor: SelectedTextCommentEditorDraft) => void;
  /** Scopes selected-text comment mention and slash-skill suggestions. */
  selectedTextCommentEditorScope?: SelectedTextCommentEditorScope;
  /** Opens a selected canonical child through the composition root. */
  onSubagentSelect?: (id: string, target: SubagentRosterTarget) => void;
  /** Whether child prompts display their parent-agent provenance label. */
  showParentAgentProvenance?: boolean;
  /** Reserved space that keeps transcript content clear of the open Overview. */
  contentPaddingRight?: string;
  /** Header and composer chrome floating over the transcript's ends. */
  chromeInsets?: ViewportInsets;
}

/** Keeps the viewport and its pending work scoped to the rendered thread. */
export function MessageList(props: MessageListProps) {
  const data = useMessageListData(props.displayThreadId);
  return (
    <SubagentProviderScope threadId={data.renderedThreadId} isLive={data.isAgentRunning}>
      <ThreadTranscript key={data.renderedThreadId ?? "empty"} data={data} {...props} />
    </SubagentProviderScope>
  );
}

const TAIL_POSITION: TranscriptPosition = { kind: "end" };

/**
 * Where a thread's transcript opens: the saved row, else the saved message, else the saved offset. The first
 * row install takes this position, so the rows land once instead of at the tail first and then moving.
 */
function savedTranscriptPosition(threadId: string | null | undefined, items: readonly MessageListItem[]): TranscriptPosition {
  const saved = threadId ? recallScrollPosition(threadId) : undefined;
  if (!saved || saved.atTail) return TAIL_POSITION;
  if (saved.rowAnchor && items.some((item) => item.key === saved.rowAnchor?.key)) {
    return { kind: "reading", ...saved.rowAnchor };
  }
  const anchor = items.find((item) => item.type === "message" && item.message.id === saved.anchorMessageId);
  return anchor
    ? { kind: "reading", key: anchor.key, offset: -(saved.anchorTop ?? 0) }
    : { kind: "offset", top: saved.scrollTop };
}

function shouldRestoreTranscriptPosition(restored: boolean, loading: boolean, items: readonly MessageListItem[]): boolean {
  // An empty loading window leaves restoration pending, so the saved position waits for rows to land on.
  return !restored && !(loading && items.length === 0);
}

function rowsMatchItems(rows: readonly VirtualRow[], items: readonly MessageListItem[]): boolean {
  if (rows.length !== items.length) return false;
  for (let index = 0; index < items.length; index += 1) {
    if (rows[index].id !== items[index].key || rows[index].height !== estimateMessageListItemHeight(items[index])) return false;
  }
  return true;
}

/**
 * Top-up pages already spent on the loaded window. The record cache trims a kept-alive thread back to its
 * tail page while it is not selected, so a window that now starts at a later message gets a fresh budget.
 */
function fillPagesForWindow(used: number, previousOldest: number | undefined, oldest: number | undefined): number {
  return oldest !== undefined && previousOldest !== undefined && oldest > previousOldest ? 0 : used;
}

function canTopUp(data: MessageListData, pagesUsed: number): boolean {
  return !data.loading && !data.isLoadingMore && data.hasMore && pagesUsed < MAX_FILL_PAGES;
}

function loadHistoryAtBoundary(viewport: HTMLElement, data: MessageListData, direction: "older" | "newer"): boolean {
  if (!data.renderedThreadId) return false;
  const isOlder = direction === "older";
  const remaining = isOlder ? viewport.scrollTop : viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
  const available = isOlder ? data.hasMore && !data.isLoadingMore : data.hasNewer && !data.isLoadingNewer;
  // Fetch a page before the edge so the next page is resident on arrival.
  if (remaining > viewport.clientHeight || !available) return false;
  const load = isOlder ? data.loadOlderMessages : data.loadNewerMessages;
  void load(data.renderedThreadId);
  return true;
}

function isEndInView(position: TranscriptPosition, view: TranscriptViewport | null): boolean {
  return position.kind === "end" || (view !== null && view.contentBelow() <= END_IN_VIEW_SLACK);
}

/**
 * Applies what following the end may do now that the rows changed, see {@link endCapForRows}. Returns whether a turn
 * just settled under a follower with its reply's start in view, which is when its live work collapses into the fold.
 */
function capEndForRows(view: TranscriptViewport, previous: readonly MessageListItem[], next: readonly MessageListItem[], following: boolean, line: number): boolean {
  const cap = endCapForRows({ previous, next, following, previousTopOf: (key) => view.rowTop(key), line });
  if (cap !== "keep") view.capEnd(cap);
  return cap !== "keep" && cap !== undefined;
}

/** Whether the rows about to be installed shrink under a view following the end while more rows are on their way. */
function shouldHoldEndRest(view: TranscriptViewport, settled: boolean, hasFloors: boolean, items: readonly MessageListItem[]): boolean {
  if (settled && holdsRestThroughSettle(view.viewport.scrollTop, view.viewport.clientHeight)) return true;
  return hasFloors && hasLeavingWork(items);
}

function findReadingUserRow(view: TranscriptViewport, rows: readonly MessageListItem[], boundary: number) {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if ((view.rowTop(rows[index].key) ?? Infinity) <= boundary) return rows[index];
  }
  return undefined;
}

function transcriptGroupKey(item: MessageListItem): string {
  return item.type === "tool-row" ? item.groupKey : item.key;
}

function isCallExpanded(item: TranscriptNarrativeItem | TranscriptToolItem, expanded: ReadonlySet<string>): boolean {
  const key = toolCallDisclosureKey(item);
  return key !== undefined && expanded.has(key);
}

const ROW_PADDING_BY_TYPE: Partial<Record<MessageListItem["type"], string>> = {
  // One slot, three row types: the live header, the settled fold and a no-fold turn's time line share a height so settling moves nothing.
  "live-turn-header": "",
  "work-fold": "",
  "live-work-fold": "pt-2 pb-1",
  "fold-note": "pb-3",
  // Above its answer, the time takes the work fold's padding, so the header slot keeps one height.
  "turn-meta-line": "",
  // The group carries its own 20px lead, which closes up with its last tile. Vertical only: p-0 would also drop the
  // row's px gutter, which sits the heading and tiles on the transcript's text column.
  "still-running": "py-0",
};

/**
 * The live row straight under the live header has no row above it to space from, so it takes the gap a first
 * thought row has there: no top padding and a 24px row. Its 8px of padding and 32px row would sit the label 12px
 * lower than "Thought for" does, and the label would move up when the first row arrives.
 */
const LIVE_ROW_UNDER_HEADER = "pt-0 pb-1 [&_[data-testid=live-work-block]]:h-6";

function transcriptRowPadding(item: MessageListItem, beforeLiveRow: boolean, underLiveHeader: boolean): string | undefined {
  if (item.type === "narrative-row") return narrativeRowMargin(item.index);
  if (item.type === "live-work-fold" && underLiveHeader) return LIVE_ROW_UNDER_HEADER;
  // The live row's own top padding is the one gap above it, whichever phase it shows. A row with bottom padding of
  // its own would add to that gap, so the gap before "Answering" would run wider than the one before "Thinking".
  if (beforeLiveRow && (ROW_PADDING_BY_TYPE[item.type] ?? "py-2") === "py-2") return "pt-2 pb-0";
  if (item.type === "tool-row") return undefined;
  return ROW_PADDING_BY_TYPE[item.type] ?? "py-2";
}

/**
 * When a turn settles, its live narrative rows move under a closed work fold.
 * A reader anchored on one of those rows would lose their place, so the fold opens instead.
 */
function revealFoldHidingReadingAnchor(
  previous: readonly MessageListItem[],
  next: readonly MessageListItem[],
  position: TranscriptPosition,
  expanded: ReadonlySet<string>,
  open: (key: string) => void,
): void {
  if (position.kind !== "reading" || previous === next) return;
  const anchor = previous.find((item) => item.key === position.key);
  if (anchor?.type !== "narrative-row" && anchor?.type !== "tool-row") return;
  if (next.some((item) => item.key === position.key)) return;
  const previousKeys = new Set(previous.map((item) => item.key));
  // A work fold appears when the turn settles; the live header turns foldable once the answer text starts.
  const fold = next.find((item) => !expanded.has(item.key)
    && ((item.type === "work-fold" && !previousKeys.has(item.key)) || (item.type === "live-turn-header" && item.foldable === true)));
  if (fold) open(fold.key);
}

function withoutKeys(keys: ReadonlySet<string>, removed: ReadonlySet<string>): ReadonlySet<string> {
  return removed.size === 0 ? keys : new Set([...keys].filter((key) => !removed.has(key)));
}

const NO_PLAN_MESSAGES: ReadonlySet<string> = new Set();

/** Publishes the header fork point; reports fire on identity changes only, so streamed tokens never re-render the header. */
function useForkPointReport(
  threadId: string | null | undefined,
  items: readonly MessageListItem[],
  hasNewer: boolean,
  onForkPointChange: ((point: ThreadForkPoint) => void) | undefined,
) {
  const plans = usePlanStore((state) => threadId ? state.plansByThread[threadId] : undefined);
  const planMessageIds = useMemo(() => plans ? new Set(plans.flatMap((plan) => plan.messageId === null ? [] : [plan.messageId])) : NO_PLAN_MESSAGES, [plans]);
  const latestReply = useMemo(() => latestForkableReply(items, planMessageIds), [items, planMessageIds]);
  const point = threadId ? threadForkPoint(threadId, latestReply, hasNewer) : null;
  const latestPoint = useRef(point);
  latestPoint.current = point;
  const pointKind = point?.kind;
  const pointMessageId = point?.kind === "ready" ? point.message.id : null;
  useEffect(() => {
    if (latestPoint.current) onForkPointChange?.(latestPoint.current);
  }, [onForkPointChange, threadId, pointKind, pointMessageId]);
}

function GlidingRow({ rowKey, pending, reducedMotion, className, children }: {
  rowKey: string;
  pending: Map<string, number>;
  reducedMotion: boolean;
  className: string;
  children: ReactNode;
}) {
  const { startedAt, gliding } = useBlockGlide(rowKey, pending);
  return (
    <div
      data-performance-virtual-item-key={isMessageListPerformanceBuild() ? rowKey : undefined}
      className={cn(className, gliding && !reducedMotion && "animate-block-glide")}
      style={gliding ? { animationDelay: `-${Math.max(0, Date.now() - (startedAt ?? 0))}ms` } : undefined}
    >
      {children}
    </div>
  );
}

function ThreadTranscript({ data, ...props }: MessageListProps & { readonly data: MessageListData }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLElement | null>(null);
  const [previewGuard] = useState(() => new PreviewScrollGuard());
  const controllerRef = useRef<TranscriptViewport | null>(null);
  const turnExpandRef = useRef(new Map<string, boolean>());
  const [hosts, setHosts] = useState<readonly TranscriptHost[]>([]);
  const [endInView, setEndInView] = useState(true);
  // A cap, not the reader, holds the view off the tail. The reader is still where following put them, so no pill.
  const [heldByCap, setHeldByCap] = useState(false);
  // Background work runs while its Still running block is off screen, as under a held turn at a small window.
  const [runningWork, setRunningWork] = useState<RunningWorkMarker | null>(null);
  // An answer landed at the tail while the reader was off it. Cleared once the end is back in view.
  const [replyBelow, setReplyBelow] = useState(false);
  const [stickyVisible, setStickyVisible] = useState(false);
  const [shortTranscript, setShortTranscript] = useState(false);
  const [stickyKey, setStickyKey] = useState<string>();
  const [highlightedKey, setHighlightedKey] = useState<string>();
  const { expanded: expandedGroups, present: presentGroups, entering: enteringGroups, toggle: toggleExpandedGroup } = useTranscriptGroupExpansion(() =>
    data.renderedThreadId ? recallScrollPosition(data.renderedThreadId)?.expandedGroups ?? new Set() : new Set());
  // A fold the settle reveal opened collapses on the next visit unless the user touches it.
  const autoOpenedFolds = useRef(new Set<string>());
  const { items, stillRunningIds } =
    useMessageListItems({ ...data, expandedFolds: expandedGroups, expandedGroups: presentGroups, leadingContent: props.leadingContent, afterFirstUserContent: props.afterFirstUserContent });
  const { reducedMotion, pending: pendingGlides } = useTranscriptRowGlides(items, data);
  const touchParallelGroup = useTranscriptParallelFold(items, expandedGroups, toggleExpandedGroup);
  const toggleGroup = useCallback((key: string, linkedKeys?: readonly string[], anchorKey = key) => {
    autoOpenedFolds.current.delete(key);
    touchParallelGroup(key);
    const view = controllerRef.current;
    const top = view?.rowTop(anchorKey);
    if (top !== undefined) view?.moveTo({ kind: "reading", key: anchorKey, offset: -top });
    toggleExpandedGroup(key, linkedKeys);
  }, [toggleExpandedGroup, touchParallelGroup]);
  const itemsByKey = useMemo(() => new Map(items.map((item) => [item.key, item])), [items]);
  const keysBeforeLiveRow = useMemo(() => new Set(items.flatMap((item, index) => items[index + 1]?.type === "live-work-fold" ? [item.key] : [])), [items]);
  const foldRowIds = useMemo(() => new Map([...foldRowKeys(items)].map(([key, rows]) => [key, rows.map(transcriptRowElementId).join(" ")])), [items]);
  const keysUnderLiveHeader = useMemo(() => new Set(items.flatMap((item, index) => item.type === "live-work-fold" && items[index - 1]?.type === "live-turn-header" ? [item.key] : [])), [items]);
  useForkPointReport(data.renderedThreadId, items, data.hasNewer, props.onForkPointChange);
  const userRows = useMemo(() => items.filter((item) =>
    item.type === "message" && item.message.role === "user" && !item.message.is_internal && !item.message.systemNotice,
  ), [items]);
  const stickyItem = stickyKey ? itemsByKey.get(stickyKey) : undefined;
  const stickyMessage = stickyItem?.type === "message" ? stickyItem.message : undefined;
  const stickyPreview = useMemo(() => stickyMessage ? resolveUserMessagePreview(stickyMessage) : null, [stickyMessage]);
  const latest = useRef({ data, items, userRows, expandedGroups, shortTranscript, stickyVisible });
  const positionRef = useRef<TranscriptPosition>({ kind: "end" });
  revealFoldHidingReadingAnchor(latest.current.items, items, positionRef.current, expandedGroups, (key) => {
    autoOpenedFolds.current.add(key);
    toggleExpandedGroup(key);
  });
  latest.current = { data, items, userRows, expandedGroups, shortTranscript, stickyVisible };
  const paginationDirection = useRef<"older" | "newer" | null>(null);
  const restored = useRef(false);
  // The rows last installed and the viewport that holds them. A streamed token changes row content, not row
  // identity or estimate, so the viewport is left alone until one of those moves.
  const installedRows = useRef<{ readonly view: TranscriptViewport; readonly rows: readonly VirtualRow[] } | null>(null);
  const previousItems = useRef(items);

  const syncPosition = useCallback((position: TranscriptPosition) => {
    positionRef.current = position;
    const view = controllerRef.current;
    // A disclosure holds its row in place, so the reader can stop following the end while the
    // last row stays in view. The pill appears only once rows actually sit below the edge, so a
    // reader scrolled up in a finished thread always has a way back to the end.
    const endVisible = isEndInView(position, view);
    setEndInView(endVisible);
    if (endVisible) setReplyBelow(false);
    if (!view) return;
    setHeldByCap(view.isHeldAtCap());
    const current = latest.current;
    const boundary = stickyBoundary(current.shortTranscript);
    const userRow = findReadingUserRow(view, current.userRows, boundary);
    setStickyKey(userRow?.key);
    const bottom = userRow ? view.rowBottom(userRow.key) : undefined;
    setStickyVisible((visible) => bottom !== undefined && promptBandPinned(bottom, boundary, visible));
    if (!current.data.renderedThreadId || !restored.current) return;
    rememberScrollTop(
      current.data.renderedThreadId,
      view.viewport.scrollTop,
      position.kind === "end",
      // The tail restores without a message anchor, so a reader following the end skips the DOM walk.
      position.kind === "end" ? undefined : findViewportMessageAnchor(view.viewport),
      position.kind === "reading" ? { key: position.key, offset: position.offset } : view.getReadingAnchor(),
      withoutKeys(current.expandedGroups, autoOpenedFolds.current),
    );
  }, []);

  useLayoutEffect(() => {
    if (!containerRef.current) return;
    restored.current = false;
    const view = new TranscriptViewport(containerRef.current, setHosts, syncPosition);
    controllerRef.current = view;
    viewportRef.current = view.viewport;
    const detachPreviewGuard = previewGuard.attach(view.viewport);
    return () => {
      detachPreviewGuard();
      view.destroy();
      controllerRef.current = null;
      viewportRef.current = null;
    };
  }, [syncPosition, previewGuard]);

  const chrome = props.chromeInsets ?? NO_CHROME;
  // Runs before the rows effect so the first restore already lands clear of the chrome.
  useLayoutEffect(() => {
    const view = controllerRef.current;
    if (!view) return;
    view.setInsets({ top: chrome.top + TRANSCRIPT_TOP_GAP, bottom: chrome.bottom + JUMP_TO_LATEST_CLEARANCE });
    // Focus scrolling keeps a control clear of the header and the pinned prompt band that cover the top of the scroller.
    view.viewport.style.scrollPaddingTop = `${chrome.top + stickyUserMessageHeight(shortTranscript)}px`;
    view.viewport.style.scrollPaddingBottom = `${chrome.bottom + JUMP_TO_LATEST_CLEARANCE}px`;
  }, [chrome.top, chrome.bottom, shortTranscript]);

  // The pinned prompt drops its Show full message row when the transcript it covers is short, as in a zoomed window.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const measure = () => setShortTranscript(isShortTranscript(root.clientHeight - chrome.top - chrome.bottom));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, [chrome.top, chrome.bottom]);
  // A new bar height moves the line a prompt must cross, with no scroll to say so.
  const syncedShort = useRef(shortTranscript);
  useLayoutEffect(() => {
    if (syncedShort.current === shortTranscript) return;
    syncedShort.current = shortTranscript;
    syncPosition(positionRef.current);
  }, [shortTranscript, syncPosition]);

  // Before the rows install, so the first pass at the new rows already knows how far following the end may go.
  useLayoutEffect(() => {
    const before = previousItems.current;
    previousItems.current = items;
    const view = controllerRef.current;
    // Rows installed for the first time land on a saved position, not on a settle.
    if (!view || !restored.current) return;
    // A reply held under the prompt band has had its moment once another turn begins below it. Only a hold the
    // cap made is released: a reader who scrolled away stays where they are.
    const followedIntoNewTurn = startsNewTurn(before, items) && view.followEndIfHeld();
    const line = heldTurnLine(promptBandHeight(rootRef.current, latest.current.shortTranscript), TRANSCRIPT_TOP_GAP);
    const settled = capEndForRows(view, before, items, followedIntoNewTurn || positionRef.current.kind === "end", line);
    const floors = endFloors(items, line);
    view.floorEnd(floors);
    // Both shrink rows the view follows the end over, and more rows follow: a finished tile closing up under the answer
    // a continuation is about to follow, and a settled turn's live work collapsing into its fold before the work it
    // outlived arrives. The rows are still at their old sizes here, so this captures the rest before the shrink.
    if (shouldHoldEndRest(view, settled, floors.length > 0, items)) view.holdEndRest();
    // A reader still off the tail is told an answer landed below, since the pill alone says nothing new.
    if (positionRef.current.kind !== "end" && newAnswerLanded(before, items)) setReplyBelow(true);
  }, [items]);

  useLayoutEffect(() => {
    const view = controllerRef.current;
    if (!view) return;
    const firstInstall = shouldRestoreTranscriptPosition(restored.current, data.loading, items);
    const installed = installedRows.current;
    if (!firstInstall && installed?.view === view && rowsMatchItems(installed.rows, items)) return;
    const rows = items.map((item) => ({ id: item.key, height: estimateMessageListItemHeight(item) }));
    installedRows.current = { view, rows };
    // Set before the install so the position it reports is the first one saved.
    if (firstInstall) restored.current = true;
    measureMessageListPerformance("vlistRows", () => {
      view.setRows(rows, firstInstall ? { position: savedTranscriptPosition(data.renderedThreadId, items) } : undefined);
    });
    if (firstInstall && data.renderedThreadId === data.activeThreadId && data.activeThreadId) {
      recordThreadPositioned(data.activeThreadId);
    }
  }, [items, data.loading, data.renderedThreadId, data.activeThreadId]);

  // The pinned prompt band's edge lands between rows, so a row it reaches is hidden whole or shown whole.
  useLayoutEffect(() => {
    const view = controllerRef.current;
    const root = rootRef.current;
    if (!view || !root) return;
    const band = root.querySelector<HTMLElement>("[data-prompt-band]");
    if (!band) return;
    const snap = () => snapPromptBandEdge(band, view.viewport);
    snap();
    // Show full message resizes the band with no scroll to say so.
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(snap);
    observer?.observe(band);
    const stopLayout = view.onLayout(snap);
    return () => {
      observer?.disconnect();
      stopLayout();
    };
  }, [stickyVisible, stickyKey, shortTranscript]);

  const syncRunningWork = useCallback(() => {
    const view = controllerRef.current;
    if (!view || !restored.current) return;
    const { items: rows, shortTranscript: compact, stickyVisible: bandUp } = latest.current;
    const next = runningWorkMarker({
      items: rows,
      edgesOf: (key) => {
        const top = view.rowTop(key);
        const bottom = view.rowBottom(key);
        return top === undefined || bottom === undefined ? undefined : { top, bottom };
      },
      // Rows pass under the pinned prompt band, so what it covers is not in view. That is the band and the solid strip
      // under it that hides a cut row whole: a Still running block resting there is blank on screen.
      window: runningWorkWindow({ bandCover: bandUp ? promptBandCoverage(rootRef.current, compact) : undefined, insetGap: TRANSCRIPT_TOP_GAP, visibleHeight: view.visibleHeight() }),
    });
    setRunningWork((previous) => sameRunningWorkMarker(previous, next) ? previous : next);
  }, []);
  // After the rows install, so it reads their new places. The viewport's layout frames cover scrolls and resizes.
  useLayoutEffect(() => {
    syncRunningWork();
    return controllerRef.current?.onLayout(syncRunningWork);
  }, [items, stickyVisible, shortTranscript, chrome.top, chrome.bottom, syncRunningWork]);
  const showRunningWork = useCallback(() => {
    if (!runningWork) return;
    // Lands the block where a held turn rests, a gap below the pinned prompt, so it is not behind the band.
    const line = heldTurnLine(promptBandHeight(rootRef.current, latest.current.shortTranscript), TRANSCRIPT_TOP_GAP);
    controllerRef.current?.moveTo({ kind: "reading", key: runningWork.rowKey, offset: -stillRunningLine(line) }, true);
  }, [runningWork]);

  const fillPages = useRef(0);
  const fillOldestSequence = useRef<number | undefined>(undefined);
  useEffect(() => {
    fillPages.current = 0;
  }, [data.renderedThreadId]);
  // The tail paints fast but rarely covers the viewport; top up until it does.
  useEffect(() => {
    const view = controllerRef.current;
    const current = latest.current.data;
    if (!view || !restored.current || !current.isRenderedVisible || !current.renderedThreadId) return;
    const oldest = current.messages[0]?.sequence;
    fillPages.current = fillPagesForWindow(fillPages.current, fillOldestSequence.current, oldest);
    fillOldestSequence.current = oldest;
    if (!canTopUp(current, fillPages.current)) return;
    const viewport = view.viewport;
    if (viewport.scrollHeight >= viewport.clientHeight * FILL_VIEWPORT_RATIO) return;
    fillPages.current += 1;
    // A skip means another load owns the page, so it spends none of the budget. Without the
    // refund, skips can use up the budget while the transcript is still too short to scroll.
    void current.loadOlderMessages(current.renderedThreadId).then((result) => {
      if (result === "skipped") fillPages.current = Math.max(0, fillPages.current - 1);
    });
  }, [items, data.isLoadingMore, data.hasMore, data.renderedThreadId]);

  const loadRequestedHistory = useCallback(() => {
    const view = controllerRef.current;
    const current = latest.current.data;
    const direction = paginationDirection.current;
    if (!view || !current.isRenderedVisible || !direction) return;
    if (loadHistoryAtBoundary(view.viewport, current, direction)) {
      paginationDirection.current = null;
    }
  }, []);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const requestHistory = (event: WheelEvent) => {
      if (event.deltaY === 0) return;
      paginationDirection.current = event.deltaY < 0 ? "older" : "newer";
      loadRequestedHistory();
    };
    viewport.addEventListener("wheel", requestHistory, { passive: true });
    viewport.addEventListener("scroll", loadRequestedHistory, { passive: true });
    return () => {
      viewport.removeEventListener("wheel", requestHistory);
      viewport.removeEventListener("scroll", loadRequestedHistory);
    };
  }, [loadRequestedHistory]);

  const scrollToMessage = useCallback((messageId: string) => {
    const row = latest.current.items.find((item) => item.type === "message" && item.message.id === messageId);
    if (row) {
      controllerRef.current?.moveTo({ kind: "target", key: row.key, align: "start" }, true);
      setHighlightedKey(row.key);
    }
  }, []);
  const getView = useCallback(() => controllerRef.current, []);
  useFollowOnSend(data.renderedThreadId, getView);
  const revealSearch = useRef<RevealSearch | null>(null);
  const [revealPagesSettled, setRevealPagesSettled] = useState(0);
  const revealRequest = useMessageRevealStore((state) =>
    state.request?.threadId === data.renderedThreadId ? state.request : null);
  useEffect(() => {
    if (!revealRequest || items.length === 0) return;
    if (items.some((item) => item.type === "message" && item.message.id === revealRequest.messageId)) {
      useMessageRevealStore.getState().consume(revealRequest);
      scrollToMessage(revealRequest.messageId);
      return;
    }
    if (data.isLoadingMore || data.isLoadingNewer) return;
    const search = revealSearch.current?.request === revealRequest
      ? revealSearch.current
      : { request: revealRequest, direction: "older" as const, pages: 0, inFlight: false };
    revealSearch.current = search;
    pageRevealSearch(search, {
      hasMore: data.hasMore, hasNewer: data.hasNewer,
      loadOlderMessages: data.loadOlderMessages, loadNewerMessages: data.loadNewerMessages,
    }, () => setRevealPagesSettled((count) => count + 1));
  }, [revealPagesSettled, revealRequest, items, scrollToMessage, data.hasMore, data.hasNewer, data.isLoadingMore, data.isLoadingNewer, data.loadOlderMessages, data.loadNewerMessages]);
  const jumpToUser = useCallback(() => {
    if (stickyMessage) scrollToMessage(stickyMessage.id);
  }, [stickyMessage, scrollToMessage]);
  useEffect(() => {
    if (!stickyVisible || !stickyPreview) return;
    return registerCommand({
      id: "stickyUserMessage.jump",
      title: "Jump to Current User Message",
      category: "Navigation",
      handler: jumpToUser,
    });
  }, [stickyVisible, stickyPreview, jumpToUser]);

  const sourceTarget = useMemo(() => sourceNavigationTarget(
    props.selectedTextCommentSourceNavigation, props.selectedTextCommentEditor, data.renderedThreadId,
  ), [props.selectedTextCommentSourceNavigation, props.selectedTextCommentEditor, data.renderedThreadId]);
  const completedSource = useRef<string | null>(null);
  const sourceCallbacks = useSourceNavigationCallbacks(
    sourceTarget, data.renderedThreadId, completedSource,
    props.onSelectedTextCommentSourceOpened, props.onSelectedTextCommentSourceUnavailable,
    props.onSelectedTextCommentEditorSourceUnavailable,
  );
  useEffect(() => {
    if (!sourceTarget || completedSource.current === sourceTarget.key) return;
    const index = items.findIndex((item) => item.type === "message" && item.message.id === sourceTarget.source.messageId);
    if (requestMissingSourceHistory({
      itemIndex: index, target: sourceTarget, hasMore: data.hasMore, hasNewer: data.hasNewer,
      isLoadingMore: data.isLoadingMore, isLoadingNewer: data.isLoadingNewer,
      loadOlderMessages: data.loadOlderMessages, loadNewerMessages: data.loadNewerMessages,
      callbacks: sourceCallbacks,
    })) return;
    if (isAnySourceTextVisible(viewportRef.current, sourceTarget.source, data.renderedThreadId)) {
      sourceCallbacks.onOpened?.(sourceTarget);
      return;
    }
    controllerRef.current?.moveTo({ kind: "target", key: items[index].key, align: "center" });
    return inspectScrolledSource({ containerRef: viewportRef, target: sourceTarget, renderedThreadId: data.renderedThreadId, callbacks: sourceCallbacks });
  }, [sourceTarget, sourceCallbacks, items, data.hasMore, data.hasNewer, data.isLoadingMore, data.isLoadingNewer, data.loadOlderMessages, data.loadNewerMessages, data.renderedThreadId]);

  return (
    <ShortTranscriptContext.Provider value={shortTranscript}>
    <div ref={rootRef} className="relative h-full" data-testid="message-list">
      {/* Rows fade out across the header's bottom edge and stay visible around the composer card. A fade spanning
          the whole header left text half-visible in the gaps between its controls. */}
      <div
        ref={containerRef}
        // The scrollbar track is always reserved, so the column does not shift sideways when the transcript starts to overflow.
        className="h-full [&_.transcript-viewport]:[scrollbar-gutter:stable]"
        style={{
          maskImage: `linear-gradient(to bottom, transparent ${Math.max(0, chrome.top - HEADER_EDGE_FADE_PX)}px, black ${chrome.top}px)`,
        }}
      />
      <SubagentPreviewScope guard={previewGuard} rootRef={rootRef}>
      <StillRunningAgentsProvider ids={stillRunningIds}>
      <VirtualRows viewport={controllerRef.current} hosts={hosts} items={itemsByKey} renderItem={(item, id) => (
          <GlidingRow rowKey={item.key} pending={pendingGlides} reducedMotion={reducedMotion} className={cn("w-full px-4 sm:px-[var(--chat-gutter,--spacing(8))]", transcriptRowPadding(item, keysBeforeLiveRow.has(item.key), keysUnderLiveHeader.has(item.key)), "has-[[data-reveal-empty]]:py-0")}>
            <div className="w-full" style={{ paddingRight: props.contentPaddingRight }}>
            <div
              className={cn(PRIMARY_CONTENT_RAIL_CLASS, "min-w-0", highlightedKey === id && "animate-flash-highlight")}
              onAnimationEnd={(event) => { if (event.target === event.currentTarget) setHighlightedKey(undefined); }}
            >
            {/* Wide content is clipped at the rail, but the clip starts 6px left of it: overflow-clip-margin does not
                hold in Electron, and a row's keyboard focus ring sits that far outside its label. The negative margin
                cancels the padding, so every row keeps its x position. */}
            <div className="-ml-1.5 w-[calc(100%+6px)] min-w-0 overflow-x-clip pl-1.5">
              {item.type === "leading-content" || item.type === "after-first-user-content" ? (
                <div data-testid="message-list-leading-content">{item.content}</div>
              ) : item.type === "fold-note" ? (
                <WorkFoldNote text={item.text} />
              ) : item.type === "narrative-row" || item.type === "tool-row" ? (
                <TranscriptNarrativeRow row={item} threadId={data.renderedThreadId} expanded={isTranscriptGroupOpen(item, expandedGroups)} callExpanded={isCallExpanded(item, expandedGroups)} {...subagentDisclosureProps(item, expandedGroups)} entering={enteringGroups.has(transcriptGroupKey(item))} onToggle={toggleGroup} onSubagentSelect={props.onSubagentSelect} />
              ) : (
                <TranscriptItemRenderer item={item} expanded={isWorkFoldOpen(item, expandedGroups)} ownedRowIds={foldRowIds.get(item.key)} onToggleGroup={toggleGroup} turnExpandRef={turnExpandRef} onBranch={props.onBranch} onSubagentSelect={props.onSubagentSelect} onScrollToMessage={scrollToMessage} currentTurnMessageIdByThread={data.currentTurnMessageIdByThread} threadId={data.renderedThreadId} showParentAgentProvenance={props.showParentAgentProvenance ?? true} />
              )}
            </div>
            </div>
            </div>
          </GlidingRow>
      )} />
      </StillRunningAgentsProvider>
      </SubagentPreviewScope>
      <MessageListOverlays
        contentPaddingRight={props.contentPaddingRight}
        messages={data.messages} isLoadingMore={data.isLoadingMore} isLoadingNewer={data.isLoadingNewer}
        onSelectedTextComment={props.onSelectedTextComment} onDeleteSelectedTextComment={props.onDeleteSelectedTextComment}
        onSelectedTextCommentEditorChange={props.onSelectedTextCommentEditorChange} onOpenSelectedTextCommentEditor={props.onOpenSelectedTextCommentEditor}
        selectedTextCommentEditor={props.selectedTextCommentEditor} selectedTextCommentEditorScope={props.selectedTextCommentEditorScope}
        viewportRef={viewportRef} renderedThreadId={data.renderedThreadId} stickyPreview={stickyPreview}
        isStickyVisible={stickyVisible} compactSticky={shortTranscript} onJumpToUserMessage={jumpToUser} chromeInsets={chrome}
        showJumpToLatest={!endInView && !heldByCap}
        runningWork={runningWork}
        onShowRunningWork={showRunningWork}
        newReplyBelow={replyBelow}
        onJumpToLatest={() => controllerRef.current?.moveTo({ kind: "end" }, true)}
      />
    </div>
    </ShortTranscriptContext.Provider>
  );
}
