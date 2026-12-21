import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { Effect, Result } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { makeNativeOpenCodeHttpClient, makeOpenCodeHttpClient } from "../opencode-http-client.js";

const endpoint = { baseUrl: "http://127.0.0.1:4096", directory: "/fixture" };

afterEach(() => { vi.unstubAllGlobals(); });

it("interrupts a native SSE command and releases its fetch, reader and callback", async () => {
  let reading!: () => void;
  const opened = new Promise<void>((resolve) => { reading = resolve; });
  let cancelled = 0;
  let fetchSignal: AbortSignal | null | undefined;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(value) { controller = value; },
    pull() { reading(); },
    cancel() { cancelled += 1; },
  }, { highWaterMark: 0 });
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    fetchSignal = init.signal;
    return new Response(body);
  }));
  const received: unknown[] = [];
  let released!: () => void;
  const closed = new Promise<void>((resolve) => { released = resolve; });
  const stop = startBoundary(makeNativeOpenCodeHttpClient().subscribeEvents(endpoint, new AbortController().signal,
    (event) => received.push(event), async () => {}).pipe(Effect.result, Effect.ensuring(Effect.sync(() => released()))));
  await opened;
  stop();
  await closed;
  expect({ aborted: fetchSignal?.aborted, cancelled, locked: body.locked, received }).toEqual({ aborted: true, cancelled: 1, locked: false, received: [] });
  expect(() => controller.enqueue(new TextEncoder().encode('data: {"late":true}\n\n'))).toThrow(TypeError);
  expect(received).toEqual([]);
});

it("retains the HTTP failure tag, cause, provider and operation and maps the Promise boundary to its cause", async () => {
  const cause = new Error("connection refused");
  vi.stubGlobal("fetch", vi.fn(async () => { throw cause; }));
  const result = await runBoundary(Effect.result(makeNativeOpenCodeHttpClient().createSession(endpoint)));
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toMatchObject({ _tag: "OpenCodeHttpFailed", provider: "opencode", operation: "createSession", cause });
    expect(result.failure.cause).toBe(cause);
  }
  await expect(makeOpenCodeHttpClient().createSession(endpoint)).rejects.toBe(cause);
});

it("aborts the native history fetch when its deadline expires", async () => {
  let fetchSignal: AbortSignal | null | undefined;
  vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => {
    fetchSignal = init.signal;
    return new Promise<Response>(() => {});
  }));
  const result = await runBoundary(Effect.result(makeNativeOpenCodeHttpClient().listSessionMessages(endpoint, "session", { timeoutMs: 10 })));
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toMatchObject({ _tag: "OpenCodeHttpFailed", provider: "opencode", operation: "listSessionMessages" });
    expect(result.failure.cause).toBeInstanceOf(Error);
  }
  expect(fetchSignal?.aborted).toBe(true);
});
