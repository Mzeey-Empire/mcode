import type {
  PullRequestCommit,
  PullRequestCommitsResult,
  PullRequestError,
  PullRequestIdentity,
} from "@mcode/contracts/pull-requests";
import { PULL_REQUEST_COMMIT_PAGE_DEFAULT_LIMIT } from "@mcode/contracts/pull-requests";
import { create } from "zustand";
import {
  getPullRequestCommitTransport,
  type PullRequestCommitTransport,
} from "@/transport/pull-request-commits";

/** Most commits the picker keeps in memory; the server stops paging at about the same bound. */
export const PULL_REQUEST_COMMITS_MAX_LOADED = 300;

/** Status of the commit list's single read lane. */
export type PullRequestCommitsStatus = "idle" | "loading" | "ready" | "error";

/** Which head's commits the picker is listing. */
export interface ActivatePullRequestCommitsInput {
  viewerNodeId: string;
  identity: PullRequestIdentity;
  headOid: string;
}

/** Commit list for one pull request head, plus the comparison each pull request has picked. */
export interface PullRequestCommitsState {
  /** The viewer, identity, and head the loaded commits belong to; null before the first activation. */
  scope: { key: string; identity: PullRequestIdentity; headOid: string } | null;
  /** Commits newest first. */
  commits: PullRequestCommit[];
  status: PullRequestCommitsStatus;
  error: PullRequestError | null;
  nextCursor: string | null;
  operationId: string | null;
  generation: number;
  /** True once every page is loaded, or the in-memory bound is reached. */
  complete: boolean;
  /** The picked commit per pull request identity key. Absent or null means All commits. */
  selected: Record<string, string | null>;
  /** Point the list at one head. A different head drops the loaded commits and any read in flight. */
  activate: (input: ActivatePullRequestCommitsInput) => void;
  /** Load the next page, or the first one. Resolves when that page has settled. */
  loadMore: (transport?: PullRequestCommitTransport) => Promise<void>;
  /** Load every remaining page, so a search covers commits beyond the first screen. */
  loadAll: (transport?: PullRequestCommitTransport) => Promise<void>;
  /** Pick one commit, or null for All commits. */
  select: (identityKey: string, commitOid: string | null) => void;
  reset: () => void;
}

let operationSequence = 0;
let pending: Promise<void> | null = null;

function nextOperationId(): string {
  operationSequence += 1;
  return `pr-commits-${Date.now().toString(36)}-${operationSequence.toString(36)}`;
}

function scopeKey(input: ActivatePullRequestCommitsInput): string {
  return JSON.stringify([
    input.viewerNodeId,
    input.identity.provider,
    input.identity.repositoryNodeId,
    input.identity.number,
    input.headOid,
  ]);
}

function failure(error: unknown): PullRequestError {
  return {
    code: "remote_unavailable",
    message:
      error instanceof Error ? error.message.slice(0, 512) : "The pull request's commits are unavailable.",
  };
}

interface StartedPage {
  key: string;
  operationId: string;
  generation: number;
  cursor: string | null;
}

function beginPage(): StartedPage | null {
  const state = usePullRequestCommitsStore.getState();
  if (!state.scope || state.operationId || state.complete) return null;
  const started = {
    key: state.scope.key,
    operationId: nextOperationId(),
    generation: state.generation + 1,
    cursor: state.nextCursor,
  };
  usePullRequestCommitsStore.setState({
    status: "loading",
    error: null,
    operationId: started.operationId,
    generation: started.generation,
  });
  return started;
}

/** A response paints only while the list still belongs to the head, operation, and generation that asked. */
function ownsPage(started: StartedPage): boolean {
  const state = usePullRequestCommitsStore.getState();
  return (
    state.scope?.key === started.key &&
    state.operationId === started.operationId &&
    state.generation === started.generation
  );
}

function failPage(started: StartedPage, error: PullRequestError): void {
  if (!ownsPage(started)) return;
  usePullRequestCommitsStore.setState({ status: "error", error, operationId: null });
}

function commitPage(started: StartedPage, result: Extract<PullRequestCommitsResult, { ok: true }>): void {
  const state = usePullRequestCommitsStore.getState();
  if (!state.scope) return;
  if (result.headOid !== state.scope.headOid) {
    return failPage(started, {
      code: "conflict",
      message: "The pull request changed while its commits were loading.",
    });
  }
  const known = new Set(state.commits.map((commit) => commit.oid));
  const merged = [...state.commits, ...result.items.filter((commit) => !known.has(commit.oid))].slice(
    0,
    PULL_REQUEST_COMMITS_MAX_LOADED,
  );
  const bounded = merged.length >= PULL_REQUEST_COMMITS_MAX_LOADED;
  usePullRequestCommitsStore.setState({
    commits: merged,
    status: "ready",
    error: null,
    operationId: null,
    nextCursor: bounded ? null : result.nextCursor,
    complete: bounded || result.nextCursor === null,
  });
}

async function runPage(started: StartedPage, transport: PullRequestCommitTransport): Promise<void> {
  const scope = usePullRequestCommitsStore.getState().scope;
  if (!scope) return;
  try {
    const result = await transport.commits({
      operationId: started.operationId,
      identity: scope.identity,
      headOid: scope.headOid,
      limit: PULL_REQUEST_COMMIT_PAGE_DEFAULT_LIMIT,
      ...(started.cursor ? { cursor: started.cursor } : {}),
    });
    if (!ownsPage(started)) return;
    if (!result.ok) return failPage(started, result.error);
    commitPage(started, result);
  } catch (error) {
    failPage(started, failure(error));
  }
}

const EMPTY_LIST = {
  commits: [],
  status: "idle" as const,
  error: null,
  nextCursor: null,
  operationId: null,
  complete: false,
};

/** Commit list for the Code tab's comparison picker, and the comparison each pull request has picked. */
export const usePullRequestCommitsStore = create<PullRequestCommitsState>((set, get) => ({
  scope: null,
  ...EMPTY_LIST,
  generation: 0,
  selected: {},

  activate: (input) => {
    const key = scopeKey(input);
    if (get().scope?.key === key) return;
    pending = null;
    set({
      scope: { key, identity: input.identity, headOid: input.headOid },
      ...EMPTY_LIST,
      // A new generation orphans any page still in flight for the previous head.
      generation: get().generation + 1,
    });
  },

  loadMore: (transportOverride) => {
    if (get().operationId) return pending ?? Promise.resolve();
    const started = beginPage();
    if (!started) return Promise.resolve();
    const promise = runPage(started, transportOverride ?? getPullRequestCommitTransport());
    pending = promise;
    void promise.finally(() => {
      if (pending === promise) pending = null;
    });
    return promise;
  },

  loadAll: async (transportOverride) => {
    const seen = new Set<string>();
    while (get().scope && !get().complete) {
      const cursor = get().nextCursor;
      if (cursor) {
        if (seen.has(cursor)) return;
        seen.add(cursor);
      }
      const before = get().scope?.key;
      await get().loadMore(transportOverride);
      // A failed page or a head change ends the sweep; the picker offers a retry through loadMore.
      if (get().status === "error" || get().scope?.key !== before) return;
    }
  },

  select: (identityKey, commitOid) =>
    set((state) => ({ selected: { ...state.selected, [identityKey]: commitOid } })),

  reset: () => {
    pending = null;
    set({ scope: null, ...EMPTY_LIST, generation: get().generation + 1, selected: {} });
  },
}));

/** Keep the commits whose subject contains the query, or whose full or abbreviated SHA starts with it. */
export function matchPullRequestCommits(
  commits: readonly PullRequestCommit[],
  query: string,
): PullRequestCommit[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...commits];
  return commits.filter(
    (commit) =>
      commit.subject.toLowerCase().includes(needle) ||
      commit.oid.toLowerCase().startsWith(needle) ||
      commit.abbreviatedOid.toLowerCase().startsWith(needle),
  );
}
