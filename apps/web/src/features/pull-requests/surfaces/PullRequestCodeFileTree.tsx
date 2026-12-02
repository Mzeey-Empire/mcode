import type { PullRequestFile } from "@mcode/contracts/pull-requests";
import { Check, ChevronDown, ChevronRight, Folder, FolderOpen, MessageSquare } from "lucide-react";
import { useMemo, useState } from "react";
import { FileTypeIcon } from "@/components/ui/file-type-icon";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  buildPullRequestFileTree,
  collectPullRequestDirectoryIds,
  flattenPullRequestFileTree,
  type PullRequestFileTreeRow,
} from "@/features/pull-requests/lib/pull-request-file-tree";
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

function filterFiles(files: readonly PullRequestFile[], filter: string): readonly PullRequestFile[] {
  const needle = filter.trim().toLowerCase();
  if (needle === "") return files;
  return files.filter((file) => file.path.toLowerCase().includes(needle));
}

/** The row's accessible name carries what the icons show: the path, a Viewed mark and the thread count. */
function fileRowLabel(path: string, viewed: boolean, threads: number): string {
  const parts = [path];
  if (viewed) parts.push("viewed");
  if (threads > 0) parts.push(`${threads} review ${threads === 1 ? "thread" : "threads"}`);
  return parts.join(", ");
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
        {threads > 0 ? (
          <span className="inline-flex shrink-0 items-center gap-1 font-mono text-caption tabular-nums text-muted">
            <MessageSquare size={11} aria-hidden />
            {threads}
          </span>
        ) : null}
        {viewed ? <Check size={12} aria-hidden data-viewed-tick className="shrink-0 text-muted" /> : null}
      </button>
    </li>
  );
}

/**
 * The changed files of the selected comparison as a vertical tree: folders first, single-child folder chains joined
 * into one row, every folder collapsible. The filter narrows by path and asks the host to load the remaining files,
 * so a match is never hidden behind paging.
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
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const shown = useMemo(() => filterFiles(files, filter), [files, filter]);
  const roots = useMemo(() => buildPullRequestFileTree(shown.map((file) => file.path)), [shown]);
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

  return (
    <nav aria-label="Changed files" className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 p-2">
        <Input
          size="compact"
          aria-label="Filter files"
          placeholder="Filter files"
          value={filter}
          onChange={(event) => {
            setFilter(event.target.value);
            if (event.target.value.trim() !== "" && hasMoreFiles) onFilterActive();
          }}
        />
      </div>
      <ScrollArea className="min-h-0 flex-1">
        {rows.length === 0 ? (
          <p role="status" className="px-3 py-4 text-xs text-muted">
            {filter.trim() === "" ? "No changed files" : "No file matches"}
          </p>
        ) : (
          <ul role="tree" aria-label="Changed files tree" className="pb-2">
            {rows.map((row) =>
              row.node.kind === "directory" ? (
                <DirectoryRow
                  key={row.node.id}
                  row={row}
                  open={!collapsed.has(row.node.id)}
                  onToggle={toggleDirectory}
                />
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
        )}
      </ScrollArea>
    </nav>
  );
}
