import * as NodeTimersPromises from "node:timers/promises";
import { runBoundary } from "@mcode/shared/effect";
import { Clock, Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContainmentPolling, sharedContainmentPolling } from "../containment-polling.js";
import { gracefulKillProcessTree, killProcessTree } from "../process-kill.js";
import { WindowsProcessScope } from "../windows-process-scope.js";

describe("containment polling ownership", () => {
  afterEach(() => vi.useRealTimers());

  const expectedForcefulCalls = {
    job: ["terminate"],
    "windows verification": ["taskkill /T /F /PID 101", "taskkill /F /PID 101"],
    "unix verification": ["-101:SIGKILL", "101:SIGKILL"],
    "windows graceful": ["taskkill /T /F /PID 101"],
    "unix graceful": ["-101:SIGKILL"],
    "unix second graceful": ["-101:SIGKILL"],
  };

  it.each(["job", "windows verification", "unix verification", "windows graceful", "unix graceful", "unix second graceful"] as const)(
    "finishes %s escalation after scope closure without retaining Effect sleeps",
    async (mode) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      vi.setSystemTime(0);
      await runBoundary(Effect.scoped(Effect.gen(function* () {
        const clock = yield* TestClock.make();
        const owner = yield* Scope.fork(yield* Effect.scope);
        yield* Layer.build(ContainmentPolling.layer()).pipe(
          Effect.provideService(Clock.Clock, clock),
          Effect.provideService(Scope.Scope, owner),
        );
        const calls: string[] = [];
        const pending = startPolling(mode, calls).then((value) => ({ value }), (error: unknown) => ({ error }));
        // Let the Promise facade finish its immediate inspections before checking its first sleep.
        yield* Effect.promise(() => NodeTimersPromises.setImmediate());
        expect(clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).toEqual([
          mode === "job" ? 10 : mode.endsWith("graceful") ? 2_000 : 50,
        ]);
        if (mode === "unix second graceful") {
          yield* clock.adjust(2_000);
          yield* Effect.promise(() => NodeTimersPromises.setImmediate());
          expect(calls).toEqual(["-101:SIGHUP", "101:0", "-101:SIGTERM"]);
          expect(clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).toEqual([4_000]);
        }
        const delay = mode === "job" ? 10 : mode.endsWith("graceful") ? 2_000 : 50;
        yield* clock.adjust(delay / 2);
        vi.setSystemTime(clock.currentTimeMillisUnsafe());
        const callsBeforeDisposal = [...calls];
        yield* Scope.close(owner, Exit.void);
        yield* Effect.promise(() => NodeTimersPromises.setImmediate());
        expect(owner.state._tag).toBe("Closed");
        expect(clock.stateUnsafe().sleeps).toEqual([]);
        yield* clock.adjust(10_000);
        expect(calls).toEqual(callsBeforeDisposal);
        expect(sharedContainmentPolling().now()).toBe(Date.now());
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(delay / 2 - 1));
        expect(calls).toEqual(callsBeforeDisposal);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1));
        expect(calls).not.toEqual(callsBeforeDisposal);
        yield* Effect.promise(() => vi.runAllTimersAsync());
        expect(yield* Effect.promise(() => pending)).toEqual({ value: mode === "job" ? { ok: true } : undefined });
        const forcefulCalls = calls.filter((call) => call === "terminate" || call.includes("SIGKILL") || call.includes("/F"));
        expect(forcefulCalls).toEqual(expectedForcefulCalls[mode]);
        expect(clock.stateUnsafe().sleeps).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
      })));
    },
  );

  it("uses TestClock while live and real timers for waits started after closure", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(0);
    await runBoundary(Effect.scoped(Effect.gen(function* () {
      const clock = yield* TestClock.make();
      const owner = yield* Scope.fork(yield* Effect.scope);
      const polling = new ContainmentPolling();
      yield* Layer.build(ContainmentPolling.layer(polling)).pipe(
        Effect.provideService(Clock.Clock, clock),
        Effect.provideService(Scope.Scope, owner),
      );
      let completed = false;
      const pending = polling.sleep(100).then(() => { completed = true; });
      yield* clock.adjust(99);
      expect(completed).toBe(false);
      expect(polling.now()).toBe(99);
      expect(vi.getTimerCount()).toBe(0);
      yield* clock.adjust(1);
      yield* Effect.promise(() => pending);
      expect(completed).toBe(true);
      expect(clock.stateUnsafe().sleeps).toEqual([]);
      yield* Scope.close(owner, Exit.void);
      vi.setSystemTime(500);
      completed = false;
      const afterClose = polling.sleep(10).then(() => { completed = true; });
      expect(polling.now()).toBe(500);
      yield* clock.adjust(10_000);
      expect(clock.stateUnsafe().sleeps).toEqual([]);
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(9));
      expect(completed).toBe(false);
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1));
      yield* Effect.promise(() => afterClose);
      expect(completed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    })));
  });
});

function startPolling(
  mode: "job" | "windows verification" | "unix verification" | "windows graceful" | "unix graceful" | "unix second graceful",
  calls: string[],
): Promise<unknown> {
  const processKill = (pid: number, signal: string | number) => { calls.push(`${pid}:${signal}`); };
  const execFile = async (command: string, args: string[]) => {
    calls.push(`${command} ${args.join(" ")}`);
    if (mode === "windows graceful" && !args.includes("/F")) throw new Error("Process requires force termination");
    return { stdout: "", stderr: "" };
  };
  if (mode === "job") {
    let terminated = false;
    const scope = new WindowsProcessScope({
      jobHandle: {},
      closeHandle: () => 1,
      assignProcessToJobObject: () => 1,
      openProcess: () => ({}),
      terminateJobObject: () => { calls.push("terminate"); terminated = true; return 1; },
      getLastError: () => 0,
      queryInformationJobObject: (_job, _info, buffer) => {
        calls.push("query");
        if (terminated) return 1;
        buffer.writeUInt32LE(1, 0);
        buffer.writeUInt32LE(1, 4);
        buffer.writeBigUInt64LE(101n, 8);
        return 1;
      },
    }, "x64");
    scope.assign(101);
    return scope.waitForEmpty(10).then(async (result) => {
      if (!result.ok) scope.terminate();
      return scope.waitForEmpty(10);
    });
  }
  if (mode.endsWith("graceful")) {
    return gracefulKillProcessTree(101, { platform: mode.startsWith("windows") ? "win32" : "linux", processKill, execFile });
  }
  return killProcessTree(101, {
    platform: mode.startsWith("windows") ? "win32" : "linux",
    processKill,
    execFile,
    getProcessStartMarker: async () => { calls.push("identity"); return sharedContainmentPolling().now() < 50 ? "initial" : null; },
    getWindowsProcessSnapshot: async () => {
      calls.push("snapshot");
      return [{ pid: 101, parentPid: 1, startMarker: "initial", name: "shell.exe" }];
    },
    isProcessAlive: () => { calls.push("alive"); return sharedContainmentPolling().now() < 50; },
  });
}
