import * as NodeNet from "node:net";
import { Effect, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { makeBoundaryRunner, runBoundary } from "@mcode/shared/effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startIpcRelay } from "../ipc-relay.js";

vi.mock("node:net", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:net")>(),
  connect: vi.fn(),
}));

afterEach(() => vi.clearAllMocks());

describe("Effect relay reconnect clock", () => {
  it("retries at 500 ms with exponential backoff capped at 15 seconds until disposed", async () => {
    const runtime = ManagedRuntime.make(TestClock.layer());
    const runner = makeBoundaryRunner(runtime);
    const sockets: NodeNet.Socket[] = [];
    const messages: string[] = [];
    vi.mocked(NodeNet.connect).mockImplementation(() => {
      const socket = new NodeNet.Socket();
      sockets.push(socket);
      return socket;
    });
    try {
      await runner.run(Effect.void);
      startIpcRelay("test-pipe", {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send: (channel) => { messages.push(channel); } },
      }, runner);
      expect(sockets).toHaveLength(1);
      for (const delay of [500, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000]) {
        const count = sockets.length;
        const socket = sockets[count - 1]!;
        socket.destroy();
        await runner.run(Effect.promise(() => new Promise<void>((resolve) => socket.once("close", () => resolve()))));
        await runner.run(TestClock.adjust(delay - 1));
        expect(sockets).toHaveLength(count);
        await runner.run(TestClock.adjust(1));
        expect(sockets).toHaveLength(count + 1);
      }
      expect(messages).toEqual(Array(8).fill("ipc-push-disconnect"));
    } finally {
      await runtime.dispose();
      expect(sockets.every((socket) => socket.destroyed)).toBe(true);
    }
  });

  it("disposes during the reconnect wait without opening another socket", async () => {
    const runtime = ManagedRuntime.make(TestClock.layer());
    const runner = makeBoundaryRunner(runtime);
    const clock = await runner.run(TestClock.testClockWith(Effect.succeed));
    const socket = new NodeNet.Socket();
    vi.mocked(NodeNet.connect).mockReturnValue(socket);
    startIpcRelay("test-pipe", {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: () => undefined },
    }, runner);
    socket.destroy();
    await runner.run(Effect.promise(() => new Promise<void>((resolve) => socket.once("close", () => resolve()))));
    await runner.run(TestClock.adjust(499));
    await runtime.dispose();
    await runBoundary(clock.adjust(60_000));
    expect(NodeNet.connect).toHaveBeenCalledTimes(1);
    expect(socket.destroyed).toBe(true);
    expect(clock.stateUnsafe().sleeps).toEqual([]);
  });
});
