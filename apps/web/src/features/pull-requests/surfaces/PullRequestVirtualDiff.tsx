import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronDown, ChevronRight, MessageSquare, Plus } from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { FileTypeIcon } from "@/components/ui/file-type-icon";
import { ScrollArea } from "@/components/ui/scroll-area";
import { usePullRequestDiffHighlighter } from "@/features/pull-requests/hooks/usePullRequestDiffHighlighter";
import { useShikiTheme } from "@/hooks/useTheme";
import {
  getPullRequestDiffCell,
  getPullRequestDiffCellKey,
  getPullRequestFocusableCellKeys,
  getPullRequestHunkTargets,
  type PullRequestDiffCell,
  type PullRequestDiffFileRow,
  type PullRequestDiffLineRow,
  type PullRequestDiffRow,
} from "@/features/pull-requests/lib/pull-request-diff-row-model";
import { cn } from "@/lib/utils";
import type { PullRequestReviewThread } from "@mcode/contracts/pull-requests";
import {
  HunkScrollSyncProvider,
  hunkKeyOf,
  HunkScroller,
  useHunkScrollSync,
} from "./PullRequestHunkScroller";
import { PullRequestInlineThread } from "./PullRequestInlineThread";

const DIFF_ROW_ESTIMATE_PX = 28;
const DIFF_ROW_OVERSCAN = 3;
/** A file header's height. It stays pinned while its file scrolls, and a jump lands below it. */
const FILE_HEADER_PX = 36;
/** Code columns past the longest line of a hunk, so the last character is not flush with the fade. */
const HUNK_TAIL_CH = 4;

/** Where the diff should scroll to: a file's header, or a review thread boxed under its line. */
export interface PullRequestDiffTarget {
  /** Distinguishes two requests for the same place, so asking again scrolls again. */
  nonce: number;
  path: string;
  /** When set, the review thread to reveal below the pinned bars. */
  threadId?: string;
}

/** Props for the single row-major pull request diff virtualizer. */
export interface PullRequestVirtualDiffProps {
  rows: readonly PullRequestDiffRow[];
  mode: "unified" | "split";
  isNarrow: boolean;
  activePath: string | null;
  onToggleFile: (fileRow: PullRequestDiffFileRow) => void;
  onActivePathChange: (path: string) => void;
  /** Absent in a single-commit comparison, where a line cannot take a new review comment. */
  onCreateDraft?: (
    row: PullRequestDiffLineRow,
    cell: PullRequestDiffCell,
  ) => void;
  /** Paths the viewer marked Viewed. */
  viewedPaths: Readonly<Record<string, true>>;
  /** Paths whose Viewed write is still in flight; their checkbox waits. */
  viewedPending: Readonly<Record<string, true>>;
  /** Why the last Viewed write for a path did not save. */
  viewedErrors: Readonly<Record<string, string>>;
  /** No pull request snapshot to write against yet: every Viewed checkbox waits. */
  viewedLocked: boolean;
  onViewedChange: (path: string, viewed: boolean) => void;
  /** Scroll request from the file tree or from Show in Code. */
  target: PullRequestDiffTarget | null;
  onTargetSettled: (nonce: number) => void;
  onUpdateDraft: (localId: string, body: string) => boolean;
  onRemoveDraft: (localId: string) => void;
  onTokenBytesChange: (path: string, bytes: number) => boolean;
  onReloadPatch: (path: string) => void;
  /** Reports changed-file paths represented by the current virtual viewport. */
  onVisiblePathsChange?: (paths: readonly string[]) => void;
}

function renderedUnifiedCells(
  row: PullRequestDiffLineRow,
): PullRequestDiffCell[] {
  const cells: PullRequestDiffCell[] = [];
  const left = getPullRequestDiffCell(row, "left");
  const right = getPullRequestDiffCell(row, "right");
  if (left.type === "remove" || left.type === "metadata") {
    cells.push(left);
  }
  if (right.type !== "empty") {
    cells.push(right);
  } else if (left.type !== "empty" && cells.length === 0) {
    cells.push(left);
  }
  return cells;
}

function cellTone(cell: PullRequestDiffCell): string {
  if (cell.type === "add") {
    return "bg-[var(--diff-add-bg)] text-[var(--diff-add-text)]";
  }
  if (cell.type === "remove") {
    return "bg-[var(--diff-remove-bg)] text-[var(--diff-remove-text)]";
  }
  if (cell.type === "empty") return "bg-hover/[0.04] text-muted";
  if (cell.type === "metadata") return "bg-[var(--diff-band)] text-muted";
  return "text-ink/75 hover:bg-hover/[0.08]";
}

function splitPath(path: string): { name: string; folder: string } {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? { name: path, folder: "" } : { name: path.slice(slash + 1), folder: path.slice(0, slash + 1) };
}

/** A file's Viewed checkbox. It waits while its write is in flight, and says so when the write did not save. */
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

function FileHeader({
  row,
  active,
  focusActive,
  viewed,
  viewedPending,
  viewedError,
  onToggle,
  onViewedChange,
  onFocusActive,
  onMoveFocus,
}: {
  row: PullRequestDiffFileRow;
  active: boolean;
  focusActive: boolean;
  viewed: boolean;
  viewedPending: boolean;
  viewedError: string | undefined;
  onToggle: (row: PullRequestDiffFileRow) => void;
  onViewedChange: (path: string, viewed: boolean) => void;
  onFocusActive: (key: string) => void;
  onMoveFocus: (key: string, delta: -1 | 1) => void;
}) {
  const { name, folder } = splitPath(row.file.path);
  const threads = row.threadCount + row.draftCount;
  return (
    <div
      data-file-header={row.file.path}
      className={cn(
        "flex items-center gap-2.5 border-y border-border/35 bg-background pr-3 text-xs hover:bg-hover/30",
        active && "bg-hover/50",
      )}
      style={{ height: FILE_HEADER_PX }}
    >
      <Button
        type="button"
        variant="ghost"
        aria-expanded={row.expanded}
        aria-label={`${row.expanded ? "Collapse" : "Expand"} ${row.file.path}`}
        data-diff-focus-key={row.key}
        tabIndex={focusActive ? 0 : -1}
        className="h-full min-w-0 flex-1 justify-start gap-2 rounded-none bg-transparent px-3 text-left text-xs font-normal hover:bg-transparent"
        onFocus={() => onFocusActive(row.key)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          onMoveFocus(row.key, event.key === "ArrowDown" ? 1 : -1);
        }}
        onClick={() => onToggle(row)}
      >
        {row.expanded ? (
          <ChevronDown size={14} aria-hidden className="shrink-0 text-muted" />
        ) : (
          <ChevronRight size={14} aria-hidden className="shrink-0 text-muted" />
        )}
        <FileTypeIcon filePath={row.file.path} size={14} className="shrink-0" />
        <span className="min-w-0 shrink-0 font-mono font-medium text-ink">{name}</span>
        <span className="min-w-0 flex-1 text-fade font-mono text-caption text-muted">
          {folder}
          {row.file.previousPath ? ` (from ${row.file.previousPath})` : ""}
        </span>
      </Button>
      {threads > 0 ? (
        <span
          aria-label={`${threads} review ${threads === 1 ? "thread" : "threads"}`}
          className="inline-flex shrink-0 items-center gap-1 font-mono text-caption tabular-nums text-muted"
        >
          <MessageSquare size={12} aria-hidden />
          {threads}
        </span>
      ) : null}
      <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-caption tabular-nums">
        {row.file.deletions > 0 ? (
          <span className="text-[var(--diff-remove-strong)]">−{row.file.deletions}</span>
        ) : null}
        {row.file.additions > 0 ? (
          <span className="text-[var(--diff-add-strong)]">+{row.file.additions}</span>
        ) : null}
      </span>
      <ViewedControl
        path={row.file.path}
        viewed={viewed}
        pending={viewedPending}
        error={viewedError}
        onChange={onViewedChange}
      />
    </div>
  );
}

interface DiffCellProps {
  row: PullRequestDiffLineRow;
  cell: PullRequestDiffCell;
  active: boolean;
  split: boolean;
  semanticRole: "gridcell" | "group";
  tokens: ReturnType<typeof usePullRequestDiffHighlighter>["getLineTokens"];
  truncated: boolean;
  /** Columns of the longest line in this cell's hunk, so every row of the hunk scrolls the same distance. */
  hunkChars: number;
  onActivate: (row: PullRequestDiffLineRow, cell: PullRequestDiffCell) => void;
  onKeyDown: (
    event: KeyboardEvent<HTMLDivElement>,
    row: PullRequestDiffLineRow,
    cell: PullRequestDiffCell,
  ) => void;
  onCreateDraft?: (
    row: PullRequestDiffLineRow,
    cell: PullRequestDiffCell,
  ) => void;
}

function diffCellLineLabel(cell: PullRequestDiffCell): string {
  if (cell.lineNumber === null) return "Patch metadata";
  const side = cell.side === "left" ? "Original" : "Current";
  return `${side} line ${cell.lineNumber}`;
}

function diffCellChangePresentation(cell: PullRequestDiffCell): {
  label: string | null;
  marker: string;
} {
  if (cell.type === "add") return { label: "Added", marker: "+" };
  if (cell.type === "remove") return { label: "Removed", marker: "−" };
  return { label: null, marker: "" };
}

function DiffCellDraftAction({
  row,
  cell,
  active,
  lineLabel,
  onCreateDraft,
}: Pick<DiffCellProps, "row" | "cell" | "active" | "onCreateDraft"> & {
  lineLabel: string;
}) {
  if (!onCreateDraft || cell.lineNumber === null || cell.type === "metadata") return null;

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-compact"
      tabIndex={-1}
      aria-label={`Draft comment on ${lineLabel.toLowerCase()}`}
      className={cn(
        "pointer-events-none absolute left-0.5 top-0.5 z-(--layer-sticky) size-6 rounded-md bg-ink text-background opacity-0 shadow-none transition-opacity duration-100 hover:bg-ink hover:text-background dark:hover:bg-ink group-hover/cell:pointer-events-auto group-hover/cell:opacity-100 group-focus-within/cell:pointer-events-auto group-focus-within/cell:opacity-100 motion-reduce:transition-none",
        active && "pointer-events-auto opacity-100",
      )}
      onClick={(event) => {
        event.stopPropagation();
        onCreateDraft(row, cell);
      }}
    >
      <Plus className="size-4" aria-hidden />
    </Button>
  );
}

function DiffCellContent({
  cell,
  tokenSpans,
  trailingText,
  hunkKey,
  hunkChars,
}: Pick<DiffCellProps, "cell" | "hunkChars"> & {
  tokenSpans: ReturnType<DiffCellProps["tokens"]>;
  trailingText: string;
  hunkKey: string;
}) {
  return (
    <HunkScroller hunkKey={hunkKey}>
      <code
        className="block whitespace-pre px-2 py-1 leading-5"
        style={{ width: `${hunkChars + HUNK_TAIL_CH}ch`, minWidth: "100%" }}
      >
        {tokenSpans
          ? tokenSpans.map((token, index) => (
              <span key={`${token.content}:${index}`} style={{ color: token.color }}>
                {token.content}
              </span>
            ))
          : cell.content}
        {trailingText}
      </code>
    </HunkScroller>
  );
}

/** A bar at the gutter edge marks which side of the change a color band belongs to. */
function cellEdge(cell: PullRequestDiffCell): string {
  if (cell.type === "add") return "shadow-[inset_3px_0_var(--diff-add-gutter)]";
  if (cell.type === "remove") return "shadow-[inset_3px_0_var(--diff-remove-gutter)]";
  return "";
}

const DiffCell = memo(function DiffCell({
  row,
  cell,
  active,
  split,
  semanticRole,
  tokens: getTokens,
  truncated,
  hunkChars,
  onActivate,
  onKeyDown,
  onCreateDraft,
}: DiffCellProps) {
  const tokenSpans = getTokens(cell.key);
  const highlightedLength =
    tokenSpans?.reduce((length, token) => length + token.content.length, 0) ??
    0;
  const trailingText = truncated ? cell.content.slice(highlightedLength) : "";
  const lineLabel = diffCellLineLabel(cell);
  const change = diffCellChangePresentation(cell);

  return (
    <div
      role={semanticRole}
      aria-label={`${change.label ? `${change.label} ` : ""}${lineLabel}: ${cell.content}`}
      aria-keyshortcuts={onCreateDraft ? "C" : undefined}
      data-line-key={cell.key}
      data-diff-focus-key={cell.key}
      data-line-side={cell.side}
      tabIndex={active ? 0 : -1}
      className={cn(
        "group/cell relative flex min-h-7 min-w-0 items-stretch font-code text-xs outline-none",
        cellTone(cell),
        cellEdge(cell),
        split && "min-w-0 flex-1",
        active && "ring-1 ring-inset ring-primary/70",
      )}
      onFocus={() => onActivate(row, cell)}
      onClick={() => onActivate(row, cell)}
      onKeyDown={(event) => onKeyDown(event, row, cell)}
    >
      <DiffCellDraftAction
        row={row}
        cell={cell}
        active={active}
        lineLabel={lineLabel}
        onCreateDraft={onCreateDraft}
      />
      <span
        aria-hidden
        data-testid="pull-request-diff-gutter"
        className="inline-grid w-10 shrink-0 select-none grid-cols-[0.75rem_1fr] items-center bg-page/35 pr-1.5 dark:bg-hover tabular-nums text-muted/70"
      >
        <span className="text-center text-current">{change.marker}</span>
        <span className="text-right">{cell.lineNumber ?? ""}</span>
      </span>
      <DiffCellContent
        cell={cell}
        tokenSpans={tokenSpans}
        trailingText={trailingText}
        hunkKey={hunkKeyOf(row)}
        hunkChars={hunkChars}
      />
    </div>
  );
});

DiffCell.displayName = "DiffCell";

function gridCell(children: ReactNode, className?: string): ReactNode {
  return (
    <div role="gridcell" className={className}>
      {children}
    </div>
  );
}

function estimateHunkSize(row: Extract<PullRequestDiffRow, { kind: "hunk" }>): number {
  return row.hiddenLineCount > 0 ? DIFF_ROW_ESTIMATE_PX : 0;
}

function estimateLineSize(
  row: PullRequestDiffLineRow,
  mode: "unified" | "split",
): number {
  if (mode !== "unified") return DIFF_ROW_ESTIMATE_PX;
  return renderedUnifiedCells(row).length * DIFF_ROW_ESTIMATE_PX;
}

function estimateDiffRowSize(
  row: PullRequestDiffRow | undefined,
  mode: "unified" | "split",
): number {
  if (!row) return DIFF_ROW_ESTIMATE_PX;
  switch (row.kind) {
    case "file":
      return FILE_HEADER_PX;
    case "inline":
      return 160;
    case "notice":
      return 44;
    case "hunk":
      return estimateHunkSize(row);
    case "line":
      return estimateLineSize(row, mode);
  }
}

function draftCommentShortcut(
  event: KeyboardEvent<HTMLDivElement>,
  row: PullRequestDiffLineRow,
  cell: PullRequestDiffCell,
  onCreateDraft: DiffCellProps["onCreateDraft"],
): boolean {
  if (!onCreateDraft || event.key.toLowerCase() !== "c") return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  event.preventDefault();
  onCreateDraft(row, cell);
  return true;
}

function verticalFocusDelta(key: string): -1 | 1 | null {
  if (key === "ArrowDown") return 1;
  if (key === "ArrowUp") return -1;
  return null;
}

function hunkFocusTarget(
  key: string,
  currentRowIndex: number,
  targets: readonly { rowIndex: number; cellKey: string }[],
): string | null {
  if (key === "j") {
    return targets.find((candidate) => candidate.rowIndex > currentRowIndex)?.cellKey ?? null;
  }
  if (key === "k") {
    return [...targets]
      .reverse()
      .find((candidate) => candidate.rowIndex < currentRowIndex)?.cellKey ?? null;
  }
  return null;
}

/** The longest line, in characters, of each hunk, so every row of a hunk is the same scrollable width. */
function longestLinePerHunk(rows: readonly PullRequestDiffRow[]): Map<string, number> {
  const longest = new Map<string, number>();
  for (const row of rows) {
    if (row.kind !== "line") continue;
    const key = hunkKeyOf(row);
    const length = Math.max(row.leftContent.length, row.rightContent.length);
    if (length > (longest.get(key) ?? 0)) longest.set(key, length);
  }
  return longest;
}

function rightLineKey(path: string, lineNumber: number): string {
  return `${path}\u0000${lineNumber}`;
}

/** The new-file text of every changed or context line in the loaded rows, to show what a suggestion replaces. */
function rightSideLines(rows: readonly PullRequestDiffRow[]): Map<string, string> {
  const lines = new Map<string, string>();
  for (const row of rows) {
    if (row.kind !== "line" || row.rightLineNumber === null) continue;
    if (row.rightType !== "add" && row.rightType !== "context") continue;
    lines.set(rightLineKey(row.path, row.rightLineNumber), row.rightContent);
  }
  return lines;
}

/** The lines a thread's suggested change replaces, or null when the diff does not hold every one of them. */
function removedLinesOf(
  thread: PullRequestReviewThread,
  lines: ReadonlyMap<string, string>,
): readonly string[] | null {
  if (thread.side !== "right" || thread.line === null) return null;
  const first = thread.startLine ?? thread.line;
  const removed: string[] = [];
  for (let number = first; number <= thread.line; number += 1) {
    const text = lines.get(rightLineKey(thread.path, number));
    if (text === undefined) return null;
    removed.push(text);
  }
  return removed;
}

function threadRowIndex(rows: readonly PullRequestDiffRow[], threadId: string): number {
  return rows.findIndex(
    (row) => row.kind === "inline" && row.threads.some((thread) => thread.providerNodeId === threadId),
  );
}

function fileRowIndex(rows: readonly PullRequestDiffRow[], path: string): number {
  return rows.findIndex((row) => row.kind === "file" && row.file.path === path);
}

/** The file's patch is still on its way, so a thread under its lines cannot be placed yet. */
function patchPending(row: PullRequestDiffRow | undefined): boolean {
  return row?.kind === "file" && (row.patchState === "idle" || row.patchState === "loading");
}

function HunkBand({ hiddenLineCount }: { hiddenLineCount: number }) {
  if (hiddenLineCount <= 0) return <div aria-hidden className="h-0 overflow-hidden" />;
  return (
    <div className="flex select-none items-center bg-[var(--diff-band)] px-3 py-1 font-mono text-caption tabular-nums text-muted">
      {hiddenLineCount} unchanged line{hiddenLineCount === 1 ? "" : "s"}
    </div>
  );
}

function PatchNotice({
  row,
  onReloadPatch,
}: {
  row: Extract<PullRequestDiffRow, { kind: "notice" }>;
  onReloadPatch: (path: string) => void;
}) {
  const reloadable = row.state === "evicted" || row.state === "error";
  return (
    <div className="flex items-center gap-2 bg-background/45 px-4 py-2 text-xs text-muted">
      <p role="status" className="min-w-0 flex-1">
        {row.message}
      </p>
      {reloadable && (
        <Button
          type="button"
          variant="ghost"
          size="compact"
          className="shrink-0 rounded-none"
          onClick={() => onReloadPatch(row.path)}
        >
          {row.state === "error" ? "Retry patch" : "Load patch again"}
        </Button>
      )}
    </div>
  );
}

function PullRequestVirtualDiffComponent({
  rows,
  mode,
  isNarrow,
  activePath,
  onToggleFile,
  onActivePathChange,
  onCreateDraft,
  viewedPaths,
  viewedPending,
  viewedErrors,
  viewedLocked,
  onViewedChange,
  target,
  onTargetSettled,
  onUpdateDraft,
  onRemoveDraft,
  onTokenBytesChange,
  onReloadPatch,
  onVisiblePathsChange,
}: PullRequestVirtualDiffProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const hunkScrollSync = useHunkScrollSync(viewportRef);
  const effectiveMode = isNarrow ? "unified" : mode;
  const stickyIndexes = useMemo(
    () => rows.flatMap((row, index) => (row.kind === "file" ? [index] : [])),
    [rows],
  );
  const hunkChars = useMemo(() => longestLinePerHunk(rows), [rows]);
  const removedLines = useMemo(() => rightSideLines(rows), [rows]);
  const getRemovedLines = useCallback(
    (thread: PullRequestReviewThread) => removedLinesOf(thread, removedLines),
    [removedLines],
  );
  const activeStickyRef = useRef(-1);
  const rangeExtractor = useCallback(
    (range: { startIndex: number; endIndex: number; overscan: number; count: number }): number[] => {
      // The file whose header is pinned must stay mounted however far its rows have scrolled out of range.
      const pinned = [...stickyIndexes].reverse().find((index) => range.startIndex >= index) ?? -1;
      activeStickyRef.current = pinned;
      const indexes = new Set<number>();
      const first = Math.max(range.startIndex - range.overscan, 0);
      const last = Math.min(range.endIndex + range.overscan, range.count - 1);
      for (let index = first; index <= last; index += 1) indexes.add(index);
      if (pinned >= 0) indexes.add(pinned);
      return [...indexes].sort((left, right) => left - right);
    },
    [stickyIndexes],
  );
  const focusableKeys = useMemo(() => {
    const keys: string[] = [];
    for (const row of rows) {
      if (row.kind === "file") {
        keys.push(row.key);
      } else if (row.kind === "line") {
        keys.push(...getPullRequestFocusableCellKeys([row], effectiveMode));
      }
    }
    return keys;
  }, [effectiveMode, rows]);
  const [activeFocusKey, setActiveFocusKey] = useState<string | null>(null);
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: rows.length,
    getScrollElement: () => viewportRef.current,
    estimateSize: (index) => estimateDiffRowSize(rows[index], effectiveMode),
    getItemKey: (index) => rows[index]?.key ?? index,
    overscan: DIFF_ROW_OVERSCAN,
    // A jump to a thread or a header lands below the pinned file header, not under it.
    scrollPaddingStart: FILE_HEADER_PX,
    rangeExtractor,
    useFlushSync: false,
  });
  const virtualItems = virtualizer.getVirtualItems();
  const visiblePaths = useMemo(() => {
    const paths = new Set<string>();
    for (const item of virtualItems) {
      const row = rows[item.index];
      if (!row) continue;
      if (row.kind === "file") paths.add(row.file.path);
      else if ("path" in row && typeof row.path === "string")
        paths.add(row.path);
    }
    return [...paths];
  }, [rows, virtualItems]);
  useEffect(() => {
    onVisiblePathsChange?.(visiblePaths);
  }, [onVisiblePathsChange, visiblePaths]);
  const visibleRange = useMemo(() => {
    if (virtualItems.length === 0) return { startIndex: 0, endIndex: -1 };
    return {
      startIndex: virtualItems[0].index,
      endIndex: virtualItems[virtualItems.length - 1].index,
    };
  }, [virtualItems]);
  const theme = useShikiTheme();
  const highlighted = usePullRequestDiffHighlighter(rows, visibleRange, theme, {
    onTokenBytesChange,
  });
  const hunkTargets = useMemo(
    () => getPullRequestHunkTargets(rows, effectiveMode),
    [effectiveMode, rows],
  );
  const cellRowIndex = useMemo(() => {
    const index = new Map<string, number>();
    rows.forEach((row, rowIndex) => {
      if (row.kind !== "line") return;
      index.set(getPullRequestDiffCellKey(row, "left"), rowIndex);
      index.set(getPullRequestDiffCellKey(row, "right"), rowIndex);
    });
    return index;
  }, [rows]);
  const mountedFocusKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const item of virtualItems) {
      const row = rows[item.index];
      if (row?.kind === "file") keys.add(row.key);
      if (row?.kind === "line") {
        for (const key of getPullRequestFocusableCellKeys(
          [row],
          effectiveMode,
        )) {
          keys.add(key);
        }
      }
    }
    return keys;
  }, [effectiveMode, rows, virtualItems]);
  const mountedFallbackKey = useMemo(() => {
    for (const item of virtualItems) {
      const row = rows[item.index];
      if (row?.kind === "file") return row.key;
      if (row?.kind === "line") {
        const keys = getPullRequestFocusableCellKeys([row], effectiveMode);
        if (keys[0]) return keys[0];
      }
    }
    return null;
  }, [effectiveMode, rows, virtualItems]);
  const activeFocusMounted =
    activeFocusKey !== null && mountedFocusKeys.has(activeFocusKey);

  useEffect(() => {
    setActiveFocusKey((current) => {
      if (current && focusableKeys.includes(current)) return current;
      if (activePath) {
        const pathRow = rows.find(
          (row) =>
            row.kind === "line" &&
            row.path === activePath &&
            getPullRequestFocusableCellKeys([row], effectiveMode).length > 0,
        );
        if (pathRow?.kind === "line") {
          return (
            getPullRequestFocusableCellKeys([pathRow], effectiveMode)[0] ?? null
          );
        }
        const fileRow = rows.find(
          (row) => row.kind === "file" && row.file.path === activePath,
        );
        if (fileRow?.kind === "file") return fileRow.key;
      }
      return focusableKeys[0] ?? null;
    });
  }, [activePath, effectiveMode, focusableKeys, rows]);

  const focusItem = useCallback(
    (focusKey: string | null): void => {
      if (!focusKey) return;
      setActiveFocusKey(focusKey);
      const rowIndex =
        cellRowIndex.get(focusKey) ??
        rows.findIndex((row) => row.key === focusKey);
      if (rowIndex >= 0) virtualizer.scrollToIndex(rowIndex, { align: "auto" });
      requestAnimationFrame(() => {
        const elements = viewportRef.current?.querySelectorAll<HTMLElement>(
          "[data-diff-focus-key]",
        );
        const target = elements
          ? [...elements].find(
              (element) => element.dataset.diffFocusKey === focusKey,
            )
          : undefined;
        target?.focus();
      });
    },
    [cellRowIndex, rows, virtualizer],
  );

  const scrollToFile = useCallback(
    (index: number): void => {
      // A header scrolls to the very top, where it pins; the padding above is for what sits under a header.
      const offset = virtualizer.getOffsetForIndex(index, "start");
      if (offset) virtualizer.scrollToOffset(offset[0] + FILE_HEADER_PX);
      else virtualizer.scrollToIndex(index, { align: "start" });
    },
    [virtualizer],
  );

  useEffect(() => {
    if (!target) return;
    const fileIndex = fileRowIndex(rows, target.path);
    if (fileIndex < 0) return;
    if (!target.threadId) {
      scrollToFile(fileIndex);
      onTargetSettled(target.nonce);
      return;
    }
    const fileRow = rows[fileIndex];
    if (fileRow?.kind !== "file" || !fileRow.expanded) return;
    const threadIndex = threadRowIndex(rows, target.threadId);
    if (threadIndex < 0 && patchPending(fileRow)) return;
    if (threadIndex < 0) {
      scrollToFile(fileIndex);
      onTargetSettled(target.nonce);
      return;
    }
    virtualizer.scrollToIndex(threadIndex, { align: "start" });
    onTargetSettled(target.nonce);
    const threadId = target.threadId;
    requestAnimationFrame(() => {
      const nodes = viewportRef.current?.querySelectorAll<HTMLElement>("[data-provider-node-id]");
      const node = nodes ? [...nodes].find((candidate) => candidate.dataset.providerNodeId === threadId) : undefined;
      node?.setAttribute("tabindex", "-1");
      node?.focus({ preventScroll: true });
    });
  }, [onTargetSettled, rows, scrollToFile, target, virtualizer]);

  const moveFocus = useCallback(
    (focusKey: string, delta: -1 | 1): void => {
      const currentIndex = focusableKeys.indexOf(focusKey);
      if (currentIndex < 0) return;
      const nextIndex = Math.max(
        0,
        Math.min(focusableKeys.length - 1, currentIndex + delta),
      );
      focusItem(focusableKeys[nextIndex] ?? null);
    },
    [focusItem, focusableKeys],
  );

  const activateCell = useCallback(
    (row: PullRequestDiffLineRow, cell: PullRequestDiffCell) => {
      setActiveFocusKey(cell.key);
      onActivePathChange(row.path);
    },
    [onActivePathChange],
  );

  const handleLineKeyDown = useCallback(
    (
      event: KeyboardEvent<HTMLDivElement>,
      row: PullRequestDiffLineRow,
      cell: PullRequestDiffCell,
    ) => {
      if (draftCommentShortcut(event, row, cell, onCreateDraft)) return;
      const delta = verticalFocusDelta(event.key);
      if (delta !== null) {
        event.preventDefault();
        moveFocus(cell.key, delta);
        return;
      }
      const key = event.key.toLowerCase();
      const currentRowIndex = cellRowIndex.get(cell.key) ?? 0;
      const target = hunkFocusTarget(key, currentRowIndex, hunkTargets);
      if (!target) return;
      event.preventDefault();
      focusItem(target);
    },
    [cellRowIndex, focusItem, hunkTargets, moveFocus, onCreateDraft],
  );

  const renderRow = (row: PullRequestDiffRow): ReactNode => {
    if (row.kind === "file") {
      return gridCell(
        <FileHeader
          row={row}
          active={row.file.path === activePath}
          focusActive={activeFocusKey === row.key}
          viewed={Boolean(viewedPaths[row.file.path])}
          viewedPending={viewedLocked || Boolean(viewedPending[row.file.path])}
          viewedError={viewedErrors[row.file.path]}
          onToggle={onToggleFile}
          onViewedChange={onViewedChange}
          onFocusActive={setActiveFocusKey}
          onMoveFocus={moveFocus}
        />,
      );
    }
    if (row.kind === "hunk") return gridCell(<HunkBand hiddenLineCount={row.hiddenLineCount} />);
    if (row.kind === "notice") {
      return gridCell(<PatchNotice row={row} onReloadPatch={onReloadPatch} />);
    }
    if (row.kind === "inline") {
      return gridCell(
        <PullRequestInlineThread
          row={row}
          getRemovedLines={getRemovedLines}
          onUpdateDraft={onUpdateDraft}
          onRemoveDraft={onRemoveDraft}
          onRestoreFocus={focusItem}
        />,
      );
    }
    const rowHunkChars = hunkChars.get(hunkKeyOf(row)) ?? 0;
    if (effectiveMode === "split") {
      const left = getPullRequestDiffCell(row, "left");
      const right = getPullRequestDiffCell(row, "right");
      return (
        <>
          <DiffCell
            row={row}
            cell={left}
            active={activeFocusKey === left.key}
            split
            semanticRole="gridcell"
            tokens={highlighted.getLineTokens}
            truncated={highlighted.truncatedLineKeys.has(left.key)}
            hunkChars={rowHunkChars}
            onActivate={activateCell}
            onKeyDown={handleLineKeyDown}
            onCreateDraft={onCreateDraft}
          />
          <DiffCell
            row={row}
            cell={right}
            active={activeFocusKey === right.key}
            split
            semanticRole="gridcell"
            tokens={highlighted.getLineTokens}
            truncated={highlighted.truncatedLineKeys.has(right.key)}
            hunkChars={rowHunkChars}
            onActivate={activateCell}
            onKeyDown={handleLineKeyDown}
            onCreateDraft={onCreateDraft}
          />
        </>
      );
    }
    return (
      <div role="gridcell" className="min-w-0">
        {renderedUnifiedCells(row).map((cell) => (
          <DiffCell
            key={cell.key}
            row={row}
            cell={cell}
            active={activeFocusKey === cell.key}
            split={false}
            semanticRole="group"
            tokens={highlighted.getLineTokens}
            truncated={highlighted.truncatedLineKeys.has(cell.key)}
            hunkChars={rowHunkChars}
            onActivate={activateCell}
            onKeyDown={handleLineKeyDown}
            onCreateDraft={onCreateDraft}
          />
        ))}
      </div>
    );
  };

  return (
    <div
      className="flex min-h-0 flex-1 flex-col bg-background"
      data-view-mode={effectiveMode}
    >
      {isNarrow && mode === "split" && (
        <p
          role="status"
          className="bg-page/65 px-3 py-2 text-xs text-muted"
        >
          Split view needs a wider pane. Showing unified diff.
        </p>
      )}
      <HunkScrollSyncProvider value={hunkScrollSync}>
      <ScrollArea
        className="min-h-0 flex-1"
        viewportRef={viewportRef}
        viewportProps={{
          "aria-label": "Pull request diff viewport",
          tabIndex: !activeFocusMounted ? 0 : -1,
          onFocus: (event) => {
            if (event.target !== event.currentTarget) return;
            focusItem(mountedFallbackKey);
          },
        }}
      >
        {rows.length === 0 ? (
          <div className="px-4 py-12 text-center">
            <span
              aria-hidden
              className="font-mono text-lg text-muted/40"
            >
              ∅
            </span>
            <p className="mt-1 text-xs text-muted">
              No files selected
            </p>
          </div>
        ) : (
          <div
            role="grid"
            aria-label="Pull request diff"
            aria-rowcount={rows.length}
            aria-colcount={effectiveMode === "split" ? 2 : 1}
            className="relative w-full"
            style={{
              height: virtualizer.getTotalSize(),
              contain: "layout paint style",
            }}
          >
            {virtualItems.map((virtualItem) => {
              const row = rows[virtualItem.index];
              if (!row) return null;
              const pinned = virtualItem.index === activeStickyRef.current;
              return (
                <div
                  key={virtualItem.key}
                  ref={
                    row.kind === "inline" || row.kind === "notice"
                      ? virtualizer.measureElement
                      : undefined
                  }
                  role="row"
                  aria-rowindex={virtualItem.index + 1}
                  data-index={virtualItem.index}
                  data-row-key={row.key}
                  data-pinned={pinned ? "true" : undefined}
                  className={cn(
                    "left-0 top-0 w-full",
                    pinned ? "sticky z-(--layer-sticky)" : "absolute",
                    effectiveMode === "split" && row.kind === "line" && "flex",
                  )}
                  style={pinned ? undefined : { transform: `translateY(${virtualItem.start}px)` }}
                >
                  {renderRow(row)}
                </div>
              );
            })}
          </div>
        )}
      </ScrollArea>
      </HunkScrollSyncProvider>
    </div>
  );
}

/** One measured virtual diff engine shared by unified and split presentation. */
export const PullRequestVirtualDiff = memo(PullRequestVirtualDiffComponent);

PullRequestVirtualDiff.displayName = "PullRequestVirtualDiff";
