import type { BoundaryRunner } from "@mcode/shared/effect";
import type { Database } from "bun:sqlite";
import type { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";

import {
  ExternalThreadControlMcpRuntime,
  ExternalThreadControlPairingService,
  ThreadControlMutationReservationService,
  ThreadControlService,
} from "../index.js";
import { DelegatedTaskService } from "../delegation/delegated-task-service.js";
import { ThreadLaunchService } from "../launch/thread-launch-service.js";
import { ThreadStartupService } from "../../thread-startup/thread-startup-service.js";
import { ThreadStartupFetchDecisions } from "../../thread-startup/thread-startup-fetch-decisions.js";
import { WorkspaceEnvironmentService } from "../../projects/environment/workspace-environment-service.js";
import { GitWorktreeService } from "../../projects/git/git-worktree-service.js";
import { GitRepositoryService } from "../../projects/git/git-repository-service.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { AgentService } from "../../agents/orchestration/agent-service.js";
import { AgentTurnCommandPort } from "../../agents/orchestration/agent-turn-command-port.js";
import { CanonicalAgentBoundary } from "../../agents/canonical/canonical-agent-boundary.js";
import { TurnResumeScheduleStore } from "../../agents/recovery/turn-resume-schedule-store.js";
import { PlannedRestart } from "../../agents/recovery/planned-restart/index.js";
import { DelegationTargetResolver } from "../../agents/collaboration/delegation-target-resolver.js";
import { ApprovalService } from "../../agents/approvals/approval-service.js";
import { CompletionHolds } from "../lifecycle/completion-holds.js";
import type { CancelThreadStartupDeps } from "../../thread-startup/cancel-thread-startup.js";
import type { NativeProviderRegistry } from "../../providers/composition/provider-resources.js";
import type { WorktreeRepo } from "../../projects/persistence/worktree-repo.js";
import type { ProjectWorktreeService } from "../../projects/worktrees/project-worktree-service.js";
import type { ModelCacheService } from "../../providers/models/model-cache-service.js";
import type { SettingsService } from "../../settings/settings-service.js";
import type { ProviderAvailabilityService } from "../../providers/availability/provider-availability-service.js";
import type { AgentFeatureResources } from "../../agents/composition/agent-feature-effects.js";
import type { MessageRepo } from "../../agents/conversation/persistence/message-repo.js";

import type { createThreadRepositories } from "./register-thread-repositories.js";

/** Build thread-control values after database readiness, without reflection metadata. */
export function createThreadControlValues(dependencies: {
  database: Database;
  writer: ApplicationDatabaseWriter;
  runner: BoundaryRunner<never>;
}) {
  return {
    mutationReservations: new ThreadControlMutationReservationService(),
    pairings: new ExternalThreadControlPairingService(dependencies.database, dependencies.writer, dependencies.runner),
    completionHolds: new CompletionHolds(dependencies.runner),
  };
}

/** Bind only delegation's reverse calls after thread control has been constructed. */
export function createDelegationControl() {
  type Target = Pick<ThreadControlService, "threadStop" | "publishThreadApproval" | "cancelDelegationApproval">;
  let target: Target | undefined;
  const requireTarget = (): Target => {
    if (!target) throw new Error("Delegation thread control is not configured");
    return target;
  };
  return {
    bind(service: Target): void { target = service; },
    control: {
      threadStop: (...args: Parameters<Target["threadStop"]>) => requireTarget().threadStop(...args),
      publishThreadApproval: (...args: Parameters<Target["publishThreadApproval"]>) => requireTarget().publishThreadApproval(...args),
      cancelDelegationApproval: (...args: Parameters<Target["cancelDelegationApproval"]>) => requireTarget().cancelDelegationApproval(...args),
    } satisfies Target,
  };
}

/** Build the thread-control and delegation graph once from ready feature owners. */
export function createThreadControlServices(deps: {
  repositories: ReturnType<typeof createThreadRepositories>;
  values: ReturnType<typeof createThreadControlValues>;
  workspaces: WorkspaceRepo;
  worktrees: WorktreeRepo;
  gitWorktrees: GitWorktreeService;
  gitRepository: GitRepositoryService;
  projectWorktrees: ProjectWorktreeService;
  agents: Pick<AgentService, "sendMessage" | "stopSession" | "runtimeAccess">;
  settings: SettingsService;
  providers: Pick<typeof NativeProviderRegistry.Service, "resolve" | "resolveAll">;
  models: Pick<ModelCacheService, "getCached" | "listModels">;
  availability: Pick<ProviderAvailabilityService, "assertUsable">;
  resources: typeof AgentFeatureResources.Service;
  messages: MessageRepo;
  startups: ThreadStartupService;
  fetchDecisions: ThreadStartupFetchDecisions;
  environment: WorkspaceEnvironmentService;
  canonical: CanonicalAgentBoundary;
  resumes: TurnResumeScheduleStore;
  plannedRestart: PlannedRestart;
  approvals: Pick<ApprovalService, "publish" | "resolved" | "listPendingApprovals">;
  commands: AgentTurnCommandPort;
  runner: BoundaryRunner<never>;
}) {
  const repositories = deps.repositories;
  const targets = new DelegationTargetResolver(deps.providers, deps.models, deps.settings, deps.availability, deps.resources, deps.runner);
  const cancellation: CancelThreadStartupDeps = {
    threadStartupService: deps.startups,
    threadStartupFetchDecisions: deps.fetchDecisions,
    workspaceEnvironmentService: deps.environment,
    agentService: deps.agents,
  };
  const delegationControl = createDelegationControl();
  const delegatedTasks = new DelegatedTaskService({
    tasks: repositories.delegatedTasks, threads: repositories.threads, startups: deps.startups,
    workspaces: deps.workspaces, approvals: repositories.approvals, canonical: deps.canonical,
    resumes: deps.resumes, plannedRestart: deps.plannedRestart, targets, git: deps.gitWorktrees,
    control: delegationControl.control, approvalService: deps.approvals, cancellation, commands: deps.commands,
  }, deps.runner);
  const control = new ThreadControlService(
    deps.approvals, deps.workspaces, deps.worktrees, deps.gitWorktrees, deps.gitRepository,
    repositories.threads, deps.projectWorktrees, deps.agents, deps.settings, deps.providers,
    deps.models, repositories.approvals, repositories.audit, deps.messages, deps.values.mutationReservations,
    targets, delegatedTasks, deps.startups, cancellation,
  );
  delegationControl.bind(control);
  const launch = new ThreadLaunchService({
    threads: repositories.threads, workspaces: deps.workspaces, targets, repository: deps.gitRepository, commands: deps.commands,
  });
  return { control, delegatedTasks, launch, targets, cancellation };
}




/** Build the passive MCP runtime after thread control and pairings are ready. */
export function createExternalThreadControlRuntime(inputs: {
  control: ThreadControlService;
  pairings: ExternalThreadControlPairingService;
}): ExternalThreadControlMcpRuntime {
  return new ExternalThreadControlMcpRuntime(inputs.control, inputs.pairings);
}
