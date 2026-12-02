import type {
  PullRequestBoundedDataMarker,
  PullRequestCheck,
  PullRequestCheckState,
} from "@mcode/contracts/pull-requests";
import { ChevronDown, ChevronRight, CircleCheck, CircleMinus, CircleQuestionMark, CircleX, ExternalLink, type LucideIcon } from "lucide-react";
import { memo, useMemo, useState, type MouseEvent } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { openLink } from "@/features/links/open-link";
import { cn } from "@/lib/utils";
import {
  checkDurationLabel,
  passedCheckCount,
  splitChecks,
  type PullRequestChecksCounts,
} from "../lib/pull-request-checks-view";
import { ResourceList, ResourceListState, ResourceLoadContinuation } from "./PullRequestResourceParts";

/** The row's box: a full-width target that reaches 8px past the text on both sides, like the prototype's. */
const ROW_CLASS = "group flex h-8 w-[calc(100%+1.6rem)] -mx-2 items-center gap-2.5 rounded-md px-2 text-left text-caption";

const STATE_WORD: Readonly<Record<PullRequestCheckState, string>> = {
  passing: "passed",
  failing: "failed",
  cancelled: "cancelled",
  pending: "running",
  neutral: "neutral",
  skipped: "skipped",
  unknown: "unknown",
};

function checkIcon(state: PullRequestCheckState): { Icon: LucideIcon; className: string } | null {
  if (state === "passing") return { Icon: CircleCheck, className: "text-success" };
  if (state === "failing" || state === "cancelled") return { Icon: CircleX, className: "text-error" };
  if (state === "pending") return null;
  if (state === "neutral" || state === "skipped") return { Icon: CircleMinus, className: "text-muted" };
  return { Icon: CircleQuestionMark, className: "text-muted" };
}

function CheckStateIcon({ state }: { state: PullRequestCheckState }) {
  const visual = checkIcon(state);
  // A running check shows the shared spinner, with the margin that makes it as wide as the 14px icons.
  if (!visual) return <Spinner size={12} data-check-state={state} className="m-px shrink-0 text-warning" />;
  return <visual.Icon aria-hidden data-check-state={state} className={cn("size-3.5 shrink-0", visual.className)} />;
}

interface CheckRowProps {
  check: PullRequestCheck;
  /** The thread whose Links settings place the run; null opens it outside the app. */
  threadId: string | null;
}

const CheckRow = memo(function CheckRow({ check, threadId }: CheckRowProps) {
  const duration = checkDurationLabel(check);
  const url = check.detailsUrl;
  const content = (
    <>
      <CheckStateIcon state={check.state} />
      <span className="min-w-0 flex-1 text-fade text-ink">{check.name}</span>
      {duration ? <span className="shrink-0 font-mono text-caption text-muted">{duration}</span> : null}
      {url ? (
        <ExternalLink
          aria-hidden
          className="size-3 shrink-0 text-muted opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
        />
      ) : null}
    </>
  );
  if (!url) return <div className={ROW_CLASS}>{content}</div>;
  const open = (event: MouseEvent<HTMLAnchorElement>): void => {
    event.preventDefault();
    openLink({ url, threadId, event });
  };
  return (
    <a
      href={url}
      aria-label={`${check.name}, ${STATE_WORD[check.state]}, open run`}
      className={cn(ROW_CLASS, "hover:bg-hover focus-visible:outline-2 focus-visible:outline-focus")}
      onClick={open}
    >
      {content}
    </a>
  );
});

CheckRow.displayName = "CheckRow";

function CheckList({ checks, label, threadId }: { checks: readonly PullRequestCheck[]; label: string; threadId: string | null }) {
  if (checks.length === 0) return null;
  return (
    <ResourceList
      items={checks}
      label={label}
      estimateSize={32}
      getItemKey={(check) => check.providerNodeId}
      rowClassName=""
      renderItem={(check) => <CheckRow check={check} threadId={threadId} />}
    />
  );
}

function PassedFold({ count, open, onToggle }: { count: number; open: boolean; onToggle: () => void }) {
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <Button
      type="button"
      variant="ghost"
      aria-expanded={open}
      className={cn(ROW_CLASS, "justify-start font-normal text-muted")}
      onClick={onToggle}
    >
      <Chevron aria-hidden className="size-3.5 shrink-0" />
      <span className="flex-1 text-left">{count} passed</span>
    </Button>
  );
}

/** Props for {@link PullRequestChecksContent}. */
export interface PullRequestChecksContentProps {
  /** Supplies the true counts, which hold before every check page has loaded. */
  counts: PullRequestChecksCounts;
  checks: readonly PullRequestCheck[];
  loading: boolean;
  loaded: boolean;
  boundedData: PullRequestBoundedDataMarker | null;
  hasMore: boolean;
  onLoadMore: (() => void) | undefined;
  threadId: string | null;
}

/**
 * The Checks section's body: failing and running checks listed with their run durations, the passing ones
 * folded under "N passed", and the empty line when nothing ran. A check with a run link opens it by the Links
 * settings.
 */
export function PullRequestChecksContent({
  counts,
  checks,
  loading,
  loaded,
  boundedData,
  hasMore,
  onLoadMore,
  threadId,
}: PullRequestChecksContentProps) {
  const [passedOpen, setPassedOpen] = useState(false);
  const { listed, passed } = useMemo(() => splitChecks(checks), [checks]);
  const passedTotal = passedCheckCount(counts, passed.length);
  return (
    <>
      <ResourceListState
        loading={loading}
        // The detail already says nothing ran, so the empty line needs no check page to confirm it.
        loaded={loaded || counts.checkCount === 0}
        itemCount={checks.length}
        loadingLabel="Loading checks"
        emptyLabel="No checks ran on this pull request"
      >
        <CheckList checks={listed} label="Loaded checks" threadId={threadId} />
        {passedTotal > 0 ? (
          <PassedFold count={passedTotal} open={passedOpen} onToggle={() => setPassedOpen((open) => !open)} />
        ) : null}
        {passedOpen ? <CheckList checks={passed} label="Passed checks" threadId={threadId} /> : null}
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
