import {
  ArrowRight,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
} from "lucide-react";
import type { PullRequestSummary } from "@mcode/contracts/pull-requests";
import { memo, useMemo } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  selectPullRequestByKey,
  selectPullRequestIsSelected,
} from "@/features/pull-requests/state/pull-request-selectors";
import { selectSurfacePullRequestKey } from "@/features/pull-requests/state/pull-request-detail-selectors";
import {
  PULL_REQUEST_SCREEN_SURFACE,
  usePullRequestDetailStore,
} from "@/features/pull-requests/state/pullRequestDetailStore";
import { usePullRequestStore } from "@/features/pull-requests/state/pullRequestStore";
import { PullRequestRowChecks } from "./PullRequestRowChecks";

/** Props for one normalized pull request inbox row. */
export interface PullRequestRowProps {
  identityKey: string;
  onSelect?: (identityKey: string) => void;
  describedBy?: string;
  positionInSet?: number;
  setSize?: number;
  /** Drop the author from the meta line where the section already implies it, such as Authored. */
  hideAuthor?: boolean;
}

const statePresentation = {
  open: {
    icon: GitPullRequest,
    tone: "text-success",
  },
  draft: {
    icon: GitPullRequestDraft,
    tone: "text-muted",
  },
  closed: {
    icon: GitPullRequestClosed,
    tone: "text-error",
  },
  merged: {
    icon: GitMerge,
    tone: "text-pr-merged",
  },
} as const;

/**
 * Most pull requests target the default branch, so naming it on every row is
 * noise. The pull request contract carries no default branch yet, so the two
 * conventional names stand in for it.
 */
export function isDefaultBaseName(name: string): boolean {
  return name === "main" || name === "master";
}

function relativeTime(value: string, now = Date.now()): string {
  const elapsedSeconds = Math.max(
    0,
    Math.floor((now - Date.parse(value)) / 1_000),
  );
  if (elapsedSeconds < 60) return `${elapsedSeconds}s`;
  const elapsedMinutes = Math.floor(elapsedSeconds / 60);
  if (elapsedMinutes < 60) return `${elapsedMinutes}m`;
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) return `${elapsedHours}h`;
  const elapsedDays = Math.floor(elapsedHours / 24);
  return `${elapsedDays}d`;
}

/** Return a DOM-safe row id for an untrusted provider identity key. */
export function getPullRequestRowDomId(identityKey: string): string {
  return `pull-request-row-${encodeURIComponent(identityKey)}`;
}

function safeRemoteImageUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function PullRequestRowMeta({
  item,
  hideAuthor,
}: {
  item: PullRequestSummary;
  hideAuthor: boolean;
}) {
  const author = hideAuthor ? null : item.author;
  const avatarUrl = safeRemoteImageUrl(author?.avatarUrl);
  const namedBase = isDefaultBaseName(item.base.name) ? null : item.base.name;
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-xs font-normal leading-4 text-muted">
      {author && (
        <span className="flex shrink-0 items-center gap-1.5">
          {avatarUrl && (
            <img
              src={avatarUrl}
              alt=""
              loading="lazy"
              referrerPolicy="no-referrer"
              className="size-4 shrink-0 rounded-full"
            />
          )}
          <span>{author.login}</span>
        </span>
      )}
      <span className="text-fade font-mono">{item.head.name}</span>
      {namedBase && (
        <>
          <ArrowRight size={12} aria-hidden className="shrink-0" />
          <span className="text-fade font-mono">{namedBase}</span>
        </>
      )}
    </span>
  );
}

function PullRequestRowTrail({ item }: { item: PullRequestSummary }) {
  return (
    <span className="flex shrink-0 flex-col items-end gap-0.5 text-xs font-normal tabular-nums">
      <PullRequestRowChecks checks={item.checks} />
      <span className="flex min-h-4.5 items-center gap-1.5 font-mono">
        {item.additions > 0 && (
          <span className="text-success">+{item.additions}</span>
        )}
        {item.deletions > 0 && (
          <span className="text-error">−{item.deletions}</span>
        )}
      </span>
    </span>
  );
}

function PullRequestRowComponent({
  identityKey,
  onSelect,
  describedBy,
  positionInSet,
  setSize,
  hideAuthor = false,
}: PullRequestRowProps) {
  const item = usePullRequestStore(selectPullRequestByKey(identityKey));
  const selected = usePullRequestStore(
    selectPullRequestIsSelected(identityKey),
  );
  const select = usePullRequestStore((state) => state.setSelectedKey);
  const detailOpen = usePullRequestDetailStore(
    (state) =>
      selectSurfacePullRequestKey(PULL_REQUEST_SCREEN_SURFACE)(state) === identityKey,
  );

  const accessibleName = useMemo(() => {
    if (!item) return "Pull request unavailable";
    const actor = item.author?.login ?? "unknown author";
    return `${item.title}, pull request #${item.identity.number}, ${item.identity.owner}/${item.identity.repository}, ${actor}, ${item.state}, ${item.readiness}, updated ${relativeTime(item.updatedAt)}`;
  }, [item]);

  if (!item) return null;
  const stateKey =
    item.state === "open" && item.readiness === "draft"
      ? "draft"
      : item.state;
  const state = statePresentation[stateKey];
  const StateIcon = state.icon;

  return (
    <Button
      id={getPullRequestRowDomId(identityKey)}
      type="button"
      role="option"
      tabIndex={-1}
      aria-selected={selected}
      aria-label={accessibleName}
      aria-describedby={describedBy}
      aria-posinset={positionInSet}
      aria-setsize={setSize}
      variant="ghost"
      data-testid="pull-request-row"
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        select(identityKey);
        onSelect?.(identityKey);
        if (event.detail === 0) {
          const listbox = event.currentTarget.closest('[role="listbox"]');
          if (listbox instanceof HTMLElement) listbox.focus();
        }
      }}
      className={cn(
        "group h-auto min-h-13 w-full items-center justify-start gap-1.5 rounded-lg py-1.5 pl-1 pr-2.5 text-left shadow-none transition-colors duration-150",
        detailOpen
          ? "bg-selected text-ink hover:bg-selected"
          : selected
            ? "bg-hover text-ink hover:bg-hover"
            : "text-ink hover:bg-hover",
      )}
    >
      <span
        data-pull-request-state={stateKey}
        className={cn(
          "flex h-5 w-7 shrink-0 items-center justify-center self-start",
          state.tone,
        )}
      >
        <StateIcon size={16} aria-hidden />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-baseline gap-1.5 text-sm font-medium leading-5">
          <span className="shrink-0 font-mono text-xs font-normal text-muted">
            #{item.identity.number}
          </span>
          <span className="text-fade">{item.title}</span>
        </span>
        <PullRequestRowMeta item={item} hideAuthor={hideAuthor} />
      </span>
      <PullRequestRowTrail item={item} />
    </Button>
  );
}

/** Fine-grained pull request row subscribed only to its normalized entity and selection. */
export const PullRequestRow = memo(PullRequestRowComponent);
