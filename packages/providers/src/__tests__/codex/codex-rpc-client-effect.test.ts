import * as NodeStream from "node:stream";
import * as Boundary from "@mcode/shared/effect";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import { CodexRpcClient, CodexTransportError } from "../../private/codex/codex-rpc-client.js";

const runBoundary = Boundary.runBoundary;

describe("Codex RPC scoped requests", () => {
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
