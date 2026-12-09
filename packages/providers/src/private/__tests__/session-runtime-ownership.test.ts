import { describe, expect, it, vi } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { SessionRuntime, type ProtocolAdapter } from "../session-runtime.js";

const request = { sessionId: "session", threadId: "thread", cwd: ".", permissionMode: "default" };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => { resolve = release; });
  return { promise, resolve };
}

function pool(adapter: ProtocolAdapter<number>) {
  const openSession = vi.fn(() => 1);
  const runtime = new SessionRuntime(adapter, {
    providerId: "test",
    effect: { runner: { run: runBoundary, start: startBoundary } },
    occupancy: { openSession, closeSession: () => {}, nativeChanged: () => {}, read: () => ({ held: false, lastActivityAt: null, lastUserTurnAt: null }) },
    jobObject: { isWindowsJob: false, assign: () => false, setDescription: () => {} },
    envService: { getEnv: () => ({}) },
  });
  return { runtime, openSession };
}

describe("SessionRuntime ownership", () => {
  it("keeps one shared spawn alive after its first waiter aborts", async () => {
    const gate = deferred();
    const started = deferred();
    const spawn = vi.fn(async () => { started.resolve(); await gate.promise; return { state: 7, pids: [] }; });
    const close = vi.fn();
    const { runtime } = pool({ spawn, close, interrupt: () => {}, isBusy: () => false, isStale: () => false });
    const controller = new AbortController();
    const reason = new Error("waiter cancelled");
    try {
      const first = expect(runtime.acquire({ ...request, signal: controller.signal })).rejects.toBe(reason);
      await started.promise;
      const second = runtime.acquire(request);
      controller.abort(reason);
      await first;
      expect(close.mock.calls).toEqual([]);
      gate.resolve();
      expect(await second).toBe(7);
      expect(await runtime.acquire(request)).toBe(7);
      expect(spawn.mock.calls).toEqual([[{ ...request, signal: controller.signal, env: {} }]]);
      expect(close.mock.calls).toEqual([]);
    } finally {
      gate.resolve();
      await runtime.shutdown();
    }
    expect(close.mock.calls).toEqual([[7]]);
  });

  it("joins a pending spawn at shutdown and retires it without opening occupancy", async () => {
    const gate = deferred();
    const started = deferred();
    const close = vi.fn();
    const { runtime, openSession } = pool({
      spawn: async () => { started.resolve(); await gate.promise; return { state: 9, pids: [] }; },
      close, interrupt: () => {}, isBusy: () => false, isStale: () => false,
    });
    let shutdownFinished = false;
    const acquiring = expect(runtime.acquire(request)).rejects.toThrow("stopped during spawn");
    await started.promise;
    const shuttingDown = runtime.shutdown().then(() => { shutdownFinished = true; });
    await Promise.resolve();
    expect(shutdownFinished).toBe(false);
    gate.resolve();
    await Promise.all([acquiring, shuttingDown]);
    expect(shutdownFinished).toBe(true);
    expect(close.mock.calls).toEqual([[9]]);
    expect(openSession.mock.calls).toEqual([]);
    expect(runtime.size).toBe(0);
  });

  it("fences replacement until a failed retirement can finish its retry", async () => {
    const retryStarted = deferred();
    const retry = deferred();
    const failure = new Error("native session still open");
    let attempts = 0;
    const spawn = vi.fn(async () => ({ state: 3, pids: [] }));
    const { runtime } = pool({
      spawn,
      close: async () => {
        attempts++;
        if (attempts === 1) throw failure;
        if (attempts === 2) { retryStarted.resolve(); await retry.promise; }
      },
      interrupt: () => {}, isBusy: () => false, isStale: () => false,
    });
    try {
      await runtime.acquire(request);
      await expect(runtime.stop(request.sessionId)).rejects.toBe(failure);
      let acquired = false;
      const acquiring = runtime.acquire(request).then((state) => { acquired = true; return state; });
      await retryStarted.promise;
      expect(acquired).toBe(false);
      expect(spawn).toHaveBeenCalledTimes(1);
      retry.resolve();
      expect(await acquiring).toBe(3);
      expect(spawn).toHaveBeenCalledTimes(2);
    } finally {
      retry.resolve();
      await runtime.shutdown();
    }
  });
});
