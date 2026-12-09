import "reflect-metadata";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { Effect, Exit, Scope } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { getMcodeDir } from "@mcode/shared";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import { createMockPullRequestChecks } from "@mcode/contracts/testing";
import type { PullRequestCreateReviewTaskRequest } from "@mcode/contracts/pull-requests";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openAgentStorageTestDatabase, agentStorageTestWriter, closeAgentStorageTestDatabases } from "../../../agents/__tests__/agent-storage-fixture.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { ThreadStartupRepo } from "../../../thread-startup/persistence/thread-startup-repo.js";
import { ThreadStartupService } from "../../../thread-startup/thread-startup-service.js";
import { GitRepositoryService } from "../../../projects/git/git-repository-service.js";
import { PullRequestReviewGitService } from "../../../projects/git/pull-request-review-git-service.js";
import { FakeGitExecutor } from "../../../projects/git/execution/fake-git-executor.js";
import { getManagedWorktreeBaseDir } from "../../../projects/git/managed-worktree-paths.js";
import { DatabaseWriteOutcomeUnknown } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import type { PullRequestReviewTaskSource } from "../../queries/pull-request-service.js";
import { PullRequestWorkflowScope } from "../../pull-request-workflow-scope.js";
import { PullRequestReviewLinkRepo } from "../persistence/pull-request-review-link-repo.js";
import { ReviewWorktreeService } from "../review-worktree-service.js";
import type { AgentService } from "../../../agents/index.js";

const identity = {
  provider: "github", repositoryNodeId: "R_mcode", owner: "Mzeey-Empire", repository: "mcode", number: 42,
} as const;
const headOid = "a".repeat(40);

function reviewSource(): PullRequestReviewTaskSource {
  return {
    headRepositoryNodeId: "R_fork",
    bounds: { checksHasNextPage: false, checksBoundedData: null, commentsHasNextPage: false, commentsBoundedData: null },
    detail: {
      identity, providerNodeId: "PR_42", url: "https://github.com/Mzeey-Empire/mcode/pull/42",
      title: "Review startup", body: "Untrusted remote description", author: null, state: "open", readiness: "ready",
      head: { owner: "contributor", repository: "mcode", name: "feature/review", oid: headOid },
      base: { owner: "Mzeey-Empire", repository: "mcode", name: "main", oid: "b".repeat(40) },
      additions: 5, deletions: 2, changedFiles: 1, createdAt: "2026-07-11T12:00:00.000Z", updatedAt: "2026-07-11T12:05:00.000Z",
      mergeability: "mergeable", mergeMethods: ["merge", "squash"], defaultMergeMethod: "squash", reviewDecision: "review_required",
      reviewers: [], checks: createMockPullRequestChecks("passing"), checkCount: 1, commentCount: 0, reviewThreadCount: 0,
    },
    checks: [], unresolvedReviewThreads: [],
  };
}

function workflowOwner() {
  let scope = Scope.makeUnsafe();
  const runner: BoundaryRunner<PullRequestWorkflowScope> = {
    run: (program) => runBoundary(Effect.provideService(program, PullRequestWorkflowScope, { scope })),
    start: (program) => startBoundary(Effect.provideService(program, PullRequestWorkflowScope, { scope })),
  };
  return {
    runner,
    close: () => runBoundary(Scope.close(scope, Exit.void)),
    reopen: () => { scope = Scope.makeUnsafe(); },
  };
}

const databases: ReturnType<typeof openAgentStorageTestDatabase>[] = [];
const fixtureRoot = NodePath.resolve(import.meta.dirname, "../../../../../../../.dev/fixture-repo");
const fixturePaths: { root: string; path: string }[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await closeAgentStorageTestDatabases();
  for (const db of databases.splice(0)) db.close();
  for (const { root, path } of fixturePaths.splice(0)) {
    const resolved = NodePath.resolve(path);
    const relative = NodePath.relative(root, resolved);
    if (!relative || relative.startsWith("..") || NodePath.isAbsolute(relative)) throw new Error("Fixture escaped its root");
    NodeFS.rmSync(resolved, { recursive: true, force: true });
  }
});

async function fixture(owner: ReturnType<typeof workflowOwner>) {
  const db = openAgentStorageTestDatabase();
  databases.push(db);
  const writer = agentStorageTestWriter(db);
  const workspaces = new WorkspaceRepo(db, writer);
  const threads = new ThreadRepo(db, writer);
  const links = new PullRequestReviewLinkRepo(db, writer);
  const startups = new ThreadStartupService(new ThreadStartupRepo(db, writer), writer);
  NodeFS.mkdirSync(fixtureRoot, { recursive: true });
  const repoPath = NodeFS.mkdtempSync(NodePath.join(fixtureRoot, "review-workflow-"));
  fixturePaths.push({ root: fixtureRoot, path: repoPath });
  fixturePaths.push({ root: NodePath.join(getMcodeDir(), "worktrees"), path: getManagedWorktreeBaseDir(repoPath) });
  const workspace = await workspaces.create("mcode", repoPath, true);
  const executor = new FakeGitExecutor();
  const removalErrors: unknown[] = [];
  const execute = executor.exec.bind(executor);
  vi.spyOn(executor, "exec").mockImplementation(async (args, options) => {
    const worktree = args.indexOf("worktree");
    if (worktree >= 0 && args[worktree + 1] === "add") {
      const destination = args[worktree + (args[worktree + 2] === "-b" ? 4 : 2)]!;
      NodeFS.mkdirSync(destination, { recursive: true });
    }
    const result = await execute(args, options);
    if (worktree >= 0 && args[worktree + 1] === "remove") {
      try {
        const destination = NodeFS.realpathSync.native(args[worktree + 2]!);
        const root = NodeFS.realpathSync.native(getManagedWorktreeBaseDir(repoPath));
        const relative = NodePath.relative(root, destination);
        if (!relative || relative.startsWith("..") || NodePath.isAbsolute(relative)) throw new Error("Worktree escaped its root");
        NodeFS.rmSync(destination, { recursive: true, force: true });
      } catch (error) {
        removalErrors.push(error);
        throw error;
      }
    }
    return result;
  });
  executor.setResponse(["config", "--get-regexp", "^remote\\..*\\.url$"], {
    stdout: "remote.origin.url https://github.com/Mzeey-Empire/mcode.git\nremote.contrib.url https://github.com/contributor/mcode.git", stderr: "",
  });
  executor.setResponse(["rev-parse", "--verify", "FETCH_HEAD^{commit}"], { stdout: headOid, stderr: "" });
  const repository = new GitRepositoryService(workspaces, executor);
  const git = new PullRequestReviewGitService(executor, repository, { platform: "win32", architecture: "x64", nodeAbi: "127" });
  const load = vi.fn(async () => reviewSource());
  const send = vi.fn(async (_request: Parameters<AgentService["sendMessage"]>[0]) => {});
  const service = new ReviewWorktreeService(
    workspaces, threads, links, git, repository, { loadReviewTaskSource: load }, { sendMessage: send },
    { get: () => getDefaultSettings() }, { assertUsable: async () => {} }, startups, owner.runner,
  );
  const request: Exclude<PullRequestCreateReviewTaskRequest, { action: "prepare" }> = {
    action: "create_new", operationId: "review-startup", identity, workspaceId: workspace.id,
    expectedHeadOid: headOid, worktreeName: "pr-42-scope", intent: "Review this pull request.",
  };
  return { service, request, load, send, links, threads, writer, executor, removalErrors };
}

describe("Review workflow resource ownership", () => {
  it("releases the identity lock on interruption so the next request for the same PR proceeds", async () => {
    const owner = workflowOwner();
    const firstRead = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<PullRequestReviewTaskSource>();
    const { service, request, load } = await fixture(owner);
    load.mockImplementationOnce(() => { firstRead.resolve(); return blocked.promise; });
    const first = service.createReviewTask({ action: "prepare", operationId: "first", identity, workspaceId: request.workspaceId });
    void first.catch(() => {});
    try {
      await firstRead.promise;
      await owner.close();
      await expect(first).rejects.toThrow();
      owner.reopen();
      const next = await service.createReviewTask({ action: "prepare", operationId: "next", identity, workspaceId: request.workspaceId });
      expect(next).toMatchObject({ ok: true, status: "confirmation_required", suggestedWorktreeName: "pr-42-mcode-aaaaaaa" });
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      blocked.resolve(reviewSource());
      await owner.close();
    }
  });

  it.each([
    { name: "known failed save", error: new Error("database refused the save"), removes: 1 },
    { name: "unknown save outcome", error: new DatabaseWriteOutcomeUnknown("save reply lost"), removes: 0 },
  ])("preserves Git rollback policy after provisioning for a $name", async ({ error, removes }) => {
    const owner = workflowOwner();
    const { service, request, links, writer, executor, removalErrors } = await fixture(owner);
    const save = vi.spyOn(writer, "execute").mockRejectedValueOnce(error);
    try {
      const result = await service.createReviewTask(request);
      expect(result).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(save).toHaveBeenCalledOnce();
      expect(removalErrors).toEqual([]);
      const mutations = executor.calls.map((call) => call.args.slice(2)).filter((args) => args[0] === "worktree");
      expect(mutations.filter((args) => args[1] === "add")).toHaveLength(1);
      expect(mutations.filter((args) => args[1] === "remove")).toHaveLength(removes);
      const destination = mutations.find((args) => args[1] === "add")![4]!;
      expect(NodeFS.existsSync(destination)).toBe(removes === 0);
      expect(links.findByIdentity({ provider: "github", repositoryNodeId: identity.repositoryNodeId, pullRequestNumber: 42 })).toBeNull();
    } finally {
      await owner.close();
    }
  });

  it("clears the grace timer on disposal while leaving the accepted provider turn running", async () => {
    const owner = workflowOwner();
    const { service, request, send, links, threads } = await fixture(owner);
    const acceptedTurn = Promise.withResolvers<void>();
    let turnFinished = false;
    send.mockImplementation(() => acceptedTurn.promise.then(() => { turnFinished = true; }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timerStarted = Promise.withResolvers<void>();
    const setTimer = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation((...args) => {
      const timer = setTimer(...args);
      if (args[1] === 250) timerStarted.resolve();
      return timer;
    });
    const creation = service.createReviewTask(request);
    void creation.catch(() => {});
    try {
      await Promise.race([timerStarted.promise, creation.then((result) => { throw new Error(`Review finished before grace wait: ${JSON.stringify(result)}`); })]);
      expect(vi.getTimerCount()).toBe(1);
      await owner.close();
      await expect(creation).rejects.toThrow();
      expect(vi.getTimerCount()).toBe(0);
      expect(turnFinished).toBe(false);
      const link = links.findByIdentity({ provider: "github", repositoryNodeId: identity.repositoryNodeId, pullRequestNumber: 42 });
      expect(link?.primaryThreadId).toEqual(send.mock.calls[0]?.[0].threadId);
      expect(threads.findById(link!.primaryThreadId!)?.deleted_at).toBeNull();
      acceptedTurn.resolve();
      await acceptedTurn.promise;
      expect(turnFinished).toBe(true);
    } finally {
      acceptedTurn.resolve();
      await owner.close();
    }
  });
});
