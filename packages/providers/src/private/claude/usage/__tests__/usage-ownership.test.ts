import { afterEach, describe, expect, it, vi } from "vitest";
import { Clock, Effect, Exit, ManagedRuntime, Scope } from "effect";
import { TestClock } from "effect/testing";
import { makeBoundaryRunner, runBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { AnthropicOauthToken } from "@mcode/shared/usage";
import { ClaudeLifecycle, makeClaudeLifecycleLayer } from "../../../../claude-lifecycle.js";
import { AnthropicOAuthUsageSource } from "../oauth-usage-source.js";
import { AnthropicHeaderUsageSource } from "../header-usage-source.js";
import { CompositeUsageSource } from "../composite-usage-source.js";

function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((settle) => { resolve = settle; });
  return { promise, resolve };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
});

async function fixture(readToken = async (): Promise<AnthropicOauthToken | null> => ({
  accessToken: "fixture-token", expiresAt: Date.now() + 60_000,
})) {
  const runtime = ManagedRuntime.make(makeClaudeLifecycleLayer());
  const lifecycle = await makeBoundaryRunner(runtime).run(ClaudeLifecycle);
  const scope = Scope.makeUnsafe();
  const clock = await runBoundary(TestClock.make().pipe(Effect.provideService(Scope.Scope, scope)));
  const runner: BoundaryRunner<never> = {
    run: (effect) => lifecycle.runner.run(effect.pipe(Effect.provideService(Clock.Clock, clock))),
    start: (effect) => lifecycle.runner.start(effect.pipe(Effect.provideService(Clock.Clock, clock))),
  };
  const oauth = new AnthropicOAuthUsageSource(readToken, "mcode", runner);
  const source = new CompositeUsageSource([oauth, new AnthropicHeaderUsageSource()], runner);
  cleanups.push(async () => { await runtime.dispose(); await runBoundary(Scope.close(scope, Exit.void)); });
  return { source, oauth, close: lifecycle.close, clock,
    advance: (ms: number) => runBoundary(clock.adjust(ms)) };
}

const response = (used = 42) => new Response(JSON.stringify({ five_hour: { utilization: used, resets_at: "2026-12-10T00:00:00Z" } }));
const categories = [{ label: "5-hour limit", used: 42, total: 100, isUnlimited: false,
  remainingPercent: 0.58, resetDate: "2026-12-10T00:00:00Z" }];

describe("Claude usage ownership", () => {
  it.each(["headers", "body"] as const)("aborts a pending %s read and excludes late cache and publication after lifecycle closure", async (edge) => {
    const f = await fixture();
    const headers = deferred<Response>();
    const reading = deferred<void>();
    let body: ReadableStreamDefaultController<Uint8Array> | undefined;
    const held = new Response(new ReadableStream<Uint8Array>({ start(controller) { body = controller; } }));
    let signal: AbortSignal | null | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation((_url, options) => {
      signal = options?.signal;
      reading.resolve();
      return edge === "headers" ? headers.promise : Promise.resolve(held);
    });
    const published: unknown[] = [];
    const pending = f.source.fetch().then((result) => { published.push(result); return result; });
    const settled = Promise.allSettled([pending]);
    await reading.promise;
    await vi.waitFor(() => expect(f.clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).toEqual([5_000]));
    if (edge === "body") await vi.waitFor(() => expect(held.bodyUsed).toBe(true));
    await f.close();
    expect(signal?.aborted).toBe(true);
    expect((await settled).map((result) => result.status)).toEqual(["rejected"]);
    if (edge === "headers") headers.resolve(response());
    else {
      body?.enqueue(new TextEncoder().encode(JSON.stringify({ five_hour: { utilization: 42, resets_at: "2026-12-10T00:00:00Z" } })));
      body?.close();
    }
    await f.advance(90_000);
    expect(published).toEqual([]);
    // A cached result would bypass the closed runner and incorrectly fulfill this call.
    expect((await Promise.allSettled([f.source.fetch()])).map((result) => result.status)).toEqual(["rejected"]);
    expect(f.clock.stateUnsafe().sleeps).toEqual([]);
  });

  it("stops a credential read before it can cache a token or start HTTP", async () => {
    const reading = deferred<void>();
    const token = deferred<AnthropicOauthToken | null>();
    const f = await fixture(() => { reading.resolve(); return token.promise; });
    const http = vi.spyOn(globalThis, "fetch").mockResolvedValue(response());
    const pending = Promise.allSettled([f.source.fetch()]);
    await reading.promise;
    await f.close();
    token.resolve({ accessToken: "late-fixture-token", expiresAt: Date.now() + 60_000 });
    await f.advance(90_000);
    expect((await pending).map((result) => result.status)).toEqual(["rejected"]);
    expect(http).toHaveBeenCalledTimes(0);
    expect(Reflect.get(f.oauth, "cachedToken")).toBeNull();
    expect(f.clock.stateUnsafe().sleeps).toEqual([]);
  });

  it("shares one request and falls back at exactly five seconds, then retries and caches success", async () => {
    const f = await fixture();
    const reading = deferred<void>();
    let signal: AbortSignal | null | undefined;
    const http = vi.spyOn(globalThis, "fetch").mockImplementationOnce((_url, options) => {
      signal = options?.signal;
      reading.resolve();
      return new Promise<Response>(() => {});
    }).mockImplementation(async () => response());
    const published: unknown[] = [];
    const pending = Promise.all([f.source.fetch(), f.source.fetch()]).then((result) => { published.push(result); return result; });
    await reading.promise;
    await vi.waitFor(() => expect(f.clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).toEqual([5_000]));
    await f.advance(4_999);
    expect(signal?.aborted).toBe(false);
    expect(published).toEqual([]);
    expect(http).toHaveBeenCalledTimes(1);
    await f.advance(1);
    expect(await pending).toEqual([null, null]);
    expect(signal?.aborted).toBe(true);
    expect(await f.source.fetch()).toEqual(categories);
    expect(await f.source.fetch()).toEqual(categories);
    expect(http).toHaveBeenCalledTimes(2);
    expect(f.clock.stateUnsafe().sleeps).toEqual([]);
  });
});
