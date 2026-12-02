import type { PullRequestBoundedDataMarker, PullRequestCapability, PullRequestCheck, PullRequestCheckState, PullRequestConversationItem, PullRequestDetail, PullRequestMutationExpected } from "@mcode/contracts/pull-requests";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArrowDownUp,
  ChevronDown,
  CircleCheck,
  CircleQuestionMark,
  CircleMinus,
  CircleX,
  ListFilter,
  MessageCircle,
  Send,
  type LucideIcon,
} from "lucide-react";
import { ErrorIcon } from "@/components/ui/icon-map";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Spinner } from "@/components/ui/spinner";
import { formatRelative } from "@/lib/format-relative";
import { cn } from "@/lib/utils";
import {
  getPullRequestMutationIdentityKey,
  usePullRequestMutationStore,
} from "@/features/pull-requests/state/pullRequestMutationStore";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import {
  arrangeConversation,
  conversationSummary,
  DEFAULT_CONVERSATION_VIEW,
  type ConversationView,
} from "../lib/pull-request-conversation-view";
import { ConversationAuthor } from "./ConversationAuthor";
import { PullRequestCommentBody } from "./PullRequestCommentBody";
import { PullRequestIssueCommentComposer } from "./PullRequestIssueCommentComposer";
import { buildPullRequestMutationExpected } from "./PullRequestMutationError";
import { PullRequestLabels } from "./PullRequestLabels";
import { PullRequestReviewers } from "./PullRequestReviewers";
import { PullRequestReviewThread } from "./PullRequestReviewThread";
import { RemoteMarkdown } from "./RemoteMarkdown";
import { CONVERSATION_MARKDOWN_CLASS } from "./remote-prose-class";
import type { SendCommentToAgent } from "./usePullRequestSendToAgent";

const RESOURCE_VIRTUALIZATION_THRESHOLD = 100;
const RESOURCE_OVERSCAN = 4;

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
  /** Optional mutation transport used by inline replies. */
  mutationTransport?: PullRequestMutationTransport;
  /** Optional read transport refreshed after an inline reply. */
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
}

/**
 * A pending request to reveal Checks. It is a flag the Summary clears once handled, not a counter, because
 * the request often arrives from another view: Summary then mounts with the request already made, and a
 * counter it had never seen change would be mistaken for an old one.
 */
export interface PullRequestChecksJump {
  readonly requested: boolean;
  readonly onHandled: () => void;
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
};

function resolveDescriptionProps(props: PullRequestSummaryProps) {
  return { detailBoundedData: props.detailBoundedData ?? null };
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

function titleCase(value: string): string {
  return value
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function checkVisual(state: PullRequestCheckState): {
  /** Null while the check runs, where the row renders the shared Spinner. */
  icon: LucideIcon | null;
  className: string;
} {
  if (state === "passing") {
    return {
      icon: CircleCheck,
      className: "text-[var(--diff-add-strong)]",
    };
  }
  if (state === "failing" || state === "cancelled") {
    return { icon: CircleX, className: "text-[var(--diff-remove-strong)]" };
  }
  if (state === "pending") {
    return { icon: null, className: "text-primary" };
  }
  if (state === "neutral" || state === "skipped") {
    return { icon: CircleMinus, className: "text-muted" };
  }
  return { icon: CircleQuestionMark, className: "text-muted" };
}

function boundedMessage(
  marker: PullRequestBoundedDataMarker,
  subject: "check records" | "comments",
): string {
  if (marker.reason === "record_limit") {
    return `Record limit reached. Additional ${subject} are not shown.`;
  }
  if (marker.reason === "byte_limit") {
    return `Data limit reached. Additional ${subject} are not shown.`;
  }
  return `Refresh limit reached. Additional ${subject} remain.`;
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

function BoundedDataNotice({
  marker,
  subject,
}: {
  marker: PullRequestBoundedDataMarker;
  subject: "check records" | "comments";
}) {
  return (
    <p
      role="status"
      data-bounded-reason={marker.reason}
      className="mt-2 flex items-start gap-2 bg-hover/30 px-2.5 py-2 text-xs text-muted"
    >
      <ErrorIcon
        size={13}
        aria-hidden
        className="mt-0.5 shrink-0 text-primary/80"
      />
      {boundedMessage(marker, subject)}
    </p>
  );
}

interface ResourceListProps<T> {
  items: readonly T[];
  label: string;
  estimateSize: number;
  getItemKey: (item: T) => string;
  rowClassName: string;
  listClassName?: string;
  renderItem: (item: T) => ReactNode;
}

function ResourceList<T>({
  items,
  label,
  estimateSize,
  getItemKey,
  rowClassName,
  listClassName,
  renderItem,
}: ResourceListProps<T>) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const virtualized = items.length > RESOURCE_VIRTUALIZATION_THRESHOLD;
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLLIElement>({
    count: virtualized ? items.length : 0,
    getScrollElement: () => viewportRef.current,
    estimateSize: () => estimateSize,
    getItemKey: (index) => {
      const item = items[index];
      return item ? getItemKey(item) : index;
    },
    overscan: RESOURCE_OVERSCAN,
    useFlushSync: false,
  });

  if (!virtualized) {
    return (
      <ul aria-label={label} className={cn("m-0 list-none p-0", listClassName)}>
        {items.map((item, index) => (
          <li
            key={getItemKey(item)}
            data-provider-node-id={getItemKey(item)}
            aria-posinset={index + 1}
            aria-setsize={items.length}
            className={rowClassName}
          >
            {renderItem(item)}
          </li>
        ))}
      </ul>
    );
  }

  return (
    <ScrollArea
      className="h-80 bg-background/20"
      viewportRef={viewportRef}
      viewportProps={{ "aria-label": `${label} viewport` }}
    >
      <ul
        aria-label={label}
        className="relative m-0 list-none p-0"
        style={{ height: virtualizer.getTotalSize() }}
      >
        {virtualizer.getVirtualItems().map((virtualItem) => {
          const item = items[virtualItem.index];
          if (!item) return null;
          const style: CSSProperties = {
            position: "absolute",
            left: 0,
            top: 0,
            width: "100%",
            transform: `translateY(${virtualItem.start}px)`,
          };
          return (
            <li
              key={virtualItem.key}
              ref={(element) => {
                if (element) virtualizer.measureElement(element);
              }}
              data-index={virtualItem.index}
              data-provider-node-id={getItemKey(item)}
              aria-posinset={virtualItem.index + 1}
              aria-setsize={items.length}
              className={rowClassName}
              style={style}
            >
              {renderItem(item)}
            </li>
          );
        })}
      </ul>
    </ScrollArea>
  );
}

const CheckRow = memo(function CheckRow({
  check,
}: {
  check: PullRequestCheck;
}) {
  const visual = checkVisual(check.state);
  const CheckIcon = visual.icon;

  return (
    <>
      {CheckIcon ? (
        <CheckIcon
          size={15}
          data-check-state={check.state}
          aria-hidden
          className={cn("shrink-0", visual.className)}
        />
      ) : (
        <Spinner size={16} data-check-state={check.state} className={visual.className} />
      )}
      <span className="min-w-0 flex-1 text-fade text-ink/90">
        {check.name}
      </span>
      {check.isRequired === true && (
        <Badge variant="ghost" size="compact" className="text-muted">
          Required
        </Badge>
      )}
      <span className="font-mono text-muted">
        {titleCase(check.state)}
      </span>
    </>
  );
});

CheckRow.displayName = "CheckRow";

const CheckList = memo(function CheckList({
  checks,
}: {
  checks: readonly PullRequestCheck[];
}) {
  return (
    <ResourceList
      items={checks}
      label="Loaded checks"
      estimateSize={40}
      getItemKey={(check) => check.providerNodeId}
      rowClassName="flex min-w-0 items-center gap-2.5 py-2 text-xs"
      renderItem={(check) => <CheckRow check={check} />}
    />
  );
});

CheckList.displayName = "CheckList";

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
  replying: boolean;
  prompting: boolean;
  onReply: (item: IssueComment) => void;
  onTogglePrompt: (item: IssueComment) => void;
  onPromptFix?: (item: IssueComment) => void;
  onSendToAgent?: SendCommentToAgent;
  thread: ThreadContext;
  replyComposer: ReactNode;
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
  replying,
  prompting,
  onReply,
  onTogglePrompt,
  onPromptFix,
  onSendToAgent,
  replyComposer,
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
          {formatRelative(item.createdAt)}
        </time>
      </header>
      <div>
        <PullRequestCommentBody
          body={item.body}
          bodyHtml={item.bodyHtml}
          className={CONVERSATION_MARKDOWN_CLASS}
        />
      </div>
      {!replying && (
        <IssueCommentActions
          item={item}
          canReply={canReply}
          prompting={prompting}
          onReply={onReply}
          onTogglePrompt={onTogglePrompt}
          onPromptFix={onPromptFix}
          onSendToAgent={onSendToAgent}
        />
      )}
      <PromptFixConfirmation
        item={item}
        prompting={prompting}
        onPromptFix={onPromptFix}
      />
      {replying ? replyComposer : null}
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
  activeReplyId,
  activePromptId,
  canReply,
  onReply,
  onTogglePrompt,
  onPromptFix,
  thread,
  replyComposer,
}: {
  comments: readonly PullRequestConversationItem[];
  activeReplyId: string | null;
  activePromptId: string | null;
  canReply: boolean;
  onReply: (item: Extract<PullRequestConversationItem, { kind: "issue_comment" }>) => void;
  onTogglePrompt: (item: Extract<PullRequestConversationItem, { kind: "issue_comment" }>) => void;
  onPromptFix?: (item: Extract<PullRequestConversationItem, { kind: "issue_comment" }>) => void;
  thread: ThreadContext;
  replyComposer: ReactNode;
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
          replying={item.providerNodeId === activeReplyId}
          prompting={item.providerNodeId === activePromptId}
          onReply={onReply}
          onTogglePrompt={onTogglePrompt}
          onPromptFix={item.kind === "issue_comment" ? onPromptFix : undefined}
          onSendToAgent={item.kind === "issue_comment" ? thread.onSendToAgent : undefined}
          thread={thread}
          replyComposer={replyComposer}
        />
      )}
    />
  );
});

ConversationList.displayName = "ConversationList";

function SummaryDescription({
  body,
  boundedData,
}: {
  body: string;
  boundedData: PullRequestBoundedDataMarker | null;
}) {
  return (
    <section aria-label="Description">
      {body ? (
        <RemoteMarkdown
          content={body}
          className="max-w-[72ch] [&_h1:first-child]:mt-0 [&_h2:first-child]:mt-0 [&_h3:first-child]:mt-0"
        />
      ) : (
        <p className="text-xs text-muted">No description</p>
      )}
      {boundedData && (
        <p
          role="status"
          data-bounded-reason={boundedData.reason}
          className="mt-2 flex items-start gap-2 bg-hover/30 px-2.5 py-2 text-xs text-muted"
        >
          <ErrorIcon
            size={13}
            aria-hidden
            className="mt-0.5 shrink-0 text-primary/80"
          />
          Description truncated at the remote data limit.
        </p>
      )}
    </section>
  );
}

function ResourceListState({
  loading,
  loaded,
  itemCount,
  loadingLabel,
  emptyLabel,
  children,
}: {
  loading: boolean;
  loaded: boolean;
  itemCount: number;
  loadingLabel: string;
  emptyLabel: string;
  children: ReactNode;
}) {
  if (loading && itemCount === 0) {
    return (
      <p
        role="status"
        className="flex items-center gap-2 py-3 text-xs text-muted"
      >
        <Spinner size={12} aria-hidden />
        {loadingLabel}
      </p>
    );
  }
  if (loaded && itemCount === 0) {
    return <p className="py-3 text-xs text-muted">{emptyLabel}</p>;
  }
  return children;
}

function ResourceLoadContinuation({
  boundedData,
  subject,
  hasMore,
  loading,
  onLoadMore,
  loadingLabel,
  loadMoreLabel,
}: {
  boundedData: PullRequestBoundedDataMarker | null;
  subject: "check records" | "comments";
  hasMore: boolean;
  loading: boolean;
  onLoadMore: (() => void) | undefined;
  loadingLabel: string;
  loadMoreLabel: string;
}) {
  if (boundedData) return <BoundedDataNotice marker={boundedData} subject={subject} />;
  if (!hasMore || !onLoadMore) return null;

  return (
    <Button
      type="button"
      variant="ghost"
      size="compact"
      className="mt-2 w-full text-xs text-muted"
      onClick={onLoadMore}
      disabled={loading}
    >
      {loading ? loadingLabel : loadMoreLabel}
    </Button>
  );
}

/** The count beside a section title. A Comments section with nothing in it shows none. */
function SectionCount({ label, totalCount }: { label: "Checks" | "Comments"; totalCount: number }) {
  if (label === "Comments" && totalCount === 0) return null;
  return (
    <Badge variant="ghost" size="compact" className={cn("text-muted", label === "Checks" && "ml-auto")}>
      {totalCount}
    </Badge>
  );
}

function PullRequestResourceSection({
  label,
  icon,
  loadedCount,
  totalCount,
  summary = null,
  defaultOpen,
  onOpenChange,
  jump,
  children,
}: {
  label: "Checks" | "Comments";
  icon: ReactNode;
  loadedCount: number;
  totalCount: number;
  /** One line shown while the section is folded; null shows none. A section with nothing in it shows no count. */
  summary?: string | null;
  defaultOpen: boolean;
  onOpenChange: (open: boolean) => void;
  jump?: PullRequestChecksJump;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const sectionRef = useRef<HTMLDivElement>(null);
  const jumpRequested = jump?.requested === true;
  const onJumpHandled = jump?.onHandled;
  // Open during render so the effect below scrolls to the section at its open height.
  if (jumpRequested && !open) setOpen(true);
  useEffect(() => {
    if (!jumpRequested) return;
    onOpenChange(true);
    sectionRef.current?.scrollIntoView?.({ block: "start" });
    onJumpHandled?.();
  }, [jumpRequested, onJumpHandled, onOpenChange]);

  return (
    <Collapsible
      ref={sectionRef}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        onOpenChange(next);
      }}
      className="border-t border-border/45"
    >
      <CollapsibleTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          className="group h-11 w-full justify-start rounded-none px-0 text-xs hover:bg-hover/15 aria-expanded:bg-transparent dark:hover:bg-hover/10 dark:aria-expanded:bg-transparent"
          aria-label={`${label}, ${loadedCount} loaded of ${totalCount}`}
        >
          {icon}
          <span>{label}</span>
          <SectionCount label={label} totalCount={totalCount} />
          <span className={cn("flex items-center gap-2", label === "Comments" && "ml-auto")}>
            {!open && summary ? <span className="text-muted">{summary}</span> : null}
            <ChevronDown
              size={13}
              aria-hidden
              className="text-muted transition-transform group-data-[state=open]:rotate-180"
            />
          </span>
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="pb-1">{children}</CollapsibleContent>
    </Collapsible>
  );
}

function ChecksResourceContent({
  checks,
  loading,
  loaded,
  boundedData,
  hasMore,
  onLoadMore,
}: {
  checks: readonly PullRequestCheck[];
  loading: boolean;
  loaded: boolean;
  boundedData: PullRequestBoundedDataMarker | null;
  hasMore: boolean;
  onLoadMore: (() => void) | undefined;
}) {
  return (
    <>
      <ResourceListState
        loading={loading}
        loaded={loaded}
        itemCount={checks.length}
        loadingLabel="Loading checks"
        emptyLabel="No checks reported."
      >
        <CheckList checks={checks} />
      </ResourceListState>
      <ResourceLoadContinuation
        boundedData={boundedData}
        subject="check records"
        hasMore={hasMore}
        loading={loading}
        onLoadMore={onLoadMore}
        loadingLabel="Loading checks"
        loadMoreLabel="Load more checks"
      />
    </>
  );
}

/** Unresolved filter and Newest or Oldest sort. They have nothing to act on until a comment exists. */
function ConversationTools({
  view,
  onChange,
}: {
  view: ConversationView;
  onChange: (view: ConversationView) => void;
}) {
  return (
    <div className="flex items-center justify-end gap-1 pb-2">
      <Button
        type="button"
        variant="ghost"
        size="compact"
        className="text-xs text-muted aria-pressed:text-ink"
        aria-pressed={view.unresolvedOnly}
        onClick={() => onChange({ ...view, unresolvedOnly: !view.unresolvedOnly })}
      >
        <ListFilter size={12} aria-hidden />
        Unresolved
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="compact"
        className="text-xs text-muted"
        onClick={() => onChange({ ...view, order: view.order === "newest" ? "oldest" : "newest" })}
      >
        <ArrowDownUp size={12} aria-hidden />
        {view.order === "newest" ? "Newest first" : "Oldest first"}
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
  activeReplyId,
  activePromptId,
  canReply,
  onReply,
  onTogglePrompt,
  onPromptFix,
  thread,
  replyComposer,
}: {
  comments: readonly PullRequestConversationItem[];
  loading: boolean;
  loaded: boolean;
  boundedData: PullRequestBoundedDataMarker | null;
  hasMore: boolean;
  onLoadMore: (() => void) | undefined;
  activeReplyId: string | null;
  activePromptId: string | null;
  canReply: boolean;
  onReply: (item: IssueComment) => void;
  onTogglePrompt: (item: IssueComment) => void;
  onPromptFix?: (item: IssueComment) => void;
  thread: ThreadContext;
  replyComposer: ReactNode;
}) {
  const [view, setView] = useState<ConversationView>(DEFAULT_CONVERSATION_VIEW);
  const shown = useMemo(() => arrangeConversation(comments, view), [comments, view]);
  return (
    <>
      {comments.length > 0 ? <ConversationTools view={view} onChange={setView} /> : null}
      <ResourceListState
        loading={loading}
        loaded={loaded}
        itemCount={shown.length}
        loadingLabel="Loading comments"
        emptyLabel={comments.length > 0 ? "No unresolved comments" : "No comments yet."}
      >
        <ConversationList
          comments={shown}
          activeReplyId={activeReplyId}
          activePromptId={activePromptId}
          canReply={canReply}
          onReply={onReply}
          onTogglePrompt={onTogglePrompt}
          onPromptFix={onPromptFix}
          thread={thread}
          replyComposer={replyComposer}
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

interface ActiveReply {
  identityKey: string;
  providerNodeId: string;
  actor: string;
}

interface ActivePrompt {
  identityKey: string;
  providerNodeId: string;
}

function useActiveReply(
  identityKey: string,
  identity: PullRequestDetail["identity"],
): {
  activeReply: ActiveReply | null;
  activeReplyId: string | null;
  startReply: (item: IssueComment) => void;
  clearActiveReply: () => void;
} {
  const [storedActiveReply, setActiveReply] = useState<ActiveReply | null>(
    null,
  );
  const activeReply =
    storedActiveReply?.identityKey === identityKey ? storedActiveReply : null;
  const activeReplyId = activeReply?.providerNodeId ?? null;
  const startReply = useCallback(
    (item: IssueComment): void => {
      const actor = item.author?.login;
      if (!actor) return;
      const mutationStore = usePullRequestMutationStore.getState();
      if (!mutationStore.commentDrafts[identityKey]?.trim()) {
        mutationStore.setCommentDraft(identity, `@${actor} `);
      }
      setActiveReply({
        identityKey,
        providerNodeId: item.providerNodeId,
        actor,
      });
    },
    [identity, identityKey],
  );
  const clearActiveReply = useCallback((): void => setActiveReply(null), []);

  return { activeReply, activeReplyId, startReply, clearActiveReply };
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

function useReplyComposer({
  activeReply,
  identity,
  expected,
  capability,
  mutationTransport,
  readTransport,
  onRefresh,
  onCancel,
}: {
  activeReply: ActiveReply | null;
  identity: PullRequestDetail["identity"];
  expected: PullRequestMutationExpected | null;
  capability: PullRequestCapability | null | undefined;
  mutationTransport: PullRequestMutationTransport | undefined;
  readTransport: PullRequestTransport | undefined;
  onRefresh: (() => Promise<boolean> | boolean) | undefined;
  onCancel: () => void;
}): ReactNode {
  return useMemo(() => {
    if (!activeReply) return null;
    return (
      <PullRequestIssueCommentComposer
        identity={identity}
        expected={expected}
        capability={capability}
        mutationTransport={mutationTransport}
        readTransport={readTransport}
        onRefresh={onRefresh}
        variant="reply"
        replyTo={activeReply.actor}
        onCancel={onCancel}
        onPosted={onCancel}
      />
    );
  }, [
    activeReply,
    capability,
    expected,
    identity,
    mutationTransport,
    onCancel,
    onRefresh,
    readTransport,
  ]);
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
}: ResolvedPullRequestSummaryProps) {
  const conversationCount = detail.commentCount + detail.reviewThreadCount;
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
  const { activeReply, activeReplyId, startReply: startActiveReply, clearActiveReply } =
    useActiveReply(identityKey, detail.identity);
  const { activePromptId, toggleActivePrompt, clearActivePrompt } =
    useActivePrompt(identityKey);
  const canReply = commentCapability?.allowed === true && expected !== null;
  const startReply = useCallback((item: IssueComment): void => {
    clearActivePrompt();
    startActiveReply(item);
  }, [clearActivePrompt, startActiveReply]);
  const togglePrompt = useCallback(
    (item: IssueComment): void => {
      clearActiveReply();
      toggleActivePrompt(item);
    },
    [clearActiveReply, toggleActivePrompt],
  );
  const replyComposer = useReplyComposer({
    activeReply,
    identity: detail.identity,
    expected,
    capability: commentCapability,
    mutationTransport,
    readTransport,
    onRefresh,
    onCancel: clearActiveReply,
  });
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
      className="mx-auto min-w-0 w-full max-w-5xl space-y-10 px-4 pb-12 sm:px-6"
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
      <SummaryDescription body={detail.body} boundedData={detailBoundedData} />
      <PullRequestResourceSection
        label="Checks"
        icon={null}
        loadedCount={checks.length}
        totalCount={detail.checkCount}
        defaultOpen={defaultChecksOpen}
        onOpenChange={handleChecksOpenChange}
        jump={checksJump}
      >
        <ChecksResourceContent
          checks={checks}
          loading={checksLoading}
          loaded={checksLoaded}
          boundedData={checksBoundedData}
          hasMore={checksHasMore}
          onLoadMore={onLoadMoreChecks}
        />
      </PullRequestResourceSection>
      <PullRequestResourceSection
        label="Comments"
        icon={<MessageCircle size={13} aria-hidden className="text-muted" />}
        loadedCount={comments.length}
        totalCount={conversationCount}
        summary={conversationSummary(comments, conversationCount)}
        defaultOpen={defaultCommentsOpen}
        onOpenChange={handleCommentsOpenChange}
      >
        <CommentsResourceContent
          comments={comments}
          loading={commentsLoading}
          loaded={commentsLoaded}
          boundedData={commentsBoundedData}
          hasMore={commentsHasMore}
          onLoadMore={onLoadMoreComments}
          activeReplyId={activeReplyId}
          activePromptId={activePromptId}
          canReply={canReply}
          onReply={startReply}
          onTogglePrompt={togglePrompt}
          onPromptFix={reviewTask}
          thread={thread}
          replyComposer={replyComposer}
        />
      </PullRequestResourceSection>
    </section>
  );
}

/** Read-only orientation view for pull request detail, checks, and conversation. */
export const PullRequestSummary = memo(PullRequestSummaryComponent);

PullRequestSummary.displayName = "PullRequestSummary";
