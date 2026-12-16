import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeV8 from "node:v8";
import { Effect, Exit, Result, Scope } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { publishThreadActivity } from "../../../features/thread-control/persistence/thread-activity.js";
import type { CanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import type { DatabaseLaunchObservations } from "./database.js";
import type { CanonicalWriterRequest, CanonicalWriterResponse } from "../../../features/agents/canonical/canonical-agent-writer-protocol.js";
import { SEMANTIC_PUBLICATION_PAGE_SIZE } from "../../../features/agents/canonical/canonical-agent-writer-protocol.js";
import { DatabaseStartupRefusal } from "./startup-refusal.js";
import { AcceptedContentRejected, WRITER_ADMISSION_FULL_CODE } from "../../../features/agents/canonical/accepted-save-failure.js";
import { serverModuleUrl } from "../../environment/server-module-url.js";
import type { DatabaseWriteOperation } from "./database-write-operation.js";
import type { ApplicationDatabaseWriterRequest, ApplicationDatabaseWriterResponse } from "./application-database-writer-protocol.js";
import { DatabaseWriter, PersistenceAdmissionFull, PersistenceOperationError, PersistenceOutcomeUnknown, PersistenceWorkerLost, type PersistenceFailure } from "./database-writer.js";

/** Maximum retained ordinary and canonical command jobs, including reserved control capacity. */
export const DATABASE_WRITER_MAX_PENDING = 256;
const MAX_PENDING_BYTES = 16 * 1024 * 1024;
const RESERVED_CONTROL = 32;
const RESERVED_CONTROL_BYTES = 2 * 1024 * 1024;
const MAX_RECEIPT_ATTEMPTS = 3;
const CONTROL_REQUEST_KINDS = new Set<ApplicationDatabaseWriterRequest["kind"]>([
  "close", "ack-operations", "semantic-worker-loss", "query-only-policy",
]);

interface PendingWrite {
  readonly request: ApplicationDatabaseWriterRequest;
  readonly bytes: number;
  readonly resolve: (response: ApplicationDatabaseWriterResponse) => void;
  readonly reject: (error: Error) => void;
  readonly onPublication?: (events: readonly CanonicalAgentEventEnvelope[]) => void;
  attempts: number;
  publishedCount: number;
  attemptPublicationCount: number;
  publicationError?: Error;
}

/** Admission failed before the operation reached SQLite. */
export class DatabaseWriterAdmissionFull extends Error {
  readonly code = WRITER_ADMISSION_FULL_CODE;
}

/** The worker disappeared after dispatch; this ordinary mutation must not be blindly retried. */
export class DatabaseWriteOutcomeUnknown extends Error {}

/** Startup initialization belongs to the owner; replacement workers never restore migration backups. */
export interface DatabaseWriterInitialization {
  readonly bootstrap: boolean;
}

/** The part of a worker thread the writer drives, so tests can supply one that outlives a writer. */
export interface DatabaseWriterWorker extends EventTarget {
  onmessage: ((event: MessageEvent<ApplicationDatabaseWriterResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: ApplicationDatabaseWriterRequest): void;
  terminate(): void;
}

/** Owns one bounded FIFO and the application's only writable runtime connection. */
export class ApplicationDatabaseWriter {
  private readonly workerScope = Scope.makeUnsafe();
  private readonly createWorker: () => DatabaseWriterWorker;
  private bootstrapObservationsValue: DatabaseLaunchObservations = { migrated: false, marks: [] };
  private worker: DatabaseWriterWorker | undefined;
  private readonly queue: PendingWrite[] = [];
  private retainedBytes = 0;
  private dispatched: PendingWrite | undefined;
  private ready: Promise<void>;
  private initialize: { resolve(): void; reject(error: Error): void } | undefined;
  private generation = 0;
  private recovering: Promise<void> | undefined;
  private closing = false;
  private closeTask: Promise<void> | undefined;
  private readonly idleWaiters: Array<() => void> = [];
  private readonly workerFailures = new WeakSet<Error>();

  /** Provide this existing owner to Effect callers without building another writer or runtime. */
  readonly effects: typeof DatabaseWriter.Service = {
    execute: (operation, input) => this.executeEffect(operation, input),
    sendCanonical: (request, onPublication) => this.sendCanonicalEffect(request, onPublication),
    whenReady: () => this.lifecycleEffect("readiness", () => this.whenReady()),
    barrier: () => this.lifecycleEffect("barrier", () => this.barrier()),
    close: () => this.lifecycleEffect("close", () => this.close()),
  };

  constructor(
    private readonly dbPath: string,
    createWorker?: () => DatabaseWriterWorker,
    private readonly initialization: DatabaseWriterInitialization = { bootstrap: false },
    private readonly effectRunner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {
    if (!NodePath.isAbsolute(dbPath)) throw new Error("Database writer path must be absolute");
    this.createWorker = createWorker ?? (() => createDatabaseWriterWorker(this.workerScope));
    this.ready = this.startWorker();
  }

  /** Bootstrap observations supplied after ready. */
  get bootstrapObservations(): DatabaseLaunchObservations {
    return this.bootstrapObservationsValue;
  }

  /** Wait until the writable connection is ready without blocking the server event loop. */
  whenReady(): Promise<void> { return this.ready; }

  /** Apply the isolated reliability harness fault to the writable owner connection. */
  async setQueryOnlyForReliability(enabled: boolean): Promise<void> {
    const response = await this.admit({ kind: "query-only-policy", requestId: NodeCrypto.randomUUID(),
      name: "database.queryOnly", enabled });
    if (response.kind !== "ordinary-written" || response.name !== "database.queryOnly" || response.result !== undefined) {
      throw new DatabaseWriteOutcomeUnknown("Database policy returned an unexpected committed result");
    }
  }

  /** Resolve only with a validated result from a committed allowlisted operation. */
  execute<Input, Output>(operation: DatabaseWriteOperation<Input, Output>, input: Input): Promise<Output> {
    return new Promise((resolve, reject) => {
      // Settle at acknowledgement, before the runner's Promise adds a turn behind barrier observers.
      void this.effectRunner.run(Effect.result(this.executeEffect(operation, input)).pipe(
        Effect.tap((result) => Effect.sync(() => {
          if (Result.isFailure(result)) reject(result.failure.cause);
          else resolve(result.success);
        })),
      )).catch(reject);
    });
  }

  private executeEffect<Input, Output>(operation: DatabaseWriteOperation<Input, Output>, input: Input): Effect.Effect<Output, PersistenceFailure> {
    return Effect.suspend(() => {
      const operationId = NodeCrypto.randomUUID();
      const failure = (cause: unknown, phase: PersistenceFailure["phase"]) =>
        this.persistenceFailure(cause, operation.name, operationId, phase);
      // A caller's interruption must wait for acknowledgement and committed-result validation.
      return Effect.gen({ self: this }, function* () {
        const parsed = yield* Effect.try({
          try: () => structuredClone(operation.input.parse(input)),
          catch: (cause) => failure(cause, "input"),
        });
        const response = yield* Effect.tryPromise({
          try: () => this.admit({ kind: "ordinary-write", requestId: operationId, name: operation.name, input: parsed }),
          catch: (cause) => failure(cause, cause instanceof DatabaseWriterAdmissionFull ? "admission" : "acknowledgement"),
        });
        return yield* Effect.try({
          try: () => {
            if (response.kind !== "ordinary-written" || response.name !== operation.name) {
              throw new DatabaseWriteOutcomeUnknown("Database writer returned an unexpected operation result");
            }
            const output = operation.output.safeParse(response.result);
            if (!output.success) throw new DatabaseWriteOutcomeUnknown(
              `Committed response validation failed for ${operation.name}`, { cause: output.error });
            return output.data;
          },
          catch: (cause) => failure(cause, "output"),
        });
      }).pipe(Effect.uninterruptible);
    });
  }

  private lifecycleEffect(phase: "readiness" | "barrier" | "close", run: () => Promise<void>): Effect.Effect<void, PersistenceFailure> {
    return Effect.tryPromise({
      try: run,
      catch: (cause) => this.persistenceFailure(cause, `writer:${phase}`, `writer:${phase}`, phase),
    });
  }

  private persistenceFailure(cause: unknown, operation: string, operationId: string, phase: PersistenceFailure["phase"]): PersistenceFailure {
    const context = { cause, operation, operationId, phase };
    if (cause instanceof DatabaseWriterAdmissionFull) return new PersistenceAdmissionFull(context);
    if (cause instanceof DatabaseWriteOutcomeUnknown) return new PersistenceOutcomeUnknown(context);
    if (cause instanceof Error && this.workerFailures.has(cause)) return new PersistenceWorkerLost(context);
    return new PersistenceOperationError(context);
  }

  /** Receipt-backed canonical commands share admission and preserve their replay/publication identities. */
  sendCanonical(
    request: CanonicalWriterRequest,
    onPublication?: (events: readonly CanonicalAgentEventEnvelope[]) => void,
  ): Promise<CanonicalWriterResponse> {
    return new Promise((resolve, reject) => {
      // Settle inside the program, as ordinary writes do, before post-write observers continue.
      void this.effectRunner.run(Effect.result(this.sendCanonicalEffect(request, onPublication)).pipe(
        Effect.tap((result) => Effect.sync(() => {
          if (Result.isFailure(result)) reject(result.failure.cause);
          else resolve(result.success);
        })),
      )).catch(reject);
    });
  }

  private sendCanonicalEffect(
    request: CanonicalWriterRequest,
    onPublication?: (events: readonly CanonicalAgentEventEnvelope[]) => void,
  ): Effect.Effect<CanonicalWriterResponse, PersistenceFailure> {
    const failure = (cause: unknown, phase: PersistenceFailure["phase"]) =>
      this.persistenceFailure(cause, request.kind, request.operationId, phase);
    return Effect.gen({ self: this }, function* () {
      yield* Effect.try({
        try: () => {
          if (request.kind === "open" || request.kind === "close") throw new Error("Database lifecycle belongs to its owner");
        },
        catch: (cause) => failure(cause, "input"),
      });
      const response = yield* Effect.tryPromise({
        try: () => this.admit(request, onPublication),
        catch: (cause) => failure(cause, cause instanceof DatabaseWriterAdmissionFull ? "admission" : "acknowledgement"),
      });
      return yield* Effect.try({
        try: () => {
          if (response.kind === "ordinary-written" || response.kind === "ordinary-failed" || response.kind === "thread-activity") {
            throw new Error("Database writer returned an unexpected canonical result");
          }
          return response;
        },
        catch: (cause) => failure(cause, "output"),
      });
    }).pipe(Effect.uninterruptible);
  }

  /** Wait until all previously admitted work has settled. */
  barrier(): Promise<void> {
    if (this.queue.length === 0 && !this.dispatched) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  /** Stop admission, drain producers' admitted work, then close and terminate the worker. */
  close(): Promise<void> {
    this.closeTask ??= this.closeOwned();
    return this.closeTask;
  }

  private async closeOwned(): Promise<void> {
    this.closing = true;
    try {
      await this.barrier();
      await this.ready;
      const response = await this.admit({ kind: "close", requestId: NodeCrypto.randomUUID(),
        operationId: "writer:close", executionId: "writer:init" }, undefined, true);
      if (response.kind !== "closed") throw new Error("Database writer did not close its connection");
    } finally {
      const worker = this.worker;
      this.worker = undefined;
      if (worker) await terminateWorker(worker);
      await runBoundary(Scope.close(this.workerScope, Exit.void));
    }
  }

  private admit(
    request: ApplicationDatabaseWriterRequest,
    onPublication?: (events: readonly CanonicalAgentEventEnvelope[]) => void,
    duringClose = false,
  ): Promise<ApplicationDatabaseWriterResponse> {
    if (this.closing && !duringClose) return Promise.reject(new Error("Database writer closed"));
    const immutable = structuredClone(request);
    const bytes = NodeV8.serialize(immutable).byteLength;
    const control = isControlRequest(request);
    if (this.queue.length >= DATABASE_WRITER_MAX_PENDING - (control ? 0 : RESERVED_CONTROL)
      || this.retainedBytes + bytes > MAX_PENDING_BYTES - (control ? 0 : RESERVED_CONTROL_BYTES)) {
      return Promise.reject(new DatabaseWriterAdmissionFull("Database writer admission is full"));
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ request: immutable, bytes, resolve, reject, onPublication,
        attempts: 0, publishedCount: 0, attemptPublicationCount: 0 });
      this.retainedBytes += bytes;
      void this.pump();
    });
  }

  private async pump(): Promise<void> {
    if (this.dispatched || this.recovering) return;
    const pending = this.queue[0];
    if (!pending) { this.releaseIdle(); return; }
    this.dispatched = pending;
    try {
      if (!this.worker) this.ready = this.startWorker();
      await this.ready;
      if (!this.ownsPending(pending)) return;
      const worker = this.worker;
      if (!worker) throw new Error("Database writer is unavailable");
      pending.attempts++;
      pending.attemptPublicationCount = 0;
      worker.postMessage(pending.request);
    } catch (error) {
      if (this.ownsPending(pending)) this.finish(undefined, asError(error));
    }
  }

  private ownsPending(pending: PendingWrite): boolean {
    return this.dispatched === pending && this.recovering === undefined;
  }

  private startWorker(): Promise<void> {
    const generation = ++this.generation;
    const worker = this.createWorker();
    this.worker = worker;
    worker.onmessage = (event: MessageEvent<ApplicationDatabaseWriterResponse>) => {
      if (this.generation === generation) this.receive(event.data);
    };
    worker.onerror = (event) => this.workerLost(worker, generation, false, event.message);
    worker.addEventListener("close", () => this.workerLost(worker, generation, true));
    return new Promise((resolve, reject) => {
      this.initialize = { resolve, reject };
      worker.postMessage({ kind: "open", requestId: "writer:open", operationId: "writer:open",
        executionId: "writer:init", dbPath: this.dbPath,
        bootstrap: generation === 1 && this.initialization.bootstrap } satisfies CanonicalWriterRequest);
    });
  }

  private receive(response: ApplicationDatabaseWriterResponse): void {
    if (response.kind === "thread-activity") {
      publishThreadActivity({ threadId: response.threadId, at: response.at });
      return;
    }
    if (response.requestId === "writer:open") {
      this.receiveOpen(response);
      return;
    }
    const pending = this.dispatched;
    if (!pending || response.requestId !== pending.request.requestId) return;
    if (!matchesResponse(pending.request, response)) {
      const worker = this.worker;
      if (worker) this.workerLost(worker, this.generation, false);
      return;
    }
    if (response.kind === "semantic-publication") {
      this.receivePublication(pending, response.events);
      return;
    }
    if (response.kind === "failed" || response.kind === "ordinary-failed") {
      this.finish(undefined, responseError(response));
    } else this.finish(response, pending.publicationError);
  }

  private receiveOpen(response: ApplicationDatabaseWriterResponse): void {
    if (response.kind === "opened") {
      this.bootstrapObservationsValue = response.launchTelemetry;
      this.initialize?.resolve();
    }
    else this.initialize?.reject(responseError(response));
    this.initialize = undefined;
  }

  private receivePublication(pending: PendingWrite, events: readonly CanonicalAgentEventEnvelope[]): void {
    if (pending.publicationError) return;
    try { this.deliverPublication(pending, events); }
    catch (error) { pending.publicationError = asError(error); }
  }

  private deliverPublication(pending: PendingWrite, events: readonly CanonicalAgentEventEnvelope[]): void {
    if (!pending.onPublication || events.length === 0 || events.length > SEMANTIC_PUBLICATION_PAGE_SIZE) {
      throw new Error("Database writer publication page is invalid");
    }
    const skipped = Math.min(events.length, Math.max(0, pending.publishedCount - pending.attemptPublicationCount));
    if (skipped < events.length) pending.onPublication(events.slice(skipped));
    pending.attemptPublicationCount += events.length;
    pending.publishedCount = Math.max(pending.publishedCount, pending.attemptPublicationCount);
  }

  private workerLost(worker: DatabaseWriterWorker, generation: number, terminated: boolean, reason?: string): void {
    if (this.generation !== generation || this.worker !== worker) return;
    this.worker = undefined;
    const failure = new Error(reason ? `Canonical writer worker closed: ${reason}` : "Canonical writer worker closed");
    this.workerFailures.add(failure);
    this.initialize?.reject(failure);
    this.initialize = undefined;
    const pending = this.dispatched;
    this.recovering = (async () => {
      // Install the recovery fence before settling the head can release unsent jobs.
      await Promise.resolve();
      if (!terminated) await terminateWorker(worker);
      if (pending && (pending.request.kind === "ordinary-write" || pending.request.kind === "query-only-policy") && pending.attempts > 0) {
        this.finish(undefined, new DatabaseWriteOutcomeUnknown(
          `Outcome unknown for ${pending.request.name}; the dispatched write was not replayed`, { cause: failure }));
      } else if (pending && pending.attempts >= MAX_RECEIPT_ATTEMPTS) {
        this.finish(undefined, failure);
      } else this.dispatched = undefined;
      if (this.queue.length) {
        this.ready = this.startWorker();
        await this.ready;
      }
    })().catch((error: unknown) => {
      while (this.queue.length) this.finish(undefined, asError(error));
    }).finally(() => {
      this.recovering = undefined;
      void this.pump();
    });
  }

  private finish(response?: ApplicationDatabaseWriterResponse, error?: Error): void {
    const pending = this.queue.shift();
    this.dispatched = undefined;
    if (!pending) return;
    this.retainedBytes -= pending.bytes;
    if (error) pending.reject(error);
    else if (response) pending.resolve(response);
    else pending.reject(new Error("Database writer operation has no result"));
    if (!this.recovering) void this.pump();
  }

  private releaseIdle(): void {
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }
}

function matchesResponse(request: ApplicationDatabaseWriterRequest, response: ApplicationDatabaseWriterResponse): boolean {
  if (request.kind === "ordinary-write" || request.kind === "query-only-policy") {
    return (response.kind === "ordinary-written" || response.kind === "ordinary-failed") && response.name === request.name;
  }
  return response.kind !== "ordinary-written" && response.kind !== "ordinary-failed" && response.kind !== "thread-activity"
    && request.operationId === response.operationId && request.executionId === response.executionId;
}

function responseError(response: ApplicationDatabaseWriterResponse): Error {
  if (response.kind !== "failed" && response.kind !== "ordinary-failed") return new Error("Unexpected database writer response");
  const failure = response.failure;
  let error: Error;
  if (failure?.refusal) error = new DatabaseStartupRefusal(failure.refusal);
  else if (failure && "contentRejection" in failure && failure.contentRejection) error = new AcceptedContentRejected(failure.contentRejection);
  else error = new Error(failureMessage(response));
  if (failure) copyFailureFields(error, failure);
  return error;
}

function copyFailureFields(error: Error, failure: NonNullable<Extract<ApplicationDatabaseWriterResponse, { kind: "failed" | "ordinary-failed" }>["failure"]>): void {
  error.name = failure.name;
  if (failure.stack) error.stack = failure.stack;
  if (failure.code) Object.assign(error, { code: failure.code });
  if ("retryAfterSeconds" in failure && typeof failure.retryAfterSeconds === "number") {
    Object.assign(error, { retryAfterSeconds: failure.retryAfterSeconds });
  }
}

function failureMessage(response: Extract<ApplicationDatabaseWriterResponse, { kind: "failed" | "ordinary-failed" }>): string {
  if (response.kind === "ordinary-failed") return response.failure.message || response.failure.name;
  const suffix = response.failure ? ": " + (response.failure.message || response.failure.name) : "";
  return "Canonical writer " + response.reason + suffix;
}

function isControlRequest(request: ApplicationDatabaseWriterRequest): boolean {
  return CONTROL_REQUEST_KINDS.has(request.kind)
    || request.kind === "ordinary-write" && request.name === "database.optimize";
}

function asError(error: unknown): Error { return error instanceof Error ? error : new Error(String(error)); }

function terminateWorker(worker: DatabaseWriterWorker): Promise<void> {
  return new Promise((resolve) => {
    worker.addEventListener("close", () => resolve(), { once: true });
    worker.terminate();
  });
}

/** Start the production writer worker thread. */
export function createDatabaseWriterWorker(owner?: Scope.Scope): Worker {
  const moduleUrl = serverModuleUrl(import.meta.url);
  const filename = moduleUrl.endsWith(".cjs")
    ? "./canonical-agent-writer.worker.cjs"
    : "../../../features/agents/canonical/canonical-agent-writer.worker.ts";
  const url = new URL(filename, moduleUrl);
  const options = { type: "module", smol: true } satisfies WorkerOptions & { smol: boolean };
  const scope = owner ? Scope.forkUnsafe(owner) : Scope.makeUnsafe();
  let worker: Worker | undefined;
  let failure: unknown;
  let closed = false;
  startBoundary(Effect.acquireRelease(
    Effect.try({ try: () => new Worker(url, options), catch: (cause) => cause }),
    (owned) => Effect.sync(() => { if (!closed) owned.terminate(); }),
  ).pipe(
    Effect.tap((owned) => Effect.sync(() => { worker = owned; })),
    Effect.catch((cause) => Effect.sync(() => { failure = cause; })),
    Effect.provideService(Scope.Scope, scope),
  ));
  if (!worker) {
    startBoundary(Scope.close(scope, Exit.void));
    throw failure;
  }
  worker.addEventListener("close", () => {
    closed = true;
    startBoundary(Scope.close(scope, Exit.void));
  }, { once: true });
  return worker;
}
