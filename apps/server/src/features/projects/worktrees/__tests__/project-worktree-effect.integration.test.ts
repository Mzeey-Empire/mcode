import "reflect-metadata";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Exit, Fiber, Layer } from "effect";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { runWithLayer } from "../../../../../../../packages/shared/src/effect/testing.js";
import * as push from "../../../../application/transport/push.js";
import { DatabaseWriteOutcomeUnknown } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { createThreadPersistenceTestRuntime } from "../../../thread-control/testing/thread-persistence-test-runtime.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../persistence/workspace-repo.js";
import { RealGitExecutor } from "../../git/execution/real-git-executor.js";
import { GitWorktreeService } from "../../git/git-worktree-service.js";
import { getManagedWorktreeBaseDir } from "../../git/managed-worktree-paths.js";
import { ProjectWorktreeService } from "../project-worktree-service.js";

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

function git(repo: string, ...args: string[]): string {
  return NodeChildProcess.execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", timeout: 15_000 }).trim();
}

async function fixture() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-project-worktree-effect-"));
  roots.push(root, getManagedWorktreeBaseDir(root));
  git(root, "init", "-b", "main");
  git(root, "config", "core.hooksPath", NodePath.join(root, ".git", "hooks"));
  git(root, "-c", "user.name=Worktree Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "initial");
  const runtime = createThreadPersistenceTestRuntime();
  const threads = new ThreadRepo(runtime.reader, runtime.writer);
  const workspaces = new WorkspaceRepo(runtime.reader, runtime.writer);
  const workspace = await workspaces.create("Worktree Effect", root);
  const thread = await threads.create(workspace.id, "Provisioning", "worktree", "feature");
  const gitWorktrees = new GitWorktreeService(workspaces, new RealGitExecutor(), hostRuntime);
  const service = new ProjectWorktreeService(threads, workspaces, runtime.writer, gitWorktrees, {
    decide: () => Promise.reject(new Error("Provisioning must not consult cleanup policy")),
  });
  const target = NodePath.join(getManagedWorktreeBaseDir(root), `feature-${thread.id.slice(0, 8)}`);
  return { root, runtime, threads, workspace, thread, gitWorktrees, service, target };
}

describe("ProjectWorktreeService Effect provisioning", () => {
  it("removes an acquired checkout and its branch when interrupted before write admission", async () => {
    const f = await fixture();
    const exit = await runWithLayer(Effect.gen(function* () {
      const acquired = Promise.withResolvers<void>();
      const service = new ProjectWorktreeService(f.threads, new WorkspaceRepo(f.runtime.reader, f.runtime.writer), f.runtime.writer, {
        createWorktree: async (...args) => {
          const info = await f.gitWorktrees.createWorktree(...args);
          acquired.resolve();
          return info;
        },
        removeWorktree: (...args) => f.gitWorktrees.removeWorktree(...args),
      }, { decide: () => Promise.reject(new Error("Unexpected cleanup policy call")) });
      const provisioning = yield* Effect.forkChild(service.provisionThreadWorktreeEffect(f.thread, f.workspace.id, "feature"));
      yield* Effect.promise(() => acquired.promise);
      expect(NodeFS.existsSync(f.target)).toBe(true);
      expect(f.threads.findById(f.thread.id)?.worktree_path).toBeNull();
      yield* Fiber.interrupt(provisioning);
      return yield* Fiber.await(provisioning);
    }), Layer.empty);

    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(NodeFS.existsSync(f.target)).toBe(false);
    expect(git(f.root, "branch", "--list", "feature")).toBe("");
    expect(git(f.root, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "))).toHaveLength(1);
    expect(f.threads.findById(f.thread.id)?.worktree_path).toBeNull();
  });

  it("rolls back a rejected persist and rethrows the original error object", async () => {
    const f = await fixture();
    const original = Object.assign(new TypeError("worktree persistence denied"), { code: "EACCES" });
    vi.spyOn(f.runtime.writer, "execute").mockRejectedValue(original);

    await expect(f.service.provisionThreadWorktree(f.thread, f.workspace.id, "feature")).rejects.toBe(original);

    expect(NodeFS.existsSync(f.target)).toBe(false);
    expect(git(f.root, "branch", "--list", "feature")).toBe("");
    expect(f.threads.findById(f.thread.id)?.worktree_path).toBeNull();
  });

  it("retains a committed checkout when the writer acknowledgement is lost", async () => {
    const f = await fixture();
    const execute = f.runtime.writer.execute.bind(f.runtime.writer);
    const original = new DatabaseWriteOutcomeUnknown("writer acknowledgement lost");
    vi.spyOn(f.runtime.writer, "execute").mockImplementation(async (...args) => {
      await execute(...args);
      throw original;
    });

    await expect(f.service.provisionThreadWorktree(f.thread, f.workspace.id, "feature")).rejects.toBe(original);

    expect(NodeFS.existsSync(f.target)).toBe(true);
    expect(f.threads.findById(f.thread.id)?.worktree_path).toBe(f.target);
    expect(git(f.target, "branch", "--show-current")).toBe("feature");
  });

  it("settles an admitted write before honoring interruption and preserves its committed checkout", async () => {
    const f = await fixture();
    const admitted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const execute = f.runtime.writer.execute.bind(f.runtime.writer);
    vi.spyOn(f.runtime.writer, "execute").mockImplementation(async (...args) => {
      admitted.resolve();
      await release.promise;
      return execute(...args);
    });
    const exit = await runWithLayer(Effect.gen(function* () {
      const provisioning = yield* Effect.forkChild(f.service.provisionThreadWorktreeEffect(f.thread, f.workspace.id, "feature"));
      yield* Effect.promise(() => admitted.promise);
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(provisioning));
      yield* Effect.yieldNow;
      release.resolve();
      yield* Fiber.join(interrupting);
      return yield* Fiber.await(provisioning);
    }), Layer.empty);

    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(NodeFS.existsSync(f.target)).toBe(true);
    expect(f.threads.findById(f.thread.id)?.worktree_path).toBe(f.target);
  });

  it("publishes the delegated worktree only after the committed path is readable", async () => {
    const f = await fixture();
    const paths: (string | null | undefined)[] = [];
    vi.spyOn(push, "broadcast").mockImplementation((channel, payload) => {
      if (channel !== "thread.worktreeChanged") return;
      expect(payload).toEqual({ threadId: f.thread.id, worktreePath: f.target });
      paths.push(f.threads.findById(f.thread.id)?.worktree_path);
    });

    const committed = await f.service.provisionWorktree(f.thread.id, f.workspace.id, { baseRef: "main", branchName: "feature" });

    expect(committed.worktree_path).toBe(f.target);
    expect(committed.warnings).toBeUndefined();
    expect(paths).toEqual([f.target]);
    expect(git(f.target, "branch", "--show-current")).toBe("feature");
  });
});
