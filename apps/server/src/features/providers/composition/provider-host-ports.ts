import { ProviderResources } from "./provider-resources.js";
import { startBoundary, runBoundary } from "@mcode/shared/effect";
import type {
  ProviderBackgroundToolSettlement,
  ProviderEventBatch,
  ProviderEventCommitReceipt,
  ProviderHostPorts,
  ProviderMcodePort,
  ProviderEventSubmissionReceipt,
  ProviderTurnPort,
} from "@mcode/providers";
import type { HostRuntime } from "@mcode/shared/node/host-runtime";
import type { SessionOccupancyRegistry } from "../../session-occupancy/session-occupancy-registry.js";
import { diag } from "@mcode/shared/diagnostics";
import type { JobObject } from "../../../runtime/process/containment/job-object.js";
import type { EnvService } from "../../../runtime/environment/env-service.js";
import type { ScopedPreGrantService } from "../../agents/permissions/scoped-pre-grant.js";
import type { BrowserAutomationSessionLease } from "../../browser-automation/index.js";
import { killProcessTree } from "../../../runtime/process/containment/process-kill.js";
import { sharedProcessStartWorkerClient } from "../../../runtime/process/process-start-worker-client.js";
import type { ProviderEventIngress } from "./provider-event-ingress.js";
import type { ProjectedCommittedProviderEvent } from "../../agents/execution/execution-worker-handler.js";

/** A provider batch with the stable identity required by a worker owner. */
export type WorkerOwnedProviderEventBatch = ProviderEventBatch & {
  batchId: string;
  deliveryAttempt: number;
};

/** One acknowledged worker commit and its projected live events, bound to the batch. */
export interface WorkerOwnedProviderEventResult {
  batchId: string;
  deliveryAttempt: number;
  commit: ProviderEventCommitReceipt;
  providerEvents: readonly ProjectedCommittedProviderEvent[];
}

/** One durable route decision for an execution. Retired executions must resolve to rejected. */
export type ProviderEventOwnershipRoute =
  | { kind: "rejected" }
  | {
    kind: "worker";
    threadId: string;
    turnId: string;
    executionId: string;
    deliveryAttempt: number;
    submit(batch: WorkerOwnedProviderEventBatch): Promise<WorkerOwnedProviderEventResult>;
  };

/** Selects one commit owner for every batch of an exact execution. */
export interface ProviderEventOwnership {
  resolve(executionId: string, sourceProviderId?: string): ProviderEventOwnershipRoute;
}

/** Server services used to compose the narrow Provider host-port boundary. */
export interface ProviderHostPortDependencies {
  effect: ProviderHostPorts["effect"];
  occupancy: SessionOccupancyRegistry;
  runtime: HostRuntime;
  envService: EnvService;
  jobObject: JobObject;
  browser: BrowserAutomationSessionLease;
  mcode: ProviderMcodePort;
  grants: ScopedPreGrantService;
  ingress: ProviderEventIngress;
  eventOwnership?: ProviderEventOwnership;
  resources?: typeof ProviderResources.Service;
  /** Resolved per call because the turn owner itself depends on the provider registry. */
  turns: () => HostTurnSink;
}

/** Server turn operations accepting settlements without provider identity. */
export interface HostTurnSink {
  open: ProviderTurnPort["open"];
  settleBackgroundTool(settlement: Omit<ProviderBackgroundToolSettlement, "providerId">): Promise<void>;
  recordStoppedBackgroundCommands?: ProviderTurnPort["recordStoppedBackgroundCommands"];
}

/** Injection token for the server service that admits provider-started turns. */
export const PROVIDER_TURN_PORT = "ProviderTurnPort";

/** Adapts server-owned services to the only host operations exposed to Providers. */
export function createProviderHostPorts(
  dependencies: ProviderHostPortDependencies,
): ProviderHostPorts {
  const resources = dependencies.resources ?? ProviderResources.make();
  const runner = dependencies.effect?.runner ?? { run: runBoundary, start: startBoundary };
  return {
    effect: dependencies.effect,
    occupancy: dependencies.occupancy,
    runtime: dependencies.runtime,
    environment: {
      snapshot: () => dependencies.envService.getEnv(),
    },
    processes: {
      spawnStdio: (request) => resources.spawnStdio(runner, request),
      run: sharedProcessStartWorkerClient().run,
      open: sharedProcessStartWorkerClient().open,
      attach: (pid, description) => {
        if (!dependencies.jobObject.isWindowsJob) return;
        dependencies.jobObject.assign(pid);
        dependencies.jobObject.setDescription(pid, description);
      },
      terminateTree: (pid) => killProcessTree(pid, {
        platform: dependencies.runtime.platform,
      }),
    },
    browser: {
      stage: (request) => dependencies.browser.stage(request),
      releaseSession: (providerId, sessionId) =>
        dependencies.browser.releaseSession(providerId, sessionId),
      isConfigured: () => dependencies.browser.isConfigured(),
      issue: (stage) => {
        const grant = dependencies.browser.issue(stage);
        if (!grant) return null;
        return {
          leaseId: grant.leaseId,
          credentialId: grant.credentialId,
          expiresAt: grant.expiresAt,
          allowedOperations: [...grant.allowedOperations],
        };
      },
      refresh: (leaseId) => dependencies.browser.refresh(leaseId),
      release: (leaseId) => dependencies.browser.release(leaseId),
      revokeCredential: (credentialId) => dependencies.browser.revokeCredential(credentialId),
    },
    mcode: dependencies.mcode,
    grants: {
      consume: (request) => dependencies.grants.tryConsume(request),
    },
    events: {
      submit: (batch) => submitProviderEvents(dependencies, batch),
    },
    turns: {
      open: (request) => dependencies.turns().open(request),
      settleBackgroundTool: (settlement) => {
        const { providerId, ...result } = settlement;
        dependencies.occupancy.touch({ providerId, threadId: result.threadId });
        return dependencies.turns().settleBackgroundTool(result);
      },
      recordStoppedBackgroundCommands: (threadId, toolCallIds) =>
        dependencies.turns().recordStoppedBackgroundCommands?.(threadId, toolCallIds),
    },
  };
}

async function submitProviderEvents(
  dependencies: ProviderHostPortDependencies,
  batch: ProviderEventBatch,
): Promise<ProviderEventSubmissionReceipt> {
  const route: ProviderEventOwnershipRoute = dependencies.eventOwnership?.resolve(
    batch.executionId, batch.events[0]?.sourceProviderId,
  )
    ?? { kind: "rejected" };
  if (route.kind === "rejected") {
    diag.emit("provider.refused", { th: batch.threadId }, () => ({
      turn: batch.turnId,
      execution: batch.executionId,
      phase: batch.phase,
      events: batch.events.length,
      types: [...new Set(batch.events.map((event) => event.payload.type))].slice(0, 8),
    }));
    throw new Error("Canonical event execution is no longer admitted");
  }
  return await submitWorkerEvents(dependencies, route, batch);
}

async function submitWorkerEvents(
  dependencies: ProviderHostPortDependencies,
  route: Extract<ProviderEventOwnershipRoute, { kind: "worker" }>,
  batch: ProviderEventBatch,
): Promise<ProviderEventSubmissionReceipt> {
  const ownedBatch = checkedWorkerBatch(batch, route);
  for (const providerId of new Set(ownedBatch.events.map((draft) => draft.sourceProviderId))) {
    dependencies.occupancy.touch({ providerId, threadId: ownedBatch.threadId });
  }
  const result = await route.submit(ownedBatch);
  if (!matchesWorkerReceipt(ownedBatch, result)) {
    throw new Error("Canonical worker receipt does not match submitted batch");
  }
  if (result.commit.outcome === "conflict" || result.commit.outcome === "ingest-overflow") {
    throw new Error(`Canonical worker batch failed: ${result.commit.outcome}`);
  }
  if (result.commit.outcome === "committed" && result.providerEvents.length > 0) {
    dependencies.ingress.acceptProjectedCommitted(result.providerEvents);
  }
  return {
    commit: result.commit,
    delivery: { ingress: result.commit.outcome === "committed" && result.providerEvents.length > 0
      ? "queued" : "not-required" },
  };
}

function matchesWorkerReceipt(
  batch: WorkerOwnedProviderEventBatch,
  result: WorkerOwnedProviderEventResult,
): boolean {
  if (result.batchId !== batch.batchId || result.deliveryAttempt !== batch.deliveryAttempt) return false;
  if (result.commit.outcome !== "committed") return result.providerEvents.length === 0;
  const submittedIds = new Set(batch.events.map((event) => event.eventId));
  return result.providerEvents.length <= result.commit.eventCount
    && result.providerEvents.every((event) => submittedIds.has(event.canonicalReceipt.eventId));
}

function checkedWorkerBatch(
  batch: ProviderEventBatch,
  route: Extract<ProviderEventOwnershipRoute, { kind: "worker" }>,
): WorkerOwnedProviderEventBatch {
  if (!batch.batchId || !Number.isSafeInteger(batch.deliveryAttempt) || (batch.deliveryAttempt ?? 0) < 1
    || batch.deliveryAttempt !== route.deliveryAttempt
    || !matchesExecution(batch, route)
    || batch.events.length === 0
    || !batch.events.every((event) => matchesExecution(event.routing, route))) {
    throw new Error("Canonical worker batch does not match execution ownership");
  }
  return { ...batch, batchId: batch.batchId, deliveryAttempt: batch.deliveryAttempt };
}

function matchesExecution(
  routing: { threadId: string; turnId?: string; executionId: string },
  route: Pick<ProviderEventBatch, "threadId" | "turnId" | "executionId">,
): boolean {
  return routing.threadId === route.threadId && routing.turnId === route.turnId
    && routing.executionId === route.executionId;
}
