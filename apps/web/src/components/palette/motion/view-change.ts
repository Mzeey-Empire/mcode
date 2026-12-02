import { allSettled, canAnimate, cancelAll, exitMs, inertCopy, panelOf, placeInPanel, play, prefersReducedMotion, readMotionTokens, textRect, type MotionTokens } from "./motion";

/**
 * Markers the palette's views carry so one choreography can move any of them without knowing what they show:
 * `data-view-part` is `subject` (the line every view shares) or `lead` (the row under it), and the footer is the
 * palette's own `data-slot="palette-footer"`;
 * `data-palette-heading` is the `Move to <name>` heading, `data-heading-word` its first word and `data-glide-target`
 * the name in it; `data-glide-name` marks a list row's name by the id it will glide to.
 */
const HEADING = "[data-palette-heading]";
const FOOTER = '[data-slot="palette-footer"]';
const HEADING_WORD = "[data-heading-word]";
const GLIDE_TARGET = "[data-glide-target]";

/** The way a view change reads: forward goes deeper, back returns. */
export type ChangeDirection = 1 | -1;

/** What the outgoing view looked like, taken just before React replaced it. */
export interface OutgoingView {
  readonly panel: HTMLElement;
  /** A detached copy of the outgoing view. */
  readonly copy: HTMLElement;
  readonly box: DOMRect;
  readonly panelHeight: number;
  readonly direction: ChangeDirection;
  /** Where a list was scrolled, by the index of its element in the view, so the copy shows the same rows. */
  readonly scrolls: readonly (readonly [index: number, top: number])[];
  /** The picked project's name in the list: its id, where its text sat and what colour it was. */
  readonly name: { readonly id: string; readonly rect: DOMRect; readonly color: string } | null;
  /** Where the heading's top edge was. */
  readonly headingTop: number | null;
}

/**
 * Takes the outgoing view's picture, or null when this document cannot animate. Call it before the DOM changes.
 * `glideName` is the id of the project that is about to be picked: its name will glide from its row to the heading.
 */
export function captureOutgoing(root: HTMLElement, direction: ChangeDirection, glideName: string | null): OutgoingView | null {
  const panel = panelOf(root);
  if (!panel || !canAnimate(panel)) return null;
  const scrolls: [number, number][] = [];
  root.querySelectorAll("*").forEach((node, index) => {
    if (node.scrollTop > 0) scrolls.push([index, node.scrollTop]);
  });
  const nameElement = glideName === null ? undefined : [...root.querySelectorAll<HTMLElement>("[data-glide-name]")].find((node) => node.dataset.glideName === glideName);
  const heading = root.querySelector(HEADING);
  return {
    panel,
    copy: inertCopy(root),
    box: root.getBoundingClientRect(),
    panelHeight: panel.getBoundingClientRect().height,
    direction,
    scrolls,
    name: nameElement && glideName !== null ? { id: glideName, rect: textRect(nameElement), color: getComputedStyle(nameElement).color } : null,
    headingTop: heading ? heading.getBoundingClientRect().top : null,
  };
}

/** A running view change. Ending it leaves the view as React rendered it: animations cancelled, clones removed. */
export interface ViewChange {
  readonly end: () => void;
  /** Settles when the change is over, whether it ran out or was ended. */
  readonly finished: Promise<void>;
}

interface Glide {
  readonly animations: Animation[];
  readonly cleanup: () => void;
}

function nameGlide(out: OutgoingView, root: HTMLElement, tokens: MotionTokens, delay: number): Glide | null {
  const destination = root.querySelector<HTMLElement>(GLIDE_TARGET);
  if (!destination || !out.name) return null;
  const { id, rect: from, color: fromColor } = out.name;
  // The row's name waits hidden in the old copy, so it is never drawn twice.
  const source = [...out.copy.querySelectorAll<HTMLElement>("[data-glide-name]")].find((node) => node.dataset.glideName === id);
  if (source) source.style.visibility = "hidden";
  const to = textRect(destination);
  const box = destination.getBoundingClientRect();
  const style = getComputedStyle(destination);
  const clone = inertCopy(destination);
  placeInPanel(out.panel, clone, box);
  Object.assign(clone.style, {
    fontFamily: style.fontFamily,
    fontSize: style.fontSize,
    fontWeight: style.fontWeight,
    lineHeight: style.lineHeight,
    transformOrigin: `${to.left - box.left}px ${to.top + to.height / 2 - box.top}px`,
  });
  const scale = from.height / to.height;
  const dx = from.left - to.left;
  const dy = from.top + from.height / 2 - (to.top + to.height / 2);
  destination.style.visibility = "hidden";
  return {
    animations: [
      play(
        clone,
        [
          { transform: `translate(${dx}px, ${dy}px) scale(${scale})`, color: fromColor, borderBottomColor: "transparent" },
          { transform: "none", color: style.color, borderBottomColor: style.borderBottomColor },
        ],
        tokens.overlay,
        tokens,
        { delay, fill: "both" },
      ),
    ],
    cleanup: () => {
      clone.remove();
      destination.style.visibility = "";
    },
  };
}

/** The heading keeps its words and moves to its new place: a clone slides while the real ones are hidden. */
function headingGlide(out: OutgoingView, root: HTMLElement, tokens: MotionTokens, duration: number): Glide | null {
  const oldHeading = out.copy.querySelector<HTMLElement>(HEADING);
  const newHeading = root.querySelector<HTMLElement>(HEADING);
  if (!oldHeading || !newHeading || out.headingTop === null) return null;
  const target = newHeading.getBoundingClientRect();
  const dy = out.headingTop - target.top;
  // The old copy keeps its heading hidden whatever happens next, so the real one is never drawn twice.
  const source = oldHeading.querySelector(GLIDE_TARGET) ? oldHeading : newHeading;
  const clone = inertCopy(source);
  oldHeading.style.visibility = "hidden";
  if (Math.abs(dy) < 0.5) return null;
  newHeading.style.visibility = "hidden";
  placeInPanel(out.panel, clone, target);
  clone.style.visibility = "visible";
  const animations = [play(clone, [{ transform: `translateY(${dy}px)` }, { transform: "none" }], duration, tokens, { fill: "both" })];
  const slot = clone.querySelector<HTMLElement>(GLIDE_TARGET);
  if (slot) {
    const color = getComputedStyle(slot).borderBottomColor;
    const leaving = source === oldHeading;
    animations.push(play(slot, leaving ? [{ borderBottomColor: color }, { borderBottomColor: "transparent" }] : [{ borderBottomColor: "transparent" }, { borderBottomColor: color }], duration, tokens, { fill: "both" }));
  }
  return { animations, cleanup: () => { clone.remove(); newHeading.style.visibility = ""; } };
}

interface Arrivals {
  /** The row under the subject, which arrives first when something glides. */
  readonly first: HTMLElement[];
  /** The heading's first word, which waits for the glided name to land. */
  readonly late: HTMLElement[];
  readonly rest: HTMLElement[];
}

/**
 * What a new view brings, in the order it arrives. The subject line is the same on both sides and never animates.
 * With a glided heading, the row under the subject comes first, then the controls; the heading itself is the glide.
 */
function arrivalsOf(root: HTMLElement, gliding: boolean, glidesName: boolean): Arrivals {
  const first: HTMLElement[] = [];
  const late: HTMLElement[] = [];
  const rest: HTMLElement[] = [];
  const heading = root.querySelector<HTMLElement>(HEADING);
  // A container that holds the heading arrives in pieces: everything but the heading, and the heading's word if its name glides.
  const split = (element: HTMLElement) => {
    if (!gliding || !heading || !element.contains(heading)) {
      rest.push(element);
      return;
    }
    for (const child of element.children) {
      if (!(child instanceof HTMLElement)) continue;
      if (child === heading) {
        const word = heading.querySelector<HTMLElement>(HEADING_WORD);
        if (glidesName && word) late.push(word);
      } else split(child);
    }
  };
  // The parts sit under the view's own frame, which may be wrapped by elements that carry none.
  const frame = root.querySelector('[data-view-part="subject"]')?.parentElement ?? root;
  for (const child of frame.children) {
    if (!(child instanceof HTMLElement)) continue;
    const part = child.dataset.viewPart;
    if (part === "subject") continue;
    if (part === "lead" && gliding) first.push(child);
    else if (part === "lead" || child.matches(FOOTER)) rest.push(child);
    else split(child);
  }
  return { first, late, rest };
}

interface Timing {
  readonly targetHeight: number;
  /** How long the height takes. */
  readonly span: number;
  /** Whether the picked project's name glides into the heading. */
  readonly hasName: boolean;
  /** When the height change starts. */
  readonly heightDelay: number;
  /** When the incoming text starts. */
  readonly base: number;
}

/** When each part of a change starts, from how far the panel's height has to go and whether a name glides. */
function timingOf(out: OutgoingView, root: HTMLElement, tokens: MotionTokens, reduced: boolean): Timing {
  const clear = exitMs(tokens);
  const targetHeight = out.panel.getBoundingClientRect().height;
  // A small change uses the standard token for its height, a bigger one the overlay token.
  const span = Math.abs(targetHeight - out.panelHeight) < 80 ? tokens.standard : tokens.overlay;
  const hasName = !reduced && out.name !== null && root.querySelector(GLIDE_TARGET) !== null;
  // A glided name starts halfway through the clear, when its list has faded.
  const heightDelay = reduced ? clear : hasName ? Math.round(clear / 2) : 0;
  // The incoming text starts when the height change is a little over half done (a glided name: when it has almost
  // arrived), and the second group follows by one short step.
  const base = reduced ? clear : hasName ? heightDelay + Math.round(tokens.overlay * 0.45) : Math.round(span * 0.55);
  return { targetHeight, span, hasName, heightDelay, base };
}

/** The copy of the old view fades out, and its footer, which sits on the panel's bottom edge, clears a little sooner. */
function clearAnimations(out: OutgoingView, tokens: MotionTokens, reduced: boolean, slide: number): Animation[] {
  const clear = exitMs(tokens);
  const animations = [play(out.copy, [{ opacity: 1, transform: "translateX(0)" }, { opacity: 0, transform: `translateX(${-slide}px)` }], clear, tokens, { fill: "forwards" })];
  const footer = out.copy.querySelector<HTMLElement>(FOOTER);
  if (footer && !reduced) animations.push(play(footer, [{ opacity: 1 }, { opacity: 0 }], Math.round(clear * 0.55), tokens, { fill: "forwards" }));
  return animations;
}

/** The new view's parts arrive in order: the row under the subject, the glided name's word, then the rest. */
function arrivalAnimations(out: OutgoingView, root: HTMLElement, tokens: MotionTokens, reduced: boolean, gliding: boolean, timing: Timing, slide: number): Animation[] {
  const { first, late, rest } = arrivalsOf(root, gliding, timing.hasName);
  const gap = first.length > 0 ? Math.round(tokens.fast / 5) : 0;
  const fadeOnly = (slide === 0 && gliding) || reduced;
  const keyframes: Keyframe[] = fadeOnly ? [{ opacity: 0 }, { opacity: 1 }] : [{ opacity: 0, transform: `translateX(${8 * out.direction}px)` }, { opacity: 1, transform: "none" }];
  const enter = (elements: HTMLElement[], delay: number) => elements.map((element) => play(element, keyframes, tokens.fast, tokens, { delay, fill: "backwards" }));
  return [
    ...enter(first, timing.base),
    // The glided name lands on the heading's baseline a little after the trail arrives, so `Move to` waits for it.
    ...enter(late, timing.base + Math.round(tokens.fast * 0.25)),
    ...enter(rest, timing.base + gap),
  ];
}

/** The old view's copy, laid over the new one with the lists scrolled where they were and the shared subject line hidden. */
function layCopy(out: OutgoingView): void {
  placeInPanel(out.panel, out.copy, out.box);
  const mirrored = out.copy.querySelectorAll("*");
  for (const [index, top] of out.scrolls) {
    const node = mirrored[index];
    if (node) node.scrollTop = top;
  }
  for (const subject of out.copy.querySelectorAll<HTMLElement>('[data-view-part="subject"]')) subject.style.visibility = "hidden";
}

/** The name that glides into the heading, or the heading sliding to its new place; reduced motion has neither. */
function chooseGlide(out: OutgoingView, root: HTMLElement, tokens: MotionTokens, reduced: boolean, timing: Timing): Glide | null {
  if (reduced) return null;
  if (timing.hasName) return nameGlide(out, root, tokens, timing.heightDelay);
  const both = out.headingTop !== null && root.querySelector(HEADING) !== null && out.copy.querySelector(HEADING) !== null;
  return both ? headingGlide(out, root, tokens, timing.span) : null;
}

/** The panel's height glides to the new view's height; reduced motion snaps it once the old view has cleared. */
function heightAnimations(out: OutgoingView, tokens: MotionTokens, reduced: boolean, timing: Timing): Animation[] {
  if (Math.abs(timing.targetHeight - out.panelHeight) <= 1) return [];
  const options = reduced ? { duration: 1, easing: "linear" } : { duration: timing.span, easing: tokens.ease };
  return [out.panel.animate([{ height: `${out.panelHeight}px` }, { height: `${timing.targetHeight}px` }], { ...options, delay: timing.heightDelay, fill: "both" })];
}

/**
 * Plays a view change: the old view clears, the panel's height glides, and the new view's text arrives once that space
 * is empty. `root` already holds the new view. Nothing here delays React: the new view is real and focusable from the
 * first frame, and everything else is a clone inside the clipping panel.
 */
export function startViewChange(out: OutgoingView, root: HTMLElement): ViewChange {
  const tokens = readMotionTokens();
  const reduced = prefersReducedMotion();
  layCopy(out);

  const timing = timingOf(out, root, tokens, reduced);
  const glide = chooseGlide(out, root, tokens, reduced, timing);
  const slide = reduced || glide ? 0 : 8 * out.direction;
  const animations = [
    ...clearAnimations(out, tokens, reduced, slide),
    ...arrivalAnimations(out, root, tokens, reduced, glide !== null, timing, slide),
    ...(glide ? glide.animations : []),
    ...heightAnimations(out, tokens, reduced, timing),
  ];

  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    cancelAll(animations);
    out.copy.remove();
    glide?.cleanup();
  };
  return { end, finished: allSettled(animations).then(end) };
}
