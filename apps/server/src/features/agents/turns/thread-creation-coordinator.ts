import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { inject, injectable } from "tsyringe";
import type { ReasoningLevel } from "@mcode/contracts/models/settings";
import type { CreateAndSendInput } from "@mcode/contracts/ws/methods";
import type { ApprovalReviewMode, DevinMode, InteractionMode, OrchestrationMode, PermissionMode } from "@mcode/contracts/models/enums";
import type { ProviderId } from "@mcode/contracts/providers/interfaces";
import type { Thread } from "@mcode/contracts/models/thread";
import type { PullRequestPick } from "@mcode/contracts/models/thread-pull-request";
import type { ThreadStartup, ThreadStartupStepDetail } from "@mcode/contracts/thread-startup";

import { ThreadService } from "../../thread-control/index.js";
import { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import { ThreadTitleService } from "../titles/thread-title-service.js";
import type { ThreadCreateLineage } from "../../thread-control/persistence/thread-store.js";
import { normalizeWorktreePath } from "../../projects/git/worktree-path.js";
import { GitRepositoryService, OriginFetchError } from "../../projects/git/git-repository-service.js";
import { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import { ThreadStartupFetchDecisions } from "../../thread-startup/thread-startup-fetch-decisions.js";
import { ThreadBranchingService, type BranchedThreadLifecycle } from "../../projects/worktrees/thread-branching-service.js";
import { PlanTurnService } from "../planning/plan-turn-service.js";
import { verifyPullRequestPick, type PullRequestPickPorts, type VerifiedPullRequestPick } from "./pull-request-pick.js";
import { ThreadStartupConflictError, ThreadStartupService } from "../../thread-startup/thread-startup-service.js";
import { DatabaseWriteOutcomeUnknown } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import {
  TURN_ADMISSION_DISPATCH_COORDINATOR,
  type SendMessageCommand,
  TurnAdmissionDispatchCoordinator,
} from "./turn-admission-dispatch-coordinator.js";

const nonterminalStartupStates = new Set(["pending", "running", "blocked"]);

/** Command that provisions a thread and starts its first runtime turn. */
export type CreateAndSendCommand = Omit<
  CreateAndSendInput,
  "model" | "permissionMode" | "provider"
> & {
  model?: string;
  permissionMode?: PermissionMode | "default";
  provider?: ProviderId;
  /** Trusted task title; ordinary composer starts derive their title from content. */
  title?: string;
};

/** Trusted feature metadata, never populated from create-and-send wire params. */
export interface CreateAndSendOptions {
  lineage?: ThreadCreateLineage;
  setupSkip?: SendMessageCommand["setupSkip"];
  turn?: Required<Pick<SendMessageCommand, "sourceTurnId" | "sourceThreadId" | "sourceProviderId" | "originSourceTurnId">>;
  worktreeStart?: { commit: string };
  planImplement?: { requestId: string };
  messageId?: string;
}

/** A newly provisioned thread plus its first admitted runtime command. */
export type CreatedInitialTurn =
  | { readonly kind: "queued"; readonly thread: Thread & { warnings?: string[] }; readonly startupId?: string }
  | { readonly kind: "replay"; readonly thread: Thread; readonly startupId: string }
  | { readonly kind: "dispatch"; readonly thread: Thread & { warnings?: string[] }; readonly command: SendMessageCommand; readonly startupId?: string };

/** Input for a direct or managed-worktree thread provisioned before its first turn. */
export interface CreateThreadForTurnInput {
  lineage?: ThreadCreateLineage;
  workspaceId: string;
  title: string;
  mode: "direct" | "worktree";
  branch: string;
  /** Commit-ish used for a detached checkout while preserving branch as its review base. */
  startPoint?: string;
  worktreeBranchMode?: "branchless" | "named";
  provider: ProviderId;
  model: string;
  permissionMode: PermissionMode | "default";
  approvalReviewMode?: ApprovalReviewMode;
  reasoningLevel?: ReasoningLevel;
  interactionMode?: InteractionMode;
  orchestrationMode?: OrchestrationMode;
  thinking?: boolean;
  fastMode?: boolean;
  devinMode?: DevinMode;
}

interface BranchedInitialTurnParams {
  titleSeeded: boolean;
  options?: CreateAndSendOptions;
  workspaceId: string;
  content: string;
  model: string;
  permissionMode: PermissionMode | "default";
  approvalReviewMode?: ApprovalReviewMode;
  mode: "direct" | "worktree";
  branch: string;
  startFromOrigin?: boolean;
  /** The pick this start fetches and links; the repository is lowercased so the fingerprint ignores case. */
  pullRequest?: PullRequestPick;
  worktreeBranchMode?: "branchless" | "named";
  existingWorktreePath?: string;
  existingWorktreeBaseBranch?: string;
  attachments: SendMessageCommand["attachments"];
  reasoningLevel?: ReasoningLevel;
  provider: ProviderId;
  interactionMode?: InteractionMode;
  parentThreadId: string | undefined;
  forkedFromMessageId?: string;
  title: string;
  thinking?: boolean;
  fastMode?: boolean;
  devinMode?: DevinMode;
  displayContent?: string;
  mentions: SendMessageCommand["mentions"];
  previewAnnotations?: SendMessageCommand["previewAnnotations"];
  selectedTextComments?: SendMessageCommand["selectedTextComments"];
  goalObjective?: string;
  orchestrationMode?: OrchestrationMode;
}

class StartupCancelledError extends Error {
  readonly code = "startup_cancelled";
  constructor() {
    super("Thread startup was cancelled");
  }
}

/** GitHub names are case-insensitive, so the pick's repository is compared and recorded in lowercase. */
function normalizedPick(pick: CreateAndSendCommand["pullRequest"]): CreateAndSendCommand["pullRequest"] {
  return pick && { ...pick, repository: pick.repository.toLowerCase() };
}

function initialBranch(command: CreateAndSendCommand): string {
  if (command.mode === "worktree" && !command.existingWorktreePath && !command.branch?.trim()) {
    throw new Error("Worktree mode requires a non-empty branch");
  }
  return command.branch ?? "main";
}

/** Owns persistence and worktree provisioning for a thread before first-turn admission. */
@injectable()
export class ThreadCreationCoordinator {
  private readonly inFlightStartups = new Map<string, { fingerprint: string; result: Promise<CreatedInitialTurn> }>();

  constructor(
    @inject(ThreadRepo) private readonly threads: ThreadRepo,
    private readonly threadService: () => ThreadService,
    @inject(TURN_ADMISSION_DISPATCH_COORDINATOR) private readonly admissions: Pick<TurnAdmissionDispatchCoordinator, "admitInitialAutomaticTurn" | "createAttachedExistingWorktreeThread">,
    private readonly gitRepository: Pick<GitRepositoryService, "fetchPullRequestHead" | "fetchOriginTrackingBranch" | "resolveOriginRepository">,
    @inject(WorkspaceRepo) private readonly workspaces: Pick<WorkspaceRepo, "findById">,
    @inject(ThreadStartupFetchDecisions) private readonly fetchDecisions: ThreadStartupFetchDecisions,
    private readonly branching?: () => ThreadBranchingService | undefined,
    private readonly plans: () => PlanTurnService | undefined = () => undefined,
    private readonly startups: () => ThreadStartupService | undefined = () => undefined,
    private readonly pullRequestPicks: () => PullRequestPickPorts | undefined = () => undefined,
    private readonly threadTitleService: Pick<ThreadTitleService, "generateInitialTitle"> = { generateInitialTitle: async () => {} },
  ) {}

  /** Provision a thread and prepare its first command without acquiring runtime authority. */
  async createInitialTurn(command: CreateAndSendCommand, options?: CreateAndSendOptions): Promise<CreatedInitialTurn> {
    const params = this.initialTurnParams(command);
    params.options = options;
    this.validateSetupSkip(params);
    this.validateWorktreeStart(params);
    if (!command.startupId) return this.provisionInitialTurn(command, params, undefined, await this.verifyPick(params));

    const fingerprint = NodeCrypto.createHash("sha256").update(JSON.stringify(params)).digest("hex");
    const inFlight = this.inFlightStartups.get(command.startupId);
    if (inFlight) {
      if (inFlight.fingerprint !== fingerprint) throw new ThreadStartupConflictError(command.startupId);
      const created = await inFlight.result;
      return { kind: "replay", thread: created.thread, startupId: command.startupId };
    }
    const result = this.startAndProvisionInitialTurn(command, params, fingerprint);
    this.inFlightStartups.set(command.startupId, { fingerprint, result });
    try {
      return await result;
    } finally {
      this.inFlightStartups.delete(command.startupId);
    }
  }

  private validateSetupSkip(params: BranchedInitialTurnParams): void {
    const skip = params.options?.setupSkip;
    if (!skip) return;
    const source = this.threads.findById(skip.sourceThreadId);
    if (params.parentThreadId || params.mode !== "worktree" || !params.existingWorktreePath
      || !source || source.deleted_at || !source.worktree_path
      || normalizeWorktreePath(source.worktree_path, hostRuntime.platform)
        !== normalizeWorktreePath(params.existingWorktreePath, hostRuntime.platform)) {
      throw new Error("Setup-skipping threads must attach to their source worktree");
    }
  }

  private validateWorktreeStart(params: BranchedInitialTurnParams): void {
    const start = params.options?.worktreeStart;
    if (!start) return;
    if (params.mode !== "worktree" || params.existingWorktreePath || params.parentThreadId
      || params.startFromOrigin || params.worktreeBranchMode === "named"
      || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(start.commit)) {
      throw new Error("Plan implementation requires a detached worktree at a commit");
    }
  }

  private async startAndProvisionInitialTurn(command: CreateAndSendCommand, params: BranchedInitialTurnParams, fingerprint: string): Promise<CreatedInitialTurn> {
    // A startup that already exists is a replay: it keeps the pick it started with and must not re-ask the repository.
    const replaying = command.startupId !== undefined && this.startups()?.get(command.startupId) != null;
    const pick = replaying ? undefined : await this.verifyPick(params);
    const started = await this.startStartup(command, params, fingerprint);
    return started?.existing ? this.replayStartup(started.startup) : this.provisionInitialTurn(command, params, started?.startup, pick);
  }

  /**
   * Rejects a picked pull request the workspace repository no longer matches, before any startup record, fetch,
   * thread, or turn exists. A pick the new checkout cannot carry is ignored, as its fetch step always was.
   */
  private async verifyPick(params: BranchedInitialTurnParams): Promise<VerifiedPullRequestPick | undefined> {
    if (!params.pullRequest || params.existingWorktreePath || params.parentThreadId) return undefined;
    const workspace = this.workspaces.findById(params.workspaceId);
    if (!workspace) throw new Error(`Workspace not found: ${params.workspaceId}`);
    const ports = this.pullRequestPicks();
    if (!ports) throw new Error("Pull request picks are not configured");
    return verifyPullRequestPick(params.pullRequest, workspace.path, this.gitRepository, ports.targets);
  }

  /** Enter the first runtime phase after direct thread provisioning. */
  async startInitialAgent(startupId: string | undefined): Promise<void> {
    if (startupId) await this.startups()?.advance(startupId, "agent");
  }

  /**
   * Settle a startup whose cancellation vetoed its first turn at admission. Intent can land after the last
   * coordinator checkpoint, and a vetoed turn produces no provider frame for the agent-phase observer.
   * Returns whether cancellation was requested.
   */
  async settleVetoedAgent(startupId: string | undefined): Promise<boolean> {
    if (!startupId || !this.startups()?.isCancellationRequested(startupId)) return false;
    await this.startups()?.markCancelled(startupId);
    return true;
  }

  /** Complete a startup whose initial command was handled without a provider turn, so no provider frame will come. */
  async completeHandledInitialCommand(startupId: string | undefined): Promise<void> {
    if (startupId) await this.startups()?.complete(startupId);
  }

  /** Preserve an initial provider dispatch failure on its current startup phase. */
  async failInitialAgent(startupId: string | undefined): Promise<void> {
    if (startupId) await this.startups()?.fail(startupId, {
      code: "AGENT_START_FAILED",
      message: "Agent startup failed",
      retryable: true,
    });
  }

  /** Advance a released automatic Setup Turn into agent startup. */
  async startQueuedAgent(threadId: string): Promise<string | null | undefined> {
    const startup = this.startups()?.findByThreadId(threadId);
    if (!startup) return undefined;
    if (startup.cancellation === "requested") {
      if (nonterminalStartupStates.has(startup.state)) {
        await this.startups()?.markCancelled(startup.startupId);
      }
      return null;
    }
    if (startup.state !== "running") return undefined;
    if (startup.phase === "setup") {
      await this.startups()?.advance(startup.startupId, "agent");
    }
    return startup.startupId;
  }

  /**
   * Confirm that cancellation has not won before the queued provider turn reserves runtime ownership.
   * A released queued Turn persists user intent, so only cancellation may veto it: when the startup
   * already reached a terminal non-cancelled state, the Turn drains as an ordinary send rather than
   * being dropped after claim.
   */
  canAdmitQueuedAgent(threadId: string, startupId: string | undefined): boolean {
    const startup = this.startups()?.findByThreadId(threadId);
    if (!startup) return startupId === undefined;
    if (startup.cancellation === "requested" || startup.state === "cancelled") {
      return false;
    }
    if (startupId === undefined) return true;
    if (startup.startupId !== startupId) return false;
    return startup.state !== "running" || startup.phase === "agent";
  }

  private initialTurnParams(command: CreateAndSendCommand): BranchedInitialTurnParams {
    const {
      workspaceId,
      content,
      model = "claude-sonnet-4-6",
      permissionMode = "default",
      approvalReviewMode,
      mode = "direct",
      startFromOrigin,
      pullRequest,
      worktreeBranchMode = "branchless",
      existingWorktreePath,
      existingWorktreeBaseBranch,
      attachments = [],
      reasoningLevel,
      provider = "claude",
      interactionMode,
      parentThreadId,
      forkedFromMessageId,

      thinking,
      fastMode,
      devinMode,
      displayContent,
      mentions = [],
      previewAnnotations,
      selectedTextComments,
      goalObjective,
      orchestrationMode,
    } = command;
    const params: BranchedInitialTurnParams = {
      workspaceId, content, model, permissionMode, approvalReviewMode, mode, branch: initialBranch(command), startFromOrigin,
      pullRequest: normalizedPick(pullRequest), worktreeBranchMode,
      existingWorktreePath, existingWorktreeBaseBranch, attachments, reasoningLevel,
      provider, interactionMode, parentThreadId, forkedFromMessageId,
      title: command.title ?? titleFrom(displayContent ?? content),
      titleSeeded: command.title === undefined,
      thinking, fastMode, devinMode, displayContent, mentions,
      previewAnnotations, selectedTextComments, goalObjective, orchestrationMode,
    };
    return params;
  }

  private async createStandaloneInitialTurn(
    command: CreateAndSendCommand,
    params: BranchedInitialTurnParams,
    startup?: ThreadStartup,
    pick?: VerifiedPullRequestPick,
  ): Promise<CreatedInitialTurn> {
    const startupId = startup?.startupId;
    const creation: CreateThreadForTurnInput = {
      lineage: params.options?.lineage,
      workspaceId: params.workspaceId,
      title: params.title,
      mode: params.mode,
      branch: params.branch,
      worktreeBranchMode: params.startFromOrigin ? "branchless" : params.worktreeBranchMode,
      provider: params.provider,
      model: params.model,
      permissionMode: params.permissionMode,
      reasoningLevel: params.reasoningLevel,
      interactionMode: params.interactionMode,
      orchestrationMode: params.orchestrationMode,
      thinking: params.thinking,
      fastMode: params.fastMode,
      devinMode: params.devinMode,
    };
    try {
      await this.fetchInitialBranch(params, startupId, pick);
      const startPoint = await this.resolveStartPoint(params, startupId);
      const thread = await this.linkPickedPullRequest(
        await this.createStandaloneThread(params, { ...creation, startPoint }, startupId), pick);
      this.generateTitle(params, thread);
      await this.startManagedSetup(startupId, startup?.kind);
      if (params.options?.setupSkip) {
        await this.skipImplementSetup(params, startupId);
        return this.initialTurnResult(command, params, thread, { kind: "not-managed" }, startupId);
      }
      const automatic = await this.admitInitialTurn(command, params, thread.id);
      return this.initialTurnResult(command, params, thread, automatic, startupId);
    } catch (error) {
      if (error instanceof StartupCancelledError || error instanceof DatabaseWriteOutcomeUnknown) throw error;
      await this.failStartup(startupId, error);
      throw error;
    }
  }

  private async skipImplementSetup(params: BranchedInitialTurnParams, startupId: string | undefined): Promise<void> {
    this.validateSetupSkip(params);
    if (startupId) await this.startups()?.skip(startupId, "setup", {
      phase: "setup", skipReason: params.options?.setupSkip?.reason,
    });
    await this.cancelIfRequested(startupId);
  }

  private async resolveStartPoint(params: BranchedInitialTurnParams, startupId: string | undefined): Promise<string | undefined> {
    return params.options?.worktreeStart?.commit
      ?? (params.startFromOrigin ? await this.fetchOrigin(params, startupId) : undefined);
  }

  /** Create and configure a thread without starting a provider runtime. */
  async create(input: CreateThreadForTurnInput, startupId?: string): Promise<Thread & { warnings?: string[] }> {
    const startupService = startupId ? this.startups() : undefined;
    const created = input.mode === "worktree"
      ? await this.createManagedThread(input, startupId)
      : startupId && startupService
        ? await startupService.createAndBindThread(startupId, { args: [
          input.workspaceId, input.title, "direct", input.branch, true, input.provider, input.lineage, undefined, undefined,
        ] })
        : await this.threads.create(input.workspaceId, input.title, "direct", input.branch, true, input.provider, input.lineage);
    return this.configure(created, input);
  }

  private generateTitle(params: BranchedInitialTurnParams, thread: Thread): void {
    if (!params.titleSeeded) return;
    const cwd = thread.worktree_path || this.workspaces.findById(params.workspaceId)?.path || process.cwd();
    void this.threadTitleService.generateInitialTitle({
      threadId: thread.id, seed: params.title, content: params.displayContent ?? params.content, cwd,
    });
  }

  private async createStandaloneThread(
    params: BranchedInitialTurnParams,
    creation: CreateThreadForTurnInput,
    startupId: string | undefined,
  ): Promise<Thread & { warnings?: string[] }> {
    if (!params.existingWorktreePath) return await this.create(creation, startupId);
    const startupService = this.startups();
    const attached = await this.admissions.createAttachedExistingWorktreeThread({
      workspaceId: params.workspaceId,
      title: params.title,
      existingWorktreePath: params.existingWorktreePath,
      provider: params.provider,
      baseBranch: params.existingWorktreeBaseBranch,
      lineage: creation.lineage,
    }, startupId && startupService ? (input) => startupService.createAndBindThread(startupId, input) : undefined);
    const thread = await this.configure(attached, creation);
    if (startupId) {
      await this.startups()?.bindThread(startupId, thread.id);
      await this.startups()?.advance(startupId, "worktree", worktreeDetail(thread.worktree_path ?? params.existingWorktreePath, "opened"));
    }
    await this.cancelIfRequested(startupId);
    return thread;
  }

  private async startManagedSetup(startupId: string | undefined, kind: string | undefined): Promise<void> {
    if (!startupId || (kind !== "managed-worktree" && kind !== "attached-worktree")) return;
    await this.startups()?.advance(startupId, "setup");
  }

  /** Commit the picked pull request's link before the first turn is admitted, so the thread never runs without it. */
  private async linkPickedPullRequest<T extends Thread>(thread: T, pick: VerifiedPullRequestPick | undefined): Promise<T> {
    if (!pick) return thread;
    const links = this.pullRequestPicks()?.links;
    if (!links) throw new Error("Pull request picks are not configured");
    const result = await links.link(thread.id, pick.link, "manual");
    if (result.outcome !== "linked" && result.outcome !== "alreadyLinked") {
      throw new Error(`Could not link #${pick.pick.number} to the new thread: ${result.outcome}`);
    }
    return { ...thread, pull_requests: result.links };
  }

  private async fetchInitialBranch(
    params: BranchedInitialTurnParams,
    startupId: string | undefined,
    pick: VerifiedPullRequestPick | undefined,
  ): Promise<void> {
    if (!pick) return;
    if (startupId) await this.startups()?.advance(startupId, "fetch");
    try {
      await this.gitRepository.fetchPullRequestHead(params.workspaceId, {
        remoteUrl: pick.remoteUrl, number: pick.pick.number, branch: params.branch,
      });
    } catch (cause) {
      if (startupId) {
        await this.startups()?.fail(startupId, {
          code: "FETCH_FAILED", message: "Git fetch failed", retryable: true,
          detail: startupErrorDetail(cause),
        });
      }
      throw cause;
    }
    await this.cancelIfRequested(startupId);
  }

  private async fetchOrigin(params: BranchedInitialTurnParams, startupId: string | undefined): Promise<string | undefined> {
    const workspace = this.workspaces.findById(params.workspaceId);
    if (!workspace) throw new Error(`Workspace not found: ${params.workspaceId}`);
    if (startupId) await this.startups()?.advance(startupId, "fetch");
    for (;;) {
      await this.cancelIfRequested(startupId);
      try {
        await this.gitRepository.fetchOriginTrackingBranch(workspace.path, params.branch);
      } catch (error) {
        await this.cancelIfRequested(startupId);
        const startups = this.startups();
        if (!startupId || !startups) throw error;
        const decision = await this.waitForFetchDecision(startups, startupId, params.branch, error);
        await this.cancelIfRequested(startupId);
        if (decision === "continue") {
          await startups.skip(startupId, "fetch");
          await this.cancelIfRequested(startupId);
          return undefined;
        }
        await startups.resume(startupId);
        continue;
      }
      await this.cancelIfRequested(startupId);
      return `refs/remotes/origin/${params.branch}`;
    }
  }

  private waitForFetchDecision(startups: ThreadStartupService, startupId: string, branch: string, error: unknown) {
    return this.fetchDecisions.wait(startupId, async () => {
      await startups.block(startupId, {
        code: "start_from_origin_failed",
        message: error instanceof OriginFetchError ? error.message : "Could not fetch from origin.",
        detail: error instanceof OriginFetchError ? (error.detail || error.message) : startupErrorDetail(error),
        actions: ["retry", "continue"],
      }, { phase: "fetch", ref: `origin/${branch}`, branch });
      if (startups.isCancellationRequested(startupId)) this.fetchDecisions.cancel(startupId);
    });
  }

  private async admitInitialTurn(
    command: CreateAndSendCommand,
    params: BranchedInitialTurnParams,
    threadId: string,
  ) {
    return await this.admissions.admitInitialAutomaticTurn({
      ...command,
      ...params.options?.turn,
      messageId: params.options?.messageId,
      planImplement: params.options?.planImplement,
      threadId,
      content: params.content,
      permissionMode: params.permissionMode,
      model: params.model,
      attachments: params.attachments,
      provider: params.provider,
      reasoningLevel: params.reasoningLevel,
      interactionMode: params.interactionMode,
      thinking: params.thinking,
      displayContent: params.displayContent,
      mentions: params.mentions,
      previewAnnotations: params.previewAnnotations,
      selectedTextComments: params.selectedTextComments,
      goalObjective: params.goalObjective,
      orchestrationMode: params.orchestrationMode,
      fastMode: params.fastMode,
      devinMode: params.devinMode,
    });
  }

  private initialTurnResult(
    command: CreateAndSendCommand,
    params: BranchedInitialTurnParams,
    thread: Thread & { warnings?: string[] },
    automatic: Awaited<ReturnType<TurnAdmissionDispatchCoordinator["admitInitialAutomaticTurn"]>>,
    startupId: string | undefined,
  ): CreatedInitialTurn {
    if (automatic.kind === "queued") return { kind: "queued", thread, ...(startupId ? { startupId } : {}) };
    return {
      kind: "dispatch",
      thread,
      ...(startupId ? { startupId } : {}),
      command: {
        ...command,
        ...params.options?.turn,
        planImplement: params.options?.planImplement,
        messageId: params.options?.messageId,
        setupSkip: params.options?.setupSkip,
        threadId: thread.id,
        content: params.content,
        permissionMode: params.permissionMode,
        approvalReviewMode: params.approvalReviewMode,
        model: params.model,
        attachments: automatic.kind === "ready" ? [] : params.attachments,
        provider: params.provider,
        reasoningLevel: params.reasoningLevel,
        interactionMode: params.interactionMode,
        thinking: params.thinking,
        displayContent: params.displayContent,
        mentions: params.mentions,
        previewAnnotations: params.previewAnnotations,
        selectedTextComments: params.selectedTextComments,
        goalObjective: params.goalObjective,
        orchestrationMode: params.orchestrationMode,
        devinMode: params.devinMode,
        ...(automatic.kind === "ready" ? {
          persistedAttachmentData: automatic.attachments,
          cleanupPersistedAttachmentsOnHandledCommand: true,
        } : {}),
      },
    };
  }

  private async createManagedThread(
    input: CreateThreadForTurnInput,
    startupId: string | undefined,
  ): Promise<Thread & { warnings?: string[] }> {
    const created = await this.threadService().create(input.workspaceId, input.title, "worktree", input.branch, {
      branchless: input.startPoint !== undefined || input.worktreeBranchMode !== "named",
      startPoint: input.startPoint,
      lineage: input.lineage,
      provider: input.provider,
      ...this.managedLifecycle(startupId),
    });
    if (startupId && created.worktree_path) {
      await this.startups()?.advance(startupId, "worktree", worktreeDetail(created.worktree_path, "created"));
    }
    if (startupId && this.startups()?.isCancellationRequested(startupId)) {
      await this.threadService().delete(created.id, true);
      await this.startups()?.markCancelled(startupId);
      throw new StartupCancelledError();
    }
    return created;
  }

  private managedLifecycle(startupId: string | undefined): { lifecycle?: { onThreadPersisted(thread: Thread): Promise<void> } } {
    if (!startupId) return {};
    return {
      lifecycle: {
        onThreadPersisted: async (thread) => {
          await this.startups()?.bindThread(startupId, thread.id);
          await this.startups()?.advance(startupId, "worktree", worktreeDetail(thread.worktree_path, "created"));
          await this.cancelIfRequested(startupId);
        },
      },
    };
  }

  private async startStartup(command: CreateAndSendCommand, params: BranchedInitialTurnParams, fingerprint?: string) {
    if (!command.startupId) return undefined;
    const startupService = this.startups();
    if (!startupService) return undefined;
    const existing = startupService.get(command.startupId) !== null;
    const startup = await startupService.start({
      startupId: command.startupId,
      workspaceId: params.workspaceId,
      kind: params.existingWorktreePath
        ? "attached-worktree"
        : params.mode === "worktree" ? "managed-worktree" : "direct",
      fetch: params.startFromOrigin ? { ref: `origin/${params.branch}`, branch: params.branch }
        : params.pullRequest !== undefined && !params.existingWorktreePath && !params.parentThreadId ? {
        ref: `pull/${params.pullRequest.number}/head`,
        pullRequestNumber: params.pullRequest.number,
        pullRequestRepository: params.pullRequest.repository,
        branch: params.branch,
      } : undefined,
    }, fingerprint);
    if (!existing) {
      await startupService.advance(startup.startupId, "thread");
      await this.cancelIfRequested(startup.startupId);
    }
    return { startup, existing };
  }

  private provisionInitialTurn(
    command: CreateAndSendCommand,
    params: BranchedInitialTurnParams,
    startup?: ThreadStartup,
    pick?: VerifiedPullRequestPick,
  ): Promise<CreatedInitialTurn> {
    if (params.parentThreadId) {
      return this.createBranchedInitialTurn(params as BranchedInitialTurnParams & { parentThreadId: string }, startup);
    }
    return this.createStandaloneInitialTurn(command, params, startup, pick);
  }

  private replayStartup(startup: ThreadStartup): CreatedInitialTurn {
    const thread = startup.threadId ? this.threads.findById(startup.threadId) : null;
    if (thread?.deleted_at) throw new Error(`Startup ${startup.startupId} belongs to a deleted thread`);
    if (startup.state === "interrupted") {
      throw new Error(`Startup ${startup.startupId} was interrupted; inspect the workspace before retrying`);
    }
    if (startup.state === "failed" || startup.state === "cancelled") {
      throw new Error(`Startup ${startup.startupId} failed or was cancelled; retry with a new startup ID`);
    }
    if (!thread) {
      throw new Error(`Startup ${startup.startupId} has no available thread yet; wait for its status to settle`);
    }
    return { kind: "replay", thread, startupId: startup.startupId };
  }

  private async cancelIfRequested(startupId: string | undefined): Promise<void> {
    if (!startupId || !this.startups()?.isCancellationRequested(startupId)) return;
    await this.startups()?.markCancelled(startupId);
    throw new StartupCancelledError();
  }

  private async failStartup(startupId: string | undefined, cause: unknown): Promise<void> {
    if (!startupId) return;
    const startup = this.startups()?.get(startupId);
    if (!startup || startup.state === "blocked") return;
    const error = startup.phase === "thread" || startup.phase === "fetch"
      ? { code: "THREAD_CREATE_FAILED", message: "Thread creation failed", retryable: true }
      : startup.phase === "worktree"
        ? { code: "WORKTREE_PREPARATION_FAILED", message: "Worktree preparation failed", retryable: true }
        : { code: "SETUP_ADMISSION_FAILED", message: "Project Setup admission failed", retryable: true };
    await this.startups()?.fail(startupId, { ...error, detail: startupErrorDetail(cause) });
  }

  /** Apply first-turn provider settings to an already-provisioned thread. */
  async configure(
    created: Thread & { warnings?: string[] },
    input: CreateThreadForTurnInput,
  ): Promise<Thread & { warnings?: string[] }> {
    await this.threads.updateModel(created.id, input.model);
    await this.threads.updateSettings(created.id, this.settings(input));
    return this.configuredThread(created, input);
  }

  private configuredThread(
    created: Thread & { warnings?: string[] },
    input: CreateThreadForTurnInput,
  ): Thread & { warnings?: string[] } {
    return {
      ...created,
      provider: input.provider,
      model: input.model,
      ...this.retainedSettings(created, input),
      ...this.fastModeSetting(created, input),
      ...this.warnings(created),
    };
  }

  private retainedSettings(created: Thread, input: CreateThreadForTurnInput) {
    return {
      reasoning_level: input.reasoningLevel ?? created.reasoning_level,
      interaction_mode: input.interactionMode ?? created.interaction_mode,
      orchestration_mode: input.orchestrationMode ?? created.orchestration_mode,
      permission_mode: input.permissionMode === "default" ? created.permission_mode : input.permissionMode,
      thinking: input.thinking ?? created.thinking,
      devin_mode: input.devinMode ?? created.devin_mode,
    };
  }

  private fastModeSetting(created: Thread, input: CreateThreadForTurnInput) {
    return {
      fast_mode: input.fastMode ?? created.fast_mode,
    };
  }

  private warnings(created: Thread & { warnings?: string[] }) {
    return created.warnings?.length ? { warnings: created.warnings } : {};
  }

  private coreSettings(input: CreateThreadForTurnInput) {
    return {
      ...(input.reasoningLevel !== undefined && { reasoning_level: input.reasoningLevel }),
      ...(input.interactionMode !== undefined && { interaction_mode: input.interactionMode }),
      ...(input.orchestrationMode !== undefined && { orchestration_mode: input.orchestrationMode }),
      ...(input.permissionMode !== "default" && { permission_mode: input.permissionMode }),
      ...(input.thinking !== undefined && { thinking: input.thinking }),
      ...(input.fastMode !== undefined && { fast_mode: input.fastMode }),
    };
  }

  private providerScopedSettings(input: CreateThreadForTurnInput) {
    return {
      ...(input.provider === "devin" && input.devinMode !== undefined && { devin_mode: input.devinMode }),
    };
  }

  private settings(input: CreateThreadForTurnInput) {
    return {
      ...this.coreSettings(input),
      ...this.providerScopedSettings(input),
    };
  }

  private async createBranchedInitialTurn(
    params: BranchedInitialTurnParams & { parentThreadId: string },
    startup?: ThreadStartup,
  ): Promise<CreatedInitialTurn> {
    try {
      return await this.provisionBranchedInitialTurn(params, startup);
    } catch (error) {
      if (error instanceof DatabaseWriteOutcomeUnknown) throw error;
      await this.clearRemovedBranchedThreadBinding(startup);
      if (!(error instanceof StartupCancelledError)) await this.failStartup(startup?.startupId, error);
      throw error;
    }
  }

  private async clearRemovedBranchedThreadBinding(startup: ThreadStartup | undefined): Promise<void> {
    if (!startup) return;
    const boundThreadId = this.startups()?.get(startup.startupId)?.threadId;
    if (!boundThreadId) return;
    const thread = this.threads.findById(boundThreadId);
    if (!thread || thread.deleted_at) await this.startups()?.clearThreadBinding(startup.startupId);
  }

  private async initialPlanPrompt(threadId: string, providerId: ProviderId, mode: InteractionMode | undefined, prompt: string): Promise<string> {
    const plans = this.plans();
    if (!plans || mode !== "plan") return prompt;
    await plans.prepareNativeQuestions(threadId, providerId);
    return plans.usesNativeQuestions(threadId) ? prompt : plans.buildQuestionPrompt(prompt);
  }

  private async provisionBranchedInitialTurn(
    params: BranchedInitialTurnParams & { parentThreadId: string },
    startup?: ThreadStartup,
  ): Promise<CreatedInitialTurn> {
    const branching = this.branching?.();
    if (!branching) throw new Error("Thread branching is not configured");
    const provisioned = await branching.create({
      workspaceId: params.workspaceId,
      content: params.content,
      attachments: params.attachments,
      model: params.model,
      permissionMode: params.permissionMode,
      mode: params.mode,
      branch: params.branch,
      worktreeBranchMode: params.worktreeBranchMode,
      existingWorktreePath: params.existingWorktreePath,
      existingWorktreeBaseBranch: params.existingWorktreeBaseBranch,
      reasoningLevel: params.reasoningLevel,
      provider: params.provider,
      interactionMode: params.interactionMode,
      parentThreadId: params.parentThreadId,
      forkedFromMessageId: params.forkedFromMessageId,
      title: params.title,
      thinking: params.thinking,
      fastMode: params.fastMode,
      devinMode: params.devinMode,
      orchestrationMode: params.orchestrationMode,
    }, this.branchedLifecycle(startup));
    await this.finishBranchedStartup(startup, provisioned.thread);
    this.generateTitle(params, provisioned.thread);
    const providerWireOverride = await this.initialPlanPrompt(provisioned.thread.id, params.provider,
      params.interactionMode, params.content);
    return {
      kind: "dispatch",
      ...(startup ? { startupId: startup.startupId } : {}),
      thread: {
        ...provisioned.thread,
        ...(provisioned.warnings?.length ? { warnings: provisioned.warnings } : {}),
      },
      command: {
        threadId: provisioned.thread.id,
        content: params.content,
        permissionMode: params.permissionMode,
        approvalReviewMode: params.approvalReviewMode,
        model: params.model,
        attachments: params.attachments,
        reasoningLevel: params.reasoningLevel,
        provider: params.provider,
        interactionMode: params.interactionMode,
        thinking: provisioned.thinking,
        fastMode: provisioned.fastMode,
        devinMode: provisioned.devinMode,
        providerWireOverride,
        handoffPreamble: provisioned.handoffPreamble,
        displayContent: params.displayContent,
        mentions: params.mentions,
        previewAnnotations: params.previewAnnotations,
        selectedTextComments: params.selectedTextComments,
        goalObjective: params.goalObjective,
        orchestrationMode: params.orchestrationMode,
      },
    };
  }

  private branchedLifecycle(startup: ThreadStartup | undefined): BranchedThreadLifecycle | undefined {
    if (!startup) return undefined;
    const startupService = this.startups();
    if (!startupService) throw new Error(`Startup ${startup.startupId} has no lifecycle service`);
    return {
      createAndBindDirectThread: async (input) => {
        await this.cancelIfRequested(startup.startupId);
        const thread = await startupService.createAndBindThread(startup.startupId, input);
        if (startup.kind === "attached-worktree") {
          await startupService.advance(startup.startupId, "worktree", worktreeDetail(thread.worktree_path, "opened"));
        }
        return thread;
      },
      onManagedThreadPersisted: async (thread) => {
        await this.cancelIfRequested(startup.startupId);
        await startupService.bindThread(startup.startupId, thread.id);
        await startupService.advance(startup.startupId, "worktree", worktreeDetail(thread.worktree_path, "created"));
      },
    };
  }

  private async finishBranchedStartup(startup: ThreadStartup | undefined, thread: Thread): Promise<void> {
    if (!startup) return;
    if (startup.kind === "managed-worktree" && thread.worktree_path) {
      await this.startups()?.advance(startup.startupId, "worktree", worktreeDetail(thread.worktree_path, "created"));
    }
    if (startup.kind === "managed-worktree" || startup.kind === "attached-worktree") {
      await this.startups()?.advance(startup.startupId, "setup");
      await this.startups()?.skip(startup.startupId, "setup", {
        phase: "setup",
      });
    }
    await this.cancelIfRequested(startup.startupId);
  }
}

function worktreeDetail(path: string | null | undefined, mode: "created" | "opened"): ThreadStartupStepDetail | undefined {
  return path ? { phase: "worktree", mode, folderName: NodePath.basename(path), path } : undefined;
}

function startupErrorDetail(error: unknown): string | undefined {
  // execFile's message starts with the command; stderr contains Git's actual cause.
  const stderr = error instanceof Error && "stderr" in error && typeof error.stderr === "string"
    ? error.stderr : undefined;
  const message = stderr?.trim() ? stderr : error instanceof Error ? error.message : String(error);
  return message.split(/\r?\n/).find((line) => line.trim())?.trim().slice(0, 2_000);
}

const MAX_THREAD_TITLE_LENGTH = 200;

/**
 * Derives a fallback thread title from the first line of a user message,
 * cutting at a word boundary when it exceeds {@link MAX_THREAD_TITLE_LENGTH}.
 * Never appends an ellipsis: clients fade titles that overflow their space.
 */
export function titleFrom(content: string): string {
  const firstLine = content.split("\n")[0].trim();
  if (!firstLine) return "New Thread";
  if (firstLine.length <= MAX_THREAD_TITLE_LENGTH) return firstLine;
  const truncated = firstLine.slice(0, MAX_THREAD_TITLE_LENGTH);
  const lastSpace = truncated.lastIndexOf(" ");
  return truncated.slice(0, lastSpace > 0 ? lastSpace : MAX_THREAD_TITLE_LENGTH).trimEnd();
}
