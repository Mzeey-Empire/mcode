import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as NodePath from "node:path";

const createWindowTest = vi.hoisted(() => {
  type Listener = (...args: any[]) => unknown;
  const listeners = new Map<string, Listener[]>();
  const addListener = (event: string, listener: Listener) => {
    const entries = listeners.get(event) ?? [];
    entries.push(listener);
    listeners.set(event, entries);
  };
  const webContents = {
    on: vi.fn((event: string, listener: Listener) => addListener(event, listener)),
    once: vi.fn((event: string, listener: Listener) => addListener(event, listener)),
    setWindowOpenHandler: vi.fn(),
    getURL: vi.fn(() => "http://localhost:5173/"),
    send: vi.fn(),
    openDevTools: vi.fn(),
  };
  const window = {
    id: 17,
    webContents,
    once: vi.fn((event: string, listener: Listener) => addListener(event, listener)),
    on: vi.fn((event: string, listener: Listener) => addListener(event, listener)),
    show: vi.fn(),
    setMenuBarVisibility: vi.fn(),
    isDestroyed: vi.fn(() => false),
    isFullScreen: vi.fn(() => false),
    loadURL: vi.fn(),
    loadFile: vi.fn(),
  };
  const BrowserWindow = vi.fn(function BrowserWindow() {
    return window;
  });
  const app = {
    isPackaged: false,
    getAppPath: vi.fn(() => "C:/mcode"),
  };
  return {
    listeners,
    webContents,
    window,
    BrowserWindow,
    app,
    emit(event: string, ...args: unknown[]) {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
    reset() {
      listeners.clear();
      vi.clearAllMocks();
    },
  };
});

vi.mock("electron", () => ({
  BrowserWindow: createWindowTest.BrowserWindow,
  app: createWindowTest.app,
}));

const sharedMocks = vi.hoisted(() => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

vi.mock("@mcode/shared", () => ({ logger: sharedMocks.logger }));

import { createWindow } from "../create-window.js";

function createHooks() {
  return {
    disposePreviewForWindow: vi.fn(),
    disposeBrowserAutomationForWindow: vi.fn(),
    hardenPreviewWebviewAttachment: vi.fn(() => true),
    resolvePreviewGuestPreloadPath: vi.fn(() => "C:/mcode/dist/preload/preview-guest-preload.cjs"),
    setupSpellcheck: vi.fn(),
    attachServerWindow: vi.fn(),
  };
}

describe("Desktop Window creation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    createWindowTest.reset();
    delete process.env.ELECTRON_RENDERER_URL;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("creates a visible secure window with the current non-macOS title-bar options", () => {
    const hooks = createHooks();

    createWindow({ platform: "linux", displayName: "Mcode", isDesktopDev: () => false, backgroundColor: "#0a0a0f", hooks });

    const options = createWindowTest.BrowserWindow.mock.calls[0][0] as Record<string, any>;
    expect(options).toMatchObject({
      width: 1200,
      icon: NodePath.join("C:/mcode", "build", "icon.png"),
      height: 800,
      backgroundColor: "#0a0a0f",
      autoHideMenuBar: true,
      titleBarStyle: "hidden",
      titleBarOverlay: {
        color: "#00000000",
        symbolColor: "#8d8f92",
        height: 48,
      },
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: true,
        webviewTag: true,
        devTools: false,
        backgroundThrottling: false,
      },
    });
    expect(String(options.webPreferences.preload)).toContain("preload.cjs");
    expect(createWindowTest.window.setMenuBarVisibility).toHaveBeenCalledWith(false);
    expect(hooks.setupSpellcheck).toHaveBeenCalledWith(createWindowTest.window);
    expect(hooks.attachServerWindow).toHaveBeenCalledWith(createWindowTest.window);
  });

  it("titles the window with the display name and keeps the page from renaming it", () => {
    createWindow({
      platform: "linux",
      displayName: "Mcode (Dev)",
      isDesktopDev: () => false, backgroundColor: "#0a0a0f",
      hooks: createHooks(),
    });

    const options = createWindowTest.BrowserWindow.mock.calls[0][0] as Record<string, any>;
    expect(options.title).toBe("Mcode (Dev)");
    const event = { preventDefault: vi.fn() };
    createWindowTest.emit("page-title-updated", event, "Mcode");
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
  });

  it("centres the macOS traffic lights on the 48px header row", () => {
    createWindow({ platform: "darwin", displayName: "Mcode", isDesktopDev: () => false, backgroundColor: "#0a0a0f", hooks: createHooks() });
    const options = createWindowTest.BrowserWindow.mock.calls[0][0] as Record<string, any>;

    expect(options.titleBarStyle).toBe("hiddenInset");
    expect(options.trafficLightPosition).toEqual({ x: 14, y: 18 });
    expect(options.titleBarOverlay).toBeUndefined();
  });

  it("tells the renderer when full screen changes and after each load", () => {
    createWindow({ platform: "darwin", displayName: "Mcode", isDesktopDev: () => false, backgroundColor: "#0a0a0f", hooks: createHooks() });

    // Windows fires each event while isFullScreen() still reports the old state.
    createWindowTest.window.isFullScreen.mockReturnValue(false);
    createWindowTest.emit("enter-full-screen");
    createWindowTest.window.isFullScreen.mockReturnValue(true);
    createWindowTest.emit("did-finish-load");
    createWindowTest.emit("leave-full-screen");

    expect(createWindowTest.webContents.send.mock.calls).toEqual([
      ["window:full-screen", true],
      ["window:full-screen", true],
      ["window:full-screen", false],
    ]);
  });

  it("is visible from creation, so the launch never waits for first paint to show it", () => {
    const onReadyToShow = vi.fn();
    createWindow({ platform: "linux", displayName: "Mcode", isDesktopDev: () => false, backgroundColor: "#0a0a0f", hooks: { ...createHooks(), onReadyToShow } });

    const options = createWindowTest.BrowserWindow.mock.calls[0][0] as Record<string, any>;
    expect(options.show ?? true).toBe(true);
    vi.advanceTimersByTime(10_000);
    createWindowTest.emit("ready-to-show");
    expect(onReadyToShow).toHaveBeenCalledOnce();
    expect(createWindowTest.window.show).not.toHaveBeenCalled();
  });

  it("loads a hidden main window without revealing it at first paint", () => {
    createWindow({ platform: "win32", displayName: "Mcode", isDesktopDev: () => false, backgroundColor: "#0a0a0f", hooks: createHooks(), show: false });
    expect(createWindowTest.BrowserWindow.mock.calls[0][0]).toMatchObject({ show: false });
    expect(createWindowTest.window.loadFile).toHaveBeenCalledWith(expect.stringContaining("index.html"));
    createWindowTest.emit("ready-to-show");
    expect(createWindowTest.window.show).not.toHaveBeenCalled();
  });

  it("loads the development URL and opens restricted DevTools in development", () => {
    process.env.ELECTRON_RENDERER_URL = "http://localhost:5173";
    createWindow({ platform: "linux", displayName: "Mcode", isDesktopDev: () => true, backgroundColor: "#0a0a0f", hooks: createHooks() });

    expect(createWindowTest.window.loadURL).toHaveBeenCalledWith("http://localhost:5173");
    expect(createWindowTest.window.loadFile).not.toHaveBeenCalled();
    createWindowTest.emit("did-finish-load");
    expect(createWindowTest.webContents.openDevTools).toHaveBeenCalledWith({ mode: "right" });
  });

  it("loads the packaged renderer and does not open DevTools", () => {
    createWindow({ platform: "linux", displayName: "Mcode", isDesktopDev: () => false, backgroundColor: "#0a0a0f", hooks: createHooks() });

    expect(createWindowTest.window.loadFile).toHaveBeenCalledWith(
      expect.stringMatching(/renderer[\\/]index\.html/),
    );
    createWindowTest.emit("did-finish-load");
    expect(createWindowTest.webContents.openDevTools).not.toHaveBeenCalled();
  });

  it("forwards renderer console errors but skips ResizeObserver loop notices", () => {
    createWindow({ platform: "linux", displayName: "Mcode", isDesktopDev: () => false, backgroundColor: "#0a0a0f", hooks: createHooks() });

    createWindowTest.emit("console-message", {
      level: "error",
      message: "ResizeObserver loop completed with undelivered notifications.",
      sourceId: "file:///renderer/index.html",
      lineNumber: 0,
    });
    createWindowTest.emit("console-message", {
      level: "error",
      message: "real render failure",
      sourceId: "file:///renderer/app.js",
      lineNumber: 7,
    });

    expect(sharedMocks.logger.error).toHaveBeenCalledOnce();
    expect(sharedMocks.logger.error).toHaveBeenCalledWith("Renderer console error",
      expect.objectContaining({ message: "real render failure" }));
  });

  it("logs why the app window's renderer process died", () => {
    createWindow({ platform: "linux", displayName: "Mcode", isDesktopDev: () => false, backgroundColor: "#0a0a0f", hooks: createHooks() });

    createWindowTest.emit("render-process-gone", {}, { reason: "crashed", exitCode: -1073741819 });

    expect(sharedMocks.logger.error).toHaveBeenCalledWith(
      "Renderer process gone: crashed (exit code -1073741819)",
      expect.objectContaining({ reason: "crashed", exitCode: -1073741819 }),
    );
  });

  it("hardens Preview webviews and disposes resources only after close completes", () => {
    const hooks = createHooks();
    createWindow({ platform: "linux", displayName: "Mcode", isDesktopDev: () => false, backgroundColor: "#0a0a0f", hooks });
    const preferences = { nodeIntegration: true };
    const params = { preload: "C:/attacker/preload.js" };

    createWindowTest.emit("will-attach-webview", {}, preferences, params);
    createWindowTest.emit("close");

    expect(hooks.disposePreviewForWindow).not.toHaveBeenCalled();
    expect(hooks.disposeBrowserAutomationForWindow).not.toHaveBeenCalled();

    createWindowTest.emit("closed");

    expect(hooks.hardenPreviewWebviewAttachment).toHaveBeenCalledWith(
      preferences,
      params,
      "C:/mcode/dist/preload/preview-guest-preload.cjs",
      17,
    );
    expect(hooks.disposePreviewForWindow).toHaveBeenCalledWith(createWindowTest.window);
    expect(hooks.disposeBrowserAutomationForWindow).toHaveBeenCalledWith(17);
  });

  it("prevents attachment when the prepared partition check refuses it", () => {
    const hooks = createHooks();
    hooks.hardenPreviewWebviewAttachment.mockReturnValue(false);
    createWindow({ platform: "linux", displayName: "Mcode", isDesktopDev: () => false, backgroundColor: "#0a0a0f", hooks });
    const event = { preventDefault: vi.fn() };
    createWindowTest.emit("will-attach-webview", event, {}, { partition: "persist:foreign" });
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
  });
});
