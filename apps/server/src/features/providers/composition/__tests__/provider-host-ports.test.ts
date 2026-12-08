import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { describe, expect, it, vi } from "vitest";
import { ProviderIdSchema } from "@mcode/contracts/models/settings";
import { type CanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import type { ProviderEventBatch } from "@mcode/providers";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { diag, parseDiagLine, threadRecordingFileId } from "@mcode/shared/diagnostics";

import {
  createProviderHostPorts,
  type ProviderEventOwnershipRoute,
  type WorkerOwnedProviderEventResult,
} from "../provider-host-ports.js";
import { SessionOccupancyRegistry } from "../../../session-occupancy/session-occupancy-registry.js";

const EXECUTION_ID = "00000000-0000-4000-8000-000000000001";

function committedRuntimeEnvelope(): CanonicalAgentEventEnvelope {
  return {
    eventId: "event-1",
    routing: { threadId: "thread-1", turnId: "turn-1", executionId: EXECUTION_ID, itemId: "item-1" },
    sourceProviderId: "cursor",
    sourceIdentities: [],
    acceptedSequence: 1,
    durableRevision: 1,
    serverTimestamps: { acceptedAt: "2026-08-27T12:00:00.000Z" },
    payload: {
      type: "item.recorded",
      item: {
        id: "item-1",
        threadId: "thread-1",
        turnId: "turn-1",
        kind: "system",
        providerIdentities: [],
        payload: {
          projection: "providerRuntimeEvent",
          runtimeEvent: {
            event: { type: "textDelta", threadId: "thread-1", turnExecutionId: EXECUTION_ID, delta: "Cursor output" },
          },
        },
        createdAt: "2026-08-27T12:00:00.000Z",
        updatedAt: "2026-08-27T12:00:00.000Z",
      },
    },
  };
}

function ownedBatch(providerId: "claude" | "cursor", deliveryAttempt: number, sequence: number): ProviderEventBatch {
  const eventId = `${providerId}:${EXECUTION_ID}:attempt:${deliveryAttempt}:event:${sequence}`;
  const itemId = `${providerId}:${EXECUTION_ID}:attempt:${deliveryAttempt}:item:${sequence}`;
  const envelope = committedRuntimeEnvelope();
  if (envelope.payload.type !== "item.recorded") throw new Error("Expected recorded item fixture");
  return {
    threadId: "thread-1",
    turnId: "turn-1",
    executionId: EXECUTION_ID,
    batchId: eventId,
    deliveryAttempt,
    phase: "running",
    events: [{
      eventId,
      routing: { ...envelope.routing, itemId },
      sourceProviderId: providerId,
      sourceIdentities: [],
      sourceSequence: sequence,
      payload: {
        type: "item.recorded",
        item: { ...envelope.payload.item, id: itemId },
      },
    }],
  };
}

function workerCommit(batch: ProviderEventBatch, sequence: number): WorkerOwnedProviderEventResult {
  const [draft] = batch.events;
  if (!draft || !batch.batchId || !batch.deliveryAttempt) throw new Error("Expected owned batch fixture");
  return {
    batchId: batch.batchId,
    deliveryAttempt: batch.deliveryAttempt,
    commit: {
      outcome: "committed",
      conversationRevision: sequence,
      rosterRevision: 0,
      acceptedThrough: sequence,
      durableThrough: sequence,
      eventCount: 1,
    },
    providerEvents: [{
      providerId: ProviderIdSchema.parse(draft.sourceProviderId),
      sourceKind: "canonical-commit",
      event: {
        type: "textDelta",
        threadId: batch.threadId,
        turnExecutionId: batch.executionId,
        delta: `output ${sequence}`,
      },
      canonicalReceipt: {
        eventId: draft.eventId,
        acceptedSequence: sequence,
        durableRevision: sequence,
        serverTimestamps: { acceptedAt: "2026-08-27T12:00:00.000Z" },
      },
    }],
  };
}

describe("createProviderHostPorts", () => {
  it("adapts browser grants and attributes late settlements to their source provider", async () => {
    const occupancy = new SessionOccupancyRegistry({ now: () => 42 });
    const claude = { providerId: "claude", threadId: "thread-1" };
    const cursor = { providerId: "cursor", threadId: "thread-1" };
    occupancy.openSession(claude);
    occupancy.openSession(cursor);
    const settled: unknown[] = [];
    const ports = createProviderHostPorts({
      effect: { runner: { run: runBoundary, start: startBoundary } },
      occupancy,
      turns: () => ({ settleBackgroundTool: async (value: unknown) => { settled.push(value); } }),
      runtime: { platform: "linux", architecture: "x64", nodeAbi: "127" },
      envService: { getEnv: () => ({}) },
      jobObject: { isWindowsJob: false },
      browser: {
        issue: vi.fn(() => ({
          leaseId: "lease-1",
          credentialId: "credential-1",
          expiresAt: 123,
          allowedOperations: ["inspect"],
        })),
      },
      grants: {},
      events: {},
      ingress: {},
    } as never);

    expect(ports.browser.issue({ leaseId: "lease-1", expiresAt: 123 })).toEqual({
      leaseId: "lease-1",
      credentialId: "credential-1",
      expiresAt: 123,
      allowedOperations: ["inspect"],
    });
    await ports.turns.settleBackgroundTool({ providerId: "claude", threadId: "thread-1", executionId: EXECUTION_ID, toolCallId: "bash", status: "completed", output: "Done" });
    expect(occupancy.read(claude, 42).lastActivityAt).toBe(42);
    expect(occupancy.read(cursor, 42).lastActivityAt).toBeNull();
    expect(settled).toEqual([{ threadId: "thread-1", executionId: EXECUTION_ID, toolCallId: "bash", status: "completed", output: "Done" }]);
  });

  it.each(["claude", "cursor"] as const)("delivers %s worker batches only after ordered commit replies", async (providerId) => {
    const occupancy = new SessionOccupancyRegistry({ now: () => 42 });
    for (const id of ["claude", "cursor"]) occupancy.openSession({ providerId: id, threadId: "thread-1" });
    const commit = vi.fn();
    const accepted: string[] = [];
    let acknowledge: ((value: WorkerOwnedProviderEventResult) => void) | undefined;
    const firstReply = new Promise<WorkerOwnedProviderEventResult>((resolve) => { acknowledge = resolve; });
    const submit = vi.fn()
      .mockImplementationOnce(() => firstReply)
      .mockImplementation((batch: ProviderEventBatch) => Promise.resolve(workerCommit(batch, 2)));
    const route: ProviderEventOwnershipRoute = {
      kind: "worker",
      threadId: "thread-1",
      turnId: "turn-1",
      executionId: EXECUTION_ID,
      deliveryAttempt: 2,
      submit,
    };
    const ports = createProviderHostPorts({
      effect: { runner: { run: runBoundary, start: startBoundary } },
      occupancy,
      events: { commit },
      ingress: { acceptProjectedCommitted: (events: WorkerOwnedProviderEventResult["providerEvents"]) =>
        accepted.push(...events.map((event) => event.canonicalReceipt.eventId)) },
      eventOwnership: { resolve: () => route },
    } as never);
    const first = ownedBatch(providerId, 2, 1);
    first.events = [...first.events, ...ownedBatch(providerId === "claude" ? "cursor" : "claude", 2, 1).events];
    const second = ownedBatch(providerId, 2, 2);

    const pending = ports.events.submit(first);
    for (const id of ["claude", "cursor"]) expect(occupancy.read({ providerId: id, threadId: "thread-1" }, 42).lastActivityAt).toBe(42);
    expect(commit).not.toHaveBeenCalled();
    expect(accepted).toEqual([]);
    acknowledge?.(workerCommit(first, 1));
    await expect(pending).resolves.toMatchObject({
      commit: { outcome: "committed", acceptedThrough: 1 },
      delivery: { ingress: "queued" },
    });
    await ports.events.submit(second);
    expect(accepted).toEqual([first.events[0]?.eventId, second.events[0]?.eventId]);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(commit).not.toHaveBeenCalled();
  });

  it("rejects a stale attempt or mismatched receipt without falling back to the legacy writer", async () => {
    const batch = ownedBatch("claude", 1, 1);
    const commit = vi.fn();
    const acceptProjectedCommitted = vi.fn();
    const submit = vi.fn(() => Promise.resolve({ ...workerCommit(batch, 1), deliveryAttempt: 2 }));
    const route: ProviderEventOwnershipRoute = {
      kind: "worker",
      threadId: batch.threadId,
      turnId: batch.turnId,
      executionId: batch.executionId,
      deliveryAttempt: 2,
      submit,
    };
    const occupancy = new SessionOccupancyRegistry({ now: () => 42 });
    const key = { providerId: "claude", threadId: batch.threadId };
    occupancy.openSession(key);
    const ports = createProviderHostPorts({
      effect: { runner: { run: runBoundary, start: startBoundary } },
      occupancy,
      events: { commit },
      ingress: { acceptProjectedCommitted },
      eventOwnership: { resolve: () => route },
    } as never);

    await expect(ports.events.submit(batch)).rejects.toThrow("does not match execution ownership");
    expect(submit).not.toHaveBeenCalled();
    expect(occupancy.read(key, 42).lastActivityAt).toBeNull();
    route.deliveryAttempt = 1;
    await expect(ports.events.submit(batch)).rejects.toThrow("receipt does not match submitted batch");
    batch.batchId = undefined;
    await expect(ports.events.submit(batch)).rejects.toThrow("does not match execution ownership");
    expect(commit).not.toHaveBeenCalled();
    expect(acceptProjectedCommitted).not.toHaveBeenCalled();
  });

  it("propagates a worker commit conflict without publishing or using the legacy writer", async () => {
    const batch = ownedBatch("cursor", 1, 1);
    const commit = vi.fn();
    const acceptProjectedCommitted = vi.fn();
    const result = workerCommit(batch, 1);
    const ports = createProviderHostPorts({
      effect: { runner: { run: runBoundary, start: startBoundary } },
      occupancy: new SessionOccupancyRegistry({ now: Date.now }),
      events: { commit },
      ingress: { acceptProjectedCommitted },
      eventOwnership: { resolve: () => ({
        kind: "worker",
        threadId: batch.threadId,
        turnId: batch.turnId,
        executionId: batch.executionId,
        deliveryAttempt: 1,
        submit: () => Promise.resolve({
          ...result,
          commit: { ...result.commit, outcome: "conflict" },
          providerEvents: [],
        }),
      }) },
    } as never);

    await expect(ports.events.submit(batch)).rejects.toThrow("Canonical worker batch failed: conflict");
    expect(commit).not.toHaveBeenCalled();
    expect(acceptProjectedCommitted).not.toHaveBeenCalled();
  });

  it("propagates worker failure and rejected ownership without a legacy commit", async () => {
    let now = 42;
    const occupancy = new SessionOccupancyRegistry({ now: () => now });
    const key = { providerId: "cursor", threadId: "thread-1" };
    occupancy.openSession(key);
    const batch = ownedBatch("cursor", 1, 1);
    const commit = vi.fn();
    const submit = vi.fn(() => Promise.reject(new Error("worker unavailable")));
    let route: ProviderEventOwnershipRoute = {
      kind: "worker",
      threadId: batch.threadId,
      turnId: batch.turnId,
      executionId: batch.executionId,
      deliveryAttempt: 1,
      submit,
    };
    const ports = createProviderHostPorts({
      effect: { runner: { run: runBoundary, start: startBoundary } },
      occupancy,
      events: { commit },
      ingress: { acceptProjectedCommitted: vi.fn() },
      eventOwnership: { resolve: () => route },
    } as never);

    await expect(ports.events.submit(batch)).rejects.toThrow("worker unavailable");
    route = { kind: "rejected" };
    now = 100;
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "provider-refused-"));
    diag.configure({ dir, enabled: true });
    try {
      const refused = { ...batch, events: [...batch.events, ...batch.events] };
      await expect(ports.events.submit(refused)).rejects.toThrow();
      expect(occupancy.read(key, now).lastActivityAt).toBe(42);
      diag.flushSync();
      const rows = NodeFS.readFileSync(NodePath.join(dir, "t", threadRecordingFileId("thread-1", diag.runId) + ".jsonl"), "utf8")
        .split("\n").flatMap((line) => parseDiagLine(line) ?? []);
      expect(rows.filter((row) => row.ch === "provider.refused").map((row) => ({ th: row.th, d: row.d })))
        .toEqual([{ th: "thread-1", d: {
          turn: "turn-1", execution: EXECUTION_ID, phase: "running", events: 2, types: ["item.recorded"],
        } }]);
    } finally {
      diag.configure({ enabled: false });
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
    expect(submit).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
  });
});
