import { Lifecycle, instanceCachingFactory, type DependencyContainer } from "tsyringe";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import { broadcast } from "../../../application/transport/push.js";
import { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { TurnResumeScheduleStore } from "../recovery/turn-resume-schedule-store.js";
import { TurnRevertStore } from "../turns/persistence/turn-revert-store.js";
import { TurnResumeScheduler } from "../recovery/turn-resume-scheduler.js";
import { PlannedRestart } from "../recovery/planned-restart/index.js";
import { sendRecoveryAttempt } from "../transport/turn-message-dispatch.js";

import {
  ApprovalService,
  AgentService,
  CanonicalAgentBoundary,
  ParentAssistantTextCheckpointService,
  publishCanonicalAgentEvents,
  TurnRecoveryService,
} from "../index.js";
import { LegacyConversationMigration } from "../conversation/migrations/legacy-conversation-migration.js";
import { NarrativeStore } from "../conversation/narrative/narrative-store.js";
import { PlanQuestionService } from "../planning/plan-question-service.js";
import { TurnDiffService } from "../turns/turn-diff-service.js";
import { ProviderSwitchService } from "../turns/provider-switch-service.js";
import { TurnDiffRepo } from "../turns/persistence/turn-diff-repo.js";
import { TurnSteerRuntimePort } from "../steering/turn-steer-runtime-port.js";
import { TurnSteerService } from "../steering/turn-steer-service.js";
import {
  SUBAGENT_LIFECYCLE_DURABILITY,
} from "../collaboration/subagent-lifecycle-durability.js";
import { SubagentRosterService } from "../collaboration/subagent-roster-service.js";
import { GoalLifecycleService } from "../goals/goal-lifecycle-service.js";
import { PlanTurnService } from "../planning/plan-turn-service.js";
import { PlanRepo } from "../planning/persistence/plan-repo.js";
import { PlanQuestionAnswersRepo } from "../planning/persistence/plan-question-answers-repo.js";
import {
  PARENT_TURN_DURABILITY,
} from "../turns/parent-turn-durability.js";
import {
  AGENT_TURN_COMMAND_PORT,
  AgentRuntimeCommandPort,
  AgentTurnCommandPort,
} from "../orchestration/agent-turn-command-port.js";
import { AgentEventPublicationRegistry } from "../orchestration/agent-event-publication-registry.js";
import { CanonicalAgentWriterClient } from "../canonical/canonical-agent-writer-client.js";
import { CanonicalExecutionWriterPort } from "../canonical/canonical-execution-writer-port.js";
import { ExecutionMailboxOwner } from "../execution/execution-mailbox-owner.js";
import { ExecutionMailboxScheduler } from "../execution/execution-mailbox-scheduler.js";
import { ExecutionProviderEventOwnership } from "../execution/execution-provider-event-ownership.js";
import { ExecutionWorkerLossCoordinator } from "../execution/execution-worker-loss-coordinator.js";
import { ExecutionFileEvidenceCoordinator } from "../execution/execution-file-evidence-coordinator.js";
import type { ExecutionWorkCommand, ExecutionWorkerResult } from "../execution/execution-worker-handler.js";
import { WorkerOwnedTurnRuntime } from "../execution/worker-owned-turn-runtime.js";
import { ExecutionMailbox } from "../execution/execution-mailbox.js";
import {
  AgentEventPublicationRuntimePort,
} from "../orchestration/agent-runtime-internal-ports.js";
import { TURN_FEATURE_EFFECTS, TurnFeatureEffects } from "../turns/turn-feature-effects.js";
import { ThreadBranchingService } from "../../projects/worktrees/thread-branching-service.js";
import { ThreadService } from "../../thread-control/index.js";
import { ThreadProviderSessionRepo } from "../../thread-control/persistence/thread-provider-session-repo.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { CompletionHolds } from "../../thread-control/lifecycle/completion-holds.js";
import { ToolCallRecordRepo } from "../tools/persistence/tool-call-record-repo.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { MessageRepo } from "../conversation/persistence/message-repo.js";
import { GitWorktreeService } from "../../projects/git/git-worktree-service.js";
import { GitRepositoryService } from "../../projects/git/git-repository-service.js";
import { AttachmentService } from "../../attachments/storage/attachment-service.js";
import { SnapshotService } from "../../projects/diffs/snapshots/snapshot-service.js";
import { SnapshotRefPins } from "../../projects/diffs/snapshots/snapshot-ref-pins.js";
import { FileService } from "../../projects/files/file-service.js";
import { WorkspaceEnvironmentService } from "../../projects/index.js";
import { ProviderAvailabilityService } from "../../providers/availability/provider-availability-service.js";
import { ModelCacheService } from "../../providers/models/model-cache-service.js";
import { PROVIDER_TURN_PORT, type HostTurnSink } from "../../providers/composition/provider-host-ports.js";
import { SettingsService } from "../../settings/settings-service.js";
import { TURN_FILE_TRACKER, TurnFileTracker } from "../turns/turn-file-tracker.js";
import {
  TURN_ADMISSION_DISPATCH_COORDINATOR,
  TurnAdmissionDispatchCoordinator,
} from "../turns/turn-admission-dispatch-coordinator.js";
import {
  TURN_RUNTIME_PERSISTENCE,
  ThreadRuntimePersistence,
  type TurnRuntimePersistence,
} from "../turns/turn-runtime-persistence.js";
import { CanonicalAcceptedProgress } from "../canonical/canonical-accepted-progress.js";
import { BackgroundToolSettlementEffect } from "../turns/background-tool-settlement-effect.js";
import { ThreadCreationCoordinator } from "../turns/thread-creation-coordinator.js";
import { ThreadTitleService } from "../titles/thread-title-service.js";
import { GithubPullRequestClient, PullRequestLinkFunnel } from "../../pull-requests/index.js";
import { ThreadStartupService } from "../../thread-startup/thread-startup-service.js";
import { ThreadStartupFetchDecisions } from "../../thread-startup/thread-startup-fetch-decisions.js";
import { CompletedTurnWatermark } from "../turns/completed-turn-watermark.js";
import { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";
import {
  TURN_RUNTIME_EVENT_CONTROL,
  type TurnRuntimeEventControl,
} from "../orchestration/turn-runtime-event-control.js";
import { TurnRuntimeController } from "../orchestration/turn-runtime-controller.js";
import { AgentResources } from "./agent-resources.js";
import { AgentFeatureResources } from "./agent-feature-effects.js";
import { SkillService } from "../skills/catalog/skill-service.js";
import { SkillWatcherService } from "../skills/catalog/skill-watcher-service.js";

/** Register agent orchestration, event, recovery, and planning services. */
export function registerAgentServices(container: DependencyContainer, resources: typeof AgentResources.Service = AgentResources.make(), features: typeof AgentFeatureResources.Service = AgentFeatureResources.make()): void {
  container.registerInstance(AgentResources.key, resources);
  container.registerInstance(AgentFeatureResources.key, features);
  container.register(SkillService, {
    useFactory: instanceCachingFactory((c) => features.own(c.resolve("EffectRunner"), new SkillService(features, c.resolve("EffectRunner")), (skills) => skills.dispose())),
  });
  container.register(SkillWatcherService, {
    useFactory: instanceCachingFactory((c) => features.own(c.resolve("EffectRunner"), new SkillWatcherService(c.resolve(SkillService), features, c.resolve("EffectRunner")), (watcher) => watcher.stopAll())),
  });
  container.register(CompletedTurnWatermark, {
    useFactory: instanceCachingFactory((c) => new CompletedTurnWatermark(c.resolve(ThreadProviderSessionRepo))),
  });
  container.register(WorkerOwnedTurnRuntime, {
    useFactory: instanceCachingFactory((c) => {
      return new WorkerOwnedTurnRuntime(c.resolve(CanonicalAgentWriterClient), c.resolve(AgentEventPublicationRegistry), c.resolve(CanonicalAgentBoundary), c.resolve(CompletedTurnWatermark), c.resolve(ExecutionMailbox.key), c.resolve("EffectRunner"), c.resolve(PersistenceScope));
    }),
  });
  container.register("WorkerOwnedTurnRuntime", {
    useFactory: (c) => c.resolve(WorkerOwnedTurnRuntime),
  });
  container.register(CanonicalAcceptedProgress, {
    useFactory: (c) => {
      const progress = c.resolve(WorkerOwnedTurnRuntime).progress;
      if (!progress) throw new Error("Thread notice projection requires the production progress owner");
      return progress;
    },
  });
  container.register(CanonicalExecutionWriterPort, {
    useFactory: (c) => c.resolve(WorkerOwnedTurnRuntime).writerPort,
  });
  container.register(ExecutionWorkerLossCoordinator, {
    useFactory: (c) => c.resolve(WorkerOwnedTurnRuntime).workerLoss,
  });
  container.register<ExecutionMailboxScheduler<ExecutionWorkCommand, ExecutionWorkerResult>>(ExecutionMailboxScheduler, {
    useFactory: (c) => c.resolve(WorkerOwnedTurnRuntime).scheduler,
  });
  container.register(ExecutionMailboxOwner, {
    useFactory: (c) => c.resolve(WorkerOwnedTurnRuntime).owner,
  });
  container.register(ExecutionProviderEventOwnership, {
    useFactory: (c) => c.resolve(WorkerOwnedTurnRuntime).providerEvents,
  });
  container.register(TurnDiffService, {
    useFactory: instanceCachingFactory((c) => new TurnDiffService(
      new TurnDiffRepo(c.resolve("Database"), c.resolve(ApplicationDatabaseWriter)),
      (threadId) => broadcast("turn.diffChanged", { threadId }),
    )),
  });
  container.register(
    NarrativeStore,
    { useClass: NarrativeStore },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register("NarrativeStore", {
    useFactory: (c) => c.resolve(NarrativeStore),
  });
  container.register("CanonicalAgentEventPublisher", {
    useValue: publishCanonicalAgentEvents,
  });
  container.register(
    CanonicalAgentBoundary,
    { useClass: CanonicalAgentBoundary },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register(PARENT_TURN_DURABILITY, {
    useFactory: (c) => c.resolve(CanonicalAgentBoundary),
  });
  container.register(SUBAGENT_LIFECYCLE_DURABILITY, {
    useFactory: (c) => c.resolve(CanonicalAgentBoundary),
  });
  container.register(
    ParentAssistantTextCheckpointService,
    { useClass: ParentAssistantTextCheckpointService },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register(
    LegacyConversationMigration,
    { useClass: LegacyConversationMigration },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register(
    TurnRecoveryService,
    { useClass: TurnRecoveryService },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register(ProviderSwitchService, { useClass: ProviderSwitchService }, { lifecycle: Lifecycle.Singleton });
  container.register(PlannedRestart, { useClass: PlannedRestart }, { lifecycle: Lifecycle.Singleton });
  container.register(TurnResumeScheduleStore, { useClass: TurnResumeScheduleStore }, { lifecycle: Lifecycle.Singleton });
  container.register(TurnResumeScheduler, {
    useFactory: instanceCachingFactory((c) => {
      const tasks = resources.resumeScheduler(c.resolve("EffectRunner"), c.resolve(PersistenceScope));
      return new TurnResumeScheduler(
        c.resolve(TurnResumeScheduleStore), c.resolve(TurnRecoveryService),
        (command) => sendRecoveryAttempt(c.resolve(AgentService), command),
        (event) => broadcast("thread.resumeScheduled", event),
        tasks.clock, tasks,
      );
    }),
  });
  container.register(
    PlanQuestionService,
    { useFactory: instanceCachingFactory((c) => new PlanQuestionService(c.resolve(MessageRepo), c.resolve(PlanQuestionAnswersRepo), c.resolve(PersistenceScope))) },
  );
  container.register("PlanQuestionService", {
    useFactory: (c) => c.resolve(PlanQuestionService),
  });
  container.register(PlanTurnService, {
    useFactory: instanceCachingFactory((c) => new PlanTurnService(c.resolve(ThreadRepo), c.resolve("@mcode/server/NativeProviderRegistry"), c.resolve(PlanQuestionService), c.resolve(PlanRepo), c.resolve(AGENT_TURN_COMMAND_PORT), features, c.resolve("EffectRunner"))),
  });
  container.register(GoalLifecycleService, {
    useFactory: instanceCachingFactory((c) => new GoalLifecycleService(
      c.resolve(ThreadRepo), c.resolve("@mcode/server/NativeProviderRegistry"), c.resolve(ApplicationDatabaseWriter),
      c.resolve(AgentRuntimeCommandPort), c.resolve(CanonicalAgentBoundary), features,
      c.resolve("EffectRunner"), c.resolve(PersistenceScope),
    )),
  });
  container.register(SubagentRosterService, {
    useFactory: instanceCachingFactory((c) => new SubagentRosterService(
      c.resolve(SUBAGENT_LIFECYCLE_DURABILITY), c.resolve("@mcode/server/NativeProviderRegistry"), c.resolve(NarrativeStore), c.resolve("Database"),
      undefined, features, c.resolve("EffectRunner"), c.resolve(PersistenceScope),
    )),
  });
  container.register<TurnFeatureEffects>(TURN_FEATURE_EFFECTS, {
    useFactory: instanceCachingFactory((c) => new TurnFeatureEffects(
      c.resolve(PlanTurnService),
      c.resolve(GoalLifecycleService),
      c.resolve(SubagentRosterService),
    )),
  });
  container.register(AgentRuntimeCommandPort, { useClass: AgentRuntimeCommandPort }, { lifecycle: Lifecycle.Singleton });
  container.register(AgentEventPublicationRuntimePort, { useClass: AgentEventPublicationRuntimePort }, { lifecycle: Lifecycle.Singleton });
  container.register(TurnSteerRuntimePort, { useClass: TurnSteerRuntimePort }, { lifecycle: Lifecycle.Singleton });
  container.register(TurnSteerService, { useClass: TurnSteerService }, { lifecycle: Lifecycle.Singleton });
  container.register(AgentEventPublicationRegistry, { useClass: AgentEventPublicationRegistry }, { lifecycle: Lifecycle.Singleton });
  container.register(AGENT_TURN_COMMAND_PORT, {
    useFactory: (c) => new AgentTurnCommandPort(c.resolve(AgentRuntimeCommandPort)),
  });
  container.register(ThreadBranchingService, { useClass: ThreadBranchingService }, { lifecycle: Lifecycle.Singleton });
  container.register<TurnRuntimePersistence>(TURN_RUNTIME_PERSISTENCE, {
    useFactory: (c) => c.resolve(ThreadRuntimePersistence),
  });
  container.register<TurnFileTracker>(TURN_FILE_TRACKER, {
    useFactory: instanceCachingFactory((c) => {
      const snapshots = c.resolve(SnapshotService);
      return new TurnFileTracker(
        (cwd, ref, path) => snapshots.getFileAtRef(cwd, ref, path),
        (threadId, turnId, summary) => {
          broadcast("turn.fileEffectsUpdated", { threadId, turnId, summary });
        },
        c.resolve<HostRuntime>("HostRuntime").platform,
      );
    }),
  });
  container.register(ExecutionFileEvidenceCoordinator, {
    useFactory: instanceCachingFactory((c) => new ExecutionFileEvidenceCoordinator(
      c.resolve<TurnFileTracker>(TURN_FILE_TRACKER),
      c.resolve(TurnDiffService),
    )),
  });
  container.register("ExecutionFileEvidenceCoordinator", {
    useFactory: (c) => c.resolve(ExecutionFileEvidenceCoordinator),
  });
  container.register("WorkerTurnSnapshotService", {
    useFactory: (c) => c.resolve(SnapshotService),
  });
  container.register("TurnRuntimeSnapshotRefPins", {
    useFactory: (c) => c.resolve(SnapshotRefPins),
  });
  container.register<TurnAdmissionDispatchCoordinator>(TURN_ADMISSION_DISPATCH_COORDINATOR, {
    useFactory: instanceCachingFactory((c) => new TurnAdmissionDispatchCoordinator(
      c.resolve(ThreadRepo),
      c.resolve(WorkspaceRepo),
      c.resolve(MessageRepo),
      new TurnRevertStore(c.resolve("Database")),
      c.resolve(GitWorktreeService),
      c.resolve(AttachmentService),
      c.resolve("@mcode/server/NativeProviderRegistry"),
      c.resolve(ProviderAvailabilityService),
      c.resolve(PARENT_TURN_DURABILITY),
      c.resolve(SettingsService),
      c.resolve(PlanTurnService),
      c.resolve(GoalLifecycleService),
      c.resolve(WorkspaceEnvironmentService),
      c.resolve(FileService),
      c.resolve<HostRuntime>("HostRuntime").platform,
      c.resolve(ModelCacheService),
      c.resolve(WorkerOwnedTurnRuntime).owner,
      c.resolve(TurnResumeScheduler),
      c.resolve(ProviderSwitchService),
      c.resolve(CompletionHolds),
      c.resolve(ToolCallRecordRepo),
      resources,
      c.resolve("EffectRunner"),
    )),
  });
  container.register(BackgroundToolSettlementEffect, { useClass: BackgroundToolSettlementEffect }, { lifecycle: Lifecycle.Singleton });
  container.register(ThreadCreationCoordinator, {
    useFactory: instanceCachingFactory((c) => new ThreadCreationCoordinator(
      c.resolve(ThreadRepo),
      () => c.resolve(ThreadService),
      c.resolve(TURN_ADMISSION_DISPATCH_COORDINATOR),
      c.resolve(GitRepositoryService),
      c.resolve(WorkspaceRepo),
      c.resolve(ThreadStartupFetchDecisions),
      () => c.resolve(ThreadBranchingService),
      () => c.resolve(PlanTurnService),
      () => c.resolve(ThreadStartupService),
      // The link funnel is registered by the server bootstrap after the agent services, so resolve on first use.
      () => ({ links: c.resolve(PullRequestLinkFunnel), targets: c.resolve(GithubPullRequestClient) }),
      c.resolve(ThreadTitleService),
      resources,
      c.resolve("EffectRunner"),
    )),
  });
  container.register<TurnRuntimeEventControl>(TURN_RUNTIME_EVENT_CONTROL, {
    useFactory: (c) => c.resolve(TurnRuntimeController),
  });
  container.register<HostTurnSink>(PROVIDER_TURN_PORT, {
    useFactory: (c) => {
      const turns = c.resolve(TurnRuntimeController);
      const backgroundTools = c.resolve(BackgroundToolSettlementEffect);
      return {
        open: (request) => turns.openProviderTurn(request),
        settleBackgroundTool: async (settlement) => backgroundTools.settle(settlement),
        recordStoppedBackgroundCommands: (threadId, toolCallIds) => backgroundTools.recordStoppedCommands(threadId, toolCallIds),
      };
    },
  });
  container.register(
    TurnRuntimeController,
    { useClass: TurnRuntimeController },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register(
    AgentService,
    { useClass: AgentService },
    { lifecycle: Lifecycle.Singleton },
  );
  container.register(
    ApprovalService,
    { useFactory: instanceCachingFactory((c) => new ApprovalService(c.resolve("@mcode/server/NativeProviderRegistry"), features, c.resolve("EffectRunner"))) },
  );
}
