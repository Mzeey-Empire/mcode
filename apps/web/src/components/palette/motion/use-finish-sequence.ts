import { useEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { allSettled, canAnimate, cancelAll, exitMs, panelOf, placeInPanel, play, prefersReducedMotion, readMotionTokens, type MotionTokens } from "./motion";

/** How long every step shows its check before the words change. */
const CHECKS_HOLD_MS = 400;
/** How long `Moved to` stays up before the palette goes. */
const RESULT_HOLD_MS = 700;

/** Waits `ms`, or settles false at once when the sequence is cancelled first. */
function wait(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const timer = setTimeout(() => resolve(true), ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(false); }, { once: true });
  });
}

interface WordChange {
  /** The word that changes. */
  readonly word: HTMLElement;
  /** The line it belongs to, which fades whole when there is no movement. */
  readonly line: HTMLElement;
}

/**
 * A word changes: the old word leaves first, then the new one fades in, so the two never share pixels. The word that
 * follows slides to its new place: at once when the new word is wider (it moves away from the old one), after the old
 * word has gone when it is narrower (it would slide over it). `change` is called while the old words are still shown,
 * and must have put the new ones in the DOM when it returns.
 */
async function crossWords(panel: HTMLElement, words: readonly WordChange[], change: () => void, tokens: MotionTokens, reduced: boolean, signal: AbortSignal): Promise<void> {
  const out = exitMs(tokens);
  if (reduced) {
    // No slide, so the whole line fades out, changes, and fades in: nothing visibly jumps.
    const lines = words.map(({ line }) => line);
    const fadeOut = lines.map((line) => play(line, [{ opacity: 1 }, { opacity: 0 }], out, tokens, { fill: "forwards" }));
    await allSettled(fadeOut);
    if (signal.aborted) return cancelAll(fadeOut);
    change();
    const fadeIn = lines.map((line) => play(line, [{ opacity: 0 }, { opacity: 1 }], out, tokens, { fill: "forwards" }));
    await allSettled(fadeIn);
    cancelAll([...fadeOut, ...fadeIn]);
    return;
  }
  const half = Math.round(tokens.fast / 2);
  const before = words.map(({ word }) => {
    const next = word.nextElementSibling;
    return { box: word.getBoundingClientRect(), style: getComputedStyle(word), next, nextLeft: next?.getBoundingClientRect().left ?? 0 };
  });
  const ghosts = words.map(({ word }, index) => {
    const { box, style } = before[index]!;
    const ghost = word.cloneNode(true) as HTMLElement;
    ghost.removeAttribute("id");
    ghost.setAttribute("aria-hidden", "true");
    Object.assign(ghost.style, { font: style.font, color: style.color, letterSpacing: style.letterSpacing, whiteSpace: "nowrap" });
    placeInPanel(panel, ghost, box);
    return ghost;
  });
  change();
  const animations = words.flatMap(({ word }, index) => {
    const { next, nextLeft } = before[index]!;
    const ghost = ghosts[index]!;
    const group = [play(ghost, [{ opacity: 1 }, { opacity: 0 }], half, tokens, { fill: "forwards" }), play(word, [{ opacity: 0 }, { opacity: 1 }], tokens.fast, tokens, { delay: half, fill: "backwards" })];
    const shift = next ? nextLeft - next.getBoundingClientRect().left : 0;
    if (next && Math.abs(shift) > 0.5) group.push(play(next, [{ transform: `translateX(${shift}px)` }, { transform: "none" }], tokens.fast, tokens, { delay: shift < 0 ? 0 : half, fill: "backwards" }));
    return group;
  });
  const ending = () => {
    cancelAll(animations);
    for (const ghost of ghosts) ghost.remove();
  };
  signal.addEventListener("abort", ending, { once: true });
  await allSettled(animations);
  ending();
}

/**
 * The children of `parent` that have a box to fade. A `display: contents` wrapper has none, so its opacity would change
 * nothing; its own children stand in for it.
 */
function boxedChildren(parent: Element): Element[] {
  return [...parent.children].flatMap((child) => (getComputedStyle(child).display === "contents" ? boxedChildren(child) : [child]));
}

/**
 * The palette's contents fade out, then its empty surface fades and shrinks a little, then it is gone. The surface
 * lets what is behind it show as it fades, so it must not carry text of its own by then.
 */
async function closePanel(panel: HTMLElement, tokens: MotionTokens, reduced: boolean): Promise<void> {
  panel.inert = true;
  const contents = boxedChildren(panel).map((child) => play(child, [{ opacity: 1 }, { opacity: 0 }], exitMs(tokens), tokens, { fill: "forwards" }));
  await allSettled(contents);
  const closing = reduced ? play(panel, [{ opacity: 1 }, { opacity: 0 }], tokens.fast, tokens, { fill: "forwards" }) : play(panel, [{ opacity: 1, scale: "1" }, { opacity: 0, scale: "0.98" }], tokens.standard, tokens, { fill: "forwards" });
  await allSettled([closing]);
}

/**
 * The end of a successful move: every step shows its check, then `Move to` becomes `Moved to` and `Moving` becomes
 * `Moved`, then the palette fades out and `onDone` runs. Where this document cannot animate, `onDone` runs at once, as a
 * move ended before there was any motion.
 *
 * `frame` holds the running view; its `[data-heading-word]` and `[data-subject-word]` are the words that change, and
 * the heading and the subject line are the lines that carry them. Returns whether the words have changed.
 */
export function useFinishSequence(active: boolean, frame: RefObject<HTMLElement | null>, onDone: () => void): boolean {
  const [moved, setMoved] = useState(false);
  const done = useRef(onDone);
  useEffect(() => {
    done.current = onDone;
  });
  useEffect(() => {
    if (!active) return undefined;
    const panel = frame.current ? panelOf(frame.current) : null;
    if (!panel || !canAnimate(panel)) {
      done.current();
      return undefined;
    }
    const abort = new AbortController();
    const { signal } = abort;
    const run = async () => {
      if (!(await wait(CHECKS_HOLD_MS, signal))) return;
      const tokens = readMotionTokens();
      const reduced = prefersReducedMotion();
      const root = frame.current;
      const pairs = root ? [["[data-heading-word]", "[data-palette-heading]"], ["[data-subject-word]", '[data-view-part="subject"]']] as const : [];
      const words = pairs.flatMap(([wordSelector, lineSelector]) => {
        const word = root?.querySelector<HTMLElement>(wordSelector);
        const line = root?.querySelector<HTMLElement>(lineSelector);
        return word && line ? [{ word, line }] : [];
      });
      await crossWords(panel, words, () => flushSync(() => setMoved(true)), tokens, reduced, signal);
      if (!(await wait(RESULT_HOLD_MS, signal))) return;
      await closePanel(panel, tokens, reduced);
      if (!signal.aborted) done.current();
    };
    void run();
    return () => abort.abort();
  }, [active, frame]);
  return moved;
}
