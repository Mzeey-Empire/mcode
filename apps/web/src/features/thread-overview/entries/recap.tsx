import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { OverviewSubject } from "@/features/thread-overview/overview-subject";
import { useOverviewContext } from "@/features/thread-overview/overview-state";
import { createOverviewEntryState } from "@/features/thread-overview/overview-entry-state";
import { useOverviewMessages } from "@/features/thread-overview/use-overview-messages";
import { useThreadRecap } from "@/hooks/useThreadRecap";
import { cn } from "@/lib/utils";
import { type Thread } from "@/transport";
import { RefreshCw } from "lucide-react";
import { useState } from "react";

interface ThreadOverviewRecapRowProps {
  recapText: string;
  hasCoverageGap: boolean;
  coveredThrough: string | null;
  latestActivityAt: string | null;
  isGenerating: boolean;
  onRefresh: () => void;
}

function formatThreadRecapTime(timestamp: string): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(timestamp));
}

/** Formats the recap coverage range when the recap trails recent activity. */
function getThreadRecapCoverageLabel({
  hasCoverageGap,
  coveredThrough,
  latestActivityAt,
}: Pick<ThreadOverviewRecapRowProps, "hasCoverageGap" | "coveredThrough" | "latestActivityAt">): {
  coveredThrough: string;
  latestActivityAt: string;
} | null {
  if (!hasCoverageGap || !coveredThrough || !latestActivityAt) return null;
  return {
    coveredThrough: formatThreadRecapTime(coveredThrough),
    latestActivityAt: formatThreadRecapTime(latestActivityAt),
  };
}

/** Shows recap coverage and refresh controls. */
function ThreadOverviewRecapControls({
  coverageLabel,
  isGenerating,
  onRefresh,
}: Pick<ThreadOverviewRecapRowProps, "isGenerating" | "onRefresh"> & {
  coverageLabel: ReturnType<typeof getThreadRecapCoverageLabel>;
}) {
  const refreshLabel = isGenerating ? "Refreshing recap" : "Refresh recap";

  return (
    <div className="-mr-1.5 flex shrink-0 items-center gap-0.5">
      {/* "Out of date" already refreshes, so the icon would be a second control for the same action. */}
      {coverageLabel ? (
        <ThreadOverviewRecapCoverage
          coverageLabel={coverageLabel}
          isGenerating={isGenerating}
          onRefresh={onRefresh}
        />
      ) : <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-compact"
              type="button"
              data-testid="thread-overview-recap-refresh"
              aria-label={refreshLabel}
              disabled={isGenerating}
              onClick={onRefresh}
              className={cn("group -my-1 shrink-0 text-muted hover:text-ink", isGenerating && "text-muted/45")}
            >
              <RefreshCw
                aria-hidden
                className="size-4.5 transition-transform duration-200 ease-out group-active:rotate-45 motion-reduce:transition-none"
              />
            </Button>
          }
        />
        <TooltipContent>{refreshLabel}</TooltipContent>
      </Tooltip>}
    </div>
  );
}

/** Flags a recap that trails recent activity; clicking it refreshes the recap. */
function ThreadOverviewRecapCoverage({
  coverageLabel,
  isGenerating,
  onRefresh,
}: Pick<ThreadOverviewRecapRowProps, "isGenerating" | "onRefresh"> & {
  coverageLabel: NonNullable<ReturnType<typeof getThreadRecapCoverageLabel>>;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-testid="thread-overview-recap-coverage"
            aria-label={`Out of date, refresh recap. Covered through ${coverageLabel.coveredThrough}. Latest activity ${coverageLabel.latestActivityAt}`}
            disabled={isGenerating}
            onClick={onRefresh}
            className="shrink-0 rounded-sm px-1 text-muted hover:text-ink focus-visible:text-ink disabled:pointer-events-none"
          >
            Out of date
          </button>
        }
      />
      <TooltipContent side="bottom" align="end" className="flex-col items-start gap-0.5">
        <span>Covered through {coverageLabel.coveredThrough}</span>
        <span>Latest activity {coverageLabel.latestActivityAt}</span>
      </TooltipContent>
    </Tooltip>
  );
}

function ThreadOverviewRecapRow({
  recapText,
  hasCoverageGap,
  coveredThrough,
  latestActivityAt,
  isGenerating,
  onRefresh,
}: ThreadOverviewRecapRowProps) {
  const refreshLabel = isGenerating ? "Refreshing recap" : "Refresh recap";
  const coverageLabel = getThreadRecapCoverageLabel({
    hasCoverageGap,
    coveredThrough,
    latestActivityAt,
  });

  return (
    // Recap's name reads like a usage name above it, and the bottom inset matches the space a row
    // keeps under its text.
    <div
      data-testid="thread-overview-recap"
      className="w-full px-3 pb-1.5 text-body"
    >
      <div className="flex h-row-compact min-w-0 items-center justify-between gap-2">
        <span className="shrink-0 text-muted">Recap</span>
        <ThreadOverviewRecapControls
          coverageLabel={coverageLabel}
          isGenerating={isGenerating}
          onRefresh={onRefresh}
        />
      </div>
      {isGenerating ? (
        <div
          data-testid="thread-overview-recap-skeleton"
          role="status"
          aria-label={refreshLabel}
          // 10px bars on a 20px pitch sit where three lines of body text will land, so the recap
          // replaces them without shifting the card.
          className="flex w-full flex-col gap-2.5 py-[0.5rem]"
        >
          <span className="sr-only">{refreshLabel}</span>
          {[0, 1, 2].map((i) => (
            <span
              key={i}
              aria-hidden
              className="h-2.5 rounded-full bg-hover/80"
              style={{
                width: `${[88, 76, 48][i]}%`,
              }}
            />
          ))}
        </div>
      ) : (
        <p
          data-testid="thread-overview-recap-text"
          className="whitespace-normal break-words text-ink"
        >
          {recapText}
        </p>
      )}
    </div>
  );
}

function useRecapState(thread: Thread) {
  const { open } = useOverviewContext();
  const sourceMessages = useOverviewMessages(thread.id, open);
  const recap = useThreadRecap({
    threadId: thread.id,
    messages: sourceMessages,
    overviewOpen: open,
  });
  return recap;
}

/** Preserves Recap request state and refs while the overview is closed. */
export const { Provider: RecapEntryState, useEntryState: useRecapEntryState } = createOverviewEntryState(useRecapState);

function RecapEntry() {
  const threadRecap = useRecapEntryState();
  // The keyed entry remembers arrival, so cached recaps never replay the entrance on a switch.
  const [hadRecapOnArrival] = useState(() => Boolean(threadRecap.recapText));
  if (!threadRecap.recapText) return null;
  return (
    <div className={cn("grid", !hadRecapOnArrival && "overview-recap-enter transition-[grid-template-rows,opacity] duration-(--duration-standard) ease-(--ease-standard) motion-reduce:transition-none")}>
      <div className="min-h-0 overflow-hidden">
        <ThreadOverviewRecapRow
          recapText={threadRecap.recapText}
          hasCoverageGap={threadRecap.hasCoverageGap}
          coveredThrough={threadRecap.coveredThrough}
          latestActivityAt={threadRecap.latestActivityAt}
          isGenerating={threadRecap.isGenerating}
          onRefresh={() => void threadRecap.refresh()}
        />
      </div>
    </div>
  );
}

/** Recap block in the thread overview, preserving its existing row position. */
export function RecapEntryBlock({ subject }: { subject: OverviewSubject }) {
  return subject.kind === "thread" ? <RecapEntry key={subject.thread.id} /> : null;
}
