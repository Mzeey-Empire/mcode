import type { IpcMain, IpcMainEvent, Session, WebContents } from "electron";
import { Effect } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { PREVIEW_GUEST_CLIPBOARD_TRUST_CHANNEL } from "../contracts/guest-input.js";

const TRUST_LIFETIME_MS = 5_000;

interface ClipboardGuestState {
  readonly webContents: WebContents;
  readonly guestGeneration: number;
  readonly isCurrentSurface: () => boolean;
  documentGeneration: number;
  grant: ClipboardGrant | null;
  dispose: () => void;
}

interface ClipboardGrant {
  readonly guestGeneration: number;
  readonly documentGeneration: number;
  readonly documentUrl: string;
  readonly expiresAt: number;
}

interface ClipboardPermissionContext {
  readonly isMainFrame: boolean;
  readonly requestingOrigin?: string;
  readonly requestingUrl?: string;
}

const guests = new Map<number, ClipboardGuestState>();
const registeredClipboardIpc = new WeakSet<Pick<IpcMain, "on">>();
let clipboardRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary };
let nextGuestGeneration = 0;

function documentUrl(value: string): string | null {
  try {
    const url = new URL(value);
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

function origin(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function contextMatchesDocument(
  context: ClipboardPermissionContext,
  currentDocumentUrl: string,
): boolean {
  if (!context.isMainFrame) return false;
  if (context.requestingUrl !== undefined) {
    return documentUrl(context.requestingUrl) === currentDocumentUrl;
  }
  if (context.requestingOrigin !== undefined) {
    const currentOrigin = origin(currentDocumentUrl);
    return currentOrigin !== null && origin(context.requestingOrigin) === currentOrigin;
  }
  return false;
}

function grantIsValid(
  state: ClipboardGuestState,
  webContents: WebContents,
  grant: ClipboardGrant | null,
  context: ClipboardPermissionContext,
): grant is ClipboardGrant {
  if (!grant || !state.isCurrentSurface()) return false;
  if (grant.expiresAt < Date.now()) return false;
  if (
    grant.guestGeneration !== state.guestGeneration ||
    grant.documentGeneration !== state.documentGeneration
  ) return false;
  const currentDocumentUrl = documentUrl(webContents.getURL());
  if (!currentDocumentUrl || currentDocumentUrl !== grant.documentUrl) return false;
  return contextMatchesDocument(context, currentDocumentUrl);
}

function consumeClipboardGrant(
  webContents: WebContents | null,
  permission: string,
  context: ClipboardPermissionContext,
): boolean {
  if (!webContents) return false;
  const state = guests.get(webContents.id);
  if (!state || state.webContents !== webContents || webContents.isDestroyed()) return false;
  if (permission !== "clipboard-sanitized-write") {
    state.grant = null;
    return false;
  }
  const grant = state.grant;
  state.grant = null;
  return grantIsValid(state, webContents, grant, context);
}

/** Registers the shared fail-closed permission policy for the Preview partition. */
export function registerPreviewClipboardPermissionHandlers(
  previewPartition: Session,
  clipboardIpc: Pick<IpcMain, "on" | "removeListener">,
  runner: BoundaryRunner<never> = clipboardRunner,
): void {
  clipboardRunner = runner;
  previewPartition.setPermissionCheckHandler(
    (webContents, permission, requestingOrigin, details) =>
      consumeClipboardGrant(webContents, permission, {
        isMainFrame: details.isMainFrame,
        requestingOrigin,
        ...(details.requestingUrl ? { requestingUrl: details.requestingUrl } : {}),
      }),
  );
  previewPartition.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      callback(
        consumeClipboardGrant(webContents, permission, {
          isMainFrame: details.isMainFrame,
          requestingUrl: details.requestingUrl,
        }),
      );
    },
  );
  if (registeredClipboardIpc.has(clipboardIpc)) return;
  const onTrustedClick = (event: IpcMainEvent) => {
    if (event.senderFrame !== event.sender.mainFrame) return;
    recordTrustedPreviewClipboardClick(event.sender);
  };
  runner.start(Effect.scoped(Effect.gen(function* () {
    yield* Effect.acquireRelease(Effect.sync(() => {
      registeredClipboardIpc.add(clipboardIpc);
      clipboardIpc.on(PREVIEW_GUEST_CLIPBOARD_TRUST_CHANNEL, onTrustedClick);
    }), () => Effect.sync(() => {
      clipboardIpc.removeListener(PREVIEW_GUEST_CLIPBOARD_TRUST_CHANNEL, onTrustedClick);
      registeredClipboardIpc.delete(clipboardIpc);
    }));
    yield* Effect.never;
  })));
}

/** Tracks one Preview guest and its current main-frame document generation. */
export function registerPreviewClipboardGuest(
  webContents: WebContents,
  isCurrentSurface: () => boolean,
): () => void {
  unregisterPreviewClipboardGuest(webContents);
  const guestGeneration = ++nextGuestGeneration;
  const state: ClipboardGuestState = {
    webContents,
    guestGeneration,
    isCurrentSurface,
    documentGeneration: 0,
    grant: null,
    dispose: () => undefined,
  };
  const onNavigation = (
    _event: unknown,
    _url: string,
    isSameDocument: boolean,
    isMainFrame: boolean,
  ) => {
    if (!isMainFrame || isSameDocument) return;
    state.documentGeneration += 1;
    state.grant = null;
  };
  const onDestroyed = () => unregisterPreviewClipboardGuest(webContents);
  guests.set(webContents.id, state);
  state.dispose = clipboardRunner.start(Effect.scoped(Effect.gen(function* () {
    yield* Effect.acquireRelease(Effect.sync(() => {
      webContents.on("did-start-navigation", onNavigation);
      webContents.once("destroyed", onDestroyed);
    }), () => Effect.sync(() => {
      state.grant = null;
      webContents.removeListener("did-start-navigation", onNavigation);
      webContents.removeListener("destroyed", onDestroyed);
      if (guests.get(webContents.id) === state) guests.delete(webContents.id);
    }));
    yield* Effect.never;
  })));
  return () => unregisterPreviewClipboardGuest(webContents);
}

/** Arms one clipboard write after the fixed preload reports a trusted main-frame click. */
export function recordTrustedPreviewClipboardClick(webContents: WebContents): boolean {
  const state = guests.get(webContents.id);
  if (
    !state ||
    state.webContents !== webContents ||
    webContents.isDestroyed() ||
    !state.isCurrentSurface()
  ) return false;
  const currentDocumentUrl = documentUrl(webContents.getURL());
  if (!currentDocumentUrl) return false;
  state.grant = {
    guestGeneration: state.guestGeneration,
    documentGeneration: state.documentGeneration,
    documentUrl: currentDocumentUrl,
    expiresAt: Date.now() + TRUST_LIFETIME_MS,
  };
  return true;
}

/** Revokes all clipboard trust for one exact Preview guest generation. */
export function unregisterPreviewClipboardGuest(webContents: WebContents): void {
  const state = guests.get(webContents.id);
  if (!state || state.webContents !== webContents) return;
  guests.delete(webContents.id);
  state.dispose();
}
