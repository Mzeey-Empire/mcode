import type {
  PullRequestConversationItem,
  PullRequestIdentity,
  PullRequestMutationExpected,
} from "@mcode/contracts/pull-requests";
import { Check, ChevronDown, ChevronRight, FileCode, Send } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { formatRelativeCompact } from "@/lib/format-relative";
import { cn } from "@/lib/utils";
import { usePullRequestMutationStore } from "@/features/pull-requests/state/pullRequestMutationStore";
import type { PullRequestMutationTransport } from "@/transport/pull-request-mutations";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { ConversationAuthor } from "./ConversationAuthor";
import { splitCommentSuggestions } from "@/features/pull-requests/lib/pull-request-suggestions";
import { PullRequestCommentBody } from "./PullRequestCommentBody";
import { PullRequestMutationError } from "./PullRequestMutationError";
import { PullRequestSuggestedChange } from "./PullRequestSuggestedChange";
import { PullRequestThreadReplyCapsule } from "./PullRequestThreadReplyCapsule";
import { CONVERSATION_MARKDOWN_CLASS } from "./remote-prose-class";
import { useThreadMutationLane, type ThreadMutationLane } from "./useThreadMutationLane";

type ReviewThread = Extract<PullRequestConversationItem, { kind: "review_thread" }>;

/** Props for one review thread in the Summary conversation. */
export interface PullRequestReviewThreadProps {
  item: ReviewThread;
  identity: PullRequestIdentity;
  expected: PullRequestMutationExpected | null;
  mutationTransport?: PullRequestMutationTransport;
  readTransport?: PullRequestTransport;
  onRefresh?: () => Promise<boolean> | boolean;
  /** Present only beside a thread: appends the quoted thread to that thread's draft. */
  onSendToAgent?: (item: ReviewThread) => void;
  /** Present where the discussion has a place in the diff: the location becomes a jump to that line in Code. */
  onShowInCode?: (thread: { path: string; providerNodeId: string }) => void;
  /** Draws the thread in a bordered box, the way it sits under its line in the Code diff. */
  boxed?: boolean;
  /**
   * Set where the diff is on screen. A comment with a suggested change then draws it as removed and added lines;
   * `removedLines` are the lines the thread sits on, or null when the diff cannot supply them.
   */
  suggestions?: { removedLines: readonly string[] | null };
}

function threadLocation(item: ReviewThread): string {
  return `${item.path}${item.line === null ? "" : `:${item.line}`}`;
}

function fileName(path: string): string {
  return path.split("/").pop() ?? path;
}

/**
 * One review thread. A resolved thread folds to a single line naming who resolved it and the file; opening it
 * shows the whole discussion and the way to unresolve it. An open thread offers Send to agent, Reply, and Resolve.
 */
export function PullRequestReviewThread(props: PullRequestReviewThreadProps) {
  const [expanded, setExpanded] = useState(false);
  const { item } = props;
  if (item.isResolved && !expanded) {
    return <ResolvedThreadLine item={item} boxed={props.boxed} onExpand={() => setExpanded(true)} />;
  }
  return (
    <ThreadCard
      {...props}
      folded={item.isResolved ? () => setExpanded(false) : undefined}
    />
  );
}

function ResolvedThreadLine({
  item,
  boxed,
  onExpand,
}: {
  item: ReviewThread;
  boxed?: boolean;
  onExpand: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={false}
      aria-label={`Resolved thread on ${threadLocation(item)}, show`}
      onClick={onExpand}
      data-provider-node-id={item.providerNodeId}
      className={cn(
        "flex min-h-10 w-full min-w-0 items-center gap-2 px-1 text-left text-xs text-muted transition-colors hover:text-ink",
        boxed ? "rounded-lg border border-border bg-background px-3" : "border-b border-border/40",
      )}
    >
      <Check size={12} aria-hidden className="shrink-0" />
      <span>Resolved</span>
      {item.resolvedBy ? <ConversationAuthor author={item.resolvedBy} className="font-normal text-ink/90" /> : null}
      <span className="min-w-0 flex-1 text-fade font-mono">{fileName(item.path)}</span>
      <ChevronRight size={12} aria-hidden className="shrink-0" />
    </button>
  );
}

function ThreadCard({
  item,
  identity,
  expected,
  mutationTransport,
  readTransport,
  onRefresh,
  onSendToAgent,
  onShowInCode,
  boxed,
  suggestions,
  folded,
}: PullRequestReviewThreadProps & { folded?: () => void }) {
  const [replying, setReplying] = useState(false);
  const location = threadLocation(item);
  const shared = { identity, expected, threadId: item.providerNodeId, mutationTransport, readTransport, onRefresh };
  const resolution = useThreadMutationLane({ ...shared, effect: "threadResolution" });
  const canResolve = item.isResolved ? item.viewerCanUnresolve === true : item.viewerCanResolve === true;
  const canReply = item.viewerCanReply === true && expected !== null;

  const toggleResolved = (): void => {
    if (!expected || !resolution.ready) return;
    void usePullRequestMutationStore.getState().setThreadResolved(
      { identity, expected, threadProviderNodeId: item.providerNodeId, resolved: !item.isResolved },
      { mutationTransport, readTransport },
    );
  };

  return (
    <article
      aria-label={`Review thread on ${location}`}
      data-provider-node-id={item.providerNodeId}
      className={cn(
        "min-w-0 overflow-hidden rounded-lg px-4 py-4",
        boxed ? "border border-border bg-background" : "bg-panel/45",
      )}
    >
      <ThreadHeader
        item={item}
        location={location}
        onFold={folded}
        onShowInCode={onShowInCode ? () => onShowInCode(item) : undefined}
      />
      <ThreadComments item={item} suggestions={suggestions} />
      <ThreadActions
        resolved={item.isResolved}
        onSendToAgent={onSendToAgent ? () => onSendToAgent(item) : undefined}
        onReply={canReply && !replying ? () => setReplying(true) : undefined}
        onToggleResolved={canResolve ? toggleResolved : undefined}
        resolution={resolution}
      />
      <ThreadResolutionError resolution={resolution} />
      {replying ? (
        <PullRequestThreadReplyCapsule {...shared} location={location} onClose={() => setReplying(false)} />
      ) : null}
    </article>
  );
}

function ThreadResolutionError({ resolution }: { resolution: ThreadMutationLane }) {
  if (!resolution.error) return null;
  return (
    <div className="mt-3">
      <PullRequestMutationError
        error={resolution.error}
        busy={resolution.submitting}
        onRetry={() => void resolution.retry()}
        onRefresh={() => void resolution.refresh()}
      />
    </div>
  );
}

function ThreadPath({ item }: { item: ReviewThread }) {
  const name = fileName(item.path);
  const folder = item.path.slice(0, item.path.length - name.length);
  return <>
    <span className="min-w-0 shrink-[1000] text-fade">{folder}</span>
    <span className="min-w-0 text-fade">{name}{item.line === null ? "" : `:${item.line}`}</span>
  </>;
}

function ThreadHeader({
  item,
  location,
  onFold,
  onShowInCode,
}: {
  item: ReviewThread;
  location: string;
  onFold?: () => void;
  onShowInCode?: () => void;
}) {
  return (
    <header className="flex min-h-8 min-w-0 items-center gap-2 pb-1 text-xs">
      {onShowInCode ? (
        <Button
          type="button"
          variant="ghost"
          size="compact"
          className="h-7 min-w-0 flex-1 justify-start gap-1.5 px-1.5 font-mono text-xs text-ink/85"
          aria-label={`Show ${location} in Code`}
          onClick={onShowInCode}
        >
          <FileCode size={12} aria-hidden className="shrink-0 text-muted" />
          <ThreadPath item={item} />
        </Button>
      ) : (
        <span className="flex min-w-0 flex-1 font-mono text-ink/85"><ThreadPath item={item} /></span>
      )}
      <Badge variant="ghost" size="compact" className="shrink-0 text-muted">
        {item.isResolved ? "Resolved" : "Unresolved"}
      </Badge>
      {item.isOutdated && (
        <Badge variant="ghost" size="compact" className="text-muted">
          Outdated
        </Badge>
      )}
      {onFold ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-compact"
          className="ml-auto text-muted"
          aria-label="Fold resolved thread"
          onClick={onFold}
        >
          <ChevronDown size={13} aria-hidden />
        </Button>
      ) : null}
    </header>
  );
}

/** Quiet text actions under a thread. An action the viewer cannot take is left out, not disabled. */
function ThreadActions({
  resolved,
  onSendToAgent,
  onReply,
  onToggleResolved,
  resolution,
}: {
  resolved: boolean;
  onSendToAgent?: () => void;
  onReply?: () => void;
  onToggleResolved?: () => void;
  resolution: ThreadMutationLane;
}) {
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1">
      {onSendToAgent ? (
        <Button type="button" variant="ghost" size="compact" className="text-xs text-ink" onClick={onSendToAgent}>
          <Send size={12} aria-hidden />
          Send to agent
        </Button>
      ) : null}
      {onReply ? (
        <Button type="button" variant="ghost" size="compact" className="text-xs text-muted" onClick={onReply}>
          Reply
        </Button>
      ) : null}
      {onToggleResolved ? (
        <Button
          type="button"
          variant="ghost"
          size="compact"
          className="text-xs text-muted"
          disabled={!resolution.ready}
          onClick={onToggleResolved}
        >
          {resolution.submitting ? <Spinner size={12} aria-hidden /> : <Check size={12} aria-hidden />}
          {resolved ? "Unresolve" : "Resolve"}
        </Button>
      ) : null}
    </div>
  );
}

function ThreadComments({
  item,
  suggestions,
}: {
  item: ReviewThread;
  suggestions?: PullRequestReviewThreadProps["suggestions"];
}) {
  return (
    <>
      <div className="divide-y divide-border/40">
        {item.comments.map((comment) => (
          <section key={comment.providerNodeId} className="py-4 first:pt-0">
            <div className="flex items-center gap-2 text-xs text-muted">
              <ConversationAuthor author={comment.author} />
              <time dateTime={comment.createdAt} className="font-mono tabular-nums">
                {formatRelativeCompact(comment.createdAt)}
              </time>
            </div>
            <CommentContent
              body={comment.body}
              bodyHtml={comment.bodyHtml}
              removedLines={suggestions ? suggestions.removedLines : undefined}
            />
          </section>
        ))}
      </div>
      {item.totalCount > item.comments.length && (
        <p className="border-t border-border/40 pt-3 font-mono text-xs text-muted">
          Showing {item.comments.length} of {item.totalCount} thread comments.
        </p>
      )}
    </>
  );
}

/**
 * A comment's text. Where the diff is on screen (`removedLines` set), a suggested change is drawn from the Markdown
 * source as removed and added lines, since GitHub's rendered form of it carries an Apply button.
 */
function CommentContent({
  body,
  bodyHtml,
  removedLines,
}: {
  body: string;
  bodyHtml?: string | null;
  removedLines: readonly string[] | null | undefined;
}) {
  const proseClass = cn("mt-1", CONVERSATION_MARKDOWN_CLASS);
  const segments = removedLines === undefined ? null : splitCommentSuggestions(body);
  if (!segments || !segments.some((segment) => segment.kind === "suggestion")) {
    return <PullRequestCommentBody body={body} bodyHtml={bodyHtml} className={proseClass} />;
  }
  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === "text" ? (
          <PullRequestCommentBody key={index} body={segment.text} className={proseClass} />
        ) : (
          <PullRequestSuggestedChange key={index} removed={removedLines ?? null} added={segment.lines} />
        ),
      )}
    </>
  );
}
