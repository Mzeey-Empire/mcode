/**
 * The palette's motion toolkit. Every duration and the easing come from the app's own CSS tokens (`--duration-fast`,
 * `--duration-standard`, `--duration-overlay`, `--ease-standard` in `index.css`), so a retuned token retunes the palette.
 *
 * Transitions run on clones inside the palette panel with the Web Animations API, never with the View Transitions
 * API: Electron's Chromium only has document-wide view transitions, which freeze the whole app while they run. The
 * panel clips every clone, so nothing draws outside it.
 */

/** The three durations and the easing, in milliseconds and as a CSS easing string. */
export interface MotionTokens {
  readonly fast: number;
  readonly standard: number;
  readonly overlay: number;
  readonly ease: string;
}

/** Reads the tokens from the root's computed style. */
export function readMotionTokens(): MotionTokens {
  const style = getComputedStyle(document.documentElement);
  const ms = (name: string) => Number.parseFloat(style.getPropertyValue(name));
  return { fast: ms("--duration-fast"), standard: ms("--duration-standard"), overlay: ms("--duration-overlay"), ease: style.getPropertyValue("--ease-standard").trim() };
}

/** How long an outgoing view, word, label or block takes to clear: three fifths of the fast token. */
export function exitMs(tokens: MotionTokens): number {
  return Math.round(tokens.fast * 0.6);
}

/** The OS setting, read when a transition starts. */
export function prefersReducedMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Whether this document can run the Web Animations API on `element`. jsdom cannot, and without it every motion is
 * skipped and the palette behaves exactly as it does without motion.
 */
export function canAnimate(element: Element): boolean {
  return typeof element.animate === "function";
}

/** Runs `keyframes` on `element` with the standard easing unless `options` says otherwise. */
export function play(element: Element, keyframes: Keyframe[], duration: number, tokens: MotionTokens, options: KeyframeAnimationOptions = {}): Animation {
  return element.animate(keyframes, { duration, easing: tokens.ease, ...options });
}

/** Settles when every animation has finished or been cancelled. */
export function allSettled(animations: readonly Animation[]): Promise<unknown> {
  return Promise.all(animations.map((animation) => animation.finished.catch(() => undefined)));
}

/** Ends animations at their end state: cancelling drops the `fill`, so the element shows what React rendered. */
export function cancelAll(animations: readonly Animation[]): void {
  for (const animation of animations) {
    try {
      animation.cancel();
    } catch {
      // An animation already cancelled has nothing left to end.
    }
  }
}

/** The panel that clips and positions every clone: the palette's own surface. */
export function panelOf(element: Element): HTMLElement | null {
  return element.closest<HTMLElement>("[data-palette-panel]");
}

/** What the host says about the panel: not yet mounted, idle, or swapping its view. */
export type PanelMotionState = "ready" | "changing";

const MOTION_ATTRIBUTE = "data-view-motion";

export function setPanelMotion(panel: HTMLElement, state: PanelMotionState): void {
  panel.setAttribute(MOTION_ATTRIBUTE, state);
}

/**
 * Whether a block that appears or goes may animate in place. Not while the panel is first opening, and not while the
 * view swaps, because the swap already fades everything in and out.
 */
export function inPlaceMotionAllowed(panel: HTMLElement | null): panel is HTMLElement {
  return panel !== null && panel.getAttribute(MOTION_ATTRIBUTE) === "ready" && canAnimate(panel);
}

/** A copy of `element` for a ghost: no ids, out of the accessibility tree, and not pressable. */
export function inertCopy<T extends Element>(element: T): T {
  const copy = element.cloneNode(true) as T;
  copy.removeAttribute("id");
  for (const node of copy.querySelectorAll("[id]")) node.removeAttribute("id");
  copy.setAttribute("aria-hidden", "true");
  (copy as unknown as HTMLElement).inert = true;
  return copy;
}

/** Where `box` sits in the panel's own coordinates, for an absolutely positioned child of the panel. */
export function placeInPanel(panel: HTMLElement, element: HTMLElement, box: DOMRect): void {
  const frame = panel.getBoundingClientRect();
  Object.assign(element.style, {
    position: "absolute",
    left: `${box.left - frame.left - panel.clientLeft}px`,
    top: `${box.top - frame.top - panel.clientTop}px`,
    width: `${box.width}px`,
    height: `${box.height}px`,
    margin: "0",
    pointerEvents: "none",
  });
  panel.appendChild(element);
}

/** The rectangle of an element's text, without the box around it. */
export function textRect(element: Element): DOMRect {
  const range = document.createRange();
  range.selectNodeContents(element);
  return range.getBoundingClientRect();
}

/** What a block that is appearing or leaving in place leaves running, so a view change can end it first. */
const inPlace = new WeakMap<HTMLElement, Set<() => void>>();

/** Registers how to end one in-place motion. Returns the way to forget it once it ended on its own. */
export function trackInPlace(panel: HTMLElement, end: () => void): () => void {
  const ends = inPlace.get(panel) ?? new Set<() => void>();
  inPlace.set(panel, ends);
  ends.add(end);
  return () => ends.delete(end);
}

/** Ends every in-place motion at its end state, so the next view change pictures the view as it settled. */
export function endInPlaceMotion(panel: HTMLElement): void {
  const ends = inPlace.get(panel);
  if (!ends) return;
  for (const end of Array.from(ends)) end();
}
