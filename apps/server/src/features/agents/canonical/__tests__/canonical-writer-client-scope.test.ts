import { Effect } from "effect";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closePersistence } from "../../../../application/bootstrap/close-persistence.js";
import { PersistenceScope } from "../../../../runtime/persistence/persistence-scope.js";
import { ApplicationDatabaseWriter, type DatabaseWriterWorker } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import type { ApplicationDatabaseWriterRequest, ApplicationDatabaseWriterResponse } from "../../../../runtime/persistence/sqlite/application-database-writer-protocol.js";
import { CanonicalAgentWriterClient } from "../canonical-agent-writer-client.js";
import type { WriterFailure } from "../canonical-agent-writer-protocol.js";

class CleanupWorker extends EventTarget implements DatabaseWriterWorker {
  onmessage: DatabaseWriterWorker["onmessage"] = null;
  onerror: DatabaseWriterWorker["onerror"] = null;
  readonly acknowledgements: Array<Extract<ApplicationDatabaseWriterRequest, { kind: "ack-operations" }>> = [];
  readonly requested = Promise.withResolvers<void>();
  failure: WriterFailure | undefined;
  terminated = false;

  postMessage(request: ApplicationDatabaseWriterRequest): void {
    if (request.kind === "open") {
      queueMicrotask(() => this.reply({ ...request, kind: "opened", launchTelemetry: { migrated: false, marks: [] } }));
    } else if (request.kind === "ack-operations") {
      this.acknowledgements.push(request);
      this.requested.resolve();
      if (this.failure) {
        const failure = this.failure;
        queueMicrotask(() => this.reply({ ...request, kind: "failed", reason: "write-failed", failure }));
      }
    } else if (request.kind === "close") {
      queueMicrotask(() => this.reply({ ...request, kind: "closed" }));
    } else throw new Error(`Unexpected test worker request: ${request.kind}`);
  }

  reply(response: ApplicationDatabaseWriterResponse): void {
    this.onmessage?.(new MessageEvent("message", { data: response }));
  }

  terminate(): void { this.terminated = true; this.dispatchEvent(new Event("close")); }
}

describe("canonical writer client persistence scope", () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("releases a queued cleanup timer and refuses cleanup after the scope closes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const persistence = new PersistenceScope();
    const worker = new CleanupWorker();
    const writer = new ApplicationDatabaseWriter(NodePath.resolve(".dev/scope-timer.sqlite"), () => worker);
    const client = new CanonicalAgentWriterClient(writer, persistence);
    try {
      await writer.whenReady();
      client.enqueueAcknowledgement("execution", "queued");
      expect(vi.getTimerCount()).toBe(1);
      await persistence.close();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(worker.acknowledgements).toEqual([]);
      expect(() => client.enqueueAcknowledgement("execution", "late")).toThrow("Canonical writer closed");
      expect(worker.terminated).toBe(false);
    } finally { await persistence.close(); await writer.close(); }
  });

  it("interrupts an active drain before a late failure can start fallbacks or queued cleanup", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const persistence = new PersistenceScope();
    const worker = new CleanupWorker();
    const writer = new ApplicationDatabaseWriter(NodePath.resolve(".dev/scope-task.sqlite"), () => worker);
    const client = new CanonicalAgentWriterClient(writer, persistence);
    try {
      await writer.whenReady();
      for (let index = 0; index < 64; index++) client.enqueueAcknowledgement("execution", `held-${index}`);
      await worker.requested.promise;
      client.enqueueAcknowledgement("execution", "queued-behind-held");
      await persistence.close();
      const request = worker.acknowledgements[0];
      if (!request) throw new Error("Expected the admitted cleanup batch");
      worker.reply({ ...request, kind: "failed", reason: "write-failed", failure: { name: "Error", message: "late cleanup failure" } });
      await vi.advanceTimersByTimeAsync(1_000);
      await writer.barrier();
      expect(worker.acknowledgements.map(({ operations }) => operations.length)).toEqual([64]);
      expect(client.pendingAcknowledgementCount).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(worker.terminated).toBe(false);
    } finally { await persistence.close(); await writer.close(); }
  });

  it("restores the identical Promise cause with the serialized worker failure fields", async () => {
    const persistence = new PersistenceScope();
    const worker = new CleanupWorker();
    worker.failure = { name: "SqliteError", message: "cleanup unavailable", code: "SQLITE_CONSTRAINT_TRIGGER", retryAfterSeconds: 2 };
    const writer = new ApplicationDatabaseWriter(NodePath.resolve(".dev/scope-failure.sqlite"), () => worker);
    const transport = vi.spyOn(writer, "sendCanonical");
    const client = new CanonicalAgentWriterClient(writer, persistence);
    try {
      await writer.whenReady();
      const cause: unknown = await client.acknowledgeOperations([{ executionId: "execution", operationId: "failed" }])
        .then(() => undefined, (error: unknown) => error);
      expect(transport.mock.settledResults).toHaveLength(1);
      const transportResult = transport.mock.settledResults[0];
      expect(transportResult?.type).toBe("rejected");
      expect(cause).toBe(transportResult?.value);
      expect(cause).toBeInstanceOf(Error);
      expect(cause).toMatchObject({ name: "SqliteError", message: "Canonical writer write-failed: cleanup unavailable",
        code: "SQLITE_CONSTRAINT_TRIGGER", retryAfterSeconds: 2 });
      expect(client.pendingAcknowledgementCount).toBe(1);
    } finally { await persistence.close(); await writer.close(); }
  });

  it("waits for persistence finalizers before bootstrap closes the writer", async () => {
    const persistence = new PersistenceScope();
    const worker = new CleanupWorker();
    const writer = new ApplicationDatabaseWriter(NodePath.resolve(".dev/scope-shutdown.sqlite"), () => worker);
    const finalizing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const order: string[] = [];
    await writer.whenReady();
    persistence.start(Effect.never.pipe(Effect.ensuring(Effect.promise(async () => {
      finalizing.resolve();
      await release.promise;
      order.push("persistence released");
    }))));
    const shutdown = closePersistence({
      closeScope: () => persistence.close(),
      closeWriter: async () => { order.push("writer closing"); await writer.close(); },
    });
    try {
      await finalizing.promise;
      expect(order).toEqual([]);
      expect(worker.terminated).toBe(false);
      release.resolve();
      await shutdown;
      expect(order).toEqual(["persistence released", "writer closing"]);
      expect(worker.terminated).toBe(true);
    } finally { release.resolve(); await shutdown; }
  });
});
