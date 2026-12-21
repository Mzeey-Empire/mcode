import * as NodeEvents from "node:events";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { Effect, ManagedRuntime } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ApplicationUpdates as ApplicationUpdatesFeature, UpdateStatus } from "../index.js";
import { ApplicationUpdates, ApplicationUpdatesLive } from "../scope.js";

const notifications = vi.hoisted(() => {
  const instances: { close: ReturnType<typeof vi.fn>; show: ReturnType<typeof vi.fn>; emit: (event: string) => boolean; listenerCount: (event: string) => number }[] = [];
  return instances;
});

vi.mock("electron", async () => {
  const NodeEvents = await import("node:events");
  return {
    Notification: class extends NodeEvents.EventEmitter {
      static isSupported() { return true; }
      close = vi.fn();
      show = vi.fn();
      constructor() { super(); notifications.push(this); }
    },
  };
});

const cleanups: (() => Promise<void>)[] = [];
beforeEach(() => { vi.useFakeTimers(); notifications.length = 0; });
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
});

async function setup() {
  const updater = Object.assign(new NodeEvents.EventEmitter(), {
    channel: "latest", allowPrerelease: false, allowDowngrade: false,
    autoDownload: false, autoInstallOnAppQuit: true, forceDevUpdateConfig: false,
    checkForUpdates: vi.fn(async () => { updater.emit("update-not-available", { version: "0.13.0" }); }),
    downloadUpdate: vi.fn(async () => {}), quitAndInstall: vi.fn(),
  });
  const application = Object.assign(new NodeEvents.EventEmitter(), {
    isPackaged: true, getVersion: () => "0.13.0", quit: vi.fn(),
  });
  const window = {
    isDestroyed: () => false, isMinimized: () => false,
    restore: vi.fn(), show: vi.fn(), focus: vi.fn(),
    webContents: { send: vi.fn() },
  };
  const runtime = ManagedRuntime.make(ApplicationUpdatesLive);
  const runner = makeBoundaryRunner(runtime);
  let feature: ApplicationUpdatesFeature | undefined;
  cleanups.push(async () => { await runtime.dispose(); feature?.cleanup(); });
  feature = await runner.run(Effect.flatMap(ApplicationUpdates, (updates) => updates.open({
    updater, application,
    windows: { getAllWindows: () => [window], getFocusedWindow: () => window },
    timer: {
      setTimeout: (callback, delay) => setTimeout(callback, delay),
      clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
      setInterval: (callback, delay) => setInterval(callback, delay),
      clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
      setImmediate: (callback) => setImmediate(callback),
    },
    settings: () => ({ releaseLine: "stable", autoDownload: false, autoInstallOnQuit: true, checkInterval: "1hour" }),
    ipc: { handle: vi.fn(), removeHandler: vi.fn() },
    forceReplace: async () => {}, getActiveAgentCount: async () => 0,
  }, runner)));
  feature.initialize();
  return { feature, updater, application, window, dispose: () => runtime.dispose() };
}

it("checks at ten seconds and each hour, never before the deadline", async () => {
  const { updater } = await setup();
  await vi.advanceTimersByTimeAsync(9_999);
  expect(updater.checkForUpdates).toHaveBeenCalledTimes(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(3_589_999);
  expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(updater.checkForUpdates).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(3_599_999);
  expect(updater.checkForUpdates).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(updater.checkForUpdates).toHaveBeenCalledTimes(3);
});

it("disposes the schedule and owned listeners without publishing a late check result", async () => {
  const { feature, updater, application, window, dispose } = await setup();
  const external = vi.fn();
  updater.on("update-available", external);
  const downloaded = updater.listeners("update-downloaded");
  let finish = () => {};
  updater.checkForUpdates.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  await vi.advanceTimersByTimeAsync(10_000);
  const pending = feature.checkForUpdatesNow();
  const interrupted = expect(pending).rejects.toThrow();
  const observed: UpdateStatus[] = [];
  feature.subscribe((status) => observed.push(status));
  const sentBeforeDisposal = window.webContents.send.mock.calls.length;
  await dispose();
  await interrupted;
  expect(updater.eventNames()).toEqual(["update-available"]);
  expect(updater.listeners("update-available")).toEqual([external]);
  expect(vi.getTimerCount()).toBe(0);
  // Installation's quit observation remains owned by its existing will-quit cleanup.
  expect(application.listenerCount("before-quit")).toBe(1);
  for (const listener of downloaded) listener({ version: "0.14.0" });
  updater.emit("update-available", { version: "0.14.0" });
  finish();
  await Promise.resolve();
  expect(feature.getUpdateStatus()).toEqual({ state: "checking" });
  await vi.advanceTimersByTimeAsync(7_200_000);
  expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
  expect(observed).toEqual([]);
  expect(window.webContents.send).toHaveBeenCalledTimes(sentBeforeDisposal);
  expect(notifications).toEqual([]);
});

it("closes an update notification and removes its click listener on disposal", async () => {
  const { updater, window, dispose } = await setup();
  updater.emit("update-downloaded", { version: "0.14.0" });
  expect(notifications).toHaveLength(1);
  const [notification] = notifications;
  expect(notification.show).toHaveBeenCalledTimes(1);
  notification.emit("click");
  expect(window.focus).toHaveBeenCalledTimes(1);
  await dispose();
  expect(notification.close).toHaveBeenCalledTimes(1);
  expect(notification.listenerCount("click")).toBe(0);
  notification.emit("click");
  expect(window.focus).toHaveBeenCalledTimes(1);
});

it.each([
  ["invalid update manifest", { state: "error", message: "invalid update manifest", failedOperation: "check" }],
  ["net::ERR_INTERNET_DISCONNECTED", { state: "idle" }],
])("maps a failed check to today's status: %s", async (message, expected) => {
  const { feature, updater } = await setup();
  updater.checkForUpdates.mockRejectedValueOnce(new Error(message));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(feature.getUpdateStatus()).toEqual(expected);
});

it("shares a scheduled check with a manual check instead of starting another", async () => {
  const { feature, updater } = await setup();
  let finish = () => {};
  updater.checkForUpdates.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  await vi.advanceTimersByTimeAsync(10_000);
  const manual = feature.checkForUpdatesNow();
  expect(feature.checkForUpdatesNow()).toBe(manual);
  expect(feature.getUpdateStatus()).toEqual({ state: "checking" });
  expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
  updater.emit("update-not-available", { version: "0.13.0" });
  finish();
  await expect(manual).resolves.toEqual({ state: "not-available", version: "0.13.0" });
});
