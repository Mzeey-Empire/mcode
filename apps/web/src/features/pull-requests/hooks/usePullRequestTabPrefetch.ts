import type { PullRequestDetail } from "@mcode/contracts/pull-requests";
import { startTimeout } from "@mcode/shared/effect";
import { useEffect, useRef } from "react";
import { usePullRequestCodeStore, type PullRequestFilesLaneState } from "@/features/pull-requests/state/pullRequestCodeStore";
import { usePullRequestCommitsStore } from "@/features/pull-requests/state/pullRequestCommitsStore";
import {
  isPullRequestKeyShown,
  isSavedLaneStatus,
  usePullRequestDetailStore,
  type PullRequestDetailStoreState,
} from "@/features/pull-requests/state/pullRequestDetailStore";
import { usePullRequestStore } from "@/features/pull-requests/state/pullRequestStore";
import { usePullRequestViewedStore } from "@/features/pull-requests/state/pullRequestViewedStore";
import type { PullRequestTransport } from "@/transport/pull-requests";

/**
 * What the pane reads for the tabs behind Summary, named by the pull request, the GitHub viewer, and the All commits
 * comparison (its base and head). The pane starts these reads once per such key.
 */
interface PullRequestTabPrefetch {
  identityKey: string;
  viewerNodeId: string;
  /** Null when GitHub did not give the base or head commit. Code reads nothing without both, so neither does this. */
  baseOid: string | null;
  headOid: string | null;
}

/** The longest an idle browser may keep the start waiting, so a busy page still starts it. */
const IDLE_START_TIMEOUT_MS = 2_000;

function prefetchKey(target: PullRequestTabPrefetch): string {
  return JSON.stringify([target.viewerNodeId, target.identityKey, target.baseOid, target.headOid]);
}

function runWhenIdle(task: () => void): () => void {
  if (typeof requestIdleCallback === "function") {
    const handle = requestIdleCallback(task, { timeout: IDLE_START_TIMEOUT_MS });
    return () => cancelIdleCallback(handle);
  }
  return startTimeout(0, task);
}

/** A files lane nobody reads yet: never read, or showing a saved list whose live read has not started. */
function filesLaneNeedsRead(lane: PullRequestFilesLaneState): boolean {
  if (lane.operationId) return false;
  return lane.status === "saved-refreshing" || (lane.status === "idle" && lane.fetchedAt === null);
}

/** Summary's own Checks and Comments reads are running; the early reads wait behind them. */
function summaryIsReading(state: PullRequestDetailStoreState, identityKey: string): boolean {
  const lanes = state.entries[identityKey]?.lanes;
  return Boolean(lanes?.checks.operationId || lanes?.comments.operationId);
}

/** What the Timeline tab starts on mount when it has never loaded: its first page. */
function prefetchTimeline(identityKey: string, transport: PullRequestTransport | undefined): void {
  const entry = usePullRequestDetailStore.getState().entries[identityKey];
  if (!entry) return;
  const lane = entry.lanes.timelineInitial;
  // A saved first page is on screen already; the live page that replaces it is read here.
  if (lane.operationId || (lane.fetchedAt !== null && !isSavedLaneStatus(lane.status))) return;
  void usePullRequestDetailStore.getState().loadTimeline(identityKey, transport);
}

/**
 * What the Code tab starts on mount: the viewer's Viewed marks, which belong to the head whatever comparison is picked,
 * and the All commits file list, after which the Code store reads the open file's patch itself. A picked commit or Since
 * your last review makes Code wait for the commit list first, so the whole-pull-request list is not what it would read
 * and is not started.
 */
function prefetchCode(target: PullRequestTabPrefetch, transport: PullRequestTransport | undefined): void {
  const { identityKey, viewerNodeId, baseOid, headOid } = target;
  const identity = usePullRequestDetailStore.getState().entries[identityKey]?.identity;
  if (!identity || !baseOid || !headOid) return;
  // A copy, as Code keeps: the stores key by value, and the detail store's own object is replaced by every refresh.
  const snapshotIdentity = { ...identity };
  const viewed = usePullRequestViewedStore.getState();
  viewed.activate({ viewerNodeId, identity: snapshotIdentity, headOid });
  void viewed.load();
  if (usePullRequestCommitsStore.getState().selected[identityKey]) return;
  const code = usePullRequestCodeStore.getState();
  const snapshotKey = code.activateSnapshot(
    { viewerNodeId, identity: snapshotIdentity, baseOid, headOid, commitOid: null, sinceReview: false },
    transport,
  );
  const lane = usePullRequestCodeStore.getState().entries[snapshotKey]?.filesLane;
  if (lane && filesLaneNeedsRead(lane)) void code.loadFiles({ transport });
}

/**
 * While the viewer reads Summary, start the reads the Code and Timeline tabs would start on mount, so both open on
 * data already there: Code's file list for All commits (the open file's patch follows it), the Viewed marks, and
 * Timeline's first page. They go through the stores' own entry points, so a tab opened meanwhile joins them and one
 * opened later finds them done.
 *
 * The Timeline read starts once per pull request. The Code reads start once per pull request, viewer, and
 * base-and-head pair, not on every refresh that hands over an equal identity, and wait for the GitHub viewer, which
 * their stores key on; Timeline needs no viewer, so it does not wait for one. Both wait for Summary's own Checks and
 * Comments reads, so the first paint's reads go first. A pane that unmounts before the idle start cancels it.
 */
export function usePullRequestTabPrefetch(
  identityKey: string,
  detail: PullRequestDetail | null,
  transport: PullRequestTransport | undefined,
): void {
  const viewerNodeId = usePullRequestStore((state) =>
    state.viewer.status === "ready" ? state.viewer.viewer.providerNodeId : null,
  );
  const summaryReading = usePullRequestDetailStore((state) => summaryIsReading(state, identityKey));
  const startedTimeline = useRef<string | null>(null);
  const startedCode = useRef<string | null>(null);
  // A detail shown from a saved copy may name an old head, so reads that name the head wait for the live detail.
  const detailIsSaved = usePullRequestDetailStore((state) => {
    const status = state.entries[identityKey]?.lanes.detail.status;
    return status !== undefined && isSavedLaneStatus(status);
  });
  const loaded = detail !== null && !detailIsSaved;
  const baseOid = detail?.base.oid ?? null;
  const headOid = detail?.head.oid ?? null;

  useEffect(() => {
    if (!loaded || summaryReading || startedTimeline.current === identityKey) return;
    return runWhenIdle(() => {
      const state = usePullRequestDetailStore.getState();
      if (startedTimeline.current === identityKey || !isPullRequestKeyShown(state.surfaces, identityKey)) return;
      if (summaryIsReading(state, identityKey)) return;
      startedTimeline.current = identityKey;
      prefetchTimeline(identityKey, transport);
    });
  }, [identityKey, loaded, summaryReading, transport]);

  useEffect(() => {
    if (!loaded || !viewerNodeId || summaryReading) return;
    const target: PullRequestTabPrefetch = { identityKey, viewerNodeId, baseOid, headOid };
    const key = prefetchKey(target);
    if (startedCode.current === key) return;
    return runWhenIdle(() => {
      const state = usePullRequestDetailStore.getState();
      if (startedCode.current === key || !isPullRequestKeyShown(state.surfaces, identityKey)) return;
      if (summaryIsReading(state, identityKey)) return;
      startedCode.current = key;
      prefetchCode(target, transport);
    });
  }, [baseOid, headOid, identityKey, loaded, summaryReading, transport, viewerNodeId]);
}
