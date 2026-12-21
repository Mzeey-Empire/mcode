import * as NodeCrypto from "node:crypto";
import { Cause, Effect, Exit } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { PlanImplementSchema, PlanImplementErrorSchema, type PlanSaveError, type PlanSaveVersion, type PlanVersion, type PlanImplement, type PendingPlanImplement, type PlanImplementError, type PlanImplementReceipt, type PlanCommentError, type PlanComment, type NativePlanFileOutcome } from "@mcode/contracts/models/plan";
import { ProviderIdSchema } from "@mcode/contracts/models/settings";
import type { ProviderId } from "@mcode/contracts/providers/interfaces";
import type { NativeProviderRegistry } from "../../providers/composition/provider-resources.js";
import type { ThreadRepo } from "../../thread-control/persistence/thread-repo.js";
import type { ThreadService } from "../../thread-control/lifecycle/thread-service.js";
import type { ThreadStartupService } from "../../thread-startup/thread-startup-service.js";
import type { GitWorktreeService } from "../../projects/git/git-worktree-service.js";
import type { CreateAndSendOptions } from "../turns/thread-creation-coordinator.js";
import type { MessageRepo } from "../conversation/persistence/message-repo.js";
import type { ThreadControlMutationReservationService } from "../../thread-control/authority/thread-control-mutation-reservation-service.js";
import type { AgentTurnCommandPort } from "../orchestration/agent-turn-command-port.js";
import type { ScopedPreGrantService } from "../permissions/scoped-pre-grant.js";
import type { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import type { DatabaseWriteOperation } from "../../../runtime/persistence/sqlite/database-write-operation.js";
import type { PersistenceFailure } from "../../../runtime/persistence/sqlite/database-writer.js";
import { repositoryWriteEffect } from "../../../runtime/persistence/sqlite/repository-write-effect.js";
import { AgentFeatureResources } from "../composition/agent-feature-effects.js";
import { broadcast } from "../../../application/transport/push.js";
import type { CanonicalAcceptedProgress } from "../canonical/canonical-accepted-progress.js";
import { sendAdmittedTurn } from "../transport/turn-message-dispatch.js";
import { mergePlanVersions } from "./merge-plan-versions.js";
import type { PlanFileWriter } from "./plan-file-writer.js";
import { planWriteOperations } from "./persistence/plan-write-operations.js";
import { planImplementWriteOperations as implementWrites, type PlanImplementRequest } from "./persistence/plan-implement-write-operations.js";
import { planCommentWriteOperations as commentWrites, type PlanCommentWriteResult } from "./persistence/plan-comment-write-operations.js";
import type { PlanCommentStore } from "./persistence/plan-comment-store.js";

class PlanOperationFailure {
  readonly _tag = "PlanOperationFailure";
  constructor(readonly cause: unknown) {}
}

type PlanFailure = PlanServiceError | PersistenceFailure | PlanOperationFailure;

function planOperation<A>(run: () => Promise<A>): Effect.Effect<A, PlanOperationFailure> {
  return Effect.tryPromise({ try: run, catch: cause => new PlanOperationFailure(cause) });
}

/** Existing runtime owners used to reserve and dispatch Implement. */
export interface PlanImplementRuntime {
  threads: Pick<ThreadRepo, "findById" | "publishPlanPhase">;
  providers: { resolve(id: ProviderId): Pick<ReturnType<typeof NativeProviderRegistry.Service.resolve>, "prepareImplement"> };
  reservations: ThreadControlMutationReservationService;
  commands: Pick<AgentTurnCommandPort, "sendMessage" | "createAndSend">;
  startups: Pick<ThreadStartupService, "get">;
  messages: Pick<MessageRepo, "hasMessages">;
  threadService: Pick<ThreadService, "delete">;
  grants: Pick<ScopedPreGrantService, "issue" | "clear">;
  git: Pick<GitWorktreeService, "resolveHeadCommit">;
}

/** A rejected plan operation, with the current version for explicit conflict resolution. */
export class PlanServiceError extends Error {
  readonly code: PlanSaveError["code"] | PlanImplementError["code"] | PlanCommentError["code"];
  readonly latestVersion: PlanVersion | null;

  constructor(failure: PlanSaveError | PlanImplementError | PlanCommentError) {
    super(failure.code);
    this.code = failure.code;
    this.latestVersion = "latestVersion" in failure ? failure.latestVersion : null;
  }
}

/** Owns version saves, snapshots and durable Implement admission. */
export class PlanService {
  private readonly implementing = new Map<string, { fingerprint: string; promise: Promise<PlanImplementReceipt> }>();
  private readonly waiting = new Map<string, { input: PlanImplement; token: string }>();
  private readonly settling = new Map<string, Promise<void>>();

  constructor(private readonly writer: ApplicationDatabaseWriter,
    private readonly progress: Pick<CanonicalAcceptedProgress, "reloadPlans" | "waitForTerminalSaves"> | undefined,
    private readonly files: PlanFileWriter,
    private readonly runtime?: PlanImplementRuntime,
    private readonly resources: typeof AgentFeatureResources.Service = AgentFeatureResources.make(),
    private readonly runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary }) {}

  private run<A>(task: Effect.Effect<A, PlanFailure>): Promise<A> {
    if (this.resources.closed) return this.runner.run(Effect.interrupt);
    // Accepted operations include their committed notifications and compensation, even after server disposal.
    return this.resources.runAcknowledged(this.runner, Effect.exit(task)).then(exit => {
      if (Exit.isFailure(exit)) throw Cause.squash(Cause.map(exit.cause, failure =>
        failure instanceof PlanServiceError ? failure : failure.cause));
      return exit.value;
    });
  }

  private write<Input, Output>(operation: DatabaseWriteOperation<Input, Output>, input: Input): Effect.Effect<Output, PersistenceFailure> {
    return repositoryWriteEffect(operation.name, () => this.writer.execute(operation, input));
  }

  /** Join duplicate presses before yielding, then replay the durable admission outcome. */
  implement(params: PlanImplement): Promise<PlanImplementReceipt> {
    const input = PlanImplementSchema().parse(params);
    const { threadId, versionId, expectedRevision, pending, target } = input;
    const fingerprint = NodeCrypto.createHash("sha256").update(JSON.stringify({ threadId, versionId,
      expectedRevision, pending, target })).digest("hex");
    const current = this.implementing.get(input.requestId);
    if (current) {
      if (current.fingerprint !== fingerprint) return Promise.reject(new PlanServiceError({ code: "implement_request_conflict", latestVersion: null }));
      return current.promise;
    }
    const promise = Promise.resolve().then(() => this.run(this.runImplement(input, fingerprint)));
    this.implementing.set(input.requestId, { fingerprint, promise });
    const retire = () => { this.implementing.delete(input.requestId); };
    void promise.then(retire, retire);
    return promise;
  }

  private runImplement(input: PlanImplement, fingerprint: string): Effect.Effect<PlanImplementReceipt, PlanFailure> {
    return Effect.gen({ self: this }, function* () {
      const prior = yield* this.write(implementWrites.read, input.requestId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) return yield* Effect.fail(new PlanServiceError({ code: "implement_request_conflict", latestVersion: null }));
        return yield* this.receiptOrFailure(prior);
      }
      const runtime = this.runtime;
      if (!runtime) throw new Error("Plan Implement runtime is not configured");
      const token = runtime.reservations.reserve(input.threadId, input.target === "thread" ? "activeTurn" : "planImplement");
      if (!token) return yield* Effect.fail(new PlanServiceError({ code: "thread_busy", latestVersion: null }));
      const preparation = yield* Effect.exit(this.prepareAndAdmit(input, fingerprint, token, runtime));
      if (Exit.isFailure(preparation)) {
        const failure = Cause.squash(Cause.map(preparation.cause,
          error => error instanceof PlanServiceError ? error : error.cause));
        return yield* this.settleImplement(input, token, runtime, failure);
      }
      if (preparation.value) {
        this.waiting.set(input.requestId, { input, token });
        // Preparation may have saved the carried draft, and other clients must see it before they lock on it.
        yield* this.publishVersions(input.threadId);
        const pending = yield* this.pendingImplement(input.threadId);
        if (pending) broadcast("plan.implementPending", { threadId: input.threadId, pending });
        yield* planOperation(() => this.settleStartup(input.requestId));
        const request = yield* this.write(implementWrites.read, input.requestId);
        if (request) return yield* this.receiptOrFailure(request);
      }
      return yield* this.settleImplement(input, token, runtime, undefined);
    });
  }

  private prepareAndAdmit(input: PlanImplement, fingerprint: string, token: string, runtime: PlanImplementRuntime): Effect.Effect<boolean, PlanFailure> {
    return Effect.gen({ self: this }, function* () {
      yield* planOperation(async () => this.progress?.waitForTerminalSaves(input.threadId));
      const thread = runtime.threads.findById(input.threadId);
      if (!thread) return yield* Effect.fail(new PlanServiceError({ code: "implement_failed", latestVersion: null }));
      const sourceCommit = input.target === "new-worktree"
        ? yield* planOperation(() => runtime.git.resolveHeadCommit(thread.workspace_id, thread.mode, thread.worktree_path)) : undefined;
      const prepared = yield* this.write(implementWrites.prepare, { input, fingerprint,
        planFilePath: this.files.path(input.threadId), sourceCommit });
      if (!prepared.ok) return yield* Effect.fail(new PlanServiceError(prepared));
      yield* planOperation(() => this.files.writeSnapshot(input.threadId, prepared.contentMd));
      const provider = runtime.providers.resolve(ProviderIdSchema.parse(thread.provider));
      const preparation: Effect.Effect<NativePlanFileOutcome, { readonly cause: unknown }> | undefined = provider.prepareImplement?.({ threadId: input.threadId, markdown: prepared.contentMd,
        nativePlanFile: prepared.nativePlanFile });
      // Provider I/O may stall; keep only the accepted writes and compensation protected during disposal.
      const outcome = yield* (preparation?.pipe(Effect.interruptible, Effect.mapError(failure => new PlanOperationFailure(failure.cause)))
        ?? Effect.succeed<NativePlanFileOutcome>({ outcome: "skipped", reason: "no-file" }));
      yield* this.write(implementWrites.nativeFile, { requestId: input.requestId, outcome });
      if (input.target !== "thread") return yield* this.admitNewThread(prepared.request, thread, runtime);
      yield* this.admitSourceThread(prepared.request, thread, token, runtime);
      return false;
    });
  }

  private admitSourceThread(request: PlanImplementRequest, thread: NonNullable<ReturnType<ThreadRepo["findById"]>>, token: string, runtime: PlanImplementRuntime): Effect.Effect<void, PlanOperationFailure> {
    return Effect.gen({ self: this }, function* () {
      if (["claude", "copilot"].includes(thread.provider)) {
        runtime.grants.issue({ threadId: thread.id, toolName: "Read", path: this.files.path(thread.id) });
      }
      // The receipt only needs admission. Starting or resuming the provider
      // session can take far longer, and its failures arrive on the turn.
      yield* planOperation(() => sendAdmittedTurn(runtime.commands, { threadId: thread.id, messageId: request.messageId,
        content: request.wireText, displayContent: `Implement plan v${request.version}`,
        interactionMode: "build", mutationReservationToken: token, planImplement: { requestId: request.requestId },
        model: thread.model ?? undefined, reasoningLevel: thread.reasoning_level ?? undefined,
        provider: ProviderIdSchema.parse(thread.provider), permissionMode: "default", attachments: [] }));
    });
  }

  private admitNewThread(request: PlanImplementRequest, thread: NonNullable<ReturnType<ThreadRepo["findById"]>>, runtime: PlanImplementRuntime): Effect.Effect<boolean, PlanFailure> {
    return Effect.gen({ self: this }, function* () {
      if (thread.mode === "worktree" && !thread.worktree_path) {
        return yield* Effect.fail(new PlanServiceError({ code: "implement_failed", latestVersion: null }));
      }
      const newWorktree = request.target === "new-worktree";
      const created = yield* planOperation(() => runtime.commands.createAndSend({ workspaceId: thread.workspace_id, startupId: request.requestId,
        content: request.wireText, displayContent: `Implement plan v${request.version}`,
        mode: newWorktree ? "worktree" : thread.mode, branch: thread.branch, interactionMode: "build",
        worktreeBranchMode: "branchless",
        existingWorktreePath: newWorktree ? undefined : thread.worktree_path ?? undefined,
        existingWorktreeBaseBranch: thread.base_branch ?? thread.branch,
        model: thread.model ?? undefined, reasoningLevel: thread.reasoning_level ?? undefined,
        provider: ProviderIdSchema.parse(thread.provider), permissionMode: "default", attachments: [],
      }, this.newThreadOptions(request, thread)));
      return created.queued === true;
    });
  }

  private newThreadOptions(request: PlanImplementRequest, thread: NonNullable<ReturnType<ThreadRepo["findById"]>>): CreateAndSendOptions {
    const identity = { messageId: request.messageId, planImplement: { requestId: request.requestId } };
    if (request.target === "new-worktree") {
      if (!request.sourceCommit) throw new PlanServiceError({ code: "implement_failed", latestVersion: null });
      return { ...identity, worktreeStart: { commit: request.sourceCommit } };
    }
    return { ...identity, setupSkip: thread.worktree_path ? { reason: "plan-implement", sourceThreadId: thread.id } : undefined };
  }

  /** Reconcile a queued Implement after a committed admission or startup transition. */
  settleStartup(requestId: string): Promise<void> {
    const current = this.settling.get(requestId);
    if (current) return current.then(() => this.settleStartup(requestId));
    const pending = this.waiting.get(requestId);
    if (!pending || !this.runtime) return Promise.resolve();
    const operation = this.run(this.settleWaiting(pending, this.runtime));
    this.settling.set(requestId, operation);
    const retire = () => { this.settling.delete(requestId); };
    void operation.then(retire, retire);
    return operation;
  }

  private settleWaiting(pending: { input: PlanImplement; token: string }, runtime: PlanImplementRuntime): Effect.Effect<void, PlanFailure> {
    return Effect.gen({ self: this }, function* () {
      const request = yield* this.write(implementWrites.read, pending.input.requestId);
      const startup = runtime.startups.get(pending.input.requestId);
      if (request?.status === "preparing" && startup && ["pending", "running", "blocked"].includes(startup.state)) return;
      yield* this.settleImplement(pending.input, pending.token, runtime, undefined).pipe(
        Effect.catch(error => error instanceof PlanServiceError ? Effect.void : Effect.fail(error)));
      this.waiting.delete(pending.input.requestId);
      broadcast("plan.implementPending", { threadId: pending.input.threadId, pending: null });
    });
  }

  private settleImplement(input: PlanImplement, token: string, runtime: PlanImplementRuntime, failure: unknown): Effect.Effect<PlanImplementReceipt, PlanFailure> {
    return Effect.gen({ self: this }, function* () {
      let request = yield* this.write(implementWrites.read, input.requestId);
      if (request?.status === "preparing") {
        request = yield* this.write(implementWrites.fail, { requestId: input.requestId,
          code: this.failureCode(request, runtime, failure) });
      }
      if (input.target !== "thread") runtime.reservations.release(input.threadId, token);
      if (request?.status === "admitted") {
        return yield* this.publishAdmission(request);
      }
      releaseFailedImplementReservation(input.threadId, token, runtime);
      if (request) {
        yield* this.compensateNewThread(request);
        // Preparation may have committed the request's unsent edit before it failed.
        yield* this.publishVersions(input.threadId);
        yield* planOperation(() => this.files.writeAfterCommit(input.threadId));
        return yield* this.receiptOrFailure(request);
      }
      if (failure instanceof PlanServiceError) return yield* Effect.fail(failure);
      return yield* Effect.fail(new PlanServiceError({ code: "implement_failed", latestVersion: null }));
    });
  }

  private failureCode(request: PlanImplementRequest, runtime: PlanImplementRuntime, failure: unknown): string {
    const startup = request.startupId ? runtime.startups.get(request.startupId) : null;
    return startup?.cancellation === "requested" ? "startup_cancelled" : implementFailureCode(failure);
  }

  private publishAdmission(request: PlanImplementRequest): Effect.Effect<PlanImplementReceipt, PlanFailure> {
    return Effect.gen({ self: this }, function* () {
      yield* this.publishVersions(request.sourceThreadId);
      if (request.targetThreadId && request.targetThreadId !== request.sourceThreadId) {
        yield* this.publishVersions(request.targetThreadId);
      }
      return yield* this.receiptOrFailure(request);
    });
  }

  private compensateNewThread(request: PlanImplementRequest): Effect.Effect<void, PlanOperationFailure> {
    return Effect.gen({ self: this }, function* () {
      if (request.target === "thread" || !request.startupId || !this.runtime) return;
      const startup = this.runtime.startups.get(request.startupId);
      const targetId = startup?.threadId;
      if (!targetId) return;
      if (targetId === request.sourceThreadId) return;
      yield* this.removeEmptyTarget(targetId, this.runtime, request.target === "new-worktree");
    });
  }

  private removeEmptyTarget(threadId: string, runtime: PlanImplementRuntime, cleanupWorktree: boolean): Effect.Effect<void, PlanOperationFailure> {
    return Effect.gen({ self: this }, function* () {
      const token = runtime.reservations.reserve(threadId, "planImplement");
      if (!token) return;
      yield* Effect.gen(function* () {
        if (runtime.messages.hasMessages(threadId)) return;
        const thread = runtime.threads.findById(threadId);
        if (thread?.deleted_at === null) yield* planOperation(() => runtime.threadService.delete(threadId, cleanupWorktree));
      }).pipe(Effect.ensuring(Effect.sync(() => { runtime.reservations.release(threadId, token); })));
    });
  }

  private publishVersions(threadId: string): Effect.Effect<void, PlanFailure> {
    return Effect.gen({ self: this }, function* () {
      const versions = this.progress?.reloadPlans(threadId) ?? (yield* this.snapshotEffect({ threadId })).versions;
      for (const version of versions) broadcast("plan.versionUpserted", { threadId, version });
      yield* this.publishComments(threadId);
    });
  }

  /** Replay-safe creation of a saved comment. */
  createComment(input: Parameters<PlanCommentStore["create"]>[0]): Promise<PlanComment> {
    return this.run(this.write(commentWrites.create, input).pipe(Effect.flatMap(result => this.publishCommentResult(result))));
  }

  /** Replace the note while retaining its anchor. */
  updateComment(input: Parameters<PlanCommentStore["update"]>[0]): Promise<PlanComment> {
    return this.run(this.write(commentWrites.update, input).pipe(Effect.flatMap(result => this.publishCommentResult(result))));
  }

  /** Resolve or reopen a comment. */
  setCommentStatus(input: Parameters<PlanCommentStore["setStatus"]>[0]): Promise<PlanComment> {
    return this.run(this.write(commentWrites.setStatus, input).pipe(Effect.flatMap(result => this.publishCommentResult(result))));
  }

  /** Delete once and publish the removed identity after commit. */
  deleteComment(input: Parameters<PlanCommentStore["delete"]>[0]): Promise<void> {
    return this.run(Effect.gen({ self: this }, function* () {
      const result = yield* this.write(commentWrites.delete, input);
      if (!result.ok) return yield* Effect.fail(new PlanServiceError(result));
      if (result.threadId) {
        this.progress?.reloadPlans(result.threadId);
        broadcast("plan.commentsChanged", { threadId: result.threadId, upserted: [], deletedIds: [input.commentId] });
      }
    }));
  }

  private publishCommentResult(result: PlanCommentWriteResult): Effect.Effect<PlanComment, PlanServiceError> {
    return Effect.gen({ self: this }, function* () {
      if (!result.ok) return yield* Effect.fail(new PlanServiceError(result));
      this.progress?.reloadPlans(result.comment.threadId);
      broadcast("plan.commentsChanged", { threadId: result.comment.threadId, upserted: [result.comment], deletedIds: [] });
      return result.comment;
    });
  }

  private publishComments(threadId: string): Effect.Effect<void, PlanFailure> {
    return Effect.gen({ self: this }, function* () {
      const { comments } = yield* this.snapshotEffect({ threadId });
      broadcast("plan.commentsChanged", { threadId, upserted: comments, deletedIds: [] });
    });
  }

  private receiptOrFailure(request: PlanImplementRequest): Effect.Effect<PlanImplementReceipt, PlanFailure> {
    return Effect.gen({ self: this }, function* () {
      const targetThreadId = request.status === "admitted" ? request.targetThreadId : this.waitingTarget(request);
      if (targetThreadId) {
        return { requestId: request.requestId, versionId: request.versionId, version: request.version,
          targetThreadId, messageId: request.messageId,
          nativePlanFile: request.nativePlanFile, state: request.status === "admitted" ? "admitted" : "waiting-for-setup" };
      }
      const code = request.failureCode === "interrupted" ? "implement_interrupted" : request.failureCode;
      const result = yield* this.write(planWriteOperations.snapshot, { threadId: request.sourceThreadId });
      const latestVersion = result.ok ? result.versions.at(-1) ?? null : null;
      const parsed = PlanImplementErrorSchema().safeParse({ code, latestVersion });
      return yield* Effect.fail(new PlanServiceError(parsed.success ? parsed.data : { code: "implement_failed", latestVersion }));
    });
  }

  private waitingTarget(request: PlanImplementRequest): string | null {
    if (request.status !== "preparing" || request.target !== "new-worktree" || !this.waiting.has(request.requestId)) return null;
    return this.runtime?.startups.get(request.requestId)?.threadId ?? null;
  }

  /** Run after turn and startup recovery, before accepting new commands. */
  recoverInterrupted(): Promise<void> {
    return this.run(Effect.gen({ self: this }, function* () {
      const requests = yield* this.write(implementWrites.preparing, {});
      for (const request of requests) {
        const settled = yield* this.write(implementWrites.fail, { requestId: request.requestId, code: "interrupted" });
        if (settled?.status !== "failed") continue;
        const pending = this.waiting.get(request.requestId);
        if (pending && this.runtime) releaseFailedImplementReservation(request.sourceThreadId, pending.token, this.runtime);
        yield* this.compensateNewThread(settled);
        yield* this.publishVersions(request.sourceThreadId);
        yield* planOperation(() => this.files.writeAfterCommit(request.sourceThreadId));
        this.waiting.delete(request.requestId);
        if (pending) broadcast("plan.implementPending", { threadId: request.sourceThreadId, pending: null });
      }
    }));
  }

  /** Save or replay one revision-checked draft and publish only after commit. */
  saveVersion(input: PlanSaveVersion): Promise<PlanVersion> {
    return this.run(this.saveVersionEffect(input));
  }

  /** Save through the existing writer instance, retaining typed failures until the Promise boundary. */
  saveVersionEffect(input: PlanSaveVersion): Effect.Effect<PlanVersion, PlanFailure> {
    return Effect.gen({ self: this }, function* () {
      yield* planOperation(async () => this.progress?.waitForTerminalSaves(input.threadId));
      const result = yield* this.write(planWriteOperations.saveVersion, input);
      if (!result.ok) return yield* Effect.fail(new PlanServiceError(result));
      this.progress?.reloadPlans(input.threadId);
      this.runtime?.threads.publishPlanPhase(input.threadId);
      broadcast("plan.versionUpserted", { threadId: input.threadId, version: result.version });
      yield* this.publishComments(input.threadId);
      yield* planOperation(() => this.files.writeAfterCommit(input.threadId));
      return result.version;
    });
  }

  /** Read a serialized snapshot and preserve any later accepted status in memory. */
  snapshot(input: { threadId: string }) {
    return this.run(this.snapshotEffect(input));
  }

  private snapshotEffect(input: { threadId: string }) {
    return Effect.gen({ self: this }, function* () {
      // Read the hold first: admission accepts the version before the hold ends, so a snapshot that sees
      // no hold also sees the accepted version, while the reverse order could pair a ready version with no hold.
      const pendingImplement = yield* this.pendingImplement(input.threadId);
      const result = yield* this.write(planWriteOperations.snapshot, input);
      if (!result.ok) return yield* Effect.fail(new PlanServiceError(result));
      return { versions: mergePlanVersions(result.versions, this.progress?.reloadPlans(input.threadId) ?? result.versions),
        comments: result.comments, phase: result.phase, pendingQuestions: result.pendingQuestions, pendingImplement };
    });
  }

  private pendingImplement(threadId: string): Effect.Effect<PendingPlanImplement | null, PersistenceFailure> {
    return Effect.gen({ self: this }, function* () {
      for (const { input } of this.waiting.values()) {
        if (input.threadId !== threadId) continue;
        const request = yield* this.write(implementWrites.read, input.requestId);
        const targetThreadId = request ? this.waitingTarget(request) : null;
        if (request && targetThreadId) return { targetThreadId, version: request.version };
      }
      return null;
    });
  }
}

function implementFailureCode(failure: unknown): string {
  if (failure && typeof failure === "object" && "code" in failure && typeof failure.code === "string") {
    return failure.code;
  }
  return "implement_failed";
}

function releaseFailedImplementReservation(threadId: string, token: string, runtime: PlanImplementRuntime): void {
  runtime.reservations.release(threadId, token);
  if (!runtime.reservations.get(threadId)) runtime.grants.clear(threadId);
}
