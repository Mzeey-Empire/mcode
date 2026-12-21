import * as NodeEvents from "node:events";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApplicationUpdates, ApplicationUpdatesLive } from "../scope.js";
import { createServerQuitHandler } from "../../server-runtime/quit.js";

vi.mock("electron", () => ({ Notification: { isSupported: () => false } }));

const cleanups: (() => Promise<void>)[] = [];
beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
});

async function setup(options: { dev?: boolean; hungFinalizer?: boolean } = {}) {
  const order: string[] = [];
  const replacement = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const finalizer = Promise.withResolvers<void>();
  const updater = Object.assign(new NodeEvents.EventEmitter(), {
    channel: "latest", allowPrerelease: false, allowDowngrade: false,
    autoDownload: false, autoInstallOnAppQuit: true, forceDevUpdateConfig: false,
    checkForUpdates: vi.fn(async () => {}), downloadUpdate: vi.fn(async () => {}),
    quitAndInstall: vi.fn(() => application.quit()),
  });
  const application = Object.assign(new NodeEvents.EventEmitter(), {
    isPackaged: !options.dev, getVersion: () => "0.13.0",
    quit: vi.fn(() => {
      order.push("quit");
      const event = { prevented: false, preventDefault() { this.prevented = true; } };
      application.emit("before-quit", event);
      if (!event.prevented) application.emit("will-quit", event);
      if (!event.prevented) order.push("exit");
    }),
  });
  const runtime = ManagedRuntime.make(Layer.mergeAll(ApplicationUpdatesLive, TestClock.layer(),
    Layer.effectDiscard(Effect.addFinalizer(() => options.hungFinalizer
      ? Effect.promise(() => finalizer.promise) : Effect.void))));
  const runner = makeBoundaryRunner(runtime);
  const dispose = vi.fn(async () => { order.push("dispose"); await runtime.dispose(); });
  application.on("will-quit", createServerQuitHandler({
    recordQuit: vi.fn(), isDev: () => Boolean(options.dev),
    stopDevServer: () => { order.push("stop"); return stopped.promise; },
    disposeRuntime: dispose, quit: () => application.quit(), logError: vi.fn(),
  }));
  const feature = await runner.run(Effect.flatMap(ApplicationUpdates, (updates) => updates.open({
    updater, application,
    windows: { getAllWindows: () => [], getFocusedWindow: () => null },
    timer: {
      setTimeout: (callback, delay) => setTimeout(callback, delay),
      clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
      setInterval: (callback, delay) => setInterval(callback, delay),
      clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
      setImmediate: (callback) => setImmediate(callback),
    },
    settings: () => ({ releaseLine: "stable", autoDownload: false, autoInstallOnQuit: true, checkInterval: "never" }),
    ipc: { handle: vi.fn(), removeHandler: vi.fn() },
    forceReplace: async () => { order.push("replace"); await replacement.promise; order.push("replaced"); },
    getActiveAgentCount: async () => 0,
  }, runner)));
  feature.initialize();
  cleanups.push(async () => {
    replacement.resolve(); stopped.resolve(); finalizer.resolve();
    await runtime.dispose(); feature.cleanup();
  });
  const download = () => updater.emit("update-downloaded", { version: "0.14.0" });
  return { order, replacement, stopped, finalizer, application, updater, runtime, runner, feature, dispose, download };
}

it("finishes pending installer replacement before disposing, then quits again", async () => {
  const subject = await setup();
  subject.download();
  subject.application.quit();
  await vi.advanceTimersByTimeAsync(0);
  expect(subject.order).toEqual(["quit", "replace"]);
  subject.replacement.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(subject.order).toEqual(["quit", "replace", "replaced", "quit", "dispose", "quit", "exit"]);
  expect(vi.getTimerCount()).toBe(0);
});

it("waits for the ordinary dev stop before disposal", async () => {
  const subject = await setup({ dev: true });
  subject.application.quit();
  await vi.advanceTimersByTimeAsync(0);
  expect(subject.order).toEqual(["quit", "stop"]);
  subject.stopped.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(subject.order).toEqual(["quit", "stop", "dispose", "quit", "exit"]);
});

it("deduplicates a second quit while replacement is pending", async () => {
  const subject = await setup();
  subject.download();
  subject.application.quit();
  subject.application.quit();
  await vi.advanceTimersByTimeAsync(0);
  expect(subject.order).toEqual(["quit", "quit", "replace"]);
  expect(subject.dispose).toHaveBeenCalledTimes(0);
  subject.replacement.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(subject.order.filter((step) => step === "replace")).toEqual(["replace"]);
  expect(subject.order.at(-1)).toBe("exit");
});

it("exits at the native watchdog bound with a hung runtime finalizer", async () => {
  const subject = await setup({ hungFinalizer: true });
  subject.application.quit();
  await vi.advanceTimersByTimeAsync(1_999);
  expect(subject.order).toEqual(["quit", "dispose"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(subject.order).toEqual(["quit", "dispose", "quit", "exit"]);
});

it("keeps the runtime usable after failed pending teardown and permits retry", async () => {
  const subject = await setup();
  subject.download();
  subject.application.quit();
  await vi.advanceTimersByTimeAsync(0);
  subject.replacement.reject(new Error("teardown refused"));
  await vi.advanceTimersByTimeAsync(0);
  expect(subject.order).toEqual(["quit", "replace"]);
  expect(subject.feature.getUpdateStatus()).toMatchObject({ state: "error", failedOperation: "install" });
  await expect(subject.runner.run(Effect.succeed(42))).resolves.toBe(42);
  subject.application.quit();
  await vi.advanceTimersByTimeAsync(0);
  expect(subject.order.at(-1)).toBe("exit");
});

it("keeps the runtime usable when dev teardown fails", async () => {
  const subject = await setup({ dev: true });
  subject.application.quit();
  subject.stopped.reject(new Error("stop refused"));
  await vi.advanceTimersByTimeAsync(0);
  expect(subject.order).toEqual(["quit", "stop"]);
  await expect(subject.runner.run(Effect.succeed(42))).resolves.toBe(42);
});

it("retains installer quit observation through disposal and the final quit attempt", async () => {
  const subject = await setup();
  subject.download();
  const install = subject.feature.installUpdate({ confirmed: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(subject.order).toEqual(["replace"]);
  subject.replacement.resolve();
  await vi.advanceTimersByTimeAsync(0);
  await expect(install).resolves.toEqual({ kind: "started" });
  expect(subject.order).toEqual(["replace", "replaced", "quit", "dispose", "quit", "exit"]);
  expect(subject.updater.quitAndInstall).toHaveBeenCalledTimes(1);
  expect(subject.application.listenerCount("before-quit")).toBe(0);
});

it("disposal disarms idle installation and fences a late replacement completion", async () => {
  vi.useRealTimers();
  const subject = await setup();
  const clock = await subject.runner.run(TestClock.testClockWith(Effect.succeed));
  subject.download();
  subject.feature.installWhenIdle();
  await subject.runner.run(TestClock.adjust(9_999));
  expect(subject.order).toEqual([]);
  await subject.runner.run(TestClock.adjust(1));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(subject.order).toEqual(["replace"]);
  await subject.runtime.dispose();
  subject.replacement.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(subject.updater.quitAndInstall).toHaveBeenCalledTimes(0);
  expect(subject.order).toEqual(["replace", "replaced"]);
  expect(clock.stateUnsafe().sleeps).toEqual([]);
});
