// @vitest-environment jsdom
import { makeBoundaryRunner, type BoundaryRunner } from "@mcode/shared/effect";
import { act, cleanup, renderHook } from "@testing-library/react";
import { ManagedRuntime } from "effect";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCodeTokens } from "@/features/files/useCodeTokens";
import { useHighlighter } from "@/hooks/useHighlighter";
import { createChatHighlightCoordinator, type ChatHighlightScheduler } from "@/lib/chat-highlight-coordinator";
import { nextRequestId, requestShiki, resetWorkerForPerformance } from "@/lib/shiki-worker-client";
import { ShikiWorkers, makeShikiWorkerLayer, type WorkerResponse } from "../shikiWorkerLayer";

class TestWorker {
  static instances: TestWorker[] = [];
  onmessage: ((event: MessageEvent<WorkerResponse>) => void) | null = null;
  onerror: (() => void) | null = null;
  postMessage = vi.fn<(message: { id: string; type: string }) => void>();
  terminate = vi.fn();

  constructor() {
    TestWorker.instances.push(this);
  }

  respond(response: WorkerResponse) {
    this.onmessage?.(new MessageEvent("message", { data: response }));
  }
}

let shutdown: () => Promise<void>;

beforeEach(() => {
  TestWorker.instances = [];
  vi.stubGlobal("Worker", TestWorker);
  const runtime: ManagedRuntime.ManagedRuntime<ShikiWorkers, never> = ManagedRuntime.make(
    makeShikiWorkerLayer({ run: (program) => runner.run(program), start: (program) => runner.start(program) }),
  );
  const runner: BoundaryRunner<ShikiWorkers> = makeBoundaryRunner(runtime);
  runtime.runSync(ShikiWorkers);
  shutdown = () => runtime.dispose();
});

afterEach(async () => {
  cleanup();
  await shutdown();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function request(receive: (response: WorkerResponse | null) => void) {
  const id = nextRequestId("test");
  const cancel = requestShiki({ id, type: "highlight", code: "const x = 1", language: "ts", theme: "github-dark" }, receive);
  return { id, cancel };
}

function schedules() {
  const frames = new Map<number, FrameRequestCallback>();
  const idle = new Map<number, IdleRequestCallback>();
  let nextHandle = 0;
  const scheduler: ChatHighlightScheduler = {
    requestAnimationFrame: (callback) => { frames.set(++nextHandle, callback); return nextHandle; },
    cancelAnimationFrame: (handle) => { frames.delete(handle); },
    requestIdleCallback: (callback) => { idle.set(++nextHandle, callback); return nextHandle; },
    cancelIdleCallback: (handle) => { idle.delete(handle); },
  };
  return { frames, idle, scheduler };
}

describe("Shiki renderer ownership", () => {
  it("settles crashed requests with null and starts a fresh worker on the next request", () => {
    const first = vi.fn();
    const second = vi.fn();
    request(first);
    request(second);
    const crashed = TestWorker.instances[0];
    const lateResponse = crashed.onmessage;
    const recovered = vi.fn();
    let id = "";
    first.mockImplementationOnce(() => { id = request(recovered).id; });
    crashed.onerror?.();
    expect(first.mock.calls).toEqual([[null]]);
    expect(second.mock.calls).toEqual([[null]]);
    expect(crashed.terminate).toHaveBeenCalledTimes(1);
    expect(TestWorker.instances).toHaveLength(2);
    lateResponse?.(new MessageEvent("message", { data: { id, type: "highlight", html: "stale" } }));
    expect(recovered).not.toHaveBeenCalled();
    TestWorker.instances[1].respond({ id, type: "highlight", html: "fresh" });
    expect(recovered.mock.calls).toEqual([[{ id, type: "highlight", html: "fresh" }]]);
  });

  it("terminates once, removes handlers, settles pending work and fences late responses after shutdown", async () => {
    const receive = vi.fn();
    const { id } = request(receive);
    const worker = TestWorker.instances[0];
    const lateResponse = worker.onmessage;
    await shutdown();
    await shutdown();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(worker.onmessage).toBeNull();
    expect(worker.onerror).toBeNull();
    expect(receive.mock.calls).toEqual([[null]]);
    lateResponse?.(new MessageEvent("message", { data: { id, type: "highlight", html: "late" } }));
    request(receive);
    expect(receive.mock.calls).toEqual([[null]]);
    expect(TestWorker.instances).toHaveLength(1);
  });

  it.each(["reset", "shutdown"] as const)("cancels coordinator frame and idle work on %s and fences already queued callbacks", async (action) => {
    const { frames, idle, scheduler } = schedules();
    const coordinator = createChatHighlightCoordinator({ scheduler });
    const receive = vi.fn();
    const input = { code: "visible", language: "ts", theme: "github-dark" as const, visible: true, onResult: receive };
    coordinator.request(input);
    const worker = TestWorker.instances[0];
    worker.respond({ id: worker.postMessage.mock.calls[0][0].id, type: "highlight", html: "visible-html" });
    coordinator.request({ ...input, code: "offscreen", visible: false });
    expect(frames.size).toBe(1);
    expect(idle.size).toBe(1);
    const queuedFrames = [...frames.values()];
    const queuedIdle = [...idle.values()];
    if (action === "reset") coordinator.reset();
    else await shutdown();
    expect(frames.size).toBe(0);
    expect(idle.size).toBe(0);
    expect(coordinator.getCacheBytes()).toBe(0);
    for (const callback of queuedFrames) callback(0);
    for (const callback of queuedIdle) callback({ didTimeout: false, timeRemaining: () => 50 });
    expect(receive).not.toHaveBeenCalled();
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    if (action === "reset") {
      coordinator.request({ ...input, code: "after-reset" });
      expect(worker.postMessage).toHaveBeenCalledTimes(2);
    }
  });

  it("shares one warm worker across both hooks and StrictMode cleanup", () => {
    const hooks = renderHook(() => ({
      highlight: useHighlighter("const x = 1", "ts", "github-dark"),
      tokens: useCodeTokens("file.ts", "const y = 2"),
    }), { wrapper: StrictMode });
    expect(TestWorker.instances).toHaveLength(1);
    const worker = TestWorker.instances[0];
    const highlight = worker.postMessage.mock.calls.filter(([message]) => message.type === "highlight").at(-1)?.[0];
    const tokenize = worker.postMessage.mock.calls.filter(([message]) => message.type === "tokenize").at(-1)?.[0];
    if (!highlight || !tokenize) throw new Error("Both hooks must post a request");
    const lines = [[{ content: "const", color: "#123456" }]];
    act(() => {
      worker.respond({ id: highlight.id, type: "highlight", html: "highlighted" });
      worker.respond({ id: tokenize.id, type: "tokenize", results: [{ blockId: "file", lines }] });
    });
    expect(hooks.result.current).toEqual({ highlight: { html: "highlighted", measurementId: null }, tokens: lines });
    hooks.unmount();
    expect(worker.terminate).not.toHaveBeenCalled();
    const remounted = renderHook(() => useCodeTokens("file.ts", "let z = 3"));
    expect(TestWorker.instances).toHaveLength(1);
    const latest = worker.postMessage.mock.calls.at(-1)?.[0];
    if (!latest) throw new Error("Remount must post a request");
    act(() => worker.respond({ id: latest.id, type: "tokenize", results: [{ lines }] }));
    expect(remounted.result.current).toEqual(lines);
  });

  it("maps worker construction and post failures to null without leaking requests", () => {
    vi.stubGlobal("Worker", class { constructor() { throw new Error("Worker unavailable"); } });
    const unavailable = vi.fn();
    request(unavailable);
    expect(unavailable.mock.calls).toEqual([[null]]);
    vi.stubGlobal("Worker", TestWorker);
    const cancelled = vi.fn();
    request(cancelled).cancel();
    const worker = TestWorker.instances[0];
    worker.postMessage.mockImplementationOnce(() => { throw new Error("Cannot post"); });
    const failedPost = vi.fn();
    request(failedPost);
    worker.onerror?.();
    expect(cancelled).not.toHaveBeenCalled();
    expect(failedPost.mock.calls).toEqual([[null]]);
  });

  it("keeps performance reset silent and recreates a worker on demand", () => {
    vi.stubEnv("VITE_MCODE_PERFORMANCE_MODE", "profiling");
    const receive = vi.fn();
    request(receive);
    const worker = TestWorker.instances[0];
    resetWorkerForPerformance();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(receive).not.toHaveBeenCalled();
    request(receive);
    expect(TestWorker.instances).toHaveLength(2);
  });
});
