import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";
import { logger } from "@mcode/shared";
import { createSubagentPresentation, mergeSubagentPresentation, resolveSubagentDuration, resolveSubagentMetadata, resolveSubagentPrompt, encodeCanonicalSubagentDetailTarget, encodeSubagentAliasDetailTarget, type SubagentPresentation } from "@mcode/contracts/models/tool-call-record";
import { isNativeSubagentCall } from "@mcode/contracts/compat/tool-kind";
import { resolveBrowserNarrativeTool } from "@mcode/contracts/models/browser-narrative";
import { isDelegateTaskToolName } from "@mcode/contracts/models/subagent-roster";
import { type ParentNarrativeRecoveryItem } from "@mcode/contracts/models/narrative-recovery";
import { type AgentEvent } from "@mcode/contracts/events/agent-event";
import { isToolCallActive, toolCallResultStatus } from "@mcode/contracts/models/tool-call-record";
import { type ThoughtSegmentKind } from "@mcode/contracts/models/thought-segment";
import { type ProviderId } from "@mcode/contracts/providers/interfaces";
import type { CreateToolCallRecordInput } from "../../tools/persistence/tool-call-record-repo.js";
import type { CreateThoughtSegmentInput } from "./persistence/thought-segment-repo.js";
import type { CreateHookExecutionInput } from "../../events/persistence/hook-execution-repo.js";
import type { TurnOutcome } from "../../turns/turn-outcome.js";
import type { ExecutionIdentity } from "../../execution/execution-mailbox-protocol.js";
import { backgroundHeldToolIds } from "../../tools/background-held-tools.js";

const PROVIDERS_WITHOUT_STACK_PARENT_FALLBACK: ReadonlySet<ProviderId> = new Set(["copilot", "opencode"]);

/** Buffered tool call with raw input preserved for deferred summarization. */
export interface BufferedToolCall extends CreateToolCallRecordInput {
  _rawToolInput?: Record<string, unknown>;
  _subagentPresentation?: SubagentPresentation;
}

/** Extracts bounded provider metadata that must survive a persisted Agent card. */
function persistedSubagentMetadata(input: Record<string, unknown>) {
  return {
    subagentPrompt: resolveSubagentPrompt(input.prompt),
    subagentType: resolveSubagentMetadata(input.subagentType),
    subagentAgentId: resolveSubagentMetadata(input.agentId),
    subagentDurationMs: resolveSubagentDuration(input.durationMs),
  };
}

function persistedSubagentIdentityKey(presentation: SubagentPresentation | undefined): string | undefined {
  if (!presentation) return undefined;
  if (presentation.detail.kind === "canonical-child") {
    return encodeCanonicalSubagentDetailTarget(presentation.detail.threadId);
  }
  return presentation.detail.kind === "canonical-alias"
    ? encodeSubagentAliasDetailTarget(presentation.detail.identityKey)
    : undefined;
}

/**
 * In-flight segment accumulated from consecutive narration or reasoning deltas.
 * A turn has at most one, so a delta of the other kind closes it.
 */
interface OpenThought {
  id: string;
  kind: ThoughtSegmentKind;
  text: string;
  startedAt: string;
  sortOrder: number;
}

/** In-flight hook execution awaiting its paired HookCompleted. */
export interface OpenHook {
  id: string;
  hookName: string;
  toolName: string | null;
  phase: string;
  payload: string;
  startedAt: string;
  sortOrder: number;
}

/** One narration record staged for a durable ownership transfer. */
export interface StagedNarrationSegment {
  id: string;
  text: string;
  startedAt: string;
  endedAt: string;
  sortOrder: number;
  openThoughtId?: string;
}

/** Tool-use event shape consumed by {@link NarrativeTurnState.bufferToolCall}. */
export interface BufferToolCallEvent {
  kind?: CreateToolCallRecordInput["kind"];
  subject?: CreateToolCallRecordInput["subject"];
  status?: Extract<AgentEvent, { type: "toolUse" }>["status"];
  backgroundTaskId?: string;
  phase?: Extract<AgentEvent, { type: "toolUse" }>["phase"];
  /** Time the provider produced the tool-use event. */
  occurredAt?: string;
  toolCallId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  parentToolCallId?: string;
  subagentPresentation?: SubagentPresentation;
}

/** Complete narrative rows prepared for one terminal persistence pass. */
export interface PreparedNarrativePersistence {
  toolCalls: CreateToolCallRecordInput[];
  thoughts: CreateThoughtSegmentInput[];
  hooks: CreateHookExecutionInput[];
}

/** Records changed by one execution event, excluding its unchanged narrative history. */
export interface NarrativeRecoveryChanges {
  readonly items: readonly ParentNarrativeRecoveryItem[];
  readonly discardedItemIds: readonly string[];
}

/** Bounds persisted shell commands while retaining enough text for readable expansion. */
const MAX_PERSISTED_COMMAND_CHARS = 4096;

function toolEventTime(occurredAt?: string): string {
  return occurredAt ?? new Date().toISOString();
}

const NARRATIVE_INPUT_SUMMARIZERS: Record<string, (input: Record<string, unknown>) => string> = {
  read: fileInputSummary,
  edit: fileInputSummary,
  write: fileInputSummary,
  file_change: changedFilesInputSummary,
  move: renameInputSummary,
  rename: renameInputSummary,
  bash: commandInputSummary,
  powershell: commandInputSummary,
  shell: commandInputSummary,
  terminal: commandInputSummary,
  command_execution: commandInputSummary,
  grep: patternInputSummary,
  glob: patternInputSummary,
  agent: agentInputSummary,
};

function fileInputSummary(input: Record<string, unknown>): string {
  return String(firstProvidedInputValue(input, ["file_path", "filePath"]) ?? "");
}

/** Codex file changes keep their paths; the generic JSON summary truncates mid-path. */
function changedFilesInputSummary(input: Record<string, unknown>): string {
  return typeof input.files === "string" ? input.files : "";
}

function renameInputSummary(input: Record<string, unknown>): string {
  const source = firstProvidedInputValue(input, [
    "oldPath", "old_path", "oldFilePath", "sourcePath", "source_path", "source", "from",
  ]);
  const destination = firstProvidedInputValue(input, [
    "newPath", "new_path", "destinationPath", "destination_path", "destination", "to", "path",
    "file_path", "filePath", "target_file", "targetFile",
  ]);
  return [source, destination]
    .filter((value): value is string => typeof value === "string")
    .join(" -> ")
    .slice(0, 200);
}

function commandInputSummary(input: Record<string, unknown>): string {
  return String(firstProvidedInputValue(input, ["command"]) ?? "").slice(0, MAX_PERSISTED_COMMAND_CHARS);
}

function patternInputSummary(input: Record<string, unknown>): string {
  return String(firstProvidedInputValue(input, ["pattern"]) ?? "");
}

function agentInputSummary(input: Record<string, unknown>): string {
  return String(firstProvidedInputValue(input, ["description"]) ?? "").slice(0, 100);
}

function delegateTaskTitle(input: Record<string, unknown>): string {
  return String(firstProvidedInputValue(input, ["title"]) ?? "").slice(0, 100);
}

function genericInputSummary(input: Record<string, unknown>): string {
  return JSON.stringify(input).slice(0, 200);
}

function firstProvidedInputValue(input: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    const value = input[key];
    if (value !== null && value !== undefined) return value;
  }
  return undefined;
}

/** Data-only update emitted when a buffered Agent gains its durable identity. */
export type NarrativeTurnStateEffect = {
  readonly kind: "update-subagent-identity";
  readonly toolCallId: string;
  readonly messageId: string;
  readonly identityKey: string;
};

/** Owns one identity's narrative buffers; the live store currently binds by thread. */
export class NarrativeTurnState {
  private turnToolCalls: BufferedToolCall[] = [];
  private agentCallStack: string[] = [];
  private turnSortCounters = 0;
  private turnOpenThought: OpenThought | null = null;
  private turnThoughts: CreateThoughtSegmentInput[] = [];
  /**
   * Provider reasoning ids are only stable within one execution and can repeat across turns,
   * so each block gets a fresh segment id; this map keeps re-delivery of a block idempotent.
   */
  private reasoningSegmentIds = new Map<string, string>();
  private turnOpenHooks = new Map<string, OpenHook>();
  private turnHooks: CreateHookExecutionInput[] = [];
  private readonly effectSink: ((effect: NarrativeTurnStateEffect) => void) | undefined;
  private readonly pendingEffects: NarrativeTurnStateEffect[] = [];
  private recoveryChanges = new Map<string, ParentNarrativeRecoveryItem>();
  private approvals = new Map<string, Extract<ParentNarrativeRecoveryItem, { kind: "approval" }>>();
  private recoveryDiscards = new Set<string>();
  readonly threadId: string;
  readonly execution: ExecutionIdentity | undefined;

  constructor(
    owner: string | ExecutionIdentity,
    effectSink?: (effect: NarrativeTurnStateEffect) => void,
  ) {
    this.threadId = typeof owner === "string" ? owner : owner.threadId;
    this.execution = typeof owner === "string" ? undefined : { ...owner };
    this.effectSink = effectSink;
  }

  /** Share historical records and detach mutations so rejected preparation cannot change accepted state. */
  fork(): NarrativeTurnState {
    if (this.effectSink) throw new Error("A narrative with external effects cannot be forked");
    const copy = new NarrativeTurnState(this.execution ?? this.threadId);
    copy.turnToolCalls = [...this.turnToolCalls];
    copy.agentCallStack = [...this.agentCallStack];
    copy.turnSortCounters = this.turnSortCounters;
    copy.turnOpenThought = structuredClone(this.turnOpenThought);
    copy.turnThoughts = [...this.turnThoughts];
    copy.reasoningSegmentIds = new Map(this.reasoningSegmentIds);
    copy.turnOpenHooks = new Map(this.turnOpenHooks);
    copy.turnHooks = [...this.turnHooks];
    copy.pendingEffects.push(...structuredClone(this.pendingEffects));
    copy.recoveryChanges = new Map(this.recoveryChanges);
    copy.approvals = new Map(this.approvals);
    copy.recoveryDiscards = new Set(this.recoveryDiscards);
    return copy;
  }

  /** Fence a worker command to the exact turn attempt bound to this state. */
  assertExecution(execution: ExecutionIdentity): void {
    const owner = this.execution;
    if (!owner || owner.threadId !== execution.threadId
      || owner.turnId !== execution.turnId || owner.executionId !== execution.executionId) {
      throw new Error(`Narrative turn belongs to a different execution: ${execution.executionId}`);
    }
  }

  private assertThread(threadId: string): void {
    if (threadId !== this.threadId) {
      throw new Error(`Narrative turn belongs to ${this.threadId}, received ${threadId}`);
    }
  }

  /** Return any data-only effects emitted without a live persistence adapter. */
  takeEffects(): NarrativeTurnStateEffect[] {
    return this.pendingEffects.splice(0);
  }

  private emitEffect(effect: NarrativeTurnStateEffect): void {
    if (this.effectSink) this.effectSink(effect);
    else this.pendingEffects.push(effect);
  }

  /**
   * Reset the volatile per-turn buffers at the START of a turn (Trap 3). Mirrors
   * the seeding AgentService used to do in its `sendMessage`/turnStarted prelude.
   * Note: the sort counter and Agent stack are reset separately via
   * {@link resetTurnCounters} on the TurnStarted event so late hooks from the
   * prior turn can still increment the old counter.
   */
  beginTurn(threadId: string): void {
    this.assertThread(threadId);
    this.approvals.clear();
    this.turnToolCalls = [];
    this.turnOpenThought = null;
    this.turnThoughts = [];
    this.reasoningSegmentIds.clear();
    this.turnOpenHooks = new Map();
    this.turnHooks = [];
    this.recoveryChanges.clear();
    this.recoveryDiscards.clear();
  }

  /**
   * Reset the per-turn sort counter and Agent stack. Called from the
   * TurnStarted handler rather than {@link beginTurn} so a fresh counter is
   * available for each new turn while late hooks from the prior turn can still
   * increment the old one (see {@link clearTurn}).
   */
  resetTurnCounters(threadId: string): void {
    this.assertThread(threadId);
    this.turnSortCounters = 0;
    this.agentCallStack = [];
  }

  /** Allocate the next shared sort order for the thread's current turn. */
  nextSortOrder(threadId: string): number {
    this.assertThread(threadId);
    const sortOrder = this.turnSortCounters;
    this.turnSortCounters = sortOrder + 1;
    return sortOrder;
  }

  /**
   * Open or extend the in-flight narration segment from a non-final `textDelta`.
   * The sort order is allocated lazily on the first delta so consecutive deltas
   * keep the same slot, taken BEFORE any following tool call's slot — matching
   * the live client builder. Never touches the `agentCallStack` (Trap 2).
   */
  openOrExtendThought(threadId: string, delta: string, textItemId?: string): void {
    this.assertThread(threadId);
    this.openOrExtendSegment(threadId, "narration", delta, textItemId);
  }

  /**
   * Open or extend the in-flight reasoning segment from a `reasoningDelta`. A block
   * without a provider id extends the open reasoning segment; `done` closes it.
   */
  openOrExtendReasoning(threadId: string, event: Extract<AgentEvent, { type: "reasoningDelta" }>): void {
    this.assertThread(threadId);
    const providerId = event.reasoningItemId;
    let id: string | undefined;
    if (providerId !== undefined) {
      id = this.reasoningSegmentIds.get(providerId) ?? NodeCrypto.randomUUID();
      this.reasoningSegmentIds.set(providerId, id);
    }
    if (!this.openOrExtendSegment(threadId, "reasoning", event.delta, id)) return;
    if (event.done) this.closeOpenThought(threadId);
  }

  /**
   * Close the open segment only when it is reasoning; any answer text or boundary ends a reasoning block.
   * Returns whether a segment closed, so callers know a recovery change is pending.
   */
  closeOpenReasoning(threadId: string): boolean {
    this.assertThread(threadId);
    if (this.turnOpenThought?.kind !== "reasoning") return false;
    this.closeOpenThought(threadId);
    return true;
  }

  /** Returns false when the identified segment already settled, so a re-delivered block is a no-op. */
  private openOrExtendSegment(threadId: string, kind: ThoughtSegmentKind, delta: string, id?: string): boolean {
    if (id && (this.turnThoughts.some((thought) => thought.id === id)
      || this.recoveryDiscards.has(`narrationSegment:${id}`))) return false;
    const current = this.turnOpenThought;
    if (current && (current.kind !== kind || (id && current.id !== id))) this.closeOpenThought(threadId);
    const open = this.turnOpenThought ?? {
      id: id ?? NodeCrypto.randomUUID(),
      kind,
      text: "",
      startedAt: new Date().toISOString(),
      sortOrder: this.nextSortOrder(threadId),
    };
    open.text += delta;
    this.turnOpenThought = open;
    this.recordRecoveryChange(this.openThoughtRecoveryItem(open));
    return true;
  }

  /**
   * Close any in-flight thought segment for the thread and push it onto the
   * closed-thoughts list. Called before a tool call begins (so the thought
   * sorts strictly before the tool) and during turn-end drain.
   */
  closeOpenThought(threadId: string): void {
    this.assertThread(threadId);
    const open = this.turnOpenThought;
    if (!open) return;
    const list = this.turnThoughts;
    const thought: CreateThoughtSegmentInput = {
      id: open.id,
      messageId: "",
      ...(open.kind === "reasoning" ? { kind: open.kind } : {}),
      ...(open.kind === "reasoning" || open.id.startsWith("assistant-text:") ? { isFinalResponse: 0 } : {}),
      text: open.text,
      startedAt: open.startedAt,
      endedAt: new Date().toISOString(),
      sortOrder: open.sortOrder,
    };
    list.push(thought);
    this.turnThoughts = list;
    this.turnOpenThought = null;
    this.recordRecoveryChange(this.thoughtRecoveryItem(thought));
  }

  /** Reconcile or transfer exactly one assistant item, including an already closed thought. */
  settleAssistantTextItem(threadId: string, boundary: Extract<AgentEvent, { type: "assistantMessageBoundary" }>):
    { kind: "unchanged" } | { kind: "closed" } | { kind: "promoted"; text: string } {
    this.assertThread(threadId);
    this.closeOpenReasoning(threadId);
    const id = boundary.textItemId;
    if (!id) {
      if (boundary.isFinalResponse) return { kind: "promoted", text: this.takeOpenThought(threadId) };
      this.closeOpenThought(threadId);
      return { kind: "closed" };
    }
    return this.settleOwnedAssistantTextItem(threadId, boundary, id);
  }

  private settleOwnedAssistantTextItem(threadId: string,
    boundary: Extract<AgentEvent, { type: "assistantMessageBoundary" }>, id: string):
    { kind: "unchanged" } | { kind: "closed" } | { kind: "promoted"; text: string } {
    const open = this.turnOpenThought?.id === id ? this.turnOpenThought : undefined;
    const index = this.turnThoughts.findIndex((thought) => thought.id === id);
    const thought = open ?? this.turnThoughts[index];
    if (!thought) return { kind: "unchanged" };
    const text = boundary.content ?? thought.text;
    if (boundary.isFinalResponse) {
      if (open) this.turnOpenThought = null;
      else this.turnThoughts.splice(index, 1);
      this.recordRecoveryDiscard(`narrationSegment:${id}`);
      return { kind: "promoted", text };
    }
    if (open) {
      this.turnOpenThought = { ...open, text };
      this.closeOpenThought(threadId);
    } else {
      const closed = this.turnThoughts[index];
      if (closed) {
        const corrected = { ...closed, text };
        this.turnThoughts[index] = corrected;
        this.recordRecoveryChange(this.thoughtRecoveryItem(corrected));
      }
    }
    return { kind: "closed" };
  }

  /**
   * Discards the open thought without persisting it.
   *
   * Called when `AssistantMessageBoundary` reports `isFinalResponse: true` —
   * the streamed text was actually the final assistant response and will be
   * persisted via the `Message` event, so keeping the matching thought row
   * would duplicate the body as a ThoughtBlock in the narrative.
   */
  dropOpenThought(threadId: string): void {
    this.assertThread(threadId);
    if (this.turnOpenThought) this.recordRecoveryDiscard(`narrationSegment:${this.turnOpenThought.id}`);
    this.turnOpenThought = null;
  }

  /**
   * Move the open thought text out of NarrativeStore without persisting it.
   *
   * Used when an authoritative boundary retroactively classifies previously
   * unknown deltas as the final assistant response. The text is removed here
   * so it is not buffered as both narration and the assistant body.
   */
  takeOpenThought(threadId: string): string {
    this.assertThread(threadId);
    const open = this.turnOpenThought;
    if (open) this.recordRecoveryDiscard(`narrationSegment:${open.id}`);
    this.turnOpenThought = null;
    return open?.text ?? "";
  }

  /**
   * Get the current parent tool call ID for a thread's active Agent nesting.
   * This is the fallback consulted by {@link bufferToolCall} when a parent is
   * missing (Trap 1), except for providers that always send explicit parents
   * (Copilot, OpenCode). An omitted provider keeps the fallback enabled.
   */
  getCurrentParentToolCallId(threadId: string, providerId?: ProviderId): string | undefined {
    this.assertThread(threadId);
    if (providerId !== undefined && PROVIDERS_WITHOUT_STACK_PARENT_FALLBACK.has(providerId)) return undefined;
    return this.getStackDerivedParentFallback(threadId);
  }

  /**
   * A single running Agent on the stack (buffer `status === "running"`) can
   * serve as a parent fallback when the SDK omits `parent_tool_use_id`.
   * Zero or multiple running Agents means the fallback is ambiguous (parallel
   * dispatch, nested agents, or coordinator work after children); return
   * undefined so tools do not attach under the wrong subagent row.
   */
  private getStackDerivedParentFallback(threadId: string): string | undefined {
    this.assertThread(threadId);
    const stack = this.agentCallStack;
    if (stack.length === 0) return undefined;

    const buffer = this.turnToolCalls;
    const runningAgentIds: string[] = [];
    for (const agentId of stack) {
      const row = buffer.find(
        (b) => b.toolCallId === agentId && isNativeSubagentCall(b),
      );
      if (row?.status === "running") {
        runningAgentIds.push(agentId);
      }
    }

    return runningAgentIds.length === 1 ? runningAgentIds[0] : undefined;
  }

  /**
   * Buffer a tool call event for later persistence and return the parent tool
   * call ID attributed to it. An explicit provider parent always wins. The
   * stack fallback applies to non-Agent calls when exactly one Agent is still
   * running (Trap 1), except for providers that always send explicit parents
   * (Copilot, OpenCode). Agent calls never inherit a stack-derived parent and
   * are pushed onto the `agentCallStack` (Trap 2 push site).
   */
  bufferToolCall(threadId: string, event: BufferToolCallEvent, providerId?: ProviderId): string | undefined {
    this.assertThread(threadId);
    const buffer = this.turnToolCalls;
    const stack = this.agentCallStack;
    const parentToolCallId = this.resolveParentToolCallId(threadId, event, providerId);
    this.logParentToolCallAttribution(threadId, event, parentToolCallId, stack.length);
    const existing = this.mutableBufferedToolCall(threadId, event.toolCallId);
    if (existing) {
      existing.kind = event.kind ?? existing.kind;
      // A partial update, such as model enrichment, carries an empty subject and must not erase the original.
      existing.subject = event.subject ? { ...existing.subject, ...event.subject } : existing.subject;
      const parent = this.updateExistingBufferedToolCall(existing, event, parentToolCallId);
      this.recordRecoveryChange(this.toolCallRecoveryItem(existing));
      return parent;
    }
    return this.addBufferedToolCall(
      threadId,
      buffer,
      stack,
      event,
      parentToolCallId,
    );
  }

  private resolveParentToolCallId(
    threadId: string,
    event: BufferToolCallEvent,
    providerId: ProviderId | undefined,
  ): string | undefined {
    this.assertThread(threadId);
    if (isNativeSubagentCall(event)) return event.parentToolCallId;
    return event.parentToolCallId ?? this.getCurrentParentToolCallId(threadId, providerId);
  }

  private logParentToolCallAttribution(
    threadId: string,
    event: BufferToolCallEvent,
    parentToolCallId: string | undefined,
    stackDepth: number,
  ): void {
    this.assertThread(threadId);
    if (isNativeSubagentCall(event) || !parentToolCallId) return;
    logger.debug("bufferToolCall: parent attribution", {
      threadId,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      sdkParent: event.parentToolCallId ?? null,
      stackDepth,
      attributed: parentToolCallId,
      source: event.parentToolCallId ? "sdk" : "stack-fallback",
    });
  }

  private updateExistingBufferedToolCall(
    existing: BufferedToolCall,
    event: BufferToolCallEvent,
    parentToolCallId: string | undefined,
  ): string | undefined {
    const shouldMergeDuplicate = this.shouldMergeDuplicateToolCall(existing, event);
    if (existing.status === "running" && event.backgroundTaskId !== undefined) existing.backgroundTaskId = event.backgroundTaskId;
    if ((event.status || event.phase) && isToolCallActive(existing.status)) {
      if (event.status === "running" && !event.phase && existing.phase) {
        existing.startedAt = toolEventTime(event.occurredAt);
      }
      existing.phase = event.phase;
    }
    if (shouldMergeDuplicate) {
      this.mergeDuplicateToolCall(existing, event);
    }
    this.mergeParentToolCallId(
      existing,
      event.parentToolCallId,
      parentToolCallId,
      shouldMergeDuplicate,
    );
    return existing.parentToolCallId;
  }

  private shouldMergeDuplicateToolCall(
    existing: BufferedToolCall,
    event: BufferToolCallEvent,
  ): boolean {
    if (isNativeSubagentCall(existing) && isNativeSubagentCall(event)) return true;
    const rawToolInput = existing._rawToolInput ?? {};
    return existing.status === "running" && (
      Object.keys(rawToolInput).length === 0 || existing.toolName !== event.toolName
    );
  }

  private mergeDuplicateToolCall(existing: BufferedToolCall, event: BufferToolCallEvent): void {
    existing.toolName = event.toolName;
    const mergedToolInput = {
      ...existing._rawToolInput,
      ...event.toolInput,
    };
    existing._rawToolInput = mergedToolInput;
    if (isNativeSubagentCall(event)) {
      existing._subagentPresentation = mergeSubagentPresentation(
        existing._subagentPresentation,
        event.subagentPresentation
          ?? createSubagentPresentation(mergedToolInput, event.toolCallId),
        event.toolCallId,
      );
      this.applyAgentPresentation(existing, mergedToolInput, event.toolCallId);
    }
  }

  private mergeParentToolCallId(
    existing: BufferedToolCall,
    providerParentToolCallId: string | undefined,
    inferredParentToolCallId: string | undefined,
    mergedDuplicate: boolean,
  ): void {
    if (providerParentToolCallId) {
      existing.parentToolCallId = providerParentToolCallId;
      return;
    }
    if (mergedDuplicate && inferredParentToolCallId && !existing.parentToolCallId) {
      existing.parentToolCallId = inferredParentToolCallId;
    }
  }

  private applyAgentPresentation(
    toolCall: BufferedToolCall,
    rawToolInput: Record<string, unknown>,
    toolCallId: string,
  ): void {
    const presentation = toolCall._subagentPresentation
      ?? createSubagentPresentation(rawToolInput, toolCallId);
    toolCall.displayName = presentation.hasExplicitIdentity ? presentation.displayName : undefined;
    toolCall.providerAgentKey = presentation.providerAgentKey;
    toolCall.subagentIdentityKey = persistedSubagentIdentityKey(presentation) ?? toolCall.subagentIdentityKey;
    toolCall.subagentProviderName = this.subagentProviderName(presentation);
    Object.assign(toolCall, persistedSubagentMetadata(rawToolInput));
    if (toolCall.messageId && toolCall.subagentIdentityKey) {
      this.emitEffect({
        kind: "update-subagent-identity",
        toolCallId: toolCall.toolCallId!,
        messageId: toolCall.messageId,
        identityKey: toolCall.subagentIdentityKey,
      });
    }
    toolCall.model = presentation.model;
    toolCall.reasoningEffort = presentation.reasoningEffort;
  }

  private addBufferedToolCall(
    threadId: string,
    buffer: BufferedToolCall[],
    stack: string[],
    event: BufferToolCallEvent,
    parentToolCallId: string | undefined,
  ): string | undefined {
    this.assertThread(threadId);
    const sortOrder = this.nextSortOrder(threadId);
    if (isNativeSubagentCall(event)) {
      stack.push(event.toolCallId);
      this.agentCallStack = stack;
    }
    const presentation = this.subagentPresentation(event);
    const toolCall = this.createBufferedToolCall(event, presentation, sortOrder, parentToolCallId);
    buffer.push(toolCall);
    this.recordRecoveryChange(this.toolCallRecoveryItem(toolCall));
    this.turnToolCalls = buffer;
    return parentToolCallId;
  }

  private subagentPresentation(event: BufferToolCallEvent): SubagentPresentation | undefined {
    if (!isNativeSubagentCall(event)) return undefined;
    return event.subagentPresentation ?? createSubagentPresentation(event.toolInput, event.toolCallId);
  }

  private createBufferedToolCall(
    event: BufferToolCallEvent,
    presentation: SubagentPresentation | undefined,
    sortOrder: number,
    parentToolCallId: string | undefined,
  ): BufferedToolCall {
    const isAgent = isNativeSubagentCall(event);
    return {
      toolCallId: event.toolCallId,
      messageId: "",
      toolName: event.toolName,
      displayName: presentation?.hasExplicitIdentity ? presentation.displayName : undefined,
      kind: event.kind,
      subject: event.subject,
      providerAgentKey: presentation?.providerAgentKey,
      subagentIdentityKey: isAgent ? persistedSubagentIdentityKey(presentation) : undefined,
      subagentProviderName: this.subagentProviderName(presentation),
      ...(isAgent ? persistedSubagentMetadata(event.toolInput) : {}),
      model: presentation?.model,
      reasoningEffort: presentation?.reasoningEffort,
      inputSummary: "",
      outputSummary: "",
      status: event.status ?? "running",
      backgroundTaskId: event.backgroundTaskId,
      phase: event.phase,
      startedAt: toolEventTime(event.occurredAt),
      sortOrder,
      parentToolCallId,
      _rawToolInput: event.toolInput,
      ...(presentation ? { _subagentPresentation: presentation } : {}),
    };
  }

  private subagentProviderName(presentation: SubagentPresentation | undefined): string | undefined {
    if (presentation?.detail.kind !== "transcript-unavailable") return undefined;
    return presentation.detail.providerName;
  }

  /**
   * Update a buffered tool call with its output when its result arrives, and
   * pop the call from the `agentCallStack` if it was an Agent (Trap 2 pop site).
   */
  updateBufferedToolCallOutput(
    threadId: string,
    toolCallId: string,
    output: string,
    isError: boolean,
    toolInput?: Record<string, unknown>,
    outputMeta?: {
      outputTruncated?: boolean;
      outputTotalBytes?: number;
      outputArtifactPath?: string;
      exitCode?: number;
      cancelled?: boolean;
      denied?: boolean;
    },
    subagentPresentation?: SubagentPresentation,
    occurredAt?: string,
  ): void {
    this.assertThread(threadId);
    this.removeAgentFromStack(threadId, toolCallId);
    const toolCall = this.mutableBufferedToolCall(threadId, toolCallId);
    if (!toolCall) return;
    this.applyToolCallOutput(toolCall, output, isError, outputMeta, occurredAt);
    this.mergeToolCallInput(toolCall, toolInput);
    if (isNativeSubagentCall(toolCall)) {
      const incomingPresentation = subagentPresentation
        ?? createSubagentPresentation(toolCall._rawToolInput ?? {}, toolCallId);
      toolCall._subagentPresentation = mergeSubagentPresentation(
        toolCall._subagentPresentation,
        incomingPresentation,
        toolCallId,
      );
      this.applyAgentPresentation(toolCall, toolCall._rawToolInput ?? {}, toolCallId);
    }
    this.recordRecoveryChange(this.toolCallRecoveryItem(toolCall));
  }

  /**
   * Mark a running call the provider keeps alive after its turn ends. Turn
   * settlement then leaves it running until its own late result arrives.
   */
  markToolCallBackground(threadId: string, toolCallId: string, kind?: Extract<AgentEvent, { type: "toolBackgrounded" }>["kind"],
    label?: string, taskId?: string): void {
    this.assertThread(threadId);
    this.removeAgentFromStack(threadId, toolCallId);
    const toolCall = this.mutableBufferedToolCall(threadId, toolCallId);
    if (!toolCall || toolCall.status !== "running") return;
    toolCall.background = true;
    toolCall.backgroundKind = kind;
    toolCall.backgroundLabel = label;
    toolCall.backgroundTaskId = taskId ?? toolCall.backgroundTaskId;
    this.recordRecoveryChange(this.toolCallRecoveryItem(toolCall));
  }

  private removeAgentFromStack(threadId: string, toolCallId: string): void {
    this.assertThread(threadId);
    const stack = this.agentCallStack;
    const stackIndex = stack.indexOf(toolCallId);
    if (stackIndex < 0) return;
    stack.splice(stackIndex, 1);
    this.agentCallStack = stack;
    logger.debug("updateBufferedToolCallOutput: popped Agent from stack", {
      threadId,
      toolCallId,
      remainingDepth: stack.length,
    });
  }

  private latestBufferedToolCall(threadId: string, toolCallId: string): BufferedToolCall | undefined {
    this.assertThread(threadId);
    const buffer = this.turnToolCalls;
    for (let index = buffer.length - 1; index >= 0; index -= 1) {
      if (buffer[index].toolCallId === toolCallId) return buffer[index];
    }
    return undefined;
  }

  private mutableBufferedToolCall(threadId: string, toolCallId: string): BufferedToolCall | undefined {
    this.assertThread(threadId);
    for (let index = this.turnToolCalls.length - 1; index >= 0; index -= 1) {
      if (this.turnToolCalls[index].toolCallId !== toolCallId) continue;
      // Forks share history, so only the record being changed needs a deep copy.
      const detached = structuredClone(this.turnToolCalls[index]);
      this.turnToolCalls[index] = detached;
      return detached;
    }
    return undefined;
  }

  private applyToolCallOutput(
    toolCall: BufferedToolCall,
    output: string,
    isError: boolean,
    outputMeta: {
      outputTruncated?: boolean;
      outputTotalBytes?: number;
      outputArtifactPath?: string;
      exitCode?: number;
      cancelled?: boolean;
      denied?: boolean;
    } | undefined,
    occurredAt?: string,
  ): void {
    const outputLimit = resolveBrowserNarrativeTool(toolCall.toolName) ? 4_000 : 500;
    toolCall.outputSummary = output.slice(0, outputLimit);
    toolCall.outputTruncated = outputMeta?.outputTruncated === true;
    this.applyOutputMetadata(toolCall, outputMeta);
    toolCall.status = toolCallResultStatus({ ...outputMeta, isError });
    toolCall.phase = outputMeta?.denied ? "denied" : undefined;
    toolCall.completedAt = toolEventTime(occurredAt);
    const { startedAt } = toolCall;
    // An event-time result can precede a processing-time start, yielding a negative duration.
    if (startedAt !== undefined && Date.parse(toolCall.completedAt) < Date.parse(startedAt)) {
      toolCall.completedAt = startedAt;
    }
  }

  private applyOutputMetadata(
    toolCall: BufferedToolCall,
    outputMeta: {
      outputTotalBytes?: number;
      outputArtifactPath?: string;
      exitCode?: number;
    } | undefined,
  ): void {
    delete toolCall.outputTotalBytes;
    delete toolCall.outputArtifactPath;
    delete toolCall.exitCode;
    if (outputMeta?.outputTotalBytes != null) toolCall.outputTotalBytes = outputMeta.outputTotalBytes;
    if (outputMeta?.outputArtifactPath) toolCall.outputArtifactPath = outputMeta.outputArtifactPath;
    if (outputMeta?.exitCode !== undefined) toolCall.exitCode = outputMeta.exitCode;
  }

  private mergeToolCallInput(toolCall: BufferedToolCall, toolInput: Record<string, unknown> | undefined): void {
    if (!toolInput || Object.keys(toolInput).length === 0) return;
    toolCall._rawToolInput = {
      ...toolCall._rawToolInput,
      ...toolInput,
    };
  }

  /**
   * Clear the whole Agent stack when a final `Message` event arrives — the turn
   * is over and any Agent calls still on the stack are implicitly done (Trap 2
   * end-of-turn clear). No-ops when the stack is already empty.
   */
  clearAgentStackOnMessage(threadId: string): void {
    this.assertThread(threadId);
    const stack = this.agentCallStack;
    if (stack.length > 0) {
      stack.length = 0;
    }
  }

  /** Snapshot of the thread's buffered tool calls (read-only inspection). */
  getBufferedToolCalls(threadId: string): readonly BufferedToolCall[] {
    this.assertThread(threadId);
    return this.turnToolCalls;
  }

  /** Project only the tool changed by a result; other narrative records remain unchanged. */
  toolRecoveryItem(threadId: string, toolCallId: string): Extract<ParentNarrativeRecoveryItem, { kind: "toolCall" }> | null {
    const toolCall = this.latestBufferedToolCall(threadId, toolCallId);
    return toolCall ? this.toolCallRecoveryItem(toolCall) : null;
  }

  /**
   * Materialize narrative for recovery admission by its retention owner without
   * retaining provider protocol traffic or private raw tool input.
   */
  recoverySnapshot(threadId: string): ParentNarrativeRecoveryItem[] {
    return this.createRecoverySnapshot(threadId);
  }

  /** Materialize terminal history; its whole-operation admission belongs to the progress owner. */
  terminalSnapshot(threadId: string): ParentNarrativeRecoveryItem[] {
    return this.createRecoverySnapshot(threadId);
  }

  private createRecoverySnapshot(threadId: string): ParentNarrativeRecoveryItem[] {
    this.assertThread(threadId);
    const snapshot = [
      ...this.approvals.values(),
      ...this.turnToolCalls.map((toolCall) => this.toolCallRecoveryItem(toolCall)),
      ...this.turnThoughts.map((thought) => this.thoughtRecoveryItem(thought)),
      ...(this.turnOpenThought ? [this.openThoughtRecoveryItem(this.turnOpenThought)] : []),
      ...this.turnHooks.map((hook) => this.hookRecoveryItem(hook)),
      ...Array.from(this.turnOpenHooks.values(), (hook) => this.openHookRecoveryItem(hook)),
    ];
    return this.sortRecoverySnapshot(snapshot);
  }

  /** Drain this execution candidate's changed records and removals without replaying accepted history. */
  takeRecoveryChanges(threadId: string): NarrativeRecoveryChanges {
    this.assertThread(threadId);
    const changes = { items: this.sortRecoverySnapshot([...this.recoveryChanges.values()]),
      discardedItemIds: [...this.recoveryDiscards] };
    this.recoveryChanges.clear();
    this.recoveryDiscards.clear();
    return changes;
  }

  private recordRecoveryChange(item: ParentNarrativeRecoveryItem): void {
    if (!this.execution) return;
    const id = `${item.kind}:${item.record.id}`;
    this.recoveryChanges.set(id, item);
    this.recoveryDiscards.delete(id);
  }

  private recordRecoveryDiscard(id: string): void {
    if (!this.execution) return;
    this.recoveryChanges.delete(id);
    this.recoveryDiscards.add(id);
  }

  /** Allocate one decision's position from the same counter as tools and hooks. */
  recordApproval(event: Extract<AgentEvent, { type: "approvalDecided" }>): void {
    this.assertThread(event.threadId);
    const existing = this.approvals.get(event.requestId);
    const record = {
      id: event.requestId, message_id: "", tool_call_id: event.toolCallId ?? null,
      kind: event.kind, subject_label: event.subjectLabel, outcome: event.outcome, origin: event.origin ?? null,
      decided_at: existing?.record.decided_at ?? new Date().toISOString(),
      sort_order: existing?.record.sort_order ?? this.nextSortOrder(event.threadId),
    };
    if (existing && !NodeUtil.isDeepStrictEqual(existing.record, record)) {
      logger.error("Approval receipt identity conflicts with its saved content", { requestId: event.requestId });
      throw new Error("Approval receipt identity conflicts with its saved content");
    }
    if (existing) return;
    this.closeOpenThought(event.threadId);
    const item = { kind: "approval", record } satisfies ParentNarrativeRecoveryItem;
    this.approvals.set(event.requestId, item);
    this.recordRecoveryChange(item);
  }

  private toolCallRecoveryItem(toolCall: BufferedToolCall): Extract<ParentNarrativeRecoveryItem, { kind: "toolCall" }> {
    return {
      kind: "toolCall",
      record: {
        ...this.toolCallRecoveryIdentityFields(toolCall),
        ...this.toolCallRecoveryPresentationFields(toolCall),
        ...this.toolCallRecoveryOutputFields(toolCall),
        ...this.toolCallRecoveryStateFields(toolCall),
      },
    };
  }

  private toolCallRecoveryIdentityFields(toolCall: BufferedToolCall) {
    return {
      id: this.requireRecoveryString(toolCall.toolCallId, "tool call id"),
      message_id: this.requireRecoveryString(toolCall.messageId, "tool call message id"),
      parent_tool_call_id: toolCall.parentToolCallId ?? null,
      tool_name: toolCall.toolName,
      kind: toolCall.kind,
      subject: toolCall.subject,
      display_name: toolCall.displayName ?? null,
      provider_agent_key: toolCall.providerAgentKey ?? null,
      subagent_identity_key: toolCall.subagentIdentityKey ?? null,
      subagent_provider_name: toolCall.subagentProviderName ?? null,
    };
  }

  private toolCallRecoveryPresentationFields(toolCall: BufferedToolCall) {
    return {
      subagent_prompt: toolCall.subagentPrompt ?? null,
      subagent_type: toolCall.subagentType ?? null,
      subagent_agent_id: toolCall.subagentAgentId ?? null,
      subagent_duration_ms: toolCall.subagentDurationMs ?? null,
      model: toolCall.model ?? null,
      reasoning_effort: toolCall.reasoningEffort ?? null,
    };
  }

  private toolCallRecoveryOutputFields(toolCall: BufferedToolCall) {
    return {
      input_summary: this.toolCallRecoveryInputSummary(toolCall),
      output_summary: toolCall.outputSummary,
      ...(toolCall.outputTruncated ? { output_truncated: 1 } : {}),
      output_total_bytes: toolCall.outputTotalBytes ?? null,
      output_artifact_path: toolCall.outputArtifactPath ?? null,
      exit_code: toolCall.exitCode ?? null,
    };
  }

  private toolCallRecoveryInputSummary(toolCall: BufferedToolCall): string {
    if (toolCall.inputSummary) return toolCall.inputSummary;
    return this.summarizeInput(toolCall.toolName, toolCall._rawToolInput ?? {});
  }

  private toolCallRecoveryStateFields(toolCall: BufferedToolCall) {
    return {
      status: toolCall.status,
      ...(toolCall.phase ? { phase: toolCall.phase } : {}),
      started_at: this.requireRecoveryString(toolCall.startedAt, "tool call start time"),
      completed_at: toolCall.completedAt ?? null,
      sort_order: toolCall.sortOrder,
      ...(toolCall.background ? { background: true } : {}),
      ...(toolCall.backgroundKind ? { background_kind: toolCall.backgroundKind } : {}),
      ...(toolCall.backgroundLabel !== undefined ? { background_label: toolCall.backgroundLabel } : {}),
      ...(toolCall.backgroundTaskId !== undefined ? { background_task_id: toolCall.backgroundTaskId } : {}),
    };
  }

  private thoughtRecoveryItem(thought: CreateThoughtSegmentInput): ParentNarrativeRecoveryItem {
    return {
      kind: "narrationSegment",
      record: {
        id: this.requireRecoveryString(thought.id, "thought id"),
        message_id: this.requireRecoveryString(thought.messageId, "thought message id"),
        text: this.requireRecoveryString(thought.text, "thought text"),
        started_at: this.requireRecoveryString(thought.startedAt, "thought start time"),
        ended_at: thought.endedAt ?? null,
        sort_order: thought.sortOrder,
        ...(thought.isFinalResponse !== undefined ? { is_final_response: thought.isFinalResponse } : {}),
        ...(thought.kind !== undefined ? { kind: thought.kind } : {}),
      },
    };
  }

  private openThoughtRecoveryItem(openThought: OpenThought): ParentNarrativeRecoveryItem {
    return {
      kind: "narrationSegment",
      record: {
        id: openThought.id,
        message_id: "",
        text: openThought.text,
        started_at: openThought.startedAt,
        ended_at: null,
        sort_order: openThought.sortOrder,
        ...(openThought.kind === "reasoning" ? { kind: openThought.kind } : {}),
      },
    };
  }

  private hookRecoveryItem(hook: CreateHookExecutionInput): ParentNarrativeRecoveryItem {
    return {
      kind: "hook",
      record: {
        id: this.requireRecoveryString(hook.id, "hook id"),
        message_id: this.requireRecoveryString(hook.messageId, "hook message id"),
        hook_name: hook.hookName,
        tool_name: hook.toolName,
        phase: hook.phase,
        payload: hook.payload,
        duration_ms: hook.durationMs ?? null,
        did_block: hook.didBlock,
        started_at: this.requireRecoveryString(hook.startedAt, "hook start time"),
        ended_at: hook.endedAt ?? null,
        sort_order: hook.sortOrder,
      },
    };
  }

  private openHookRecoveryItem(hook: OpenHook): ParentNarrativeRecoveryItem {
    return {
      kind: "hook",
      record: {
        id: hook.id,
        message_id: "",
        hook_name: hook.hookName,
        tool_name: hook.toolName,
        phase: hook.phase,
        payload: hook.payload,
        duration_ms: null,
        did_block: false,
        started_at: hook.startedAt,
        ended_at: null,
        sort_order: hook.sortOrder,
      },
    };
  }

  private sortRecoverySnapshot(
    snapshot: ParentNarrativeRecoveryItem[],
  ): ParentNarrativeRecoveryItem[] {
    return snapshot.sort((left, right) => (
      left.record.sort_order - right.record.sort_order || left.record.id.localeCompare(right.record.id)
    ));
  }

  /** Stage narration for recovery without mutating the active turn buffer. */
  stageNarrationSegment(threadId: string, text: string): StagedNarrationSegment | null {
    this.assertThread(threadId);
    const open = this.turnOpenThought;
    const endedAt = new Date().toISOString();
    if (open) {
      return {
        id: open.id,
        text: `${open.text}${text}`,
        startedAt: open.startedAt,
        endedAt,
        sortOrder: open.sortOrder,
        openThoughtId: open.id,
      };
    }
    if (!text) return null;
    return {
      id: NodeCrypto.randomUUID(),
      text,
      startedAt: endedAt,
      endedAt,
      sortOrder: this.turnSortCounters,
    };
  }

  /** Add staged narration to a recovery snapshot without mutating the active turn buffer. */
  recoverySnapshotWithStagedNarration(
    threadId: string,
    staged: StagedNarrationSegment,
  ): ParentNarrativeRecoveryItem[] {
    this.assertThread(threadId);
    const snapshot = this.createRecoverySnapshot(threadId).filter((item) => (
      item.kind !== "narrationSegment" || item.record.id !== staged.id
    ));
    snapshot.push({
      kind: "narrationSegment",
      record: {
        id: staged.id,
        message_id: "",
        text: staged.text,
        started_at: staged.startedAt,
        ended_at: staged.endedAt,
        sort_order: staged.sortOrder,
      },
    });
    return snapshot.sort((left, right) => (
      left.record.sort_order - right.record.sort_order || left.record.id.localeCompare(right.record.id)
    ));
  }

  /** Apply a narration record only after its recovery projection is durable. */
  applyStagedNarrationSegment(threadId: string, staged: StagedNarrationSegment): void {
    this.assertThread(threadId);
    if (staged.openThoughtId) {
      const open = this.turnOpenThought;
      if (!open || open.id !== staged.openThoughtId) {
        throw new Error(`Staged narration no longer matches the open thought: ${staged.id}`);
      }
      this.turnOpenThought = null;
    } else {
      const nextSortOrder = this.turnSortCounters;
      if (nextSortOrder <= staged.sortOrder) {
        this.turnSortCounters = staged.sortOrder + 1;
      }
    }
    const thoughts = this.turnThoughts;
    const thought: CreateThoughtSegmentInput = {
      id: staged.id,
      messageId: "",
      text: staged.text,
      startedAt: staged.startedAt,
      endedAt: staged.endedAt,
      sortOrder: staged.sortOrder,
    };
    thoughts.push(thought);
    this.turnThoughts = thoughts;
    this.recordRecoveryChange(this.thoughtRecoveryItem(thought));
  }

  private requireRecoveryString(value: string | undefined, field: string): string {
    if (value === undefined) throw new Error(`Narrative recovery is missing ${field}`);
    return value;
  }

  /**
   * True when the current turn has buffered at least one narrative contributor —
   * a tool call, a narration segment (open or closed), or a hook (open or
   * closed). A turn with narrative but no assistant body still earns a
   * persisted row.
   */
  hasBufferedNarrative(threadId: string): boolean {
    this.assertThread(threadId);
    return this.narrativeBufferStates(threadId).some(Boolean);
  }

  private narrativeBufferStates(threadId: string): boolean[] {
    this.assertThread(threadId);
    return [
      this.turnToolCalls.length > 0,
      Boolean(this.turnOpenThought),
      this.turnThoughts.length > 0,
      this.turnOpenHooks.size > 0,
      this.turnHooks.length > 0,
    ];
  }

  /**
   * Record an in-flight hook execution (HookStarted). The caller supplies the
   * already-allocated sort order (the late-hook path in AgentService allocates
   * it before deciding routing). Returns the generated row id.
   */
  openHook(
    threadId: string,
    hook: { hookName: string; toolName: string | null; phase: string; payload: string; sortOrder: number },
  ): string {
    this.assertThread(threadId);
    const map = this.turnOpenHooks;
    const replaced = map.get(hook.hookName);
    if (replaced) this.recordRecoveryDiscard(`hook:${replaced.id}`);
    const id = NodeCrypto.randomUUID();
    const open: OpenHook = {
      id,
      hookName: hook.hookName,
      toolName: hook.toolName,
      phase: hook.phase,
      payload: hook.payload,
      startedAt: new Date().toISOString(),
      sortOrder: hook.sortOrder,
    };
    map.set(hook.hookName, open);
    this.recordRecoveryChange(this.openHookRecoveryItem(open));
    this.turnOpenHooks = map;
    return id;
  }

  /** Look up (without removing) an open hook by name. */
  peekOpenHook(threadId: string, hookName: string): OpenHook | undefined {
    this.assertThread(threadId);
    return this.turnOpenHooks.get(hookName);
  }

  /** Remove an open hook by name (after it has been completed or flushed). */
  removeOpenHook(threadId: string, hookName: string): void {
    this.assertThread(threadId);
    const open = this.turnOpenHooks.get(hookName);
    if (open && !this.turnHooks.some((hook) => hook.id === open.id)) this.recordRecoveryDiscard(`hook:${open.id}`);
    this.turnOpenHooks.delete(hookName);
  }

  /** Push a completed hook execution onto the closed-hooks list for persistence. */
  pushClosedHook(threadId: string, hook: CreateHookExecutionInput): void {
    this.assertThread(threadId);
    const list = this.turnHooks;
    list.push(hook);
    this.turnHooks = list;
    if (this.execution) this.recordRecoveryChange(this.hookRecoveryItem(hook));
  }

  /** Settle one turn's buffered records into data-only persistence rows. */
  prepareNarrativePersistence(
    threadId: string,
    messageId: string,
    messageContent: string,
    outcome: TurnOutcome,
  ): PreparedNarrativePersistence {
    this.assertThread(threadId);
    const toolCalls = this.prepareToolCallsForPersistence(threadId, messageId, outcome);
    this.closeOpenThought(threadId);
    this.closeOpenHooksForPersistence(threadId);
    const thoughts = this.prepareThoughtsForPersistence(threadId, messageId, messageContent);
    const hooks = this.prepareHooksForPersistence(threadId, messageId);
    return {
      toolCalls: toolCalls.map(({ _rawToolInput, _subagentPresentation, ...record }) => record),
      thoughts,
      hooks,
    };
  }

  private prepareToolCallsForPersistence(
    threadId: string,
    messageId: string,
    outcome: TurnOutcome,
  ): BufferedToolCall[] {
    this.assertThread(threadId);
    const toolCalls = structuredClone(this.turnToolCalls);
    this.turnToolCalls = toolCalls;
    const settledAt = new Date().toISOString();
    for (const toolCall of toolCalls) toolCall.toolCallId ??= NodeCrypto.randomUUID();
    // A background call and the steps under it outlive the turn; their own late settlement ends them.
    const held = backgroundHeldToolIds(toolCalls.map((toolCall) => ({
      id: toolCall.toolCallId ?? "", parentId: toolCall.parentToolCallId, background: toolCall.background === true,
    })));
    for (const toolCall of toolCalls) {
      if (!held.has(toolCall.toolCallId ?? "")) this.settleRunningToolCall(toolCall, outcome, settledAt);
      toolCall.messageId = messageId;
      this.prepareToolCallInput(toolCall);
    }
    return toolCalls;
  }

  private settleRunningToolCall(
    toolCall: BufferedToolCall,
    outcome: TurnOutcome,
    settledAt: string,
  ): void {
    if (!isToolCallActive(toolCall.status)) return;
    toolCall.status = this.settledToolCallStatus(outcome);
    toolCall.phase = undefined;
    toolCall.completedAt = settledAt;
  }

  private settledToolCallStatus(outcome: TurnOutcome): BufferedToolCall["status"] {
    if (outcome === "errored" || outcome === "interrupted") return "failed";
    if (outcome === "cancelled") return "cancelled";
    return "completed";
  }

  private prepareToolCallInput(toolCall: BufferedToolCall): void {
    const rawToolInput = toolCall._rawToolInput;
    if (toolCall.inputSummary || !rawToolInput) return;
    if (isNativeSubagentCall(toolCall)) {
      this.applyAgentPersistenceMetadata(toolCall, rawToolInput);
    }
    toolCall.inputSummary = this.summarizeInput(toolCall.toolName, rawToolInput);
    delete toolCall._rawToolInput;
  }

  private applyAgentPersistenceMetadata(
    toolCall: BufferedToolCall,
    rawToolInput: Record<string, unknown>,
  ): void {
    const presentation = createSubagentPresentation(rawToolInput, toolCall.toolCallId!);
    const persistedPresentation = toolCall._subagentPresentation ?? presentation;
    toolCall.displayName = persistedPresentation.hasExplicitIdentity
      ? persistedPresentation.displayName
      : undefined;
    toolCall.providerAgentKey = persistedPresentation.providerAgentKey;
    toolCall.subagentIdentityKey = persistedSubagentIdentityKey(persistedPresentation)
      ?? toolCall.subagentIdentityKey;
    toolCall.subagentProviderName = this.subagentProviderName(persistedPresentation);
    Object.assign(toolCall, persistedSubagentMetadata(rawToolInput));
    toolCall.model = persistedPresentation.model;
    toolCall.reasoningEffort = persistedPresentation.reasoningEffort;
  }

  private closeOpenHooksForPersistence(threadId: string): void {
    this.assertThread(threadId);
    const openHookMap = this.turnOpenHooks;
    if (!openHookMap || openHookMap.size === 0) return;
    const list = this.turnHooks;
    const endedAt = new Date().toISOString();
    for (const open of openHookMap.values()) {
      list.push({
        id: open.id,
        messageId: "",
        hookName: open.hookName,
        toolName: open.toolName,
        phase: open.phase,
        payload: open.payload,
        durationMs: Date.parse(endedAt) - Date.parse(open.startedAt),
        didBlock: false,
        startedAt: open.startedAt,
        endedAt,
        sortOrder: open.sortOrder,
      });
    }
    this.turnHooks = list;
    openHookMap.clear();
  }

  private prepareThoughtsForPersistence(
    threadId: string,
    messageId: string,
    messageContent: string,
  ): CreateThoughtSegmentInput[] {
    this.assertThread(threadId);
    const bufferedThoughts = this.turnThoughts.map((thought) => ({ ...thought }));
    this.turnThoughts = bufferedThoughts;
    for (const thought of bufferedThoughts) thought.id ??= NodeCrypto.randomUUID();
    const thoughts = bufferedThoughts.map((thought) => ({ ...thought, messageId }));
    const message = messageContent.trim();
    if (message.length > 0 && thoughts.length > 0) {
      this.markFinalResponseThoughts(thoughts, message);
    }
    return thoughts;
  }

  private markFinalResponseThoughts(
    thoughts: CreateThoughtSegmentInput[],
    message: string,
  ): void {
    const maxSortOrder = Math.max(...thoughts.map((thought) => thought.sortOrder));
    for (const thought of thoughts) {
      const text = thought.text.trim();
      if (text.length > 0 && this.isFinalResponseThought(thought, text, message, maxSortOrder)) {
        thought.isFinalResponse = 1;
      }
    }
  }

  private isFinalResponseThought(
    thought: CreateThoughtSegmentInput,
    text: string,
    message: string,
    maxSortOrder: number,
  ): boolean {
    if (thought.isFinalResponse === 1) return true;
    if (thought.kind === "reasoning" || thought.id?.startsWith("assistant-text:")) return false;
    if (text === message) return true;
    return thought.sortOrder === maxSortOrder && message.endsWith(text);
  }

  private prepareHooksForPersistence(
    threadId: string,
    messageId: string,
  ): CreateHookExecutionInput[] {
    this.assertThread(threadId);
    const bufferedHooks = this.turnHooks.map((hook) => ({ ...hook }));
    this.turnHooks = bufferedHooks;
    for (const hook of bufferedHooks) hook.id ??= NodeCrypto.randomUUID();
    return bufferedHooks.map((hook) => ({ ...hook, messageId }));
  }

  /**
   * Clear the per-turn narrative buffers this store owns. The sort counter and
   * Agent stack are intentionally NOT cleared here — they are reset in the
   * TurnStarted handler so late hooks that arrive after this point can still
   * increment the completed turn's counter (mirrors the old clearTurnState).
   */
  clearTurn(threadId: string): void {
    this.assertThread(threadId);
    this.approvals.clear();
    this.turnToolCalls = [];
    this.turnOpenThought = null;
    this.turnThoughts = [];
    this.reasoningSegmentIds.clear();
    this.turnOpenHooks = new Map<string, OpenHook>();
    this.turnHooks = [];
    this.recoveryChanges.clear();
    this.recoveryDiscards.clear();
  }

  /** Generate a human-readable summary of tool input. */
  private summarizeInput(toolName: string, input: Record<string, unknown>): string {
    if (resolveBrowserNarrativeTool(toolName)) return JSON.stringify(input).slice(0, 4_000);
    if (isDelegateTaskToolName(toolName)) return delegateTaskTitle(input);
    return (NARRATIVE_INPUT_SUMMARIZERS[toolName.toLowerCase()] ?? genericInputSummary)(input);
  }
}
