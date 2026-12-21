import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Layer } from "effect";
import type { PullRequestListRequest } from "@mcode/contracts/pull-requests";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { createPullRequestServices } from "./register-pull-requests.js";
import { GithubRemoteError, type GithubRemote } from "../github/github-direct-runner.js";
import { PullRequestQueryScopeLive, type PullRequestQueryScope } from "../queries/pull-request-query-scope.js";
import { PullRequestMutationScopeLive, type PullRequestMutationScope } from "../mutations/pull-request-mutation-scope.js";
import { GitRepositoryService } from "../../projects/git/git-repository-service.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { agentStorageTestWriter, closeAgentStorageTestDatabases, openAgentStorageTestDatabase } from "../../agents/__tests__/agent-storage-fixture.js";

const owners = Layer.mergeAll(PullRequestQueryScopeLive, PullRequestMutationScopeLive);
const runner: BoundaryRunner<PullRequestQueryScope | PullRequestMutationScope> = {
  run: (effect) => runBoundary(Effect.provide(effect, owners)),
  start: (effect) => startBoundary(Effect.provide(effect, owners)),
};

function dependencies() {
  const db = openAgentStorageTestDatabase();
  const workspaces = new WorkspaceRepo(db, agentStorageTestWriter(db));
  return {
    workspaces,
    hostRuntime: { platform: "win32", architecture: "x64", nodeAbi: "127" } as const,
    gitRepository: new GitRepositoryService(workspaces, {
      exec: async () => { throw new Error("Unexpected git subprocess"); },
    }),
    runner,
    githubRemote: {
      command: () => Effect.fail(new GithubRemoteError({ cause: new Error("Unexpected GitHub command") })),
      run: () => Effect.fail(new GithubRemoteError({ cause: new Error("Unexpected GitHub request") })),
      cancel: () => Effect.succeed(undefined),
      invalidatePullRequestCache: () => {},
    } satisfies typeof GithubRemote.Service,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await closeAgentStorageTestDatabases();
});

describe("pull request service composition", () => {
  it("shares GitHub transport, client capability discovery and mutation invalidation across consumers", async () => {
    const inputs = dependencies();
    const workspace = await inputs.workspaces.create("Composition", "/fixture");
    const identity = { provider: "github", repositoryNodeId: "R_repo", owner: "owner", repository: "repo", number: 42 } as const;
    const expected = { providerNodeId: "PR_node", state: "open", readiness: "ready", baseOid: "b".repeat(40), headOid: "a".repeat(40) } as const;
    let versionReads = 0;
    const remote: typeof GithubRemote.Service = {
      ...inputs.githubRemote,
      run: (args, options) => {
        if (args[0] === "--version") {
          versionReads += 1;
          return Effect.succeed({ stdout: "gh version 2.90.0", stderr: "" });
        }
        if (args.includes("user")) return Effect.succeed({ stdout: JSON.stringify({ node_id: "U_viewer", login: "viewer", avatar_url: null, html_url: "https://github.com/viewer" }), stderr: "" });
        const query = options.stdin ?? args.join(" ");
        const data = query.includes("PullRequestMutationPreflight") ? {
          viewer: { id: "U_viewer" },
          repositoryNode: { id: "R_repo", name: "repo", owner: { login: "owner" }, viewerPermission: "WRITE",
            mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: false, autoMergeAllowed: false,
            pullRequest: { id: "PR_node", number: 42, state: "OPEN", isDraft: false,
              baseRefOid: expected.baseOid, headRefOid: expected.headOid, locked: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
              viewerCanUpdate: true, viewerCanClose: true, viewerCanReopen: true, viewerCanMergeAsAdmin: false,
              viewerCanEnableAutoMerge: false, viewerCanDisableAutoMerge: false, isMergeQueueEnabled: false, viewerDidAuthor: false } },
          replyNodes: [],
        } : query.includes("ClosePullRequest") ? {
          closePullRequest: { pullRequest: { id: "PR_node", state: "CLOSED", isDraft: false } },
        } : query.includes("PullRequestLabelCandidates") ? {
          repositoryNode: { id: "R_repo", labels: { nodes: [] } },
        } : query.includes("pullRequests") ? {
          repository: { pullRequests: { nodes: [], totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null } } },
        } : undefined;
        if (!data) return Effect.fail(new GithubRemoteError({ cause: new Error("Unexpected GitHub request") }));
        return Effect.succeed({ stdout: JSON.stringify({ data }), stderr: "" });
      },
    };
    const built = createPullRequestServices({ ...inputs, githubRemote: remote });
    try {
      expect((await built.githubPullRequestClient.getViewer(new AbortController().signal)).actor.login).toBe("viewer");
      expect(await built.githubService.listPullRequestTargets({ workspaceId: workspace.id, repository: "owner/repo" })).toEqual({ ok: true, items: [], total: 0, nextCursor: null });
      expect(await built.pullRequestService.capabilities({ operationId: "capabilities", provider: "github" })).toMatchObject({ ok: true, viewer: { login: "viewer" } });
      expect(await built.pullRequestCandidateService.labelCandidates({ identity })).toMatchObject({ ok: true, labels: [] });
      const request: PullRequestListRequest = { operationId: "inbox", provider: "github", relationships: [], states: ["open"], limit: 10 };
      const before = await built.pullRequestService.list(request);
      expect(before).toMatchObject({ ok: true, items: [] });
      expect(await built.pullRequestService.list(request)).toEqual(before);
      expect(await built.pullRequestMutationService.close({ identity, expected, idempotencyKey: "close-composition" })).toMatchObject({ ok: true, effect: "close", state: "closed" });
      const after = await built.pullRequestService.list(request);
      expect(after).toMatchObject({ ok: true, items: [] });
      if (!before.ok || !after.ok) throw new Error("Expected successful inbox reads");
      expect(after.snapshotVersion).not.toBe(before.snapshotVersion);
      expect(versionReads).toBe(1);
    } finally {
      await built.pullRequestMutationService.dispose();
    }
  });

  it("constructs without reflection metadata and binds the supplied GitHub transport", async () => {
    const inputs = dependencies();
    const remote: typeof GithubRemote.Service = {
      command: () => Effect.succeed({ stdout: JSON.stringify({ number: 42, title: "Feature", url: "https://github.com/o/r/pull/42", state: "OPEN", isDraft: true }), stderr: "" }),
      run: () => Effect.fail(new GithubRemoteError({ cause: new Error("Unexpected GitHub API request") })),
      cancel: () => Effect.succeed(undefined),
      invalidatePullRequestCache: () => {},
    };
    const built = createPullRequestServices({ ...inputs, githubRemote: remote });

    expect(await built.githubService.getBranchPr("feature", "/repo")).toEqual({
      number: 42, title: "Feature", url: "https://github.com/o/r/pull/42", state: "draft",
    });
  });

  it("preserves an unavailable branch result when the supplied transport fails", async () => {
    const failure = () => Effect.fail(new GithubRemoteError({ cause: new Error("GitHub unavailable") }));
    const built = createPullRequestServices({
      ...dependencies(),
      githubRemote: {
        command: failure,
        run: failure,
        cancel: () => Effect.succeed(undefined),
        invalidatePullRequestCache: () => {},
      },
    });

    expect(await built.githubService.getBranchPr("feature", "/repo")).toBeNull();
  });
});
