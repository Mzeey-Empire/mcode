import * as NodeCrypto from "node:crypto";
import { ProviderIdSchema } from "@mcode/contracts/models/settings";
import { StartupFixStartInputSchema, type StartupFix, type StartupFixListResult, type StartupFixStartInput } from "@mcode/contracts/startup-fix";
import type { Thread } from "@mcode/contracts/models/thread";
import type { ThreadStartup } from "@mcode/contracts/thread-startup";
import type { WorkspaceEnvironmentActionRun } from "@mcode/contracts/models/workspace-environment";
import type { ThreadRepo } from "../thread-control/persistence/thread-repo.js";
import type { ThreadStartupService } from "../thread-startup/thread-startup-service.js";
import type { ProjectActionService } from "../projects/environment/project-action-service.js";
import { isAutomaticSetupThread, type WorkspaceEnvironmentService } from "../projects/environment/workspace-environment-service.js";
import type { CanonicalAgentBoundary } from "../agents/canonical/canonical-agent-boundary.js";
import type { CreateAndSendCommand, CreateAndSendOptions } from "../agents/turns/thread-creation-coordinator.js";
import { cancelThreadStartup, type CancelThreadStartupDeps } from "../thread-startup/cancel-thread-startup.js";
import { StartupFixStore } from "./startup-fix-store.js";
import { buildSetupFixHandoff } from "./handoff-message.js";

/** Structured rejection for a repair that cannot be started. */
export class StartupFixServiceError extends Error {
  constructor(readonly code: "STARTUP_FIX_ACTIVE" | "STARTUP_FIX_UNAVAILABLE", message: string) {
    super(message);
    this.name = "StartupFixServiceError";
  }
}

/** Existing owners used to create and stop an ordinary fix thread. */
export interface StartupFixDeps {
  store: StartupFixStore;
  threads: Pick<ThreadRepo, "findById">;
  startups: Pick<ThreadStartupService, "get" | "findByThreadId">;
  environment: Pick<WorkspaceEnvironmentService, "getAutomaticSetup">;
  actions: Pick<ProjectActionService, "get">;
  canonical: Pick<CanonicalAgentBoundary, "loadLatestAttempt">;
  commands: { createAndSend(command: CreateAndSendCommand, options: CreateAndSendOptions): Promise<Pick<Thread, "id">> };
  cancellation: CancelThreadStartupDeps;
}

/** Owns repair relationships; startup, turns and Setup retain their lifecycle ownership. */
export class StartupFixService {
  constructor(private readonly deps: StartupFixDeps) {}

  /** Start once per request and exclude any other running fix for the parent. */
  async start(input: StartupFixStartInput): Promise<StartupFix> {
    const parsed = StartupFixStartInputSchema().parse(input);
    if (parsed.target.kind !== "setup") throw unavailable();
    const replay = this.deps.store.findByRequest(parsed.threadId, parsed.clientRequestId);
    if (replay) return replay;
    if (this.deps.store.findActive(parsed.threadId)) throw active();
    const launch = this.prepareSetup(parsed);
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
    const fix = this.deps.store.findActive(parentThreadId);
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
    const provider = ProviderIdSchema.parse(parent.provider);
    const fix: StartupFix = {
      fixId: NodeCrypto.randomUUID(), parentThreadId: parent.id, fixThreadId: null,
      target: { kind: "setup", actionId: attempt.failedActionId, attemptId: attempt.id },
      state: "running", stopCause: null, followUp: null, createdAt: new Date().toISOString(), endedAt: null, revision: 0,
    };
    const command = this.setupCommand(parent, fix, startup, run, exitCode);
    const options: CreateAndSendOptions = {
      setupSkip: { reason: "fixing-setup", sourceThreadId: parent.id },
      turn: { sourceThreadId: parent.id, sourceTurnId: fix.fixId, sourceProviderId: provider, originSourceTurnId: fix.fixId },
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

  private requireFailedAction(threadId: string, actionId: string) {
    const startup = this.deps.startups.findByThreadId(threadId);
    const run = this.deps.actions.get({ threadId, actionId });
    const detail = startup?.steps.find((step) => step.phase === "setup")?.detail;
    if (!startup || !run || detail?.phase !== "setup"
      || !detail.actions?.some((action) => action.actionId === run.actionId && action.runId === run.runId)) throw unavailable();
    return { startup, run, exitCode: detail.exitCode ?? null };
  }

  private setupCommand(parent: Thread & { worktree_path: string }, fix: StartupFix, startup: ThreadStartup, run: WorkspaceEnvironmentActionRun, exitCode: number | null): CreateAndSendCommand {
    return {
      workspaceId: parent.workspace_id, startupId: fix.fixId, title: `Fix setup: ${run.actionName}`,
      content: buildSetupFixHandoff({ parentThreadId: parent.id, parentTitle: parent.title, actionName: run.actionName,
        command: run.snapshot.script, exitCode, startup }),
      provider: ProviderIdSchema.parse(parent.provider), model: parent.model ?? undefined, permissionMode: parent.permission_mode ?? "default",
      reasoningLevel: parent.reasoning_level ?? undefined, interactionMode: "build", attachments: [],
      mode: "worktree", branch: parent.base_branch ?? parent.branch,
      existingWorktreePath: parent.worktree_path, existingWorktreeBaseBranch: parent.base_branch ?? parent.branch,
    };
  }

  private async stopRuntime(fix: StartupFix): Promise<void> {
    const startup = this.deps.startups.get(fix.fixId);
    const threadId = fix.fixThreadId ?? startup?.threadId;
    const turn = threadId ? this.deps.canonical.loadLatestAttempt(fix.fixId, threadId) : null;
    if (!turn && startup && ["pending", "running", "blocked"].includes(startup.state)) {
      await cancelThreadStartup(this.deps.cancellation, fix.fixId);
    } else if (threadId) {
      await this.deps.cancellation.agentService.stopSession(threadId, { by: "user" });
    }
  }
}

function unavailable(): StartupFixServiceError {
  return new StartupFixServiceError("STARTUP_FIX_UNAVAILABLE", "Setup is not available to fix");
}

function active(): StartupFixServiceError {
  return new StartupFixServiceError("STARTUP_FIX_ACTIVE", "A fix is already running for this thread");
}
