import { useState, useRef, useCallback, useEffect, useMemo, type MutableRefObject } from "react";
import { getTransport } from "@/transport";
import { refreshWorkspaceFiles } from "@/features/projects/files/useWorkspaceFileRefresh";
import {
  providerCatalogCacheKey,
  useProviderCatalogStore,
} from "@/stores/providerCatalogStore";
import type { ProviderCatalogRequest, ProviderPluginCapability, SelectableProviderAgent } from "@mcode/contracts/providers/capability-catalog";
import { useRecentPicksStore } from "@/stores/recentPicksStore";
import { filterMentionSuggestions } from "./mention-filter";

interface UseFileAutocompleteOptions {
  workspaceId?: string;
  threadId?: string;
  providerId?: string;
  cwd?: string;
}

export type MentionSuggestion =
  | {
      id: string;
      kind: "agent";
      group: "Agents";
      label: string;
      name: string;
      path: string;
      provider: "codex";
      description?: string;
    }
  | {
      id: string;
      kind: "file";
      group: "Files";
      label: string;
      path: string;
    }
  | {
      id: string;
      kind: "plugin";
      group: "Plugins";
      label: string;
      name: string;
      path: string;
      description?: string;
    };

interface UseFileAutocompleteResult {
  isOpen: boolean;
  suggestions: MentionSuggestion[];
  query: string;
  triggerStart: number;
  handleInputChange: (text: string, cursorPos: number) => Promise<void>;
  selectSuggestion: (suggestion: MentionSuggestion) => MentionSuggestion;
  dismiss: () => void;
}

interface MentionTrigger {
  readonly query: string;
  readonly start: number;
}

interface ScopedFileList {
  readonly scopeKey: string;
  readonly files: string[];
  /** Whether `files` is an answer, which an empty workspace also gives. */
  readonly loaded: boolean;
}

/** Build a composite cache key from workspace + thread scope. */
function scopeKey(workspaceId: string, threadId?: string): string {
  return threadId ? `${workspaceId}:${threadId}` : workspaceId;
}

/**
 * Returns the active @ trigger before the Composer cursor. Its query runs on across spaces to the start of the line,
 * so "@chat menu trigger" is one search by words of a path. The nearest "@" decides: one inside a word ("a@b") or
 * followed by a space is no search.
 */
function findMentionTrigger(text: string, cursorPos: number): MentionTrigger | null {
  for (let index = cursorPos - 1; index >= 0; index -= 1) {
    const character = text[index];
    if (character === "\n") return null;
    if (character !== "@") continue;
    const query = text.slice(index + 1, cursorPos);
    if ((index > 0 && !/\s/.test(text[index - 1])) || /^\s/.test(query)) return null;
    return { start: index, query: query.toLowerCase() };
  }
  return null;
}

/** Marks a provider catalog scope for one picker-open refresh. */
function claimCatalogRefresh(
  request: ProviderCatalogRequest | null,
  catalogKey: string,
  refreshedScopeRef: MutableRefObject<string | null>,
): boolean {
  if (request === null || refreshedScopeRef.current === catalogKey) return false;
  refreshedScopeRef.current = catalogKey;
  return true;
}

/** Loads missing file and provider catalog data for an open mention picker. */
async function loadMentionResources({
  allFiles,
  loadFiles,
  shouldRefreshCatalog,
  catalogRequest,
}: {
  allFiles: readonly string[];
  loadFiles: () => Promise<string[] | undefined>;
  shouldRefreshCatalog: boolean;
  catalogRequest: ProviderCatalogRequest | null;
}): Promise<void> {
  const filesPromise = allFiles.length === 0 ? loadFiles() : Promise.resolve(undefined);
  const catalogPromise = shouldRefreshCatalog && catalogRequest
    ? useProviderCatalogStore.getState().load(catalogRequest, true).catch((err) => {
        console.error("[useFileAutocomplete] Failed to load Codex agents:", err);
        return undefined;
      })
    : Promise.resolve(undefined);
  await Promise.all([filesPromise, catalogPromise]);
}

/** Cache file list per scope (workspace + thread) to avoid repeated IPC calls. */
const fileListCache = new Map<string, string[]>();

/** In-flight fetch promises keyed by scope, so concurrent callers reuse the same request. */
const inFlightFetches = new Map<string, Promise<string[]>>();

/** Mounted hooks that must discard local data after a cache invalidation. */
const cacheInvalidationListeners = new Set<(key?: string) => void>();
const EMPTY_FILE_LIST: readonly string[] = [];
const EMPTY_SUGGESTIONS: MentionSuggestion[] = [];

/**
 * Clear the cached file list for a scope.
 * Pass workspaceId (and optionally threadId) to clear a specific scope,
 * or call with no arguments to clear everything.
 */
export function clearFileListCache(workspaceId?: string, threadId?: string): void {
  if (workspaceId) {
    const key = scopeKey(workspaceId, threadId);
    fileListCache.delete(key);
    for (const listener of cacheInvalidationListeners) listener(key);
  } else {
    fileListCache.clear();
    for (const listener of cacheInvalidationListeners) listener();
  }
}

/**
 * Hook for @ file autocomplete in the Composer.
 *
 * Detects `@` triggers by scanning backward from the cursor, shows cached
 * selectable agents, lazy-loads workspace files, and reconciles the bounded
 * provider catalog while the picker stays open. Caches file lists per scope.
 */
export function useFileAutocomplete({
  workspaceId,
  threadId,
  providerId,
  cwd,
}: UseFileAutocompleteOptions): UseFileAutocompleteResult {
  const [isOpen, setIsOpen] = useState(false);
  const [fileList, setFileList] = useState<ScopedFileList>({ scopeKey: "", files: [], loaded: false });
  const [query, setQuery] = useState("");
  const [triggerStart, setTriggerStart] = useState(-1);
  // Where the "@" is whose search ended on a space with nothing listed. It stays closed while the user keeps typing that
  // search, as the "/" menu does, and is forgotten once the trigger goes.
  const spentTriggerStartRef = useRef(-1);
  const requestEpochRef = useRef(0);
  const refreshedAgentScopeRef = useRef<string | null>(null);
  const currentScopeKey = workspaceId ? scopeKey(workspaceId, threadId) : "";
  const allFiles = fileList.scopeKey === currentScopeKey ? fileList.files : EMPTY_FILE_LIST;
  const filesLoaded = fileList.scopeKey === currentScopeKey && fileList.loaded;
  const catalogRequest = useMemo<ProviderCatalogRequest | null>(() => (
    workspaceId && providerId === "codex"
      ? cwd
        ? { providerId: "codex", cwd }
        : { providerId: "codex", workspaceId, ...(threadId ? { threadId } : {}) }
      : null
  ), [cwd, workspaceId, threadId, providerId]);
  const catalogKey = catalogRequest ? providerCatalogCacheKey(catalogRequest) : "";
  const catalogSnapshot = useProviderCatalogStore((state) => (
    catalogKey ? state.entries[catalogKey]?.snapshot ?? null : null
  ));
  const catalogAgents = useMemo(
    () => (catalogSnapshot?.selectableAgents ?? []).map(toAgentSuggestion),
    [catalogSnapshot],
  );
  const catalogPlugins = useMemo(
    () => (catalogSnapshot?.entries ?? [])
      .filter((entry): entry is ProviderPluginCapability => entry.kind === "plugin")
      .map(toPluginSuggestion),
    [catalogSnapshot],
  );

  useEffect(() => {
    requestEpochRef.current += 1;
    refreshedAgentScopeRef.current = null;
    // oxlint-disable-next-line react/set-state-in-effect -- A provider catalog switch must close the picker before it can expose entries from a different provider scope.
    setIsOpen(false);
  }, [catalogKey]);

  // Reset the request lifecycle when scope changes; render ignores the prior scope's file list.
  const prevScopeRef = useRef<string>("");
  useEffect(() => {
    if (currentScopeKey !== prevScopeRef.current) {
      requestEpochRef.current += 1;
      refreshedAgentScopeRef.current = null;
      prevScopeRef.current = currentScopeKey;
      setIsOpen(false);
    }
  }, [currentScopeKey]);

  const loadFiles = useCallback(async (): Promise<string[] | undefined> => {
    if (!workspaceId) return;

    const key = scopeKey(workspaceId, threadId);

    // Return from cache if available.
    const cached = fileListCache.get(key);
    if (cached) {
      setFileList({ scopeKey: key, files: cached, loaded: true });
      return cached;
    }

    // Reuse an in-flight fetch for the same scope instead of starting a new one.
    const existing = inFlightFetches.get(key);
    if (existing) {
      const files = await existing;
      setFileList({ scopeKey: key, files, loaded: true });
      return files;
    }

    // Start a new fetch and store its promise so concurrent callers share it.
    const fetchPromise = getTransport()
      .listWorkspaceFiles(workspaceId, threadId)
      .then(({ paths }) => {
        fileListCache.set(key, paths);
        return paths;
      })
      .catch((err) => {
        console.error("[useFileAutocomplete] Failed to load files:", err);
        return [] as string[];
      })
      .finally(() => {
        inFlightFetches.delete(key);
      });

    inFlightFetches.set(key, fetchPromise);

    const files = await fetchPromise;
    // Only update state if scope hasn't changed during the async gap.
    if (prevScopeRef.current === key) {
      setFileList({ scopeKey: key, files, loaded: true });
    }
    return files;
  }, [workspaceId, threadId]);

  // Opening the picker is an attention boundary: ask the server for one
  // status check so externally created files invalidate the cached list.
  useEffect(() => {
    if (!isOpen || !workspaceId) return;
    refreshWorkspaceFiles(workspaceId, threadId);
  }, [isOpen, threadId, workspaceId]);

  useEffect(() => {
    const listener = (invalidatedKey?: string) => {
      if (invalidatedKey && invalidatedKey !== prevScopeRef.current) return;
      requestEpochRef.current += 1;
      refreshedAgentScopeRef.current = null;
      setFileList({ scopeKey: prevScopeRef.current, files: [], loaded: false });
      if (isOpen) void loadFiles();
    };
    cacheInvalidationListeners.add(listener);
    return () => {
      requestEpochRef.current += 1;
      cacheInvalidationListeners.delete(listener);
    };
  }, [isOpen, loadFiles]);

  const dismiss = useCallback(() => {
    requestEpochRef.current += 1;
    refreshedAgentScopeRef.current = null;
    setIsOpen(false);
    setQuery("");
    setTriggerStart(-1);
  }, []);

  const handleInputChange = useCallback(
    async (text: string, cursorPos: number) => {
      const requestEpoch = ++requestEpochRef.current;
      const requestScope = workspaceId ? scopeKey(workspaceId, threadId) : "";
      const trigger = findMentionTrigger(text, cursorPos);
      if (!trigger) {
        spentTriggerStartRef.current = -1;
        dismiss();
        return;
      }
      // A list still loading says nothing about the query, so only a loaded one can end a search.
      if (
        spentTriggerStartRef.current === trigger.start ||
        (/\s$/.test(trigger.query) && filesLoaded &&
          filterMentionSuggestions(allFiles, catalogAgents, catalogPlugins, trigger.query).length === 0)
      ) {
        spentTriggerStartRef.current = trigger.start;
        dismiss();
        return;
      }

      setQuery(trigger.query);
      setTriggerStart(trigger.start);

      setIsOpen(true);

      const shouldRefreshCatalog = claimCatalogRefresh(
        catalogRequest,
        catalogKey,
        refreshedAgentScopeRef,
      );
      await loadMentionResources({
        allFiles,
        loadFiles,
        shouldRefreshCatalog,
        catalogRequest,
      });
      if (
        requestEpochRef.current !== requestEpoch ||
        prevScopeRef.current !== requestScope
      ) {
        return;
      }

      setIsOpen(true);
    },
    [allFiles, catalogAgents, catalogKey, catalogPlugins, catalogRequest, dismiss, filesLoaded, loadFiles, threadId, workspaceId],
  );

  const recentMentions = useRecentPicksStore((state) => state.mentions);
  const suggestions = useMemo(
    () => (
      isOpen
        ? filterMentionSuggestions(allFiles, catalogAgents, catalogPlugins, query, recentMentions)
        : EMPTY_SUGGESTIONS
    ),
    [allFiles, catalogAgents, catalogPlugins, isOpen, query, recentMentions],
  );

  const selectSuggestion = useCallback((suggestion: MentionSuggestion): MentionSuggestion => {
    // Only an accepted pick counts, from the keyboard or the pointer: both end here.
    useRecentPicksStore.getState().recordMention(suggestion.id);
    requestEpochRef.current += 1;
    setIsOpen(false);
    setQuery("");
    setTriggerStart(-1);
    return suggestion;
  }, []);

  return {
    isOpen,
    suggestions,
    query,
    triggerStart,
    handleInputChange,
    selectSuggestion,
    dismiss,
  };
}

function toAgentSuggestion(agent: SelectableProviderAgent): MentionSuggestion {
  return {
    id: `agent:${agent.providerId}:${agent.nativeId}`,
    kind: "agent",
    group: "Agents",
    label: agent.name,
    name: agent.name,
    path: agent.path,
    provider: "codex",
    ...(agent.description ? { description: agent.description } : {}),
  };
}

function toPluginSuggestion(plugin: ProviderPluginCapability): MentionSuggestion {
  return {
    id: `plugin:${plugin.identity.providerId}:${plugin.identity.nativeId}`,
    kind: "plugin",
    group: "Plugins",
    label: plugin.name,
    name: plugin.name,
    path: plugin.mentionPath,
    ...(plugin.description ? { description: plugin.description } : {}),
  };
}
