import { SettingsSchema } from "@mcode/contracts/models/settings";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import type { ChecksStatus } from "@mcode/contracts/github";
import type * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GithubService } from "../../pull-requests/github/github-service.js";
import { GithubPullRequestClient } from "../../pull-requests/github/github-pull-request-client.js";
import { CiWatcherService } from "../../pull-requests/status/ci-watcher.js";
import { ModelCacheService } from "../../providers/models/model-cache-service.js";
import { ModelCacheRepo } from "../../providers/models/persistence/model-cache-repo.js";
import { ModelSightingsRepo } from "../../providers/status/model-sightings-repo.js";
import { UtilityCompletionService } from "../../../shared/completion/utility-completion-service.js";
import { nativeProviderFixture } from "../../agents/orchestration/__tests__/native-provider-fixture.js";
import { ReviewWorktreeService } from "../../pull-requests/reviews/review-worktree-service.js";
import { PullRequestReviewLinkRepo } from "../../pull-requests/reviews/persistence/pull-request-review-link-repo.js";
import { HandoffCheckoutService } from "../../handoff/checkout/handoff-checkout-service.js";
import { ThreadStartupService } from "../../thread-startup/thread-startup-service.js";
import { ThreadStartupRepo } from "../../thread-startup/persistence/thread-startup-repo.js";
import type { GitPushService } from "../git/git-push-service.js";
import { createProjectGitWorkflows } from "./project-git-services.js";
import { createServerProjects } from "../../../application/composition/server-projects.js";
import { projectCompositionTestFixture } from "./project-composition-test-support.js";

const { watch, spawn } = vi.hoisted(() => ({
  watch: vi.fn<typeof NodeFS.watch>(() => { throw new Error("Unexpected filesystem watcher"); }),
  spawn: vi.fn<typeof NodeChildProcess.spawn>(() => { throw new Error("Unexpected child process"); }),
}));

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof NodeFS>("node:fs");
  return { ...actual, watch };
});

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof NodeChildProcess>("node:child_process");
  return { ...actual, spawn };
});

describe("project Git construction", () => {
  let fixture: Awaited<ReturnType<typeof projectCompositionTestFixture>>;
  let directory: string;

  beforeEach(async () => {
    fixture = await projectCompositionTestFixture();
    directory = NodePath.dirname(fixture.persistence.database.filename);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function compose() {
    const { persistence, inputs, repositories } = fixture;
    const projects = createServerProjects(inputs);
    const services = projects.git;
    const git = inputs.git;
    const remover = projects.remover;
    const settings = { get: () => SettingsSchema().parse({}) };
    const availability = { assertUsable: async () => undefined };
    const providers = nativeProviderFixture({
      resolve: () => { throw new Error("Unexpected provider operation"); },
      resolveAll: () => [],
      shutdown: async () => undefined,
    });
    const completion = new UtilityCompletionService(settings, providers, availability, inputs.runner);
    const startups = new ThreadStartupService(new ThreadStartupRepo(inputs.db, inputs.writer), inputs.writer);
    const reviewWorktrees = new ReviewWorktreeService(
      inputs.workspaces, inputs.threads, new PullRequestReviewLinkRepo(inputs.db, inputs.writer),
      services.reviews, services.repository,
      { loadReviewTaskSource: () => { throw new Error("Unexpected review lookup"); } },
      { sendMessage: () => { throw new Error("Unexpected agent operation"); } },
      settings, availability, startups,
    );
    const handoff = new HandoffCheckoutService(inputs.threads, inputs.workspaces, services.repository, services.worktrees, inputs.runner);
    let models: ModelCacheService | undefined;
    const resolveModels = vi.fn(() => {
      if (!models) throw new Error("Model cache is not registered yet");
      return models;
    });
    let ciWatcher: CiWatcherService | undefined;
    const workflows = createProjectGitWorkflows({
      workspaces: inputs.workspaces, git, repository: services.repository,
      comparison: services.comparison, mutationLock: services.mutationLock, reviews: services.reviews,
      reviewWorktrees, threads: inputs.threads, commitRequests: repositories.projects.commitRequests,
      completion, models: { getCached: (providerId) => resolveModels().getCached(providerId) },
      handoff, runner: inputs.runner,
      ciWatcher: () => {
        if (!ciWatcher) throw new Error("CI watcher is not registered yet");
        return ciWatcher;
      },
    });
    const github = new GithubService(inputs.workspaces, hostRuntime, services.repository, new GithubPullRequestClient({
      run: async () => { throw new Error("Unexpected GitHub command"); },
    }));
    return {
      git, remover, resolveModels, services, workflows, projects, completion, github, persistence,
      useModels: (value: ModelCacheService) => { models = value; },
      useCiWatcher: (value: CiWatcherService) => { ciWatcher = value; },
    };
  }

  it("serves the exact Git instances built by project composition", () => {
    const { projects, services, workflows } = compose();
    const { watcher, pushes, commits, commitMessages } = workflows;
    expect(projects.git.repository).toBe(services.repository);
    expect(projects.git.comparison).toBe(services.comparison);
    expect(projects.git.worktrees).toBe(services.worktrees);
    expect(projects.git.reviews).toBe(services.reviews);
    expect(projects.git.mutationLock).toBe(services.mutationLock);
    expect(projects.git.safety).toBe(services.safety);
    expect(workflows.watcher).toBe(watcher);
    expect(workflows.pushes).toBe(pushes);
    expect(workflows.commits).toBe(commits);
    expect(workflows.commitMessages).toBe(commitMessages);
  });

  it("builds usable Git services without metadata, watchers, timers or removal processes", async () => {
    vi.useFakeTimers();
    watch.mockClear().mockImplementation(() => { throw new Error("Construction started a watcher"); });
    spawn.mockClear().mockImplementation(() => { throw new Error("Construction started a process"); });
    const { projects, git, remover, resolveModels, services, workflows } = compose();
    expect(watch).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(git.calls).toEqual([]);
    expect(resolveModels).not.toHaveBeenCalled();
    expect(projects.remover).toBe(remover);

    git.setResponse(["rev-parse", "--abbrev-ref", "HEAD"], { stdout: "feature/composed\n", stderr: "" });
    await expect(services.repository.getCurrentBranchAt("/fixture")).resolves.toBe("feature/composed");
    expect(workflows.pushes.captureDestination("workspace", null, "feature/composed"))
      .toEqual({ kind: "standard", remote: "origin", branch: "feature/composed" });
    expect(() => workflows.pushes.captureDestination("workspace", null, "../invalid"))
      .toThrow();
    workflows.watcher.dispose();
  });

  it("fails before model-cache registration and returns the real late cache's provider model name", async () => {
    const { git, workflows, completion, persistence, useModels } = compose();
    git.setResponse(["rev-parse", "--git-path", "index"], { stdout: "missing-index", stderr: "" });
    git.setResponse([
      "-c", "diff.autoRefreshIndex=false", "diff", "--find-renames", "HEAD", "--", ":(literal)a.ts",
    ], { stdout: "diff --git a/a.ts b/a.ts\n-old\n+new\n", stderr: "" });
    vi.spyOn(completion, "complete").mockResolvedValue({
      text: '{"subject":"fix: refresh checks","body":"Read the updated status."}',
      provider: "claude", model: "composition-model",
    });

    await expect(workflows.commitMessages.generate(directory, ["a.ts"])).rejects.toThrow();
    const repo = new ModelCacheRepo(persistence.reader, persistence.writer);
    await repo.upsert("claude", [{ id: "composition-model", name: "Claude catalog display name" }]);
    await repo.upsert("codex", [{ id: "composition-model", name: "Wrong provider display name" }]);
    const models = new ModelCacheService(repo, nativeProviderFixture({
      resolve: () => { throw new Error("Cached model lookup must not invoke a provider"); },
      resolveAll: () => [],
      shutdown: async () => undefined,
    }), new ModelSightingsRepo(persistence.reader, persistence.writer));
    useModels(models);
    try {
      await expect(workflows.commitMessages.generate(directory, ["a.ts"])).resolves.toEqual({
        status: "ok", subject: "fix: refresh checks", body: "Read the updated status.",
        model: { provider: "claude", id: "composition-model", name: "Claude catalog display name" },
      });
    } finally {
      await models.close();
    }
  });

  it("fails before CI registration and refreshes checks through the real late CI watcher after a push", async () => {
    const { workflows, github, useCiWatcher } = compose();
    const workspaces = fixture.inputs.workspaces;
    const threads = fixture.inputs.threads;
    const workspace = await workspaces.create("Git callbacks", "/fixture/callbacks");
    const thread = await threads.create(workspace.id, "Watched branch", "direct", "feature/composed");
    const request = {
      workspaceId: workspace.id, repoPath: workspace.path, sha: "a".repeat(40),
      destination: { kind: "standard", remote: "origin", branch: "feature/composed" },
    } satisfies Parameters<GitPushService["pushCommit"]>[0];

    await expect(workflows.pushes.pushCommit(request)).rejects.toThrow();
    const snapshots = vi.spyOn(github, "getPullRequestWatchSnapshots");
    const ci = new CiWatcherService(github, () => {});
    useCiWatcher(ci);
    vi.useFakeTimers();
    try {
      ci.watch(thread.id, 1, workspace.path, { repository: "owner/repo", linkVersion: "link-1" }, { skipInitialFetch: true });
      await workflows.pushes.pushCommit(request);
      expect(ci.checksForThread(thread.id)).toEqual([]);
      for (const [elapsed, aggregate] of [[3_000, "pending"], [5_000, "failing"], [12_000, "passing"]] as const) {
        const checks: ChecksStatus = { aggregate, runs: [], fetchedAt: Date.now() + elapsed };
        snapshots.mockResolvedValue([{
          threadId: thread.id, prNumber: 1, state: "open", title: "Watched PR",
          url: "https://github.com/owner/repo/pull/1", checks,
        }]);
        await vi.advanceTimersByTimeAsync(elapsed);
        expect(snapshots).toHaveBeenLastCalledWith([{
          threadId: thread.id, prNumber: 1, repoPath: workspace.path, repository: "owner/repo",
        }]);
        expect(ci.checksForThread(thread.id)).toEqual([{ prNumber: 1, linkVersion: "link-1", checks }]);
      }
    } finally {
      await ci.dispose();
    }
  });
});
