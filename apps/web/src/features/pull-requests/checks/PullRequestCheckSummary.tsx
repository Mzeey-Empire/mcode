import { CircleCheck, CircleX } from "lucide-react";
import type { ChecksStatus } from "@mcode/contracts/github";
import type { PullRequestChecksSummary } from "@mcode/contracts/pull-requests";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { getBreakdown } from "@/lib/ci-status";
import { cn } from "@/lib/utils";

/**
 * What the shared summary draws. `countsKnown` is false when a source such as a Pull requests screen row
 * knows only the aggregate state, in which case icons show without numbers.
 */
export interface CheckSummary {
  failing: number;
  running: number;
  passing: number;
  countsKnown: boolean;
}

/** Counts every run of a thread-link read. Cancelled and skipped runs count in no group. */
export function summaryFromChecks(checks: ChecksStatus): CheckSummary {
  const { failing, running, passing } = getBreakdown(checks);
  return { failing, running, passing, countsKnown: true };
}

/** Reads a read-model row that carries only an aggregate state, so it draws an icon without a count. */
export function summaryFromState(state: PullRequestChecksSummary["state"]): CheckSummary {
  return {
    failing: state === "failing" ? 1 : 0,
    running: state === "pending" ? 1 : 0,
    passing: state === "passing" ? 1 : 0,
    countsKnown: false,
  };
}

/** "1 failing · 3 running · 9 passing", skipping empty groups. With unknown counts, "Checks failing". */
export function describeCheckSummary(summary: CheckSummary): string | null {
  const groups = [
    ["failing", summary.failing],
    ["running", summary.running],
    ["passing", summary.passing],
  ] as const;
  const present = groups.filter(([, count]) => count > 0);
  if (present.length === 0) return null;
  return summary.countsKnown
    ? present.map(([word, count]) => `${count} ${word}`).join(" · ")
    : `Checks ${present[0]?.[0]}`;
}

interface PullRequestCheckSummaryProps {
  summary: CheckSummary;
  /** Lifecycle of the PR the checks belong to; a merged or closed PR shows no checks. */
  lifecycle?: string;
  className?: string;
}

/**
 * The one place checks are summarised: a fail icon and a running icon with bare counts when present, only
 * a check icon when everything passed, and nothing for a merged or closed PR. The words live in the tooltip
 * and the accessible name. It never shrinks, so a long title fades before the checks do.
 */
export function PullRequestCheckSummary({ summary, lifecycle, className }: PullRequestCheckSummaryProps) {
  if (lifecycle === "merged" || lifecycle === "closed") return null;
  const label = describeCheckSummary(summary);
  if (label === null) return null;
  const showCount = summary.countsKnown;
  const allPassed = summary.failing === 0 && summary.running === 0;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            aria-label={label}
            data-testid="pull-request-check-summary"
            className={cn(
              "inline-flex shrink-0 items-center gap-2 text-caption tabular-nums text-muted",
              className,
            )}
          />
        }
      >
        {summary.failing > 0 && (
          <span data-check-group="failing" className="inline-flex items-center gap-[3px] text-error">
            <CircleX aria-hidden className="size-3.5" />
            {showCount && <span>{summary.failing}</span>}
          </span>
        )}
        {summary.running > 0 && (
          <span data-check-group="running" className="inline-flex items-center gap-[3px] text-warning">
            <Spinner size={12} />
            {showCount && <span>{summary.running}</span>}
          </span>
        )}
        {allPassed && (
          <span data-check-group="passing" className="inline-flex items-center text-success">
            <CircleCheck aria-hidden className="size-3.5" />
          </span>
        )}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
