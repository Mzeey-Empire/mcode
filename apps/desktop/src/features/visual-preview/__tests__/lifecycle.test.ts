import * as NodeEvents from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Layer, ManagedRuntime } from "effect";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import type { VisualPreviewOutcome } from "@mcode/contracts/ws/visual-preview";

const electron = vi.hoisted(() => ({
  createWindow: vi.fn(),
  owner: vi.fn(),
  handle: vi.fn<(channel: string, handler: (event: { sender: { mainFrame: object }; senderFrame: object }, input: unknown) => Promise<VisualPreviewOutcome>) => void>(),
  removeHandler: vi.fn(),
  profile: {
    webRequest: { onBeforeRequest: vi.fn() },
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    on: vi.fn(),
  },
}));
vi.mock("electron", () => ({
  BrowserWindow: class {
    constructor() { return electron.createWindow(); }
    static fromWebContents = electron.owner;
  },
  ipcMain: { handle: electron.handle, removeHandler: electron.removeHandler },
  session: { fromPartition: () => electron.profile },
}));

import { registerVisualPreviewHandlers } from "../index.js";

class Window extends NodeEvents.EventEmitter {
  destroyed = false;
  closing = false;
  webContents = Object.assign(new NodeEvents.EventEmitter(), {
    mainFrame: {},
    setWindowOpenHandler: vi.fn(),
    executeJavaScript: () => new Promise<never>(() => {}),
  });
  loadURL = async () => undefined;
  isDestroyed = () => this.destroyed;
  close = () => { this.closing = true; };
  finishClose(): void {
    this.destroyed = true;
    this.emit("closed");
  }
}

const request = {
  requestId: "8ab6eb1f-97a8-4813-b3cf-37a89670b485",
  frameDocument: "<p>chart</p>", width: 240, maxHeight: 2000, deadlineMs: 1000,
};
let runtime: ReturnType<typeof ManagedRuntime.make<never, never>>;
let owner: Window;
let windows: Window[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  owner = new Window();
  windows = [];
  electron.owner.mockReturnValue(owner);
  electron.createWindow.mockImplementation(() => {
    const window = new Window();
    windows.push(window);
    return window;
  });
  runtime = ManagedRuntime.make(Layer.empty);
  registerVisualPreviewHandlers(makeBoundaryRunner(runtime));
});

afterEach(async () => {
  for (const window of windows) if (!window.isDestroyed()) window.finishClose();
  await runtime.dispose();
  vi.useRealTimers();
});

function render() {
  const handler = electron.handle.mock.calls[0]?.[1];
  if (!handler) throw new Error("Preview IPC handler was not registered");
  return handler({ sender: owner.webContents, senderFrame: owner.webContents.mainFrame }, request);
}

describe("visual preview job lifetime", () => {
  it.each(["owner closes", "deadline fires"])("awaits window close and releases resources when %s", async (stop) => {
    const result = render();
    let settled = false;
    void result.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    const window = windows[0];
    if (!window) throw new Error("Preview window was not created");
    expect(owner.listenerCount("closed")).toBe(1);
    if (stop === "owner closes") owner.finishClose();
    await vi.advanceTimersByTimeAsync(stop === "deadline fires" ? 1000 : 0);
    expect(window.closing).toBe(true);
    expect(settled).toBe(false);
    window.finishClose();
    expect(await result).toEqual(stop === "owner closes"
      ? { kind: "failed", reason: "error", message: "The desktop window closed." }
      : { kind: "failed", reason: "timeout", message: "The preview rendering deadline elapsed." });
    expect(window.isDestroyed()).toBe(true);
    expect(window.eventNames()).toEqual([]);
    expect(window.webContents.eventNames()).toEqual([]);
    expect(owner.listenerCount("closed")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
