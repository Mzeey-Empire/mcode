import { BrowserWindow } from "electron";
import * as NodePath from "node:path";

import { logger } from "@mcode/shared";

import type {
  PreviewWebviewAttachParams,
  PreviewWebviewPreferences,
} from "../../preview/index.js";
import { getWindowIconPath } from "./icon-path.js";

const RENDERER_CONSOLE_ERROR_MAX_LENGTH = 2 * 1024;
const RENDERER_CONSOLE_FORWARD_LIMIT = 30;
const RENDERER_CONSOLE_FORWARD_WINDOW_MS = 60_000;

/**
 * Forward renderer console errors to the local log file. Packaged builds keep
 * DevTools closed, so error-level console output (including React's render
 * failure dump) is otherwise unreachable when diagnosing field crashes.
 */
function forwardRendererConsoleErrors(window: BrowserWindow, own?: (release: () => void) => void): void {
  const contents = window.webContents;
  const forwardedAt: number[] = [];
  const listener = (details: Electron.Event<Electron.WebContentsConsoleMessageEventParams>) => {
    if (details.level !== "error" || typeof details.message !== "string") return;
    // Benign browser notification: deferred ResizeObserver deliveries still
    // run next frame. Forwarding it only floods the log.
    if (details.message.startsWith("ResizeObserver loop")) return;
    const now = Date.now();
    while (forwardedAt.length > 0 && now - forwardedAt[0]! > RENDERER_CONSOLE_FORWARD_WINDOW_MS) {
      forwardedAt.shift();
    }
    if (forwardedAt.length >= RENDERER_CONSOLE_FORWARD_LIMIT) return;
    forwardedAt.push(now);
    logger.error("Renderer console error", {
      message: details.message.slice(0, RENDERER_CONSOLE_ERROR_MAX_LENGTH),
      sourceId: details.sourceId,
      line: details.lineNumber,
    });
  };
  contents.on("console-message", listener);
  own?.(() => contents.removeListener("console-message", listener));
}

// A dead renderer leaves a blank window and no page to ask, so the main
// process log is the only place its reason and exit code survive.
function logRendererProcessGone(window: BrowserWindow, own?: (release: () => void) => void): void {
  const contents = window.webContents;
  const listener = (_event: Electron.Event, details: Electron.RenderProcessGoneDetails) => {
    logger.error(`Renderer process gone: ${details.reason} (exit code ${details.exitCode})`, {
      reason: details.reason,
      exitCode: details.exitCode,
    });
  };
  contents.on("render-process-gone", listener);
  own?.(() => contents.removeListener("render-process-gone", listener));
}

/** Per-window Preview, Spellcheck, and Server Runtime operations. */
export interface DesktopWindowLifecycleHooks {
  /** Record the first native ready-to-show event for this launch. */
  readonly onReadyToShow?: () => void;
  /** Dispose Preview state for a closing window. */
  readonly disposePreviewForWindow: (window: BrowserWindow) => void;
  /** Dispose Browser Automation state for a closing window. */
  readonly disposeBrowserAutomationForWindow: (windowId: number) => void;
  /** Harden a newly attached Preview webview. */
  readonly hardenPreviewWebviewAttachment: (
    webPreferences: PreviewWebviewPreferences,
    params: PreviewWebviewAttachParams,
    guestPreloadPath: string,
    windowId: number,
  ) => boolean;
  /** Resolve the fixed Preview guest preload path. */
  readonly resolvePreviewGuestPreloadPath: (mainBundleDirectory: string) => string;
  /** Attach Spellcheck to a created window. */
  readonly setupSpellcheck: (window: BrowserWindow) => void | (() => void);
  /** Attach Server Runtime transport to a created window. */
  readonly attachServerWindow: (window: BrowserWindow) => void;
}

/** Dependencies for creating one behavior-preserving desktop window. */
export interface CreateWindowDependencies {
  /** Platform selected by the Electron composition root. */
  readonly platform: NodeJS.Platform;
  /** Product name for this build, such as "Mcode (Dev)". */
  readonly displayName: string;
  /** Return whether the desktop runs in development mode. */
  readonly isDesktopDev: () => boolean;
  /** Background painted before the page, matching the last used theme. */
  readonly backgroundColor: string;
  /** Load hidden during an app update; the launch controller reveals it at ready. */
  readonly show?: boolean;
  /** Per-window feature hooks. */
  readonly hooks: DesktopWindowLifecycleHooks;
  /** Register exact native resource release with this window's child scope. */
  readonly own?: (release: () => void) => void;
}

/** Create and wire one main BrowserWindow. */
export function createWindow(
  dependencies: CreateWindowDependencies,
): BrowserWindow {
  const window = new BrowserWindow({
    width: 1200,
    height: 800,
    title: dependencies.displayName,
    icon: getWindowIconPath(dependencies.platform),
    // On Windows, ready-to-show can remain pending until shown. Updated launches show at server readiness instead.
    show: dependencies.show ?? true,
    backgroundColor: dependencies.backgroundColor,
    autoHideMenuBar: true,
    ...(dependencies.platform === "darwin"
      ? {
          titleBarStyle: "hiddenInset" as const,
          // y centres the 12px lights on the renderer's 48px header row.
          trafficLightPosition: { x: 14, y: 18 },
        }
      : {
          titleBarStyle: "hidden" as const,
          titleBarOverlay: {
            color: "#00000000",
            // Dark-theme --color-muted (oklch(65% 0.005 260)) as sRGB hex.
            symbolColor: "#8d8f92",
            // 48 CSS px: Electron computes the usable overlay height as
            // ceil(height * scaleFactor) / scaleFactor, so at 125%/150%
            // display scaling a 40px overlay renders taller than a 40px
            // header and the caption buttons get clipped. Keep this in sync
            // with the 48px sidebar and canvas header rows in the renderer.
            height: 48,
          },
        }),
    webPreferences: {
      preload: NodePath.join(__dirname, "../preload/preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      // Documented explicitly; defaults to true in Electron but we set it
      // here for clarity. The load-bearing call is setSpellCheckerLanguages().
      spellcheck: true,
      // Phase D of the in-app browser rewrite: enable <webview> so the
      // renderer can host a guest WebContents whose id is later adopted by
      // the Browser automation host. webview-tag carries Chromium guest
      // process risks; the will-attach-webview hook below clamps webPreferences
      // and we never expose nodeIntegrationInSubFrames.
      webviewTag: true,
      // Chromium DevTools only in `bun run dev:desktop` (ELECTRON_RENDERER_URL).
      // Packaged releases and local `bun run prod` keep DevTools disabled.
      devTools: dependencies.isDesktopDev(),
      // Agents keep streaming while the window is minimized. With throttling, a minimized window's
      // renderer barely runs, so the chat falls behind and takes seconds to catch up on restore.
      backgroundThrottling: false,
    },
  });

  const own = dependencies.own ?? (() => {});
  own(() => { if (!window.isDestroyed()) window.destroy(); });
  window.setMenuBarVisibility(false);
  const contents = window.webContents;
  // The page loads with <title>Mcode</title>; without this it would replace the stage label.
  const preventTitle = (event: Electron.Event) => event.preventDefault();
  window.on("page-title-updated", preventTitle);
  own(() => window.removeListener("page-title-updated", preventTitle));
  forwardRendererConsoleErrors(window, own);
  logRendererProcessGone(window, own);
  forwardFullScreenState(window, own);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    dependencies.hooks.disposePreviewForWindow(window);
    dependencies.hooks.disposeBrowserAutomationForWindow(window.id);
  };
  window.once("closed", release);
  own(() => { window.removeListener("closed", release); release(); });

  const attach = (event: Electron.Event, webPreferences: Electron.WebPreferences, params: Record<string, string>) => {
    const allowed = dependencies.hooks.hardenPreviewWebviewAttachment(
      webPreferences,
      params,
      dependencies.hooks.resolvePreviewGuestPreloadPath(__dirname),
      window.id,
    );
    if (!allowed) event.preventDefault();
  };
  contents.on("will-attach-webview", attach);
  own(() => contents.removeListener("will-attach-webview", attach));

  const ready = () => dependencies.hooks.onReadyToShow?.();
  window.once("ready-to-show", ready);
  own(() => window.removeListener("ready-to-show", ready));

  if (process.env.ELECTRON_RENDERER_URL) {
    window.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    window.loadFile(NodePath.join(__dirname, "../renderer/index.html"));
  }

  if (dependencies.isDesktopDev()) {
    const openDevTools = () => {
      if (!window.isDestroyed()) {
        window.webContents.openDevTools({ mode: "right" });
      }
    };
    contents.once("did-finish-load", openDevTools);
    own(() => contents.removeListener("did-finish-load", openDevTools));
  }

  const releaseSpellcheck = dependencies.hooks.setupSpellcheck(window);
  if (releaseSpellcheck) own(releaseSpellcheck);
  dependencies.hooks.attachServerWindow(window);

  return window;
}

// The renderer drops the macOS traffic-light reserve in full screen. Resend on
// every load so a reload while full screen does not start from a stale default.
// The events carry their own state because Windows fires them before
// isFullScreen() flips.
function forwardFullScreenState(window: BrowserWindow, own?: (release: () => void) => void): void {
  const contents = window.webContents;
  const send = (fullScreen: boolean) => {
    if (!window.isDestroyed()) window.webContents.send("window:full-screen", fullScreen);
  };
  const enter = () => send(true);
  const leave = () => send(false);
  const loaded = () => send(window.isFullScreen());
  window.on("enter-full-screen", enter);
  window.on("leave-full-screen", leave);
  contents.on("did-finish-load", loaded);
  own?.(() => {
    window.removeListener("enter-full-screen", enter);
    window.removeListener("leave-full-screen", leave);
    contents.removeListener("did-finish-load", loaded);
  });
}
