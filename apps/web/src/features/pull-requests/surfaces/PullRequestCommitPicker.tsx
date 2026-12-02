import type { PullRequestCommit } from "@mcode/contracts/pull-requests";
import { ChevronDown } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Picker, type PickerRow, type PickerStatus } from "@/components/ui/picker";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  matchPullRequestCommits,
  usePullRequestCommitsStore,
} from "@/features/pull-requests/state/pullRequestCommitsStore";
import { formatRelativeCompact } from "@/lib/format-relative";

/** The commit picker's panel is wider than a plain picker so a subject keeps most of its words. */
const COMMIT_PANEL_CLASS = "w-[min(92vw,38rem)] p-2";
const ALL_COMMITS_KEY = "all-commits";

const SINCE_REVIEW_KEY = "since-your-last-review";
const SINCE_REVIEW_LABEL = "Since your last review";

type ComparisonRow =
  | { readonly kind: "all" }
  | { readonly kind: "since_review"; readonly commitCount: number }
  | { readonly kind: "commit"; readonly commit: PullRequestCommit };

/** Props for the Code tab's comparison picker. */
export interface PullRequestCommitPickerProps {
  /** The commit the Code tab is showing, or null for All commits or Since your last review. */
  selectedOid: string | null;
  /** True while the Code tab shows the net change since the viewer's last review. */
  sinceReviewSelected: boolean;
  onSelect: (commitOid: string | null) => void;
  onSelectSinceReview: () => void;
}

function pickerStatus(
  status: ReturnType<typeof usePullRequestCommitsStore.getState>["status"],
  error: ReturnType<typeof usePullRequestCommitsStore.getState>["error"],
): PickerStatus {
  if (status === "error") return { failed: "Could not load commits", detail: error?.message };
  if (status === "loading") return "loading";
  return "ready";
}

function commitRow(commit: PullRequestCommit): PickerRow {
  return {
    key: commit.oid,
    prefix: commit.abbreviatedOid,
    name: commit.subject,
    tag: formatRelativeCompact(commit.committedAt),
    group: "commits",
  };
}

/**
 * The Code tab's one comparison control: All commits, or a single commit newest first. Searching loads every page so
 * a match is never hidden behind "Load more". The trigger is one button however long the list is.
 */
export function PullRequestCommitPicker({
  selectedOid,
  sinceReviewSelected,
  onSelect,
  onSelectSinceReview,
}: PullRequestCommitPickerProps) {
  const [open, setOpen] = useState(false);
  const commits = usePullRequestCommitsStore((state) => state.commits);
  const selected = commits.find((commit) => commit.oid === selectedOid) ?? null;
  const label = selected
    ? `${selected.abbreviatedOid} ${selected.subject}`
    : sinceReviewSelected
      ? SINCE_REVIEW_LABEL
      : "All commits";
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="compact"
            aria-label={`Comparison: ${label}`}
            aria-expanded={open}
            aria-haspopup="dialog"
            className="h-8 min-w-0 max-w-[24rem] shrink justify-start gap-2 rounded-md px-2 shadow-none aria-expanded:bg-selected"
          >
            {selected ? (
              <span className="shrink-0 font-mono text-caption text-muted">{selected.abbreviatedOid}</span>
            ) : null}
            <span className="min-w-0 text-fade text-body-small font-medium text-ink">
              {selected ? selected.subject : label}
            </span>
            <ChevronDown size={11} aria-hidden className="shrink-0 text-muted/65" />
          </Button>
        }
      />
      <PopoverContent align="start" side="bottom" sideOffset={4} className={COMMIT_PANEL_CLASS}>
        {open ? (
          <ComparisonList
            selectedOid={selectedOid}
            sinceReviewSelected={sinceReviewSelected}
            onPickCommit={(oid) => {
              onSelect(oid);
              setOpen(false);
            }}
            onPickSinceReview={() => {
              onSelectSinceReview();
              setOpen(false);
            }}
          />
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

function ComparisonList({
  selectedOid,
  sinceReviewSelected,
  onPickCommit,
  onPickSinceReview,
}: {
  selectedOid: string | null;
  sinceReviewSelected: boolean;
  onPickCommit: (commitOid: string | null) => void;
  onPickSinceReview: () => void;
}) {
  const [query, setQuery] = useState("");
  const sinceReview = usePullRequestCommitsStore((state) => state.sinceReview.baseline);
  const commits = usePullRequestCommitsStore((state) => state.commits);
  const status = usePullRequestCommitsStore((state) => state.status);
  const error = usePullRequestCommitsStore((state) => state.error);
  const searching = query.trim() !== "";

  useEffect(() => {
    // A search is the one moment the whole list is needed; browsing pages in as the list scrolls.
    if (searching) void usePullRequestCommitsStore.getState().loadAll();
  }, [searching]);

  const matches = useMemo(() => matchPullRequestCommits(commits, query), [commits, query]);
  const items = useMemo<ComparisonRow[]>(() => {
    const commitRows = matches.map((commit): ComparisonRow => ({ kind: "commit", commit }));
    if (searching) return commitRows;
    // The option sits with All commits, above the commit list; searching narrows the list to commits only.
    const sinceRow: ComparisonRow[] = sinceReview ? [{ kind: "since_review", commitCount: sinceReview.commitCount }] : [];
    return [{ kind: "all" }, ...sinceRow, ...commitRows];
  }, [matches, searching, sinceReview]);
  const renderItem = useCallback(
    (item: ComparisonRow): PickerRow => {
      if (item.kind === "commit") return commitRow(item.commit);
      if (item.kind === "since_review") {
        return {
          key: SINCE_REVIEW_KEY,
          name: SINCE_REVIEW_LABEL,
          tag: `${item.commitCount} ${item.commitCount === 1 ? "commit" : "commits"}`,
          group: "all",
        };
      }
      return { key: ALL_COMMITS_KEY, name: "All commits", group: "all" };
    },
    [],
  );
  const selectedKey = sinceReviewSelected ? SINCE_REVIEW_KEY : (selectedOid ?? ALL_COMMITS_KEY);
  return (
    <Picker
      query={query}
      onQueryChange={setQuery}
      searchPlaceholder="Search commits"
      items={items}
      total={null}
      onLoadMore={() => void usePullRequestCommitsStore.getState().loadMore()}
      status={pickerStatus(status, error)}
      onRetry={() => void usePullRequestCommitsStore.getState().loadMore()}
      selectedKey={selectedKey}
      renderItem={renderItem}
      emptySearchLabel="No commit matches"
      onSelect={(item) => {
        if (item.kind === "since_review") return onPickSinceReview();
        onPickCommit(item.kind === "all" ? null : item.commit.oid);
      }}
    />
  );
}
