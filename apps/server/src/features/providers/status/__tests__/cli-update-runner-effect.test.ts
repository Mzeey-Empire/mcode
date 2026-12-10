import * as NodeChildProcess from "node:child_process";
import { Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { CliStatusOutcome } from "@mcode/providers";
import { ProviderResources } from "../../composition/provider-resources.js";
import { CliUpdateRunner, type CliUpdateProcessHost } from "../cli-update-runner.js";

const request = { resolvedPath: "/scratch/npm/bin/codex", npmPackage: "@openai/codex", target: "1.0.0-beta.1" };

const withProviders = (test: (resources: typeof ProviderResources.Service, runner: BoundaryRunner<never>, scope: Scope.Closeable) => Effect.Effect<void>) =>
  runBoundary(Effect.scoped(Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const context = yield* Layer.build(ProviderResources.layer()).pipe(Scope.provide(scope));
    const resources = yield* Effect.provide(ProviderResources, context);
    const clockContext = yield* Effect.context();
    const runner: BoundaryRunner<never> = {
      run: (task) => runBoundary(Effect.provideContext(task, clockContext)),
      start: (task) => startBoundary(Effect.provideContext(task, clockContext)),
    };
    yield* test(resources, runner, scope);
  })).pipe(Effect.provide(TestClock.layer())));

function processHost(hangPrefix = false) {
  let finish: (outcome: CliStatusOutcome) => void = () => {};
  const stop = vi.fn(() => finish({ kind: "failed" }));
  const start = vi.fn<NonNullable<CliUpdateProcessHost["start"]>>((args) => {
    if (args[0] === "prefix" && !hangPrefix) {
      return { result: Promise.resolve({ kind: "exited", code: 0, output: "/scratch/npm" }), stop };
    }
    return { result: new Promise((resolve) => { finish = resolve; }), stop };
  });
  const host: CliUpdateProcessHost = {
    platform: "linux", start,
    run: () => { throw new Error("Scoped children must use start"); },
  };
  return { host, start, stop, finish: (outcome: CliStatusOutcome) => finish(outcome) };
}

describe("CLI updater provider lifetime", () => {
  it("stops a hung install at exactly five minutes and preserves fixed argv", async () => {
    await withProviders((resources, runner) => Effect.gen(function* () {
      const fixture = processHost();
      const updater = new CliUpdateRunner(fixture.host, resources, runner);
      let settled = false;
      const pending = updater.update(request).then((result) => { settled = true; return result; });
      yield* TestClock.adjust(0);
      expect(fixture.start.mock.calls).toEqual([
        [["prefix", "-g"], 5_000],
        [["install", "-g", "@openai/codex@1.0.0-beta.1"], 300_000],
      ]);
      yield* TestClock.adjust(299_999);
      expect(settled).toBe(false);
      expect(fixture.stop).toHaveBeenCalledTimes(0);
      yield* TestClock.adjust(1);
      expect(yield* Effect.promise(() => pending)).toEqual({ ok: false, reason: "npm update could not start or timed out." });
      expect(fixture.stop).toHaveBeenCalledTimes(1);
    }));
  });

  it("stops a hung prefix at exactly five seconds without starting an install", async () => {
    await withProviders((resources, runner) => Effect.gen(function* () {
      const fixture = processHost(true);
      let settled = false;
      const pending = new CliUpdateRunner(fixture.host, resources, runner).update(request).then((result) => { settled = true; return result; });
      yield* TestClock.adjust(4_999);
      expect(settled).toBe(false);
      expect(fixture.stop).toHaveBeenCalledTimes(0);
      yield* TestClock.adjust(1);
      expect(yield* Effect.promise(() => pending)).toEqual({ ok: false, reason: "CLI is outside the server's npm prefix or npm is unavailable." });
      expect(fixture.start.mock.calls).toEqual([[["prefix", "-g"], 5_000]]);
      expect(fixture.stop).toHaveBeenCalledTimes(1);
    }));
  });

  it("interrupts an install on disposal and rejects late completion and further admission", async () => {
    await withProviders((resources, runner, scope) => Effect.gen(function* () {
      const fixture = processHost();
      const updater = new CliUpdateRunner(fixture.host, resources, runner);
      const results: string[] = [];
      const pending = updater.update(request).then(() => { results.push("completed"); }, () => { results.push("interrupted"); });
      yield* TestClock.adjust(0);
      expect(fixture.start).toHaveBeenCalledTimes(2);
      yield* Scope.close(scope, Exit.void);
      yield* Effect.promise(() => pending);
      expect(fixture.stop).toHaveBeenCalledTimes(1);
      fixture.finish({ kind: "exited", code: 0, output: "late success" });
      yield* TestClock.adjust(300_000);
      expect(results).toEqual(["interrupted"]);
      const afterClose = updater.update(request).then(() => "completed", () => "interrupted");
      expect(yield* Effect.promise(() => afterClose)).toBe("interrupted");
      expect(fixture.start).toHaveBeenCalledTimes(2);
    }));
  });

  it("maps a child start failure and caps nonzero-exit diagnostics at 240 characters", async () => {
    await withProviders((resources, runner) => Effect.gen(function* () {
      const fixture = processHost();
      const updater = new CliUpdateRunner(fixture.host, resources, runner);
      fixture.start.mockImplementationOnce(() => ({ result: Promise.resolve({ kind: "exited", code: 0, output: "/scratch/npm" }), stop: fixture.stop }));
      fixture.start.mockImplementationOnce(() => { throw new Error("x".repeat(500)); });
      expect(yield* Effect.promise(() => updater.update(request))).toEqual({ ok: false, reason: "npm update could not start or timed out." });
      const pending = updater.update(request);
      yield* TestClock.adjust(0);
      fixture.finish({ kind: "exited", code: 1, output: `  ${"x".repeat(500)}` });
      expect(yield* Effect.promise(() => pending)).toEqual({ ok: false, reason: "x".repeat(240) });
    }));
  });

  it("preserves Windows prefix normalization and rejects a prefix sibling", async () => {
    await withProviders((resources, runner) => Effect.gen(function* () {
      const fixture = processHost();
      fixture.host.platform = "win32";
      fixture.start.mockImplementation(() => ({ result: Promise.resolve({ kind: "exited", code: 0, output: "C:/Scratch/Npm" }), stop: fixture.stop }));
      const updater = new CliUpdateRunner(fixture.host, resources, runner);
      expect(yield* Effect.promise(() => updater.canUpdate("c:/scratch/npm/bin/../codex.cmd"))).toBe(true);
      expect(yield* Effect.promise(() => updater.canUpdate("C:/Scratch/Npm-other/codex.cmd"))).toBe(false);
      expect(fixture.start.mock.calls).toEqual([[["prefix", "-g"], 5_000], [["prefix", "-g"], 5_000]]);
    }));
  });

  it("waits for a real harmless child's exit when the provider layer is disposed", async () => {
    let pid: number | undefined;
    await withProviders((resources, runner, scope) => Effect.gen(function* () {
      let started: () => void = () => {};
      const spawned = new Promise<void>((resolve) => { started = resolve; });
      const host: CliUpdateProcessHost = {
        platform: "linux",
        run: () => { throw new Error("Scoped children must use start"); },
        start: (args) => {
          if (args[0] === "prefix") return { result: Promise.resolve({ kind: "exited", code: 0, output: "/scratch/npm" }), stop: () => {} };
          const child = NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { windowsHide: true, stdio: "ignore" });
          pid = child.pid;
          child.once("spawn", started);
          const result = new Promise<CliStatusOutcome>((resolve) => {
            child.once("error", () => resolve({ kind: "failed" }));
            child.once("close", () => resolve({ kind: "failed" }));
          });
          return { result, stop: () => { child.kill("SIGKILL"); } };
        },
      };
      const pending = new CliUpdateRunner(host, resources, runner).update(request).then(() => "completed", () => "interrupted");
      yield* Effect.promise(() => spawned);
      expect(typeof pid).toBe("number");
      yield* Scope.close(scope, Exit.void);
      expect(yield* Effect.promise(() => pending)).toBe("interrupted");
    }));
    if (pid === undefined) throw new Error("Child did not start");
    expect(() => process.kill(pid, 0)).toThrow();
    console.info(`CLI updater disposal: PID ${pid} confirmed gone`);
  });
});
