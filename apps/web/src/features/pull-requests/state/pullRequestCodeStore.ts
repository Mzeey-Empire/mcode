import type { PullRequestBoundedDataMarker, PullRequestError, PullRequestFile, PullRequestFileChangeType, PullRequestIdentity, PullRequestPatchResult } from "@mcode/contracts/pull-requests";
import { PULL_REQUEST_FILE_MAX_COUNT, PULL_REQUEST_PATCH_MAX_BYTES, PULL_REQUEST_PATCH_MAX_LINES, PULL_REQUEST_PATCH_MAX_LINE_LENGTH } from "@mcode/contracts/pull-requests";
import { create } from "zustand";
import {
  getPullRequestTransport,
  type PullRequestTransport,
} from "@/transport/pull-requests";
import { usePullRequestReviewDraftStore } from "./pullRequestReviewDraftStore";

const FILE_PAGE_SIZE = 100;
const MAX_CODE_SNAPSHOTS = 25;

/** Maximum raw, parsed, and token bytes retained for pull request Code, counted by {@link patchRetainedBytes}. */
export const PULL_REQUEST_CODE_CACHE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * How many bytes a loaded patch holds in all once the Code tab has parsed and drawn it, per byte of its text.
 * The raw text is 1. The parsed diff the viewer keeps for it measured about 4.3 more (40 patches of 5.7 MiB
 * held 24.7 MiB parsed), and 1 more covers the highlighted tokens, so a patch is counted at 6 times its text.
 * It is an estimate, not a measurement, because the heap cannot be read per patch. It errs high on purpose, and
 * it counts a patch whose file is folded too, though a folded file keeps no parsed diff. Evicting the patch is
 * what releases the parsed diff, as an evicted file draws as an empty note.
 */
export const PULL_REQUEST_RETAINED_BYTES_PER_PATCH_BYTE = 6;

/** The bytes a loaded patch of this many text bytes counts against {@link PULL_REQUEST_CODE_CACHE_MAX_BYTES}. */
export function patchRetainedBytes(rawBytes: number): number {
  return rawBytes * PULL_REQUEST_RETAINED_BYTES_PER_PATCH_BYTE;
}

/** Status for one independently cancellable Code read lane. */
export type PullRequestCodeLaneStatus =
  | "idle"
  | "loading"
  | "ready"
  | "error"
  /** The file list is a copy saved in the browser, and the live read that replaces it has not landed. */
  | "saved-refreshing"
  /** The live read failed, so the saved file list stays on screen. */
  | "saved-error";

/** Whether a Code files lane shows a copy saved in the browser rather than a read from this session. */
export function isSavedFilesLane(status: PullRequestCodeLaneStatus): boolean {
  return status === "saved-refreshing" || status === "saved-error";
}

/** Unified or split presentation selected for pull request patches. */
export type PullRequestCodeViewMode = "unified" | "split";

/** Server-side filter applied to one changed-file snapshot. */
export interface PullRequestFileQuery {
  search: string;
  changeTypes: PullRequestFileChangeType[];
}

/** Cancellable changed-file paging state for one immutable snapshot. */
export interface PullRequestFilesLaneState {
  status: PullRequestCodeLaneStatus;
  operationId: string | null;
  generation: number;
  error: PullRequestError | null;
  nextCursor: string | null;
  fetchedAt: number | null;
  staleAt: number | null;
  boundedData: PullRequestBoundedDataMarker | null;
  complete: boolean;
  partialReason: "bounded" | "cursor_stalled" | null;
}

/** One viewer-qualified, base-and-head-qualified Code snapshot. */
export interface PullRequestCodeEntry {
  viewerNodeId: string;
  identity: PullRequestIdentity;
  identityKey: string;
  snapshotKey: string;
  baseOid: string;
  headOid: string;
  /** The picked commit when this snapshot compares one commit; null for All commits. */
  commitOid: string | null;
  /** True when this snapshot compares the net range from the viewer's last review to the head. */
  sinceReview: boolean;
  query: PullRequestFileQuery;
  files: PullRequestFile[];
  filesLane: PullRequestFilesLaneState;
  expandedPaths: Record<string, true>;
  /**
   * Files already folded because they are marked Viewed. Each folds at most once per snapshot, so a file the
   * viewer reopens stays open when they leave Code and come back.
   */
  foldedViewedPaths: Record<string, true>;
  activePath: string | null;
  viewMode: PullRequestCodeViewMode;
  lastAccessedAt: number;
}

/** Successful immutable patch result retained by the web LRU. */
export type PullRequestPatchSuccess = Extract<PullRequestPatchResult, { ok: true }>;

/** What every patch lane records about its file, whatever state the read is in. */
interface PullRequestPatchLaneIdentity {
  patchKey: string;
  snapshotKey: string;
  locator: string;
  path: string;
  blobOid: string;
  generation: number;
  lastAccessedAt: number;
}

/**
 * Independent read and memory-accounting lane for one immutable file patch. Each state carries only what is true
 * in it. A file with no lane at all has never been asked for.
 * - `idle`: a read was cancelled with the snapshot before it landed, so nothing is held.
 * - `loading`: the read named by `operationId` is on its way.
 * - `ready`: the patch is held, and `rawBytes` is what it counts against the memory limit.
 * - `error`: the read failed, and the lane keeps why.
 * - `evicted`: the memory limit dropped a patch that was held, so the file can load it again.
 */
export type PullRequestPatchLaneState = PullRequestPatchLaneIdentity &
  (
    | { status: "idle" }
    | { status: "loading"; operationId: string }
    | { status: "ready"; result: PullRequestPatchSuccess; rawBytes: number }
    | { status: "error"; error: PullRequestError }
    | { status: "evicted" }
  );

type LoadingPatchLane = Extract<PullRequestPatchLaneState, { status: "loading" }>;
type ReadyPatchLane = Extract<PullRequestPatchLaneState, { status: "ready" }>;

/** Input used to activate one immutable pull request Code snapshot. */
export interface ActivatePullRequestCodeSnapshotInput {
  viewerNodeId: string;
  identity: PullRequestIdentity;
  baseOid: string;
  headOid: string;
  /** Set to compare one commit: baseOid is its first parent and headOid is the commit. */
  commitOid?: string | null;
  /** Set to compare the net range from the last review: baseOid is the reviewed commit and headOid the head. */
  sinceReview?: boolean;
}

/** Options for loading one changed-file page. */
export interface PullRequestFilesLoadOptions {
  append?: boolean;
  transport?: PullRequestTransport;
}

/** One All commits snapshot as saved in the browser: its complete file list and the patches that were loaded. */
export interface SavedCodeSnapshot {
  viewerNodeId: string;
  identity: PullRequestIdentity;
  baseOid: string;
  headOid: string;
  /** When the copy was written, in epoch milliseconds. */
  savedAt: number;
  files: PullRequestFile[];
  patches: PullRequestPatchSuccess[];
}

/** Public state and actions for pull request Code reads. */
export interface PullRequestCodeStoreState {
  entries: Record<string, PullRequestCodeEntry>;
  patches: Record<string, PullRequestPatchLaneState>;
  activeSnapshotKey: string | null;
  patchPresentationRevision: number;
  activateSnapshot: (
    input: ActivatePullRequestCodeSnapshotInput,
    transport?: PullRequestTransport,
  ) => string;
  setFileQuery: (
    query: PullRequestFileQuery,
    transport?: PullRequestTransport,
  ) => void;
  loadFiles: (options?: PullRequestFilesLoadOptions) => Promise<void>;
  loadAllFiles: (transport?: PullRequestTransport) => Promise<void>;
  ensurePatch: (
    file: PullRequestFile,
    transport?: PullRequestTransport,
  ) => Promise<void>;
  touchPatch: (patchKey: string) => void;
  toggleFileExpanded: (path: string) => void;
  expandAll: (paths: readonly string[]) => void;
  collapseAll: () => void;
  setActivePath: (path: string | null) => void;
  setViewMode: (mode: PullRequestCodeViewMode) => void;
  /** Fold the given files without changing which file is active. */
  collapsePaths: (paths: readonly string[]) => void;
  /**
   * Fold files marked Viewed that have not been folded for this reason yet, and remember them. A path already
   * remembered is left as the viewer has it.
   */
  foldViewedPathsOnce: (paths: readonly string[]) => void;
  /** Open one file and make it active, leaving the other files as they are. */
  revealPath: (path: string) => void;
  /**
   * Show a copy of the All commits file list, saved in the browser, with the patches saved beside it, so Code opens
   * on content after a restart. Does nothing for a snapshot that already holds files from this session. The snapshot
   * is made if it does not exist yet but not activated, so a later activation finds it.
   */
  hydrateSavedSnapshot: (saved: SavedCodeSnapshot) => boolean;
  /**
   * Remove what saved copies put in Code for one pull request, after GitHub said the viewer may no longer see it.
   * Snapshots with a list read in this session stay.
   */
  discardSavedSnapshots: (identity: PullRequestIdentity, transport?: PullRequestTransport) => void;
  /** Invalidate remote Code data for one identity while preserving its view choices. */
  invalidateAfterMutation: (
    identity: PullRequestIdentity,
    transport?: PullRequestTransport,
  ) => Promise<void>;
  cancelActive: (transport?: PullRequestTransport) => Promise<void>;
  reset: (transport?: PullRequestTransport) => void;
}

interface StartedFilesLane {
  snapshotKey: string;
  operationId: string;
  generation: number;
  cursor: string | null;
  append: boolean;
  query: PullRequestFileQuery;
}

interface StartedPatchLane {
  patchKey: string;
  snapshotKey: string;
  operationId: string;
  generation: number;
  file: PullRequestFile;
}

const textEncoder = new TextEncoder();
const filePromises = new Map<string, Promise<void>>();
const patchPromises = new Map<string, Promise<void>>();
let operationSequence = 0;
let accessSequence = 0;

function nextAccess(): number {
  accessSequence += 1;
  return accessSequence;
}

function nextOperationId(lane: "files" | "patch"): string {
  operationSequence += 1;
  return `pr-code-${lane}-${Date.now().toString(36)}-${operationSequence.toString(36)}`;
}

function identityKey(identity: PullRequestIdentity): string {
  return JSON.stringify([
    identity.provider,
    identity.repositoryNodeId,
    identity.number,
  ]);
}

/** Return the collision-safe key for a viewer-qualified immutable Code snapshot. */
export function getPullRequestCodeSnapshotKey(
  viewerNodeId: string,
  identity: PullRequestIdentity,
  baseOid: string,
  headOid: string,
  commitOid: string | null = null,
  sinceReview = false,
): string {
  // A one-commit PR compares the same oid pair as All commits, so the commit is part of the key. A range reads
  // the net diff through another endpoint, so it never shares a snapshot with a commit pair that matches it.
  return JSON.stringify([
    viewerNodeId,
    identity.provider,
    identity.repositoryNodeId,
    identity.number,
    baseOid,
    headOid,
    commitOid,
    sinceReview,
  ]);
}

/** Return the collision-safe key for one immutable file patch. */
export function getPullRequestPatchKey(
  viewerNodeId: string,
  identity: PullRequestIdentity,
  baseOid: string,
  headOid: string,
  locator: string,
  commitOid: string | null = null,
  sinceReview = false,
): string {
  return JSON.stringify([
    viewerNodeId,
    identity.provider,
    identity.repositoryNodeId,
    identity.number,
    baseOid,
    headOid,
    locator,
    commitOid,
    sinceReview,
  ]);
}

function emptyFilesLane(generation = 0): PullRequestFilesLaneState {
  return {
    status: "idle",
    operationId: null,
    generation,
    error: null,
    nextCursor: null,
    fetchedAt: null,
    staleAt: null,
    boundedData: null,
    complete: false,
    partialReason: null,
  };
}

function normalizeQuery(query: PullRequestFileQuery): PullRequestFileQuery {
  const allowed = new Set<PullRequestFileChangeType>([
    "added",
    "modified",
    "deleted",
    "renamed",
    "copied",
    "changed",
    "unchanged",
  ]);
  return {
    search: query.search.trim().slice(0, 200),
    changeTypes: [...new Set(query.changeTypes.filter((item) => allowed.has(item)))].sort(),
  };
}

function queriesMatch(
  left: PullRequestFileQuery,
  right: PullRequestFileQuery,
): boolean {
  return (
    left.search === right.search &&
    left.changeTypes.length === right.changeTypes.length &&
    left.changeTypes.every((item, index) => item === right.changeTypes[index])
  );
}

function createEntry(input: ActivatePullRequestCodeSnapshotInput): PullRequestCodeEntry {
  const key = getPullRequestCodeSnapshotKey(
    input.viewerNodeId,
    input.identity,
    input.baseOid,
    input.headOid,
    input.commitOid ?? null,
    input.sinceReview ?? false,
  );
  return {
    viewerNodeId: input.viewerNodeId,
    identity: input.identity,
    identityKey: identityKey(input.identity),
    snapshotKey: key,
    baseOid: input.baseOid,
    headOid: input.headOid,
    commitOid: input.commitOid ?? null,
    sinceReview: input.sinceReview ?? false,
    query: { search: "", changeTypes: [] },
    files: [],
    filesLane: emptyFilesLane(),
    expandedPaths: {},
    foldedViewedPaths: {},
    activePath: null,
    viewMode: "unified",
    lastAccessedAt: nextAccess(),
  };
}

function normalizeError(error: unknown): PullRequestError {
  return {
    code: "remote_unavailable",
    message:
      error instanceof Error
        ? error.message.slice(0, 512)
        : "Pull request Code data is unavailable.",
  };
}

function activeOperationIds(
  entry: PullRequestCodeEntry | undefined,
  patches: Record<string, PullRequestPatchLaneState>,
): string[] {
  if (!entry) return [];
  const ids = entry.filesLane.operationId ? [entry.filesLane.operationId] : [];
  for (const patch of Object.values(patches)) {
    if (patch.snapshotKey === entry.snapshotKey && patch.status === "loading") {
      ids.push(patch.operationId);
    }
  }
  return ids;
}

async function cancelOperationIds(
  operationIds: readonly string[],
  transport: PullRequestTransport,
): Promise<void> {
  await Promise.all(
    [...new Set(operationIds)].map(async (operationId) => {
      try {
        await transport.cancel({ operationId });
      } catch {
        // A local snapshot switch must finish even when cancellation races disconnect.
      }
    }),
  );
}

/** The status of a files lane with no read running: a saved list stays saved until a live read replaces it. */
function settledFilesStatus(lane: PullRequestFilesLaneState): PullRequestCodeLaneStatus {
  if (lane.fetchedAt === null) return "idle";
  return isSavedFilesLane(lane.status) ? "saved-refreshing" : "ready";
}

function clearSnapshotOperations(
  entry: PullRequestCodeEntry,
  patches: Record<string, PullRequestPatchLaneState>,
): {
  entry: PullRequestCodeEntry;
  patches: Record<string, PullRequestPatchLaneState>;
} {
  const nextPatches = { ...patches };
  for (const [patchKey, patch] of Object.entries(nextPatches)) {
    if (patch.snapshotKey !== entry.snapshotKey || patch.status !== "loading") continue;
    nextPatches[patchKey] = { ...patchIdentity(patch), status: "idle", generation: patch.generation + 1 };
  }
  return {
    entry: {
      ...entry,
      filesLane: {
        ...entry.filesLane,
        status: settledFilesStatus(entry.filesLane),
        operationId: null,
        generation:
          entry.filesLane.generation + (entry.filesLane.operationId ? 1 : 0),
      },
    },
    patches: nextPatches,
  };
}

function evictSnapshots(
  entries: Record<string, PullRequestCodeEntry>,
  patches: Record<string, PullRequestPatchLaneState>,
  protectedKey: string,
): {
  entries: Record<string, PullRequestCodeEntry>;
  patches: Record<string, PullRequestPatchLaneState>;
  operationIds: string[];
} {
  const nextEntries = { ...entries };
  const nextPatches = { ...patches };
  const operationIds: string[] = [];
  while (Object.keys(nextEntries).length > MAX_CODE_SNAPSHOTS) {
    const oldest = Object.values(nextEntries)
      .filter((entry) => entry.snapshotKey !== protectedKey)
      .sort((left, right) => left.lastAccessedAt - right.lastAccessedAt)[0];
    if (!oldest) break;
    operationIds.push(...activeOperationIds(oldest, nextPatches));
    delete nextEntries[oldest.snapshotKey];
    for (const [patchKey, patch] of Object.entries(nextPatches)) {
      if (patch.snapshotKey === oldest.snapshotKey) delete nextPatches[patchKey];
    }
  }
  return { entries: nextEntries, patches: nextPatches, operationIds };
}

function patchCacheBytes(
  patches: Record<string, PullRequestPatchLaneState>,
): number {
  return Object.values(patches).reduce(
    (total, patch) => (patch.status === "ready" ? total + patchRetainedBytes(patch.rawBytes) : total),
    0,
  );
}

function evictPatchLru(
  patches: Record<string, PullRequestPatchLaneState>,
  protectedKey: string,
): Record<string, PullRequestPatchLaneState> {
  const next = { ...patches };
  while (patchCacheBytes(next) > PULL_REQUEST_CODE_CACHE_MAX_BYTES) {
    const oldest = Object.values(next)
      .filter((patch): patch is ReadyPatchLane => patch.status === "ready" && patch.patchKey !== protectedKey)
      .sort((left, right) => left.lastAccessedAt - right.lastAccessedAt)[0];
    if (!oldest) break;
    // The lane stays, as evicted, so the file can say its patch was dropped and offer to load it again.
    next[oldest.patchKey] = { ...patchIdentity(oldest), status: "evicted" };
  }
  return next;
}

function beginFilesLane(append: boolean): StartedFilesLane | null {
  const state = usePullRequestCodeStore.getState();
  const snapshotKey = state.activeSnapshotKey;
  const entry = snapshotKey ? state.entries[snapshotKey] : undefined;
  if (!snapshotKey || !entry || entry.filesLane.operationId) return null;
  const cursor = append ? entry.filesLane.nextCursor : null;
  if (append && !cursor) return null;
  const operationId = nextOperationId("files");
  const generation = entry.filesLane.generation + 1;
  usePullRequestCodeStore.setState({
    entries: {
      ...state.entries,
      [snapshotKey]: {
        ...entry,
        lastAccessedAt: nextAccess(),
        filesLane: {
          ...entry.filesLane,
          status: isSavedFilesLane(entry.filesLane.status) ? "saved-refreshing" : "loading",
          operationId,
          generation,
          error: null,
          partialReason: null,
        },
      },
    },
  });
  return {
    snapshotKey,
    operationId,
    generation,
    cursor,
    append,
    query: entry.query,
  };
}

function ownedFilesEntry(started: StartedFilesLane): PullRequestCodeEntry | null {
  const state = usePullRequestCodeStore.getState();
  const entry = state.entries[started.snapshotKey];
  if (
    !entry ||
    entry.filesLane.operationId !== started.operationId ||
    entry.filesLane.generation !== started.generation ||
    !queriesMatch(entry.query, started.query)
  ) {
    return null;
  }
  return entry;
}

function failFilesLane(started: StartedFilesLane, error: PullRequestError): void {
  const state = usePullRequestCodeStore.getState();
  const entry = ownedFilesEntry(started);
  if (!entry) return;
  usePullRequestCodeStore.setState({
    entries: {
      ...state.entries,
      [started.snapshotKey]: {
        ...entry,
        filesLane: {
          ...entry.filesLane,
          status: isSavedFilesLane(entry.filesLane.status) ? "saved-error" : "error",
          operationId: null,
          error,
        },
      },
    },
  });
}

function activeCodeSnapshot(): { snapshotKey: string; entry: PullRequestCodeEntry } | null {
  const state = usePullRequestCodeStore.getState();
  const snapshotKey = state.activeSnapshotKey;
  const entry = snapshotKey ? state.entries[snapshotKey] : undefined;
  return snapshotKey && entry ? { snapshotKey, entry } : null;
}

function patchLaneKey(entry: PullRequestCodeEntry, file: PullRequestFile): string {
  return getPullRequestPatchKey(
    entry.viewerNodeId,
    entry.identity,
    entry.baseOid,
    entry.headOid,
    file.locator,
    entry.commitOid,
    entry.sinceReview,
  );
}

function patchIdentity(lane: PullRequestPatchLaneIdentity): PullRequestPatchLaneIdentity {
  const { patchKey, snapshotKey, locator, path, blobOid, generation, lastAccessedAt } = lane;
  return { patchKey, snapshotKey, locator, path, blobOid, generation, lastAccessedAt };
}

function loadingPatchLane(
  patchKey: string,
  snapshotKey: string,
  file: PullRequestFile,
  operationId: string,
  generation: number,
): LoadingPatchLane {
  return {
    patchKey,
    snapshotKey,
    locator: file.locator,
    path: file.path,
    blobOid: file.blobOid,
    status: "loading",
    operationId,
    generation,
    lastAccessedAt: nextAccess(),
  };
}

function beginPatchLane(file: PullRequestFile): StartedPatchLane | null {
  const state = usePullRequestCodeStore.getState();
  const active = activeCodeSnapshot();
  if (!active) return null;
  const { snapshotKey, entry } = active;
  const patchKey = patchLaneKey(entry, file);
  const current = state.patches[patchKey];
  if (current?.status === "ready" || current?.status === "loading") return null;
  const operationId = nextOperationId("patch");
  const generation = (current?.generation ?? 0) + 1;
  const lane = loadingPatchLane(patchKey, snapshotKey, file, operationId, generation);
  usePullRequestCodeStore.setState({
    patches: { ...state.patches, [patchKey]: lane },
    patchPresentationRevision: state.patchPresentationRevision + 1,
  });
  return {
    patchKey,
    snapshotKey,
    operationId,
    generation,
    file,
  };
}

function ownedPatchLane(started: StartedPatchLane): LoadingPatchLane | null {
  const lane = usePullRequestCodeStore.getState().patches[started.patchKey];
  if (
    lane?.status !== "loading" ||
    lane.operationId !== started.operationId ||
    lane.generation !== started.generation
  ) {
    return null;
  }
  return lane;
}

function failPatchLane(started: StartedPatchLane, error: PullRequestError): void {
  const state = usePullRequestCodeStore.getState();
  const lane = ownedPatchLane(started);
  if (!lane) return;
  usePullRequestCodeStore.setState({
    patches: {
      ...state.patches,
      [started.patchKey]: { ...patchIdentity(lane), status: "error", error },
    },
    patchPresentationRevision: state.patchPresentationRevision + 1,
  });
}

function patchLineCount(patch: string): number {
  if (patch.length === 0) return 0;
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.length;
}

function patchWithinWebBounds(result: PullRequestPatchSuccess): boolean {
  if (result.status !== "available" && result.status !== "generated") return true;
  if (textEncoder.encode(result.patch).byteLength > PULL_REQUEST_PATCH_MAX_BYTES) {
    return false;
  }
  if (
    result.parsedLineCount > PULL_REQUEST_PATCH_MAX_LINES ||
    result.parsedLineCount !== patchLineCount(result.patch)
  ) {
    return false;
  }
  return result.patch
    .split("\n")
    .every(
      (line) =>
        textEncoder.encode(line).byteLength <= PULL_REQUEST_PATCH_MAX_LINE_LENGTH,
    );
}

function tooLargePatchResult(
  result: PullRequestPatchSuccess,
): PullRequestPatchSuccess {
  return {
    ...result,
    status: "too_large",
    patch: null,
    parsedLineCount: null,
  };
}

function patchMatchesFile(
  result: PullRequestPatchSuccess,
  entry: PullRequestCodeEntry,
  file: PullRequestFile,
): boolean {
  return (
    result.baseOid === entry.baseOid &&
    result.headOid === entry.headOid &&
    result.locator === file.locator &&
    result.path === file.path &&
    result.previousPath === file.previousPath &&
    result.changeType === file.changeType &&
    result.blobOid === file.blobOid
  );
}

interface SnapshotMutation {
  entries: Record<string, PullRequestCodeEntry>;
  patches: Record<string, PullRequestPatchLaneState>;
  operationIds: string[];
}

function clearPreviousActiveSnapshot(
  entries: Record<string, PullRequestCodeEntry>,
  patches: Record<string, PullRequestPatchLaneState>,
  activeSnapshotKey: string | null,
  snapshotKey: string,
): SnapshotMutation {
  const active = activeSnapshotKey ? entries[activeSnapshotKey] : undefined;
  if (!active || active.snapshotKey === snapshotKey) return { entries, patches, operationIds: [] };
  const operationIds = activeOperationIds(active, patches);
  const cleared = clearSnapshotOperations(active, patches);
  return {
    entries: { ...entries, [active.snapshotKey]: cleared.entry },
    patches: cleared.patches,
    operationIds,
  };
}

function removeSupersededSnapshots(
  mutation: SnapshotMutation,
  viewerNodeId: string,
  identity: PullRequestIdentity,
  snapshotKey: string,
  commitOid: string | null,
  sinceReview: boolean,
): SnapshotMutation {
  const entries = { ...mutation.entries };
  const patches = { ...mutation.patches };
  const operationIds = [...mutation.operationIds];
  const nextIdentityKey = identityKey(identity);
  for (const [key, entry] of Object.entries(entries)) {
    // Picking a commit or Since your last review must not drop the All commits snapshot: returning to it
    // restores the full diff.
    const sameScope =
      entry.viewerNodeId === viewerNodeId &&
      entry.identityKey === nextIdentityKey &&
      entry.commitOid === commitOid &&
      entry.sinceReview === sinceReview;
    if (!sameScope || key === snapshotKey) continue;
    operationIds.push(...activeOperationIds(entry, patches));
    delete entries[key];
    for (const [patchKey, patch] of Object.entries(patches)) {
      if (patch.snapshotKey === key) delete patches[patchKey];
    }
  }
  return { entries, patches, operationIds };
}

type PullRequestFilesResponse = Extract<
  Awaited<ReturnType<PullRequestTransport["files"]>>,
  { ok: true }
>;

function requestFiles(
  started: StartedFilesLane,
  entry: PullRequestCodeEntry,
  transport: PullRequestTransport,
) {
  return transport.files({
    operationId: started.operationId,
    identity: entry.identity,
    baseOid: entry.baseOid,
    headOid: entry.headOid,
    ...(entry.commitOid ? { commitOid: entry.commitOid } : {}),
    ...(entry.sinceReview ? { range: true as const } : {}),
    search: started.query.search || undefined,
    changeTypes: started.query.changeTypes,
    limit: FILE_PAGE_SIZE,
    ...(started.append && started.cursor ? { cursor: started.cursor } : {}),
  });
}

function filesMatchEntry(
  result: PullRequestFilesResponse,
  entry: PullRequestCodeEntry,
): boolean {
  return result.baseOid === entry.baseOid && result.headOid === entry.headOid;
}

function mergedFilePage(
  entry: PullRequestCodeEntry,
  result: PullRequestFilesResponse,
  append: boolean,
): {
  files: PullRequestFile[];
  boundedData: PullRequestBoundedDataMarker | null;
  nextCursor: string | null;
} {
  const filesByLocator = new Map((append ? entry.files : []).map((file) => [file.locator, file]));
  for (const file of result.items) filesByLocator.set(file.locator, file);
  const locallyBounded = filesByLocator.size > PULL_REQUEST_FILE_MAX_COUNT;
  const boundedData = locallyBounded ? { reason: "provider_limit" as const } : result.boundedData;
  const canContinueCatchUp = boundedData?.reason === "catch_up_limit";
  return {
    files: [...filesByLocator.values()].slice(0, PULL_REQUEST_FILE_MAX_COUNT),
    boundedData,
    nextCursor: boundedData && !canContinueCatchUp ? null : result.nextCursor,
  };
}

function nextExpandedPaths(
  started: StartedFilesLane,
  entry: PullRequestCodeEntry,
  files: readonly PullRequestFile[],
): Record<string, true> {
  const shouldSeed = !started.append && entry.files.length === 0 && Object.keys(entry.expandedPaths).length === 0 && files.length > 0;
  return shouldSeed
    ? Object.fromEntries(files.slice(0, 1).map((file) => [file.path, true] as const))
    : entry.expandedPaths;
}

function commitFilesPage(started: StartedFilesLane, result: PullRequestFilesResponse): void {
  const latestState = usePullRequestCodeStore.getState();
  const entry = ownedFilesEntry(started);
  if (!entry) return;
  const page = mergedFilePage(entry, result, started.append);
  usePullRequestCodeStore.setState({
    entries: {
      ...latestState.entries,
      [started.snapshotKey]: {
        ...entry,
        files: page.files,
        activePath: entry.activePath ?? page.files[0]?.path ?? null,
        expandedPaths: nextExpandedPaths(started, entry, page.files),
        filesLane: {
          ...entry.filesLane,
          status: "ready",
          operationId: null,
          error: null,
          nextCursor: page.nextCursor,
          fetchedAt: Date.parse(result.fetchedAt),
          staleAt: Date.parse(result.staleAt),
          boundedData: page.boundedData,
          complete: page.nextCursor === null && page.boundedData === null,
          partialReason: page.boundedData ? "bounded" : null,
        },
        lastAccessedAt: nextAccess(),
      },
    },
  });
}

function hasTextPatch(file: PullRequestFile): boolean {
  return file.patchStatus === "available" || file.patchStatus === "generated";
}

/**
 * Reads the patches of the files that are open the moment the file list lands, instead of waiting for each open
 * file's header to mount, which on a cold pane means waiting for the diff workers first. Only open files: a folded
 * file loads its patch when it opens, and each patch read is several GitHub requests on the server, so a patch
 * nobody is looking at would spend the viewer's rate limit for nothing.
 */
function prefetchOpenPatches(started: StartedFilesLane, transport: PullRequestTransport): void {
  const state = usePullRequestCodeStore.getState();
  if (started.append || state.activeSnapshotKey !== started.snapshotKey) return;
  const entry = state.entries[started.snapshotKey];
  if (!entry) return;
  for (const file of entry.files) {
    if (entry.expandedPaths[file.path] && hasTextPatch(file)) void state.ensurePatch(file, transport);
  }
}

async function loadFilesLane(
  started: StartedFilesLane,
  transport: PullRequestTransport,
): Promise<void> {
  try {
    const before = usePullRequestCodeStore.getState().entries[started.snapshotKey];
    if (!before) return;
    const result = await requestFiles(started, before, transport);
    const current = ownedFilesEntry(started);
    if (!current) return;
    if (!result.ok) return failFilesLane(started, result.error);
    if (!filesMatchEntry(result, current)) {
      return failFilesLane(started, {
        code: "conflict",
        message: "The pull request changed while Code files were loading.",
      });
    }
    commitFilesPage(started, result);
    prefetchOpenPatches(started, transport);
  } catch (error) {
    failFilesLane(started, normalizeError(error));
  }
}

async function prepareLoadAllFiles(
  transport: PullRequestTransport | undefined,
): Promise<string | null> {
  const state = usePullRequestCodeStore.getState();
  const snapshotKey = state.activeSnapshotKey;
  const entry = snapshotKey ? state.entries[snapshotKey] : undefined;
  if (!snapshotKey || !entry) return null;
  if (entry.filesLane.fetchedAt === null) await state.loadFiles({ transport });
  return snapshotKey;
}

function catchUpCursor(snapshotKey: string): string | null {
  const state = usePullRequestCodeStore.getState();
  if (state.activeSnapshotKey !== snapshotKey) return null;
  const entry = state.entries[snapshotKey];
  if (!entry || !entry.filesLane.nextCursor) return null;
  const boundedData = entry.filesLane.boundedData;
  return boundedData && boundedData.reason !== "catch_up_limit"
    ? null
    : entry.filesLane.nextCursor;
}

function markCursorStalled(snapshotKey: string): void {
  const state = usePullRequestCodeStore.getState();
  const entry = state.entries[snapshotKey];
  if (!entry) return;
  usePullRequestCodeStore.setState({
    entries: {
      ...state.entries,
      [snapshotKey]: {
        ...entry,
        filesLane: { ...entry.filesLane, complete: false, partialReason: "cursor_stalled" },
      },
    },
  });
}

function existingPatchPromise(file: PullRequestFile): Promise<void> | null {
  const active = activeCodeSnapshot();
  if (!active) return Promise.resolve();
  const patchKey = patchLaneKey(active.entry, file);
  const existing = usePullRequestCodeStore.getState().patches[patchKey];
  if (existing?.status === "ready") {
    usePullRequestCodeStore.getState().touchPatch(patchKey);
    return Promise.resolve();
  }
  return existing?.status === "loading" ? (patchPromises.get(patchKey) ?? Promise.resolve()) : null;
}

function requestPatch(
  started: StartedPatchLane,
  entry: PullRequestCodeEntry,
  transport: PullRequestTransport,
) {
  return transport.patch({
    operationId: started.operationId,
    identity: entry.identity,
    baseOid: entry.baseOid,
    headOid: entry.headOid,
    ...(entry.commitOid ? { commitOid: entry.commitOid } : {}),
    ...(entry.sinceReview ? { range: true as const } : {}),
    locator: started.file.locator,
  });
}

function patchResultBytes(result: PullRequestPatchSuccess): number {
  return result.status === "available" || result.status === "generated"
    ? textEncoder.encode(result.patch).byteLength
    : 0;
}

function completePatchLane(started: StartedPatchLane, result: PullRequestPatchSuccess): void {
  const boundedResult = patchWithinWebBounds(result) ? result : tooLargePatchResult(result);
  const rawBytes = patchResultBytes(boundedResult);
  const latest = usePullRequestCodeStore.getState();
  const lane = ownedPatchLane(started);
  if (!lane) return;
  const completed: ReadyPatchLane = {
    ...patchIdentity(lane),
    status: "ready",
    result: boundedResult,
    rawBytes,
    lastAccessedAt: nextAccess(),
  };
  const patches = evictPatchLru({ ...latest.patches, [started.patchKey]: completed }, started.patchKey);
  usePullRequestCodeStore.setState({
    patches,
    patchPresentationRevision: usePullRequestCodeStore.getState().patchPresentationRevision + 1,
  });
}

async function loadPatchLane(
  started: StartedPatchLane,
  transport: PullRequestTransport,
): Promise<void> {
  try {
    const before = usePullRequestCodeStore.getState().entries[started.snapshotKey];
    if (!before) return;
    const result = await requestPatch(started, before, transport);
    const lane = ownedPatchLane(started);
    const entry = usePullRequestCodeStore.getState().entries[started.snapshotKey];
    if (!lane || !entry) return;
    if (!result.ok) return failPatchLane(started, result.error);
    if (!patchMatchesFile(result, entry, started.file)) {
      return failPatchLane(started, {
        code: "conflict",
        message: "The file changed while its patch was loading.",
      });
    }
    completePatchLane(started, result);
  } catch (error) {
    failPatchLane(started, normalizeError(error));
  }
}

function canHoldSavedFiles(entry: PullRequestCodeEntry): boolean {
  return (
    entry.commitOid === null &&
    !entry.sinceReview &&
    entry.files.length === 0 &&
    entry.filesLane.fetchedAt === null &&
    queriesMatch(entry.query, { search: "", changeTypes: [] })
  );
}

// A saved patch is immutable per base, head and file, so a live files read leaves it in place. It is held to the same
// bounds as a live patch, and a patch that does not match its file in the saved list is dropped.
function savedPatchLanes(
  entry: PullRequestCodeEntry,
  saved: SavedCodeSnapshot,
  existing: Record<string, PullRequestPatchLaneState>,
): Record<string, PullRequestPatchLaneState> {
  const filesByLocator = new Map(saved.files.map((file) => [file.locator, file]));
  const lanes: Record<string, PullRequestPatchLaneState> = {};
  for (const result of saved.patches) {
    const file = filesByLocator.get(result.locator);
    if (!file || !patchMatchesFile(result, entry, file)) continue;
    const patchKey = patchLaneKey(entry, file);
    if (existing[patchKey]) continue;
    const bounded = patchWithinWebBounds(result) ? result : tooLargePatchResult(result);
    lanes[patchKey] = {
      patchKey,
      snapshotKey: entry.snapshotKey,
      locator: file.locator,
      path: file.path,
      blobOid: file.blobOid,
      generation: 1,
      lastAccessedAt: nextAccess(),
      status: "ready",
      result: bounded,
      rawBytes: patchResultBytes(bounded),
    };
  }
  return lanes;
}

/** Bounded immutable-head store for pull request files and patches. */
export const usePullRequestCodeStore = create<PullRequestCodeStoreState>(
  (set, get) => ({
    entries: {},
    patches: {},
    activeSnapshotKey: null,
    patchPresentationRevision: 0,

    activateSnapshot: (input, transportOverride) => {
      const snapshotKey = getPullRequestCodeSnapshotKey(
        input.viewerNodeId,
        input.identity,
        input.baseOid,
        input.headOid,
        input.commitOid ?? null,
        input.sinceReview ?? false,
      );
      const state = get();
      const nextIdentityKey = identityKey(input.identity);
      const cleared = clearPreviousActiveSnapshot(
        state.entries,
        state.patches,
        state.activeSnapshotKey,
        snapshotKey,
      );
      const retained = removeSupersededSnapshots(
        cleared,
        input.viewerNodeId,
        input.identity,
        snapshotKey,
        input.commitOid ?? null,
        input.sinceReview ?? false,
      );
      const entry = retained.entries[snapshotKey] ?? createEntry(input);
      retained.entries[snapshotKey] = { ...entry, lastAccessedAt: nextAccess() };
      const evicted = evictSnapshots(retained.entries, retained.patches, snapshotKey);
      const operationIds = [...retained.operationIds, ...evicted.operationIds];
      set({
        entries: evicted.entries,
        patches: evicted.patches,
        activeSnapshotKey: snapshotKey,
        patchPresentationRevision: state.patchPresentationRevision + 1,
      });
      // Drafts anchor to the pull request's own snapshot; a one-commit or since-review view must not reconcile them.
      if (!input.commitOid && !input.sinceReview) {
        usePullRequestReviewDraftStore.getState().reconcileActiveSnapshot({
          identityKey: nextIdentityKey,
          baseOid: input.baseOid,
          headOid: input.headOid,
        });
      }
      if (operationIds.length > 0) {
        void cancelOperationIds(
          operationIds,
          transportOverride ?? getPullRequestTransport(),
        );
      }
      return snapshotKey;
    },

    setFileQuery: (query, transportOverride) => {
      const state = get();
      const snapshotKey = state.activeSnapshotKey;
      const entry = snapshotKey ? state.entries[snapshotKey] : undefined;
      if (!snapshotKey || !entry) return;
      const normalized = normalizeQuery(query);
      if (queriesMatch(entry.query, normalized)) return;
      const operationId = entry.filesLane.operationId;
      set({
        entries: {
          ...state.entries,
          [snapshotKey]: {
            ...entry,
            query: normalized,
            files: [],
            activePath: null,
            expandedPaths: {},
            filesLane: emptyFilesLane(entry.filesLane.generation + 1),
            lastAccessedAt: nextAccess(),
          },
        },
      });
      if (operationId) {
        void cancelOperationIds(
          [operationId],
          transportOverride ?? getPullRequestTransport(),
        );
      }
    },

    loadFiles: (options = {}) => {
      const state = get();
      const snapshotKey = state.activeSnapshotKey;
      if (!snapshotKey) return Promise.resolve();
      const existing = state.entries[snapshotKey];
      if (existing?.filesLane.operationId) {
        return filePromises.get(snapshotKey) ?? Promise.resolve();
      }
      const started = beginFilesLane(options.append ?? false);
      if (!started) return Promise.resolve();
      const transport = options.transport ?? getPullRequestTransport();
      const promise = loadFilesLane(started, transport);
      filePromises.set(snapshotKey, promise);
      void promise.finally(() => {
        if (filePromises.get(snapshotKey) === promise) filePromises.delete(snapshotKey);
      });
      return promise;
    },

    loadAllFiles: async (transportOverride) => {
      const initialKey = await prepareLoadAllFiles(transportOverride);
      if (!initialKey) return;
      const seenCursors = new Set<string>();
      while (true) {
        const cursor = catchUpCursor(initialKey);
        if (!cursor) return;
        if (seenCursors.has(cursor)) {
          markCursorStalled(initialKey);
          return;
        }
        seenCursors.add(cursor);
        await get().loadFiles({ append: true, transport: transportOverride });
      }
    },

    ensurePatch: (file, transportOverride) => {
      const existing = existingPatchPromise(file);
      if (existing) return existing;
      const started = beginPatchLane(file);
      if (!started) return Promise.resolve();
      const transport = transportOverride ?? getPullRequestTransport();
      const promise = loadPatchLane(started, transport);
      patchPromises.set(started.patchKey, promise);
      void promise.finally(() => {
        if (patchPromises.get(started.patchKey) === promise) patchPromises.delete(started.patchKey);
      });
      return promise;
    },

    touchPatch: (patchKey) => {
      const state = get();
      const lane = state.patches[patchKey];
      if (!lane) return;
      set({
        patches: {
          ...state.patches,
          [patchKey]: { ...lane, lastAccessedAt: nextAccess() },
        },
      });
    },

    toggleFileExpanded: (path) => {
      const state = get();
      const key = state.activeSnapshotKey;
      const entry = key ? state.entries[key] : undefined;
      if (!key || !entry) return;
      const expandedPaths = { ...entry.expandedPaths };
      if (expandedPaths[path]) delete expandedPaths[path];
      else expandedPaths[path] = true;
      set({
        entries: {
          ...state.entries,
          [key]: {
            ...entry,
            expandedPaths,
            activePath: path,
            lastAccessedAt: nextAccess(),
          },
        },
      });
    },

    expandAll: (paths) => {
      const state = get();
      const key = state.activeSnapshotKey;
      const entry = key ? state.entries[key] : undefined;
      if (!key || !entry) return;
      set({
        entries: {
          ...state.entries,
          [key]: {
            ...entry,
            expandedPaths: Object.fromEntries(
              paths.map((path) => [path, true] as const),
            ),
            lastAccessedAt: nextAccess(),
          },
        },
      });
    },

    collapseAll: () => {
      const state = get();
      const key = state.activeSnapshotKey;
      const entry = key ? state.entries[key] : undefined;
      if (!key || !entry) return;
      set({
        entries: {
          ...state.entries,
          [key]: { ...entry, expandedPaths: {}, lastAccessedAt: nextAccess() },
        },
      });
    },

    setActivePath: (path) => {
      const state = get();
      const key = state.activeSnapshotKey;
      const entry = key ? state.entries[key] : undefined;
      if (!key || !entry || entry.activePath === path) return;
      set({
        entries: {
          ...state.entries,
          [key]: { ...entry, activePath: path, lastAccessedAt: nextAccess() },
        },
      });
    },

    setViewMode: (mode) => {
      const state = get();
      const key = state.activeSnapshotKey;
      const entry = key ? state.entries[key] : undefined;
      if (!key || !entry || entry.viewMode === mode) return;
      set({
        entries: {
          ...state.entries,
          [key]: { ...entry, viewMode: mode, lastAccessedAt: nextAccess() },
        },
      });
    },

    collapsePaths: (paths) => {
      const state = get();
      const key = state.activeSnapshotKey;
      const entry = key ? state.entries[key] : undefined;
      if (!key || !entry) return;
      const open = paths.filter((path) => entry.expandedPaths[path]);
      if (open.length === 0) return;
      const expandedPaths = { ...entry.expandedPaths };
      for (const path of open) delete expandedPaths[path];
      set({
        entries: {
          ...state.entries,
          [key]: { ...entry, expandedPaths, lastAccessedAt: nextAccess() },
        },
      });
    },

    foldViewedPathsOnce: (paths) => {
      const state = get();
      const key = state.activeSnapshotKey;
      const entry = key ? state.entries[key] : undefined;
      if (!key || !entry) return;
      const fresh = paths.filter((path) => !entry.foldedViewedPaths[path]);
      if (fresh.length === 0) return;
      const expandedPaths = { ...entry.expandedPaths };
      for (const path of fresh) delete expandedPaths[path];
      set({
        entries: {
          ...state.entries,
          [key]: {
            ...entry,
            expandedPaths,
            foldedViewedPaths: { ...entry.foldedViewedPaths, ...Object.fromEntries(fresh.map((path) => [path, true] as const)) },
            lastAccessedAt: nextAccess(),
          },
        },
      });
    },

    revealPath: (path) => {
      const state = get();
      const key = state.activeSnapshotKey;
      const entry = key ? state.entries[key] : undefined;
      if (!key || !entry) return;
      set({
        entries: {
          ...state.entries,
          [key]: {
            ...entry,
            expandedPaths: { ...entry.expandedPaths, [path]: true },
            activePath: path,
            lastAccessedAt: nextAccess(),
          },
        },
      });
    },

    hydrateSavedSnapshot: (saved) => {
      const state = get();
      const snapshotKey = getPullRequestCodeSnapshotKey(saved.viewerNodeId, saved.identity, saved.baseOid, saved.headOid);
      const entry = state.entries[snapshotKey] ?? createEntry({ ...saved, commitOid: null, sinceReview: false });
      const first = saved.files[0];
      if (!first || !canHoldSavedFiles(entry)) return false;
      const filled: PullRequestCodeEntry = {
        ...entry,
        files: saved.files,
        activePath: entry.activePath ?? first.path,
        expandedPaths: Object.keys(entry.expandedPaths).length === 0 ? { [first.path]: true } : entry.expandedPaths,
        filesLane: {
          ...entry.filesLane,
          status: entry.filesLane.status === "error" ? "saved-error" : "saved-refreshing",
          fetchedAt: saved.savedAt,
          staleAt: saved.savedAt,
          nextCursor: null,
          boundedData: null,
          complete: true,
          partialReason: null,
        },
      };
      const entries = { ...state.entries, [snapshotKey]: filled };
      const patches = evictPatchLru({ ...state.patches, ...savedPatchLanes(filled, saved, state.patches) }, "");
      const evicted = evictSnapshots(entries, patches, state.activeSnapshotKey ?? snapshotKey);
      set({
        entries: evicted.entries,
        patches: evicted.patches,
        patchPresentationRevision: state.patchPresentationRevision + 1,
      });
      if (evicted.operationIds.length > 0) void cancelOperationIds(evicted.operationIds, getPullRequestTransport());
      return true;
    },

    discardSavedSnapshots: (identity, transportOverride) => {
      const state = get();
      const targetIdentityKey = identityKey(identity);
      const entries = { ...state.entries };
      const patches = { ...state.patches };
      const operationIds: string[] = [];
      for (const [snapshotKey, entry] of Object.entries(state.entries)) {
        if (entry.identityKey !== targetIdentityKey || !isSavedFilesLane(entry.filesLane.status)) continue;
        operationIds.push(...activeOperationIds(entry, patches));
        delete entries[snapshotKey];
        filePromises.delete(snapshotKey);
        for (const [patchKey, patch] of Object.entries(patches)) {
          if (patch.snapshotKey === snapshotKey) delete patches[patchKey];
        }
      }
      if (Object.keys(entries).length === Object.keys(state.entries).length) return;
      set({
        entries,
        patches,
        activeSnapshotKey: state.activeSnapshotKey && entries[state.activeSnapshotKey] ? state.activeSnapshotKey : null,
        patchPresentationRevision: state.patchPresentationRevision + 1,
      });
      void cancelOperationIds(operationIds, transportOverride ?? getPullRequestTransport());
    },

    invalidateAfterMutation: async (identity, transportOverride) => {
      const state = get();
      const targetIdentityKey = identityKey(identity);
      const entries = { ...state.entries };
      const patches = { ...state.patches };
      const operationIds: string[] = [];
      let changed = false;
      for (const [snapshotKey, entry] of Object.entries(entries)) {
        if (entry.identityKey !== targetIdentityKey) continue;
        operationIds.push(...activeOperationIds(entry, patches));
        for (const [patchKey, patch] of Object.entries(patches)) {
          if (patch.snapshotKey === snapshotKey) delete patches[patchKey];
        }
        entries[snapshotKey] = {
          ...entry,
          files: [],
          filesLane: emptyFilesLane(entry.filesLane.generation + 1),
          activePath: null,
          lastAccessedAt: nextAccess(),
        };
        filePromises.delete(snapshotKey);
        changed = true;
      }
      if (!changed) return;
      set({
        entries,
        patches,
        patchPresentationRevision: state.patchPresentationRevision + 1,
      });
      await cancelOperationIds(
        operationIds,
        transportOverride ?? getPullRequestTransport(),
      );
    },

    cancelActive: async (transportOverride) => {
      const state = get();
      const key = state.activeSnapshotKey;
      const entry = key ? state.entries[key] : undefined;
      if (!key || !entry) return;
      const operationIds = activeOperationIds(entry, state.patches);
      const cleared = clearSnapshotOperations(entry, state.patches);
      set({
        entries: { ...state.entries, [key]: cleared.entry },
        patches: cleared.patches,
        patchPresentationRevision: state.patchPresentationRevision + 1,
      });
      await cancelOperationIds(
        operationIds,
        transportOverride ?? getPullRequestTransport(),
      );
    },

    reset: (transportOverride) => {
      const state = get();
      const operationIds = Object.values(state.entries).flatMap((entry) =>
        activeOperationIds(entry, state.patches),
      );
      filePromises.clear();
      patchPromises.clear();
      set({
        entries: {},
        patches: {},
        activeSnapshotKey: null,
        patchPresentationRevision: state.patchPresentationRevision + 1,
      });
      if (operationIds.length > 0) {
        void cancelOperationIds(
          operationIds,
          transportOverride ?? getPullRequestTransport(),
        );
      }
    },
  }),
);
