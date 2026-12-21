import { describe, expect, it, vi } from "vitest";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Clock, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { SessionRuntime, type ProtocolAdapter } from "../session-runtime.js";

const request = { sessionId: "idle", threadId: "idle", cwd: ".", permissionMode: "default" };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => { resolve = release; });
  return { promise, resolve };
}

async function fixture(options: { interrupt?: () => Promise<void>; close?: () => Promise<void>; spawn?: () => Promise<void> } = {}) {
  const scope = await runBoundary(Scope.make());
  const clock = await runBoundary(TestClock.make().pipe(Effect.provideService(Scope.Scope, scope)));
  const runner: BoundaryRunner<never> = {
    run: (effect) => runBoundary(effect.pipe(Effect.provideService(Clock.Clock, clock))),
    start: (effect) => startBoundary(effect.pipe(Effect.provideService(Clock.Clock, clock))),
  };
  const calls: string[] = [];
  const held = new Set<string>();
  const adapter: ProtocolAdapter<{ id: string; busy: boolean }> = {
    spawn: async ({ sessionId }) => { calls.push(`spawn:${sessionId}`); await options.spawn?.(); return { state: { id: sessionId, busy: false }, pids: [42] }; },
    isStale: () => false,
    isBusy: (state) => { calls.push(`busy:${state.id}`); return state.busy; },
    interrupt: async ({ id }) => { calls.push(`interrupt:${id}`); await options.interrupt?.(); },
    close: async ({ id }) => { calls.push(`close:${id}`); await options.close?.(); },
  };
  const runtime = new SessionRuntime(adapter, {
    providerId: "test", effect: { runner }, idleTtlMs: 60_000,
    occupancy: { openSession: () => 1, closeSession: () => {}, nativeChanged: () => {}, read: ({ threadId }) => ({ held: held.has(threadId), lastActivityAt: null, lastUserTurnAt: null }) },
    jobObject: { isWindowsJob: false, assign: () => false, setDescription: () => {} },
    envService: { getEnv: () => ({}) },
    processes: {
      open: () => { throw new Error("not used"); },
      run: async () => { throw new Error("not used"); },
      attach: () => {},
      terminateTree: async (pid) => { calls.push(`kill:${pid}`); },
    },
  });
  return {
    runtime, calls, held,
    advance: (ms: number) => runner.run(clock.adjust(ms)),
    pendingSleeps: () => clock.stateUnsafe().sleeps.map(([deadline]) => deadline),
    dispose: async () => { await runtime.shutdown(); await runBoundary(Scope.close(scope, Exit.void)); },
  };
}

describe("SessionRuntime clock ownership", () => {
  it("evicts strictly after TTL on the next sweep", async () => {
    const f = await fixture();
    try {
      const state = await f.runtime.acquire(request);
      await f.advance(60_000);
      expect(f.runtime.get("idle")).toBe(state);
      expect(f.calls.filter((call) => call.startsWith("close:"))).toEqual([]);
      await f.advance(60_000);
      expect(f.runtime.size).toBe(0);
      expect(f.calls.filter((call) => call.startsWith("close:"))).toEqual(["close:idle"]);
    } finally { await f.dispose(); }
  });

  it("preserves busy and protected peers in the idle sweep", async () => {
    const f = await fixture();
    try {
      await f.runtime.acquire(request);
      const busy = await f.runtime.acquire({ ...request, sessionId: "busy", threadId: "busy" });
      busy.busy = true;
      const protectedState = await f.runtime.acquire({ ...request, sessionId: "protected", threadId: "protected" });
      f.held.add("protected");
      await f.advance(120_000);
      expect(f.runtime.states()).toEqual([busy, protectedState]);
      expect(f.calls.filter((call) => call.startsWith("close:"))).toEqual(["close:idle"]);
    } finally { await f.dispose(); }
  });

  it.each(["reuse", "usage"])("refreshes idle age on the pool clock after %s", async (path) => {
    const f = await fixture();
    try {
      const state = await f.runtime.acquire(request);
      await f.advance(60_000);
      if (path === "reuse") await f.runtime.acquire(request);
      else f.runtime.recordUsage("idle");
      await f.advance(60_000);
      expect(f.runtime.get("idle")).toBe(state);
      await f.advance(60_000);
      expect(f.runtime.size).toBe(0);
    } finally { await f.dispose(); }
  });

  it("does no sweep, grace escalation or adapter work after shutdown", async () => {
    const f = await fixture();
    try {
      await f.runtime.acquire(request);
      await f.runtime.shutdown();
      expect(f.pendingSleeps()).toEqual([]);
      const before = [...f.calls];
      await f.advance(3_600_000);
      expect(f.calls).toEqual(before);
      expect(f.pendingSleeps()).toEqual([]);
    } finally { await f.dispose(); }
  });

  it("joins a sweep in grace at shutdown through close and process termination", async () => {
    const interrupt = deferred();
    const close = deferred();
    const f = await fixture({ interrupt: () => interrupt.promise, close: () => close.promise });
    try {
      await f.runtime.acquire(request);
      await f.advance(120_000);
      expect(f.calls).toContain("interrupt:idle");
      let finished = false;
      const shutdown = f.runtime.shutdown().then(() => { finished = true; });
      await f.advance(4_999);
      expect(f.calls).not.toContain("close:idle");
      expect(finished).toBe(false);
      await f.advance(1);
      expect(f.calls).toContain("close:idle");
      await f.advance(4_999);
      expect(f.calls).not.toContain("kill:42");
      await f.advance(1);
      expect(f.calls).toContain("kill:42");
      expect(finished).toBe(false);
      close.resolve();
      interrupt.resolve();
      await shutdown;
      expect(finished).toBe(true);
      expect(f.calls.filter((call) => /^(interrupt|close|kill):/.test(call))).toEqual(["interrupt:idle", "close:idle", "kill:42"]);
    } finally { interrupt.resolve(); close.resolve(); await f.dispose(); }
  });

  it("detaches an aborted waiter with its exact reason and keeps its peer alive", async () => {
    const spawn = deferred();
    const f = await fixture({ spawn: () => spawn.promise });
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const reason = { cancelled: "first waiter" };
    try {
      const aborted = expect(f.runtime.acquire({ ...request, signal: controller.signal })).rejects.toBe(reason);
      const peer = f.runtime.acquire(request);
      controller.abort(reason);
      await aborted;
      expect(remove.mock.calls.map(([name]) => name)).toEqual(["abort"]);
      spawn.resolve();
      const state = await peer;
      expect(await f.runtime.acquire(request)).toBe(state);
      expect(f.calls.filter((call) => call.startsWith("spawn:"))).toEqual(["spawn:idle"]);
      expect(f.calls.filter((call) => call.startsWith("close:"))).toEqual([]);
    } finally { spawn.resolve(); await f.dispose(); }
  });

  it("rejects an already aborted signal before spawning or starting a clock", async () => {
    const f = await fixture();
    const reason = { cancelled: "before acquire" };
    const controller = new AbortController();
    controller.abort(reason);
    try {
      await expect(f.runtime.acquire({ ...request, signal: controller.signal })).rejects.toBe(reason);
      await f.advance(120_000);
      expect(f.calls).toEqual([]);
    } finally { await f.dispose(); }
  });

  it.each(["success", "failure"])("removes the waiter abort listener on spawn %s", async (outcome) => {
    const failure = new Error("spawn failed");
    const f = await fixture({ spawn: async () => { if (outcome === "failure") throw failure; } });
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, "addEventListener");
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    try {
      const acquiring = f.runtime.acquire({ ...request, signal: controller.signal });
      if (outcome === "failure") await expect(acquiring).rejects.toBe(failure);
      else expect((await acquiring).id).toBe("idle");
      expect(add.mock.calls.map(([name]) => name)).toEqual(["abort"]);
      expect(remove.mock.calls.map(([name]) => name)).toEqual(["abort"]);
      expect(remove.mock.calls[0]?.[1]).toBe(add.mock.calls[0]?.[1]);
    } finally { await f.dispose(); }
  });
});
