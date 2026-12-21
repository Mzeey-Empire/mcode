/** Navigation IPC handlers for BrowserSurfaceHost-owned Preview surfaces. */

import { BrowserWindow, ipcMain, shell, type IpcMainInvokeEvent, type WebContents } from "electron";
import { Cause, Effect, Exit } from "effect";
import { logger } from "@mcode/shared";
import type { BoundaryRunner } from "@mcode/shared/effect";
import { ensureThreadTabSet, getActiveTab, getSession, getThreadTabSet, setPreviewLoading, type Bounds, type PreviewSession } from "../state/window-session.js";
import { bumpPerf } from "../observability/perf-counters.js";
import { validateResumeUrl, trustMainProcessFileNavigation } from "./local-file.js";
import { isAllowedHttpUrl, isAllowedPreviewUrl } from "./policy.js";
import { resolvePreviewNavigationTarget, type PreviewResolveNavigationResult } from "./resolve-target.js";
import { loadPreviewGuestUrlEffect, type PreviewGuestLoadResult } from "./guest-navigation.js";
import { onPreviewHidden, onPreviewVisible } from "../tabs/discard-scheduler.js";
import { browserProfiles } from "../security/browser-profiles.js";
import { findAdoptedWebContentsForWindow } from "../surfaces/registry.js";

const MIN_ZOOM_FACTOR = 0.25;
const MAX_ZOOM_FACTOR = 5;

const navigationWork = new WeakMap<BrowserWindow, Set<() => void>>();

/** Interrupts navigation before the closing window's Preview resources are released. */
export function disposeNavigationForWindow(win: BrowserWindow): void {
  for (const stop of navigationWork.get(win) ?? []) stop();
}

function runWindowNavigation<A>(win: BrowserWindow, runner: BoundaryRunner<never>, effect: Effect.Effect<A>, closedResult: A): Promise<A> {
  return new Promise((resolve, reject) => {
    const pending = navigationWork.get(win) ?? new Set<() => void>();
    navigationWork.set(win, pending);
    const work = { interrupt: () => {} };
    const stop = () => work.interrupt();
    work.interrupt = runner.start(Effect.scoped(Effect.gen(function* () {
      yield* Effect.acquireRelease(Effect.sync(() => pending.add(stop)), () => Effect.sync(() => pending.delete(stop)));
      return yield* effect;
    })).pipe(
      Effect.onInterrupt(() => Effect.sync(() => resolve(closedResult))),
      Effect.onExit((exit) => Effect.sync(() => {
        if (Exit.isSuccess(exit)) resolve(exit.value);
        else reject(Cause.squash(exit.cause));
      })),
    ));
  });
}

interface SyncPayload {
  readonly visible: boolean;
  readonly bounds: Bounds | null;
  readonly threadId?: string | null;
  readonly resumeUrlHint?: string | null;
  readonly workspaceId?: string | null;
}

function clampZoomFactor(factor: number): number {
  const safe = Number.isFinite(factor) ? factor : 1;
  const bounded = Math.min(MAX_ZOOM_FACTOR, Math.max(MIN_ZOOM_FACTOR, safe));
  return Math.round(bounded * 100) / 100;
}

function getWindow(event: IpcMainInvokeEvent): BrowserWindow | null {
  const win = BrowserWindow.fromWebContents(event.sender);
  return !win || win.isDestroyed() ? null : win;
}

function getActiveGuest(win: BrowserWindow, session: PreviewSession): WebContents | null {
  const threadId = session.lastPreviewThreadId;
  if (!threadId) return null;
  const tabSet = getThreadTabSet(session, threadId);
  const tab = tabSet?.tabs.find((candidate) => candidate.id === tabSet.activeTabId);
  if (!tab || tab.rendererSurfaceGeneration == null) return null;
  return findAdoptedWebContentsForWindow(win.id, threadId, tab.id, tab.rendererSurfaceGeneration);
}

function roundedBounds(bounds: Bounds | null): Bounds | null {
  if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) return null;
  if (bounds.width < 4 || bounds.height < 4) return null;
  return { x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) };
}

function updateSyncScope(session: PreviewSession, payload: SyncPayload, bounds: Bounds | null): void {
  const workspaceId = payload.workspaceId;
  session.workspaceId = typeof workspaceId === "string" && workspaceId.trim().length > 0 ? workspaceId.trim() : null;
  if (!bounds) return;
  session.lastBounds = bounds;
  if (payload.threadId !== null && payload.threadId !== undefined) ensureThreadTabSet(session, payload.threadId);
  session.lastPreviewThreadId = payload.threadId ?? null;
}

function permittedResumeHint(value: string | null | undefined): string | null {
  const hint = value?.trim() ?? "";
  return hint.length > 0 && isAllowedPreviewUrl(hint) ? hint : null;
}

function updateVisiblePreview(win: BrowserWindow, session: PreviewSession, payload: SyncPayload, runner: BoundaryRunner<never>): Promise<void> {
  const threadId = payload.threadId;
  if (!threadId) return Promise.resolve();
  return runWindowNavigation(win, runner, Effect.gen(function* () {
    const safeHint = yield* Effect.promise(() => validateResumeUrl(permittedResumeHint(payload.resumeUrlHint)));
    const activeTab = getActiveTab(session, threadId);
    if (!activeTab.resumeUrl && !activeTab.userCreatedBlank && safeHint) activeTab.resumeUrl = safeHint;
    session.resumePreviewUrl = activeTab.resumeUrl;
    session.lastFavicons = activeTab.faviconUrl ? [activeTab.faviconUrl] : [];
    onPreviewVisible(win, session, runner);
  }), undefined);
}

async function handleSync(event: IpcMainInvokeEvent, payload: SyncPayload, runner: BoundaryRunner<never>): Promise<void> {
  const win = getWindow(event);
  if (!win) return;
  const session = getSession(win);
  const bounds = roundedBounds(payload.bounds);
  bumpPerf("setPanelBoundsCalls");
  updateSyncScope(session, payload, bounds);
  if (!payload.visible || !bounds) {
    onPreviewHidden(win, session, runner);
    return;
  }
  await updateVisiblePreview(win, session, payload, runner);
}

async function handleResolveNavigation(event: IpcMainInvokeEvent, url: string, workspacePath: string | null | undefined, runner: BoundaryRunner<never>): Promise<PreviewResolveNavigationResult> {
  const win = getWindow(event);
  const closedResult = { ok: false, error: "no-window" } as const;
  if (!win) return closedResult;
  return runWindowNavigation(win, runner, Effect.promise(() => resolvePreviewNavigationTarget(url, workspacePath)), closedResult);
}

function getNavigableGuest(event: IpcMainInvokeEvent): { win: BrowserWindow; session: PreviewSession; guest: WebContents } | null {
  const win = getWindow(event);
  if (!win) return null;
  return getNavigableGuestForWindow(win);
}

function getNavigableGuestForWindow(win: BrowserWindow): { win: BrowserWindow; session: PreviewSession; guest: WebContents } | null {
  const session = getSession(win);
  const guest = getActiveGuest(win, session);
  return guest ? { win, session, guest } : null;
}

function guestDestroyed(guest: WebContents): Effect.Effect<PreviewGuestLoadResult> {
  return Effect.callback((resume) => {
    const destroyed = () => resume(Effect.succeed({ status: "failed", url: "" }));
    if (guest.isDestroyed()) {
      destroyed();
      return;
    }
    guest.once("destroyed", destroyed);
    return Effect.sync(() => guest.removeListener("destroyed", destroyed));
  });
}

function handleNavigate(event: IpcMainInvokeEvent, url: string, workspacePath: string | null | undefined, runner: BoundaryRunner<never>): Promise<{ ok: true } | { ok: false; error: string }> {
  const win = getWindow(event);
  const closedResult = { ok: false, error: "no-window" } as const;
  if (!win) return Promise.resolve(closedResult);
  return runWindowNavigation(win, runner, Effect.gen(function* () {
    const resolved = yield* Effect.promise(() => resolvePreviewNavigationTarget(url, workspacePath));
    if (!resolved.ok) return resolved;
    const context = getNavigableGuestForWindow(win);
    if (!context) return { ok: false, error: "preview-unavailable" } as const;
    const activeTab = context.session.lastPreviewThreadId ? getActiveTab(context.session, context.session.lastPreviewThreadId) : null;
    logger.info("Preview: user navigated", { url: resolved.url });
    setPreviewLoading(context.win, context.session, true);
    trustMainProcessFileNavigation(context.session, resolved.url);
    const result = yield* Effect.raceFirst(guestDestroyed(context.guest), loadPreviewGuestUrlEffect(context.guest, resolved.url));
    if (result.status === "failed") return { ok: false, error: "navigation-failed" } as const;
    context.session.resumePreviewUrl = resolved.url;
    if (activeTab) activeTab.resumeUrl = resolved.url;
    return { ok: true } as const;
  }), closedResult);
}

function handleHistory(event: IpcMainInvokeEvent, direction: "back" | "forward"): boolean {
  const context = getNavigableGuest(event);
  if (!context) return false;
  const canNavigate = direction === "back" ? context.guest.canGoBack() : context.guest.canGoForward();
  if (!canNavigate) return false;
  setPreviewLoading(context.win, context.session, true);
  if (direction === "back") context.guest.goBack();
  else context.guest.goForward();
  return true;
}

function reloadActiveGuest(event: IpcMainInvokeEvent, ignoreCache: boolean): void {
  const context = getNavigableGuest(event);
  if (!context) return;
  setPreviewLoading(context.win, context.session, true);
  if (ignoreCache) context.guest.reloadIgnoringCache();
  else context.guest.reload();
}

async function clearPreviewStorage(event: IpcMainInvokeEvent, operation: "cookies" | "cache", runner: BoundaryRunner<never>): Promise<void> {
  const context = getNavigableGuest(event);
  const workspaceId = context?.session.workspaceId;
  if (!context || !workspaceId) return;
  if (context.guest.session !== browserProfiles.sessionForWorkspace(workspaceId)) return;
  await runWindowNavigation(context.win, runner, Effect.promise(() => browserProfiles.clear(workspaceId, operation)), undefined);
}

function getZoom(event: IpcMainInvokeEvent): number {
  const context = getNavigableGuest(event);
  return context ? clampZoomFactor(context.guest.getZoomFactor()) : 1;
}

function setZoom(event: IpcMainInvokeEvent, factor: number): number {
  const context = getNavigableGuest(event);
  if (!context) return 1;
  const clamped = clampZoomFactor(factor);
  context.guest.setZoomFactor(clamped);
  return clamped;
}

function openActiveUrlExternally(event: IpcMainInvokeEvent): void {
  const context = getNavigableGuest(event);
  const url = context?.guest.getURL();
  if (!url || !isAllowedHttpUrl(url)) return;
  void shell.openExternal(url).catch(() => undefined);
}

function getNavigationState(event: IpcMainInvokeEvent): { canGoBack: boolean; canGoForward: boolean } {
  const context = getNavigableGuest(event);
  return context ? { canGoBack: context.guest.canGoBack(), canGoForward: context.guest.canGoForward() } : { canGoBack: false, canGoForward: false };
}

/** Registers the Preview navigation IPC handlers. */
export function registerNavigationHandlers(runner: BoundaryRunner<never>): void {
  ipcMain.handle("preview:sync", (event, payload: SyncPayload) => handleSync(event, payload, runner));
  ipcMain.handle("preview:resolve-navigation", (event, url: string, workspacePath?: string | null) => handleResolveNavigation(event, url, workspacePath, runner));
  ipcMain.handle("preview:navigate", (event, url: string, workspacePath?: string | null) => handleNavigate(event, url, workspacePath, runner));
  ipcMain.handle("preview:go-back", (event) => handleHistory(event, "back"));
  ipcMain.handle("preview:go-forward", (event) => handleHistory(event, "forward"));
  ipcMain.handle("preview:reload", (event) => reloadActiveGuest(event, false));
  ipcMain.handle("preview:force-reload", (event) => reloadActiveGuest(event, true));
  ipcMain.handle("preview:clear-cookies", (event) => clearPreviewStorage(event, "cookies", runner));
  ipcMain.handle("preview:clear-cache", (event) => clearPreviewStorage(event, "cache", runner));
  ipcMain.handle("preview:get-zoom", getZoom);
  ipcMain.handle("preview:set-zoom", setZoom);
  ipcMain.handle("preview:open-external", openActiveUrlExternally);
  ipcMain.handle("preview:get-navigation-state", getNavigationState);
}
