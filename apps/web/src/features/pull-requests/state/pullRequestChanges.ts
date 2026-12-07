import type { PullRequestChanged } from "@mcode/contracts/ws/channels";
import type { PullRequestIdentity } from "@mcode/contracts/pull-requests";
import type { PullRequestTransport } from "@/transport/pull-requests";
import { usePullRequestDetailStore, isPullRequestKeyShown, type PullRequestDetailLane } from "./pullRequestDetailStore";
import { usePullRequestCodeStore } from "./pullRequestCodeStore";
import { usePullRequestViewedStore } from "./pullRequestViewedStore";
import { usePullRequestCommitsStore } from "./pullRequestCommitsStore";

type Change = PullRequestChanged;
type Lane = "detail" | "checks" | "comments" | "timelineInitial";
const pendingRefreshes = new Set<string>();

function matches(identity: PullRequestIdentity, event: Change): boolean {
  return identity.number === event.number && identity.owner.toLowerCase() === event.owner.toLowerCase()
    && identity.repository.toLowerCase() === event.repository.toLowerCase();
}

function laneLoading(key: string, lane: Lane): boolean {
  const entry = usePullRequestDetailStore.getState().entries[key];
  if (!entry) return false;
  const lanes: PullRequestDetailLane[] = lane === "timelineInitial"
    ? ["timelineInitial", "timelineOlder", "timelineNewer"] : [lane];
  return lanes.some((name) => entry.lanes[name].operationId !== null);
}

function refreshLane(key: string, lane: Lane, transport?: PullRequestTransport): void {
  const store = usePullRequestDetailStore.getState();
  if (!store.entries[key] || !isPullRequestKeyShown(store.surfaces, key)) return;
  if (laneLoading(key, lane)) {
    const pendingKey = JSON.stringify([key, lane]);
    if (pendingRefreshes.has(pendingKey)) return;
    pendingRefreshes.add(pendingKey);
    const unsubscribe = usePullRequestDetailStore.subscribe(() => {
      if (laneLoading(key, lane)) return;
      unsubscribe();
      pendingRefreshes.delete(pendingKey);
      // Completion updates the store synchronously; the follow-up starts after that response finishes.
      queueMicrotask(() => refreshLane(key, lane, transport));
    });
    return;
  }
  if (lane === "detail") void store.loadDetail(key, transport);
  if (lane === "checks") void store.loadChecks(key, { transport });
  if (lane === "comments") void store.loadComments(key, { transport });
  if (lane === "timelineInitial") void store.loadTimeline(key, transport);
}

function resetHead(event: Change, transport?: PullRequestTransport): void {
    const identities = new Map<string, PullRequestIdentity>();
    for (const entry of Object.values(usePullRequestCodeStore.getState().entries)) {
      if (matches(entry.identity, event)) identities.set(entry.identityKey, entry.identity);
    }
    for (const identity of identities.values()) void usePullRequestCodeStore.getState().invalidateAfterMutation(identity, transport);
    const viewed = usePullRequestViewedStore.getState();
    if (viewed.scope && matches(viewed.scope.identity, event)) viewed.reset();
    const commits = usePullRequestCommitsStore.getState();
    if (commits.scope && matches(commits.scope.identity, event)) commits.reset();
}

function refreshChangedLanes(key: string, event: Change, transport?: PullRequestTransport): void {
  const entry = usePullRequestDetailStore.getState().entries[key];
  if (!entry) return;
  for (const kind of new Set(event.changed)) {
    if (kind === "head") continue;
    const lane = kind === "timeline" ? "timelineInitial" : kind;
    if (entry.lanes[lane].fetchedAt !== null || laneLoading(key, lane)) refreshLane(key, lane, transport);
  }
}

/** Refresh observed, loaded lanes once per identity shared by both detail surfaces. */
export function applyPullRequestChange(event: Change, transport?: PullRequestTransport): void {
  if (event.changed.includes("head")) resetHead(event, transport);
  const state = usePullRequestDetailStore.getState();
  for (const [key, entry] of Object.entries(state.entries)) {
    if (!matches(entry.identity, event) || !isPullRequestKeyShown(state.surfaces, key)) continue;
    refreshChangedLanes(key, event, transport);
  }
}
