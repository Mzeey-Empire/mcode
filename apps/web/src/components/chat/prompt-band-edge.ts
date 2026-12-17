/** A vertical span in viewport pixels. */
export interface Span {
  readonly top: number;
  readonly bottom: number;
}

/** A box of transcript content in viewport pixels, with the boxes inside it. Measured lazily, so a walk reads only what it visits. */
export interface EdgeBox extends Span {
  /** Boxes in flow order, top to bottom. */
  children(): readonly EdgeBox[];
  /** Line boxes of the text that sits directly in this box. */
  lines(): readonly Span[];
}

/**
 * A box this short is one piece, such as a heading, a tile or a one-line row. Taller boxes are cut
 * between their children and lines, so a long answer never hides more than one line under the band.
 */
const WHOLE_PIECE_MAX_PX = 48;

const crossesEdge = (span: Span, edge: number) => span.top < edge && span.bottom > edge;

/**
 * Empty space this thin below a box's last content is its own padding, such as a bubble's bottom padding.
 * Left showing, it reads as an empty strip under the band.
 */
const TRAILING_PADDING_MAX_PX = 24;

/**
 * What a user row holds below its text: the bubble's bottom padding, the gap and the footer row.
 * Once the text is gone the row is only that tail, which the band should already have replaced.
 */
export const PROMPT_ROW_TAIL_PX = 40;

/**
 * Whether the pinned prompt shows, given where its row ends and the line the band stands on. Judged by the end of
 * the prompt's text, not its row, so the band is up before only the bubble's padding and footer are left under the
 * header. A band already up stays until the text is clearly back, so a row near the line does not flicker.
 */
export function promptBandPinned(rowBottom: number, boundary: number, wasPinned: boolean): boolean {
  return rowBottom - PROMPT_ROW_TAIL_PX <= boundary + (wasPinned ? 4 : -8);
}

/** Index of some child that crosses `edge`, or -1. Children are in flow order, so this bisects. */
function crossingChild(children: readonly EdgeBox[], edge: number): number {
  let low = 0;
  let high = children.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const child = children[middle];
    if (child.bottom <= edge) low = middle + 1;
    else if (child.top >= edge) high = middle - 1;
    else return middle;
  }
  return -1;
}

/** The bottom of `box` when `edge` falls in its own padding below its last content, so the strip goes with the band; else `edge`. */
function trailingPaddingEnd(box: EdgeBox, children: readonly EdgeBox[], edge: number): number {
  // Children are in flow order, so the last one ends the content; reading only it keeps a walk of the scroller cheap.
  const contentEnd = Math.max(...box.lines().map((line) => line.bottom), children.at(-1)?.bottom ?? -Infinity);
  return contentEnd <= edge && box.bottom - edge <= TRAILING_PADDING_MAX_PX ? box.bottom : edge;
}

/**
 * Where the piece of content that `edge` cuts through ends. Returns `edge` when the edge falls between pieces.
 * A band that is solid down to this line hides a piece it covers whole, and the piece below it shows whole.
 */
export function pieceEndBelow(box: EdgeBox, edge: number): number {
  if (!crossesEdge(box, edge)) return edge;
  if (box.bottom - box.top <= WHOLE_PIECE_MAX_PX) return box.bottom;
  let end = edge;
  for (const line of box.lines()) {
    if (crossesEdge(line, edge)) end = Math.max(end, line.bottom);
  }
  const children = box.children();
  const found = crossingChild(children, edge);
  if (found < 0) return Math.max(end, trailingPaddingEnd(box, children, edge));
  for (let index = found; index >= 0 && crossesEdge(children[index], edge); index -= 1) {
    end = Math.max(end, pieceEndBelow(children[index], edge));
  }
  for (let index = found + 1; index < children.length && crossesEdge(children[index], edge); index += 1) {
    end = Math.max(end, pieceEndBelow(children[index], edge));
  }
  return end;
}

function textLines(element: Element): Span[] {
  const lines: Span[] = [];
  const range = document.createRange();
  for (const node of element.childNodes) {
    if (node.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) continue;
    range.selectNodeContents(node);
    // jsdom has no layout, so it has no line boxes to read.
    if (typeof range.getClientRects !== "function") continue;
    for (const rect of range.getClientRects()) lines.push({ top: rect.top, bottom: rect.bottom });
  }
  return lines;
}

function boxOf(element: Element): EdgeBox {
  let rect: DOMRect | undefined;
  const measure = () => (rect ??= element.getBoundingClientRect());
  return {
    get top() { return measure().top; },
    get bottom() { return measure().bottom; },
    children: () => Array.from(element.children, boxOf),
    lines: () => textLines(element),
  };
}

/** Custom property on the band that carries the solid extension below it, in px. */
export const PROMPT_BAND_CUT_PROPERTY = "--prompt-band-cut";

/**
 * How far down the pinned prompt band paints solid: its own height plus the extension {@link snapPromptBandEdge} added
 * to hide a cut row whole. A row under either part is not on screen, so a reader of "what is in view" must use this
 * and not the band's height alone.
 */
export function promptBandCover(band: HTMLElement): number {
  const cut = Number.parseFloat(band.style.getPropertyValue(PROMPT_BAND_CUT_PROPERTY));
  return band.getBoundingClientRect().height + (Number.isFinite(cut) ? Math.max(0, cut) : 0);
}

/**
 * Extends the pinned prompt band down to the bottom of the line or tile its edge cuts through in `scroller`,
 * so a row the band reaches is hidden whole or shown whole, never sliced. Measured against the band's own
 * bottom, which the extension is not part of, so the result does not feed back into itself.
 */
export function snapPromptBandEdge(band: HTMLElement, scroller: HTMLElement): void {
  const edge = band.getBoundingClientRect().bottom;
  const end = pieceEndBelow(boxOf(scroller), edge);
  band.style.setProperty(PROMPT_BAND_CUT_PROPERTY, `${Math.max(0, end - edge)}px`);
}
