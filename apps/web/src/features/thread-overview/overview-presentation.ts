import type { RefObject } from "react";
import { useElementWidth } from "@/hooks/useElementWidth";
import { OVERVIEW_DOCK_MIN_CANVAS } from "@/lib/composer-layout";
import { useDiffStore } from "@/stores/diffStore";
import {
  newThreadOverviewKey,
  overviewPresentation,
  threadOverviewKey,
  useOverviewStore,
  type OverviewPresentation,
  type OverviewSubjectKey,
} from "@/stores/overviewStore";

/** A canvas docks the card only with the right panel closed and room left for the composer. */
export function canDockOverview(rightPanelVisible: boolean, canvasWidth: number): boolean {
  return !rightPanelVisible && canvasWidth >= OVERVIEW_DOCK_MIN_CANVAS;
}

/**
 * Where one Overview lives: its store key, and the right panel scope the canvas shows. That panel's
 * visibility decides whether the card can dock, and the card opens its tools there. A new thread's
 * panel scope has no thread id.
 */
export interface OverviewScope {
  readonly key: OverviewSubjectKey;
  readonly workspaceId: string;
  readonly threadId: string | null;
}

/** The Overview scope of a persisted thread. */
export function threadOverviewScope(thread: { id: string; workspace_id: string }): OverviewScope {
  return { key: threadOverviewKey(thread.id), workspaceId: thread.workspace_id, threadId: thread.id };
}

/** The Overview scope of a workspace's new thread. */
export function newThreadOverviewScope(workspaceId: string): OverviewScope {
  return { key: newThreadOverviewKey(workspaceId), workspaceId, threadId: null };
}

/**
 * The Overview scope of a thread that is still starting. It keeps the new-thread card, which has no
 * durable Overview to hand over to yet, but the canvas already shows the thread's own right panel.
 */
export function startingThreadOverviewScope(thread: { id: string; workspace_id: string }): OverviewScope {
  return { key: newThreadOverviewKey(thread.workspace_id), workspaceId: thread.workspace_id, threadId: thread.id };
}

/** The resolved Overview state for one chat canvas. */
export interface OverviewPresentationState {
  dockable: boolean;
  presentation: OverviewPresentation;
}

/**
 * Resolves how an Overview shows on a chat canvas of the given width. The header button and the
 * canvas padding both read this, so they agree on whether the card is docked.
 */
export function useOverviewPresentation(scope: OverviewScope | null, canvasWidth: number): OverviewPresentationState {
  const key = scope?.key ?? null;
  const rightPanelVisible = useDiffStore((s) =>
    scope ? s.getRightPanelVisible(scope.workspaceId, scope.threadId) : false,
  );
  const closed = useOverviewStore((s) => key !== null && s.closedSubjects.has(key));
  const overlay = useOverviewStore((s) => key !== null && s.overlaySubject === key);
  if (!key) return { dockable: false, presentation: "hidden" };
  const dockable = canDockOverview(rightPanelVisible, canvasWidth);
  return { dockable, presentation: overviewPresentation({ closed, overlay, dockable }) };
}

/** A chat canvas's measured width and the Overview presentation that width resolves to. */
export interface CanvasOverview {
  canvasWidth: number;
  overview: OverviewPresentationState;
}

/**
 * Measures the chat canvas element and resolves its Overview, so the canvas padding, the header
 * button, and the card all read one width. A width that crosses the dock threshold commits in the
 * frame it is laid out, so no frame paints a docked card's reserve in a canvas too narrow for it.
 */
export function useCanvasOverview(
  canvasRef: RefObject<HTMLElement | null>,
  scope: OverviewScope | null,
  observeKey?: unknown,
): CanvasOverview {
  const canvasWidth = useElementWidth(canvasRef, observeKey, OVERVIEW_DOCK_MIN_CANVAS);
  return { canvasWidth, overview: useOverviewPresentation(scope, canvasWidth) };
}
