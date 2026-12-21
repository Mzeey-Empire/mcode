import { observesChildActivity, type CanonicalChildActivity, type CanonicalChildRosterRequest } from "./canonical-child-roster.js";
import * as NodeCrypto from "node:crypto";
import { logger } from "@mcode/shared";
import { diag } from "@mcode/shared/diagnostics";
import { AcceptedCanonicalAgentEventEnvelopeSchema, applyOwnedAgentEventBatch, clearOwnedEventIds, copyAgentModelState, type OwnedBatchReduction, type AcceptedCanonicalAgentEventEnvelope, type AgentModelState, type AgentProgressPosition, type CanonicalAgentEventEnvelope, type CollaborationObservationChange } from "@mcode/contracts/compat/agent-model";
import { type CanonicalAgentProgressRecovery, type CanonicalAgentProgressFrame } from "@mcode/contracts/models/canonical-agent-progress";
import { type CanonicalAgentRevision } from "@mcode/contracts/models/canonical-agent-reconnect";
import { type TurnSavingStatus } from "@mcode/contracts/models/turn-runtime";
import { type Message, MessageSchema } from "@mcode/contracts/models/message";
import { agentEventDelivery, type AgentEvent, AgentEventSchema } from "@mcode/contracts/events/agent-event";
import { type CanonicalSubagentStopRequest } from "@mcode/contracts/models/canonical-subagent-roster";
import { HookExecutionRecordSchema } from "@mcode/contracts/models/hook-execution";
import { type PlanVersion } from "@mcode/contracts/models/plan";
import { type HtmlVisual, type HtmlVisualPlacement, HtmlVisualSchema, HTML_VISUAL_SYSTEM_SUBTYPE, htmlVisualContent } from "@mcode/contracts/models/html-visual";
import { broadcast, subscribedThreadIds } from "../../../application/transport/push.js";
import { BoundedProgressRetention } from "../execution/progress-retention-budget.js";
import { ThreadProgressOwner } from "../execution/thread-progress-owner.js";
import type { AcceptedProgressBatch, SavedProgressReceipt, ProgressSaveFailure } from "../execution/thread-progress-types.js";
import type { ExecutionAcceptedReceipt, ExecutionSemanticOperation, ExecutionTerminalPersistenceReceipt, ExecutionWriteReceipt } from "../execution/execution-worker-handler.js";
import { workerLossIncidentId } from "../execution/execution-worker-loss-coordinator.js";
import type { TurnStopCause } from "@mcode/contracts/compat/agent-model";
import { publishTurnPersisted } from "../execution/turn-persisted-publication.js";
import { admittedSessionId, coverageOf, type CompletedTurnWatermark } from "../turns/completed-turn-watermark.js";
import { CanonicalAgentBoundary, type CanonicalAgentEventDraft } from "./canonical-agent-boundary.js";
import { syntheticThreadExecutionId } from "./canonical-thread-execution.js";
import { CanonicalWriterAcknowledgementCapacity, type CanonicalAgentWriterClient } from "./canonical-agent-writer-client.js";
import type { CanonicalAcceptedWriteReceipt } from "./canonical-agent-writer-protocol.js";
import { replacedOperationId, type CanonicalAcceptedWriteInput } from "./canonical-accepted-write.js";
import { AcceptedSaveScheduler } from "./accepted-save-scheduler.js";
import { Effect } from "effect";
import { startTimeout } from "@mcode/shared/effect";
import { PersistenceScope } from "../../../runtime/persistence/persistence-scope.js";
import { classifySaveFailure, contentRejectionReason, ThreadSaveBlockedError } from "./accepted-save-failure.js";
import { SavingStatusPublisher, type SavingStatusTimer } from "./saving-status-publisher.js";
import { prepareAcceptedParentEvents } from "./accepted-parent-events.js";
import { acceptedNarrative, advanceAcceptedExecution, advanceLiveExecution, seedAcceptedExecution, type AcceptedExecutionState } from "./accepted-execution-state.js";
import type { ContentReplacedOperation, LostExecutionInterruption } from "./canonical-execution-semantic-writer.js";
import { sameExecution, sameLease } from "../execution/execution-mailbox-protocol.js";
import type { ExecutionIdentity, ExecutionLease } from "../execution/execution-mailbox-protocol.js";
import { ProgressAdmissionError, RejectedProviderObservationError } from "../execution/execution-writer-failure.js";
import { prepareAcceptedCollaboration } from "./accepted-collaboration-preparation.js";
import { AcceptedCodexCollaboration } from "./accepted-codex-collaboration.js";
import type { SubagentStopTarget } from "../collaboration/subagent-lifecycle-durability.js";
import type { CreateHookExecutionInput } from "../events/persistence/hook-execution-repo.js";
import { acceptedToolRecord, lateToolResultEvents, lateToolStepEvents, settledLateToolRecord, type LateToolResult } from "./late-tool-result-events.js";
import * as NodeUtil from "node:util";
import { z } from "zod";
import { prepareAcceptedFeatureObservations, prepareAcceptedThreadSystemFeatures, type AcceptedFeatureObservations, type AcceptedChildPublicationOwner } from "./accepted-feature-observations.js";
import type { AcceptedFeatureWriteMetadata } from "./accepted-feature-write.js";
import { notifyCommittedCanonicalEvents } from "./committed-canonical-events.js";
import type { StoredTask } from "../orchestration/persistence/task-repo.js";

import { mergePlanVersions } from "../planning/merge-plan-versions.js";
import { acceptsLive, LIVE_CHECKPOINT_INTERVAL_MS, liveCheckpointDue, liveCheckpointId, liveCheckpointOperation, liveChildCheckpoint,
  liveChildText, LiveReceipts, mergeLiveChildText, mergeLiveDelivery, type LiveChildText, type PendingLiveDelivery } from "./accepted-live-delivery.js";
import type { PlanFileWriter } from "../planning/plan-file-writer.js";

type AcceptedExecutionWriteIntent = ({ readonly kind: "execution"; readonly operation: ExecutionSemanticOperation;
    /** The saved ordinal this save follows; live fragments between them were shown and checkpointed, not saved. */
    readonly afterOrdinal: number;
    readonly terminal?: ExecutionTerminalPersistenceReceipt }
  | { readonly kind: "plan-answer"; readonly assistant: Message }
  | { readonly kind: "steer"; readonly message: Message }
  | { readonly kind: "control"; readonly assistantTextCheckpoint?: CanonicalAcceptedWriteInput["assistantTextCheckpoint"] }) & {
  readonly phase: string;
  readonly nativeCursor: unknown | null;
  readonly features?: AcceptedFeatureWriteMetadata;
};

/** A message the provider took mid-turn, recorded under its steer id. */
export interface AcceptedSteerMessage {
  readonly threadId: string;
  readonly turnExecutionId: string;
  readonly messageId: string;
  readonly content: string;
  readonly mentions?: Message["mentions"];
  readonly systemNotice?: Message["systemNotice"];
}

/** Live owners kept before admission drops idle ones. A send above it is still admitted, never refused. */
const SOFT_OWNER_LIMIT = 8;
/**
 * Above this, admission also drops owners whose terminal is saved but whose worker release never arrived, such as
 * a turn whose provider drain hangs; late events for such a turn are then rejected. 32 is four times the soft limit:
 * a release normally lands moments after its terminal, so an owner still waiting behind 31 newer ones is stuck, and
 * each owner holds its whole thread's state in memory twice.
 */
const HARD_OWNER_CEILING = 32;
const LOCAL_LIMITS = { maxEvents: 8_192, maxBytes: 16 * 1024 * 1024,
  reservedControlEvents: 4_096, reservedControlBytes: 8 * 1024 * 1024 };

/** Raised when a visual's turn is no longer the running head. */
export class TurnVisualRejectedError extends Error {
  constructor() {
    super("turn_not_running");
    this.name = "TurnVisualRejectedError";
  }
}

type AppliedOwnedBatch = Extract<OwnedBatchReduction, { outcome: "applied" }>;
type AcceptedOwner = ThreadProgressOwner<AcceptedExecutionWriteIntent, ExecutionAcceptedReceipt>;

interface ProgressThread {
  /** Live pieces shown since the last checkpoint; saved as one control batch by `flushLive`. */
  live?: PendingLiveDelivery;
  readonly liveReceipts: LiveReceipts;
  owner: AcceptedOwner;
  head?: AcceptedExecutionState;
  /** The head execution whose worker released it, so no further operation for it can arrive. */
  releasedExecutionId?: string;
  /**
   * Owned by this thread and mutated in place by each admission, because copying the whole family's maps per
   * batch made every save cost grow with thread history. Never hand it out: readers that outlive a call get a copy.
   */
  state: AgentModelState;
  /** Owned like `state` but a separate object, advanced in place only by saved receipts. */
  durableState: AgentModelState;
  revision: CanonicalAgentRevision;
  publicationSequence: number;
  readonly statuses: Map<string, TurnSavingStatus>;
  epoch: string;
  commandPending: boolean;
  /** A saved batch is still running its completion callbacks, which read this owner. */
  completingSave: boolean;
  messageSequence: number;
  readonly waiters: Set<{ resolve(): void; reject(error: Error): void }>;
  readonly answeredPlanMessages: Set<string>;
  collaboration?: AcceptedCodexCollaboration;
  features: ReturnType<CanonicalAgentBoundary["loadAcceptedFeatureSeed"]> & { compacting: boolean };
  exit?: UnsavedTurnExit;
  /** The user's latest Stop, kept so an exit that starts after the Stop was answered still saves it. */
  stopIntent?: { readonly executionId: string; readonly stop: TurnStopCause };
}

interface UnsavedTurnExit {
  /** The execution whose ending is owed; storage decides whether its turn is still running and holds its lease. */
  readonly execution: ExecutionIdentity;
  readonly error: Error;
  /** Recorded by the ending in place of the saving failure. */
  stop?: TurnStopCause;
  readonly firstAttempt: Promise<void>;
  readonly markAttempted: () => void;
}

interface UnsavedTurnEnding {
  readonly lease: ExecutionLease;
  readonly receipt: ExecutionWriteReceipt;
  readonly outcome: UnsavedTurnOutcome;
  /** False when the commit's own reload of the thread failed, so the exit reloads it before lifting the fence. */
  readonly reloaded: boolean;
}

/** How storage ended a turn whose saving stopped: the user's Stop, or the saving failure itself. */
export type UnsavedTurnOutcome = "cancelled" | "interrupted";

/** Runs once an unsaved turn's ending is settled in storage, with the outcome storage recorded for it. */
export type UnsavedTurnEnded = (execution: ExecutionIdentity, lease: ExecutionLease, receipt: ExecutionWriteReceipt,
  outcome: UnsavedTurnOutcome) => Promise<void>;

/** How a Stop resolved for a turn whose ending is owed because its saving could not continue. */
export type UnsavedTurnStop = "cancelled" | "already-terminal" | "ending-not-saved";

const UNSAVED_ENDING_MAX_RETRY_MS = 30_000;
const UNSAVED_ENDING_FIRST_RETRY_MS = 1_000;

/**
 * A renderer's reconnect cursor: the last accepted position it holds and, with `liveShown`, that it showed live
 * text after that position. Untrusted; it can only raise a loss notice.
 */
export type RendererProgressCursor = AgentProgressPosition & { readonly ownerThreadId?: string; readonly liveShown?: true };

/** One bounded live owner retains accepted progress after its execution worker releases. */
export class CanonicalAcceptedProgress {
  private onPlanPhaseChanged: ((threadId: string) => void) | undefined;
  private rosterChangeListener: ((threadId: string, revision: number, activityChanged: boolean) => void) | undefined;

  /** Refresh planning attention after the saved state becomes visible to readers. */
  bindPlanPhaseChanged(listener: (threadId: string) => void): void {
    this.onPlanPhaseChanged = listener;
  }

  /** Observe accepted canonical roster revisions without coupling projections to reads. */
  onSubagentRosterChange(listener: NonNullable<CanonicalAcceptedProgress["rosterChangeListener"]>): void {
    this.rosterChangeListener = listener;
  }

  readonly epoch = NodeCrypto.randomUUID();
  /**
   * Orders live frames, which take no progress position. Clients drop a live frame that is not newer than the last
   * one they showed in its epoch. Every epoch is prefixed by this process's `epoch`, so one counter per process
   * keeps that order. A per-thread counter would restart when an evicted thread reloads under its saved epoch.
   */
  private liveSequence = 0;
  private readonly threads = new Map<string, ProgressThread>();
  private readonly budget = new BoundedProgressRetention({ maxEvents: 98_304, maxBytes: 96 * 1024 * 1024,
    reservedControlEvents: SOFT_OWNER_LIMIT * LOCAL_LIMITS.reservedControlEvents,
    reservedControlBytes: SOFT_OWNER_LIMIT * LOCAL_LIMITS.reservedControlBytes });
  private readonly saves: AcceptedSaveScheduler<AcceptedExecutionWriteIntent>;
  private readonly savingPublisher: SavingStatusPublisher;
  private onPermanentFailure: ((execution: ExecutionIdentity, error: Error) => Promise<void>) | undefined;
  private stopUnsavedAgent: ((execution: ExecutionIdentity) => Promise<void>) | undefined;
  private onUnsavedTurnEnded: UnsavedTurnEnded | undefined;
  private pendingSaved: readonly CanonicalAcceptedWriteReceipt[] = [];
  private closing = false;
  private readonly deletingThreads = new Set<string>();
  /** Late tool results that arrived while their thread was fenced, kept in arrival order until the fence lifts. */
  private readonly fencedLateResults = new Map<string, { executionId: string; result: LateToolResult }[]>();
  /** Steer callers wait for their transcript save, keyed by accepted operation id. */
  private readonly steerSaves = new Map<string, { threadId: string; resolve(): void; reject(error: Error): void }>();

  constructor(private readonly canonical: CanonicalAgentBoundary, private readonly writer: CanonicalAgentWriterClient,
    private readonly planFiles?: PlanFileWriter, private readonly completedTurns?: CompletedTurnWatermark,
    savingStatusTimer?: SavingStatusTimer,
    private readonly liveTimer: SavingStatusTimer = { schedule(callback, delayMs) {
      return startTimeout(delayMs, callback);
    } }, private readonly persistence: PersistenceScope = new PersistenceScope()) {
    this.savingPublisher = new SavingStatusPublisher((status) => broadcast("turn.savingStatus", status), savingStatusTimer, persistence);
    this.saves = new AcceptedSaveScheduler({ writer: { append: (batch, replacing) => this.save(batch, replacing) },
      maxAttempts: 6, retryDelayMs: 1_000, classify: classifySaveFailure,
      onSaved: async (batch, receipt) => this.saved(batch, receipt),
      onFailure: async (batch, failure) => this.failed(batch, failure),
      onObserverError: (batch, error) => { void this.failed(batch, { operationId: batch.operationId, error, exhausted: true }, "receipt")
        .catch((failure: unknown) => logger.error("Accepted progress failure handling failed", { error: failure })); },
    }, persistence);
  }

  /** Seed the thread's owner and fence new admission before a durable turn command mutates SQLite. */
  async beforeDurableCommand(threadId: string): Promise<void> {
    this.assertOpen();
    const thread = this.thread(threadId);
    if (thread.exit) throw this.saveBlocked(threadId, thread.exit.error);
    if (thread.commandPending) throw new Error("A durable thread command is already pending");
    this.flushLive(thread);
    thread.commandPending = true;
    const saving = thread.owner.savingState();
    if (saving.kind === "failed") {
      thread.commandPending = false;
      throw this.saveBlocked(threadId, saving.error);
    }
    if (thread.owner.recoveryCut().retained.length === 0) return;
    await new Promise<void>((resolve, reject) => thread.waiters.add({ resolve, reject }));
  }

  /** Reserve the switch marker's position before the target's assistant can be accepted. */
  reserveProviderSwitchMarker(threadId: string, sequence: number): number {
    const thread = this.thread(threadId);
    thread.messageSequence = Math.max(thread.messageSequence, sequence + 1);
    return sequence;
  }

  /** Release the admission fence if the durable command fails or conflicts. */
  cancelDurableCommand(threadId: string): void {
    const thread = this.threads.get(threadId);
    if (thread && !thread.exit) {
      thread.commandPending = false;
      this.admitFencedLateResults(threadId);
    }
  }

  /**
   * Durable commands write SQLite behind this owner's back, so their publication reloads the thread from SQLite and
   * starts a new stream generation that clients recover from. A begin replayed after its execution moved on writes
   * nothing, so it changes nothing.
   */
  observeCommitted(events: readonly CanonicalAgentEventEnvelope[], operation?: ExecutionSemanticOperation): void {
    this.assertOpen();
    const threadId = events[0]?.routing.threadId;
    if (!threadId) return;
    const thread = this.thread(threadId);
    if (operation && replaysPastBegin(thread.head, operation)) return;
    if (thread.owner.recoveryCut().retained.length > 0) throw new Error("A durable command overtook accepted progress");
    this.reloadFromStorage(threadId, thread, events, operation);
  }

  private reloadFromStorage(threadId: string, thread: ProgressThread, events: readonly CanonicalAgentEventEnvelope[],
    operation?: ExecutionSemanticOperation): void {
    const recovery = this.canonical.recoverThread(threadId, {
      conversationRevision: Number.MAX_SAFE_INTEGER, rosterRevision: Number.MAX_SAFE_INTEGER });
    if (recovery.mode !== "snapshot") throw new Error("Durable command seed requires a snapshot");
    thread.state = recovery.snapshot.state;
    thread.durableState = copyAgentModelState(thread.state);
    thread.revision = recovery.snapshot.revision;
    thread.epoch = `${this.epoch}:${NodeCrypto.randomUUID()}`;
    thread.owner = this.makeOwner(threadId, thread.epoch, thread.state, thread.revision);
    // The exit that wrote this ending clears its own fence once it has also published the saving status.
    thread.commandPending = thread.exit !== undefined;
    thread.answeredPlanMessages.clear();
    thread.messageSequence = nextMessageSequence(thread.state);
    thread.features = { ...this.canonical.loadAcceptedFeatureSeed(threadId), compacting: false };
    thread.publicationSequence = thread.features.publicationSequence;
    thread.collaboration = undefined;
    if (operation?.mutation.kind === "begin") thread.head = seedAcceptedExecution(operation, thread.state);
    const through = thread.owner.recoveryCut().saved.sequence;
    diag.emit("push.canonical", { th: threadId }, () => ({ phase: "saved", through, events: events.length, children: 0 }));
    broadcast("agent.canonical", { phase: "saved", threadId, epoch: thread.epoch,
      through, revision: thread.revision, events: [...events] });
    notifyCommittedCanonicalEvents(events);
  }

  /** Reserve the complete prepared operation before releasing its live frames. */
  async acceptWhenReady(operation: ExecutionSemanticOperation): Promise<ExecutionAcceptedReceipt> {
    for (;;) {
      try {
        return this.accept(operation);
      } catch (error) {
        if (!this.shouldWaitForCapacity(error, operation.execution.threadId)) {
          throw this.observationRejection(operation, error);
        }
        try {
          await this.waitForAcceptedCapacity(operation.execution.threadId, error instanceof Error ? error : new Error(String(error)));
        } catch (failure) {
          throw this.observationRejection(operation, failure);
        }
      }
    }
  }

  private observationRejection(operation: ExecutionSemanticOperation, error: unknown): unknown {
    if (operation.mutation.kind !== "append-events") return error;
    const thread = this.threads.get(operation.execution.threadId);
    const head = thread?.head;
    if (!thread || !head || !sameExecution(head.execution, operation.execution)
      || !sameLease(head.lease, operation.lease) || operation.ordinal !== head.ordinal + 1) return error;
    // A committed/accepted identity must never be reused for different content.
    if (thread.owner.replay(operation.operationId, operationInputHash(operation)).kind !== "unknown") return error;
    return new RejectedProviderObservationError(error);
  }

  /** Reserve the complete prepared operation before releasing its live frames. */
  accept(operation: ExecutionSemanticOperation): ExecutionAcceptedReceipt {
    this.assertOpen();
    const thread = this.thread(operation.execution.threadId);
    const replay = this.operationAdmission(thread, operation);
    if (replay.kind === "settled") return replay.receipt;
    const { head, inputHash } = replay;
    const collaboration = prepareAcceptedCollaboration(thread.state, operation, thread.collaboration);
    const { modelThread, turn } = admittedModel(thread, operation.execution, "Accepted parent execution has no admitted model");
    const acceptedAt = new Date().toISOString();
    const features = prepareAcceptedFeatureObservations({ operation: collaboration.operation, thread: modelThread, turn,
      items: thread.state.items, acceptedAt, messageSequence: thread.messageSequence,
      compaction: { active: thread.features.compacting }, currentNoticeSessionId: thread.features.noticeSessionId,
      persistedPlans: thread.features.plans, persistedTasks: thread.features.tasks,
      childPublicationOwners: acceptedChildPublicationOwners(collaboration) });
    if (acceptsLive(operation, collaboration.events.length + features.events.length, features.publications)) {
      this.acceptProviderStart(thread, operation, head, modelThread.providerId, turn.providerStartedAt, acceptedAt);
      return this.acceptLive(thread, operation, head, inputHash);
    }
    const child = liveChild(thread, operation, turn.providerStartedAt, collaboration, features);
    if (child) return this.acceptLive(thread, operation, head, inputHash, child);
    this.flushLive(thread);
    const live = structuralFrameLiveEvents(operation, features.publications);
    this.acceptProviderStart(thread, operation, head, modelThread.providerId, turn.providerStartedAt, acceptedAt, live);
    const publications = features.publications.filter(({ event }) => !live.includes(event));
    const preparedOperation = { ...collaboration.operation, livePublication: publications };
    const publicationIds = publications.map((_, index) => String(thread.publicationSequence + index + 1));
    const prepared = prepareAcceptedParentEvents({ operation: preparedOperation, thread: modelThread, turn, items: thread.state.items,
      publicationIds, messageSequence: thread.messageSequence, acceptedAt, childRoutingRejected: collaboration.childRoutingRejected });
    prependObservationEvents(prepared.events, [...collaboration.events, ...features.events]);
    const nextHead = advanceAcceptedExecution(head, operation, prepared.terminalMessage);
    const terminal = acceptedTerminalPersistence(operation, prepared.terminalMessage);
    const admission = acceptIntoOwnedState(thread, { operationId: operation.operationId, execution: operation.execution,
      events: prepared.events, write: { kind: "execution", operation: prepared.storageOperation ?? operation,
        afterOrdinal: head.savedOrdinal, phase: nextHead.phase, nativeCursor: nextHead.nativeCursor, features: featureWriteMetadata(features),
        ...(terminal ? { terminal } : {}) },
      admission: isControl(operation) ? "control" : "progress" }, { inputHash, receipt: (batch) => this.acceptedReceipt(operation, batch) },
    () => operation.ordinal === head.ordinal + 1);
    if (admission.kind === "rejected") throw new ProgressAdmissionError(admission.reason);
    if (admission.kind === "duplicate") throw new Error("Accepted operation has no original producer receipt");
    this.advanceMessageSequence(thread, prepared.events);
    this.installCollaboration(thread, collaboration.candidate);
    this.installFeatureState(thread, features);
    thread.head = nextHead;
    thread.publicationSequence += publications.length;
    this.publishAccepted(admission.batch);
    this.publishLiveEvents(thread, operation, live);
    this.saves.enqueue(admission.batch);
    this.publishAcceptedFeatures(operation, features);
    const original = thread.owner.replay(operation.operationId, inputHash);
    if (original.kind !== "duplicate") throw new Error("Accepted operation lost its producer receipt");
    return original.receipt;
  }

  private acceptProviderStart(thread: ProgressThread, operation: ExecutionSemanticOperation, head: AcceptedExecutionState,
    providerId: string, providerStartedAt: string | null | undefined, acceptedAt: string, events?: readonly AgentEvent[]): void {
    if (providerStartedAt || events?.length === 0) return;
    const eventId = `${operation.execution.executionId}:provider-started`;
    this.admitControl(thread, eventId, operation.execution, [{ eventId, routing: operation.execution,
      sourceProviderId: providerId, sourceIdentities: [],
      payload: { type: "turn.provider-started", at: acceptedAt } }], head.phase, head.nativeCursor);
  }

  private publishLiveEvents(thread: ProgressThread, operation: ExecutionSemanticOperation, events: readonly AgentEvent[]): void {
    if (events.length === 0) return;
    this.liveSequence += 1;
    this.publishFamily({ phase: "live", threadId: operation.execution.threadId, epoch: thread.epoch,
      after: thread.owner.recoveryCut().accepted.sequence, liveSequence: this.liveSequence, events: [...events] });
  }

  private publishAcceptedFeatures(operation: ExecutionSemanticOperation, features: ReturnType<typeof prepareAcceptedFeatureObservations>): void {
    try {
      this.publishSaving(operation.execution.threadId);
      this.publishPlanQuestions(operation);
      for (const version of features.planRecords ?? []) broadcast("plan.versionUpserted", { threadId: version.threadId, version });
    } catch (error) {
      logger.warn("Accepted progress feature publication failed", { threadId: operation.execution.threadId,
        executionId: operation.execution.executionId, errorType: error instanceof Error ? error.name : "unknown" });
    }
  }

  private installCollaboration(thread: ProgressThread, candidate?: AcceptedCodexCollaboration): void {
    if (candidate) thread.collaboration = candidate;
  }

  private installFeatureState(thread: ProgressThread, features: AcceptedFeatureObservations): void {
    if (features.compacting !== undefined) thread.features.compacting = features.compacting;
    if (Object.hasOwn(features, "noticeSessionId")) thread.features.noticeSessionId = features.noticeSessionId;
    for (const plan of features.planRecords ?? []) {
      const index = thread.features.plans.findIndex((record) => record.id === plan.id);
      if (index < 0) thread.features.plans.push(plan);
      else thread.features.plans[index] = plan;
    }
  }

  /** Merge saved versions even while a head exists, without rolling status backward. */
  reloadPlans(threadId: string): PlanVersion[] {
    const saved = this.canonical.loadAcceptedFeatureSeed(threadId).plans;
    const thread = this.threads.get(threadId);
    if (!thread) return saved;
    thread.features.plans = mergePlanVersions(thread.features.plans, saved);
    return structuredClone(thread.features.plans);
  }

  /** A post-turn fork must follow accepted writes that have not reached SQLite yet. */
  async waitForTerminalSaves(threadId: string): Promise<void> {
    const thread = this.threads.get(threadId);
    if (!thread?.head) return;
    const status = thread.state.turns[thread.head.execution.turnId]?.status;
    if (status === "Pending" || status === "Running") return;
    const saving = thread.owner.savingState();
    if (saving.kind === "failed") throw saving.error;
    if (thread.owner.recoveryCut().retained.length === 0) return;
    await new Promise<void>((resolve, reject) => thread.waiters.add({ resolve, reject }));
  }

  /** Task hydration reads the accepted board while its compatibility row is still queued. */
  getTasks(threadId: string): StoredTask[] | undefined {
    const thread = this.threads.get(threadId);
    if (!thread) return undefined;
    const item = thread.state.items[`taskBoard:${threadId}`];
    return item?.payload.projection === "taskBoard" && Array.isArray(item.payload.tasks)
      ? item.payload.tasks.map((task) => storedTaskFromAccepted(task)) : structuredClone(thread.features.tasks);
  }

  private advanceMessageSequence(thread: ProgressThread, events: readonly import("./canonical-agent-boundary.js").CanonicalAgentEventDraft[]): void {
    for (const event of events) {
      if (event.payload.type !== "item.recorded" || event.payload.item.payload.projection !== "message") continue;
      const message = event.payload.item.payload.message;
      if (typeof message === "object" && message !== null && "sequence" in message && typeof message.sequence === "number") {
        thread.messageSequence = Math.max(thread.messageSequence, message.sequence + 1);
      }
    }
  }

  /**
   * Show a parent fragment or a child message piece now and save it with the next checkpoint. A child piece's
   * collaboration candidate becomes current unadmitted, so the next child piece prepares on top of its record.
   */
  private acceptLive(thread: ProgressThread, operation: ExecutionSemanticOperation, head: AcceptedExecutionState,
    inputHash: string, child?: { readonly candidate: AcceptedCodexCollaboration; readonly text: LiveChildText }): ExecutionAcceptedReceipt {
    const cut = thread.owner.recoveryCut();
    const receipt: ExecutionAcceptedReceipt = { kind: "accepted", operationId: operation.operationId,
      progressPosition: cut.accepted, acceptedThrough: thread.state.lastAcceptedSequenceByExecution[operation.execution.executionId] ?? 0,
      eventCount: 0 };
    if (!thread.live) {
      thread.live = { operation, text: [], narrative: new Map(), children: new Map(), bytes: 0, cancelTimer: this.scheduleLiveFlush(thread) };
    }
    if (child) {
      mergeLiveChildText(thread.live, operation, child.text);
      thread.collaboration = child.candidate;
    } else {
      mergeLiveDelivery(thread.live, operation);
    }
    thread.head = advanceLiveExecution(head, operation);
    thread.liveReceipts.remember(operation.operationId, inputHash, receipt);
    this.liveSequence += 1;
    this.publishFamily({ phase: "live", threadId: operation.execution.threadId, epoch: thread.epoch,
      after: cut.accepted.sequence, liveSequence: this.liveSequence,
      events: child ? [] : (operation.livePublication ?? []).map((publication) => publication.event),
      ...(child ? { childText: [child.text.text] } : {}) });
    if (liveCheckpointDue(thread.live)) this.flushLive(thread);
    return receipt;
  }

  /** A timer has no caller to fail, so a failed checkpoint keeps its pieces and tries again next interval. */
  private scheduleLiveFlush(thread: ProgressThread): () => void {
    return this.persistence.schedule(() => {
      try {
        this.flushLive(thread);
      } catch (error) {
        logger.warn("Live checkpoint failed; it stays pending", { threadId: thread.live?.operation.execution.threadId,
          errorType: error instanceof Error ? error.name : "unknown" });
        if (thread.live && !this.closing) thread.live.cancelTimer = this.scheduleLiveFlush(thread);
      }
    }, LIVE_CHECKPOINT_INTERVAL_MS, this.liveTimer);
  }

  /** Save pending live pieces before anything that must follow them: a saved piece, a control, a cut, or shutdown. */
  private flushLive(thread: ProgressThread): void {
    const pending = thread.live;
    if (!pending) return;
    thread.live = undefined;
    try {
      this.admitLiveCheckpoint(thread, pending);
    } catch (error) {
      thread.live = pending;
      throw error;
    }
    pending.cancelTimer();
  }

  /** One control batch saves the parent's pending text and narrative beside the latest child message records. */
  private admitLiveCheckpoint(thread: ProgressThread, pending: PendingLiveDelivery): void {
    const operationId = liveCheckpointId(pending);
    const parent = liveCheckpointOperation(pending, operationId);
    const children = liveChildCheckpoint(pending, operationId);
    if (!parent && !children) return;
    const { execution } = pending.operation;
    const events = [...(children ? [children] : []), ...(parent ? liveParentEvents(thread, parent) : [])];
    this.admitControl(thread, operationId, execution, events,
      thread.head?.phase ?? "running", thread.head?.nativeCursor ?? null, undefined, appendedText(parent));
  }

  private operationAdmission(thread: ProgressThread, operation: ExecutionSemanticOperation):
    { readonly kind: "settled"; readonly receipt: ExecutionAcceptedReceipt }
    | { readonly kind: "new"; readonly head: AcceptedExecutionState; readonly inputHash: string } {
    if (thread.exit && sameExecution(thread.exit.execution, operation.execution)) {
      return { kind: "settled", receipt: droppedReceipt(thread, operation) };
    }
    this.assertAdmission(thread);
    const head = requireExecutionHead(thread, operation);
    const inputHash = operationInputHash(operation);
    const live = thread.liveReceipts.replay(operation.operationId, inputHash);
    const replay = live.kind === "unknown" ? thread.owner.replay(operation.operationId, inputHash) : live;
    if (replay.kind === "duplicate") return { kind: "settled", receipt: replay.receipt };
    if (replay.kind === "conflict") throw new ProgressAdmissionError("identity-conflict");
    if (operation.ordinal !== head.ordinal + 1) throw new ProgressAdmissionError("routing-conflict");
    return { kind: "new", head, inputHash };
  }

  private acceptedReceipt(operation: ExecutionSemanticOperation, batch: AcceptedProgressBatch<AcceptedExecutionWriteIntent>): ExecutionAcceptedReceipt {
    return { kind: "accepted", operationId: operation.operationId, progressPosition: batch.through,
      acceptedThrough: batch.events.at(-1)?.acceptedSequence ?? 0,
      eventCount: operation.mutation.kind === "append-events" ? operation.mutation.events.length : 0,
    };
  }

  /** Resolve plan and late-effect identities from accepted state before storage catches up. */
  latestAssistantMessage(threadId: string): Message | undefined {
    const message = this.threads.get(threadId)?.head?.assistant;
    if (message?.content) return structuredClone(message);
    // A released owner's turn is fully saved, so storage holds its answer.
    const turn = this.canonical.loadLatestTurn(threadId);
    return turn ? this.canonical.loadTerminalProjection(turn.id).message ?? undefined : undefined;
  }

  /** Roster reads use accepted child identities while the family save stream is pending. */
  loadSubagentRoster(request: CanonicalChildRosterRequest) {
    const thread = this.threads.get(request.owningParentThreadId);
    return thread ? this.canonical.projectAcceptedSubagentRoster(request, thread.state) : this.canonical.loadSubagentRoster(request);
  }

  /** Include retained child status while its family save is pending. */
  loadLiveSubagentChildren(parentId: string): CanonicalChildActivity[] | undefined {
    const owner = this.threads.get(parentId);
    if (!owner) return undefined;
    const latestTurns = new Map<string, AgentModelState["turns"][string]>();
    for (const turn of Object.values(owner.state.turns)) {
      const latest = latestTurns.get(turn.threadId);
      if (!latest || (turn.updatedAt.localeCompare(latest.updatedAt) || turn.id.localeCompare(latest.id)) > 0) {
        latestTurns.set(turn.threadId, turn);
      }
    }
    return Object.values(owner.state.threads).flatMap((child) => {
      if (child.id === parentId || (child.owningParentThreadId ?? child.parentThreadId) !== parentId) return [];
      const turn = latestTurns.get(child.id);
      if (turn?.endedAt) return [];
      if (!turn && ["Closed", "Unavailable"].includes(child.activityState)) return [];
      return [{ id: child.id, activityState: child.activityState, latestTurnStatus: turn?.status ?? null, endedAt: null }];
    });
  }

  /** Cover retained canonical families even before the first child row is saved. */
  liveSubagentParentIds(): string[] {
    return [...this.threads.keys()].filter((parentId) => (this.loadLiveSubagentChildren(parentId)?.length ?? 0) > 0);
  }

  /** Resolve the roster owner even while the child is only in accepted state. */
  subagentOwningParent(childId: string): string | null {
    const owner = this.ownerThreadId(childId);
    return owner === childId ? null : owner;
  }

  /** Resolve the exact child native turn from this parent's accepted family. */
  loadSubagentStopTarget(request: CanonicalSubagentStopRequest): SubagentStopTarget | null | undefined {
    const thread = this.threads.get(request.owningParentThreadId);
    if (!thread) return undefined;
    const child = thread.state.threads[request.childThreadId];
    if (!child || !inAcceptedFamily(thread.state, child.id, request.owningParentThreadId)) return null;
    const turn = Object.values(thread.state.turns).filter((candidate) => candidate.threadId === child.id)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))[0] ?? null;
    return { childThread: child, latestTurn: turn,
      nativeThreadId: nativeIdentityValue(child.providerIdentities, child.providerId, "thread"),
      nativeTurnId: nativeIdentityValue(turn?.providerIdentities ?? [], child.providerId, "turn") };
  }

  /** Parent Stop addresses retained children before their first saved row exists. */
  loadActiveSubagentStopTargets(parentId: string): SubagentStopTarget[] | undefined {
    const thread = this.threads.get(parentId);
    if (!thread) return undefined;
    return Object.keys(thread.state.threads).flatMap((childThreadId) => {
      if (childThreadId === parentId) return [];
      const target = this.loadSubagentStopTarget({ owningParentThreadId: parentId, childThreadId });
      return target?.latestTurn?.status === "Running" ? [target] : [];
    });
  }

  /** Child Stop is an owner control observation and does not consume a worker command ordinal. */
  finishSubagentTurn(input: { childThreadId: string; nativeTurnId: string; outcome: "interrupted"; error: string }) {
    return this.interruptAcceptedChild(input.childThreadId, input.error, input.nativeTurnId);
  }

  /** Return false only when these children have no retained owner and need the saved-state path. */
  interruptSubagentTurns(childThreadIds: readonly string[], reason: string): boolean {
    if (childThreadIds.some((id) => !this.threads.has(this.ownerThreadId(id)))) return false;
    for (const id of childThreadIds) this.interruptAcceptedChild(id, reason);
    return true;
  }

  private interruptAcceptedChild(childId: string, error: string, nativeTurnId?: string) {
    this.assertOpen();
    const ownerId = this.ownerThreadId(childId);
    const thread = this.threads.get(ownerId);
    if (!thread || childId === ownerId) return undefined;
    this.assertAdmission(thread);
    const head = thread.head;
    if (!head) throw new Error("Accepted child Stop has no parent execution owner");
    // The Stop's own records are prepared from accepted state, so pending child text must be admitted first.
    this.flushLive(thread);
    const candidate = thread.collaboration?.fork(thread.state) ?? new AcceptedCodexCollaboration(thread.state);
    const prepared = candidate.prepareChildInterruption({ childThreadId: childId, error,
      ...(nativeTurnId ? { nativeTurnId } : {}) });
    if (!prepared.turn) throw new Error("Accepted child Stop no longer matches the selected native turn");
    if (prepared.changes.length === 0) return prepared.turn;
    const operationId = `child-stop:${prepared.turn.executionId}`;
    const changes = prepared.changes.map((change) => observedControlChange(change));
    this.acceptControl(thread, operationId, [{ eventId: `${operationId}:collaboration`, routing: head.execution,
      sourceProviderId: head.providerId, sourceIdentities: [], payload: { type: "collaboration.observed", changes } }]);
    thread.collaboration = candidate;
    return prepared.turn;
  }

  private acceptControl(thread: ProgressThread, operationId: string,
    events: readonly import("./canonical-agent-boundary.js").CanonicalAgentEventDraft[]): void {
    const head = thread.head;
    if (!head) throw new Error("Accepted control has no parent execution owner");
    this.acceptAuxiliary(thread, operationId, head.execution, events, head.phase, head.nativeCursor);
  }

  private acceptAuxiliary(thread: ProgressThread, operationId: string, execution: ExecutionIdentity,
    events: readonly import("./canonical-agent-boundary.js").CanonicalAgentEventDraft[], phase: string,
    nativeCursor: unknown | null = null, features?: AcceptedFeatureWriteMetadata): readonly AcceptedCanonicalAgentEventEnvelope[] {
    this.assertOpen();
    this.assertAdmission(thread);
    return this.admitControl(thread, operationId, execution, events, phase, nativeCursor, features);
  }

  /** Admit a control batch on reserved capacity; callers own the open and command-fence checks. */
  private admitControl(thread: ProgressThread, operationId: string, execution: ExecutionIdentity,
    events: readonly import("./canonical-agent-boundary.js").CanonicalAgentEventDraft[], phase: string,
    nativeCursor: unknown | null, features?: AcceptedFeatureWriteMetadata,
    assistantTextCheckpoint?: CanonicalAcceptedWriteInput["assistantTextCheckpoint"]): readonly AcceptedCanonicalAgentEventEnvelope[] {
    this.flushLive(thread);
    const admission = acceptIntoOwnedState(thread, { operationId, execution, admission: "control", events,
      write: { kind: "control", phase, nativeCursor, features, assistantTextCheckpoint } });
    if (admission.kind === "rejected") throw new ProgressAdmissionError(admission.reason);
    if (admission.kind === "duplicate") return [];
    this.publishAccepted(admission.batch);
    this.saves.enqueue(admission.batch);
    this.advanceMessageSequence(thread, events);
    this.publishSaving(execution.threadId);
    return acceptedEnvelopes(admission.batch);
  }

  /** Append a validated visual to the running turn before its final reply. */
  acceptTurnVisual(request: { readonly threadId: string; readonly turnId: string; readonly visual: HtmlVisual; readonly placement?: HtmlVisualPlacement }): { readonly messageId: string } {
    this.assertOpen();
    const head = this.threads.get(request.threadId)?.head;
    if (!head || head.execution.turnId !== request.turnId || head.phase !== "running") {
      throw new TurnVisualRejectedError();
    }
    const visual = HtmlVisualSchema().parse(request.visual);
    const published = this.acceptThreadSystemObservation({ type: "system", threadId: request.threadId,
      turnExecutionId: head.execution.executionId, subtype: HTML_VISUAL_SYSTEM_SUBTYPE,
      message: htmlVisualContent(visual), visual, ...(request.placement && { visualPlacement: request.placement }) });
    if (!published.messageId) throw new Error("Accepted visual lost its message identity");
    return { messageId: published.messageId };
  }

  /** Publish session diagnostics before saving while retaining their genuine source ownership. */
  acceptThreadSystemObservation(input: Extract<AgentEvent, { type: "system" }>): Extract<AgentEvent, { type: "system" }> {
    this.assertOpen();
    const event = AgentEventSchema().parse(input);
    if (event.type !== "system") throw new Error("Thread system admission requires a system event");
    const thread = this.thread(event.threadId);
    const { turn, execution, phase, nativeCursor } = this.threadSystemExecution(thread, event);
    const modelThread = thread.state.threads[event.threadId] ?? this.canonical.loadThreadForAcceptance(event.threadId);
    if (!modelThread) throw new Error("Thread system admission requires an existing canonical conversation");
    const operationId = `thread-system:${NodeCrypto.randomUUID()}`;
    const features = prepareAcceptedThreadSystemFeatures({ operation: { operationId, execution },
      thread: modelThread, turn, items: thread.state.items, acceptedAt: new Date().toISOString(),
      messageSequence: thread.messageSequence, compaction: { active: thread.features.compacting },
      currentNoticeSessionId: thread.features.noticeSessionId, event });
    const published = features.publications[0]?.event;
    if (published?.type !== "system") throw new Error("Thread system preparation lost its publication");
    const publicationId = String(thread.publicationSequence + 1);
    const drafts = [...features.events, { eventId: `${operationId}:publication`, routing: execution,
      sourceProviderId: modelThread.providerId, sourceIdentities: [],
      payload: { type: "publication.recorded" as const, publicationId, event: { ...published, publicationId } } }];
    this.acceptAuxiliary(thread, operationId, execution, drafts, phase, nativeCursor, featureWriteMetadata(features));
    this.installFeatureState(thread, features);
    thread.publicationSequence += 1;
    return { ...published, publicationId };
  }

  private threadSystemExecution(thread: ProgressThread, event: Extract<AgentEvent, { type: "system" }>) {
    const head = thread.head;
    if (head && (event.turnExecutionId === undefined || event.turnExecutionId === head.execution.executionId)) {
      const turn = thread.state.turns[head.execution.turnId];
      if (!turn) throw new Error("Thread system admission lost its retained canonical turn");
      return { turn, execution: head.execution, phase: head.phase, nativeCursor: head.nativeCursor };
    }
    const { turn, execution } = this.savedThreadSystemExecution(event);
    const checkpoint = this.canonical.loadCheckpoint(execution.executionId);
    return { turn, execution, phase: checkpoint?.phase ?? "finalized", nativeCursor: checkpoint?.nativeCursor ?? null };
  }

  private savedThreadSystemExecution(event: Extract<AgentEvent, { type: "system" }>) {
    const turn = event.turnExecutionId ? this.canonical.loadTurnByExecution(event.turnExecutionId)
      : this.canonical.loadLatestTurn(event.threadId);
    if (!turn?.executionId || turn.threadId !== event.threadId) {
      throw new Error("Thread system admission requires an existing canonical turn belonging to its thread");
    }
    return { turn, execution: { threadId: turn.threadId, turnId: turn.id, executionId: turn.executionId } };
  }

  /** Server lifecycle publications enter the same stream behind any unsaved provider suffix. */
  acceptSynthesizedPublications(threadId: string, input: readonly Record<string, unknown>[]): readonly AcceptedCanonicalAgentEventEnvelope[] {
    this.assertOpen();
    if (input.length === 0 || input.length > 64) throw new Error("Synthesized publication batch exceeds its bound");
    const events = input.map((event) => AgentEventSchema().parse(event));
    if (events.some((event) => event.threadId !== threadId)) throw new Error("Synthesized publication belongs to another thread");
    const thread = this.thread(threadId);
    this.assertAdmission(thread);
    const modelThread = thread.state.threads[threadId] ?? this.canonical.loadThreadForAcceptance(threadId);
    if (!modelThread) throw new Error("Synthesized publication has no existing conversation");
    const { execution, phase, nativeCursor } = auxiliaryExecution(thread, threadId);
    const routing = execution.turnId ? execution
      : { threadId: execution.threadId, executionId: execution.executionId };
    const operationId = `synthesized:${NodeCrypto.randomUUID()}`;
    const drafts: import("./canonical-agent-boundary.js").CanonicalAgentEventDraft[] = [];
    if (!thread.state.threads[threadId]) drafts.push({ eventId: `${operationId}:thread`, routing,
      sourceProviderId: modelThread.providerId, sourceIdentities: [], payload: { type: "thread.recorded", thread: modelThread } });
    for (const [index, event] of events.entries()) {
      const publicationId = String(thread.publicationSequence + index + 1);
      drafts.push({ eventId: `${operationId}:publication:${index}`, routing, sourceProviderId: modelThread.providerId,
        sourceIdentities: [], payload: { type: "publication.recorded", publicationId, event: { ...event, publicationId } } });
    }
    const accepted = this.acceptAuxiliary(thread, operationId, execution, drafts, phase, nativeCursor);
    thread.publicationSequence += events.length;
    return accepted;
  }

  /** Publish a persisted stop note through the same ordered message projection as live turns. */
  publishActionStop(message: Message): void {
    this.assertOpen();
    const parsed = MessageSchema().parse(message);
    if (!parsed.actionStop || parsed.role !== "system") throw new Error("Expected an action stop note");
    const thread = this.thread(parsed.thread_id);
    this.assertAdmission(thread);
    const itemId = `action-stop-message:${parsed.id}`;
    const previous = thread.state.items[itemId];
    if (previous && JSON.stringify(previous.payload) === JSON.stringify({ projection: "message", message: parsed })) return;
    this.publishActionStopMessage(thread, parsed, itemId);
  }

  private publishActionStopMessage(thread: ProgressThread, parsed: Message, itemId: string): void {
    const modelThread = thread.state.threads[parsed.thread_id] ?? this.canonical.loadThreadForAcceptance(parsed.thread_id);
    if (!modelThread) throw new Error("Action stop note requires an existing conversation");
    const previous = thread.state.items[itemId];
    const originalTurn = previous && thread.state.turns[previous.turnId];
    const { execution, phase, nativeCursor } = this.threadSystemExecution(thread, {
      type: "system", threadId: parsed.thread_id, subtype: "action-stop",
      turnExecutionId: originalTurn?.executionId ?? undefined,
    });
    const operationId = `action-stop:${NodeCrypto.randomUUID()}`;
    const routing = execution;
    const events: import("./canonical-agent-boundary.js").CanonicalAgentEventDraft[] = [];
    if (!thread.state.threads[parsed.thread_id]) events.push({ eventId: `${operationId}:thread`, routing,
      sourceProviderId: modelThread.providerId, sourceIdentities: [], payload: { type: "thread.recorded", thread: modelThread } });
    events.push({ eventId: `${operationId}:message`, routing: { ...routing, itemId },
      sourceProviderId: modelThread.providerId, sourceIdentities: [], payload: { type: "item.recorded", item: {
        id: itemId, threadId: parsed.thread_id, turnId: execution.turnId, kind: "message", providerIdentities: [],
        payload: { projection: "message", message: parsed }, createdAt: parsed.timestamp,
        updatedAt: parsed.actionStop?.dismissedAt ?? parsed.timestamp,
      } } });
    this.acceptAuxiliary(thread, operationId, execution, events, phase, nativeCursor);
    thread.messageSequence = Math.max(thread.messageSequence, parsed.sequence + 1);
  }

  /** Admit one answered marker behind its exact accepted assistant content. */
  markPlanAnswered(threadId: string, messageId: string): boolean {
    this.assertOpen();
    const thread = this.threads.get(threadId);
    if (thread) this.assertAdmission(thread);
    const head = thread?.head;
    if (!thread || !head || head.assistant.id !== messageId) return false;
    if (thread.answeredPlanMessages.has(messageId)) return true;
    this.flushLive(thread);
    const operationId = `plan-answer:${NodeCrypto.randomUUID()}`;
    const acceptedAt = new Date().toISOString();
    const itemId = `message:${messageId}`;
    const admission = acceptIntoOwnedState(thread, { operationId, execution: head.execution, admission: "control",
      write: { kind: "plan-answer", assistant: head.assistant, phase: head.phase, nativeCursor: head.nativeCursor },
      events: [{ eventId: `${operationId}:message`, routing: { ...head.execution, itemId }, sourceProviderId: head.providerId,
        sourceIdentities: [], payload: { type: "item.recorded", item: { id: itemId, threadId, turnId: head.execution.turnId,
          kind: "message", providerIdentities: [], payload: { projection: "message",
            message: { ...head.assistant, is_internal: head.phase !== "finalized" } },
          createdAt: head.assistant.timestamp, updatedAt: acceptedAt } } },
      { eventId: `${operationId}:marker`, routing: head.execution, sourceProviderId: head.providerId,
        sourceIdentities: [], payload: { type: "execution.checkpoint", operationKind: "plan-answer" } }],
    });
    if (admission.kind !== "accepted") throw new Error("Accepted plan marker could not reserve its control capacity");
    thread.answeredPlanMessages.add(messageId);
    this.publishAccepted(admission.batch);
    this.saves.enqueue(admission.batch);
    this.publishSaving(threadId);
    return true;
  }

  /**
   * Append a message the provider took mid-turn to the running turn. Resolves once the save that also
   * marks its steer row delivered commits, so `delivered` is never reported for an unsaved transcript.
   */
  acceptSteeredUserMessage(input: AcceptedSteerMessage): Promise<void> {
    this.assertOpen();
    const thread = this.thread(input.threadId);
    this.assertAdmission(thread);
    this.flushLive(thread);
    const head = thread.head;
    if (!head || head.execution.executionId !== input.turnExecutionId) {
      throw new Error("Steered message has no matching accepted execution");
    }
    const operationId = `steer:${input.messageId}`;
    const acceptedAt = new Date().toISOString();
    const itemId = `message:${input.messageId}`;
    // The turn's assistant message keeps the sequence after its prompt, so the steer sorts after it.
    const message: Message = { id: input.messageId, thread_id: input.threadId, role: "user", content: input.content,
      tool_calls: null, files_changed: null, cost_usd: null, tokens_used: null, timestamp: acceptedAt,
      sequence: Math.max(thread.messageSequence, head.assistant.sequence + 1), attachments: null,
      ...(input.mentions?.length ? { mentions: input.mentions } : {}),
      ...(input.systemNotice ? { systemNotice: input.systemNotice } : {}), is_internal: false };
    const events: import("./canonical-agent-boundary.js").CanonicalAgentEventDraft[] = [{ eventId: `${operationId}:message`,
      routing: { ...head.execution, itemId }, sourceProviderId: head.providerId, sourceIdentities: [],
      payload: { type: "item.recorded", item: { id: itemId, threadId: input.threadId, turnId: head.execution.turnId,
        kind: "message", providerIdentities: [], payload: { projection: "message", message },
        createdAt: acceptedAt, updatedAt: acceptedAt } } }];
    const admission = acceptIntoOwnedState(thread, { operationId, execution: head.execution, admission: "control", events,
      write: { kind: "steer", message, phase: head.phase, nativeCursor: head.nativeCursor } });
    if (admission.kind === "rejected") throw new ProgressAdmissionError(admission.reason);
    if (admission.kind === "duplicate") throw new Error("Steered message was already accepted");
    const saved = new Promise<void>((resolve, reject) => {
      this.steerSaves.set(operationId, { threadId: input.threadId, resolve, reject });
    });
    this.advanceMessageSequence(thread, events);
    this.publishAccepted(admission.batch);
    this.saves.enqueue(admission.batch);
    this.publishSaving(input.threadId);
    return saved;
  }

  private settleSteerSave(operationId: string, error?: Error): void {
    const waiter = this.steerSaves.get(operationId);
    if (!waiter) return;
    this.steerSaves.delete(operationId);
    if (error) waiter.reject(error);
    else waiter.resolve();
  }

  private rejectSteerSaves(error: Error, threadId?: string): void {
    for (const [operationId, waiter] of this.steerSaves) {
      if (threadId === undefined || waiter.threadId === threadId) this.settleSteerSave(operationId, error);
    }
  }

  /** Bind exact active-execution shutdown when saved receipts or their capacity cannot be trusted. */
  bindPermanentFailure(callback: (execution: ExecutionIdentity, error: Error) => Promise<void>): void {
    this.onPermanentFailure = callback;
  }

  /** Bind how the exit for an unsaved turn stops its agent, which it does before writing the ending. */
  bindUnsavedAgentStop(stopAgent: (execution: ExecutionIdentity) => Promise<void>): void {
    this.stopUnsavedAgent = stopAgent;
  }

  /** Bind what runs once an unsaved turn's ending is settled in storage, such as releasing its worker's lease. */
  bindUnsavedTurnEnded(callback: UnsavedTurnEnded): void {
    this.onUnsavedTurnEnded = callback;
  }

  /** Whether this execution's turn is being ended because its saving cannot continue. */
  endingUnsavedTurn(execution: ExecutionIdentity): boolean {
    const exit = this.threads.get(execution.threadId)?.exit;
    return exit !== undefined && sameExecution(exit.execution, execution);
  }

  /**
   * Record a Stop on a turn whose ending is owed because its saving could not continue. Answers undefined when no
   * such turn exists, so the ordinary Stop applies. The Stop is recorded first, so an exit that starts later, after
   * a retry this Stop waits for or after the ordinary Stop's own ending fails to save, still saves it.
   */
  async stopUnsavedTurn(threadId: string, stop: TurnStopCause): Promise<UnsavedTurnStop | undefined> {
    const thread = this.threads.get(threadId);
    if (!thread) return undefined;
    if (thread.head) thread.stopIntent = { executionId: thread.head.execution.executionId, stop };
    if (!thread.exit && endingAwaitsSave(thread)) await this.waitForSaved(threadId).catch(() => undefined);
    const exit = headExit(this.threads.get(threadId));
    if (!exit) return undefined;
    exit.stop = stop;
    await exit.firstAttempt;
    return this.unsavedTurnStop(threadId, exit);
  }

  /** A status that cannot be read leaves the ending not known to be saved. */
  private unsavedTurnStop(threadId: string, exit: UnsavedTurnExit): UnsavedTurnStop {
    let status: string | undefined;
    try {
      status = this.canonical.loadTurnByExecution(exit.execution.executionId)?.status;
    } catch (error) {
      logger.warn("Stop could not read whether the unsaved turn's ending was saved", { threadId,
        executionId: exit.execution.executionId, error: describeSaveFailure(error instanceof Error ? error : new Error(String(error))) });
      return "ending-not-saved";
    }
    if (status === "Running") return "ending-not-saved";
    return status === "Cancelled" ? "cancelled" : "already-terminal";
  }

  /**
   * A lost worker's terminal observation enters the same owner without awaiting unavailable storage. With no live
   * head for the execution this owner knows nothing about it and answers `not-started`; only SQLite can say more.
   */
  interruptWorkerLoss(input: LostExecutionInterruption) {
    const operationId = `${input.lease.leaseId}:worker-lost`;
    const thread = this.threads.get(input.execution.threadId);
    const head = thread && claimingHead(thread, input.execution);
    if (!thread || !head) return { kind: "conflict" as const, operationId, recoveryState: "not-started" as const };
    this.flushLive(thread);
    if (!sameExecution(head.execution, input.execution) || !sameLease(head.lease, input.lease)) {
      return { kind: "conflict" as const, operationId };
    }
    if (thread.state.turns[input.execution.turnId]?.status !== "Running") {
      return { kind: "conflict" as const, operationId, recoveryState: "already-terminal" as const };
    }
    const operation: ExecutionSemanticOperation = { operationId, execution: input.execution, lease: input.lease,
      ordinal: head.ordinal + 1, livePublication: [{ after: "terminal", event: { type: "ended",
        threadId: input.execution.threadId, turnExecutionId: input.execution.executionId, outcome: "interrupted" } }],
      mutation: { kind: "finish-live-event", outcome: "interrupted", projection: { ...input.execution, outcome: "interrupted",
        endedAt: new Date().toISOString(), assistant: { content: head.assistant.content, model: head.assistant.model ?? null,
          attachments: head.assistant.attachments ?? [], messageId: head.assistant.id }, narrative: acceptedNarrative(thread.state, input.execution) },
        input: { ...input.execution, providerId: head.providerId, providerIdentities: [], outcome: "interrupted",
          ending: { cause: "saving_stopped" }, projection: { kind: "writer-staged", messageId: head.assistant.id } } } };
    return this.accept(operation);
  }

  private shouldWaitForCapacity(error: unknown, threadId: string): boolean {
    if (!(error instanceof ProgressAdmissionError) || error.admissionReason !== "retention-exhausted") return false;
    const thread = this.threads.get(threadId);
    return thread !== undefined && thread.owner.recoveryCut().retained.length > 0;
  }

  private async waitForAcceptedCapacity(threadId: string, cause: Error): Promise<void> {
    const thread = this.saveThread(threadId);
    const state = thread.owner.savingState();
    if (state.kind === "failed") throw state.error;
    if (thread.owner.recoveryCut().retained.length === 0) throw cause;
    await new Promise<void>((resolve, reject) => thread.waiters.add({ resolve, reject }));
  }

  private publishPlanQuestions(operation: ExecutionSemanticOperation): void {
    const mutation = operation.mutation;
    const effects = mutation.kind === "live-event" ? mutation : mutation.kind === "append-events" ? mutation.parentLive : undefined;
    if (effects?.planQuestions) broadcast("plan.questions", { threadId: operation.execution.threadId, questions: [...effects.planQuestions] });
  }

  /** Read the acknowledged base and retained suffix without touching a stalled writer. */
  recover(threadId: string, _known: CanonicalAgentRevision, cursor?: RendererProgressCursor): CanonicalAgentProgressRecovery {
    const ownerId = this.ownerThreadId(threadId, cursor?.ownerThreadId);
    const thread = this.threads.get(ownerId);
    if (!thread) {
      const saved = this.recoverSaved(ownerId, cursor);
      return ownerId === threadId ? saved : { ...saved, threadId, ownerThreadId: ownerId };
    }
    this.flushLive(thread);
    const cut = thread.owner.recoveryCut();
    return { phase: "recovery", threadId, ...(ownerId !== threadId ? { ownerThreadId: ownerId } : {}), epoch: thread.epoch, acceptedThrough: cut.accepted.sequence,
      savedThrough: cut.saved.sequence, durable: { mode: "snapshot", threadId: ownerId,
        snapshot: { revision: thread.revision, state: copyAgentModelState(thread.durableState) } },
      retained: cut.retained.flatMap(acceptedEnvelopes),
      loss: this.lostProgress(ownerId, cursor) ? "runtime-restarted" : "none" };
  }

  /** Retained saving state includes completed executions until their own acknowledgements arrive. */
  savingStatuses(threadId: string): readonly TurnSavingStatus[] {
    return [...this.threads.get(this.ownerThreadId(threadId))?.statuses.values() ?? []].map((status) => ({ ...status, threadId }));
  }

  /** Explicit retries keep the exact immutable operation and accepted event identities. */
  retry(threadId: string): boolean {
    this.assertOpen();
    threadId = this.ownerThreadId(threadId);
    if (this.threads.get(threadId)?.exit || !this.saves.retry(threadId)) return false;
    const thread = this.threads.get(threadId);
    const state = thread?.owner.savingState();
    if (thread && state?.kind === "failed") {
      thread.owner.recordFailure({ operationId: state.operationId, error: state.error, exhausted: false });
      this.publishSaving(threadId);
    }
    return true;
  }

  /** Queue depth is content-free and includes failed and in-flight work. */
  depth() { return { ...this.saves.depth(), retained: this.budget.depth(), owners: this.threads.size,
    ownedTurns: [...this.threads.values()].reduce((count, thread) => count + Object.keys(thread.state.turns).length, 0) }; }

  /** Native child detail views support Stop while managed conversations retain ordinary deletion. */
  assertThreadDeletionSupported(threadId: string): void {
    if (this.ownerThreadId(threadId) !== threadId) {
      throw new Error("Provider-owned child conversations support Stop; delete their owning conversation instead");
    }
  }

  /**
   * Settle a background tool call against the finished turn that launched it, even after
   * another turn starts. A repeated identical result is a no-op. A result that arrives while
   * a durable command, an unsaved-turn exit, or a deletion fences the thread is saved once the
   * fence lifts, unless the deletion succeeded.
   */
  acceptLateToolResult(threadId: string, executionId: string, result: LateToolResult): void {
    this.assertOpen();
    if (this.holdWhileFenced(threadId, executionId, result)) return;
    const thread = this.thread(threadId);
    const turn = acceptedTerminalTurn(thread.state, threadId, executionId);
    const execution = { threadId, turnId: turn.id, executionId };
    const message = exactTerminalAssistant(thread.state, execution);
    const item = thread.state.items[`toolCall:${result.toolCallId}`];
    if (item?.threadId !== threadId || item.turnId !== turn.id) throw new Error("Late tool result requires its accepted tool call");
    const record = settledLateToolRecord(acceptedToolRecord(item), result, message.id, new Date().toISOString());
    if (!record) return;
    const providerId = thread.state.threads[threadId]?.providerId ?? "server";
    const turnItems = Object.values(thread.state.items).filter((candidate) => candidate.turnId === turn.id);
    const events = [
      ...lateToolResultEvents({ item, record, result, execution, providerId, publicationId: String(thread.publicationSequence + 1) }),
      ...lateToolStepEvents({ turnItems, record, execution, providerId }),
    ];
    this.acceptAuxiliary(thread, `late-tool:${record.id}`, execution, events, "post-terminal");
    thread.publicationSequence += 1;
  }

  /**
   * Threads named by accepted events that match and are not yet in SQLite. A turn's worker can be released while
   * its writes are still queued, so a reader of saved state alone would miss work the provider already started.
   */
  unsavedThreadIds(matches: (event: CanonicalAgentEventDraft) => boolean): string[] {
    const ids = new Set<string>();
    for (const thread of this.threads.values()) {
      for (const batch of thread.owner.recoveryCut().retained) {
        for (const { draft } of batch.events) if (matches(draft)) ids.add(draft.routing.threadId);
      }
    }
    return [...ids];
  }

  /** Resolve once every accepted write for the thread has reached SQLite, releasing its owner slot. */
  async waitForSaved(threadId: string): Promise<void> {
    const thread = this.threads.get(threadId);
    if (!thread) return;
    this.flushLive(thread);
    const saving = thread.owner.savingState();
    if (saving.kind === "failed") throw saving.error;
    if (thread.owner.recoveryCut().retained.length === 0) return;
    await new Promise<void>((resolve, reject) => thread.waiters.add({ resolve, reject }));
  }

  /** Correlate a late hook with its original accepted terminal, even after another turn starts. */
  acceptLateHook(threadId: string, executionId: string, hook: Omit<CreateHookExecutionInput, "messageId">): void {
    this.assertOpen();
    if (!hook.id) throw new Error("Late hook requires its original stable identity");
    const thread = this.thread(threadId);
    this.assertAdmission(thread);
    const turn = acceptedTerminalTurn(thread.state, threadId, executionId);
    const message = exactTerminalAssistant(thread.state, { threadId, turnId: turn.id, executionId });
    const record = HookExecutionRecordSchema().parse({ id: hook.id, message_id: message.id, hook_name: hook.hookName,
      tool_name: hook.toolName, phase: hook.phase, payload: hook.payload, duration_ms: hook.durationMs,
      did_block: hook.didBlock, started_at: hook.startedAt, ended_at: hook.endedAt, sort_order: hook.sortOrder });
    const itemId = `hook:${record.id}`;
    const existing = thread.state.items[itemId];
    if (existing) {
      if (!NodeUtil.isDeepStrictEqual(existing.payload.narrative, { kind: "hook", record })) throw new Error("Late hook identity conflicts with accepted content");
      return;
    }
    const execution = { threadId, turnId: turn.id, executionId };
    const operationId = `late-hook:${record.id}`;
    const providerId = thread.state.threads[threadId]?.providerId ?? "server";
    const publicationId = String(thread.publicationSequence + 1);
    const events: import("./canonical-agent-boundary.js").CanonicalAgentEventDraft[] = [{
      eventId: `${operationId}:record`, routing: { ...execution, itemId }, sourceProviderId: providerId, sourceIdentities: [],
      payload: { type: "item.recorded", item: { id: itemId, threadId, turnId: turn.id, kind: "system", providerIdentities: [],
        payload: { projection: "narrativeRecovery", narrative: { kind: "hook", record } },
        createdAt: record.started_at, updatedAt: record.started_at } },
    }, { eventId: `${operationId}:publication`, routing: execution, sourceProviderId: providerId, sourceIdentities: [],
      payload: { type: "publication.recorded", publicationId, event: { type: "hookCompleted", threadId,
        turnExecutionId: executionId, hookName: hook.hookName, exitCode: 0, durationMs: hook.durationMs ?? 0,
        didBlock: hook.didBlock, persistedMessageId: message.id, persistedHookId: record.id, publicationId } } }];
    this.acceptAuxiliary(thread, operationId, execution, events, "post-terminal");
    thread.publicationSequence += 1;
  }

  /** Delete only after the exact family's in-flight save settles; its unsaved tail is deliberately discarded. */
  async discardThread(threadId: string): Promise<void> {
    this.assertOpen();
    const ownerId = this.ownerThreadId(threadId);
    if (ownerId !== threadId) throw new Error("Delete the owning conversation before discarding its family progress");
    this.deletingThreads.add(threadId);
    const thread = this.threads.get(ownerId);
    if (!thread) return;
    thread.commandPending = true;
    thread.live?.cancelTimer();
    thread.live = undefined;
    for (const waiter of thread.waiters) waiter.reject(new Error("Accepted conversation was deleted"));
    this.rejectSteerSaves(new Error("Accepted conversation was deleted"), threadId);
    thread.waiters.clear();
    await this.saves.discardThread(ownerId);
    this.savingPublisher.flushThread(ownerId);
    thread.owner.discard();
    this.threads.delete(ownerId);
  }

  /** Dispose owner queues for a workspace cascade only when every targeted alias's owner is included. */
  async discardThreads(threadIds: readonly string[]): Promise<void> {
    this.assertOpen();
    const targets = new Set(threadIds);
    const owners = new Set(threadIds.map((id) => this.ownerThreadId(id)));
    for (const owner of owners) {
      if (!targets.has(owner)) throw new Error("Conversation deletion must include its native child's owning conversation");
    }
    for (const id of targets) this.deletingThreads.add(id);
    for (const owner of owners) await this.discardThread(owner);
  }

  /**
   * Release the temporary admission fence after the caller's durable deletion attempt finishes. Late results held
   * by the fence go with a deleted thread; a thread that survives a failed deletion saves them.
   */
  finishThreadDeletion(threadId: string, deleted: boolean): void {
    this.deletingThreads.delete(threadId);
    if (deleted) this.fencedLateResults.delete(threadId);
    else this.admitFencedLateResults(threadId);
  }

  /** Stop admission, then write every accepted save still queued, starting no attempt at or after `attemptsUntil`. */
  async close(options: { readonly attemptsUntil?: number } = {}): Promise<void> {
    for (const thread of this.threads.values()) this.flushLive(thread);
    this.closing = true;
    const error = new Error("Accepted progress is closing before the durable command completed");
    for (const thread of this.threads.values()) {
      thread.commandPending = false;
      for (const waiter of thread.waiters) waiter.reject(error);
      thread.waiters.clear();
    }
    this.rejectSteerSaves(error);
    try {
      await this.saves.close(options);
    } finally {
      this.savingPublisher.close();
    }
  }

  private assertOpen(): void {
    if (this.closing || this.persistence.isClosed) throw new Error("Accepted progress is closed");
  }

  private assertAdmission(thread: ProgressThread): void {
    if (thread.commandPending) throw new Error("Accepted progress is fenced by a durable thread command");
  }

  private holdWhileFenced(threadId: string, executionId: string, result: LateToolResult): boolean {
    if (!this.deletingThreads.has(threadId) && !this.threads.get(threadId)?.commandPending) return false;
    // The provider sends each result once, often because the fencing command closed its session, so a
    // refusal here would leave the call running in storage until the next restart.
    const pending = this.fencedLateResults.get(threadId) ?? [];
    pending.push({ executionId, result });
    this.fencedLateResults.set(threadId, pending);
    return true;
  }

  /** Save the late results the fence held back, now that the thread admits progress again. */
  private admitFencedLateResults(threadId: string): void {
    const pending = this.fencedLateResults.get(threadId);
    if (!pending || this.closing) return;
    this.fencedLateResults.delete(threadId);
    for (const { executionId, result } of pending) {
      try {
        this.acceptLateToolResult(threadId, executionId, result);
      } catch (error) {
        // The result is dropped, so its call stays running in storage until the startup sweep stops it.
        logger.error("Background tool result held by a thread fence could not be saved", { threadId, executionId,
          toolCallId: result.toolCallId, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  private saveThread(threadId: string): ProgressThread {
    const thread = this.threads.get(threadId);
    if (!thread) throw new Error("Accepted save requires its retained owner");
    return thread;
  }

  private thread(threadId: string): ProgressThread {
    if (this.deletingThreads.has(threadId)) throw new Error("Accepted conversation deletion is in progress");
    const existing = this.threads.get(threadId);
    if (existing) return existing;
    this.evictOwners(SOFT_OWNER_LIMIT, ownerIdle);
    this.evictOwners(HARD_OWNER_CEILING, ownerSettled);
    const recovery = this.canonical.recoverThread(threadId, {
      conversationRevision: Number.MAX_SAFE_INTEGER, rosterRevision: Number.MAX_SAFE_INTEGER });
    if (recovery.mode !== "snapshot") throw new Error("Canonical progress seed requires a snapshot");
    const { state, revision } = recovery.snapshot;
    const head = this.canonical.savedProgressPosition(threadId);
    const epoch = head?.epoch.startsWith(`${this.epoch}:`) ? head.epoch : `${this.epoch}:${NodeCrypto.randomUUID()}`;
    const features = { ...this.canonical.loadAcceptedFeatureSeed(threadId), compacting: false };
    const thread: ProgressThread = { owner: this.makeOwner(threadId, epoch, state, revision, head?.epoch === epoch ? head : undefined),
      state, durableState: copyAgentModelState(state), revision, publicationSequence: features.publicationSequence, statuses: new Map(), epoch, features,
      commandPending: false, completingSave: false, messageSequence: nextMessageSequence(state), waiters: new Set(), answeredPlanMessages: new Set(),
      liveReceipts: new LiveReceipts() };
    this.threads.set(threadId, thread);
    return thread;
  }

  /**
   * Make room for a new owner by dropping the oldest owners `evictable` allows until fewer than `limit` remain. A send
   * must never fail on a limit, so when too few owners are evictable the new owner is admitted over it. Owners with
   * an execution leave on release; this sweep bounds the ones nothing releases, such as owners seeded by a durable
   * command that started no turn. Memory for unsaved progress is bounded separately by the shared retention budget.
   */
  private evictOwners(limit: number, evictable: (thread: ProgressThread) => boolean): void {
    for (const [id, thread] of this.threads) {
      if (this.threads.size < limit) return;
      if (!evictable(thread)) continue;
      this.savingPublisher.flushThread(id);
      this.threads.delete(id);
    }
  }

  private makeOwner(threadId: string, epoch: string, state: AgentModelState, revision: CanonicalAgentRevision,
    savedPosition?: AgentProgressPosition): ThreadProgressOwner<AcceptedExecutionWriteIntent, ExecutionAcceptedReceipt> {
    return new ThreadProgressOwner<AcceptedExecutionWriteIntent, ExecutionAcceptedReceipt>({ threadId, epoch, durableRevision: revision.conversationRevision,
      limits: LOCAL_LIMITS, sharedBudget: this.budget,
      acceptedSequenceByExecution: new Map(Object.entries(state.lastAcceptedSequenceByExecution)), savedPosition });
  }

  private recoverSaved(threadId: string, cursor?: RendererProgressCursor): CanonicalAgentProgressRecovery {
    const durable = this.canonical.recoverThread(threadId, {
      conversationRevision: Number.MAX_SAFE_INTEGER, rosterRevision: Number.MAX_SAFE_INTEGER });
    const head = this.canonical.savedProgressPosition(threadId);
    const sameRuntime = head?.epoch.startsWith(`${this.epoch}:`);
    const epoch = sameRuntime && head ? head.epoch : `${this.epoch}:saved:${threadId}`;
    const through = sameRuntime && head ? head.sequence : 0;
    return { phase: "recovery", threadId, epoch, acceptedThrough: through, savedThrough: through,
      durable, retained: [], loss: this.lostProgress(threadId, cursor) ? "runtime-restarted" : "none" };
  }

  private lostProgress(threadId: string, cursor?: RendererProgressCursor): boolean {
    if (!cursor || cursor.epoch.startsWith(`${this.epoch}:`) || cursor.sequence === 0) return false;
    const head = this.canonical.savedProgressHead(threadId, cursor.epoch);
    const savedThrough = head?.sequence ?? 0;
    if (savedThrough < cursor.sequence) return true;
    // Live text is never accepted, so its checkpoint is the first event after the cursor. With nothing saved past
    // the cursor, the text was lost only if the turn it belongs to was still running when the server died.
    return cursor.liveShown === true && savedThrough === cursor.sequence && this.endedByRestart(head?.latestStartedTurnId);
  }

  private endedByRestart(turnId: string | null | undefined): boolean {
    const turn = turnId ? this.canonical.loadTurn(turnId) : null;
    return turn?.ending?.outcome === "interrupted" && turn.ending.cause === "app_closed";
  }

  private publishAccepted(batch: AcceptedProgressBatch<AcceptedExecutionWriteIntent>): void {
    const events = acceptedEnvelopes(batch);
    for (let offset = 0; offset < events.length; offset += 256) {
      const page = events.slice(offset, offset + 256);
      try {
        this.publishFamily({ phase: "accepted", threadId: batch.execution.threadId, epoch: batch.through.epoch,
          from: batch.predecessor.sequence + offset, through: batch.predecessor.sequence + offset + page.length, events: page });
      } catch (error) {
        logger.warn("Accepted progress publication failed", { threadId: batch.execution.threadId,
          executionId: batch.execution.executionId, errorType: error instanceof Error ? error.name : "unknown" });
      }
    }
  }

  /** `replacing` saves the same events with the rejected contents left out; earlier pages replay their receipts. */
  private async save(batch: AcceptedProgressBatch<AcceptedExecutionWriteIntent>, replacing?: Error): Promise<SavedProgressReceipt> {
    const events = acceptedEnvelopes(batch);
    const thread = this.saveThread(batch.execution.threadId);
    const replaced = replacing ? this.replacement(batch, replacing) : undefined;
    let last: CanonicalAcceptedWriteReceipt | undefined;
    const receipts: CanonicalAcceptedWriteReceipt[] = [];
    for (let offset = 0; offset < events.length; offset += 256) {
      const page = events.slice(offset, offset + 256);
      const final = offset + page.length === events.length;
      const pageOperationId = events.length <= 256 ? batch.operationId : `${batch.operationId}:page:${offset / 256}`;
      last = await this.writer.appendAccepted(final && replaced ? replacedOperationId(pageOperationId) : pageOperationId,
        { execution: batch.execution, phase: final ? batch.write.phase : "running",
          nativeCursor: batch.write.nativeCursor, contentHash: batch.contentHash,
          predecessor: { epoch: batch.through.epoch, sequence: batch.predecessor.sequence + offset },
          through: { epoch: batch.through.epoch, sequence: batch.predecessor.sequence + offset + page.length },
          baseRevision: thread.revision.conversationRevision, events: page,
          ...(final && replaced ? { ...replacementFields(batch.write, replaced.reason), replaced } : compatibilityFields(batch.write, final)),
        });
      receipts.push(last);
    }
    if (!last) throw new Error("Accepted progress has no storage page");
    this.pendingSaved = receipts;
    return { ...last.receipt, operationId: batch.operationId, predecessor: batch.predecessor, through: batch.through };
  }

  private replacement(batch: AcceptedProgressBatch<AcceptedExecutionWriteIntent>, rejection: Error): { reason: string } {
    logger.warn("Accepted progress contents were rejected; saving their replacement", { threadId: batch.execution.threadId,
      executionId: batch.execution.executionId, operationId: batch.operationId, error: describeSaveFailure(rejection) });
    return { reason: contentRejectionReason(rejection) };
  }

  private async saved(batch: AcceptedProgressBatch<AcceptedExecutionWriteIntent>, receipt: SavedProgressReceipt): Promise<void> {
    const thread = this.saveThread(batch.execution.threadId);
    thread.completingSave = true;
    const applied: AppliedOwnedBatch[] = [];
    const undoApplied = () => { for (const page of applied.reverse()) page.rollback(); };
    for (const saved of this.pendingSaved) {
      const reduced = applyOwnedAgentEventBatch(thread.durableState, saved.events);
      if (reduced.outcome !== "applied") {
        undoApplied();
        throw new Error("Saved progress cannot reduce its acknowledged prefix");
      }
      clearOwnedEventIds(thread.durableState);
      applied.push(reduced);
    }
    if (!thread.owner.acknowledge(receipt)) {
      undoApplied();
      throw new Error("Saved receipt does not match the accepted owner prefix");
    }
    for (const saved of this.pendingSaved) {
      thread.revision = saved.revision;
      this.publishFamily({ phase: "saved", threadId: batch.execution.threadId, epoch: thread.epoch,
        through: saved.receipt.through.sequence, revision: saved.revision, events: [...saved.events] });
      notifyCommittedCanonicalEvents(saved.events);
    }
    const completed = this.pendingSaved;
    this.pendingSaved = [];
    if (receipt.replaced) this.recordContentReplaced(thread, batch, receipt.replaced.reason);
    this.publishSaving(batch.execution.threadId);
    this.settleSteerSave(batch.operationId);
    this.publishSavedTerminal(batch);
    if (thread.owner.recoveryCut().retained.length === 0) {
      for (const waiter of thread.waiters) waiter.resolve();
      thread.waiters.clear();
    }
    await this.projectSavedPlans(batch);
    await this.recordSavedCoverage(batch);
    await this.retireSavedReceipts(batch, completed, thread);
    thread.completingSave = false;
    this.releaseSavedThread(batch.execution.threadId, thread);
  }

  /**
   * Drop the thread's owner once everything it accepted is saved and no other execution is live on it. The owner may
   * have no head for this execution at all: a start whose begin publication never arrived leaves it headless, and
   * nothing else would release it.
   */
  releaseExecution(execution: ExecutionIdentity, lease: ExecutionLease): void {
    const thread = this.threads.get(execution.threadId);
    if (!thread) return;
    const head = thread.head;
    if (head && sameExecution(head.execution, execution) && sameLease(head.lease, lease)) {
      thread.releasedExecutionId = execution.executionId;
    }
    this.releaseSavedThread(execution.threadId, thread);
  }

  private releaseSavedThread(threadId: string, thread: ProgressThread): void {
    if (this.threads.get(threadId) !== thread || !ownerIdle(thread)) return;
    this.savingPublisher.flushThread(threadId);
    this.threads.delete(threadId);
  }

  /**
   * Record which operation lost contents, ahead of any waiting durable command, so the saved history says so.
   * A closing runtime has stopped its writer; recovery after restart reports that progress as lost instead.
   */
  private recordContentReplaced(thread: ProgressThread, batch: AcceptedProgressBatch<AcceptedExecutionWriteIntent>, reason: string): void {
    diag.emit("progress.content-replaced", { th: batch.execution.threadId }, () => ({
      turn: batch.execution.turnId, execution: batch.execution.executionId, operation: batch.operationId, reason: reason.slice(0, 200) }));
    if (this.closing) return;
    const operationId = `${batch.operationId}:content-replaced`;
    this.admitControl(thread, operationId, batch.execution, [{ eventId: operationId, routing: batch.execution,
      sourceProviderId: thread.state.threads[batch.execution.threadId]?.providerId ?? "server", sourceIdentities: [],
      payload: { type: "ingest.content-replaced", operationId: batch.operationId, reason } }],
    batch.write.phase, batch.write.nativeCursor);
  }

  /** Accepted finishes release no committed receipt, so the save acknowledgement is their only persisted signal. */
  private publishSavedTerminal(batch: AcceptedProgressBatch<AcceptedExecutionWriteIntent>): void {
    if (batch.write.kind !== "execution" || !batch.write.terminal) return;
    try {
      publishTurnPersisted(batch.execution, batch.write.terminal);
    } catch (error) {
      logger.warn("Saved terminal publication failed", { threadId: batch.execution.threadId,
        executionId: batch.execution.executionId, errorType: error instanceof Error ? error.name : "unknown" });
    }
  }

  /** A saved completion proves its session saw the turn's reply; this runs after the other post-save effects. */
  private async recordSavedCoverage(batch: AcceptedProgressBatch<AcceptedExecutionWriteIntent>): Promise<void> {
    if (batch.write.kind !== "execution" || !batch.write.terminal) return;
    await this.completedTurns?.record(coverageOf(batch.execution.threadId, batch.write.terminal));
  }

  private async projectSavedPlans(batch: AcceptedProgressBatch<AcceptedExecutionWriteIntent>): Promise<void> {
    if (changesPlanPhase(batch.write)) this.onPlanPhaseChanged?.(batch.execution.threadId);
    if (!batch.write.features?.planRecords?.length) return;
    this.reloadPlans(batch.execution.threadId);
    broadcast("plan.commentsChanged", { threadId: batch.execution.threadId,
      upserted: this.canonical.loadAcceptedFeatureSeed(batch.execution.threadId).comments, deletedIds: [] });
    await this.planFiles?.writeAfterCommit(batch.execution.threadId);
  }

  private async retireSavedReceipts(batch: AcceptedProgressBatch<AcceptedExecutionWriteIntent>,
    receipts: readonly CanonicalAcceptedWriteReceipt[], thread: ProgressThread): Promise<void> {
    for (const saved of receipts) {
      try {
        this.writer.enqueueAcknowledgement(batch.execution.executionId, saved.receipt.operationId);
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error("Saved receipt cleanup failed", { cause });
        logger.error("Accepted progress saved receipt cleanup failed", { threadId: batch.execution.threadId,
          operationId: saved.receipt.operationId, error: describeSaveFailure(error),
          pendingAcknowledgements: this.writer.pendingAcknowledgementCount });
        if (error instanceof CanonicalWriterAcknowledgementCapacity) {
          try { await this.stopFailedOwner(thread, error); }
          catch (stopError) { logger.error("Accepted progress receipt cleanup could not stop its active owner", {
            threadId: batch.execution.threadId, error: describeSaveFailure(stopError instanceof Error ? stopError : new Error(String(stopError))) }); }
        }
      }
    }
  }

  private async failed(batch: AcceptedProgressBatch<AcceptedExecutionWriteIntent>, failure: ProgressSaveFailure,
    source: "storage" | "receipt" = "storage"): Promise<void> {
    const thread = this.saveThread(batch.execution.threadId);
    thread.owner.recordFailure(failure);
    if (failure.exhausted) {
      this.settleSteerSave(batch.operationId, failure.error);
      if (source === "storage") this.startUnsavedTurnExit(thread, batch, failure.error);
      else {
        thread.commandPending = false;
        this.rejectWaiters(thread, batch.execution.threadId, failure.error);
        this.admitFencedLateResults(batch.execution.threadId);
      }
    }
    logger.error(source === "receipt" ? "Accepted progress receipt processing failed" : "Accepted progress save failed", { threadId: batch.execution.threadId,
      executionId: batch.execution.executionId, operationId: batch.operationId, error: describeSaveFailure(failure.error),
      exhausted: failure.exhausted, queue: this.depth() });
    diag.emit("progress.save-failed", { th: batch.execution.threadId }, () => ({
      turn: batch.execution.turnId,
      execution: batch.execution.executionId,
      source,
      error: failure.error.message.slice(0, 200),
      exhausted: failure.exhausted,
      events: batch.events.length,
      types: [...new Set(batch.events.map((event) => event.draft.payload.type))].slice(0, 8),
    }));
    this.publishSaving(batch.execution.threadId);
    // Invalid receipt application invalidates execution ownership; a storage failure takes the unsaved-turn exit.
    if (failure.exhausted && source === "receipt") await this.stopFailedOwner(thread, failure.error);
  }

  private rejectWaiters(thread: ProgressThread, threadId: string, error: Error): void {
    if (thread.waiters.size > 0) {
      const blocked = this.saveBlocked(threadId, error);
      for (const waiter of thread.waiters) waiter.reject(blocked);
    }
    thread.waiters.clear();
  }

  /** The exit runs outside this failure callback because it waits for the in-flight write reporting the failure. */
  private startUnsavedTurnExit(thread: ProgressThread, batch: AcceptedProgressBatch<AcceptedExecutionWriteIntent>, error: Error): void {
    if (thread.exit) return;
    const threadId = batch.execution.threadId;
    let markAttempted!: () => void;
    const firstAttempt = new Promise<void>((resolve) => { markAttempted = resolve; });
    const execution = headWithDroppedOutput(thread) ?? batch.execution;
    const stop = thread.stopIntent?.executionId === execution.executionId ? thread.stopIntent.stop : undefined;
    const exit: UnsavedTurnExit = { execution, error, ...(stop ? { stop } : {}), firstAttempt, markAttempted };
    thread.exit = exit;
    thread.commandPending = true;
    this.rejectWaiters(thread, threadId, error);
    this.rejectSteerSaves(this.saveBlocked(threadId, error), threadId);
    void this.persistence.run(Effect.uninterruptible(Effect.promise(() =>
      this.endUnsavedTurn(threadId, thread, exit).catch((failure: unknown) => logger.error("Unsaved turn exit failed", {
        threadId, executionId: exit.execution.executionId, error: describeSaveFailure(failure instanceof Error ? failure : new Error(String(failure))) })))));
  }

  /** The ending goes straight to the writer, because the accepted queue it would otherwise join is the one that failed. */
  private async endUnsavedTurn(threadId: string, thread: ProgressThread, exit: UnsavedTurnExit): Promise<void> {
    let ending: UnsavedTurnEnding | undefined;
    try {
      await this.saves.discardThread(threadId);
      thread.live?.cancelTimer();
      thread.live = undefined;
      thread.owner.discard();
      ending = await this.writeUnsavedEnding(threadId, thread, exit);
    } finally {
      exit.markAttempted();
      this.finishUnsavedTurnExit(threadId, thread, exit, ending?.reloaded === true);
    }
    if (!ending) return;
    await this.onUnsavedTurnEnded?.(exit.execution, ending.lease, ending.receipt, ending.outcome);
  }

  /**
   * Retry until the ending is settled or its turn no longer runs in storage. Each attempt rereads the writer's lease,
   * so a conflict from a lease the writer no longer holds is retried with the one it checks.
   */
  private async writeUnsavedEnding(threadId: string, thread: ProgressThread,
    exit: UnsavedTurnExit): Promise<UnsavedTurnEnding | undefined> {
    if (!this.canRetryUnsavedEnding(threadId, thread)) return undefined;
    // Stopped before any storage read, so a failing read cannot keep the agent running.
    await this.stopExitAgent(threadId, exit);
    for (let delayMs = UNSAVED_ENDING_FIRST_RETRY_MS; ; delayMs = Math.min(delayMs * 2, UNSAVED_ENDING_MAX_RETRY_MS)) {
      if (!this.canRetryUnsavedEnding(threadId, thread)) return undefined;
      try {
        const lease = this.owedEndingLease(exit);
        if (!lease) {
          logger.warn("Unsaved progress belongs to no running turn; dropped it without an ending", { threadId,
            executionId: exit.execution.executionId });
          return undefined;
        }
        const ending = await this.attemptUnsavedEnding(threadId, exit, lease, delayMs);
        if (ending) return ending;
      } catch (error) {
        logger.warn("Unsaved turn ending could not be saved; retrying", { threadId, executionId: exit.execution.executionId,
          retryInMs: delayMs, error: describeSaveFailure(error instanceof Error ? error : new Error(String(error))) });
      }
      exit.markAttempted();
      await this.persistence.wait(delayMs);
    }
  }

  private canRetryUnsavedEnding(threadId: string, thread: ProgressThread): boolean {
    return !this.closing && !this.persistence.isClosed && this.threads.get(threadId) === thread;
  }

  /** The stop only reaches an agent still running the exit's execution, so an exit for an ended turn stops nothing. */
  private async stopExitAgent(threadId: string, exit: UnsavedTurnExit): Promise<void> {
    await this.stopUnsavedAgent?.(exit.execution).catch((error: unknown) => logger.warn("Unsaved turn agent stop failed", {
      threadId, error: error instanceof Error ? error.message : String(error) }));
  }

  /** Undefined when the writer refused the ending while its turn still runs, so the caller retries. */
  private async attemptUnsavedEnding(threadId: string, exit: UnsavedTurnExit, lease: ExecutionLease,
    retryInMs: number): Promise<UnsavedTurnEnding | undefined> {
    const { execution, stop } = exit;
    let reloaded = true;
    // A throwing publication would turn this committed ending into a rejected write, and the retry would then find
    // the turn already ended and never release its worker.
    const observeEnding = (events: readonly CanonicalAgentEventEnvelope[]) => {
      try {
        this.observeCommitted(events);
      } catch (error) {
        reloaded = false;
        logger.error("Unsaved turn ending was saved but its thread could not be reloaded", { threadId,
          executionId: execution.executionId, error: describeSaveFailure(error instanceof Error ? error : new Error(String(error))) });
      }
    };
    const receipt = await this.writer.interruptWorkerLoss({ execution, lease,
      reason: stop ? "Stopped while Mcode could not save the turn's output." : "Mcode could not save the turn's output.",
      recoveryIncidentId: workerLossIncidentId({ execution, lease }),
      unsavedOutput: stop ? { stop } : {} }, observeEnding);
    if (receipt.kind === "committed") return { lease, receipt, outcome: stop ? "cancelled" : "interrupted", reloaded };
    if (receipt.kind === "conflict" && receipt.recoveryState) {
      logger.warn("Unsaved turn ending was not written", { threadId, executionId: execution.executionId,
        recoveryState: receipt.recoveryState });
      const outcome = receipt.recoveryState === "already-terminal" ? this.terminalOutcome(threadId, execution) : "interrupted";
      return { lease, receipt, outcome, reloaded: false };
    }
    logger.warn("Unsaved turn ending was refused while its turn is still running; retrying", { threadId,
      executionId: execution.executionId, receipt: receipt.kind, retryInMs });
    return undefined;
  }

  /** An unreadable status still settles the exit, because its worker must be released either way. */
  private terminalOutcome(threadId: string, execution: ExecutionIdentity): UnsavedTurnOutcome {
    try {
      return this.canonical.loadTurnByExecution(execution.executionId)?.status === "Cancelled" ? "cancelled" : "interrupted";
    } catch (error) {
      logger.warn("Unsaved turn's saved outcome could not be read; labelling it interrupted", { threadId,
        executionId: execution.executionId, error: describeSaveFailure(error instanceof Error ? error : new Error(String(error))) });
      return "interrupted";
    }
  }

  /** The writer's lease for the exit's execution while its turn is still Running in storage, so its ending is owed. */
  private owedEndingLease(exit: UnsavedTurnExit): ExecutionLease | undefined {
    if (this.canonical.loadTurnByExecution(exit.execution.executionId)?.status !== "Running") return undefined;
    return this.canonical.loadExecutionLease(exit.execution.executionId) ?? undefined;
  }

  private finishUnsavedTurnExit(threadId: string, thread: ProgressThread, exit: UnsavedTurnExit, reloaded: boolean): void {
    if (thread.exit !== exit) return;
    const current = !this.closing && this.threads.get(threadId) === thread;
    try {
      if (current && !reloaded) this.reloadFromStorage(threadId, thread, []);
    } catch (error) {
      // The next durable command reloads the thread from storage again, so admitting it is the way to recover.
      logger.error("Unsaved turn exit could not reload its thread", { threadId,
        error: describeSaveFailure(error instanceof Error ? error : new Error(String(error))) });
    } finally {
      thread.exit = undefined;
      thread.commandPending = false;
    }
    if (!current) return;
    this.publishSaving(threadId);
    // The exit stops the agent first, and a stopped Claude session settles its background calls while this fence holds.
    this.admitFencedLateResults(threadId);
  }

  private saveBlocked(threadId: string, error: Error): ThreadSaveBlockedError {
    const thread = this.saveThread(threadId);
    const cut = thread.owner.recoveryCut();
    logger.warn("Turn command refused: an earlier save of the thread failed", { threadId,
      pendingBatches: cut.retained.length, error: describeSaveFailure(error) });
    return new ThreadSaveBlockedError(error);
  }

  private async stopFailedOwner(thread: ProgressThread, error: Error): Promise<void> {
    const active = thread.head?.execution;
    if (active && thread.state.turns[active.turnId]?.status === "Running") await this.onPermanentFailure?.(active, error);
  }

  private publishSaving(threadId: string): void {
    const thread = this.saveThread(threadId);
    const cut = thread.owner.recoveryCut();
    const executions = new Set([...thread.statuses.keys(), ...cut.retained.map((batch) => batch.execution.executionId)]);
    for (const executionId of executions) {
      const status = this.savingStatus(threadId, executionId, thread);
      thread.statuses.set(executionId, status);
      this.savingPublisher.publish(status, this.familyTargets(threadId, thread));
      if (status.mode === "durable") thread.statuses.delete(executionId);
    }
  }

  private savingStatus(threadId: string, executionId: string, thread: ProgressThread): TurnSavingStatus {
    const cut = thread.owner.recoveryCut();
    const batches = cut.retained.filter((batch) => batch.execution.executionId === executionId);
    if (batches.length === 0) return { threadId, executionId, mode: "durable" };
    const common = { threadId, executionId, accepted: cut.accepted, saved: cut.saved,
      pendingEvents: batches.reduce((sum, batch) => sum + batch.events.length, 0),
      pendingBytes: batches.reduce((sum, batch) => sum + batch.byteLength, 0),
      oldestPendingAt: batches[0]?.events[0]?.acceptedAt ?? new Date().toISOString() };
    const failure = thread.owner.savingState();
    if (failure.kind !== "failed" && failure.kind !== "delayed") return { ...common, mode: "saving" };
    return { ...common, mode: failure.kind === "failed" ? "saving-failed" : "save-retrying",
      failure: { kind: classifySaveFailure(failure.error) === "transient" ? "transient" : "permanent",
        name: failure.error.name.slice(0, 128), message: failure.error.message.slice(0, 2_000) } };
  }

  private ownerThreadId(threadId: string, hint?: string): string {
    if (this.threads.has(threadId)) return threadId;
    for (const [ownerId, thread] of this.threads) if (inAcceptedFamily(thread.state, threadId, ownerId)) return ownerId;
    return this.savedOwnerThreadId(threadId, hint);
  }

  private savedOwnerThreadId(threadId: string, hint?: string): string {
    const saved = this.canonical.loadThread(threadId);
    const ownerId = saved?.owningParentThreadId ?? saved?.parentThreadId;
    if (ownerId) {
      if (hint && hint !== ownerId) throw new Error("Recovered child owner conflicts with its saved lineage");
      return ownerId;
    }
    if (!saved && hint && this.canonical.loadThread(hint)) return hint;
    return threadId;
  }

  private familyTargets(ownerId: string, thread: ProgressThread): string[] {
    return [...subscribedThreadIds()].filter((id) => id !== ownerId && !this.threads.has(id)
      && inAcceptedFamily(thread.state, id, ownerId));
  }

  private publishFamily(frame: CanonicalAgentProgressFrame): void {
    const thread = this.threads.get(frame.threadId);
    if (thread) {
      const activityChanged = frame.phase === "accepted" && frame.events.some(observesChildActivity);
      for (const member of Object.values(thread.state.threads)) {
        this.rosterChangeListener?.(member.id, member.rosterRevision, activityChanged && member.id === frame.threadId);
      }
    }
    broadcast("agent.canonical", frame);
    const childIds = thread ? this.familyTargets(frame.threadId, thread) : [];
    diag.emit("push.canonical", { th: frame.threadId }, () => describeCanonicalPush(frame, childIds.length));
    if (!thread) return;
    for (const childId of childIds) {
      broadcast("agent.canonical", { ...frame, threadId: childId, ownerThreadId: frame.threadId });
    }
  }
}

/** A child piece the owner can show live, with the collaboration candidate that holds its latest record. */
function liveChild(thread: ProgressThread, operation: ExecutionSemanticOperation, providerStartedAt: string | null | undefined,
  collaboration: ReturnType<typeof prepareAcceptedCollaboration>, features: ReturnType<typeof prepareAcceptedFeatureObservations>,
): { readonly candidate: AcceptedCodexCollaboration; readonly text: LiveChildText } | undefined {
  const { candidate } = collaboration;
  const text = candidate && liveChildText({ operation, providerStartedAt, observations: collaboration.events,
    preparedEvents: features.events.length, publications: features.publications,
    previous: (itemId) => thread.live?.children.get(itemId)?.item ?? thread.state.items[itemId] });
  return candidate && text ? { candidate, text } : undefined;
}

function liveParentEvents(thread: ProgressThread, operation: ExecutionSemanticOperation) {
  const { modelThread, turn } = admittedModel(thread, operation.execution, "Live checkpoint lost its admitted turn");
  return prepareAcceptedParentEvents({ operation, thread: modelThread, turn, items: thread.state.items,
    publicationIds: [], messageSequence: thread.messageSequence, acceptedAt: new Date().toISOString() }).events;
}

function appendedText(operation: ExecutionSemanticOperation | undefined): CanonicalAcceptedWriteInput["assistantTextCheckpoint"] {
  return operation?.mutation.kind === "live-event" && operation.mutation.text.kind === "append"
    ? [...operation.mutation.text.inputs] : undefined;
}

function describeCanonicalPush(frame: CanonicalAgentProgressFrame, children: number) {
  if (frame.phase === "live") return { phase: frame.phase, after: frame.after, events: frame.events.length, children };
  if (frame.phase === "recovery") {
    return {
      phase: frame.phase,
      acceptedThrough: frame.acceptedThrough,
      savedThrough: frame.savedThrough,
      events: frame.retained.length,
      children,
    };
  }
  const from = frame.phase === "accepted" ? frame.from : undefined;
  return { phase: frame.phase, from, through: frame.through, events: frame.events.length, children };
}

function structuralFrameLiveEvents(operation: ExecutionSemanticOperation,
  publications: NonNullable<ExecutionSemanticOperation["livePublication"]>): AgentEvent[] {
  const mutation = operation.mutation;
  if (mutation.kind !== "append-events" || !mutation.parentLive || !mutation.events.some((event) => event.delivery === "live")) return [];
  return publications.map(({ event }) => event).filter((event) => agentEventDelivery(event) === "live");
}

function changesPlanPhase(write: AcceptedExecutionWriteIntent): boolean {
  if (write.kind === "plan-answer") return true;
  if (write.kind !== "execution") return false;
  if (write.terminal || write.features?.planRecords?.length) return true;
  const mutation = write.operation.mutation;
  if (mutation.kind === "live-event") return Boolean(mutation.planQuestions);
  if (mutation.kind === "append-events") return Boolean(mutation.parentLive?.planQuestions);
  return false;
}

function inAcceptedFamily(state: AgentModelState, threadId: string, ownerId: string): boolean {
  const seen = new Set<string>();
  let id: string | undefined = threadId;
  while (id && !seen.has(id)) {
    if (id === ownerId) return state.threads[id] !== undefined;
    seen.add(id);
    id = state.threads[id]?.parentThreadId;
  }
  return false;
}

function acceptedEnvelopes<WriteIntent>(batch: AcceptedProgressBatch<WriteIntent>): AcceptedCanonicalAgentEventEnvelope[] {
  return batch.events.map(({ draft, acceptedSequence, position, acceptedAt }) => {
    const { delivery: _delivery, ...event } = draft;
    return AcceptedCanonicalAgentEventEnvelopeSchema.parse({ ...event, acceptedSequence,
      progressPosition: position, serverTimestamps: { acceptedAt } });
  });
}

/**
 * Admit through the owner while applying the batch to the thread's owned accepted state during validation.
 * The owner can still refuse after validation (retention), so any outcome but "accepted" undoes the batch.
 */
function acceptIntoOwnedState(thread: ProgressThread, input: Parameters<AcceptedOwner["accept"]>[0],
  replay?: Parameters<AcceptedOwner["accept"]>[2], admissible: () => boolean = () => true): ReturnType<AcceptedOwner["accept"]> {
  const applied: { batch?: AppliedOwnedBatch } = {};
  let admission: ReturnType<AcceptedOwner["accept"]>;
  try {
    admission = thread.owner.accept(input, (batch) => {
      if (!admissible()) return false;
      const reduction = applyOwnedAgentEventBatch(thread.state, acceptedEnvelopes(batch));
      if (reduction.outcome !== "applied") return false;
      applied.batch = reduction;
      return true;
    }, replay);
  } catch (error) {
    applied.batch?.rollback();
    throw error;
  }
  if (admission.kind === "accepted") clearOwnedEventIds(thread.state);
  else applied.batch?.rollback();
  return admission;
}

function admittedModel(thread: ProgressThread, execution: ExecutionIdentity, missing: string) {
  const modelThread = thread.state.threads[execution.threadId];
  const turn = thread.state.turns[execution.turnId];
  if (!modelThread || !turn) throw new Error(missing);
  return { modelThread, turn };
}

function nextMessageSequence(state: AgentModelState): number {
  let sequence = 0;
  for (const item of Object.values(state.items)) {
    const message = item.payload.message;
    if (item.payload.projection === "message" && typeof message === "object" && message !== null
      && "sequence" in message && typeof message.sequence === "number") sequence = Math.max(sequence, message.sequence);
  }
  return sequence + 1;
}

function isTerminal(operation: ExecutionSemanticOperation): operation is ExecutionSemanticOperation & {
  mutation: Extract<ExecutionSemanticOperation["mutation"], { kind: "finish-live-event" }>
} { return operation.mutation.kind === "finish-live-event"; }

function isControl(operation: ExecutionSemanticOperation): boolean {
  return isTerminal(operation) || !["append-events", "live-event", "narrative-delta"].includes(operation.mutation.kind);
}

function compatibilityFields(write: AcceptedExecutionWriteIntent, final: boolean):
  Pick<CanonicalAcceptedWriteInput, "compatibility" | "terminalOutcome" | "planAnswer" | "steerMessage" | "features" | "assistantTextCheckpoint"> {
  if (!final) return {};
  if (write.kind === "control") return { features: write.features, assistantTextCheckpoint: write.assistantTextCheckpoint };
  if (write.kind === "steer") return { steerMessage: write.message };
  if (write.kind === "plan-answer") return { planAnswer: write.assistant };
  const operation = write.operation;
  const compatibility = { ...operation, afterOrdinal: write.afterOrdinal };
  return isTerminal(operation) ? { compatibility, terminalOutcome: operation.mutation.outcome, features: write.features }
    : { compatibility, features: write.features };
}

/** Keep the ordinal and, for a finish, the turn end; drop the publication, narrative, features, and messages. */
function replacementFields(write: AcceptedExecutionWriteIntent, reason: string):
  Pick<CanonicalAcceptedWriteInput, "compatibility" | "terminalOutcome" | "assistantTextCheckpoint"> {
  if (write.kind === "control") return { assistantTextCheckpoint: write.assistantTextCheckpoint };
  if (write.kind !== "execution") return {};
  const { operationId, execution, lease, ordinal, mutation } = write.operation;
  const finish = mutation.kind === "finish-live-event" ? { outcome: mutation.outcome, input: mutation.input,
    projection: { ...mutation.projection, narrative: [] } } : undefined;
  const compatibility: ContentReplacedOperation & { readonly afterOrdinal: number } = { operationId, execution, lease, ordinal,
    afterOrdinal: write.afterOrdinal, mutation: { kind: "content-replaced", reason,
    ...(mutation.kind === "post-terminal-event" ? { postTerminal: true as const } : {}), ...(finish ? { finish } : {}) } };
  return finish ? { compatibility, terminalOutcome: finish.outcome } : { compatibility };
}

function acceptedTerminalPersistence(operation: ExecutionSemanticOperation, message?: Message):
  ExecutionTerminalPersistenceReceipt | undefined {
  const mutation = operation.mutation;
  if (mutation.kind !== "finish-live-event") return undefined;
  const fileEvidence = mutation.input.fileEvidence;
  return { providerId: mutation.input.providerId, sessionId: admittedSessionId(mutation.input.providerId, mutation.input.providerIdentities),
    messageSequence: message?.sequence ?? null,
    messageId: message?.id ?? null, settledMessage: message ? { id: message.id, sequence: message.sequence } : null,
    outcome: mutation.outcome, toolCallCount: mutation.projection.narrative.filter((item) => item.kind === "toolCall").length,
    filesChanged: [...fileEvidence?.filesChanged ?? []], ...(fileEvidence ? { fileEffects: fileEvidence.fileEffects } : {}) };
}

function featureWriteMetadata(features: AcceptedFeatureObservations): AcceptedFeatureWriteMetadata {
  return { threadPatch: features.threadPatch, planRecords: features.planRecords, nativePlanFile: features.nativePlanFile,
    expiredNoticeMessageIds: features.expiredNoticeMessageIds,
    ...(Object.hasOwn(features, "noticeSessionId") ? { noticeSession: { sessionId: features.noticeSessionId ?? null } } : {}) };
}

const acceptedTaskSchema = z.object({ id: z.string().max(256).optional(), content: z.string().min(1).max(16 * 1024),
  status: z.enum(["pending", "in_progress", "completed", "cancelled"]), activeForm: z.string().max(4096).optional(),
  group: z.string().max(128).optional() }).strict();

function storedTaskFromAccepted(value: unknown): StoredTask { return acceptedTaskSchema.parse(value); }

function auxiliaryExecution(thread: ProgressThread, threadId: string):
  { execution: ExecutionIdentity; phase: string; nativeCursor: unknown | null } {
  if (thread.head) return { execution: thread.head.execution, phase: thread.head.phase, nativeCursor: thread.head.nativeCursor };
  return { execution: { threadId, turnId: "", executionId: syntheticThreadExecutionId(threadId) }, phase: "synthesized", nativeCursor: null };
}

function acceptedTerminalTurn(state: AgentModelState, threadId: string, executionId: string) {
  const turn = Object.values(state.turns).find((value) => value.threadId === threadId && value.executionId === executionId);
  if (!turn || turn.status === "Running" || turn.status === "Pending") throw new Error("Late narrative requires its exact accepted terminal turn");
  return turn;
}

function exactTerminalAssistant(state: AgentModelState, execution: ExecutionIdentity): Message {
  for (const item of Object.values(state.items)) {
    if (item.threadId !== execution.threadId || item.turnId !== execution.turnId || item.payload.projection !== "message") continue;
    const parsed = MessageSchema().safeParse(item.payload.message);
    if (parsed.success && parsed.data.role === "assistant" && parsed.data.outcomeExecutionId === execution.executionId) return parsed.data;
  }
  throw new Error("Late narrative terminal has no assistant message");
}

function observedControlChange(change: import("./accepted-codex-collaboration.js").AcceptedCollaborationChange): CollaborationObservationChange {
  if (change.kind === "diagnostic") {
    throw new Error("Accepted child Stop prepared an unrelated observation");
  }
  return change;
}

function nativeIdentityValue(identities: readonly import("@mcode/contracts/compat/agent-model").ProviderIdentity[], providerId: string,
  scope: "thread" | "turn"): string | null {
  return identities.find((identity) => identity.providerId === providerId && identity.scope === scope
    && identity.provenance === "native")?.value ?? null;
}

function acceptedChildPublicationOwners(collaboration: ReturnType<typeof prepareAcceptedCollaboration>): readonly AcceptedChildPublicationOwner[] {
  const candidate = collaboration.candidate;
  if (!candidate) return [];
  return (collaboration.operation.livePublication ?? []).flatMap(({ event }) => {
    const thread = candidate.loadThread(event.threadId);
    const turn = event.turnExecutionId ? candidate.loadTurnByExecution(event.turnExecutionId) : null;
    return thread?.parentThreadId && turn ? [{ thread, turn }] : [];
  });
}

function prependObservationEvents(events: import("./canonical-agent-boundary.js").CanonicalAgentEventDraft[],
  observation: readonly import("./canonical-agent-boundary.js").CanonicalAgentEventDraft[]): void {
  const publicationStart = events.findIndex((event) => event.payload.type === "publication.recorded");
  events.splice(publicationStart < 0 ? events.length : publicationStart, 0, ...observation);
}

function operationInputHash(operation: ExecutionSemanticOperation): string {
  const hash = NodeCrypto.createHash("sha256");
  if (operation.mutation.kind !== "finish-live-event") return hash.update(JSON.stringify(operation)).digest("hex");
  const { narrative, ...projection } = operation.mutation.projection;
  hash.update(JSON.stringify({ ...operation, mutation: { ...operation.mutation, projection } }));
  // Fingerprint the full producer intent without retaining or allocating a second history-sized string.
  hash.update(`:narrative:${narrative.length}:[`);
  for (const item of narrative) hash.update(JSON.stringify(item)).update(",");
  return hash.update("]").digest("hex");
}

/** Dropped rather than refused, because refusing would fail the agent's delivery for a turn already ending. */
function droppedReceipt(thread: ProgressThread, operation: ExecutionSemanticOperation): ExecutionAcceptedReceipt {
  const accepted = thread.owner.recoveryCut().accepted;
  return { kind: "accepted", operationId: operation.operationId, progressPosition: accepted,
    acceptedThrough: accepted.sequence, eventCount: 0 };
}

/** Dropping the head's queued or live output desyncs it from storage, so its turn ends whichever save failed. */
function headWithDroppedOutput(thread: ProgressThread): ExecutionIdentity | undefined {
  const head = thread.head?.execution;
  if (!head) return undefined;
  const dropped = thread.owner.recoveryCut().retained.some((batch) => sameExecution(batch.execution, head))
    || (thread.live !== undefined && sameExecution(thread.live.operation.execution, head));
  return dropped ? head : undefined;
}

function headExit(thread: ProgressThread | undefined): UnsavedTurnExit | undefined {
  const exit = thread?.exit;
  const head = thread?.head?.execution;
  return exit && head && sameExecution(exit.execution, head) ? exit : undefined;
}

function endingAwaitsSave(thread: ProgressThread): boolean {
  const turnId = thread.head?.execution.turnId;
  return turnId !== undefined && thread.durableState.turns[turnId]?.status === "Running"
    && thread.state.turns[turnId]?.status !== "Running" && thread.owner.recoveryCut().retained.length > 0;
}

/** Nothing accepted, saving, or still to arrive needs this owner, so release and eviction may drop it. */
function ownerIdle(thread: ProgressThread): boolean {
  return !headLive(thread) && ownerSettled(thread);
}

/**
 * A saved terminal does not end the execution: its worker can still send post-terminal events, and they need this
 * owner's head. Only the worker's release proves that nothing more can arrive for the head.
 */
function headLive(thread: ProgressThread): boolean {
  return thread.head !== undefined && thread.releasedExecutionId !== thread.head.execution.executionId;
}

/** The head that may own `execution`'s outcome. A released head of another execution is leftover, not a claim. */
function claimingHead(thread: ProgressThread, execution: ExecutionIdentity): AcceptedExecutionState | undefined {
  const head = thread.head;
  return head && (sameExecution(head.execution, execution) || headLive(thread)) ? head : undefined;
}

/** Everything this owner accepted is saved and no turn is running; only a worker release may still be missing. */
function ownerSettled(thread: ProgressThread): boolean {
  return !thread.commandPending && !thread.completingSave && thread.owner.recoveryCut().retained.length === 0
    && !Object.values(thread.state.turns).some((turn) => turn.status === "Running" || turn.status === "Pending");
}

/**
 * A begin's stored receipt republishes its events when the same begin is retried or sent again by a duplicate
 * worker. Once its head accepted anything after the begin, reseeding would rewind the head to the begin's ordinal
 * and reject the running worker's next save. Each page of a fresh begin still reseeds, as its head is still at it.
 */
function replaysPastBegin(head: AcceptedExecutionState | undefined, operation: ExecutionSemanticOperation): boolean {
  return operation.mutation.kind === "begin" && head !== undefined && sameExecution(head.execution, operation.execution)
    && sameLease(head.lease, operation.lease) && head.ordinal > operation.ordinal;
}

function requireExecutionHead(thread: ProgressThread, operation: ExecutionSemanticOperation): AcceptedExecutionState {
  const head = thread.head;
  if (!head || !sameExecution(head.execution, operation.execution) || !sameLease(head.lease, operation.lease)) {
    throw new Error("Accepted progress has no matching execution lease");
  }
  return head;
}

function describeSaveFailure(error: Error): { name: string; message: string; stack?: string; code?: string; cause?: ReturnType<typeof describeSaveFailure> } {
  return { name: error.name, message: error.message,
    ...(error.stack ? { stack: error.stack.slice(0, 4_000) } : {}),
    ...("code" in error && typeof error.code === "string" ? { code: error.code } : {}),
    ...(error.cause instanceof Error ? { cause: describeSaveFailure(error.cause) } : {}) };
}
