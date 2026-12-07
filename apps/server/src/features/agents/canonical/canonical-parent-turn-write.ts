import { CanonicalAgentStore } from "./canonical-agent-store.js";
import { assertPullRequestWakeAdmission } from "../../pull-requests/status/pull-request-wake-store.js";
import { endingOutcome } from "./canonical-parent-turn-lifecycle.js";
import { PlanImplementStore } from "../planning/persistence/plan-implement-store.js";
import { PlanCommentStore } from "../planning/persistence/plan-comment-store.js";
import type { Database } from "bun:sqlite";
import * as NodeCrypto from "node:crypto";
import { ParentNarrativeRecoveryItemSchema, type ParentNarrativeRecoveryItem } from "@mcode/contracts/models/narrative-recovery";
import { TurnFileEffectSummarySchema } from "@mcode/contracts/models/file-effect";
import { type InterruptionCause, type TurnStopCause } from "@mcode/contracts/compat/agent-model";
import { type StoredAttachment } from "@mcode/contracts/models/attachment";
import { type Message } from "@mcode/contracts/models/message";
import { type TurnOutcome } from "@mcode/contracts/models/turn-outcome";
import { z } from "zod";
import { isToolCallActive } from "@mcode/contracts/models/tool-call-record";

import { MessageStore as MessageRepo } from "../conversation/persistence/message-store.js";
import { markTurnRevertsAgentNotified } from "../turns/persistence/turn-revert-write-operations.js";
import { NarrativeReadStore } from "../conversation/narrative/narrative-read-store.js";
import { recoveredNarrativeRows } from "../conversation/narrative/recovered-narrative-rows.js";
import { ApprovalReceiptStore } from "../approvals/approval-receipt-store.js";
import { ThoughtSegmentStore as ThoughtSegmentRepo } from "../conversation/narrative/persistence/thought-segment-store.js";
import { HookExecutionStore as HookExecutionRepo } from "../events/persistence/hook-execution-store.js";
import { PlanQuestionAnswersStore as PlanQuestionAnswersRepo } from "../planning/persistence/plan-question-answers-store.js";
import { ToolCallRecordStore as ToolCallRecordRepo } from "../tools/persistence/tool-call-record-store.js";
import { backgroundHeldToolIds, narrativeToolCallLinks } from "../tools/background-held-tools.js";
import { deriveTurnAssistantMessageId } from "../turns/turn-assistant-message-id.js";
import type { ExecutionIdentity } from "../execution/execution-mailbox-protocol.js";
import { ParentAssistantTextCheckpointStore as ParentAssistantTextCheckpointService } from "../turns/parent-assistant-text-checkpoint-store.js";
import { TURN_DIFF_MAX_BYTES, parseTurnDiff } from "../turns/turn-diff-patch.js";
import { TurnDiffStore as TurnDiffRepo } from "../turns/persistence/turn-diff-store.js";
import { TurnSnapshotStore as TurnSnapshotRepo } from "../turns/persistence/turn-snapshot-store.js";
import type { PreparedExecutionFileEvidence } from "../turns/turn-execution-file-evidence.js";
import type { SelectedTurnDiff } from "../turns/turn-diff-service.js";
import type {
  ParentTurnFinishInput,
  ParentTurnProjection,
  ParentTurnStartInput,
} from "../turns/parent-turn-durability.js";
import { ThreadStore as ThreadRepo } from "../../thread-control/persistence/thread-store.js";
import { TurnSteerStore } from "../steering/persistence/turn-steer-store.js";
import { TurnSteerError } from "../steering/turn-steer.js";
import {
  type CanonicalAgentBatchedCommitResult,
  type CanonicalAgentCommitInput,
  type CanonicalAgentCommitResult,
  type CanonicalAgentEventDraft,
  type CanonicalAgentEventPublisher,
  type CanonicalTerminalBatchWrite,
} from "./canonical-agent-boundary.js";

type CreateMessageArgument = Parameters<MessageRepo["create"]>;
const stagedAssistantSchema = z.object({ role: z.string(), content: z.string() });

/** User-message data the writer can project inside the canonical start transaction. */
export type ParentUserMessageWrite =
  | { kind: "existing"; messageId: string }
  | {
      kind: "create";
      messageId?: string;
      content: string;
      sequence: number;
      attachments?: CreateMessageArgument[4];
      replyToMessageId?: CreateMessageArgument[5];
      quotedText?: CreateMessageArgument[6];
      isInternal?: CreateMessageArgument[8];
      mentions?: CreateMessageArgument[9];
      previewAnnotations?: CreateMessageArgument[10];
      origin?: CreateMessageArgument[11];
      selectedTextComments?: CreateMessageArgument[13];
      systemNotice?: CreateMessageArgument[14];
      pullRequestWake?: CreateMessageArgument[15];
    };

/** Project prepared user-message data on the transaction's SQLite connection. */
export function projectParentUserMessage(messages: MessageRepo, threadId: string, userMessage: ParentUserMessageWrite) {
  if (userMessage.kind === "existing") {
    const existing = messages.findByIdInThread(threadId, userMessage.messageId);
    if (!existing || existing.role !== "user") {
      throw new Error(`Queued user message not found: ${userMessage.messageId}`);
    }
    return existing;
  }
  return messages.create(
    threadId,
    "user",
    userMessage.content,
    userMessage.sequence,
    userMessage.attachments,
    userMessage.replyToMessageId,
    userMessage.quotedText,
    undefined,
    userMessage.isInternal,
    userMessage.mentions,
    userMessage.previewAnnotations,
    userMessage.origin,
    userMessage.messageId,
    userMessage.selectedTextComments,
    userMessage.systemNotice,
    userMessage.pullRequestWake,
  );
}

/** Values for an atomic start; no caller closure enters the writer. */
export interface DataOnlyParentTurnStartInput extends Omit<ParentTurnStartInput, "projectUserMessage"> {
  userMessage: ParentUserMessageWrite;
  reopenThread?: boolean;
  answeredPlanQuestionMessageId?: string;
  /** Durable Implement request accepted atomically with this user message and turn. */
  planImplement?: { requestId: string };
  /** Comments validated and stamped atomically with the user message. */
  planCommentIds?: string[];
  /** Uncertain steer whose queued resend this turn sends; claimed with the user message. */
  resendOfSteerId?: string;
  /** Reverts included only in the provider prompt, claimed with the user-message projection. */
  revertNoticeIds?: readonly string[];
  /** Relocation instructions prepared for this exact provider execution. */
  relocationUse?: { freshSession: boolean; noteGeneration: number | null };
}

/** Values for one canonical event and checkpoint transaction. */
export interface DataOnlyParentEventInput extends Omit<CanonicalAgentCommitInput, "events" | "projectCompatibility" | "onOverflow"> {
  events: readonly CanonicalAgentEventDraft[];
}

/** A staged assistant and narrative to confirm in the terminal transaction. */
export interface DataOnlyParentTurnFinishInput extends Omit<ParentTurnFinishInput, "projectTurn" | "finalizeCompatibility"> {
  projection: ParentTurnProjection | { readonly kind: "writer-staged"; readonly messageId?: string };
  deliveryAttempt?: number;
  selectedTurnDiff?: SelectedTurnDiff;
  fileEvidence?: PreparedExecutionFileEvidence;
}

/** Cloneable terminal data whose compatibility rows are staged on the writer connection. */
export interface DataOnlyParentTerminalProjectionInput {
  threadId: string;
  executionId: string;
  outcome: TurnOutcome;
  endedAt: string;
  assistant: { content: string; model: string | null; provider?: string | null; attachments: readonly StoredAttachment[]; messageId?: string };
  narrative: readonly ParentNarrativeRecoveryItem[];
}

/** Assistant body and assigned ID that must exist before its live message is published. */
export interface DataOnlyParentLiveMessageInput {
  readonly precedingMessageId: string;
  readonly messageId: string;
  readonly content: string;
  readonly model: string | null;
  readonly provider?: string | null;
  readonly attachments: readonly StoredAttachment[];
}

/** A staged projection ready for the canonical terminal commit. */
export interface StagedParentTerminalProjection {
  projection: ParentTurnProjection;
  messageId: string | null;
  toolCallCount: number;
}

/** Recovery data for an execution whose owning worker has been lost. */
export interface LostParentExecutionInput {
  threadId: string;
  turnId: string;
  executionId: string;
  reason: string;
  cause: InterruptionCause;
  recoveryIncidentId: string;
  endedAt?: string;
  assignedMessageId?: string;
  /** Set when Mcode dropped output it showed but could not save; the ending then carries a notice saying so. */
  unsavedOutput?: UnsavedTurnOutput;
}

/** A turn ended because its output could not be saved, and who, if anyone, stopped it on purpose. */
export interface UnsavedTurnOutput {
  /** The user's Stop, recorded instead of the saving failure so the turn ends cancelled by them. */
  readonly stop?: TurnStopCause;
}

const UNSAVED_OUTPUT_NOTICE = "Some output shown during this turn wasn't saved, so it won't appear after a reload.";

/** Writer-local semantic operations with cloneable inputs and durable receipts. */
export class CanonicalParentTurnWrite {
  private readonly db: Database;
  private readonly canonical: CanonicalAgentStore;
  private readonly messages: MessageRepo;
  private readonly narrative: NarrativeReadStore;
  private readonly toolRecords: ToolCallRecordRepo;
  private readonly thoughtRecords: ThoughtSegmentRepo;
  private readonly hookRecords: HookExecutionRepo;
  private readonly threads: ThreadRepo;
  private readonly planAnswers: PlanQuestionAnswersRepo;
  private readonly steers: TurnSteerStore;
  private readonly stagedAssistant: ReturnType<Database["prepare"]>;
  private readonly assistantTextCheckpoints: ParentAssistantTextCheckpointService;
  private readonly turnDiffs: TurnDiffRepo;
  private readonly turnSnapshots: TurnSnapshotRepo;
  private readonly markThreadFilesChanged: ReturnType<Database["prepare"]>;

  constructor(db: Database, publish: CanonicalAgentEventPublisher) {
    this.db = db;
    this.canonical = new CanonicalAgentStore(db, publish);
    this.messages = new MessageRepo(db);
    this.toolRecords = new ToolCallRecordRepo(db);
    this.thoughtRecords = new ThoughtSegmentRepo(db);
    this.hookRecords = new HookExecutionRepo(db);
    this.narrative = new NarrativeReadStore(this.toolRecords, this.thoughtRecords, this.hookRecords, new ApprovalReceiptStore(db));
    this.threads = new ThreadRepo(db);
    this.planAnswers = new PlanQuestionAnswersRepo(db);
    this.steers = new TurnSteerStore(db);
    this.stagedAssistant = db.prepare("SELECT role, content FROM messages WHERE id = ? AND thread_id = ?");
    this.assistantTextCheckpoints = new ParentAssistantTextCheckpointService(db);
    this.turnDiffs = new TurnDiffRepo(db);
    this.turnSnapshots = new TurnSnapshotRepo(db);
    this.markThreadFilesChanged = db.prepare("UPDATE threads SET has_file_changes = 1 WHERE id = ? AND has_file_changes = 0");
  }

  /** Import fsynced text before the interruption transaction reads its durable prefix. */
  importRecoveryJournals(): void {
    this.assistantTextCheckpoints.importRecoveryJournals();
  }

  /** Apply the existing interrupted-turn contract on the writer connection. Caller owns the transaction. */
  interruptLostExecution(input: LostParentExecutionInput): CanonicalAgentCommitResult {
    const turn = this.canonical.loadTurnByExecution(input.executionId);
    const checkpoint = this.canonical.loadCheckpoint(input.executionId);
    if (!isUnfinishedLostTurn(turn, checkpoint, input)) {
      throw new Error(`Unfinished parent execution not found: ${input.executionId}`);
    }
    const existingAssistant = this.canonical.loadTerminalProjection(input.turnId).message;
    const assignedAssistant = this.assignedAssistantForLoss(input, existingAssistant);
    const recoveredNarrative = this.canonical.loadParentNarrativeRecovery(input.turnId);
    const text = existingAssistant || assignedAssistant ? "" : this.assistantTextCheckpoints.restore(input.executionId);
    const assistant = existingAssistant ?? assignedAssistant ?? this.stageRecoveredAssistant(input, text, recoveredNarrative.length);
    this.canonical.markUnresolvedCodexChildDeliveriesUnknown(input.executionId);
    const ending = this.unsavedOutputEnding(input);
    const result = this.canonical.interruptUnfinishedExecution(
      input.executionId,
      input.reason,
      input.cause,
      assistant ?? undefined,
      recoveredNarrative.length > 0
        ? (message, narrative) => this.persistRecoveredNarrative(message.id, narrative)
        : undefined,
      recoveredNarrative,
      input.recoveryIncidentId,
      input.endedAt,
      ending,
    );
    if (result.outcome !== "committed") throw new Error(`Parent interruption did not commit: ${input.executionId}`);
    this.threads.recordTurnOutcome(input.threadId, endingOutcome(ending), input.endedAt ?? new Date().toISOString());
    return result;
  }

  private unsavedOutputEnding({ threadId, unsavedOutput }: LostParentExecutionInput): { stop?: TurnStopCause; notice?: Message } {
    if (!unsavedOutput) return {};
    const notice = this.messages.createSystemNotice(threadId, UNSAVED_OUTPUT_NOTICE,
      this.messages.getLatestSequenceIncludingInternal(threadId) + 1, { kind: "warning", presentation: "timeline", scope: "turn" });
    return { ...(unsavedOutput.stop ? { stop: unsavedOutput.stop } : {}), notice };
  }

  private assignedAssistantForLoss(
    input: LostParentExecutionInput,
    terminal: ReturnType<CanonicalAgentStore["loadTerminalProjection"]>["message"],
  ) {
    if (!input.assignedMessageId) return null;
    const assigned = this.messages.findByIdInThreadIncludingInternal(input.threadId, input.assignedMessageId);
    if (!assigned || assigned.role !== "assistant" || !assigned.is_internal
      || terminal && terminal.id !== assigned.id) {
      throw new Error(`Assigned assistant message was not staged: ${input.assignedMessageId}`);
    }
    return assigned;
  }

  /** Retire provisional text only after the canonical interruption and receipt commit. */
  retireInterruptedText(executionId: string): void {
    if (!this.assistantTextCheckpoints.retire(executionId)) {
      throw new Error(`Interrupted assistant text checkpoint was not retired: ${executionId}`);
    }
  }

  private stageRecoveredAssistant(input: LostParentExecutionInput, text: string, narrativeCount: number) {
    if (text.length === 0 && narrativeCount === 0) return null;
    const id = deriveTurnAssistantMessageId(input.threadId, `recovery:${input.executionId}`);
    const existing = this.messages.findByIdInThreadIncludingInternal(input.threadId, id);
    if (existing) return existing;
    return this.messages.createAssistantIdempotent({
      id,
      threadId: input.threadId,
      content: text,
      sequence: this.messages.getLatestSequenceIncludingInternal(input.threadId) + 1,
      model: this.threads.findById(input.threadId)?.model ?? null,
      provider: this.turnProvider(input.threadId),
      isInternal: true,
    });
  }

  /** Commit the user message, optional thread reopen and plan answer with canonical start. */
  start(input: DataOnlyParentTurnStartInput): CanonicalAgentCommitResult {
    return this.canonical.startParentTurn({
      ...input,
      projectUserMessage: () => {
        this.admitPullRequestWake(input.thread.id, input.userMessage);
        // Claimed before the insert: a second window's copy carries the same replacement id and
        // would otherwise fail on the messages primary key instead of reporting the closed resend.
        this.claimSteerResend(input.resendOfSteerId, input.userMessage.messageId);
        if (input.reopenThread && !this.threads.reopen(input.thread.id)) {
          throw new Error(`Thread not found: ${input.thread.id}`);
        }
        const message = projectParentUserMessage(this.messages, input.thread.id, input.userMessage);
        new PlanCommentStore(this.db).stampSent(input.thread.id, input.planCommentIds ?? [], message.id);
        markTurnRevertsAgentNotified(this.db, input.thread.id, input.revertNoticeIds ?? []);
        if (input.relocationUse) {
          this.threads.recordRelocationTurn(input.thread.id, { executionId: input.executionId, ...input.relocationUse });
        }
        if (input.answeredPlanQuestionMessageId) {
          this.planAnswers.markAnswered(input.answeredPlanQuestionMessageId, input.thread.id);
        }
        if (input.planImplement) {
          new PlanImplementStore(this.db).acceptPlanImplement({ requestId: input.planImplement.requestId,
            threadId: input.thread.id, messageId: message.id, turnId: input.turnId, executionId: input.executionId });
        }
        return message;
      },
    });
  }

  /** Admit a pull request wake once, in the same transaction as its message. */
  private admitPullRequestWake(threadId: string, userMessage: ParentUserMessageWrite): void {
    if (userMessage.kind !== "create" || !userMessage.pullRequestWake) return;
    assertPullRequestWakeAdmission(this.db, threadId, userMessage.messageId ?? "", userMessage.pullRequestWake);
  }

  /** Admit a Send again resend once; any other window's copy fails here and starts no turn. */
  private claimSteerResend(resendOfSteerId: string | undefined, messageId: string | undefined): void {
    if (!resendOfSteerId) return;
    if (!messageId || !this.steers.claimResend(resendOfSteerId, messageId)) {
      throw new TurnSteerError("steer_resend_closed", "This resend was already sent or removed.");
    }
  }

  /** Commit a plain canonical event batch and its checkpoint before publication. */
  append(input: DataOnlyParentEventInput): CanonicalAgentCommitResult {
    return this.canonical.commit(input);
  }

  /** Stage the latest live body on this writer connection for terminal reuse, replacing an earlier staged body. */
  upsertStagedAssistant(execution: ExecutionIdentity, input: DataOnlyParentLiveMessageInput): boolean {
    if (!this.canStageLiveAssistant(execution, input)) return false;
    const existing = this.messages.findByIdInThreadIncludingInternal(execution.threadId, input.messageId);
    if (existing) {
      if (!existing.is_internal || existing.role !== "assistant") return false;
      if (!this.matchesAssistantBody(existing, input)) {
        this.messages.updateInternalAssistant({ threadId: execution.threadId, id: input.messageId,
          content: input.content, model: input.model, attachments: [...input.attachments] });
      }
      return true;
    }
    return this.createLiveAssistant(execution.threadId, input);
  }

  private canStageLiveAssistant(execution: ExecutionIdentity, input: DataOnlyParentLiveMessageInput): boolean {
    const turn = this.canonical.loadTurnByExecution(execution.executionId);
    const checkpoint = this.canonical.loadCheckpoint(execution.executionId);
    return Boolean(turn && turn.id === execution.turnId && turn.threadId === execution.threadId
      && checkpoint?.turnId === execution.turnId && checkpoint.terminalOutcome === null)
      && deriveTurnAssistantMessageId(execution.threadId, input.precedingMessageId) === input.messageId;
  }

  private createLiveAssistant(threadId: string, input: DataOnlyParentLiveMessageInput): boolean {
    const preceding = this.messages.findByIdInThreadIncludingInternal(threadId, input.precedingMessageId);
    if (!preceding || !this.messages.isLatestNonSystemMessage(threadId, preceding.id)) return false;
    const sequence = this.messages.getLatestSequenceIncludingInternal(threadId) + 1;
    this.messages.createAssistantIdempotent({
      id: input.messageId,
      threadId,
      content: input.content,
      sequence,
      model: input.model,
      provider: this.turnProvider(threadId),
      attachments: [...input.attachments],
      isInternal: true,
    });
    const staged = this.messages.findByIdInThreadIncludingInternal(threadId, input.messageId);
    return Boolean(staged?.is_internal && this.matchesAssistantBody(staged, input));
  }

  /** Stage an internal assistant and its terminal narrative without publishing them. */
  stageTerminalProjection(input: DataOnlyParentTerminalProjectionInput): StagedParentTerminalProjection {
    if (!input.threadId || !input.executionId || !Number.isFinite(Date.parse(input.endedAt))) {
      throw new Error("Invalid parent terminal projection identity or end time");
    }
    if (input.assistant.messageId !== undefined && !/^[0-9a-f]{64}$/.test(input.assistant.messageId)) {
      throw new Error("Invalid parent assistant message identity");
    }
    const narrative = input.narrative.map((item) => ParentNarrativeRecoveryItemSchema().parse(item));
    return this.db.transaction(() => this.stageTerminalProjectionInTransaction(input, narrative))();
  }

  private persistRecoveredNarrative(messageId: string, items: readonly ParentNarrativeRecoveryItem[], replaceExisting = false): void {
    const rows = recoveredNarrativeRows(messageId, items);
    this.toolRecords.bulkCreate(rows.tools, replaceExisting);
    this.thoughtRecords.bulkCreate(rows.thoughts, replaceExisting);
    this.hookRecords.bulkCreate(rows.hooks, replaceExisting);
    for (const record of rows.approvals) new ApprovalReceiptStore(this.db).materialize(record);
  }

  /** Replace an internal accepted prefix with the exact terminal body on the writer connection. */
  stageAcceptedTerminalProjection(input: DataOnlyParentTerminalProjectionInput): StagedParentTerminalProjection {
    this.terminalProjectionTurn(input);
    if (input.assistant.messageId) {
      this.db.prepare(`UPDATE messages SET content = ?, model = ?, attachments = ?
        WHERE id = ? AND thread_id = ? AND role = 'assistant' AND is_internal = 1`)
        .run(input.assistant.content, input.assistant.model,
          input.assistant.attachments.length ? JSON.stringify(input.assistant.attachments) : null,
          input.assistant.messageId, input.threadId);
    }
    return this.stageTerminalProjection(input);
  }

  private stageTerminalProjectionInTransaction(
    input: DataOnlyParentTerminalProjectionInput,
    snapshot: readonly ParentNarrativeRecoveryItem[],
  ): StagedParentTerminalProjection {
    const turn = this.terminalProjectionTurn(input);
    if (turn.terminal) return this.persistedTerminalProjection(input, turn.turnId);
    if (!hasTerminalSubstance(input, snapshot)) {
      return { projection: { message: null, narrative: [] }, messageId: null, toolCallCount: 0 };
    }
    const message = this.stageAssistant(input);
    const parentSnapshot = this.canonical.parentOwnedNarrative(input.threadId, turn.turnId, snapshot);
    const settled = settleTerminalNarrative(parentSnapshot, message.id, input.outcome, input.endedAt, input.assistant.content);
    this.persistRecoveredNarrative(message.id, settled, true);
    return this.projectionForMessage(message);
  }

  private terminalProjectionTurn(input: DataOnlyParentTerminalProjectionInput): { turnId: string; terminal: boolean } {
    const turn = this.canonical.loadTurnByExecution(input.executionId);
    const checkpoint = this.canonical.loadCheckpoint(input.executionId);
    if (!turn || turn.threadId !== input.threadId || checkpoint?.turnId !== turn.id) {
      throw new Error(`Canonical parent execution not found: ${input.executionId}`);
    }
    if (checkpoint.terminalOutcome && checkpoint.terminalOutcome !== input.outcome) {
      throw new Error(`Canonical parent execution has a different terminal outcome: ${input.executionId}`);
    }
    return { turnId: turn.id, terminal: checkpoint.terminalOutcome !== null };
  }

  private persistedTerminalProjection(input: DataOnlyParentTerminalProjectionInput, turnId: string): StagedParentTerminalProjection {
    const persisted = this.canonical.loadTerminalProjection(turnId);
    if (input.assistant.messageId && persisted.message?.id !== input.assistant.messageId) {
      throw new Error(`Canonical terminal projection has a different assistant identity: ${input.executionId}`);
    }
    if (!persisted.message) {
      if (input.assistant.content.trim() || input.assistant.attachments.length > 0 || input.narrative.length > 0) {
        throw new Error(`Canonical terminal projection is empty: ${input.executionId}`);
      }
      return { projection: { message: null, narrative: [] }, messageId: null, toolCallCount: 0 };
    }
    this.assertAssistantMatches(persisted.message, input);
    return this.projectionForMessage(persisted.message);
  }

  private stageAssistant(input: DataOnlyParentTerminalProjectionInput) {
    const id = input.assistant.messageId ?? deriveTurnAssistantMessageId(input.threadId, `execution:${input.executionId}`);
    const existing = this.messages.findByIdInThreadIncludingInternal(input.threadId, id);
    if (existing) {
      if (!existing.is_internal) throw new Error(`Staged assistant projection is already public: ${id}`);
      this.assertAssistantMatches(existing, input);
      return existing;
    }
    const sequence = this.messages.getLatestSequenceIncludingInternal(input.threadId) + 1;
    return this.messages.createAssistantIdempotent({
      id,
      threadId: input.threadId,
      content: input.assistant.content,
      sequence,
      model: input.assistant.model,
      provider: this.turnProvider(input.threadId),
      attachments: [...input.assistant.attachments],
      isInternal: true,
    });
  }

  /** Every turn start records its provider on the canonical thread, so this names the provider that produced the row. */
  private turnProvider(threadId: string): string | null {
    return this.canonical.loadThread(threadId)?.providerId ?? null;
  }

  private assertAssistantMatches(
    message: NonNullable<ReturnType<MessageRepo["findByIdInThread"]>>,
    input: DataOnlyParentTerminalProjectionInput,
  ): void {
    if (message.role !== "assistant" || message.content !== input.assistant.content
      || message.model !== input.assistant.model
      || JSON.stringify(message.attachments ?? []) !== JSON.stringify(input.assistant.attachments)) {
      throw new Error(`Staged assistant projection conflicts with terminal input: ${input.executionId}`);
    }
  }

  private matchesAssistantBody(
    message: NonNullable<ReturnType<MessageRepo["findByIdInThread"]>>,
    input: DataOnlyParentLiveMessageInput,
  ): boolean {
    return message.role === "assistant" && message.content === input.content
      && message.model === input.model
      && JSON.stringify(message.attachments ?? []) === JSON.stringify(input.attachments);
  }

  private projectionForMessage(message: NonNullable<ReturnType<MessageRepo["findByIdInThread"]>>): StagedParentTerminalProjection {
    const narrative = this.narrative.loadForMessages([message]);
    return {
      projection: { message, narrative },
      messageId: message.id,
      toolCallCount: narrative.filter((entry) => entry.kind === "toolCall").length,
    };
  }

  /** Confirm the terminal checkpoint and publish the staged assistant in one transaction. */
  publishAcceptedTerminal(input: DataOnlyParentTurnFinishInput): void {
    const staged = "kind" in input.projection
      ? this.loadStagedTerminalProjection(input.threadId, input.executionId, input.projection.messageId)
      : input.projection;
    this.assertStagedAssistant(input.threadId, staged);
    this.finalizeProjectionCompatibility(input, staged);
  }

  /** Confirm the terminal checkpoint and publish the staged assistant in one transaction. */
  finish(
    input: DataOnlyParentTurnFinishInput,
    onBatchWrite?: (batch: CanonicalTerminalBatchWrite) => void,
  ): Promise<CanonicalAgentBatchedCommitResult> {
    const projection = this.terminalProjection(input);
    return this.canonical.finishParentTurnBatched({
      ...input,
      projectTurn: () => projection,
      finalizeCompatibility: () => this.finalizeProjectionCompatibility(input, projection),
    }, onBatchWrite);
  }

  private terminalProjection(input: DataOnlyParentTurnFinishInput): ParentTurnProjection {
    const staged = "kind" in input.projection
      ? this.loadStagedTerminalProjection(input.threadId, input.executionId, input.projection.messageId)
      : input.projection;
    this.assertStagedAssistant(input.threadId, staged);
    return {
      message: staged.message
        ? {
            ...staged.message,
            is_internal: false,
            outcome: input.outcome,
            outcomeExecutionId: input.executionId,
          }
        : null,
      narrative: this.canonical.parentOwnedNarrative(input.threadId, input.turnId, staged.narrative),
    };
  }

  private finalizeProjectionCompatibility(input: DataOnlyParentTurnFinishInput, projection: ParentTurnProjection): void {
    if (input.outcome === "completed") this.threads.completeRelocationTurn(input.threadId, input.executionId);
    const fileEvidence = input.fileEvidence;
    const selectedTurnDiff = selectTerminalDiff(input, projection.message !== null);
    if (!projection.message) {
      this.markEmptyTerminalFileChanges(input.threadId, fileEvidence);
      return;
    }
    this.messages.setAssistantOutcome(projection.message.id, input.outcome, input.executionId);
    this.messages.publishAssistant(projection.message.id);
    if (fileEvidence?.snapshot) {
      const snapshot = fileEvidence.snapshot;
      this.turnSnapshots.create({ messageId: projection.message.id, threadId: snapshot.threadId,
        refBefore: snapshot.refBefore, refAfter: snapshot.refAfter, filesChanged: [...snapshot.filesChanged],
        fileEffects: snapshot.fileEffects, worktreePath: null });
      this.markEmptyTerminalFileChanges(input.threadId, fileEvidence);
    }
    if (selectedTurnDiff) this.turnDiffs.create({
      id: NodeCrypto.randomUUID(), message_id: projection.message.id, ...selectedTurnDiff,
    });
  }

  private markEmptyTerminalFileChanges(threadId: string, evidence?: PreparedExecutionFileEvidence): void {
    if (evidence && (evidence.fileEffects.fileCount > 0 || evidence.filesChanged.length > 0)) {
      this.markThreadFilesChanged.run(threadId);
    }
  }

  private loadStagedTerminalProjection(threadId: string, executionId: string, messageId?: string): ParentTurnProjection {
    if (messageId !== undefined && !/^[0-9a-f]{64}$/.test(messageId)) {
      throw new Error("Invalid staged assistant message identity");
    }
    const id = messageId ?? deriveTurnAssistantMessageId(threadId, `execution:${executionId}`);
    const message = this.messages.findByIdInThreadIncludingInternal(threadId, id);
    if (!message && messageId) throw new Error(`Staged assistant projection not found: ${messageId}`);
    if (!message) return { message: null, narrative: [] };
    if (message.role !== "assistant" || !message.is_internal) {
      throw new Error(`Staged assistant projection is not private: ${id}`);
    }
    return { message, narrative: this.narrative.loadForMessages([message]) };
  }

  private assertStagedAssistant(threadId: string, projection: ParentTurnProjection): void {
    const projected = projection.message;
    if (!projected) return;
    const staged = stagedAssistantSchema.nullable().parse(this.stagedAssistant.get(projected.id, threadId));
    if (!staged || staged.role !== "assistant" || staged.content !== projected.content) {
      throw new Error(`Staged assistant projection not found: ${projected.id}`);
    }
  }
}

function selectTerminalDiff(input: DataOnlyParentTurnFinishInput, hasAssistant: boolean): SelectedTurnDiff | null | undefined {
  if (input.fileEvidence) assertExecutionFileEvidence(input, hasAssistant);
  const selected = input.fileEvidence?.selectedTurnDiff ?? input.selectedTurnDiff;
  if (selected && (input.outcome !== "completed" || !hasAssistant
    || !validSelectedTurnDiff(selected, input.threadId))) {
    throw new Error("Invalid selected turn diff for terminal assistant");
  }
  return selected;
}

function assertExecutionFileEvidence(input: DataOnlyParentTurnFinishInput, hasAssistant: boolean): void {
  const evidence = input.fileEvidence;
  if (!evidence || input.selectedTurnDiff || (!hasAssistant && evidence.selectedTurnDiff)
    || !validExecutionFileEvidence(evidence, input.threadId, input.turnId,
      input.executionId, input.deliveryAttempt)) {
    throw new Error("Invalid execution file evidence for terminal assistant");
  }
}

function validExecutionFileEvidence(
  evidence: PreparedExecutionFileEvidence,
  threadId: string,
  turnId: string,
  executionId: string,
  deliveryAttempt: number | undefined,
): boolean {
  if (!sameTerminalFileOwner(evidence, threadId, turnId, executionId, deliveryAttempt)
    || !TurnFileEffectSummarySchema().safeParse(evidence.fileEffects).success
    || evidence.fileEffects.fileCount !== evidence.fileEffects.effects.length) return false;
  const snapshot = evidence.snapshot;
  if (!snapshot) return evidence.fileEffects.fileCount === 0 && evidence.filesChanged.length === 0;
  return validFilesChanged(evidence, snapshot) && validExecutionSnapshot(snapshot, evidence);
}

/** Tracked workspace paths are authoritative; without them, filesChanged is the Git comparison of real refs. */
function validFilesChanged(
  evidence: PreparedExecutionFileEvidence,
  snapshot: NonNullable<PreparedExecutionFileEvidence["snapshot"]>,
): boolean {
  const paths = evidence.fileEffects.effects.filter((effect) => effect.scope === "workspace")
    .map((effect) => effect.path);
  if (paths.length > 0) return JSON.stringify(evidence.filesChanged) === JSON.stringify(paths);
  return evidence.filesChanged.length === 0 || (snapshot.refBefore !== "" && snapshot.refAfter !== "");
}

function sameTerminalFileOwner(
  evidence: PreparedExecutionFileEvidence,
  threadId: string,
  turnId: string,
  executionId: string,
  deliveryAttempt: number | undefined,
): boolean {
  return Number.isSafeInteger(deliveryAttempt) && deliveryAttempt !== undefined && deliveryAttempt >= 1
    && evidence.threadId === threadId && evidence.turnId === turnId
    && evidence.executionId === executionId && evidence.deliveryAttempt === deliveryAttempt;
}

function validExecutionSnapshot(
  snapshot: NonNullable<PreparedExecutionFileEvidence["snapshot"]>,
  evidence: PreparedExecutionFileEvidence,
): boolean {
  return snapshot.threadId === evidence.threadId && snapshot.executionId === evidence.executionId
    && snapshot.worktreePath === null && isSnapshotRef(snapshot.refBefore) && isSnapshotRef(snapshot.refAfter)
    && JSON.stringify(snapshot.filesChanged) === JSON.stringify(evidence.filesChanged)
    && JSON.stringify(snapshot.fileEffects) === JSON.stringify(evidence.fileEffects);
}

function isSnapshotRef(ref: string): boolean {
  return ref === "" || /^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(ref);
}

function validSelectedTurnDiff(selected: SelectedTurnDiff, threadId: string): boolean {
  if (selected.thread_id !== threadId || !Number.isSafeInteger(selected.revision) || selected.revision < 0) return false;
  if (selected.source === "git") return selected.patch === null;
  if (selected.source !== "native" && selected.source !== "tracked") return false;
  return validSelectedPatch(selected.source, selected.patch);
}

function validSelectedPatch(source: "native" | "tracked", patch: string | null): boolean {
  if (typeof patch !== "string" || Buffer.byteLength(patch, "utf8") > TURN_DIFF_MAX_BYTES) return false;
  return source === "native" && patch.length === 0 || parseTurnDiff(patch) !== null;
}

function isUnfinishedLostTurn(
  turn: ReturnType<CanonicalAgentStore["loadTurnByExecution"]>,
  checkpoint: ReturnType<CanonicalAgentStore["loadCheckpoint"]>,
  input: LostParentExecutionInput,
): boolean {
  return Boolean(turn && checkpoint && turn.id === input.turnId
    && checkpoint.threadId === input.threadId && checkpoint.turnId === input.turnId
    && checkpoint.terminalOutcome === null);
}

function settleTerminalNarrative(
  items: readonly ParentNarrativeRecoveryItem[],
  messageId: string,
  outcome: TurnOutcome,
  endedAt: string,
  assistantContent: string,
): ParentNarrativeRecoveryItem[] {
  const finalText = assistantContent.trim();
  let lastThoughtOrder = -Infinity;
  for (const item of items) {
    if (item.kind === "narrationSegment") lastThoughtOrder = Math.max(lastThoughtOrder, item.record.sort_order);
  }
  const held = backgroundHeldToolIds(narrativeToolCallLinks(items));
  return items.map((item) => {
    if (item.kind === "approval") return { kind: "approval", record: { ...item.record, message_id: messageId } };
    if (item.kind === "toolCall") return settleToolCall(item, messageId, outcome, endedAt, held);
    if (item.kind === "hook") return settleHook(item, messageId, endedAt);
    return settleThought(item, messageId, finalText, lastThoughtOrder);
  });
}

function hasTerminalSubstance(
  input: DataOnlyParentTerminalProjectionInput,
  snapshot: readonly ParentNarrativeRecoveryItem[],
): boolean {
  return Boolean(input.assistant.content.trim()) || input.assistant.attachments.length > 0 || snapshot.length > 0;
}

function settleToolCall(
  item: Extract<ParentNarrativeRecoveryItem, { kind: "toolCall" }>,
  messageId: string,
  outcome: TurnOutcome,
  endedAt: string,
  held: ReadonlySet<string>,
): ParentNarrativeRecoveryItem {
  // A background call and the steps under it outlive their turn; only its own late result settles them.
  const settles = isToolCallActive(item.record.status) && !held.has(item.record.id);
  return { kind: "toolCall", record: {
    ...item.record,
    message_id: messageId,
    status: settles ? terminalToolStatus(outcome) : item.record.status,
    phase: settles ? undefined : item.record.phase,
    completed_at: settles ? endedAt : item.record.completed_at,
  } };
}

function settleHook(
  item: Extract<ParentNarrativeRecoveryItem, { kind: "hook" }>,
  messageId: string,
  endedAt: string,
): ParentNarrativeRecoveryItem {
  const durationMs = item.record.ended_at
    ? item.record.duration_ms
    : Math.max(0, Date.parse(endedAt) - Date.parse(item.record.started_at));
  return { kind: "hook", record: {
    ...item.record,
    message_id: messageId,
    duration_ms: durationMs,
    ended_at: item.record.ended_at ?? endedAt,
  } };
}

function settleThought(
  item: Extract<ParentNarrativeRecoveryItem, { kind: "narrationSegment" }>,
  messageId: string,
  finalText: string,
  lastThoughtOrder: number,
): ParentNarrativeRecoveryItem {
  const thoughtText = item.record.text.trim();
  const isFinalResponse = item.record.kind !== "reasoning" && !item.record.id.startsWith("assistant-text:") && finalText.length > 0 && thoughtText.length > 0
    && (thoughtText === finalText || (item.record.sort_order === lastThoughtOrder && finalText.endsWith(thoughtText)));
  return { kind: "narrationSegment", record: {
    ...item.record,
    message_id: messageId,
    is_final_response: isFinalResponse ? 1 : item.record.is_final_response,
  } };
}

function terminalToolStatus(outcome: TurnOutcome): "completed" | "failed" | "cancelled" {
  if (outcome === "errored" || outcome === "interrupted") return "failed";
  return outcome === "cancelled" ? "cancelled" : "completed";
}
