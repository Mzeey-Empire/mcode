import "reflect-metadata";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Exit, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { runWithLayer } from "../../../../../../../packages/shared/src/effect/testing.js";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { runProcessStart } from "../../../../runtime/process/process-start.js";
import type { WorkspaceRepo } from "../../persistence/workspace-repo.js";
import { GitExecutionError, RealGitExecutor } from "../execution/real-git-executor.js";
import { GitWorktreeService } from "../git-worktree-service.js";
import { getManagedWorktreeBaseDir } from "../managed-worktree-paths.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSPromises>();
  return { ...actual, rmdir: vi.fn(actual.rmdir) };
});

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

function git(repo: string, ...args: string[]): string {
  return NodeChildProcess.execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", timeout: 15_000 }).trim();
}

function repository(): string {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-worktree-effect-"));
  roots.push(root, getManagedWorktreeBaseDir(root));
  git(root, "init", "-b", "main");
  git(root, "config", "core.hooksPath", NodePath.join(root, ".git", "hooks"));
  git(root, "-c", "user.name=Worktree Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "initial");
  return root;
}

describe("GitWorktreeService Effect ownership", () => {
  it.each([true, false])("cancels a running Git add and removes only its own checkout and branch (registered: %s)", async (registered) => {
    const root = repository();
    const started = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    let cancelled = 0;
    const executor = new RealGitExecutor((request) => {
      if (!request.args.includes("add")) return runProcessStart(request);
      // Hold the add acknowledgement with a real Git process waiting for stdin.
      const added = registered
        ? runProcessStart(request)
        : Promise.resolve(git(root, "branch", "mcode/interrupted"));
      return added.then(() => {
        request.signal?.addEventListener("abort", () => {
          cancelled += 1;
        }, { once: true });
        const waiting = runProcessStart({ ...request, args: ["-C", root, "hash-object", "--stdin"] }, {});
        started.resolve();
        return waiting.finally(() => stopped.resolve());
      });
    });
    const service = new GitWorktreeService({} as WorkspaceRepo, executor, hostRuntime);
    const target = NodePath.join(getManagedWorktreeBaseDir(root), "interrupted");
    const exit = await runWithLayer(Effect.gen(function* () {
      const creating = yield* Effect.forkChild(service.createWorktreeEffect(root, "interrupted").pipe(
        Effect.onExit((exit) => Effect.sync(() => {
          started.reject(Exit.isFailure(exit) ? exit.cause : new Error("Git add finished before interruption"));
        })),
      ));
      yield* Effect.promise(() => started.promise);
      yield* Fiber.interrupt(creating);
      return yield* Fiber.await(creating);
    }), Layer.empty);
    await stopped.promise;

    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(cancelled).toBe(1);
    expect(NodeFS.existsSync(target)).toBe(false);
    expect(git(root, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "))).toHaveLength(1);
    expect(git(root, "branch", "--list", "mcode/interrupted")).toBe(registered ? "" : "mcode/interrupted");
  });

  it("rethrows the original error object, including its class, message and fields", async () => {
    const original = Object.assign(new TypeError("worktree permission denied"), { code: "EACCES" });
    const executor = {
      exec: () => Promise.reject(original),
      execEffect: () => Effect.fail(new GitExecutionError({ cause: original })),
    };
    const service = new GitWorktreeService({} as WorkspaceRepo, executor, hostRuntime);

    await expect(service.listWorktreesAt("/repo")).rejects.toBe(original);
    await expect(service.listWorktreesAt("/repo")).rejects.toMatchObject({ name: "TypeError", message: "worktree permission denied", code: "EACCES" });
  });

  it("interrupts an Effect-clock retry without retrying rmdir or starting branch deletion", async () => {
    const root = repository();
    const recordedCommands: string[][] = [];
    const executor = new RealGitExecutor((request) => {
      recordedCommands.push([...request.args]);
      return runProcessStart(request);
    });
    const service = new GitWorktreeService({} as WorkspaceRepo, executor, hostRuntime);
    const worktree = await service.createWorktree(root, "retry");
    const retryStarted = Promise.withResolvers<void>();
    const rmdir = vi.mocked(NodeFSPromises.rmdir).mockImplementation(async () => {
      retryStarted.resolve();
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    });
    recordedCommands.length = 0;

    await runWithLayer(Effect.gen(function* () {
      const removing = yield* Effect.forkChild(service.removeWorktreeEffect(root, "retry"));
      yield* Effect.promise(() => retryStarted.promise);
      yield* Effect.yieldNow;
      yield* TestClock.adjust(299);
      yield* TestClock.testClockWith((clock) => Effect.sync(() => {
        expect(clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).toEqual([300]);
      }));
      expect(rmdir).toHaveBeenCalledTimes(1);
      yield* Fiber.interrupt(removing);
      const count = recordedCommands.length;
      yield* TestClock.adjust(10_000);
      expect(rmdir).toHaveBeenCalledTimes(1);
      expect(recordedCommands).toHaveLength(count);
      expect(recordedCommands.some((args) => args.includes("branch"))).toBe(false);
      expect(Exit.hasInterrupts(yield* Fiber.await(removing))).toBe(true);
    }), TestClock.layer());
    expect(NodeFS.existsSync(worktree.path)).toBe(false);
    expect(git(root, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "))).toHaveLength(1);
  });
});
