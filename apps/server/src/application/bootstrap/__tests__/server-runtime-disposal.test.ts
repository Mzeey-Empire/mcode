import { ProcessStartWorkerEffects } from "../../../runtime/process/process-start-worker-client.js";
import { fakeProcessWorker } from "./process-worker-test-support.js";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Exit, Layer, ManagedRuntime, Scope } from "effect";
import { makeBoundaryRunner, runBoundary } from "@mcode/shared/effect";
import { diag } from "@mcode/shared/diagnostics";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { SettingsEffects } from "../../../features/settings/settings-service.js";
import { createOwnedTestDatabase } from "../../../features/projects/testing/owned-test-database.js";
import { createLaunchTelemetry } from "../../../runtime/diagnostics/launch-telemetry.js";
import { ServerDiagnosticsEffects } from "../../../runtime/diagnostics/server-diagnostics.js";
import { EnvironmentEffects } from "../../../runtime/environment/env-service.js";
import { ShellEnvResolver } from "../../../runtime/environment/shell-env-resolver.js";
import { ProtectedEnvStore } from "../../../runtime/environment/protected-env-store.js";
import { MemoryPressureEffects } from "../../../runtime/memory/memory-pressure-service.js";
import { ContainmentPollingEffects } from "../../../runtime/process/containment/containment-polling.js";
import { UtilityCompletionEffects, UtilityCompletionService } from "../../../shared/completion/utility-completion-service.js";
import { makeServerServices } from "../server-services.js";
import { createStartupInterval } from "../startup-interval.js";

describe("server runtime disposal", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it("releases composed timers, fatal listeners and an admitted process worker child", async () => {
    const directory = NodeFS.mkdtempSync(NodePath.resolve(".dev/server-disposal-"));
    vi.stubEnv("MCODE_DATA_DIR", directory);
    const database = createOwnedTestDatabase();
    await database.writer.whenReady();
    const processClient = fakeProcessWorker();
    const resolver = new ShellEnvResolver(hostRuntime, async () => ({ stdout: "", stderr: "" }));
    const protectedEnv = new ProtectedEnvStore();
    const listenersBefore = listenerCounts();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const telemetry = createLaunchTelemetry("fc748318-05e1-48c1-abf4-9c0555181c7d", {
      now: Date.now, rss: () => process.memoryUsage().rss,
      setInterval, clearInterval, setTimeout, clearTimeout,
    });
    const diagnosticsScope = Scope.makeUnsafe();
    const availability = Promise.withResolvers<void>();
    const admitted = Promise.withResolvers<void>();
    const providerFailure = new Error("No real provider in disposal proof");
    const utilityCompletion = Layer.unwrap(Effect.gen(function* () {
      return UtilityCompletionService.layer(yield* SettingsEffects,
        { resolve: () => { throw providerFailure; } },
        { assertUsable: () => { admitted.resolve(); return availability.promise; } });
    }));
    const runtime = ManagedRuntime.make(makeServerServices({
      diagnosticsScope, telemetry, processStartClient: processClient, utilityCompletion, database: [database.db, database.writer], environment: [resolver, protectedEnv],
    }));
    let pid = 0;
    try {
      const services = await makeBoundaryRunner(runtime).run(Effect.all({
        memory: MemoryPressureEffects, polling: ContainmentPollingEffects,
        process: ProcessStartWorkerEffects, utility: UtilityCompletionEffects,
        diagnostics: ServerDiagnosticsEffects, environment: EnvironmentEffects,
      }));
      diag.configure({ dir: NodePath.join(directory, "diagnostics"), enabled: true });
      diag.emit("app.stall", {}, () => ({ lateMs: 1 }));
      services.diagnostics.telemetry.listen();
      services.memory.markActive("disposal-proof");
      const polling = services.polling.sleep(100);
      const completion = services.utility.complete("summarise", directory).catch((error: unknown) => error);
      await admitted.promise;
      const started = Promise.withResolvers<number>();
      const child = services.process.open({
        command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], timeout: 30_000,
      }, { onSpawn: started.resolve, onStartError: (message) => started.reject(new Error(message)) });
      pid = await started.promise;
      expect(process.kill(pid, 0)).toBe(true);
      expect(listenerCounts()).toEqual(listenersBefore.map((count) => count + 1));
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      const disposal = runtime.dispose();
      availability.resolve();
      expect(await completion).toBe(providerFailure);
      await disposal;
      await child.exited;
      // Containment must finish an admitted kill delay after its Effect clock closes.
      await vi.advanceTimersByTimeAsync(100);
      await polling;
      expect(listenerCounts()).toEqual(listenersBefore.map((count) => count + 1));
      await runBoundary(Scope.close(diagnosticsScope, Exit.void));

      expect(vi.getTimerCount()).toBe(0);
      expect(listenerCounts()).toEqual(listenersBefore);
      await waitForProcessExit(pid);
      await expect(services.utility.complete("late", directory)).rejects.toBeInstanceOf(Error);
    } finally {
      availability.resolve();
      await runtime.dispose();
      await runBoundary(Scope.close(diagnosticsScope, Exit.void));
      vi.useRealTimers();
      await database.close();
      if (pid > 0) {
        try { process.kill(pid, "SIGKILL"); } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
        }
      }
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);

  it.each([50, 6 * 60 * 60 * 1000])("stops the %i ms startup interval and refuses a late startup callback", async (intervalMs) => {
    vi.useFakeTimers();
    const owner = createStartupInterval();
    const scope = Scope.makeUnsafe();
    const callback = vi.fn();
    await runBoundary(owner.start(callback, intervalMs).pipe(Effect.provideService(Scope.Scope, scope)));
    await vi.advanceTimersByTimeAsync(intervalMs);
    expect(callback).toHaveBeenCalledTimes(1);
    owner.stop();
    await runBoundary(owner.start(callback, intervalMs).pipe(Effect.provideService(Scope.Scope, scope)));
    await vi.advanceTimersByTimeAsync(intervalMs * 2);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    const closedBeforeStart = createStartupInterval();
    closedBeforeStart.stop();
    await runBoundary(closedBeforeStart.start(callback, intervalMs).pipe(Effect.provideService(Scope.Scope, scope)));
    expect(vi.getTimerCount()).toBe(0);
    await runBoundary(Scope.close(scope, Exit.void));
  });

  it("releases the startup interval when its owning scope closes", async () => {
    vi.useFakeTimers();
    const owner = createStartupInterval();
    const scope = Scope.makeUnsafe();
    const callback = vi.fn();
    await runBoundary(owner.start(callback, 50).pipe(Effect.provideService(Scope.Scope, scope)));
    await vi.advanceTimersByTimeAsync(50);
    expect(callback).toHaveBeenCalledTimes(1);

    await runBoundary(Scope.close(scope, Exit.void));
    await vi.advanceTimersByTimeAsync(100);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

function listenerCounts(): number[] {
  return ["uncaughtException", "unhandledRejection", "exit"].map((event) => process.listenerCount(event));
}

async function waitForProcessExit(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    try { process.kill(pid, 0); } catch (error) {
      expect(error).toMatchObject({ code: "ESRCH" });
      return;
    }
    await NodeTimersPromises.setTimeout(20);
  }
  throw new Error(`Child ${pid} survived runtime disposal`);
}
