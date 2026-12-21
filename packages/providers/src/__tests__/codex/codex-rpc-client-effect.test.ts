import * as NodeStream from "node:stream";
import { logger } from "@mcode/shared";
import * as Boundary from "@mcode/shared/effect";
import { Effect, Exit, Fiber, Scope } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import { CodexRpcClient, CodexTransportError } from "../../private/codex/codex-rpc-client.js";

const runBoundary = Boundary.runBoundary;

describe("Codex RPC scoped requests", () => {
  it("releases the output drain deadline and listeners when its owning scope closes", async () => {
    vi.useFakeTimers();
    const scope = Scope.makeUnsafe();
    const boundary = vi.spyOn(Boundary, "runBoundary").mockImplementation((program) =>
      runBoundary(program.pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.join))));
    const stdout = new NodeStream.PassThrough();
    const client = new CodexRpcClient(new NodeStream.PassThrough(), stdout);
    try {
      const draining = client.readRemainingOutput(1_000).catch(() => undefined);
      await vi.waitFor(() => expect(stdout.listenerCount("end")).toBe(2));
      expect(vi.getTimerCount()).toBe(1);
      await runBoundary(Scope.close(scope, Exit.void));
      vi.runAllTicks();
      expect(vi.getTimerCount()).toBe(0);
      expect(stdout.listenerCount("end")).toBe(1);
      expect(stdout.listenerCount("close")).toBe(1);
      client.dispose();
      await draining;
    } finally {
      client.dispose();
      await runBoundary(Scope.close(scope, Exit.void));
      boundary.mockRestore();
      vi.useRealTimers();
    }
  });

  it("shares one output drain deadline and releases it when the deadline expires", async () => {
    vi.useFakeTimers();
    const warning = vi.spyOn(logger, "warn").mockReturnValue(logger);
    const stdout = new NodeStream.PassThrough();
    const client = new CodexRpcClient(new NodeStream.PassThrough(), stdout);
    try {
      let settled = false;
      const draining = client.readRemainingOutput(50);
      expect(client.readRemainingOutput(5_000)).toBe(draining);
      void draining.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(49);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await draining;
      expect(settled).toBe(true);
      vi.runAllTicks();
      expect(vi.getTimerCount()).toBe(0);
      expect(stdout.listenerCount("end")).toBe(1);
      expect(stdout.listenerCount("close")).toBe(1);
    } finally {
      client.dispose();
      warning.mockRestore();
      vi.useRealTimers();
    }
  });

  it("times out at the deadline using the Effect clock", async () => {
    const boundary = vi.spyOn(Boundary, "runBoundary");
    try {
      await runBoundary(Effect.gen(function* () {
        const context = yield* Effect.context();
        boundary.mockImplementation((program) => runBoundary(Effect.provideContext(program, context)));
        const stdin = new NodeStream.PassThrough();
        const stdout = new NodeStream.PassThrough();
        const client = new CodexRpcClient(stdin, stdout);
        try {
          let settled = false;
          const outcome = client.sendRequest("initialize", {}, 50).then(
            (value) => { settled = true; return value; },
            (error: unknown) => { settled = true; return error; },
          );
          yield* TestClock.adjust(49);
          expect(settled).toBe(false);
          yield* TestClock.adjust(1);
          const error = yield* Effect.promise(() => outcome);
          expect(error).toBeInstanceOf(CodexTransportError);
          expect(error).toHaveProperty("message", "Timed out waiting for initialize (50ms)");
        } finally {
          client.dispose();
        }
      }).pipe(Effect.provide(TestClock.layer())));
    } finally {
      boundary.mockRestore();
    }
  });

  it("settles all three pending requests once when the process output closes", async () => {
    const stdin = new NodeStream.PassThrough();
    const stdout = new NodeStream.PassThrough();
    const client = new CodexRpcClient(stdin, stdout);
    const settlements: string[] = [];
    const outcomes = ["one", "two", "three"].map((method) => client.sendRequest(method, {}).then(
      () => { settlements.push(`${method}:resolved`); },
      (error: unknown) => {
        settlements.push(`${method}:rejected`);
        expect(error).toBeInstanceOf(CodexTransportError);
        expect(error).toHaveProperty("message", "Stream closed while waiting for response");
      },
    ));
    stdout.emit("close");
    client.dispose();
    stdout.emit("data", '{"id":1,"result":"late"}\n');
    await Promise.all(outcomes);
    expect(settlements).toEqual(["one:rejected", "two:rejected", "three:rejected"]);
    expect(stdout.listenerCount("data")).toBe(0);
  });

  it("disposes a pending request and detaches stream listeners synchronously", async () => {
    const stdin = new NodeStream.PassThrough();
    const stdout = new NodeStream.PassThrough();
    const client = new CodexRpcClient(stdin, stdout);
    const notifications: unknown[] = [];
    client.on("notification", (notification) => notifications.push(notification));
    const request = client.sendRequest("initialize", {});
    const rejection = expect(request).rejects.toThrow("RPC client disposed");
    client.dispose();
    for (const event of ["data", "end", "close", "error"]) {
      expect(stdout.listenerCount(event)).toBe(0);
    }
    for (const event of ["close", "error"]) expect(stdin.listenerCount(event)).toBe(0);
    stdout.emit("data", '{"method":"turn/completed","params":{}}\n');
    expect(notifications).toEqual([]);
    await rejection;
  });
});
