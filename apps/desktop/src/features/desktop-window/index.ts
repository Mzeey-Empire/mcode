import { app, BrowserWindow, ipcMain, Menu, nativeTheme, type BrowserWindow as BrowserWindowType } from "electron";
import { startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Context, Effect, Exit, Layer, Scope } from "effect";

import { ThemeSchema, type Theme } from "@mcode/contracts/models/settings";
import { logger } from "@mcode/shared";

import { isVisualPreviewWindow } from "../visual-preview/index.js";
import {
  attachCloseGuard,
  type CloseGuardDependencies,
} from "./lifecycle/close-guard.js";
import {
  createWindow,
  type DesktopWindowLifecycleHooks,
} from "./lifecycle/create-window.js";
import {
  readWindowThemeHint,
  WINDOW_THEME_CHANNEL,
  windowBackgroundColor,
  writeWindowThemeHint,
} from "./lifecycle/window-theme.js";
import { configureApplicationMenu } from "./menu/application-menu.js";
import { registerDesktopWindowActionHandler } from "./actions/handlers.js";
import { installMainWindowNavigationPolicy } from "./navigation/main-window-policy.js";
import { registerThreadNotificationHandler } from "./notifications/handler.js";
import { registerExternalUrlHandler, type WorkspacePreviewUrlResolver } from "./navigation/external-url.js";

/** Dependencies for the Desktop Window feature entry point. */
export interface DesktopWindowFeatureDependencies {
  /** Platform selected by the Electron composition root. */
  readonly platform: NodeJS.Platform;
  /** Product name for this build, such as "Mcode (Dev)". */
  readonly displayName: string;
  /** Return whether the desktop runs in development mode. */
  readonly isDesktopDev: () => boolean;
  /** Per-window Preview, Spellcheck, and Server Runtime operations. */
  readonly lifecycleHooks: DesktopWindowLifecycleHooks;
  /** Active-agent close confirmation dependencies. */
  readonly closeGuard: CloseGuardDependencies;
  /** Theme preference file the main process reads before the renderer can read localStorage. */
  readonly windowThemeHintPath: string;
  /** Resolve workspace Preview URLs for the process-owned IPC handler. */
  readonly resolveWorkspacePreviewUrl?: WorkspacePreviewUrlResolver;
}

/** The public operations provided by the Desktop Window feature. */
export interface DesktopWindowFeature {
  /** Return the live main window, or null once it has closed. */
  readonly getMainWindow: () => BrowserWindowType | null;
  /** Create and install one main window. */
  readonly createWindow: (options?: { show?: boolean }) => BrowserWindowType;
  /** Recreate the main window only when no window exists. */
  readonly recreateWindowIfNeeded: () => BrowserWindowType | null;
  /** Own a dock activation callback until explicitly removed or the process scope closes. */
  readonly registerActivation: (listener: () => void) => () => void;
}

/** Return the icon path owned by the Desktop Window feature. */
export { getWindowIconPath } from "./lifecycle/icon-path.js";

/** Create the Desktop Window feature and register its native capabilities. */
export function createDesktopWindowFeature(
  dependencies: DesktopWindowFeatureDependencies,
  lifetime?: Scope.Closeable,
  runner?: BoundaryRunner<never>,
): DesktopWindowFeature {
  const start = runner?.start ?? startBoundary;
  let mainWindow: BrowserWindowType | null = null;
  const own = (release: () => void) => {
    if (lifetime) start(Scope.addFinalizer(lifetime, Effect.sync(release)));
  };
  const isDisposed = () => lifetime?.state._tag === "Closed";

  configureApplicationMenu({
    platform: dependencies.platform,
    displayName: dependencies.displayName,
    getMainWindow: () => mainWindow,
  });
  own(() => Menu.setApplicationMenu(null));
  own(registerDesktopWindowActionHandler(runner));
  const notifications = registerThreadNotificationHandler(() => mainWindow, runner);
  own(notifications.dispose);
  if (dependencies.resolveWorkspacePreviewUrl) own(registerExternalUrlHandler(dependencies.resolveWorkspacePreviewUrl, runner));
  if (lifetime) {
    const allClosed = () => { if (!isDisposed() && dependencies.platform !== "darwin") app.quit(); };
    app.on("window-all-closed", allClosed);
    own(() => app.removeListener("window-all-closed", allClosed));
  }
  // Held in memory so a window re-created before the hint write lands still opens in the latest theme.
  let theme: Theme | null = null;
  // The preference the hint file holds once queued writes land, or null when the latest write failed.
  let savedTheme: Theme | null = null;
  let latestWrite = 0;
  let pendingThemeWrite = Promise.resolve();
  if (lifetime) start(Scope.addFinalizer(lifetime, Effect.promise(() => pendingThemeWrite)));
  const currentTheme = (): Theme => {
    if (theme === null) theme = savedTheme = readWindowThemeHint(dependencies.windowThemeHintPath);
    return theme;
  };
  const currentBackground = (): string =>
    windowBackgroundColor(currentTheme(), nativeTheme.shouldUseDarkColors);

  const reportTheme = (event: Electron.IpcMainEvent, reported: unknown) => {
    if (isDisposed()) return;
    const parsed = ThemeSchema.safeParse(reported);
    if (!mainWindow || event.sender !== mainWindow.webContents || !parsed.success) return;
    // Loads savedTheme from the hint file before the report is compared with it.
    currentTheme();
    theme = parsed.data;
    mainWindow.setBackgroundColor(currentBackground());
    if (parsed.data === savedTheme) return;
    savedTheme = parsed.data;
    const write = ++latestWrite;
    pendingThemeWrite = writeWindowThemeHint(dependencies.windowThemeHintPath, parsed.data).catch((error: unknown) => {
      // Writes run in order, so a newer queued write still decides what the file holds.
      if (write === latestWrite) savedTheme = null;
      logger.warn("Window theme hint write failed", { error: String(error) });
    });
  };
  ipcMain.on(WINDOW_THEME_CHANNEL, reportTheme);
  own(() => ipcMain.removeListener(WINDOW_THEME_CHANNEL, reportTheme));
  const updateTheme = () => {
    if (isDisposed()) return;
    if (currentTheme() === "system") mainWindow?.setBackgroundColor(currentBackground());
  };
  nativeTheme.on("updated", updateTheme);
  own(() => nativeTheme.removeListener("updated", updateTheme));

  const create = (options?: { show?: boolean }): BrowserWindowType => {
    if (isDisposed()) throw new Error("Desktop windows are disposed");
    const scope = lifetime ? Scope.forkUnsafe(lifetime) : undefined;
    const ownWindow = scope ? (release: () => void) => { start(Scope.addFinalizer(scope, Effect.sync(release))); } : undefined;
    const window = createWindow({
      platform: dependencies.platform,
      displayName: dependencies.displayName,
      isDesktopDev: dependencies.isDesktopDev,
      backgroundColor: currentBackground(),
      show: options?.show,
      hooks: dependencies.lifecycleHooks,
      own: ownWindow,
    });
    const created = window;
    installMainWindowNavigationPolicy(window, undefined, ownWindow);
    attachCloseGuard(window, dependencies.closeGuard, ownWindow);
    ownWindow?.(() => notifications.closeWindow(created));
    mainWindow = window;
    const closed = () => {
      if (mainWindow === created) mainWindow = null;
      if (scope) start(Scope.close(scope, Exit.void));
    };
    window.once("closed", closed);
    ownWindow?.(() => {
      created.removeListener("closed", closed);
      if (mainWindow === created) mainWindow = null;
    });
    return window;
  };

  return {
    getMainWindow: () => mainWindow,
    createWindow: create,
    recreateWindowIfNeeded: () => {
      if (BrowserWindow.getAllWindows().some((window) => !isVisualPreviewWindow(window))) return null;
      return create();
    },
    registerActivation: (listener) => {
      if (isDisposed()) throw new Error("Desktop windows are disposed");
      const activate = () => { if (!isDisposed()) listener(); };
      app.on("activate", activate);
      const release = () => app.removeListener("activate", activate);
      own(release);
      return release;
    },
  };
}

/** Owns desktop process registrations and one child scope per native window. */
export class DesktopWindow extends Context.Service<DesktopWindow, {
  readonly open: (dependencies: DesktopWindowFeatureDependencies, runner: BoundaryRunner<never>) => Effect.Effect<DesktopWindowFeature>;
}>()("@mcode/desktop/DesktopWindow") {}

/** Compose desktop windows into the existing desktop runtime. */
export const DesktopWindowLive = Layer.effect(DesktopWindow)(Effect.gen(function* () {
  const lifetime = yield* Scope.make();
  let feature: DesktopWindowFeature | undefined;
  yield* Effect.addFinalizer((exit) => Scope.close(lifetime, exit));
  return {
    open: (dependencies: DesktopWindowFeatureDependencies, runner: BoundaryRunner<never>) => Effect.sync(() => feature ??= createDesktopWindowFeature(dependencies, lifetime, runner)),
  };
}));

export {
  openExternalUrl,
  registerExternalUrlHandler,
} from "./navigation/external-url.js";
export type {
  WorkspacePreviewUrlResolution,
  WorkspacePreviewUrlResolver,
} from "./navigation/external-url.js";
export { installMainWindowNavigationPolicy } from "./navigation/main-window-policy.js";
export {
  DESKTOP_WINDOW_ACTIONS,
  performDesktopWindowAction,
} from "./actions/window-actions.js";
export type { DesktopWindowAction } from "./actions/window-actions.js";
export { registerDesktopWindowActionHandler } from "./actions/handlers.js";
export { configureApplicationMenu } from "./menu/application-menu.js";
export type {
  ApplicationMenuApi,
  ApplicationMenuOptions,
} from "./menu/application-menu.js";
export { sendDesktopRendererCommand } from "./menu/renderer-commands.js";
export type {
  DesktopRendererCommand,
  RendererCommandWindowLookup,
} from "./menu/renderer-commands.js";
export type {
  CloseGuardDependencies,
  CloseGuardMessageBoxOptions,
} from "./lifecycle/close-guard.js";
export { attachCloseGuard } from "./lifecycle/close-guard.js";
export { createWindow } from "./lifecycle/create-window.js";
export type {
  CreateWindowDependencies,
  DesktopWindowLifecycleHooks,
} from "./lifecycle/create-window.js";
