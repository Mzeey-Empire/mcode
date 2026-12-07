import type { PullRequestActor, PullRequestBoundedDataMarker, PullRequestCheck, PullRequestConversationItem, PullRequestDetail, PullRequestError, PullRequestGetResource, PullRequestIdentity, PullRequestTimelineItem } from "@mcode/contracts/pull-requests";
import { create } from "zustand";
import {
  getPullRequestTransport,
  type PullRequestTransport,
} from "@/transport/pull-requests";

const MAX_DETAIL_ENTRIES = 25;
const MAX_DETAIL_RECORDS = 1_000;
const MAX_DETAIL_BYTES = 16 * 1024 * 1024;
const MAX_IDENTITY_BYTES = 8 * 1024 * 1024;
const TIMELINE_CATCH_UP_PAGES = 4;
const DETAIL_PAGE_SIZE = 30;

/** Independently cancellable pull request detail read lane. */
export type PullRequestDetailLane =
  | "detail"
  | "checks"
  | "comments"
  | "timelineInitial"
  | "timelineOlder"
  | "timelineNewer";

/** Request status for one pull request detail read lane. */
export type PullRequestDetailLaneStatus =
  | "idle"
  | "loading"
  | "ready"
  | "refreshing"
  | "error"
  /** The lane shows a copy saved in the browser, and the live read that replaces it has not landed. No spinner. */
  | "saved-refreshing"
  /** The live read failed, so the saved copy stays on screen under the stale strip. */
  | "saved-error";

/** Whether a lane's data came from the browser's saved copy rather than a read in this session. */
export function isSavedLaneStatus(status: PullRequestDetailLaneStatus): boolean {
  return status === "saved-refreshing" || status === "saved-error";
}

/** Freshness, cancellation, and bounded-data state owned by one read lane. */
export interface PullRequestDetailLaneState {
  status: PullRequestDetailLaneStatus;
  operationId: string | null;
  generation: number;
  error: PullRequestError | null;
  stale: boolean;
  fetchedAt: number | null;
  staleAt: number | null;
  boundedData: PullRequestBoundedDataMarker | null;
  /**
   * The head commit the lane's data belongs to: the entry's detail head when the read that landed it started, or the
   * saved detail's head for a restored lane. Null when no detail was known then. A lane's status says nothing about
   * this: a cancelled or failed re-read leaves old data in a `ready` lane, so only this tells whether it matches the
   * detail beside it.
   */
  readForHead: string | null;
}

/** Incremental UTF-8 byte estimates for one cached pull request identity. */
export interface PullRequestDetailByteSizes {
  base: number;
  detail: number;
  checks: number;
  comments: number;
  timeline: number;
}

/** One bounded, independently refreshed pull request detail cache entry. */
export interface PullRequestDetailEntry {
  identity: PullRequestIdentity;
  detail: PullRequestDetail | null;
  checks: PullRequestCheck[];
  checksNextCursor: string | null;
  comments: PullRequestConversationItem[];
  commentsNextCursor: string | null;
  timeline: PullRequestTimelineItem[];
  olderCursor: string | null;
  newerCursor: string | null;
  hasMoreOlder: boolean;
  hasMoreNewer: boolean;
  lanes: Record<PullRequestDetailLane, PullRequestDetailLaneState>;
  lastAccessedAt: number;
  byteSizes: PullRequestDetailByteSizes;
  estimatedBytes: number;
}

/**
 * A place that shows one pull request at a time: the full Pull requests screen,
 * or the right panel of one thread. Each surface opens and closes only its own
 * pull request.
 */
export type PullRequestSurfaceId = "screen" | `thread:${string}`;

/** The pull request entry key each surface shows; a surface with no key shows none. */
export type PullRequestSurfaceKeys = Partial<Record<PullRequestSurfaceId, string>>;

/** The full-width Pull requests screen. */
export const PULL_REQUEST_SCREEN_SURFACE: PullRequestSurfaceId = "screen";

/**
 * Public state and actions for bounded pull request detail reads.
 *
 * Entries are shared by identity, so two surfaces showing one pull request read
 * and paint the same entry. Whether an entry's reads may continue is derived from
 * `surfaces`: they run while any surface shows the entry and are cancelled only
 * when the last one lets go. No separate counter exists to drift from the truth.
 * The load actions address an entry by key and only start while a surface shows it.
 */
export interface PullRequestDetailStoreState {
  entries: Record<string, PullRequestDetailEntry>;
  surfaces: PullRequestSurfaceKeys;
  /** Show one identity on a surface; cancel the surface's previous reads only if no other surface shows that pull request. */
  open: (
    surface: PullRequestSurfaceId,
    identity: PullRequestIdentity,
    transport?: PullRequestTransport,
  ) => void;
  /** Clear one surface's pull request; cancel its reads only if no other surface shows it. */
  close: (surface: PullRequestSurfaceId, transport?: PullRequestTransport) => void;
  /** Mark an entry as recently used without changing what any surface shows. */
  touch: (key: string) => void;
  /** Load or refresh the persistent detail core for one shown entry. */
  loadDetail: (key: string, transport?: PullRequestTransport) => Promise<void>;
  /** Load or append the checks lane for one shown entry. */
  loadChecks: (key: string, options?: PullRequestPageLoadOptions) => Promise<void>;
  /** Load or append the comments lane for one shown entry. */
  loadComments: (key: string, options?: PullRequestPageLoadOptions) => Promise<void>;
  /** Load the most recent Timeline page for one shown entry. */
  loadTimeline: (key: string, transport?: PullRequestTransport) => Promise<void>;
  /** Prepend one older Timeline page for one shown entry. */
  loadOlderTimeline: (key: string, transport?: PullRequestTransport) => Promise<void>;
  /** Catch up newer Timeline pages, capped at four pages per refresh. */
  catchUpTimeline: (key: string, transport?: PullRequestTransport) => Promise<void>;
  /** Refresh stale loaded lanes for one shown entry without overlapping a lane; `includeTimeline: false` leaves the Timeline out. */
  refreshEntry: (key: string, options?: PullRequestRefreshOptions) => Promise<void>;
  /** Mark one identity stale and refresh every loaded lane after a remote mutation. */
  invalidateAfterMutation: (
    identity: PullRequestIdentity,
    transport?: PullRequestTransport,
  ) => Promise<void>;
  /**
   * Show a confirmed review thread resolution at once, before the forced comments refresh lands.
   * Does nothing when the thread is not in the loaded comments.
   */
  patchThreadResolution: (
    identity: PullRequestIdentity,
    thread: { providerNodeId: string; isResolved: boolean; resolvedBy: PullRequestActor | null },
  ) => void;
  /**
   * Show a confirmed change to the cached detail core at once, before the forced detail refresh lands. Does
   * nothing when the detail is not loaded.
   */
  patchDetail: (
    identity: PullRequestIdentity,
    update: (detail: PullRequestDetail) => PullRequestDetail,
  ) => void;
  /**
   * Show a copy saved in the browser in each lane that holds nothing from this session, so a restart paints at
   * once. A lane whose live read already answered is never touched, and a copy from another base or head fills
   * only the lane it names, never the lanes that depend on the head.
   */
  hydrateSaved: (key: string, saved: PullRequestSavedLanes) => PullRequestHydrationOutcome;
  /**
   * Remove what a saved copy put on screen, after GitHub said the viewer may no longer see this pull request.
   * The detail lane shows `error` the way a pull request that never loaded does.
   */
  discardSaved: (key: string, error: PullRequestError, transport?: PullRequestTransport) => void;
  /** Cancel every active lane owned by one cached identity, for every surface that shows it. */
  cancelEntry: (key: string, transport?: PullRequestTransport) => Promise<void>;
  /** Clear the bounded detail cache and cancel its active operations. */
  reset: (transport?: PullRequestTransport) => void;
}

/** What a saved copy can put on screen for one pull request: contract results and their cursors only. */
export interface PullRequestSavedLanes {
  /** When the copy was written, in epoch milliseconds; the age the stale strip shows. */
  savedAt: number;
  detail: PullRequestDetail;
  checks: { items: PullRequestCheck[]; nextCursor: string | null } | null;
  comments: { items: PullRequestConversationItem[]; nextCursor: string | null } | null;
  timeline: {
    items: PullRequestTimelineItem[];
    olderCursor: string | null;
    newerCursor: string | null;
    hasMoreOlder: boolean;
    hasMoreNewer: boolean;
  } | null;
}

/** Which lanes {@link PullRequestDetailStoreState.hydrateSaved} filled, and whether GitHub already refused the viewer. */
export interface PullRequestHydrationOutcome {
  detail: boolean;
  checks: boolean;
  comments: boolean;
  timeline: boolean;
  /** The live detail read said forbidden or not found, so the copy must not be shown and should be deleted. */
  denied: boolean;
}

/** Options for a checks or comments page load. */
export interface PullRequestPageLoadOptions {
  append?: boolean;
  transport?: PullRequestTransport;
}

/** Options for refreshing one shown pull request. */
export interface PullRequestRefreshOptions {
  force?: boolean;
  /**
   * Whether a loaded Timeline is refreshed with the rest. Defaults to true. A caller whose viewer is not on the
   * Timeline tab passes false: each Timeline refresh is one or more GitHub requests for a page nobody is looking at.
   */
  includeTimeline?: boolean;
  transport?: PullRequestTransport;
}

interface StartedLane {
  key: string;
  identity: PullRequestIdentity;
  operationId: string;
  generation: number;
  /** The entry's detail head when the read started; a detail landing meanwhile does not change what this read was for. */
  headOid: string | null;
}

interface Freshness {
  fetchedAt: string;
  staleAt: string;
  boundedData: PullRequestBoundedDataMarker | null;
}

const BOUNDED_DATA_PRIORITY: Record<
  PullRequestBoundedDataMarker["reason"],
  number
> = {
  catch_up_limit: 1,
  record_limit: 2,
  byte_limit: 3,
  provider_limit: 4,
};

function strongerBoundedData(
  current: PullRequestBoundedDataMarker | null,
  next: PullRequestBoundedDataMarker | null,
): PullRequestBoundedDataMarker | null {
  if (!current) return next;
  if (!next) return current;
  return BOUNDED_DATA_PRIORITY[next.reason] >
    BOUNDED_DATA_PRIORITY[current.reason]
    ? next
    : current;
}

let operationSequence = 0;

/** Return the stable cache key for a provider-neutral pull request identity. */
export function getPullRequestDetailKey(identity: PullRequestIdentity): string {
  return `${identity.provider}:${identity.repositoryNodeId}:${identity.number}`;
}

function emptyLane(): PullRequestDetailLaneState {
  return {
    status: "idle",
    operationId: null,
    generation: 0,
    error: null,
    stale: false,
    fetchedAt: null,
    staleAt: null,
    boundedData: null,
    readForHead: null,
  };
}

function createEntry(identity: PullRequestIdentity): PullRequestDetailEntry {
  const entry: PullRequestDetailEntry = {
    identity,
    detail: null,
    checks: [],
    checksNextCursor: null,
    comments: [],
    commentsNextCursor: null,
    timeline: [],
    olderCursor: null,
    newerCursor: null,
    hasMoreOlder: false,
    hasMoreNewer: false,
    lanes: {
      detail: emptyLane(),
      checks: emptyLane(),
      comments: emptyLane(),
      timelineInitial: emptyLane(),
      timelineOlder: emptyLane(),
      timelineNewer: emptyLane(),
    },
    lastAccessedAt: Date.now(),
    byteSizes: { base: 0, detail: 0, checks: 2, comments: 2, timeline: 2 },
    estimatedBytes: 0,
  };
  return withByteSizes(entry);
}

/** Whether any surface currently shows the pull request entry for `key`. */
export function isPullRequestKeyShown(surfaces: PullRequestSurfaceKeys, key: string): boolean {
  return Object.values(surfaces).includes(key);
}

function shownKeys(surfaces: PullRequestSurfaceKeys): Set<string> {
  return new Set(Object.values(surfaces).filter((key) => key !== undefined));
}

/**
 * Stop the reads of an entry that `surfaces` (already without the releasing
 * surface) no longer shows. An entry another surface still shows keeps its reads.
 */
function releaseEntry(
  entries: Record<string, PullRequestDetailEntry>,
  surfaces: PullRequestSurfaceKeys,
  key: string,
): { entries: Record<string, PullRequestDetailEntry>; operationIds: string[] } {
  const entry = entries[key];
  if (!entry || isPullRequestKeyShown(surfaces, key)) return { entries, operationIds: [] };
  return {
    entries: { ...entries, [key]: clearOperations(entry) },
    operationIds: activeOperationIds(entry),
  };
}

function operationId(lane: PullRequestDetailLane): string {
  operationSequence += 1;
  return `pr-${lane}-${Date.now().toString(36)}-${operationSequence.toString(36)}`;
}

function laneHasData(entry: PullRequestDetailEntry, lane: PullRequestDetailLane): boolean {
  if (lane === "detail") {
    return entry.detail !== null && entry.lanes.detail.fetchedAt !== null;
  }
  if (lane === "checks" || lane === "comments") {
    return entry.lanes[lane].fetchedAt !== null;
  }
  return (
    entry.lanes.timelineInitial.fetchedAt !== null ||
    entry.lanes[lane].fetchedAt !== null
  );
}

function estimateValueBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function estimateBaseBytes(entry: PullRequestDetailEntry): number {
  return estimateValueBytes({
    identity: entry.identity,
    checksNextCursor: entry.checksNextCursor,
    commentsNextCursor: entry.commentsNextCursor,
    olderCursor: entry.olderCursor,
    newerCursor: entry.newerCursor,
  });
}

function withByteSizes(
  entry: PullRequestDetailEntry,
  updates: Partial<Omit<PullRequestDetailByteSizes, "base">> = {},
): PullRequestDetailEntry {
  const byteSizes: PullRequestDetailByteSizes = {
    ...entry.byteSizes,
    ...updates,
    base: estimateBaseBytes(entry),
  };
  return {
    ...entry,
    byteSizes,
    estimatedBytes:
      byteSizes.base +
      byteSizes.detail +
      byteSizes.checks +
      byteSizes.comments +
      byteSizes.timeline,
  };
}

function entryRecordCount(entry: PullRequestDetailEntry): number {
  const nestedReviewComments = entry.comments.reduce(
    (total, item) => total + (item.kind === "review_thread" ? item.comments.length : 0),
    0,
  );
  const nestedTimelineComments = entry.timeline.reduce(
    (total, item) => total + (item.kind === "review_thread" ? item.comments.length : 0),
    0,
  );
  return (
    entry.checks.length +
    entry.comments.length +
    nestedReviewComments +
    entry.timeline.length +
    nestedTimelineComments
  );
}

function activeOperationIds(entry: PullRequestDetailEntry | undefined): string[] {
  if (!entry) return [];
  return Object.values(entry.lanes).flatMap((lane) =>
    lane.operationId ? [lane.operationId] : [],
  );
}

function clearOperations(entry: PullRequestDetailEntry): PullRequestDetailEntry {
  const lanes = Object.fromEntries(
    Object.entries(entry.lanes).map(([name, lane]) => [
      name,
      {
        ...lane,
        operationId: null,
        generation: lane.generation + (lane.operationId ? 1 : 0),
        status: settledStatus(entry, name as PullRequestDetailLane),
      },
    ]),
  ) as Record<PullRequestDetailLane, PullRequestDetailLaneState>;
  return { ...entry, lanes };
}

/** The status of a lane with no read running: saved data stays saved until a live read replaces it. */
function settledStatus(entry: PullRequestDetailEntry, laneName: PullRequestDetailLane): PullRequestDetailLaneStatus {
  if (!laneHasData(entry, laneName)) return "idle";
  return isSavedLaneStatus(entry.lanes[laneName].status) ? "saved-refreshing" : "ready";
}

const HEAD_DEPENDENT_LANES: readonly PullRequestDetailLane[] = [
  "checks",
  "comments",
  "timelineInitial",
  "timelineOlder",
  "timelineNewer",
];

const TIMELINE_LANES: readonly PullRequestDetailLane[] = ["timelineInitial", "timelineOlder", "timelineNewer"];

/**
 * Retire what was read for the head the detail is leaving. When that detail was itself a saved copy, a lane that
 * already landed live stays on screen, because a live read may answer for either head: the saved-copy sync starts the
 * detail, checks and comments reads together, so checks may have answered before a push that the detail then reports.
 * Those lanes are read again by the caller, and a kept lane whose read is still running has that read cancelled and its
 * generation bumped so a late answer is dropped. The three timeline lanes share one list, so they go together.
 */
function invalidateHeadDependentLanes(entry: PullRequestDetailEntry): {
  entry: PullRequestDetailEntry;
  operationIds: string[];
  /** Lanes with data that may belong to the old head, which the caller reads again once the new head is committed. */
  reloadLanes: ("checks" | "comments")[];
} {
  const detailWasSaved = isSavedLaneStatus(entry.lanes.detail.status);
  const staleLane = (name: PullRequestDetailLane): boolean =>
    !detailWasSaved || isSavedLaneStatus(entry.lanes[name].status);
  const dropsTimeline = TIMELINE_LANES.some(staleLane);
  const dropped = HEAD_DEPENDENT_LANES.filter((name) =>
    TIMELINE_LANES.includes(name) ? dropsTimeline : staleLane(name),
  );
  const drops = (name: PullRequestDetailLane): boolean => dropped.includes(name);
  // A kept live read still running may answer for the old head, and beginLane refuses a lane with a read in flight.
  const keptInFlight = detailWasSaved
    ? (["checks", "comments"] as const).filter((name) => !drops(name) && entry.lanes[name].operationId !== null)
    : [];
  const operationIds = [...dropped, ...keptInFlight].flatMap((name) => {
    const id = entry.lanes[name].operationId;
    return id ? [id] : [];
  });
  const reloadLanes = (["checks", "comments"] as const).filter((name) =>
    detailWasSaved
      ? entry.lanes[name].fetchedAt !== null || entry.lanes[name].operationId !== null
      : entry.lanes[name].fetchedAt !== null && isSavedLaneStatus(entry.lanes[name].status),
  );
  const lanes = { ...entry.lanes };
  for (const name of dropped) {
    lanes[name] = {
      ...emptyLane(),
      generation: entry.lanes[name].generation + 1,
    };
  }
  for (const name of keptInFlight) {
    lanes[name] = {
      ...entry.lanes[name],
      operationId: null,
      generation: entry.lanes[name].generation + 1,
      status: settledStatus(entry, name),
    };
  }
  const invalidated: PullRequestDetailEntry = {
    ...entry,
    ...(drops("checks") ? { checks: [], checksNextCursor: null } : {}),
    ...(drops("comments") ? { comments: [], commentsNextCursor: null } : {}),
    ...(dropsTimeline
      ? { timeline: [], olderCursor: null, newerCursor: null, hasMoreOlder: false, hasMoreNewer: false }
      : {}),
    lanes,
    byteSizes: {
      ...entry.byteSizes,
      ...(drops("checks") ? { checks: 2 } : {}),
      ...(drops("comments") ? { comments: 2 } : {}),
      ...(dropsTimeline ? { timeline: 2 } : {}),
    },
  };
  return { entry: withByteSizes(invalidated), operationIds, reloadLanes };
}

async function cancelOperations(
  ids: readonly string[],
  transport: PullRequestTransport,
): Promise<void> {
  await Promise.all(
    [...new Set(ids)].map(async (id) => {
      try {
        await transport.cancel({ operationId: id });
      } catch {
        // Local identity changes must remain responsive when cancellation races disconnect.
      }
    }),
  );
}

function evictEntries(
  entries: Record<string, PullRequestDetailEntry>,
  protectedKeys: ReadonlySet<string>,
): { entries: Record<string, PullRequestDetailEntry>; operationIds: string[] } {
  const next = { ...entries };
  const operationIds: string[] = [];
  const totalBytes = () =>
    Object.values(next).reduce((total, entry) => total + entry.estimatedBytes, 0);
  const totalRecords = () =>
    Object.values(next).reduce((total, entry) => total + entryRecordCount(entry), 0);
  const candidates = () =>
    Object.entries(next)
      .filter(([key]) => !protectedKeys.has(key))
      .sort((left, right) => left[1].lastAccessedAt - right[1].lastAccessedAt);

  while (
    Object.keys(next).length > MAX_DETAIL_ENTRIES ||
    totalBytes() > MAX_DETAIL_BYTES ||
    totalRecords() > MAX_DETAIL_RECORDS
  ) {
    const oldest = candidates()[0];
    if (!oldest) break;
    operationIds.push(...activeOperationIds(oldest[1]));
    delete next[oldest[0]];
  }
  return { entries: next, operationIds };
}

function normalizeError(error: unknown): PullRequestError {
  return {
    code: "remote_unavailable",
    message:
      error instanceof Error
        ? error.message.slice(0, 512)
        : "Pull request detail is unavailable.",
  };
}

function laneStillOwns(
  started: StartedLane,
  laneName: PullRequestDetailLane,
): boolean {
  const entry = usePullRequestDetailStore.getState().entries[started.key];
  if (!entry) return false;
  const lane = entry.lanes[laneName];
  return (
    lane?.operationId === started.operationId &&
    lane.generation === started.generation
  );
}

function startedStatus(entry: PullRequestDetailEntry, laneName: PullRequestDetailLane): PullRequestDetailLaneStatus {
  if (!laneHasData(entry, laneName)) return "loading";
  return isSavedLaneStatus(entry.lanes[laneName].status) ? "saved-refreshing" : "refreshing";
}

function beginLane(key: string, laneName: PullRequestDetailLane): StartedLane | null {
  const state = usePullRequestDetailStore.getState();
  const entry = state.entries[key];
  if (!entry || !isPullRequestKeyShown(state.surfaces, key) || entry.lanes[laneName].operationId) {
    return null;
  }

  const id = operationId(laneName);
  const generation = entry.lanes[laneName].generation + 1;
  usePullRequestDetailStore.setState({
    entries: {
      ...state.entries,
      [key]: {
        ...entry,
        lastAccessedAt: Date.now(),
        lanes: {
          ...entry.lanes,
          [laneName]: {
            ...entry.lanes[laneName],
            status: startedStatus(entry, laneName),
            operationId: id,
            generation,
            error: null,
          },
        },
      },
    },
  });
  return { key, identity: entry.identity, operationId: id, generation, headOid: entry.detail?.head.oid ?? null };
}

function currentLane(
  started: StartedLane,
  laneName: PullRequestDetailLane,
): { state: PullRequestDetailStoreState; entry: PullRequestDetailEntry } | null {
  const state = usePullRequestDetailStore.getState();
  const entry = state.entries[started.key];
  const lane = entry?.lanes[laneName];
  if (
    !entry ||
    lane?.operationId !== started.operationId ||
    lane.generation !== started.generation
  ) {
    return null;
  }
  return { state, entry };
}

function stoppedEntry(
  entry: PullRequestDetailEntry,
  laneName: PullRequestDetailLane,
  marker: PullRequestBoundedDataMarker,
): PullRequestDetailEntry {
  const stopped: PullRequestDetailEntry = {
    ...entry,
    ...(laneName === "checks" ? { checksNextCursor: null } : {}),
    ...(laneName === "comments" ? { commentsNextCursor: null } : {}),
    ...(laneName === "timelineOlder" ? { olderCursor: null, hasMoreOlder: false } : {}),
    ...(laneName === "timelineNewer"
      ? { newerCursor: null, hasMoreNewer: false }
      : {}),
    lanes: {
      ...entry.lanes,
      [laneName]: {
        ...entry.lanes[laneName],
        status: laneHasData(entry, laneName) ? "ready" : "idle",
        operationId: null,
        error: null,
        stale: laneName === "timelineNewer" && marker.reason === "catch_up_limit",
        boundedData: marker,
      },
    },
  };
  return withByteSizes(stopped);
}

// The detail names its own head; every other lane belongs to the head the entry knew when its read started, unless the
// caller knows better.
function landedHead(
  started: StartedLane,
  laneName: PullRequestDetailLane,
  candidate: PullRequestDetailEntry,
  override: string | null | undefined,
): string | null {
  if (laneName === "detail") return candidate.detail?.head.oid ?? null;
  return override === undefined ? started.headOid : override;
}

function commitCandidate(
  started: StartedLane,
  laneName: PullRequestDetailLane,
  candidate: PullRequestDetailEntry,
  freshness: Freshness,
  options: {
    keepOperation?: boolean;
    forceMarker?: PullRequestBoundedDataMarker | null;
    /** The head the landed data belongs to when that is not the head this read started at, as when a page is appended. */
    readForHead?: string | null;
  } = {},
): boolean {
  const current = currentLane(started, laneName);
  if (!current) return false;
  const marker = options.forceMarker === undefined
    ? freshness.boundedData
    : options.forceMarker;
  const readForHead = landedHead(started, laneName, candidate, options.readForHead);
  const completed = withByteSizes({
    ...candidate,
    lastAccessedAt: Date.now(),
    lanes: {
      ...candidate.lanes,
      [laneName]: {
        ...candidate.lanes[laneName],
        status: "ready",
        operationId: options.keepOperation ? started.operationId : null,
        error: null,
        stale: marker?.reason === "catch_up_limit",
        fetchedAt: Date.parse(freshness.fetchedAt),
        staleAt: Date.parse(freshness.staleAt),
        boundedData: marker,
        readForHead,
      },
    },
  });

  const recordLimit = entryRecordCount(completed) > MAX_DETAIL_RECORDS;
  const byteLimit = completed.estimatedBytes > MAX_IDENTITY_BYTES;
  if (recordLimit || byteLimit) {
    const bounded = stoppedEntry(current.entry, laneName, {
      reason: recordLimit ? "record_limit" : "byte_limit",
    });
    usePullRequestDetailStore.setState({
      entries: { ...current.state.entries, [started.key]: bounded },
    });
    return false;
  }

  const bounded = evictEntries(
    { ...current.state.entries, [started.key]: completed },
    shownKeys(current.state.surfaces),
  );
  usePullRequestDetailStore.setState({ entries: bounded.entries });
  if (bounded.operationIds.length > 0) {
    void cancelOperations(bounded.operationIds, getPullRequestTransport());
  }
  return true;
}

function failLane(
  started: StartedLane,
  laneName: PullRequestDetailLane,
  error: PullRequestError,
): void {
  const current = currentLane(started, laneName);
  if (!current) return;
  const entry = current.entry;
  usePullRequestDetailStore.setState({
    entries: {
      ...current.state.entries,
      [started.key]: {
        ...entry,
        lanes: {
          ...entry.lanes,
          [laneName]: {
            ...entry.lanes[laneName],
            status: isSavedLaneStatus(entry.lanes[laneName].status) ? "saved-error" : "error",
            operationId: null,
            error,
            stale: laneHasData(entry, laneName),
          },
        },
      },
    },
  });
}

function mergeByIdWithBytes<T>(
  current: readonly T[],
  incoming: readonly T[],
  currentBytes: number,
  replace: boolean,
  id: (item: T) => string,
  compare: (left: T, right: T) => number,
): { items: T[]; bytes: number } {
  const merged = new Map(
    (replace ? [] : current).map((item) => [id(item), item]),
  );
  let bytes = replace ? 2 : currentBytes;
  for (const item of incoming) {
    const key = id(item);
    const previous = merged.get(key);
    if (previous) bytes -= estimateValueBytes(previous) + 1;
    merged.set(key, item);
    bytes += estimateValueBytes(item) + 1;
  }
  return { items: [...merged.values()].sort(compare), bytes };
}

function compareTimestampedIds(
  leftTimestamp: string,
  leftId: string,
  rightTimestamp: string,
  rightId: string,
): number {
  const time = Date.parse(leftTimestamp) - Date.parse(rightTimestamp);
  return time === 0 ? leftId.localeCompare(rightId) : time;
}

function compareTimeline(left: PullRequestTimelineItem, right: PullRequestTimelineItem): number {
  return compareTimestampedIds(
    left.occurredAt,
    left.providerNodeId,
    right.occurredAt,
    right.providerNodeId,
  );
}

function compareChecks(left: PullRequestCheck, right: PullRequestCheck): number {
  return left.name.localeCompare(right.name) || left.providerNodeId.localeCompare(right.providerNodeId);
}

function compareConversation(
  left: PullRequestConversationItem,
  right: PullRequestConversationItem,
): number {
  return compareTimestampedIds(
    left.createdAt,
    left.providerNodeId,
    right.createdAt,
    right.providerNodeId,
  );
}

type PullRequestResourceResult = Extract<
  Awaited<ReturnType<PullRequestTransport["get"]>>,
  { ok: true }
>;
type PullRequestResourceResponse = Awaited<ReturnType<PullRequestTransport["get"]>>;

interface ResourceCandidate {
  entry: PullRequestDetailEntry;
  invalidatedOperationIds: string[];
  /** Lanes whose data may belong to the old head, to read again once the new head is committed. */
  reloadLanes: ("checks" | "comments")[];
}

function resourceCursor(
  resource: PullRequestGetResource,
  entry: PullRequestDetailEntry,
): string | null {
  return resource === "checks" ? entry.checksNextCursor : entry.commentsNextCursor;
}

function requestResource(
  resource: PullRequestGetResource,
  started: StartedLane,
  append: boolean,
  cursor: string | null,
  transport: PullRequestTransport,
) {
  if (resource === "detail") {
    return transport.get({ operationId: started.operationId, identity: started.identity, resource });
  }
  return transport.get({
    operationId: started.operationId,
    identity: started.identity,
    resource,
    limit: DETAIL_PAGE_SIZE,
    ...(append && cursor ? { cursor } : {}),
  });
}

function detailResourceCandidate(
  entry: PullRequestDetailEntry,
  result: Extract<PullRequestResourceResult, { resource: "detail" }>,
): ResourceCandidate {
  const invalidated = entry.detail && entry.detail.head.oid !== result.item.head.oid
    ? invalidateHeadDependentLanes(entry)
    : { entry, operationIds: [], reloadLanes: [] };
  return {
    entry: withByteSizes(
      { ...invalidated.entry, detail: result.item },
      { detail: estimateValueBytes(result.item) },
    ),
    invalidatedOperationIds: invalidated.operationIds,
    reloadLanes: invalidated.reloadLanes,
  };
}

function checksResourceCandidate(
  entry: PullRequestDetailEntry,
  result: Extract<PullRequestResourceResult, { resource: "checks" }>,
  append: boolean,
): ResourceCandidate {
  const merged = mergeByIdWithBytes(
    entry.checks,
    result.items,
    entry.byteSizes.checks,
    !append,
    (item) => item.providerNodeId,
    compareChecks,
  );
  return {
    entry: withByteSizes(
      { ...entry, checks: merged.items, checksNextCursor: result.nextCursor },
      { checks: merged.bytes },
    ),
    invalidatedOperationIds: [],
    reloadLanes: [],
  };
}

function commentsResourceCandidate(
  entry: PullRequestDetailEntry,
  result: Extract<PullRequestResourceResult, { resource: "comments" }>,
  append: boolean,
): ResourceCandidate {
  const merged = mergeByIdWithBytes(
    entry.comments,
    result.items,
    entry.byteSizes.comments,
    !append,
    (item) => item.providerNodeId,
    compareConversation,
  );
  return {
    entry: withByteSizes(
      { ...entry, comments: merged.items, commentsNextCursor: result.nextCursor },
      { comments: merged.bytes },
    ),
    invalidatedOperationIds: [],
    reloadLanes: [],
  };
}

function resourceCandidate(
  entry: PullRequestDetailEntry,
  result: PullRequestResourceResult,
  append: boolean,
): ResourceCandidate {
  switch (result.resource) {
    case "detail":
      return detailResourceCandidate(entry, result);
    case "checks":
      return checksResourceCandidate(entry, result, append);
    case "comments":
      return commentsResourceCandidate(entry, result, append);
  }
}

function processResourceResponse(
  resource: PullRequestGetResource,
  append: boolean,
  started: StartedLane,
  laneName: PullRequestDetailLane,
  result: PullRequestResourceResponse,
  transport: PullRequestTransport,
): void {
  const current = currentLane(started, laneName);
  if (!current) return;
  if (!result.ok) return failLane(started, laneName, result.error);
  if (result.resource !== resource) {
    return failLane(started, laneName, {
      code: "remote_unavailable",
      message: "The pull request resource response did not match the request.",
    });
  }
  const candidate = resourceCandidate(current.entry, result, append);
  const committed = commitCandidate(started, laneName, candidate.entry, result, {
    forceMarker: append
      ? strongerBoundedData(current.entry.lanes[laneName].boundedData, result.boundedData)
      : result.boundedData,
    // A page appended to a list read for an older head does not make that list belong to the head this read started at.
    ...(append ? { readForHead: current.entry.lanes[laneName].readForHead } : {}),
  });
  if (committed && candidate.invalidatedOperationIds.length > 0) {
    void cancelOperations(candidate.invalidatedOperationIds, transport);
  }
  if (committed) {
    for (const lane of candidate.reloadLanes) void loadResource(lane, false, started.key, transport);
  }
}

async function loadResource(
  resource: PullRequestGetResource,
  append: boolean,
  key: string,
  transportOverride?: PullRequestTransport,
): Promise<void> {
  const laneName = resource;
  const entry = usePullRequestDetailStore.getState().entries[key];
  if (!entry) return;
  const cursor = resourceCursor(resource, entry);
  if (append && !cursor) return;

  const started = beginLane(key, laneName);
  if (!started) return;
  const transport = transportOverride ?? getPullRequestTransport();
  try {
    const result = await requestResource(resource, started, append, cursor, transport);
    processResourceResponse(resource, append, started, laneName, result, transport);
  } catch (error) {
    failLane(started, laneName, normalizeError(error));
  }
}

async function loadTimelineInitial(
  key: string,
  transportOverride?: PullRequestTransport,
): Promise<void> {
  const started = beginLane(key, "timelineInitial");
  if (!started) return;
  const transport = transportOverride ?? getPullRequestTransport();
  try {
    const result = await transport.timeline({
      operationId: started.operationId,
      identity: started.identity,
      lane: "initial",
      limit: DETAIL_PAGE_SIZE,
    });
    const current = currentLane(started, "timelineInitial");
    if (!current) return;
    if (!result.ok) {
      failLane(started, "timelineInitial", result.error);
      return;
    }
    const merged = mergeByIdWithBytes(
      [],
      result.items,
      2,
      true,
      (item) => item.providerNodeId,
      compareTimeline,
    );
    const candidate = withByteSizes({
      ...current.entry,
      timeline: merged.items,
      olderCursor: result.olderCursor,
      newerCursor: result.newerCursor,
      hasMoreOlder: result.hasMoreOlder,
      hasMoreNewer: result.hasMoreNewer,
    }, { timeline: merged.bytes });
    commitCandidate(started, "timelineInitial", candidate, result);
  } catch (error) {
    failLane(started, "timelineInitial", normalizeError(error));
  }
}

type OlderTimelineEntry = PullRequestDetailEntry & { olderCursor: string };

function hasOlderTimelineCursor(
  entry: PullRequestDetailEntry | undefined,
): entry is OlderTimelineEntry {
  return (
    entry !== undefined &&
    entry.hasMoreOlder &&
    entry.olderCursor !== null &&
    entry.olderCursor.length > 0
  );
}

function olderTimelineEntry(key: string): OlderTimelineEntry | null {
  const entry = usePullRequestDetailStore.getState().entries[key];
  return hasOlderTimelineCursor(entry) ? entry : null;
}

async function loadTimelineOlder(
  key: string,
  transportOverride?: PullRequestTransport,
): Promise<void> {
  const entry = olderTimelineEntry(key);
  if (!entry) return;
  const started = beginLane(key, "timelineOlder");
  if (!started) return;
  const transport = transportOverride ?? getPullRequestTransport();
  try {
    const result = await transport.timeline({
      operationId: started.operationId,
      identity: started.identity,
      lane: "older",
      cursor: entry.olderCursor,
      limit: DETAIL_PAGE_SIZE,
    });
    const current = currentLane(started, "timelineOlder");
    if (!current) return;
    if (!result.ok) {
      failLane(started, "timelineOlder", result.error);
      return;
    }
    const merged = mergeByIdWithBytes(
      current.entry.timeline,
      result.items,
      current.entry.byteSizes.timeline,
      false,
      (item) => item.providerNodeId,
      compareTimeline,
    );
    const candidate = withByteSizes({
      ...current.entry,
      timeline: merged.items,
      olderCursor: result.olderCursor,
      newerCursor: result.newerCursor ?? current.entry.newerCursor,
      hasMoreOlder: result.hasMoreOlder,
      hasMoreNewer: current.entry.hasMoreNewer || result.hasMoreNewer,
    }, { timeline: merged.bytes });
    commitCandidate(started, "timelineOlder", candidate, result);
  } catch (error) {
    failLane(started, "timelineOlder", normalizeError(error));
  }
}

type PullRequestTimelineResponse = Awaited<ReturnType<PullRequestTransport["timeline"]>>;
type PullRequestTimelineResult = Extract<PullRequestTimelineResponse, { ok: true }>;

interface TimelineCatchUpState {
  newerItems: PullRequestTimelineItem[];
  candidate: PullRequestDetailEntry | null;
  cursor: string;
  freshness: PullRequestTimelineResult | null;
}

function currentTimelineEntry(key: string): PullRequestDetailEntry | null {
  return usePullRequestDetailStore.getState().entries[key] ?? null;
}

function timelineCatchUpCandidate(
  entry: PullRequestDetailEntry,
  newerItems: readonly PullRequestTimelineItem[],
  result: PullRequestTimelineResult,
  cursor: string,
): { entry: PullRequestDetailEntry; newerItems: PullRequestTimelineItem[] } {
  const accumulated = mergeByIdWithBytes(
    newerItems,
    result.items,
    2,
    false,
    (item) => item.providerNodeId,
    compareTimeline,
  );
  const merged = mergeByIdWithBytes(
    entry.timeline,
    accumulated.items,
    entry.byteSizes.timeline,
    false,
    (item) => item.providerNodeId,
    compareTimeline,
  );
  return {
    newerItems: accumulated.items,
    entry: withByteSizes(
      {
        ...entry,
        timeline: merged.items,
        newerCursor: result.newerCursor ?? cursor,
        hasMoreNewer: result.hasMoreNewer,
      },
      { timeline: merged.bytes },
    ),
  };
}

function entryLimitReason(entry: PullRequestDetailEntry): "record_limit" | "byte_limit" | null {
  if (entryRecordCount(entry) > MAX_DETAIL_RECORDS) return "record_limit";
  return entry.estimatedBytes > MAX_IDENTITY_BYTES ? "byte_limit" : null;
}

function stopTimelineCatchUp(
  started: StartedLane,
  current: NonNullable<ReturnType<typeof currentLane>>,
  reason: "record_limit" | "byte_limit",
): void {
  usePullRequestDetailStore.setState({
    entries: {
      ...current.state.entries,
      [started.key]: stoppedEntry(current.entry, "timelineNewer", { reason }),
    },
  });
}

function commitTimelineCatchUp(
  started: StartedLane,
  candidate: PullRequestDetailEntry,
  freshness: PullRequestTimelineResult,
): void {
  commitCandidate(started, "timelineNewer", candidate, freshness, {
    forceMarker: freshness.boundedData?.reason === "catch_up_limit"
      ? null
      : freshness.boundedData,
  });
}

function processTimelineCatchUpPage(
  started: StartedLane,
  result: PullRequestTimelineResponse,
  state: TimelineCatchUpState,
): boolean {
  if (!laneStillOwns(started, "timelineNewer")) return true;
  if (!result.ok) {
    failLane(started, "timelineNewer", result.error);
    return true;
  }
  const current = currentLane(started, "timelineNewer");
  if (!current) return true;
  const next = timelineCatchUpCandidate(current.entry, state.newerItems, result, state.cursor);
  const limitReason = entryLimitReason(next.entry);
  if (limitReason) {
    stopTimelineCatchUp(started, current, limitReason);
    return true;
  }
  state.newerItems = next.newerItems;
  state.candidate = next.entry;
  state.cursor = next.entry.newerCursor ?? state.cursor;
  state.freshness = result;
  if (result.hasMoreNewer) return false;
  commitTimelineCatchUp(started, next.entry, result);
  return true;
}

async function catchUpTimeline(
  key: string,
  transportOverride?: PullRequestTransport,
): Promise<void> {
  const initialEntry = currentTimelineEntry(key);
  if (!initialEntry) return;
  if (!initialEntry.newerCursor) {
    await loadTimelineInitial(key, transportOverride);
    return;
  }
  const started = beginLane(key, "timelineNewer");
  if (!started) return;
  const transport = transportOverride ?? getPullRequestTransport();
  const state: TimelineCatchUpState = {
    newerItems: [],
    candidate: null,
    cursor: initialEntry.newerCursor,
    freshness: null,
  };

  try {
    for (let page = 0; page < TIMELINE_CATCH_UP_PAGES; page += 1) {
      const result = await transport.timeline({
        operationId: started.operationId,
        identity: started.identity,
        lane: "newer",
        cursor: state.cursor,
        limit: DETAIL_PAGE_SIZE,
      });
      if (processTimelineCatchUpPage(started, result, state)) return;
    }

    if (state.freshness && state.candidate) {
      commitCandidate(started, "timelineNewer", state.candidate, state.freshness, {
        forceMarker: { reason: "catch_up_limit" },
      });
    }
  } catch (error) {
    failLane(started, "timelineNewer", normalizeError(error));
  }
}

function laneIsStale(lane: PullRequestDetailLaneState, now: number): boolean {
  return lane.stale || lane.staleAt === null || now >= lane.staleAt;
}

function refreshableResourceLoaded(
  resource: "detail" | "checks" | "comments",
  entry: PullRequestDetailEntry,
): boolean {
  return resource === "detail" || entry.lanes[resource].fetchedAt !== null;
}

function refreshResourceTasks(
  key: string,
  entry: PullRequestDetailEntry,
  force: boolean,
  now: number,
  transport: PullRequestTransport | undefined,
): Promise<void>[] {
  const tasks: Promise<void>[] = [];
  for (const resource of ["detail", "checks", "comments"] as const) {
    if (refreshableResourceLoaded(resource, entry) && (force || laneIsStale(entry.lanes[resource], now))) {
      tasks.push(loadResource(resource, false, key, transport));
    }
  }
  return tasks;
}

function refreshTimelineTask(
  key: string,
  entry: PullRequestDetailEntry,
  force: boolean,
  now: number,
  transport: PullRequestTransport | undefined,
): Promise<void>[] {
  const { timelineInitial, timelineNewer } = entry.lanes;
  // A newer lane that has never run has nothing to go stale: the first page is what it would catch up from, so the
  // first page's age decides. Counting it stale would send one catch-up read for every Timeline opened on a page
  // read seconds ago.
  const newerNeverRun = timelineNewer.staleAt === null && !timelineNewer.stale;
  const timelineStale = laneIsStale(timelineInitial, now) || (!newerNeverRun && laneIsStale(timelineNewer, now));
  if (entry.lanes.timelineInitial.fetchedAt === null || !(force || timelineStale)) return [];
  // Catching up from a saved page's cursor would graft live items onto a copy that may be days old, so a saved
  // Timeline is read again from the most recent page.
  return isSavedLaneStatus(timelineInitial.status)
    ? [loadTimelineInitial(key, transport)]
    : [catchUpTimeline(key, transport)];
}

/** Whether a read failed because GitHub no longer lets this viewer see the pull request. */
export function isPullRequestDeniedError(error: PullRequestError | null): boolean {
  return error?.code === "forbidden" || error?.code === "not_found";
}

const NOT_HYDRATED: PullRequestHydrationOutcome = {
  detail: false,
  checks: false,
  comments: false,
  timeline: false,
  denied: false,
};

// A lane with an operation in flight keeps it: the live read it is running replaces the saved content when it lands.
function savedLaneState(saved: SavedLaneSource, lane: PullRequestDetailLaneState): PullRequestDetailLaneState {
  const failed = lane.status === "error";
  return {
    ...lane,
    status: failed ? "saved-error" : "saved-refreshing",
    stale: failed,
    fetchedAt: saved.savedAt,
    staleAt: saved.savedAt,
    boundedData: null,
    readForHead: saved.headOid,
  };
}

/** When a saved copy was written and the head its detail names, which every lane restored from it belongs to. */
interface SavedLaneSource {
  savedAt: number;
  headOid: string | null;
}

function savedLaneSource(saved: PullRequestSavedLanes): SavedLaneSource {
  return { savedAt: saved.savedAt, headOid: saved.detail.head.oid };
}

function withSavedLane(
  entry: PullRequestDetailEntry,
  laneName: PullRequestDetailLane,
  saved: SavedLaneSource,
  fields: Partial<PullRequestDetailEntry>,
  byteSizes: Partial<Omit<PullRequestDetailByteSizes, "base">>,
): PullRequestDetailEntry {
  return withByteSizes(
    {
      ...entry,
      ...fields,
      lanes: { ...entry.lanes, [laneName]: savedLaneState(saved, entry.lanes[laneName]) },
    },
    byteSizes,
  );
}

interface SavedLaneFiller {
  lane: keyof Omit<PullRequestHydrationOutcome, "denied">;
  laneName: PullRequestDetailLane;
  fill: (entry: PullRequestDetailEntry) => PullRequestDetailEntry;
}

function savedLaneFillers(saved: PullRequestSavedLanes): SavedLaneFiller[] {
  const source = savedLaneSource(saved);
  const fillers: SavedLaneFiller[] = [];
  if (saved.checks) {
    const { items, nextCursor } = saved.checks;
    const merged = mergeByIdWithBytes([], items, 2, true, (item) => item.providerNodeId, compareChecks);
    fillers.push({
      lane: "checks",
      laneName: "checks",
      fill: (entry) =>
        withSavedLane(entry, "checks", source, { checks: merged.items, checksNextCursor: nextCursor }, { checks: merged.bytes }),
    });
  }
  if (saved.comments) {
    const { items, nextCursor } = saved.comments;
    const merged = mergeByIdWithBytes([], items, 2, true, (item) => item.providerNodeId, compareConversation);
    fillers.push({
      lane: "comments",
      laneName: "comments",
      fill: (entry) =>
        withSavedLane(entry, "comments", source, { comments: merged.items, commentsNextCursor: nextCursor }, { comments: merged.bytes }),
    });
  }
  if (saved.timeline) {
    const { items, olderCursor, newerCursor, hasMoreOlder, hasMoreNewer } = saved.timeline;
    const merged = mergeByIdWithBytes([], items, 2, true, (item) => item.providerNodeId, compareTimeline);
    fillers.push({
      lane: "timeline",
      laneName: "timelineInitial",
      fill: (entry) =>
        withSavedLane(
          entry,
          "timelineInitial",
          source,
          { timeline: merged.items, olderCursor, newerCursor, hasMoreOlder, hasMoreNewer },
          { timeline: merged.bytes },
        ),
    });
  }
  return fillers;
}

/**
 * Put a saved copy into every lane of `entry` that holds nothing from this session. The head-dependent lanes are
 * filled only when the live detail, if it has already landed, is on the same head the copy was saved at.
 */
function hydrateSavedEntry(
  entry: PullRequestDetailEntry,
  saved: PullRequestSavedLanes,
): { entry: PullRequestDetailEntry; outcome: PullRequestHydrationOutcome } {
  if (isPullRequestDeniedError(entry.lanes.detail.error)) return { entry, outcome: { ...NOT_HYDRATED, denied: true } };
  let next = entry;
  const outcome = { ...NOT_HYDRATED };
  if (entry.detail === null && entry.lanes.detail.fetchedAt === null) {
    next = withSavedLane(next, "detail", savedLaneSource(saved), { detail: saved.detail }, { detail: estimateValueBytes(saved.detail) });
    outcome.detail = true;
  }
  const sameHead = next.detail !== null && next.detail.head.oid === saved.detail.head.oid;
  if (!sameHead) return { entry: next, outcome };
  for (const filler of savedLaneFillers(saved)) {
    if (next.lanes[filler.laneName].fetchedAt !== null) continue;
    const filled = filler.fill(next);
    // A copy never pushes an entry over the limits a live read is held to; that lane just waits for its live read.
    if (entryLimitReason(filled) !== null) continue;
    next = filled;
    outcome[filler.lane] = true;
  }
  return { entry: next, outcome };
}

// Takes saved lanes off the entry: their data goes, their in-flight reads are fenced out and returned to cancel.
function discardSavedEntry(
  entry: PullRequestDetailEntry,
  error: PullRequestError,
): { entry: PullRequestDetailEntry; operationIds: string[] } {
  const operationIds: string[] = [];
  const lanes = { ...entry.lanes };
  const cleared: Partial<PullRequestDetailEntry> = {};
  for (const name of Object.keys(lanes) as PullRequestDetailLane[]) {
    if (!isSavedLaneStatus(lanes[name].status)) continue;
    const lane = lanes[name];
    if (lane.operationId) operationIds.push(lane.operationId);
    lanes[name] = { ...emptyLane(), generation: lane.generation + 1, ...(name === "detail" ? { status: "error", error } : {}) };
    Object.assign(cleared, SAVED_LANE_EMPTY_FIELDS[name]);
  }
  return { entry: withByteSizes({ ...entry, ...cleared, lanes }, discardedByteSizes(cleared)), operationIds };
}

const SAVED_LANE_EMPTY_FIELDS: Record<PullRequestDetailLane, Partial<PullRequestDetailEntry>> = {
  detail: { detail: null },
  checks: { checks: [], checksNextCursor: null },
  comments: { comments: [], commentsNextCursor: null },
  timelineInitial: { timeline: [], olderCursor: null, newerCursor: null, hasMoreOlder: false, hasMoreNewer: false },
  timelineOlder: {},
  timelineNewer: {},
};

function discardedByteSizes(cleared: Partial<PullRequestDetailEntry>): Partial<Omit<PullRequestDetailByteSizes, "base">> {
  return {
    ...("detail" in cleared ? { detail: 0 } : {}),
    ...("checks" in cleared ? { checks: 2 } : {}),
    ...("comments" in cleared ? { comments: 2 } : {}),
    ...("timeline" in cleared ? { timeline: 2 } : {}),
  };
}

/** Normalized byte-bounded cache for pull request Summary and Timeline reads. */
export const usePullRequestDetailStore = create<PullRequestDetailStoreState>((set, get) => ({
  entries: {},
  surfaces: {},
  open: (surface, identity, transportOverride) => {
    const state = get();
    const key = getPullRequestDetailKey(identity);
    const previousKey = state.surfaces[surface];
    const surfaces = { ...state.surfaces, [surface]: key };
    const released =
      previousKey && previousKey !== key
        ? releaseEntry(state.entries, surfaces, previousKey)
        : { entries: state.entries, operationIds: [] };
    const nextEntries = { ...released.entries };
    const current = nextEntries[key] ?? createEntry(identity);
    nextEntries[key] = { ...current, identity, lastAccessedAt: Date.now() };
    const bounded = evictEntries(nextEntries, shownKeys(surfaces));
    set({ surfaces, entries: bounded.entries });
    const cancelIds = [...released.operationIds, ...bounded.operationIds];
    if (cancelIds.length > 0) {
      void cancelOperations(cancelIds, transportOverride ?? getPullRequestTransport());
    }
  },
  close: (surface, transportOverride) => {
    const state = get();
    const key = state.surfaces[surface];
    if (!key) return;
    const surfaces = { ...state.surfaces };
    delete surfaces[surface];
    const released = releaseEntry(state.entries, surfaces, key);
    set({ surfaces, entries: released.entries });
    if (released.operationIds.length > 0) {
      void cancelOperations(
        released.operationIds,
        transportOverride ?? getPullRequestTransport(),
      );
    }
  },
  touch: (key) =>
    set((state) => {
      const entry = state.entries[key];
      return entry
        ? { entries: { ...state.entries, [key]: { ...entry, lastAccessedAt: Date.now() } } }
        : state;
    }),
  loadDetail: (key, transport) => loadResource("detail", false, key, transport),
  loadChecks: (key, options) =>
    loadResource("checks", options?.append ?? false, key, options?.transport),
  loadComments: (key, options) =>
    loadResource("comments", options?.append ?? false, key, options?.transport),
  loadTimeline: (key, transport) => loadTimelineInitial(key, transport),
  loadOlderTimeline: (key, transport) => loadTimelineOlder(key, transport),
  catchUpTimeline: (key, transport) => catchUpTimeline(key, transport),
  refreshEntry: async (key, options) => {
    const entry = get().entries[key];
    if (!entry) return;
    const now = Date.now();
    const force = options?.force ?? false;
    const transport = options?.transport;
    await Promise.all([
      ...refreshResourceTasks(key, entry, force, now, transport),
      ...(options?.includeTimeline === false ? [] : refreshTimelineTask(key, entry, force, now, transport)),
    ]);
  },
  invalidateAfterMutation: async (identity, transport) => {
    const key = getPullRequestDetailKey(identity);
    const entry = get().entries[key];
    if (!entry) return;
    set((state) => ({
      entries: {
        ...state.entries,
        [key]: {
          ...entry,
          lanes: Object.fromEntries(
            Object.entries(entry.lanes).map(([name, lane]) => [
              name,
              { ...lane, stale: true, staleAt: 0 },
            ]),
          ) as Record<PullRequestDetailLane, PullRequestDetailLaneState>,
        },
      },
    }));
    if (isPullRequestKeyShown(get().surfaces, key)) {
      await get().refreshEntry(key, { force: true, transport });
    }
  },
  patchThreadResolution: (identity, thread) => {
    const key = getPullRequestDetailKey(identity);
    const entry = get().entries[key];
    if (!entry?.comments.some((item) => item.kind === "review_thread" && item.providerNodeId === thread.providerNodeId)) {
      return;
    }
    set((state) => ({
      entries: {
        ...state.entries,
        [key]: {
          ...entry,
          comments: entry.comments.map((item) =>
            item.kind === "review_thread" && item.providerNodeId === thread.providerNodeId
              ? { ...item, isResolved: thread.isResolved, resolvedBy: thread.resolvedBy }
              : item),
        },
      },
    }));
  },
  patchDetail: (identity, update) => {
    const key = getPullRequestDetailKey(identity);
    const entry = get().entries[key];
    if (!entry?.detail) return;
    const detail = update(entry.detail);
    set((state) => ({
      entries: {
        ...state.entries,
        [key]: withByteSizes({ ...entry, detail }, { detail: estimateValueBytes(detail) }),
      },
    }));
  },
  hydrateSaved: (key, saved) => {
    const state = get();
    const entry = state.entries[key];
    if (!entry || !isPullRequestKeyShown(state.surfaces, key)) return NOT_HYDRATED;
    const hydrated = hydrateSavedEntry(entry, saved);
    if (hydrated.entry !== entry) set({ entries: { ...state.entries, [key]: hydrated.entry } });
    return hydrated.outcome;
  },
  discardSaved: (key, error, transportOverride) => {
    const state = get();
    const entry = state.entries[key];
    if (!entry) return;
    const discarded = discardSavedEntry(entry, error);
    set({ entries: { ...state.entries, [key]: discarded.entry } });
    if (discarded.operationIds.length > 0) {
      void cancelOperations(discarded.operationIds, transportOverride ?? getPullRequestTransport());
    }
  },
  cancelEntry: async (key, transportOverride) => {
    const state = get();
    const entry = state.entries[key];
    if (!entry) return;
    const ids = activeOperationIds(entry);
    set({ entries: { ...state.entries, [key]: clearOperations(entry) } });
    await cancelOperations(ids, transportOverride ?? getPullRequestTransport());
  },
  reset: (transportOverride) => {
    const state = get();
    const ids = Object.values(state.entries).flatMap(activeOperationIds);
    set({ entries: {}, surfaces: {} });
    if (ids.length > 0) {
      void cancelOperations(ids, transportOverride ?? getPullRequestTransport());
    }
  },
}));
