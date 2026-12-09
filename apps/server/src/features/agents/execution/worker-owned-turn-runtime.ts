import { broadcast } from "../../../application/transport/push.js";
import { CanonicalAgentWriterClient } from "../canonical/canonical-agent-writer-client.js";
import { publishCanonicalAgentEvents } from "../canonical/canonical-agent-boundary.js";
import { CanonicalExecutionWriterPort } from "../canonical/canonical-execution-writer-port.js";
import { ExecutionLivePublicationRelease } from "../canonical/execution-live-publication-release.js";
import { ExecutionPlanQuestionRelease } from "../canonical/execution-plan-question-release.js";
import { AgentEventPublicationRegistry } from "../orchestration/agent-event-publication-registry.js";
import { ExecutionMailboxOwner } from "./execution-mailbox-owner.js";
import { ExecutionMailboxScheduler, type ExecutionMailboxLimits } from "./execution-mailbox-scheduler.js";
import { ExecutionProviderEventOwnership } from "./execution-provider-event-ownership.js";
import { ExecutionThreadWorkerPort } from "./execution-worker-port.js";
import { sameExecution, sameLease, type ExecutionIdentity, type ExecutionLease } from "./execution-mailbox-protocol.js";
import { ExecutionWorkerLossCoordinator, workerLossIncidentId } from "./execution-worker-loss-coordinator.js";
import type { ExecutionWorkCommand, ExecutionWorkerResult } from "./execution-worker-handler.js";
import { CanonicalAcceptedProgress, type UnsavedTurnEnded, type UnsavedTurnOutcome } from "../canonical/canonical-accepted-progress.js";
import type { CanonicalAgentBoundary } from "../canonical/canonical-agent-boundary.js";
import type { CompletedTurnWatermark } from "../turns/completed-turn-watermark.js";
import { PlanFileWriter } from "../planning/plan-file-writer.js";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { ExecutionMailbox } from "./execution-mailbox.js";
import { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";

const EXECUTION_WORKER_COUNT = 4;
const EXECUTION_MAILBOX_LIMITS: ExecutionMailboxLimits = {
  maxPending: 256,
  maxPendingBytes: 16 * 1024 * 1024,
  reservedControl: 32,
  reservedControlBytes: 2 * 1024 * 1024,
  maxPerExecutionPending: 64,
  maxPerExecutionBytes: 4 * 1024 * 1024,
  reservedPerExecutionControl: 8,
  reservedPerExecutionControlBytes: 512 * 1024,
};

/** Owns the execution pool and borrows the shared application's canonical writer adapter. */
export class WorkerOwnedTurnRuntime {
  readonly writer: CanonicalAgentWriterClient;
  readonly writerPort: CanonicalExecutionWriterPort;
  readonly progress: CanonicalAcceptedProgress | undefined;
  readonly planFiles: PlanFileWriter | undefined;
  readonly workerLoss: ExecutionWorkerLossCoordinator;
  readonly scheduler: ExecutionMailboxScheduler<ExecutionWorkCommand, ExecutionWorkerResult>;
  readonly owner: ExecutionMailboxOwner;
  readonly providerEvents: ExecutionProviderEventOwnership;
  private readonly initialWorkers: ExecutionThreadWorkerPort[] = [];
  private readonly rejectedRecoveries = new Map<string, Promise<void>>();
  private onRecovered: ((execution: ExecutionIdentity, outcome?: UnsavedTurnOutcome) => void) | undefined;
  private onUnsavedEndingSettled: ((execution: ExecutionIdentity) => void) | undefined;
  private onPlanPhaseChanged: ((threadId: string) => void) | undefined;

  constructor(
    writer: CanonicalAgentWriterClient,
    publication: AgentEventPublicationRegistry,
    canonical?: CanonicalAgentBoundary,
    completedTurns?: CompletedTurnWatermark,
    private readonly mailbox: typeof ExecutionMailbox.Service = ExecutionMailbox.make(),
    effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
    persistence: PersistenceScope = new PersistenceScope(),
  ) {
    this.writer = writer;
    this.planFiles = canonical ? new PlanFileWriter((threadId) => canonical.loadAcceptedFeatureSeed(threadId).plans) : undefined;
    this.progress = canonical ? new CanonicalAcceptedProgress(canonical, this.writer, this.planFiles, completedTurns,
      undefined, undefined, persistence) : undefined;
    this.writerPort = new CanonicalExecutionWriterPort(
      this.writer,
      publishCanonicalAgentEvents,
      new ExecutionLivePublicationRelease(publication),
      new ExecutionPlanQuestionRelease((threadId, questions) => {
        this.onPlanPhaseChanged?.(threadId);
        broadcast("plan.questions", { threadId, questions: [...questions] });
      }),
      this.progress,
    );
    this.workerLoss = this.mailbox.initialize(this.writerPort, {
      workerCount: EXECUTION_WORKER_COUNT,
      limits: EXECUTION_MAILBOX_LIMITS,
      createWorker: () => {
        const worker = new ExecutionThreadWorkerPort(this.writerPort, undefined, effectRunner);
        if (this.initialWorkers.length < EXECUTION_WORKER_COUNT) this.initialWorkers.push(worker);
        return worker;
      },
    }, effectRunner, (assignment) => {
      this.owner.forgetRecovered(assignment.execution, assignment.lease);
      this.onPlanPhaseChanged?.(assignment.execution.threadId);
      this.onRecovered?.(assignment.execution);
    });
    this.scheduler = this.workerLoss.scheduler;
    this.owner = new ExecutionMailboxOwner(this.scheduler, (execution, lease) => this.writerPort.abandonStart(execution, lease));
    this.providerEvents = new ExecutionProviderEventOwnership(this.owner);
    this.progress?.bindPermanentFailure(async (execution) => this.recoverRejected(execution));
    this.progress?.bindUnsavedTurnEnded(async (...ended) => this.releaseUnsavedTurn(...ended));
  }

  /**
   * Notify the runtime controller only after writer-backed worker-loss recovery releases the lease. The outcome is
   * the one storage saved; worker loss always saves an interruption.
   */
  bindRecovered(onRecovered: (execution: ExecutionIdentity, outcome?: UnsavedTurnOutcome) => void): void {
    this.onRecovered = onRecovered;
  }

  /** Let accepted progress stop the agent of a turn it is ending because the turn's output could not be saved. */
  bindUnsavedAgentStop(stopAgent: (execution: ExecutionIdentity) => Promise<void>): void {
    this.progress?.bindUnsavedAgentStop(stopAgent);
  }

  /**
   * Settle what a saving exit's ending owes when another release, not the exit's, freed the turn's worker. That
   * release ends the turn, but the exit discarded the save that would have published the ending.
   */
  bindUnsavedEndingSettled(onSettled: (execution: ExecutionIdentity) => void): void {
    this.onUnsavedEndingSettled = onSettled;
  }

  /** A turn whose finish was refused has usually been released already; one that failed mid-turn still holds its worker. */
  private async releaseUnsavedTurn(...[execution, lease, receipt, outcome]: Parameters<UnsavedTurnEnded>): Promise<void> {
    if (receipt.kind !== "committed" && (receipt.kind !== "conflict" || receipt.recoveryState !== "already-terminal")) return;
    const owned = this.owner.current(execution.threadId);
    const holdsLease = owned !== undefined && sameExecution(owned.execution, execution) && sameLease(owned.lease, lease);
    // Only the release that freed the worker ends the turn; the ending is saved either way.
    if (holdsLease && await this.owner.releaseRecovered(execution, receipt)) this.onRecovered?.(execution, outcome);
    else this.onUnsavedEndingSettled?.(execution);
  }

  /** Connect durable plan publication to thread hydration and background attention. */
  bindPlanPhaseChanged(listener: (threadId: string) => void): void {
    this.onPlanPhaseChanged = listener;
    this.progress?.bindPlanPhaseChanged(listener);
  }

  /** Interrupt and release only the rejected execution; other assignments keep their worker. */
  async recoverRejected(execution: ExecutionIdentity): Promise<void> {
    const existing = this.rejectedRecoveries.get(execution.executionId);
    if (existing) return existing;
    const owned = this.owner.current(execution.threadId);
    if (!owned || owned.execution.executionId !== execution.executionId) return;
    const task = this.recoverRejectedOwned(execution, owned.lease);
    this.rejectedRecoveries.set(execution.executionId, task);
    try {
      await task;
    } finally {
      this.rejectedRecoveries.delete(execution.executionId);
    }
  }

  private async recoverRejectedOwned(execution: ExecutionIdentity, lease: ExecutionLease): Promise<void> {
    const receipt = await this.writerPort.interruptWorkerLoss({
      execution, lease,
      reason: "The provider event could not be durably applied to this execution.",
      recoveryIncidentId: workerLossIncidentId({ execution, lease }),
    });
    if (receipt.kind !== "accepted" && receipt.kind !== "committed" && (receipt.kind !== "conflict" || receipt.recoveryState !== "already-terminal")) {
      throw new Error("Rejected execution has no durable recovery evidence");
    }
    if (await this.owner.releaseRecovered(execution, receipt)) this.onRecovered?.(execution);
  }

  /** Wait for the writer and every initial slot before accepting a provider turn. */
  async whenReady(): Promise<void> {
    await this.writer.whenReady();
    const ready = await Promise.all(this.initialWorkers.map((worker) => worker.whenReady()));
    if (ready.length !== EXECUTION_WORKER_COUNT || ready.some((value) => !value)) {
      throw new Error("Execution worker pool did not start");
    }
  }

  /**
   * Stop mailbox admission and flush canonical receipts; application composition closes the shared writer.
   * No accepted save attempt starts at or after `attemptsUntil`.
   */
  async close(options: { readonly attemptsUntil?: number } = {}): Promise<void> {
    await this.mailbox.close();
    try { await this.progress?.close(options); }
    finally { await this.writer.close(); }
  }
}
