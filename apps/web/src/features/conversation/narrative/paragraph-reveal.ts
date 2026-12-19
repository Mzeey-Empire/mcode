import { useEffect, useSyncExternalStore } from "react";

/** Gap between revealed blocks while the answer keeps up. */
export const REVEAL_STEP_MS = 160;
/** The longest a backlog may take to drain, so a long answer shortens the step instead of trailing what was delivered. */
export const REVEAL_DRAIN_MS = 1200;
/** The shortest gap between two blocks, however large the backlog, so each still reads as its own entrance. */
export const REVEAL_MIN_STEP_MS = 40;
/** How long a revealed block takes to enter. The `animate-block-reveal` utility in index.css has the same duration. */
export const ENTRANCE_MS = 240;
/** Progress nobody has advanced for this long was abandoned: its row went away mid-reveal and nothing is revealing. */
const ABANDONED_MS = 1000;
/** How long a thread may have no mounted row before it counts as left; rows of one turn replacing each other fit inside. */
const DEPARTURE_MS = 100;

/**
 * What one response has revealed, kept under its response key so the row that replaces a live row carries on
 * from the same blocks, at the same pace, and never shows one again.
 */
export interface BlockProgress {
  /** The prefix of the response that the shown blocks cover. */
  readonly text: string;
  /** When each shown block began its entrance, oldest first; 0 for a block shown without one. Its length is how many blocks are shown. */
  readonly enteredAt: readonly number[];
  /** The gap between blocks the reveal is keeping. */
  readonly stepMs: number;
  /** Whether every block the row was given is shown. */
  readonly complete: boolean;
}

interface ThreadReveals {
  /** Progress by response key. An answer's key is its response key, which its live row and its persisted message share. */
  readonly progress: ReadonlyMap<string, BlockProgress & { readonly updatedAt: number }>;
  /** Counts finishes, so a row that sees a new value shows everything at once. */
  readonly epoch: number;
  /** A row in this thread saw text arrive live, so this client is watching it. */
  readonly watched: boolean;
  /** Mounted rows reading this thread's reveals. */
  readonly observers: number;
  /**
   * The response keys that already existed when the thread was opened, which is what its text rows were mounted
   * with: text under one of them is history, however soon after opening a row mounts. A key outside the set is a
   * response that began after. Undefined until the view that opened the thread says, and then no row's text counts as new.
   */
  readonly openKeys: ReadonlySet<string> | undefined;
}

const NONE: ThreadReveals = { progress: new Map(), epoch: 0, watched: false, observers: 0, openKeys: undefined };
const threads = new Map<string, ThreadReveals>();
const departures = new Map<string, number>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function update(threadId: string, change: (current: ThreadReveals) => ThreadReveals): void {
  const current = threads.get(threadId) ?? NONE;
  const next = change(current);
  if (next === current) return;
  threads.set(threadId, next);
  for (const listener of listeners) listener();
}

/**
 * The gap before the next block when `remaining` blocks are still hidden: the usual step, shortened so the whole
 * backlog drains within the drain bound, and never below the floor.
 */
export function revealStepMs(remaining: number): number {
  return Math.min(REVEAL_STEP_MS, Math.max(REVEAL_MIN_STEP_MS, REVEAL_DRAIN_MS / Math.max(1, remaining)));
}

/** Whether the shown prefix is all of `content`, apart from trailing whitespace. */
function showsAll(progress: BlockProgress | undefined, content: string): boolean {
  return progress !== undefined && content.startsWith(progress.text) && content.slice(progress.text.length).trim() === "";
}

/**
 * What the reveal under `key` already showed of `content`, so a row that remounts mid-reveal (streaming row,
 * persisted row) picks up where the last one stopped, at the pace it had.
 */
export function resumeBlockReveal(threadId: string, key: string, content: string): BlockProgress | undefined {
  const progress = threads.get(threadId)?.progress.get(key);
  return progress && progress.enteredAt.length > 0 && content.startsWith(progress.text) ? progress : undefined;
}

/** Records how far the reveal under `key` got. */
export function trackBlockProgress(threadId: string, key: string, progress: BlockProgress): void {
  update(threadId, (current) => {
    const last = current.progress.get(key);
    // The last block's start time counts: ending its entrance changes the record without changing how much is shown.
    if (last && last.text === progress.text && last.complete === progress.complete && last.stepMs === progress.stepMs && last.enteredAt.length === progress.enteredAt.length && last.enteredAt.at(-1) === progress.enteredAt.at(-1)) return current;
    return { ...current, progress: new Map(current.progress).set(key, { ...progress, updatedAt: Date.now() }) };
  });
}

/** Makes every row of the thread show its full text at once and drops the reveals that were still going. */
export function finishParagraphReveals(threadId: string): void {
  update(threadId, (current) => {
    const going = [...current.progress].filter(([, progress]) => !progress.complete);
    if (going.length === 0) return current;
    const progress = new Map(current.progress);
    for (const [key] of going) progress.delete(key);
    return { ...current, progress, epoch: current.epoch + 1 };
  });
}

// Observer counts change no hook's snapshot, so they skip the listeners that every mounted row has.
function countObserver(threadId: string, change: 1 | -1): void {
  const current = threads.get(threadId) ?? NONE;
  // The first observer of a visit starts it over: what existed when an earlier visit opened the thread is not what exists now.
  const reopened = current.observers === 0 && change === 1;
  threads.set(threadId, { ...current, observers: current.observers + change, openKeys: reopened ? undefined : current.openKeys });
}

/**
 * Records which responses of the thread exist as it opens, so text under any other key counts as arriving. Only the
 * first call of a visit counts: the thread is open once, and a later call would take responses that began since for history.
 */
export function recordOpenParagraphResponses(threadId: string, keys: Iterable<string>): void {
  const current = threads.get(threadId) ?? NONE;
  if (current.openKeys === undefined) threads.set(threadId, { ...current, openKeys: new Set(keys) });
}

/** Registers a mounted row; the returned function unregisters it. Leaving the thread empty ends its reveals and watching. */
export function observeParagraphThread(threadId: string): () => void {
  window.clearTimeout(departures.get(threadId));
  countObserver(threadId, 1);
  return () => {
    countObserver(threadId, -1);
    if (threads.get(threadId)?.observers !== 0) return;
    departures.set(threadId, window.setTimeout(() => {
      departures.delete(threadId);
      if (threads.get(threadId)?.observers === 0) threads.delete(threadId);
    }, DEPARTURE_MS));
  };
}

/**
 * Keeps a thread on screen while the calling component is mounted. The conversation view holds it for its whole
 * time on a thread, so a first answer that arrives before any text row exists still counts as arriving, not as history.
 */
export function useObserveParagraphThread(threadId: string | null | undefined): void {
  useEffect(() => (threadId ? observeParagraphThread(threadId) : undefined), [threadId]);
}

/** Whether `key` names a response that began after `thread` was opened. */
function beganAfterOpen(thread: ThreadReveals, key: string): boolean {
  return thread.observers > 0 && thread.openKeys !== undefined && !thread.openKeys.has(key);
}

/**
 * Whether `content` is text this client is watching arrive, and no row with this key showed all of it yet: the
 * thread is watched, or the response began after the thread was opened. The second covers an answer whose text,
 * saved message and completion all landed before any live row rendered, so nothing marked the thread watched.
 */
export function isParagraphArrival(threadId: string | undefined, key: string, content: string): boolean {
  const thread = threadId ? threads.get(threadId) : undefined;
  // A response with no key cannot be told from history, so it never counts as having begun after the thread opened.
  return Boolean(thread && (thread.watched || (key !== "" && beganAfterOpen(thread, key))) && !showsAll(thread.progress.get(key), content));
}

/** Whether `content` would start a reveal: it is arriving and has something to show. */
export function startsParagraphReveal(threadId: string, key: string, content: string): boolean {
  return content.trim() !== "" && isParagraphArrival(threadId, key, content);
}

/**
 * Whether `key` names a response that began after its thread was opened, so a live row mounting with its text holds
 * what just arrived, not what was there when the thread was opened or reloaded.
 */
export function isNewParagraphResponse(threadId: string, key: string): boolean {
  const thread = threads.get(threadId);
  return thread !== undefined && beganAfterOpen(thread, key);
}

/** Whether a row in this thread saw text arrive live while it was mounted. */
export function isParagraphThreadWatched(threadId: string): boolean {
  return threads.get(threadId)?.watched ?? false;
}

/** Records that text arrived live in this thread while a row was mounted to see it. */
export function markParagraphThreadWatched(threadId: string): void {
  update(threadId, (current) => (current.watched ? current : { ...current, watched: true }));
}

/** Re-renders when the thread's reveals are finished at once. */
export function useParagraphRevealEpoch(threadId: string | undefined): number {
  return useSyncExternalStore(subscribe, () => (threadId ? threads.get(threadId)?.epoch ?? 0 : 0));
}

/** Whether `content` is text this client is watching arrive under `key`. */
export function useParagraphArrival(threadId: string | undefined, key: string, content: string): boolean {
  return useSyncExternalStore(subscribe, () => isParagraphArrival(threadId, key, content));
}

/** Whether the last block shown is still partway through its entrance. */
function isEntering(progress: BlockProgress, now: number): boolean {
  const enteredAt = progress.enteredAt.at(-1) ?? 0;
  return enteredAt !== 0 && now - enteredAt < ENTRANCE_MS;
}

/**
 * Whether the reveal under `key` is still going: it has blocks to show, or its last block is still entering, and it
 * was advanced a moment ago. A row that replaces this one while the last entrance runs carries it on, so the
 * replacement is not a cut to plain text.
 */
export function useParagraphRevealing(threadId: string, key: string, content: string): boolean {
  return useSyncExternalStore(subscribe, () => {
    const progress = threads.get(threadId)?.progress.get(key);
    if (progress === undefined || !content.startsWith(progress.text)) return false;
    const now = Date.now();
    return (!progress.complete || isEntering(progress, now)) && now - progress.updatedAt < ABANDONED_MS;
  });
}
