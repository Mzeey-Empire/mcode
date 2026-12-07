import type { PullRequestFile } from "@mcode/contracts/pull-requests";
import { Check, ChevronDown, ChevronRight, Folder, FolderOpen, MessageSquare } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { FileTypeIcon } from "@/components/ui/file-type-icon";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  buildPullRequestFileTree,
  collectPullRequestDirectoryIds,
  flattenPullRequestFileTree,
  type PullRequestFileTreeRow,
} from "@/features/pull-requests/lib/pull-request-file-tree";
import { HighlightedPath } from "@/features/files/HighlightedPath";
import { rankFilePaths, type RankedFilePath } from "@/features/files/rank-file-path";
import { cn } from "@/lib/utils";

const TREE_INDENT_PX = 12;
const TREE_BASE_PADDING_PX = 8;

/** Props for the vertical, filtered file tree beside the Code diff. */
export interface PullRequestCodeFileTreeProps {
  /** The files of the selected comparison, in provider order. */
  files: readonly PullRequestFile[];
  activePath: string | null;
  /** Paths the viewer marked Viewed. */
  viewedPaths: Readonly<Record<string, true>>;
  /** Open review threads per path, drawn as a count. */
  threadCounts: Readonly<Record<string, number>>;
  /** More files exist on the server than the tree holds; a filter asks for them. */
  hasMoreFiles: boolean;
  onFilterActive: () => void;
  onSelect: (path: string) => void;
}

function fileRowLabel(path: string, viewed: boolean, threads: number): string {
  const parts = [path];
  if (viewed) parts.push("viewed");
  if (threads > 0) parts.push(`${threads} review ${threads === 1 ? "thread" : "threads"}`);
  return parts.join(", ");
}

/** The review-thread count and Viewed tick that end a file's row. */
function FileMarks({ viewed, threads }: { viewed: boolean; threads: number }) {
  return (
    <>
      {threads > 0 ? (
        <span className="inline-flex shrink-0 items-center gap-1 font-mono text-caption tabular-nums text-muted">
          <MessageSquare size={11} aria-hidden />
          {threads}
        </span>
      ) : null}
      {viewed ? <Check size={12} aria-hidden data-viewed-tick className="shrink-0 text-muted" /> : null}
    </>
  );
}

function rowPaddingLeft(depth: number): number {
  return TREE_BASE_PADDING_PX + (depth - 1) * TREE_INDENT_PX;
}

function DirectoryRow({
  row,
  open,
  onToggle,
}: {
  row: PullRequestFileTreeRow;
  open: boolean;
  onToggle: (id: string) => void;
}) {
  const { node } = row;
  return (
    <li role="none">
      <button
        type="button"
        role="treeitem"
        aria-level={row.depth}
        aria-expanded={open}
        aria-label={node.name}
        data-tree-directory={node.path}
        className="flex h-7 w-full min-w-0 items-center gap-1.5 pr-2 text-left text-xs text-muted hover:bg-hover/50"
        style={{ paddingLeft: rowPaddingLeft(row.depth) }}
        onClick={() => onToggle(node.id)}
      >
        {open ? (
          <ChevronDown size={12} aria-hidden className="shrink-0" />
        ) : (
          <ChevronRight size={12} aria-hidden className="shrink-0" />
        )}
        {open ? (
          <FolderOpen size={13} aria-hidden className="shrink-0" />
        ) : (
          <Folder size={13} aria-hidden className="shrink-0" />
        )}
        <span className="min-w-0 text-fade">{node.name}</span>
      </button>
    </li>
  );
}

function FileRow({
  row,
  active,
  viewed,
  threads,
  onSelect,
}: {
  row: PullRequestFileTreeRow;
  active: boolean;
  viewed: boolean;
  threads: number;
  onSelect: (path: string) => void;
}) {
  const { node } = row;
  return (
    <li role="none">
      <button
        type="button"
        role="treeitem"
        aria-level={row.depth}
        aria-selected={active}
        aria-label={fileRowLabel(node.path, viewed, threads)}
        data-tree-file={node.path}
        className={cn(
          "flex h-7 w-full min-w-0 items-center gap-1.5 pr-2 text-left text-xs hover:bg-hover/50",
          viewed ? "text-muted" : "text-ink/85",
          active && "bg-selected text-ink",
        )}
        style={{ paddingLeft: rowPaddingLeft(row.depth) + 14 }}
        onClick={() => onSelect(node.path)}
      >
        <FileTypeIcon filePath={node.path} size={13} className="shrink-0" />
        <span className="min-w-0 flex-1 text-fade">{node.name}</span>
        <FileMarks viewed={viewed} threads={threads} />
      </button>
    </li>
  );
}

function SearchResultRow({
  id,
  result,
  selected,
  viewed,
  threads,
  onHover,
  onSelect,
}: {
  id: string;
  result: RankedFilePath;
  selected: boolean;
  viewed: boolean;
  threads: number;
  onHover: (path: string) => void;
  onSelect: (path: string) => void;
}) {
  const rowRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    // Arrow keys can move the selection past the visible rows.
    if (selected) rowRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  const nameStart = result.path.lastIndexOf("/") + 1;
  return (
    <li
      ref={rowRef}
      id={id}
      role="option"
      aria-selected={selected}
      aria-label={fileRowLabel(result.path, viewed, threads)}
      data-tree-file={result.path}
      className={cn(
        "flex min-h-9 cursor-default items-center gap-1.5 px-2 py-1 text-xs hover:bg-hover/50",
        viewed ? "text-muted" : "text-ink/85",
        selected && "bg-selected text-ink",
      )}
      onMouseMove={() => onHover(result.path)}
      onClick={() => onSelect(result.path)}
    >
      <FileTypeIcon filePath={result.path} size={13} className="shrink-0" />
      <span className="min-w-0 flex-1">
        <span className="text-fade block leading-4">
          <HighlightedPath text={result.path} from={nameStart} to={result.path.length} matches={result.matches} />
        </span>
        {nameStart > 0 ? (
          <span className="text-fade block text-caption leading-4 text-muted">
            <HighlightedPath text={result.path} from={0} to={nameStart - 1} matches={result.matches} />
          </span>
        ) : null}
      </span>
      <FileMarks viewed={viewed} threads={threads} />
    </li>
  );
}

interface FileListMarks {
  viewedPaths: Readonly<Record<string, true>>;
  threadCounts: Readonly<Record<string, number>>;
}

function SearchResults({
  id,
  results,
  selectedPath,
  optionId,
  viewedPaths,
  threadCounts,
  onHover,
  onSelect,
}: FileListMarks & {
  id: string;
  results: readonly RankedFilePath[];
  selectedPath: string | undefined;
  optionId: (path: string) => string;
  onHover: (path: string) => void;
  onSelect: (path: string) => void;
}) {
  if (results.length === 0) return <EmptyNotice>No file matches</EmptyNotice>;
  return (
    <ul role="listbox" id={id} aria-label="Matching files" className="pb-2">
      {results.map((result) => (
        <SearchResultRow
          key={result.path}
          id={optionId(result.path)}
          result={result}
          selected={result.path === selectedPath}
          viewed={Boolean(viewedPaths[result.path])}
          threads={threadCounts[result.path] ?? 0}
          onHover={onHover}
          onSelect={onSelect}
        />
      ))}
    </ul>
  );
}

function EmptyNotice({ children }: { children: string }) {
  return (
    <p role="status" className="px-3 py-4 text-xs text-muted">
      {children}
    </p>
  );
}

function TreeRows({
  rows,
  collapsed,
  activePath,
  viewedPaths,
  threadCounts,
  onToggle,
  onSelect,
}: FileListMarks & {
  rows: readonly PullRequestFileTreeRow[];
  collapsed: ReadonlySet<string>;
  activePath: string | null;
  onToggle: (id: string) => void;
  onSelect: (path: string) => void;
}) {
  if (rows.length === 0) return <EmptyNotice>No changed files</EmptyNotice>;
  return (
    <ul role="tree" aria-label="Changed files tree" className="pb-2">
      {rows.map((row) =>
        row.node.kind === "directory" ? (
          <DirectoryRow key={row.node.id} row={row} open={!collapsed.has(row.node.id)} onToggle={onToggle} />
        ) : (
          <FileRow
            key={row.node.id}
            row={row}
            active={row.node.path === activePath}
            viewed={Boolean(viewedPaths[row.node.path])}
            threads={threadCounts[row.node.path] ?? 0}
            onSelect={onSelect}
          />
        ),
      )}
    </ul>
  );
}

type FilterKeyIntent = "clear" | "next" | "previous" | "open";

/** What a key pressed in the filter box asks for, or null when it is only typing. */
function filterKeyIntent(key: string, hasFilter: boolean, searching: boolean): FilterKeyIntent | null {
  if (key === "Escape") return hasFilter ? "clear" : null;
  if (!searching) return null;
  if (key === "ArrowDown") return "next";
  if (key === "ArrowUp") return "previous";
  return key === "Enter" ? "open" : null;
}

/** The path the arrow keys land on after `step` rows from `from`, wrapping at either end. */
function steppedPath(results: readonly RankedFilePath[], from: string | undefined, step: 1 | -1): string | undefined {
  if (results.length === 0) return undefined;
  const index = results.findIndex((result) => result.path === from);
  return results[(Math.max(index, 0) + step + results.length) % results.length]?.path;
}

/**
 * The changed files of the selected comparison as a vertical tree: folders first, single-child folder chains joined
 * into one row, every folder collapsible. Typing in the filter replaces the tree with a flat list of the files that
 * match, best first and with the matched letters marked; the arrow keys move through it, Enter opens the selected
 * file and Escape clears the filter. The filter asks the host to load the remaining files, so a match is never hidden
 * behind paging.
 */
export function PullRequestCodeFileTree({
  files,
  activePath,
  viewedPaths,
  threadCounts,
  hasMoreFiles,
  onFilterActive,
  onSelect,
}: PullRequestCodeFileTreeProps) {
  const [filter, setFilter] = useState("");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const listId = useId();
  const query = filter.trim();
  const searching = query !== "";
  const results = useMemo(
    () => (searching ? rankFilePaths(files.map((file) => file.path), query, files.length) : []),
    [files, query, searching],
  );
  // Selection follows the path, not a row number, because results reorder as more files page in.
  const selected = results.find((result) => result.path === selectedPath) ?? results[0];
  // An id with whitespace is not a valid reference for aria-activedescendant, and file paths can hold spaces.
  const optionId = (path: string): string => `${listId}-${encodeURIComponent(path)}`;
  const roots = useMemo(() => buildPullRequestFileTree(files.map((file) => file.path)), [files]);
  const rows = useMemo(() => {
    const open = new Set(collectPullRequestDirectoryIds(roots).filter((id) => !collapsed.has(id)));
    return flattenPullRequestFileTree(roots, open);
  }, [collapsed, roots]);

  const toggleDirectory = (id: string): void => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    const intent = filterKeyIntent(event.key, filter !== "", searching);
    if (!intent) return;
    event.preventDefault();
    if (intent === "clear") {
      // The pane also closes on Escape; clearing the filter owns this press.
      event.stopPropagation();
      setFilter("");
      setSelectedPath(null);
    } else if (intent === "open") {
      if (selected) onSelect(selected.path);
    } else {
      setSelectedPath(steppedPath(results, selected?.path, intent === "next" ? 1 : -1) ?? null);
    }
  };

  return (
    <nav aria-label="Changed files" className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 p-2">
        <Input
          size="compact"
          aria-label="Filter files"
          aria-controls={searching ? listId : undefined}
          aria-activedescendant={searching && selected ? optionId(selected.path) : undefined}
          placeholder="Filter files"
          value={filter}
          onKeyDown={handleKeyDown}
          onChange={(event) => {
            setFilter(event.target.value);
            setSelectedPath(null);
            if (event.target.value.trim() !== "" && hasMoreFiles) onFilterActive();
          }}
        />
      </div>
      <ScrollArea className="min-h-0 flex-1">
        {searching ? (
          <SearchResults
            id={listId}
            results={results}
            selectedPath={selected?.path}
            optionId={optionId}
            viewedPaths={viewedPaths}
            threadCounts={threadCounts}
            onHover={setSelectedPath}
            onSelect={onSelect}
          />
        ) : (
          <TreeRows
            rows={rows}
            collapsed={collapsed}
            activePath={activePath}
            viewedPaths={viewedPaths}
            threadCounts={threadCounts}
            onToggle={toggleDirectory}
            onSelect={onSelect}
          />
        )}
      </ScrollArea>
    </nav>
  );
}
