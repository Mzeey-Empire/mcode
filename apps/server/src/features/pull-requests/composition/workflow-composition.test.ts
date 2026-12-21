import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import { createPullRequestLinkCallbacks, createPullRequestWorkflowServices } from "./register-pull-requests.js";
import { createProjectGitServices } from "../../projects/composition/project-git-services.js";
import { WorktreeDirectoryRemover } from "../../projects/worktrees/worktree-directory-remover.js";
import { MessageRepo } from "../../agents/conversation/persistence/message-repo.js";
import { agentStorageTestWriter, closeAgentStorageTestDatabases, openAgentStorageTestDatabase } from "../../agents/__tests__/agent-storage-fixture.js";
import { ThreadStartupService } from "../../thread-startup/thread-startup-service.js";
import { ThreadStartupRepo } from "../../thread-startup/persistence/thread-startup-repo.js";
import { createPullRequestRepositories } from "./register-pull-request-repositories.js";
import { PullRequestLinkFunnel } from "../links/pull-request-link-funnel.js";
import { PullRequestWatchService } from "../status/pull-request-watch-service.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { PullRequestWorkflowScopeLive, type PullRequestWorkflowScope } from "../pull-request-workflow-scope.js";

const runner: BoundaryRunner<PullRequestWorkflowScope> = {
  run: (effect) => runBoundary(Effect.provide(effect, PullRequestWorkflowScopeLive)),
  start: (effect) => startBoundary(Effect.provide(effect, PullRequestWorkflowScopeLive)),
};

function dependencies() {
  const db = openAgentStorageTestDatabase();
  const writer = agentStorageTestWriter(db);
  return { db, writer, workspaces: new WorkspaceRepo(db, writer), threads: new ThreadRepo(db, writer) };
}

describe("pull request workflow composition", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeAgentStorageTestDatabases();
  });

  it("builds without metadata and shares feature-owned repositories across workflows", async () => {
    const { db, writer, workspaces, threads } = dependencies();

    const repositories = createPullRequestRepositories({ db, writer });
    const git = createProjectGitServices({
      workspaces,
      git: { exec: async (args) => {
        expect(args.slice(0, 2)).toEqual(["-C", "/fixture"]);
        if (args.includes("rev-parse")) return { stdout: "feature\n", stderr: "" };
        if (args.includes("log") || args.includes("diff")) return { stdout: "", stderr: "" };
        if (args.includes("get-url")) return { stdout: "https://github.com/owner/repo.git\n", stderr: "" };
        throw new Error(`Unexpected git operation: ${args.join(" ")}`);
      } },
      host: { platform: "win32", architecture: "x64", nodeAbi: "127" },
      remover: new WorktreeDirectoryRemover({
        spawn: () => { throw new Error("Unexpected removal subprocess"); },
      }),
    });
    const callbacks = createPullRequestLinkCallbacks();
    const built = createPullRequestWorkflowServices({
      workspaces, threads, messages: new MessageRepo(db, writer),
      gitComparison: git.comparison, gitRepository: git.repository,
      gitWorktrees: git.worktrees, reviewGit: git.reviews,
      reviewLinks: repositories.reviewLinks,
      queries: { loadReviewTaskSource: async () => { throw new Error("Unexpected GitHub query"); } },
      github: { getExactPullRequestTarget: async () => { throw new Error("Unexpected GitHub request"); } },
      agents: { sendMessage: async () => { throw new Error("Unexpected agent turn"); } },
      availability: { assertUsable: () => { throw new Error("Unexpected provider lookup"); } },
      utility: { complete: async () => { throw new Error("Unexpected utility completion"); } },
      settings: { get: getDefaultSettings },
      startups: new ThreadStartupService(new ThreadStartupRepo(db, writer), writer),
      runner, callbacks,
    });
    expect(repositories.reviewLinkStore.findByPrimaryThreadId("missing")).toBeNull();
    expect(repositories.reviewLinks.findByPrimaryThreadId("missing")).toBeNull();
    expect(() => built.links.list("missing")).toThrow();
    const workspace = await workspaces.create("Composition", "/fixture");
    const thread = await threads.create(workspace.id, "Review", "direct", "feature");
    expect((await built.drafts.generateDraft(workspace.id, thread.id, "main")).title).toBe("Untitled PR");
    const funnel = new PullRequestLinkFunnel(writer, () => undefined, () => undefined, runner);
    callbacks.bind(funnel, { watch: async () => ({ outcome: "watching" }), unwatch: async () => ({ outcome: "wasWatching" }) });
    try {
      await callbacks.links.link(thread.id, { number: 42, url: "https://github.com/owner/repo/pull/42", title: "Feature", state: "open" }, "manual");
      expect(built.links.list(thread.id).map((link) => link.number)).toEqual([42]);
      expect(await built.links.link(thread.id, "https://github.com/other/repo/pull/43", "manual")).toEqual({ outcome: "otherRepository", reason: "PR must belong to the workspace repository (owner/repo)." });
      const review = await repositories.reviewLinks.insert({
        worktreeId: "52ad363d-a16f-40fa-9f95-009874e5f4db", provider: "github", repositoryNodeId: "R_repo", pullRequestNumber: 42,
        pullRequestUrl: "https://github.com/owner/repo/pull/42", pullRequestState: "open", workspaceId: workspace.id,
        worktreePath: "/fixture", worktreeManaged: false, headRepositoryNodeId: "R_repo", headRepositoryOwner: "owner", headRepositoryName: "repo",
        headRef: "feature", headOid: "a".repeat(40), localBranch: "feature", pushRemote: "origin", pushRef: "feature", primaryThreadId: thread.id,
      });
      expect(repositories.reviewLinkStore.findByPrimaryThreadId(thread.id)).toEqual(review);
      expect(built.reviewWorktrees.getReviewLink(thread.id)).toMatchObject({ threadId: thread.id, identity: { number: 42 }, pullRequestState: "open" });
      await repositories.reviewLinks.updateRemoteState(review, { pullRequestUrl: review.pullRequestUrl, pullRequestState: "closed" });
      expect(built.reviewWorktrees.getReviewLink(thread.id)).toMatchObject({ pullRequestState: "closed" });
      await repositories.reviewLinks.clearPrimaryThreadByThreadId(thread.id);
      expect(built.reviewWorktrees.getReviewLink(thread.id)).toBeNull();
      await built.links.unlink(thread.id, { number: 42 });
      expect(threads.findById(thread.id)?.pull_requests).toEqual([]);
    } finally {
      await funnel.dispose();
    }
  });

  it("fails before binding every late operation and dispatches each to the real link or watch owner", async () => {
    const callbacks = createPullRequestLinkCallbacks();
    const observation = { number: 42, url: "https://github.com/owner/repo/pull/42", title: "Feature", state: "open" } as const;
    expect(() => callbacks.links.link("missing", observation, "manual")).toThrow();
    expect(() => callbacks.links.unlink("missing", 42)).toThrow();
    expect(() => callbacks.watch.watch("missing", { number: 42 })).toThrow();
    expect(() => callbacks.watch.unwatch("missing", { number: 42 })).toThrow();

    const { db, writer, threads, workspaces } = dependencies();
    const workspace = await workspaces.create("PR composition", "/fixture");
    const thread = await threads.create(workspace.id, "Review", "direct", "main");
    const funnel = new PullRequestLinkFunnel(writer, () => undefined, () => undefined, runner);
    const offline = new Error("GitHub offline");
    let githubAvailable = false;
    const watches = new PullRequestWatchService(db, writer, {
      getWatchObservation: async () => {
        if (!githubAvailable) throw offline;
        return { state: "open", head: "abc123", conflicted: false, viewer: "reviewer", checks: "pending",
          checkFingerprint: "pending", failedNames: [], remarks: [] };
      },
    }, funnel);
    callbacks.bind(funnel, watches);

    expect(await callbacks.links.link(thread.id, observation, "manual")).toMatchObject({ outcome: "linked" });
    expect(threads.findById(thread.id)?.pull_requests.map((pr) => pr.number)).toEqual([42]);
    await expect(callbacks.watch.watch(thread.id, { number: 42 })).rejects.toBe(offline);
    githubAvailable = true;
    expect(await callbacks.watch.watch(thread.id, { number: 42 })).toEqual({ outcome: "watching" });
    expect(await callbacks.watch.unwatch(thread.id, { number: 42 })).toEqual({ outcome: "wasWatching" });
    expect(await callbacks.watch.watch(thread.id, { number: 42 })).toEqual({ outcome: "watching" });
    await callbacks.links.unlink(thread.id, 42);
    expect(threads.findById(thread.id)?.pull_requests).toEqual([]);
    await funnel.dispose();
  });
});
