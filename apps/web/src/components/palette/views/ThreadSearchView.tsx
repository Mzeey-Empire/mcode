import { useEffect, useLayoutEffect, useMemo, type ReactNode } from "react";
import {
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Spinner } from "@/components/ui/spinner";
import { ThreadFilterDropdown } from "@/components/sidebar/ThreadFilterDropdown";
import { ThreadSortControl } from "@/components/sidebar/ThreadSortControl";
import { ThreadStatusLane } from "@/features/thread-attention/ThreadStatusLane";
import { threadRowLook, useThreadRowState } from "@/features/thread-attention/thread-row-presentation";
import { useCommandPaletteStore } from "@/stores/commandPaletteStore";
import { useRecentThreadsStore } from "@/stores/recentThreadsStore";
import { useUiStore } from "@/stores/uiStore";
import {
  useSidebarSearchStore,
  type SortDirection,
  type ThreadFilters,
  type ThreadSortField,
} from "@/stores/sidebarSearchStore";
import { isNoProjectWorkspaceId } from "@/features/projects/state/project-workspaces";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { PALETTE_LIST_HINTS, PaletteFooterHints } from "../PaletteFooterHints";
import { useSidebarUiStore } from "@/features/projects/sidebar/sidebar-ui-store";
import { relativeTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { RecentThread, Thread } from "@/transport/types";

interface SearchRow {
  thread: Thread | RecentThread;
  workspaceName: string;
  workspacePath: string;
  noProject: boolean;
}

function getThreadSearchResultLabel(loading: boolean, hasQuery: boolean, resultCount: number): string {
  if (loading) return "Searching…";
  const resultNoun = resultCount === 1 ? "result" : "results";
  const recentNoun = resultCount === 1 ? "recent thread" : "recent threads";
  return hasQuery ? `${resultCount} ${resultNoun}` : `${resultCount} ${recentNoun}`;
}

function ThreadSearchToolbar({ loading, resultLabel, providers }: { loading: boolean; resultLabel: string; providers: string[] }) {
  return <div data-testid="thread-search-toolbar" className="flex min-h-11 items-center justify-between gap-3 border-b border-border/60 px-3 py-1.5"><div aria-live="polite" className="flex min-w-0 items-center gap-2 text-xs text-muted">{loading && <Spinner size={12} aria-hidden />}<span>{resultLabel}</span></div><div className="flex shrink-0 items-center gap-1" role="toolbar" aria-label="Thread search controls"><ThreadSortControl showLabel /><ThreadFilterDropdown providers={providers} showLabel /></div></div>;
}

function ThreadSearchResults({ loading, rows, searchError, hasQuery, renderRow }: { loading: boolean; rows: SearchRow[]; searchError: boolean; hasQuery: boolean; renderRow: (row: SearchRow) => ReactNode }) {
  if (loading && rows.length === 0) return <CommandList className="max-h-[28rem] overflow-y-auto p-1.5"><div className="grid gap-1 px-1 py-2" aria-label="Loading threads">{[0, 1, 2].map((item) => <div key={item} className="flex h-14 animate-pulse items-center gap-3 rounded-md px-3"><span className="size-7 rounded-md bg-selected" /><span className="grid flex-1 gap-2"><span className="h-3 w-2/5 rounded bg-selected" /><span className="h-2.5 w-3/5 rounded bg-selected/70" /></span></div>)}</div></CommandList>;
  if (rows.length === 0) return <CommandList className="max-h-[28rem] overflow-y-auto p-1.5"><CommandEmpty>{searchError ? "Thread search is unavailable." : hasQuery ? "No matching threads." : "No recent threads."}</CommandEmpty></CommandList>;
  return <CommandList className="max-h-[28rem] overflow-y-auto p-1.5"><CommandGroup heading={hasQuery ? "Threads" : "Recent threads"}>{rows.map(renderRow)}</CommandGroup></CommandList>;
}

/** Applies the thread finder's active filters and sort order to recent threads. */
export function filterAndSortRecentThreads(
  threads: RecentThread[],
  filters: ThreadFilters,
  sortField: ThreadSortField,
  sortDirection: SortDirection,
): RecentThread[] {
  return [...threads]
    .filter(
      (thread) =>
        (filters.status.length === 0 ||
          filters.status.includes(thread.status)) &&
        (filters.provider.length === 0 ||
          filters.provider.includes(thread.provider)),
    )
    .sort((left, right) => {
      const order =
        sortField === "title"
          ? left.title.localeCompare(right.title)
          : left[sortField].localeCompare(right[sortField]);
      return sortDirection === "asc" ? order : -order;
    });
}

function ThreadSearchBranch({ branch }: { branch: string }) {
  return (
    <>
      <span aria-hidden className="text-muted/35">·</span>
      <Tooltip>
        <TooltipTrigger
          render={
            <span className="max-w-40 text-fade font-mono" aria-label={`Branch, ${branch}`}>
              {branch}
            </span>
          }
        />
        <TooltipContent>{branch}</TooltipContent>
      </Tooltip>
    </>
  );
}

/** One compact thread record in the cross-project finder. */
function ThreadSearchResult({
  row,
  onSelect,
}: {
  row: SearchRow;
  onSelect: () => void;
}) {
  const { thread } = row;
  const isUserCompleted = thread.user_completed_at !== null;
  const look = threadRowLook(useThreadRowState(thread.id));

  return (
    <CommandItem
      value={thread.id}
      onSelect={onSelect}
      className="group min-h-9 gap-2 rounded-md py-1.5 pl-2 pr-3"
      data-testid={`thread-search-result-${thread.id}`}
    >
      <ThreadStatusLane look={look} />
      <span
        className={cn(
          "min-w-0 flex-1 text-fade text-sm font-medium text-ink",
          isUserCompleted &&
            "text-muted line-through decoration-muted decoration-1",
        )}
      >
        {thread.title}
      </span>
      <div className="flex min-w-0 shrink items-center justify-end gap-2 whitespace-nowrap text-xs text-muted">
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                className="max-w-44 text-fade"
                aria-label={`Project, ${row.workspaceName}`}
              >
                {row.workspaceName}
              </span>
            }
          />
          <TooltipContent>{row.workspacePath}</TooltipContent>
        </Tooltip>
        {row.noProject ? null : <ThreadSearchBranch branch={thread.branch} />}
        <span className="shrink-0 font-mono text-caption tabular-nums text-muted/45">{relativeTime(thread.updated_at)}</span>
      </div>
    </CommandItem>
  );
}

/** Dedicated command-palette view for finding threads across every project. */
export function ThreadSearchView() {
  const query = useCommandPaletteStore((state) => state.query);
  const close = useCommandPaletteStore((state) => state.close);
  const recentThreads = useRecentThreadsStore((state) => state.threads);
  const recentLoading = useRecentThreadsStore((state) => state.loading);
  const fetchRecent = useRecentThreadsStore((state) => state.fetch);
  const serverResults = useSidebarSearchStore((state) => state.serverResults);
  const serverWorkspaces = useSidebarSearchStore(
    (state) => state.serverWorkspaces,
  );
  const isSearching = useSidebarSearchStore((state) => state.isSearching);
  const searchError = useSidebarSearchStore((state) => state.searchError);
  const filters = useSidebarSearchStore((state) => state.filters);
  const sortField = useSidebarSearchStore((state) => state.sortField);
  const sortDirection = useSidebarSearchStore((state) => state.sortDirection);
  const setSearchQuery = useSidebarSearchStore((state) => state.setQuery);
  const clearSearchQuery = useSidebarSearchStore((state) => state.clearQuery);
  const workspaces = useWorkspaceStore((state) => state.workspaces);
  const projectThreads = useWorkspaceStore((state) => state.threads);
  const setActiveWorkspace = useWorkspaceStore(
    (state) => state.setActiveWorkspace,
  );
  const setActiveThread = useWorkspaceStore((state) => state.setActiveThread);
  const setSidebarScope = useSidebarUiStore((state) => state.setScope);

  useEffect(() => {
    void fetchRecent(20);
  }, [fetchRecent]);

  useLayoutEffect(() => {
    setSearchQuery(query);
  }, [query, setSearchQuery]);

  useEffect(() => clearSearchQuery, [clearSearchQuery]);

  const workspaceById = useMemo(() => {
    const map = new Map<string, { name: string; path: string }>();
    for (const workspace of workspaces) {
      map.set(workspace.id, { name: workspace.name, path: workspace.path });
    }
    for (const workspace of serverWorkspaces) {
      map.set(workspace.id, { name: workspace.name, path: workspace.path });
    }
    return map;
  }, [serverWorkspaces, workspaces]);

  const sortedRecentThreads = useMemo(
    () =>
      filterAndSortRecentThreads(
        recentThreads,
        filters,
        sortField,
        sortDirection,
      ),
    [filters, recentThreads, sortDirection, sortField],
  );

  const rows = useMemo<SearchRow[]>(() => {
    if (!query.trim()) {
      return sortedRecentThreads.map((thread) => ({
        thread,
        workspaceName: thread.workspace_name,
        workspacePath: thread.workspace_path,
        noProject: isNoProjectWorkspaceId(workspaces, thread.workspace_id),
      }));
    }
    return serverResults.map((thread) => {
      const workspace = workspaceById.get(thread.workspace_id);
      return {
        thread,
        workspaceName: workspace?.name ?? "Unknown project",
        workspacePath: workspace?.path ?? "",
        noProject: isNoProjectWorkspaceId(workspaces, thread.workspace_id),
      };
    });
  }, [query, serverResults, sortedRecentThreads, workspaceById, workspaces]);

  const providers = useMemo(
    () =>
      [
        ...new Set([
          ...projectThreads.map((thread) => thread.provider),
          ...recentThreads.map((thread) => thread.provider),
          ...serverResults.map((thread) => thread.provider),
        ]),
      ].sort(),
    [projectThreads, recentThreads, serverResults],
  );

  const handleSelect = (thread: Thread | RecentThread) => {
    setSidebarScope(thread.user_completed_at === null ? "active" : "completed");
    setActiveWorkspace(thread.workspace_id);
    useUiStore.getState().setPrimarySurface("chat");
    setActiveThread(thread.id);
    close();
  };

  const hasQuery = Boolean(query.trim());
  const loading = hasQuery ? isSearching : recentLoading;
  const resultLabel = getThreadSearchResultLabel(loading, hasQuery, rows.length);

  return (
    <>
      <ThreadSearchToolbar loading={loading} resultLabel={resultLabel} providers={providers} />
      <ThreadSearchResults loading={loading} rows={rows} searchError={searchError} hasQuery={hasQuery} renderRow={(row) => <ThreadSearchResult key={row.thread.id} row={row} onSelect={() => handleSelect(row.thread)} />} />
      <PaletteFooterHints hints={PALETTE_LIST_HINTS} />
    </>
  );
}
