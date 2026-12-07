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
function forwardRendererConsoleErrors(window: BrowserWindow): void {
  const forwardedAt: number[] = [];
  window.webContents.on("console-message", (details) => {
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
  });
}

// A dead renderer leaves a blank window and no page to ask, so the main
// process log is the only place its reason and exit code survive.
function logRendererProcessGone(window: BrowserWindow): void {
  window.webContents.on("render-process-gone", (_event, details) => {
    logger.error(`Renderer process gone: ${details.reason} (exit code ${details.exitCode})`, {
      reason: details.reason,
      exitCode: details.exitCode,
    });
  });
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
  readonly setupSpellcheck: (window: BrowserWindow) => void;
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

  window.setMenuBarVisibility(false);
  // The page loads with <title>Mcode</title>; without this it would replace the stage label.
  window.on("page-title-updated", (event) => event.preventDefault());
  forwardRendererConsoleErrors(window);
  logRendererProcessGone(window);
  forwardFullScreenState(window);

  window.once("closed", () => {
    dependencies.hooks.disposePreviewForWindow(window);
    dependencies.hooks.disposeBrowserAutomationForWindow(window.id);
  });

  window.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    const allowed = dependencies.hooks.hardenPreviewWebviewAttachment(
      webPreferences,
      params,
      dependencies.hooks.resolvePreviewGuestPreloadPath(__dirname),
      window.id,
    );
    if (!allowed) event.preventDefault();
  });

  window.once("ready-to-show", () => dependencies.hooks.onReadyToShow?.());

  if (process.env.ELECTRON_RENDERER_URL) {
    window.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    window.loadFile(NodePath.join(__dirname, "../renderer/index.html"));
  }

  if (dependencies.isDesktopDev()) {
    window.webContents.once("did-finish-load", () => {
      if (!window.isDestroyed()) {
        window.webContents.openDevTools({ mode: "right" });
      }
    });
  }

  dependencies.hooks.setupSpellcheck(window);
  dependencies.hooks.attachServerWindow(window);

  return window;
}

// The renderer drops the macOS traffic-light reserve in full screen. Resend on
// every load so a reload while full screen does not start from a stale default.
// The events carry their own state because Windows fires them before
// isFullScreen() flips.
function forwardFullScreenState(window: BrowserWindow): void {
  const send = (fullScreen: boolean) => {
    if (!window.isDestroyed()) window.webContents.send("window:full-screen", fullScreen);
  };
  window.on("enter-full-screen", () => send(true));
  window.on("leave-full-screen", () => send(false));
  window.webContents.on("did-finish-load", () => send(window.isFullScreen()));
}
