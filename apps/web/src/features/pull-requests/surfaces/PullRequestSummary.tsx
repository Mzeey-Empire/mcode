import type { PullRequestBoundedDataMarker, PullRequestCapability, PullRequestCheck, PullRequestConversationItem, PullRequestDetail, PullRequestMutationExpected } from "@mcode/contracts/pull-requests";
import { ArrowDownUp, ChevronDown, ListFilter, Send } from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { formatRelativeCompact } from "@/lib/format-relative";
import { cn } from "@/lib/utils";
import {
  getPullRequestMutationIdentityKey,
  usePullRequestMutationStore,
} from "@/features/pull-requests/state/pullRequestMutationStore";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { checksFoldSummary } from "../lib/pull-request-checks-view";
import {
  arrangeConversation,
  conversationSummary,
  DEFAULT_CONVERSATION_VIEW,
  type ConversationView,
} from "../lib/pull-request-conversation-view";
import { ConversationAuthor } from "./ConversationAuthor";
import { PullRequestChecksContent } from "./PullRequestChecks";
import { PullRequestCommentBody } from "./PullRequestCommentBody";
import { PullRequestDescription } from "./PullRequestDescription";
import { PullRequestLabels } from "./PullRequestLabels";
import { buildPullRequestMutationExpected } from "./PullRequestMutationError";
import type { PullRequestScrollRequest } from "./pull-request-scroll-request";
import { ResourceList, ResourceListState, ResourceLoadContinuation } from "./PullRequestResourceParts";
import { PullRequestReviewers } from "./PullRequestReviewers";
import { PullRequestReviewThread } from "./PullRequestReviewThread";
import { PullRequestSummarySection, type PullRequestChecksJump } from "./PullRequestSummarySection";
import { CONVERSATION_MARKDOWN_CLASS } from "./remote-prose-class";
import type { SendCommentToAgent } from "./usePullRequestSendToAgent";

export type { PullRequestChecksJump };

/** Props for the read-only pull request Summary tab. */
export interface PullRequestSummaryProps {
  /** Core detail record shown above the paginated resource sections. */
  detail: PullRequestDetail;
  /** Loaded check records for the selected identity. */
  checks: readonly PullRequestCheck[];
  /** Loaded issue comments and review threads for the selected identity. */
  comments: readonly PullRequestConversationItem[];
  /** Marker indicating that the core description was clipped at a transport bound. */
  detailBoundedData?: PullRequestBoundedDataMarker | null;
  checksHasMore?: boolean;
  commentsHasMore?: boolean;
  checksBoundedData?: PullRequestBoundedDataMarker | null;
  commentsBoundedData?: PullRequestBoundedDataMarker | null;
  checksLoading?: boolean;
  commentsLoading?: boolean;
  checksLoaded?: boolean;
  commentsLoaded?: boolean;
  onLoadMoreChecks?: () => void;
  onLoadMoreComments?: () => void;
  /** Requests the first checks page when its section first opens. */
  onChecksFirstOpen?: () => void;
  /** Requests the first comments page when its section first opens. */
  onCommentsFirstOpen?: () => void;
  /** Current permission for posting pull request issue comments. */
  commentCapability?: PullRequestCapability | null;
  /** Optional mutation transport used by review thread actions. */
  mutationTransport?: PullRequestMutationTransport;
  /** Optional read transport refreshed after a review thread action. */
  readTransport?: PullRequestTransport;
  /** Refreshes the selected pull request after uncertain mutations. */
  onRefresh?: () => Promise<boolean> | boolean;
  /** Opens a Review task focused on one issue comment. */
  onPromptFix?: (
    comment: Extract<PullRequestConversationItem, { kind: "issue_comment" }>,
  ) => void;
  /**
   * Appends one comment or thread to the agent's draft. Set only in the panel beside a thread, where it
   * replaces the Review task; the Pull requests screen leaves it unset and keeps the Review task.
   */
  onSendToAgent?: SendCommentToAgent;
  /** Jumps from a review thread to its line in the Code tab. */
  onShowInCode?: ThreadContext["onShowInCode"];
  defaultChecksOpen?: boolean;
  defaultCommentsOpen?: boolean;
  /** Asks the Checks section to open and scroll into view, as the tab row's check status does. */
  checksJump?: PullRequestChecksJump;
  /** Asks the Comments section to open and scroll into view, as a just-posted comment does. */
  commentsJump?: PullRequestScrollRequest;
  /** The thread whose Links settings place a check's run; null on the Pull requests screen, which has none. */
  threadId?: string | null;
  /** Tightens the side padding to match the detail head in a narrow pane. */
  isNarrow?: boolean;
}

type ResolvedPullRequestSummaryProps = Omit<
  PullRequestSummaryProps,
  | "detailBoundedData"
  | "checksHasMore"
  | "commentsHasMore"
  | "checksBoundedData"
  | "commentsBoundedData"
  | "checksLoading"
  | "commentsLoading"
  | "checksLoaded"
  | "commentsLoaded"
  | "defaultChecksOpen"
  | "defaultCommentsOpen"
  | "threadId"
  | "isNarrow"
> & {
  detailBoundedData: PullRequestBoundedDataMarker | null;
  checksHasMore: boolean;
  commentsHasMore: boolean;
  checksBoundedData: PullRequestBoundedDataMarker | null;
  commentsBoundedData: PullRequestBoundedDataMarker | null;
  checksLoading: boolean;
  commentsLoading: boolean;
  checksLoaded: boolean;
  commentsLoaded: boolean;
  defaultChecksOpen: boolean;
  defaultCommentsOpen: boolean;
  threadId: string | null;
  isNarrow: boolean;
};

function resolveDescriptionProps(props: PullRequestSummaryProps) {
  return {
    detailBoundedData: props.detailBoundedData ?? null,
    threadId: props.threadId ?? null,
    isNarrow: props.isNarrow ?? false,
  };
}

function resolveChecksProps(props: PullRequestSummaryProps) {
  return {
    checksHasMore: props.checksHasMore ?? false,
    checksBoundedData: props.checksBoundedData ?? null,
    checksLoading: props.checksLoading ?? false,
    checksLoaded: props.checksLoaded ?? false,
    defaultChecksOpen: props.defaultChecksOpen ?? true,
  };
}

function resolveCommentsProps(props: PullRequestSummaryProps) {
  return {
    commentsHasMore: props.commentsHasMore ?? false,
    commentsBoundedData: props.commentsBoundedData ?? null,
    commentsLoading: props.commentsLoading ?? false,
    commentsLoaded: props.commentsLoaded ?? false,
    defaultCommentsOpen: props.defaultCommentsOpen ?? true,
  };
}

function resolvePullRequestSummaryProps(
  props: PullRequestSummaryProps,
): ResolvedPullRequestSummaryProps {
  return {
    ...props,
    ...resolveDescriptionProps(props),
    ...resolveChecksProps(props),
    ...resolveCommentsProps(props),
  };
}

function useFirstOpenTrigger(
  identity: string,
  defaultOpen: boolean,
  onFirstOpen: (() => void) | undefined,
): (open: boolean) => void {
  const state = useRef({ identity, triggered: false, open: defaultOpen });

  useEffect(() => {
    if (state.current.identity !== identity) {
      state.current = {
        identity,
        triggered: false,
        open: state.current.open,
      };
    }
    if ((!defaultOpen && !state.current.open) || state.current.triggered)
      return;
    state.current.triggered = true;
    onFirstOpen?.();
  }, [defaultOpen, identity, onFirstOpen]);

  return (open) => {
    state.current.open = open;
    if (!open) return;
    if (state.current.identity !== identity) {
      state.current = { identity, triggered: false, open: true };
    }
    if (state.current.triggered) return;
    state.current.triggered = true;
    onFirstOpen?.();
  };
}

type IssueComment = Extract<
  PullRequestConversationItem,
  { kind: "issue_comment" }
>;

interface ThreadContext {
  identity: PullRequestDetail["identity"];
  expected: PullRequestMutationExpected | null;
  mutationTransport?: PullRequestMutationTransport;
  readTransport?: PullRequestTransport;
  onRefresh?: () => Promise<boolean> | boolean;
  onSendToAgent?: SendCommentToAgent;
  onShowInCode?: (thread: { path: string; providerNodeId: string }) => void;
}

interface ConversationRowProps {
  item: PullRequestConversationItem;
  canReply: boolean;
  prompting: boolean;
  onReply: (item: IssueComment) => void;
  onTogglePrompt: (item: IssueComment) => void;
  onPromptFix?: (item: IssueComment) => void;
  onSendToAgent?: SendCommentToAgent;
  thread: ThreadContext;
}

function IssueCommentActions({
  item,
  canReply,
  prompting,
  onReply,
  onTogglePrompt,
  onPromptFix,
  onSendToAgent,
}: {
  item: IssueComment;
  canReply: boolean;
  prompting: boolean;
  onReply: (item: IssueComment) => void;
  onTogglePrompt: (item: IssueComment) => void;
  onPromptFix?: (item: IssueComment) => void;
  onSendToAgent?: SendCommentToAgent;
}) {
  if (!canReply && !onPromptFix && !onSendToAgent) return null;

  return (
    <div className="mt-3 flex items-center gap-2">
      {onSendToAgent && (
        <Button
          type="button"
          variant="ghost"
          size="compact"
          className="text-xs text-ink"
          onClick={() => onSendToAgent(item)}
        >
          <Send size={12} aria-hidden />
          Send to agent
        </Button>
      )}
      {onPromptFix && (
        <Button
          type="button"
          variant="ghost"
          size="compact"
          className="text-xs text-muted"
          aria-expanded={prompting}
          onClick={() => onTogglePrompt(item)}
        >
          <ChevronDown
            size={13}
            aria-hidden
            className={cn(
              "transition-transform",
              prompting ? "rotate-0" : "-rotate-90",
            )}
          />
          Prompt to fix with AI
        </Button>
      )}
      {canReply && (
        <Button
          type="button"
          variant="ghost"
          size="compact"
          className="ml-auto text-xs text-muted"
          onClick={() => onReply(item)}
        >
          Reply
        </Button>
      )}
    </div>
  );
}

function PromptFixConfirmation({
  item,
  prompting,
  onPromptFix,
}: {
  item: IssueComment;
  prompting: boolean;
  onPromptFix?: (item: IssueComment) => void;
}) {
  if (!prompting || !onPromptFix) return null;

  return (
    <div className="mt-2 flex items-center gap-3 border-t border-border/40 pt-3">
      <p className="min-w-0 flex-1 text-xs text-muted">
        Start a Review task with this comment as context.
      </p>
      <Button
        type="button"
        variant="secondary"
        size="compact"
        className="text-xs"
        onClick={() => onPromptFix(item)}
      >
        Create task
      </Button>
    </div>
  );
}

function IssueCommentRow({
  item,
  canReply,
  prompting,
  onReply,
  onTogglePrompt,
  onPromptFix,
  onSendToAgent,
}: Omit<ConversationRowProps, "item" | "thread"> & { item: IssueComment }) {
  const author = item.author?.login ?? "Unknown actor";

  return (
    <article
      aria-label={`Comment from ${author}`}
      className="min-w-0 overflow-hidden rounded-lg bg-panel/45 px-4 py-4"
    >
      <header className="flex min-h-8 items-center gap-2 pb-3 text-xs text-muted">
        <ConversationAuthor author={item.author} />
        <time dateTime={item.createdAt} className="font-mono tabular-nums">
          {formatRelativeCompact(item.createdAt)}
        </time>
      </header>
      <div>
        <PullRequestCommentBody
          body={item.body}
          bodyHtml={item.bodyHtml}
          className={CONVERSATION_MARKDOWN_CLASS}
        />
      </div>
      <IssueCommentActions
        item={item}
        canReply={canReply}
        prompting={prompting}
        onReply={onReply}
        onTogglePrompt={onTogglePrompt}
        onPromptFix={onPromptFix}
        onSendToAgent={onSendToAgent}
      />
      <PromptFixConfirmation
        item={item}
        prompting={prompting}
        onPromptFix={onPromptFix}
      />
    </article>
  );
}

const ConversationRow = memo(function ConversationRow({ thread, ...props }: ConversationRowProps) {
  if (props.item.kind === "issue_comment") {
    return <IssueCommentRow {...props} item={props.item} />;
  }
  return <PullRequestReviewThread item={props.item} {...thread} />;
});

ConversationRow.displayName = "ConversationRow";

const ConversationList = memo(function ConversationList({
  comments,
  activePromptId,
  canReply,
  onReply,
  onTogglePrompt,
  onPromptFix,
  thread,
}: {
  comments: readonly PullRequestConversationItem[];
  activePromptId: string | null;
  canReply: boolean;
  onReply: (item: Extract<PullRequestConversationItem, { kind: "issue_comment" }>) => void;
  onTogglePrompt: (item: Extract<PullRequestConversationItem, { kind: "issue_comment" }>) => void;
  onPromptFix?: (item: Extract<PullRequestConversationItem, { kind: "issue_comment" }>) => void;
  thread: ThreadContext;
}) {
  return (
    <ResourceList
      items={comments}
      label="Loaded comments"
      estimateSize={208}
      getItemKey={(item) => item.providerNodeId}
      rowClassName="pb-4 last:pb-0"
      renderItem={(item) => (
        <ConversationRow
          item={item}
          canReply={
            canReply &&
            item.kind === "issue_comment" &&
            Boolean(item.author?.login)
          }
          prompting={item.providerNodeId === activePromptId}
          onReply={onReply}
          onTogglePrompt={onTogglePrompt}
          onPromptFix={item.kind === "issue_comment" ? onPromptFix : undefined}
          onSendToAgent={item.kind === "issue_comment" ? thread.onSendToAgent : undefined}
          thread={thread}
        />
      )}
    />
  );
});

ConversationList.displayName = "ConversationList";

/** Unresolved filter and Newest or Oldest sort. They have nothing to act on until a comment exists. */
function ConversationTools({
  view,
  onChange,
  isNarrow,
}: {
  view: ConversationView;
  onChange: (view: ConversationView) => void;
  isNarrow: boolean;
}) {
  return (
    <div className="flex items-center gap-1">
      <Button
        type="button"
        variant="ghost"
        size="compact"
        aria-pressed={view.unresolvedOnly}
        onClick={() => onChange({ ...view, unresolvedOnly: !view.unresolvedOnly })}
      >
        <ListFilter size={16} aria-hidden />
        Unresolved
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="compact"
        onClick={() => onChange({ ...view, order: view.order === "newest" ? "oldest" : "newest" })}
      >
        <ArrowDownUp size={16} aria-hidden />
        <span>
          {view.order === "newest" ? "Newest " : "Oldest "}
          {/* Narrow keeps the word for assistive technology and drops it from the line. */}
          <span className={isNarrow ? "sr-only" : undefined}>first</span>
        </span>
      </Button>
    </div>
  );
}

function CommentsResourceContent({
  comments,
  loading,
  loaded,
  boundedData,
  hasMore,
  onLoadMore,
  activePromptId,
  canReply,
  onReply,
  onTogglePrompt,
  onPromptFix,
  thread,
  view,
}: {
  comments: readonly PullRequestConversationItem[];
  loading: boolean;
  loaded: boolean;
  boundedData: PullRequestBoundedDataMarker | null;
  hasMore: boolean;
  onLoadMore: (() => void) | undefined;
  activePromptId: string | null;
  canReply: boolean;
  onReply: (item: IssueComment) => void;
  onTogglePrompt: (item: IssueComment) => void;
  onPromptFix?: (item: IssueComment) => void;
  thread: ThreadContext;
  view: ConversationView;
}) {
  const shown = useMemo(() => arrangeConversation(comments, view), [comments, view]);
  return (
    <>
      <ResourceListState
        loading={loading}
        loaded={loaded}
        itemCount={shown.length}
        loadingLabel="Loading comments"
        emptyLabel={comments.length > 0 ? "No unresolved comments" : "No comments yet."}
      >
        <ConversationList
          comments={shown}
          activePromptId={activePromptId}
          canReply={canReply}
          onReply={onReply}
          onTogglePrompt={onTogglePrompt}
          onPromptFix={onPromptFix}
          thread={thread}
        />
      </ResourceListState>
      <ResourceLoadContinuation
        boundedData={boundedData}
        subject="comments"
        hasMore={hasMore}
        loading={loading}
        onLoadMore={onLoadMore}
        loadingLabel="Loading comments"
        loadMoreLabel="Load more comments"
      />
    </>
  );
}

interface ActivePrompt {
  identityKey: string;
  providerNodeId: string;
}

/**
 * Reply hands the conversation to the docked comment box instead of opening a second one: it starts the draft
 * with the author's handle, unless the user already has text there, and asks the box to take focus.
 */
export function useStartReply(
  identityKey: string,
  identity: PullRequestDetail["identity"],
): (item: { author: { login: string } | null }) => void {
  return useCallback(
    (item: { author: { login: string } | null }): void => {
      const actor = item.author?.login;
      if (!actor) return;
      const mutationStore = usePullRequestMutationStore.getState();
      if (!mutationStore.commentDrafts[identityKey]?.trim()) {
        mutationStore.setCommentDraft(identity, `@${actor} `);
      }
      mutationStore.requestCommentFocus();
    },
    [identity, identityKey],
  );
}

function useActivePrompt(identityKey: string): {
  activePromptId: string | null;
  toggleActivePrompt: (item: IssueComment) => void;
  clearActivePrompt: () => void;
} {
  const [activePrompt, setActivePrompt] = useState<ActivePrompt | null>(null);
  const activePromptId =
    activePrompt?.identityKey === identityKey
      ? activePrompt.providerNodeId
      : null;
  const toggleActivePrompt = useCallback(
    (item: IssueComment): void => {
      setActivePrompt((current) =>
        current?.identityKey === identityKey &&
        current.providerNodeId === item.providerNodeId
          ? null
          : { identityKey, providerNodeId: item.providerNodeId },
      );
    },
    [identityKey],
  );
  const clearActivePrompt = useCallback((): void => setActivePrompt(null), []);

  return { activePromptId, toggleActivePrompt, clearActivePrompt };
}

function PullRequestSummaryComponent(props: PullRequestSummaryProps) {
  return <PullRequestSummaryContent {...resolvePullRequestSummaryProps(props)} />;
}

function PullRequestSummaryContent({
  detail,
  checks,
  comments,
  detailBoundedData,
  checksHasMore,
  commentsHasMore,
  checksBoundedData,
  commentsBoundedData,
  checksLoading,
  commentsLoading,
  checksLoaded,
  commentsLoaded,
  onLoadMoreChecks,
  onLoadMoreComments,
  onChecksFirstOpen,
  onCommentsFirstOpen,
  commentCapability,
  mutationTransport,
  readTransport,
  onRefresh,
  onPromptFix,
  onSendToAgent,
  onShowInCode,
  defaultChecksOpen,
  defaultCommentsOpen,
  checksJump,
  commentsJump,
  threadId,
  isNarrow,
}: ResolvedPullRequestSummaryProps) {
  const conversationCount = detail.commentCount + detail.reviewThreadCount;
  const [conversationView, setConversationView] = useState<ConversationView>(DEFAULT_CONVERSATION_VIEW);
  const identityKey = getPullRequestMutationIdentityKey(detail.identity);
  const { providerNodeId, state, readiness } = detail;
  const baseOid = detail.base.oid;
  const headOid = detail.head.oid;
  const expected = useMemo(
    () => buildPullRequestMutationExpected(providerNodeId, state, readiness, baseOid, headOid),
    [providerNodeId, state, readiness, baseOid, headOid],
  );
  const thread = useMemo<ThreadContext>(
    () => ({ identity: detail.identity, expected, mutationTransport, readTransport, onRefresh, onSendToAgent, onShowInCode }),
    [detail.identity, expected, mutationTransport, readTransport, onRefresh, onSendToAgent, onShowInCode],
  );
  const reviewTask = onSendToAgent ? undefined : onPromptFix;
  const startDockedReply = useStartReply(identityKey, detail.identity);
  const { activePromptId, toggleActivePrompt, clearActivePrompt } =
    useActivePrompt(identityKey);
  const canReply = commentCapability?.allowed === true && expected !== null;
  const startReply = useCallback((item: IssueComment): void => {
    clearActivePrompt();
    startDockedReply(item);
  }, [clearActivePrompt, startDockedReply]);
  const handleChecksOpenChange = useFirstOpenTrigger(
    `${detail.providerNodeId}:${detail.head.oid ?? "unknown"}:checks`,
    defaultChecksOpen,
    onChecksFirstOpen,
  );
  const handleCommentsOpenChange = useFirstOpenTrigger(
    `${detail.providerNodeId}:${detail.head.oid ?? "unknown"}:comments`,
    defaultCommentsOpen,
    onCommentsFirstOpen,
  );

  return (
    <section
      aria-label="Pull request summary"
      className={cn("flex min-w-0 w-full flex-col gap-1 pt-3 pb-6", isNarrow ? "px-4" : "px-6")}
    >
      <dl className="m-0 grid grid-cols-[10.4rem_minmax(0,1fr)] gap-y-1.5 text-caption">
        <PullRequestReviewers
          detail={detail}
          expected={expected}
          mutationTransport={mutationTransport}
          readTransport={readTransport}
          onRefresh={onRefresh}
        />
        <PullRequestLabels
          detail={detail}
          expected={expected}
          mutationTransport={mutationTransport}
          readTransport={readTransport}
          onRefresh={onRefresh}
        />
      </dl>
      <PullRequestDescription detail={detail} boundedData={detailBoundedData} />
      <PullRequestSummarySection
        label="Checks"
        ariaLabel={`Checks, ${checks.length} loaded of ${detail.checkCount}`}
        summary={checksFoldSummary(detail)}
        defaultOpen={defaultChecksOpen}
        onOpenChange={handleChecksOpenChange}
        jump={checksJump}
      >
        <PullRequestChecksContent
          counts={detail}
          checks={checks}
          loading={checksLoading}
          loaded={checksLoaded}
          boundedData={checksBoundedData}
          hasMore={checksHasMore}
          onLoadMore={onLoadMoreChecks}
          threadId={threadId}
        />
      </PullRequestSummarySection>
      <PullRequestSummarySection
        label="Comments"
        ariaLabel={`Comments, ${comments.length} loaded of ${conversationCount}`}
        count={conversationCount > 0 ? conversationCount : null}
        summary={conversationSummary(comments, conversationCount)}
        action={
          comments.length > 0 ? (
            <ConversationTools view={conversationView} onChange={setConversationView} isNarrow={isNarrow} />
          ) : null
        }
        defaultOpen={defaultCommentsOpen}
        onOpenChange={handleCommentsOpenChange}
        jump={commentsJump}
      >
        <CommentsResourceContent
          view={conversationView}
          comments={comments}
          loading={commentsLoading}
          loaded={commentsLoaded}
          boundedData={commentsBoundedData}
          hasMore={commentsHasMore}
          onLoadMore={onLoadMoreComments}
          activePromptId={activePromptId}
          canReply={canReply}
          onReply={startReply}
          onTogglePrompt={toggleActivePrompt}
          onPromptFix={reviewTask}
          thread={thread}
        />
      </PullRequestSummarySection>
    </section>
  );
}

/** Read-only orientation view for pull request detail, checks, and conversation. */
export const PullRequestSummary = memo(PullRequestSummaryComponent);

PullRequestSummary.displayName = "PullRequestSummary";
