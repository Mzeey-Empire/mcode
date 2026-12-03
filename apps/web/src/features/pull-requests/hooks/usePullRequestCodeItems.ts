import type { PullRequestFile, PullRequestReviewThread } from "@mcode/contracts/pull-requests";
import type { FileDiffMetadata } from "@pierre/diffs";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildOrphanConversations,
  buildPullRequestCodeItem,
  buildPullRequestFilePatch,
  pullRequestCodeItemSignature,
  pullRequestPatchState,
  type PullRequestCodeItem,
  type PullRequestDiffConversation,
  type PullRequestDiffDraftLike,
} from "@/features/pull-requests/lib/pull-request-code-items";
import type { PullRequestDiffCoordinate } from "@/features/pull-requests/lib/pull-request-diff-coordinates";
import {
  getPullRequestPatchKey,
  usePullRequestCodeStore,
  type PullRequestCodeEntry,
  type PullRequestPatchLaneState,
} from "@/features/pull-requests/state/pullRequestCodeStore";
import {
  usePullRequestReviewDraftStore,
  type PullRequestReviewDraft,
} from "@/features/pull-requests/state/pullRequestReviewDraftStore";
import { FileDiffCache } from "@/lib/file-diff-cache";

type PatchLane = PullRequestPatchLaneState | null;

function draftCoordinate(draft: PullRequestReviewDraft): PullRequestDiffCoordinate | null {
  if (!draft.coordinate) return null;
  return {
    subjectType: draft.coordinate.subjectType,
    side: draft.coordinate.side,
    startSide: draft.coordinate.startSide,
    line: draft.coordinate.line,
    startLine: draft.coordinate.startLine,
    originalSide: draft.coordinate.side,
    originalStartSide: draft.coordinate.startSide,
    originalLine: draft.coordinate.originalLine,
    originalStartLine: draft.coordinate.originalStartLine,
    commitOid: draft.coordinate.commitOid,
    headOid: draft.headOid,
  };
}

function ownsPath(file: PullRequestFile, path: string): boolean {
  return path === file.path || (file.previousPath !== null && path === file.previousPath);
}

/** The store key of each file's patch, or null while the active snapshot is not the comparison on screen. */
function usePatchLanes(
  files: readonly PullRequestFile[],
  activeEntry: PullRequestCodeEntry | null,
  entryMatches: boolean,
): { patchKeys: (string | null)[]; patchLanes: PatchLane[] } {
  const patchKeys = useMemo(() => {
    if (!entryMatches || !activeEntry) return files.map(() => null);
    return files.map((file) =>
      getPullRequestPatchKey(
        activeEntry.viewerNodeId,
        activeEntry.identity,
        activeEntry.baseOid,
        activeEntry.headOid,
        file.locator,
        activeEntry.commitOid,
        activeEntry.sinceReview,
      ),
    );
  }, [activeEntry, entryMatches, files]);
  const revision = usePullRequestCodeStore((state) => state.patchPresentationRevision);
  // The lanes are read from the store when the revision moves, so a patch arriving redraws only through it.
  const snapshot = useMemo(
    () => ({ revision, patches: usePullRequestCodeStore.getState().patches }),
    [revision],
  );
  const patchLanes = useMemo(
    () => patchKeys.map((key) => (key ? (snapshot.patches[key] ?? null) : null)),
    [patchKeys, snapshot],
  );
  return { patchKeys, patchLanes };
}

/** The local drafts of this pull request, in the shape the placement code reads. Typing in a draft does not change them. */
function useDraftLikes(commitMode: boolean, draftIdentityKey: string): PullRequestDiffDraftLike[] {
  const placementRevision = usePullRequestReviewDraftStore((state) => state.placementRevision);
  const placement = useMemo(
    () => ({ revision: placementRevision, ...usePullRequestReviewDraftStore.getState() }),
    [placementRevision],
  );
  return useMemo(() => {
    if (commitMode) return [];
    return placement.order
      .map((localId) => placement.drafts[localId])
      .filter((draft): draft is PullRequestReviewDraft => Boolean(draft && draft.identityKey === draftIdentityKey))
      .map((draft) => ({
        localId: draft.localId,
        path: draft.path,
        coordinate: draftCoordinate(draft),
        outdated: draft.outdated,
      }));
  }, [commitMode, draftIdentityKey, placement]);
}

interface EvictionInput {
  files: readonly PullRequestFile[];
  patchKeys: readonly (string | null)[];
  patchLanes: readonly PatchLane[];
  expandedPaths: Readonly<Record<string, true>>;
  seen: Set<string>;
}

function nextEvictedPaths(current: ReadonlySet<string>, input: EvictionInput): ReadonlySet<string> {
  const next = new Set(current);
  input.files.forEach((file, index) => {
    const key = input.patchKeys[index];
    const lane = input.patchLanes[index];
    if (!key) return;
    if (lane?.status === "ready") {
      input.seen.add(key);
      next.delete(file.path);
    } else if (lane === null && input.expandedPaths[file.path] && input.seen.has(key)) {
      next.add(file.path);
    }
  });
  return next.size === current.size && [...next].every((path) => current.has(path)) ? current : next;
}

/** Files whose patch was loaded and then dropped by the memory limit, so the file can offer to load it again. */
function useEvictedPatchPaths(
  input: Omit<EvictionInput, "seen">,
  snapshotKey: string | null,
): { evictedPatchPaths: ReadonlySet<string>; forgetEvictedPatch: (path: string) => void } {
  const [evictedPatchPaths, setEvicted] = useState<ReadonlySet<string>>(new Set());
  const seenPatchKeys = useRef<Set<string>>(new Set());
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- A pull request snapshot change resets patch-resource state before the new items render.
    setEvicted(new Set());
    seenPatchKeys.current.clear();
  }, [snapshotKey]);
  const { files, patchKeys, patchLanes, expandedPaths } = input;
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- Patch eviction from the shared cache must synchronize the file's note.
    setEvicted((current) =>
      nextEvictedPaths(current, { files, patchKeys, patchLanes, expandedPaths, seen: seenPatchKeys.current }),
    );
  }, [expandedPaths, files, patchKeys, patchLanes]);
  const forgetEvictedPatch = useCallback((path: string) => {
    setEvicted((current) => {
      const next = new Set(current);
      next.delete(path);
      return next;
    });
  }, []);
  return { evictedPatchPaths, forgetEvictedPatch };
}

interface ItemVersion {
  sig: string;
  version: number;
}

/** A new version only when what the item draws changed, because the library keeps its drawn item until then. */
function withVersion(versions: Map<string, ItemVersion>, item: PullRequestCodeItem): PullRequestCodeItem {
  const sig = pullRequestCodeItemSignature(item);
  const previous = versions.get(item.id);
  const version = previous?.sig === sig ? previous.version : (previous?.version ?? 0) + 1;
  versions.set(item.id, { sig, version });
  return { ...item, version };
}

function readableFileDiff(
  file: PullRequestFile,
  lane: PatchLane,
  expanded: boolean,
  scope: string,
  cache: FileDiffCache,
): FileDiffMetadata | null {
  const result = lane?.result;
  if (!expanded || result?.ok !== true) return null;
  if (result.status !== "available" && result.status !== "generated") return null;
  return cache.get(scope, file.path, buildPullRequestFilePatch(file, result.patch)) ?? null;
}

interface BuildInput {
  files: readonly PullRequestFile[];
  expandedPaths: Readonly<Record<string, true>>;
  patchLanes: readonly PatchLane[];
  evictedPatchPaths: ReadonlySet<string>;
  reviewThreads: readonly PullRequestReviewThread[];
  draftLikes: readonly PullRequestDiffDraftLike[];
  snapshotScope: string;
}

function buildItems(input: BuildInput, cache: FileDiffCache, versions: Map<string, ItemVersion>) {
  const knownPaths = new Set<string>();
  const fileDiffsByPath = new Map<string, FileDiffMetadata>();
  const conversationCounts = new Map<string, number>();
  const items = input.files.map((file, index) => {
    knownPaths.add(file.path);
    if (file.previousPath) knownPaths.add(file.previousPath);
    const lane = input.patchLanes[index] ?? null;
    const expanded = Boolean(input.expandedPaths[file.path]);
    const threads = input.reviewThreads.filter((thread) => ownsPath(file, thread.path));
    const drafts = input.draftLikes.filter((draft) => ownsPath(file, draft.path));
    conversationCounts.set(file.path, threads.length + drafts.length);
    const fileDiff = readableFileDiff(file, lane, expanded, input.snapshotScope, cache);
    if (fileDiff) fileDiffsByPath.set(file.path, fileDiff);
    const item = buildPullRequestCodeItem(
      {
        file,
        expanded,
        patchState: pullRequestPatchState(file, lane, input.evictedPatchPaths.has(file.path)),
        patchResult: lane?.result ?? null,
        errorMessage: lane?.error?.message ?? null,
        threads,
        drafts,
      },
      fileDiff,
    );
    return withVersion(versions, item);
  });
  cache.retain(new Set(fileDiffsByPath.keys()));
  const orphans = buildOrphanConversations(
    input.reviewThreads.filter((thread) => !knownPaths.has(thread.path)),
    input.draftLikes.filter((draft) => !knownPaths.has(draft.path)),
  );
  return { items, conversationCounts, fileDiffsByPath, orphans };
}

/** Inputs of {@link usePullRequestCodeItems}. */
export interface PullRequestCodeItemsInput {
  files: readonly PullRequestFile[];
  reviewThreads: readonly PullRequestReviewThread[];
  /** A single commit or a net range holds no threads and no drafts. */
  commitMode: boolean;
  identityKey: string;
  activeSnapshotKey: string | null;
  activeEntry: PullRequestCodeEntry | null;
  entryMatches: boolean;
  expandedPaths: Readonly<Record<string, true>>;
  snapshotScope: string;
}

/** What the viewport draws and what it needs to answer clicks on it. */
export interface PullRequestCodeItems {
  items: PullRequestCodeItem[];
  conversationCounts: ReadonlyMap<string, number>;
  /** The parsed diff of each open file whose patch is ready. */
  fileDiffsByPath: ReadonlyMap<string, FileDiffMetadata>;
  /** Conversations on files that are no longer in the comparison. */
  orphans: PullRequestDiffConversation[];
  patchLanes: readonly PatchLane[];
  evictedPatchPaths: ReadonlySet<string>;
  forgetEvictedPatch: (path: string) => void;
  /** The identity local drafts of this pull request are stored under. */
  draftIdentityKey: string;
  /** No file and no conversation to draw. */
  isEmpty: boolean;
}

/**
 * Turns the store's files, patches, review threads and local drafts into the library's items, one per file.
 * A file's parsed diff and item keep their identity until what they draw changes, so scrolling and typing in a
 * draft do not make the library redraw every file.
 */
export function usePullRequestCodeItems(input: PullRequestCodeItemsInput): PullRequestCodeItems {
  const { files, reviewThreads, commitMode, activeEntry, activeSnapshotKey, expandedPaths, snapshotScope } = input;
  const draftIdentityKey = activeEntry?.identityKey ?? input.identityKey;
  const { patchKeys, patchLanes } = usePatchLanes(files, activeEntry, input.entryMatches);
  const draftLikes = useDraftLikes(commitMode, draftIdentityKey);
  const { evictedPatchPaths, forgetEvictedPatch } = useEvictedPatchPaths(
    { files, patchKeys, patchLanes, expandedPaths },
    activeSnapshotKey,
  );
  // The library's virtualizer commits the object it prepared its layout from, so a diff has to keep its identity
  // while its patch is unchanged.
  const diffCache = useRef(new FileDiffCache()).current;
  const versions = useRef(new Map<string, ItemVersion>()).current;
  const built = useMemo(
    () =>
      buildItems(
        { files, expandedPaths, patchLanes, evictedPatchPaths, reviewThreads, draftLikes, snapshotScope },
        diffCache,
        versions,
      ),
    [diffCache, draftLikes, evictedPatchPaths, expandedPaths, files, patchLanes, reviewThreads, snapshotScope, versions],
  );
  const isEmpty = files.length === 0 && built.orphans.length === 0;
  return { ...built, patchLanes, evictedPatchPaths, forgetEvictedPatch, draftIdentityKey, isEmpty };
}
