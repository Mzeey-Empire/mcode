import * as NodeEvents from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer, ManagedRuntime } from "effect";
import { makeBoundaryRunner } from "@mcode/shared/effect";

vi.mock("electron", () => ({ app: { isPackaged: false } }));

import { ServerRuntime } from "../index.js";
import { BusyBlocker } from "../power/busy-blocker.js";
import { createServerQuitHandler } from "../quit.js";
import { DesktopServerSupervisionLive } from "../supervision.js";

function createSubject() {
  type Dependencies = ConstructorParameters<typeof ServerRuntime>[0];
  const runtime = ManagedRuntime.make(DesktopServerSupervisionLive);
  const runner = makeBoundaryRunner(runtime);
  const powerMonitor = new NodeEvents.EventEmitter();
  const sender = Object.assign(new NodeEvents.EventEmitter(), { id: 1, isDestroyed: () => false, send: vi.fn() });
  const window = {
    isMinimized: () => false, restore: vi.fn(), show: vi.fn(), focus: vi.fn(),
    isDestroyed: () => false, webContents: sender, once: vi.fn(),
  };
  const manager: NonNullable<Dependencies["manager"]> = {
    port: 43123, authToken: "test-token", ipcPath: "",
    onUnexpectedExit: null,
    start: vi.fn(async () => ({ port: 43123, authToken: "test-token" })),
    retryFailedStart: vi.fn(async () => ({ port: 43123, authToken: "test-token" })),
    isHealthy: vi.fn(async () => false), restart: vi.fn(async () => undefined),
    forceReplace: vi.fn(async () => undefined), stopStartingServer: vi.fn(),
    stopServerHeldByLock: vi.fn(async () => undefined),
  };
  const handlers = new Map<string, Parameters<Dependencies["ipcMain"]["handle"]>[1]>();
  const blocker = { start: vi.fn(() => 7), stop: vi.fn() };
  const facade = new ServerRuntime({
    platform: "linux", manager, runner, powerMonitor, powerSaveBlocker: blocker,
    ipcMain: { handle: (channel, listener) => { handlers.set(channel, listener); } },
    getMainWindow: () => window,
    dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) },
    app: { quit: vi.fn() }, notification: { isSupported: () => false, create: vi.fn() },
    getCookieStore: () => ({ set: vi.fn() }),
  });
  return { runtime, runner, facade, manager, powerMonitor, blocker, sender, handlers };
}

afterEach(() => vi.useRealTimers());

describe("desktop supervision scope", () => {
  it("disposal cancels health confirmation and crash backoff without a later restart", async () => {
    vi.useFakeTimers();
    const subject = createSubject();
    try {
      await subject.runner.run(Effect.void);
      subject.facade.registerLifecycle();
      subject.powerMonitor.emit("resume");
      subject.manager.onUnexpectedExit?.(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(subject.manager.isHealthy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(2);

      await subject.runtime.dispose();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(subject.manager.isHealthy).toHaveBeenCalledTimes(1);
      expect(subject.manager.restart).not.toHaveBeenCalled();
      expect(subject.powerMonitor.listenerCount("resume")).toBe(0);
    } finally {
      await subject.runtime.dispose();
    }
  });

  it("a crash arriving while disposal starts cannot restart the server", async () => {
    vi.useFakeTimers();
    const subject = createSubject();
    try {
      await subject.runner.run(Effect.void);
      subject.facade.registerLifecycle();
      const onExit = subject.manager.onUnexpectedExit;
      const disposed = subject.runtime.dispose();
      onExit?.(1);
      await disposed;
      await vi.advanceTimersByTimeAsync(30_000);
      onExit?.(1);
      expect(subject.manager.restart).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await subject.runtime.dispose();
    }
  });

  it("disposal releases a busy native blocker and removes its sender listener", async () => {
    const subject = createSubject();
    try {
      await subject.runner.run(Effect.void);
      subject.facade.registerConnectionHandlers();
      const busy = subject.handlers.get("set-server-busy");
      busy?.({ sender: subject.sender }, true);
      expect(subject.blocker.start.mock.calls).toEqual([["prevent-app-suspension"]]);
      await subject.runtime.dispose();
      expect(subject.blocker.stop.mock.calls).toEqual([[7]]);
      expect(subject.sender.listenerCount("destroyed")).toBe(0);
      busy?.({ sender: subject.sender }, true);
      expect(subject.blocker.start).toHaveBeenCalledTimes(1);
    } finally {
      await subject.runtime.dispose();
    }
  });

  it("interruption during native blocker acquisition releases the returned handle", async () => {
    const runtime = ManagedRuntime.make(Layer.empty);
    const runner = makeBoundaryRunner(runtime);
    const controller = new AbortController();
    const blocker = { start: vi.fn(() => { controller.abort(); return 19; }), stop: vi.fn() };
    const busy = new BusyBlocker({ blocker, log: vi.fn() });
    const sender = Object.assign(new NodeEvents.EventEmitter(), { id: 2 });
    try {
      await expect(runner.runWithSignal(Effect.scoped(Effect.gen(function* () {
        yield* busy.acquire();
        yield* Effect.sync(() => busy.report(sender, true));
        yield* Effect.never;
      })), controller.signal)).rejects.toBeInstanceOf(Error);
      expect(blocker.stop.mock.calls).toEqual([[19]]);
      expect(sender.listenerCount("destroyed")).toBe(0);
    } finally {
      await runtime.dispose();
    }
  });

  it("quit prevents reentry and finishes dev stop before disposing the runtime", async () => {
    vi.useFakeTimers();
    const stopped = Promise.withResolvers<void>();
    const quit = Promise.withResolvers<void>();
    const order: string[] = [];
    const handler = createServerQuitHandler({
      recordQuit: vi.fn(), isDev: () => true,
      stopDevServer: () => { order.push("stop requested"); return stopped.promise; },
      disposeRuntime: async () => { order.push("disposed"); },
      quit: () => { order.push("quit"); quit.resolve(); }, logError: vi.fn(),
    });
    const event = { preventDefault: vi.fn() };
    expect(handler(event)).toBeUndefined();
    handler(event);
    await Promise.resolve();
    expect(order).toEqual(["stop requested"]);
    stopped.resolve();
    await quit.promise;
    expect(order).toEqual(["stop requested", "disposed", "quit"]);
    handler(event);
    expect(event.preventDefault).toHaveBeenCalledTimes(2);
    vi.clearAllTimers();
  });
});
