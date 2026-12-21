import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultOpenCodeHttpClient } from "../opencode-http-client.js";

const endpoint = { baseUrl: "http://127.0.0.1:4096", directory: "/fixture" };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OpenCode HTTP resource ownership", () => {
  it("interrupts an SSE read, cancels its reader and releases its lock", async () => {
    let beginRead!: () => void;
    const reading = new Promise<void>((resolve) => { beginRead = resolve; });
    let reads = 0;
    let cancellations = 0;
    const body = new ReadableStream<Uint8Array>({
      pull() { reads += 1; beginRead(); },
      cancel() { cancellations += 1; },
    }, { highWaterMark: 0 });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
    const controller = new AbortController();
    const envelopes: unknown[] = [];
    const subscription = defaultOpenCodeHttpClient.subscribeEvents(endpoint, controller.signal,
      (envelope) => envelopes.push(envelope), async () => {});
    const settled = subscription.catch((error: unknown) => error);
    await reading;
    controller.abort();
    expect(await settled).toBe(controller.signal.reason);
    expect({ reads, cancellations, locked: body.locked, envelopes }).toEqual({ reads: 1, cancellations: 1, locked: false, envelopes: [] });
  });

  it("aborts fetch and releases a body interrupted during JSON consumption", async () => {
    let beginRead!: () => void;
    const reading = new Promise<void>((resolve) => { beginRead = resolve; });
    let fetchSignal: AbortSignal | null | undefined;
    let cancellations = 0;
    const body = new ReadableStream<Uint8Array>({
      pull() { beginRead(); },
      cancel() { cancellations += 1; },
    }, { highWaterMark: 0 });
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      fetchSignal = init.signal;
      return new Response(body);
    }));
    const controller = new AbortController();
    const pending = defaultOpenCodeHttpClient.listSessionMessages(endpoint, "session", { signal: controller.signal });
    const settled = pending.catch((error: unknown) => error);
    await reading;
    controller.abort();
    expect(await settled).toBe(controller.signal.reason);
    expect({ aborted: fetchSignal?.aborted, cancellations, locked: body.locked }).toEqual({ aborted: true, cancellations: 1, locked: false });
  });

  it("aborts an in-flight history fetch when its deadline expires", async () => {
    let fetchSignal: AbortSignal | null | undefined;
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => {
      fetchSignal = init.signal;
      return new Promise<Response>(() => {});
    }));
    await expect(defaultOpenCodeHttpClient.listSessionMessages(endpoint, "session", { timeoutMs: 10 })).rejects.toThrow(/timed out/);
    expect(fetchSignal?.aborted).toBe(true);
  });

  it("keeps the history deadline active while reading the response body", async () => {
    let cancellations = 0;
    const body = new ReadableStream<Uint8Array>({ cancel() { cancellations += 1; } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
    await expect(defaultOpenCodeHttpClient.listSessionMessages(endpoint, "session", { timeoutMs: 10 })).rejects.toThrow(/timed out/);
    expect({ cancellations, locked: body.locked }).toEqual({ cancellations: 1, locked: false });
  });

  it("releases the SSE reader after EOF and a failed read", async () => {
    for (const fail of [false, true]) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          if (fail) controller.error(new Error("upstream disconnected"));
          else controller.close();
        },
      });
      vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
      const outcome = await defaultOpenCodeHttpClient.subscribeEvents(endpoint, new AbortController().signal, () => {}, async () => {})
        .then(() => "eof", () => "failed");
      expect({ outcome, locked: body.locked }).toEqual({ outcome: fail ? "failed" : "eof", locked: false });
    }
  });
});
