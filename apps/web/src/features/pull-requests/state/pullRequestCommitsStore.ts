import type {
  PullRequestCommit,
  PullRequestCommitsResult,
  PullRequestError,
  PullRequestIdentity,
  PullRequestSinceReviewResult,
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

/** The comparison a pull request's Code tab has picked, when it is not All commits. */
export type PullRequestComparisonChoice =
  | { readonly kind: "commit"; readonly oid: string }
  | { readonly kind: "since_review" };

/** The reviewed commit and what came after it, for a viewer who has something to review since. */
export type PullRequestSinceReviewBaseline = NonNullable<
  Extract<PullRequestSinceReviewResult, { ok: true }>["baseline"]
>;

/**
 * Whether Since your last review applies to this head. `available` means GitHub reports a submitted review whose
 * commit is still an ancestor of the head with later commits. `none` is GitHub's answer that there is nothing to
 * review since, and `error` is no answer at all, so the two never share a state: the first retires the option,
 * the second keeps a picked comparison and offers a retry. `idle` is only the time before the read is asked for.
 */
export type PullRequestSinceReviewState =
  | { readonly status: "idle" }
  | { readonly status: "loading"; readonly operationId: string }
  | { readonly status: "available"; readonly baseline: PullRequestSinceReviewBaseline }
  | { readonly status: "none" }
  | { readonly status: "error"; readonly error: PullRequestError };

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
  /**
   * True when the in-memory bound stopped the list while GitHub still had older commits. A commit missing from a
   * `complete` list that is not `truncated` is gone from the pull request; from a truncated one it may only be older.
   */
  truncated: boolean;
  /** Since your last review for the head the list points at. */
  sinceReview: PullRequestSinceReviewState;
  /** The picked comparison per pull request identity key. Absent means All commits. */
  selected: Record<string, PullRequestComparisonChoice>;
  /** Point the list at one head. A different head drops the loaded commits and any read in flight. */
  activate: (input: ActivatePullRequestCommitsInput) => void;
  /** Load the next page, or the first one. Resolves when that page has settled. */
  loadMore: (transport?: PullRequestCommitTransport) => Promise<void>;
  /** Load every remaining page, so a search covers commits beyond the first screen. */
  loadAll: (transport?: PullRequestCommitTransport) => Promise<void>;
  /** Read whether Since your last review applies to this head. A later call is a no-op unless the last read failed. */
  loadSinceReview: (transport?: PullRequestCommitTransport) => Promise<void>;
  /** Pick one commit, or null for All commits. */
  select: (identityKey: string, commitOid: string | null) => void;
  /** Pick Since your last review. */
  selectSinceReview: (identityKey: string) => void;
  reset: () => void;
}

let operationSequence = 0;
let pending: Promise<void> | null = null;
/**
 * Every cursor already read for the current list, so a page chain that loops back (A, B, A) is caught as well as a
 * page that repeats itself. It belongs to one walk from page 1 of one scope; see `forgetReadCursors`.
 */
const readCursors = new Set<string>();

/** Start the cursor memory over, because the list is being read from page 1 again or belongs to another scope. */
function forgetReadCursors(): void {
  readCursors.clear();
}

function nextOperationId(): string {
  operationSequence += 1;
  return `pr-commits-${Date.now().toString(36)}-${operationSequence.toString(36)}`;
}

/**
 * The key of the viewer, pull request, and head a commit list belongs to. A reader compares it with the store's
 * `scope.key` before it trusts the list, because the store holds one pull request's list at a time.
 */
export function pullRequestCommitsScopeKey(input: ActivatePullRequestCommitsInput): string {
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
  if (state.nextCursor === null) forgetReadCursors();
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

/** Record the cursor this page was read with, and say whether the page points back at one already read. */
function pointsBackAtReadCursor(started: StartedPage, nextCursor: string | null): boolean {
  if (started.cursor) readCursors.add(started.cursor);
  return nextCursor !== null && readCursors.has(nextCursor);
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
  const combined = [...state.commits, ...result.items.filter((commit) => !known.has(commit.oid))];
  const merged = combined.slice(0, PULL_REQUEST_COMMITS_MAX_LOADED);
  const bounded = merged.length >= PULL_REQUEST_COMMITS_MAX_LOADED;
  const endsList = bounded || result.nextCursor === null;
  const loopsBack = pointsBackAtReadCursor(started, result.nextCursor);
  // A cursor that comes back would page forever now that a picked commit pulls pages in by itself, whether the page
  // repeats itself or the chain loops (A, B, A). The server said another page exists, so the list is not finished:
  // ending it as `complete` would tell a picked commit that is still in the pull request that it is gone. It is a
  // failed read, which the list's error state and Retry answer.
  if (!endsList && loopsBack) {
    usePullRequestCommitsStore.setState({ commits: merged });
    return failPage(started, {
      code: "stale_cursor",
      message: "GitHub returned the same page of commits again, so the rest of the list could not be read.",
    });
  }
  usePullRequestCommitsStore.setState({
    commits: merged,
    status: "ready",
    error: null,
    operationId: null,
    nextCursor: endsList ? null : result.nextCursor,
    complete: endsList,
    truncated: bounded && (combined.length > merged.length || result.nextCursor !== null),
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

const EMPTY_SINCE_REVIEW: PullRequestSinceReviewState = { status: "idle" };

const EMPTY_LIST = {
  commits: [],
  status: "idle" as const,
  error: null,
  nextCursor: null,
  operationId: null,
  complete: false,
  truncated: false,
  sinceReview: EMPTY_SINCE_REVIEW,
};

/** A baseline paints only while the list still belongs to the head and read that asked for it. */
function ownsSinceReview(key: string, operationId: string): boolean {
  const state = usePullRequestCommitsStore.getState();
  return (
    state.scope?.key === key &&
    state.sinceReview.status === "loading" &&
    state.sinceReview.operationId === operationId
  );
}

async function runSinceReview(
  key: string,
  operationId: string,
  transport: PullRequestCommitTransport,
): Promise<void> {
  const scope = usePullRequestCommitsStore.getState().scope;
  if (!scope) return;
  const settle = (next: PullRequestSinceReviewState): void => {
    if (!ownsSinceReview(key, operationId)) return;
    usePullRequestCommitsStore.setState({ sinceReview: next });
  };
  try {
    const result = await transport.sinceReview({ operationId, identity: scope.identity, headOid: scope.headOid });
    if (!result.ok) return settle({ status: "error", error: result.error });
    if (result.headOid !== scope.headOid) {
      return settle({
        status: "error",
        error: { code: "conflict", message: "The pull request changed while its review baseline was loading." },
      });
    }
    settle(result.baseline ? { status: "available", baseline: result.baseline } : { status: "none" });
  } catch (error) {
    settle({ status: "error", error: failure(error) });
  }
}

/** Commit list for the Code tab's comparison picker, and the comparison each pull request has picked. */
export const usePullRequestCommitsStore = create<PullRequestCommitsState>((set, get) => ({
  scope: null,
  ...EMPTY_LIST,
  generation: 0,
  selected: {},

  activate: (input) => {
    const key = pullRequestCommitsScopeKey(input);
    if (get().scope?.key === key) return;
    pending = null;
    forgetReadCursors();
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
      if (get().status === "error" || get().scope?.key !== before) return;
    }
  },

  loadSinceReview: (transportOverride) => {
    const { scope, sinceReview } = get();
    if (!scope || (sinceReview.status !== "idle" && sinceReview.status !== "error")) return Promise.resolve();
    const operationId = nextOperationId();
    set({ sinceReview: { status: "loading", operationId } });
    return runSinceReview(scope.key, operationId, transportOverride ?? getPullRequestCommitTransport());
  },

  select: (identityKey, commitOid) =>
    set((state) => {
      const { [identityKey]: _previous, ...others } = state.selected;
      return { selected: commitOid ? { ...others, [identityKey]: { kind: "commit", oid: commitOid } } : others };
    }),

  selectSinceReview: (identityKey) =>
    set((state) => ({ selected: { ...state.selected, [identityKey]: { kind: "since_review" } } })),

  reset: () => {
    pending = null;
    forgetReadCursors();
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
