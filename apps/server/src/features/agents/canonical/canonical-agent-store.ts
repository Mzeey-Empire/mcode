import { CanonicalChildRosterRequestSchema, CanonicalChildRosterSchema, type CanonicalChildActivity, type CanonicalChildRoster, type CanonicalChildRosterRequest, type CanonicalChildRow } from "./canonical-child-roster.js";
import type { Database } from "bun:sqlite";
import * as NodeCrypto from "node:crypto";
import { canonicalBackgroundRecord } from "../workload/agent-workload.js";
import { PlanStore as PlanRepo } from "../planning/persistence/plan-store.js";
import { TaskStore as TaskRepo } from "../orchestration/persistence/task-store.js";
import { and, asc, between, desc, eq, getTableColumns, inArray, isNotNull, isNull, max, or, placeholder, sql } from "drizzle-orm";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { AgentItemSchema, AgentThreadSchema, AgentTurnSchema, CanonicalAgentEventEnvelopeSchema, CollaborationActionSchema, ProviderIdentitySchema, createAgentModelState, reduceAgentEvent, reduceAgentEventBatch, type AgentItem, type AgentModelState, type AgentThread, type AgentTurn, type CanonicalAgentEvent, type CanonicalAgentEventEnvelope, type AcceptedCanonicalAgentEventEnvelope, type CollaborationAction, type InterruptionCause, type ProviderIdentity } from "@mcode/contracts/compat/agent-model";
import { canonicalSubagentTerminalOutcome, type CanonicalSubagentStopRequest, CANONICAL_SUBAGENT_LINEAGE_MAX_DEPTH, CANONICAL_SUBAGENT_ROSTER_MAX_CHILDREN } from "@mcode/contracts/models/canonical-subagent-roster";
import { diag } from "@mcode/shared/diagnostics";
import { MAX_TURN_RECOVERIES } from "@mcode/contracts/models/turn-recovery";
import { SubagentRosterProviderSchema } from "@mcode/contracts/models/subagent-roster";
import { CANONICAL_AGENT_EVENT_BATCH_MAX } from "@mcode/contracts/ws/channels";
import { type CanonicalAgentReconnectRecovery, type CanonicalAgentRevision } from "@mcode/contracts/models/canonical-agent-reconnect";
import { type Message } from "@mcode/contracts/models/message";
import { type NarrativeEntry } from "@mcode/contracts/models/narrative-entry";
import { ParentNarrativeRecoveryItemSchema, type ParentNarrativeRecoveryItem } from "@mcode/contracts/models/narrative-recovery";
import { type TurnOutcome } from "@mcode/contracts/models/turn-outcome";
import { broadcast } from "../../../application/transport/push.js";
import { serverWorkTrace } from "../diagnostics/server-work-trace.js";
import {
  canonicalAgentEvents,
  canonicalAgentIngestCheckpoints,
  canonicalAgentItems,
  canonicalAgentThreads,
  canonicalAgentTurns,
  canonicalCollaborationActions,
  threads,
} from "../../../runtime/persistence/sqlite/schema.js";
import { runChanges } from "../../../runtime/persistence/sqlite/drizzle-changes.js";
import {
  ACTIVE_TURN_WRITE_BATCH_LIMITS,
  runBoundedWriteBatches,
  runBoundedWriteBatchesSync,
  type RunBoundedWriteBatchesInput,
  type WriteBatchResult,
} from "../../../runtime/persistence/sqlite/bounded-write-batches.js";
import {
  CanonicalAgentDiagnostics,
  type CanonicalDiagnosticExport,
} from "../observability/canonical-agent-diagnostics.js";
import type {
  CanonicalChildTurnFinishInput,
  CodexChildDeliveryInput,
  CodexChildDelegation,
  CodexChildDelegationInput,
  CodexChildIdentityInput,
  CodexChildItemInput,
  CodexChildRetryInput,
  CodexChildRoutingDiagnosticInput,
  CodexChildTurnFinishInput,
  CodexChildTurnStartInput,
  CodexCollaborationActionInput,
} from "../collaboration/codex-collaboration-durability.js";
import type {
  ParentNarrativeRecoveryCommit,
  ParentTurnCommitResult,
  ParentTurnFinishInput,
  ParentTurnInterruptionInput,
  ParentTurnProjection,
} from "../turns/parent-turn-durability.js";
import type {
  SubagentStopTarget,
} from "../collaboration/subagent-lifecycle-durability.js";
import {
  CanonicalAgentEventStore,
  type CanonicalAgentEventStoreCheckpoint,
  type CanonicalAgentEventStoreInput,
  type CanonicalAcceptedEventStoreInput,
} from "./canonical-agent-event-store.js";
import {
  CanonicalParentTurnLifecycle,
  type CanonicalParentTurnStartInput,
} from "./canonical-parent-turn-lifecycle.js";
import {
  CanonicalAgentReadRepository,
  type CanonicalConversationProjection,
} from "./canonical-agent-read-repository.js";
import { CanonicalCodexCollaborationCoordinator } from "./canonical-codex-collaboration-coordinator.js";
import { prepareParentNarrativeRecoveryEvents } from "./parent-narrative-recovery-events.js";
import { AcceptedCodexCollaboration } from "./accepted-codex-collaboration.js";
import { ConversationDisplayMaterializationStore as ConversationDisplayMaterializer } from "../conversation/migrations/conversation-display-materialization-store.js";
import { syntheticThreadExecutionId } from "./canonical-thread-execution.js";
import { notifyCommittedCanonicalEvents } from "./committed-canonical-events.js";
import { interruptionReason, withTurnEnding, type TurnEndingCause } from "./turn-ending.js";
import { CanonicalItemContentTail, canonicalItemRowSelection, foldItemContentTail, type CanonicalItemContentTailOptions } from "./canonical-item-content-tail.js";
import type { ExecutionLease } from "../execution/execution-mailbox-protocol.js";
import { z } from "zod";

const CANONICAL_EXECUTION_DIAGNOSTIC_INDEX_CAPACITY = 128;
const CANONICAL_DIAGNOSTIC_EXPORT_EVENT_CAPACITY = 1_024;
const liveSubagentChildrenFrom = `
  FROM canonical_agent_threads child
  JOIN threads ON threads.id = child.id
  LEFT JOIN canonical_agent_turns latest ON latest.id = (
    SELECT turn.id FROM canonical_agent_turns turn
    WHERE turn.thread_id = child.id
    ORDER BY turn.updated_at DESC, turn.id DESC LIMIT 1
  )
  WHERE child.parent_thread_id IS NOT NULL AND threads.deleted_at IS NULL AND latest.ended_at IS NULL
    AND (latest.id IS NOT NULL OR child.activity_state IN ('Idle', 'Starting', 'Active'))
`;
const subagentOwnerSql = "COALESCE(child.owning_parent_thread_id, child.parent_thread_id)";

/** Operation id of the row where the canonical writer keeps an execution's semantic head. */
export const EXECUTION_HEAD_OPERATION_ID = "semantic:head";
/** Receipt kind of an execution's semantic head row. */
export const EXECUTION_HEAD_KIND = "semantic-head";
const storedExecutionLeaseSchema = z.object({ lease: z.object({ ownerEpoch: z.number().int(),
  workerIndex: z.number().int(), workerGeneration: z.number().int(), leaseId: z.string() }) });

/** Server input before accepted sequence, durable revision, and server timestamps are assigned. */
export interface CanonicalAgentEventDraft {
  eventId: string;
  routing: CanonicalAgentEventEnvelope["routing"];
  sourceProviderId: string;
  sourceIdentities: readonly ProviderIdentity[];
  sourceSequence?: number;
  rosterRevision?: number;
  providerTimestamp?: string;
  /** Volatile drafts can be truncated so structural and terminal drafts always retain capacity. */
  /** A provider fragment the runtime may show without saving; stripped before any envelope is stored. */
  delivery?: "live";
  payload: CanonicalAgentEvent;
}

/** Durable progress written with one semantic batch. */
export interface CanonicalAgentCheckpoint {
  executionId: string;
  threadId: string;
  turnId: string;
  lastAcceptedSequence: number;
  lastDurableSequence: number;
  nativeCursor: unknown | null;
  phase: string;
  terminalOutcome: TurnOutcome | null;
  error: string | null;
  updatedAt: string;
}

/** Input for one atomic canonical semantic batch. */
export interface CanonicalAgentCommitInput {
  /** Dev replay supplies the recorded instant on its wall-clock anchor. */
  acceptedAt?: string;
  threadId: string;
  turnId: string;
  executionId: string;
  phase: string;
  terminalOutcome?: TurnOutcome;
  error?: string;
  nativeCursor?: unknown;
  events: readonly CanonicalAgentEventDraft[] | (() => readonly CanonicalAgentEventDraft[]);
  /** Compatibility writes execute inside the canonical transaction. */
  projectCompatibility?: () => void;
  /** Prevents replay from repeating compatibility writes for an accepted semantic phase. */
  replayGuard?: "execution-started" | "terminal-confirmed";
  /** Stops the exact provider execution after a durable overflow record commits. */
  onOverflow?: () => void;
  /** Skips a checkpoint when a state-only event uses an existing source turn. */
  persistCheckpoint?: boolean;
}

/** A storage-only append receives identities chosen by the in-memory event owner. */
export type CanonicalAcceptedCommitInput = Omit<CanonicalAgentCommitInput, "events" | "projectCompatibility" | "onOverflow" | "replayGuard"> & {
  readonly events: readonly AcceptedCanonicalAgentEventEnvelope[];
};

/** A background tool call still running under the finished turn that launched it. */
export interface CanonicalHeldBackgroundToolCall {
  threadId: string;
  executionId: string;
  toolCallId: string;
  kind?: import("@mcode/contracts/models/tool-call-record").BackgroundCallKind;
  label?: string;
}

/** Observable result after one canonical batch commits. */
export interface CanonicalAgentCommitResult extends ParentTurnCommitResult {
  outcome: "committed" | "duplicate" | "conflict" | "terminal-outcome-confirmed" | "ingest-overflow";
  /** Canonical publication runs after the durable transaction and can be retried through reconnect. */
  canonicalDelivery?: "published" | "deferred" | "not-required";
  conversationRevision: number;
  rosterRevision: number;
  acceptedThrough: number;
  durableThrough: number;
  events: readonly CanonicalAgentEventEnvelope[];
}

/** Canonical terminal result plus the physical transaction work used to commit it. */
export type CanonicalAgentBatchedCommitResult = Omit<CanonicalAgentCommitResult, "outcome"> & {
  outcome: Exclude<CanonicalAgentCommitResult["outcome"], "ingest-overflow">;
  writeBatches: WriteBatchResult;
};

/** Applied event locators available inside each terminal batch transaction. */
export interface CanonicalTerminalBatchWrite {
  readonly durableSequence: number;
  readonly publishedSequences: readonly number[];
  readonly terminal: boolean;
}

/** Canonical alias for the parent-turn terminal projection contract. */
export type CanonicalParentTurnProjection = ParentTurnProjection;

/** Canonical alias for the parent-turn terminal durability input. */
export type CanonicalParentTurnFinishInput = ParentTurnFinishInput;

/** Canonical alias for the structured parent recovery durability input. */
export type ParentNarrativeRecoveryCommitInput = ParentNarrativeRecoveryCommit;

export type {
  CanonicalChildTurnFinishInput,
  CodexChildDeliveryInput,
  CodexChildDelegation,
  CodexChildDelegationInput,
  CodexChildIdentityInput,
  CodexChildItemInput,
  CodexChildRetryInput,
  CodexChildRoutingDiagnosticInput,
  CodexChildTurnFinishInput,
  CodexChildTurnStartInput,
} from "../collaboration/codex-collaboration-durability.js";

/** Canonical identity resolution used by the child interruption action. */
export interface CanonicalChildStopTarget {
  childThread: AgentThread;
  latestTurn: AgentTurn | null;
  nativeThreadId: string | null;
  nativeTurnId: string | null;
}

/** Input used to persist one directional action without creating a Provider turn. */
/** Canonical alias for the Codex collaboration action durability input. */
export type CollaborationActionInput = CodexCollaborationActionInput;

/** Durable canonical context included with one bounded diagnostic export. */
export interface CanonicalTurnDiagnosticContext {
  thread: AgentThread;
  turn: AgentTurn;
  checkpoint: CanonicalAgentCheckpoint;
  events: CanonicalAgentEventEnvelope[];
  eventTruncation: { droppedEvents: number };
  truncationMarkers: CanonicalAgentEventEnvelope[];
}

/** Redacted diagnostic entries plus durable records and stopping-point provenance. */
export interface CanonicalTurnDiagnosticExport extends CanonicalDiagnosticExport {
  canonical: CanonicalTurnDiagnosticContext;
}

/** Canonical conversation rows used by the staged compatibility read. */
export type { CanonicalConversationProjection } from "./canonical-agent-read-repository.js";

type EventApplication = {
  event: CanonicalAgentEventEnvelope;
  outcome: ReturnType<typeof reduceAgentEvent>["outcome"];
};

type CanonicalParentTerminalEventInput = {
  threadId: string;
  turnId: string;
  executionId: string;
  providerId: string;
  providerIdentities: readonly ProviderIdentity[];
  outcome: TurnOutcome;
  error?: string;
  ending?: TurnEndingCause;
};

interface SubagentRosterActivity {
  latestTurns: Map<string, AgentTurn | null>;
  activeIds: Set<string>;
}

interface SubagentRosterLookup extends SubagentRosterActivity {
  threads: AgentThread[];
  turnsByThread: Map<string, AgentTurn[]>;
  itemRows: Array<Record<string, unknown>>;
  actionsByThread: Map<string, CollaborationAction>;
  sourceItemsById: Map<string, AgentItem>;
}

type SubagentRosterMetadata = Pick<
  CanonicalChildRow,
  "task" | "identity" | "model" | "reasoning"
>;

interface ParentTerminalBatchState {
  latest: Omit<CanonicalAgentBatchedCommitResult, "writeBatches"> | null;
  published: CanonicalAgentEventEnvelope[];
  pendingPublication: CanonicalAgentEventEnvelope[];
  modelState: AgentModelState | null;
  checkpoint: CanonicalAgentCheckpoint | null;
  acceptedAt: string;
  acceptedSequence: number;
  changed: boolean;
  wrote: boolean;
  terminal: boolean;
  ignoredTerminal: boolean;
}

interface ParentTerminalBatchEvent {
  event: CanonicalAgentEventEnvelope;
  application: EventApplication | undefined;
}

function hashCodexKey(value: string): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function narrativeItemKind(entryKind: Exclude<NarrativeEntry["kind"], "assistantMessage">): AgentItem["kind"] {
  if (entryKind === "toolCall") return "tool-call";
  return entryKind === "narrationSegment" ? "reasoning" : "system";
}

function narrativeParentItem(entry: NarrativeEntry): { parentItemId?: string } {
  if (entry.kind !== "toolCall" || !("parent_tool_call_id" in entry.record)) return {};
  return entry.record.parent_tool_call_id ? { parentItemId: `toolCall:${entry.record.parent_tool_call_id}` } : {};
}

function parentTerminalPayload(
  outcome: TurnOutcome,
  error: string | undefined,
  endedAt: string,
): CanonicalAgentEvent {
  switch (outcome) {
    case "completed":
      return { type: "turn.completed", endedAt };
    case "cancelled":
      return { type: "turn.cancelled", endedAt, reason: error ?? "Turn cancelled" };
    case "interrupted":
      return { type: "turn.interrupted", endedAt, reason: interruptionReason(error) };
    case "errored":
      return { type: "turn.errored", endedAt, error: error ?? "Provider turn failed" };
  }
}

class StructuralIngestOverflow extends Error {
  constructor(
    readonly input: CanonicalAgentCommitInput,
    readonly acceptedStoppingSequence: number,
    readonly durableStoppingSequence: number,
  ) {
    super("Canonical structural ingestion capacity saturated");
  }
}

// Events that change an existing turn row, so a commit must load that turn before reducing them.
const TURN_ROUTED_COMMIT_EVENT_TYPES: ReadonlySet<CanonicalAgentEvent["type"]> = new Set<CanonicalAgentEvent["type"]>([
  "turn.started",
  "turn.provider-started",
  "turn.completed",
  "turn.cancelled",
  "turn.interrupted",
  "turn.errored",
  "ingest.overflow",
  "turn.response-bound",
]);

/** Publishes one committed canonical semantic batch. */
export type CanonicalAgentEventPublisher = (
  events: readonly CanonicalAgentEventEnvelope[],
) => void;

/** Publishes a canonical semantic batch on the server push channel. */
export const publishCanonicalAgentEvents: CanonicalAgentEventPublisher = (events) => {
  const threadId = events[0]?.routing.threadId;
  if (!threadId) throw new Error("Canonical publication requires at least one event");
  const last = events.at(-1);
  if (!last) throw new Error("Canonical publication lost its durable head");
  diag.emit("push.canonical", { th: threadId }, () => ({
    phase: "saved",
    through: last.progressPosition?.sequence ?? 0,
    events: events.length,
    children: 0,
  }));
  broadcast("agent.canonical", { phase: "saved", threadId, epoch: last.progressPosition?.epoch ?? `durable:${threadId}`,
    through: last.progressPosition?.sequence ?? 0,
    revision: { conversationRevision: last.durableRevision, rosterRevision: 0 }, events: [...events] });
  notifyCommittedCanonicalEvents(events);
};

/** Owns validation, semantic reduction, atomic canonical persistence, and post-commit publication. */
export class CanonicalAgentStore {
  private acceptedSynthesizedPublication: ((threadId: string, events: readonly Record<string, unknown>[]) => readonly AcceptedCanonicalAgentEventEnvelope[]) | undefined;

  /** Main-process synthetic observations share the accepted owner's allocation while writer-local compatibility remains storage-only. */
  bindAcceptedSynthesizedPublications(accept: NonNullable<CanonicalAgentStore["acceptedSynthesizedPublication"]>): void {
    this.acceptedSynthesizedPublication = accept;
  }
  private readonly orm: BunSQLiteDatabase;
  private readonly persistThreadStatement: ReturnType<CanonicalAgentStore["buildPersistThreadStatement"]>;
  private readonly persistTurnStatement: ReturnType<CanonicalAgentStore["buildPersistTurnStatement"]>;
  private readonly persistItemStatement: ReturnType<CanonicalAgentStore["buildPersistItemStatement"]>;
  private readonly insertEventStatement: ReturnType<CanonicalAgentStore["buildInsertEventStatement"]>;
  private readonly persistCheckpointStatement: ReturnType<CanonicalAgentStore["buildPersistCheckpointStatement"]>;
  private readonly loadCommitChildThreadStatement: ReturnType<CanonicalAgentStore["buildLoadCommitChildThreadStatement"]>;
  private readonly loadCommitTurnStatement: ReturnType<CanonicalAgentStore["buildLoadCommitTurnStatement"]>;
  private readonly loadCommitSequenceCollisionStatement: ReturnType<CanonicalAgentStore["buildLoadCommitSequenceCollisionStatement"]>;
  private readonly loadLastAcceptedSequenceStatement: ReturnType<CanonicalAgentStore["buildLoadLastAcceptedSequenceStatement"]>;
  private readonly advanceLivePublicationHead: ReturnType<Database["prepare"]>;
  private readonly diagnostics = new CanonicalAgentDiagnostics();
  private readonly turnIdByExecution = new Map<string, string>();
  private readonly eventStore: CanonicalAgentEventStore;
  private readonly parentLifecycle: CanonicalParentTurnLifecycle;
  private readonly reads: CanonicalAgentReadRepository;
  private readonly codexCollaboration: CanonicalCodexCollaborationCoordinator;
  private readonly displayMaterializer: ConversationDisplayMaterializer;
  private readonly contentTail: CanonicalItemContentTail;
  private readonly appendBases = new Map<string, AgentItem>();

  constructor(
    private readonly db: Database,
    private readonly publish: CanonicalAgentEventPublisher = publishCanonicalAgentEvents,
    options: { readonly contentTail?: CanonicalItemContentTailOptions } = {},
  ) {
    this.orm = drizzle(db);
    this.contentTail = new CanonicalItemContentTail(db, options.contentTail);
    this.persistThreadStatement = this.buildPersistThreadStatement();
    this.persistTurnStatement = this.buildPersistTurnStatement();
    this.persistItemStatement = this.buildPersistItemStatement();
    this.insertEventStatement = this.buildInsertEventStatement();
    this.persistCheckpointStatement = this.buildPersistCheckpointStatement();
    this.loadCommitChildThreadStatement = this.buildLoadCommitChildThreadStatement();
    this.loadCommitTurnStatement = this.buildLoadCommitTurnStatement();
    this.loadCommitSequenceCollisionStatement = this.buildLoadCommitSequenceCollisionStatement();
    this.loadLastAcceptedSequenceStatement = this.buildLoadLastAcceptedSequenceStatement();
    // Synthesized publications share the writer's per-thread sequence so client dedup sees one order.
    this.advanceLivePublicationHead = db.prepare(`INSERT INTO canonical_writer_live_publication_heads (thread_id, last_sequence)
      VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET last_sequence = last_sequence + excluded.last_sequence
      WHERE last_sequence <= 9007199254740991 - excluded.last_sequence RETURNING last_sequence`);
    this.displayMaterializer = new ConversationDisplayMaterializer(db);
    this.eventStore = new CanonicalAgentEventStore(db, {
      loadThread: (threadId) => this.loadThread(threadId),
      loadCheckpoint: (executionId) => this.toEventStoreCheckpoint(this.loadCheckpoint(executionId)),
      loadCommitState: (threadId, checkpoint, events) => this.loadCommitState(threadId, checkpoint, events),
      boundEvents: (input, events, checkpoint) => this.boundIngestBatch(
        this.toCanonicalCommitInput(input),
        events,
        this.toCanonicalCheckpoint(checkpoint),
      ),
      createEnvelope: (draft, acceptedSequence, durableRevision, timestamp) =>
        this.createEnvelope(draft, acceptedSequence, durableRevision, timestamp),
      assertDuplicate: (draft, stored) => this.assertDuplicateMatches(draft, stored),
      applyEvents: (state, events) => this.applyIndividually(state, events),
      persistState: (state, threadId, turnId, executionId, conversationChanged, events) =>
        this.persistState(state, threadId, turnId, executionId, conversationChanged, events),
      insertEvent: (event) => this.insertEvent(event),
      lastAcceptedSequence: (executionId) => this.lastAcceptedSequence(executionId),
      persistCheckpoint: (checkpoint) => this.persistCheckpoint(this.toCanonicalCheckpoint(checkpoint)!),
      materializeItems: (events) => this.materializeRecordedItems(events),
      recover: (input, error) => this.recoverCommit(this.toCanonicalCommitInput(input), error),
      record: (events) => this.recordCanonicalDiagnostics(events),
      publish: (result) => this.publishCommitted(result),
    });
    this.parentLifecycle = new CanonicalParentTurnLifecycle(db, {
      commit: (input) => this.commit(input),
      parentTurnStartEvents: (input, userMessage, startedAt, attemptOf) =>
        this.parentTurnStartEvents(input, userMessage, startedAt, attemptOf),
      parentTurnTerminalEvents: (input, projection, endedAt) =>
        this.parentTurnTerminalEvents(input, projection, endedAt),
      cacheExecution: (executionId, turnId) => this.cacheTurnExecution(executionId, turnId),
      loadTurn: (turnId) => this.loadTurn(turnId),
      loadCheckpoint: (executionId) => this.loadCheckpoint(executionId),
      loadTurnByExecution: (executionId) => this.loadTurnByExecution(executionId),
      loadThread: (threadId) => this.loadThread(threadId),
      loadTerminalProjection: (turnId) => this.loadTerminalProjection(turnId),
      interruptedNarrativeEvents: (input) => this.interruptedNarrativeProjectionEvents(input),
      stampRecoveryIncident: (executionId, recoveryIncidentId) =>
        this.stampRecoveryIncident(executionId, recoveryIncidentId),
    });
    this.reads = new CanonicalAgentReadRepository(db, {
      loadState: (threadId) => this.loadState(threadId),
      mapThread: (row) => this.threadFromRow(row),
      mapTurn: (row) => this.turnFromRow(row),
      mapCheckpoint: (row) => this.checkpointFromRow(row),
    });
    this.codexCollaboration = new CanonicalCodexCollaborationCoordinator(db, {
      loadThread: (threadId) => this.loadThread(threadId),
      loadTurn: (turnId) => this.loadTurn(turnId),
      loadTurnByExecution: (executionId) => this.loadTurnByExecution(executionId),
      loadItem: (itemId) => this.loadItem(itemId),
      actionFromRow: (row) => this.actionFromRow(row),
      turnFromRow: (row) => this.turnFromRow(row),
      executionIdForTurn: (turnId) => this.executionIdForTurn(turnId),
      commit: (input) => this.commit(input),
      commitInsideTransaction: (input) => this.commitInsideTransaction(input),
      publishCommitted: (results) => {
        this.recordCanonicalDiagnostics(results.flatMap((result) => result.events));
        this.publishEventGroups(results.map((result) => result.events));
      },
      itemDraft: (executionId, thread, turn, item, eventId) => this.itemDraft(
        executionId,
        thread,
        turn,
        item,
        eventId,
      ),
      actionDraft: (executionId, thread, action, eventId) => this.actionDraft(
        executionId,
        thread,
        action,
        eventId,
      ),
      loadAction: (actionId) => this.loadCollaborationAction(actionId),
      cacheTurnExecution: (executionId, turnId) => this.cacheTurnExecution(executionId, turnId),
      recordProviderDiagnostic: (input) => this.diagnostics.record({ ...input, source: "provider" }),
    });
  }

  /** Commit one semantic batch and publish only the applied events after SQLite commits. */
  commit(input: CanonicalAgentCommitInput): CanonicalAgentCommitResult {
    return serverWorkTrace
      ? serverWorkTrace.measure("canonical-write", input.threadId, input.executionId,
        () => this.eventStore.commit(this.toEventStoreCommitInput(input)))
      : this.eventStore.commit(this.toEventStoreCommitInput(input));
  }

  /**
   * Record renderer-facing events that no provider execution publishes, such as goal broadcasts,
   * as canonical publications. The drafts and their sequence advance commit in one transaction,
   * and the committed envelopes publish through the canonical channel.
   */
  recordSynthesizedPublications(
    threadId: string,
    events: readonly Record<string, unknown>[],
  ): readonly (CanonicalAgentEventEnvelope | AcceptedCanonicalAgentEventEnvelope)[] {
    if (events.length === 0) return [];
    if (this.acceptedSynthesizedPublication) return this.acceptedSynthesizedPublication(threadId, events);
    const thread = this.loadThread(threadId);
    const executionId = syntheticThreadExecutionId(threadId);
    const result = this.commit({
      threadId,
      turnId: "",
      executionId,
      phase: "synthesized",
      persistCheckpoint: false,
      events: () => {
        const head = this.advanceLivePublicationHead.get(threadId, events.length) as
          | { last_sequence: number }
          | undefined;
        if (!head) throw new Error(`Live publication sequence exhausted for thread ${threadId}`);
        const first = head.last_sequence - events.length + 1;
        return events.map((event, index): CanonicalAgentEventDraft => {
          const publicationId = String(first + index);
          return {
            eventId: `publication:${threadId}:${publicationId}`,
            routing: { threadId, executionId },
            sourceProviderId: thread?.providerId ?? "server",
            sourceIdentities: [],
            payload: {
              type: "publication.recorded",
              publicationId,
              // The publicationId alone is the dedup key; stamping an execution id would break
              // execution-correlation preflight for events that belong to no turn.
              event: { ...event, publicationId },
            },
          };
        });
      },
    });
    return result.events;
  }

  /** Apply accepted data inside the writer transaction, with no publication or identity allocation. */
  appendAcceptedInsideTransaction(input: CanonicalAcceptedCommitInput): CanonicalAgentCommitResult {
    const { nativeCursor, ...data } = input;
    const storage: CanonicalAcceptedEventStoreInput = { ...data, recoveryCursor: nativeCursor };
    return this.eventStore.applyAcceptedWithinTransaction(storage);
  }

  /** Read an existing legacy thread for first accepted admission diagnostics without writing a canonical row. */
  loadThreadForAcceptance(threadId: string): AgentThread | null {
    const canonical = this.loadThread(threadId);
    if (canonical) return canonical;
    const row = this.orm.select().from(threads).where(eq(threads.id, threadId)).get();
    if (!row || row.deletedAt) return null;
    return AgentThreadSchema.parse({ id: row.id, workspaceId: row.workspaceId, rootThreadId: row.id,
      providerId: row.provider, providerIdentities: [], activityState: "Idle", conversationRevision: 0, rosterRevision: 0,
      createdAt: row.createdAt, updatedAt: row.updatedAt });
  }

  /** Seed feature read-through once from saved legacy projections; new identities remain acceptance-owned. */
  loadAcceptedFeatureSeed(threadId: string) {
    const row = this.orm.select({ noticeSessionId: threads.currentNoticeSessionId }).from(threads).where(eq(threads.id, threadId)).get();
    const publication = this.db.prepare("SELECT last_sequence FROM canonical_writer_live_publication_heads WHERE thread_id = ?").get(threadId);
    const publicationSequence = publication && typeof publication === "object" && "last_sequence" in publication
      && typeof publication.last_sequence === "number" ? publication.last_sequence : 0;
    return { plans: new PlanRepo(this.db).listWithHistory(threadId), comments: new PlanRepo(this.db).listComments(threadId), tasks: new TaskRepo(this.db).get(threadId) ?? [],
      noticeSessionId: row?.noticeSessionId ?? undefined, publicationSequence };
  }

  /** Commit inside the caller's transaction. The caller publishes result.events after that commit. */
  commitInsideTransaction(input: CanonicalAgentCommitInput): CanonicalAgentCommitResult {
    return serverWorkTrace
      ? serverWorkTrace.measure("canonical-write", input.threadId, input.executionId,
        () => this.eventStore.applyWithinTransaction(this.toEventStoreCommitInput(input)))
      : this.eventStore.applyWithinTransaction(this.toEventStoreCommitInput(input));
  }

  private toEventStoreCommitInput(input: CanonicalAgentCommitInput): CanonicalAgentEventStoreInput {
    const { nativeCursor, ...storeInput } = input;
    return { ...storeInput, recoveryCursor: nativeCursor };
  }

  private toCanonicalCommitInput(input: CanonicalAgentEventStoreInput): CanonicalAgentCommitInput {
    const { recoveryCursor, ...commitInput } = input;
    return { ...commitInput, nativeCursor: recoveryCursor };
  }

  private toEventStoreCheckpoint(
    checkpoint: CanonicalAgentCheckpoint | null,
  ): CanonicalAgentEventStoreCheckpoint | null {
    if (!checkpoint) return null;
    const { nativeCursor, ...storeCheckpoint } = checkpoint;
    return { ...storeCheckpoint, recoveryCursor: nativeCursor };
  }

  private toCanonicalCheckpoint(
    checkpoint: CanonicalAgentEventStoreCheckpoint | null,
  ): CanonicalAgentCheckpoint | null {
    if (!checkpoint) return null;
    const { recoveryCursor, ...canonicalCheckpoint } = checkpoint;
    return { ...canonicalCheckpoint, nativeCursor: recoveryCursor };
  }

  private recoverCommit(
    _input: CanonicalAgentCommitInput,
    error: unknown,
  ): CanonicalAgentCommitResult | null {
    return error instanceof StructuralIngestOverflow
      ? this.commitStructuralOverflow(error)
      : null;
  }

  private publishCommitted(result: CanonicalAgentCommitResult): CanonicalAgentCommitResult {
    if (result.events.length === 0) return { ...result, canonicalDelivery: "not-required" };
    try {
      this.publish(result.events);
      return { ...result, canonicalDelivery: "published" };
    } catch {
      return { ...result, canonicalDelivery: "deferred" };
    }
  }

  /** Start raw capture for one turn after explicit consent. */
  startRawTurnCapture(input: { turnId: string; consent: boolean; expiresInMs: number }): void {
    this.diagnostics.startRawCapture(input);
  }

  /** Record one provider event in the bounded diagnostic service. */
  recordProviderDiagnostic(input: {
    executionId: string;
    event: unknown;
    terminal?: boolean;
  }): void {
    const turnId = this.turnIdByExecution.get(input.executionId)
      ?? this.loadTurnByExecution(input.executionId)?.id;
    if (!turnId) return;
    this.diagnostics.record({ ...input, turnId, source: "provider" });
    if (input.terminal) this.turnIdByExecution.delete(input.executionId);
  }

  /** Record a bounded diagnostic when structurally attributed Codex child routing fails. */
  recordCodexChildRoutingDiagnostic(input: CodexChildRoutingDiagnosticInput): boolean {
    return this.codexCollaboration.recordRoutingDiagnostic(input);
  }

  /** Export bounded diagnostics, with separate confirmation for raw content. */
  exportTurnDiagnostics(
    turnId: string,
    options: { includeRaw?: boolean; confirmRaw?: boolean } = {},
  ): CanonicalTurnDiagnosticExport {
    const row = this.orm.select({
      threadId: canonicalAgentTurns.threadId,
      executionId: canonicalAgentTurns.executionId,
    }).from(canonicalAgentTurns).where(eq(canonicalAgentTurns.id, turnId)).get();
    if (!row) throw new Error(`Canonical diagnostic turn not found: ${turnId}`);
    const thread = this.loadThread(row.threadId);
    const turn = this.loadTurn(turnId);
    const checkpoint = this.loadCheckpoint(row.executionId);
    if (!thread || !turn || !checkpoint) {
      throw new Error(`Canonical diagnostic context is incomplete: ${turnId}`);
    }
    const eventRows = this.orm.select({ envelopeJson: canonicalAgentEvents.envelopeJson })
      .from(canonicalAgentEvents)
      .where(eq(canonicalAgentEvents.executionId, row.executionId))
      .orderBy(desc(canonicalAgentEvents.acceptedSequence))
      .limit(CANONICAL_DIAGNOSTIC_EXPORT_EVENT_CAPACITY)
      .all();
    const eventCount = this.orm.select({ count: sql<number>`COUNT(*)` })
      .from(canonicalAgentEvents)
      .where(eq(canonicalAgentEvents.executionId, row.executionId))
      .get();
    const droppedEvents = Math.max(0, (eventCount?.count ?? 0) - eventRows.length);
    const events = eventRows.reverse().map((event) => (
      CanonicalAgentEventEnvelopeSchema.parse(JSON.parse(event.envelopeJson))
    ));
    return {
      ...this.diagnostics.exportTurn(turnId, options),
      canonical: {
        thread,
        turn,
        checkpoint,
        events,
        eventTruncation: { droppedEvents },
        truncationMarkers: events.filter((event) => (
          event.payload.type === "ingest.volatile-truncated"
          || event.payload.type === "ingest.content-replaced"
          || event.payload.type === "ingest.overflow"
        )),
      },
    };
  }

  /** Load one canonical thread record. */
  loadThread(threadId: string): AgentThread | null {
    return this.reads.loadThread(threadId);
  }

  /** Load the unique canonical thread carrying one exact provider identity. */
  loadThreadByProviderIdentity(identity: ProviderIdentity): AgentThread | null {
    const parsed = ProviderIdentitySchema.parse(identity);
    const rows = this.orm.select().from(canonicalAgentThreads)
      .where(sql`EXISTS (
        SELECT 1
        FROM json_each(${canonicalAgentThreads.providerIdentitiesJson}) AS provider_identity
        WHERE json_extract(provider_identity.value, '$.providerId') = ${parsed.providerId}
          AND json_extract(provider_identity.value, '$.scope') = ${parsed.scope}
          AND json_extract(provider_identity.value, '$.value') = ${parsed.value}
      )`)
      .limit(2)
      .all();
    if (rows.length > 1) {
      throw new Error(`Provider identity is ambiguous: ${parsed.providerId}/${parsed.scope}/${parsed.value}`);
    }
    return rows[0] ? this.threadFromRow(rows[0]) : null;
  }

  /** Restore one renderer replica from contiguous durable events or a canonical snapshot. */
  recoverThread(
    threadId: string,
    known: CanonicalAgentRevision,
  ): CanonicalAgentReconnectRecovery {
    return this.reads.recoverThread(threadId, known);
  }

  /** Read the actual saved stream head when a live owner must be rehydrated. */
  savedProgressPosition(threadId: string) {
    const row = this.orm.select({ envelopeJson: canonicalAgentEvents.envelopeJson }).from(canonicalAgentEvents)
      .where(eq(canonicalAgentEvents.threadId, threadId))
      .orderBy(desc(canonicalAgentEvents.durableRevision), desc(canonicalAgentEvents.acceptedSequence)).get();
    return row ? CanonicalAgentEventEnvelopeSchema.parse(JSON.parse(row.envelopeJson)).progressPosition : undefined;
  }

  /**
   * Certify the saved watermark of an older generation and the turn started at that position.
   * Undefined when the thread saved nothing in that epoch.
   */
  savedProgressHead(threadId: string, epoch: string): { readonly sequence: number; readonly latestStartedTurnId: string | null } | undefined {
    const sequence = sql<number>`json_extract(${canonicalAgentEvents.envelopeJson}, '$.progressPosition.sequence')`;
    const row = this.orm.select({ sequence, durableRevision: canonicalAgentEvents.durableRevision })
      .from(canonicalAgentEvents).where(and(eq(canonicalAgentEvents.threadId, threadId),
        sql`json_extract(${canonicalAgentEvents.envelopeJson}, '$.progressPosition.epoch') = ${epoch}`))
      .orderBy(desc(sequence)).limit(1).get();
    if (!row) return undefined;
    return { sequence: row.sequence, latestStartedTurnId: this.latestStartedTurnId(threadId, row.durableRevision) };
  }

  private latestStartedTurnId(threadId: string, throughRevision: number): string | null {
    const started = this.orm.select({ turnId: canonicalAgentEvents.turnId }).from(canonicalAgentEvents)
      .where(and(eq(canonicalAgentEvents.threadId, threadId),
        sql`${canonicalAgentEvents.durableRevision} <= ${throughRevision}`,
        sql`json_extract(${canonicalAgentEvents.envelopeJson}, '$.payload.type') = 'turn.started'`))
      .orderBy(desc(canonicalAgentEvents.durableRevision)).limit(1).get();
    return started?.turnId ?? null;
  }

  /** Hydrate complete already-saved parent history on the writer, without volatile-retention caps. */
  loadParentNarrativeForBinding(threadId: string, turnId: string): ParentNarrativeRecoveryItem[] {
    const rows = this.orm.select({ payloadJson: canonicalAgentItems.payloadJson }).from(canonicalAgentItems)
      .where(and(eq(canonicalAgentItems.threadId, threadId), eq(canonicalAgentItems.turnId, turnId))).all();
    return rows.flatMap((row) => {
      const payload = JSON.parse(row.payloadJson);
      if (payload.projection !== "narrativeRecovery") return [];
      return [ParentNarrativeRecoveryItemSchema().parse(payload.narrative)];
    });
  }

  /** Load one canonical turn record. */
  loadTurn(turnId: string): AgentTurn | null {
    return this.reads.loadTurn(turnId);
  }

  /** Load the canonical turn bound to one Mcode execution identity. */
  loadTurnByExecution(executionId: string): AgentTurn | null {
    const cachedTurnId = this.turnIdByExecution.get(executionId);
    if (cachedTurnId) return this.loadTurn(cachedTurnId);
    const turn = this.reads.loadTurnByExecution(executionId);
    if (!turn) return null;
    this.cacheTurnExecution(executionId, turn.id);
    return turn;
  }

  /** Load the lease the canonical writer's head holds for an execution, which a worker-loss ending must match. */
  loadExecutionLease(executionId: string): ExecutionLease | null {
    const row = this.db.prepare("SELECT receipt_json FROM canonical_writer_operation_receipts WHERE execution_id = ? AND operation_id = ? AND kind = ?")
      .get(executionId, EXECUTION_HEAD_OPERATION_ID, EXECUTION_HEAD_KIND);
    if (!row || typeof row !== "object" || !("receipt_json" in row) || typeof row.receipt_json !== "string") return null;
    return storedExecutionLeaseSchema.parse(JSON.parse(row.receipt_json)).lease;
  }

  /** Load the accepted user anchor owned by the exact parent execution. */
  loadParentTurnUserMessage(executionId: string): Message | null {
    return this.reads.loadParentTurnUserMessage(executionId);
  }

  /** Load the unique canonical turn carrying one exact provider identity. */
  loadTurnByProviderIdentity(
    threadId: string,
    identity: ProviderIdentity,
  ): AgentTurn | null {
    const parsed = ProviderIdentitySchema.parse(identity);
    const rows = this.orm.select().from(canonicalAgentTurns)
      .where(and(
        sql`EXISTS (
          SELECT 1
          FROM json_each(${canonicalAgentTurns.providerIdentitiesJson}) AS provider_identity
          WHERE json_extract(provider_identity.value, '$.providerId') = ${parsed.providerId}
            AND json_extract(provider_identity.value, '$.scope') = ${parsed.scope}
            AND json_extract(provider_identity.value, '$.value') = ${parsed.value}
        )`,
        eq(canonicalAgentTurns.threadId, threadId),
      ))
      .orderBy(asc(canonicalAgentTurns.createdAt), asc(canonicalAgentTurns.id))
      .limit(2)
      .all();
    if (rows.length > 1) {
      throw new Error(`Provider turn identity is ambiguous: ${parsed.providerId}/${parsed.scope}/${parsed.value}`);
    }
    return rows[0] ? this.turnFromRow(rows[0]) : null;
  }

  /**
   * Turns ended by Mcode closing at or after an intentional stop. Listed once before startup admits new work;
   * creation can commit after shutdown closes admission, so it cannot bound this query.
   */
  listTurnsInterruptedByStop(stoppedAt: string): Array<{ threadId: string; turnId: string; executionId: string }> {
    return this.orm.select({ threadId: canonicalAgentTurns.threadId, turnId: canonicalAgentTurns.id,
      executionId: canonicalAgentTurns.executionId }).from(canonicalAgentTurns)
      .where(and(eq(canonicalAgentTurns.status, "Interrupted"),
        sql`${canonicalAgentTurns.endedAt} >= ${stoppedAt}`,
        sql`json_extract(${canonicalAgentTurns.endingJson}, '$.cause') = 'app_closed'`))
      .all();
  }

  /** Load the newest canonical turn for one thread. */
  loadLatestTurn(threadId: string): AgentTurn | null {
    const row = this.orm.select().from(canonicalAgentTurns)
      .where(eq(canonicalAgentTurns.threadId, threadId))
      .orderBy(desc(canonicalAgentTurns.updatedAt), desc(canonicalAgentTurns.id))
      .limit(1)
      .get();
    return row ? this.turnFromRow(row) : null;
  }

  /** Load the newest attempt of a delegated turn within its bound child thread. */
  loadLatestAttempt(taskId: string, childThreadId: string): AgentTurn | null {
    const row = this.orm.select().from(canonicalAgentTurns)
      .where(and(eq(canonicalAgentTurns.threadId, childThreadId),
        or(eq(canonicalAgentTurns.id, taskId), eq(canonicalAgentTurns.attemptOf, taskId))))
      .orderBy(desc(sql`rowid`)).limit(1).get();
    return row ? this.turnFromRow(row) : null;
  }

  /** Check admission order and running turns without ordering by mutable update timestamps. */
  loadTurnRetryState(threadId: string, turnId: string): { hasLaterTurn: boolean; hasRunningTurn: boolean } {
    // Row insertion order distinguishes starts even when their timestamps are identical.
    const state = this.orm.select({
      hasLaterTurn: sql<boolean>`EXISTS (SELECT 1 FROM canonical_agent_turns later
        WHERE later.thread_id = ${threadId}
          AND later.rowid > (SELECT rowid FROM canonical_agent_turns WHERE id = ${turnId}))`.mapWith(Boolean),
      hasRunningTurn: sql<boolean>`EXISTS (SELECT 1 FROM canonical_agent_turns running
        WHERE running.thread_id = ${threadId} AND running.status IN ('Pending', 'Running'))`.mapWith(Boolean),
    }).from(canonicalAgentTurns).where(eq(canonicalAgentTurns.id, turnId)).get();
    if (!state) throw new Error(`Retry turn not found: ${turnId}`);
    return state;
  }

  /** Load one durable ingest checkpoint. */
  loadCheckpoint(executionId: string): CanonicalAgentCheckpoint | null {
    return this.reads.loadCheckpoint(executionId);
  }

  /** Load checkpoints whose canonical turn has no terminal outcome. */
  listUnfinishedCheckpoints(): CanonicalAgentCheckpoint[] {
    const rows = this.orm.select({ ...getTableColumns(canonicalAgentIngestCheckpoints) })
      .from(canonicalAgentIngestCheckpoints)
      .innerJoin(canonicalAgentTurns, eq(canonicalAgentTurns.id, canonicalAgentIngestCheckpoints.turnId))
      .where(and(
        isNull(canonicalAgentIngestCheckpoints.terminalOutcome),
        sql`${canonicalAgentTurns.status} IN ('Pending', 'Running')`,
        ))
      .orderBy(asc(canonicalAgentIngestCheckpoints.updatedAt), asc(canonicalAgentIngestCheckpoints.executionId))
      .limit(MAX_TURN_RECOVERIES + 1)
      .all();
    return this.boundedCheckpointRows(rows, "unfinished");
  }

  /** List terminal checkpoints that can be reopened because their terminal commit lacks a projection. */
  listUnmaterializedTerminalCheckpoints(): CanonicalAgentCheckpoint[] {
    const rows = this.orm.select({ ...getTableColumns(canonicalAgentIngestCheckpoints) })
      .from(canonicalAgentIngestCheckpoints)
      .innerJoin(canonicalAgentTurns, eq(canonicalAgentTurns.id, canonicalAgentIngestCheckpoints.turnId))
      .where(and(
        isNotNull(canonicalAgentIngestCheckpoints.terminalOutcome),
        sql`${canonicalAgentTurns.status} IN ('Completed', 'Cancelled', 'Interrupted', 'Errored')`,
        sql`NOT EXISTS (
          SELECT 1
          FROM canonical_agent_items item
          WHERE item.turn_id = ${canonicalAgentIngestCheckpoints.turnId}
            AND item.kind = 'message'
            AND json_extract(item.payload_json, '$.projection') = 'message'
            AND json_extract(item.payload_json, '$.message.role') = 'assistant'
        )`,
        sql`NOT EXISTS (
          SELECT 1
          FROM canonical_agent_events event
          WHERE event.execution_id = ${canonicalAgentIngestCheckpoints.executionId}
            AND json_extract(event.envelope_json, '$.payload.type') IN (
              'turn.completed', 'turn.cancelled', 'turn.interrupted', 'turn.errored'
            )
        )`,
      ))
      .orderBy(asc(canonicalAgentIngestCheckpoints.updatedAt), asc(canonicalAgentIngestCheckpoints.executionId))
      .limit(MAX_TURN_RECOVERIES + 1)
      .all();
    return this.boundedCheckpointRows(rows, "unmaterialized terminal");
  }

  /** List background tool calls still held open under a finished turn. */
  listHeldBackgroundToolCalls(): CanonicalHeldBackgroundToolCall[] {
    // The id range keeps the scan on tool call keys, and the substring test skips JSON
    // parsing for the many calls that never ran in the background.
    const rows = this.db.prepare(`
      SELECT item.thread_id AS threadId, turn.execution_id AS executionId,
        COALESCE(json_extract(item.payload_json, '$.record.id'), json_extract(item.payload_json, '$.narrative.record.id')) AS toolCallId,
        COALESCE(json_extract(item.payload_json, '$.record.background_kind'), json_extract(item.payload_json, '$.narrative.record.background_kind')) AS kind,
        COALESCE(json_extract(item.payload_json, '$.record.background_label'), json_extract(item.payload_json, '$.narrative.record.background_label')) AS label
      FROM canonical_agent_items item
      JOIN canonical_agent_turns turn ON turn.id = item.turn_id
      WHERE item.id >= 'toolCall:' AND item.id < 'toolCall;'
        AND instr(item.payload_json, '"background":true') > 0
        AND turn.status IN ('Completed', 'Cancelled', 'Interrupted', 'Errored')
        AND COALESCE(json_extract(item.payload_json, '$.record.background'), json_extract(item.payload_json, '$.narrative.record.background')) = 1
        AND COALESCE(json_extract(item.payload_json, '$.record.status'), json_extract(item.payload_json, '$.narrative.record.status')) = 'running'
      ORDER BY item.thread_id, item.created_at, item.id
    `).all() as Record<string, unknown>[];
    return rows.map(heldBackgroundToolCallFromRow);
  }

  /**
   * List a visible thread's running background subagent calls, whatever their launching turn's status. A turn's
   * worker can be released before its ending is saved, so waiting for the ending would leave the call uncounted.
   */
  listRunningBackgroundSubagentIds(threadId: string): string[] {
    // The id range and substring test skip JSON parsing for calls that never ran in the background. The unary `+`
    // stops the id range from using the primary key, which statistics can make the planner prefer over the thread
    // index and so scan every thread's calls.
    const rows = this.db.prepare(`
      SELECT COALESCE(json_extract(item.payload_json, '$.record.id'), json_extract(item.payload_json, '$.narrative.record.id')) AS toolCallId
      FROM canonical_agent_items item
      JOIN threads thread ON thread.id = item.thread_id
      WHERE +item.id >= 'toolCall:' AND +item.id < 'toolCall;'
        AND item.thread_id = ?
        AND thread.deleted_at IS NULL
        AND instr(item.payload_json, '"background":true') > 0
        AND COALESCE(json_extract(item.payload_json, '$.record.background'), json_extract(item.payload_json, '$.narrative.record.background')) = 1
        AND COALESCE(json_extract(item.payload_json, '$.record.background_kind'), json_extract(item.payload_json, '$.narrative.record.background_kind')) = 'subagent'
        AND COALESCE(json_extract(item.payload_json, '$.record.status'), json_extract(item.payload_json, '$.narrative.record.status')) = 'running'
    `).all(threadId) as { toolCallId: unknown }[];
    return rows.map(({ toolCallId }) => {
      if (typeof toolCallId !== "string") throw new Error("Running background subagent row is malformed");
      return toolCallId;
    });
  }

  /** Return the given threads that no longer exist, keeping the input order. */
  listMissingThreadIds(threadIds: readonly string[]): string[] {
    const exists = this.db.prepare("SELECT 1 FROM threads WHERE id = ?");
    return threadIds.filter((threadId) => exists.get(threadId) === null);
  }

  /** Reopen an unmaterialized terminal checkpoint so ordinary interruption recovery can finish it. */
  reopenUnmaterializedTerminalCheckpoint(executionId: string): boolean {
    return this.db.transaction(() => {
      const checkpoint = this.loadCheckpoint(executionId);
      const turn = this.loadTurnByExecution(executionId);
      if (!checkpoint || !turn || !checkpoint.terminalOutcome) return false;
      const assistantProjection = this.loadTerminalProjection(turn.id).message;
      if (assistantProjection) return false;
      const terminalEvent = this.orm.select({ one: sql`1` })
        .from(canonicalAgentEvents)
        .where(and(
          eq(canonicalAgentEvents.executionId, executionId),
          sql`json_extract(${canonicalAgentEvents.envelopeJson}, '$.payload.type') IN (
            'turn.completed', 'turn.cancelled', 'turn.interrupted', 'turn.errored'
          )`,
        ))
        .limit(1)
        .get();
      if (terminalEvent) return false;
      const now = new Date().toISOString();
      const reopenedTurn = runChanges(
        this.orm.update(canonicalAgentTurns)
          .set({ status: "Running", endedAt: null, updatedAt: now })
          .where(and(
            eq(canonicalAgentTurns.id, turn.id),
            sql`${canonicalAgentTurns.status} IN ('Completed', 'Cancelled', 'Interrupted', 'Errored')`,
          )),
      );
      if (reopenedTurn.changes !== 1) return false;
      const reopenedCheckpoint = runChanges(
        this.orm.update(canonicalAgentIngestCheckpoints)
          .set({ phase: "running", terminalOutcome: null, error: null, updatedAt: now })
          .where(and(
            eq(canonicalAgentIngestCheckpoints.executionId, executionId),
            isNotNull(canonicalAgentIngestCheckpoints.terminalOutcome),
          )),
      );
      if (reopenedCheckpoint.changes !== 1) {
        throw new Error(`Unmaterialized terminal checkpoint was not reopened: ${executionId}`);
      }
      return true;
    })();
  }

  /** Load interrupted checkpoints that permit an explicit recovery action. */
  listInterruptedCheckpoints(): CanonicalAgentCheckpoint[] {
    const rows = this.orm.select({ ...getTableColumns(canonicalAgentIngestCheckpoints) })
      .from(canonicalAgentIngestCheckpoints)
      .innerJoin(canonicalAgentTurns, eq(canonicalAgentTurns.id, canonicalAgentIngestCheckpoints.turnId))
      .where(and(
        sql`${canonicalAgentIngestCheckpoints.terminalOutcome} IN ('interrupted', 'errored')`,
        sql`${canonicalAgentIngestCheckpoints.phase} IN ('interrupted', 'errored')`,
        sql`${canonicalAgentTurns.status} IN ('Interrupted', 'Errored')`,
      ))
      .orderBy(asc(canonicalAgentIngestCheckpoints.updatedAt), asc(canonicalAgentIngestCheckpoints.executionId))
      .limit(MAX_TURN_RECOVERIES + 1)
      .all();
    return this.boundedCheckpointRows(rows, "interrupted");
  }

  /** Load the canonical assistant projection needed to replay terminal post-commit effects. */
  loadTerminalProjection(turnId: string): { message: Message | null; toolCallCount: number } {
    return this.reads.loadTerminalProjection(turnId);
  }

  /** Keep terminal compatibility rows under their canonical parent ownership. */
  parentOwnedNarrative<T extends NarrativeEntry | ParentNarrativeRecoveryItem>(threadId: string, turnId: string, narrative: readonly T[]): readonly T[] {
    return this.codexCollaboration.parentOwnedNarrative(threadId, turnId, narrative);
  }

  /** Commit the canonical start of one ordinary user-triggered parent turn. */
  startParentTurn(input: CanonicalParentTurnStartInput): CanonicalAgentCommitResult {
    return this.parentLifecycle.start(input);
  }

  /** Load one canonical semantic item. */
  loadItem(itemId: string): AgentItem | null {
    const row = this.orm.select(canonicalItemRowSelection).from(canonicalAgentItems).where(eq(canonicalAgentItems.id, itemId)).get();
    return row ? this.itemFromRow(row) : null;
  }

  /** Load the one Codex child delegation sourced by a canonical parent item. */
  loadCodexChildDelegation(
    parentThreadId: string,
    parentItemId: string,
  ): CodexChildDelegation | null {
    return this.codexCollaboration.loadDelegation(parentThreadId, parentItemId);
  }

  /** Load the one Codex child delegation registered for an exact native receiver thread. */
  loadCodexChildDelegationByReceiverThreadId(nativeThreadId: string): CodexChildDelegation | null {
    return this.codexCollaboration.loadDelegationByReceiverThreadId(nativeThreadId);
  }

  /** Load one canonical collaboration action. */
  loadCollaborationAction(actionId: string): CollaborationAction | null {
    const row = this.orm.select().from(canonicalCollaborationActions)
      .where(eq(canonicalCollaborationActions.id, actionId))
      .get();
    return row ? this.actionFromRow(row) : null;
  }

  /** Load the unique collaboration action for one canonical source and native item identity. */
  loadCollaborationActionBySourceProviderIdentity(
    sourceThreadId: string,
    sourceTurnId: string,
    identity: ProviderIdentity,
  ): CollaborationAction | null {
    const parsedIdentity = ProviderIdentitySchema.parse(identity);
    if (parsedIdentity.scope !== "item") {
      throw new Error("Collaboration action lookup requires an item identity");
    }
    const rows = this.orm.select().from(canonicalCollaborationActions)
      .where(and(
        sql`EXISTS (
          SELECT 1
          FROM json_each(${canonicalCollaborationActions.providerIdentitiesJson}) AS provider_identity
          WHERE json_extract(provider_identity.value, '$.providerId') = ${parsedIdentity.providerId}
            AND json_extract(provider_identity.value, '$.scope') = ${parsedIdentity.scope}
            AND json_extract(provider_identity.value, '$.value') = ${parsedIdentity.value}
        )`,
        eq(canonicalCollaborationActions.sourceThreadId, sourceThreadId),
        eq(canonicalCollaborationActions.sourceTurnId, sourceTurnId),
      ))
      .limit(2)
      .all();
    if (rows.length > 1) {
      throw new Error(
        `Collaboration action identity is ambiguous: ${sourceThreadId}:${sourceTurnId}:${parsedIdentity.value}`,
      );
    }
    return rows[0] ? this.actionFromRow(rows[0]) : null;
  }

  /** Persist one directional action and its source item without inventing a Provider turn. */
  recordCollaborationAction(input: CollaborationActionInput): CollaborationAction {
    const source = this.collaborationSource(input);
    const target = this.collaborationTarget(input);
    const now = new Date().toISOString();
    const existing = this.loadCollaborationAction(input.actionId);
    const action = this.collaborationAction(input, source, target, existing, now);
    this.assertCollaborationActionIdentity(existing, action);
    const existingItem = this.collaborationSourceItem(input, source);
    const sourceItem = existingItem ?? this.newCollaborationSourceItem(input, source, now);
    this.commitCollaborationAction(input, source, action, sourceItem, existingItem);
    return action;
  }

  private collaborationSource(
    input: CollaborationActionInput,
  ): { sourceThread: AgentThread; sourceTurn: AgentTurn } {
    const sourceThread = this.loadThread(input.sourceThreadId);
    const sourceTurn = this.loadTurn(input.sourceTurnId);
    if (!sourceThread || !sourceTurn || sourceTurn.threadId !== sourceThread.id) {
      throw new Error(`Collaboration source turn is not canonical: ${input.sourceTurnId}`);
    }
    if (this.executionIdForTurn(sourceTurn.id) !== input.sourceExecutionId) {
      throw new Error(`Collaboration source execution does not own turn: ${input.sourceTurnId}`);
    }
    return { sourceThread, sourceTurn };
  }

  private collaborationTarget(
    input: CollaborationActionInput,
  ): { targetThread: AgentThread; targetTurnId?: string } {
    const targetThread = this.loadThread(input.targetThreadId);
    if (!targetThread) {
      throw new Error(`Collaboration target thread is not canonical: ${input.targetThreadId}`);
    }
    const activeTargetTurn = this.loadActiveTurn(targetThread.id);
    const targetTurn = input.targetTurnId ? this.loadTurn(input.targetTurnId) : null;
    this.assertCollaborationTargetTurn(input, targetThread, targetTurn);
    return {
      targetThread,
      ...(input.targetTurnId
        ? { targetTurnId: input.targetTurnId }
        : activeTargetTurn ? { targetTurnId: activeTargetTurn.id } : {}),
    };
  }

  private assertCollaborationTargetTurn(
    input: CollaborationActionInput,
    targetThread: AgentThread,
    targetTurn: AgentTurn | null,
  ): void {
    if (targetTurn && targetTurn.threadId !== targetThread.id) {
      throw new Error(`Collaboration target turn is not owned by target thread: ${input.targetTurnId}`);
    }
    if (input.targetTurnId && !targetTurn) {
      throw new Error(`Collaboration target turn is not canonical: ${input.targetTurnId}`);
    }
  }

  private collaborationAction(
    input: CollaborationActionInput,
    source: { sourceThread: AgentThread; sourceTurn: AgentTurn },
    target: { targetThread: AgentThread; targetTurnId?: string },
    existing: CollaborationAction | null,
    now: string,
  ): CollaborationAction {
    return {
      id: input.actionId,
      kind: input.kind,
      source: {
        threadId: source.sourceThread.id,
        turnId: source.sourceTurn.id,
        itemId: input.sourceItemId,
      },
      target: {
        threadId: target.targetThread.id,
        ...(target.targetTurnId ? { turnId: target.targetTurnId } : {}),
      },
      status: input.status,
      deliveryUnknown: false,
      providerIdentities: this.uniqueProviderIdentities(input.providerIdentities),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
  }

  private assertCollaborationActionIdentity(
    existing: CollaborationAction | null,
    action: CollaborationAction,
  ): void {
    if (!existing) return;
    if (
      existing.kind !== action.kind
      || existing.source.threadId !== action.source.threadId
      || existing.source.turnId !== action.source.turnId
      || existing.source.itemId !== action.source.itemId
      || existing.target.threadId !== action.target.threadId
    ) {
      throw new Error(`Collaboration action identity conflict: ${action.id}`);
    }
  }

  private collaborationSourceItem(
    input: CollaborationActionInput,
    source: { sourceThread: AgentThread; sourceTurn: AgentTurn },
  ): AgentItem | null {
    const existingItem = this.loadItem(input.sourceItemId);
    if (existingItem && (
      existingItem.threadId !== source.sourceThread.id || existingItem.turnId !== source.sourceTurn.id
    )) {
      throw new Error(`Collaboration source item identity conflict: ${input.sourceItemId}`);
    }
    return existingItem;
  }

  private newCollaborationSourceItem(
    input: CollaborationActionInput,
    source: { sourceThread: AgentThread; sourceTurn: AgentTurn },
    now: string,
  ): AgentItem {
    return {
      id: input.sourceItemId,
      threadId: source.sourceThread.id,
      turnId: source.sourceTurn.id,
      kind: "tool-call",
      providerIdentities: [...input.providerIdentities],
      payload: input.payload,
      createdAt: now,
      updatedAt: now,
    };
  }

  private commitCollaborationAction(
    input: CollaborationActionInput,
    source: { sourceThread: AgentThread; sourceTurn: AgentTurn },
    action: CollaborationAction,
    sourceItem: AgentItem,
    existingItem: AgentItem | null,
  ): void {
    const eventSuffix = hashCodexKey(`${input.actionId}:${input.status}:${action.target.turnId ?? "pending"}`);
    this.commit({
      threadId: source.sourceThread.id,
      turnId: source.sourceTurn.id,
      executionId: input.sourceExecutionId,
      phase: "running",
      events: [
        ...(existingItem ? [] : [this.itemDraft(
          input.sourceExecutionId,
          source.sourceThread,
          source.sourceTurn,
          sourceItem,
        )]),
        this.actionDraft(
          input.sourceExecutionId,
          source.sourceThread,
          action,
          `${input.sourceExecutionId}:collaboration:${eventSuffix}`,
        ),
      ],
    });
  }

  /** Read one owning parent's unique canonical descendant roster. */
  loadSubagentRoster(request: CanonicalChildRosterRequest): CanonicalChildRoster {
    const parsedRequest = CanonicalChildRosterRequestSchema().parse(request);
    const parent = this.loadThread(parsedRequest.owningParentThreadId);
    if (!parent) {
      return CanonicalChildRosterSchema().parse({
        owningParentThreadId: parsedRequest.owningParentThreadId,
        rosterRevision: 0,
        active: [],
        done: [],
      });
    }
    const rows = this.db.prepare(`
      WITH RECURSIVE descendants AS (
        SELECT child.*, 1 AS depth
        FROM canonical_agent_threads child
        WHERE child.parent_thread_id = ?
        UNION ALL
        SELECT child.*, descendants.depth + 1 AS depth
        FROM canonical_agent_threads child
        JOIN descendants ON descendants.id = child.parent_thread_id
        WHERE descendants.depth < ?
      ),
      unique_descendants AS (
        SELECT DISTINCT *
        FROM descendants
      ),
      latest_turns AS (
        SELECT turn.thread_id, turn.status, turn.ended_at, turn.updated_at
        FROM canonical_agent_turns turn
        JOIN unique_descendants descendant ON descendant.id = turn.thread_id
        WHERE NOT EXISTS (
          SELECT 1
          FROM canonical_agent_turns newer
          WHERE newer.thread_id = turn.thread_id
            AND (
              newer.updated_at > turn.updated_at
              OR (newer.updated_at = turn.updated_at AND newer.id > turn.id)
            )
        )
      ),
      first_started_turns AS (
        SELECT thread_id, MIN(started_at) AS started_at
        FROM canonical_agent_turns
        WHERE started_at IS NOT NULL
          AND thread_id IN (SELECT id FROM unique_descendants)
        GROUP BY thread_id
      ),
      classified AS (
        SELECT descendant.*,
          CASE WHEN descendant.activity_state IN ('Starting', 'Active')
            OR latest.status IN ('Pending', 'Running')
            THEN 1 ELSE 0 END AS is_active,
          first_started.started_at AS first_started_at,
          latest.ended_at AS latest_ended_at,
          latest.updated_at AS latest_turn_updated_at
        FROM unique_descendants descendant
        LEFT JOIN latest_turns latest ON latest.thread_id = descendant.id
        LEFT JOIN first_started_turns first_started ON first_started.thread_id = descendant.id
      ),
      active_rows AS (
        SELECT *
        FROM classified
        WHERE is_active = 1
        ORDER BY COALESCE(first_started_at, created_at) ASC, id ASC
        LIMIT ?
      ),
      done_rows AS (
        SELECT *
        FROM classified
        WHERE is_active = 0
        ORDER BY COALESCE(latest_ended_at, latest_turn_updated_at, updated_at) DESC,
          COALESCE(latest_turn_updated_at, updated_at) DESC,
          updated_at DESC,
          id DESC
        LIMIT MAX(0, ? - (SELECT COUNT(*) FROM active_rows))
      )
      SELECT * FROM active_rows
      UNION ALL
      SELECT * FROM done_rows
    `).all(
      parsedRequest.owningParentThreadId,
      CANONICAL_SUBAGENT_LINEAGE_MAX_DEPTH - 1,
      parsedRequest.limit,
      parsedRequest.limit,
    ) as Array<Record<string, unknown>>;
    if (rows.length === 0) {
      return this.emptySubagentRoster(parsedRequest.owningParentThreadId, parent.rosterRevision);
    }
    return this.projectSubagentRoster(parsedRequest, parent, rows);
  }

  /** Read a parent's unended canonical children without the display limit or item details. */
  loadLiveSubagentChildren(parentId: string): CanonicalChildActivity[] {
    return this.db.query<CanonicalChildActivity, [string]>(`
      SELECT child.id, child.activity_state AS activityState, latest.status AS latestTurnStatus, latest.ended_at AS endedAt
      ${liveSubagentChildrenFrom} AND ${subagentOwnerSql} = ?
    `).all(parentId);
  }

  /** Find the owning parents that may still have live canonical children. */
  liveSubagentParentIds(): string[] {
    return this.db.query<{ id: string }, []>(`
      SELECT DISTINCT ${subagentOwnerSql} AS id ${liveSubagentChildrenFrom}
    `).all().map(({ id }) => id);
  }

  private emptySubagentRoster(owningParentThreadId: string, rosterRevision: number): CanonicalChildRoster {
    return CanonicalChildRosterSchema().parse({
      owningParentThreadId,
      rosterRevision,
      active: [],
      done: [],
    });
  }

  /** Project the saved roster's metadata rules from accepted family records without storage. */
  projectAcceptedSubagentRoster(request: CanonicalChildRosterRequest, state: AgentModelState): CanonicalChildRoster {
    const parsed = CanonicalChildRosterRequestSchema().parse(request);
    const parent = state.threads[parsed.owningParentThreadId];
    if (!parent) return this.emptySubagentRoster(parsed.owningParentThreadId, 0);
    const family = Object.values(state.threads).filter((thread) => thread.id !== parent.id
      && thread.owningParentThreadId === parent.id);
    const turnsByThread = new Map<string, AgentTurn[]>();
    for (const turn of Object.values(state.turns)) {
      const turns = turnsByThread.get(turn.threadId) ?? [];
      turns.push(turn);
      turnsByThread.set(turn.threadId, turns);
    }
    const actionsByThread = new Map<string, CollaborationAction>();
    for (const action of Object.values(state.collaborationActions).sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))) actionsByThread.set(action.target.threadId, action);
    const lookup: SubagentRosterLookup = { threads: family, turnsByThread, actionsByThread,
      itemRows: Object.values(state.items).map((item) => ({ thread_id: item.threadId, created_at: item.createdAt, updated_at: item.updatedAt })),
      sourceItemsById: new Map(Object.entries(state.items)), ...this.classifySubagentRosterThreads(family, turnsByThread) };
    return this.projectRosterLookup(parsed, parent, lookup);
  }

  /** Recover family children that cannot outlive the provider that created them. */
  interruptSavedFamilyChildren(reason: string, kind: "running" | "turnless"): string[] {
    if (kind === "turnless") return this.closeSavedTurnlessChildren();
    const rows = this.orm.select().from(canonicalAgentTurns)
      .innerJoin(canonicalAgentThreads, eq(canonicalAgentThreads.id, canonicalAgentTurns.threadId))
      .where(and(eq(canonicalAgentTurns.status, "Running"), isNotNull(canonicalAgentThreads.parentThreadId)))
      .limit(MAX_TURN_RECOVERIES + 1).all();
    if (rows.length > MAX_TURN_RECOVERIES) throw new Error("Saved family recovery capacity reached");
    const interrupted: string[] = [];
    for (const row of rows) {
      const child = this.threadFromRow(row.canonical_agent_threads);
      const ownerId = child.owningParentThreadId ?? child.parentThreadId;
      if (!ownerId) throw new Error("Saved child has no family owner");
      this.interruptSavedChild(ownerId, child.id, reason);
      interrupted.push(child.id);
    }
    return interrupted;
  }

  private closeSavedTurnlessChildren(): string[] {
    const candidates = this.orm.select({ child: canonicalAgentThreads }).from(canonicalAgentThreads)
      .innerJoin(threads, eq(threads.id, canonicalAgentThreads.id))
      .where(and(isNotNull(canonicalAgentThreads.parentThreadId), isNull(threads.deletedAt),
        inArray(canonicalAgentThreads.activityState, ["Idle", "Starting", "Active"]),
        sql`NOT EXISTS (SELECT 1 FROM canonical_agent_turns WHERE thread_id = ${canonicalAgentThreads.id})`))
      .limit(MAX_TURN_RECOVERIES);
    const closed: string[] = [];
    for (let rows = candidates.all(); rows.length > 0; rows = candidates.all()) {
      for (const { child } of rows) {
        this.closeTurnlessChild(this.threadFromRow(child));
        closed.push(child.id);
      }
    }
    return closed;
  }

  private closeTurnlessChild(child: AgentThread): void {
    const executionId = syntheticThreadExecutionId(child.id);
    this.commit({ threadId: child.id, turnId: "", executionId, phase: "recovery", persistCheckpoint: false, events: [{
      eventId: `family-recovery:turnless:${child.id}`, routing: { threadId: child.id, executionId },
      sourceProviderId: child.providerId, sourceIdentities: [],
      payload: { type: "thread.recorded", thread: { ...child, activityState: "Closed", updatedAt: new Date().toISOString() } },
    }] });
  }

  private interruptSavedChild(ownerId: string, childId: string, reason: string): void {
    const state = this.loadState(ownerId);
    const prepared = new AcceptedCodexCollaboration(state).prepareChildInterruption({ childThreadId: childId, error: reason });
    if (!prepared.turn || prepared.changes.length === 0) return;
    const ownerTurn = this.familyOwnerTurn(state, prepared.turn, ownerId);
    if (!ownerTurn.executionId) throw new Error("Saved child owner has no execution identity");
    const execution = { threadId: ownerId, turnId: ownerTurn.id, executionId: ownerTurn.executionId };
    const changes = prepared.changes.map((change) => {
      if (change.kind === "diagnostic") throw new Error("Child recovery prepared an unrelated diagnostic");
      return change;
    });
    this.commit({ ...execution, phase: "recovery", persistCheckpoint: false, events: [{
      eventId: `family-recovery:${prepared.turn.executionId}`, routing: execution,
      sourceProviderId: state.threads[ownerId]?.providerId ?? "server", sourceIdentities: [],
      payload: { type: "collaboration.observed", changes },
    }] });
  }

  private familyOwnerTurn(state: AgentModelState, turn: AgentTurn, ownerId: string): AgentTurn {
    const seen = new Set<string>();
    let current = turn;
    while (current.threadId !== ownerId) {
      if (seen.has(current.id) || current.trigger.kind !== "child") throw new Error("Saved child has invalid turn lineage");
      seen.add(current.id);
      const parent = state.turns[current.trigger.sourceTurnId];
      if (!parent || parent.threadId !== current.trigger.sourceThreadId) throw new Error("Saved child parent turn is missing");
      current = parent;
    }
    return current;
  }

  private projectSubagentRoster(
    request: CanonicalChildRosterRequest,
    parent: AgentThread,
    rows: Array<Record<string, unknown>>,
  ): CanonicalChildRoster {
    return this.projectRosterLookup(request, parent, this.loadSubagentRosterLookup(rows));
  }

  private projectRosterLookup(request: CanonicalChildRosterRequest, parent: AgentThread,
    lookup: SubagentRosterLookup): CanonicalChildRoster {
    const rosterRows = lookup.threads.map((thread) => this.projectSubagentRosterRow(
      request,
      thread,
      lookup,
    ));
    const { active, done } = this.partitionSubagentRosterRows(rosterRows, lookup.activeIds);
    const retainedActive = active.slice(0, request.limit);
    const retainedDone = done.slice(0, Math.max(0, request.limit - retainedActive.length));
    return CanonicalChildRosterSchema().parse({
      owningParentThreadId: request.owningParentThreadId,
      rosterRevision: parent.rosterRevision,
      active: retainedActive,
      done: retainedDone,
    });
  }

  private loadSubagentRosterLookup(rows: Array<Record<string, unknown>>): SubagentRosterLookup {
    const threads = rows.map((row) => this.threadFromRow(this.threadRowFromSql(row)));
    const turnsByThread = this.loadSubagentRosterTurns(threads);
    const itemRows = this.loadSubagentRosterItemRows(threads);
    const { actionsByThread, actionRows } = this.loadSubagentRosterActions(threads);
    const sourceItemsById = this.loadSubagentRosterSourceItems(actionRows);
    return {
      threads,
      turnsByThread,
      itemRows,
      actionsByThread,
      sourceItemsById,
      ...this.classifySubagentRosterThreads(threads, turnsByThread),
    };
  }

  private loadSubagentRosterTurns(threads: readonly AgentThread[]): Map<string, AgentTurn[]> {
    const threadIds = threads.map((thread) => thread.id);
    const turnsByThread = new Map<string, AgentTurn[]>();
    const turnRows = threadIds.length === 0 ? [] : this.orm.select().from(canonicalAgentTurns)
      .where(inArray(canonicalAgentTurns.threadId, threadIds))
      .orderBy(asc(canonicalAgentTurns.createdAt), asc(canonicalAgentTurns.id))
      .all();
    for (const row of turnRows) {
      const turn = this.turnFromRow(row);
      const turns = turnsByThread.get(turn.threadId) ?? [];
      turns.push(turn);
      turnsByThread.set(turn.threadId, turns);
    }
    return turnsByThread;
  }

  private loadSubagentRosterItemRows(threads: readonly AgentThread[]): Array<Record<string, unknown>> {
    const threadIds = threads.map((thread) => thread.id);
    if (threadIds.length === 0) return [];
    return this.orm.select(canonicalItemRowSelection).from(canonicalAgentItems)
      .where(inArray(canonicalAgentItems.threadId, threadIds))
      .all() as Array<Record<string, unknown>>;
  }

  private loadSubagentRosterActions(threads: readonly AgentThread[]): {
    actionsByThread: Map<string, CollaborationAction>;
    actionRows: Array<Record<string, unknown>>;
  } {
    const threadIds = threads.map((thread) => thread.id);
    const actionsByThread = new Map<string, CollaborationAction>();
    const actionRows = threadIds.length === 0 ? [] : this.orm.select().from(canonicalCollaborationActions)
      .where(inArray(canonicalCollaborationActions.targetThreadId, threadIds))
      .orderBy(asc(canonicalCollaborationActions.createdAt), asc(canonicalCollaborationActions.id))
      .all() as Array<Record<string, unknown>>;
    for (const row of actionRows) {
      const action = this.actionFromRow(row);
      actionsByThread.set(action.target.threadId, action);
    }
    return { actionsByThread, actionRows };
  }

  private loadSubagentRosterSourceItems(
    actionRows: readonly Record<string, unknown>[],
  ): Map<string, AgentItem> {
    const sourceItemIds = [...new Set(actionRows
      .map((row) => row.sourceItemId)
      .filter((value): value is string => typeof value === "string" && value.length > 0))];
    const sourceItemsById = new Map<string, AgentItem>();
    if (sourceItemIds.length === 0) return sourceItemsById;
    const sourceRows = this.orm.select(canonicalItemRowSelection).from(canonicalAgentItems)
      .where(inArray(canonicalAgentItems.id, sourceItemIds))
      .all() as Array<Record<string, unknown>>;
    for (const row of sourceRows) {
      const item = this.itemFromRow(row);
      sourceItemsById.set(item.id, item);
    }
    return sourceItemsById;
  }

  private classifySubagentRosterThreads(
    threads: readonly AgentThread[],
    turnsByThread: ReadonlyMap<string, readonly AgentTurn[]>,
  ): SubagentRosterActivity {
    const activeIds = new Set<string>();
    const latestTurns = new Map<string, AgentTurn | null>();
    for (const thread of threads) {
      const latest = [...(turnsByThread.get(thread.id) ?? [])]
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id))[0]
        ?? null;
      latestTurns.set(thread.id, latest);
      if (
        thread.activityState === "Starting"
        || thread.activityState === "Active"
        || latest?.status === "Pending"
        || latest?.status === "Running"
      ) activeIds.add(thread.id);
    }
    return { latestTurns, activeIds };
  }

  private projectSubagentRosterRow(
    request: CanonicalChildRosterRequest,
    thread: AgentThread,
    lookup: SubagentRosterLookup,
  ): CanonicalChildRow {
    const turns = lookup.turnsByThread.get(thread.id) ?? [];
    const latestTurn = lookup.latestTurns.get(thread.id) ?? null;
    const source = this.subagentRosterSource(thread.id, lookup);
    const timestamps = this.subagentRosterTimestamps(thread, turns, source.action, lookup.itemRows);
    const sourceFields = this.subagentRosterSourceFields(source.action, source.sourceItem?.payload ?? {});
    return {
      ...this.subagentRosterRowBase(
        request,
        thread,
        latestTurn,
        timestamps.startedAt,
        timestamps.updatedAt,
        lookup.threads,
      ),
      ...sourceFields,
      stepCount: lookup.itemRows.filter((row) => {
        if (row.threadId !== thread.id || row.kind !== "tool-call") return false;
        const item = this.itemFromRow(row);
        const record = this.subagentRosterToolRecord(item.payload);
        return (record?.tool_name ?? item.payload.toolName) !== "Agent";
      }).length,
      ...this.subagentRosterIdentities(thread, source),
      ...this.subagentRosterActivityFields(thread.id, lookup),
    };
  }

  private subagentRosterTimestamps(
    thread: AgentThread,
    turns: readonly AgentTurn[],
    action: CollaborationAction | undefined,
    itemRows: readonly Record<string, unknown>[],
  ): { startedAt: string; updatedAt: string } {
    return {
      startedAt: this.subagentRosterStartedAt(turns, thread.createdAt),
      updatedAt: this.maxSubagentTimestamp([
        thread.updatedAt,
        ...turns.map((turn) => turn.updatedAt),
        ...this.subagentRosterItemTimes(thread.id, itemRows),
        action?.updatedAt,
      ], thread.updatedAt),
    };
  }

  private subagentRosterIdentities(
    thread: AgentThread,
    source: { action: CollaborationAction | undefined; sourceItem: AgentItem | undefined },
  ): Pick<CanonicalChildRow, "providerIdentities" | "sourceProviderIdentities"> {
    return {
      providerIdentities: this.uniqueProviderIdentities([
        ...thread.providerIdentities,
        ...(source.action?.providerIdentities ?? []),
        ...(source.sourceItem?.providerIdentities ?? []),
      ]),
      sourceProviderIdentities: this.uniqueProviderIdentities(source.sourceItem?.providerIdentities ?? []),
    };
  }

  private subagentRosterActivityFields(
    threadId: string,
    lookup: SubagentRosterLookup,
  ): Pick<CanonicalChildRow, "hasActiveDescendant" | "canStop"> {
    const active = lookup.activeIds.has(threadId);
    return {
      hasActiveDescendant: !active && this.subagentHasActiveDescendant(threadId, lookup),
      canStop: false,
    };
  }

  private subagentRosterSource(
    threadId: string,
    lookup: SubagentRosterLookup,
  ): { action: CollaborationAction | undefined; sourceItem: AgentItem | undefined } {
    const action = lookup.actionsByThread.get(threadId);
    return {
      action,
      sourceItem: action ? lookup.sourceItemsById.get(action.source.itemId) : undefined,
    };
  }

  private subagentRosterStartedAt(turns: readonly AgentTurn[], fallback: string): string {
    return turns
      .map((turn) => turn.startedAt)
      .filter((value): value is string => value !== null)
      .sort()[0] ?? fallback;
  }

  private subagentRosterItemTimes(
    threadId: string,
    itemRows: readonly Record<string, unknown>[],
  ): string[] {
    return itemRows
      .filter((row) => row.thread_id === threadId)
      .flatMap((row) => [String(row.created_at), String(row.updated_at)]);
  }

  private maxSubagentTimestamp(
    values: readonly (string | null | undefined)[],
    fallback: string,
  ): string {
    return values.filter((value): value is string => typeof value === "string")
      .sort((left, right) => right.localeCompare(left))[0] ?? fallback;
  }

  private subagentRosterRowBase(
    request: CanonicalChildRosterRequest,
    thread: AgentThread,
    latestTurn: AgentTurn | null,
    startedAt: string,
    updatedAt: string,
    threads: readonly AgentThread[],
  ): Omit<CanonicalChildRow, "sourceItemId" | "task" | "identity" | "model" | "reasoning" | "providerIdentities" | "sourceProviderIdentities" | "hasActiveDescendant" | "canStop" | "stepCount"> {
    const latestTurnStatus = latestTurn?.status ?? null;
    return {
      id: thread.id,
      parentThreadId: thread.parentThreadId ?? request.owningParentThreadId,
      provider: SubagentRosterProviderSchema.parse(thread.providerId),
      rootThreadId: thread.rootThreadId,
      owningParentThreadId: thread.owningParentThreadId ?? request.owningParentThreadId,
      lineage: this.subagentLineage(request.owningParentThreadId, thread, threads),
      activityState: thread.activityState,
      latestTurnStatus,
      startedAt,
      updatedAt,
      endedAt: latestTurn?.endedAt ?? null,
      terminalOutcome: canonicalSubagentTerminalOutcome(latestTurnStatus),
    };
  }

  private subagentRosterSourceFields(
    action: CollaborationAction | undefined,
    payload: Record<string, unknown>,
  ): Pick<CanonicalChildRow, "sourceItemId"> & SubagentRosterMetadata {
    const sourceItemId = action?.source.itemId;
    return {
      ...(sourceItemId ? { sourceItemId } : {}),
      ...this.subagentRosterMetadata(payload),
    };
  }

  private subagentRosterMetadata(payload: Record<string, unknown>): SubagentRosterMetadata {
    const record = this.subagentRosterToolRecord(payload);
    const metadata: SubagentRosterMetadata = {};
    this.setSubagentRosterText(
      metadata,
      "task",
      this.firstSubagentRosterValue(payload.description, record?.subagent_prompt, record?.input_summary),
    );
    this.setSubagentRosterText(metadata, "identity", this.firstSubagentRosterValue(payload.identity, record?.display_name));
    this.setSubagentRosterText(metadata, "model", this.firstSubagentRosterValue(payload.model, record?.model));
    this.setSubagentRosterText(
      metadata,
      "reasoning",
      this.firstSubagentRosterValue(payload.reasoningEffort, record?.reasoning_effort),
    );
    return metadata;
  }

  private firstSubagentRosterValue(...values: unknown[]): unknown {
    return values.find((value) => typeof value === "string" && value.trim().length > 0);
  }

  private subagentRosterToolRecord(payload: Record<string, unknown>): Record<string, unknown> | undefined {
    return payload.projection === "toolCall"
      && payload.record !== null
      && typeof payload.record === "object"
      && !Array.isArray(payload.record)
      ? payload.record as Record<string, unknown>
      : undefined;
  }

  private setSubagentRosterText(
    metadata: SubagentRosterMetadata,
    key: keyof SubagentRosterMetadata,
    value: unknown,
  ): void {
    const text = this.subagentRosterText(value);
    if (text) metadata[key] = text;
  }

  private subagentRosterText(value: unknown): string | undefined {
    return typeof value === "string" && value.trim().length > 0 ? value : undefined;
  }

  private subagentLineage(
    owningParentThreadId: string,
    thread: AgentThread,
    threads: readonly AgentThread[],
  ): string[] {
    const chain = [thread.id];
    const seen = new Set(chain);
    let current = thread.parentThreadId;
    while (current && !seen.has(current) && chain.length < CANONICAL_SUBAGENT_LINEAGE_MAX_DEPTH) {
      chain.push(current);
      seen.add(current);
      current = threads.find((candidate) => candidate.id === current)?.parentThreadId;
    }
    if (!chain.includes(owningParentThreadId)) chain.push(owningParentThreadId);
    const lineage = chain.reverse();
    return lineage.length <= CANONICAL_SUBAGENT_LINEAGE_MAX_DEPTH
      ? lineage
      : [lineage[0]!, ...lineage.slice(-(CANONICAL_SUBAGENT_LINEAGE_MAX_DEPTH - 1))];
  }

  private subagentHasActiveDescendant(threadId: string, lookup: SubagentRosterLookup): boolean {
    return lookup.threads.some((candidate) => this.isActiveSubagentDescendant(threadId, candidate, lookup));
  }

  private isActiveSubagentDescendant(
    threadId: string,
    candidate: AgentThread,
    lookup: SubagentRosterLookup,
  ): boolean {
    if (!lookup.activeIds.has(candidate.id) || candidate.id === threadId) return false;
    let current = candidate.parentThreadId;
    const seen = new Set<string>();
    while (current && !seen.has(current)) {
      if (current === threadId) return true;
      seen.add(current);
      current = lookup.threads.find((thread) => thread.id === current)?.parentThreadId;
    }
    return false;
  }

  private partitionSubagentRosterRows(
    rosterRows: readonly CanonicalChildRow[],
    activeIds: ReadonlySet<string>,
  ): { active: CanonicalChildRow[]; done: CanonicalChildRow[] } {
    const active = rosterRows
      .filter((row) => activeIds.has(row.id))
      .sort((left, right) => left.startedAt.localeCompare(right.startedAt) || left.id.localeCompare(right.id));
    const done = rosterRows
      .filter((row) => !activeIds.has(row.id))
      .sort((left, right) => (
        (right.endedAt ?? right.updatedAt).localeCompare(left.endedAt ?? left.updatedAt)
        || right.id.localeCompare(left.id)
      ));
    return { active, done };
  }

  /** Resolve one owned child and its latest native identities without mutating canonical state. */
  loadCanonicalChildStopTarget(request: CanonicalSubagentStopRequest): CanonicalChildStopTarget | null {
    const rows = this.db.prepare(`
      WITH RECURSIVE descendants(id, depth) AS (
        SELECT id, 1
        FROM canonical_agent_threads
        WHERE id = ?
        UNION ALL
        SELECT child.id, descendants.depth + 1
        FROM canonical_agent_threads child
        JOIN descendants ON descendants.id = child.parent_thread_id
        WHERE descendants.depth < ?
      )
      SELECT child.*
      FROM canonical_agent_threads child
      WHERE child.id = ?
        AND child.id IN (SELECT id FROM descendants)
        AND child.id <> ?
        AND child.owning_parent_thread_id = ?
      LIMIT 1
    `).all(
      request.owningParentThreadId,
      CANONICAL_SUBAGENT_LINEAGE_MAX_DEPTH - 1,
      request.childThreadId,
      request.owningParentThreadId,
      request.owningParentThreadId,
    ) as Array<Record<string, unknown>>;
    const row = rows[0];
    if (!row) return null;
    const childThread = this.threadFromRow(this.threadRowFromSql(row));
    const turnRows = this.orm.select().from(canonicalAgentTurns)
      .where(eq(canonicalAgentTurns.threadId, childThread.id))
      .orderBy(desc(canonicalAgentTurns.updatedAt), desc(canonicalAgentTurns.id))
      .all();
    const latestTurn = turnRows[0] ? this.turnFromRow(turnRows[0]) : null;
    const nativeThreadId = childThread.providerIdentities.find((identity) => (
      identity.providerId === childThread.providerId
      && identity.scope === "thread"
      && identity.provenance === "native"
    ))?.value ?? null;
    const nativeTurnId = latestTurn?.providerIdentities.find((identity) => (
      identity.providerId === childThread.providerId
      && identity.scope === "turn"
      && identity.provenance === "native"
    ))?.value ?? null;
    return { childThread, latestTurn, nativeThreadId, nativeTurnId };
  }

  /** Load bounded active descendants so parent stop can evaluate each target independently. */
  loadCanonicalChildStopTargets(owningParentThreadId: string): CanonicalChildStopTarget[] {
    const rows = this.db.prepare(`
      WITH RECURSIVE descendants(id, depth) AS (
        SELECT id, 1
        FROM canonical_agent_threads
        WHERE parent_thread_id = ?
        UNION ALL
        SELECT child.id, descendants.depth + 1
        FROM canonical_agent_threads child
        JOIN descendants ON descendants.id = child.parent_thread_id
        WHERE descendants.depth < ?
      ), latest_turns AS (
        SELECT turns.thread_id, turns.status,
          ROW_NUMBER() OVER (PARTITION BY turns.thread_id ORDER BY turns.updated_at DESC, turns.id DESC) AS row_number
        FROM canonical_agent_turns turns
        JOIN descendants ON descendants.id = turns.thread_id
      )
      SELECT descendants.id
      FROM descendants
      JOIN latest_turns ON latest_turns.thread_id = descendants.id AND latest_turns.row_number = 1
      WHERE latest_turns.status = 'Running'
      ORDER BY depth DESC, id ASC
      LIMIT ?
    `).all(
      owningParentThreadId,
      CANONICAL_SUBAGENT_LINEAGE_MAX_DEPTH - 1,
      CANONICAL_SUBAGENT_ROSTER_MAX_CHILDREN,
    ) as Array<{ id: string }>;
    return rows.flatMap(({ id }) => {
      const target = this.loadCanonicalChildStopTarget({
        owningParentThreadId,
        childThreadId: id,
      });
      return target ? [target] : [];
    });
  }

  /** Load one sub-agent stop target through the generic lifecycle durability port. */
  loadSubagentStopTarget(request: CanonicalSubagentStopRequest): SubagentStopTarget | null {
    return this.loadCanonicalChildStopTarget(request);
  }

  /** Load active sub-agent stop targets through the generic lifecycle durability port. */
  loadActiveSubagentStopTargets(owningParentThreadId: string): SubagentStopTarget[] {
    return this.loadCanonicalChildStopTargets(owningParentThreadId);
  }

  /** Record interrupted state for every still-running sub-agent after a parent stop. */
  interruptSubagentTurns(childThreadIds: readonly string[], reason: string): void {
    for (const childThreadId of childThreadIds) {
      this.finishCanonicalChildTurn({ childThreadId, outcome: "interrupted", error: reason });
    }
  }

  /** Persist a generic sub-agent interruption through the durable child-turn owner. */
  finishSubagentTurn(input: {
    childThreadId: string;
    nativeTurnId: string;
    outcome: "interrupted";
    error: string;
  }): AgentTurn {
    return this.finishCodexChildTurn(input);
  }

  /** Provision one Starting child and one directional Dispatched action exactly once. */
  startCodexChildDelegation(input: CodexChildDelegationInput): CodexChildDelegation {
    return this.codexCollaboration.startDelegation(input);
  }

  /** Mark a child delivery as unknown without making the uncertain child reusable. */
  markCodexChildDeliveryUnknown(input: CodexChildDeliveryInput): CodexChildDelegation {
    return this.codexCollaboration.markDeliveryUnknown(input);
  }

  /** Mark a provider-confirmed child rejection as failed and unavailable. */
  markCodexChildDeliveryRejected(input: CodexChildDeliveryInput): CodexChildDelegation {
    return this.codexCollaboration.markDeliveryRejected(input);
  }

  /** Mark dispatched child deliveries as uncertain when their owning execution cannot be resumed. */
  markUnresolvedCodexChildDeliveriesUnknown(executionId: string): string[] {
    return this.codexCollaboration.markUnresolvedDeliveriesUnknown(executionId, MAX_TURN_RECOVERIES);
  }

  /** Create a linked replacement child for a failed or uncertain delivery. */
  retryCodexChildDelegation(input: CodexChildRetryInput): CodexChildDelegation {
    return this.codexCollaboration.retryDelegation(input);
  }

  /** Add exact Codex receiver-thread identities to a provisional delegation. */
  registerCodexReceiverThreadIds(
    input: CodexChildIdentityInput & { receiverThreadIds: readonly string[] },
  ): CodexChildDelegation {
    return this.codexCollaboration.registerReceiverThreadIds(input);
  }

  /** Bind a child only when its native thread identity is an exact registered receiver. */
  bindCodexChildIdentity(input: CodexChildIdentityInput): CodexChildDelegation {
    return this.codexCollaboration.bindChildIdentity(input);
  }

  /** Create and start the canonical child turn after exact native turn evidence. */
  startCodexChildTurn(input: CodexChildTurnStartInput): AgentTurn {
    return this.codexCollaboration.startChildTurn(input);
  }

  /** Persist one child message, reasoning item, tool call, or tool result exactly once. */
  recordCodexChildItem(input: CodexChildItemInput): AgentItem {
    return this.codexCollaboration.recordChildItem(input);
  }

  /**
   * Upsert the current structured parent narrative recovery projection before
   * its corresponding provider event reaches the renderer.
   *
   * Items commit as `item.recorded` envelopes instead of silent writes so
   * subscribed replicas observe every mutation between snapshots.
   */
  recordParentNarrativeRecovery(
    input: ParentNarrativeRecoveryCommitInput,
  ): boolean {
    const prepared = this.prepareParentNarrativeRecovery(input);
    if (prepared === undefined) return false;
    if (prepared === null) return true;
    const envelopes: CanonicalAgentEventEnvelope[] = [];
    runBoundedWriteBatchesSync(this.narrativeRecoveryBatches(prepared, envelopes));
    if (envelopes.length > 0) this.publish(envelopes);
    this.dropDiscardedNarrativeItems(prepared.discardedItemIds);
    return true;
  }

  /** The writer worker yields between committed recovery batches so other SQLite writers can proceed. */
  async recordParentNarrativeRecoveryYielding(
    input: ParentNarrativeRecoveryCommitInput,
    // A macrotask-only yield can reacquire SQLite before another connection's busy waiter wakes.
    yieldControl: () => Promise<void> = () => new Promise<void>((resolve) => setTimeout(resolve, 2)),
  ): Promise<boolean> {
    const prepared = this.prepareParentNarrativeRecovery(input);
    if (prepared === undefined) return false;
    if (prepared === null) return true;
    const envelopes: CanonicalAgentEventEnvelope[] = [];
    await runBoundedWriteBatches({
      ...this.narrativeRecoveryBatches(prepared, envelopes),
      beginImmediate: true,
      yieldControl,
    });
    if (envelopes.length > 0) this.publish(envelopes);
    this.dropDiscardedNarrativeItems(prepared.discardedItemIds);
    return true;
  }

  /** Commits one `item.recorded` draft per batch row so the elapsed-bounded batcher keeps its pacing. */
  private narrativeRecoveryBatches(
    prepared: {
      commit: Omit<CanonicalAgentCommitInput, "events">;
      drafts: readonly CanonicalAgentEventDraft[];
    },
    envelopes: CanonicalAgentEventEnvelope[],
  ): RunBoundedWriteBatchesInput<CanonicalAgentEventDraft> {
    return {
      db: this.db,
      items: [...prepared.drafts],
      limits: ACTIVE_TURN_WRITE_BATCH_LIMITS,
      byteLength: (draft) => Buffer.byteLength(JSON.stringify(draft), "utf8"),
      write: (draft) => envelopes.push(
        ...this.commitInsideTransaction({ ...prepared.commit, events: [draft] }).events,
      ),
    };
  }

  /** A crash between the tombstone envelope and the delete leaves the tombstone, which is already the correct end state. */
  private dropDiscardedNarrativeItems(itemIds: readonly string[]): void {
    for (const itemId of itemIds) {
      this.displayMaterializer.discardItem(itemId);
      this.orm.delete(canonicalAgentItems).where(eq(canonicalAgentItems.id, itemId)).run();
    }
  }

  /** Completes the canonical-to-display startup migration before provider recovery begins. */
  async materializeConversationDisplay(): Promise<void> {
    await this.displayMaterializer.runToCompletion();
  }

  /**
   * Resolve the recovery input into commit-scoped item drafts.
   * Returns undefined when the turn is unknown, null when there is nothing to write.
   */
  private prepareParentNarrativeRecovery(
    input: ParentNarrativeRecoveryCommitInput,
  ): { commit: Omit<CanonicalAgentCommitInput, "events">; drafts: CanonicalAgentEventDraft[]; discardedItemIds: string[] } | null | undefined {
    const turn = this.loadTurnByExecution(input.executionId);
    if (!turn) return undefined;
    const thread = this.loadThread(turn.threadId);
    if (!thread) throw new Error(`Canonical parent thread not found: ${turn.threadId}`);
    const checkpoint = this.loadCheckpoint(input.executionId);
    if (!checkpoint) throw new Error(`Canonical parent checkpoint was not found: ${input.executionId}`);
    if (checkpoint.terminalOutcome) return null;
    const drafts = this.parentNarrativeRecoveryDrafts(input, thread, turn);
    if (drafts.length === 0) return null;
    return {
      commit: {
        threadId: thread.id,
        turnId: turn.id,
        executionId: input.executionId,
        phase: checkpoint.phase,
      },
      drafts,
      discardedItemIds: [...(input.discardedItemIds ?? [])],
    };
  }

  /** Build recovery semantics using the same preparation as the accepted owner. */
  private parentNarrativeRecoveryDrafts(
    input: ParentNarrativeRecoveryCommitInput,
    thread: AgentThread,
    turn: AgentTurn,
  ): CanonicalAgentEventDraft[] {
    return prepareParentNarrativeRecoveryEvents({
      recovery: input, thread, turn, findItem: (id) => this.loadItem(id),
    });
  }

  /** Load the newest durable structured narrative snapshot for an unfinished parent turn. */
  loadParentNarrativeRecovery(turnId: string): ParentNarrativeRecoveryItem[] {
    const rows = this.orm.select({ payloadJson: canonicalAgentItems.payloadJson })
      .from(canonicalAgentItems)
      .where(and(
        eq(canonicalAgentItems.turnId, turnId),
        sql`json_extract(${canonicalAgentItems.payloadJson}, '$.projection') = 'narrativeRecovery'`,
      ))
      .orderBy(asc(canonicalAgentItems.createdAt), asc(canonicalAgentItems.id))
      .all();
    return rows.map((row) => (
      ParentNarrativeRecoveryItemSchema().parse(
        (JSON.parse(row.payloadJson) as { narrative: unknown }).narrative,
      )
    )).sort((left, right) => (
      left.record.sort_order - right.record.sort_order || left.record.id.localeCompare(right.record.id)
    ));
  }

  /** Persist one child terminal outcome while preserving the first terminal state. */
  finishCodexChildTurn(input: CodexChildTurnFinishInput): AgentTurn {
    return this.codexCollaboration.finishChildTurn(input);
  }

  /** Terminalize the latest running canonical child turn by its durable thread identity. */
  finishCanonicalChildTurn(input: CanonicalChildTurnFinishInput): AgentTurn | null {
    return this.codexCollaboration.finishLatestChildTurn(input);
  }

  /** Commit the first terminal result and its message and narrative projection. */
  finishParentTurn(input: CanonicalParentTurnFinishInput): CanonicalAgentCommitResult {
    return this.parentLifecycle.finish(input);
  }

  /** Load the accepted user input for one canonical turn. */
  loadUserMessage(turnId: string): Message | null {
    return this.reads.loadUserMessage(turnId);
  }

  /** Persist a native provider cursor for an unfinished execution. */
  recordNativeCursor(executionId: string, nativeCursor: ProviderIdentity): boolean {
    const cursor = ProviderIdentitySchema.parse(nativeCursor);
    const result = runChanges(this.orm.update(canonicalAgentIngestCheckpoints)
      .set({ nativeCursorJson: JSON.stringify(cursor), updatedAt: new Date().toISOString() })
      .where(and(
        eq(canonicalAgentIngestCheckpoints.executionId, executionId),
        isNull(canonicalAgentIngestCheckpoints.terminalOutcome),
      )));
    return result.changes === 1;
  }

  /** Record that one unfinished execution cannot be proved safe after restart. */
  interruptUnfinishedExecution(
    executionId: string,
    reason: string,
    cause: InterruptionCause,
    stagedAssistant?: Message,
    finalizeCompatibility?: (
      assistant: Message,
      narrative: readonly ParentNarrativeRecoveryItem[],
    ) => void,
    recoveredNarrative: readonly ParentNarrativeRecoveryItem[] = [],
    recoveryIncidentId?: string,
    endedAt?: string,
    ending: Pick<ParentTurnInterruptionInput, "stop" | "notice"> = {},
  ): CanonicalAgentCommitResult {
    return this.parentLifecycle.interrupt({
      executionId,
      reason,
      cause,
      stagedAssistant,
      finalizeCompatibility,
      recoveredNarrative,
      recoveryIncidentId,
      endedAt,
      ...ending,
    } satisfies ParentTurnInterruptionInput);
  }

  /** Replace recovery items with canonical terminal narrative records in the interruption transaction. */
  private interruptedNarrativeProjectionEvents(input: {
    checkpoint: CanonicalAgentCheckpoint;
    thread: AgentThread;
    executionId: string;
    narrative: readonly ParentNarrativeRecoveryItem[];
    endedAt: string;
  }): CanonicalAgentEventDraft[] {
    const turn = this.loadTurn(input.checkpoint.turnId);
    if (!turn) throw new Error(`Canonical turn not found: ${input.checkpoint.turnId}`);
    return input.narrative.map((item) => {
      const itemId = item.kind === "toolCall"
        ? `toolCall:${item.record.id}`
        : `${item.kind}:${item.record.id}`;
      const parentItemId = item.kind === "toolCall" && item.record.parent_tool_call_id
        ? `toolCall:${item.record.parent_tool_call_id}`
        : undefined;
      const projection = item.kind === "toolCall"
        ? "toolCall"
        : item.kind === "narrationSegment"
          ? "narrationSegment"
          : item.kind;
      return this.itemDraft(input.executionId, input.thread, turn, {
        id: itemId,
        threadId: input.thread.id,
        turnId: turn.id,
        ...(parentItemId ? { parentItemId } : {}),
        kind: item.kind === "toolCall"
          ? "tool-call"
          : item.kind === "narrationSegment"
            ? "reasoning"
            : "system",
        providerIdentities: turn.providerIdentities,
        payload: { projection, record: item.record },
        createdAt: item.kind === "approval" ? item.record.decided_at : item.record.started_at,
        updatedAt: input.endedAt,
      }, `${input.executionId}:recovery-narrative:${itemId}`);
    });
  }

  /** Persist a terminal parent turn in bounded transactions; the writer-local hook joins each batch transaction. */
  async finishParentTurnBatched(
    input: CanonicalParentTurnFinishInput,
    onBatchWrite?: (batch: CanonicalTerminalBatchWrite) => void,
  ): Promise<CanonicalAgentBatchedCommitResult> {
    const checkpoint = this.loadCheckpoint(input.executionId);
    if (checkpoint?.terminalOutcome) {
      return this.confirmedParentTerminalBatch(checkpoint, input.threadId);
    }
    return this.writeParentTerminalBatches(input, checkpoint, onBatchWrite);
  }

  private confirmedParentTerminalBatch(
    checkpoint: CanonicalAgentCheckpoint,
    threadId: string,
  ): CanonicalAgentBatchedCommitResult {
    this.db.transaction(() => this.retireParentNarrativeRecovery(checkpoint.turnId))();
    const thread = this.loadThread(threadId);
    return {
      outcome: "terminal-outcome-confirmed",
      conversationRevision: thread?.conversationRevision ?? 0,
      rosterRevision: thread?.rosterRevision ?? 0,
      acceptedThrough: checkpoint.lastAcceptedSequence,
      durableThrough: checkpoint.lastDurableSequence,
      events: [],
      writeBatches: { batches: 0, rows: 0, bytes: 0 },
    };
  }

  private async writeParentTerminalBatches(
    input: CanonicalParentTurnFinishInput,
    checkpoint: CanonicalAgentCheckpoint | null,
    onBatchWrite?: (batch: CanonicalTerminalBatchWrite) => void,
  ): Promise<CanonicalAgentBatchedCommitResult> {
    const projection = input.projectTurn();
    const endedAt = new Date().toISOString();
    const drafts = this.parentTurnTerminalEvents(input, projection, endedAt);
    const terminalRevision = this.parentTerminalRevision(input.threadId, drafts);
    const batchOverheadBytes = this.parentTerminalBatchOverhead(input, checkpoint);
    const terminalEventId = `${input.executionId}:turn.${input.outcome}`;
    const state = this.newParentTerminalBatchState();
    const writeBatches = await runBoundedWriteBatches({
      db: this.db,
      items: drafts,
      limits: ACTIVE_TURN_WRITE_BATCH_LIMITS,
      batchOverheadRows: 3,
      batchOverheadBytes,
      rowCount: (draft) => draft.payload.type === "item.recorded"
        || draft.payload.type === "collaboration-action.recorded"
        ? 2
        : 1,
      byteLength: (draft) => Buffer.byteLength(JSON.stringify(draft), "utf8"),
      onBatchStarted: () => this.startParentTerminalBatch(state, input),
      write: (draft) => this.writeParentTerminalBatchDraft(
        state,
        input,
        draft,
        terminalRevision,
        terminalEventId,
      ),
      onBatchFinishing: () => this.finishParentTerminalBatch(state, input, terminalRevision, onBatchWrite),
      onBatchCommitted: () => this.publishParentTerminalBatch(state),
    });
    return this.parentTerminalBatchResult(state, writeBatches);
  }

  private parentTerminalRevision(
    threadId: string,
    drafts: readonly CanonicalAgentEventDraft[],
  ): number {
    const partialRevision = this.orm
      .select({ durableRevision: canonicalAgentEvents.durableRevision })
      .from(canonicalAgentEvents)
      .where(eq(canonicalAgentEvents.eventId, drafts[0]!.eventId))
      .get();
    return partialRevision?.durableRevision ?? (this.loadThread(threadId)?.conversationRevision ?? 0) + 1;
  }

  private parentTerminalBatchOverhead(
    input: CanonicalParentTurnFinishInput,
    checkpoint: CanonicalAgentCheckpoint | null,
  ): number {
    return Buffer.byteLength(JSON.stringify({
      thread: this.loadThread(input.threadId),
      turn: this.loadTurn(input.turnId),
      checkpoint,
    }), "utf8");
  }

  private newParentTerminalBatchState(): ParentTerminalBatchState {
    return {
      latest: null,
      published: [],
      pendingPublication: [],
      modelState: null,
      checkpoint: null,
      acceptedAt: "",
      acceptedSequence: 0,
      changed: false,
      wrote: false,
      terminal: false,
      ignoredTerminal: false,
    };
  }

  private startParentTerminalBatch(
    state: ParentTerminalBatchState,
    input: CanonicalParentTurnFinishInput,
  ): void {
    this.loadParentTerminalBatchState(state, input);
    state.acceptedAt = new Date().toISOString();
    state.changed = false;
    state.wrote = false;
    state.terminal = false;
    state.ignoredTerminal = false;
  }

  private loadParentTerminalBatchState(
    state: ParentTerminalBatchState,
    input: CanonicalParentTurnFinishInput,
  ): void {
    const modelState = createAgentModelState();
    const thread = this.loadThread(input.threadId);
    if (thread) modelState.threads[thread.id] = thread;
    const turnRow = this.loadCommitTurnStatement.get({ id: input.turnId, threadId: input.threadId });
    if (turnRow) {
      const turn = this.turnFromRow(turnRow);
      modelState.turns[turn.id] = turn;
    }
    state.checkpoint = this.loadCheckpoint(input.executionId);
    state.acceptedSequence = state.checkpoint?.lastAcceptedSequence
      ?? this.lastAcceptedSequence(input.executionId);
    if (state.acceptedSequence > 0) {
      modelState.lastAcceptedSequenceByExecution[input.executionId] = state.acceptedSequence;
    }
    // Every draft costs at least one row, bounding the sequences this transaction can accept.
    this.addSequenceCollisions(
      modelState,
      input.executionId,
      state.acceptedSequence + 1,
      state.acceptedSequence + ACTIVE_TURN_WRITE_BATCH_LIMITS.maxRows,
    );
    state.modelState = modelState;
  }

  private writeParentTerminalBatchDraft(
    state: ParentTerminalBatchState,
    input: CanonicalParentTurnFinishInput,
    draft: CanonicalAgentEventDraft,
    terminalRevision: number,
    terminalEventId: string,
  ): void {
    const terminal = draft.eventId === terminalEventId;
    if (terminal) input.finalizeCompatibility?.();
    if (this.parentTerminalBatchContains(draft)) return;
    const accepted = this.acceptParentTerminalBatchEvent(state, draft, terminalRevision);
    this.persistParentTerminalBatchEvent(state, accepted.event);
    this.trackParentTerminalBatchEvent(state, accepted, terminal);
  }

  private parentTerminalBatchContains(draft: CanonicalAgentEventDraft): boolean {
    const existingRow = this.orm
      .select({ envelopeJson: canonicalAgentEvents.envelopeJson })
      .from(canonicalAgentEvents)
      .where(eq(canonicalAgentEvents.eventId, draft.eventId))
      .get();
    if (!existingRow) return false;
    this.assertDuplicateMatches(
      draft,
      CanonicalAgentEventEnvelopeSchema.parse(JSON.parse(existingRow.envelopeJson)),
    );
    return true;
  }

  private acceptParentTerminalBatchEvent(
    state: ParentTerminalBatchState,
    draft: CanonicalAgentEventDraft,
    terminalRevision: number,
  ): ParentTerminalBatchEvent {
    const modelState = state.modelState;
    if (!modelState) throw new Error("Canonical batch state was not initialized");
    state.acceptedSequence += 1;
    const event = this.createEnvelope(draft, state.acceptedSequence, terminalRevision, state.acceptedAt);
    const reduction = reduceAgentEventBatch(modelState, [event]);
    if (reduction.outcome === "rejected") {
      throw new Error(`Canonical event ${reduction.eventId} rejected: ${reduction.reason}`);
    }
    const [application] = this.applyIndividually(modelState, [event]);
    state.ignoredTerminal ||= application?.outcome === "terminal-outcome-confirmed";
    state.modelState = reduction.state;
    this.updateParentTerminalBatchRevision(
      state,
      reduction.appliedCount,
      terminalRevision,
      draft.routing.threadId,
    );
    return { event, application };
  }

  private updateParentTerminalBatchRevision(
    state: ParentTerminalBatchState,
    appliedCount: number,
    terminalRevision: number,
    threadId: string,
  ): void {
    if (appliedCount === 0) return;
    const modelState = this.parentTerminalBatchModelState(state);
    const thread = modelState.threads[threadId];
    if (thread) {
      state.modelState = {
        ...modelState,
        threads: {
          ...modelState.threads,
          [thread.id]: {
            ...thread,
            conversationRevision: terminalRevision,
            updatedAt: state.acceptedAt,
          },
        },
      };
    }
    state.changed = true;
  }

  private persistParentTerminalBatchEvent(
    state: ParentTerminalBatchState,
    event: CanonicalAgentEventEnvelope,
  ): void {
    const modelState = this.parentTerminalBatchModelState(state);
    if (event.payload.type === "item.recorded") {
      const item = modelState.items[event.payload.item.id];
      if (item) this.persistItem(item);
    } else if (event.payload.type === "collaboration-action.recorded") {
      const action = modelState.collaborationActions[event.payload.collaborationAction.id];
      if (action) this.persistAction(action);
    }
    this.insertEvent(event);
  }

  private trackParentTerminalBatchEvent(
    state: ParentTerminalBatchState,
    accepted: ParentTerminalBatchEvent,
    terminal: boolean,
  ): void {
    if (accepted.application?.outcome === "applied") {
      state.pendingPublication.push(accepted.event);
      state.published.push(accepted.event);
    }
    state.wrote = true;
    state.terminal ||= terminal;
  }

  private finishParentTerminalBatch(
    state: ParentTerminalBatchState,
    input: CanonicalParentTurnFinishInput,
    terminalRevision: number,
    onBatchWrite?: (batch: CanonicalTerminalBatchWrite) => void,
  ): void {
    const modelState = this.parentTerminalBatchModelState(state);
    if (!state.wrote) {
      state.latest = this.duplicateParentTerminalBatchResult(modelState, input.threadId, state.acceptedSequence);
      return;
    }
    this.persistParentTerminalBatchState(state, input);
    this.persistParentTerminalBatchCheckpoint(state, input);
    if (state.terminal) {
      this.foldTurnContentTails(input.turnId);
      this.displayMaterializer.materializeItems(this.assistantItemIds(input));
      this.retireParentNarrativeRecovery(input.turnId);
    }
    onBatchWrite?.({
      durableSequence: state.acceptedSequence,
      publishedSequences: state.pendingPublication.map((event) => event.acceptedSequence),
      terminal: state.terminal,
    });
    state.latest = this.committedParentTerminalBatchResult(state, input.threadId, terminalRevision);
  }

  private foldTurnContentTails(turnId: string): void {
    const rows = this.orm.select(canonicalItemRowSelection).from(canonicalAgentItems)
      .where(and(eq(canonicalAgentItems.turnId, turnId), sql`EXISTS (SELECT 1 FROM canonical_agent_item_content_appends tail
        WHERE tail.item_id = ${canonicalAgentItems.id})`))
      .all();
    for (const row of rows) this.persistItem(this.itemFromRow(row));
  }

  private parentTerminalBatchModelState(state: ParentTerminalBatchState): AgentModelState {
    if (!state.modelState) throw new Error("Canonical batch state was not initialized");
    return state.modelState;
  }

  private duplicateParentTerminalBatchResult(
    modelState: AgentModelState,
    threadId: string,
    acceptedSequence: number,
  ): Omit<CanonicalAgentBatchedCommitResult, "writeBatches"> {
    const thread = modelState.threads[threadId];
    return {
      outcome: "duplicate",
      conversationRevision: thread?.conversationRevision ?? 0,
      rosterRevision: thread?.rosterRevision ?? 0,
      acceptedThrough: acceptedSequence,
      durableThrough: acceptedSequence,
      events: [],
    };
  }

  private persistParentTerminalBatchState(
    state: ParentTerminalBatchState,
    input: CanonicalParentTurnFinishInput,
  ): void {
    if (!state.changed) return;
    const modelState = this.parentTerminalBatchModelState(state);
    const thread = modelState.threads[input.threadId];
    if (thread) this.persistThread(thread);
    this.persistParentTerminalBatchTurn(modelState, input);
  }

  private persistParentTerminalBatchTurn(
    modelState: AgentModelState,
    input: CanonicalParentTurnFinishInput,
  ): void {
    const turn = modelState.turns[input.turnId];
    if (turn?.threadId === input.threadId) this.persistTurn(turn, input.executionId);
  }

  private persistParentTerminalBatchCheckpoint(
    state: ParentTerminalBatchState,
    input: CanonicalParentTurnFinishInput,
  ): void {
    this.persistCheckpoint({
      executionId: input.executionId,
      threadId: input.threadId,
      turnId: input.turnId,
      lastAcceptedSequence: state.acceptedSequence,
      lastDurableSequence: state.acceptedSequence,
      nativeCursor: state.checkpoint?.nativeCursor ?? null,
      phase: state.terminal ? input.outcome : "running",
      terminalOutcome: state.terminal ? input.outcome : null,
      error: state.terminal ? input.error ?? null : null,
      updatedAt: state.acceptedAt,
    });
  }

  private committedParentTerminalBatchResult(
    state: ParentTerminalBatchState,
    threadId: string,
    terminalRevision: number,
  ): Omit<CanonicalAgentBatchedCommitResult, "writeBatches"> {
    const thread = this.parentTerminalBatchModelState(state).threads[threadId];
    return {
      outcome: !state.changed && state.ignoredTerminal
        ? "terminal-outcome-confirmed"
        : "committed",
      conversationRevision: thread?.conversationRevision ?? terminalRevision,
      rosterRevision: thread?.rosterRevision ?? 0,
      acceptedThrough: state.acceptedSequence,
      durableThrough: state.acceptedSequence,
      events: [],
    };
  }

  private publishParentTerminalBatch(state: ParentTerminalBatchState): void {
    if (state.pendingPublication.length === 0) return;
    const events = state.pendingPublication.splice(0);
    this.recordCanonicalDiagnostics(events);
    this.publish(events);
  }

  private parentTerminalBatchResult(
    state: ParentTerminalBatchState,
    writeBatches: WriteBatchResult,
  ): CanonicalAgentBatchedCommitResult {
    const committed = state.latest;
    if (!committed) throw new Error("Canonical terminal batch did not contain an event");
    return { ...committed, events: state.published, writeBatches };
  }

  /** Remove the unfinished-turn recovery representation once a terminal projection is durable. */
  private retireParentNarrativeRecovery(turnId: string): void {
    const recoveryProjection = sql`json_extract(${canonicalAgentItems.payloadJson}, '$.projection') IN ('narrativeRecovery', 'narrativeRecoveryDiscarded')`;
    const items = this.orm.select({ id: canonicalAgentItems.id }).from(canonicalAgentItems)
      .where(and(eq(canonicalAgentItems.turnId, turnId), recoveryProjection))
      .all();
    for (const item of items) this.displayMaterializer.discardItem(item.id);
    this.orm.delete(canonicalAgentItems)
      .where(and(eq(canonicalAgentItems.turnId, turnId), recoveryProjection))
      .run();
  }

  /** Load canonical message and narrative items for one paginated conversation page. */
  loadConversationProjection(
    threadId: string,
    limit: number,
    before?: number,
    after?: number,
  ): CanonicalConversationProjection {
    return this.reads.loadConversationProjection(threadId, limit, before, after);
  }


  private parentTurnStartEvents(
    input: {
      thread: { id: string; workspaceId: string; providerId: string; createdAt: string };
      turnId: string;
      executionId: string;
      permissionMode: "supervised" | "full";
      approvalReviewMode?: "manual" | "automatic";
      approvalReviewReason?: string;
      providerIdentities: readonly ProviderIdentity[];
    },
    message: Message,
    startedAt: string,
    attemptOf: string | null,
  ): CanonicalAgentEventDraft[] {
    const sourceIdentities = [...input.providerIdentities];
    const routing = { threadId: input.thread.id, turnId: input.turnId, executionId: input.executionId };
    const itemId = `message:${message.id}`;
    return [
      {
        eventId: `${input.executionId}:thread`,
        routing: { threadId: input.thread.id, executionId: input.executionId },
        sourceProviderId: input.thread.providerId,
        sourceIdentities,
        payload: {
          type: "thread.recorded",
          thread: {
            id: input.thread.id,
            workspaceId: input.thread.workspaceId,
            rootThreadId: input.thread.id,
            providerId: input.thread.providerId,
            providerIdentities: sourceIdentities,
            activityState: "Active",
            conversationRevision: 0,
            // Recovery rejects older roster revisions when the parent starts another turn.
            rosterRevision: this.loadThread(input.thread.id)?.rosterRevision ?? 0,
            createdAt: input.thread.createdAt,
            updatedAt: startedAt,
          },
        },
      },
      {
        eventId: `${input.executionId}:turn-created`,
        routing,
        sourceProviderId: input.thread.providerId,
        sourceIdentities,
        payload: {
          type: "turn.created",
          turn: {
            id: input.turnId,
            attemptOf,
            threadId: input.thread.id,
            status: "Pending",
            trigger: { kind: "user" },
            permissionMode: input.permissionMode,
            approvalReviewMode: input.approvalReviewMode ?? "manual",
            approvalReviewReason: input.approvalReviewReason ?? "manual-requested",
            providerIdentities: sourceIdentities,
            startedAt: null,
            providerStartedAt: null,
            endedAt: null,
            ending: null,
            createdAt: startedAt,
            updatedAt: startedAt,
          },
        },
      },
      {
        eventId: `${input.executionId}:turn-started`,
        routing,
        sourceProviderId: input.thread.providerId,
        sourceIdentities,
        payload: { type: "turn.started", startedAt },
      },
      {
        eventId: `${input.executionId}:item:${itemId}`,
        routing: { ...routing, itemId },
        sourceProviderId: input.thread.providerId,
        sourceIdentities,
        payload: {
          type: "item.recorded",
          item: {
            id: itemId,
            threadId: input.thread.id,
            turnId: input.turnId,
            kind: "message",
            providerIdentities: sourceIdentities,
            payload: { projection: "message", message },
            createdAt: message.timestamp,
            updatedAt: message.timestamp,
          },
        },
      },
    ];
  }

  private parentTurnTerminalEvents(
    input: CanonicalParentTerminalEventInput,
    projection: CanonicalParentTurnProjection | null,
    endedAt: string,
  ): CanonicalAgentEventDraft[] {
    const sourceIdentities = [...input.providerIdentities];
    const events = this.parentIdentityRefreshEvents(input, sourceIdentities, endedAt);
    this.appendTerminalProjectionEvents(events, input, projection);
    events.push(this.parentTerminalEvent(input, sourceIdentities, endedAt));
    return events;
  }

  private parentIdentityRefreshEvents(
    input: CanonicalParentTerminalEventInput,
    sourceIdentities: ProviderIdentity[],
    endedAt: string,
  ): CanonicalAgentEventDraft[] {
    const currentThread = this.loadThread(input.threadId);
    if (!currentThread || JSON.stringify(currentThread.providerIdentities) === JSON.stringify(sourceIdentities)) {
      return [];
    }
    return [{
      eventId: `${input.executionId}:thread-identity`,
      routing: { threadId: input.threadId, executionId: input.executionId },
      sourceProviderId: input.providerId,
      sourceIdentities,
      payload: {
        type: "thread.recorded",
        thread: { ...currentThread, providerIdentities: sourceIdentities, updatedAt: endedAt },
      },
    }];
  }

  private appendTerminalProjectionEvents(
    events: CanonicalAgentEventDraft[],
    input: CanonicalParentTerminalEventInput,
    projection: CanonicalParentTurnProjection | null,
  ): void {
    if (!projection) return;
    if (projection.message) events.push(this.messageProjectionItemEvent(input, projection.message));
    const ownedToolCallIds = this.codexCollaboration.ownedToolCallIds(input.threadId, input.turnId, projection.narrative);
    for (const entry of projection.narrative) {
      const item = this.narrativeProjectionItem(entry, ownedToolCallIds);
      if (item) events.push(this.projectionItemEvent(input, item));
    }
  }

  private messageProjectionItemEvent(
    input: CanonicalParentTerminalEventInput,
    message: Message,
  ): CanonicalAgentEventDraft {
    return this.projectionItemEvent(input, {
      id: `message:${message.id}`,
      kind: "message",
      payload: { projection: "message", message },
      createdAt: message.timestamp,
    });
  }

  private narrativeProjectionItem(
    entry: NarrativeEntry,
    ownedToolCallIds: ReadonlySet<string>,
  ): {
    id: string;
    kind: AgentItem["kind"];
    payload: Record<string, unknown>;
    createdAt: string;
    parentItemId?: string;
  } | null {
    if (entry.kind === "assistantMessage") return null;
    if (entry.kind === "toolCall" && ownedToolCallIds.has(entry.record.id)) return null;
    return {
      id: `${entry.kind}:${entry.record.id}`,
      kind: narrativeItemKind(entry.kind),
      payload: { projection: entry.kind, record: entry.record },
      createdAt: entry.kind === "approval" ? entry.record.decided_at : entry.record.started_at,
      ...narrativeParentItem(entry),
    };
  }

  private parentTerminalEvent(
    input: CanonicalParentTerminalEventInput,
    sourceIdentities: ProviderIdentity[],
    endedAt: string,
  ): CanonicalAgentEventDraft {
    const payload = withTurnEnding(parentTerminalPayload(input.outcome, input.error, endedAt), input.ending, input.providerId);
    return {
      eventId: `${input.executionId}:${payload.type}`,
      routing: { threadId: input.threadId, turnId: input.turnId, executionId: input.executionId },
      sourceProviderId: input.providerId,
      sourceIdentities,
      payload,
    };
  }

  private projectionItemEvent(
    input: {
      threadId: string;
      turnId: string;
      executionId: string;
      providerId: string;
      providerIdentities: readonly ProviderIdentity[];
    },
    item: {
      id: string;
      kind: AgentItem["kind"];
      payload: Record<string, unknown>;
      createdAt: string;
      parentItemId?: string;
    },
  ): CanonicalAgentEventDraft {
    return {
      eventId: `${input.executionId}:terminal-item:${item.id}:${hashCodexKey(JSON.stringify(item))}`,
      routing: {
        threadId: input.threadId,
        turnId: input.turnId,
        executionId: input.executionId,
        itemId: item.id,
      },
      sourceProviderId: input.providerId,
      sourceIdentities: [...input.providerIdentities],
      payload: {
        type: "item.recorded",
        item: {
          id: item.id,
          threadId: input.threadId,
          turnId: input.turnId,
          ...(item.parentItemId ? { parentItemId: item.parentItemId } : {}),
          kind: item.kind,
          providerIdentities: [...input.providerIdentities],
          payload: item.payload,
          createdAt: item.createdAt,
          updatedAt: item.createdAt,
        },
      },
    };
  }

  private createEnvelope(
    draft: CanonicalAgentEventDraft,
    acceptedSequence: number,
    durableRevision: number,
    timestamp: string,
  ): CanonicalAgentEventEnvelope {
    const payload = draft.payload.type === "thread.recorded"
      ? {
          ...draft.payload,
          thread: {
            ...draft.payload.thread,
            conversationRevision: durableRevision,
          },
        }
      : draft.payload;
    return CanonicalAgentEventEnvelopeSchema.parse({
      ...draft,
      sourceIdentities: [...draft.sourceIdentities],
      acceptedSequence,
      durableRevision,
      serverTimestamps: { acceptedAt: timestamp, persistedAt: timestamp },
      payload,
    });
  }

  private assertDuplicateMatches(
    draft: CanonicalAgentEventDraft,
    stored: CanonicalAgentEventEnvelope,
  ): void {
    // Build the draft exactly as it was stored so schema defaults and key order
    // match; a raw draft omits defaulted fields such as a turn's attemptOf.
    const replayed = this.createEnvelope(
      draft,
      stored.acceptedSequence,
      stored.durableRevision,
      stored.serverTimestamps.acceptedAt,
    );
    if (JSON.stringify(duplicateIdentity(replayed)) !== JSON.stringify(duplicateIdentity(stored))) {
      throw new Error(`Canonical event identity conflict: ${draft.eventId}`);
    }
  }

  private boundIngestBatch(
    input: CanonicalAgentCommitInput,
    events: readonly CanonicalAgentEventDraft[],
    checkpoint: CanonicalAgentCheckpoint | null,
  ): readonly CanonicalAgentEventDraft[] {
    if (events.length > CANONICAL_AGENT_EVENT_BATCH_MAX) {
      throw new StructuralIngestOverflow(
        input,
        checkpoint?.lastAcceptedSequence ?? 0,
        checkpoint?.lastDurableSequence ?? 0,
      );
    }
    return events;
  }

  private isTerminalPayload(payload: CanonicalAgentEvent): boolean {
    return payload.type === "turn.completed"
      || payload.type === "turn.cancelled"
      || payload.type === "turn.interrupted"
      || payload.type === "turn.errored"
      || payload.type === "ingest.overflow";
  }

  private recordIngestOverflow(
    input: CanonicalAgentCommitInput,
    acceptedStoppingSequence: number,
    durableStoppingSequence: number,
  ): CanonicalAgentCommitResult {
    const checkpoint = this.loadCheckpoint(input.executionId);
    if (!checkpoint) {
      throw new Error(
        `Canonical semantic batch exceeds ${CANONICAL_AGENT_EVENT_BATCH_MAX} events`,
      );
    }
    const turn = this.loadTurn(input.turnId);
    const thread = this.loadThread(input.threadId);
    if (!turn || !thread) throw new Error("Canonical overflow target is not durable");
    const result = this.commit({
      threadId: input.threadId,
      turnId: input.turnId,
      executionId: input.executionId,
      phase: "ingest_overflow",
      terminalOutcome: "errored",
      error: "ingest_overflow",
      events: [{
        eventId: `${input.executionId}:ingest-overflow`,
        routing: {
          threadId: input.threadId,
          turnId: input.turnId,
          executionId: input.executionId,
        },
        sourceProviderId: thread.providerId,
        sourceIdentities: thread.providerIdentities,
        payload: this.storedIngestOverflow(input.executionId) ?? {
          type: "ingest.overflow",
          endedAt: new Date().toISOString(),
          acceptedStoppingSequence,
          durableStoppingSequence,
        },
      }],
    });
    return result;
  }

  /** Returns the durable overflow payload so a repeated overflow dedupes instead of conflicting. */
  private storedIngestOverflow(
    executionId: string,
  ): Extract<CanonicalAgentEvent, { type: "ingest.overflow" }> | null {
    const row = this.orm.select({ envelopeJson: canonicalAgentEvents.envelopeJson })
      .from(canonicalAgentEvents)
      .where(eq(canonicalAgentEvents.eventId, `${executionId}:ingest-overflow`))
      .get();
    if (!row) return null;
    const payload = CanonicalAgentEventEnvelopeSchema.parse(JSON.parse(row.envelopeJson)).payload;
    return payload.type === "ingest.overflow" ? payload : null;
  }

  private commitStructuralOverflow(error: StructuralIngestOverflow): CanonicalAgentCommitResult {
    const overflow = this.recordIngestOverflow(
      error.input,
      error.acceptedStoppingSequence,
      error.durableStoppingSequence,
    );
    error.input.onOverflow?.();
    return { ...overflow, outcome: "ingest-overflow" };
  }

  private recordCanonicalDiagnostics(events: readonly CanonicalAgentEventEnvelope[]): void {
    for (const event of events) {
      const turnId = event.routing.turnId;
      if (!turnId) continue;
      const terminal = this.isTerminalPayload(event.payload);
      this.diagnostics.record({
        turnId,
        executionId: event.routing.executionId,
        source: "canonical",
        event,
        terminal,
      });
      if (terminal) {
        this.turnIdByExecution.delete(event.routing.executionId);
      }
    }
  }

  private publishEventGroups(
    groups: readonly (readonly CanonicalAgentEventEnvelope[])[],
  ): void {
    for (const group of groups) {
      if (group.length === 0) continue;
      const threadId = group[0]?.routing.threadId;
      if (!threadId || group.some((event) => event.routing.threadId !== threadId)) {
        throw new Error("Canonical publication group must contain one thread");
      }
      this.publish(group);
    }
  }

  private cacheTurnExecution(executionId: string, turnId: string): void {
    this.turnIdByExecution.delete(executionId);
    this.turnIdByExecution.set(executionId, turnId);
    if (this.turnIdByExecution.size <= CANONICAL_EXECUTION_DIAGNOSTIC_INDEX_CAPACITY) return;
    const oldestExecutionId = this.turnIdByExecution.keys().next().value as string | undefined;
    if (oldestExecutionId) this.turnIdByExecution.delete(oldestExecutionId);
  }

  private applyIndividually(
    state: AgentModelState,
    events: readonly CanonicalAgentEventEnvelope[],
  ): EventApplication[] {
    const applications: EventApplication[] = [];
    let nextState = state;
    for (const event of events) {
      const result = reduceAgentEvent(nextState, event);
      applications.push({ event, outcome: result.outcome });
      if (result.outcome !== "routing-conflict" && result.outcome !== "sequence-conflict") {
        nextState = result.state;
      }
    }
    return applications;
  }

  /** Load only the persisted reducer dependencies for one new semantic batch. */
  private loadCommitState(
    threadId: string,
    checkpoint: CanonicalAgentEventStoreCheckpoint | null,
    events: readonly CanonicalAgentEventEnvelope[],
  ): AgentModelState {
    const state = events.some((event) => event.payload.type === "collaboration.observed")
      ? this.loadState(threadId, checkpoint?.executionId)
      : this.loadNarrowCommitState(threadId, checkpoint, events);
    this.addCommitAppendBases(state, events);
    return state;
  }

  private loadNarrowCommitState(
    threadId: string,
    checkpoint: CanonicalAgentEventStoreCheckpoint | null,
    events: readonly CanonicalAgentEventEnvelope[],
  ): AgentModelState {
    const state = createAgentModelState();
    const thread = this.loadThread(threadId);
    if (thread) state.threads[thread.id] = thread;
    this.addCommitChildThreadState(state, events);
    this.addCommitTurnState(state, events);
    if (events.some((event) => event.payload.type === "turn.response-bound")) this.addItemState(state, threadId);
    // Item and action reducers replace their records, so prior rows cannot affect this batch.
    this.addCommitSequenceState(state, checkpoint, events);
    return state;
  }

  private addCommitAppendBases(state: AgentModelState, events: readonly CanonicalAgentEventEnvelope[]): void {
    this.appendBases.clear();
    const recorded = new Set<string>();
    for (const event of events) {
      if (event.payload.type === "item.recorded") recorded.add(event.payload.item.id);
      const itemId = event.payload.type === "item.content-appended" ? event.routing.itemId : undefined;
      if (!itemId || recorded.has(itemId) || this.appendBases.has(itemId)) continue;
      const base = state.items[itemId] ?? this.contentTail.appendBase(itemId, (id) => this.loadItem(id));
      if (!base) continue;
      state.items[itemId] = base;
      this.appendBases.set(itemId, base);
    }
  }

  private addCommitChildThreadState(
    state: AgentModelState,
    events: readonly CanonicalAgentEventEnvelope[],
  ): void {
    const childIdsByParent = new Map<string, Set<string>>();
    for (const event of events) {
      const childThreadId = this.commitChildThreadId(event);
      if (!childThreadId) continue;
      const parentThreadId = event.routing.threadId;
      const childIds = childIdsByParent.get(parentThreadId) ?? new Set<string>();
      childIds.add(childThreadId);
      childIdsByParent.set(parentThreadId, childIds);
    }
    for (const [parentThreadId, childIds] of childIdsByParent) {
      for (const childThreadId of childIds) {
        const row = this.loadCommitChildThreadStatement.get({
          id: childThreadId,
          parentThreadId,
        });
        if (!row) continue;
        const child = this.threadFromRow(row);
        state.threads[child.id] = child;
      }
    }
  }

  private commitChildThreadId(event: CanonicalAgentEventEnvelope): string | null {
    if (event.payload.type === "child-thread.recorded") {
      return event.payload.parentThreadId === event.routing.threadId
        ? event.payload.childThread.id
        : null;
    }
    if (event.payload.type === "child-thread.bound") {
      return event.payload.parentThreadId === event.routing.threadId
        ? event.payload.childThreadId
        : null;
    }
    return null;
  }

  private addCommitTurnState(
    state: AgentModelState,
    events: readonly CanonicalAgentEventEnvelope[],
  ): void {
    const first = events[0];
    if (!first) return;
    const turnIds = new Set<string>();
    for (const event of events) {
      const turnId = this.commitTurnId(event);
      if (turnId) turnIds.add(turnId);
    }
    for (const turnId of turnIds) {
      const row = this.loadCommitTurnStatement.get({
        id: turnId,
        threadId: first.routing.threadId,
      });
      if (!row) continue;
      const turn = this.turnFromRow(row);
      state.turns[turn.id] = turn;
    }
  }

  private commitTurnId(event: CanonicalAgentEventEnvelope): string | null {
    if (event.payload.type === "turn.created") return event.payload.turn.id;
    return TURN_ROUTED_COMMIT_EVENT_TYPES.has(event.payload.type) ? event.routing.turnId ?? null : null;
  }

  private addCommitSequenceState(
    state: AgentModelState,
    checkpoint: CanonicalAgentEventStoreCheckpoint | null,
    events: readonly CanonicalAgentEventEnvelope[],
  ): void {
    const first = events[0];
    if (!first) return;
    const acceptedSequences = events.map((event) => event.acceptedSequence);
    const firstAcceptedSequence = Math.min(...acceptedSequences);
    const lastAcceptedSequence = Math.max(...acceptedSequences);
    this.addSequenceCollisions(state, first.routing.executionId, firstAcceptedSequence, lastAcceptedSequence);

    const acceptedSequence = checkpoint?.lastAcceptedSequence
      ?? this.lastAcceptedSequence(first.routing.executionId);
    if (acceptedSequence > 0) {
      state.lastAcceptedSequenceByExecution[first.routing.executionId] = acceptedSequence;
    }
  }

  private addSequenceCollisions(
    state: AgentModelState,
    executionId: string,
    minSequence: number,
    maxSequence: number,
  ): void {
    const existing = this.loadCommitSequenceCollisionStatement.all({ executionId, minSequence, maxSequence });
    for (const event of existing) {
      state.appliedEventIds[event.eventId] = true;
      state.acceptedInputEventIds[`${executionId}:${event.acceptedSequence}`] = event.eventId;
    }
  }

  private lastAcceptedSequence(executionId: string): number {
    const row = this.loadLastAcceptedSequenceStatement.get({ executionId });
    return row?.acceptedSequence ?? 0;
  }

  private loadState(threadId: string, executionId?: string): AgentModelState {
    const state = createAgentModelState();
    this.addFamilyState(state, threadId);
    this.addCheckpointState(state, executionId);
    return state;
  }

  private addFamilyState(state: AgentModelState, threadId: string): void {
    const seen = new Set<string>();
    const pending = [threadId];
    for (const id of pending) {
      if (seen.has(id)) continue;
      seen.add(id);
      this.addThreadState(state, id);
      this.addTurnState(state, id);
      this.addItemState(state, id);
      this.addCollaborationActionState(state, id);
      this.addEventState(state, id);
      for (const thread of Object.values(state.threads)) if (thread.parentThreadId === id) pending.push(thread.id);
    }
  }

  private addThreadState(state: AgentModelState, threadId: string): void {
    const thread = this.loadThread(threadId);
    if (thread) state.threads[thread.id] = thread;
    const rows = this.orm.select().from(canonicalAgentThreads)
      .where(eq(canonicalAgentThreads.parentThreadId, threadId))
      .all();
    for (const row of rows) {
      const childThread = this.threadFromRow(row);
      state.threads[childThread.id] = childThread;
    }
  }

  private addTurnState(state: AgentModelState, threadId: string): void {
    const rows = this.orm.select().from(canonicalAgentTurns)
      .where(eq(canonicalAgentTurns.threadId, threadId))
      .all();
    for (const row of rows) {
      const turn = this.turnFromRow(row);
      state.turns[turn.id] = turn;
    }
  }

  private addItemState(state: AgentModelState, threadId: string): void {
    const rows = this.orm.select(canonicalItemRowSelection).from(canonicalAgentItems)
      .where(eq(canonicalAgentItems.threadId, threadId))
      .all();
    for (const row of rows) {
      const item = this.itemFromRow(row);
      state.items[item.id] = item;
    }
  }

  private addCollaborationActionState(state: AgentModelState, threadId: string): void {
    const rows = this.orm.select().from(canonicalCollaborationActions)
      .where(or(
        eq(canonicalCollaborationActions.sourceThreadId, threadId),
        eq(canonicalCollaborationActions.targetThreadId, threadId),
      ))
      .all();
    for (const row of rows) {
      const action = this.actionFromRow(row);
      state.collaborationActions[action.id] = action;
    }
  }

  private addEventState(state: AgentModelState, threadId: string): void {
    const rows = this.orm.select({
      eventId: canonicalAgentEvents.eventId,
      executionId: canonicalAgentEvents.executionId,
      acceptedSequence: canonicalAgentEvents.acceptedSequence,
    }).from(canonicalAgentEvents)
      .where(eq(canonicalAgentEvents.threadId, threadId))
      .all();
    for (const event of rows) {
      state.appliedEventIds[event.eventId] = true;
      state.acceptedInputEventIds[`${event.executionId}:${event.acceptedSequence}`] = event.eventId;
      const current = state.lastAcceptedSequenceByExecution[event.executionId] ?? 0;
      state.lastAcceptedSequenceByExecution[event.executionId] = Math.max(current, event.acceptedSequence);
    }
  }

  private addCheckpointState(state: AgentModelState, executionId?: string): void {
    if (!executionId) return;
    const checkpoint = this.loadCheckpoint(executionId);
    if (checkpoint) state.lastAcceptedSequenceByExecution[executionId] = checkpoint.lastAcceptedSequence;
  }

  private persistState(
    state: AgentModelState,
    threadId: string,
    turnId: string,
    executionId: string,
    conversationChanged: boolean,
    events: readonly CanonicalAgentEventEnvelope[],
  ): void {
    if (!conversationChanged) return;
    this.persistThreadState(state, threadId);
    this.persistTurnState(state, threadId, turnId, executionId);
    this.persistRecordedItems(state, threadId, events);
    this.persistRecordedActions(state, threadId, events);
    this.persistChangedChildThreads(state, threadId, events);
    this.persistObservedCollaboration(state, events);
  }

  private persistObservedCollaboration(state: AgentModelState, events: readonly CanonicalAgentEventEnvelope[]): void {
    for (const event of events) {
      if (event.payload.type !== "collaboration.observed") continue;
      for (const change of event.payload.changes) this.persistObservedRecord(state, change);
    }
  }

  private persistObservedRecord(state: AgentModelState, change: import("@mcode/contracts/compat/agent-model").CollaborationObservationChange): void {
    switch (change.kind) {
      case "thread-recorded": this.persistObservedThread(requiredObservedRecord(state.threads[change.thread.id])); break;
      case "thread-bound": this.persistObservedThread(requiredObservedRecord(state.threads[change.childThread.id])); break;
      case "turn-started":
      case "turn-terminal": this.persistTurn(requiredObservedRecord(state.turns[change.turn.id]), change.sourceExecution.executionId); break;
      case "item-recorded":
      case "diagnostic": this.persistItem(requiredObservedRecord(state.items[change.item.id])); break;
      case "action-recorded": this.persistAction(requiredObservedRecord(state.collaborationActions[change.action.id])); break;
    }
  }

  private persistObservedThread(thread: AgentThread): void {
    if (thread.parentThreadId) {
      this.orm.insert(threads).values({ id: thread.id, workspaceId: thread.workspaceId, title: "Sub-agent",
        status: "active", mode: "direct", branch: "", createdAt: thread.createdAt, updatedAt: thread.updatedAt,
        deletedAt: null, provider: thread.providerId, parentThreadId: thread.parentThreadId }).onConflictDoNothing().run();
    }
    this.persistThread(thread);
  }

  private materializeRecordedItems(events: readonly CanonicalAgentEventEnvelope[]): void {
    this.displayMaterializer.materializeItems([...new Set(events.flatMap((event) => this.recordedItemIds(event)))]);
  }

  private recordedItemIds(event: CanonicalAgentEventEnvelope): string[] {
    if (event.payload.type === "collaboration.observed") return event.payload.changes.flatMap((change) => this.observedItemIds(change));
    if (event.payload.type === "item.recorded") return [event.payload.item.id];
    if (event.payload.type !== "turn.response-bound") return [];
    return this.orm.select({ id: canonicalAgentItems.id }).from(canonicalAgentItems)
      .where(and(eq(canonicalAgentItems.threadId, event.routing.threadId), eq(canonicalAgentItems.turnId, event.routing.turnId ?? ""),
        sql`json_extract(${canonicalAgentItems.payloadJson}, '$.projection') IN ('toolCall', 'hook', 'narrationSegment', 'approval')`))
      .all().map((row) => row.id);
  }

  private observedItemIds(change: import("@mcode/contracts/compat/agent-model").CollaborationObservationChange): string[] {
    if (change.kind === "item-recorded" || change.kind === "diagnostic") return [change.item.id];
    if (change.kind !== "turn-terminal") return [];
    return this.assistantItemIds({ threadId: change.turn.threadId, turnId: change.turn.id });
  }

  private assistantItemIds(input: Pick<CanonicalParentTurnFinishInput, "threadId" | "turnId">): string[] {
    return this.orm.select({ id: canonicalAgentItems.id }).from(canonicalAgentItems)
      .where(and(
        eq(canonicalAgentItems.threadId, input.threadId),
        eq(canonicalAgentItems.turnId, input.turnId),
        eq(canonicalAgentItems.kind, "message"),
        sql`json_extract(${canonicalAgentItems.payloadJson}, '$.projection') = 'message'`,
        sql`json_extract(${canonicalAgentItems.payloadJson}, '$.message.role') = 'assistant'`,
      ))
      .all()
      .map((item) => item.id);
  }

  private persistThreadState(state: AgentModelState, threadId: string): void {
    const thread = state.threads[threadId];
    if (thread) this.persistThread(thread);
  }

  private persistTurnState(
    state: AgentModelState,
    threadId: string,
    turnId: string,
    executionId: string,
  ): void {
    const turn = state.turns[turnId];
    if (turn?.threadId === threadId) this.persistTurn(turn, executionId);
  }

  private persistRecordedItems(
    state: AgentModelState,
    threadId: string,
    events: readonly CanonicalAgentEventEnvelope[],
  ): void {
    const whole = this.itemsWrittenWhole(state, threadId, events);
    for (const item of whole.values()) this.persistItem(item);
    for (const [itemId, base] of this.appendBases) {
      if (!whole.has(itemId)) this.contentTail.persistAppends(base, events);
    }
    for (const event of events) {
      if (this.isTerminalPayload(event.payload) && event.routing.turnId) this.foldTurnContentTails(event.routing.turnId);
    }
  }

  private itemsWrittenWhole(
    state: AgentModelState,
    threadId: string,
    events: readonly CanonicalAgentEventEnvelope[],
  ): Map<string, AgentItem> {
    const whole = new Map<string, AgentItem>();
    const add = (item: AgentItem | undefined) => {
      if (item?.threadId === threadId) whole.set(item.id, item);
    };
    for (const event of events) {
      if (event.payload.type === "turn.response-bound") {
        for (const item of Object.values(state.items)) if (item.turnId === event.routing.turnId) add(item);
      } else if (event.payload.type === "item.recorded") {
        add(state.items[event.payload.item.id]);
      }
    }
    return whole;
  }

  private persistRecordedActions(
    state: AgentModelState,
    threadId: string,
    events: readonly CanonicalAgentEventEnvelope[],
  ): void {
    for (const event of events) {
      if (event.payload.type !== "collaboration-action.recorded") continue;
      const action = state.collaborationActions[event.payload.collaborationAction.id];
      if (action && (action.source.threadId === threadId || action.target.threadId === threadId)) {
        this.persistAction(action);
      }
    }
  }

  private persistChangedChildThreads(
    state: AgentModelState,
    threadId: string,
    events: readonly CanonicalAgentEventEnvelope[],
  ): void {
    const childThreadIds = this.changedChildThreadIds(events);
    for (const childThreadId of childThreadIds) {
      const childThread = state.threads[childThreadId];
      if (childThread?.parentThreadId === threadId) this.persistThread(childThread);
    }
  }

  private changedChildThreadIds(events: readonly CanonicalAgentEventEnvelope[]): Set<string> {
    const ids = new Set<string>();
    for (const event of events) {
      if (event.payload.type === "child-thread.recorded") ids.add(event.payload.childThread.id);
      if (event.payload.type === "child-thread.bound") ids.add(event.payload.childThreadId);
    }
    return ids;
  }

  private itemDraft(
    executionId: string,
    thread: AgentThread,
    turn: AgentTurn,
    item: AgentItem,
    eventId = `${executionId}:item:${item.id}`,
  ): CanonicalAgentEventDraft {
    return {
      eventId,
      routing: {
        threadId: thread.id,
        turnId: turn.id,
        executionId,
        itemId: item.id,
      },
      sourceProviderId: thread.providerId,
      sourceIdentities: item.providerIdentities,
      payload: { type: "item.recorded", item },
    };
  }

  private actionDraft(
    executionId: string,
    thread: AgentThread,
    action: CollaborationAction,
    eventId = `${executionId}:action:${action.id}`,
  ): CanonicalAgentEventDraft {
    return {
      eventId,
      routing: {
        threadId: thread.id,
        turnId: action.source.turnId,
        executionId,
        collaborationActionId: action.id,
      },
      sourceProviderId: thread.providerId,
      sourceIdentities: action.providerIdentities,
      payload: { type: "collaboration-action.recorded", collaborationAction: action },
    };
  }

  private uniqueProviderIdentities(identities: readonly ProviderIdentity[]): ProviderIdentity[] {
    const result: ProviderIdentity[] = [];
    for (const identity of identities) {
      if (!result.some((candidate) => (
        candidate.providerId === identity.providerId
        && candidate.scope === identity.scope
        && candidate.value === identity.value
      ))) result.push(identity);
    }
    return result;
  }

  private loadActiveTurn(threadId: string): AgentTurn | null {
    const row = this.orm.select().from(canonicalAgentTurns)
      .where(and(
        eq(canonicalAgentTurns.threadId, threadId),
        inArray(canonicalAgentTurns.status, ["Pending", "Running"]),
      ))
      .orderBy(desc(canonicalAgentTurns.updatedAt), desc(canonicalAgentTurns.id))
      .limit(1)
      .get();
    return row ? this.turnFromRow(row) : null;
  }

  private executionIdForTurn(turnId: string): string {
    const row = this.orm.select({ executionId: canonicalAgentTurns.executionId })
      .from(canonicalAgentTurns)
      .where(eq(canonicalAgentTurns.id, turnId))
      .get();
    if (!row) throw new Error(`Canonical turn execution not found: ${turnId}`);
    return row.executionId;
  }

  /** Load the provider execution identity that owns one canonical turn. */
  loadExecutionIdForTurn(turnId: string): string {
    return this.executionIdForTurn(turnId);
  }

  private buildPersistThreadStatement() {
    return this.orm.insert(canonicalAgentThreads).values({
      id: placeholder("id"),
      workspaceId: placeholder("workspaceId"),
      parentThreadId: placeholder("parentThreadId"),
      rootThreadId: placeholder("rootThreadId"),
      owningParentThreadId: placeholder("owningParentThreadId"),
      providerId: placeholder("providerId"),
      providerIdentitiesJson: placeholder("providerIdentitiesJson"),
      activityState: placeholder("activityState"),
      conversationRevision: placeholder("conversationRevision"),
      rosterRevision: placeholder("rosterRevision"),
      createdAt: placeholder("createdAt"),
      updatedAt: placeholder("updatedAt"),
    }).onConflictDoUpdate({
      target: canonicalAgentThreads.id,
      set: {
        providerId: sql`excluded.provider_id`,
        providerIdentitiesJson: sql`excluded.provider_identities_json`,
        activityState: sql`excluded.activity_state`,
        conversationRevision: sql`excluded.conversation_revision`,
        rosterRevision: sql`excluded.roster_revision`,
        updatedAt: sql`excluded.updated_at`,
      },
    }).prepare();
  }

  private persistThread(thread: AgentThread): void {
    const parsed = AgentThreadSchema.parse(thread);
    const params = {
      id: parsed.id,
      workspaceId: parsed.workspaceId,
      parentThreadId: parsed.parentThreadId ?? null,
      rootThreadId: parsed.rootThreadId,
      owningParentThreadId: parsed.owningParentThreadId ?? null,
      providerId: parsed.providerId,
      providerIdentitiesJson: JSON.stringify(parsed.providerIdentities),
      activityState: parsed.activityState,
      conversationRevision: parsed.conversationRevision,
      rosterRevision: parsed.rosterRevision,
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
    };
    this.persistThreadStatement.run(params);
  }

  private buildPersistTurnStatement() {
    return this.orm.insert(canonicalAgentTurns).values({
      id: placeholder("id"),
      threadId: placeholder("threadId"),
      executionId: placeholder("executionId"),
      attemptOf: placeholder("attemptOf"),
      status: placeholder("status"),
      triggerJson: placeholder("triggerJson"),
      permissionMode: placeholder("permissionMode"),
      approvalReviewMode: placeholder("approvalReviewMode"),
      approvalReviewReason: placeholder("approvalReviewReason"),
      providerIdentitiesJson: placeholder("providerIdentitiesJson"),
      startedAt: placeholder("startedAt"),
      providerStartedAt: placeholder("providerStartedAt"),
      endedAt: placeholder("endedAt"),
      endingJson: placeholder("endingJson"),
      createdAt: placeholder("createdAt"),
      updatedAt: placeholder("updatedAt"),
    }).onConflictDoUpdate({
      target: canonicalAgentTurns.id,
      set: {
        attemptOf: sql`excluded.attempt_of`,
        status: sql`excluded.status`,
        approvalReviewMode: sql`excluded.approval_review_mode`,
        approvalReviewReason: sql`excluded.approval_review_reason`,
        providerIdentitiesJson: sql`excluded.provider_identities_json`,
        startedAt: sql`excluded.started_at`,
        providerStartedAt: sql`excluded.provider_started_at`,
        endedAt: sql`excluded.ended_at`,
        endingJson: sql`excluded.ending_json`,
        updatedAt: sql`excluded.updated_at`,
      },
    }).prepare();
  }

  private persistTurn(turn: AgentTurn, executionId: string): void {
    const parsed = AgentTurnSchema.parse(turn);
    this.persistTurnStatement.run({
      id: parsed.id,
      threadId: parsed.threadId,
      executionId,
      status: parsed.status,
      attemptOf: parsed.attemptOf,
      triggerJson: JSON.stringify(parsed.trigger),
      permissionMode: parsed.permissionMode,
      approvalReviewMode: parsed.approvalReviewMode,
      approvalReviewReason: parsed.approvalReviewReason,
      providerIdentitiesJson: JSON.stringify(parsed.providerIdentities),
      startedAt: parsed.startedAt,
      providerStartedAt: parsed.providerStartedAt,
      endedAt: parsed.endedAt,
      endingJson: parsed.ending === null ? null : JSON.stringify(parsed.ending),
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
    });
  }

  private buildPersistItemStatement() {
    return this.orm.insert(canonicalAgentItems).values({
      id: placeholder("id"),
      threadId: placeholder("threadId"),
      turnId: placeholder("turnId"),
      parentItemId: placeholder("parentItemId"),
      kind: placeholder("kind"),
      providerIdentitiesJson: placeholder("providerIdentitiesJson"),
      payloadJson: placeholder("payloadJson"),
      createdAt: placeholder("createdAt"),
      updatedAt: placeholder("updatedAt"),
    }).onConflictDoUpdate({
      target: canonicalAgentItems.id,
      set: {
        parentItemId: sql`excluded.parent_item_id`,
        kind: sql`excluded.kind`,
        providerIdentitiesJson: sql`excluded.provider_identities_json`,
        payloadJson: sql`excluded.payload_json`,
        updatedAt: sql`excluded.updated_at`,
      },
    }).prepare();
  }

  private persistItem(item: AgentItem): void {
    const parsed = AgentItemSchema.parse(item);
    this.persistItemStatement.run({
      id: parsed.id,
      threadId: parsed.threadId,
      turnId: parsed.turnId,
      parentItemId: parsed.parentItemId ?? null,
      kind: parsed.kind,
      providerIdentitiesJson: JSON.stringify(parsed.providerIdentities),
      payloadJson: JSON.stringify(parsed.payload),
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
    });
    this.contentTail.clear(parsed);
    const record = canonicalBackgroundRecord(parsed);
    if (record?.background_kind === "command" && typeof record.id === "string"
      && (record.status !== "running" || parsed.payload.projection === "narrativeRecoveryDiscarded")) {
      this.db.query("DELETE FROM background_command_awaits WHERE thread_id = ? AND tool_call_id = ?").run(parsed.threadId, record.id);
    }
  }

  private persistAction(action: CollaborationAction): void {
    const parsed = CollaborationActionSchema.parse(action);
    this.orm.insert(canonicalCollaborationActions).values({
      id: parsed.id,
      kind: parsed.kind,
      sourceThreadId: parsed.source.threadId,
      sourceTurnId: parsed.source.turnId,
      sourceItemId: parsed.source.itemId,
      targetThreadId: parsed.target.threadId,
      targetTurnId: parsed.target.turnId ?? null,
      status: parsed.status,
      deliveryUnknown: parsed.deliveryUnknown ? 1 : 0,
      message: parsed.message ?? null,
      providerIdentitiesJson: JSON.stringify(parsed.providerIdentities),
      createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt,
    }).onConflictDoUpdate({
      target: canonicalCollaborationActions.id,
      set: {
        targetThreadId: parsed.target.threadId,
        targetTurnId: parsed.target.turnId ?? null,
        status: parsed.status,
        deliveryUnknown: parsed.deliveryUnknown ? 1 : 0,
        // A redelivery without a message must not erase the recorded one.
        message: sql`COALESCE(excluded.message, ${canonicalCollaborationActions.message})`,
        providerIdentitiesJson: JSON.stringify(parsed.providerIdentities),
        updatedAt: parsed.updatedAt,
      },
    }).run();
  }

  private buildInsertEventStatement() {
    return this.orm.insert(canonicalAgentEvents).values({
      eventId: placeholder("eventId"),
      threadId: placeholder("threadId"),
      turnId: placeholder("turnId"),
      executionId: placeholder("executionId"),
      acceptedSequence: placeholder("acceptedSequence"),
      durableRevision: placeholder("durableRevision"),
      rosterRevision: placeholder("rosterRevision"),
      envelopeJson: placeholder("envelopeJson"),
      acceptedAt: placeholder("acceptedAt"),
      persistedAt: placeholder("persistedAt"),
    }).prepare();
  }

  private insertEvent(event: CanonicalAgentEventEnvelope): void {
    this.insertEventStatement.run({
      eventId: event.eventId,
      threadId: event.routing.threadId,
      turnId: event.routing.turnId ?? null,
      executionId: event.routing.executionId,
      acceptedSequence: event.acceptedSequence,
      durableRevision: event.durableRevision,
      rosterRevision: event.rosterRevision ?? null,
      envelopeJson: JSON.stringify(event),
      acceptedAt: event.serverTimestamps.acceptedAt,
      persistedAt: event.serverTimestamps.persistedAt ?? event.serverTimestamps.acceptedAt,
    });
  }

  private buildPersistCheckpointStatement() {
    return this.orm.insert(canonicalAgentIngestCheckpoints).values({
      executionId: placeholder("executionId"),
      threadId: placeholder("threadId"),
      turnId: placeholder("turnId"),
      lastAcceptedSequence: placeholder("lastAcceptedSequence"),
      lastDurableSequence: placeholder("lastDurableSequence"),
      nativeCursorJson: placeholder("nativeCursorJson"),
      phase: placeholder("phase"),
      terminalOutcome: placeholder("terminalOutcome"),
      error: placeholder("error"),
      updatedAt: placeholder("updatedAt"),
    }).onConflictDoUpdate({
      target: canonicalAgentIngestCheckpoints.executionId,
      set: {
        lastAcceptedSequence: sql`excluded.last_accepted_sequence`,
        lastDurableSequence: sql`excluded.last_durable_sequence`,
        nativeCursorJson: sql`excluded.native_cursor_json`,
        phase: sql`excluded.phase`,
        terminalOutcome: sql`excluded.terminal_outcome`,
        error: sql`excluded.error`,
        updatedAt: sql`excluded.updated_at`,
      },
    }).prepare();
  }

  private buildLoadCommitChildThreadStatement() {
    return this.orm
      .select()
      .from(canonicalAgentThreads)
      .where(and(
        eq(canonicalAgentThreads.id, placeholder("id")),
        eq(canonicalAgentThreads.parentThreadId, placeholder("parentThreadId")),
      ))
      .prepare();
  }

  private buildLoadCommitTurnStatement() {
    return this.orm
      .select()
      .from(canonicalAgentTurns)
      .where(and(
        eq(canonicalAgentTurns.id, placeholder("id")),
        eq(canonicalAgentTurns.threadId, placeholder("threadId")),
      ))
      .prepare();
  }

  private buildLoadCommitSequenceCollisionStatement() {
    return this.orm
      .select({
        eventId: canonicalAgentEvents.eventId,
        acceptedSequence: canonicalAgentEvents.acceptedSequence,
      })
      .from(canonicalAgentEvents)
      .where(and(
        eq(canonicalAgentEvents.executionId, placeholder("executionId")),
        between(
          canonicalAgentEvents.acceptedSequence,
          placeholder("minSequence"),
          placeholder("maxSequence"),
        ),
      ))
      .prepare();
  }

  private buildLoadLastAcceptedSequenceStatement() {
    return this.orm
      .select({ acceptedSequence: max(canonicalAgentEvents.acceptedSequence) })
      .from(canonicalAgentEvents)
      .where(eq(canonicalAgentEvents.executionId, placeholder("executionId")))
      .prepare();
  }

  private persistCheckpoint(checkpoint: CanonicalAgentCheckpoint): void {
    this.persistCheckpointStatement.run({
      executionId: checkpoint.executionId,
      threadId: checkpoint.threadId,
      turnId: checkpoint.turnId,
      lastAcceptedSequence: checkpoint.lastAcceptedSequence,
      lastDurableSequence: checkpoint.lastDurableSequence,
      nativeCursorJson: checkpoint.nativeCursor == null ? null : JSON.stringify(checkpoint.nativeCursor),
      phase: checkpoint.phase,
      terminalOutcome: checkpoint.terminalOutcome,
      error: checkpoint.error,
      updatedAt: checkpoint.updatedAt,
    });
  }

  private stampRecoveryIncident(executionId: string, recoveryIncidentId: string): void {
    const stamped = runChanges(
      this.orm.update(canonicalAgentIngestCheckpoints)
        .set({ recoveryIncidentId })
        .where(and(
          eq(canonicalAgentIngestCheckpoints.executionId, executionId),
          isNull(canonicalAgentIngestCheckpoints.recoveryIncidentId),
        )),
    );
    if (stamped.changes !== 1) {
      throw new Error(`Recovery incident checkpoint was not stamped: ${executionId}`);
    }
  }

  // Recursive-CTE queries stay raw and return physical snake_case columns;
  // remap them onto the drizzle property names the mappers consume.
  private threadRowFromSql(row: Record<string, unknown>): typeof canonicalAgentThreads.$inferSelect {
    const mapped: Record<string, unknown> = {};
    for (const [prop, column] of Object.entries(getTableColumns(canonicalAgentThreads))) {
      mapped[prop] = row[column.name];
    }
    return mapped as typeof canonicalAgentThreads.$inferSelect;
  }

  private threadFromRow(row: Record<string, unknown>): AgentThread {
    return AgentThreadSchema.parse({
      id: row.id,
      workspaceId: row.workspaceId,
      ...(row.parentThreadId == null ? {} : { parentThreadId: row.parentThreadId }),
      rootThreadId: row.rootThreadId,
      ...(row.owningParentThreadId == null ? {} : { owningParentThreadId: row.owningParentThreadId }),
      providerId: row.providerId,
      providerIdentities: JSON.parse(String(row.providerIdentitiesJson)),
      activityState: row.activityState,
      conversationRevision: row.conversationRevision,
      rosterRevision: row.rosterRevision,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }

  private turnFromRow(row: Record<string, unknown>): AgentTurn {
    return AgentTurnSchema.parse({
      id: row.id,
      threadId: row.threadId,
      executionId: row.executionId,
      status: row.status,
      trigger: JSON.parse(String(row.triggerJson)),
      permissionMode: row.permissionMode,
      approvalReviewMode: row.approvalReviewMode,
      approvalReviewReason: row.approvalReviewReason,
      providerIdentities: JSON.parse(String(row.providerIdentitiesJson)),
      startedAt: row.startedAt,
      providerStartedAt: row.providerStartedAt,
      attemptOf: row.attemptOf,
      endedAt: row.endedAt,
      ending: row.endingJson == null ? null : JSON.parse(String(row.endingJson)),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }

  private itemFromRow(row: Record<string, unknown>): AgentItem {
    return foldItemContentTail(this.storedItemFromRow(row), row.contentAppendsJson);
  }

  private storedItemFromRow(row: Record<string, unknown>): AgentItem {
    return AgentItemSchema.parse({
      id: row.id,
      threadId: row.threadId,
      turnId: row.turnId,
      ...(row.parentItemId == null ? {} : { parentItemId: row.parentItemId }),
      kind: row.kind,
      providerIdentities: JSON.parse(String(row.providerIdentitiesJson)),
      payload: JSON.parse(String(row.payloadJson)),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }

  private actionFromRow(row: Record<string, unknown>): CollaborationAction {
    return CollaborationActionSchema.parse({
      id: row.id,
      kind: row.kind,
      source: {
        threadId: row.sourceThreadId,
        turnId: row.sourceTurnId,
        itemId: row.sourceItemId,
      },
      target: {
        threadId: row.targetThreadId,
        ...(row.targetTurnId == null ? {} : { turnId: row.targetTurnId }),
      },
      status: row.status,
      deliveryUnknown: Number(row.deliveryUnknown) === 1,
      ...(typeof row.message === "string" ? { message: row.message } : {}),
      providerIdentities: JSON.parse(String(row.providerIdentitiesJson)),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }

  private checkpointFromRow(row: Record<string, unknown>): CanonicalAgentCheckpoint {
    return {
      executionId: String(row.executionId),
      threadId: String(row.threadId),
      turnId: String(row.turnId),
      lastAcceptedSequence: Number(row.lastAcceptedSequence),
      lastDurableSequence: Number(row.lastDurableSequence),
      nativeCursor: row.nativeCursorJson == null ? null : JSON.parse(String(row.nativeCursorJson)),
      phase: String(row.phase),
      terminalOutcome: row.terminalOutcome as CanonicalAgentCheckpoint["terminalOutcome"],
      error: row.error == null ? null : String(row.error),
      updatedAt: String(row.updatedAt),
    };
  }

  private boundedCheckpointRows(
    rows: Record<string, unknown>[],
    phase: "unfinished" | "interrupted" | "unmaterialized terminal",
  ): CanonicalAgentCheckpoint[] {
    if (rows.length > MAX_TURN_RECOVERIES) {
      throw new Error(
        `Canonical ${phase} checkpoint count exceeds ${MAX_TURN_RECOVERIES}`,
      );
    }
    return rows.map((row) => this.checkpointFromRow(row));
  }
}

/** Envelope fields a duplicate submission must reproduce; server-assigned fields are excluded. */
function duplicateIdentity(envelope: CanonicalAgentEventEnvelope) {
  return {
    eventId: envelope.eventId,
    routing: envelope.routing,
    sourceProviderId: envelope.sourceProviderId,
    sourceIdentities: envelope.sourceIdentities,
    sourceSequence: envelope.sourceSequence,
    providerTimestamp: envelope.providerTimestamp,
    payload: envelope.payload,
  };
}

function requiredObservedRecord<RecordValue>(record: RecordValue | undefined): RecordValue {
  if (record === undefined) throw new Error("Accepted collaboration record is missing from its reduced family");
  return record;
}

function heldBackgroundToolCallFromRow(row: Record<string, unknown>): CanonicalHeldBackgroundToolCall {
  const { threadId, executionId, toolCallId } = row;
  if (typeof threadId !== "string" || typeof executionId !== "string" || typeof toolCallId !== "string") {
    throw new Error("Held background tool call row is malformed");
  }
  return { threadId, executionId, toolCallId,
    ...(row.kind === "subagent" || row.kind === "command" ? { kind: row.kind } : {}),
    ...(typeof row.label === "string" ? { label: row.label } : {}),
  };
}
