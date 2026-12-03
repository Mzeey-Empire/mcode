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

type ComparisonRow = { readonly kind: "all" } | { readonly kind: "commit"; readonly commit: PullRequestCommit };

/** Props for the Code tab's comparison picker. */
export interface PullRequestCommitPickerProps {
  /** The commit the Code tab is showing, or null for All commits. */
  selectedOid: string | null;
  /** Files changed by the whole pull request, shown on the All commits row. */
  changedFiles: number;
  onSelect: (commitOid: string | null) => void;
}

function pickerStatus(
  status: ReturnType<typeof usePullRequestCommitsStore.getState>["status"],
  error: ReturnType<typeof usePullRequestCommitsStore.getState>["error"],
): PickerStatus {
  if (status === "error") return { failed: "Could not load commits", detail: error?.message };
  if (status === "loading") return "loading";
  return "ready";
}

function countLabel(query: string, matches: number, loaded: number, complete: boolean): string {
  const commits = `${loaded}${complete ? "" : "+"} ${loaded === 1 && complete ? "commit" : "commits"}`;
  if (query.trim() === "") return commits;
  return `${matches} ${matches === 1 ? "match" : "matches"} in ${commits}`;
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
export function PullRequestCommitPicker({ selectedOid, changedFiles, onSelect }: PullRequestCommitPickerProps) {
  const [open, setOpen] = useState(false);
  const commits = usePullRequestCommitsStore((state) => state.commits);
  const selected = commits.find((commit) => commit.oid === selectedOid) ?? null;
  const label = selected ? `${selected.abbreviatedOid} ${selected.subject}` : "All commits";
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
              {selected ? selected.subject : "All commits"}
            </span>
            <ChevronDown size={11} aria-hidden className="shrink-0 text-muted/65" />
          </Button>
        }
      />
      <PopoverContent align="start" side="bottom" sideOffset={4} className={COMMIT_PANEL_CLASS}>
        {open ? (
          <ComparisonList
            selectedOid={selectedOid}
            changedFiles={changedFiles}
            onPick={(oid) => {
              onSelect(oid);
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
  changedFiles,
  onPick,
}: {
  selectedOid: string | null;
  changedFiles: number;
  onPick: (commitOid: string | null) => void;
}) {
  const [query, setQuery] = useState("");
  const commits = usePullRequestCommitsStore((state) => state.commits);
  const status = usePullRequestCommitsStore((state) => state.status);
  const error = usePullRequestCommitsStore((state) => state.error);
  const complete = usePullRequestCommitsStore((state) => state.complete);
  const searching = query.trim() !== "";

  useEffect(() => {
    // A search is the one moment the whole list is needed; browsing pages in as the list scrolls.
    if (searching) void usePullRequestCommitsStore.getState().loadAll();
  }, [searching]);

  const matches = useMemo(() => matchPullRequestCommits(commits, query), [commits, query]);
  const items = useMemo<ComparisonRow[]>(() => {
    const commitRows = matches.map((commit): ComparisonRow => ({ kind: "commit", commit }));
    return searching ? commitRows : [{ kind: "all" }, ...commitRows];
  }, [matches, searching]);
  const renderItem = useCallback(
    (item: ComparisonRow): PickerRow =>
      item.kind === "all"
        ? {
            key: ALL_COMMITS_KEY,
            name: "All commits",
            tag: `${changedFiles} ${changedFiles === 1 ? "file" : "files"}`,
            group: "all",
          }
        : commitRow(item.commit),
    [changedFiles],
  );
  return (
    <Picker
      query={query}
      onQueryChange={setQuery}
      searchPlaceholder="Search commits"
      items={items}
      total={null}
      countLabel={countLabel(query, matches.length, commits.length, complete)}
      onLoadMore={() => void usePullRequestCommitsStore.getState().loadMore()}
      status={pickerStatus(status, error)}
      onRetry={() => void usePullRequestCommitsStore.getState().loadMore()}
      selectedKey={selectedOid ?? ALL_COMMITS_KEY}
      renderItem={renderItem}
      emptySearchLabel="No commit matches"
      onSelect={(item) => onPick(item.kind === "all" ? null : item.commit.oid)}
    />
  );
}
