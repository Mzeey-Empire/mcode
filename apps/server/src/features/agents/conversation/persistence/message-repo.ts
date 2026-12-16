import type { Effect } from "effect";
import type { PersistenceFailure } from "../../../../runtime/persistence/sqlite/database-writer.js";
import { repositoryWriteEffect } from "../../../../runtime/persistence/sqlite/repository-write-effect.js";
import { THREAD_GET_TRANSCRIPT_MAX_BYTES } from "@mcode/contracts/thread-control";
import { type ParentNarrativeRecoveryItem } from "@mcode/contracts/models/narrative-recovery";
import { recoveredNarrativeWriteOperation } from "../narrative/persistence/recovered-narrative-write-operation.js";
import { inject, injectable } from "tsyringe";
import type { Database } from "bun:sqlite";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { MessageStore } from "./message-store.js";
import { messageWriteOperations } from "./message-write-operations.js";
export type { ThreadControlMessageRecord } from "./message-store.js";

/** Read-only queries and committed mutations for MessageRepo. */
@injectable()
export class MessageRepo {
  private readonly reader: MessageStore;

  constructor(@inject("Database") db: Database, @inject(ApplicationDatabaseWriter) private readonly writer: ApplicationDatabaseWriter) {
    this.reader = new MessageStore(db);
  }

  listFileEvidence(...args: Parameters<MessageStore["listFileEvidence"]>): ReturnType<MessageStore["listFileEvidence"]> {
    return this.reader.listFileEvidence(...args);
  }

  /** Commit the complete recovered detail projection against its owning assistant message. */
  persistRecoveredNarrative(messageId: string, items: readonly ParentNarrativeRecoveryItem[], replaceExisting = false): Promise<void> {
    return this.writer.execute(recoveredNarrativeWriteOperation, [messageId, [...items], replaceExisting]);
  }

  create(threadId: Parameters<MessageStore["create"]>[0], role: Parameters<MessageStore["create"]>[1], content: Parameters<MessageStore["create"]>[2], sequence: Parameters<MessageStore["create"]>[3], attachments?: Parameters<MessageStore["create"]>[4], replyToMessageId?: Parameters<MessageStore["create"]>[5], quotedText?: Parameters<MessageStore["create"]>[6], model?: Parameters<MessageStore["create"]>[7], isInternal?: Parameters<MessageStore["create"]>[8], mentions?: Parameters<MessageStore["create"]>[9], previewAnnotations?: Parameters<MessageStore["create"]>[10], origin: Parameters<MessageStore["create"]>[11] = { type: "composer" }, messageId?: Parameters<MessageStore["create"]>[12], selectedTextComments?: Parameters<MessageStore["create"]>[13], systemNotice?: Parameters<MessageStore["create"]>[14], pullRequestWake?: Parameters<MessageStore["create"]>[15]): Promise<ReturnType<MessageStore["create"]>> {
    return this.writer.execute(messageWriteOperations.create, [threadId, role, content, sequence, attachments, replyToMessageId, quotedText, model, isInternal, mentions, previewAnnotations, origin, messageId, selectedTextComments, systemNotice, pullRequestWake]);
  }

  createSystemNotice(threadId: Parameters<MessageStore["createSystemNotice"]>[0], content: Parameters<MessageStore["createSystemNotice"]>[1], sequence: Parameters<MessageStore["createSystemNotice"]>[2], systemNotice: Parameters<MessageStore["createSystemNotice"]>[3]): Promise<ReturnType<MessageStore["createSystemNotice"]>> {
    return this.writer.execute(messageWriteOperations.createSystemNotice, [threadId, content, sequence, systemNotice]);
  }

  /** Commit one timeline note per stopped run. */
  createActionStop(...input: Parameters<MessageStore["createActionStop"]>): Promise<ReturnType<MessageStore["createActionStop"]>> {
    return this.writer.execute(messageWriteOperations.createActionStop, input);
  }

  /** Commit a stop note's first dismissal and return the persisted message. */
  dismissActionStop(...input: Parameters<MessageStore["dismissActionStop"]>): Promise<ReturnType<MessageStore["dismissActionStop"]>> {
    return this.writer.execute(messageWriteOperations.dismissActionStop, input);
  }

  /** Replace the notices under one key with a single notice after the thread's latest message. */
  replaceKeyedSystemNotice(...input: Parameters<MessageStore["replaceKeyedSystemNotice"]>): Promise<ReturnType<MessageStore["replaceKeyedSystemNotice"]>> {
    return this.writer.execute(messageWriteOperations.replaceKeyedSystemNotice, input);
  }

  beginNoticeSession(threadId: Parameters<MessageStore["beginNoticeSession"]>[0], sessionId: Parameters<MessageStore["beginNoticeSession"]>[1]): Promise<ReturnType<MessageStore["beginNoticeSession"]>> {
    return this.writer.execute(messageWriteOperations.beginNoticeSession, [threadId, sessionId]);
  }

  listSessionNotices(threadId: Parameters<MessageStore["listSessionNotices"]>[0]): ReturnType<MessageStore["listSessionNotices"]> {
    return this.reader.listSessionNotices(threadId);
  }

  createAssistantIdempotent(input: Parameters<MessageStore["createAssistantIdempotent"]>[0]): Promise<ReturnType<MessageStore["createAssistantIdempotent"]>> {
    return this.writer.execute(messageWriteOperations.createAssistantIdempotent, [input]);
  }

  setAssistantOutcome(messageId: Parameters<MessageStore["setAssistantOutcome"]>[0], outcome: Parameters<MessageStore["setAssistantOutcome"]>[1], executionId?: Parameters<MessageStore["setAssistantOutcome"]>[2]): Promise<ReturnType<MessageStore["setAssistantOutcome"]>> {
    return this.writer.execute(messageWriteOperations.setAssistantOutcome, [messageId, outcome, executionId]);
  }

  publishAssistant(messageId: Parameters<MessageStore["publishAssistant"]>[0]): Promise<ReturnType<MessageStore["publishAssistant"]>> {
    return this.writer.execute(messageWriteOperations.publishAssistant, [messageId]);
  }

  getLatestSequenceIncludingInternal(threadId: Parameters<MessageStore["getLatestSequenceIncludingInternal"]>[0]): ReturnType<MessageStore["getLatestSequenceIncludingInternal"]> {
    return this.reader.getLatestSequenceIncludingInternal(threadId);
  }

  /** Check for any persisted message, including internal and unpublished rows. */
  hasMessages(threadId: string): boolean {
    return this.reader.hasMessages(threadId);
  }

  /** Return the newest durable message identity and sequence for terminal publication. */
  latestSequenceMessage(threadId: string): ReturnType<MessageStore["latestSequenceMessage"]> {
    return this.reader.latestSequenceMessage(threadId);
  }

  isLatestNonSystemMessage(threadId: Parameters<MessageStore["isLatestNonSystemMessage"]>[0], messageId: Parameters<MessageStore["isLatestNonSystemMessage"]>[1]): ReturnType<MessageStore["isLatestNonSystemMessage"]> {
    return this.reader.isLatestNonSystemMessage(threadId, messageId);
  }

  appendAttachments(messageId: Parameters<MessageStore["appendAttachments"]>[0], attachments: Parameters<MessageStore["appendAttachments"]>[1]): Promise<ReturnType<MessageStore["appendAttachments"]>> {
    return this.writer.execute(messageWriteOperations.appendAttachments, [messageId, attachments]);
  }

  listByThread(threadId: Parameters<MessageStore["listByThread"]>[0], limit: Parameters<MessageStore["listByThread"]>[1], before?: Parameters<MessageStore["listByThread"]>[2]): ReturnType<MessageStore["listByThread"]> {
    return this.reader.listByThread(threadId, limit, before);
  }

  listByThreadAfter(threadId: Parameters<MessageStore["listByThreadAfter"]>[0], limit: Parameters<MessageStore["listByThreadAfter"]>[1], after: Parameters<MessageStore["listByThreadAfter"]>[2]): ReturnType<MessageStore["listByThreadAfter"]> {
    return this.reader.listByThreadAfter(threadId, limit, after);
  }

  listByThreadForThreadControl(threadId: Parameters<MessageStore["listByThreadForThreadControl"]>[0], limit: Parameters<MessageStore["listByThreadForThreadControl"]>[1], maxBytes: Parameters<MessageStore["listByThreadForThreadControl"]>[2] = THREAD_GET_TRANSCRIPT_MAX_BYTES): ReturnType<MessageStore["listByThreadForThreadControl"]> {
    return this.reader.listByThreadForThreadControl(threadId, limit, maxBytes);
  }

  listByThreadUpToSequence(threadId: Parameters<MessageStore["listByThreadUpToSequence"]>[0], maxSequence: Parameters<MessageStore["listByThreadUpToSequence"]>[1]): ReturnType<MessageStore["listByThreadUpToSequence"]> {
    return this.reader.listByThreadUpToSequence(threadId, maxSequence);
  }

  findByIdInThread(threadId: Parameters<MessageStore["findByIdInThread"]>[0], messageId: Parameters<MessageStore["findByIdInThread"]>[1]): ReturnType<MessageStore["findByIdInThread"]> {
    return this.reader.findByIdInThread(threadId, messageId);
  }

  /** Confirm a user message after previously admitted database writes have settled. */
  async confirmUserMessage(threadId: string, messageId: string): Promise<boolean> {
    if (this.reader.findByIdInThread(threadId, messageId)?.role === "user") return true;
    // An execution can die after handing its start transaction to the independent writer.
    await this.writer.barrier();
    return this.reader.findByIdInThread(threadId, messageId)?.role === "user";
  }

  findByIdInThreadIncludingInternal(threadId: Parameters<MessageStore["findByIdInThreadIncludingInternal"]>[0], messageId: Parameters<MessageStore["findByIdInThreadIncludingInternal"]>[1]): ReturnType<MessageStore["findByIdInThreadIncludingInternal"]> {
    return this.reader.findByIdInThreadIncludingInternal(threadId, messageId);
  }

  findById(id: Parameters<MessageStore["findById"]>[0]): ReturnType<MessageStore["findById"]> {
    return this.reader.findById(id);
  }

  listIncludingInternal(threadId: Parameters<MessageStore["listIncludingInternal"]>[0]): ReturnType<MessageStore["listIncludingInternal"]> {
    return this.reader.listIncludingInternal(threadId);
  }

  /** Commits persistRecoveredNarrative through the Promise facade with typed persistence failures. */
  persistRecoveredNarrativeEffect(...args: Parameters<MessageRepo["persistRecoveredNarrative"]>): Effect.Effect<Awaited<ReturnType<MessageRepo["persistRecoveredNarrative"]>>, PersistenceFailure> {
    return repositoryWriteEffect(recoveredNarrativeWriteOperation.name, () => this.persistRecoveredNarrative(...args));
  }

  /** Commits create through the Promise facade with typed persistence failures. */
  createEffect(...args: Parameters<MessageRepo["create"]>): Effect.Effect<Awaited<ReturnType<MessageRepo["create"]>>, PersistenceFailure> {
    return repositoryWriteEffect(messageWriteOperations.create.name, () => this.create(...args));
  }

  /** Commits createSystemNotice through the Promise facade with typed persistence failures. */
  createSystemNoticeEffect(...args: Parameters<MessageRepo["createSystemNotice"]>): Effect.Effect<Awaited<ReturnType<MessageRepo["createSystemNotice"]>>, PersistenceFailure> {
    return repositoryWriteEffect(messageWriteOperations.createSystemNotice.name, () => this.createSystemNotice(...args));
  }

  /** Commits replaceKeyedSystemNotice through the Promise facade with typed persistence failures. */
  replaceKeyedSystemNoticeEffect(...args: Parameters<MessageRepo["replaceKeyedSystemNotice"]>): Effect.Effect<Awaited<ReturnType<MessageRepo["replaceKeyedSystemNotice"]>>, PersistenceFailure> {
    return repositoryWriteEffect(messageWriteOperations.replaceKeyedSystemNotice.name, () => this.replaceKeyedSystemNotice(...args));
  }

  /** Commits beginNoticeSession through the Promise facade with typed persistence failures. */
  beginNoticeSessionEffect(...args: Parameters<MessageRepo["beginNoticeSession"]>): Effect.Effect<Awaited<ReturnType<MessageRepo["beginNoticeSession"]>>, PersistenceFailure> {
    return repositoryWriteEffect(messageWriteOperations.beginNoticeSession.name, () => this.beginNoticeSession(...args));
  }

  /** Commits createAssistantIdempotent through the Promise facade with typed persistence failures. */
  createAssistantIdempotentEffect(...args: Parameters<MessageRepo["createAssistantIdempotent"]>): Effect.Effect<Awaited<ReturnType<MessageRepo["createAssistantIdempotent"]>>, PersistenceFailure> {
    return repositoryWriteEffect(messageWriteOperations.createAssistantIdempotent.name, () => this.createAssistantIdempotent(...args));
  }

  /** Commits setAssistantOutcome through the Promise facade with typed persistence failures. */
  setAssistantOutcomeEffect(...args: Parameters<MessageRepo["setAssistantOutcome"]>): Effect.Effect<Awaited<ReturnType<MessageRepo["setAssistantOutcome"]>>, PersistenceFailure> {
    return repositoryWriteEffect(messageWriteOperations.setAssistantOutcome.name, () => this.setAssistantOutcome(...args));
  }

  /** Commits publishAssistant through the Promise facade with typed persistence failures. */
  publishAssistantEffect(...args: Parameters<MessageRepo["publishAssistant"]>): Effect.Effect<Awaited<ReturnType<MessageRepo["publishAssistant"]>>, PersistenceFailure> {
    return repositoryWriteEffect(messageWriteOperations.publishAssistant.name, () => this.publishAssistant(...args));
  }

  /** Commits appendAttachments through the Promise facade with typed persistence failures. */
  appendAttachmentsEffect(...args: Parameters<MessageRepo["appendAttachments"]>): Effect.Effect<Awaited<ReturnType<MessageRepo["appendAttachments"]>>, PersistenceFailure> {
    return repositoryWriteEffect(messageWriteOperations.appendAttachments.name, () => this.appendAttachments(...args));
  }
}
