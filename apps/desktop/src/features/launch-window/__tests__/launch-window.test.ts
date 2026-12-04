import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerLaunchIpc } from "../launch-ipc.js";

const native = vi.hoisted(() => {
  const listeners = new Map<string, () => void>();
  let size = [480, 160];
  let visible = false;
  const operations: string[] = [];
  const window = {
    webContents: {},
    on: vi.fn((event: string, listener: () => void) => listeners.set(event, listener)),
    once: vi.fn((event: string, listener: () => void) => listeners.set(event, listener)),
    loadURL: vi.fn(), loadFile: vi.fn(),
    setContentSize: vi.fn((width: number, height: number) => { size = [width, height]; operations.push("resize"); }),
    getSize: () => size,
    setPosition: vi.fn(() => operations.push("centre")),
    isVisible: () => visible,
    show: vi.fn(() => { visible = true; operations.push("show"); }),
  };
  return { window, listeners, operations, BrowserWindow: vi.fn(function (_options: { show: boolean }) { return window; }), reset: () => { listeners.clear(); operations.length = 0; visible = false; size = [480, 160]; } };
});

vi.mock("electron", () => ({
  BrowserWindow: native.BrowserWindow,
  nativeTheme: { shouldUseDarkColors: true },
  screen: { getPrimaryDisplay: () => ({ workArea: { x: 100, y: 40, width: 1440, height: 900 } }) },
}));

import { createLaunchWindow, resizeLaunchWindow } from "../launch-window.js";

beforeEach(() => { vi.clearAllMocks(); native.reset(); vi.stubEnv("ELECTRON_RENDERER_URL", ""); });
afterEach(() => vi.unstubAllEnvs());

function setup() {
  const quit = vi.fn();
  let ready = false;
  const window = createLaunchWindow({ themeHintPath: "", quit, isReady: () => ready });
  const handlers = new Map<string, (event: { sender: unknown }, value: unknown) => unknown>();
  registerLaunchIpc({
    ipc: { handle: (channel, listener) => { handlers.set(channel, listener); }, on: (channel, listener) => { handlers.set(channel, listener); } },
    getContents: () => window.webContents, getState: () => ({ kind: "starting" }),
    resize: (height) => resizeLaunchWindow(window, height), quit,
  });
  return { quit, ready: () => { ready = true; }, report: (height: unknown) => handlers.get("launch:content-size")?.({ sender: window.webContents }, { height }) };
}

it("waits for a valid size, centres after every resize, and shows after sizing", () => {
  const fixture = setup();
  expect(native.BrowserWindow.mock.calls[0]?.[0]).toMatchObject({ show: false });
  native.listeners.get("ready-to-show")?.();
  expect(native.window.show).not.toHaveBeenCalled();
  for (const height of [NaN, Infinity, 79, "120", null]) fixture.report(height);
  expect(native.window.setContentSize).not.toHaveBeenCalled();
  expect(native.window.show).not.toHaveBeenCalled();
  fixture.report(120.1);
  expect(native.window.setContentSize).toHaveBeenLastCalledWith(480, 121);
  expect(native.window.setPosition).toHaveBeenLastCalledWith(580, 430);
  expect(native.operations).toEqual(["resize", "centre", "show"]);
  fixture.report(300);
  expect(native.window.setPosition).toHaveBeenLastCalledWith(580, 340);
  expect(native.window.show).toHaveBeenCalledTimes(1);
  fixture.report(1200);
  expect(native.window.getSize()).toEqual([480, 900]);
  expect(native.window.setPosition).toHaveBeenLastCalledWith(580, 40);
});

it("quits when closed during an update even with a main window present", () => {
  const fixture = setup();
  native.listeners.get("close")?.();
  expect(fixture.quit).toHaveBeenCalledTimes(1);
  fixture.ready();
  native.listeners.get("close")?.();
  expect(fixture.quit).toHaveBeenCalledTimes(1);
});

it("loads the dedicated packaged page", () => {
  setup();
  expect(native.window.loadFile).toHaveBeenCalledWith(expect.stringMatching(/renderer[/\\]launch\.html$/));
  expect(native.window.loadURL).not.toHaveBeenCalled();
});

it("resolves the dedicated dev page against the renderer URL", () => {
  vi.stubEnv("ELECTRON_RENDERER_URL", "http://localhost:5173/base/?theme=dark");
  setup();
  expect(native.window.loadURL).toHaveBeenCalledWith("http://localhost:5173/base/launch.html");
  expect(native.window.loadFile).not.toHaveBeenCalled();
});
