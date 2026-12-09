import * as NodeCrypto from "node:crypto";
import { diag } from "@mcode/shared/diagnostics";
import { DelegateTaskInputSchema, TaskStatusInputSchema, TaskCancelInputSchema, type DelegateTaskInput, type DelegateTaskResult, type TaskStatusInput, type TaskStatusResult, type TaskCancelInput, type TaskCancelResult, type ThreadControlError, type TaskState } from "@mcode/contracts/thread-control";
import { delegatedTaskRosterEntryId, isLiveSubagentStatus, type SubagentRosterEntry, type SubagentStatus } from "@mcode/contracts/models/subagent-roster";
import { ProviderIdSchema, type ReasoningLevel } from "@mcode/contracts/models/settings";
import { type Thread } from "@mcode/contracts/models/thread";
import type { InternalThreadControlAuthority } from "@mcode/thread-orchestration";
import type { ThreadRepo } from "../persistence/thread-repo.js";
import type { ThreadControlService } from "../authority/thread-control-service.js";
import type { ThreadControlApprovalRepo } from "../authority/persistence/thread-control-approval-repo.js";
import type { ThreadStartupService } from "../../thread-startup/thread-startup-service.js";
import { cancelThreadStartup, type CancelThreadStartupDeps } from "../../thread-startup/cancel-thread-startup.js";
import type { GitWorktreeService } from "../../projects/git/git-worktree-service.js";
import type { WorkspaceRepo } from "../../projects/persistence/workspace-repo.js";
import type { CanonicalAgentBoundary } from "../../agents/canonical/canonical-agent-boundary.js";
import { targetRejection, type DelegationTargetResolver } from "../../agents/collaboration/delegation-target-resolver.js";
import { selectReasoningLevel } from "../../agents/collaboration/reasoning-effort-option.js";
import type { ApprovalService } from "../../agents/approvals/approval-service.js";
import type { CreateAndSendCommand, CreateAndSendOptions } from "../../agents/turns/thread-creation-coordinator.js";
import type { DelegatedTaskRepo } from "./delegated-task-repo.js";
import type { DelegatedTask, DelegatedTaskPlan } from "./delegated-task-store.js";
import { deriveTaskState } from "./task-state.js";
import {
  STARTUP_FAILURE_NOTICE_PREFIX, taskNoticeKey, taskNoticeStatus, noticeCovered, renderTaskNotices, selectEntriesWithinBudget, type TaskNoticeEntry,
} from "./task-notice.js";
import type { TurnResumeScheduleStore } from "../../agents/recovery/turn-resume-schedule-store.js";
import type { PlannedRestart } from "../../agents/recovery/planned-restart/index.js";

/** Existing owners used by delegation; the control reference is delayed at composition. */
export interface DelegatedTaskDeps {
  tasks: DelegatedTaskRepo;
  threads: Pick<ThreadRepo, "findById">;
  workspaces: Pick<WorkspaceRepo, "findById">;
  startups: Pick<ThreadStartupService, "get">;
  approvals: ThreadControlApprovalRepo;
  canonical: Pick<CanonicalAgentBoundary, "loadLatestAttempt" | "loadTerminalProjection">;
  resumes: Pick<TurnResumeScheduleStore, "get">;
  plannedRestart: Pick<PlannedRestart, "hasPendingResume" | "pendingResumeTurnIds" | "cancel" | "onReleased">;
  targets: Pick<DelegationTargetResolver, "resolve">;
  git: Pick<GitWorktreeService, "resolveHeadCommit">;
  control: Pick<ThreadControlService, "threadStop" | "publishThreadApproval" | "cancelDelegationApproval">;
  approvalService: Pick<ApprovalService, "listPendingApprovals">;
  cancellation: CancelThreadStartupDeps;
  commands: { createAndSend(command: CreateAndSendCommand, options: CreateAndSendOptions): Promise<Pick<Thread, "id">> };
}

type TaskRejection = { status: "rejected"; error: ThreadControlError };

/** Only the Coordinator's own cancel counts as reading the outcome; a user Stop is still reported to it. */
type CancelOrigin = "coordinator" | "user";

/** A task's notice key as it stood when a Coordinator read it. */
export interface ObservedNotice {
  taskId: string;
  key: string;
}

/** Owns durable delegation admission while startup, turn and approval owners retain lifecycle state. */
export class DelegatedTaskService {
  private readonly launching = new Map<string, Promise<void>>();
  private readonly rosterListeners = new Set<(coordinatorThreadId: string) => void>();

  constructor(private readonly deps: DelegatedTaskDeps) {
    // A dropped or failed restart resume writes no turn event, so the Coordinator would otherwise never hear of it.
    deps.plannedRestart.onReleased((threadId) => this.childChanged(threadId));
  }

  /** Observe task changes for one Coordinator's roster. */
  onRosterChanged(listener: (coordinatorThreadId: string) => void): () => void {
    this.rosterListeners.add(listener);
    return () => { this.rosterListeners.delete(listener); };
  }

  /** Refresh task projections after a committed startup or approval transition. */
  taskChanged(taskId: string): void {
    const task = this.deps.tasks.get(taskId);
    if (task) this.notifyRoster(task.coordinatorThreadId);
  }

  /** Return the reasoning level pinned in a task's launch plan. */
  pinnedReasoningLevel(taskId: string): ReasoningLevel | undefined {
    return this.deps.tasks.get(taskId)?.plan.reasoningLevel;
  }

  /** Derive Coordinators with working or waiting delegated tasks from current lifecycle facts. */
  coordinatorsWithUnfinishedTasks(coordinatorThreadId?: string): ReadonlySet<string> {
    const coordinators = new Set<string>();
    for (const task of this.unfinishedCandidates(coordinatorThreadId)) {
      const { state } = this.snapshot(task);
      if (state.status !== "finished") coordinators.add(task.coordinatorThreadId);
    }
    return coordinators;
  }

  /** Read live statuses from admitted lifecycle facts and inert replay snapshots. */
  liveRosterStatuses(coordinatorThreadId: string): SubagentStatus[] {
    const live = this.unfinishedCandidates(coordinatorThreadId)
      .map((task) => rosterStatus(this.snapshot(task).state))
      .filter(isLiveSubagentStatus);
    const replay = this.deps.tasks.listByCoordinator(coordinatorThreadId)
      .flatMap((task) => task.plan.replay ? [replayRosterStatus(task.plan.replay.state)] : [])
      .filter(isLiveSubagentStatus);
    return [...live, ...replay];
  }

  private unfinishedCandidates(coordinatorThreadId?: string): DelegatedTask[] {
    return this.deps.tasks.listUnfinishedCandidates(coordinatorThreadId, this.deps.plannedRestart.pendingResumeTurnIds());
  }

  /** Refresh the owning Coordinator's roster after a child's approval is published or resolved. */
  childChanged(childThreadId: string): void {
    const coordinatorThreadId = this.deps.threads.findById(childThreadId)?.delegation_coordinator_thread_id;
    if (coordinatorThreadId) this.notifyRoster(coordinatorThreadId);
  }

  /** Enumerate durable receipts for boot recovery without acknowledging results. */
  noticeTasks() { return this.deps.tasks.listAll(); }

  /** Find Coordinators with unread task state after recovery has reconciled claims. */
  coordinatorsWithUncoveredNotices(): string[] {
    const coordinators = new Set<string>();
    for (const task of this.deps.tasks.listAll()) {
      if (this.uncoveredNotice(task)) coordinators.add(task.coordinatorThreadId);
    }
    return [...coordinators];
  }

  /** Whether a Coordinator has task state it has not been sent and no wake is carrying. */
  hasUncoveredNotices(coordinatorThreadId: string): boolean {
    return this.deps.tasks.listByCoordinator(coordinatorThreadId).some((task) => this.uncoveredNotice(task) !== null);
  }

  /** Reserve uncovered snapshots against their delivered basis. */
  async claimNotices(coordinatorThreadId: string, wakeId: string) {
    const candidates = this.deps.tasks.listByCoordinator(coordinatorThreadId).flatMap((task) => {
      const entry = this.uncoveredNotice(task);
      return entry ? [{ entry, taskId: task.taskId, key: entry.key, basis: task.noticeDelivered }] : [];
    });
    if (!candidates.length) return null;
    const fitting = selectEntriesWithinBudget(candidates.slice(0, 32).map((candidate) => candidate.entry));
    const selected = candidates.slice(0, fitting.length);
    const claimed = new Set(await this.deps.tasks.claimNotices(wakeId, selected));
    const entries = selected.filter((candidate) => claimed.has(candidate.taskId)).map((candidate) => candidate.entry);
    return entries.length ? { ...renderTaskNotices(wakeId, entries), hasMore: candidates.length > selected.length } : null;
  }

  /** Mark an accepted wake delivered without overwriting concurrent acknowledgements. */
  settleNotices(wakeId: string) { return this.deps.tasks.settleNotices(wakeId); }

  /** Release a wake that was not accepted. */
  returnNotices(wakeId: string) { return this.deps.tasks.returnNotices(wakeId); }

  /**
   * Capture the notice key of each delegated child the Coordinator is observing.
   * Synchronous so a result that lands after the observation is not mistaken for one the Coordinator saw.
   */
  observeChildren(coordinatorThreadId: string, childThreadIds: readonly string[]): ObservedNotice[] {
    return this.deps.tasks.listByCoordinator(coordinatorThreadId).flatMap((task) => {
      const threadId = this.deps.startups.get(task.taskId)?.threadId;
      const entry = threadId && childThreadIds.includes(threadId) ? this.noticeEntry(task) : null;
      return entry ? [{ taskId: task.taskId, key: entry.key }] : [];
    });
  }

  /** Acknowledge exactly what an observation returned to the Coordinator. */
  async acknowledgeObserved(observed: readonly ObservedNotice[]): Promise<void> {
    for (const { taskId, key } of observed) await this.deps.tasks.acknowledge(taskId, key);
  }

  private notifyRoster(coordinatorThreadId: string): void {
    for (const listener of this.rosterListeners) listener(coordinatorThreadId);
  }

  /** Project the same original task state used by task_status. */
  rosterEntries(coordinatorThreadId: string): SubagentRosterEntry[] {
    const callsByTurn = new Map<string, ReturnType<DelegatedTaskRepo["sourceCalls"]>>();
    return this.deps.tasks.listByCoordinator(coordinatorThreadId).map((task) => {
      const replay = task.plan.replay;
      if (replay) return this.replayRosterEntry(task, replay);
      const call = this.sourceCall(coordinatorThreadId, task, callsByTurn);
      return this.currentRosterEntry(task, call);
    });
  }

  private currentRosterEntry(task: DelegatedTask, call: ReturnType<DelegatedTaskRepo["sourceCalls"]>[number] | undefined): SubagentRosterEntry {
    const snapshot = this.snapshot(task);
    const status = rosterStatus(snapshot.state);
    return {
      id: delegatedTaskRosterEntryId(task.taskId), provider: task.plan.providerId, model: task.plan.modelId,
      title: task.plan.title, prompt: task.plan.prompt, subagentType: null, reasoningEffort: task.plan.reasoningLevel ?? null, stepCount: 0, latestStep: null, resultSummary: null,
      status, startedAt: new Date(task.createdAt).toISOString(),
      endedAt: this.latestAttempt(task)?.endedAt ?? null,
      tier: snapshot.threadId ? "transcript" : "meta", canStop: isLiveSubagentStatus(status),
      childThreadId: snapshot.threadId ?? null, sourceToolCallId: call?.id ?? null,
      sourceMessageId: call?.messageId ?? null, parentEntryId: null,
    };
  }

  private replayRosterEntry(task: DelegatedTask, replay: NonNullable<DelegatedTaskPlan["replay"]>): SubagentRosterEntry {
    return {
      id: delegatedTaskRosterEntryId(task.taskId), provider: task.plan.providerId, model: task.plan.modelId,
      title: task.plan.title, prompt: task.plan.prompt, subagentType: null, reasoningEffort: task.plan.reasoningLevel ?? null,
      stepCount: 0, latestStep: null, resultSummary: null, status: replayRosterStatus(replay.state),
      startedAt: new Date(task.createdAt).toISOString(), endedAt: replay.endedAt,
      tier: replay.childThreadId ? "transcript" : "meta", canStop: false,
      childThreadId: replay.childThreadId, sourceToolCallId: replay.sourceToolCallId,
      sourceMessageId: replay.sourceMessageId, parentEntryId: null,
    };
  }

  private sourceCall(
    coordinatorThreadId: string,
    task: DelegatedTask,
    callsByTurn: Map<string, ReturnType<DelegatedTaskRepo["sourceCalls"]>>,
  ): ReturnType<DelegatedTaskRepo["sourceCalls"]>[number] | undefined {
    let calls = callsByTurn.get(task.plan.creatorTurnId);
    if (!calls) {
      calls = this.deps.tasks.sourceCalls(coordinatorThreadId, task.plan.creatorTurnId);
      callsByTurn.set(task.plan.creatorTurnId, calls);
    }
    return calls.find((source) => source.clientRequestId === task.clientRequestId);
  }

  /** Claim or replay a pinned task without repeating launch side effects. */
  async delegate(authority: InternalThreadControlAuthority, input: DelegateTaskInput): Promise<DelegateTaskResult> {
    const parsed = DelegateTaskInputSchema().parse(input);
    const fingerprint = NodeCrypto.createHash("sha256").update(JSON.stringify(parsed)).digest("hex");
    const existing = this.deps.tasks.findByRequest(authority.sourceThreadId, parsed.clientRequestId);
    if (existing) return this.replay(existing, fingerprint);
    if (authority.permissionMode === "supervised" && parsed.permissionMode === "full") {
      return rejection("forbidden", "A delegated task cannot exceed its Coordinator's permission mode");
    }
    const plan = await this.preparePlan(authority, parsed);
    if ("status" in plan) return plan;
    const claimed = await this.deps.tasks.claim({
      coordinatorThreadId: authority.sourceThreadId, clientRequestId: parsed.clientRequestId,
      inputFingerprint: fingerprint, plan,
    });
    if (claimed.kind === "conflict") return rejection("conflict", "clientRequestId already names a different task");
    diag.emit("delegate.task", { th: authority.sourceThreadId }, () => ({
      step: "claimed", taskId: claimed.task.taskId, provider: plan.providerId, model: plan.modelId, checkout: plan.checkout.kind,
    }));
    this.notifyRoster(claimed.task.coordinatorThreadId);
    await this.advance(claimed.task);
    return this.receipt(claimed.task);
  }

  /** Read the task's latest canonical attempt, including resumable Interrupted outcomes. */
  async status(authority: InternalThreadControlAuthority, input: TaskStatusInput): Promise<TaskStatusResult> {
    const { taskId } = TaskStatusInputSchema().parse(input);
    const task = this.deps.tasks.find(taskId, authority.sourceThreadId);
    if (!task) return notFound();
    return this.report(task);
  }

  /** Cancel pending admission or use the existing stop authority for a bound child. */
  async cancel(authority: InternalThreadControlAuthority, input: TaskCancelInput): Promise<TaskCancelResult> {
    const { taskId } = TaskCancelInputSchema().parse(input);
    const task = this.deps.tasks.find(taskId, authority.sourceThreadId);
    if (!task) return notFound();
    return this.cancelTask(task, (threadId) => this.deps.control.threadStop(authority, { threadId }), "coordinator");
  }

  /** Stop an owned delegated child with authenticated user authority. */
  async stopForUser(coordinatorThreadId: string, childThreadId: string): Promise<boolean> {
    const tasks = this.deps.tasks.listByCoordinator(coordinatorThreadId);
    if (tasks
      .some((task) => task.plan.replay?.childThreadId === childThreadId)) throw new Error("Replay threads are read-only");
    const task = tasks.find((candidate) => this.deps.startups.get(candidate.taskId)?.threadId === childThreadId);
    if (!task) return false;
    await this.cancelTask(task, async (threadId) => {
      const startup = this.deps.startups.get(task.taskId);
      const turn = this.latestAttempt(task);
      if (!turn && startup && ["pending", "running", "blocked"].includes(startup.state)) {
        await cancelThreadStartup(this.deps.cancellation, task.taskId);
      } else {
        await this.deps.cancellation.agentService.stopSession(threadId, { by: "user" });
      }
      return { status: "stopped" };
    }, "user");
    return true;
  }

  private async cancelTask(task: DelegatedTask, stop: (threadId: string) => Promise<
    { status: "stopped" } | Awaited<ReturnType<ThreadControlService["threadStop"]>>
  >, origin: CancelOrigin): Promise<TaskCancelResult> {
    try {
      const taskId = task.taskId;
      const current = this.snapshot(task);
      if (current.state.status === "finished") return this.cancelReport(task, origin);
      diag.emit("delegate.task", { th: task.coordinatorThreadId }, () => ({ step: "cancelled", taskId, by: origin }));
      if (this.deps.approvals.status(taskId) === "pending") {
        await this.deps.control.cancelDelegationApproval(taskId);
        return this.cancelReport(task, origin);
      }
      const startup = this.deps.startups.get(taskId);
      if (!startup?.threadId) {
        if (startup) await cancelThreadStartup(this.deps.cancellation, taskId);
        return this.cancelReport(task, origin);
      }
      await this.deps.plannedRestart.cancel(startup.threadId);
      const stopped = await stop(startup.threadId);
      if (stopped.status === "rejected") return { status: "rejected", error: stopped.error };
      return { ...await this.cancelReport(task, origin),
        ...(stopped.status === "pending_approval" ? { stopApprovalId: stopped.approvalId } : {}) };
    } finally {
      this.notifyRoster(task.coordinatorThreadId);
    }
  }

  /** Resume a human-approved task from its persisted plan, including crash recovery. */
  async launch(taskId: string): Promise<void> {
    const task = this.deps.tasks.get(taskId);
    if (!task) throw new Error("Delegated task receipt was not found");
    await this.advance(task, true);
  }

  private async replay(task: DelegatedTask, fingerprint: string): Promise<DelegateTaskResult> {
    if (task.inputFingerprint !== fingerprint) return rejection("conflict", "clientRequestId already names a different task");
    await this.advance(task);
    return this.receipt(task);
  }

  private async preparePlan(authority: InternalThreadControlAuthority, input: DelegateTaskInput): Promise<DelegatedTaskPlan | TaskRejection> {
    const source = this.deps.threads.findById(authority.sourceThreadId);
    if (!source || source.deleted_at) return notFound();
    if (input.isolation === "shared" && source.mode === "worktree" && !source.worktree_path) {
      return rejection("invalid_placement", "The Coordinator's worktree is unavailable");
    }
    const target = await this.pinTarget(input);
    if ("status" in target) return target;
    const checkout = await this.checkout(source, input.isolation);
    if ("status" in checkout) return checkout;
    return {
      workspaceId: source.workspace_id, title: input.title, prompt: input.prompt, ...target,
      permissionMode: input.permissionMode ?? authority.permissionMode, coordinatorPermissionMode: authority.permissionMode,
      checkout, messageId: NodeCrypto.randomUUID(),
      creatorTurnId: authority.sourceTurnId, creatorToolCallId: authority.sourceToolCallId,
      creatorProviderId: ProviderIdSchema.parse(authority.sourceProviderId), userId: authority.userId,
    };
  }

  private async pinTarget(input: DelegateTaskInput): Promise<Pick<DelegatedTaskPlan, "providerId" | "modelId" | "reasoningLevel"> | TaskRejection> {
    const target = await this.deps.targets.resolve({ providerId: input.providerId, modelId: input.modelId });
    if (target.status !== "resolved") return { status: "rejected", error: targetRejection(target) };
    const selection = selectReasoningLevel(target.modelId, target.reasoningEffortOption, input.options?.reasoningEffort);
    if (!selection.ok) return rejection("invalid_request", selection.message);
    return {
      providerId: target.providerId, modelId: target.modelId,
      ...(selection.level ? { reasoningLevel: selection.level } : {}),
    };
  }

  private async checkout(source: Thread, isolation: DelegateTaskInput["isolation"]): Promise<DelegatedTaskPlan["checkout"] | TaskRejection> {
    if (this.deps.workspaces.findById(source.workspace_id)?.kind === "no_project") {
      if (isolation === "worktree") return rejection("invalid_placement", "A No project thread has no repository");
      return { kind: "direct", branch: "" };
    }
    if (isolation === "worktree") return {
      kind: "new_worktree", baseBranch: source.base_branch ?? source.branch,
      commit: await this.deps.git.resolveHeadCommit(source.workspace_id, source.mode, source.worktree_path),
    };
    if (source.mode === "worktree" && source.worktree_path) return { kind: "attached", path: source.worktree_path, baseBranch: source.base_branch ?? source.branch };
    return { kind: "direct", branch: source.branch };
  }

  private async advance(task: DelegatedTask, accepted = false): Promise<void> {
    const inFlight = this.launching.get(task.taskId);
    if (inFlight) {
      await inFlight;
      return;
    }
    if (this.deps.startups.get(task.taskId)) {
      return;
    }
    const launch = this.advanceUnstarted(task, accepted);
    this.launching.set(task.taskId, launch);
    this.notifyRoster(task.coordinatorThreadId);
    try {
      await launch;
    } finally {
      this.launching.delete(task.taskId);
      this.notifyRoster(task.coordinatorThreadId);
    }
  }

  private async advanceUnstarted(task: DelegatedTask, accepted: boolean): Promise<void> {
    const plan = task.plan;
    if (plan.checkout.kind === "new_worktree" && plan.coordinatorPermissionMode === "supervised") {
      let approval = this.deps.approvals.status(task.taskId);
      if (!approval) {
        await this.deps.approvals.createDelegate({
          approvalId: task.taskId, threadId: task.coordinatorThreadId, sourceThreadId: task.coordinatorThreadId,
          workspaceId: plan.workspaceId, callerId: plan.userId, turnId: plan.creatorTurnId,
          execution: { providerId: plan.providerId, modelId: plan.modelId, permissionMode: plan.permissionMode, interactionMode: "build" },
          subject: { kind: "delegate_task", taskId: task.taskId, title: plan.title, providerId: plan.providerId,
            modelId: plan.modelId, isolation: "worktree", commit: plan.checkout.commit.slice(0, 12) },
        });
        this.deps.control.publishThreadApproval(task.taskId);
        diag.emit("delegate.task", { th: task.coordinatorThreadId }, () => ({ step: "awaiting-approval", taskId: task.taskId }));
        approval = this.deps.approvals.status(task.taskId);
      }
      if (approval !== "approved" && !(accepted && approval === "processing")) return;
    }
    await this.launchChild(task);
  }

  private async launchChild(task: DelegatedTask): Promise<void> {
    const span = diag.begin("delegate.launch", undefined, { th: task.coordinatorThreadId }, () => ({ taskId: task.taskId }));
    try {
      const child = await this.deps.commands.createAndSend(this.command(task), this.options(task));
      diag.end("delegate.launch", span, "ok", () => ({ child: child.id }));
    } catch (error) {
      diag.end("delegate.launch", span, "error", () => ({ error: error instanceof Error ? error.message : String(error) }));
      throw error;
    }
  }

  private command(task: DelegatedTask): CreateAndSendCommand {
    const { plan } = task;
    const checkout = plan.checkout;
    const command: CreateAndSendCommand = {
      workspaceId: plan.workspaceId, startupId: task.taskId, title: plan.title, content: plan.prompt,
      provider: plan.providerId, model: plan.modelId, permissionMode: plan.permissionMode, interactionMode: "build", attachments: [],
      ...(plan.reasoningLevel ? { reasoningLevel: plan.reasoningLevel } : {}),
    };
    switch (checkout.kind) {
      case "direct":
        return { ...command, mode: "direct", branch: checkout.branch };
      case "attached":
        return { ...command, mode: "worktree", branch: checkout.baseBranch,
          existingWorktreeBaseBranch: checkout.baseBranch, existingWorktreePath: checkout.path };
      case "new_worktree":
        return { ...command, mode: "worktree", branch: checkout.baseBranch,
          existingWorktreeBaseBranch: checkout.baseBranch, worktreeBranchMode: "branchless" };
    }
  }

  private options(task: DelegatedTask): CreateAndSendOptions {
    return {
      messageId: task.plan.messageId,
      lineage: { delegation: {
        coordinatorThreadId: task.coordinatorThreadId, creatorTurnId: task.plan.creatorTurnId,
        creatorToolCallId: task.plan.creatorToolCallId,
      } },
      turn: { sourceTurnId: task.taskId, sourceThreadId: task.coordinatorThreadId,
        sourceProviderId: task.plan.creatorProviderId, originSourceTurnId: task.plan.creatorTurnId },
      ...(task.plan.checkout.kind === "new_worktree" ? { worktreeStart: { commit: task.plan.checkout.commit } } : {}),
      ...(task.plan.checkout.kind === "attached" ? { setupSkip: { reason: "delegation", sourceThreadId: task.coordinatorThreadId } } : {}),
    };
  }

  private async receipt(task: DelegatedTask): Promise<Exclude<DelegateTaskResult, TaskRejection>> {
    return {
      ...await this.report(task),
      effectivePermissionMode: task.plan.permissionMode,
      ...(task.plan.reasoningLevel ? { effectiveOptions: { reasoningEffort: task.plan.reasoningLevel } } : {}),
    };
  }

  private async report(task: DelegatedTask) {
    const snapshot = this.snapshot(task);
    const entry = this.noticeEntry(task, snapshot);
    if (entry) await this.deps.tasks.acknowledge(task.taskId, entry.key);
    return snapshot;
  }

  private async cancelReport(task: DelegatedTask, origin: CancelOrigin) {
    const { taskId, state } = origin === "coordinator" ? await this.report(task) : this.snapshot(task);
    return { taskId, state };
  }

  private uncoveredNotice(task: DelegatedTask): TaskNoticeEntry | null {
    if (task.plan.replay) return null;
    const entry = this.noticeEntry(task);
    if (!entry || task.noticeClaim || noticeCovered(task.noticeDelivered, entry.key)) return null;
    return entry;
  }

  private noticeEntry(task: DelegatedTask, snapshot = this.snapshot(task)): TaskNoticeEntry | null {
    const turn = this.latestAttempt(task);
    const state = snapshot.state;
    const status = taskNoticeStatus(state);
    if (!status) return null;
    const requests = this.pendingRequests(snapshot.threadId);
    const key = taskNoticeKey(task.taskId, state, turn?.id ?? null, requests.map((request) => request.id), this.hasScheduledResume(turn));
    if (!key) return null;
    const detail = state.status === "finished" ? state.summary ?? state.error ?? "" : requests.map((request) => request.prompt).join("\n");
    return { key, detail, task: { taskId: task.taskId, threadId: snapshot.threadId ?? null,
      title: task.plan.title, providerId: task.plan.providerId, status } };
  }

  private hasScheduledResume(turn: ReturnType<DelegatedTaskService["latestAttempt"]>): boolean {
    if (!turn) return false;
    const ending = turn.ending;
    if (ending?.outcome !== "interrupted" || ending.cause !== "usage_limit") return false;
    return this.deps.resumes.get(turn.threadId)?.turnId === turn.id;
  }

  private pendingRequests(threadId: string | undefined) {
    if (!threadId) return [];
    const requests = this.deps.approvalService.listPendingApprovals(threadId).map((request) => ({
      id: request.requestId, prompt: request.subject.kind === "question"
        ? request.subject.questions.map((question) => question.question).join("\n")
        : request.reason ?? JSON.stringify(request.subject),
    }));
    const pending = this.deps.approvals.listPendingByThread(threadId).map((request) => ({
      id: request.approvalId, prompt: request.operation,
    }));
    return [...new Map([...requests, ...pending].map((request) => [request.id, request])).values()];
  }

  private snapshot(task: DelegatedTask): { taskId: string; threadId?: string; state: TaskState } {
    const startup = this.deps.startups.get(task.taskId);
    const turn = this.latestAttempt(task);
    const threadId = startup?.threadId;
    const ending = turn?.ending;
    const state = deriveTaskState({
      turn, startup, approval: this.deps.approvals.status(task.taskId), launching: this.launching.has(task.taskId),
      startupFailureReported: task.noticeDelivered === `${STARTUP_FAILURE_NOTICE_PREFIX}${task.taskId}`,
      summary: turn?.status === "Completed" ? this.deps.canonical.loadTerminalProjection(turn.id).message?.content : undefined,
      error: ending?.outcome === "errored" ? ending.failure.message : undefined,
      needsInput: this.needsInput(threadId),
      resumePending: Boolean(turn && this.deps.plannedRestart.hasPendingResume(turn.threadId, turn.id)),
    });
    return { taskId: task.taskId, ...(threadId ? { threadId } : {}), state };
  }

  private needsInput(threadId: string | undefined): boolean {
    if (!threadId) return false;
    return this.deps.approvals.listPendingByThread(threadId).length > 0
      || this.deps.approvalService.listPendingApprovals(threadId).length > 0;
  }

  private latestAttempt(task: DelegatedTask) {
    const threadId = this.deps.startups.get(task.taskId)?.threadId;
    return threadId ? this.deps.canonical.loadLatestAttempt(task.taskId, threadId) : null;
  }
}

function replayRosterStatus(state: NonNullable<DelegatedTaskPlan["replay"]>["state"]): SubagentStatus {
  switch (state) {
    case "pending": return "setting-up";
    case "running": return "running";
    case "completed": return "finished";
    case "errored": return "failed";
    case "cancelled":
    case "interrupted": return "stopped";
  }
}

function rejection(code: ThreadControlError["code"], message: string, retryable = false): TaskRejection {
  return { status: "rejected", error: { code, message, retryable } };
}

function notFound(): TaskRejection { return rejection("not_found", "Task not found"); }

function rosterStatus(state: TaskState): SubagentStatus {
  if (state.status === "waiting") return "needs-you";
  if (state.status === "working") return state.phase === "preparing" ? "setting-up" : "running";
  switch (state.outcome) {
    case "completed": return "finished";
    case "failed": return "failed";
    case "cancelled":
    case "interrupted":
    case "denied": return "stopped";
  }
}
