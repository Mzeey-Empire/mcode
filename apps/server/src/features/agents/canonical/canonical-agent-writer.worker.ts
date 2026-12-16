import "reflect-metadata";
import { repairPullRequestLinks } from "../../pull-requests/links/pull-request-link-repair.js";
import { writeStartupProgress } from "../../../application/bootstrap/startup-progress.js";
import { notifyCommittedThreadActivity } from "../../thread-control/persistence/thread-activity.js";
import { gc } from "bun";
import { Database } from "bun:sqlite";
import { Context, Effect, Layer, ManagedRuntime, Result } from "effect";
import { makeBoundaryRunner, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { PersistenceOperationError } from "../../../runtime/persistence/sqlite/database-writer.js";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { applySQLiteConnectionPolicy } from "../../../runtime/persistence/sqlite/sqlite-connection-policy.js";
import { openDatabase as openBootstrapDatabase, type DatabaseLaunchObservations } from "../../../runtime/persistence/sqlite/database.js";
import { DatabaseStartupRefusal, rootCauseMessage } from "../../../runtime/persistence/sqlite/startup-refusal.js";
import { CanonicalAgentStore } from "./canonical-agent-store.js";
import { CanonicalProviderCommitProjector } from "./canonical-provider-projection.js";
import { CanonicalAcceptedEventWrite } from "./canonical-accepted-write.js";
import { AcceptedContentRejected } from "./accepted-save-failure.js";
import { CanonicalExecutionSemanticWriter } from "./canonical-execution-semantic-writer.js";
import { isGroupableAppend, selectAppendGroup, type QueuedCanonicalWrite } from "./canonical-append-group.js";
import type { CanonicalAgentEventPublisher } from "./canonical-agent-boundary.js";
import { ParentAssistantTextCheckpointStore as ParentAssistantTextCheckpointService } from "../turns/parent-assistant-text-checkpoint-store.js";
import { CanonicalAgentWriterReceipts, CanonicalWriterOperationConflict, CanonicalWriterReceiptCapacity } from "./canonical-agent-writer-receipts.js";
import type {
  CanonicalParentNarrativeClassificationReceipt,
  CanonicalProviderWriteInput,
  CanonicalWriterRequest,
  CanonicalWriterResponse,
  WriterFailure,
} from "./canonical-agent-writer-protocol.js";
import { SEMANTIC_PUBLICATION_PAGE_SIZE } from "./canonical-agent-writer-protocol.js";
import { applicationDatabaseHandlers } from "../../../runtime/persistence/sqlite/application-database-handlers.js";
import { executeOwnedDatabaseCommand } from "../../../runtime/persistence/sqlite/owned-database-command.js";
import { DatabaseQueryOnlyRequestSchema, OrdinaryDatabaseWriteRequestSchema, type ApplicationDatabaseWriterRequest, type ApplicationDatabaseWriterResponse } from "../../../runtime/persistence/sqlite/application-database-writer-protocol.js";
import type { ParentNarrativeRecoveryCommitInput } from "./canonical-agent-boundary.js";
import { canonicalWriterImmediate, withSQLiteBusyRetry } from "./canonical-writer-effects.js";

let db: Database | undefined;
let launchTelemetry: DatabaseLaunchObservations = { migrated: false, marks: [] };
class WorkerDatabase extends Context.Service<WorkerDatabase, Result.Result<{
  readonly connection: Database;
  readonly handlers: ReturnType<typeof applicationDatabaseHandlers>;
}, PersistenceOperationError>>()("@mcode/server/WorkerDatabase") {}

let runtime: ManagedRuntime.ManagedRuntime<WorkerDatabase, never> | undefined;
let runner: BoundaryRunner<WorkerDatabase> | undefined;
let boundary: CanonicalAgentStore | undefined;
let providerProjector: CanonicalProviderCommitProjector | undefined;
let acceptedWriter: CanonicalAcceptedEventWrite | undefined;
let assistantTextCheckpoints: ParentAssistantTextCheckpointService | undefined;
let receipts: CanonicalAgentWriterReceipts | undefined;
let semanticWriter: CanonicalExecutionSemanticWriter | undefined;
let semanticPublication: Pick<CanonicalWriterRequest, "requestId" | "operationId" | "executionId"> | undefined;

function operationError(operation: string, operationId: string, cause: unknown): PersistenceOperationError {
  return new PersistenceOperationError({ operation, operationId, phase: "acknowledgement", cause });
}

function clearHandlers(): void {
  boundary = undefined;
  providerProjector = undefined;
  acceptedWriter = undefined;
  assistantTextCheckpoints = undefined;
  receipts = undefined;
  semanticWriter = undefined;
}

async function openDatabase(dbPath: string, bootstrap = false): Promise<void> {
  if (runtime) throw new Error("Canonical writer has already opened its database");
  launchTelemetry = { migrated: false, marks: [] };
  const resources = Effect.gen(function* () {
    const connection = yield* Effect.acquireRelease(Effect.try({
      try: () => {
        if (!NodePath.isAbsolute(dbPath) || (!bootstrap && !NodeFS.existsSync(dbPath))) {
          throw new Error("Canonical writer requires an existing absolute database path");
        }
        db = bootstrap ? openBootstrapDatabase({ dbPath, launchTelemetry, onWork: writeStartupProgress, repairPullRequestLinks })
          : new Database(dbPath, { strict: true, readwrite: true });
        return db;
      },
      catch: (cause) => operationError("open", "writer:open", cause),
    }), (connection) => Effect.sync(() => {
      db = undefined;
      connection.close(true);
    }));
    yield* Effect.try({
      try: () => applySQLiteConnectionPolicy(connection, true),
      catch: (cause) => operationError("open", "writer:open", cause),
    });
    const handlers = yield* Effect.acquireRelease(Effect.try({
      try: () => applicationDatabaseHandlers(connection),
      catch: (cause) => operationError("open", "writer:open", cause),
    }), () => Effect.sync(clearHandlers));
    yield* Effect.try({
      try: () => {
        providerProjector = new CanonicalProviderCommitProjector(connection);
        boundary = providerProjector.canonical;
        assistantTextCheckpoints = new ParentAssistantTextCheckpointService(connection);
        receipts = new CanonicalAgentWriterReceipts(connection);
        semanticWriter = new CanonicalExecutionSemanticWriter(connection, (events) => {
          const correlation = semanticPublication;
          if (!correlation) throw new Error("Semantic publication has no active request");
          publishSemantic(correlation, events);
        });
        acceptedWriter = new CanonicalAcceptedEventWrite(connection, boundary, semanticWriter);
      },
      catch: (cause) => operationError("open", "writer:open", cause),
    });
    return { connection, handlers };
  });
  // Keep layer construction failures typed without letting them reject the boundary runner.
  runtime = ManagedRuntime.make(Layer.effect(WorkerDatabase, Effect.result(resources)));
  runner = makeBoundaryRunner(runtime);
  const opened = await runner.run(WorkerDatabase);
  if (Result.isFailure(opened)) {
    await closeDatabase();
    throw opened.failure.cause;
  }
}

async function closeDatabase(): Promise<void> {
  await runtime?.dispose();
  runtime = undefined;
  runner = undefined;
}

async function runMessage<A>(operation: Effect.Effect<A, PersistenceOperationError>): Promise<A> {
  if (!runner) throw new Error("Database writer is not open");
  const result = await runner.run(Effect.result(operation));
  if (Result.isFailure(result)) throw result.failure.cause;
  return result.success;
}

function classifyParentNarrativeRecovery(
  input: ParentNarrativeRecoveryCommitInput,
): CanonicalParentNarrativeClassificationReceipt {
  const connection = db;
  const canonical = boundary;
  const checkpoints = assistantTextCheckpoints;
  if (!connection || !canonical || !checkpoints) throw new Error("Canonical writer has not opened its database");
  return connection.transaction(() => {
    const recorded = canonical.recordParentNarrativeRecovery(input);
    if (!recorded) throw new Error("Canonical parent turn was not found");
    const reset = checkpoints.resetInTransaction(input.executionId);
    if (!reset) throw new Error("Provisional assistant text checkpoint was not reset");
    return { recorded, reset };
  })();
}

function assertRouting(input: CanonicalProviderWriteInput, executionId: string): void {
  if (input.executionId !== executionId || !input.threadId || !input.turnId || !input.phase
    || !Array.isArray(input.events) || input.events.length === 0) {
    throw new Error("Invalid canonical writer request");
  }
  if (!input.events.every((event) => eventMatchesRouting(event, input, executionId))) {
    throw new Error("Canonical writer event routing mismatch");
  }
}

function eventMatchesRouting(
  event: CanonicalProviderWriteInput["events"][number],
  input: CanonicalProviderWriteInput,
  executionId: string,
): boolean {
  return event.routing.threadId === input.threadId
    && event.routing.executionId === executionId
    && (event.routing.turnId === undefined || event.routing.turnId === input.turnId);
}

function handle(request: Exclude<CanonicalWriterRequest, { kind: "open" | "close" }>): Effect.Effect<CanonicalWriterResponse, PersistenceOperationError> {
  const correlation = {
    requestId: request.requestId,
    operationId: request.operationId,
    executionId: request.executionId,
  };
  if (request.kind === "ack-operations") {
    return Effect.try({ try: (): CanonicalWriterResponse => {
      if (!receipts) throw new Error("Canonical writer has not opened its database");
      receipts.acknowledgeMany(request.operations);
      return { ...correlation, kind: "operations-acknowledged" };
    }, catch: (cause) => operationError(request.kind, request.operationId, cause) });
  }
  if (request.kind === "semantic-transact" || request.kind === "semantic-worker-loss") {
    return handleSemanticWrite(request, correlation);
  }
  return handleWrite(request, correlation);
}

function handleSemanticWrite(
  request: Extract<CanonicalWriterRequest, { kind: "semantic-transact" | "semantic-worker-loss" }>,
  correlation: Pick<CanonicalWriterRequest, "requestId" | "operationId" | "executionId">,
): Effect.Effect<CanonicalWriterResponse, PersistenceOperationError> {
  return Effect.gen(function* () {
    const writer = yield* Effect.try({ try: () => {
      const writer = semanticWriter;
      if (!writer || semanticPublication) throw new Error("Semantic writer is not ready");
      if (request.kind === "semantic-transact"
        ? request.operation.operationId !== request.operationId
          || request.operation.execution.executionId !== request.executionId
        : `${request.input.lease.leaseId}:worker-lost` !== request.operationId
          || request.input.execution.executionId !== request.executionId) {
        throw new Error("Semantic writer request identity mismatch");
      }
      semanticPublication = correlation;
      return writer;
    }, catch: (cause) => operationError(request.kind, request.operationId, cause) });
    const receipt = yield* withSQLiteBusyRetry(Effect.tryPromise({
      try: async () => request.kind === "semantic-transact"
        ? writer.transact(request.operation) : writer.interruptWorkerLoss(request.input),
      catch: (cause) => operationError(request.kind, request.operationId, cause),
    }));
    return { ...correlation, kind: "semantic-transacted", receipt } satisfies CanonicalWriterResponse;
  }).pipe(Effect.ensuring(Effect.sync(() => { semanticPublication = undefined; })));
}

function publishSemantic(
  correlation: Pick<CanonicalWriterRequest, "requestId" | "operationId" | "executionId">,
  events: Parameters<CanonicalAgentEventPublisher>[0],
): void {
  for (let offset = 0; offset < events.length; offset += SEMANTIC_PUBLICATION_PAGE_SIZE) {
    globalThis.postMessage({ ...correlation, kind: "semantic-publication",
      events: events.slice(offset, offset + SEMANTIC_PUBLICATION_PAGE_SIZE) } satisfies CanonicalWriterResponse);
  }
}

function handleWrite(
  request: Extract<CanonicalWriterRequest, { kind: "commit" | "append-accepted" | "record-parent-narrative-recovery" | "classify-parent-narrative-recovery" }>,
  correlation: Pick<CanonicalWriterRequest, "requestId" | "operationId" | "executionId">,
): Effect.Effect<CanonicalWriterResponse, PersistenceOperationError> {
  return Effect.gen(function* () {
    const resources = yield* Effect.try({ try: () => {
      const canonical = boundary;
      const operationReceipts = receipts;
      if (!canonical || !operationReceipts) throw new Error("Canonical writer has not opened its database");
      return { canonical, operationReceipts };
    }, catch: (cause) => operationError(request.kind, request.operationId, cause) });
    const { canonical, operationReceipts } = resources;
    if (request.kind === "record-parent-narrative-recovery") {
      return yield* Effect.tryPromise({ try: () => {
        if (request.input.executionId !== request.executionId) {
          throw new Error("Canonical writer recovery execution mismatch");
        }
        return operationReceipts.executeBatchedRecovery(request, async () => ({
          ...correlation,
          kind: "parent-narrative-recovery-recorded",
          receipt: { recorded: await canonical.recordParentNarrativeRecoveryYielding(request.input) },
        }));
      }, catch: (cause) => operationError(request.kind, request.operationId, cause) });
    }
    return yield* Effect.try({
      try: () => operationReceipts.execute(request, () => applyWrite(request, correlation, canonical)),
      catch: (cause) => operationError(request.kind, request.operationId, cause),
    });
  });
}

function applyWrite(
  request: Extract<CanonicalWriterRequest, { kind: "commit" | "append-accepted" | "classify-parent-narrative-recovery" }>,
  correlation: Pick<CanonicalWriterRequest, "requestId" | "operationId" | "executionId">,
  canonical: CanonicalAgentStore,
): Extract<CanonicalWriterResponse, { kind: "committed" | "accepted-appended" | "parent-narrative-recovery-recorded" | "parent-narrative-recovery-classified" }> {
  if (request.kind === "append-accepted") {
    if (!acceptedWriter || request.input.execution.executionId !== request.executionId) {
      throw new Error("Accepted writer execution mismatch");
    }
    return { ...correlation, kind: "accepted-appended", result: acceptedWriter.apply(request.input, request.operationId) };
  }
  if (request.kind === "classify-parent-narrative-recovery") {
    if (request.input.executionId !== request.executionId) {
      throw new Error("Canonical writer classification execution mismatch");
    }
    const receipt = classifyParentNarrativeRecovery(request.input);
    return { ...correlation, kind: "parent-narrative-recovery-classified", receipt };
  }
  assertRouting(request.input, request.executionId);
  const projected = request.projectProviderEvents ? requireProviderProjector().commit(request.input) : undefined;
  const result = projected ?? canonical.commit(request.input);
  const { outcome, conversationRevision, rosterRevision, acceptedThrough, durableThrough, events } = result;
  return {
    ...correlation,
    kind: "committed",
    receipt: { outcome, conversationRevision, rosterRevision, acceptedThrough, durableThrough, events,
      ...(projected ? { providerProjection: projected.providerProjection } : {}) },
  };
}

function requireProviderProjector(): CanonicalProviderCommitProjector {
  if (!providerProjector) throw new Error("Canonical provider projector has not opened its database");
  return providerProjector;
}

const requestQueue: QueuedCanonicalWrite[] = [];
let draining = false;

/**
 * Wrappers such as DrizzleError say "Failed to run the query" and keep SQLite's reason in `cause`,
 * which structured clone drops. The root cause is appended so the parent still sees the reason.
 */
function failureMessageWithCause(error: Error): string {
  const root = rootCauseMessage(error);
  return error.message.includes(root) ? error.message : `${error.message}: ${root}`;
}

function describeFailure(error: unknown): WriterFailure {
  if (!(error instanceof Error)) return { name: `NonError:${typeof error}`, message: String(error).slice(0, 8_000) };
  return { name: error.name.slice(0, 128), message: failureMessageWithCause(error).slice(0, 8_000),
    ...(error.stack ? { stack: error.stack.slice(0, 4_000) } : {}),
    ...(error instanceof DatabaseStartupRefusal ? { refusal: error.refusal } : {}),
    ...(error instanceof AcceptedContentRejected ? { contentRejection: error.reason.slice(0, 500) } : {}),
    ...("code" in error && typeof error.code === "string" ? { code: error.code.slice(0, 128) } : {}),
    ...("retryAfterSeconds" in error && typeof error.retryAfterSeconds === "number" && Number.isFinite(error.retryAfterSeconds)
      ? { retryAfterSeconds: error.retryAfterSeconds } : {}) };
}

function failRequest(request: CanonicalWriterRequest, error: unknown): void {
  globalThis.postMessage({ requestId: request.requestId, operationId: request.operationId,
    executionId: request.executionId, kind: "failed", reason: "write-failed",
    failure: describeFailure(error) } satisfies CanonicalWriterResponse);
}

function handleAppendGroup(requests: Extract<CanonicalWriterRequest, { kind: "semantic-transact" }>[]): Effect.Effect<number, PersistenceOperationError> {
  return Effect.gen(function* () {
    const first = requests[0];
    if (!first) return 0;
    const outcome = yield* Effect.result(withSQLiteBusyRetry(Effect.try({ try: () => {
      const writer = semanticWriter;
      if (!writer || semanticPublication) throw new Error("Semantic writer is not ready");
      return writer.transactAppendGroup(requests.map((request) => request.operation));
    }, catch: (cause) => operationError(first.kind, first.operationId, cause) })));
    if (Result.isFailure(outcome)) {
      // A rolled-back peer must not inherit another execution's write failure.
      // Replaying semantic operations is safe because their durable receipts fence duplicates.
      for (const request of requests) yield* handleCanonicalRequest(request);
      return requests.length;
    }
    for (const [index, result] of outcome.success.entries()) {
      const request = requests[index];
      if (!request) throw new Error("Semantic append group lost its request");
      const correlation = { requestId: request.requestId, operationId: request.operationId, executionId: request.executionId };
      for (const events of result.publications) publishSemantic(correlation, events);
      globalThis.postMessage({ ...correlation, kind: "semantic-transacted", receipt: result.receipt } satisfies CanonicalWriterResponse);
    }
    return outcome.success.length;
  });
}

function handleCanonicalRequest(request: Exclude<CanonicalWriterRequest, { kind: "open" | "close" }>): Effect.Effect<void> {
  return Effect.gen(function* () {
    const result = yield* Effect.result(handle(request));
    const response: CanonicalWriterResponse = Result.isSuccess(result) ? result.success : {
      requestId: request.requestId, operationId: request.operationId, executionId: request.executionId,
      kind: "failed", reason: writeFailureReason(request, result.failure.cause),
      failure: describeFailure(result.failure.cause),
    };
    notifyActivity(request.requestId);
    globalThis.postMessage(response);
    if (requestQueue.length === 1 && response.kind === "semantic-transacted" && response.receipt.kind === "committed"
      && request.kind === "semantic-transact" && request.operation.mutation.kind === "finish-live-event") gc(true);
  });
}

function writeFailureReason(request: CanonicalWriterRequest, error: unknown): Extract<CanonicalWriterResponse, { kind: "failed" }>["reason"] {
  switch (request.kind) {
    case "ack-operations":
    case "semantic-transact":
    case "semantic-worker-loss": return "write-failed";
    default: return error instanceof CanonicalWriterOperationConflict ? "operation-conflict"
      : error instanceof CanonicalWriterReceiptCapacity ? "receipt-capacity" : "write-failed";
  }
}

async function handleSingleRequest(request: CanonicalWriterRequest): Promise<void> {
  if (request.kind !== "open" && request.kind !== "close") return runMessage(handleCanonicalRequest(request));
  const correlation = { requestId: request.requestId, operationId: request.operationId, executionId: request.executionId };
  let response: CanonicalWriterResponse;
  if (request.kind === "open") {
    try {
      await openDatabase(request.dbPath, request.bootstrap);
      response = { ...correlation, kind: "opened", launchTelemetry };
    } catch (error) {
      response = { ...correlation, kind: "failed", reason: "open-failed", failure: describeFailure(error) };
    }
  } else {
    await closeDatabase();
    response = { ...correlation, kind: "closed" };
  }
  notifyActivity(request.requestId);
  globalThis.postMessage(response);
}

function scheduleDrain(): void {
  const scheduled = canonicalWriterImmediate.pipe(Effect.tap(() => Effect.sync(() => { void drainRequests(); })));
  // Opening and closing bracket the runtime; only their scheduling needs the service-free boundary.
  if (runner) runner.start(scheduled);
  else startBoundary(scheduled);
}

async function drainRequests(): Promise<void> {
  const queued = requestQueue[0];
  if (!queued) { draining = false; return; }
  const request = queued.request;
  let consumed = 1;
  try {
    const group = selectAppendGroup(requestQueue);
    if (group.length > 1) consumed = await runMessage(handleAppendGroup(group));
    else await handleSingleRequest(request);
  } catch (error) {
    console.error("Canonical writer request failed unexpectedly", error);
    failRequest(request, error);
  } finally {
    requestQueue.splice(0, consumed);
    if (requestQueue.length > 0) scheduleDrain();
    else draining = false;
  }
}

globalThis.onmessage = (message: MessageEvent<ApplicationDatabaseWriterRequest>): void => {
  const request = message.data;
  if (request.kind === "query-only-policy") {
    void handleOrdinaryRequest(request);
    return;
  }
  if (request.kind === "ordinary-write") {
    void handleOrdinaryRequest(request);
    return;
  }
  try {
    requestQueue.push({ request,
      bytes: request.kind === "semantic-transact" && isGroupableAppend(request.operation)
        ? Buffer.byteLength(JSON.stringify(request.operation), "utf8") : 0 });
  } catch (error) {
    failRequest(request, error);
    return;
  }
  if (!draining) {
    draining = true;
    // Collect already-ready messages without waiting for a group to fill.
    scheduleDrain();
  }
};

async function handleOrdinaryRequest(
  request: Extract<ApplicationDatabaseWriterRequest, { kind: "ordinary-write" | "query-only-policy" }>,
): Promise<void> {
  let result: unknown;
  try {
    if (!runner) throw new Error("Database writer is not open");
    const outcome = await runner.run(Effect.result(Effect.gen(function* () {
      const resources = yield* WorkerDatabase;
      if (Result.isFailure(resources)) return yield* Effect.fail(resources.failure);
      return yield* Effect.try({
        try: () => {
          const { connection, handlers } = resources.success;
          if (request.kind === "query-only-policy") {
            const parsed = DatabaseQueryOnlyRequestSchema.parse(request);
            connection.run(parsed.enabled ? "PRAGMA query_only = ON" : "PRAGMA query_only = OFF");
            return undefined;
          }
          const parsed = OrdinaryDatabaseWriteRequestSchema.parse(request);
          const handler = handlers.get(parsed.name);
          if (!handler) throw new Error("Database operation is not registered");
          return executeOwnedDatabaseCommand(connection, handler, parsed.input);
        },
        catch: (cause) => operationError(request.name, request.requestId, cause),
      });
    })));
    if (Result.isFailure(outcome)) throw outcome.failure.cause;
    result = outcome.success;
  } catch (error) {
    if (request.kind === "ordinary-write") notifyActivity(request.requestId);
    globalThis.postMessage({ kind: "ordinary-failed", requestId: request.requestId,
      name: request.name, failure: describeFailure(error) } satisfies ApplicationDatabaseWriterResponse);
    return;
  }
  // A lost reply after commit is uncertain. Only failures inside the transaction are rolled back.
  if (request.kind === "ordinary-write") notifyActivity(request.requestId);
  globalThis.postMessage({ kind: "ordinary-written", requestId: request.requestId,
    name: request.name, result } satisfies ApplicationDatabaseWriterResponse);
}

function notifyActivity(requestId: string): void {
  if (!db) return;
  notifyCommittedThreadActivity(db, (activity) => {
    globalThis.postMessage({ kind: "thread-activity", requestId, ...activity } satisfies ApplicationDatabaseWriterResponse);
  });
}

process.on("exit", () => db?.close(true));
