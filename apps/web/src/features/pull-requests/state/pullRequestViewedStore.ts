import type {
  PullRequestError,
  PullRequestIdentity,
  PullRequestMutationError,
  PullRequestMutationExpected,
} from "@mcode/contracts/pull-requests";
import { create } from "zustand";
import {
  getPullRequestCommitTransport,
  type PullRequestCommitTransport,
} from "@/transport/pull-request-commits";

/** Which head's Viewed marks the Code tab is showing. */
export interface ActivatePullRequestViewedInput {
  viewerNodeId: string;
  identity: PullRequestIdentity;
  headOid: string;
}

/** What one Viewed click needs to reach GitHub. */
export interface SetPullRequestViewedInput {
  path: string;
  viewed: boolean;
  /** The pull request snapshot the viewer is looking at; GitHub rejects the write if it moved. */
  expected: PullRequestMutationExpected;
}

/** Why a Viewed write did not reach GitHub. The mark is back where it was. */
export type PullRequestViewedWriteError = Pick<PullRequestMutationError, "code" | "message">;

/**
 * The viewer's Viewed marks for one pull request head, read from GitHub and written back optimistically.
 *
 * This is deliberately not a {@link usePullRequestMutationStore} effect: a Viewed click is the viewer's own
 * bookkeeping, and a finished write there would invalidate every cached read, including the open diff.
 */
export interface PullRequestViewedState {
  scope: { key: string; identity: PullRequestIdentity; headOid: string } | null;
  /** Paths currently shown as Viewed. */
  viewed: Record<string, true>;
  /** Every page of GitHub's marks has been read. Until then the progress count is partial. */
  loaded: boolean;
  readError: PullRequestError | null;
  /** Paths with a write in flight; the checkbox is disabled for them so clicks cannot interleave. */
  pending: Record<string, true>;
  /** The last failed write per path, shown until the next attempt. */
  writeErrors: Record<string, PullRequestViewedWriteError>;
  activate: (input: ActivatePullRequestViewedInput) => void;
  /**
   * Read every page of the viewer's marks. A call made while a read of the same head is running joins it, and one
   * made within {@link PULL_REQUEST_VIEWED_READ_REUSE_MS} of a complete read reuses it. Safe to call again after
   * a failure.
   */
  load: (transport?: PullRequestCommitTransport) => Promise<void>;
  /** Mark or unmark one file. Resolves true only when GitHub confirmed the new state. */
  setViewed: (input: SetPullRequestViewedInput, transport?: PullRequestCommitTransport) => Promise<boolean>;
  reset: () => void;
}

interface ViewedRead {
  key: string;
  generation: number;
}

let operationSequence = 0;
let readGeneration = 0;
/** Paths this session already wrote for the active scope; a read that started earlier must not undo them. */
let touchedPaths = new Set<string>();
/** The read now running for a scope, so a second caller joins it instead of sending the same requests again. */
let runningRead: { key: string; done: Promise<void> } | null = null;
/** The last read of a scope that reached every page, so a caller shortly after it reuses the marks it left. */
let completedRead: { key: string; at: number } | null = null;

/**
 * How long a finished read answers later callers. The Summary tab reads the marks early for the Code tab, which
 * reads them again when it opens; the same window as the server's pull request cache keeps that second read from
 * reaching GitHub, while a Code tab opened minutes later still sees marks set on GitHub in the meantime.
 */
export const PULL_REQUEST_VIEWED_READ_REUSE_MS = 30_000;

function nextOperationId(): string {
  operationSequence += 1;
  return `pr-viewed-${Date.now().toString(36)}-${operationSequence.toString(36)}`;
}

function scopeKey(input: ActivatePullRequestViewedInput): string {
  return JSON.stringify([
    input.viewerNodeId,
    input.identity.provider,
    input.identity.repositoryNodeId,
    input.identity.number,
    input.headOid,
  ]);
}

function ownsRead(read: ViewedRead): boolean {
  const state = usePullRequestViewedStore.getState();
  return state.scope?.key === read.key && readGeneration === read.generation;
}

function mergeReadPaths(paths: readonly string[]): void {
  const state = usePullRequestViewedStore.getState();
  const viewed = { ...state.viewed };
  for (const path of paths) {
    if (!touchedPaths.has(path)) viewed[path] = true;
  }
  usePullRequestViewedStore.setState({ viewed });
}

async function readAllPages(read: ViewedRead, transport: PullRequestCommitTransport): Promise<void> {
  const scope = usePullRequestViewedStore.getState().scope;
  if (!scope) return;
  const seen = new Set<string>();
  let cursor: string | undefined;
  while (true) {
    const result = await transport.viewedFiles({
      operationId: nextOperationId(),
      identity: scope.identity,
      headOid: scope.headOid,
      ...(cursor ? { cursor } : {}),
    });
    if (!ownsRead(read)) return;
    if (!result.ok) {
      usePullRequestViewedStore.setState({ readError: result.error });
      return;
    }
    if (result.headOid !== scope.headOid) {
      usePullRequestViewedStore.setState({
        readError: { code: "conflict", message: "The pull request changed while Viewed marks were loading." },
      });
      return;
    }
    mergeReadPaths(result.paths);
    if (!result.nextCursor || seen.has(result.nextCursor)) break;
    seen.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  usePullRequestViewedStore.setState({ loaded: true, readError: null });
  completedRead = { key: read.key, at: Date.now() };
}

function readFailure(error: unknown): PullRequestError {
  return {
    code: "remote_unavailable",
    message: error instanceof Error ? error.message.slice(0, 512) : "Viewed marks are unavailable.",
  };
}

function setPath(path: string, viewed: boolean): Record<string, true> {
  const next = { ...usePullRequestViewedStore.getState().viewed };
  if (viewed) next[path] = true;
  else delete next[path];
  return next;
}

function clearPending(path: string): Record<string, true> {
  const pending = { ...usePullRequestViewedStore.getState().pending };
  delete pending[path];
  return pending;
}

function withoutError(path: string): PullRequestViewedState["writeErrors"] {
  const errors = { ...usePullRequestViewedStore.getState().writeErrors };
  delete errors[path];
  return errors;
}

function rollBack(scopeKeyAtStart: string, path: string, previous: boolean, error: PullRequestViewedWriteError): void {
  const state = usePullRequestViewedStore.getState();
  // A head change already replaced everything; there is nothing to roll back into.
  if (state.scope?.key !== scopeKeyAtStart) return;
  // The write did not land, so the next read may report this path again.
  touchedPaths.delete(path);
  usePullRequestViewedStore.setState({
    viewed: setPath(path, previous),
    pending: clearPending(path),
    writeErrors: { ...state.writeErrors, [path]: error },
  });
}

function settleWrite(scopeKeyAtStart: string, path: string): void {
  const state = usePullRequestViewedStore.getState();
  if (state.scope?.key !== scopeKeyAtStart) return;
  usePullRequestViewedStore.setState({ pending: clearPending(path), writeErrors: withoutError(path) });
}

async function writeViewed(
  scope: NonNullable<PullRequestViewedState["scope"]>,
  input: SetPullRequestViewedInput,
  transport: PullRequestCommitTransport,
): Promise<PullRequestViewedWriteError | null> {
  try {
    const result = await transport.setFileViewed({
      identity: scope.identity,
      idempotencyKey: crypto.randomUUID(),
      expected: input.expected,
      path: input.path,
      viewed: input.viewed,
    });
    if (!result.ok) return { code: result.error.code, message: result.error.message };
    // The server echoes the state it saved; anything else is not what the viewer asked for.
    if (result.viewed !== input.viewed || result.path !== input.path) {
      return { code: "conflict", message: "GitHub saved a different Viewed state than the one requested." };
    }
    return null;
  } catch (error) {
    return { code: "remote_unavailable", message: readFailure(error).message };
  }
}

const EMPTY = {
  viewed: {},
  loaded: false,
  readError: null,
  pending: {},
  writeErrors: {},
};

/** Viewed marks for the pull request head the Code tab is showing. */
export const usePullRequestViewedStore = create<PullRequestViewedState>((set, get) => ({
  scope: null,
  ...EMPTY,

  activate: (input) => {
    const key = scopeKey(input);
    if (get().scope?.key === key) return;
    readGeneration += 1;
    touchedPaths = new Set();
    // The read of the scope left no longer owns its result, so it cannot be joined.
    runningRead = null;
    completedRead = null;
    set({ scope: { key, identity: input.identity, headOid: input.headOid }, ...EMPTY });
  },

  load: (transportOverride) => {
    const scope = get().scope;
    if (!scope) return Promise.resolve();
    if (runningRead?.key === scope.key) return runningRead.done;
    if (completedRead?.key === scope.key && Date.now() - completedRead.at < PULL_REQUEST_VIEWED_READ_REUSE_MS) {
      return Promise.resolve();
    }
    readGeneration += 1;
    const read = { key: scope.key, generation: readGeneration };
    const done = readAllPages(read, transportOverride ?? getPullRequestCommitTransport())
      .catch((error: unknown) => {
        if (ownsRead(read)) set({ readError: readFailure(error) });
      })
      .finally(() => {
        if (runningRead?.done === done) runningRead = null;
      });
    runningRead = { key: scope.key, done };
    return done;
  },

  setViewed: async (input, transportOverride) => {
    const scope = get().scope;
    if (!scope || get().pending[input.path]) return false;
    const previous = Boolean(get().viewed[input.path]);
    touchedPaths.add(input.path);
    set({
      viewed: setPath(input.path, input.viewed),
      pending: { ...get().pending, [input.path]: true },
      writeErrors: withoutError(input.path),
    });
    const failure = await writeViewed(scope, input, transportOverride ?? getPullRequestCommitTransport());
    if (failure) {
      rollBack(scope.key, input.path, previous, failure);
      return false;
    }
    settleWrite(scope.key, input.path);
    return true;
  },

  reset: () => {
    readGeneration += 1;
    touchedPaths = new Set();
    runningRead = null;
    completedRead = null;
    set({ scope: null, ...EMPTY });
  },
}));
