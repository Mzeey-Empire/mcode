import type { PullRequestSavedCopy } from "@mcode/contracts/pull-request-saved-copy";
import type { PullRequestIdentity } from "@mcode/contracts/pull-requests";
import { getAttachmentTransportWsUrl } from "@/lib/attachment-url";
import type { PullRequestTransport } from "@/transport/pull-requests";
import {
  usePullRequestCodeStore,
  type PullRequestCodeEntry,
  type PullRequestPatchLaneState,
  type PullRequestPatchSuccess,
} from "./pullRequestCodeStore";
import { usePullRequestCommitsStore } from "./pullRequestCommitsStore";
import {
  getPullRequestDetailKey,
  isPullRequestDeniedError,
  isPullRequestKeyShown,
  usePullRequestDetailStore,
  type PullRequestDetailEntry,
  type PullRequestDetailLane,
  type PullRequestSurfaceId,
} from "./pullRequestDetailStore";
import { getSavedCopyStore, savedCopyKey, type SavedCopyKeyParts, type SavedCopyStore } from "./pullRequestSavedCopies";
import { usePullRequestStore } from "./pullRequestStore";
import { usePullRequestViewedStore } from "./pullRequestViewedStore";

/** How long after a live read lands the copy is written, so reads that land together cost one write. */
const WRITE_DELAY_MS = 1_000;

/** Most raw patch text one saved copy carries, so a pull request with enormous diffs cannot crowd out the others. */
const SAVED_PATCH_RAW_BYTE_BUDGET = 8 * 1024 * 1024;

const SUMMARY_AND_TIMELINE_LANES: readonly PullRequestDetailLane[] = ["detail", "checks", "comments", "timelineInitial"];

/** Who the saved copies on screen belong to: the viewer and host this page session's capabilities lookup confirmed. */
interface SavedCopySession {
  serverOrigin: string;
  host: string;
  viewerNodeId: string;
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * Name the Mcode server a browser page talks to. Every loopback server is "local", because the desktop app's server
 * picks a new port each start and a copy must survive that; any other server is named by its address.
 */
export function savedCopyServerOrigin(wsUrl: string | null): string | null {
  if (!wsUrl) return null;
  try {
    const url = new URL(wsUrl);
    return LOOPBACK_HOSTNAMES.has(url.hostname) ? "local" : url.host;
  } catch {
    return null;
  }
}

/**
 * The viewer and host this session's capabilities lookup confirmed, or null before it answered. Nothing read from
 * the browser's storage counts: a copy is only shown to a viewer GitHub has just named.
 */
function currentSession(): SavedCopySession | null {
  const { viewer, host } = usePullRequestStore.getState();
  const serverOrigin = savedCopyServerOrigin(getAttachmentTransportWsUrl());
  if (viewer.status !== "ready" || host === null || serverOrigin === null) return null;
  return { serverOrigin, host, viewerNodeId: viewer.viewer.providerNodeId };
}

function sameSession(left: SavedCopySession | null, right: SavedCopySession | null): boolean {
  return (
    left !== null &&
    right !== null &&
    left.serverOrigin === right.serverOrigin &&
    left.host === right.host &&
    left.viewerNodeId === right.viewerNodeId
  );
}

function keyPartsFor(session: SavedCopySession, identity: PullRequestIdentity): SavedCopyKeyParts {
  return { ...session, repositoryNodeId: identity.repositoryNodeId, number: identity.number };
}

// Bumped when the viewer, host or server changes, so a read from the browser's storage that started before the change
// cannot paint a copy that belongs to the former viewer.
let epoch = 0;
const hydrationGenerations = new Map<string, number>();
let confirmedSession: SavedCopySession | null = null;
const writeTimers = new Map<string, ReturnType<typeof setTimeout>>();
const writtenSignatures = new Map<string, string>();
let unsubscribers: (() => void)[] = [];

function warnStorageFailure(action: string, error: unknown): void {
  console.warn(`Pull request saved copies: could not ${action}`, error);
}

/**
 * Show the copy saved for one pull request, if there is one, then read the live data that replaces it.
 *
 * The copy paints only when this session's capabilities lookup has named the viewer and host. The live read is not
 * waited on: it runs beside this, and a lane it already answered is never overwritten (the store enforces that).
 * A read that outlives a viewer change, or a newer call for the same pull request, is dropped.
 */
export async function hydrateFromSavedCopy(identityKey: string, transport?: PullRequestTransport): Promise<void> {
  const session = currentSession();
  const entry = usePullRequestDetailStore.getState().entries[identityKey];
  if (!session || !entry) return;
  const generation = (hydrationGenerations.get(identityKey) ?? 0) + 1;
  hydrationGenerations.set(identityKey, generation);
  const startedEpoch = epoch;
  const stillCurrent = (): boolean =>
    epoch === startedEpoch &&
    hydrationGenerations.get(identityKey) === generation &&
    sameSession(currentSession(), session) &&
    isPullRequestKeyShown(usePullRequestDetailStore.getState().surfaces, identityKey);

  const store = await getSavedCopyStore();
  if (!store || !stillCurrent()) return;
  const key = savedCopyKey(keyPartsFor(session, entry.identity));
  let copy: PullRequestSavedCopy | null;
  try {
    copy = await store.load(key);
  } catch (error) {
    warnStorageFailure("read a copy", error);
    return;
  }
  if (!copy || !stillCurrent()) return;
  applySavedCopy(identityKey, session, key, copy, store, transport);
}

function applySavedCopy(
  identityKey: string,
  session: SavedCopySession,
  key: string,
  copy: PullRequestSavedCopy,
  store: SavedCopyStore,
  transport: PullRequestTransport | undefined,
): void {
  const detailStore = usePullRequestDetailStore.getState();
  const outcome = detailStore.hydrateSaved(identityKey, {
    savedAt: copy.savedAt,
    detail: copy.detail,
    checks: copy.checks,
    comments: copy.comments,
    timeline: copy.timelineFirstPage,
  });
  if (outcome.denied) {
    void store.remove(key).catch((error: unknown) => warnStorageFailure("delete a copy", error));
    return;
  }
  hydrateCodeSnapshots(identityKey, session, copy);
  if (outcome.detail || outcome.checks || outcome.comments || outcome.timeline) {
    // The live reads start now for the lanes the copy filled: nothing else would read a lane that already has data.
    void usePullRequestDetailStore.getState().refreshEntry(identityKey, { force: true, includeTimeline: false, transport });
  }
}

// A snapshot is only restored when it is the comparison the live-or-saved detail names, so patches saved for an old
// head never sit beside the file list of a new one.
function hydrateCodeSnapshots(identityKey: string, session: SavedCopySession, copy: PullRequestSavedCopy): void {
  const entry = usePullRequestDetailStore.getState().entries[identityKey];
  if (!entry?.detail) return;
  const { base, head } = entry.detail;
  for (const snapshot of copy.codeSnapshots) {
    if (snapshot.baseOid !== base.oid || snapshot.headOid !== head.oid) continue;
    usePullRequestCodeStore.getState().hydrateSavedSnapshot({
      viewerNodeId: session.viewerNodeId,
      identity: { ...entry.identity },
      baseOid: snapshot.baseOid,
      headOid: snapshot.headOid,
      savedAt: copy.savedAt,
      files: snapshot.files,
      patches: snapshot.patches.filter((patch): patch is PullRequestPatchSuccess => patch.ok),
    });
  }
}

function hasContent(entry: PullRequestDetailEntry, lane: PullRequestDetailLane): boolean {
  const state = entry.lanes[lane];
  // Only a lane read for the head of the detail being saved is written, so a record never pairs checks or comments of
  // one commit with the detail of another. The lane's own record of that head decides: its status cannot, because a
  // replacement read that is cancelled or fails leaves the old head's data in a "ready" lane. The next save after the
  // replacement read lands writes the lane.
  // A lane must also have finished its last read: a saved lane was not read this visit, so writing it would give old
  // data the new record's date. A lane stopped at a limit is a partial copy that would lose the note saying so.
  return (
    state.fetchedAt !== null &&
    state.boundedData === null &&
    state.status === "ready" &&
    // A lane read before any head was known records none, which must not match a detail whose head is unknown too.
    state.readForHead !== null &&
    state.readForHead === entry.detail?.head.oid
  );
}

function timelineSavable(entry: PullRequestDetailEntry): boolean {
  return (["timelineInitial", "timelineOlder", "timelineNewer"] as const).every(
    (lane) => entry.lanes[lane].boundedData === null,
  );
}

function savedCodeSnapshots(session: SavedCopySession, entry: PullRequestDetailEntry): PullRequestSavedCopy["codeSnapshots"] {
  const base = entry.detail?.base.oid;
  const head = entry.detail?.head.oid;
  if (!base || !head) return [];
  const code = usePullRequestCodeStore.getState();
  const snapshots: PullRequestSavedCopy["codeSnapshots"] = [];
  for (const snapshot of Object.values(code.entries)) {
    if (!isWholePullRequestSnapshot(snapshot, session, entry.identity, base, head)) continue;
    snapshots.push({
      baseOid: base,
      headOid: head,
      files: snapshot.files,
      patches: patchesWithinBudget(Object.values(code.patches), snapshot.snapshotKey),
    });
  }
  return snapshots;
}

function isSnapshotOf(
  snapshot: PullRequestCodeEntry,
  session: SavedCopySession,
  identity: PullRequestIdentity,
  base: string,
  head: string,
): boolean {
  return (
    snapshot.viewerNodeId === session.viewerNodeId &&
    snapshot.identity.repositoryNodeId === identity.repositoryNodeId &&
    snapshot.identity.number === identity.number &&
    snapshot.baseOid === base &&
    snapshot.headOid === head
  );
}

function isUnfilteredAllCommitsList(snapshot: PullRequestCodeEntry): boolean {
  const { query, filesLane: lane } = snapshot;
  return (
    snapshot.commitOid === null &&
    !snapshot.sinceReview &&
    query.search === "" &&
    query.changeTypes.length === 0 &&
    snapshot.files.length > 0 &&
    // Only a complete list is saved: the record keeps no cursor to read the rest from.
    lane.complete &&
    lane.boundedData === null &&
    lane.fetchedAt !== null
  );
}

function isWholePullRequestSnapshot(
  snapshot: PullRequestCodeEntry,
  session: SavedCopySession,
  identity: PullRequestIdentity,
  base: string,
  head: string,
): boolean {
  return isSnapshotOf(snapshot, session, identity, base, head) && isUnfilteredAllCommitsList(snapshot);
}

function patchesWithinBudget(patches: PullRequestPatchLaneState[], snapshotKey: string): PullRequestPatchSuccess[] {
  const ready = patches
    .filter((patch) => patch.snapshotKey === snapshotKey && patch.status === "ready")
    .sort((left, right) => right.lastAccessedAt - left.lastAccessedAt);
  const kept: PullRequestPatchSuccess[] = [];
  let bytes = 0;
  for (const patch of ready) {
    if (patch.status !== "ready" || bytes + patch.rawBytes > SAVED_PATCH_RAW_BYTE_BUDGET) continue;
    bytes += patch.rawBytes;
    kept.push(patch.result);
  }
  return kept;
}

/** The record for one pull request from what the stores hold now, or null when its detail has not been read live. */
function buildSavedCopy(session: SavedCopySession, entry: PullRequestDetailEntry): Omit<PullRequestSavedCopy, "bytes"> | null {
  // The detail anchors the copy. One shown from a copy and not yet confirmed must not be written back with a new date.
  if (!entry.detail || !hasContent(entry, "detail")) return null;
  const now = Date.now();
  return {
    key: savedCopyKey(keyPartsFor(session, entry.identity)),
    savedAt: now,
    lastAccessedAt: now,
    detail: entry.detail,
    checks: hasContent(entry, "checks") ? { items: entry.checks, nextCursor: entry.checksNextCursor } : null,
    comments: hasContent(entry, "comments") ? { items: entry.comments, nextCursor: entry.commentsNextCursor } : null,
    timelineFirstPage:
      hasContent(entry, "timelineInitial") && timelineSavable(entry)
        ? {
            items: entry.timeline,
            olderCursor: entry.olderCursor,
            newerCursor: entry.newerCursor,
            hasMoreOlder: entry.hasMoreOlder,
            hasMoreNewer: entry.hasMoreNewer,
          }
        : null,
    codeSnapshots: savedCodeSnapshots(session, entry),
  };
}

// What decides whether a write would change the record: when each Summary lane was read, and for each saved Code
// snapshot how long its file list is and which patches it carries. A file list that finishes or a patch that becomes
// ready changes it, while a patch touched when scrolling does not. It holds no patch text, so a store change never
// serializes a whole copy. Patches are listed by locator, not in the recency order the budget uses: reopening a file
// that is already loaded reorders them without changing what the record holds.
function writeSignature(entry: PullRequestDetailEntry, codeSnapshots: PullRequestSavedCopy["codeSnapshots"]): string {
  const reads = SUMMARY_AND_TIMELINE_LANES.map((lane) => `${entry.lanes[lane].status}:${entry.lanes[lane].fetchedAt}`);
  const code = codeSnapshots.map((snapshot) => [
    snapshot.files.length,
    snapshot.patches
      .map((patch) => patch.locator)
      .sort()
      .join(","),
  ]);
  return JSON.stringify([...reads, entry.detail?.head.oid ?? null, code]);
}

function scheduleWrite(identityKey: string): void {
  if (writeTimers.has(identityKey)) return;
  writeTimers.set(
    identityKey,
    setTimeout(() => {
      writeTimers.delete(identityKey);
      void writeSavedCopy(identityKey);
    }, WRITE_DELAY_MS),
  );
}

async function writeSavedCopy(identityKey: string): Promise<void> {
  const session = currentSession();
  const entry = usePullRequestDetailStore.getState().entries[identityKey];
  if (!session || !entry) return;
  const copy = buildSavedCopy(session, entry);
  if (!copy) return;
  const signature = writeSignature(entry, copy.codeSnapshots);
  if (writtenSignatures.get(copy.key) === signature) return;
  const store = await getSavedCopyStore();
  // The viewer may have changed while the storage opened; a copy built for the former viewer is dropped.
  if (!store || !sameSession(currentSession(), session)) return;
  try {
    await store.save(copy);
    writtenSignatures.set(copy.key, signature);
  } catch (error) {
    warnStorageFailure("save a copy", error);
  }
}

function liveLaneLanded(entry: PullRequestDetailEntry, before: PullRequestDetailEntry | undefined): boolean {
  return SUMMARY_AND_TIMELINE_LANES.some((lane) => {
    const state = entry.lanes[lane];
    return state.status === "ready" && state.fetchedAt !== (before?.lanes[lane].fetchedAt ?? null);
  });
}

// GitHub said the viewer may not see this pull request, so neither the copy on disk nor the one on screen stays.
function dropDeniedCopy(identityKey: string, entry: PullRequestDetailEntry): void {
  const error = entry.lanes.detail.error;
  if (!error) return;
  const timer = writeTimers.get(identityKey);
  if (timer) clearTimeout(timer);
  writeTimers.delete(identityKey);
  const session = currentSession();
  if (session) {
    const key = savedCopyKey(keyPartsFor(session, entry.identity));
    writtenSignatures.delete(key);
    void getSavedCopyStore().then((store) => store?.remove(key)).catch((cause: unknown) => warnStorageFailure("delete a copy", cause));
  }
  if (entry.lanes.detail.status === "saved-error") {
    usePullRequestDetailStore.getState().discardSaved(identityKey, error);
    usePullRequestCodeStore.getState().discardSavedSnapshots(entry.identity);
  }
}

function onDetailStoreChange(
  state: ReturnType<typeof usePullRequestDetailStore.getState>,
  previous: ReturnType<typeof usePullRequestDetailStore.getState>,
): void {
  if (state.entries === previous.entries) return;
  for (const key of new Set(Object.values(state.surfaces))) {
    if (key === undefined) continue;
    const entry = state.entries[key];
    const before = previous.entries[key];
    if (!entry || entry === before) continue;
    const error = entry.lanes.detail.error;
    if (isPullRequestDeniedError(error) && error !== before?.lanes.detail.error) dropDeniedCopy(key, entry);
    else if (liveLaneLanded(entry, before)) scheduleWrite(key);
  }
}

function onCodeStoreChange(
  state: ReturnType<typeof usePullRequestCodeStore.getState>,
  previous: ReturnType<typeof usePullRequestCodeStore.getState>,
): void {
  if (state.entries === previous.entries && state.patches === previous.patches) return;
  const active = state.activeSnapshotKey ? state.entries[state.activeSnapshotKey] : undefined;
  if (!active || active.commitOid !== null || active.sinceReview) return;
  const key = getPullRequestDetailKey(active.identity);
  if (usePullRequestDetailStore.getState().entries[key]) scheduleWrite(key);
}

// The in-memory stores of a former viewer are dropped, and the panes that showed them open the same pull requests again.
function clearForViewerChange(): void {
  const detailStore = usePullRequestDetailStore.getState();
  const reopen = Object.entries(detailStore.surfaces).flatMap(([surface, key]) => {
    const identity = key === undefined ? undefined : detailStore.entries[key]?.identity;
    if (key === undefined) return [];
    return identity ? [{ surface: surface as PullRequestSurfaceId, identity, key }] : [];
  });
  for (const timer of writeTimers.values()) clearTimeout(timer);
  writeTimers.clear();
  writtenSignatures.clear();
  hydrationGenerations.clear();
  detailStore.reset();
  usePullRequestCodeStore.getState().reset();
  usePullRequestCommitsStore.getState().reset();
  usePullRequestViewedStore.getState().reset();
  for (const { surface, identity } of reopen) usePullRequestDetailStore.getState().open(surface, identity);
  for (const key of new Set(reopen.map((item) => item.key))) void usePullRequestDetailStore.getState().loadDetail(key);
}

function onViewerStoreChange(): void {
  const session = currentSession();
  if (!session || sameSession(confirmedSession, session)) return;
  const previous = confirmedSession;
  confirmedSession = session;
  if (previous) {
    epoch += 1;
    clearForViewerChange();
  }
  // Copies of any other account on this server and host go, whether or not this page saw that account sign in.
  void getSavedCopyStore()
    .then((store) => store?.retainOnlyViewer(session))
    .catch((error: unknown) => warnStorageFailure("delete another account's copies", error));
}

/**
 * Start writing copies as live reads land, and keep them honest across a change of viewer, host or server. It is safe
 * to call from every pane: the subscriptions are made once.
 */
export function installPullRequestSavedCopySync(): void {
  if (unsubscribers.length > 0) return;
  unsubscribers = [
    usePullRequestDetailStore.subscribe(onDetailStoreChange),
    usePullRequestCodeStore.subscribe(onCodeStoreChange),
    usePullRequestStore.subscribe(onViewerStoreChange),
  ];
  onViewerStoreChange();
}

/** Remove the subscriptions and forget every session, write and hydration, so the next test starts from nothing. */
export function resetPullRequestSavedCopySyncForTests(): void {
  for (const unsubscribe of unsubscribers) unsubscribe();
  unsubscribers = [];
  for (const timer of writeTimers.values()) clearTimeout(timer);
  writeTimers.clear();
  writtenSignatures.clear();
  hydrationGenerations.clear();
  confirmedSession = null;
  epoch = 0;
}
