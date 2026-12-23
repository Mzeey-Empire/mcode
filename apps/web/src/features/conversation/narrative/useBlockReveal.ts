import { useEffect, useMemo, useState } from "react";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { endedWithoutCompleting } from "@/stores/thread-lifecycle";
import { useThreadRecord } from "@/stores/thread-selectors";
import {
  type BlockProgress,
  ENTRANCE_MS,
  finishParagraphReveals,
  isNewParagraphResponse,
  isParagraphThreadWatched,
  markParagraphThreadWatched,
  resumeBlockReveal,
  REVEAL_STEP_MS,
  revealStepMs,
  trackBlockProgress,
  useObserveParagraphThread,
  useParagraphArrival,
  useParagraphRevealEpoch,
} from "./paragraph-reveal";
import { blockEnds } from "./streaming-blocks";

/** Where each block of a text ends. Rows whose text is not Markdown pass their own. */
export type BlockEndsOf = (content: string) => readonly number[];

/** A shown block that is still entering. */
export interface BlockEntrance {
  /** Which block of the text this is, from 0. */
  index: number;
  /** The block's source range in the shown text. */
  start: number;
  end: number;
  /**
   * Negative when the entrance began before this row mounted, so a row that replaces the one that revealed the
   * block continues the entrance where it was instead of starting it over. Zero otherwise.
   */
  delayMs: number;
}

/**
 * One response's reveal. Blocks are the unit: the first `enteredAt.length` blocks of `target` are shown, each
 * since the time recorded for it, and the rest wait for their turn.
 */
interface RevealState {
  /** Everything the row was given. */
  target: string;
  /** Where each block of `target` ends. */
  ends: readonly number[];
  /** When each shown block began its entrance; 0 for a block shown without one. */
  enteredAt: readonly number[];
  /** Whether the text arrived live, which is what earns it an entrance. */
  live: boolean;
  /** The gap before the next block, kept for as long as blocks are waiting. */
  stepMs: number;
  /** The finish count this state has shown everything for. */
  epoch: number;
  /**
   * How many blocks were shown when a placeholder for the next block, a code fence or table still being written,
   * was on screen as of the last render. The placeholder stays up until that block is due, and the block replaces
   * it in the render where it enters, so the spot is never empty and the block still waits its step.
   */
  heldAt: number | undefined;
}

function isCaughtUp(state: RevealState): boolean {
  return state.enteredAt.length >= state.ends.length;
}

/** Whether every block is shown and none is entering. */
function isSettled(state: RevealState): boolean {
  return isCaughtUp(state) && state.enteredAt.every((enteredAt) => enteredAt === 0);
}

/** Shows every block with no entrance, ending the ones that are entering. */
function showAll(state: RevealState): RevealState {
  if (isSettled(state)) return state;
  return { ...state, enteredAt: Array.from({ length: state.ends.length }, () => 0) };
}

function revealNext(state: RevealState, now: number): RevealState {
  return { ...state, enteredAt: [...state.enteredAt, now] };
}

/** When the next block is due: one step after the last one entered. */
function dueAt(state: RevealState): number {
  return (state.enteredAt.at(-1) ?? 0) + state.stepMs;
}

/** Shows the next block if its turn has come. Blocks never show together: the rest wait for the timer. */
function revealIfDue(state: RevealState, now: number): RevealState {
  return !isCaughtUp(state) && now >= dueAt(state) ? revealNext(state, now) : state;
}

function grownState(caught: RevealState, content: string, live: boolean, animate: boolean, endsOf: BlockEndsOf): RevealState {
  if (!content.startsWith(caught.target)) {
    // Text that was rewritten rather than extended has no blocks worth telling apart from the ones shown.
    return showAll({ ...caught, live, target: content, ends: endsOf(content), enteredAt: [] });
  }
  const grown = { ...caught, live, target: content, ends: content === caught.target ? caught.ends : endsOf(content) };
  if (!animate) return showAll(grown);
  const remaining = grown.ends.length - grown.enteredAt.length;
  if (remaining <= 0 || content === caught.target) return grown;
  // Text that grows again mid-reveal is a new backlog, so it still drains within the bound.
  const fit = revealStepMs(remaining);
  const paced = { ...grown, stepMs: isCaughtUp(caught) ? fit : Math.min(caught.stepMs, fit) };
  return revealIfDue(paced, Date.now());
}

function isUnchanged(state: RevealState, content: string, live: boolean, epoch: number): boolean {
  return content === state.target && live === state.live && epoch === state.epoch;
}

function advance(state: RevealState, content: string, isStreaming: boolean, arriving: boolean, instant: boolean, epoch: number, endsOf: BlockEndsOf): RevealState {
  const live = state.live || isStreaming || arriving;
  const animate = live && !instant;
  const showing = animate && epoch === state.epoch;
  if (isUnchanged(state, content, live, epoch) && (showing || isSettled(state))) return state;
  const caught = showing ? state : showAll({ ...state, epoch });
  return grownState(caught, content, live, animate, endsOf);
}

/** Whether the placeholder that stood for the next block is still up: that block is complete, and is waiting for its turn to replace it. */
function isHolding(state: RevealState): boolean {
  return state.heldAt === state.enteredAt.length && !isCaughtUp(state);
}

/** `assembling`: the row has a placeholder for a block that is still being written, which shows once every block before it has. */
function nextState(state: RevealState, content: string, isStreaming: boolean, arriving: boolean, instant: boolean, epoch: number, endsOf: BlockEndsOf, assembling: boolean): RevealState {
  const next = advance(state, content, isStreaming, arriving, instant, epoch, endsOf);
  const heldAt = assembling && isCaughtUp(next) ? next.enteredAt.length : isHolding(next) ? next.heldAt : undefined;
  return next.heldAt === heldAt ? next : { ...next, heldAt };
}

/** Carries on from what the row before this one showed, at the pace it kept. */
function resumedState(withText: RevealState, resumed: BlockProgress): RevealState {
  const enteredAt = resumed.enteredAt.slice(0, withText.ends.length);
  const remaining = withText.ends.length - enteredAt.length;
  // The replacement row can hold blocks the row before it never received, so the backlog bound counts them too.
  return { ...withText, enteredAt, live: true, stepMs: remaining > 0 ? Math.min(resumed.stepMs, revealStepMs(remaining)) : resumed.stepMs };
}

/** Whether the row's response began after its thread was opened. A settled row with no key is history, and a saved row is history under any key. */
function startedAfterOpen(threadId: string, revealKey: string, isStreaming: boolean, saved: boolean): boolean {
  return !saved && (isStreaming || revealKey !== "") && isNewParagraphResponse(threadId, revealKey);
}

/**
 * Whether a row may carry on a reveal that another row began. Only a row that exists for a live turn does: a settled
 * narration may be history that opens the same way. A saved row has a key of its own to say which reveal it continues.
 */
function continuesReveal(forLiveTurn: boolean, saved: boolean, revealKey: string): boolean {
  return forLiveTurn || (saved && revealKey !== "");
}

/**
 * A row that replaces one with its key mid-reveal continues that reveal at its pace, without showing a block again.
 * In a thread nobody watched text arrive in, a row starts with all its text shown unless its response began after
 * the thread was opened: then its text just arrived, as in a turn with no narration before its answer, or a
 * narration that ends before the row renders. That holds for a row that mounts already settled too. The conversation
 * view says which responses existed when it opened the thread, before any row exists.
 *
 * A saved row is history whenever it mounts, however late its records loaded: saved text is never new, so its key
 * is not looked up among the responses that began after the thread opened. It still continues a reveal that a live
 * row under its key began, which is how it takes over from that row.
 */
function initialState(threadId: string | undefined, revealKey: string, content: string, isStreaming: boolean, epoch: number, { watchedArrival, saved }: { watchedArrival: boolean; saved: boolean }, endsOf: BlockEndsOf): RevealState {
  const idle: RevealState = { target: "", ends: [], enteredAt: [], live: false, stepMs: REVEAL_STEP_MS, epoch, heldAt: undefined };
  if (!threadId) return idle;
  const withText = { ...idle, target: content, ends: endsOf(content) };
  const began = startedAfterOpen(threadId, revealKey, isStreaming, saved);
  const resumed = continuesReveal(isStreaming || watchedArrival || began, saved, revealKey) ? resumeBlockReveal(threadId, revealKey, content) : undefined;
  if (resumed) return resumedState(withText, resumed);
  if (!isParagraphThreadWatched(threadId) && !began) return showAll({ ...withText, live: isStreaming });
  // A settled row that holds a new response is live too: no stream will say so, and its text is what earns the entrance.
  return { ...idle, live: began };
}

/** Reduced motion and a stopped turn show text at once, with no steps or entrances. */
function useShowsAtOnce(threadId: string | undefined): boolean {
  const reducedMotion = usePrefersReducedMotion();
  const stopped = useThreadRecord(threadId, (record) => endedWithoutCompleting(record.runtimePhase));
  return reducedMotion || stopped;
}

function shownText(state: RevealState): string {
  const shown = state.enteredAt.length;
  if (shown >= state.ends.length) return state.target;
  return shown === 0 ? "" : state.target.slice(0, state.ends[shown - 1]);
}

/** Publishes the row to its thread: that it is mounted and watching, and how far its reveal got. */
function useSharedReveal(threadId: string | undefined, revealKey: string, state: RevealState): void {
  const watching = state.live && state.target !== "";
  useObserveParagraphThread(threadId);
  useEffect(() => {
    if (threadId && watching) markParagraphThreadWatched(threadId);
  }, [threadId, watching]);
  useEffect(() => {
    // Recorded on every update, not on unmount: the row that replaces this one reads it while rendering, before this row's cleanup runs.
    if (!threadId || !state.live || state.enteredAt.length === 0) return;
    trackBlockProgress(threadId, revealKey, { text: shownText(state), enteredAt: state.enteredAt, stepMs: state.stepMs, complete: isCaughtUp(state) });
  }, [threadId, revealKey, state]);
}

/** Whether a row that is not streaming holds text arriving live. */
function useSettledArrival(content: string, isStreaming: boolean, threadId: string | undefined, revealKey: string, watchedArrival: boolean): boolean {
  // A streaming row is live already; skipping the lookup spares it a render each time it records what it showed.
  return useParagraphArrival(watchedArrival && !isStreaming ? threadId : undefined, revealKey, content);
}

/** When the last block shown finishes entering, or undefined when none is entering. */
function entranceEndsAt(state: RevealState): number | undefined {
  const enteredAt = state.enteredAt.at(-1) ?? 0;
  return state.live && enteredAt !== 0 ? enteredAt + ENTRANCE_MS : undefined;
}

/** The shown blocks that began their entrance less than one entrance ago as of `now`. */
function enteringBlocks(state: RevealState, mountedAt: number, now: number): BlockEntrance[] {
  const entering: BlockEntrance[] = [];
  state.enteredAt.forEach((enteredAt, index) => {
    if (enteredAt === 0 || now - enteredAt >= ENTRANCE_MS) return;
    entering.push({ index, start: state.ends[index - 1] ?? 0, end: state.ends[index]!, delayMs: Math.min(0, enteredAt - mountedAt) });
  });
  return entering;
}

/** What a row shows of its text, and which of the blocks shown are still entering. */
export interface BlockReveal {
  /** The prefix of the row's text to render: the blocks shown so far. */
  text: string;
  /** How many blocks of the text are shown. */
  shown: number;
  /** Whether blocks of the text are still hidden, waiting for their turn. */
  waiting: boolean;
  /** Whether the placeholder that stood for the next block must stay up, because that block is complete but not yet due. */
  holding: boolean;
  /** The shown blocks that are still entering, each with its range in `text`. */
  entering: readonly BlockEntrance[];
  /** Shows the rest of the text at once and ends every entrance; undefined when nothing is hidden or entering. */
  finish: (() => void) | undefined;
}

/** Where a row sits, and whether text it mounts with counts as arriving live. */
export interface BlockRevealScope {
  /** Thread that owns the text. */
  threadId?: string;
  /**
   * Which text of the thread the row shows, such as an answer's response key. Rows with the same key continue
   * each other's reveal, and a block a live row with the key showed never enters again under it.
   */
  revealKey?: string;
  /**
   * Text this row mounts with arrived live when its thread is being watched, even though the row never saw it
   * stream. Set it only for rows that exist because a turn is live, never for history.
   */
  watchedArrival?: boolean;
  /**
   * The row has a placeholder for the block still being written, such as a code fence or table. It shows once
   * every block before it is shown, and stays up when the block completes until the block is due to replace it.
   */
  assembling?: boolean;
  /**
   * The row shows text that was saved, such as a narration read back from the thread's records, not text that was
   * streamed to it. It is history even when its key began after the thread opened, which is what a record that
   * loads late looks like. Only a row for a live turn leaves this unset.
   */
  saved?: boolean;
}

/**
 * Shows streamed text one whole block at a time: a paragraph, heading, list item, block quote, table, or code
 * block. Each block that completes enters once, and blocks never enter together: the next one waits one step
 * after the last, and a backlog shortens the step so it drains within a bound.
 *
 * Only text that arrives live while this client watches earns an entrance. Text that mounts settled, such as
 * history, shows whole at once. The progress is shared per reveal key, so a row that replaces this one
 * mid-reveal continues, and a block already shown never enters again. Reduced motion, Stop and `finish` show
 * everything at once. One timer runs while blocks are waiting or the last one is entering, and none otherwise.
 */
export function useBlockReveal(
  content: string,
  isStreaming: boolean,
  { threadId, revealKey = "", watchedArrival = false, assembling = false, saved }: BlockRevealScope = {},
  endsOf: BlockEndsOf = blockEnds,
): BlockReveal {
  const instant = useShowsAtOnce(threadId);
  const epoch = useParagraphRevealEpoch(threadId);
  const arriving = useSettledArrival(content, isStreaming, threadId, revealKey, watchedArrival);
  const [mountedAt] = useState(() => Date.now());
  const [state, setState] = useState(() => initialState(threadId, revealKey, content, isStreaming, epoch, { watchedArrival, saved: saved === true }, endsOf));
  // A time known to have passed, set when the last entrance ends, so it clears even if its timer fires a hair early.
  const [clock, setClock] = useState(0);
  const next = nextState(state, content, isStreaming, arriving, instant, epoch, endsOf, assembling);
  if (next !== state) setState(next);
  // The one timer: it shows the next waiting block, and once none waits it ends the last block's entrance.
  useEffect(() => {
    const waiting = !isCaughtUp(state);
    const due = waiting ? dueAt(state) : entranceEndsAt(state);
    if (due === undefined || (!waiting && due <= Date.now())) return;
    const timer = window.setTimeout(
      () => (waiting ? setState((current) => (isCaughtUp(current) ? current : revealNext(current, Date.now()))) : setClock(due)),
      Math.max(0, due - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [state]);
  useSharedReveal(threadId, revealKey, state);
  const animate = state.live && !instant;
  // Tied to the state, not the clock: a rerender between steps keeps the markup it had, so streaming text does not rebuild it.
  // The entrance's end is the one clock tick that changes it, so the last block drops its class once it has played.
  const entering = useMemo(() => (animate ? enteringBlocks(state, mountedAt, Math.max(Date.now(), clock)) : []), [animate, state, mountedAt, clock]);
  const finish = () => {
    setState((current) => showAll(current));
    if (threadId) finishParagraphReveals(threadId);
  };
  // Available while the last blocks are still entering, so a click ends their entrance too.
  return { text: shownText(state), shown: state.enteredAt.length, waiting: !isCaughtUp(state), holding: isHolding(state), entering, finish: isCaughtUp(state) && entering.length === 0 ? undefined : finish };
}
