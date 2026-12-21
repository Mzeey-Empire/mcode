import { makeBoundaryRunner } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DesktopWindow, DesktopWindowLive } from "../index.js";

const native = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");
  const app = Object.assign(new EventEmitter(), { quit: vi.fn(), isPackaged: false, getAppPath: () => "/mcode" });
  class Contents extends EventEmitter {
    popup = (_details: { url: string }): { action: "deny" | "allow" } => ({ action: "allow" });
    mainFrame = {};
    send = vi.fn();
    openDevTools = vi.fn();
    getURL = () => "https://mcode.test/app";
    isDestroyed = () => false;
    setWindowOpenHandler(handler: typeof this.popup) { this.popup = handler; }
  }
  const windows: FakeWindow[] = [];
  class FakeWindow extends EventEmitter {
    static getAllWindows = () => windows;
    static getFocusedWindow = () => null;
    static fromWebContents = (contents: Contents) => windows.find((window) => window.webContents === contents);
    readonly id = windows.length + 1;
    readonly webContents = new Contents();
    private destroyed = false;
    setBackgroundColor = vi.fn();
    setMenuBarVisibility = vi.fn();
    loadURL = vi.fn();
    loadFile = vi.fn();
    isFullScreen = () => false;
    isDestroyed = () => this.destroyed;
    isMinimized = () => false;
    restore = vi.fn();
    show = vi.fn();
    focus = vi.fn();
    constructor() { super(); windows.push(this); }
    destroy() {
      this.destroyed = true;
      windows.splice(windows.indexOf(this), 1);
      this.emit("closed");
      if (windows.length === 0) app.emit("window-all-closed");
    }
    close() { this.destroy(); }
  }
  class Notification extends EventEmitter {
    static isSupported = () => true;
    show = vi.fn();
    close = vi.fn(() => this.emit("close"));
    constructor() { super(); notifications.push(this); }
  }
  const notifications: Notification[] = [];
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipcMain = Object.assign(new EventEmitter(), {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler); }),
    removeHandler: (channel: string) => { handlers.delete(channel); },
  });
  return {
    BrowserWindow: FakeWindow, Notification, windows, notifications, handlers, ipcMain,
    app,
    nativeTheme: Object.assign(new EventEmitter(), { shouldUseDarkColors: true }),
    Menu: { setApplicationMenu: vi.fn(), buildFromTemplate: vi.fn() },
    shell: { openExternal: vi.fn(async () => {}) },
    session: { fromPartition: () => ({ webRequest: { onBeforeRequest: vi.fn() }, setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), on: vi.fn() }) },
  };
});
vi.mock("electron", () => native);

const cleanups: (() => Promise<void>)[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  native.handlers.clear();
  native.windows.length = 0;
  native.notifications.length = 0;
  native.ipcMain.removeAllListeners();
  native.app.removeAllListeners();
  native.nativeTheme.removeAllListeners();
  vi.stubEnv("ELECTRON_RENDERER_URL", "");
});
afterEach(async () => { for (const dispose of cleanups.splice(0)) await dispose(); vi.unstubAllEnvs(); });

async function setup(platform: NodeJS.Platform = "darwin") {
  const processReleased = vi.fn();
  const runtime = ManagedRuntime.make(Layer.mergeAll(DesktopWindowLive, Layer.effectDiscard(Effect.addFinalizer(() => Effect.sync(processReleased)))));
  cleanups.push(() => runtime.dispose());
  const runner = makeBoundaryRunner(runtime);
  const previewReleased = vi.fn();
  const automationReleased = vi.fn();
  const options = {
    platform, displayName: "Mcode", isDesktopDev: () => false,
    windowThemeHintPath: "", resolveWorkspacePreviewUrl: async () => ({ ok: false as const, error: "missing" }),
    lifecycleHooks: {
      disposePreviewForWindow: previewReleased, disposeBrowserAutomationForWindow: automationReleased,
      hardenPreviewWebviewAttachment: () => false, resolvePreviewGuestPreloadPath: () => "/preload.cjs",
      setupSpellcheck: () => {}, attachServerWindow: () => {},
    },
    closeGuard: { getActiveAgentCount: async () => 0, showMessageBox: async () => ({ response: 1 }), quit: native.app.quit },
  };
  const open = () => runner.run(Effect.flatMap(DesktopWindow, (desktop) => desktop.open(options, runner)));
  const feature = await open();
  return { runtime, feature, open, processReleased, previewReleased, automationReleased };
}

it("repeated windows release their listeners and keep process registrations installed once", async () => {
  const current = await setup();
  expect(await current.open()).toBe(current.feature);
  const foreign = vi.fn();
  native.app.on("activate", foreign);
  current.feature.registerActivation(() => current.feature.recreateWindowIfNeeded());
  for (let cycle = 0; cycle < 3; cycle++) {
    current.feature.createWindow();
    const window = native.windows[0];
    await native.handlers.get("notifications:show")?.({ sender: window.webContents }, { tag: "thread-a", title: "Finished", body: "Done" });
    const notification = native.notifications[cycle];
    const lateClick = notification.listeners("click")[0];
    window.webContents.on("foreign", foreign);
    window.close();
    expect(notification.close).toHaveBeenCalledTimes(1);
    expect(notification.eventNames()).toEqual([]);
    lateClick();
    expect(window.focus).toHaveBeenCalledTimes(0);
    expect(window.eventNames()).toEqual([]);
    expect(window.webContents.eventNames()).toEqual(["foreign"]);
    expect(current.feature.getMainWindow()).toBeNull();
  }
  expect(current.previewReleased).toHaveBeenCalledTimes(3);
  expect(current.automationReleased).toHaveBeenCalledTimes(3);
  expect([...native.handlers.keys()].sort()).toEqual(["notifications:show", "open-external-url", "window:perform"]);
  expect(native.ipcMain.handle).toHaveBeenCalledTimes(3);
  expect(native.ipcMain.listenerCount("window:theme")).toBe(1);
  expect(native.nativeTheme.listenerCount("updated")).toBe(1);
  await current.runtime.dispose();
  expect(native.app.listeners("activate")).toEqual([foreign]);
});

it("closing the last window keeps process services alive for dock recreation", async () => {
  const current = await setup();
  current.feature.registerActivation(() => current.feature.recreateWindowIfNeeded());
  current.feature.createWindow();
  native.windows[0].close();
  native.app.emit("window-all-closed");
  expect(current.processReleased).toHaveBeenCalledTimes(0);
  expect(native.app.quit).toHaveBeenCalledTimes(0);
  native.app.emit("activate");
  expect(native.windows).toHaveLength(1);
  expect(current.feature.getMainWindow()).toBe(native.windows[0]);
  expect(native.handlers.size).toBe(3);
});

it("runtime disposal removes process registrations, notifications and open window scopes", async () => {
  const current = await setup("win32");
  current.feature.registerActivation(() => current.feature.recreateWindowIfNeeded());
  current.feature.createWindow();
  const window = native.windows[0];
  await native.handlers.get("notifications:show")?.({ sender: window.webContents }, { tag: "thread-a", title: "Finished", body: "Done" });
  const notification = native.notifications[0];
  const lateClick = notification.listeners("click")[0];
  await current.runtime.dispose();
  expect(native.windows).toEqual([]);
  expect(window.isDestroyed()).toBe(true);
  expect(window.eventNames()).toEqual([]);
  expect(window.webContents.eventNames()).toEqual([]);
  expect(current.previewReleased).toHaveBeenCalledTimes(1);
  expect(current.automationReleased).toHaveBeenCalledTimes(1);
  expect(current.processReleased).toHaveBeenCalledTimes(1);
  expect(native.app.quit).toHaveBeenCalledTimes(0);
  expect(native.handlers.size).toBe(0);
  expect(native.ipcMain.eventNames()).toEqual([]);
  expect(native.nativeTheme.eventNames()).toEqual([]);
  expect(native.app.eventNames()).toEqual([]);
  expect(notification.close).toHaveBeenCalledTimes(1);
  expect(notification.eventNames()).toEqual([]);
  lateClick();
  expect(window.focus).toHaveBeenCalledTimes(0);
  expect(() => current.feature.createWindow()).toThrow();
});

it("navigation, popup and webview security decisions happen before any promise turn", async () => {
  const current = await setup();
  current.feature.createWindow();
  const contents = native.windows[0].webContents;
  expect(contents.popup({ url: "https://outside.test/" })).toEqual({ action: "deny" });
  const preventDefault = vi.fn();
  contents.emit("will-navigate", { preventDefault }, "https://mcode.test/thread");
  expect(preventDefault).toHaveBeenCalledTimes(0);
  contents.emit("will-navigate", { preventDefault }, "https://outside.test/");
  expect(preventDefault).toHaveBeenCalledTimes(1);
  contents.emit("will-attach-webview", { preventDefault }, {}, {});
  expect(preventDefault).toHaveBeenCalledTimes(2);
});
