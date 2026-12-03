import { useLayoutEffect, useRef, type ReactNode } from "react";
import { allSettled, cancelAll, exitMs, inertCopy, inPlaceMotionAllowed, panelOf, placeInPanel, play, prefersReducedMotion, readMotionTokens, trackInPlace } from "./motion";

/** Runs `motion` and keeps its animations reachable, so a view change can end it at its end state. Returns the way to end it now. */
function runInPlace(panel: HTMLElement, motion: () => { animations: Animation[]; finish: () => void }): () => void {
  const { animations, finish } = motion();
  let ended = false;
  let forget = () => {};
  const end = () => {
    if (ended) return;
    ended = true;
    forget();
    cancelAll(animations);
    finish();
  };
  forget = trackInPlace(panel, end);
  void allSettled(animations).then(end);
  return end;
}

/** A block opens: its box grows from nothing first, and its text fades in once there is room, so no line is cut. */
function expand(node: HTMLElement, panel: HTMLElement): void {
  void runInPlace(panel, () => {
    const tokens = readMotionTokens();
    const reduced = prefersReducedMotion();
    const height = node.getBoundingClientRect().height;
    node.style.overflow = "hidden";
    const room = reduced ? 0 : Math.round(tokens.standard * 0.6);
    const animations = [...node.children].map((child) => play(child, [{ opacity: 0 }, { opacity: 1 }], tokens.fast, tokens, { delay: room, fill: "backwards" }));
    if (!reduced) animations.push(play(node, [{ height: "0px" }, { height: `${height}px` }], tokens.standard, tokens, { fill: "backwards" }));
    return { animations, finish: () => { node.style.overflow = ""; } };
  });
}

/** A block closes the other way: a copy holds its place, its text fades out, then its box shrinks. */
function collapse(node: HTMLElement, panel: HTMLElement): (() => void) | null {
  const parent = node.parentNode;
  if (!parent) return null;
  return runInPlace(panel, () => {
    const tokens = readMotionTokens();
    const reduced = prefersReducedMotion();
    const out = exitMs(tokens);
    const ghost = inertCopy(node);
    ghost.style.overflow = "hidden";
    parent.insertBefore(ghost, node);
    const height = ghost.getBoundingClientRect().height;
    const animations = [...ghost.children].map((child) => play(child, [{ opacity: 1 }, { opacity: 0 }], out, tokens, { fill: "forwards" }));
    animations.push(ghost.animate([{ height: `${height}px` }, { height: "0px" }], { duration: reduced ? 1 : tokens.standard, delay: out, easing: reduced ? "linear" : tokens.ease, fill: "both" }));
    return { animations, finish: () => ghost.remove() };
  });
}

/**
 * A block that opens when it appears and closes when it goes, such as an outcome or the words behind Details, so the
 * controls below it move down and up instead of jumping. It animates only when it comes or goes inside a view: when the
 * whole view changes, the view change already fades everything in or out.
 */
export function Reveal({ children }: { readonly children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  // The copy a cleanup left. Development's StrictMode runs the cleanup and the effect again on a block that never left;
  // the effect running again is how that is told from a real removal, so the copy goes and the opening carries on.
  const leaving = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    const rerun = leaving.current !== null;
    leaving.current?.();
    leaving.current = null;
    const arriving = panelOf(node);
    if (!rerun && inPlaceMotionAllowed(arriving)) expand(node, arriving);
    return () => {
      const panel = node.isConnected ? panelOf(node) : null;
      if (inPlaceMotionAllowed(panel)) leaving.current = collapse(node, panel);
    };
  }, []);
  return <div ref={ref}>{children}</div>;
}

/** A control leaves where it was: a copy fades out over the panel. */
function leave(node: HTMLElement, panel: HTMLElement): () => void {
  return runInPlace(panel, () => {
    const tokens = readMotionTokens();
    const ghost = inertCopy(node);
    placeInPanel(panel, ghost, node.getBoundingClientRect());
    return { animations: [play(ghost, [{ opacity: 1 }, { opacity: 0 }], tokens.fast, tokens, { fill: "forwards" })], finish: () => ghost.remove() };
  });
}

/** A control arrives once the old one has cleared. */
function arrive(node: HTMLElement, panel: HTMLElement): void {
  void runInPlace(panel, () => {
    const tokens = readMotionTokens();
    return { animations: [play(node, [{ opacity: 0 }, { opacity: 1 }], tokens.standard, tokens, { delay: exitMs(tokens), fill: "backwards" })], finish: () => undefined };
  });
}

/**
 * Wraps one control, such as Details or Pick branch, that comes and goes while the view stays. It fades in when it
 * appears and fades out where it was when it goes. It adds no box of its own.
 */
export function FadePresence({ children }: { readonly children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  // See Reveal: a cleanup followed by the effect on the same node is StrictMode, not a control that left.
  const leaving = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const wrapper = ref.current;
    if (!wrapper) return undefined;
    const rerun = leaving.current !== null;
    leaving.current?.();
    leaving.current = null;
    const arriving = panelOf(wrapper);
    const control = wrapper.firstElementChild;
    if (!rerun && inPlaceMotionAllowed(arriving) && control instanceof HTMLElement) arrive(control, arriving);
    return () => {
      const panel = wrapper.isConnected ? panelOf(wrapper) : null;
      const gone = wrapper.firstElementChild;
      if (inPlaceMotionAllowed(panel) && gone instanceof HTMLElement) leaving.current = leave(gone, panel);
    };
  }, []);
  return <span ref={ref} className="contents">{children}</span>;
}
