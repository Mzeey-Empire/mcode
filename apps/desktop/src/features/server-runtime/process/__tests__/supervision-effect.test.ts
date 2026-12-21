import { afterEach, describe, expect, it, vi } from "vitest";
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import { Effect, Layer, ManagedRuntime } from "effect";
import { makeBoundaryRunner } from "@mcode/shared/effect";

const fakes = vi.hoisted(() => ({
  spawn: vi.fn(),
  readLock: vi.fn(),
  owners: new Set<string>(),
  lock: {
    pid: 12345, port: 19600, authToken: "test-token", startedAt: "2026-01-01",
    version: "test", ipcPath: "",
  },
}));

vi.mock("electron", () => ({ app: { isPackaged: false, getVersion: () => "test" } }));
vi.mock("@mcode/shared", () => ({ getMcodeDir: () => "/unused-supervision-test" }));
vi.mock("../child.js", () => ({
  getServerPortBand: () => ({ min: 19600, max: 19700 }),
  resolveServerPathsEffect: () => Effect.succeed({}),
  SERVER_LOG_PATH: "/unused-supervision-test/server.log",
  spawnServerProcess: fakes.spawn,
}));
vi.mock("../startup.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../startup.js")>();
  return {
    ...original,
    findAvailablePort: async () => 19600,
    createStartupLockDependencies: () => ({
      createLock: () => { fakes.owners.add("this-start"); return { pid: 1, token: "this-start" }; },
      releaseLock: (owner: { token: string }) => { fakes.owners.delete(owner.token); },
    }),
  };
});
vi.mock("../lock.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lock.js")>(),
  readPreferredPort: () => null,
  tryExistingServer: async () => null,
  readServerLockWithRetryEffect: () => fakes.readLock(),
}));

import { ServerManager } from "../manager.js";

describe("Effect server supervision", () => {
  afterEach(() => { vi.restoreAllMocks(); fakes.owners.clear(); });

  it.each(["readiness", "lock read"])("interrupts pending %s, kills only its child, and releases only its startup hold", async (stage) => {
    const child = Object.assign(new NodeEvents.EventEmitter(), { pid: 12345, exitCode: null, signalCode: null });
    const log = new NodeStream.PassThrough();
    fakes.spawn.mockReturnValue({ child, stderrStream: log });
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const fetch = vi.spyOn(globalThis, "fetch");
    const runtime = ManagedRuntime.make(Layer.empty);
    const runner = makeBoundaryRunner(runtime);
    const controller = new AbortController();
    const manager = new ServerManager("linux", undefined, {
      ...runner, run: (effect) => runner.runWithSignal(effect, controller.signal),
    });
    const pending = Promise.withResolvers<void>();
    const health = Promise.withResolvers<boolean>();
    const lock = Promise.withResolvers<typeof fakes.lock>();
    fakes.readLock.mockReturnValue(stage === "lock read"
      ? Effect.promise(() => { pending.resolve(); return lock.promise; })
      : Effect.succeed(fakes.lock));
    vi.spyOn(manager, "isHealthy").mockImplementation(() => {
      if (stage === "lock read") return Promise.resolve(true);
      pending.resolve();
      return health.promise;
    });
    const unexpectedExit = vi.fn();
    manager.onUnexpectedExit = unexpectedExit;
    const start = manager.start();
    const rejected = expect(start).rejects.toBeInstanceOf(Error);
    try {
      await pending.promise;
      fakes.owners.add("replacement");
      controller.abort();
      await rejected;
      expect(kill.mock.calls).toEqual([[-12345, "SIGKILL"]]);
      expect([...fakes.owners]).toEqual(["replacement"]);
      expect(log.writableEnded).toBe(true);
      expect(child.listenerCount("exit")).toBe(0);
      child.emit("exit", 1);
      expect(unexpectedExit).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      health.resolve(false);
      lock.resolve(fakes.lock);
      await runtime.dispose();
    }
  });

  it("releases ready supervision without killing or requesting shutdown", async () => {
    const child = Object.assign(new NodeEvents.EventEmitter(), { pid: 12345, exitCode: null, signalCode: null });
    const log = new NodeStream.PassThrough();
    fakes.spawn.mockReturnValue({ child, stderrStream: log });
    fakes.readLock.mockReturnValue(Effect.succeed(fakes.lock));
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const fetch = vi.spyOn(globalThis, "fetch");
    const runtime = ManagedRuntime.make(Layer.empty);
    const runner = makeBoundaryRunner(runtime);
    const manager = new ServerManager("linux", undefined, runner);
    vi.spyOn(manager, "isHealthy").mockResolvedValue(true);
    const unexpectedExit = vi.fn();
    manager.onUnexpectedExit = unexpectedExit;
    try {
      await expect(manager.start()).resolves.toEqual({ port: 19600, authToken: "test-token" });
      manager.shutdown();
      await runtime.dispose();
      expect(kill).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(child.exitCode).toBeNull();
      expect(log.writableEnded).toBe(true);
      expect(child.listenerCount("exit")).toBe(0);
      child.emit("exit", 0);
      expect(unexpectedExit).not.toHaveBeenCalled();
    } finally {
      manager.shutdown();
      await runtime.dispose();
    }
  });
});
