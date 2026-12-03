import type { PullRequestFile, PullRequestReviewThread } from "@mcode/contracts/pull-requests";
import type { FileDiffMetadata } from "@pierre/diffs";
import { useMemo, useRef } from "react";
import {
  buildOrphanConversations,
  buildPullRequestCodeItem,
  buildPullRequestFilePatch,
  failedPatchMessage,
  pullRequestCodeItemSignature,
  pullRequestPatchState,
  readyPatchResult,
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

/** Each file's patch lane, or null while it has none or the active snapshot is not the comparison on screen. */
function usePatchLanes(
  files: readonly PullRequestFile[],
  activeEntry: PullRequestCodeEntry | null,
  entryMatches: boolean,
): PatchLane[] {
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
  return useMemo(
    () => patchKeys.map((key) => (key ? (snapshot.patches[key] ?? null) : null)),
    [patchKeys, snapshot],
  );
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
  const result = readyPatchResult(lane);
  if (!expanded || result?.ok !== true) return null;
  if (result.status !== "available" && result.status !== "generated") return null;
  return cache.get(scope, file.path, buildPullRequestFilePatch(file, result.patch)) ?? null;
}

interface BuildInput {
  files: readonly PullRequestFile[];
  expandedPaths: Readonly<Record<string, true>>;
  patchLanes: readonly PatchLane[];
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
        patchState: pullRequestPatchState(file, lane),
        patchResult: readyPatchResult(lane),
        errorMessage: failedPatchMessage(lane),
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
  const { files, reviewThreads, commitMode, activeEntry, expandedPaths, snapshotScope } = input;
  const draftIdentityKey = activeEntry?.identityKey ?? input.identityKey;
  const patchLanes = usePatchLanes(files, activeEntry, input.entryMatches);
  const draftLikes = useDraftLikes(commitMode, draftIdentityKey);
  // The library's virtualizer commits the object it prepared its layout from, so a diff has to keep its identity
  // while its patch is unchanged.
  const diffCache = useRef(new FileDiffCache()).current;
  const versions = useRef(new Map<string, ItemVersion>()).current;
  const built = useMemo(
    () =>
      buildItems(
        { files, expandedPaths, patchLanes, reviewThreads, draftLikes, snapshotScope },
        diffCache,
        versions,
      ),
    [diffCache, draftLikes, expandedPaths, files, patchLanes, reviewThreads, snapshotScope, versions],
  );
  const isEmpty = files.length === 0 && built.orphans.length === 0;
  return { ...built, patchLanes, draftIdentityKey, isEmpty };
}
