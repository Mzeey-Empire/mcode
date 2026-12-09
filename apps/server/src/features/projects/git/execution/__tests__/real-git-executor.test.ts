import "reflect-metadata";
import * as NodeEvents from "node:events";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { Effect, Exit, Fiber, Layer } from "effect";
import { runWithLayer } from "../../../../../../../../packages/shared/src/effect/testing.js";

const { execFileMock, spawnMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
  spawnMock: vi.fn(),
}));

vi.mock("child_process", () => ({
  execFile: (...args: unknown[]) => execFileMock(...args),
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

import { runProcessStart } from "../../../../../runtime/process/process-start.js";
import { RealGitExecutor } from "../real-git-executor.js";

describe("RealGitExecutor", () => {
  let executor: RealGitExecutor;

  beforeEach(() => {
    execFileMock.mockReset();
    spawnMock.mockReset();
    executor = new RealGitExecutor(runProcessStart);
  });

  it("cancels an interrupted worker run exactly once without returning its late success", async () => {
    let cancelled = 0;
    let succeeded = false;
    const started = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<{ stdout: string; stderr: string }>();
    const git = new RealGitExecutor((request) => {
      request.signal?.addEventListener("abort", () => { cancelled += 1; });
      started.resolve();
      return completed.promise;
    });

    const exit = await runWithLayer(Effect.gen(function* () {
      const running = yield* Effect.forkChild(git.execEffect(["-C", "/repo", "add", "-A"]).pipe(
        Effect.tap(() => Effect.sync(() => { succeeded = true; })),
      ));
      yield* Effect.promise(() => started.promise);
      yield* Fiber.interrupt(running);
      completed.resolve({ stdout: "late success", stderr: "" });
      return yield* Fiber.await(running);
    }), Layer.empty);

    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(cancelled).toBe(1);
    expect(succeeded).toBe(false);
    await expect(git.exec(["-C", "/repo", "checkout", "other"])).resolves.toEqual({ stdout: "late success", stderr: "" });
    expect(cancelled).toBe(1);
  });

  it("removes an interrupted waiter without starting it or releasing the active mutation", async () => {
    const started: string[] = [];
    const firstStarted = Promise.withResolvers<void>();
    const firstCompleted = Promise.withResolvers<{ stdout: string; stderr: string }>();
    const git = new RealGitExecutor((request) => {
      const command = request.args[2]!;
      started.push(command);
      if (command === "add") {
        firstStarted.resolve();
        return firstCompleted.promise;
      }
      return Promise.resolve({ stdout: command, stderr: "" });
    });

    const result = await runWithLayer(Effect.gen(function* () {
      const first = yield* Effect.forkChild(git.execEffect(["-C", "/repo", "add", "-A"]));
      yield* Effect.promise(() => firstStarted.promise);
      const waiter = yield* Effect.forkChild(git.execEffect(["-C", "/repo", "checkout", "other"]));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(waiter);
      const last = yield* Effect.forkChild(git.execEffect(["-C", "/repo", "reset"]));
      yield* Effect.yieldNow;
      expect(started).toEqual(["add"]);
      firstCompleted.resolve({ stdout: "added", stderr: "" });
      yield* Fiber.join(first);
      return yield* Fiber.join(last);
    }), Layer.empty);

    expect(started).toEqual(["add", "reset"]);
    expect(result).toEqual({ stdout: "reset", stderr: "" });
  });

  it("preserves the original worker failure at the Promise boundary and releases its queue", async () => {
    const failure = Object.assign(new Error("Git failed"), { code: 128, killed: true, stderr: "fatal: denied" });
    let runs = 0;
    const git = new RealGitExecutor(() => ++runs === 1
      ? Promise.reject(failure)
      : Promise.resolve({ stdout: "recovered", stderr: "" }));

    await expect(git.exec(["-C", "/repo", "add", "-A"])).rejects.toBe(failure);
    await expect(git.exec(["-C", "/repo", "reset"])).resolves.toEqual({ stdout: "recovered", stderr: "" });
    expect(runs).toBe(2);
  });

  it("serialises concurrent mutating calls for the same cwd", async () => {
    const order: number[] = [];
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) => {
      const id = order.length + 1;
      setTimeout(() => {
        order.push(id);
        cb(null, { stdout: `out-${id}`, stderr: "" });
      }, 10);
    });

    const [first, second] = await Promise.all([
      executor.exec(["-C", "/repo", "worktree", "add", "/wt", "-b", "mcode/x"]),
      executor.exec(["-C", "/repo", "checkout", "-b", "other"]),
    ]);

    expect(order).toEqual([1, 2]);
    expect(first.stdout).toBe("out-1");
    expect(second.stdout).toBe("out-2");
  });

  it("runs read-only calls without waiting on the queue", async () => {
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) => {
      setTimeout(() => cb(null, { stdout: "ok\n", stderr: "" }), 10);
    });

    const first = executor.exec(["-C", "/repo", "status", "--porcelain"]);
    const second = executor.exec(["-C", "/repo", "rev-parse", "HEAD"]);

    // execFile fires synchronously for unqueued commands; a queued call would
    // only spawn after the previous operation resolved.
    expect(execFileMock).toHaveBeenCalledTimes(2);
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
  });

  it("lets read-only calls bypass a queue busy with a mutation", async () => {
    let releaseMutation!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseMutation = resolve;
    });
    execFileMock.mockImplementation((_cmd, args, _opts, cb) => {
      if ((args as string[]).includes("add")) {
        void gate.then(() => cb(null, { stdout: "", stderr: "" }));
        return;
      }
      cb(null, { stdout: "listed\n", stderr: "" });
    });

    const mutation = executor.exec(["-C", "/repo", "add", "-A"]);
    const listed = executor.exec(["-C", "/repo", "worktree", "list", "--porcelain"]);

    await expect(listed).resolves.toEqual({ stdout: "listed\n", stderr: "" });
    releaseMutation();
    await mutation;
  });

  it("keeps mutating forms of shared subcommands serialised", async () => {
    const order: number[] = [];
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) => {
      const id = order.length + 1;
      setTimeout(() => {
        order.push(id);
        cb(null, { stdout: "", stderr: "" });
      }, 10);
    });

    const list = executor.exec(["-C", "/repo", "worktree", "list", "--porcelain"]);
    const add = executor.exec(["-C", "/repo", "worktree", "add", "/wt", "-b", "mcode/x"]);
    const force = executor.exec(["-C", "/repo", "branch", "-f", "mcode/x", "origin/mcode/x"]);
    await Promise.all([list, add, force]);

    expect(order.indexOf(2)).toBeLessThan(order.indexOf(3));
  });

  it("caches rev-parse --git-dir only inside the queue", async () => {
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) => {
      cb(null, { stdout: "/repo/.git\n", stderr: "" });
    });

    await executor.exec(["-C", "/repo", "rev-parse", "--git-dir"]);
    await executor.exec(["-C", "/repo", "rev-parse", "--git-dir"]);

    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it("keeps ordinary commands on the buffered execFile path", async () => {
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) => {
      cb(null, { stdout: "buffered\n", stderr: "" });
    });

    await expect(executor.exec(["-C", "/repo", "status", "--porcelain"])).resolves.toEqual({
      stdout: "buffered\n",
      stderr: "",
    });
    expect(execFileMock).toHaveBeenCalledOnce();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("does not invalidate the rev-parse cache for read-only commands", async () => {
    execFileMock.mockImplementation((_cmd, args, _opts, cb) => {
      const argv = args as string[];
      if (argv.includes("--git-dir")) {
        cb(null, { stdout: "/repo/.git\n", stderr: "" });
        return;
      }
      cb(null, { stdout: "", stderr: "" });
    });

    await executor.exec(["-C", "/repo", "rev-parse", "--git-dir"]);
    await executor.exec(["-C", "/repo", "status", "--porcelain"]);
    await executor.exec(["-C", "/repo", "rev-parse", "--git-dir"]);

    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it("invalidates rev-parse cache after mutating commands", async () => {
    execFileMock.mockImplementation((_cmd, args, _opts, cb) => {
      const argv = args as string[];
      if (argv.includes("--git-dir")) {
        cb(null, { stdout: "/repo/.git\n", stderr: "" });
        return;
      }
      cb(null, { stdout: "", stderr: "" });
    });

    await executor.exec(["-C", "/repo", "rev-parse", "--git-dir"]);
    await executor.exec(["-C", "/repo", "add", "-A"]);
    await executor.exec(["-C", "/repo", "rev-parse", "--git-dir"]);

    expect(execFileMock).toHaveBeenCalledTimes(3);
  });

  it("streams interleaved stdout and stderr while retaining buffered output", async () => {
    const child = fakeChild();
    spawnMock.mockReturnValue(child);
    const output: string[] = [];
    const result = executor.exec(["-C", "/repo", "fetch"], {
      onStdout: (chunk) => output.push(`out:${chunk}`),
      onStderr: (chunk) => output.push(`err:${chunk}`),
    });

    await waitForSpawn();
    child.stdout.emit("data", Buffer.from("one\n"));
    child.stderr.emit("data", Buffer.from("two\n"));
    child.stdout.emit("data", Buffer.from("three\n"));
    child.emit("close", 0, null);

    await expect(result).resolves.toEqual({ stdout: "one\nthree\n", stderr: "two\n" });
    expect(output).toEqual(["out:one\n", "err:two\n", "out:three\n"]);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("preserves exit-code errors and captured output for observed commands", async () => {
    const child = fakeChild();
    spawnMock.mockReturnValue(child);
    const result = executor.exec(["-C", "/repo", "fetch"], { onStderr: vi.fn() });

    await waitForSpawn();
    child.stderr.emit("data", Buffer.from("fatal: denied\n"));
    child.emit("close", 128, null);

    await expect(result).rejects.toMatchObject({ code: 128, stderr: "fatal: denied\n" });
  });

  it("streams split UTF-8 paths without retaining the full listing", async () => {
    const child = fakeChild();
    spawnMock.mockReturnValue(child);
    const output: string[] = [];
    const result = executor.exec(["ls-files", "-z"], { retainStdout: false, onStdout: (chunk) => output.push(chunk) });
    await waitForSpawn();
    child.stdout.emit("data", Buffer.from([0x63, 0x61, 0x66, 0xc3]));
    child.stdout.emit("data", Buffer.from([0xa9, 0x2e, 0x74, 0x73, 0]));
    child.emit("close", 0, null);
    await expect(result).resolves.toEqual({ stdout: "", stderr: "" });
    expect(output.join("")).toBe("café.ts\0");
  });

  it("kills an observed command when its timeout expires", async () => {
    vi.useFakeTimers();
    try {
      const child = fakeChild();
      spawnMock.mockReturnValue(child);
      const result = executor.exec(["-C", "/repo", "fetch"], { onStdout: vi.fn(), timeout: 50 });

      await waitForSpawn();
      child.stdout.emit("data", Buffer.from("receiving\n"));
      vi.advanceTimersByTime(50);
      expect(child.kill).toHaveBeenCalledOnce();
      child.emit("close", null, "SIGTERM");

      await expect(result).rejects.toMatchObject({ killed: true, stdout: "receiving\n" });
    } finally {
      vi.useRealTimers();
    }
  });
});

function fakeChild() {
  const child = new NodeEvents.EventEmitter();
  return Object.assign(child, {
    stdout: new NodeEvents.EventEmitter(),
    stderr: new NodeEvents.EventEmitter(),
    kill: vi.fn(() => true),
  });
}

async function waitForSpawn(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}
