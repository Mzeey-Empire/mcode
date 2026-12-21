import { ApplicationDatabaseWriter, DatabaseWriterAdmissionFull } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import * as NodeCrypto from "node:crypto";
import { logger } from "@mcode/shared";
import { Effect, Result } from "effect";
import { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";
import { PersistenceOperationError } from "../../../runtime/persistence/sqlite/database-writer.js";
import type { CanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import type {
  CanonicalParentNarrativeClassificationReceipt,
  CanonicalParentNarrativeRecoveryReceipt,
  CanonicalProviderWriteInput,
  CanonicalProviderWriteReceipt,
  CanonicalProjectedProviderWriteReceipt,
  CanonicalWriterRequest,
  CanonicalWriterResponse,
  CanonicalAcceptedWriteReceipt,
} from "./canonical-agent-writer-protocol.js";
import type { CanonicalAcceptedWriteInput } from "./canonical-accepted-write.js";

import type { ParentNarrativeRecoveryCommitInput } from "./canonical-agent-boundary.js";
import type { ExecutionSemanticOperation, ExecutionWriteReceipt } from "../execution/execution-worker-handler.js";
import type { LostExecutionInterruption } from "./canonical-execution-semantic-writer.js";

const MAX_PENDING_ACKNOWLEDGEMENTS = 64;
const MAX_ACK_RETRIES_BEFORE_WRITE = 8;
const MAX_PENDING_WRITES = 64;
const ACKNOWLEDGEMENT_BATCH_SIZE = 64;
const ACKNOWLEDGEMENT_DELAY_MS = 250;

interface PendingAcknowledgement {
  executionId: string;
  operationId: string;
}



/** Receipt cleanup cannot be forgotten when its bounded retry queue is full. */
export class CanonicalWriterAcknowledgementCapacity extends Error {}

/** Adapts receipt-backed canonical operations to the shared application database owner. */
export class CanonicalAgentWriterClient {
  private retryingAcknowledgements: Promise<void> | undefined;
  private readonly pendingAcknowledgements = new Map<string, PendingAcknowledgement>();
  private readonly queuedAcknowledgements = new Map<string, PendingAcknowledgement>();
  private acknowledgementTimer: (() => void) | undefined;
  private readonly acknowledgementCapacityFailures = new Map<string, CanonicalWriterAcknowledgementCapacity>();
  private acknowledgementTrackingFailure: CanonicalWriterAcknowledgementCapacity | undefined;
  private closing = false;
  private stopping = false;
  private pendingWrites = 0;

  constructor(private readonly databaseWriter: ApplicationDatabaseWriter,
    private readonly persistence: PersistenceScope = new PersistenceScope()) {}

  /** Wait for the shared application owner. */
  whenReady(): Promise<void> { return this.databaseWriter.whenReady(); }

  /** Resolves with committed envelopes for main-loop publication; it never publishes them itself. */
  async commit(operationId: string, input: CanonicalProviderWriteInput): Promise<CanonicalProviderWriteReceipt> {
    return this.commitInput(operationId, input);
  }

  /** Commit and interpret a provider batch in the same fenced SQLite transaction. */
  async commitProjected(operationId: string, input: CanonicalProviderWriteInput): Promise<CanonicalProjectedProviderWriteReceipt> {
    const receipt = await this.commitInput(operationId, input, true);
    if (!receipt.providerProjection) throw new Error("Canonical provider commit has no projection receipt");
    return { ...receipt, providerProjection: receipt.providerProjection };
  }

  private async commitInput(operationId: string, input: CanonicalProviderWriteInput, projectProviderEvents?: true): Promise<CanonicalProviderWriteReceipt> {
    if (!operationId || !input.executionId) throw new Error("Canonical writer operation and execution IDs are required");
    void this.retryPendingAcknowledgements();
    const response = await this.sendWithRetry({
      kind: "commit", requestId: NodeCrypto.randomUUID(), operationId, executionId: input.executionId, input,
      ...(projectProviderEvents ? { projectProviderEvents } : {}),
    });
    if (response.kind !== "committed") throw new Error("Canonical writer returned an unexpected response");
    return response.receipt;
  }

  /** Store the same immutable accepted batch; its receipt contains no publication side effect. */
  async appendAccepted(operationId: string, input: CanonicalAcceptedWriteInput): Promise<CanonicalAcceptedWriteReceipt> {
    if (!operationId || !input.execution.executionId) throw new Error("Accepted writer operation and execution IDs are required");
    void this.retryPendingAcknowledgements();
    const response = await this.sendWithRetry({ kind: "append-accepted", requestId: NodeCrypto.randomUUID(), operationId,
      executionId: input.execution.executionId, input });
    if (response.kind !== "accepted-appended") throw new Error("Canonical writer returned an unexpected accepted append response");
    return response.result;
  }

  /** Commits one execution operation and delivers bounded pages after each durable write. */
  async transactSemantic(
    operation: ExecutionSemanticOperation,
    onPublication: (events: readonly CanonicalAgentEventEnvelope[]) => void,
  ): Promise<ExecutionWriteReceipt> {
    if (!operation.operationId || !operation.execution.executionId) {
      throw new Error("Semantic writer operation and execution IDs are required");
    }
    const response = await this.sendWithRetry({
      kind: "semantic-transact", requestId: NodeCrypto.randomUUID(),
      operationId: operation.operationId, executionId: operation.execution.executionId, operation,
    }, false, onPublication);
    if (response.kind !== "semantic-transacted") throw new Error("Canonical writer returned an unexpected response");
    return response.receipt;
  }

  /** Reconcile a lost execution and deliver bounded committed publication pages. */
  async interruptWorkerLoss(
    input: LostExecutionInterruption,
    onPublication: (events: readonly CanonicalAgentEventEnvelope[]) => void,
  ): Promise<ExecutionWriteReceipt> {
    const operationId = `${input.lease.leaseId}:worker-lost`;
    void this.retryPendingAcknowledgements();
    const response = await this.sendWithRetry({
      kind: "semantic-worker-loss", requestId: NodeCrypto.randomUUID(), operationId,
      executionId: input.execution.executionId, input,
    }, false, onPublication);
    if (response.kind !== "semantic-transacted") throw new Error("Canonical writer returned an unexpected response");
    return response.receipt;
  }

  /** Resolves after recovery writes finish; a lost reply replays the durable receipt. */
  async recordParentNarrativeRecovery(
    operationId: string,
    input: ParentNarrativeRecoveryCommitInput,
  ): Promise<CanonicalParentNarrativeRecoveryReceipt> {
    if (!operationId || !input.executionId) throw new Error("Canonical writer operation and execution IDs are required");
    void this.retryPendingAcknowledgements();
    const response = await this.sendWithRetry({
      kind: "record-parent-narrative-recovery", requestId: NodeCrypto.randomUUID(), operationId,
      executionId: input.executionId, input,
    });
    if (response.kind !== "parent-narrative-recovery-recorded") {
      throw new Error("Canonical writer returned an unexpected response");
    }
    return response.receipt;
  }

  /** Atomically persists recovery and resets provisional assistant text; the caller retires its journal after receipt. */
  async classifyParentNarrativeRecovery(
    operationId: string,
    input: ParentNarrativeRecoveryCommitInput,
  ): Promise<CanonicalParentNarrativeClassificationReceipt> {
    if (!operationId || !input.executionId) throw new Error("Canonical writer operation and execution IDs are required");
    void this.retryPendingAcknowledgements();
    const response = await this.sendWithRetry({
      kind: "classify-parent-narrative-recovery", requestId: NodeCrypto.randomUUID(), operationId,
      executionId: input.executionId, input,
    });
    if (response.kind !== "parent-narrative-recovery-classified") {
      throw new Error("Canonical writer returned an unexpected response");
    }
    return response.receipt;
  }

  /** Releases handled receipts after publication or journal discard completes. */
  async acknowledgeOperations(operations: PendingAcknowledgement[]): Promise<void> {
    this.validateAcknowledgements(operations);
    return new Promise((resolve, reject) => {
      void this.persistence.run(Effect.result(this.deleteAcknowledgements(operations)).pipe(
        Effect.tap((result) => Effect.sync(() => {
          if (Result.isFailure(result)) reject(result.failure.cause);
          else resolve();
        })),
      )).catch(reject);
    });
  }

  /** Retain handled progress receipts for bounded cleanup without blocking the next save. */
  enqueueAcknowledgement(executionId: string, operationId: string): void {
    const operation = { executionId, operationId };
    this.validateAcknowledgements([operation]);
    const key = acknowledgementKey(executionId, operationId);
    if (this.pendingAcknowledgements.has(key) || this.queuedAcknowledgements.has(key)) return;
    if (this.pendingAcknowledgements.size >= MAX_PENDING_ACKNOWLEDGEMENTS) {
      throw new CanonicalWriterAcknowledgementCapacity("Canonical writer acknowledgement retry queue is full");
    }
    this.queuedAcknowledgements.set(key, operation);
    if (this.queuedAcknowledgements.size >= ACKNOWLEDGEMENT_BATCH_SIZE) {
      void this.flushQueuedAcknowledgements();
    } else if (!this.acknowledgementTimer) {
      this.acknowledgementTimer = this.persistence.schedule(() => {
        this.acknowledgementTimer = undefined;
        void this.flushQueuedAcknowledgements();
      }, ACKNOWLEDGEMENT_DELAY_MS);
    }
  }

  private validateAcknowledgements(operations: PendingAcknowledgement[]): void {
    if (this.closing || this.stopping || this.persistence.isClosed) throw new Error("Canonical writer closed");
    for (const operation of operations) {
      if (!operation.executionId || !operation.operationId) throw new Error("Canonical writer operation and execution IDs are required");
    }
  }

  /** Number of handled operations whose receipt deletion still needs a retry. */
  get pendingAcknowledgementCount(): number {
    return this.pendingAcknowledgements.size;
  }

  /** Flush receipt cleanup without closing the application-owned writer. */
  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    await this.retryingAcknowledgements;
    if (!this.persistence.isClosed) await this.flushQueuedAcknowledgements();
    this.stopping = true;
    const capacityFailure = this.acknowledgementTrackingFailure ?? this.acknowledgementCapacityFailures.values().next().value;
    if (capacityFailure) throw capacityFailure;
    const remaining = this.pendingAcknowledgements.size + this.queuedAcknowledgements.size;
    if (remaining) throw new Error(`Canonical writer closed with ${remaining} unacknowledged operations`);
  }

  private sendAcknowledgements(operations: PendingAcknowledgement[]): Effect.Effect<void, PersistenceOperationError> {
    return Effect.tryPromise({
      try: async () => {
        const response = await this.sendWithRetry({
          kind: "ack-operations", requestId: NodeCrypto.randomUUID(), operationId: "", executionId: "", operations,
        }, this.closing);
        if (response.kind !== "operations-acknowledged") throw new Error("Canonical writer returned an unexpected response");
      },
      catch: cleanupFailure,
    });
  }

  private flushQueuedAcknowledgements(retryLimit = MAX_PENDING_ACKNOWLEDGEMENTS): Promise<void> {
    this.acknowledgementTimer?.();
    this.acknowledgementTimer = undefined;
    if (this.persistence.isClosed) return Promise.resolve();
    if (!this.retryingAcknowledgements) {
      let resolve = () => {};
      let reject = (_cause: unknown) => {};
      const completion = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
      this.retryingAcknowledgements = completion;
      const drain = Effect.gen({ self: this }, function* () {
        yield* this.drainAcknowledgements(retryLimit);
        while (this.queuedAcknowledgements.size) yield* this.drainAcknowledgements(MAX_PENDING_ACKNOWLEDGEMENTS);
      }).pipe(
        Effect.ensuring(Effect.sync(() => {
          this.retryingAcknowledgements = undefined;
        })),
        Effect.onInterrupt(() => Effect.sync(resolve)),
      );
      void this.persistence.run(drain).then(resolve, reject);
      return completion;
    }
    return this.retryingAcknowledgements;
  }

  private retryPendingAcknowledgements(): Promise<void> {
    if (this.closing || this.persistence.isClosed) return Promise.resolve();
    // The database owner serializes requests; awaiting cleanup here would hold live saves behind every fallback deletion.
    if (this.retryingAcknowledgements) return this.retryingAcknowledgements;
    if (this.pendingAcknowledgements.size === 0) return Promise.resolve();
    return this.flushQueuedAcknowledgements(MAX_ACK_RETRIES_BEFORE_WRITE);
  }

  private drainAcknowledgements(retryLimit: number): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      const retries = [...this.pendingAcknowledgements].slice(0, retryLimit);
      const operations = new Map([...retries, ...this.queuedAcknowledgements]);
      this.queuedAcknowledgements.clear();
      const entries = [...operations.values()];
      for (let offset = 0; offset < entries.length; offset += ACKNOWLEDGEMENT_BATCH_SIZE) {
        yield* Effect.result(this.deleteAcknowledgements(entries.slice(offset, offset + ACKNOWLEDGEMENT_BATCH_SIZE)));
      }
    });
  }

  private deleteAcknowledgements(operations: PendingAcknowledgement[]): Effect.Effect<void, PersistenceOperationError> {
    return Effect.gen({ self: this }, function* () {
      const result = yield* Effect.result(this.sendAcknowledgements(operations).pipe(Effect.tap(() => Effect.sync(() => {
        for (const operation of operations) {
          const key = acknowledgementKey(operation.executionId, operation.operationId);
          this.pendingAcknowledgements.delete(key);
          this.queuedAcknowledgements.delete(key);
          this.acknowledgementCapacityFailures.delete(key);
        }
      }))));
      if (Result.isSuccess(result)) return;
      const error = result.failure.cause;
      if (operations.length > 1) {
        let failure: PersistenceOperationError | undefined;
        // A transaction rollback does not identify which receipt poisoned the batch.
        for (const operation of operations) {
          const deleted = yield* Effect.result(this.deleteAcknowledgements([operation]));
          if (Result.isFailure(deleted)) failure = deleted.failure;
        }
        if (failure) return yield* Effect.fail(failure);
        return;
      }
      const operation = operations[0];
      if (!operation) return yield* Effect.fail(result.failure);
      const key = acknowledgementKey(operation.executionId, operation.operationId);
      if (!this.pendingAcknowledgements.has(key) && this.pendingAcknowledgements.size >= MAX_PENDING_ACKNOWLEDGEMENTS) {
        const failure = new CanonicalWriterAcknowledgementCapacity("Canonical writer acknowledgement retry queue is full", { cause: error });
        this.retainCapacityFailure(key, failure);
        logger.error("Canonical writer receipt cleanup exceeded retry capacity", {
          ...operation, error: failure.message, cause: error instanceof Error ? error.message : String(error),
        });
        return yield* Effect.fail(cleanupFailure(failure));
      }
      this.pendingAcknowledgements.delete(key);
      this.pendingAcknowledgements.set(key, operation);
      return yield* Effect.fail(result.failure);
    });
  }

  private retainCapacityFailure(key: string, failure: CanonicalWriterAcknowledgementCapacity): void {
    if (this.acknowledgementCapacityFailures.size < MAX_PENDING_ACKNOWLEDGEMENTS || this.acknowledgementCapacityFailures.has(key)) {
      this.acknowledgementCapacityFailures.set(key, failure);
    } else {
      // Once identities exceed bounded tracking, successful retries cannot prove complete cleanup.
      this.acknowledgementTrackingFailure = failure;
    }
  }

  private sendWithRetry(
    request: CanonicalWriterRequest,
    allowDuringClose = false,
    onPublication?: (events: readonly CanonicalAgentEventEnvelope[]) => void,
  ): Promise<CanonicalWriterResponse> {
    if (this.stopping || this.persistence.isClosed || (this.closing && !allowDuringClose)) return Promise.reject(new Error("Canonical writer closed"));
    if (request.kind === "ack-operations") return this.databaseWriter.sendCanonical(request, onPublication);
    if (this.pendingWrites >= MAX_PENDING_WRITES) return Promise.reject(new DatabaseWriterAdmissionFull("Canonical writer admission is full"));
    this.pendingWrites++;
    return this.databaseWriter.sendCanonical(request, onPublication).finally(() => { this.pendingWrites--; });
  }
}

function acknowledgementKey(executionId: string, operationId: string): string {
  return JSON.stringify([executionId, operationId]);
}

function cleanupFailure(cause: unknown): PersistenceOperationError {
  return new PersistenceOperationError({ operation: "ack-operations", operationId: "", phase: "acknowledgement", cause });
}
