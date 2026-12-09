import { COMPOSER_MIN_WIDTH, PANEL_MIN_WIDTH, PANEL_SPLIT_GAP_PX } from "@/stores/diffStore";
import { useSidebarWidthStore } from "@/components/sidebar/sidebarWidthStore";

/** Live measurements from App layout refs; updated by {@link setLayoutMeasurements}. */
let measuredContentRowWidth = 0;

/** Publishes the current content-row width for layout decisions outside React render (panel open). */
export function setLayoutMeasurements(contentRowWidth: number): void {
  measuredContentRowWidth = contentRowWidth;
}

/** Width of the chat + right-panel split row, or a conservative fallback before mount. */
export function getContentRowWidth(): number {
  if (measuredContentRowWidth > 0) return measuredContentRowWidth;
  return Math.max(COMPOSER_MIN_WIDTH, window.innerWidth - useSidebarWidthStore.getState().width);
}

/**
 * Preferred panel width when it first opens: a fraction (default half) of the
 * content row, clamped so the panel never drops below its minimum and always
 * leaves the composer its minimum width. Lets the panel open to ~50% of the
 * thread view instead of a fixed size, while still degrading to a sane width on
 * narrow viewports.
 */
export function preferredSplitPanelWidth(contentRowWidth: number, fraction = 0.5): number {
  const target = Math.round(contentRowWidth * fraction);
  const max = Math.max(PANEL_MIN_WIDTH, contentRowWidth - COMPOSER_MIN_WIDTH - PANEL_SPLIT_GAP_PX);
  return Math.max(PANEL_MIN_WIDTH, Math.min(target, max));
}

/**
 * Narrowest content row that still docks the panel beside the conversation. Below it, one primary surface shows at a
 * time.
 */
export const RIGHT_PANEL_NARROW_POSTURE_WIDTH = 760;

/**
 * Narrowest the conversation column gets while the panel is docked. Between {@link RIGHT_PANEL_NARROW_POSTURE_WIDTH}
 * and the width that leaves {@link COMPOSER_MIN_WIDTH}, the conversation gives up width rather than the panel
 * covering it.
 */
export const DOCKED_CONVERSATION_MIN_WIDTH = RIGHT_PANEL_NARROW_POSTURE_WIDTH - PANEL_MIN_WIDTH - PANEL_SPLIT_GAP_PX;

/**
 * How the right panel sits beside the conversation. `docked` shares the content row and `full-surface` replaces the
 * conversation. The panel never overlays the conversation, so it never hides the composer.
 */
export type RightPanelPosture = "docked" | "full-surface";

/** Docks the panel while the content row can hold it beside the conversation, and takes the full surface below that. */
export function rightPanelPosture(contentRowWidth: number): RightPanelPosture {
  return contentRowWidth >= RIGHT_PANEL_NARROW_POSTURE_WIDTH ? "docked" : "full-surface";
}

/** Overview card width, from the Paper board. */
export const OVERVIEW_CARD_WIDTH = 340;

/** Overview card offset from the top of the chat canvas, clearing the header. */
export const OVERVIEW_CARD_TOP = 56;

/** Overview card offset from the right edge of the chat canvas. */
export const OVERVIEW_CARD_INSET = 16;

/** The docked card's column at the canvas's right edge, card and gap, from the Paper board. */
export const OVERVIEW_CANVAS_RESERVE = OVERVIEW_CARD_WIDTH + 48;

/** The reading rail's width in px: `--container-reading` (76rem) at the app's 10px root. */
export const READING_RAIL_WIDTH = 760;

/**
 * Right padding the conversation takes beside the docked card. It is zero while the centred reading rail clears the
 * card's column, and otherwise just enough to pull the rail's right edge out of it. Padding moves a centred rail by
 * half its width, hence twice the column.
 */
export function overviewCanvasReserve(canvasWidth: number): number {
  const needed = READING_RAIL_WIDTH + 2 * OVERVIEW_CANVAS_RESERVE - canvasWidth;
  return Math.min(OVERVIEW_CANVAS_RESERVE, Math.max(0, needed));
}

/**
 * {@link overviewCanvasReserve} as CSS, for an element inside a canvas marked `@container` so `100cqw` is the canvas
 * width. Layout resolves it in the frame the canvas resizes. A reserve computed from a measured width lands a frame
 * late and slides the composer under the card while the sidebar animates.
 */
export const OVERVIEW_CANVAS_RESERVE_CSS = `clamp(0px, calc(var(--container-reading) + ${2 * OVERVIEW_CANVAS_RESERVE}px - 100cqw), ${OVERVIEW_CANVAS_RESERVE}px)`;

/**
 * Narrowest chat canvas that docks the card and still leaves the composer its minimum width: the card's column plus a
 * 520px composer between the two 24px gutters the conversation uses while the card is docked.
 */
export const OVERVIEW_DOCK_MIN_CANVAS = OVERVIEW_CANVAS_RESERVE + 520 + 2 * 24;
