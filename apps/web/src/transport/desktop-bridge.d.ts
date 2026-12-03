import type { LaunchBridge } from "@mcode/contracts/launch";
import type { RendererLaunchMark } from "@mcode/contracts/launch-telemetry";
import type { AttachmentMeta, OpenInApp } from "./types";
import type { BrowserAutomationControllerState, BrowserAutomationHostDispatch, BrowserAutomationHostDispatchTarget, BrowserAutomationResponse } from "@mcode/contracts/models/browser-automation";
import type { VisualPreviewOutcome, VisualPreviewRequest } from "@mcode/contracts/ws/visual-preview";
import type { BrowserHistory, McodeBrowserCapture } from "@mcode/contracts/models/browser-preview";
import type { BrowserCertificateState } from "@mcode/contracts/models/browser-certificate";
import type { BrowserPerfCounters, BrowserTabSet } from "@mcode/contracts/models/browser-tab";
import type { PreviewPageStatus } from "@mcode/contracts/models/preview-page-status";
import type { Theme } from "@mcode/contracts/models/settings";

/** Discriminated union describing the auto-updater lifecycle state. */
export type UpdateStatus =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "available"; version: string; releaseNotes?: string }
  | { state: "not-available"; version: string }
  | { state: "downloading"; percent: number; bytesPerSecond?: number }
  | { state: "downloaded"; version: string; releaseNotes?: string; installWhenIdle: boolean }
  | { state: "error"; message: string; failedOperation: "check" | "download" | "install" };

/** Desktop answer to an install request; `runningAgents` is null when the count could not be read. */
export type InstallUpdateResult =
  | { readonly kind: "started" }
  | { readonly kind: "agents-running"; readonly runningAgents: number | null }
  | { readonly kind: "refused"; readonly message: string };

/** Safe renderer crash diagnostics sent to the desktop main process. */
export interface RendererCrashReport {
  readonly errorName: string;
  readonly errorMessage?: string;
  readonly errorStack?: string;
  readonly componentStack?: string;
}

/** Local crash dump state reported by the desktop main process. */
export type CrashDumpsState = {
  /** The saved crash dump setting read at launch. */
  enabledAtLaunch: boolean;
  /** The absolute path to Electron's crash dump directory. */
  directory: string;
  /** The total size of local minidumps in bytes. */
  totalBytes: number;
};

/** App version and auto-update controls exposed by the main process. */
interface AppBridge {
  /** Read the running app version (from package.json at build time). */
  getVersion(): Promise<string>;
  /** The version that last launched successfully before this launch, or null on a fresh install. */
  getPreviousLaunchVersion(): Promise<string | null>;
  /** The release notes saved when the running version was downloaded, or null when none were kept (a manual install). */
  getInstalledReleaseNotes(): Promise<string | null>;
  /** Get the most recent update status without triggering a new check. */
  getUpdateStatus(): Promise<UpdateStatus>;
  /** Manually trigger a check for updates. Resolves with the resulting status. */
  checkForUpdates(): Promise<UpdateStatus>;
  /**
   * Quit and install a downloaded update. Unless `confirmed`, the desktop
   * answers `agents-running` instead of installing while agents run.
   */
  installUpdate(request?: { readonly confirmed?: boolean }): Promise<InstallUpdateResult>;
  /** Arm installation once running agents finish. */
  installWhenIdle(): Promise<void>;
  /** Cancel a scheduled idle installation. */
  cancelInstallWhenIdle(): Promise<void>;
  /** Trigger download of a discovered update (when auto-download is off). */
  downloadUpdate(): Promise<void>;
  /**
   * Switch the updater release line ("stable" or "nightly") and trigger a
   * check. Pass `allowDowngrade: true` when the user has confirmed a
   * nightly → stable rollback (the install will be older than current).
   */
  applyReleaseLine(payload: {
    releaseLine: "stable" | "nightly";
    allowDowngrade?: boolean;
  }): Promise<UpdateStatus>;
  /** Read whether this process started with GPU acceleration on. */
  getHardwareAcceleration?(): Promise<{ enabled: boolean }>;
  /** Read the launch setting and the location and size of local crash dumps. */
  getCrashDumps?(): Promise<CrashDumpsState>;
  /** Delete local crash dumps and return the updated state. */
  deleteCrashDumps?(): Promise<CrashDumpsState>;
  /** Restart the desktop app so launch-time settings take effect. */
  relaunch?(): Promise<void>;
  /** Subscribe to push updates of update-status. Returns the listener for cleanup. */
  onUpdateStatus(
    callback: (status: UpdateStatus) => void,
  ): (...args: unknown[]) => void;
  /** Remove a previously registered update-status listener. */
  offUpdateStatus(listener: (...args: unknown[]) => void): void;
}

/** Bounds that describe the Preview region in the React shell. */
export type PreviewShellBounds = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

/** Result of a preview navigation attempt (http, https, and local file paths). */
export type PreviewNavigateResult =
  { readonly ok: true } | { readonly ok: false; readonly error: string };

/** Result of resolving preview navigation input without loading it. */
export type PreviewResolveNavigationResult =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly error: string };

/** Result of capturing the embedded preview viewport as a PNG for the composer. */
export type PreviewPictureReferenceResult =
  | {
      readonly ok: true;
      readonly meta: AttachmentMeta;
      readonly previewBytes: Uint8Array;
      readonly capture: McodeBrowserCapture;
    }
  | { readonly ok: false; readonly error: string };

/** Complete identity and generation for one renderer-hosted Electron surface. */
export interface PreviewSurfaceRef {
  readonly identity: {
    readonly workspaceId: string;
    readonly scope: {
      readonly kind: "thread" | "workspace";
      readonly id: string;
    };
    readonly tabId: string;
  };
  readonly generation: number;
}

/** Exact renderer surface selected for a Memory Saver discard request. */
export type PreviewSurfaceDiscardRequest = PreviewSurfaceRef;

/** Opener-free popup request for one exact Browser surface generation. */
export interface PreviewPopupRequest {
  readonly sourceSurface: PreviewSurfaceRef;
  readonly address: string;
  readonly initiator: "human" | "agent";
}

/** Typed navigation operation executed by Electron main for one exact surface. */
export type PreviewSurfaceNavigation =
  | { readonly kind: "initial"; readonly address?: string }
  | { readonly kind: "restored"; readonly address: string }
  | { readonly kind: "address"; readonly address: string }
  | { readonly kind: "back" }
  | { readonly kind: "forward" }
  | { readonly kind: "reload" }
  | { readonly kind: "force-reload" };

/** Result returned by a typed Electron Browser surface operation. */
export type PreviewSurfaceBridgeResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly error: string;
      readonly errorCode?: string | number;
      readonly nextGeneration?: number;
    };

/** Opaque Electron surface operations exposed to the renderer. */
export interface PreviewSurfaceBridge {
  /** Captures the last view when this exact adopted surface is hidden. */
  hidden(payload: { readonly surface: PreviewSurfaceRef }): Promise<PreviewSurfaceBridgeResult>;
  /** Registers an inert webview token before the guest can be adopted. */
  prepare(payload: {
    readonly surface: PreviewSurfaceRef;
    readonly adoptionToken: string;
  }): Promise<PreviewSurfaceBridgeResult>;
  /** Adopts the prepared webview without exposing a guest handle to the renderer. */
  adopt(payload: {
    readonly surface: PreviewSurfaceRef;
    readonly adoptionToken: string;
    readonly initialAddress?: string;
  }): Promise<PreviewSurfaceBridgeResult>;
  /** Releases one exact surface generation. */
  release(payload: {
    readonly surface: PreviewSurfaceRef;
    readonly reason: "discard" | "replace" | "dispose" | "loss";
  }): Promise<PreviewSurfaceBridgeResult>;
  /** Executes one validated navigation operation against one exact surface generation. */
  navigate(payload: {
    readonly surface: PreviewSurfaceRef;
    readonly navigation: PreviewSurfaceNavigation;
  }): Promise<PreviewSurfaceBridgeResult>;
  /** Subscribe to popup requests that Electron main denied and mediated. */
  onPopupRequested(callback: (request: PreviewPopupRequest) => void): () => void;
  /** Subscribe to exact-generation Memory Saver discard requests. */
  onDiscardRequested(callback: (request: PreviewSurfaceDiscardRequest) => void): () => void;
}

/** Embedded thread Preview backed by BrowserSurfaceHost. */
interface PreviewBridge {
  sync(payload: {
    visible: boolean;
    bounds: PreviewShellBounds | null;
    threadId?: string | null;
    resumeUrlHint?: string | null;
    /** Active workspace id; scopes preview spill files under the Mcode app data directory. */
    workspaceId?: string | null;
  }): Promise<void>;
  /** Resolve omnibox input to a safe preview URL without loading it. */
  resolveNavigation(
    url: string,
    workspacePath?: string | null,
  ): Promise<PreviewResolveNavigationResult>;
  navigate(
    url: string,
    workspacePath?: string | null,
  ): Promise<PreviewNavigateResult>;
  goBack(): Promise<boolean>;
  goForward(): Promise<boolean>;
  reload(): Promise<void>;
  /** Hard reload that bypasses the guest's HTTP cache (Force reload). */
  forceReload(): Promise<void>;
  /** User-controlled certificate trust for an exact adopted Browser surface. */
  certificate: {
    /** Reads the latest main-frame warning and active host trust. */
    state(surfaceId: PreviewSurfaceRef): Promise<BrowserCertificateState>;
    /** Trusts only the certificate recorded for this surface's failed navigation. */
    proceed(surfaceId: PreviewSurfaceRef, fingerprint: string): Promise<boolean>;
    /** Stops trusting the active HTTPS host and closes existing profile connections. */
    revoke(surfaceId: PreviewSurfaceRef): Promise<void>;
  };
  /** Recent pages and server thumbnails stored in the workspace's local profile. */
  history: {
    /** Lists bounded recent pages and local server thumbnails. */
    list(workspaceId: string): Promise<BrowserHistory>;
    /** Removes a page by its normalized identity. */
    remove(workspaceId: string, url: string): Promise<void>;
  };
  /** Lifecycle of local per-workspace Browser profiles. */
  profiles: {
    /** Remove a server-deleted workspace's browser data. */
    remove(workspaceId: string): Promise<void>;
    /** Remove profiles missing from the complete server workspace list. */
    reconcile(workspaceIds: readonly string[]): Promise<void>;
  };
  /** Clear the current workspace's cookies. */
  clearCookies(): Promise<void>;
  /** Clear the current workspace's HTTP cache. */
  clearCache(): Promise<void>;
  /** Read the guest's current zoom factor (1 = 100%). */
  getZoom(): Promise<number>;
  /** Set the guest's zoom factor; resolves to the clamped factor actually applied. */
  setZoom(factor: number): Promise<number>;
  openExternal(): Promise<void>;
  /** Open Chrome DevTools attached to the guest WebContents (the embedded site, not the host shell). */
  openGuestDevTools(target?: { readonly threadId: string; readonly tabId: string }): Promise<void>;
  /**
   * Subscribe to keyboard chords forwarded from the guest WebContents so the
   * host's keybinding manager can fire app commands while the user is focused
   * inside the preview. The combo string mirrors keybinding JSON ("mod+shift+d").
   * Returns a disposer.
   */
  onShortcutFired(callback: (combo: string) => void): () => void;
  getNavigationState(): Promise<{ canGoBack: boolean; canGoForward: boolean }>;
  /**
   * Arms the Screenshot overlay on the active page; desktop only. A click in
   * the page resolves a viewport image, a drag resolves a region image
   * (`capture.captureKind` says which). Esc in the page, a too-thin drag, or
   * {@link PreviewBridge.cancelCapture} resolves `{ ok: false, error: "cancelled" }`.
   */
  capturePictureReference(): Promise<PreviewPictureReferenceResult>;
  /** Pick an element by hover and click; captures its box as PNG with selector and excerpt; desktop only. */
  capturePictureReferenceElementPick(): Promise<PreviewPictureReferenceResult>;
  /** Captures the visible preview with nothing drawn on it; the renderer marks notes onto a copy. */
  captureAnnotationSnapshot(): Promise<PreviewPictureReferenceResult>;
  /** Deletes workspace-relative preview spill files after the message was sent or the queue dropped them. */
  releaseBrowserCaptureSpills(paths: readonly string[]): Promise<void>;
  /**
   * Single page-status channel for the active tab. The renderer holds one
   * {@link PreviewPageStatus} and derives loading/title/favicon from it.
   */
  onPageStatus(callback: (status: PreviewPageStatus) => void): () => void;
  /** Cancel any in-progress capture operation (region or element-pick). */
  cancelCapture(): Promise<void>;
  /** Multi-tab control surface (Phase A of the in-app browser rewrite). */
  tabs: PreviewTabsBridge;
  /** Live preview perf counters; dev HUD only. */
  getPerfCounters(): Promise<BrowserPerfCounters>;
  /** Generation-bound Electron surface operations for renderer-hosted webviews. */
  surface: PreviewSurfaceBridge;
  /** Bounded provider-neutral operations for adopted visible Browser tabs. */
  automation: PreviewAutomationBridge;
  /** Phase G: design-mode surface. */
  design: PreviewDesignBridge;
}

/** Narrow renderer bridge for the desktop browser automation control kernel. */
export interface PreviewAutomationBridge {
  /** Execute one canonical broker dispatch against its exact adopted target. */
  execute(payload: BrowserAutomationHostDispatch): Promise<BrowserAutomationResponse>;
  /** Acquire serialized desktop control before renderer-owned work begins. */
  beginRendererOperation(payload: BrowserAutomationHostDispatch): Promise<
    | { ok: true; leaseId: string }
    | { ok: false; response: BrowserAutomationResponse }
  >;
  /** Release a renderer operation lease after local work settles. */
  finishRendererOperation(payload: { leaseId: string; succeeded: boolean }): Promise<boolean>;
  /** Cancel one request by its bounded correlation id. */
  cancel(requestId: string): Promise<boolean>;
  /** Resolve a short-lived tab-capture source for one exact adopted target. */
  getMediaSourceId(target: {
    windowId: number;
    threadId: string;
    tabId: string;
    targetGeneration: number;
  }): Promise<
    | { ok: true; mediaSourceId: string; expiresAt: number }
    | { ok: false; error: string }
  >;
  /** Transfer one exact tab from agent control to the human. */
  interrupt(target: { threadId: string; tabId: string }): Promise<boolean>;
  /** Release the user's hold on a thread's Browser so the agent may act again. */
  handBack(target: { threadId: string }): Promise<boolean>;
  /** Clear retained agent presentation after its owning turn completes. */
  releaseAgentControl(target: {
    threadId: string;
    tabId: string;
    controlEpoch: number;
    providerSessionId: string;
  }): Promise<boolean>;
  /** Resolve desktop-main target identity without exposing WebContents. */
  describeTarget(target: {
    threadId: string;
    tabId: string;
  }): Promise<
    | {
        ok: true;
        target: Omit<
          BrowserAutomationHostDispatchTarget,
          "desktopInstanceId" | "connectionGeneration"
        >;
      }
    | { ok: false; error: string }
  >;
  /** Draws the agent cursor inside one tab's page while the renderer records it; false when the tab is unavailable. */
  setRecordingCursor(target: { threadId: string; tabId: string; enabled: boolean }): Promise<boolean>;
  /** Subscribe to agent cursor points, reported before each agent pointer action; validate with BrowserAutomationPointerEventSchema. */
  onPointer(callback: (pointer: unknown) => void): () => void;
  /** Subscribe to controller transitions for adopted tabs in this window. */
  onControllerChanged(callback: (state: BrowserAutomationControllerState) => void): () => void;
  /** Subscribe to Browser host heartbeat pulses owned by Electron main. */
  onHostHeartbeat(callback: () => void): () => void;
}

interface PreviewDesignBridge {
  /** Scrolls the active page to a note, by selector when it names one element, else by document bounds. */
  revealNote(target: {
    selector: string | null;
    bounds: { x: number; y: number; width: number; height: number };
  }): Promise<{ ok: true } | { ok: false; error: string }>;
  setInspect(
    enabled: boolean,
  ): Promise<{ ok: true } | { ok: false; error: string }>;
  setAnnotationGuard(
    enabled: boolean,
  ): Promise<{ ok: true } | { ok: false; error: string }>;
}

/** Wire-side result of a tab IPC call. */
export type PreviewTabIpcResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: string };

/** Mutation result for opening a new or existing page. */
export interface PreviewTabOpenData {
  readonly tabId: string;
  readonly tabs: BrowserTabSet;
}

/** Tab control surface mounted under `desktopBridge.preview.tabs`. */
export interface PreviewTabsBridge {
  list(
    threadId: string,
    workspaceId?: string,
  ): Promise<PreviewTabIpcResult<BrowserTabSet>>;
  open(
    threadId: string,
    workspaceId: string,
    options?: {
      readonly activate?: boolean;
      readonly tabId?: string;
      readonly initialAddress?: string;
    },
  ): Promise<PreviewTabIpcResult<PreviewTabOpenData>>;
  activate(
    threadId: string,
    workspaceId: string,
    tabId: string,
  ): Promise<PreviewTabIpcResult<BrowserTabSet>>;
  updateChrome(
    threadId: string,
    workspaceId: string,
    tabId: string,
    chrome: {
      readonly title: string | null;
      readonly url: string | null;
      readonly faviconUrl: string | null;
    },
  ): Promise<PreviewTabIpcResult<BrowserTabSet>>;
  close(
    threadId: string,
    workspaceId: string,
    tabId: string,
  ): Promise<PreviewTabIpcResult<BrowserTabSet>>;
  closeScope(threadId: string, workspaceId: string): Promise<PreviewTabIpcResult<BrowserTabSet>>;
  /** Subscribe to push-style tab set updates emitted on navigation/favicon/close. */
  onUpdated(callback: (payload: BrowserTabSet) => void): () => void;
}

/** IPC push transport relayed from the Electron main process. */
interface IpcBridge {
  /** Register a callback for push messages forwarded by the main process. */
  onPush(callback: (data: unknown) => void): void;
  /** Register a callback for IPC connection close events. */
  onDisconnect(callback: () => void): void;
  /** Remove all IPC push listeners. */
  off(): void;
}

/** Data pushed from the main process when the user right-clicks in an editable area. */
export interface SpellcheckContextMenuData {
  readonly x: number;
  readonly y: number;
  readonly misspelledWord: string;
  readonly suggestions: readonly string[];
  readonly selectionText: string;
  readonly isEditable: boolean;
  readonly editFlags: {
    readonly canCut: boolean;
    readonly canCopy: boolean;
    readonly canPaste: boolean;
    readonly canSelectAll: boolean;
  };
}

/** Spellcheck IPC bridge for context menu and dictionary management. */
interface SpellcheckBridge {
  /** Listen for context-menu events. Returns the listener ref for targeted cleanup. */
  onContextMenu(
    callback: (data: SpellcheckContextMenuData) => void,
  ): (...args: unknown[]) => void;
  /** Remove a specific context-menu listener. */
  offContextMenu(listener: (...args: unknown[]) => void): void;
  /** Replace the misspelled word under the cursor with the given word. */
  replaceMisspelling(word: string): Promise<void>;
  /** Add a word to the user's custom dictionary. */
  addToDictionary(word: string): Promise<void>;
  /** Paste from clipboard via Electron's native webContents.paste(). */
  paste(): Promise<void>;
}

/**
 * Thin bridge exposed by the Electron preload script for native
 * desktop operations that cannot go through the WebSocket transport
 * (file dialogs, clipboard, editor launching, etc.).
 */
interface DesktopBridge {
  /** Render an inline visual in an isolated hidden Electron window. */
  renderVisualPreview?(request: VisualPreviewRequest): Promise<VisualPreviewOutcome>;
  /** Platform facts, full-screen state, and allowlisted native window actions. */
  window: {
    readonly platform:
      "aix" | "darwin" | "freebsd" | "linux" | "openbsd" | "sunos" | "win32";
    readonly isDevelopment: boolean;
    onCommand(
      callback: (command: DesktopRendererCommand) => void,
    ): (...args: unknown[]) => void;
    offCommand(listener: (...args: unknown[]) => void): void;
    perform(action: DesktopWindowAction): Promise<void>;
    /**
     * Subscribe to the window's full-screen state. Fires immediately with the
     * latest known state, then on every change. Returns an unsubscribe function.
     */
    onFullScreenChange(callback: (fullScreen: boolean) => void): () => void;
  };
  /** Return the URL and IPC path of the local mcode server. */
  getServerUrl(): Promise<{ url: string; ipcPath: string }>;
  /** Report a renderer launch milestone to the desktop host. */
  reportLaunchMark(name: RendererLaunchMark, at: number): void;
  /** The launch card's link to the desktop. Every window's preload exposes it, but the desktop answers only the launch card window. */
  launch?: LaunchBridge;
  /**
   * Report the theme preference so the window background matches.
   * Optional: older desktop builds do not expose it.
   */
  reportWindowTheme?(theme: Theme): void;
  /**
   * Verify the server is reachable; the main process silently restarts it if
   * not. Optional: older desktop builds may not expose it, so call sites use
   * optional chaining.
   */
  ensureServerRunning?(): Promise<void>;
  /**
   * Report whether this renderer considers the server busy (running turns or
   * terminals). While any renderer is busy the main process holds a power
   * save blocker so the OS does not suspend mid-turn. Optional: older desktop
   * builds may not expose it.
   */
  setServerBusy?(busy: boolean): Promise<void>;
  /** Query Electron's trusted assistive-technology support signal. */
  getAccessibilitySupport?(): Promise<boolean>;
  /** Process metrics exposed only in a maintained frontend performance run. */
  performance?: {
    getMetrics(): Promise<{
      readonly packaged: boolean;
      readonly accelerationMode: "disabled" | "default";
      readonly gpuFeatureStatus: Readonly<Record<string, string>>;
      readonly devToolsOpen: boolean;
      readonly processes: readonly {
        readonly pid: number;
        readonly creationTime: number;
        readonly type: string;
        readonly cpuPercent: number | null;
        readonly memory: {
          readonly workingSetSizeKiB: number | null;
          readonly peakWorkingSetSizeKiB: number | null;
          readonly privateBytesKiB: number | null;
        } | null;
      }[];
    }>;
    quit(): Promise<void>;
  };
  /** Open a native folder-picker dialog. Returns the selected path or null. */
  showOpenDialog(options: { title?: string }): Promise<string | null>;
  /** Open a URL in the default browser. */
  openExternalUrl(url: string, workspacePath?: string | null): Promise<void>;
  /** List openable apps (metadata + detection status) from the main-process registry. */
  listOpenInApps(): Promise<OpenInApp[]>;
  /**
   * Open a path in the app identified by `appId`. The main-process registry
   * dispatches to that app's adapter (editor launch or file-manager reveal), so
   * a single call handles both. Valid app IDs come from `listOpenInApps()`;
   * `line` is honored only by editor apps with a file target.
   */
  openIn(appId: string, path: string, line?: number): Promise<void>;
  /** Read an image from the system clipboard. Returns metadata or null. */
  readClipboardImage(): Promise<AttachmentMeta | null>;
  /** Save a clipboard file blob to disk. Returns metadata or null. */
  saveClipboardFile(
    buffer: Uint8Array,
    mimeType: string,
    fileName: string,
  ): Promise<AttachmentMeta | null>;
  /** Read the bytes of an image the server staged for a thread's draft, or null when gone. */
  readStagedDraftImage(threadId: string, stagingId: string): Promise<Uint8Array | null>;
  /** Return the file path for logging output. */
  getLogPath(): Promise<string>;
  /** Return recent log lines. */
  getRecentLogs(lines: number): Promise<string>;
  /** Report safe renderer crash diagnostics to the local desktop logger. */
  reportRendererCrash?(payload: RendererCrashReport): Promise<void>;
  /** Map a browser File object to its real filesystem path. */
  getPathForFile(file: File): string;
  /** Clear Blink's in-memory resource caches (images, scripts, CSS).
   * Typically called after a thread switch to reclaim memory. */
  clearRendererCache(): void;
  /** Return total bytes held in Blink's resource cache. */
  getRendererCacheBytes(): number;
  /** Open settings.json in the OS default editor. Resolves to an empty string on success. */
  openSettingsFile(): Promise<string>;
  /** Open keybindings.json in the OS default editor. Creates the file if it doesn't exist. */
  openKeybindingsFile(): Promise<string>;
  /** Spellcheck context menu and dictionary management. */
  spellcheck: SpellcheckBridge;
  /** App version and auto-update controls. */
  app: AppBridge;
  /**
   * OS notifications for thread events. Optional: older desktop builds do not
   * expose it, and the web build relies on the in-app toast lane alone.
   */
  notifications?: {
    /**
     * Raise the OS notification for `tag` (a thread id), replacing any live one
     * with the same tag. Rejects when the main process refuses the payload
     * (title over 200 or body over 300 characters).
     */
    show(input: { tag: string; title: string; body: string }): Promise<void>;
    /** Subscribe to notification clicks with the clicked tag. Returns the listener for cleanup. */
    onClick(callback: (tag: string) => void): (...args: unknown[]) => void;
    /** Remove a previously registered click listener. */
    offClick(listener: (...args: unknown[]) => void): void;
  };
  /** IPC push transport relayed from the main process. */
  ipc: IpcBridge;
  /** Embedded site preview (desktop only). */
  preview: PreviewBridge;
}

/** Native actions accepted by the desktop window IPC boundary. */
export type DesktopWindowAction =
  | "zoomIn"
  | "zoomOut"
  | "zoomReset"
  | "toggleFullScreen"
  | "reload"
  | "toggleDevTools";

/** Renderer commands dispatched by the native macOS application menu. */
export type DesktopRendererCommand =
  | "workspace.new"
  | "thread.new"
  | "sidebar.toggle"
  | "rightPanel.toggle"
  | "settings.keyboard"
  | "settings.about";

declare global {
  interface Window {
    desktopBridge?: DesktopBridge;
  }
}

export {};
