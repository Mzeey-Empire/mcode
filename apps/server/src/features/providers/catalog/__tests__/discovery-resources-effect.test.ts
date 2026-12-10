import "reflect-metadata";
import * as NodeChildProcess from "node:child_process";
import { Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { ProviderResources } from "../../composition/provider-resources.js";
import { CodexCustomPromptService, type CodexCustomPromptFileHost } from "../codex-custom-prompt-service.js";
import { DevinSkillsProbe, type DevinProbeProcessHost } from "../devin-catalog-service.js";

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

function pending<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function hangingProbe() {
  const output = pending<string>();
  const exited = pending<void>();
  const started = pending<void>();
  const stop = vi.fn(() => exited.resolve());
  const host: DevinProbeProcessHost = {
    start: () => {
      started.resolve();
      return { result: output.promise, exited: exited.promise, stop };
    },
  };
  return { host, output, started, stop };
}

describe("provider discovery resource lifetime", () => {
  it("stops a hanging Devin probe on disposal and rejects late output", async () => {
    await withProviders((resources, runner, scope) => Effect.gen(function* () {
      const child = hangingProbe();
      const published = vi.fn();
      const probe = new DevinSkillsProbe(resources, runner, child.host);
      const result = probe.run("devin", undefined, {}).then(published, () => "interrupted");
      yield* Effect.promise(() => child.started.promise);
      yield* Scope.close(scope, Exit.void);
      expect(child.stop).toHaveBeenCalledTimes(1);
      expect(yield* Effect.promise(() => result)).toBe("interrupted");
      child.output.resolve("[]");
      yield* TestClock.adjust(30_000);
      expect(published).toHaveBeenCalledTimes(0);
      expect(yield* Effect.promise(() => probe.run("devin", undefined, {}).then(() => "completed", () => "interrupted"))).toBe("interrupted");
      expect(child.stop).toHaveBeenCalledTimes(1);
    }));
  });

  it("times a hanging Devin probe out at exactly fifteen seconds", async () => {
    await withProviders((resources, runner) => Effect.gen(function* () {
      const child = hangingProbe();
      let settled = false;
      const result = new DevinSkillsProbe(resources, runner, child.host).run("devin", undefined, {}).then(
        () => { settled = true; return "completed"; },
        () => { settled = true; return "failed"; },
      );
      yield* Effect.promise(() => child.started.promise);
      yield* TestClock.adjust(14_999);
      expect(settled).toBe(false);
      expect(child.stop).toHaveBeenCalledTimes(0);
      yield* TestClock.adjust(1);
      expect(yield* Effect.promise(() => result)).toBe("failed");
      expect(child.stop).toHaveBeenCalledTimes(1);
    }));
  });

  it("returns successful probe output and preserves process failures", async () => {
    await withProviders((resources, runner) => Effect.gen(function* () {
      const stop = vi.fn();
      const start = vi.fn(() => ({ result: Promise.resolve("[]"), exited: Promise.resolve(), stop }));
      const probe = new DevinSkillsProbe(resources, runner, { start });
      expect(yield* Effect.promise(() => probe.run("devin", "context", { KEY: "value" }))).toBe("[]");
      expect(start).toHaveBeenCalledWith("devin", "context", { KEY: "value" });
      expect(stop).toHaveBeenCalledTimes(0);
      const failure = new Error("spawn failed");
      const failed = new DevinSkillsProbe(resources, runner, { start: () => { throw failure; } });
      expect(yield* Effect.promise(() => failed.run("devin", undefined, {}).catch((error: unknown) => error))).toBe(failure);
      yield* TestClock.adjust(15_000);
      expect(stop).toHaveBeenCalledTimes(0);
    }));
  });

  it("closes an in-flight custom prompt read and its directory without publishing late metadata", async () => {
    await withProviders((resources, runner, scope) => Effect.gen(function* () {
      const reading = pending<void>();
      const readResult = pending<{ bytesRead: number }>();
      const closeFile = vi.fn(async () => {});
      const closeDirectory = vi.fn(async () => {});
      let buffer: Buffer | undefined;
      let entryRead = false;
      const host: CodexCustomPromptFileHost = {
        opendir: async () => ({
          read: async () => {
            if (entryRead) return null;
            entryRead = true;
            return { name: "late.md", isFile: () => true };
          },
          close: closeDirectory,
        }),
        open: async () => ({
          read: (target) => { buffer = target; reading.resolve(); return readResult.promise; },
          close: closeFile,
        }),
      };
      const service = new CodexCustomPromptService({ getEnv: () => ({ CODEX_HOME: "prompt-home" }) }, resources, runner, host);
      const published = vi.fn();
      const refresh = service.refresh().then(published, () => "interrupted");
      yield* Effect.promise(() => reading.promise);
      yield* Scope.close(scope, Exit.void);
      expect(closeFile).toHaveBeenCalledTimes(1);
      expect(closeDirectory).toHaveBeenCalledTimes(1);
      expect(yield* Effect.promise(() => refresh)).toBe("interrupted");
      buffer?.write("Late prompt");
      readResult.resolve({ bytesRead: 11 });
      yield* TestClock.adjust(1);
      expect(service.currentSnapshot()).toEqual({ prompts: [], diagnostics: [], available: true });
      expect(published).toHaveBeenCalledTimes(0);
      expect(closeFile).toHaveBeenCalledTimes(1);
    }));
  });

  it("waits for a harmless real probe child to exit on disposal", async () => {
    let child: NodeChildProcess.ChildProcess | undefined;
    try {
      await withProviders((resources, runner, scope) => Effect.gen(function* () {
        const started = pending<void>();
        const host: DevinProbeProcessHost = {
          start: () => {
            const running = NodeChildProcess.spawn(process.execPath, ["-e", "process.stdout.write('ready'); setInterval(() => {}, 1000)"], { windowsHide: true });
            child = running;
            running.stdout!.once("data", () => started.resolve());
            const exited = new Promise<void>((resolve) => running.once("close", () => resolve()));
            return { result: exited.then(() => "[]"), exited, stop: () => { running.kill(); } };
          },
        };
        const result = new DevinSkillsProbe(resources, runner, host).run("devin", undefined, {}).then(() => "completed", () => "interrupted");
        yield* Effect.promise(() => started.promise);
        const pid = child?.pid;
        if (pid === undefined) throw new Error("Probe child did not acquire a PID");
        process.stdout.write(`Devin probe integration PID: ${pid}\n`);
        process.kill(pid, 0);
        yield* Scope.close(scope, Exit.void);
        expect(yield* Effect.promise(() => result)).toBe("interrupted");
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      }));
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
    }
  });
});
