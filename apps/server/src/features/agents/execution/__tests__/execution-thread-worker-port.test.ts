import "reflect-metadata";
import type { ProviderEventDraft } from "@mcode/providers";
import { AgentEventSchema, type AgentEvent } from "@mcode/contracts/events/agent-event";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { Context, Exit, Layer, Scope } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import { describe, expect, it, vi } from "vitest";
import { openMigratedTestDatabase } from "../../../../runtime/persistence/sqlite/testing/migrated-test-database.js";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { serverOperationTimeline } from "../../../../runtime/diagnostics/server-operation-timeline.js";
import { ProviderEventIngress } from "../../../providers/composition/provider-event-ingress.js";
import { ProviderResources } from "../../../providers/composition/provider-resources.js";
import { CanonicalAgentWriterClient } from "../../canonical/canonical-agent-writer-client.js";
import { CanonicalExecutionWriterPort } from "../../canonical/canonical-execution-writer-port.js";
import { ExecutionLivePublicationRelease } from "../../canonical/execution-live-publication-release.js";

import type {
  DataOnlyParentTurnFinishInput,
  DataOnlyParentTurnStartInput,
} from "../../canonical/canonical-parent-turn-write.js";
import {
  ExecutionMailboxScheduler,
  type ExecutionMailboxLimits,
  type ExecutionLostAssignment,
} from "../execution-mailbox-scheduler.js";
import type { ExecutionIdentity, ExecutionLease } from "../execution-mailbox-protocol.js";
import { ExecutionThreadWorkerPort } from "../execution-worker-port.js";
import type {
  ExecutionSemanticOperation,
  ExecutionSemanticWriter,
  ExecutionWorkCommand,
  ExecutionWorkerResult,
  ExecutionWriteReceipt,
} from "../execution-worker-handler.js";
import { ProgressAdmissionError, RejectedProviderObservationError } from "../execution-writer-failure.js";

const EXECUTION: ExecutionIdentity = {
  threadId: "real-worker-thread",
  turnId: "real-worker-turn",
  executionId: "00000000-0000-4000-8000-000000000002",
};

const START_INPUT: DataOnlyParentTurnStartInput = {
  thread: { id: EXECUTION.threadId, workspaceId: "fixture-workspace", providerId: "codex", createdAt: "2026-09-24T12:00:00.000Z" },
  turnId: EXECUTION.turnId,
  executionId: EXECUTION.executionId,
  permissionMode: "full",
  providerIdentities: [],
  userMessage: { kind: "create", content: "Test", sequence: 1 },
};

const FINISH_INPUT: DataOnlyParentTurnFinishInput = {
  threadId: EXECUTION.threadId,
  turnId: EXECUTION.turnId,
  executionId: EXECUTION.executionId,
  providerId: "codex",
  providerIdentities: [],
  outcome: "cancelled",
  projection: { kind: "writer-staged" },
};

const FINISH_COMMAND: Extract<ExecutionWorkCommand, { kind: "finish-live-event" }> = {
  kind: "finish-live-event", outcome: "cancelled", input: FINISH_INPUT,
  projection: { threadId: EXECUTION.threadId, executionId: EXECUTION.executionId,
    outcome: "cancelled", endedAt: "2026-09-24T12:00:00.000Z",
    assistant: { content: "", model: null, attachments: [] }, narrative: [] },
};

const LIMITS: ExecutionMailboxLimits = {
  maxPending: 8,
  maxPendingBytes: 8_000,
  reservedControl: 4,
  reservedControlBytes: 4_000,
  maxPerExecutionPending: 6,
  maxPerExecutionBytes: 6_000,
  reservedPerExecutionControl: 3,
  reservedPerExecutionControlBytes: 3_000,
};

class AcknowledgingWriter implements ExecutionSemanticWriter {
  readonly operations: ExecutionSemanticOperation[] = [];
  readonly releases: { execution: ExecutionIdentity; lease: ExecutionLease }[] = [];

  async transact(operation: ExecutionSemanticOperation): Promise<ExecutionWriteReceipt> {
    this.operations.push(operation);
    return { kind: "committed", operationId: operation.operationId, durableRevision: this.operations.length };
  }

  released(execution: ExecutionIdentity, lease: ExecutionLease): void {
    this.releases.push({ execution, lease });
  }
}

function fixture(writer: ExecutionSemanticWriter, workerUrl?: URL) {
  const ports: ExecutionThreadWorkerPort[] = [];
  const lost: ExecutionLostAssignment[][] = [];
  const scheduler = new ExecutionMailboxScheduler<ExecutionWorkCommand, ExecutionWorkerResult>({
    workerCount: 1,
    limits: LIMITS,
    createWorker: () => {
      const port = new ExecutionThreadWorkerPort(writer, workerUrl);
      ports.push(port);
      return port;
    },
    onWorkerLost: (executions) => lost.push([...executions]),
  });
  const claim = scheduler.claim(EXECUTION, 1);
  if (claim.kind !== "claimed") throw new Error(`Claim failed: ${claim.kind}`);
  return { scheduler, port: ports[0]!, lost, lease: claim.lease };
}

function submit(
  scheduler: ExecutionMailboxScheduler<ExecutionWorkCommand, ExecutionWorkerResult>,
  lease: ExecutionLease,
  command: Parameters<typeof scheduler.submit>[0]["command"],
) {
  const admission = scheduler.submit({ execution: EXECUTION, lease, command, byteLength: 1_000 });
  if (admission.kind !== "admitted") throw new Error(`Admission failed: ${admission.kind}`);
  return admission.completion;
}

function eventDraft(): ProviderEventDraft {
  return {
    eventId: "real-worker-event-1",
    routing: { ...EXECUTION, itemId: "real-worker-item-1" },
    sourceProviderId: "codex",
    sourceIdentities: [],
    sourceSequence: 1,
    payload: { type: "turn.started", startedAt: "2026-09-24T12:00:00.000Z" },
  };
}

describe("ExecutionThreadWorkerPort", () => {
  it.each([false, true])("keeps delayed real writer work out of ingress attribution (Streaming checkpoint: %s)", async (parentLive) => {
    const directory = NodeFS.mkdtempSync(NodePath.resolve("../../.dev/stall-writer-"));
    const dbPath = NodePath.join(directory, "app.sqlite");
    const db = openMigratedTestDatabase(dbPath);
    const nowIso = "2026-09-24T12:00:00.000Z";
    db.prepare("INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("fixture-workspace", "Attribution", directory, nowIso, nowIso);
    db.prepare("INSERT INTO threads (id, workspace_id, title, branch, provider, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(EXECUTION.threadId, "fixture-workspace", "Attribution", "main", "codex", nowIso, nowIso);
    const owner = new ApplicationDatabaseWriter(dbPath);
    const writer = new CanonicalAgentWriterClient(owner);
    const published: AgentEvent[] = [];
    const durable = new CanonicalExecutionWriterPort(writer, () => {}, new ExecutionLivePublicationRelease({
      isBound: () => true, publish: (event) => published.push(event),
    }));
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const provider = new NodeEvents.EventEmitter();
    const providerScope = Scope.makeUnsafe();
    const providerContext = await runBoundary(Layer.build(ProviderResources.layer()).pipe(Scope.provide(providerScope)));
    const resources = Context.get(providerContext, ProviderResources);
    const nativeProvider = {
      id: "codex",
      on(event: string, handler: (...args: unknown[]) => void) {
        provider.on(event, handler);
        return () => { provider.off(event, handler); };
      },
    } as unknown as ReturnType<typeof resources.nativeRegistry.resolve>;
    resources.registerNative(nativeProvider);
    const ingress = new ProviderEventIngress(() => undefined, resources);
    const delivered: AgentEvent[] = [];
    ingress.start(resources.nativeRegistry, {
      handleProjectedCommitted: ({ event }) => { delivered.push(event); now += 5; },
      handleProviderFileMutation: () => { now += 5; },
      handleProviderTurnDiff: () => {},
    });
    const requested = Promise.withResolvers<void>();
    let delayWrite = false;
    const { scheduler, lease } = fixture({ transact: (operation) => {
      const pending = durable.transact(operation);
      if (delayWrite) {
        now = 255;
        requested.resolve();
      }
      return pending.then((receipt) => {
        if (receipt.kind === "committed") ingress.acceptProjectedCommitted(receipt.providerEvents ?? []);
        return receipt;
      });
    } });
    const observation = (sequence: number, event: AgentEvent): ExecutionWorkCommand => ({
      kind: "event", phase: "running", nativeCursor: null, events: [{
        eventId: `attribution-event-${sequence}`, routing: { ...EXECUTION, itemId: `attribution-item-${sequence}` },
        sourceProviderId: "codex", sourceSequence: sequence, sourceIdentities: [],
        payload: { type: "item.recorded", item: { id: `attribution-item-${sequence}`, threadId: EXECUTION.threadId,
          turnId: EXECUTION.turnId, kind: "system", providerIdentities: [], createdAt: nowIso, updatedAt: nowIso,
          payload: { projection: "providerRuntimeEvent", runtimeEvent: { event } } } },
      }],
    });
    try {
      await expect(submit(scheduler, lease, { kind: "start", providerId: "codex",
        input: { ...START_INPUT, userMessage: { kind: "create", messageId: "attribution-user", content: "Test", sequence: 1 } },
        ...(parentLive ? { parentLive: { planFeature: "none", precedingMessageId: "attribution-user" } } : {}) }))
        .resolves.toMatchObject({ kind: "reply", result: { kind: "committed" } });
      await expect(submit(scheduler, lease, observation(1, {
        type: "turnStarted", threadId: EXECUTION.threadId, turnExecutionId: EXECUTION.executionId,
      }))).resolves.toMatchObject({ kind: "reply", result: { kind: "committed" } });
      await ingress.waitForThread(EXECUTION.threadId);
      delivered.length = 0;
      serverOperationTimeline.reset();
      db.run("BEGIN IMMEDIATE");
      delayWrite = true;
      now = 250;
      let completed = false;
      const pending = submit(scheduler, lease, observation(2, {
        type: "textDelta", threadId: EXECUTION.threadId, turnExecutionId: EXECUTION.executionId,
        delta: "Checkpointed answer", isFinalResponse: true,
      })).then((reply) => { completed = true; return reply; });
      await requested.promise;
      provider.emit("file_mutation_start", { threadId: EXECUTION.threadId, turnExecutionId: EXECUTION.executionId,
        toolCallId: "tool", toolName: "Write", toolInput: {} });
      now = 750;
      expect(completed).toBe(false);
      expect(delivered).toEqual([]);
      expect(serverOperationTimeline.consume(250, 750)).toEqual({
        status: "unknown", reason: "inconclusive", uncoveredMs: 495, overwrittenCount: 0, omittedCount: 0,
        candidates: [{ operation: "provider-callback", threadId: null, executionId: EXECUTION.executionId,
          startedAt: 255, endedAt: 260, nestingDepth: 0, overlapMs: 5 }],
      });
      db.run("COMMIT");
      await expect(pending).resolves.toMatchObject({ kind: "reply", result: { kind: "committed" } });
      await ingress.waitForThread(EXECUTION.threadId);
      if (parentLive) {
        expect(db.query("SELECT text FROM parent_assistant_text_checkpoint_chunks WHERE execution_id = ?").all(EXECUTION.executionId))
          .toEqual([{ text: "Checkpointed answer" }]);
        expect(published.filter((event) => event.type === "textDelta")).toMatchObject([{ delta: "Checkpointed answer" }]);
        expect(serverOperationTimeline.consume(750, 1250)).toMatchObject({ status: "unknown", reason: "absent", candidates: [] });
      } else {
        expect(delivered).toMatchObject([{ type: "textDelta", delta: "Checkpointed answer", turnExecutionId: EXECUTION.executionId }]);
        expect(serverOperationTimeline.consume(750, 1250)).toMatchObject({
          status: "unknown", reason: "inconclusive", uncoveredMs: 495,
          candidates: [{ operation: "event-apply", executionId: EXECUTION.executionId, overlapMs: 5 }],
        });
      }
    } finally {
      if (db.inTransaction) db.run("ROLLBACK");
      scheduler.shutdown();
      ingress.shutdown();
      await runBoundary(Scope.close(providerScope, Exit.void));
      await writer.close();
      await owner.close();
      db.close(true);
      clock.mockRestore();
      serverOperationTimeline.reset();
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  }, 10_000);

  it("checkpoints a rejected observation across real worker IPC and still completes", async () => {
    const writer = new AcknowledgingWriter();
    let rejectNext = false;
    const { scheduler, lease, lost } = fixture({ transact: async (operation) => {
      if (rejectNext && operation.mutation.kind === "append-events") {
        rejectNext = false;
        throw new RejectedProviderObservationError(new Error("tool projection failed"));
      }
      return writer.transact(operation);
    } });
    const observation = (sequence: number, type: AgentEvent["type"], fields: Record<string, unknown> = {}): Extract<ExecutionWorkCommand, { kind: "event" }> => {
      const event = AgentEventSchema().parse({ type, threadId: EXECUTION.threadId, turnExecutionId: EXECUTION.executionId, ...fields });
      const itemId = `worker-item-${sequence}`;
      const createdAt = "2026-09-24T12:00:00.000Z";
      return { kind: "event", phase: "running", nativeCursor: null, events: [{ eventId: `worker-event-${sequence}`,
        routing: { ...EXECUTION, itemId }, sourceProviderId: "codex", sourceSequence: sequence, sourceIdentities: [],
        payload: { type: "item.recorded", item: { id: itemId, threadId: EXECUTION.threadId, turnId: EXECUTION.turnId,
          kind: "system", providerIdentities: [], payload: { projection: "providerRuntimeEvent", runtimeEvent: { event } }, createdAt, updatedAt: createdAt } } }] };
    };
    try {
      await submit(scheduler, lease, { kind: "start", providerId: "codex", parentLive: { planFeature: "none", precedingMessageId: "worker-user" },
        input: { ...START_INPUT, userMessage: { kind: "create", messageId: "worker-user", content: "Test", sequence: 1 } } });
      await submit(scheduler, lease, observation(1, "turnStarted"));
      rejectNext = true;
      await expect(submit(scheduler, lease, observation(2, "textDelta", { delta: "Discarded" })))
        .resolves.toMatchObject({ kind: "reply", result: { kind: "dropped", reason: "acceptance-rejected" } });
      await submit(scheduler, lease, observation(3, "textDelta", { delta: "Good answer", isFinalResponse: true }));
      await expect(submit(scheduler, lease, { ...observation(4, "ended", { outcome: "completed" }),
        terminalInput: { ...EXECUTION, providerId: "codex", providerIdentities: [], outcome: "completed", projection: { kind: "writer-staged" } } }))
        .resolves.toMatchObject({ kind: "reply", result: { kind: "committed", parentEvent: { terminal: { outcome: "completed", assistant: { content: "Good answer" } } } } });
      expect(writer.operations.map((operation) => operation.mutation.kind)).toEqual(["begin", "append-events", "checkpoint", "append-events", "finish-live-event"]);
      expect(lost).toEqual([]);
    } finally {
      scheduler.shutdown();
    }
  }, 10_000);

  it("starts and closes the real Bun Worker", async () => {
    const port = new ExecutionThreadWorkerPort(new AcknowledgingWriter());
    try {
      await expect(port.whenReady()).resolves.toBe(true);
      await expect(port.close()).resolves.toBe(true);
    } finally {
      port.terminate();
    }
  }, 10_000);

  it("runs a complete synthetic execution through a real Worker and writer RPC", async () => {
    const writer = new AcknowledgingWriter();
    const { scheduler, port, lease } = fixture(writer);
    try {
      await expect(submit(scheduler, lease, { kind: "start", providerId: "codex", input: START_INPUT }))
        .resolves.toMatchObject({ kind: "reply", result: { kind: "committed", durableRevision: 1 } });
      await expect(port.whenReady()).resolves.toBe(true);
      await expect(submit(scheduler, lease, { kind: "event", phase: "running", nativeCursor: null, events: [eventDraft()] }))
        .resolves.toMatchObject({ kind: "reply", result: { kind: "committed", durableRevision: 2 } });
      await expect(submit(scheduler, lease, { kind: "stop", requestId: "stop-real-worker" }))
        .resolves.toMatchObject({ kind: "reply", result: { kind: "committed", durableRevision: 3 } });
      await expect(submit(scheduler, lease, { kind: "checkpoint", phase: "stopping", nativeCursor: null }))
        .resolves.toMatchObject({ kind: "reply", result: { kind: "committed", durableRevision: 4 } });
      await expect(submit(scheduler, lease, FINISH_COMMAND))
        .resolves.toMatchObject({ kind: "reply", result: { kind: "committed", durableRevision: 5 } });
      expect(writer.releases).toEqual([]);
      await expect(submit(scheduler, lease, { kind: "release" }))
        .resolves.toEqual({ kind: "reply", result: { kind: "released" } });
      expect(writer.releases).toEqual([{ execution: EXECUTION, lease }]);
      expect(scheduler.release(EXECUTION, lease)).toBe(true);
      expect(writer.operations.map((operation) => operation.mutation.kind))
        .toEqual(["begin", "append-events", "stop-requested", "checkpoint", "finish-live-event"]);
      expect(writer.operations[2]?.mutation).toEqual({
        kind: "stop-requested", requestId: "stop-real-worker", lastAdmittedOrdinal: 2,
      });
    } finally {
      scheduler.shutdown();
    }
  }, 10_000);

  it("treats a clean but unexpected Worker exit as ownership loss", async () => {
    const exitWorkerUrl = new URL("./fixtures/exit.worker.ts", import.meta.url);
    const { scheduler, port, lost, lease } = fixture(new AcknowledgingWriter(), exitWorkerUrl);
    try {
      await expect(port.whenReady()).resolves.toBe(true);
      await expect(submit(scheduler, lease, { kind: "start", providerId: "codex", input: START_INPUT }))
        .resolves.toEqual({ kind: "worker-lost" });
      expect(lost).toEqual([[{ execution: EXECUTION, lease }]]);
      expect(scheduler.depth()).toMatchObject({ pending: 0, activeExecutions: 1 });
      expect(scheduler.claim(EXECUTION, 2)).toEqual({ kind: "thread-busy" });
      expect(scheduler.replaceWorker(0)).toBe(false);
    } finally {
      scheduler.shutdown();
    }
  }, 10_000);

  it.each([
    { error: new ProgressAdmissionError("retention-exhausted"), reason: "retention-exhausted" },
    { error: new Error("Original checkpoint rejected", { cause: Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }) }), reason: "writer-failure" },
  ])("preserves $reason and the original safe failure across the real worker IPC", async ({ error, reason }) => {
    const { scheduler, lease } = fixture({ transact: async () => { throw error; } });
    try {
      await expect(submit(scheduler, lease, { kind: "start", providerId: "codex", input: START_INPUT }))
        .resolves.toMatchObject({ kind: "reply", result: { kind: "rejected", reason,
          failure: { name: error.name, message: error.message,
            ...(error.cause ? { cause: { message: "database is locked", code: "SQLITE_BUSY" } } : {}) } } });
    } finally {
      scheduler.shutdown();
    }
  }, 10_000);
});
