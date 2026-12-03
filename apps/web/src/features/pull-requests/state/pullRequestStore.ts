import type { PullRequestActor, PullRequestCapabilities, PullRequestCapabilityReason, PullRequestCapabilityLimitation, PullRequestError, PullRequestRelationship, PullRequestState, PullRequestSummary } from "@mcode/contracts/pull-requests";
import { create } from "zustand";
import { getSavedCopyStore } from "./pullRequestSavedCopies";
import {
  getPullRequestTransport,
  type PullRequestTransport,
} from "@/transport/pull-requests";

/** Relationship tab exposed by the pull request inbox. */
export type PullRequestInboxRelationship = "all" | "reviewing" | "authored";

/** Request status for the current pull request inbox query. */
export type PullRequestInboxStatus =
  "idle" | "loading" | "ready" | "refreshing" | "error";

/** Aggregate check states available to the pull request inbox filter. */
export type PullRequestCheckState = PullRequestSummary["checks"]["state"];

interface PullRequestPageCacheEntry {
  items: PullRequestSummary[];
  nextCursor: string | null;
  snapshotVersion: string;
  fetchedAt: string;
  staleAt: string;
}

/**
 * Who the GitHub token belongs to. `loading` is only the time before the first answer, so a failed lookup
 * is `error` with its reason instead of looking like a lookup that never finishes.
 */
export type PullRequestViewerState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly viewer: PullRequestActor }
  | { readonly status: "error"; readonly error: PullRequestError };

/** Public state and actions for the normalized pull request inbox. */
export interface PullRequestStoreState {
  entities: Record<string, PullRequestSummary>;
  orderedKeys: string[];
  pages: PullRequestPageCacheEntry[];
  relationship: PullRequestInboxRelationship;
  loadedRelationship: PullRequestInboxRelationship | null;
  states: PullRequestState[];
  search: string;
  repositoryFilter: string | null;
  authorFilter: string | null;
  reviewFilters: PullRequestRelationship[];
  checkFilters: PullRequestCheckState[];
  selectedKey: string | null;
  nextCursor: string | null;
  snapshotVersion: string | null;
  fetchedAt: number | null;
  staleAt: number | null;
  stale: boolean;
  status: PullRequestInboxStatus;
  error: PullRequestError | null;
  capabilities: PullRequestCapabilities | null;
  viewer: PullRequestViewerState;
  /**
   * The GitHub host the viewer signed in to, from this session's capabilities lookup. Null until that answers, and
   * with a server that does not report one; saved pull request copies need it to tell accounts on different hosts apart.
   */
  host: string | null;
  limitations: PullRequestCapabilityLimitation[];
  activeCapabilitiesOperationId: string | null;
  activeListOperationId: string | null;
  setRelationship: (relationship: PullRequestInboxRelationship) => void;
  setStates: (states: PullRequestState[]) => void;
  setSearch: (search: string) => void;
  setRepositoryFilter: (repository: string | null) => void;
  setAuthorFilter: (author: string | null) => void;
  toggleReviewFilter: (relationship: PullRequestRelationship) => void;
  toggleCheckFilter: (check: PullRequestCheckState) => void;
  clearLocalFilters: () => void;
  setSelectedKey: (key: string | null) => void;
  moveSelection: (delta: number) => void;
  selectBoundary: (boundary: "first" | "last") => void;
  loadCapabilities: (transport?: PullRequestTransport) => Promise<boolean>;
  loadFirstPage: (transport?: PullRequestTransport) => Promise<void>;
  loadNextPage: (transport?: PullRequestTransport) => Promise<void>;
  refreshIfStale: (transport?: PullRequestTransport) => Promise<void>;
  /** Mark inbox data stale and refresh the first page after a remote mutation. */
  invalidateAfterMutation: (transport?: PullRequestTransport) => Promise<void>;
  cancelActive: (transport?: PullRequestTransport) => Promise<void>;
  reset: () => void;
}

const MAX_CACHED_PAGES = 10;
const MAX_NORMALIZED_RESULTS = 1_000;
const DEFAULT_RELATIONSHIPS: PullRequestRelationship[] = [
  "authored",
  "direct_review_requested",
  "team_review_requested",
  "reviewed",
];
const REVIEWING_RELATIONSHIPS: PullRequestRelationship[] = [
  "direct_review_requested",
  "team_review_requested",
  "reviewed",
];
let operationSequence = 0;

const dataInitialState = {
  entities: {} as Record<string, PullRequestSummary>,
  orderedKeys: [] as string[],
  pages: [] as PullRequestPageCacheEntry[],
  relationship: "all" as PullRequestInboxRelationship,
  loadedRelationship: null as PullRequestInboxRelationship | null,
  states: ["open"] as PullRequestState[],
  search: "",
  repositoryFilter: null as string | null,
  authorFilter: null as string | null,
  reviewFilters: [] as PullRequestRelationship[],
  checkFilters: [] as PullRequestCheckState[],
  selectedKey: null as string | null,
  nextCursor: null as string | null,
  snapshotVersion: null as string | null,
  fetchedAt: null as number | null,
  staleAt: null as number | null,
  stale: false,
  status: "idle" as PullRequestInboxStatus,
  error: null as PullRequestError | null,
  capabilities: null as PullRequestCapabilities | null,
  viewer: { status: "loading" } as PullRequestViewerState,
  host: null as string | null,
  limitations: [] as PullRequestCapabilityLimitation[],
  activeCapabilitiesOperationId: null as string | null,
  activeListOperationId: null as string | null,
};

/** Return the stable provider-neutral key for a pull request summary. */
export function getPullRequestKey(summary: PullRequestSummary): string {
  const { provider, repositoryNodeId, number } = summary.identity;
  return `${provider}:${repositoryNodeId}:${number}`;
}

/** Return the relationship query represented by an inbox tab. */
export function getRelationshipsForInboxTab(
  relationship: PullRequestInboxRelationship,
): PullRequestRelationship[] {
  if (relationship === "authored") return ["authored"];
  if (relationship === "reviewing") return REVIEWING_RELATIONSHIPS;
  return DEFAULT_RELATIONSHIPS;
}

/** Return whether an inbox snapshot is older than its server-provided stale time. */
export function isPullRequestSnapshotStale(
  staleAt: number | null,
  now = Date.now(),
): boolean {
  return staleAt === null || now >= staleAt;
}

function createOperationId(kind: "cap" | "list"): string {
  operationSequence += 1;
  return `pr-${kind}-${Date.now().toString(36)}-${operationSequence.toString(36)}`;
}

const LOADING_VIEWER: PullRequestViewerState = { status: "loading" };

/** A failed refresh keeps the viewer already known: only a viewer never learned becomes an error. */
function viewerAfterFailure(
  current: PullRequestViewerState,
  error: PullRequestError,
): PullRequestViewerState {
  return current.status === "ready" ? current : { status: "error", error };
}

function deniedCapabilitiesForError(
  error: PullRequestError,
): PullRequestCapabilities {
  const reason: PullRequestCapabilityReason =
    error.code === "unauthenticated"
      ? "unauthenticated"
      : error.code === "forbidden"
        ? "forbidden"
        : "remote_unavailable";
  const denied = { allowed: false, reason } as const;
  return {
    read: denied,
    teamRequests: denied,
    comment: denied,
    review: denied,
    readiness: denied,
    close: denied,
    merge: denied,
    reviewWorktree: denied,
  };
}

function mergeSummary(
  current: PullRequestSummary | undefined,
  incoming: PullRequestSummary,
): PullRequestSummary {
  if (!current) return incoming;
  const relationships = Array.from(
    new Set([...current.relationships, ...incoming.relationships]),
  ) as PullRequestRelationship[];
  return {
    ...(Date.parse(incoming.updatedAt) >= Date.parse(current.updatedAt)
      ? incoming
      : current),
    relationships,
  };
}

function mergeNormalizedResults(
  currentEntities: Record<string, PullRequestSummary>,
  currentOrderedKeys: string[],
  items: PullRequestSummary[],
): {
  entities: Record<string, PullRequestSummary>;
  orderedKeys: string[];
} {
  const entities = { ...currentEntities };
  const orderedKeys = [...currentOrderedKeys];
  for (const item of items) {
    const key = getPullRequestKey(item);
    if (!entities[key]) orderedKeys.push(key);
    entities[key] = mergeSummary(entities[key], item);
  }

  if (orderedKeys.length <= MAX_NORMALIZED_RESULTS) {
    return { entities, orderedKeys };
  }

  const boundedKeys = orderedKeys.slice(0, MAX_NORMALIZED_RESULTS);
  const boundedEntities = Object.fromEntries(
    boundedKeys.flatMap((key) => {
      const item = entities[key];
      return item ? [[key, item] as const] : [];
    }),
  );
  return { entities: boundedEntities, orderedKeys: boundedKeys };
}

async function cancelOperation(
  operationId: string | null,
  transport: PullRequestTransport,
): Promise<void> {
  if (!operationId) return;
  try {
    await transport.cancel({ operationId });
  } catch {
    // Selection and query changes must remain responsive when cancellation races disconnect.
  }
}

interface StartedListPage {
  append: boolean;
  before: PullRequestStoreState;
  cursor: string | null;
  operationId: string;
  relationship: PullRequestInboxRelationship;
  transport: PullRequestTransport;
}

function beginListPage(
  append: boolean,
  transportOverride: PullRequestTransport | undefined,
): StartedListPage | null {
  const before = usePullRequestStore.getState();
  const cursor = append ? before.nextCursor : null;
  if (append && !cursor) return null;
  const operationId = createOperationId("list");
  const relationship = append
    ? (before.loadedRelationship ?? before.relationship)
    : before.relationship;
  usePullRequestStore.setState({
    activeListOperationId: operationId,
    status: before.orderedKeys.length > 0 ? "refreshing" : "loading",
    error: null,
  });
  return {
    append,
    before,
    cursor,
    operationId,
    relationship,
    transport: transportOverride ?? getPullRequestTransport(),
  };
}

function isCurrentListOperation(operationId: string): boolean {
  return usePullRequestStore.getState().activeListOperationId === operationId;
}

function listRequest(started: StartedListPage) {
  return started.transport.list({
    operationId: started.operationId,
    provider: "github",
    relationships: getRelationshipsForInboxTab(started.relationship),
    states: started.before.states,
    ...(started.cursor ? { cursor: started.cursor } : {}),
    limit: 30,
  });
}

function failListLoad(error: PullRequestError): void {
  usePullRequestStore.setState((state) => ({
    activeListOperationId: null,
    status: "error",
    error,
    stale: state.orderedKeys.length > 0,
  }));
}

function listLoadError(error: unknown): PullRequestError {
  return {
    code: "remote_unavailable",
    message: error instanceof Error ? error.message.slice(0, 512) : "Pull request read failed",
  };
}

function completeListLoad(
  started: StartedListPage,
  result: Extract<Awaited<ReturnType<PullRequestTransport["list"]>>, { ok: true }>,
): void {
  const page: PullRequestPageCacheEntry = {
    items: result.items,
    nextCursor: result.nextCursor,
    snapshotVersion: result.snapshotVersion,
    fetchedAt: result.fetchedAt,
    staleAt: result.staleAt,
  };
  const pages = (started.append ? [...started.before.pages, page] : [page]).slice(-MAX_CACHED_PAGES);
  const normalized = mergeNormalizedResults(
    started.append ? started.before.entities : {},
    started.append ? started.before.orderedKeys : [],
    page.items,
  );
  const selectedKey = started.before.selectedKey && normalized.entities[started.before.selectedKey]
    ? started.before.selectedKey
    : (normalized.orderedKeys[0] ?? null);
  usePullRequestStore.setState({
    ...normalized,
    pages,
    loadedRelationship: started.relationship,
    selectedKey,
    nextCursor: normalized.orderedKeys.length >= MAX_NORMALIZED_RESULTS ? null : result.nextCursor,
    snapshotVersion: result.snapshotVersion,
    fetchedAt: Date.parse(result.fetchedAt),
    staleAt: Date.parse(result.staleAt),
    stale: false,
    status: "ready",
    error: null,
    limitations: result.limitations,
    activeListOperationId: null,
  });
}

async function loadPage(
  append: boolean,
  transportOverride?: PullRequestTransport,
): Promise<void> {
  const started = beginListPage(append, transportOverride);
  if (!started) return;
  await cancelOperation(started.before.activeListOperationId, started.transport);
  if (!isCurrentListOperation(started.operationId)) return;

  try {
    const result = await listRequest(started);
    if (!isCurrentListOperation(started.operationId)) return;
    if (!result.ok) {
      failListLoad(result.error);
      return;
    }
    completeListLoad(started, result);
  } catch (error) {
    if (isCurrentListOperation(started.operationId)) failListLoad(listLoadError(error));
  }
}

/** Normalized, bounded pull request inbox store. */
export const usePullRequestStore = create<PullRequestStoreState>(
  (set, get) => ({
    ...dataInitialState,
    setRelationship: (relationship) => set({ relationship }),
    setStates: (states) =>
      set({ states: states.length > 0 ? states : ["open"] }),
    setSearch: (search) => set({ search: search.trim().slice(0, 200) }),
    setRepositoryFilter: (repositoryFilter) => set({ repositoryFilter }),
    setAuthorFilter: (authorFilter) => set({ authorFilter }),
    toggleReviewFilter: (relationship) =>
      set((state) => ({
        reviewFilters: state.reviewFilters.includes(relationship)
          ? state.reviewFilters.filter((item) => item !== relationship)
          : [...state.reviewFilters, relationship],
      })),
    toggleCheckFilter: (check) =>
      set((state) => ({
        checkFilters: state.checkFilters.includes(check)
          ? state.checkFilters.filter((item) => item !== check)
          : [...state.checkFilters, check],
      })),
    clearLocalFilters: () =>
      set({
        repositoryFilter: null,
        authorFilter: null,
        reviewFilters: [],
        checkFilters: [],
      }),
    setSelectedKey: (selectedKey) => set({ selectedKey }),
    moveSelection: (delta) => {
      const { orderedKeys, selectedKey } = get();
      if (orderedKeys.length === 0) return;
      const currentIndex = selectedKey ? orderedKeys.indexOf(selectedKey) : -1;
      const nextIndex = Math.max(
        0,
        Math.min(orderedKeys.length - 1, currentIndex + delta),
      );
      set({ selectedKey: orderedKeys[nextIndex] ?? null });
    },
    selectBoundary: (boundary) => {
      const { orderedKeys } = get();
      set({
        selectedKey:
          boundary === "first"
            ? (orderedKeys[0] ?? null)
            : (orderedKeys[orderedKeys.length - 1] ?? null),
      });
    },
    loadCapabilities: async (transportOverride) => {
      const transport = transportOverride ?? getPullRequestTransport();
      const previousOperationId = get().activeCapabilitiesOperationId;
      const operationId = createOperationId("cap");
      // Opening the browser's database took about a third of a second after a restart, and a saved copy can only
      // paint once the lookup answers. Opening it now, beside the lookup, reads nothing and takes it off that path.
      void getSavedCopyStore();
      // A retry after a failed lookup shows loading again; a known viewer stays through a refresh.
      set((state) => ({
        activeCapabilitiesOperationId: operationId,
        viewer: state.viewer.status === "ready" ? state.viewer : LOADING_VIEWER,
      }));
      await cancelOperation(previousOperationId, transport);
      if (get().activeCapabilitiesOperationId !== operationId) return false;
      try {
        const result = await transport.getCapabilities({
          operationId,
          provider: "github",
        });
        if (get().activeCapabilitiesOperationId !== operationId) return false;
        if (result.ok) {
          set({
            capabilities: result.capabilities,
            viewer: { status: "ready", viewer: result.viewer },
            host: result.host ?? null,
            activeCapabilitiesOperationId: null,
          });
          return true;
        } else {
          set((state) => ({
            activeCapabilitiesOperationId: null,
            capabilities: deniedCapabilitiesForError(result.error),
            viewer: viewerAfterFailure(state.viewer, result.error),
            error: result.error,
            status: "error",
          }));
          return false;
        }
      } catch (error) {
        if (get().activeCapabilitiesOperationId !== operationId) return false;
        const pullRequestError: PullRequestError = {
          code: "remote_unavailable",
          message:
            error instanceof Error
              ? error.message.slice(0, 512)
              : "Capability read failed",
        };
        set((state) => ({
          activeCapabilitiesOperationId: null,
          capabilities: deniedCapabilitiesForError(pullRequestError),
          viewer: viewerAfterFailure(state.viewer, pullRequestError),
          status: "error",
          error: pullRequestError,
        }));
        return false;
      }
    },
    loadFirstPage: (transport) => loadPage(false, transport),
    loadNextPage: (transport) => loadPage(true, transport),
    refreshIfStale: async (transport) => {
      if (isPullRequestSnapshotStale(get().staleAt))
        await loadPage(false, transport);
    },
    invalidateAfterMutation: async (transport) => {
      set({ stale: true, staleAt: 0 });
      await loadPage(false, transport);
    },
    cancelActive: async (transportOverride) => {
      const {
        activeCapabilitiesOperationId,
        activeListOperationId,
      } = get();
      set({
        activeCapabilitiesOperationId: null,
        activeListOperationId: null,
      });
      const transport =
        transportOverride ?? getPullRequestTransport();
      await Promise.all(
        [activeCapabilitiesOperationId, activeListOperationId].map(
          (operationId) => cancelOperation(operationId, transport),
        ),
      );
    },
    reset: () => set(dataInitialState),
  }),
);
