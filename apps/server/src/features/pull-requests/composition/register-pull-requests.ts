import type { BoundaryRunner } from "@mcode/shared/effect";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import { GithubRemote, githubRemoteRunner } from "../github/github-direct-runner.js";
import { GithubRemoteLive as RemoteLive } from "../github/github-direct-runner.js";
import { Layer } from "effect";
import { PullRequestQueryScopeLive, type PullRequestQueryScope } from "../queries/pull-request-query-scope.js";
import { PullRequestMutationScopeLive, type PullRequestMutationScope } from "../mutations/pull-request-mutation-scope.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { GitRepositoryService } from "../../projects/git/git-repository-service.js";
import { PullRequestWorkflowScopeLive, type PullRequestWorkflowScope } from "../pull-request-workflow-scope.js";
import { GitComparisonService } from "../../projects/git/git-comparison-service.js";
import { GitWorktreeService } from "../../projects/git/git-worktree-service.js";
import { MessageRepo } from "../../agents/conversation/persistence/message-repo.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { UtilityCompletionService } from "../../../shared/completion/utility-completion-service.js";
import { PullRequestReviewLinkRepo } from "../reviews/persistence/pull-request-review-link-repo.js";
import { AgentService } from "../../agents/orchestration/agent-service.js";
import { SettingsService } from "../../settings/settings-service.js";
import { ProviderAvailabilityService } from "../../providers/availability/provider-availability-service.js";
import { ThreadStartupService } from "../../thread-startup/thread-startup-service.js";
import { PullRequestLinkService } from "../links/pull-request-link-service.js";
import type { PullRequestLinkFunnel } from "../links/pull-request-link-funnel.js";
import type { PullRequestWatchService } from "../status/pull-request-watch-service.js";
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

/** Build the shared GitHub facade and pull-request query and mutation services. */
export function createPullRequestServices(dependencies: {
  workspaces: Pick<WorkspaceRepo, "findById">;
  hostRuntime: HostRuntime;
  gitRepository: GitRepositoryService;
  runner: BoundaryRunner<PullRequestQueryScope | PullRequestMutationScope>;
  githubRemote?: typeof GithubRemote.Service;
}) {
  const { runner, githubRemote: remote } = dependencies;
  const githubPullRequestClient = new GithubPullRequestClient(remote ? githubRemoteRunner(remote, runner) : undefined);
  const queryOptions = remote ? { runner } : {};
  const pullRequestService = new PullRequestService(githubPullRequestClient, queryOptions);
  const githubService = new GithubService(dependencies.workspaces, dependencies.hostRuntime, dependencies.gitRepository, githubPullRequestClient);
  if (remote) githubService.useRemote(remote, runner);
  return {
    githubPullRequestClient,
    githubService,
    pullRequestService,
    pullRequestCandidateService: new PullRequestCandidateService(githubPullRequestClient, queryOptions),
    pullRequestMutationService: new PullRequestMutationService(githubPullRequestClient, pullRequestService, remote ? { runner } : {}),
  };
}

/** Break the bootstrap cycle with only the link and watch operations needed by callers. */
export function createPullRequestLinkCallbacks() {
  let funnel: Pick<PullRequestLinkFunnel, "link" | "unlink"> | undefined;
  let watches: Pick<PullRequestWatchService, "watch" | "unwatch"> | undefined;
  const links: Pick<PullRequestLinkFunnel, "link" | "unlink"> = {
    link: (...args) => {
      if (!funnel) throw new Error("Pull request link funnel is not bound");
      return funnel.link(...args);
    },
    unlink: (...args) => {
      if (!funnel) throw new Error("Pull request link funnel is not bound");
      return funnel.unlink(...args);
    },
  };
  const watch: Pick<PullRequestWatchService, "watch" | "unwatch"> = {
    watch: (...args) => {
      if (!watches) throw new Error("Pull request watch service is not bound");
      return watches.watch(...args);
    },
    unwatch: (...args) => {
      if (!watches) throw new Error("Pull request watch service is not bound");
      return watches.unwatch(...args);
    },
  };
  return {
    links, watch,
    bind(target: Pick<PullRequestLinkFunnel, "link" | "unlink">, targetWatches: Pick<PullRequestWatchService, "watch" | "unwatch">) {
      funnel = target;
      watches = targetWatches;
    },
  };
}

/** The narrow bootstrap binding for pull-request link and watch operations. */
export type PullRequestLinkCallbacks = ReturnType<typeof createPullRequestLinkCallbacks>;

/** Build passive pull-request workflows after their provider and utility inputs are ready. */
export function createPullRequestWorkflowServices(dependencies: {
  workspaces: WorkspaceRepo;
  threads: ThreadRepo;
  messages: MessageRepo;
  gitComparison: GitComparisonService;
  gitRepository: GitRepositoryService;
  gitWorktrees: GitWorktreeService;
  reviewGit: ConstructorParameters<typeof ReviewWorktreeService>[3];
  reviewLinks: PullRequestReviewLinkRepo;
  queries: Pick<PullRequestService, "loadReviewTaskSource">;
  github: ConstructorParameters<typeof PullRequestLinkService>[3];
  agents: Pick<AgentService, "sendMessage">;
  settings: Pick<SettingsService, "get">;
  availability: Pick<ProviderAvailabilityService, "assertUsable">;
  startups: ThreadStartupService;
  utility: Pick<UtilityCompletionService, "complete">;
  runner: BoundaryRunner<PullRequestWorkflowScope>;
  callbacks: PullRequestLinkCallbacks;
}) {
  const d = dependencies;
  return {
    reviewWorktrees: new ReviewWorktreeService(d.workspaces, d.threads, d.reviewLinks, d.reviewGit,
      d.gitRepository, d.queries, d.agents, d.settings, d.availability, d.startups, d.runner),
    drafts: new PrDraftService(d.gitComparison, d.gitRepository, d.gitWorktrees, d.messages,
      d.workspaces, d.threads, d.utility, d.runner),
    links: new PullRequestLinkService(d.threads, d.workspaces, d.gitRepository, d.github, d.callbacks.links, d.callbacks.watch),
  };
}

