import * as NodeNet from "node:net";
import { describe, expect, it, vi } from "vitest";
import { Effect, Exit, Scope } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import { TerminalIoWorker, createTerminalIoWorker } from "../worker-pty-host-child.js";

function socketOpens(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url);
    socket.onopen = () => { socket.close(); resolve(true); };
    socket.onerror = () => resolve(false);
    socket.onclose = () => resolve(false);
  });
}

describe("terminal worker ownership", () => {
  it("terminates a live worker that never acknowledges shutdown", async () => {
    const workerUrl = URL.createObjectURL(new Blob([
      'globalThis.onmessage = () => {}; postMessage({ kind: "listening", port: 12345 });',
    ], { type: "text/javascript" }));
    const worker = new Worker(workerUrl, { type: "module" });
    let closed = false;
    worker.addEventListener("close", () => { closed = true; }, { once: true });
    const scope = Scope.makeUnsafe();
    const io = new TerminalIoWorker({
      authToken: "scope-test-token", singleInstance: false,
      instanceToken: null, worktreeIdentity: null, hostname: "127.0.0.1", port: 0,
    }, () => worker, scope);
    let closing: Promise<void> | undefined;
    try {
      expect(await io.dataChannelReady()).toEqual({ port: 12345 });
      closing = runBoundary(Scope.close(scope, Exit.void));
      await vi.waitFor(() => expect(closed).toBe(true), { timeout: 2_000 });
      await closing;
      await expect(io.dataChannelReady()).rejects.toThrow();
    } finally {
      worker.terminate();
      await (closing ?? runBoundary(Scope.close(scope, Exit.void)));
      URL.revokeObjectURL(workerUrl);
    }
  });

  it("reports an occupied-port startup failure and recovers pending discovery", async () => {
    const occupied = NodeNet.createServer();
    await new Promise<void>((resolve) => occupied.listen(0, "127.0.0.1", resolve));
    const address = occupied.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");
    const scope = Scope.makeUnsafe();
    let startupFailure: Error | undefined;
    const io = new TerminalIoWorker({
      authToken: "scope-test-token", singleInstance: false,
      instanceToken: null, worktreeIdentity: null, hostname: "127.0.0.1", port: address.port,
    }, (data) => {
      const worker = createTerminalIoWorker(data, scope);
      worker.addEventListener("error", (event) => { startupFailure = new Error(event.message); });
      return worker;
    }, scope);
    const discovery = io.dataChannelReady();
    void discovery.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(startupFailure).toBeInstanceOf(Error), { timeout: 2_000 });
      await new Promise<void>((resolve, reject) => occupied.close((error) => error ? reject(error) : resolve()));
      expect(await discovery).toEqual({ port: address.port });
    } finally {
      await runBoundary(Scope.close(scope, Exit.void));
      if (occupied.listening) await new Promise<void>((resolve) => occupied.close(() => resolve()));
    }
  });

  it("keeps the data socket alive through the command drain, then releases its port", async () => {
    const scope = Scope.makeUnsafe();
    const io = new TerminalIoWorker({
      authToken: "scope-test-token", singleInstance: false,
      instanceToken: null, worktreeIdentity: null, hostname: "127.0.0.1", port: 0,
    }, undefined, scope);
    let finishDrain!: () => void;
    const drained = new Promise<void>((resolve) => { finishDrain = resolve; });
    let closing: Promise<void> | undefined;
    try {
      const { port } = await io.dataChannelReady();
      const url = `ws://127.0.0.1:${port}/?token=scope-test-token`;
      await runBoundary(Scope.addFinalizer(scope, Effect.promise(() => drained)));
      closing = runBoundary(Scope.close(scope, Exit.void));
      expect(await socketOpens(url)).toBe(true);
      finishDrain();
      await closing;
      expect(await socketOpens(url)).toBe(false);
      await expect(io.dataChannelReady()).rejects.toThrow();
    } finally {
      finishDrain();
      await (closing ?? runBoundary(Scope.close(scope, Exit.void)));
    }
  });
});
