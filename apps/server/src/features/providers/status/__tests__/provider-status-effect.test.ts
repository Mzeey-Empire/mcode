import "reflect-metadata";
import { Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import { SettingsSchema, type Settings } from "@mcode/contracts/models/settings";
import type { ProviderId } from "@mcode/contracts/providers/interfaces";
import type { ProviderStatusFacts } from "@mcode/contracts/providers/provider-status";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { ProviderResources } from "../../composition/provider-resources.js";
import { createProviderBackgroundTasks } from "../../composition/provider-background-tasks.js";
import { ProviderUsageWarmupService } from "../../availability/provider-usage-warmup-service.js";
import { ProviderRateLimitStore } from "../provider-rate-limit-store.js";
import { ProviderStatusService } from "../provider-status-service.js";
import { ProviderOperationFailed } from "@mcode/providers";

const { broadcast } = vi.hoisted(() => ({ broadcast: vi.fn() }));
vi.mock("../../../../application/transport/push.js", () => ({ broadcast }));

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

function fixture(resources: typeof ProviderResources.Service, runner: BoundaryRunner<never>, describeStatus: () => Promise<ProviderStatusFacts>) {
  const settings = SettingsSchema().parse({});
  settings.provider.enabled = { ...settings.provider.enabled, codex: true, claude: false, copilot: false, cursor: false, opencode: false, devin: false };
  const changes = new Set<(next: Settings) => void>();
  const sightings = new Set<(id: ProviderId) => void>();
  const models = new Set<(id: ProviderId) => void>();
  const settingsSource = {
    get: () => settings,
    on: (_event: "change", listener: (next: Settings) => void) => {
      changes.add(listener);
      return () => { changes.delete(listener); };
    },
  };
  const service = new ProviderStatusService(settingsSource, { resolveAll: () => [{ id: "codex", describeStatus: () => Effect.tryPromise({
    try: describeStatus, catch: (cause) => new ProviderOperationFailed({ cause, provider: "codex", operation: "describeStatus" }),
  }) }] },
    new ProviderRateLimitStore(Date.now, resources, runner), {
      listOpen: () => [], acknowledge: async () => {},
      onChange: (listener) => { sightings.add(listener); return () => { sightings.delete(listener); }; },
    }, {
      getCached: () => null,
      onChange: (listener) => { models.add(listener); return () => { models.delete(listener); }; },
    }, undefined, undefined, resources, runner);
  return { service, settings, settingsSource, changes, sightings, models };
}

describe("provider status and background lifetime", () => {
  it("releases an acquired usage resource when its provider lifetime interrupts the command", async () => {
    await withProviders((resources, runner, scope) => Effect.gen(function* () {
      let acquired = 0;
      let released = 0;
      const settings = SettingsSchema().parse({});
      settings.provider.enabled.codex = true;
      const usage = new ProviderUsageWarmupService({ get: () => settings }, { resolveAll: () => [{
        id: "codex", getUsage: () => Effect.scoped(Effect.gen(function* () {
          yield* Effect.acquireRelease(Effect.sync(() => { acquired++; }), () => Effect.sync(() => { released++; }));
          return yield* Effect.never;
        })),
      }] }, resources, runner);
      const pending = usage.warmEnabledProviders().then(() => "completed", () => "interrupted");
      yield* TestClock.adjust(0);
      expect([acquired, released]).toEqual([1, 0]);
      yield* Scope.close(scope, Exit.void);
      expect(yield* Effect.promise(() => pending)).toBe("interrupted");
      expect([acquired, released]).toEqual([1, 1]);
    }));
  });
  it("maps a hung status check to unknown at exactly thirty seconds", async () => {
    await withProviders((resources, runner) => Effect.gen(function* () {
      const check = vi.fn<() => Promise<ProviderStatusFacts>>(() => new Promise(() => {}));
      const { service } = fixture(resources, runner, check);
      let settled = false;
      const pending = service.listStatus().then((statuses) => { settled = true; return statuses; });
      yield* TestClock.adjust(29_999);
      expect(check).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false);
      yield* TestClock.adjust(1);
      const statuses = yield* Effect.promise(() => pending);
      expect(statuses.map(({ providerId, auth, cli, rateLimit, newModels }) => ({ providerId, auth, cli, rateLimit, newModels })))
        .toEqual([{ providerId: "codex", auth: { state: "unknown" }, cli: null, rateLimit: null, newModels: [] }]);
    }));
  });

  it("interrupts a check and usage warmup, releases listeners and ignores their late answers", async () => {
    await withProviders((resources, runner, scope) => Effect.gen(function* () {
      let answer: (facts: ProviderStatusFacts) => void = () => {};
      let usageAnswer: () => void = () => {};
      const check = vi.fn(() => new Promise<ProviderStatusFacts>((resolve) => { answer = resolve; }));
      const f = fixture(resources, runner, check);
      const warmUsageCache = vi.fn(() => new Promise<void>((resolve) => { usageAnswer = resolve; }));
      const usage = new ProviderUsageWarmupService(f.settingsSource, { resolveAll: () => [{ id: "codex", getUsage: () => Effect.succeed({ providerId: "codex", quotaCategories: [] }), warmUsageCache: () => Effect.promise(warmUsageCache) }] }, resources, runner);
      const pending = f.service.refresh().then(() => "completed", () => "interrupted");
      const warmup = usage.warmEnabledProviders().then(() => "completed", () => "interrupted");
      yield* TestClock.adjust(0);
      expect([f.changes.size, f.sightings.size, f.models.size]).toEqual([1, 1, 1]);
      expect(warmUsageCache).toHaveBeenCalledTimes(1);
      broadcast.mockClear();
      yield* Scope.close(scope, Exit.void);
      expect(yield* Effect.promise(() => Promise.all([pending, warmup]))).toEqual(["interrupted", "interrupted"]);
      expect([f.changes.size, f.sightings.size, f.models.size]).toEqual([0, 0, 0]);
      answer({ auth: { state: "signed_in" } });
      usageAnswer();
      yield* TestClock.adjust(30_000);
      expect(broadcast.mock.calls).toEqual([]);
      expect(yield* Effect.promise(() => f.service.listStatus().then(() => "completed", () => "interrupted"))).toBe("interrupted");
      expect(yield* Effect.promise(() => usage.warmEnabledProviders().then(() => "completed", () => "interrupted"))).toBe("interrupted");
      expect(check).toHaveBeenCalledTimes(1);
      expect(warmUsageCache).toHaveBeenCalledTimes(1);
    }));
  });

  it("cancels a scheduled refresh and settings reactions when its layer closes", async () => {
    await withProviders((resources, runner, scope) => Effect.gen(function* () {
      const f = fixture(resources, runner, async () => ({ auth: { state: "signed_in" } }));
      const refresh = vi.fn(async () => {});
      const warm = vi.fn(async () => {});
      const invalidate = vi.fn(async () => {});
      const version = vi.fn(async () => {});
      const publish = vi.fn();
      let booted = false;
      const tasks = createProviderBackgroundTasks(resources, runner, {
        settings: f.settingsSource,
        availability: { verifyAllEnabled: async () => {}, listAvailability: () => [], onChange: () => {} },
        usage: { warmEnabledProviders: warm }, status: { refresh },
        models: { invalidate, refreshProviders: async () => {} }, warmVersion: version,
        track: async (name, task) => { const result = await task; if (name === "model cache") booted = true; return result; }, publish,
      });
      tasks.start();
      yield* TestClock.adjust(0);
      expect(booted).toBe(true);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(warm).toHaveBeenCalledTimes(1);
      const savedListeners = [...f.changes];
      yield* Scope.close(scope, Exit.void);
      f.settings.provider.cli = { ...f.settings.provider.cli, codex: "changed", cursor: "changed" };
      for (const listener of savedListeners) listener(f.settings);
      tasks.start();
      yield* TestClock.adjust(6 * 60 * 60 * 1000);
      expect(f.changes.size).toBe(0);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(warm).toHaveBeenCalledTimes(1);
      expect(version).toHaveBeenCalledTimes(1);
      expect(invalidate.mock.calls).toEqual([]);
      expect(publish).toHaveBeenCalledTimes(2);
    }));
  });

  it("does not start warmups or a refresh interval after late startup verification", async () => {
    await withProviders((resources, runner, scope) => Effect.gen(function* () {
      const f = fixture(resources, runner, async () => ({ auth: { state: "unknown" } }));
      let verified: () => void = () => {};
      const refresh = vi.fn(async () => {});
      const warm = vi.fn(async () => {});
      const publish = vi.fn();
      const tasks = createProviderBackgroundTasks(resources, runner, {
        settings: f.settingsSource,
        availability: { verifyAllEnabled: () => new Promise<void>((resolve) => { verified = resolve; }), listAvailability: () => [], onChange: () => {} },
        usage: { warmEnabledProviders: warm }, status: { refresh },
        models: { invalidate: async () => {}, refreshProviders: async () => {} }, warmVersion: async () => {},
        track: (_name, task) => task, publish,
      });
      tasks.start();
      yield* TestClock.adjust(0);
      yield* Scope.close(scope, Exit.void);
      verified();
      yield* TestClock.adjust(6 * 60 * 60 * 1000);
      expect([refresh.mock.calls, warm.mock.calls, publish.mock.calls]).toEqual([[], [], []]);
    }));
  });
});
