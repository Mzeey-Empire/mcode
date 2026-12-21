import * as NodeCrypto from "node:crypto";
import { Effect, Result } from "effect";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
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
import { isWorkspaceDeleting } from "../projects/lifecycle/workspace-move-gate.js";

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
  scheduleFollowUpRetry?: (retry: () => void, delayMs: number) => () => void;
  actions: Pick<ProjectActionService, "get" | "restart">;
  messages: Pick<MessageRepo, "findByIdInThread">;
  canonical: Pick<CanonicalAgentBoundary, "loadLatestTurn">;
  commands: { createAndSend(command: CreateAndSendCommand, options: CreateAndSendOptions): Promise<Pick<Thread, "id">> };
  cancellation: CancelThreadStartupDeps;
}

interface StartupFixCheckout {
  fixId: string;
  launch: Promise<void> | null;
  released: boolean;
  stopping?: Promise<void>;
}

/** Owns repair relationships; startup, turns and Setup retain their lifecycle ownership. */
export class StartupFixService {
  private readonly followUps = new Map<string, Promise<void>>();
  private readonly followUpFailures = new Map<string, number>();
  private readonly scheduledFollowUps = new Map<string, () => void>();
  private disposed = false;
  private readonly checkouts = new Map<string, StartupFixCheckout>();
  private readonly parentOperations = new Map<string, Promise<unknown>>();
  private readonly deletingParents = new Map<string, number>();
  constructor(private readonly deps: StartupFixDeps) {}

  /** Cancel pending retries and prevent queued follow-ups from starting after teardown. */
  dispose(): void {
    this.disposed = true;
    for (const cancel of this.scheduledFollowUps.values()) cancel();
    this.scheduledFollowUps.clear();
  }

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
    for (const fix of this.deps.store.listOpen()) {
      try {
        await this.reconcile(fix);
      } catch (error) {
        logger.error("Startup fix reconciliation failed", { fixId: fix.fixId, error });
      }
    }
  }

  /** Cover admission failure without a Turn event and release a deferred rerun. */
  async onRuntimeReleased(threadId: string): Promise<void> {
    const startup = this.deps.startups.findByThreadId(threadId);
    const fix = this.deps.store.findByFixThread(threadId) ?? (startup ? this.deps.store.get(startup.startupId) : null);
    if (!fix) return;
    const checkout = this.checkouts.get(fix.parentThreadId);
    if (checkout?.fixId === fix.fixId) {
      checkout.released = true;
      if (!checkout.launch) this.releaseCheckout(fix.parentThreadId, checkout);
    }
    await this.reconcile(fix);
  }

  private async performFollowUp(fixId: string): Promise<void> {
    if (this.disposed) return;
    const fix = this.deps.store.get(fixId);
    if (fix?.state !== "completed" || fix.followUp !== "pending") return;
    const threadId = this.fixThreadId(fix);
    if (threadId && this.isRuntimeBusy(threadId)) return;
    try {
      await this.restartFollowUpTarget(fix);
      await this.finishFollowUp(fix.fixId);
    } catch (error) {
      logger.error("Startup fix follow-up rejected", { fixId, parentThreadId: fix.parentThreadId, error });
      if (isPermanentFollowUpError(error)) await this.finishFollowUp(fix.fixId);
      else await this.retryFollowUp(fix);
      throw error;
    }
  }

  private async finishFollowUp(fixId: string): Promise<void> {
    await this.deps.store.finishFollowUp(fixId);
    this.followUpFailures.delete(fixId);
  }

  private async retryFollowUp(fix: StartupFix): Promise<void> {
    if (this.disposed || this.scheduledFollowUps.has(fix.fixId)) return;
    const failures = (this.followUpFailures.get(fix.fixId) ?? 0) + 1;
    this.followUpFailures.set(fix.fixId, failures);
    if (failures >= 3) {
      await this.finishFollowUp(fix.fixId);
      logger.error("Startup fix follow-up retries exhausted", { fixId: fix.fixId, parentThreadId: fix.parentThreadId });
      return;
    }
    const schedule = this.deps.scheduleFollowUpRetry ?? scheduleFollowUpRetry;
    const cancel = schedule(() => {
      this.scheduledFollowUps.delete(fix.fixId);
      void this.runFollowUp(fix).catch((error: unknown) => {
        logger.error("Startup fix follow-up retry failed", { fixId: fix.fixId, error });
      });
    }, failures * 5_000);
    this.scheduledFollowUps.set(fix.fixId, cancel);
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
    if (this.heldCheckout(parentThreadId) || this.deps.store.findActive(parentThreadId)) throw active();
  }

  /** Contain the repair before Setup releases the parent's held first Turn. */
  async stopForContinue(parentThreadId: string): Promise<void> {
    await this.stop(parentThreadId, "continued");
  }

  /** Keep fix claims excluded until the parent has reserved its runtime slot. */
  admitParentTurn<T>(parentThreadId: string, admit: () => T): Promise<T> {
    return this.runParentOperation(parentThreadId, async () => {
      const checkout = this.heldCheckout(parentThreadId);
      if (checkout && this.deps.store.get(checkout.fixId)?.target.kind === "action") await this.stopForContinue(parentThreadId);
      return admit();
    });
  }

  /** Serialize Setup's gate mutation with fix claims, releasing before Turn dispatch. */
  recoverSetup<T>(parentThreadId: string, kind: "retry" | "continue", recover: () => Promise<T>): Promise<T> {
    if (kind === "retry") this.requireInactive(parentThreadId);
    return this.runParentOperation(parentThreadId, async () => {
      if (kind === "continue") await this.stopForContinue(parentThreadId);
      this.requireInactive(parentThreadId);
      return recover();
    });
  }

  private runParentOperation<T>(parentThreadId: string, operation: () => T | Promise<T>): Promise<T> {
    const previous = this.parentOperations.get(parentThreadId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    this.parentOperations.set(parentThreadId, next);
    return next.finally(() => {
      if (this.parentOperations.get(parentThreadId) === next) this.parentOperations.delete(parentThreadId);
    });
  }

  /** Start once per request and exclude any other running fix for the parent. */
  async start(input: StartupFixStartInput): Promise<StartupFix> {
    const parsed = StartupFixStartInputSchema().parse(input);
    this.requireParentAvailable(parsed.threadId);
    const replay = this.deps.store.findByRequest(parsed.threadId, parsed.clientRequestId);
    if (replay) return replay;
    this.requireInactive(parsed.threadId);
    return this.runParentOperation(parsed.threadId, () => this.startFix(parsed));
  }

  private async startFix(parsed: StartupFixStartInput): Promise<StartupFix> {
    this.requireParentAvailable(parsed.threadId);
    const replay = this.deps.store.findByRequest(parsed.threadId, parsed.clientRequestId);
    if (replay) return replay;
    this.requireInactive(parsed.threadId);
    this.requireParentIdle(parsed.threadId);
    const launch = parsed.target.kind === "setup" ? this.prepareSetup(parsed) : this.prepareAction(parsed.threadId, parsed.target.messageId);
    const claimed = await this.deps.store.insert(launch.fix, parsed.clientRequestId);
    if (!claimed.fix) throw active();
    if (!claimed.created) return claimed.fix;
    let finishLaunch!: () => void;
    const checkout: StartupFixCheckout = {
      fixId: launch.fix.fixId, released: false,
      launch: new Promise<void>((resolve) => { finishLaunch = resolve; }),
    };
    this.checkouts.set(parsed.threadId, checkout);
    try {
      this.requireClaimStillAvailable(launch.fix);
      const thread = await this.deps.commands.createAndSend(launch.command, launch.options);
      return await this.deps.store.bindFixThread(launch.fix.fixId, thread.id);
    } catch (error) {
      await this.deps.store.settle(launch.fix.fixId, "failed");
      throw error;
    } finally {
      checkout.launch = null;
      finishLaunch();
      const fix = this.deps.store.get(checkout.fixId);
      if (checkout.released || !fix || !this.fixThreadId(fix)) this.releaseCheckout(parsed.threadId, checkout);
    }
  }

  private requireClaimStillAvailable(fix: StartupFix): void {
    this.requireParentAvailable(fix.parentThreadId);
    this.requireParentIdle(fix.parentThreadId);
    if (fix.target.kind === "setup" && this.requireFailedSetup(fix.parentThreadId).attempt.id !== fix.target.attemptId) throw unavailable();
  }

  private requireParentAvailable(parentThreadId: string): void {
    const parent = this.deps.threads.findById(parentThreadId);
    if (!parent || parent.deleted_at || this.deletingParents.has(parentThreadId)) throw unavailable();
    if (isWorkspaceDeleting(parent.workspace_id)) throw unavailable();
  }

  /** Fence new claims before draining claims already queued for this parent. */
  async beginParentDeletion(parentThreadId: string): Promise<() => void> {
    this.deletingParents.set(parentThreadId, (this.deletingParents.get(parentThreadId) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const remaining = (this.deletingParents.get(parentThreadId) ?? 0) - 1;
      if (remaining > 0) this.deletingParents.set(parentThreadId, remaining);
      else this.deletingParents.delete(parentThreadId);
    };
    try {
      // A paused launch owns the parent queue until cancellation lets it finish.
      if (this.heldCheckout(parentThreadId)?.launch) await this.stop(parentThreadId, "thread-deleted");
      await this.runParentOperation(parentThreadId, () => this.stop(parentThreadId, "thread-deleted"));
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  /** Commit Stop before touching runtime so a racing completion cannot rerun Setup. */
  async stop(parentThreadId: string, cause: "user" | "continued" | "thread-deleted" = "user"): Promise<StartupFix | null> {
    const checkout = this.heldCheckout(parentThreadId);
    if (!checkout) return null;
    const settled = await this.deps.store.settle(checkout.fixId, "stopped", cause);
    if (!checkout.stopping) {
      const stopping = this.stopCheckout(checkout, settled.fix).catch((error: unknown) => {
        if (checkout.stopping === stopping) checkout.stopping = undefined;
        throw error;
      });
      checkout.stopping = stopping;
    }
    await this.waitForCheckoutRelease(parentThreadId, checkout);
    return settled.fix;
  }

  private async stopCheckout(checkout: StartupFixCheckout, fix: StartupFix): Promise<void> {
    if (checkout.launch) {
      const startup = this.deps.startups.get(fix.fixId);
      if (startup) {
        await this.deps.cancellation.threadStartupService.cancel(fix.fixId);
        if (startup.phase === "fetch") this.deps.cancellation.threadStartupFetchDecisions.cancel(fix.fixId);
      }
      await checkout.launch;
    }
    await this.stopRuntime(this.deps.store.get(fix.fixId) ?? fix);
  }

  private async waitForCheckoutRelease(parentThreadId: string, checkout: StartupFixCheckout): Promise<void> {
    const timeout = this.deps.runtimeReleaseTimeoutMs ?? 10_000;
    const deadline = Date.now() + timeout;
    await waitForStopping(checkout.stopping!, timeout);
    const fix = this.deps.store.get(checkout.fixId);
    const threadId = fix ? this.fixThreadId(fix) : null;
    while (!checkout.released && threadId && this.isRuntimeBusy(threadId)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw stillStopping();
      await runBoundary(Effect.sleep(Math.min(25, remaining)));
    }
    this.releaseCheckout(parentThreadId, checkout);
  }

  private heldCheckout(parentThreadId: string): StartupFixCheckout | undefined {
    const checkout = this.checkouts.get(parentThreadId);
    if (!checkout || checkout.launch || checkout.stopping) return checkout;
    const fix = this.deps.store.get(checkout.fixId);
    if (fix?.state === "running") return checkout;
    const threadId = fix ? this.fixThreadId(fix) : null;
    if (threadId && this.isRuntimeBusy(threadId)) return checkout;
    // A committed outcome can reach Setup before the runtime-release callback does.
    this.releaseCheckout(parentThreadId, checkout);
    return undefined;
  }

  private releaseCheckout(parentThreadId: string, checkout: StartupFixCheckout): void {
    if (this.checkouts.get(parentThreadId) === checkout) this.checkouts.delete(parentThreadId);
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

  private requireParentIdle(threadId: string): void {
    if (this.isRuntimeBusy(threadId)) {
      throw new StartupFixServiceError("STARTUP_FIX_TURN_RUNNING", "Wait for the current Turn to finish before starting a fix");
    }
  }

  private requireStoppedAction(threadId: string, messageId: string) {
    const parent = this.deps.threads.findById(threadId);
    const marker = this.deps.messages.findByIdInThread(threadId, messageId)?.actionStop;
    if (!parent || parent.deleted_at || !parent.worktree_path || !marker || marker.dismissedAt) throw unavailable();
    const run = this.deps.actions.get({ threadId, actionId: marker.actionId });
    if (!run) throw unavailable();
    if (run.runId !== marker.runId) {
      throw new StartupFixServiceError("STARTUP_FIX_UNAVAILABLE", "This action run was superseded by a newer run; use its latest stop note");
    }
    if (run.status === "running") throw unavailable();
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

async function waitForStopping(stopping: Promise<void>, timeout: number): Promise<void> {
  const result = await runBoundary(Effect.result(Effect.callback<void, unknown>((resume) => {
    const timer = setTimeout(() => resume(Effect.fail(stillStopping())), timeout);
    void stopping.finally(() => clearTimeout(timer)).then(() => resume(Effect.void), (error: unknown) => resume(Effect.fail(error)));
    return Effect.sync(() => clearTimeout(timer));
  })));
  if (Result.isFailure(result)) throw result.failure;
}

function scheduleFollowUpRetry(retry: () => void, delayMs: number): () => void {
  return startBoundary(Effect.callback<void>((resume) => {
    const timer = setTimeout(() => resume(Effect.sync(retry)), delayMs);
    timer.unref();
    return Effect.sync(() => clearTimeout(timer));
  }));
}

function stillStopping(): StartupFixServiceError {
  return new StartupFixServiceError("STARTUP_FIX_UNAVAILABLE", "The fix is still stopping; wait before continuing");
}

function isPermanentFollowUpError(error: unknown): boolean {
  return (error instanceof StartupFixServiceError && error.code === "STARTUP_FIX_ACTIVE")
    || (error instanceof WorkspaceEnvironmentServiceError && error.code === "WORKSPACE_ENVIRONMENT_ACTION_NOT_FOUND");
}

function unavailable(): StartupFixServiceError {
  return new StartupFixServiceError("STARTUP_FIX_UNAVAILABLE", "Setup is not available to fix");
}

function active(): StartupFixServiceError {
  return new StartupFixServiceError("STARTUP_FIX_ACTIVE", "A fix is already running for this thread");
}
