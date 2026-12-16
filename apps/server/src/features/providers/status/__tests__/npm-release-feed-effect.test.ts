import { Clock, Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { ProviderResources } from "../../composition/provider-resources.js";
import { NpmReleaseFeed } from "../npm-release-feed.js";

const withProviders = <A>(test: (resources: typeof ProviderResources.Service, runner: BoundaryRunner<never>) => Effect.Effect<A>) =>
  runBoundary(Effect.scoped(Effect.gen(function* () {
    const context = yield* Layer.build(ProviderResources.layer());
    const resources = yield* Effect.provide(ProviderResources, context);
    const clockContext = yield* Effect.context();
    const runner: BoundaryRunner<never> = {
      run: (task) => runBoundary(Effect.provideContext(task, clockContext)),
      start: (task) => startBoundary(Effect.provideContext(task, clockContext)),
    };
    return yield* test(resources, runner);
  })).pipe(Effect.provide(TestClock.layer())));

describe("npm release feed provider lifetime", () => {
  it("times out at five seconds, aborts an uncooperative request and caches null", async () => {
    await withProviders((resources, runner) => Effect.gen(function* () {
      let signal: AbortSignal | null | undefined;
      let settled = false;
      const request = vi.fn<typeof fetch>((_url, init) => {
        signal = init?.signal;
        return new Promise(() => {});
      });
      const feed = new NpmReleaseFeed(request, Date.now, resources, runner);
      const pending = feed.latest("@openai/codex").then((value) => { settled = true; return value; });
      yield* TestClock.adjust(4_999);
      expect(request).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false);
      expect(signal?.aborted).toBe(false);
      yield* TestClock.adjust(1);
      expect(yield* Effect.promise(() => pending)).toBeNull();
      expect(signal?.aborted).toBe(true);
      expect(yield* Effect.promise(() => feed.latest("@openai/codex"))).toBeNull();
      expect(request).toHaveBeenCalledTimes(1);
    }));
  });

  it("coalesces requests and caches success until exactly 24 hours", async () => {
    await withProviders((resources, runner) => Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      const request = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ version: "2.0.0" })));
      const feed = new NpmReleaseFeed(request, () => clock.currentTimeMillisUnsafe(), resources, runner);
      const first = feed.latest("@openai/codex");
      expect(feed.latest("@openai/codex")).toBe(first);
      expect(yield* Effect.promise(() => first)).toBe("2.0.0");
      yield* TestClock.adjust(86_399_999);
      expect(yield* Effect.promise(() => feed.latest("@openai/codex"))).toBe("2.0.0");
      expect(request).toHaveBeenCalledTimes(1);
      yield* TestClock.adjust(1);
      expect(yield* Effect.promise(() => feed.latest("@openai/codex"))).toBe("2.0.0");
      expect(request.mock.calls.map(([url]) => url)).toEqual([
        "https://registry.npmjs.org/%40openai%2Fcodex/latest",
        "https://registry.npmjs.org/%40openai%2Fcodex/latest",
      ]);
    }));
  });

  it("aborts on layer disposal and cannot cache a late response or admit another request", async () => {
    await withProviders((_resources, runner) => Effect.gen(function* () {
      const scope = yield* Scope.make();
      const context = yield* Layer.build(ProviderResources.layer()).pipe(Scope.provide(scope));
      const resources = yield* Effect.provide(ProviderResources, context);
      let signal: AbortSignal | null | undefined;
      let complete: (response: Response) => void = () => {};
      const request = vi.fn<typeof fetch>((_url, init) => {
        signal = init?.signal;
        return new Promise((resolve) => { complete = resolve; });
      });
      const feed = new NpmReleaseFeed(request, Date.now, resources, runner);
      const pending = feed.latest("@openai/codex").then(() => "completed", () => "interrupted");
      yield* TestClock.adjust(0);
      expect(request).toHaveBeenCalledTimes(1);
      yield* Scope.close(scope, Exit.void);
      expect(signal?.aborted).toBe(true);
      expect(yield* Effect.promise(() => pending)).toBe("interrupted");
      complete(new Response(JSON.stringify({ version: "9.0.0" })));
      yield* TestClock.adjust(5_000);
      const afterClose = feed.latest("@openai/codex").then(() => "completed", () => "interrupted");
      expect(yield* Effect.promise(() => afterClose)).toBe("interrupted");
      expect(request).toHaveBeenCalledTimes(1);
    }));
  });

  it.each([{}, { version: "latest" }, { version: 12 }])("maps invalid releases to null: %j", async (body) => {
    await withProviders((resources, runner) => Effect.gen(function* () {
      const request = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body)));
      const feed = new NpmReleaseFeed(request, Date.now, resources, runner);
      expect(yield* Effect.promise(() => feed.latest("@openai/codex"))).toBeNull();
      yield* TestClock.adjust(5_000);
      expect(yield* Effect.promise(() => feed.latest("@openai/codex"))).toBeNull();
      expect(request).toHaveBeenCalledTimes(1);
    }));
  });
});
