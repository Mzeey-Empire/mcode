import { useSyncExternalStore } from "react";
import { blockEnds } from "./streaming-blocks";
import type { SentenceFade } from "./useSentenceFades";

/** Gap between revealed paragraphs. */
const REVEAL_STEP_MS = 120;
/** The longest one jump's reveal may take, so long answers shorten the step. */
const REVEAL_CAP_MS = 1200;
/** A reveal nobody has advanced for this long was abandoned and is not continued. */
const ABANDONED_MS = 1000;
/** How long a thread may have no mounted row before it counts as left; rows of one turn replacing each other fit inside. */
const DEPARTURE_MS = 100;
/** Rows that mount this soon after their thread came on screen belong to opening it, which can take a few render passes. */
const OPENING_MS = 500;

interface Reveal {
  /** Text the reveal has shown so far. */
  readonly text: string;
  readonly paragraphIntervalMs: number;
  /** When the next paragraph is due, so a row that continues the reveal keeps its schedule. */
  readonly nextStepAt: number;
  /** Sentences still fading in, so a row that continues the reveal keeps their clocks. */
  readonly ranges: readonly SentenceFade[];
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
  /** The last text a live row showed in full, so a row that replaces it starts from there instead of revealing it again. */
  readonly revealed: string;
  /** When a row of this thread first mounted since the thread was last left. */
  readonly onScreenSince: number | undefined;
}

const NONE: ThreadReveals = { reveals: [], epoch: 0, watched: false, observers: 0, revealed: "", onScreenSince: undefined };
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
 * What a reveal in this thread already showed of `content`, so a row that remounts mid-reveal
 * (streaming row, persisted row) picks up where the last one stopped, at the pace it had, with its fades.
 */
export function resumeParagraphReveal(threadId: string, content: string): Pick<Reveal, "text" | "paragraphIntervalMs" | "nextStepAt" | "ranges"> | undefined {
  const now = Date.now();
  let resumed: Reveal | undefined;
  for (const reveal of threads.get(threadId)?.reveals ?? NONE.reveals) {
    if (now - reveal.updatedAt < ABANDONED_MS && content.startsWith(reveal.text) && reveal.text.length > (resumed?.text.length ?? 0)) resumed = reveal;
  }
  return resumed && { text: resumed.text, paragraphIntervalMs: resumed.paragraphIntervalMs, nextStepAt: resumed.nextStepAt, ranges: resumed.ranges };
}

/** The part of `content` a live row in this thread already showed in full, or "" when none of it was. */
export function shownParagraphText(threadId: string, content: string): string {
  const revealed = threads.get(threadId)?.revealed ?? "";
  return content.startsWith(revealed) ? revealed : "";
}

/** Moves a reveal from the text it had shown to the text it shows now. */
export function trackParagraphReveal(threadId: string, previous: string | undefined, next: Omit<Reveal, "updatedAt">): void {
  update(threadId, (current) => ({
    ...current,
    reveals: [...current.reveals.filter(({ text }) => text !== previous), { ...next, updatedAt: Date.now() }],
  }));
}

/** Ends a reveal, and records `shown` as text a live row showed in full. */
export function endParagraphReveal(threadId: string, previous: string | undefined, shown: string | undefined): void {
  update(threadId, (current) => {
    const reveals = current.reveals.filter(({ text }) => text !== previous);
    const revealed = shown ?? current.revealed;
    return reveals.length === current.reveals.length && revealed === current.revealed ? current : { ...current, reveals, revealed };
  });
}

/** Makes every row of the thread show its full text at once and ends the thread's reveals. */
export function finishParagraphReveals(threadId: string): void {
  update(threadId, (current) => (current.reveals.length === 0 ? current : { ...current, reveals: [], epoch: current.epoch + 1 }));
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

/** Whether `content` is text this client is watching arrive: the thread is watched and `content` was not revealed already. */
export function isParagraphArrival(threadId: string | undefined, content: string): boolean {
  const thread = threadId ? threads.get(threadId) : undefined;
  return Boolean(thread?.watched && thread.revealed !== content);
}

/** Whether `content` would start a reveal: its thread is watched and more than one of its paragraphs was not shown yet. */
export function startsParagraphReveal(threadId: string, content: string): boolean {
  if (!isParagraphArrival(threadId, content)) return false;
  const shown = shownParagraphText(threadId, content).length;
  return blockEnds(content).filter((end) => end > shown).length > 1;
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

/**
 * Records that `text` arrived live in this thread while a row was mounted to see it. Live text that is
 * neither the shown text nor part of it starts new output, such as a replay of the same thread starting
 * over, so the shown text no longer settles an answer that repeats it.
 */
export function markParagraphThreadWatched(threadId: string, text: string): void {
  update(threadId, (current) => {
    const related = text.startsWith(current.revealed) || current.revealed.startsWith(text);
    if (current.watched && related) return current;
    return { ...current, watched: true, revealed: related ? current.revealed : "" };
  });
}

/** Re-renders when the thread's reveals are finished at once. */
export function useParagraphRevealEpoch(threadId: string | undefined): number {
  return useSyncExternalStore(subscribe, () => (threadId ? threads.get(threadId)?.epoch ?? 0 : 0));
}

/** Whether `content` is text this client is watching arrive in the thread. */
export function useParagraphArrival(threadId: string | undefined, content: string): boolean {
  return useSyncExternalStore(subscribe, () => isParagraphArrival(threadId, content));
}

/** Whether a reveal in the thread is still showing a prefix of `content`. */
export function useParagraphRevealing(threadId: string, content: string): boolean {
  return useSyncExternalStore(subscribe, () => resumeParagraphReveal(threadId, content) !== undefined);
}
