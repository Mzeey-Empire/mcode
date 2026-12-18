import { useSyncExternalStore } from "react";
import { blockEnds } from "./streaming-blocks";
import type { SentenceFade } from "./useSentenceFades";

/** Gap between revealed paragraphs. */
const REVEAL_STEP_MS = 120;
/**
 * The longest one jump's reveal may take, so long answers shorten the step. It bounds how far shown text trails
 * delivered text, which a replay or live transport reads as the answer still arriving after it has finished.
 */
export const REVEAL_CAP_MS = 500;
/** A reveal nobody has advanced for this long was abandoned and is not continued. */
const ABANDONED_MS = 1000;
/** How long a thread may have no mounted row before it counts as left; rows of one turn replacing each other fit inside. */
const DEPARTURE_MS = 100;
/** Rows that mount this soon after their thread came on screen belong to opening it, which can take a few render passes. */
const OPENING_MS = 500;

/** How far a reveal got, so a row that continues it keeps its text, schedule and fades. */
export interface ParagraphReveal {
  /** Text the reveal has shown so far. */
  readonly text: string;
  readonly paragraphIntervalMs: number;
  /** When the next paragraph is due. */
  readonly nextStepAt: number;
  /** Sentences still fading in. */
  readonly ranges: readonly SentenceFade[];
}

interface ThreadReveals {
  /**
   * Reveals in progress, by the key of the text they show. An answer's key is its response key, which its
   * live row and its persisted message share, so only the rows of one answer continue each other.
   */
  readonly reveals: ReadonlyMap<string, ParagraphReveal & { readonly updatedAt: number }>;
  /** The text live rows showed in full, by key. Only rows with that key write it, so an answer that was shown stays shown. */
  readonly shown: ReadonlyMap<string, string>;
  /** Counts finishes, so a row that sees a new value shows everything at once. */
  readonly epoch: number;
  /** A row in this thread saw text arrive live, so this client is watching it. */
  readonly watched: boolean;
  /** Mounted rows reading this thread's reveals. */
  readonly observers: number;
  /** When a row of this thread first mounted since the thread was last left. */
  readonly onScreenSince: number | undefined;
}

const NONE: ThreadReveals = { reveals: new Map(), shown: new Map(), epoch: 0, watched: false, observers: 0, onScreenSince: undefined };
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

/** The delay between paragraph steps for a jump that still has `steps` paragraphs to show. */
export function paragraphIntervalMs(steps: number): number {
  return Math.min(REVEAL_STEP_MS, REVEAL_CAP_MS / Math.max(1, steps));
}

/**
 * What the reveal under `key` already showed of `content`, so a row that remounts mid-reveal
 * (streaming row, persisted row) picks up where the last one stopped, at the pace it had, with its fades.
 */
export function resumeParagraphReveal(threadId: string, key: string, content: string): ParagraphReveal | undefined {
  const reveal = threads.get(threadId)?.reveals.get(key);
  if (!reveal || Date.now() - reveal.updatedAt >= ABANDONED_MS || !content.startsWith(reveal.text)) return undefined;
  return reveal;
}

/** The part of `content` a live row with this key already showed in full, or "" when none of it was. */
export function shownParagraphText(threadId: string, key: string, content: string): string {
  const shown = threads.get(threadId)?.shown.get(key) ?? "";
  return content.startsWith(shown) ? shown : "";
}

/** Records how far the reveal under `key` got. */
export function trackParagraphReveal(threadId: string, key: string, reveal: ParagraphReveal): void {
  update(threadId, (current) => ({ ...current, reveals: new Map(current.reveals).set(key, { ...reveal, updatedAt: Date.now() }) }));
}

/** Ends the reveal under `key`, and records `shown` as the text a live row with that key showed in full. */
export function endParagraphReveal(threadId: string, key: string, shown: string | undefined): void {
  update(threadId, (current) => {
    const ends = current.reveals.has(key);
    const shows = shown !== undefined && current.shown.get(key) !== shown;
    if (!ends && !shows) return current;
    const reveals = new Map(current.reveals);
    reveals.delete(key);
    return { ...current, reveals, shown: shows ? new Map(current.shown).set(key, shown) : current.shown };
  });
}

/** Makes every row of the thread show its full text at once and ends the thread's reveals. */
export function finishParagraphReveals(threadId: string): void {
  update(threadId, (current) => (current.reveals.size === 0 ? current : { ...current, reveals: new Map(), epoch: current.epoch + 1 }));
}

// Observer counts change no hook's snapshot, so they skip the listeners that every mounted row has.
function countObserver(threadId: string, change: 1 | -1): void {
  const current = threads.get(threadId) ?? NONE;
  threads.set(threadId, { ...current, observers: current.observers + change, onScreenSince: current.onScreenSince ?? Date.now() });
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

/** Whether `content` is text this client is watching arrive: the thread is watched and no live row with this key showed all of it. */
export function isParagraphArrival(threadId: string | undefined, key: string, content: string): boolean {
  const thread = threadId ? threads.get(threadId) : undefined;
  return Boolean(thread?.watched && thread.shown.get(key) !== content);
}

/** Whether `content` would start a reveal: it is arriving and more than one of its paragraphs was not shown yet. */
export function startsParagraphReveal(threadId: string, key: string, content: string): boolean {
  if (!isParagraphArrival(threadId, key, content)) return false;
  const shown = shownParagraphText(threadId, key, content).length;
  return blockEnds(content, shown).length > 1;
}

/**
 * Whether the thread was already on screen before this render, so a live row mounting now holds text that
 * just arrived rather than text that was there when the thread was opened or reloaded.
 */
export function isParagraphThreadOnScreen(threadId: string): boolean {
  const thread = threads.get(threadId);
  return thread?.onScreenSince !== undefined && thread.observers > 0 && Date.now() - thread.onScreenSince >= OPENING_MS;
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

/** Whether the reveal under `key` is still showing a prefix of `content`. */
export function useParagraphRevealing(threadId: string, key: string, content: string): boolean {
  return useSyncExternalStore(subscribe, () => resumeParagraphReveal(threadId, key, content) !== undefined);
}
