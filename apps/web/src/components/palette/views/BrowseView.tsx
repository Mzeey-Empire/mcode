import { useState, useEffect, useCallback, useMemo, useReducer, useRef } from "react";
import { ChevronRight, Folder } from "lucide-react";
import type { FilesystemBrowseResult, WorkspaceCreateErrorCode } from "@mcode/contracts/ws/methods";
import { CommandGroup, CommandItem, CommandList, CommandEmpty } from "@/components/ui/command";
import { Button } from "@/components/ui/button";
import { useCommandPaletteStore } from "@/stores/commandPaletteStore";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { getTransport } from "@/transport";
import { isMac, isWindows } from "@/lib/platform";
import { cn } from "@/lib/utils";
import {
  splitBrowseQuery,
  filterBrowseEntries,
  getPaletteMode,
} from "../CommandPalette.logic";
import { PaletteFooterHints, type PaletteHint } from "../PaletteFooterHints";

type BrowseResult = FilesystemBrowseResult;

const BROWSE_HINTS: readonly PaletteHint[] = [
  { keys: ["↑", "↓"], label: "Navigate" },
  { keys: ["Enter"], label: "Open" },
  { keys: ["Alt", "↑"], label: "Parent" },
  { keys: ["Esc"], label: "Close" },
];

const REGISTRATION_ERROR_COPY: Record<WorkspaceCreateErrorCode, string> = {
  path_not_absolute: "Type the full path to the folder.",
  path_not_found: "This folder doesn't exist.",
  not_a_directory: "That's a file, not a folder.",
  too_broad: "Pick a project folder, not your home folder or a drive.",
  permission_denied: "Mcode can't read this folder.",
  reserved_folder: "This folder belongs to a No project thread.",
};

const RESOLUTION_WARNING_COPY: Record<Exclude<BrowseResult["requestedPath"], "folder">, string> = {
  missing: REGISTRATION_ERROR_COPY.path_not_found,
  file: REGISTRATION_ERROR_COPY.not_a_directory,
};

// The workspace store keeps the raw failure; transport and server messages are not user copy.
const UNEXPECTED_ADD_ERROR_COPY = "Mcode couldn't add this folder. Try again.";

const FILE_MANAGER_NAME = isWindows ? "File Explorer" : isMac ? "Finder" : "Files";

type BrowseDirectoryState =
  | { readonly requestKey: string; readonly result: BrowseResult; readonly error: null }
  | { readonly requestKey: string; readonly result: null; readonly error: string };

type BrowseDirectoryAction =
  | { readonly type: "loaded"; readonly requestKey: string; readonly result: BrowseResult }
  | { readonly type: "failed"; readonly requestKey: string };

function browseDirectoryReducer(
  _state: BrowseDirectoryState | null,
  action: BrowseDirectoryAction,
): BrowseDirectoryState {
  if (action.type === "loaded") {
    return { requestKey: action.requestKey, result: action.result, error: null };
  }
  return { requestKey: action.requestKey, result: null, error: "Could not browse this path." };
}

/**
 * Filesystem browser rendered inside the unified palette when the input
 * query is a path (~/, /foo, ./, ../, C:\…) or the bare `/` drives trigger.
 *
 * Behavior:
 * - The query is split into a directory portion and a leaf filter via
 *   `splitBrowseQuery`. The directory is fetched server-side; the leaf is a
 *   client-side substring filter against the returned entries.
 * - `Enter` on a highlighted folder appends its name + a trailing `/` to the
 *   query, descending into it.
 * - `Cmd/Ctrl+Enter` adds an exact, explicitly chosen directory as a project, unless it is home
 *   or a filesystem root.
 * - On desktop, the footer opens the native folder dialog and adds the chosen folder.
 */
export function BrowseView() {
  const query = useCommandPaletteStore((state) => state.query);
  const setQuery = useCommandPaletteStore((state) => state.setQuery);
  const setPendingConfirm = useCommandPaletteStore((state) => state.setPendingConfirm);
  const setPendingBack = useCommandPaletteStore((state) => state.setPendingBack);
  const close = useCommandPaletteStore((state) => state.close);
  const createWorkspace = useWorkspaceStore((state) => state.createWorkspace);
  const beginNewThread = useWorkspaceStore((state) => state.beginNewThread);

  const folders = useBrowseFolders(query, setQuery);
  const { addError, canAdd, handleAdd, handlePickFolder } = useBrowseAddAction({
    query,
    leafFilter: folders.leafFilter,
    isDrivesMode: folders.isDrivesMode,
    result: folders.result,
    loading: folders.loading,
    error: folders.error,
    createWorkspace,
    beginNewThread,
    close,
  });

  useRegisteredBrowseActions({
    canAddCurrentDirectory: canAdd,
    handleAdd,
    canAscend: folders.canAscend,
    handleAscend: folders.handleAscend,
    setPendingConfirm,
    setPendingBack,
  });

  return (
    <>
      <BrowseList
        loading={folders.loading}
        error={folders.error}
        result={folders.result}
        isDrivesMode={folders.isDrivesMode}
        leafFilter={folders.leafFilter}
        filteredEntries={folders.filteredEntries}
        onSelect={folders.handleSelect}
      />
      <BrowseError error={folders.error} onRetry={folders.retry} />
      <BrowseAddError addError={addError} />
      <PaletteFooterHints
        hints={BROWSE_HINTS}
        trailing={window.desktopBridge ? <OpenInFileManager onClick={handlePickFolder} /> : null}
      />
    </>
  );
}

/**
 * What a path query shows: the listing of its folder, the entries its last segment filters to, and the moves
 * around it. The palette's browser and the move dialog's folder step both read it, so they list, filter and
 * step into folders the same way.
 */
export function useBrowseFolders(query: string, setQuery: (query: string) => void) {
  const isDrivesMode = getPaletteMode(query) === "drives";
  const { directoryPath, leafFilter } = getBrowseQueryParts(query, isDrivesMode);
  const [browseAttempt, setBrowseAttempt] = useState(0);
  const { result, loading, error } = useBrowseDirectory(directoryPath, browseAttempt);
  const { handleSelect, handleAscend } = useBrowseNavigation({ directoryPath, isDrivesMode, result, setQuery });
  const filteredEntries = useMemo(() => getFilteredEntries(result, leafFilter), [result, leafFilter]);
  const canAscend = Boolean(!isDrivesMode && leafFilter === "" && result?.parent);
  return {
    isDrivesMode,
    directoryPath,
    leafFilter,
    result,
    loading,
    error,
    filteredEntries,
    handleSelect,
    handleAscend,
    canAscend,
    retry: () => setBrowseAttempt((attempt) => attempt + 1),
  };
}

function getBrowseQueryParts(query: string, isDrivesMode: boolean) {
  if (isDrivesMode) return { directoryPath: "/", leafFilter: "" };
  return splitBrowseQuery(query);
}

function useBrowseDirectory(directoryPath: string, browseAttempt: number) {
  const requestKey = `${directoryPath}\u0000${browseAttempt}`;
  const [state, dispatch] = useReducer(browseDirectoryReducer, null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const data = await getTransport().filesystemBrowse(directoryPath);
        if (!cancelled) dispatch({ type: "loaded", requestKey, result: data });
      } catch {
        if (!cancelled) dispatch({ type: "failed", requestKey });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [directoryPath, requestKey]);

  if (!state || state.requestKey !== requestKey) {
    return { result: null, loading: true, error: null };
  }
  return { result: state.result, loading: false, error: state.error };
}

function getFilteredEntries(result: BrowseResult | null, leafFilter: string) {
  if (!result) return [];
  return filterBrowseEntries(result.entries, leafFilter);
}

function canAddCurrentDirectory({
  leafFilter,
  isDrivesMode,
  result,
  loading,
  error,
  isAdding,
}: {
  leafFilter: string;
  isDrivesMode: boolean;
  result: BrowseResult | null;
  loading: boolean;
  error: string | null;
  isAdding: boolean;
}): boolean {
  return Boolean(
    !isDrivesMode &&
      !loading &&
      !error &&
      !isAdding &&
      leafFilter === "" &&
      isAddableFolder(result),
  );
}

function isAddableFolder(result: BrowseResult | null): boolean {
  return Boolean(result?.requestedPath === "folder" && !result.isTooBroad);
}

function useBrowseAddAction({
  query,
  leafFilter,
  isDrivesMode,
  result,
  loading,
  error,
  createWorkspace,
  beginNewThread,
  close,
}: {
  query: string;
  leafFilter: string;
  isDrivesMode: boolean;
  result: BrowseResult | null;
  loading: boolean;
  error: string | null;
  createWorkspace: ReturnType<typeof useWorkspaceStore.getState>["createWorkspace"];
  beginNewThread: (workspaceId?: string | null) => void;
  close: () => void;
}) {
  const [addErrorState, setAddErrorState] = useState<{
    readonly query: string;
    readonly message: string;
    readonly rejectedPath: string | null;
  } | null>(null);
  const [isAdding, setIsAdding] = useState(false);
  // Set synchronously so a second Add or dialog pick cannot start before the first re-renders.
  const addInFlight = useRef(false);
  // A rejection belongs to the path that produced it; returning to that path later re-checks it.
  if (addErrorState && addErrorState.query !== query) setAddErrorState(null);
  const currentError = addErrorState?.query === query ? addErrorState : null;
  const addError = currentError?.message ?? null;
  // The listing that made this folder addable is stale once the server rejects it.
  const isRejected = currentError !== null && currentError.rejectedPath === result?.path;
  const isCurrentDirectoryAddable = !isRejected && canAddCurrentDirectory({
    leafFilter,
    isDrivesMode,
    result,
    loading,
    error,
    isAdding,
  });

  // A reused registration opens the existing project the same way a new one does.
  const addFolder = useCallback(async (choosePath: () => Promise<string | null | undefined>) => {
    if (addInFlight.current) return;
    addInFlight.current = true;
    try {
      const path = await choosePath();
      if (!path) return;
      setAddErrorState(null);
      setIsAdding(true);
      const created = await createWorkspace(undefined, path);
      if (!created.ok) {
        setAddErrorState({ query, message: REGISTRATION_ERROR_COPY[created.error.code], rejectedPath: path });
        return;
      }
      beginNewThread(created.workspace.id);
      close();
    } catch {
      setAddErrorState({ query, message: UNEXPECTED_ADD_ERROR_COPY, rejectedPath: null });
    } finally {
      addInFlight.current = false;
      setIsAdding(false);
    }
  }, [beginNewThread, close, createWorkspace, query]);

  const handleAdd = useCallback(async () => {
    if (isCurrentDirectoryAddable && result) await addFolder(async () => result.path);
  }, [addFolder, isCurrentDirectoryAddable, result]);

  const handlePickFolder = useCallback(
    () => addFolder(async () => window.desktopBridge?.showOpenDialog({ title: "Add a project folder" })),
    [addFolder],
  );

  return { addError, canAdd: isCurrentDirectoryAddable, handleAdd, handlePickFolder };
}

function useBrowseNavigation({
  directoryPath,
  isDrivesMode,
  result,
  setQuery,
}: {
  directoryPath: string;
  isDrivesMode: boolean;
  result: BrowseResult | null;
  setQuery: (query: string) => void;
}) {
  const handleSelect = useCallback(
    (entryName: string) => setQuery(getSelectedDirectoryPath(entryName, directoryPath, isDrivesMode)),
    [directoryPath, isDrivesMode, setQuery],
  );
  const handleAscend = useCallback(() => {
    if (result?.parent) setQuery(getParentDirectoryPath(result.parent));
  }, [result, setQuery]);

  return { handleSelect, handleAscend };
}

function getSelectedDirectoryPath(
  entryName: string,
  directoryPath: string,
  isDrivesMode: boolean,
): string {
  if (isDrivesMode) return /^[A-Za-z]:$/.test(entryName) ? `${entryName}\\` : entryName;
  const separator = directoryPath.includes("\\") && !directoryPath.includes("/") ? "\\" : "/";
  return directoryPath + entryName + separator;
}

function getParentDirectoryPath(parent: string): string {
  const separator = /^[A-Za-z]:/.test(parent) ? "\\" : "/";
  return parent.endsWith(separator) ? parent : parent + separator;
}

function useRegisteredBrowseActions({
  canAddCurrentDirectory,
  handleAdd,
  canAscend,
  handleAscend,
  setPendingConfirm,
  setPendingBack,
}: {
  canAddCurrentDirectory: boolean;
  handleAdd: () => Promise<void>;
  canAscend: boolean;
  handleAscend: () => void;
  setPendingConfirm: (action: (() => void) | null) => void;
  setPendingBack: (action: (() => void) | null) => void;
}) {
  useEffect(() => {
    setPendingConfirm(canAddCurrentDirectory ? handleAdd : null);
    return () => setPendingConfirm(null);
  }, [canAddCurrentDirectory, handleAdd, setPendingConfirm]);

  useEffect(() => {
    setPendingBack(canAscend ? handleAscend : null);
    return () => setPendingBack(null);
  }, [canAscend, handleAscend, setPendingBack]);
}

/** The folders of a listing, or why there are none. Rows are cmdk items, so a cmdk root above supplies the keyboard. */
export function BrowseList({
  loading,
  error,
  result,
  isDrivesMode,
  leafFilter,
  filteredEntries,
  onSelect,
  namesAnyFolder = false,
  roomy = false,
}: {
  loading: boolean;
  error: string | null;
  result: BrowseResult | null;
  isDrivesMode: boolean;
  leafFilter: string;
  filteredEntries: BrowseResult["entries"];
  onSelect: (entryName: string) => void;
  /** Heads the list with the folder's name for any folder, including home, where the palette's Add refuses one. */
  namesAnyFolder?: boolean;
  /** Draws the rows as the move palette's rows are: a 16px lead, a 12px chevron, the selected fill, and 44px high on a narrow screen. */
  roomy?: boolean;
}) {
  return (
    <CommandList className={cn("max-h-80", roomy && "scroll-fade-y max-[560px]:max-h-[min(39.6rem,calc(100vh-30rem))]")}>
      <BrowseEntries
        roomy={roomy}
        error={error}
        result={result}
        isDrivesMode={isDrivesMode}
        leafFilter={leafFilter}
        filteredEntries={filteredEntries}
        onSelect={onSelect}
        namesAnyFolder={namesAnyFolder}
      />
      <BrowseMessages
        loading={loading}
        error={error}
        result={result}
        isDrivesMode={isDrivesMode}
        leafFilter={leafFilter}
        filteredEntries={filteredEntries}
      />
    </CommandList>
  );
}

function BrowseMessages({
  loading,
  error,
  result,
  isDrivesMode,
  leafFilter,
  filteredEntries,
}: {
  loading: boolean;
  error: string | null;
  result: BrowseResult | null;
  isDrivesMode: boolean;
  leafFilter: string;
  filteredEntries: BrowseResult["entries"];
}) {
  return (
    <>
      <BrowseLoadingMessage loading={loading} hasResult={Boolean(result)} />
      <BrowsePathErrorMessage error={error} />
      <BrowseResolutionWarning
        loading={loading}
        error={error}
        requestedPath={result?.requestedPath}
        isDrivesMode={isDrivesMode}
      />
      <BrowseEmptyMessage
        loading={loading}
        error={error}
        isDrivesMode={isDrivesMode}
        leafFilter={leafFilter}
        entryCount={filteredEntries.length}
      />
    </>
  );
}

function BrowseLoadingMessage({ loading, hasResult }: { loading: boolean; hasResult: boolean }) {
  if (!loading || hasResult) return null;
  return <CommandEmpty>Loading…</CommandEmpty>;
}

function BrowsePathErrorMessage({ error }: { error: string | null }) {
  if (!error) return null;
  return <CommandEmpty>{error}</CommandEmpty>;
}

function BrowseResolutionWarning({
  loading,
  error,
  requestedPath,
  isDrivesMode,
}: {
  loading: boolean;
  error: string | null;
  requestedPath: BrowseResult["requestedPath"] | undefined;
  isDrivesMode: boolean;
}) {
  if (loading || error || !requestedPath || requestedPath === "folder" || isDrivesMode) return null;

  return (
    <div data-testid="browse-resolution-warning" className="mx-3 mb-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning" role="alert">
      {RESOLUTION_WARNING_COPY[requestedPath]}
    </div>
  );
}

function BrowseEmptyMessage({
  loading,
  error,
  isDrivesMode,
  leafFilter,
  entryCount,
}: {
  loading: boolean;
  error: string | null;
  isDrivesMode: boolean;
  leafFilter: string;
  entryCount: number;
}) {
  if (loading || error || isDrivesMode || entryCount > 0) return null;

  return (
    <CommandEmpty>
      {leafFilter ? `No folders match "${leafFilter}".` : "No subfolders here."}
    </CommandEmpty>
  );
}

function BrowseEntries({
  error,
  result,
  isDrivesMode,
  leafFilter,
  filteredEntries,
  onSelect,
  namesAnyFolder,
  roomy,
}: {
  error: string | null;
  result: BrowseResult | null;
  isDrivesMode: boolean;
  leafFilter: string;
  filteredEntries: BrowseResult["entries"];
  onSelect: (entryName: string) => void;
  namesAnyFolder: boolean;
  roomy: boolean;
}) {
  if (error) return null;

  return (
    <CommandGroup heading={getEntriesHeading(result, isDrivesMode, leafFilter, namesAnyFolder)} className={roomy ? "[&_[cmdk-group-heading]]:pb-1.5!" : undefined}>
      {filteredEntries.map((entry) => (
        <CommandItem
          key={entry.name}
          value={entry.name}
          keywords={[entry.name]}
          onSelect={() => onSelect(entry.name)}
          className={cn("group/row gap-2 px-2 py-1.5 text-body-small", roomy && "aria-selected:bg-selected! max-[560px]:min-h-11")}
        >
          <span className={cn("flex shrink-0 items-center justify-center text-muted group-aria-selected/row:text-ink", roomy ? "size-4" : "size-[1.4rem]")}>
            <Folder aria-hidden className="size-[1.4rem]" />
          </span>
          <span className="text-fade text-ink group-aria-selected/row:font-medium">{entry.name}</span>
          <ChevronRight aria-hidden className={cn("ml-auto hidden shrink-0 text-muted group-aria-selected/row:block", roomy ? "size-3" : "size-[1.4rem]")} />
        </CommandItem>
      ))}
    </CommandGroup>
  );
}

// Naming the folder only once it can be added tells the user which folder Add would register.
function getEntriesHeading(result: BrowseResult | null, isDrivesMode: boolean, leafFilter: string, namesAnyFolder: boolean): string {
  if (isDrivesMode) return "Drives";
  const nameable = namesAnyFolder ? result?.requestedPath === "folder" : isAddableFolder(result);
  if (leafFilter !== "" || !nameable) return "Folders";
  return `Folders in ${folderName(result?.path ?? "")}`;
}

function folderName(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? path;
}

/** The line under a listing that failed, with its retry. */
export function BrowseError({ error, onRetry }: { error: string | null; onRetry: () => void }) {
  if (!error) return null;

  return (
    <div className="flex items-center justify-between gap-3 border-t border-border/60 px-4 py-2 text-xs" role="alert">
      <span className="text-muted">Check the path or retry the folder listing.</span>
      <Button type="button" size="compact" variant="outline" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

function BrowseAddError({ addError }: { addError: string | null }) {
  if (!addError) return null;

  return (
    <p data-testid="browse-add-error" role="alert" className="px-2.5 pt-1 pb-1.5 text-caption text-destructive">
      {addError}
    </p>
  );
}

function OpenInFileManager({ onClick }: { onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      className="h-6 rounded-badge px-1.5 text-caption text-muted hover:text-ink"
    >
      Open in {FILE_MANAGER_NAME}
    </Button>
  );
}
