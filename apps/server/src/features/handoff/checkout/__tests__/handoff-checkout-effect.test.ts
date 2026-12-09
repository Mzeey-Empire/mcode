import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect, Exit, Fiber } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { openReadOnlyDatabase } from "../../../../runtime/persistence/sqlite/read-only-database.js";
import { createOwnedTestDatabase } from "../../../projects/testing/owned-test-database.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { FakeGitExecutor } from "../../../projects/git/execution/index.js";
import { GitRepositoryService } from "../../../projects/git/git-repository-service.js";
import { GitWorktreeService } from "../../../projects/git/git-worktree-service.js";
import { HandoffCheckoutService } from "../handoff-checkout-service.js";

describe("handoff checkout Effect boundaries", () => {
  let owned: ReturnType<typeof createOwnedTestDatabase>;
  let reader: ReturnType<typeof openReadOnlyDatabase>;
  let threads: ThreadRepo;
  let workspaces: WorkspaceRepo;
  let git: FakeGitExecutor;
  let service: HandoffCheckoutService;

  beforeEach(() => {
    owned = createOwnedTestDatabase();
    reader = openReadOnlyDatabase(owned.db.filename);
    threads = new ThreadRepo(reader, owned.writer);
    workspaces = new WorkspaceRepo(reader, owned.writer);
    git = new FakeGitExecutor();
    service = new HandoffCheckoutService(threads, workspaces,
      new GitRepositoryService(workspaces, git), new GitWorktreeService(workspaces, git, hostRuntime));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await owned.writer.barrier();
    reader.close(true);
    await owned.close();
  });

  it("preserves a branch creation error through the facade without changing checkout state", async () => {
    const workspace = await workspaces.create("fixture", "/tmp/handoff");
    const thread = await threads.create(workspace.id, "Detached", "worktree", "HEAD", true, "claude", undefined, "branchless", "main");
    await threads.updateWorktreePath(thread.id, "/tmp/handoff-wt");
    const before = threads.findById(thread.id);
    const original = new Error("Git refused branch creation");
    git.setResponse(["checkout", "-b", "feature"], original);

    await expect(service.createBranchForThread(workspace.id, thread.id, "feature")).rejects.toBe(original);

    expect(threads.findById(thread.id)).toEqual(before);
  });

  it("acknowledges an admitted checkout-state write before honoring interruption", async () => {
    const workspace = await workspaces.create("fixture", "/tmp/handoff");
    const thread = await threads.create(workspace.id, "Detached", "worktree", "HEAD", true, "claude", undefined, "branchless", "main");
    await threads.updateWorktreePath(thread.id, "/tmp/handoff-wt");
    const dispatched = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const execute = owned.writer.execute.bind(owned.writer);
    let acknowledged = false;
    vi.spyOn(owned.writer, "execute").mockImplementation(async (...args) => {
      const pending = execute(...args);
      dispatched.resolve();
      await release.promise;
      const result = await pending;
      acknowledged = true;
      return result;
    });

    const exit = await runBoundary(Effect.scoped(Effect.gen(function* () {
      const checkout = yield* Effect.forkChild(service.createBranchForThreadEffect(workspace.id, thread.id, "feature"));
      yield* Effect.promise(() => dispatched.promise);
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(checkout));
      yield* Effect.yieldNow;
      expect(acknowledged).toBe(false);
      expect(checkout.pollUnsafe()).toBeUndefined();
      release.resolve();
      yield* Fiber.join(interrupting);
      expect(acknowledged).toBe(true);
      return yield* Fiber.await(checkout);
    })));

    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(threads.findById(thread.id)).toMatchObject({ branch: "feature", checkout_state: "named", base_branch: "main" });
  });
});
