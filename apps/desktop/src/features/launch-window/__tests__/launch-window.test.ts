import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerLaunchIpc } from "../launch-ipc.js";
import type { LaunchState } from "@mcode/contracts/launch";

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
    setBounds: vi.fn((_bounds: { width: number; height: number; x: number; y: number }, _animate: boolean) => operations.push("resize")),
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
  let state: LaunchState = { kind: "starting" };
  const window = createLaunchWindow({ themeHintPath: "", quit, isReady: () => state.kind === "ready" });
  const handlers = new Map<string, (event: { sender: unknown }, value: unknown) => unknown>();
  registerLaunchIpc({
    ipc: { handle: (channel, listener) => { handlers.set(channel, listener); }, on: (channel, listener) => { handlers.set(channel, listener); } },
    getContents: () => window.webContents, getState: () => state,
    resize: (height) => resizeLaunchWindow(window, height, process.platform), quit,
    dataDir: "data", writeClipboard: vi.fn(), openPath: vi.fn(async () => ""),
    retry: vi.fn(),
  });
  return { quit, ready: () => { state = { kind: "ready" }; }, fail: () => { state = { kind: "failed", failure: { kind: "unexpected", message: "Server exited" } }; }, report: (height: unknown) => handlers.get("launch:content-size")?.({ sender: window.webContents }, { height }) };
}

it("waits for a valid size, centres after every resize, and shows after sizing", () => {
  const fixture = setup();
  expect(native.BrowserWindow.mock.calls[0]?.[0]).toMatchObject({ show: false });
  native.listeners.get("ready-to-show")?.();
  expect(native.window.show).not.toHaveBeenCalled();
  for (const height of [NaN, Infinity, 79, "120", null]) fixture.report(height);
  expect(native.window.setBounds).not.toHaveBeenCalled();
  expect(native.window.show).not.toHaveBeenCalled();
  fixture.report(120.1);
  expect(native.window.setBounds).toHaveBeenLastCalledWith({ width: 480, height: 121, x: 580, y: 430 }, process.platform === "darwin");
  expect(native.operations).toEqual(["resize", "show"]);
  fixture.report(300);
  expect(native.window.setBounds).toHaveBeenLastCalledWith({ width: 480, height: 300, x: 580, y: 340 }, process.platform === "darwin");
  expect(native.window.show).toHaveBeenCalledTimes(1);
  fixture.report(1200);
  expect(native.window.setBounds).toHaveBeenLastCalledWith({ width: 480, height: 900, x: 580, y: 40 }, process.platform === "darwin");
});

it("reports that a resize showed the card only the first time, so the controller times the hold from then", () => {
  const window = createLaunchWindow({ themeHintPath: "", quit: vi.fn(), isReady: () => false });
  expect(resizeLaunchWindow(window, 120, process.platform)).toBe(true);
  expect(resizeLaunchWindow(window, 200, process.platform)).toBe(false);
});

it.each(["darwin", "win32", "linux"] as const)("grows and shrinks centred, animating only on darwin (%s)", (platform) => {
  const window = createLaunchWindow({ themeHintPath: "", quit: vi.fn(), isReady: () => false });
  resizeLaunchWindow(window, 500, platform);
  expect(native.window.setBounds).toHaveBeenLastCalledWith({ width: 480, height: 500, x: 580, y: 240 }, platform === "darwin");
  resizeLaunchWindow(window, 200, platform);
  expect(native.window.setBounds).toHaveBeenLastCalledWith({ width: 480, height: 200, x: 580, y: 390 }, platform === "darwin");
});

it("quits when the failure card closes", () => {
  const fixture = setup();
  fixture.fail();
  native.listeners.get("close")?.();
  expect(fixture.quit).toHaveBeenCalledTimes(1);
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
