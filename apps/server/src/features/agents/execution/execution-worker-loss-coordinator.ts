import * as NodeCrypto from "node:crypto";
import { Cause, Effect, Exit } from "effect";
import { runBoundary } from "@mcode/shared/effect";

import type { CanonicalExecutionWriterPort } from "../canonical/canonical-execution-writer-port.js";
import {
  ExecutionMailboxScheduler,
  type ExecutionLostAssignment,
  type ExecutionMailboxOptions,
  type ExecutionRecoveryReceipt,
} from "./execution-mailbox-scheduler.js";
import type { ExecutionWorkCommand, ExecutionWorkerResult, ExecutionWriteReceipt } from "./execution-worker-handler.js";

const WORKER_LOSS_REASON = "The provider could not prove that this execution was still active after its worker exited.";

type Scheduler = ExecutionMailboxScheduler<ExecutionWorkCommand, ExecutionWorkerResult>;
type SchedulerOptions = Omit<ExecutionMailboxOptions<ExecutionWorkCommand, ExecutionWorkerResult>, "onWorkerLost">;

/** Reconciliation result for a worker slot. A failure leaves that slot unavailable. */
export type WorkerLossResolution =
  | { readonly kind: "recovered"; readonly workerIndex: number }
  | { readonly kind: "failed"; readonly workerIndex: number; readonly error: Error; readonly unresolved: readonly ExecutionLostAssignment[] };

interface LostSlot {
  readonly workerIndex: number;
  readonly unresolved: ExecutionLostAssignment[];
  task: Promise<WorkerLossResolution> | null;
  result: WorkerLossResolution | null;
}

/** Owns the durable handoff between a crashed execution worker and its replacement. */
export class ExecutionWorkerLossCoordinator {
  readonly scheduler: Scheduler;
  private readonly slots = new Map<number, LostSlot>();
  private stopped = false;

  constructor(
    private readonly writer: Pick<CanonicalExecutionWriterPort, "interruptWorkerLoss" | "released">,
    options: SchedulerOptions,
    private readonly onRecovered?: (assignment: ExecutionLostAssignment) => void,
    private readonly runRecovery: (task: Effect.Effect<WorkerLossResolution, unknown>) => Promise<Exit.Exit<WorkerLossResolution, unknown>> = (task) => runBoundary(Effect.exit(task)),
  ) {
    this.scheduler = new ExecutionMailboxScheduler({
      ...options,
      onWorkerLost: (assignments, workerIndex) => this.workerLost(assignments, workerIndex),
    });
  }

  /** Fence new recoveries before the mailbox's owned tasks are interrupted. */
  shutdown(): void {
    this.stopped = true;
    this.scheduler.shutdown();
  }

  /** Wait for the current recovery attempt without starting another attempt. */
  waitForRecovery(workerIndex: number): Promise<WorkerLossResolution> {
    const slot = this.slots.get(workerIndex);
    if (!slot?.task) throw new Error(`No lost execution worker at slot ${workerIndex}`);
    return slot.task;
  }

  /** Retry a failed reconciliation explicitly; no provider command is replayed. */
  retryFailed(workerIndex: number): Promise<WorkerLossResolution> {
    const slot = this.slots.get(workerIndex);
    if (!slot || slot.result?.kind !== "failed") {
      throw new Error(`No failed execution recovery at slot ${workerIndex}`);
    }
    this.schedule(slot);
    if (!slot.task) throw new Error(`No pending execution recovery at slot ${workerIndex}`);
    return slot.task;
  }

  private workerLost(assignments: readonly ExecutionLostAssignment[], workerIndex: number): void {
    const slot: LostSlot = {
      workerIndex,
      unresolved: [...assignments],
      task: null,
      result: null,
    };
    this.slots.set(workerIndex, slot);
    this.schedule(slot);
  }

  private schedule(slot: LostSlot): void {
    if (this.stopped) {
      slot.task = Promise.resolve({ kind: "failed", workerIndex: slot.workerIndex,
        error: new Error("Execution mailbox is shut down"), unresolved: [...slot.unresolved] });
      return;
    }
    slot.result = null;
    slot.task = this.runRecovery(Effect.promise(() => Promise.resolve()).pipe(
      Effect.andThen(this.reconcile(slot)),
    )).then((exit) => {
      const cause = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
      const result: WorkerLossResolution = Exit.isSuccess(exit) ? exit.value : {
        kind: "failed", workerIndex: slot.workerIndex,
        error: cause instanceof Error ? cause : new Error(String(cause)), unresolved: [...slot.unresolved],
      };
      slot.result = result;
      return result;
    });
  }

  private reconcile(slot: LostSlot): Effect.Effect<WorkerLossResolution, unknown> {
    return Effect.gen({ self: this }, function* () {
      while (slot.unresolved.length > 0) {
        const assignment = slot.unresolved[0];
        if (!assignment) break;
        const receipt = yield* Effect.tryPromise({
          try: () => this.writer.interruptWorkerLoss({
            ...assignment,
            reason: WORKER_LOSS_REASON,
            recoveryIncidentId: workerLossIncidentId(assignment),
          }),
          catch: (error) => error,
        });
        const evidence = recoveryEvidence(receipt);
        if (!evidence || !this.scheduler.reconcileLost(assignment.execution, assignment.lease, evidence)) {
          throw new Error(`Lost execution has no matching durable recovery evidence: ${assignment.execution.executionId}`);
        }
        // A dead worker never sends writer-released, so its revoked lease stands in for that release.
        this.writer.released(assignment.execution, assignment.lease);
        this.onRecovered?.(assignment);
        slot.unresolved.shift();
      }
      if (!this.scheduler.replaceWorker(slot.workerIndex)) {
        throw new Error(`Lost execution worker slot ${slot.workerIndex} could not be replaced`);
      }
      return { kind: "recovered", workerIndex: slot.workerIndex } satisfies WorkerLossResolution;
    });
  }
}

function recoveryEvidence(receipt: ExecutionWriteReceipt): ExecutionRecoveryReceipt | null {
  if (receipt.kind === "accepted") return receipt;
  if (receipt.kind === "committed") return receipt;
  if (receipt.kind !== "conflict" || !receipt.recoveryState) return null;
  return { ...receipt, recoveryState: receipt.recoveryState };
}

/** Stable incident identity for a writer-backed interruption of one exact lease. */
export function workerLossIncidentId(assignment: ExecutionLostAssignment): string {
  const hash = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([assignment.execution, assignment.lease])).digest("hex");
  return `worker-loss:${hash}`;
}
