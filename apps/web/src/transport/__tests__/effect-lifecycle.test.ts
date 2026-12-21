import { makeBoundaryRunner, type BoundaryRunner } from "@mcode/shared/effect";
import { Effect, Layer, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scanPortRangeEffect } from "../scan-port-range";
import { makeWsTransportLayer, RpcTimeoutError, WsTransportService, type WsTransportOptions } from "../ws-transport";

class LifecycleSocket {
  static readonly OPEN = 1;
  static instances: LifecycleSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor() {
    LifecycleSocket.instances.push(this);
  }

  open(): void {
    this.readyState = LifecycleSocket.OPEN;
    this.onopen?.();
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }

  send(): void {}
}

const releases: Array<() => Promise<void>> = [];

function setup(options?: WsTransportOptions) {
  const runtime: ManagedRuntime.ManagedRuntime<WsTransportService | TestClock.TestClock, never> = ManagedRuntime.make(makeWsTransportLayer("ws://fixture.invalid", options, {
    runner: { run: (program) => runner.run(program) },
    dispose: () => runtime.dispose(),
  }).pipe(Layer.provideMerge(TestClock.layer())));
  const runner: BoundaryRunner<WsTransportService | TestClock.TestClock> = makeBoundaryRunner(runtime);
  const transport = runtime.runSync(WsTransportService);
  const clock = runtime.runSync(TestClock.testClockWith(Effect.succeed));
  releases.push(() => transport.dispose());
  const socket = LifecycleSocket.instances[0];
  if (!socket) throw new Error("Expected the initial socket");
  return { transport, socket, clock, advance: (milliseconds: number) => runner.run(clock.adjust(milliseconds)) };
}

beforeEach(() => {
  LifecycleSocket.instances = [];
  vi.stubGlobal("WebSocket", LifecycleSocket);
});

afterEach(async () => {
  await Promise.all(releases.splice(0).map((release) => release()));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Effect transport lifetime", () => {
  it("aborts discovery on disposal and settles a call waiting for reconnect", async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      if (init.signal) signals.push(init.signal);
      return new Promise<Response>(() => {});
    });
    const { transport, socket, clock, advance } = setup({
      discoverServerUrlEffect: scanPortRangeEffect(19400, 19402, ""),
    });
    socket.close();
    const waiting = transport.listWorkspaces().catch((error: unknown) => error);
    await advance(1000);
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted)).toBe(false);

    await transport.dispose();

    expect(await waiting).toEqual(new Error("Transport closed"));
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(LifecycleSocket.instances.map((entry) => entry.readyState)).toEqual([3]);
    expect(clock.stateUnsafe().sleeps).toEqual([]);
  });

  it("cancels reconnect backoff and rejects both sent and waiting calls on disposal", async () => {
    const { transport, socket, clock } = setup();
    socket.open();
    const sent = transport.listWorkspaces().catch((error: unknown) => error);
    await Promise.resolve();
    socket.close();
    const waiting = transport.listWorkspaces().catch((error: unknown) => error);

    await transport.dispose();
    await transport.dispose();

    expect(await sent).toEqual(new Error("WebSocket disconnected"));
    expect(await waiting).toEqual(new Error("Transport closed"));
    expect(clock.stateUnsafe().sleeps).toEqual([]);
    expect(LifecycleSocket.instances.map((entry) => entry.readyState)).toEqual([3]);
    expect(socket.onmessage).toBeNull();
    // A disposed runtime rejects commands without starting another socket.
    await expect(transport.listWorkspaces()).rejects.toThrow("Transport closed");
  });

  it("closes a half-open socket after 60 seconds without inbound traffic", async () => {
    const { socket, clock, advance } = setup();
    // Heartbeat age uses a monotonic clock independently of Effect's sleeps.
    vi.spyOn(performance, "now").mockImplementation(() => clock.currentTimeMillisUnsafe());
    socket.open();

    await advance(59_999);
    expect(socket.readyState).toBe(LifecycleSocket.OPEN);
    await advance(1);
    expect(socket.readyState).toBe(3);
  });

  it("expires a model request at its deadline rather than before it", async () => {
    const { transport, socket, advance } = setup();
    socket.open();
    let result: unknown = "pending";
    const request = transport.listProviderModels("codex").then(
      (value) => { result = value; },
      (error: unknown) => { result = error; },
    );

    await advance(9_999);
    expect(result).toBe("pending");
    await advance(1);
    await request;
    expect(result).toBeInstanceOf(RpcTimeoutError);
    expect(result).toMatchObject({ method: "provider.listModels" });
  });
});
