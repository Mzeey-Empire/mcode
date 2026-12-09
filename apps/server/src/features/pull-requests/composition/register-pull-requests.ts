import { instanceCachingFactory, Lifecycle, type DependencyContainer } from "tsyringe";
import type { BoundaryRunner } from "@mcode/shared/effect";
import { GithubRemote, githubRemoteRunner } from "../github/github-direct-runner.js";
import { GithubRemoteLive as RemoteLive } from "../github/github-direct-runner.js";
import { Layer } from "effect";
import { PullRequestQueryScopeLive, type PullRequestQueryScope } from "../queries/pull-request-query-scope.js";
import { PullRequestMutationScopeLive, type PullRequestMutationScope } from "../mutations/pull-request-mutation-scope.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { GitRepositoryService } from "../../projects/git/git-repository-service.js";
import { PullRequestWorkflowScopeLive } from "../pull-request-workflow-scope.js";
export { GithubRemote } from "../github/github-direct-runner.js";

/** Acquire pull-request owners together in the server runtime. */
export const GithubRemoteLive = Layer.mergeAll(RemoteLive, PullRequestQueryScopeLive, PullRequestMutationScopeLive, PullRequestWorkflowScopeLive);

import {
  GithubPullRequestClient,
  GithubService,
  PrDraftService,
  PullRequestCandidateService,
  PullRequestMutationService,
  PullRequestService,
  ReviewWorktreeService,
} from "../index.js";

/** Register the GitHub client, pull-request services, and review worktree service. */
export function registerPullRequestServices(container: DependencyContainer, services?: { githubRemote?: typeof GithubRemote.Service }): void {
  const remote = services?.githubRemote;
  const runner = container.resolve<BoundaryRunner<PullRequestQueryScope | PullRequestMutationScope>>("EffectRunner");
  container.register(
    GithubService,
    { useFactory: instanceCachingFactory((c) => {
      const service = new GithubService(c.resolve(WorkspaceRepo), c.resolve("HostRuntime"), c.resolve(GitRepositoryService), c.resolve(GithubPullRequestClient));
      if (remote) service.useRemote(remote, runner);
      return service;
    }) },
  );
  const githubPullRequestClient = new GithubPullRequestClient(remote ? githubRemoteRunner(remote, runner) : undefined);
  const queryOptions = remote ? { runner } : {};
  const pullRequestService = new PullRequestService(githubPullRequestClient, queryOptions);
  container.registerInstance(GithubPullRequestClient, githubPullRequestClient);
  container.registerInstance(PullRequestService, pullRequestService);
  container.registerInstance(PullRequestCandidateService, new PullRequestCandidateService(githubPullRequestClient, queryOptions));
  container.registerInstance(
    PullRequestMutationService,
    new PullRequestMutationService(githubPullRequestClient, pullRequestService, remote ? { runner } : {}),
  );
  container.register(
    ReviewWorktreeService,
    { useClass: ReviewWorktreeService },
    { lifecycle: Lifecycle.Singleton },
  );
}

/** Register pull-request draft generation after provider availability is ready. */
export function registerPullRequestDraftService(container: DependencyContainer): void {
  container.register(
    PrDraftService,
    { useClass: PrDraftService },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register("PrDraftService", {
    useFactory: (c) => c.resolve(PrDraftService),
  });
}
