import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Clock, Effect, Exit, Fiber, Scope } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import { runCursorTurn, type SpawnLike } from "../cursor-turn-runner.js";
import { createCursorTodoSnapshot } from "../../events/cursor-todo-snapshot.js";

const options = {
  cliPath: "agent", prompt: "hello", cwd: ".", threadId: "thread",
  permissionMode: "default", chatId: null, platform: "linux",
} satisfies Parameters<typeof runCursorTurn>[0];

function fixture() {
  const child = new NodeChildProcess.ChildProcess();
  const stdin = new NodeStream.PassThrough();
  const stdout = new NodeStream.PassThrough();
  const stderr = new NodeStream.PassThrough();
  Object.assign(child, { stdin, stdout, stderr });
  const kill = vi.spyOn(child, "kill").mockReturnValue(true);
  const spawn = vi.fn<SpawnLike>(() => child);
  const abort = new AbortController();
  return {
    child, stdin, stdout, stderr, kill, spawn, abort,
    run: (runner?: BoundaryRunner<never>) => runCursorTurn(
      { ...options, ...(runner ? { effect: { runner } } : {}) },
      () => {}, createCursorTodoSnapshot(), abort.signal, { spawn },
    ),
    listeners: () => ({
      error: child.listenerCount("error"), exit: child.listenerCount("exit"),
      stdout: stdout.listenerCount("data"), end: stdout.listenerCount("end"),
      stderr: stderr.listenerCount("data"), stdin: stdin.listenerCount("error"),
      abort: NodeEvents.getEventListeners(abort.signal, "abort").length,
    }),
  };
}

const noListeners = { error: 0, exit: 0, stdout: 0, end: 0, stderr: 0, stdin: 0, abort: 0 };

async function clockOwner() {
  const scope = await runBoundary(Scope.make());
  const clock = await runBoundary(TestClock.make().pipe(Effect.provideService(Scope.Scope, scope)));
  const runner: BoundaryRunner<never> = {
    run: (effect) => runBoundary(Effect.gen(function* () {
      const fiber = yield* Effect.forkIn(effect, scope);
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provideService(Clock.Clock, clock))),
    start: (effect) => startBoundary(effect.pipe(Effect.provideService(Clock.Clock, clock))),
  };
  return { runner, advance: (ms: number) => runBoundary(clock.adjust(ms)), close: () => runBoundary(Scope.close(scope, Exit.void)) };
}

describe("Cursor stream-json Effect ownership", () => {
  it("settles an already-aborted turn without spawning", async () => {
    const f = fixture();
    f.abort.abort();
    await expect(f.run()).rejects.toThrow("Cursor turn aborted");
    expect(f.spawn).toHaveBeenCalledTimes(0);
    expect(f.listeners()).toEqual(noListeners);
  });

  it("force-kills a child ignoring SIGTERM after the grace and removes listeners", async () => {
    const f = fixture();
    const owner = await clockOwner();
    try {
      const result = expect(f.run(owner.runner)).rejects.toThrow("Cursor turn aborted");
      await vi.waitFor(() => expect(f.spawn).toHaveBeenCalledTimes(1));
      f.abort.abort();
      await vi.waitFor(() => expect(f.kill.mock.calls).toEqual([["SIGTERM"]]));
      await owner.advance(2_999);
      expect(f.kill.mock.calls).toEqual([["SIGTERM"]]);
      await owner.advance(1);
      await result;
      expect(f.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
      expect(f.listeners()).toEqual(noListeners);
    } finally { await owner.close(); }
  });

  it("preserves a mid-turn process error and releases its listeners", async () => {
    const f = fixture();
    const result = expect(f.run()).rejects.toThrow("Failed to spawn cursor-agent: process failed");
    f.stdout.write('{"type":"system","subtype":"init","session_id":"chat"}\n');
    f.child.emit("error", new Error("process failed"));
    f.child.emit("exit", 1, null);
    await result;
    expect(f.listeners()).toEqual(noListeners);
  });

  it("rejects a failed spawn without waiting out the stop grace", async () => {
    const f = fixture();
    const result = expect(f.run()).rejects.toThrow("Failed to spawn cursor-agent: spawn agent ENOENT");
    f.child.emit("error", Object.assign(new Error("spawn agent ENOENT"), { code: "ENOENT" }));
    await result;
    expect(f.kill.mock.calls).toEqual([]);
    expect(f.listeners()).toEqual(noListeners);
  });

  it("preserves the exact error thrown by spawn", async () => {
    const failure = new Error("spawn failed");
    const spawn: SpawnLike = () => { throw failure; };
    await expect(runCursorTurn(options, () => {}, createCursorTodoSnapshot(), undefined, { spawn })).rejects.toBe(failure);
  });

  it("skips escalation when the child exits on SIGTERM", async () => {
    const f = fixture();
    f.kill.mockImplementation((signal) => {
      if (signal === "SIGTERM") f.child.emit("exit", null, signal);
      return true;
    });
    const result = expect(f.run()).rejects.toThrow("Cursor turn aborted");
    f.abort.abort();
    await result;
    expect(f.kill.mock.calls).toEqual([["SIGTERM"]]);
    expect(f.listeners()).toEqual(noListeners);
  });

  it("parses the final stdout line without a newline on exit", async () => {
    const f = fixture();
    const result = f.run();
    f.stdout.write('{"type":"result","subtype":"success"}');
    f.child.emit("exit", 0, null);
    await expect(result).resolves.toEqual({
      chatId: null, assistantText: "", assistantMessageContent: "", resultSubtype: "success",
    });
    expect(f.listeners()).toEqual(noListeners);
  });

  it("removes the abort listener on ordinary completion", async () => {
    const f = fixture();
    const result = f.run();
    expect(NodeEvents.getEventListeners(f.abort.signal, "abort")).toHaveLength(1);
    f.stdout.write('{"type":"result","subtype":"success"}\n');
    f.child.emit("exit", 0, null);
    await result;
    expect(f.listeners()).toEqual(noListeners);
    f.abort.abort();
    expect(f.kill.mock.calls).toEqual([]);
  });

  it("terminates and releases an active turn when its supplied owner closes", async () => {
    const f = fixture();
    const owner = await clockOwner();
    const result = f.run(owner.runner).then(() => "completed", () => "interrupted");
    await vi.waitFor(() => expect(f.spawn).toHaveBeenCalledTimes(1));
    const closing = owner.close();
    await vi.waitFor(() => expect(f.kill.mock.calls).toEqual([["SIGTERM"]]));
    await owner.advance(3_000);
    await closing;
    expect(await result).toBe("interrupted");
    expect(f.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(f.listeners()).toEqual(noListeners);
  });
});
