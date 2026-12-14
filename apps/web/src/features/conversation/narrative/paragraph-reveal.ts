import { useSyncExternalStore } from "react";

/** Gap between revealed paragraphs. */
const REVEAL_STEP_MS = 120;
/** The longest one jump's reveal may take, so long answers shorten the step. */
const REVEAL_CAP_MS = 1200;
/** A reveal nobody has advanced for this long was abandoned, such as by leaving the thread, and is not continued. */
const ABANDONED_MS = 1000;

interface Reveal {
  /** Text the reveal has shown so far. */
  readonly text: string;
  readonly updatedAt: number;
}

interface ThreadReveals {
  readonly reveals: readonly Reveal[];
  /** Counts finishes, so a row that sees a new value shows everything at once. */
  readonly epoch: number;
  /** A row in this thread saw text arrive live, so this client is watching it. */
  readonly watched: boolean;
  /** Mounted rows reading this thread's reveals. */
  readonly observers: number;
  /** When the last of them unmounted. */
  readonly leftAt: number;
}

const NONE: ThreadReveals = { reveals: [], epoch: 0, watched: false, observers: 0, leftAt: -Infinity };
const threads = new Map<string, ThreadReveals>();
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

/** The delay between paragraph steps for a jump that still has `steps` paragraphs to show. */
export function revealStepMs(steps: number): number {
  return Math.min(REVEAL_STEP_MS, REVEAL_CAP_MS / Math.max(1, steps));
}

/**
 * Text a reveal in this thread already showed that `content` continues, so a row that remounts
 * mid-reveal (streaming row, persisted row) picks up where the last one stopped.
 */
export function resumeParagraphReveal(threadId: string, content: string): string | undefined {
  const now = Date.now();
  let resumed: string | undefined;
  for (const { text, updatedAt } of threads.get(threadId)?.reveals ?? NONE.reveals) {
    if (now - updatedAt < ABANDONED_MS && content.startsWith(text) && text.length > (resumed?.length ?? 0)) resumed = text;
  }
  return resumed;
}

/** Moves a reveal from the text it had shown to the text it shows now; `undefined` ends it. */
export function trackParagraphReveal(threadId: string, previous: string | undefined, next: string | undefined): void {
  update(threadId, (current) => {
    const reveals = current.reveals.filter(({ text }) => text !== previous);
    if (next !== undefined) reveals.push({ text: next, updatedAt: Date.now() });
    return { ...current, reveals };
  });
}

/** Makes every row of the thread show its full text at once and ends the thread's reveals. */
export function finishParagraphReveals(threadId: string): void {
  update(threadId, (current) => ({ ...current, reveals: [], epoch: current.epoch + 1 }));
}

/** Registers a mounted row; the returned function unregisters it. */
export function observeParagraphThread(threadId: string): () => void {
  update(threadId, (current) => ({ ...current, observers: current.observers + 1 }));
  return () => update(threadId, (current) => ({ ...current, observers: current.observers - 1, leftAt: current.observers === 1 ? Date.now() : current.leftAt }));
}

/**
 * Whether this client is watching the thread's live text. Leaving the thread ends it, so history opened later
 * mounts settled; the short grace covers the rows of one turn replacing each other.
 */
export function isParagraphThreadWatched(threadId: string | undefined): boolean {
  const thread = threadId ? threads.get(threadId) : undefined;
  return Boolean(thread?.watched && (thread.observers > 0 || Date.now() - thread.leftAt < ABANDONED_MS));
}

/** Records that text arrived live in this thread while a row was mounted to see it. */
export function markParagraphThreadWatched(threadId: string): void {
  update(threadId, (current) => (current.watched ? current : { ...current, watched: true }));
}

/** Re-renders when the thread's reveals are finished at once. */
export function useParagraphRevealEpoch(threadId: string | undefined): number {
  return useSyncExternalStore(subscribe, () => (threadId ? threads.get(threadId)?.epoch ?? 0 : 0));
}

/** Whether a row in the thread has seen text arrive live. */
export function useParagraphThreadWatched(threadId: string | undefined): boolean {
  return useSyncExternalStore(subscribe, () => isParagraphThreadWatched(threadId));
}

/** Whether a reveal in the thread is still showing a prefix of `content`. */
export function useParagraphRevealing(threadId: string, content: string): boolean {
  return useSyncExternalStore(subscribe, () => resumeParagraphReveal(threadId, content) !== undefined);
}
