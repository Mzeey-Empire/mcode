import { Effect, Layer, ManagedRuntime } from "effect";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import type { TurnSavingStatus } from "@mcode/contracts/models/turn-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { PersistenceScope } from "../../../../runtime/persistence/persistence-scope.js";
import { BoundedProgressRetention } from "../../execution/progress-retention-budget.js";
import { ThreadProgressOwner } from "../../execution/thread-progress-owner.js";
import type { AcceptedProgressBatch, SavedProgressReceipt } from "../../execution/thread-progress-types.js";
import { AcceptedSaveScheduler } from "../accepted-save-scheduler.js";
import { SavingStatusPublisher } from "../saving-status-publisher.js";

const execution = { threadId: "scope-thread", turnId: "scope-turn", executionId: "10000000-0000-4000-8000-000000000001" };
const limits = { maxEvents: 20, maxBytes: 100_000, reservedControlEvents: 2, reservedControlBytes: 5_000 };
const saving = { threadId: execution.threadId, executionId: execution.executionId, mode: "saving",
  accepted: { epoch: "scope-epoch", sequence: 1 }, saved: { epoch: "scope-epoch", sequence: 0 },
  pendingEvents: 1, pendingBytes: 100, oldestPendingAt: "2026-12-09T12:00:00.000Z" } satisfies TurnSavingStatus;

function batches(...ids: string[]) {
  const owner = new ThreadProgressOwner<string>({ threadId: execution.threadId, epoch: "scope-epoch", durableRevision: 0,
    limits, sharedBudget: new BoundedProgressRetention(limits) });
  return ids.map((operationId) => {
    const result = owner.accept({ operationId, execution, admission: "progress", write: `accepted ${operationId}`, events: [{
      eventId: operationId, routing: execution, sourceProviderId: "codex", sourceIdentities: [],
      payload: { type: "turn.started", startedAt: "2026-12-09T12:00:00.000Z" },
    }] });
    if (result.kind !== "accepted") throw new Error(`Unexpected admission: ${result.kind}`);
    return result.batch;
  });
}

function receipt(batch: AcceptedProgressBatch<string>): SavedProgressReceipt {
  return { operationId: batch.operationId, contentHash: batch.contentHash, predecessor: batch.predecessor,
    through: batch.through, durableRevision: batch.through.sequence };
}

afterEach(() => { vi.useRealTimers(); });

it("drains a held save and its queued suffix after server disposal, before persistence closes", async () => {
  const persistence = new PersistenceScope();
  const runtime = ManagedRuntime.make(Layer.empty);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const saved: string[] = [];
  const writes: string[] = [];
  let serverStopped = false;
  const scheduler = new AcceptedSaveScheduler<string>({ writer: { append: async (batch) => {
    writes.push(batch.operationId);
    if (batch.operationId === "held") { started.resolve(); await release.promise; }
    return receipt(batch);
  } }, maxAttempts: 2, retryDelayMs: 1_000, classify: () => "transient",
  onSaved: async (batch) => { saved.push(batch.operationId); }, onFailure: async () => {} }, persistence);
  try {
    const runner = makeBoundaryRunner(runtime);
    runner.start(Effect.never.pipe(Effect.ensuring(Effect.sync(() => { serverStopped = true; }))));
    await runner.run(Effect.sync(() => {
      for (const batch of batches("held", "queued")) scheduler.enqueue(batch);
      expect(writes).toEqual([]);
    }));
    await started.promise;
    await runtime.dispose();
    expect(serverStopped).toBe(true);
    expect(writes).toEqual(["held"]);
    expect(saved).toEqual([]);
    release.resolve();
    await scheduler.close();
    expect(saved).toEqual(["held", "queued"]);
    expect(scheduler.depth()).toEqual({ pending: 0, pendingBytes: 0, threads: 0, inFlight: false });
    expect(persistence.isClosed).toBe(false);
  } finally {
    release.resolve();
    await runtime.dispose();
    await persistence.close();
  }
});

it("publishes the latest status to its family after the default 250 ms delay", async () => {
  vi.useFakeTimers();
  const persistence = new PersistenceScope();
  const published: TurnSavingStatus[] = [];
  const publisher = new SavingStatusPublisher((status) => published.push(status), undefined, persistence);
  try {
    publisher.publish(saving, ["child"]);
    publisher.publish({ ...saving, pendingEvents: 2 }, ["latest-child"]);
    await vi.advanceTimersByTimeAsync(249);
    expect(published).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(published).toEqual([
      { ...saving, pendingEvents: 2 },
      { ...saving, threadId: "latest-child", pendingEvents: 2 },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await persistence.close();
    publisher.close();
  }
});

it("cancels retry, close-wait and status timers at persistence close without later writes or publications", async () => {
  vi.useFakeTimers();
  const persistence = new PersistenceScope();
  const writes: string[] = [];
  const published: TurnSavingStatus[] = [];
  const publisher = new SavingStatusPublisher((status) => published.push(status), undefined, persistence);
  const scheduler = new AcceptedSaveScheduler<string>({ writer: { append: async (batch) => {
    writes.push(batch.operationId);
    throw new Error("database busy");
  } }, maxAttempts: 3, retryDelayMs: 1_000, classify: () => "transient",
  onSaved: async () => {}, onFailure: async () => {} }, persistence);
  try {
    const [batch] = batches("retry");
    if (!batch) throw new Error("Missing accepted batch");
    scheduler.enqueue(batch);
    publisher.publish(saving, []);
    await scheduler.settle();
    expect(vi.getTimerCount()).toBe(2);
    const closing = scheduler.close();
    await persistence.close();
    await closing;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(() => scheduler.enqueue(batch)).toThrow();
    expect(scheduler.retry(execution.threadId)).toBe(false);
    publisher.publish(saving, []);
    publisher.close();
    expect(writes).toEqual(["retry"]);
    expect(published).toEqual([]);
    expect(scheduler.depth().pending).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await persistence.close();
    publisher.close();
  }
});

it("retries the identical accepted bytes after a transient failure", async () => {
  vi.useFakeTimers();
  const persistence = new PersistenceScope();
  const writes: string[] = [];
  const saved: string[] = [];
  const [batch] = batches("original");
  if (!batch) throw new Error("Missing accepted batch");
  const acceptedBytes = JSON.stringify(batch);
  const scheduler = new AcceptedSaveScheduler<string>({ writer: { append: async (batch) => {
    writes.push(JSON.stringify(batch));
    if (writes.length === 1) throw new Error("database busy");
    return receipt(batch);
  } }, maxAttempts: 2, retryDelayMs: 1_000, classify: () => "transient",
  onSaved: async (batch) => { saved.push(batch.operationId); }, onFailure: async () => {} }, persistence);
  try {
    scheduler.enqueue(batch);
    await scheduler.settle();
    expect(writes).toEqual([acceptedBytes]);
    expect(saved).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    await scheduler.close();
    expect(writes).toEqual([acceptedBytes, acceptedBytes]);
    expect(saved).toEqual(["original"]);
  } finally { await persistence.close(); }
});
