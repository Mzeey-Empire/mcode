import { logger } from "@mcode/shared";
import * as NodePerfHooks from "node:perf_hooks";
import { AgentEventType, type AgentEvent } from "@mcode/contracts/events/agent-event";
import { isChildRoutedRuntimeEvent, type ProviderRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";
import { type ProviderFileMutationStart, type ProviderTurnDiffUpdate, type ProviderId } from "@mcode/contracts/providers/interfaces";
import { type CanonicalAgentEventEnvelope } from "@mcode/contracts/compat/agent-model";
import { inject, injectable } from "tsyringe";
import { Effect } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { ProviderResources } from "./provider-resources.js";
import { eventApplyType, serverWorkTrace } from "../../agents/diagnostics/server-work-trace.js";
import { serverOperationTimeline } from "../../../runtime/diagnostics/server-operation-timeline.js";
import type { ProjectedCommittedProviderEvent } from "../../agents/execution/execution-worker-handler.js";

const MAX_PENDING_NON_TERMINAL_EVENTS = 8_192;
const MAX_PENDING_NON_TERMINAL_EVENTS_PER_THREAD = 2_048;
const MAX_PENDING_PROVIDER_EVENT_BYTES_PER_THREAD = 2 * 1_024 * 1_024;
const MAX_PENDING_TERMINAL_EVENTS = 32;
const MAX_PENDING_TERMINAL_EVENTS_PER_THREAD = 4;
const MAX_PENDING_TERMINAL_EVENT_BYTES = 4 * 1_024;
const MAX_PENDING_PROVIDER_EVENTS = MAX_PENDING_NON_TERMINAL_EVENTS + MAX_PENDING_TERMINAL_EVENTS;
const MAX_PENDING_PROVIDER_EVENTS_PER_THREAD =
  MAX_PENDING_NON_TERMINAL_EVENTS_PER_THREAD + MAX_PENDING_TERMINAL_EVENTS_PER_THREAD;
const MAX_PENDING_PROVIDER_EVENT_BYTES = 8 * 1_024 * 1_024;
const RESERVED_TERMINAL_EVENT_BYTES = MAX_PENDING_TERMINAL_EVENTS * MAX_PENDING_TERMINAL_EVENT_BYTES;
const RESERVED_TERMINAL_EVENT_BYTES_PER_THREAD =
  MAX_PENDING_TERMINAL_EVENTS_PER_THREAD * MAX_PENDING_TERMINAL_EVENT_BYTES;
const TERMINAL_QUEUE_LIMITS = {
  eventCount: MAX_PENDING_PROVIDER_EVENTS,
  threadEventCount: MAX_PENDING_PROVIDER_EVENTS_PER_THREAD,
  byteCount: MAX_PENDING_PROVIDER_EVENT_BYTES,
  threadByteCount: MAX_PENDING_PROVIDER_EVENT_BYTES_PER_THREAD,
};
const NON_TERMINAL_QUEUE_LIMITS = {
  eventCount: MAX_PENDING_NON_TERMINAL_EVENTS,
  threadEventCount: MAX_PENDING_NON_TERMINAL_EVENTS_PER_THREAD,
  byteCount: MAX_PENDING_PROVIDER_EVENT_BYTES - RESERVED_TERMINAL_EVENT_BYTES,
  threadByteCount: MAX_PENDING_PROVIDER_EVENT_BYTES_PER_THREAD - RESERVED_TERMINAL_EVENT_BYTES_PER_THREAD,
};
const MAX_PROVIDER_EVENTS_PER_DRAIN = 64;
const QUEUE_DIAGNOSTIC_INTERVAL_MS = 1_000;
const MAX_CANONICAL_EVENT_IDENTITIES = 16_384;

/** Injection token for the content-free provider ingress diagnostic sink. */
export const PROVIDER_EVENT_INGRESS_DIAGNOSTIC_SINK = Symbol("ProviderEventIngressDiagnosticSink");

/** Identifies the transport path that delivered one provider runtime event. */
export type ProviderEventSourceKind = "provider-runtime" | "canonical-commit" | "worker-commit";

/** Durable canonical metadata that must remain attached to a projected live event. */
export interface CanonicalProviderEventReceipt {
  eventId: string;
  sourceSequence?: number;
  acceptedSequence: number;
  durableRevision: number;
  serverTimestamps: CanonicalAgentEventEnvelope["serverTimestamps"];
}

/** One validated provider event before the turn pipeline processes it. */
export interface ProviderEventIngressEvent {
  providerId: ProviderId;
  sourceKind: ProviderEventSourceKind;
  event: AgentEvent;
  deliveryAttempt?: number;
  runtimeExtension?: ProviderRuntimeEvent["extension"];
  canonicalReceipt?: CanonicalProviderEventReceipt;
}

/** Downstream contract for applying accepted provider events in the turn pipeline. */
export interface ProviderEventIngressConsumer {
  /** Publish a writer-owned event without running the legacy turn write pipeline. */
  handleProjectedCommitted(event: ProviderEventIngressEvent): void;
  handleProviderFileMutation(event: ProviderFileMutationStart): void;
  handleProviderTurnDiff(event: ProviderTurnDiffUpdate): void;
}

/** Content-free diagnostic recorded when ingress rejects an event or reaches queue pressure. */
export interface ProviderEventIngressDiagnostic {
  reason: "invalid-canonical-envelope" | "invalid-runtime-event" | "provider-identity-mismatch" | "runtime-extension-mismatch" | "duplicate-event" | "queue-capacity" | "queue-pressure" | "adapter-rejected" | "worker-failure" | "worker-shutdown";
  sourceKind: ProviderEventSourceKind;
  providerId?: string;
  eventId?: string;
  threadId?: string;
  queueDepth?: number;
  threadQueueDepth?: number;
  queuedThreadCount?: number;
  queueLagMs?: number;
  rejectedQueueEvents?: number;
  queueBytes?: number;
  threadQueueBytes?: number;
  queueCapacity?: "global" | "thread" | "global-bytes" | "thread-bytes" | "terminal" | "worker";
}

/** Receives content-free ingress diagnostics. */
export type ProviderEventIngressDiagnosticSink = (diagnostic: ProviderEventIngressDiagnostic) => void;

/** Content-free snapshot of the fair ingress queues. */
export interface ProviderEventIngressQueueMetrics {
  pendingEvents: number;
  pendingBytes: number;
  queuedThreadCount: number;
  largestThreadDepth: number;
  largestThreadBytes: number;
  oldestEventLagMs: number;
  rejectedQueueEvents: number;
}

interface QueuedProviderEvent {
  event: ProviderEventIngressEvent;
  queuedAt: number;
  traceQueuedAt: number;
  byteLength: number;
  terminal: boolean;
}

/** Log a content-free ingress diagnostic when no application-specific sink is registered. */
export function logProviderEventIngressDiagnostic(diagnostic: ProviderEventIngressDiagnostic): void {
  logger.warn("Provider event ingress diagnostic", diagnostic);
}

function isTerminalLifecycleEvent(event: AgentEvent): boolean {
  return event.type === AgentEventType.TurnComplete
    || event.type === AgentEventType.Error
    || event.type === AgentEventType.Ended;
}

function serializedEventByteLength(event: AgentEvent): number {
  try {
    const serialized = JSON.stringify(event);
    return serialized ? Buffer.byteLength(serialized, "utf8") : Number.MAX_SAFE_INTEGER;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

/** Owns provider subscriptions, validates inbound delivery, and queues accepted downstream events. */
@injectable()
export class ProviderEventIngress {
  private readonly seenCanonicalEventIds = new Map<string, true>();
  private readonly pendingByThread = new Map<string, QueuedProviderEvent[]>();
  private readonly pendingBytesByThread = new Map<string, number>();
  private readonly pendingTerminalEventsByThread = new Map<string, number>();
  private readonly readyThreadIds: string[] = [];
  private readonly lastQueueDiagnosticAt = new Map<"queue-capacity" | "queue-pressure", number>();
  private readonly queueDrainedWaitersByThread = new Map<string, Array<() => void>>();
  private consumer: ProviderEventIngressConsumer | undefined;
  private deliveryObserver: ((event: ProviderEventIngressEvent) => void) | undefined;
  private started = false;
  private stopped = false;
  private admissionClosed = false;
  private closing: Promise<void> | undefined;
  private drainScheduled = false;
  private pendingEventCount = 0;
  private pendingByteCount = 0;
  private pendingTerminalEventCount = 0;
  private rejectedQueueEvents = 0;

  constructor(
    @inject(PROVIDER_EVENT_INGRESS_DIAGNOSTIC_SINK)
    private readonly diagnostics: ProviderEventIngressDiagnosticSink = logProviderEventIngressDiagnostic,
    @inject(ProviderResources.key, { isOptional: true })
    private readonly resources: typeof ProviderResources.Service = ProviderResources.make(),
    @inject("EffectRunner", { isOptional: true })
    private readonly runner: BoundaryRunner<never> = { run: runBoundary, start: startBoundary },
  ) {}

  /** Subscribe once after providers and the downstream event consumer exist. */
  start(providerRegistry: { resolveAll(): readonly { readonly id: ProviderId }[] }, consumer: ProviderEventIngressConsumer): void {
    if (this.started) return;
    this.started = true;
    this.consumer = consumer;
    for (const { id } of providerRegistry.resolveAll()) {
      this.resources.subscribe(this.runner, () => {
        const provider = this.resources.nativeRegistry.resolve(id);
        let active = true;
        const removeMutation = provider.on("file_mutation_start", (event) => {
          if (!active || this.admissionClosed) return;
          serverOperationTimeline.measure("provider-callback", event.threadId, event.turnExecutionId,
            () => consumer.handleProviderFileMutation(event));
        });
        const unsubscribe = "onTurnDiff" in provider && typeof provider.onTurnDiff === "function"
          ? provider.onTurnDiff((event) => {
            if (!active || this.admissionClosed) return;
            // Native turn IDs are not Thread IDs; only the execution is bound here.
            serverOperationTimeline.measure("provider-callback", undefined, event.turnExecutionId,
              () => consumer.handleProviderTurnDiff(event));
          })
          : undefined;
        return () => { active = false; removeMutation(); unsubscribe?.(); };
      });
    }
    if (this.pendingEventCount > 0) this.scheduleDrain();
  }

  /** Sees every delivered event after it reaches the consumer, for side state such as rate limits. */
  observeDelivered(observer: (event: ProviderEventIngressEvent) => void): void {
    this.deliveryObserver = observer;
  }

  /** Return a content-free snapshot suitable for bounded load diagnostics. */
  queueMetrics(now: number = Date.now()): ProviderEventIngressQueueMetrics {
    let largestThreadDepth = 0;
    let largestThreadBytes = 0;
    let oldestQueuedAt = now;
    for (const queue of this.pendingByThread.values()) {
      largestThreadDepth = Math.max(largestThreadDepth, queue.length);
      const oldest = queue[0];
      if (oldest) oldestQueuedAt = Math.min(oldestQueuedAt, oldest.queuedAt);
    }
    for (const queuedBytes of this.pendingBytesByThread.values()) {
      largestThreadBytes = Math.max(largestThreadBytes, queuedBytes);
    }
    return {
      pendingEvents: this.pendingEventCount,
      pendingBytes: this.pendingByteCount,
      queuedThreadCount: this.pendingByThread.size,
      largestThreadDepth,
      largestThreadBytes,
      oldestEventLagMs: this.pendingEventCount === 0 ? 0 : Math.max(0, now - oldestQueuedAt),
      rejectedQueueEvents: this.rejectedQueueEvents,
    };
  }

  /** Deliver writer-projected events after their durable reply without reapplying old turn writes. */
  acceptProjectedCommitted(events: readonly ProjectedCommittedProviderEvent[]): void {
    if (this.admissionClosed || this.stopped || this.resources.closed || !this.consumer?.handleProjectedCommitted) {
      throw new Error("Worker-owned provider publication is unavailable");
    }
    this.enqueueProjected(events, "worker-commit");
  }

  private enqueueProjected(events: readonly ProjectedCommittedProviderEvent[], sourceKind: "worker-commit"): void {
    for (const event of events) {
      const eventId = event.canonicalReceipt.eventId;
      if (this.seenCanonicalEventIds.has(eventId)) {
        this.report({ reason: "duplicate-event", sourceKind, eventId });
        continue;
      }
      if (!this.enqueue({ ...event, sourceKind })) {
        throw new Error("Committed provider publication queue is full");
      }
      this.rememberCanonicalEvent(eventId);
    }
  }

  /** Resolve after a worker and the fair ingress queue have drained one thread. */
  async waitForThread(threadId: string): Promise<void> {
    await this.waitForQueuedThread(threadId);
  }

  /** Fence provider admission and apply every retained preprocessing result and fair-queue event before closing workers. */
  stopAdmissionAndDrain(): Promise<void> {
    this.admissionClosed = true;
    this.closing ??= this.drainAcceptedWork();
    return this.closing;
  }

  private async drainAcceptedWork(): Promise<void> {
    await Promise.all([...this.pendingByThread.keys()].map((threadId) => this.waitForQueuedThread(threadId)));
    this.shutdown();
  }

  /** Reject retained worker payloads during orderly server shutdown. */
  shutdown(): void {
    this.admissionClosed = true;
    this.stopped = true;
    this.pendingByThread.clear();
    this.pendingBytesByThread.clear();
    this.pendingTerminalEventsByThread.clear();
    this.readyThreadIds.length = 0;
    this.pendingEventCount = 0;
    this.pendingByteCount = 0;
    this.pendingTerminalEventCount = 0;
    this.drainScheduled = false;
    for (const waiters of this.queueDrainedWaitersByThread.values()) {
      for (const resolve of waiters) resolve();
    }
    this.queueDrainedWaitersByThread.clear();
  }

  private enqueue(event: ProviderEventIngressEvent): boolean {
    const threadId = event.event.threadId;
    const queue = this.pendingByThread.get(threadId);
    const terminal = !isChildRoutedRuntimeEvent(event.runtimeExtension) && isTerminalLifecycleEvent(event.event);
    const byteLength = serializedEventByteLength(event.event);
    const queueCapacity = this.queueCapacity({ event, queue, terminal, byteLength });
    if (queueCapacity) {
      return this.rejectForQueueCapacity(event, queue, queueCapacity);
    }
    this.retainQueuedEvent({ event, queue, terminal, byteLength });
    return true;
  }

  private rejectForQueueCapacity(
    event: ProviderEventIngressEvent,
    queue: QueuedProviderEvent[] | undefined,
    queueCapacity: "global" | "thread" | "global-bytes" | "thread-bytes" | "terminal",
  ): false {
    this.rejectedQueueEvents += 1;
    this.reportQueueDiagnostic("queue-capacity", event, queue?.length ?? 0, queueCapacity);
    return false;
  }

  private retainQueuedEvent(input: {
    event: ProviderEventIngressEvent;
    queue: QueuedProviderEvent[] | undefined;
    terminal: boolean;
    byteLength: number;
  }): void {
    const threadId = input.event.event.threadId;
    const { event, queue, terminal, byteLength } = input;
    const queued = queue ?? [];
    if (!queue) {
      this.pendingByThread.set(threadId, queued);
      this.readyThreadIds.push(threadId);
    }
    queued.push({ event, queuedAt: Date.now(), traceQueuedAt: serverWorkTrace ? NodePerfHooks.performance.now() : 0, byteLength, terminal });
    this.pendingEventCount += 1;
    this.pendingByteCount += byteLength;
    this.pendingBytesByThread.set(threadId, (this.pendingBytesByThread.get(threadId) ?? 0) + byteLength);
    if (terminal) {
      this.pendingTerminalEventCount += 1;
      this.pendingTerminalEventsByThread.set(threadId, (this.pendingTerminalEventsByThread.get(threadId) ?? 0) + 1);
    }
    this.reportQueuePressure(event, queued.length);
    this.scheduleDrain();
  }

  private scheduleDrain(): void {
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    queueMicrotask(() => this.drain());
  }

  private waitForQueuedThread(threadId: string): Promise<void> {
    if (!this.pendingByThread.has(threadId)) return Promise.resolve();
    return new Promise((resolve) => {
      const waiters = this.queueDrainedWaitersByThread.get(threadId) ?? [];
      waiters.push(resolve);
      this.queueDrainedWaitersByThread.set(threadId, waiters);
    });
  }

  private scheduleYieldedDrain(): void {
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    this.resources.start(this.runner, this.resources.defer().pipe(Effect.andThen(Effect.sync(() => this.drain()))));
  }

  private drain(): void {
    this.drainScheduled = false;
    if (this.stopped || this.resources.closed || !this.consumer) return;
    for (let delivered = 0; delivered < MAX_PROVIDER_EVENTS_PER_DRAIN; delivered += 1) {
      const queued = this.takeNextPendingEvent();
      if (!queued) break;
      serverOperationTimeline.measure("event-apply", queued.event.event.threadId,
        queued.event.event.turnExecutionId, () => {
          if (serverWorkTrace) {
            serverWorkTrace.record("mailbox-wait", queued.event.event.threadId,
              queued.event.event.turnExecutionId, NodePerfHooks.performance.now() - queued.traceQueuedAt);
            serverWorkTrace.measure("event-apply", queued.event.event.threadId,
              queued.event.event.turnExecutionId, () => this.deliverQueuedEvent(queued.event),
              eventApplyType(queued.event.event.type));
          } else this.deliverQueuedEvent(queued.event);
        });
    }
    if (this.pendingEventCount > 0) this.scheduleYieldedDrain();
  }

  private deliverQueuedEvent(event: ProviderEventIngressEvent): void {
    this.consumer?.handleProjectedCommitted(event);
    this.deliveryObserver?.(event);
  }

  private takeNextPendingEvent(): QueuedProviderEvent | undefined {
    while (this.readyThreadIds.length > 0) {
      const threadId = this.readyThreadIds.shift();
      if (!threadId) return undefined;
      const queue = this.pendingByThread.get(threadId);
      const queued = queue?.shift();
      if (!queue || !queued) continue;
      this.pendingEventCount -= 1;
      this.pendingByteCount -= queued.byteLength;
      this.decrementThreadBytes(threadId, queued.byteLength);
      if (queued.terminal) this.decrementTerminalEvents(threadId);
      if (queue.length === 0) {
        this.pendingByThread.delete(threadId);
        this.completeQueuedThread(threadId);
      } else this.readyThreadIds.push(threadId);
      return queued;
    }
    return undefined;
  }

  private completeQueuedThread(threadId: string): void {
    const waiters = this.queueDrainedWaitersByThread.get(threadId) ?? [];
    this.queueDrainedWaitersByThread.delete(threadId);
    for (const resolve of waiters) resolve();
  }

  private reportQueuePressure(event: ProviderEventIngressEvent, threadQueueDepth: number): void {
    if (this.pendingEventCount < MAX_PROVIDER_EVENTS_PER_DRAIN) return;
    this.reportQueueDiagnostic("queue-pressure", event, threadQueueDepth);
  }

  private reportQueueDiagnostic(
    reason: "queue-capacity" | "queue-pressure",
    event: ProviderEventIngressEvent,
    threadQueueDepth: number,
    queueCapacity?: "global" | "thread" | "global-bytes" | "thread-bytes" | "terminal" | "worker",
  ): void {
    const now = Date.now();
    const lastReportedAt = this.lastQueueDiagnosticAt.get(reason);
    if (lastReportedAt !== undefined && now - lastReportedAt < QUEUE_DIAGNOSTIC_INTERVAL_MS) return;
    this.lastQueueDiagnosticAt.set(reason, now);
    const metrics = this.queueMetrics(now);
    this.report({
      reason,
      sourceKind: event.sourceKind,
      providerId: event.providerId,
      eventId: event.canonicalReceipt?.eventId,
      threadId: event.event.threadId,
      queueDepth: metrics.pendingEvents,
      threadQueueDepth,
      queuedThreadCount: metrics.queuedThreadCount,
      queueLagMs: metrics.oldestEventLagMs,
      queueBytes: metrics.pendingBytes,
      threadQueueBytes: this.pendingBytesByThread.get(event.event.threadId) ?? 0,
      rejectedQueueEvents: metrics.rejectedQueueEvents,
      ...(queueCapacity ? { queueCapacity } : {}),
    });
  }

  private queueCapacity(input: {
    event: ProviderEventIngressEvent;
    queue: QueuedProviderEvent[] | undefined;
    terminal: boolean;
    byteLength: number;
  }): "global" | "thread" | "global-bytes" | "thread-bytes" | "terminal" | undefined {
    return this.terminalQueueCapacity(input) ?? this.nonTerminalOrSharedQueueCapacity(input);
  }

  private terminalQueueCapacity(input: {
    event: ProviderEventIngressEvent;
    queue: QueuedProviderEvent[] | undefined;
    terminal: boolean;
    byteLength: number;
  }): "terminal" | undefined {
    if (!input.terminal) return undefined;
    const threadId = input.event.event.threadId;
    const terminalCount = this.pendingTerminalEventsByThread.get(threadId) ?? 0;
    if (this.pendingTerminalEventCount >= MAX_PENDING_TERMINAL_EVENTS) return "terminal";
    if (terminalCount >= MAX_PENDING_TERMINAL_EVENTS_PER_THREAD) return "terminal";
    if (input.byteLength > MAX_PENDING_TERMINAL_EVENT_BYTES) return "terminal";
    return undefined;
  }

  private nonTerminalOrSharedQueueCapacity(input: {
    event: ProviderEventIngressEvent;
    queue: QueuedProviderEvent[] | undefined;
    terminal: boolean;
    byteLength: number;
  }): "global" | "thread" | "global-bytes" | "thread-bytes" | undefined {
    const threadId = input.event.event.threadId;
    const threadCount = input.queue?.length ?? 0;
    const threadBytes = this.pendingBytesByThread.get(threadId) ?? 0;
    const limits = input.terminal ? TERMINAL_QUEUE_LIMITS : NON_TERMINAL_QUEUE_LIMITS;
    if (this.pendingEventCount >= limits.eventCount) return "global";
    if (threadCount >= limits.threadEventCount) return "thread";
    if (this.pendingByteCount + input.byteLength > limits.byteCount) return "global-bytes";
    if (threadBytes + input.byteLength > limits.threadByteCount) return "thread-bytes";
    return undefined;
  }

  private decrementThreadBytes(threadId: string, byteLength: number): void {
    const remainingBytes = (this.pendingBytesByThread.get(threadId) ?? 0) - byteLength;
    if (remainingBytes > 0) this.pendingBytesByThread.set(threadId, remainingBytes);
    else this.pendingBytesByThread.delete(threadId);
  }

  private decrementTerminalEvents(threadId: string): void {
    this.decrementTerminalEventsBy(threadId, 1);
  }

  private decrementTerminalEventsBy(threadId: string, count: number): void {
    this.pendingTerminalEventCount -= count;
    const remainingEvents = (this.pendingTerminalEventsByThread.get(threadId) ?? 0) - count;
    if (remainingEvents > 0) this.pendingTerminalEventsByThread.set(threadId, remainingEvents);
    else this.pendingTerminalEventsByThread.delete(threadId);
  }

  private rememberCanonicalEvent(eventId: string): void {
    this.seenCanonicalEventIds.set(eventId, true);
    if (this.seenCanonicalEventIds.size > MAX_CANONICAL_EVENT_IDENTITIES) {
      const oldestEventId = this.seenCanonicalEventIds.keys().next().value as string | undefined;
      if (oldestEventId) this.seenCanonicalEventIds.delete(oldestEventId);
    }
  }

  private report(diagnostic: ProviderEventIngressDiagnostic): void {
    this.diagnostics(diagnostic);
  }
}
