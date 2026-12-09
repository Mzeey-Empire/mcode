import { inject, injectable } from "tsyringe";
import { Data, Effect, Exit, Result, Scope } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import type { Thread } from "@mcode/contracts/models/thread";
import type { ThreadStartup, ThreadStartupStartInput } from "@mcode/contracts/thread-startup";
import { broadcast } from "../../application/transport/push.js";
import { ApplicationDatabaseWriter } from "../../runtime/persistence/sqlite/application-database-writer.js";
import type { DatabaseWriteOperation } from "../../runtime/persistence/sqlite/database-write-operation.js";
import { isWorkspaceMoving } from "../projects/lifecycle/workspace-move-gate.js";
import { ThreadStartupRepo } from "./persistence/thread-startup-repo.js";
import {
  ThreadStartupConflictError,
  type ThreadStartupStateStore,
  type ThreadStartupThreadCreation,
} from "./thread-startup-state-store.js";
import {
  threadStartupStateWriteOperations,
  type ThreadStartupCommittedTransition,
} from "./thread-startup-state-write-operations.js";

export { ThreadStartupConflictError };
export type { ThreadStartupThreadCreation };

/** Retains the original writer failure for the Promise-facing startup service. */
export class ThreadStartupOperationError extends Data.TaggedError("ThreadStartupOperationError")<{
  readonly cause: unknown;
}> {}

/** Publishes startup snapshots only after their complete transition commits. */
@injectable()
export class ThreadStartupService {
  private readonly listeners = new Set<(startup: ThreadStartup) => void>();
  private readonly listenerScope = Scope.makeUnsafe();

  /** Observe committed lifecycle transitions independently of client push delivery. */
  subscribe(listener: (startup: ThreadStartup) => void): () => void {
    const scope = Scope.forkUnsafe(this.listenerScope);
    this.effectRunner.start(Effect.acquireRelease(
      Effect.sync(() => { this.listeners.add(listener); }),
      () => Effect.sync(() => { this.listeners.delete(listener); }),
    ).pipe(Scope.provide(scope)));
    return () => { startBoundary(Scope.close(scope, Exit.void)); };
  }

  /** Stop startup listeners in the late persistence phase after accepted turns drain. */
  stopListeners(): Promise<void> {
    return runBoundary(Scope.close(this.listenerScope, Exit.void));
  }

  /** Publish a startup committed atomically by another lifecycle owner. */
  publish(startup: ThreadStartup): void {
    broadcast("thread.startup.updated", startup);
    for (const listener of this.listeners) listener(startup);
  }

  constructor(
    @inject(ThreadStartupRepo) private readonly startupRepo: ThreadStartupRepo,
    @inject(ApplicationDatabaseWriter) private readonly writer: ApplicationDatabaseWriter,
    private readonly now: () => Date = () => new Date(),
    @inject("EffectRunner", { isOptional: true })
    private readonly effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /** Start a lifecycle or return its existing snapshot when the request matches. */
  async start(input: ThreadStartupStartInput, requestFingerprint?: string): Promise<ThreadStartup> {
    try {
      return await this.commit(threadStartupStateWriteOperations.start, [[input, requestFingerprint], this.timestamp()]);
    } catch (error) {
      this.rethrowConflict(error, input.startupId);
    }
  }

  /** Create and bind a thread in one worker-owned SQLite commit. */
  async createAndBindThread(startupId: string, input: ThreadStartupThreadCreation): Promise<Thread> {
    if (isWorkspaceMoving(input.args[0])) throw new Error("The workspace is moving to a project");
    try {
      const committed = await this.execute(threadStartupStateWriteOperations.createAndBindThread, [startupId, input, this.timestamp()]);
      if (committed.changed) this.publish(committed.startup);
      return committed.thread;
    } catch (error) {
      this.rethrowConflict(error, startupId);
    }
  }

  /** Read one authoritative lifecycle snapshot. */
  get(startupId: string): ThreadStartup | null {
    return this.startupRepo.findById(startupId);
  }

  /** List recent startups and older startups needed to recover workspace rows. */
  list(workspaceId: string): ThreadStartup[] {
    return this.startupRepo.listByWorkspace(workspaceId);
  }

  /** Find the active or newest terminal startup associated with a thread. */
  findByThreadId(threadId: string): ThreadStartup | null {
    return this.startupRepo.findByThreadId(threadId);
  }

  /** Mark the current phase active or move to the next phase. */
  advance(...[startupId, phase, detail]: Parameters<ThreadStartupStateStore["advance"]>): Promise<ThreadStartup> {
    return this.commit(threadStartupStateWriteOperations.advance, [[startupId, phase, detail], this.timestamp()]);
  }

  /** Bind the durable identity when a flow creates or reuses a thread. */
  bindThread(...input: Parameters<ThreadStartupStateStore["bindThread"]>): Promise<ThreadStartup> {
    return this.commit(threadStartupStateWriteOperations.bindThread, [input, this.timestamp()]);
  }

  /** Remove a binding after its owning flow confirms child deletion. */
  clearThreadBinding(...input: Parameters<ThreadStartupStateStore["clearThreadBinding"]>): Promise<ThreadStartup> {
    return this.commit(threadStartupStateWriteOperations.clearThreadBinding, [input, this.timestamp()]);
  }

  /** Retain one bounded output entry in the startup transcript. */
  appendOutput(...input: Parameters<ThreadStartupStateStore["appendOutput"]>): Promise<ThreadStartup> {
    return this.commit(threadStartupStateWriteOperations.appendOutput, [input, this.timestamp()]);
  }

  /** Retain a coalesced batch with one durable transcript update. */
  appendOutputs(...input: Parameters<ThreadStartupStateStore["appendOutputs"]>): Promise<ThreadStartup> {
    return this.commit(threadStartupStateWriteOperations.appendOutputs, [input, this.timestamp()]);
  }

  /** Complete the lifecycle, skipping agent startup if Setup ran without a turn. */
  complete(...[startupId, completion]: Parameters<ThreadStartupStateStore["complete"]>): Promise<ThreadStartup> {
    return this.commit(threadStartupStateWriteOperations.complete, [[startupId, completion], this.timestamp()]);
  }

  /** Keep the current phase blocked until the user retries or continues. */
  block(...[startupId, block, detail]: Parameters<ThreadStartupStateStore["block"]>): Promise<ThreadStartup> {
    return this.commit(threadStartupStateWriteOperations.block, [[startupId, block, detail], this.timestamp()]);
  }

  /** Resume the current blocked or interrupted phase. */
  resume(...input: Parameters<ThreadStartupStateStore["resume"]>): Promise<ThreadStartup> {
    return this.commit(threadStartupStateWriteOperations.resume, [input, this.timestamp()]);
  }

  /** Skip the recoverable phase and enter the next phase. */
  skip(...[startupId, phase, detail]: Parameters<ThreadStartupStateStore["skip"]>): Promise<ThreadStartup> {
    return this.commit(threadStartupStateWriteOperations.skip, [[startupId, phase, detail], this.timestamp()]);
  }

  /** Fail the active phase with its durable error. */
  fail(...[startupId, error, detail]: Parameters<ThreadStartupStateStore["fail"]>): Promise<ThreadStartup> {
    return this.commit(threadStartupStateWriteOperations.fail, [[startupId, error, detail], this.timestamp()]);
  }

  /** Persist and publish the retirement of a startup whose thread is being deleted. */
  retireForDeletedThread(...input: Parameters<ThreadStartupStateStore["retireForDeletedThread"]>): Promise<ThreadStartup> {
    return this.commit(threadStartupStateWriteOperations.retireForDeletedThread, [input, this.timestamp()]);
  }

  /** Persist and publish acknowledgement of the startup failure the user saw. */
  async acknowledgeFailure(startupId: string, revision: number): Promise<ThreadStartup | null> {
    const committed = await this.execute(threadStartupStateWriteOperations.acknowledgeFailure, [[startupId, revision], this.timestamp()]);
    if (committed.changed && committed.startup) this.publish(committed.startup);
    return committed.startup;
  }

  /** Run a failed agent phase again before its saved first message is resent. */
  retryAgent(...input: Parameters<ThreadStartupStateStore["retryAgent"]>): Promise<ThreadStartup> {
    return this.commit(threadStartupStateWriteOperations.retryAgent, [input, this.timestamp()]);
  }

  /** Persist cancellation intent before the owning flow stops its work. */
  cancel(...input: Parameters<ThreadStartupStateStore["cancel"]>): Promise<ThreadStartup> {
    return this.commit(threadStartupStateWriteOperations.cancel, [input, this.timestamp()]);
  }

  /** Acknowledge cancellation after the owning flow has stopped. */
  markCancelled(...input: Parameters<ThreadStartupStateStore["markCancelled"]>): Promise<ThreadStartup> {
    return this.commit(threadStartupStateWriteOperations.markCancelled, [input, this.timestamp()]);
  }

  /** Read cancellation intent without issuing a write. */
  isCancellationRequested(startupId: string): boolean {
    const startup = this.startupRepo.findById(startupId);
    if (!startup) throw new Error(`Startup ${startupId} was not found`);
    return startup.cancellation === "requested";
  }

  /** List interrupted snapshots for restart recovery. */
  listInterrupted(): ThreadStartup[] {
    return this.startupRepo.listInterrupted();
  }

  /** Recover interrupted process work in bounded worker commands. */
  async interruptNonterminalOnStartup(): Promise<ThreadStartup[]> {
    const interrupted: ThreadStartup[] = [];
    let cursor: string | undefined;
    for (;;) {
      const batch = await this.execute(threadStartupStateWriteOperations.interruptBatch, [cursor, this.timestamp()]);
      for (const startup of batch.records) this.publish(startup);
      interrupted.push(...batch.records);
      if (batch.nextCursor === null) return interrupted;
      cursor = batch.nextCursor;
    }
  }

  private timestamp(): string {
    return this.now().toISOString();
  }

  private async commit<Input>(operation: DatabaseWriteOperation<Input, ThreadStartupCommittedTransition>, input: Input): Promise<ThreadStartup> {
    const committed = await this.execute(operation, input);
    if (committed.changed) this.publish(committed.startup);
    return committed.startup;
  }

  private rethrowConflict(error: unknown, startupId: string): never {
    if (error instanceof Error && error.name === "ThreadStartupConflictError") throw new ThreadStartupConflictError(startupId);
    throw error;
  }

  private async execute<Input, Output>(operation: DatabaseWriteOperation<Input, Output>, input: Input): Promise<Output> {
    // Accepted turn facts still write here after the server runtime closes. This service-free boundary
    // also waits for an admitted SQLite mutation's acknowledged outcome before releasing its caller.
    const result = await runBoundary(Effect.tryPromise({
      try: () => this.writer.execute(operation, input),
      catch: (cause) => new ThreadStartupOperationError({ cause }),
    }).pipe(Effect.uninterruptible, Effect.result));
    if (Result.isFailure(result)) throw result.failure.cause;
    return result.success;
  }
}
