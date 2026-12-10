import { Clock, Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { ProviderResources } from "../../composition/provider-resources.js";
import { ProviderRateLimitStore } from "../provider-rate-limit-store.js";

const withStore = (test: (store: ProviderRateLimitStore, scope: Scope.Closeable) => Effect.Effect<void>) =>
  runBoundary(Effect.scoped(Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const context = yield* Layer.build(ProviderResources.layer()).pipe(Scope.provide(scope));
    const resources = yield* Effect.provide(ProviderResources, context);
    const clock = yield* Clock.Clock;
    const clockContext = yield* Effect.context();
    const runner: BoundaryRunner<never> = {
      run: (task) => runBoundary(Effect.provideContext(task, clockContext)),
      start: (task) => startBoundary(Effect.provideContext(task, clockContext)),
    };
    const store = new ProviderRateLimitStore(() => clock.currentTimeMillisUnsafe(), resources, runner);
    yield* test(store, scope);
  })).pipe(Effect.provide(TestClock.layer())));

describe("provider rate-limit lifetime", () => {
  it("expires at the reset time and publishes nothing before it", async () => {
    await withStore((store) => Effect.gen(function* () {
      const changes: string[] = [];
      store.onChange((id) => changes.push(id));
      store.record("codex", { active: true, retryAfterMs: 100, limitType: "requests" });
      yield* TestClock.adjust(99);
      expect(store.get("codex")).toEqual({ resetsAt: "1970-01-01T00:00:00.100Z", limitType: "requests" });
      expect(changes).toEqual(["codex"]);
      yield* TestClock.adjust(1);
      expect(store.get("codex")).toBeNull();
      expect(changes).toEqual(["codex", "codex"]);
    }));
  });

  it("replaces a deadline without allowing the old timer to clear the new limit", async () => {
    await withStore((store) => Effect.gen(function* () {
      const changes: string[] = [];
      store.onChange((id) => changes.push(id));
      store.record("codex", { active: true, retryAfterMs: 100 });
      yield* TestClock.adjust(50);
      store.record("codex", { active: true, retryAfterMs: 200 });
      yield* TestClock.adjust(199);
      expect(store.get("codex")).toEqual({ resetsAt: "1970-01-01T00:00:00.250Z", limitType: null });
      expect(changes).toEqual(["codex", "codex"]);
      yield* TestClock.adjust(1);
      expect(store.get("codex")).toBeNull();
      expect(changes).toEqual(["codex", "codex", "codex"]);
    }));
  });

  it("releases pending expiry and listeners on disposal and ignores late signals", async () => {
    await withStore((store, scope) => Effect.gen(function* () {
      const changes: string[] = [];
      store.onChange((id) => changes.push(id));
      store.record("codex", { active: true, retryAfterMs: 100 });
      yield* TestClock.adjust(50);
      yield* Scope.close(scope, Exit.void);
      expect(store.get("codex")).toBeNull();
      store.onChange((id) => changes.push(`late:${id}`));
      store.record("codex", { active: true, retryAfterMs: 10 });
      yield* TestClock.adjust(1_000);
      expect(store.get("codex")).toBeNull();
      expect(changes).toEqual(["codex"]);
    }));
  });
});
