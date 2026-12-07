import { RefreshCw, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { formatRelative } from "@/lib/format-relative";

/** Props for {@link PullRequestStaleStrip}. */
export interface PullRequestStaleStripProps {
  /** When the data on screen was last read, in epoch milliseconds; null when that is not known. */
  fetchedAt: number | null;
  retrying?: boolean;
  /** The data on screen is a copy saved in the browser from an earlier visit, not a read from this session. */
  saved?: boolean;
  onRetry: () => void;
}

/**
 * "Couldn’t refresh · from 6m ago": what failed and how old the data on screen is. A copy saved in the browser says
 * so, because its age counts from an earlier visit rather than from this session.
 */
export function staleStripText(fetchedAt: number | null, now: number = Date.now(), saved = false): string {
  if (fetchedAt === null) return "Couldn’t refresh";
  const age = formatRelative(new Date(fetchedAt).toISOString(), now);
  return saved ? `Couldn’t refresh · saved copy from ${age}` : `Couldn’t refresh · from ${age}`;
}

/**
 * The quiet strip under a view whose data could not be refreshed: the data stays on screen with its age, and
 * Retry reads it again. The same strip serves the pull request list and a pull request tab.
 */
export function PullRequestStaleStrip({ fetchedAt, retrying = false, saved = false, onRetry }: PullRequestStaleStripProps) {
  return (
    <div role="status" className="flex shrink-0 items-center gap-2 whitespace-nowrap border-y border-border py-1 pl-5 pr-4 text-compact text-muted">
      <TriangleAlert aria-hidden className="size-3.5 shrink-0 text-warning" />
      <span className="min-w-0 flex-1 text-fade">{staleStripText(fetchedAt, Date.now(), saved)}</span>
      <Button type="button" variant="ghost" size="compact" className="h-7 gap-1.5 border-0 px-2 text-compact font-normal text-muted hover:text-ink" aria-busy={retrying} onClick={onRetry}>
        {retrying ? <Spinner size={12} aria-hidden /> : <RefreshCw aria-hidden className="size-3.5" />}
        Retry
      </Button>
    </div>
  );
}
