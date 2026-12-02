import type { PullRequestCheck, PullRequestDetail } from "@mcode/contracts/pull-requests";
import { CircleCheck, CircleX } from "lucide-react";
import { type KeyboardEvent, type MutableRefObject, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

/** The pull request's top-level views. */
export const DETAIL_TABS = ["summary", "timeline", "code"] as const;

/** One of the pull request's top-level views. */
export type PullRequestDetailTab = (typeof DETAIL_TABS)[number];

/** DOM id of a view's tab, referenced by its panel. */
export function pullRequestDetailTabId(tab: PullRequestDetailTab): string {
  return `pull-request-detail-tab-${tab}`;
}

/** What the tab row says about the pull request's checks, and how to draw it. */
export interface PullRequestChecksStatus {
  readonly kind: "none" | "failing" | "running" | "passed" | "other";
  readonly label: string;
}

/**
 * The check status the tab row shows: "1 of 13 failing", "2 of 13 running", "All 13 passed", or "No checks".
 * The counts come from the loaded checks, and only once every page has loaded, because a count taken from a
 * partial page would be wrong; until then the label names the state without a count.
 */
export function pullRequestChecksStatus(
  detail: Pick<PullRequestDetail, "checks" | "checkCount">,
  checks: readonly Pick<PullRequestCheck, "state">[],
  countsKnown: boolean,
): PullRequestChecksStatus {
  const total = detail.checkCount;
  if (total === 0) return { kind: "none", label: "No checks" };
  const count = (state: PullRequestCheck["state"]): number => checks.filter((check) => check.state === state).length;
  switch (detail.checks.state) {
    case "failing":
      return { kind: "failing", label: countsKnown ? `${Math.max(1, count("failing"))} of ${total} failing` : "Checks failing" };
    case "pending":
      return { kind: "running", label: countsKnown ? `${Math.max(1, count("pending"))} of ${total} running` : "Checks running" };
    case "passing":
      return { kind: "passed", label: `All ${total} passed` };
    default:
      return { kind: "other", label: `${total} ${total === 1 ? "check" : "checks"}` };
  }
}

function nextDetailTabIndex(key: string, currentIndex: number): number | null {
  if (key === "ArrowRight") return (currentIndex + 1) % DETAIL_TABS.length;
  if (key === "ArrowLeft") return (currentIndex - 1 + DETAIL_TABS.length) % DETAIL_TABS.length;
  if (key === "Home") return 0;
  if (key === "End") return DETAIL_TABS.length - 1;
  return null;
}

function CheckStatusGlyph({ kind }: { kind: PullRequestChecksStatus["kind"] }) {
  if (kind === "failing") return <CircleX aria-hidden className="size-3.5 text-(--pr-fail)" />;
  if (kind === "running") return <Spinner size={12} className="text-warning" />;
  if (kind === "passed") return <CircleCheck aria-hidden className="size-3.5 text-success" />;
  return null;
}

/** The status button on the right of the tab row. It opens Summary's Checks section. */
function CheckStatusButton({ status, onJump }: { status: PullRequestChecksStatus; onJump: () => void }) {
  if (status.kind === "none") return <span className="text-caption text-muted">{status.label}</span>;
  return (
    <Button
      type="button"
      variant="ghost"
      size="compact"
      aria-label={`${status.label}, go to checks`}
      className={cn(
        "-mr-2 h-7 gap-1.5 px-2 text-caption font-normal tabular-nums",
        status.kind === "failing" ? "text-(--pr-fail) hover:text-(--pr-fail)" : "text-muted",
      )}
      onClick={onJump}
    >
      <CheckStatusGlyph kind={status.kind} />
      {status.label}
    </Button>
  );
}

/** Props for {@link PullRequestDetailTabsRow}. */
export interface PullRequestDetailTabsRowProps {
  activeTab: PullRequestDetailTab;
  tabRefs: MutableRefObject<Array<HTMLButtonElement | null>>;
  onChange: (tab: PullRequestDetailTab) => void;
  /** Null hides the check status: a merged or closed pull request's checks no longer change what happens to it. */
  checksStatus: PullRequestChecksStatus | null;
  onJumpToChecks: () => void;
  /** View-specific action, such as Submit review on Code. */
  viewAction?: ReactNode;
  isNarrow: boolean;
}

/**
 * The pinned row under the detail head: Summary, Timeline and Code as a segmented control, and the check
 * status on the right. It stays in place while the head scrolls away.
 */
export function PullRequestDetailTabsRow({
  activeTab,
  tabRefs,
  onChange,
  checksStatus,
  onJumpToChecks,
  viewAction,
  isNarrow,
}: PullRequestDetailTabsRowProps) {
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const nextIndex = nextDetailTabIndex(event.key, index);
    if (nextIndex === null) return;
    const nextTab = DETAIL_TABS[nextIndex];
    if (!nextTab) return;
    event.preventDefault();
    onChange(nextTab);
    tabRefs.current[nextIndex]?.focus();
  };

  return (
    <div
      data-pr-tabs=""
      className={cn(
        "flex h-12 shrink-0 items-center gap-2 border-y border-border bg-background text-caption",
        isNarrow ? "px-4" : "px-6",
      )}
    >
      <div role="tablist" aria-label="Pull request detail views" className="flex h-8 gap-0.5 rounded-control bg-ink/7 p-0.5">
        {DETAIL_TABS.map((tab, index) => (
          <Button
            key={tab}
            ref={(node) => {
              tabRefs.current[index] = node;
            }}
            id={pullRequestDetailTabId(tab)}
            type="button"
            role="tab"
            aria-selected={activeTab === tab}
            aria-controls="pull-request-detail-tabpanel"
            tabIndex={activeTab === tab ? 0 : -1}
            variant="ghost"
            size="compact"
            className={cn(
              "h-7 rounded-md px-3 text-body-small capitalize",
              activeTab === tab ? "bg-ink/7 font-medium text-ink" : "text-muted hover:text-ink",
            )}
            onClick={() => onChange(tab)}
            onKeyDown={(event) => handleKeyDown(event, index)}
          >
            {tab}
          </Button>
        ))}
      </div>
      <span className="flex-1" />
      {viewAction}
      {checksStatus ? <CheckStatusButton status={checksStatus} onJump={onJumpToChecks} /> : null}
    </div>
  );
}
