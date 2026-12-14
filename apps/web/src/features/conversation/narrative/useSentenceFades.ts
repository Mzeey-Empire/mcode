import { useEffect, useRef, useState } from "react";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { endedWithoutCompleting } from "@/stores/thread-lifecycle";
import { useThreadRecord } from "@/stores/thread-selectors";
import {
  endParagraphReveal,
  finishParagraphReveals,
  isParagraphThreadOnScreen,
  isParagraphThreadWatched,
  markParagraphThreadWatched,
  observeParagraphThread,
  paragraphIntervalMs,
  resumeParagraphReveal,
  shownParagraphText,
  trackParagraphReveal,
  useParagraphArrival,
  useParagraphRevealEpoch,
} from "./paragraph-reveal";
import { blockEnds, completedSentenceEnds } from "./streaming-blocks";

/** How long a revealed sentence takes to fade in. */
const FADE_MS = 280;

/** A sentence's source range and its original animation start. */
export interface SentenceFade {
  start: number;
  end: number;
  startedAt: number;
}

function newSentenceFades(content: string, start: number): SentenceFade[] {
  const added: SentenceFade[] = [];
  for (const end of completedSentenceEnds(content)) {
    if (end <= start) continue;
    let sentenceEnd = end;
    while (sentenceEnd > start && /\s/.test(content[sentenceEnd - 1] ?? "")) sentenceEnd -= 1;
    const previousEnd = start;
    for (const boundary of content.slice(start, sentenceEnd).matchAll(/\r?\n[ \t]*\r?\n/g)) {
      start = previousEnd + boundary.index + boundary[0].length;
    }
    added.push({ start, end, startedAt: Date.now() });
    start = end;
  }
  return added;
}

// Closing releases the text held back as unfinished, so it fades in with the sentences before it.
function closingFades(content: string, start: number): SentenceFade[] {
  const added = newSentenceFades(content, start);
  const from = added.at(-1)?.end ?? start;
  const tailStart = from + (content.slice(from).length - content.slice(from).trimStart().length);
  if (tailStart >= content.trimEnd().length) return added;
  return [...added, { start: tailStart, end: content.length, startedAt: Date.now() }];
}

interface FadeState {
  /** The text shown so far; always a prefix of `target`. */
  text: string;
  /** Everything the row was given. A jump of paragraphs reaches `text` one paragraph per step. */
  target: string;
  ranges: SentenceFade[];
  live: boolean;
  streaming: boolean;
  /** Whether this row paced a reveal, which keeps it registered until its last paragraph has faded in. */
  paced: boolean;
  /** When the next paragraph is due, while `text` trails `target`. */
  stepAt: number;
  paragraphIntervalMs: number;
  /** The finish count this state has shown everything for. */
  epoch: number;
}

function showThrough(state: FadeState, end: number, animate: boolean): FadeState {
  const text = state.target.slice(0, end);
  const fades = state.streaming ? newSentenceFades : closingFades;
  return { ...state, text, ranges: animate ? [...state.ranges, ...fades(text, state.text.length)] : state.ranges };
}

function startReveal(state: FadeState): FadeState {
  const ends = blockEnds(state.target).filter((end) => end > state.text.length);
  if (ends.length <= 1) return showThrough(state, state.target.length, true);
  const interval = paragraphIntervalMs(ends.length - 1);
  return { ...showThrough(state, ends[0]!, true), paced: true, paragraphIntervalMs: interval, stepAt: Date.now() + interval };
}

// Text that grows again mid-reveal is a new jump, so its paragraphs still finish within the cap.
function repace(state: FadeState): FadeState {
  const steps = blockEnds(state.target).filter((end) => end > state.text.length).length;
  const interval = Math.min(state.paragraphIntervalMs, paragraphIntervalMs(steps));
  return { ...state, paragraphIntervalMs: interval, stepAt: Math.min(state.stepAt, Date.now() + interval) };
}

function grownFadeState(caughtUp: FadeState, content: string, flags: Pick<FadeState, "live" | "streaming">, animate: boolean): FadeState {
  if (!content.startsWith(caughtUp.target)) {
    return { ...caughtUp, ...flags, text: content, target: content, ranges: [], paced: false };
  }
  const pending = caughtUp.text.length < caughtUp.target.length;
  const grown = { ...caughtUp, ...flags, target: content };
  if (!animate) return showThrough(grown, content.length, false);
  if (content === caughtUp.target) return grown;
  return pending ? repace(grown) : startReveal(grown);
}

function isUpToDate(state: FadeState, content: string, flags: Pick<FadeState, "live" | "streaming" | "epoch">, showing: boolean): boolean {
  const unchanged = content === state.target && flags.live === state.live && flags.streaming === state.streaming && flags.epoch === state.epoch;
  return unchanged && (showing || state.text === state.target);
}

function nextFadeState(state: FadeState, content: string, isStreaming: boolean, arriving: boolean, instant: boolean, epoch: number): FadeState {
  const live = state.live || isStreaming || arriving;
  const animate = live && !instant;
  const showing = animate && epoch === state.epoch;
  if (isUpToDate(state, content, { live, streaming: isStreaming, epoch }, showing)) return state;
  const caughtUp = showing ? state : { ...state, text: state.target, ranges: [], paced: false, epoch };
  return grownFadeState(caughtUp, content, { live, streaming: isStreaming }, animate);
}

function nextTick(state: FadeState, now: number): FadeState {
  const ranges = state.ranges.filter((range) => range.startedAt + FADE_MS > now);
  const due = state.text.length < state.target.length && state.stepAt <= now;
  if (!due) return { ...state, ranges };
  const end = blockEnds(state.target).find((candidate) => candidate > state.text.length) ?? state.target.length;
  return { ...showThrough({ ...state, ranges }, end, true), stepAt: now + state.paragraphIntervalMs };
}

/**
 * A row that replaces one mid-reveal continues that reveal on its schedule, with its fades. A row that replaces
 * a live row starts from the text that row showed, so only text it never showed can reveal. In a thread nobody
 * watched text arrive in, a row starts with all its text shown unless it is live and its thread was already on
 * screen: then its text just arrived, as in a turn with no narration before its answer.
 */
function initialFadeState(threadId: string | undefined, content: string, isStreaming: boolean, epoch: number, watchedArrival: boolean): FadeState {
  const idle = { text: "", target: "", ranges: [], live: false, streaming: isStreaming, paced: false, stepAt: 0, paragraphIntervalMs: 0, epoch };
  if (!threadId) return idle;
  const resumed = resumeParagraphReveal(threadId, content);
  if (resumed) {
    const ranges = resumed.ranges.filter((range) => range.startedAt + FADE_MS > Date.now());
    return { ...idle, text: resumed.text, target: content, ranges, live: true, paced: true, stepAt: resumed.nextStepAt, paragraphIntervalMs: resumed.paragraphIntervalMs };
  }
  const arrives = isStreaming && isParagraphThreadOnScreen(threadId);
  if (!isParagraphThreadWatched(threadId) && !arrives) return { ...idle, text: content, target: content, live: isStreaming };
  const shown = watchedArrival ? shownParagraphText(threadId, content) : "";
  return shown ? { ...idle, text: shown, target: shown, live: true } : idle;
}

/** Reduced motion and a stopped turn show text at once, with no paragraph steps or fades. */
function useShowsAtOnce(threadId: string | undefined): boolean {
  const reducedMotion = usePrefersReducedMotion();
  const stopped = useThreadRecord(threadId, (record) => endedWithoutCompleting(record.runtimePhase));
  return reducedMotion || stopped;
}

function isRevealing(state: FadeState): boolean {
  return state.text.length < state.target.length || (state.paced && state.ranges.length > 0);
}

/** Publishes the row to its thread: that it is mounted and watching, how far its reveal got, and that it ended. */
function useSharedReveal(threadId: string | undefined, state: FadeState, watchedArrival: boolean): void {
  const registered = useRef(state.paced ? state.text : undefined);
  useEffect(() => (threadId ? observeParagraphThread(threadId) : undefined), [threadId]);
  useEffect(() => {
    if (threadId && state.live && state.target) markParagraphThreadWatched(threadId, state.target);
  }, [threadId, state.live, state.target]);
  useEffect(() => {
    if (!threadId) return;
    if (isRevealing(state)) {
      if (state.text !== registered.current) {
        trackParagraphReveal(threadId, registered.current, { text: state.text, paragraphIntervalMs: state.paragraphIntervalMs, nextStepAt: state.stepAt, ranges: state.ranges });
      }
      registered.current = state.text;
      return;
    }
    // Recorded on every update, not on unmount: the row that replaces this one reads it while rendering, before this row's cleanup runs.
    const arrived = watchedArrival && state.live;
    if (registered.current !== undefined || arrived) endParagraphReveal(threadId, registered.current, arrived ? state.target : undefined);
    registered.current = undefined;
  }, [threadId, state, watchedArrival]);
}

function nextDueAt(state: FadeState): number {
  const stepAt = state.text.length < state.target.length ? state.stepAt : Infinity;
  return Math.min(stepAt, ...state.ranges.map((range) => range.startedAt + FADE_MS));
}

/** What a row shows of its text, and the sentences of it that are still fading in. */
export interface SentenceReveal {
  /** The prefix of the row's text to render. */
  text: string;
  fades: readonly SentenceFade[];
  /** Shows the rest of the text at once; undefined when nothing is waiting. */
  finish: (() => void) | undefined;
}

/** Where a row sits, and whether text it mounts with counts as arriving live. */
export interface SentenceFadeScope {
  /** Thread that owns the text; reveals are shared per thread. */
  threadId?: string;
  /**
   * Text this row mounts with arrived live when its thread is being watched, even though the row never saw it
   * stream. Set it only for rows that exist because a turn is live, never for history.
   */
  watchedArrival?: boolean;
}

/**
 * Tracks only newly revealed sentences, preserving their clocks across repaints.
 *
 * Text that streamed while this row was mounted keeps its fades when it closes: providers often send a
 * chunk whole and close it a moment later, and dropping the fade then made the chunk pop in. Text that
 * mounts already settled, such as history, never fades.
 *
 * Text that arrives live and spans more than one paragraph at once is shown one paragraph per step,
 * each fading in like a sentence. The progress is shared per thread, so a row that replaces this one
 * mid-reveal continues instead of restarting or jumping to the full text. Reduced motion, Stop and
 * `finish` show everything at once.
 */
export function useSentenceFades(content: string, isStreaming: boolean, { threadId, watchedArrival = false }: SentenceFadeScope = {}): SentenceReveal {
  const instant = useShowsAtOnce(threadId);
  const epoch = useParagraphRevealEpoch(threadId);
  // A streaming row is live already; skipping the lookup spares it a render each time it records what it showed.
  const arriving = useParagraphArrival(watchedArrival && !isStreaming ? threadId : undefined, content);
  const [state, setState] = useState(() => initialFadeState(threadId, content, isStreaming, epoch, watchedArrival));
  const next = nextFadeState(state, content, isStreaming, arriving, instant, epoch);
  if (next !== state) setState(next);
  useEffect(() => {
    const dueAt = nextDueAt(state);
    if (dueAt === Infinity) return;
    const timer = window.setTimeout(() => setState((current) => nextTick(current, Date.now())), Math.max(0, dueAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [state]);
  useSharedReveal(threadId, state, watchedArrival);
  const finish = () => {
    setState((current) => ({ ...current, text: current.target, ranges: [], paced: false }));
    if (threadId) finishParagraphReveals(threadId);
  };
  const animate = (state.live || isStreaming) && !instant;
  return { text: state.text, fades: animate ? state.ranges : [], finish: state.text.length < state.target.length ? finish : undefined };
}
