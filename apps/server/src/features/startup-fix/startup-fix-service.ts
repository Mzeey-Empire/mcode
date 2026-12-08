import * as NodeCrypto from "node:crypto";
import { logger } from "@mcode/shared";
import { ProviderIdSchema } from "@mcode/contracts/models/settings";
import { StartupFixStartInputSchema, type StartupFix, type StartupFixListResult, type StartupFixStartInput } from "@mcode/contracts/startup-fix";
import type { Thread } from "@mcode/contracts/models/thread";
import type { MessageRepo } from "../agents/conversation/persistence/message-repo.js";
import type { ThreadStartup } from "@mcode/contracts/thread-startup";
import type { WorkspaceEnvironmentActionRun } from "@mcode/contracts/models/workspace-environment";
import type { ThreadRepo } from "../thread-control/persistence/thread-repo.js";
import type { ThreadStartupService } from "../thread-startup/thread-startup-service.js";
import type { ProjectActionService } from "../projects/environment/project-action-service.js";
import { isAutomaticSetupThread, type WorkspaceEnvironmentService } from "../projects/environment/workspace-environment-service.js";
import { WorkspaceEnvironmentServiceError } from "../projects/environment/workspace-environment-errors.js";
import type { CanonicalAgentBoundary } from "../agents/canonical/canonical-agent-boundary.js";
import type { CreateAndSendCommand, CreateAndSendOptions } from "../agents/turns/thread-creation-coordinator.js";
import { cancelThreadStartup, type CancelThreadStartupDeps } from "../thread-startup/cancel-thread-startup.js";
import { StartupFixStore } from "./startup-fix-store.js";
import { buildActionFixHandoff, buildSetupFixHandoff } from "./handoff-message.js";
import type { TurnRuntimePhase } from "@mcode/contracts/models/turn-runtime";
import { startupFixStateFromTurnOutcome } from "./startup-fix-outcome-observer.js";

/** Structured rejection for a repair that cannot be started. */
export class StartupFixServiceError extends Error {
  constructor(readonly code: "STARTUP_FIX_ACTIVE" | "STARTUP_FIX_UNAVAILABLE" | "STARTUP_FIX_TURN_RUNNING", message: string) {
    super(message);
    this.name = "StartupFixServiceError";
  }
}

/** Existing owners used to create and stop an ordinary fix thread. */
export interface StartupFixDeps {
  store: StartupFixStore;
  threads: Pick<ThreadRepo, "findById">;
  startups: Pick<ThreadStartupService, "get" | "findByThreadId">;
  environment: Pick<WorkspaceEnvironmentService, "getAutomaticSetup" | "retryAutomaticSetup">;
  runtimePhase: (threadId: string) => TurnRuntimePhase | undefined;
  runtimeReleaseTimeoutMs?: number;
  actions: Pick<ProjectActionService, "get" | "restart">;
  messages: Pick<MessageRepo, "findByIdInThread">;
  canonical: Pick<CanonicalAgentBoundary, "loadLatestTurn">;
  commands: { createAndSend(command: CreateAndSendCommand, options: CreateAndSendOptions): Promise<Pick<Thread, "id">> };
  cancellation: CancelThreadStartupDeps;
}

/** Owns repair relationships; startup, turns and Setup retain their lifecycle ownership. */
export class StartupFixService {
  private readonly followUps = new Map<string, Promise<void>>();
  constructor(private readonly deps: StartupFixDeps) {}

  /** Replay a pending claim through Setup's serialized expected-attempt guard. */
  runFollowUp(fix: StartupFix): Promise<void> {
    const previous = this.followUps.get(fix.parentThreadId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.performFollowUp(fix.fixId));
    this.followUps.set(fix.parentThreadId, next);
    return next.finally(() => {
      if (this.followUps.get(fix.parentThreadId) === next) this.followUps.delete(fix.parentThreadId);
    });
  }

  /** Recover committed outcomes and pending claims after all other startup recovery. */
  async reconcileAtStartup(): Promise<void> {
    for (const fix of this.deps.store.listOpen()) await this.reconcile(fix);
  }

  /** Cover admission failure without a Turn event and release a deferred rerun. */
  async onRuntimeReleased(threadId: string): Promise<void> {
    const startup = this.deps.startups.findByThreadId(threadId);
    const fix = this.deps.store.findByFixThread(threadId) ?? (startup ? this.deps.store.get(startup.startupId) : null);
    if (fix) await this.reconcile(fix);
  }

  private async performFollowUp(fixId: string): Promise<void> {
    const fix = this.deps.store.get(fixId);
    if (fix?.state !== "completed" || fix.followUp !== "pending") return;
    const threadId = this.fixThreadId(fix);
    if (threadId && this.isRuntimeBusy(threadId)) return;
    try {
      await this.restartFollowUpTarget(fix);
    } catch (error) {
      logger.error("Startup fix follow-up rejected", { fixId, parentThreadId: fix.parentThreadId, error });
      if (!isFollowUpCapacityError(error)) await this.deps.store.finishFollowUp(fix.fixId);
      throw error;
    }
    await this.deps.store.finishFollowUp(fix.fixId);
  }

  private async restartFollowUpTarget(fix: StartupFix): Promise<void> {
    const parent = this.deps.threads.findById(fix.parentThreadId);
    if (!parent || parent.deleted_at) return;
    if (fix.target.kind === "setup") {
      await this.deps.environment.retryAutomaticSetup({ threadId: parent.id }, { expectedAttemptId: fix.target.attemptId });
    } else {
      await this.deps.actions.restart({ threadId: parent.id, actionId: fix.target.actionId },
        { trigger: "startup", expectedPreviousRunId: fix.target.runId });
    }
  }

  private isRuntimeBusy(threadId: string): boolean {
    const phase = this.deps.runtimePhase(threadId);
    return phase === "running" || phase === "finalizing";
  }

  private fixThreadId(fix: StartupFix): string | null {
    return fix.fixThreadId ?? this.deps.startups.get(fix.fixId)?.threadId ?? null;
  }

  private async reconcile(fix: StartupFix): Promise<void> {
    if (fix.state !== "running") {
      await this.runFollowUp(fix);
      return;
    }
    const threadId = this.fixThreadId(fix);
    if (threadId && this.isRuntimeBusy(threadId)) return;
    await this.settleReleasedFix(fix, threadId);
  }

  private async settleReleasedFix(fix: StartupFix, threadId: string | null): Promise<void> {
    const thread = threadId ? this.deps.threads.findById(threadId) : null;
    if (!thread || thread.deleted_at) {
      await this.deps.store.settle(fix.fixId, threadId ? "stopped" : "failed", threadId ? "thread-deleted" : null);
      return;
    }
    if (!this.deps.startups.get(fix.fixId)) {
      await this.deps.store.settle(fix.fixId, "failed");
      return;
    }
    const state = startupFixStateFromTurnOutcome(this.deps.store.settledTurnOutcome(thread.id, fix.createdAt)) ?? "failed";
    const result = await this.deps.store.settle(fix.fixId, state, state === "stopped" ? "user" : null);
    if (result.fix.state === "completed") await this.runFollowUp(result.fix);
  }

  /** Hold manual Setup recovery while its repair agent owns the checkout. */
  requireInactive(parentThreadId: string): void {
    if (this.deps.store.findActive(parentThreadId)) throw active();
  }

  /** Contain the repair before Setup releases the parent's held first Turn. */
  async stopForContinue(parentThreadId: string): Promise<void> {
    const fix = await this.stop(parentThreadId, "continued");
    if (!fix) return;
    const deadline = Date.now() + (this.deps.runtimeReleaseTimeoutMs ?? 10_000);
    let threadId = this.fixThreadId(fix);
    // A launch can still be binding its thread when Stop commits.
    while (!threadId || this.isRuntimeBusy(threadId)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw unavailable();
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(25, remaining)));
      threadId = this.fixThreadId(this.deps.store.get(fix.fixId) ?? fix);
    }
  }

  /** Release an action repair's checkout before admitting a parent message. */
  async beforeParentSend(parentThreadId: string): Promise<void> {
    // Only a running fix shares the checkout; an ended fix thread is an ordinary thread the user may keep using.
    if (this.deps.store.findActive(parentThreadId)?.target.kind === "action") await this.stopForContinue(parentThreadId);
  }

  /** Start once per request and exclude any other running fix for the parent. */
  async start(input: StartupFixStartInput): Promise<StartupFix> {
    const parsed = StartupFixStartInputSchema().parse(input);
    const replay = this.deps.store.findByRequest(parsed.threadId, parsed.clientRequestId);
    if (replay) return replay;
    if (this.deps.store.findActive(parsed.threadId)) throw active();
    const launch = parsed.target.kind === "setup" ? this.prepareSetup(parsed) : this.prepareAction(parsed.threadId, parsed.target.messageId);
    const claimed = await this.deps.store.insert(launch.fix, parsed.clientRequestId);
    if (!claimed.fix) throw active();
    if (!claimed.created) return claimed.fix;
    try {
      const thread = await this.deps.commands.createAndSend(launch.command, launch.options);
      const bound = await this.deps.store.bindFixThread(launch.fix.fixId, thread.id);
      if (bound.state === "stopped") await this.stopRuntime(bound);
      return bound;
    } catch (error) {
      await this.deps.store.settle(launch.fix.fixId, "failed");
      throw error;
    }
  }

  /** Commit Stop before touching runtime so a racing completion cannot rerun Setup. */
  async stop(parentThreadId: string, cause: "user" | "continued" | "thread-deleted" = "user"): Promise<StartupFix | null> {
    const fix = this.deps.store.findActive(parentThreadId) ?? this.deps.store.listAsParent(parentThreadId)[0];
    if (!fix) return null;
    const settled = await this.deps.store.settle(fix.fixId, "stopped", cause);
    if (settled.changed) await this.stopRuntime(settled.fix);
    return settled.fix;
  }

  /** Read the persisted relationship in both directions. */
  list(threadId: string): StartupFixListResult {
    return { asParent: this.deps.store.listAsParent(threadId), asFix: this.deps.store.findByFixThread(threadId) };
  }

  private prepareSetup(input: StartupFixStartInput) {
    const { parent, attempt } = this.requireFailedSetup(input.threadId);
    const { startup, run, exitCode } = this.requireFailedAction(parent.id, attempt.failedActionId);
    const fix: StartupFix = {
      fixId: NodeCrypto.randomUUID(), parentThreadId: parent.id, fixThreadId: null,
      target: { kind: "setup", actionId: attempt.failedActionId, attemptId: attempt.id },
      state: "running", stopCause: null, followUp: null, createdAt: new Date().toISOString(), endedAt: null, revision: 0,
    };
    const command = this.setupCommand(parent, fix, startup, run, exitCode);
    const options: CreateAndSendOptions = {
      setupSkip: { reason: "fixing-setup", sourceThreadId: parent.id },
    };
    return { fix, command, options };
  }

  private requireFailedSetup(threadId: string) {
    const parent = this.deps.threads.findById(threadId);
    if (!parent || parent.deleted_at || !isAutomaticSetupThread(parent)) throw unavailable();
    const { gate, attempt } = this.deps.environment.getAutomaticSetup({ threadId: parent.id });
    if (gate !== "blocked" || attempt?.state !== "failed" || !attempt.failedActionId) throw unavailable();
    return { parent, attempt: { ...attempt, failedActionId: attempt.failedActionId } };
  }

  private prepareAction(threadId: string, messageId: string) {
    const { parent, marker } = this.requireStoppedAction(threadId, messageId);
    if (this.isRuntimeBusy(threadId)) {
      throw new StartupFixServiceError("STARTUP_FIX_TURN_RUNNING", "Wait for the current Turn to finish before fixing this action");
    }
    const fix: StartupFix = {
      fixId: NodeCrypto.randomUUID(), parentThreadId: parent.id, fixThreadId: null,
      target: { kind: "action", actionId: marker.actionId, runId: marker.runId },
      state: "running", stopCause: null, followUp: null, createdAt: new Date().toISOString(), endedAt: null, revision: 0,
    };
    const command = this.fixCommand(parent, fix, `Fix run: ${marker.actionName}`,
      buildActionFixHandoff({ parentThreadId: parent.id, parentTitle: parent.title, marker }));
    const options: CreateAndSendOptions = { setupSkip: { reason: "fixing-setup", sourceThreadId: parent.id } };
    return { fix, command, options };
  }

  private requireStoppedAction(threadId: string, messageId: string) {
    const parent = this.deps.threads.findById(threadId);
    const marker = this.deps.messages.findByIdInThread(threadId, messageId)?.actionStop;
    if (!parent || parent.deleted_at || !parent.worktree_path || !marker || marker.dismissedAt) throw unavailable();
    const run = this.deps.actions.get({ threadId, actionId: marker.actionId });
    if (!run || run.runId !== marker.runId || run.status === "running") throw unavailable();
    return { parent: { ...parent, worktree_path: parent.worktree_path }, marker };
  }

  private requireFailedAction(threadId: string, actionId: string) {
    const startup = this.deps.startups.findByThreadId(threadId);
    const run = this.deps.actions.get({ threadId, actionId });
    const detail = startup?.steps.find((step) => step.phase === "setup")?.detail;
    if (!startup || !run || detail?.phase !== "setup"
      || !detail.actions?.some((action) => action.actionId === run.actionId && action.runId === run.runId)) throw unavailable();
    return { startup, run, exitCode: detail.exitCode ?? null };
  }

  private setupCommand(parent: Thread & { worktree_path: string }, fix: StartupFix, startup: ThreadStartup, run: WorkspaceEnvironmentActionRun, exitCode: number | null): CreateAndSendCommand {
    return this.fixCommand(parent, fix, `Fix setup: ${run.actionName}`,
      buildSetupFixHandoff({ parentThreadId: parent.id, parentTitle: parent.title, actionName: run.actionName,
        command: run.snapshot.script, exitCode, startup }));
  }

  private fixCommand(parent: Thread & { worktree_path: string }, fix: StartupFix, title: string, content: string): CreateAndSendCommand {
    return {
      workspaceId: parent.workspace_id, startupId: fix.fixId, title, content,
      provider: ProviderIdSchema.parse(parent.provider), model: parent.model ?? undefined, permissionMode: parent.permission_mode ?? "default",
      reasoningLevel: parent.reasoning_level ?? undefined, interactionMode: "build", attachments: [],
      mode: "worktree", branch: parent.base_branch ?? parent.branch,
      existingWorktreePath: parent.worktree_path, existingWorktreeBaseBranch: parent.base_branch ?? parent.branch,
    };
  }

  private async stopRuntime(fix: StartupFix): Promise<void> {
    const startup = this.deps.startups.get(fix.fixId);
    const threadId = fix.fixThreadId ?? startup?.threadId;
    const turn = threadId ? this.deps.canonical.loadLatestTurn(threadId) : null;
    if (!turn && startup && ["pending", "running", "blocked"].includes(startup.state)) {
      await cancelThreadStartup(this.deps.cancellation, fix.fixId);
    } else if (threadId) {
      await this.deps.cancellation.agentService.stopSession(threadId, { by: "user" });
    }
  }
}

function isFollowUpCapacityError(error: unknown): boolean {
  return error instanceof WorkspaceEnvironmentServiceError
    && ["WORKSPACE_ENVIRONMENT_SETUP_CAPACITY", "WORKSPACE_ENVIRONMENT_TERMINAL_CAP"].includes(error.code);
}

function unavailable(): StartupFixServiceError {
  return new StartupFixServiceError("STARTUP_FIX_UNAVAILABLE", "Setup is not available to fix");
}

function active(): StartupFixServiceError {
  return new StartupFixServiceError("STARTUP_FIX_ACTIVE", "A fix is already running for this thread");
}
