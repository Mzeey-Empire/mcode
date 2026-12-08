import type { PullRequestReviewerTarget, PullRequestTimelineItem } from "@mcode/contracts/pull-requests";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleDot,
  CircleX,
  Clock,
  ExternalLink,
  EyeOff,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  MessageCircle,
} from "lucide-react";
import { memo, type CSSProperties, type ReactNode } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { formatRelativeCompact } from "@/lib/format-relative";
import { cn } from "@/lib/utils";
import {
  githubCompareUrl,
  isMinorEvent,
  minorEventsLabel,
  type PullRequestHiddenComment,
  type PullRequestMinorEvent,
  type PullRequestTimelineRow,
  timelineRowsEqual,
} from "../lib/pull-request-timeline-view";
import { PullRequestCommentBody } from "./PullRequestCommentBody";
import { safePullRequestHttpUrl } from "./safePullRequestHttpUrl";

/** The repository a Timeline belongs to, used to open GitHub's comparison for a force-push. */
export interface PullRequestTimelineRepository {
  owner: string;
  name: string;
}

/** Opens a line comment's thread in Code. */
export type ShowTimelineThreadInCode = (thread: { path: string; providerNodeId: string }) => void;

/** What a row needs from its Timeline beyond its own data. */
export interface TimelineRowContext {
  repository?: PullRequestTimelineRepository;
  onShowInCode?: ShowTimelineThreadInCode;
  onReply?: (item: ItemOfKind<"issue_comment">) => void;
}

type ItemOfKind<Kind extends PullRequestTimelineItem["kind"]> = Extract<PullRequestTimelineItem, { kind: Kind }>;

const LINE_CLASS = "flex min-h-9 items-center gap-2.5 text-compact text-muted";
const BLOCK_INDENT = "ml-6.5";
const ICON = "size-3.5";

function reviewerLabel(target: PullRequestReviewerTarget): string {
  return target.kind === "user" ? target.actor.login : `${target.organization}/${target.slug}`;
}

function Ink({ children }: { children: ReactNode }) {
  return <span className="text-ink">{children}</span>;
}

function Hash({ oid }: { oid: string }) {
  return <span className="font-mono text-xs text-ink">{oid.slice(0, 7)}</span>;
}

function Lane({ children }: { children?: ReactNode }) {
  return (
    <span aria-hidden className="grid w-4 shrink-0 place-items-center">
      {children}
    </span>
  );
}

function When({ at, url }: { at: string; url: string | null }) {
  const href = url ? safePullRequestHttpUrl(url) : null;
  const time = <time dateTime={at}>{formatRelativeCompact(at)}</time>;
  return (
    <span className="ml-auto shrink-0 pl-3 text-xs text-muted">
      {href ? (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="rounded-sm hover:text-ink hover:underline hover:underline-offset-2 focus-visible:outline-2 focus-visible:outline-focus"
        >
          {time}
        </a>
      ) : (
        time
      )}
    </span>
  );
}

function Line({
  icon,
  at,
  url,
  children,
  action,
}: {
  icon: ReactNode;
  at: string;
  url: string | null;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className={LINE_CLASS}>
      <Lane>{icon}</Lane>
      <span className="text-fade">{children}</span>
      {action}
      <When at={at} url={url} />
    </div>
  );
}

function CodeFileLink({
  path,
  threadId,
  onShowInCode,
}: {
  path: string;
  threadId: string;
  onShowInCode?: ShowTimelineThreadInCode;
}) {
  const name = path.split("/").at(-1) ?? path;
  if (!onShowInCode) return <span className="font-mono text-xs text-file-reference">{name}</span>;
  return (
    <button
      type="button"
      aria-label={`Open ${path} in Code`}
      className="rounded-sm font-mono text-xs text-file-reference hover:underline hover:underline-offset-4 focus-visible:outline-2 focus-visible:outline-focus"
      onClick={() => onShowInCode({ path, providerNodeId: threadId })}
    >
      {name}
    </button>
  );
}

function describeMinorEvent(event: PullRequestMinorEvent): ReactNode {
  switch (event.kind) {
    case "labeled":
      return (
        <>
          added the <LabelChip>{event.label}</LabelChip> label
        </>
      );
    case "unlabeled":
      return (
        <>
          removed the <LabelChip>{event.label}</LabelChip> label
        </>
      );
    case "renamed":
      return (
        <>
          changed the title from <Ink>{event.previousTitle}</Ink> to <Ink>{event.currentTitle}</Ink>
        </>
      );
    case "review_requested":
      return (
        <>
          requested review from <Ink>{reviewerLabel(event.reviewer)}</Ink>
        </>
      );
    case "review_request_removed":
      return (
        <>
          removed the review request for <Ink>{reviewerLabel(event.reviewer)}</Ink>
        </>
      );
  }
}

function LabelChip({ children }: { children: ReactNode }) {
  return <span className="rounded-sm bg-hover px-1.5 text-xs text-ink">{children}</span>;
}

function Author({ item }: { item: PullRequestTimelineItem }) {
  return <Ink>{item.actor?.login ?? "Someone"}</Ink>;
}

function CompareLink({ href }: { href: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Compare on GitHub"
      className={cn(buttonVariants({ variant: "ghost", size: "compact" }), "ml-1 text-compact font-normal text-muted hover:text-ink")}
    >
      Compare
      <ExternalLink aria-hidden className="size-3" />
    </a>
  );
}

function ForcePushLine({
  item,
  repository,
}: {
  item: ItemOfKind<"force_push">;
  repository?: PullRequestTimelineRepository;
}) {
  const { beforeOid, afterOid } = item;
  const compare = repository ? githubCompareUrl(repository, beforeOid, afterOid) : null;
  return (
    <Line
      icon={<GitCommitHorizontal aria-hidden className={ICON} />}
      at={item.occurredAt}
      url={null}
      action={compare ? <CompareLink href={compare} /> : undefined}
    >
      <Author item={item} />{" "}
      {beforeOid && afterOid ? (
        <>
          force-pushed from <Hash oid={beforeOid} /> to <Hash oid={afterOid} />
        </>
      ) : (
        "force-pushed"
      )}
    </Line>
  );
}

function reviewVerb(state: ItemOfKind<"review">["state"]): string {
  switch (state) {
    case "approved":
      return "approved";
    case "changes_requested":
      return "requested changes";
    case "dismissed":
      return "had a review dismissed";
    case "pending":
      return "started a review";
    case "requested":
    case "commented":
      return "reviewed";
  }
}

function reviewIcon(state: ItemOfKind<"review">["state"]): ReactNode {
  if (state === "approved") return <Check aria-hidden className={cn(ICON, "text-success")} />;
  if (state === "changes_requested") return <CircleX aria-hidden className={cn(ICON, "text-error")} />;
  return <MessageCircle aria-hidden className={ICON} />;
}

function CommentBlock({ children }: { children: ReactNode }) {
  return (
    <div className={cn("mb-2 mt-1", BLOCK_INDENT)}>
      <div className="min-w-0 rounded-lg border border-border px-3 py-2.5">{children}</div>
    </div>
  );
}

function checksText(item: ItemOfKind<"checks">): ReactNode {
  const subject = item.count === 1 && item.name ? item.name : `${item.count} checks`;
  return (
    <>
      <Ink>{subject}</Ink> {item.outcome}
    </>
  );
}

type LifecycleItem = ItemOfKind<"opened" | "closed" | "reopened" | "readiness" | "merged">;

function isLifecycleItem(item: PullRequestTimelineItem): item is LifecycleItem {
  return (
    item.kind === "opened" ||
    item.kind === "closed" ||
    item.kind === "reopened" ||
    item.kind === "readiness" ||
    item.kind === "merged"
  );
}

function lifecycleIcon(item: LifecycleItem): ReactNode {
  switch (item.kind) {
    case "opened":
    case "reopened":
      return <GitPullRequest aria-hidden className={ICON} />;
    case "closed":
      return <CircleX aria-hidden className={ICON} />;
    case "readiness":
      return <CircleDot aria-hidden className={ICON} />;
    case "merged":
      return <GitMerge aria-hidden className={cn(ICON, "text-pr-merged")} />;
  }
}

function lifecycleText(item: LifecycleItem): ReactNode {
  switch (item.kind) {
    case "opened":
      return "opened this pull request";
    case "closed":
      return "closed this pull request";
    case "reopened":
      return "reopened this pull request";
    case "readiness":
      return item.readiness === "ready" ? "marked this ready for review" : "converted this to a draft";
    case "merged":
      return item.refName ? (
        <>
          merged into <span className="font-mono text-xs text-ink">{item.refName}</span>
        </>
      ) : (
        "merged this pull request"
      );
  }
}

function LifecycleLine({ item }: { item: LifecycleItem }) {
  return (
    <Line icon={lifecycleIcon(item)} at={item.occurredAt} url={item.url}>
      <Author item={item} /> {lifecycleText(item)}
    </Line>
  );
}

function MinorEventLine({ item }: { item: PullRequestMinorEvent }) {
  return (
    <Line icon={<CircleDot aria-hidden className={ICON} />} at={item.occurredAt} url={item.url}>
      <Author item={item} /> {describeMinorEvent(item)}
    </Line>
  );
}

function ReviewLine({ item }: { item: ItemOfKind<"review"> }) {
  return (
    <>
      <Line icon={reviewIcon(item.state)} at={item.occurredAt} url={item.url}>
        <Author item={item} /> {reviewVerb(item.state)}
      </Line>
      {item.body.trim() ? (
        <CommentBlock>
          <PullRequestCommentBody body={item.body} />
        </CommentBlock>
      ) : null}
    </>
  );
}

function CommentLine({ item, onReply }: { item: ItemOfKind<"issue_comment">; onReply?: TimelineRowContext["onReply"] }) {
  return (
    <>
      <Line icon={<MessageCircle aria-hidden className={ICON} />} at={item.occurredAt} url={item.url}>
        <Author item={item} /> commented
      </Line>
      <CommentBlock>
        <PullRequestCommentBody body={item.body} bodyHtml={item.bodyHtml} />
        {onReply && item.actor ? <Button type="button" variant="ghost" size="compact" className="mt-1 text-muted" onClick={() => onReply(item)}>Reply</Button> : null}
      </CommentBlock>
    </>
  );
}

function ChecksLine({ item }: { item: ItemOfKind<"checks"> }) {
  const icon =
    item.outcome === "failed" ? (
      <CircleX aria-hidden className={cn(ICON, "text-error")} />
    ) : (
      <Clock aria-hidden className={ICON} />
    );
  return (
    <Line icon={icon} at={item.occurredAt} url={item.url}>
      {checksText(item)}
    </Line>
  );
}

function ItemLine({ item, context }: { item: PullRequestTimelineItem; context: TimelineRowContext }) {
  if (isLifecycleItem(item)) return <LifecycleLine item={item} />;
  if (isMinorEvent(item)) return <MinorEventLine item={item} />;
  switch (item.kind) {
    case "commit":
      return (
        <Line icon={<GitCommitHorizontal aria-hidden className={ICON} />} at={item.occurredAt} url={item.url}>
          <Author item={item} /> pushed <Hash oid={item.oid} />
        </Line>
      );
    case "force_push":
      return <ForcePushLine item={item} repository={context.repository} />;
    case "review":
      return <ReviewLine item={item} />;
    case "issue_comment":
      return <CommentLine item={item} onReply={context.onReply} />;
    case "review_thread":
      return <ThreadLine item={item} context={context} />;
    case "checks":
      return <ChecksLine item={item} />;
  }
}

function threadAuthor(item: ItemOfKind<"review_thread">): ReactNode {
  return <Ink>{item.comments[0]?.author?.login ?? item.actor?.login ?? "Someone"}</Ink>;
}

function ThreadLine({ item, context }: { item: ItemOfKind<"review_thread">; context: TimelineRowContext }) {
  return (
    <Line icon={<MessageCircle aria-hidden className={ICON} />} at={item.occurredAt} url={item.url}>
      {threadAuthor(item)} commented on{" "}
      <CodeFileLink path={item.path} threadId={item.providerNodeId} onShowInCode={context.onShowInCode} />
    </Line>
  );
}

function HiddenCommentRow({
  row,
  hidden,
  expanded,
  onToggle,
  context,
}: {
  row: Extract<PullRequestTimelineRow, { kind: "item" }>;
  hidden: PullRequestHiddenComment;
  expanded: boolean;
  onToggle: () => void;
  context: TimelineRowContext;
}) {
  const { item } = row;
  return (
    <>
      <div className={LINE_CLASS}>
        <Lane>
          <EyeOff aria-hidden className={ICON} />
        </Lane>
        <button
          type="button"
          aria-expanded={expanded}
          className="inline-flex min-w-0 items-center gap-1.5 rounded-sm text-left text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"
          onClick={onToggle}
        >
          <span className="text-fade">
            <Ink>{hidden.who}</Ink>&rsquo;s comment was hidden{hidden.reason ? ` as ${hidden.reason}` : ""}
          </span>
          {expanded ? <ChevronDown aria-hidden className="size-3" /> : <ChevronRight aria-hidden className="size-3" />}
        </button>
        <When at={row.at} url={item.url} />
      </div>
      {expanded ? <HiddenCommentContent item={item} context={context} /> : null}
    </>
  );
}

function HiddenCommentContent({
  item,
  context,
}: {
  item: PullRequestTimelineItem;
  context: TimelineRowContext;
}) {
  if (item.kind === "issue_comment") {
    return (
      <div className={cn("mb-2 rounded-md bg-hover px-3 py-2", BLOCK_INDENT)}>
        <PullRequestCommentBody body={item.body} bodyHtml={item.bodyHtml} />
      </div>
    );
  }
  if (item.kind === "review_thread") {
    return (
      <div className={cn("flex min-h-7 items-center text-xs text-muted", BLOCK_INDENT)}>
        <span className="text-fade">
          {threadAuthor(item)} commented on{" "}
          <CodeFileLink path={item.path} threadId={item.providerNodeId} onShowInCode={context.onShowInCode} />
        </span>
      </div>
    );
  }
  return null;
}

function PushLine({ row }: { row: Extract<PullRequestTimelineRow, { kind: "push" }> }) {
  const first = row.commits[0];
  const last = row.commits.at(-1);
  if (!first || !last) return null;
  return (
    <Line icon={<GitCommitHorizontal aria-hidden className={ICON} />} at={row.at} url={last.url}>
      <Author item={first} /> pushed{" "}
      {row.commits.length === 1 ? <Hash oid={first.oid} /> : `${row.commits.length} commits`}
    </Line>
  );
}

function MinorEventsRow({
  row,
  expanded,
  onToggle,
}: {
  row: Extract<PullRequestTimelineRow, { kind: "minor" }>;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <>
      <div className={LINE_CLASS}>
        <Lane>
          {expanded ? <ChevronDown aria-hidden className="size-3.5" /> : <ChevronRight aria-hidden className="size-3.5" />}
        </Lane>
        <button
          type="button"
          aria-expanded={expanded}
          className="rounded-sm text-left text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"
          onClick={onToggle}
        >
          {minorEventsLabel(row.events.length)}
        </button>
        <When at={row.at} url={null} />
      </div>
      {expanded ? (
        <ul className="m-0 list-none p-0" aria-label="Minor events">
          {row.events.map((event) => (
            <li key={event.providerNodeId} className="flex min-h-7 items-center gap-2.5 text-xs text-muted">
              <Lane />
              <span className="text-fade">
                <Author item={event} /> {describeMinorEvent(event)}
              </span>
              <When at={event.occurredAt} url={null} />
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

function RowContent({
  row,
  expanded,
  onToggle,
  context,
}: {
  row: PullRequestTimelineRow;
  expanded: boolean;
  onToggle: (row: PullRequestTimelineRow) => void;
  context: TimelineRowContext;
}) {
  if (row.kind === "push") return <PushLine row={row} />;
  if (row.kind === "minor") return <MinorEventsRow row={row} expanded={expanded} onToggle={() => onToggle(row)} />;
  if (row.hidden) {
    return (
      <HiddenCommentRow
        row={row}
        hidden={row.hidden}
        expanded={expanded}
        onToggle={() => onToggle(row)}
        context={context}
      />
    );
  }
  return <ItemLine item={row.item} context={context} />;
}

/** Props for one Timeline row. */
export interface TimelineRowViewProps extends TimelineRowContext {
  row: PullRequestTimelineRow;
  index: number;
  total: number;
  /** True while a folded row (minor events, a hidden comment) is open. */
  expanded: boolean;
  onToggle: (row: PullRequestTimelineRow) => void;
  className?: string;
  style?: CSSProperties;
  measureRef?: (element: HTMLLIElement | null) => void;
}

function sameRepository(
  left: PullRequestTimelineRepository | undefined,
  right: PullRequestTimelineRepository | undefined,
): boolean {
  return left?.owner === right?.owner && left?.name === right?.name;
}

function samePlacement(previous: TimelineRowViewProps, next: TimelineRowViewProps): boolean {
  return (
    previous.index === next.index &&
    previous.total === next.total &&
    previous.className === next.className &&
    previous.style?.transform === next.style?.transform
  );
}

/** A row repaints only when its own events, open state, or position change; the virtualizer's transform counts as position. */
function sameRowViewProps(previous: TimelineRowViewProps, next: TimelineRowViewProps): boolean {
  return (
    timelineRowsEqual(previous.row, next.row) &&
    samePlacement(previous, next) &&
    previous.expanded === next.expanded &&
    previous.onToggle === next.onToggle &&
    previous.onShowInCode === next.onShowInCode &&
    previous.onReply === next.onReply &&
    sameRepository(previous.repository, next.repository)
  );
}

/** One flat Timeline line, with its comment or folded content beneath it. Memoised so a page of new events repaints only what changed. */
export const TimelineRowView = memo(
  function TimelineRowView({
    row,
    index,
    total,
    expanded,
    onToggle,
    repository,
    onShowInCode,
    onReply,
    className,
    style,
    measureRef,
  }: TimelineRowViewProps) {
    return (
      <li
        ref={measureRef}
        data-index={index}
        data-provider-node-id={row.id}
        data-timeline-row={row.kind === "item" ? row.item.kind : row.kind}
        aria-posinset={index + 1}
        aria-setsize={total}
        className={cn("px-6", className)}
        style={style}
      >
        <RowContent row={row} expanded={expanded} onToggle={onToggle} context={{ repository, onShowInCode, onReply }} />
      </li>
    );
  },
  sameRowViewProps,
);

TimelineRowView.displayName = "TimelineRowView";
