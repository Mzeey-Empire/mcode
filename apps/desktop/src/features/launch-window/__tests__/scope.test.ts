import type { LaunchFailure, LaunchState } from "@mcode/contracts/launch";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { Effect, ManagedRuntime } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { UpdateStatus } from "../../application-updates/index.js";
import type { LaunchEvent } from "../launch-state.js";
import { registerLaunchIpc } from "../launch-ipc.js";
import { createLaunchWindow } from "../launch-window.js";
import { DesktopLaunch, DesktopLaunchLive } from "../scope.js";

const native = vi.hoisted(() => {
  const listeners = new Map<string, () => void>();
  const window = {
    webContents: {},
    on: (event: string, listener: () => void) => { listeners.set(event, listener); },
    loadFile: vi.fn(), loadURL: vi.fn(),
    close: vi.fn(() => listeners.get("close")?.()),
  };
  return { window, listeners, quit: vi.fn(), dialog: vi.fn() };
});
vi.mock("electron", () => ({
  BrowserWindow: function () { return native.window; },
  nativeTheme: { shouldUseDarkColors: false },
  screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 900 } }) },
  dialog: { showErrorBox: native.dialog },
}));

const migration: LaunchFailure = { kind: "refused", refusal: { kind: "migration-failed", databasePath: "/db", sqliteMessage: "broken", backupPath: null } };
const cleanups: (() => Promise<void>)[] = [];
beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); native.listeners.clear(); vi.stubEnv("ELECTRON_RENDERER_URL", ""); });
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); vi.useRealTimers(); vi.unstubAllEnvs(); });

async function setup(failure: LaunchFailure = migration) {
  const runtime = ManagedRuntime.make(DesktopLaunchLive);
  cleanups.push(() => runtime.dispose());
  const runner = makeBoundaryRunner(runtime);
  const order: string[] = [];
  const observers = new Set<(event: LaunchEvent) => void>();
  const oldObservers: ((event: LaunchEvent) => void)[] = [];
  const updateListeners = new Set<(status: UpdateStatus) => void>();
  const handlers = new Map<string, (event: { sender: unknown }, value: unknown) => unknown>();
  const events = new Map<string, (event: { sender: unknown }, value: unknown) => void>();
  const published: LaunchState[] = [];
  const attempts: { resolve: (port: number) => void; reject: (error: unknown) => void }[] = [];
  let finishCheck: (status: UpdateStatus) => void = () => {};
  let hasCard = false;
  const showCard = vi.fn((isReady: () => boolean) => {
    hasCard = true;
    createLaunchWindow({ themeHintPath: "", quit: native.quit, isReady });
  });
  const session = await runner.run(Effect.flatMap(DesktopLaunch, (launch) => launch.open({
    classification: "updated", createMain: () => {}, revealMain: vi.fn(), hideMain: vi.fn(), writeVersion: vi.fn(),
    showCard,
    closeCard: () => { if (hasCard) { native.window.close(); hasCard = false; } },
    publish: (state) => published.push(state),
    connect: () => new Promise<number>((resolve, reject) => { order.push(`connect:${attempts.length + 1}`); attempts.push({ resolve, reject }); }),
    retryStart: () => order.push("retry"),
    classifyFailure: () => failure,
    observeStartup: (observer) => {
      observers.add(observer); oldObservers.push(observer); order.push("observe");
      return () => { observers.delete(observer); order.push("unobserve"); };
    },
    updates: {
      initialize: () => {},
      subscribe: (listener) => { updateListeners.add(listener); return () => { updateListeners.delete(listener); order.push("unsubscribe"); }; },
      getUpdateStatus: () => ({ state: "idle" }),
      checkForUpdatesNow: () => new Promise<UpdateStatus>((resolve) => { finishCheck = resolve; }),
      downloadUpdate: async () => {}, installUpdate: async () => ({ kind: "started" }),
    },
    registerIpc: (current) => registerLaunchIpc({
      ipc: {
        handle: (channel, listener) => { handlers.set(channel, listener); },
        on: (channel, listener) => { events.set(channel, listener); },
        removeHandler: (channel) => { handlers.delete(channel); },
        removeListener: (channel, listener) => { if (events.get(channel) === listener) events.delete(channel); },
      },
      getContents: () => native.window.webContents, getState: () => current.controller.getCardState(), resize: () => {},
      quit: native.quit, retry: current.retry, installUpdate: () => { runner.start(current.installUpdate); },
      dataDir: "/data", writeClipboard: () => {}, openPath: async () => "",
    }),
  }, runner)));
  const connected = runner.run(session.connect).then((port) => ({ port }), () => ({ interrupted: true }));
  await vi.waitFor(() => expect(attempts).toHaveLength(1));
  return { runtime, runner, session, attempts, connected, observers, oldObservers, updateListeners, handlers, events, published, order, showCard, finishCheck: (status: UpdateStatus) => finishCheck(status) };
}

it("disposal cancels a failed attempt's deadlines, retry waiter, IPC and subscriptions", async () => {
  const current = await setup();
  current.attempts[0].reject(new Error("migration failed"));
  await vi.waitFor(() => expect(current.session.controller.getState()).toMatchObject({ kind: "failed", fix: { kind: "checking" } }));
  expect(current.updateListeners.size).toBe(1);
  expect(current.observers.size).toBe(1);
  expect(vi.getTimerCount()).toBe(1);
  expect(current.handlers.size).toBe(6);
  await current.runtime.dispose();
  expect(await current.connected).toEqual({ interrupted: true });
  expect(vi.getTimerCount()).toBe(0);
  expect(current.updateListeners.size).toBe(0);
  expect(current.observers.size).toBe(0);
  expect(current.handlers.size).toBe(0);
  expect(current.events.size).toBe(0);
  const states = [...current.published];
  current.finishCheck({ state: "available", version: "9.0.0" });
  current.oldObservers[0]({ type: "spawned", startupId: "late" });
  current.session.retry();
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(current.published).toEqual(states);
  expect(current.attempts).toHaveLength(1);
});

it("retry releases the old deadline and observers before connecting and ignores stale completion", async () => {
  const current = await setup();
  current.attempts[0].reject(new Error("migration failed"));
  await vi.waitFor(() => expect(current.updateListeners.size).toBe(1));
  expect(vi.getTimerCount()).toBe(1);
  current.session.retry(); current.session.retry();
  await vi.waitFor(() => expect(current.attempts).toHaveLength(2));
  expect(vi.getTimerCount()).toBe(0);
  expect(current.updateListeners.size).toBe(0);
  expect(current.observers.size).toBe(1);
  expect(current.order.indexOf("unobserve")).toBeLessThan(current.order.indexOf("connect:2"));
  expect(current.order.indexOf("unsubscribe")).toBeLessThan(current.order.indexOf("connect:2"));
  const states = [...current.published];
  current.finishCheck({ state: "available", version: "9.0.0" });
  current.oldObservers[0]({ type: "spawned", startupId: "old-attempt" });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(current.session.controller.getCardState()).toEqual({ kind: "starting" });
  expect(current.published).toEqual(states);
});

it("closing the scoped card during a pending launch neither quits nor opens a dialog", async () => {
  const current = await setup();
  await vi.advanceTimersByTimeAsync(2000);
  expect(current.showCard).toHaveBeenCalledTimes(1);
  await current.runtime.dispose();
  expect(native.window.close).toHaveBeenCalledTimes(1);
  expect(native.quit).not.toHaveBeenCalled();
  expect(native.dialog).not.toHaveBeenCalled();
  expect(await current.connected).toEqual({ interrupted: true });
  current.attempts[0].resolve(12345);
  await vi.advanceTimersByTimeAsync(3000);
  expect(current.session.controller.getState()).toEqual({ kind: "starting" });
});

it("a failed connection still publishes the existing refusal and card IPC result", async () => {
  const failure: LaunchFailure = { kind: "refused", refusal: { kind: "disk-full", databasePath: "/data/db", detail: "SQLITE_FULL" } };
  const current = await setup(failure);
  current.attempts[0].reject(new Error("disk full"));
  await vi.waitFor(() => expect(current.showCard).toHaveBeenCalledTimes(1));
  expect(current.published).toEqual([{ kind: "failed", failure, fix: null }]);
  expect(current.handlers.get("launch:get-state")?.({ sender: native.window.webContents }, undefined)).toEqual({ kind: "failed", failure, fix: null });
});

it("keeps the 399/400 card delay and the 119/120 close animation boundary", async () => {
  const current = await setup();
  const observer = current.oldObservers[0];
  observer({ type: "spawned", startupId: "first" });
  observer({ type: "work", startupId: "first", work: { kind: "working", stage: "saving", done: 0, total: 1 } });
  await vi.advanceTimersByTimeAsync(399);
  expect(current.showCard).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(current.showCard).toHaveBeenCalledTimes(1);
  current.attempts[0].resolve(12345);
  expect(await current.connected).toEqual({ port: 12345 });
  await vi.advanceTimersByTimeAsync(119);
  expect(native.window.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(native.window.close).toHaveBeenCalledTimes(1);
  expect(native.quit).not.toHaveBeenCalled();
});
