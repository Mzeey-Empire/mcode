import { ChevronDown, ChevronRight, MessageSquare } from "lucide-react";
import { useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { FileTypeIcon } from "@/components/ui/file-type-icon";
import { cn } from "@/lib/utils";
import type { PullRequestFile } from "@mcode/contracts/pull-requests";

/** A file header's height. The library reserves it before it measures, so it has to match the markup. */
export const PULL_REQUEST_FILE_HEADER_PX = 36;

function splitPath(path: string): { name: string; folder: string } {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? { name: path, folder: "" } : { name: path.slice(slash + 1), folder: path.slice(0, slash + 1) };
}

function ViewedControl({
  path,
  viewed,
  pending,
  error,
  onChange,
}: {
  path: string;
  viewed: boolean;
  pending: boolean;
  error: string | undefined;
  onChange: (path: string, viewed: boolean) => void;
}) {
  return (
    <>
      {error ? (
        <span role="alert" className="max-w-56 shrink-0 text-fade text-caption text-destructive">
          Not saved: {error}
        </span>
      ) : null}
      <label className="inline-flex shrink-0 cursor-pointer items-center gap-2 text-xs text-muted hover:text-ink">
        <Checkbox
          aria-label={`Viewed ${path}`}
          checked={viewed}
          disabled={pending}
          onCheckedChange={(next) => onChange(path, next === true)}
        />
        <span aria-hidden>Viewed</span>
      </label>
    </>
  );
}

/** Props for one file's header in the Code tab. */
export interface PullRequestFileHeaderProps {
  file: PullRequestFile;
  expanded: boolean;
  /** The file the reader last picked, marked with a ring. */
  active: boolean;
  /** Review threads and local drafts on this file. */
  conversationCount: number;
  viewed: boolean;
  viewedPending: boolean;
  viewedError: string | undefined;
  onToggle: (path: string) => void;
  onViewedChange: (path: string, viewed: boolean) => void;
  /**
   * The comparison the file is drawn in, or null while the store has not caught up with it. A file that stays
   * on screen across a comparison switch reports again, because the new comparison may not hold its patch.
   */
  comparisonKey: string | null;
  /** Called when the header mounts, its file opens, or its comparison changes: when the file is on screen and may need its patch. */
  onShown: (path: string) => void;
}

/**
 * One file's header: fold chevron, name, line counts and the Viewed mark. It draws through the library's
 * `renderCustomHeader`, so the library pins it while its file scrolls.
 */
export function PullRequestFileHeader({
  file,
  expanded,
  active,
  conversationCount,
  viewed,
  viewedPending,
  viewedError,
  onToggle,
  onViewedChange,
  comparisonKey,
  onShown,
}: PullRequestFileHeaderProps) {
  const { name, folder } = splitPath(file.path);
  useEffect(() => {
    onShown(file.path);
  }, [comparisonKey, expanded, file.path, onShown]);
  return (
    <div
      data-file-header={file.path}
      className={cn(
        "flex items-center gap-2.5 border-y border-border/35 bg-background pr-3 font-sans text-xs",
        active && "inset-ring-1 inset-ring-border",
      )}
      style={{ height: PULL_REQUEST_FILE_HEADER_PX }}
    >
      <Button
        type="button"
        variant="ghost"
        aria-expanded={expanded}
        aria-label={`${expanded ? "Collapse" : "Expand"} ${file.path}`}
        className="h-full min-w-0 flex-1 justify-start gap-2 rounded-none bg-transparent px-3 text-left text-xs font-normal hover:bg-transparent aria-expanded:bg-transparent"
        onClick={() => onToggle(file.path)}
      >
        {expanded ? (
          <ChevronDown size={14} aria-hidden className="shrink-0 text-muted" />
        ) : (
          <ChevronRight size={14} aria-hidden className="shrink-0 text-muted" />
        )}
        <FileTypeIcon filePath={file.path} size={14} className="shrink-0" />
        <span className="min-w-0 text-fade font-mono font-medium text-ink">{name}</span>
        <span className="min-w-0 flex-1 shrink-[1000] text-fade font-mono text-caption text-muted">
          {folder}
          {file.previousPath ? ` (from ${file.previousPath})` : ""}
        </span>
      </Button>
      {conversationCount > 0 ? (
        <span
          aria-label={`${conversationCount} review ${conversationCount === 1 ? "thread" : "threads"}`}
          className="inline-flex shrink-0 items-center gap-1 font-mono text-caption tabular-nums text-muted"
        >
          <MessageSquare size={12} aria-hidden />
          {conversationCount}
        </span>
      ) : null}
      <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-caption tabular-nums">
        {file.deletions > 0 ? <span className="text-[var(--diff-remove-strong)]">−{file.deletions}</span> : null}
        {file.additions > 0 ? <span className="text-[var(--diff-add-strong)]">+{file.additions}</span> : null}
      </span>
      <ViewedControl
        path={file.path}
        viewed={viewed}
        pending={viewedPending}
        error={viewedError}
        onChange={onViewedChange}
      />
    </div>
  );
}
