import * as NodeEvents from "node:events";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { runBoundary } from "@mcode/shared/effect";
import { Effect, Layer } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { makeOpenCodeLifecycleLayer, OpenCodeLifecycle, type OpenCodeLifecyclePort } from "../../../opencode-lifecycle.js";
import { mockShutdownHost } from "../../__tests__/helpers/mock-shutdown-host.js";
import type { OpenCodeHttpClient } from "../opencode-http-client.js";
import { createTestOpenCodeProvider } from "./test-provider.js";
import { OpenCodeServerPool, type OpenCodePoolDeps } from "../opencode-server-pool.js";

const key = { binaryPath: "opencode", cwd: "/w/a", hostname: "127.0.0.1" };

afterEach(() => vi.useRealTimers());

function fixture(lifecycle: OpenCodeLifecyclePort, overrides: Partial<OpenCodePoolDeps>) {
  const child = Object.assign(new NodeEvents.EventEmitter(), { pid: 4242, kill: () => true });
  const terminateTree = vi.fn(async (_pid: number) => {});
  const waitForPortClosed = vi.fn(async (_hostname: string, _port: number) => {});
  const spawn = vi.fn(() => child);
  const pool = new OpenCodeServerPool({
    lifecycle, spawn, terminateTree, waitForPortClosed,
    waitForHealth: async () => {}, findFreePort: async () => 4096,
    now: () => Date.now(), env: () => ({}), ...overrides,
  });
  return { lifecycle, pool, child, terminateTree, waitForPortClosed, spawn };
}

function withPool(overrides: Partial<OpenCodePoolDeps>, test: (f: ReturnType<typeof fixture>) => Promise<void>) {
  return runBoundary(Effect.scoped(Effect.gen(function* () {
    const context = yield* Layer.build(makeOpenCodeLifecycleLayer());
    const lifecycle = yield* Effect.provide(OpenCodeLifecycle, context);
    const f = fixture(lifecycle, overrides);
    yield* Effect.promise(async () => {
      try { await test(f); }
      finally { await f.pool.shutdown(); }
    });
  })));
}

it("lifecycle close cancels startup and releases its process, port, listeners and timers", async () => {
  vi.useFakeTimers();
  const health: { signal?: AbortSignal } = {};
  await withPool({ waitForHealth: (_url, _timeout, signal) => {
    health.signal = signal;
    return new Promise<void>(() => {});
  } }, async (f) => {
    const acquiring = expect(f.pool.acquire(key)).rejects.toThrow("shutting down");
    await vi.waitFor(() => expect(health.signal?.aborted).toBe(false));
    await f.lifecycle.close();
    await acquiring;
    expect(health.signal?.aborted).toBe(true);
    expect(f.terminateTree.mock.calls).toEqual([[4242]]);
    expect(f.waitForPortClosed.mock.calls).toEqual([["127.0.0.1", 4096]]);
    expect(f.pool.size).toBe(0);
    expect(f.child.listenerCount("error")).toBe(0);
    expect(f.child.listenerCount("exit")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("idle eviction retains the five-minute TTL and minute cadence and releases entry resources", async () => {
  vi.useFakeTimers();
  await withPool({}, async (f) => {
    await f.pool.acquire(key);
    f.pool.release(key);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(f.pool.size).toBe(1);
    expect(f.terminateTree.mock.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(f.pool.size).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.pool.size).toBe(0);
    expect(f.terminateTree.mock.calls).toEqual([[4242]]);
    expect(f.waitForPortClosed.mock.calls).toEqual([["127.0.0.1", 4096]]);
    expect(f.child.listenerCount("exit")).toBe(0);
    expect(f.child.listenerCount("error")).toBe(0);
    await f.lifecycle.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("failed pool close retains ownership and a second close retries cleanup", async () => {
  let failing = true;
  const terminated: number[] = [];
  await withPool({ terminateTree: async (pid) => {
    terminated.push(pid);
    if (failing) throw new Error("tree still alive");
  } }, async (f) => {
    try {
      await f.pool.acquire(key);
      await expect(f.pool.shutdown()).rejects.toThrow("shutdown failed");
      expect(f.pool.size).toBe(1);
      expect(f.waitForPortClosed.mock.calls).toEqual([]);
      failing = false;
      await f.pool.shutdown();
      expect(terminated).toEqual([4242, 4242]);
      expect(f.waitForPortClosed.mock.calls).toEqual([["127.0.0.1", 4096]]);
      expect(f.pool.size).toBe(0);
      expect(f.child.listenerCount("exit")).toBe(0);
    } finally { failing = false; }
  });
});

it("an attached server survives lifecycle close without acquiring or terminating a pooled server", async () => {
  await withPool({}, async (f) => {
    const settings = getDefaultSettings();
    settings.provider.opencode.serveUrl = "http://127.0.0.1:7777";
    const host = mockShutdownHost(() => {});
    host.effect = { ...host.effect, opencodeLifecycle: f.lifecycle };
    host.processes.terminateTree = f.terminateTree;
    const http: OpenCodeHttpClient = {
      createSession: async () => ({ id: "attached" }),
      promptAsync: async () => {}, abortSession: vi.fn(async () => {}),
      listModels: async () => [], listSessionMessages: async () => [],
      getSessionStatus: async () => ({}), replyPermission: async () => {},
      replyQuestion: async () => {}, rejectQuestion: async () => {},
      subscribeEvents: async (_endpoint, signal) => new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
        if (signal.aborted) resolve();
      }),
    };
    const provider = createTestOpenCodeProvider(host, { settings: { get: () => settings }, processScope: { create: () => null } });
    provider.configureTestSeams({ pool: f.pool, http, probeCli: async () => ({ binaryPath: "opencode", version: "test" }) });
    const request: TurnRequest<"opencode"> = {
      turnId: "attached-turn", turnExecutionId: "22222222-2222-4222-8222-222222222222",
      sessionId: "mcode-attached", workspaceId: "workspace", threadId: "attached",
      message: "hello", cwd: "/w/a", model: "model", permissionMode: "full",
      interactionMode: "build", providerOptions: {},
    };
    try {
      await provider.sendTurn(request);
      await f.lifecycle.close();
      expect(f.spawn.mock.calls).toEqual([]);
      expect(f.terminateTree.mock.calls).toEqual([]);
      expect(f.waitForPortClosed.mock.calls).toEqual([]);
      expect(http.abortSession).not.toHaveBeenCalled();
    } finally {
      await provider.shutdown();
    }
  });
});
