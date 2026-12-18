/**
 * @internal
 * Maps Devin ACP `session/update` notifications to mcode {@link AgentEvent}s.
 *
 * Devin differs from Cursor in three load-bearing ways:
 * - the authoritative tool name is `_meta["cognition.ai/inferenceToolName"]`,
 *   not `kind` (`kind: "edit"` covers both write and write_plan, and
 *   `run_subagent` has no `kind` at all);
 * - plan text is captured from message fences; ACP `plan` updates carry
 *   the task list and map to TodoWrite, without proving a native plan file;
 * - subagent lifecycles stream orphan `tool_call_update`s keyed by agentId with
 *   `_meta.subagent_started`/`subagent_completed` and no `tool_call` marker;
 *   they enrich and close the owning `run_subagent` call instead of becoming
 *   a second Agent call;
 * - a subagent's inner tool calls stream as `tool_call` markers carrying
 *   `_meta.subagent_context.parentAgentId` and never receive a
 *   `tool_call_update`, so they must not gate the final response and are
 *   resolved when the owning subagent completes.
 */

import { withToolMetadata } from "../tool-metadata.js";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import { acpPlanEntriesToTodos, buildTodoWriteEvents } from "../protocols/acp/acp-plan-todo-write.js";

const INFERENCE_TOOL_NAME_META = "cognition.ai/inferenceToolName";
const SUBAGENT_STARTED_META = "cognition.ai/subagent_started";
const SUBAGENT_COMPLETED_META = "cognition.ai/subagent_completed";
const SUBAGENT_CONTEXT_META = "cognition.ai/subagent_context";
const EDITABLE_COMMAND_META = "cognition.ai/editableCommand";
const TERMINAL_EXIT_META = "terminal_exit";

const MAX_RETAINED_TOOL_RESULT_CHARS = 64_000;
const TRUNCATION_MARKER = "\n[Devin tool output truncated]";

/** Maps Devin's `_meta` inference tool name to an Mcode tool name. */
const TOOL_NAME_BY_INFERENCE_NAME: Record<string, string> = {
  read: "Read",
  exec: "Bash",
  write: "Write",
  write_plan: "Write",
  run_subagent: "Agent",
  search: "Grep",
  delete: "Bash",
};

/** Maps ACP `kind` to an Mcode tool name when no inference name exists. */
const TOOL_NAME_BY_ACP_KIND: Record<string, string> = {
  read: "Read",
  edit: "Edit",
  write: "Write",
  command: "Bash",
  execute: "Bash",
  search: "Grep",
  subagent: "Agent",
  delegate: "Agent",
  other: "Tool",
};

const IGNORED_SESSION_UPDATES = new Set<string>([
  "user_message_chunk",
  "available_commands_update",
  "current_mode_update",
  "config_option_update",
  "session_info_update",
]);

/** Outcome reported by Devin's `subagent_completed` meta. */
export interface DevinSubagentCompletion {
  success: boolean;
  summary: string;
}

/** Accumulator and correlation state for one Devin ACP prompt turn. */
export interface DevinAcpTurnState {
  accumulator: {
    assistantText: string;
    assistantFinalText: string;
    toolStartTimes: Map<string, number>;
    pendingToolCalls: Set<string>;
    hasFiredToolThisTurn: boolean;
    textClassification: "unknown" | "final" | null;
  };
  /** toolCallId -> snapshot for permission-request correlation. */
  toolCallById: Map<string, { toolName: string; input: Record<string, unknown>; title?: string }>;
  /** Unresolved `run_subagent` toolCallIds, in arrival order. */
  pendingSubagentCallIds: string[];
  /** agentId -> the toolCallId that represents that subagent, normally its run_subagent marker. */
  subagentCallIdByAgentId: Map<string, string>;
  /** Calls closed by their subagent's `subagent_completed` rather than their own terminal update. */
  subagentOwnedCallIds: Set<string>;
  /** toolCallId -> resolved Mcode tool name. */
  toolNameByCallId: Map<string, string>;
  /** Bounded in-progress result text kept until the terminal update. */
  retainedToolResultByCallId: Map<string, string>;
  /** toolCallIds whose tool_call marker emitted a sparse ToolUse; a merge ToolUse follows once rawInput arrives. */
  deferredToolCallIds: Set<string>;
  /** child toolCallId -> owning subagent agentId for calls carrying subagent_context. */
  subagentChildAgentByCallId: Map<string, string>;
  /** agentId -> outcome once `subagent_completed` arrives; late child markers and late starts read it. */
  completedSubagentByAgentId: Map<string, DevinSubagentCompletion>;
  /** Latest model label from `_cognition.ai/agent_stopped`. */
  stoppedModelLabel: string | null;
  /** Latest stop cause from `_cognition.ai/agent_stopped`; more specific than the prompt `stopReason`. */
  stopCause: string | null;
}

/** Creates a fresh per-turn state bundle. */
export function createDevinAcpTurnState(): DevinAcpTurnState {
  return {
    accumulator: {
      assistantText: "",
      assistantFinalText: "",
      toolStartTimes: new Map(),
      pendingToolCalls: new Set(),
      hasFiredToolThisTurn: false,
      textClassification: null,
    },
    toolCallById: new Map(),
    pendingSubagentCallIds: [],
    subagentCallIdByAgentId: new Map(),
    subagentOwnedCallIds: new Set(),
    toolNameByCallId: new Map(),
    retainedToolResultByCallId: new Map(),
    deferredToolCallIds: new Set(),
    subagentChildAgentByCallId: new Map(),
    completedSubagentByAgentId: new Map(),
    stoppedModelLabel: null,
    stopCause: null,
  };
}

/** Converts one `session/update` notification into zero or more agent events. */
export function mapDevinAcpSessionNotification(
  notification: SessionNotification,
  threadId: string,
  state: DevinAcpTurnState,
): AgentEvent[] {
  const update = notification.update as Record<string, unknown>;
  const kind = update.sessionUpdate;
  if (typeof kind !== "string" || IGNORED_SESSION_UPDATES.has(kind)) return [];
  if (kind === "agent_message_chunk") return mapMessageChunk(threadId, state, update, false);
  if (kind === "agent_thought_chunk") return mapMessageChunk(threadId, state, update, true);
  if (kind === "tool_call") return mapToolCallStarted(update, threadId, state).map(withToolMetadata);
  if (kind === "tool_call_update") return mapToolCallUpdated(update, threadId, state).map(withToolMetadata);
  if (kind === "usage_update") return mapUsageUpdate(update, threadId);
  if (kind === "plan") {
    const todos = acpPlanEntriesToTodos(update.entries);
    return todos.length === 0 ? [] : buildTodoWriteEvents(todos, threadId).map(withToolMetadata);
  }
  return [];
}

// ---------------------------------------------------------------------------
// Text chunks
// ---------------------------------------------------------------------------

function mapMessageChunk(
  threadId: string,
  state: DevinAcpTurnState,
  update: Record<string, unknown>,
  isThought: boolean,
): AgentEvent[] {
  const content = asRecord(update.content);
  if (content?.type !== "text" || typeof content.text !== "string" || !content.text) return [];
  const acc = state.accumulator;
  if (isThought) {
    // Thought text is model reasoning, never narration or the final response. ACP has no item id.
    return [...closeAssistantText(threadId, state), {
      type: AgentEventType.ReasoningDelta,
      threadId,
      delta: content.text,
    }];
  }
  acc.assistantText += content.text;
  const isFinalResponse = acc.pendingToolCalls.size === 0 && acc.hasFiredToolThisTurn;
  const boundary = classifyAssistantText(threadId, state, isFinalResponse);
  if (isFinalResponse) acc.assistantFinalText += content.text;
  return [...boundary, {
    type: AgentEventType.TextDelta,
    threadId,
    delta: content.text,
    ...(isFinalResponse && { isFinalResponse: true }),
  }];
}

function classifyAssistantText(threadId: string, state: DevinAcpTurnState, isFinalResponse: boolean): AgentEvent[] {
  const classification = isFinalResponse ? "final" : "unknown";
  const previous = state.accumulator.textClassification;
  const boundary = previous !== null && previous !== classification ? closeAssistantText(threadId, state) : [];
  state.accumulator.textClassification = classification;
  return boundary;
}

function closeAssistantText(threadId: string, state: DevinAcpTurnState): AgentEvent[] {
  const classification = state.accumulator.textClassification;
  if (classification === null) return [];
  state.accumulator.textClassification = null;
  return [{ type: AgentEventType.AssistantMessageBoundary, threadId, isFinalResponse: classification === "final" }];
}

// ---------------------------------------------------------------------------
// usage_update
// ---------------------------------------------------------------------------

function mapUsageUpdate(update: Record<string, unknown>, threadId: string): AgentEvent[] {
  const used = typeof update.used === "number" ? update.used : undefined;
  if (used === undefined) return [];
  const meta = asRecord(update._meta) ?? {};
  const tokensOut = numberOrUndefined(meta["cognition.ai/outputTokens"]);
  const cacheReadTokens = numberOrUndefined(meta["cognition.ai/cachedReadTokens"]);
  return [{
    type: AgentEventType.ContextEstimate,
    threadId,
    tokensIn: used,
    ...(typeof update.size === "number" ? { contextWindow: update.size } : {}),
    ...(tokensOut !== undefined ? { tokensOut } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
  }];
}

// ---------------------------------------------------------------------------
// tool_call
// ---------------------------------------------------------------------------

function resolveToolName(update: Record<string, unknown>): string {
  const meta = asRecord(update._meta);
  const inference = typeof meta?.[INFERENCE_TOOL_NAME_META] === "string"
    ? meta[INFERENCE_TOOL_NAME_META] as string
    : undefined;
  if (inference) return TOOL_NAME_BY_INFERENCE_NAME[inference] ?? inference;
  const kindName = typeof update.kind === "string" ? TOOL_NAME_BY_ACP_KIND[update.kind] : undefined;
  if (kindName) return kindName;
  return typeof update.title === "string" && update.title ? update.title : "Tool";
}

function mapToolCallStarted(
  update: Record<string, unknown>,
  threadId: string,
  state: DevinAcpTurnState,
): AgentEvent[] {
  const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
  if (!toolCallId) return [];

  const toolName = resolveToolName(update);
  const title = typeof update.title === "string" ? update.title : undefined;
  const rawInput = normalizeAgentMarkerInput(toolName, asRecord(update.rawInput) ?? {});
  const parentAgentId = subagentParentAgentId(update);
  const priorOutcome = completedParentOutcome(state, parentAgentId);
  state.toolNameByCallId.set(toolCallId, toolName);
  state.toolCallById.set(toolCallId, { toolName, input: rawInput, title });

  if (toolName === "Agent" && !state.pendingSubagentCallIds.includes(toolCallId)) {
    state.pendingSubagentCallIds.push(toolCallId);
  }

  state.accumulator.toolStartTimes.set(toolCallId, Date.now());
  state.accumulator.hasFiredToolThisTurn = true;
  registerPendingToolCall(state, toolCallId, parentAgentId, priorOutcome);

  if (Object.keys(rawInput).length === 0 && priorOutcome === undefined) {
    // Marker-only tool_call: emit ToolUse now so the timeline keeps invocation
    // order; a merge ToolUse follows once an update carries rawInput.
    state.deferredToolCallIds.add(toolCallId);
  }
  return [...closeAssistantText(threadId, state),
    ...toolCallStartEvents(threadId, toolCallId, toolName, rawInput, parentCallId(state, parentAgentId), priorOutcome)];
}

/** Success flag of a child's subagent when that subagent already completed. */
function completedParentOutcome(state: DevinAcpTurnState, parentAgentId: string | undefined): boolean | undefined {
  if (parentAgentId === undefined) return undefined;
  return state.completedSubagentByAgentId.get(parentAgentId)?.success;
}

/**
 * Agent markers carry `task` but the narrative extractors read `description`;
 * without this every Devin subagent row renders the generic "Subagent task".
 */
function normalizeAgentMarkerInput(
  toolName: string,
  rawInput: Record<string, unknown>,
): Record<string, unknown> {
  if (toolName !== "Agent" || typeof rawInput.description === "string") return rawInput;
  const task = rawInput.task;
  if (typeof task !== "string" || !task.trim()) return rawInput;
  return { ...rawInput, description: task };
}

/** Emits the ToolUse, plus an immediate ToolResult for a child whose subagent already completed. */
function toolCallStartEvents(
  threadId: string,
  toolCallId: string,
  toolName: string,
  rawInput: Record<string, unknown>,
  parentToolCallId: string | undefined,
  priorOutcome: boolean | undefined,
): AgentEvent[] {
  const use: AgentEvent = {
    type: AgentEventType.ToolUse,
    threadId,
    toolCallId,
    toolName,
    toolInput: rawInput,
    ...(parentToolCallId ? { parentToolCallId } : {}),
  };
  // A late child gets no later update; closing it now keeps no card active.
  const result: AgentEvent = {
    type: AgentEventType.ToolResult,
    threadId,
    toolCallId,
    output: "",
    isError: priorOutcome === false,
  };
  return priorOutcome === undefined ? [use] : [use, result];
}

// ---------------------------------------------------------------------------
// tool_call_update
// ---------------------------------------------------------------------------

function isTerminalStatus(status: unknown): boolean {
  return status === "completed" || status === "failed";
}

function hasResultData(update: Record<string, unknown>): boolean {
  return update.rawOutput !== undefined
    || (Array.isArray(update.content) && update.content.length > 0);
}

function boundedOutput(output: string): string {
  if (output.length <= MAX_RETAINED_TOOL_RESULT_CHARS) return output;
  const retained = MAX_RETAINED_TOOL_RESULT_CHARS - TRUNCATION_MARKER.length;
  return `${output.slice(0, retained)}${TRUNCATION_MARKER}`;
}

/** Extracts displayable text from one tool_call_update content block. */
function blockText(block: unknown): string | undefined {
  const record = asRecord(block);
  if (!record || record.type === "diff") return undefined;
  const inner = asRecord(record.content);
  if (inner?.type === "text" && typeof inner.text === "string") return inner.text;
  const resource = inner ? asRecord(inner.resource) : undefined;
  return typeof resource?.text === "string" ? resource.text : undefined;
}

/** Extracts displayable output text from a tool_call_update payload. */
function formatToolResultOutput(update: Record<string, unknown>): string {
  const content = update.content;
  const pieces = Array.isArray(content)
    ? content.map(blockText).filter((text): text is string => text !== undefined)
    : [];
  if (pieces.length === 0 && typeof update.rawOutput === "string") return update.rawOutput;
  return pieces.join("\n");
}

function subagentStartedEvents(
  started: Record<string, unknown>,
  agentId: string,
  threadId: string,
  state: DevinAcpTurnState,
): AgentEvent[] {
  // Devin emits subagent_started in spawn order, so pair it with the oldest
  // unresolved run_subagent call. `last` would attach every parallel agent to
  // the most recent call, hiding their subtrees under the wrong row. With no
  // marker to pair, the agentId is the only identity Devin gives this subagent,
  // so it becomes the call id rather than an invented parent.
  const callId = state.pendingSubagentCallIds.shift() ?? agentId;
  state.subagentCallIdByAgentId.set(agentId, callId);
  state.subagentOwnedCallIds.add(callId);
  state.accumulator.hasFiredToolThisTurn = true;
  const use: AgentEvent = {
    type: AgentEventType.ToolUse,
    threadId,
    toolCallId: callId,
    toolName: "Agent",
    toolInput: subagentStartedInput(started, agentId),
  };
  const completion = state.completedSubagentByAgentId.get(agentId);
  if (!completion) {
    if (!state.accumulator.toolStartTimes.has(callId)) state.accumulator.toolStartTimes.set(callId, Date.now());
    state.accumulator.pendingToolCalls.add(callId);
    return [use];
  }
  // The completion beat this start and had no call to close, so close it now.
  clearToolCallState(state, callId);
  return [use, subagentResultEvent(threadId, callId, completion)];
}

/**
 * Builds the enrichment merged into the subagent's call. Narrative label and
 * summary extractors read description and subagentType; without them every
 * Devin row renders "Subagent task". Undefined values are dropped so the merge
 * cannot clobber input the run_subagent marker already carried.
 */
function subagentStartedInput(started: Record<string, unknown>, agentId: string): Record<string, unknown> {
  const task = typeof started.task === "string" ? started.task : undefined;
  const profile = typeof started.profile === "string" ? started.profile : undefined;
  const input = {
    task,
    title: typeof started.title === "string" ? started.title : undefined,
    profile,
    description: task,
    subagentType: profile,
    is_background: started.isBackground === true,
    agentId,
  };
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

function subagentResultEvent(
  threadId: string,
  toolCallId: string,
  completion: DevinSubagentCompletion,
): AgentEvent {
  return {
    type: AgentEventType.ToolResult,
    threadId,
    toolCallId,
    output: completion.summary,
    isError: !completion.success,
  };
}

/**
 * Resolves a child's parent call from its `parentAgentId`. A child seen before
 * its subagent_started falls back to the agentId, the same id an unpaired
 * subagent uses as its call.
 */
function parentCallId(state: DevinAcpTurnState, parentAgentId: string | undefined): string | undefined {
  if (parentAgentId === undefined) return undefined;
  return state.subagentCallIdByAgentId.get(parentAgentId) ?? parentAgentId;
}

/**
 * Routes a call into the set that will resolve it: subagent children on the
 * parent's `subagent_completed`, everything else on its own terminal update.
 * Children keep out of `pendingToolCalls` so they cannot suppress the
 * final-response flag; a child whose parent already completed is closed
 * immediately by the caller instead of being registered.
 */
function registerPendingToolCall(
  state: DevinAcpTurnState,
  toolCallId: string,
  parentAgentId: string | undefined,
  priorOutcome: boolean | undefined,
): void {
  if (priorOutcome !== undefined) return;
  if (parentAgentId === undefined) {
    state.accumulator.pendingToolCalls.add(toolCallId);
    return;
  }
  state.subagentChildAgentByCallId.set(toolCallId, parentAgentId);
}

/** Reads `_meta.subagent_context.parentAgentId` from a child tool_call marker. */
function subagentParentAgentId(update: Record<string, unknown>): string | undefined {
  const context = asRecord(asRecord(update._meta)?.[SUBAGENT_CONTEXT_META]);
  const parentAgentId = context?.parentAgentId;
  if (typeof parentAgentId !== "string" || !parentAgentId) return undefined;
  // Devin tags root-level updates with parentAgentId "root"; that is not a real
  // parent, so the call stays top-level.
  return parentAgentId === "root" ? undefined : parentAgentId;
}

/** Releases a subagent's unresolved child calls once the subagent completes. */
function completeSubagentChildren(
  agentId: string,
  success: boolean,
  threadId: string,
  state: DevinAcpTurnState,
): AgentEvent[] {
  const events: AgentEvent[] = [];
  for (const [childCallId, parentAgentId] of state.subagentChildAgentByCallId) {
    if (parentAgentId !== agentId) continue;
    const retained = state.retainedToolResultByCallId.get(childCallId) ?? "";
    clearToolCallState(state, childCallId);
    events.push({
      type: AgentEventType.ToolResult,
      threadId,
      toolCallId: childCallId,
      output: retained,
      isError: !success,
    });
  }
  return events;
}

function subagentCompletedEvents(
  completed: Record<string, unknown>,
  agentId: string,
  threadId: string,
  state: DevinAcpTurnState,
): AgentEvent[] {
  const completion: DevinSubagentCompletion = {
    success: completed.success !== false,
    summary: typeof completed.summary === "string" ? completed.summary : "",
  };
  state.completedSubagentByAgentId.set(agentId, completion);
  const children = completeSubagentChildren(agentId, completion.success, threadId, state);
  const callId = state.subagentCallIdByAgentId.get(agentId);
  // Without a start there is no call yet; subagent_started closes it on arrival.
  if (callId === undefined) return children;
  clearToolCallState(state, callId);
  return [...children, subagentResultEvent(threadId, callId, completion)];
}

function mapSubagentUpdate(
  update: Record<string, unknown>,
  threadId: string,
  state: DevinAcpTurnState,
): AgentEvent[] | null {
  const meta = asRecord(update._meta) ?? {};
  const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
  if (!toolCallId) return null;
  const started = asRecord(meta[SUBAGENT_STARTED_META]);
  if (started) return subagentStartedEvents(started, toolCallId, threadId, state);
  const completed = asRecord(meta[SUBAGENT_COMPLETED_META]);
  if (completed) return subagentCompletedEvents(completed, toolCallId, threadId, state);
  return null;
}

/** Orphan terminal update with no preceding marker: synthesizes its ToolUse. */
function lateToolUseEvent(
  update: Record<string, unknown>,
  toolCallId: string,
  toolName: string,
  threadId: string,
  state: DevinAcpTurnState,
): AgentEvent {
  const snapshot = state.toolCallById.get(toolCallId);
  state.accumulator.toolStartTimes.set(toolCallId, Date.now());
  state.accumulator.pendingToolCalls.add(toolCallId);
  state.accumulator.hasFiredToolThisTurn = true;
  return {
    type: AgentEventType.ToolUse,
    threadId,
    toolCallId,
    toolName,
    toolInput: snapshot?.input ?? (asRecord(update.rawInput) ?? {}),
  };
}

function terminalToolResultEvent(
  update: Record<string, unknown>,
  toolCallId: string,
  threadId: string,
  state: DevinAcpTurnState,
): AgentEvent {
  const output = hasResultData(update)
    ? formatToolResultOutput(update)
    : (state.retainedToolResultByCallId.get(toolCallId) ?? "");
  const meta = asRecord(update._meta) ?? {};
  const terminalExit = asRecord(meta[TERMINAL_EXIT_META]);
  const exitCode = numberOrUndefined(terminalExit?.exit_code);
  return {
    type: AgentEventType.ToolResult,
    threadId,
    toolCallId,
    output: boundedOutput(output),
    isError: update.status === "failed",
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
}

function clearToolCallState(state: DevinAcpTurnState, toolCallId: string): void {
  state.accumulator.toolStartTimes.delete(toolCallId);
  state.accumulator.pendingToolCalls.delete(toolCallId);
  state.toolNameByCallId.delete(toolCallId);
  state.retainedToolResultByCallId.delete(toolCallId);
  state.deferredToolCallIds.delete(toolCallId);
  state.subagentChildAgentByCallId.delete(toolCallId);
  const pendingIdx = state.pendingSubagentCallIds.indexOf(toolCallId);
  if (pendingIdx >= 0) state.pendingSubagentCallIds.splice(pendingIdx, 1);
}

/** Retains bounded in-progress result text for the terminal update. */
function retainInProgressResult(
  update: Record<string, unknown>,
  toolCallId: string,
  state: DevinAcpTurnState,
): void {
  if (!hasResultData(update)) return;
  state.retainedToolResultByCallId.set(
    toolCallId,
    boundedOutput(formatToolResultOutput(update)),
  );
}

function mapTerminalToolUpdate(
  update: Record<string, unknown>,
  toolCallId: string,
  threadId: string,
  state: DevinAcpTurnState,
): AgentEvent[] {
  const events: AgentEvent[] = [];
  const toolName = state.toolNameByCallId.get(toolCallId) ?? resolveToolName(update);
  if (!state.accumulator.toolStartTimes.has(toolCallId)) {
    events.push(lateToolUseEvent(update, toolCallId, toolName, threadId, state));
  }
  events.push(terminalToolResultEvent(update, toolCallId, threadId, state));
  clearToolCallState(state, toolCallId);
  return events;
}

function mapToolCallUpdated(
  update: Record<string, unknown>,
  threadId: string,
  state: DevinAcpTurnState,
): AgentEvent[] {
  const subagentEvents = mapSubagentUpdate(update, threadId, state);
  if (subagentEvents) return subagentEvents;

  const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
  if (!toolCallId) return [];

  const mergeEvents = mergeDeferredToolInput(update, toolCallId, threadId, state);
  // subagent_completed owns this call's close. run_subagent's own result would
  // overwrite the summary, and for a background subagent it lands while the
  // subagent still runs.
  if (state.subagentOwnedCallIds.has(toolCallId)) return mergeEvents;

  if (update.status === "in_progress") {
    retainInProgressResult(update, toolCallId, state);
    return mergeEvents;
  }

  const isStatuslessResult = update.status === undefined && hasResultData(update);
  if (!isTerminalStatus(update.status) && !isStatuslessResult) return mergeEvents;
  return [...mergeEvents, ...mapTerminalToolUpdate(update, toolCallId, threadId, state)];
}

/**
 * Emits a merge ToolUse when an update carries rawInput for a call whose marker
 * went out without args; the client folds it into the existing card.
 */
function mergeDeferredToolInput(
  update: Record<string, unknown>,
  toolCallId: string,
  threadId: string,
  state: DevinAcpTurnState,
): AgentEvent[] {
  if (!state.deferredToolCallIds.has(toolCallId)) return [];
  const rawInput = asRecord(update.rawInput);
  if (!rawInput || Object.keys(rawInput).length === 0) return [];
  state.deferredToolCallIds.delete(toolCallId);
  const toolName = state.toolNameByCallId.get(toolCallId) ?? resolveToolName(update);
  const normalizedInput = normalizeAgentMarkerInput(toolName, rawInput);
  const parentToolCallId = parentCallId(state, state.subagentChildAgentByCallId.get(toolCallId));
  return [{
    type: AgentEventType.ToolUse,
    threadId,
    toolCallId,
    toolName,
    toolInput: normalizedInput,
    ...(parentToolCallId ? { parentToolCallId } : {}),
  }];
}

// ---------------------------------------------------------------------------
// Extension notifications
// ---------------------------------------------------------------------------

/**
 * Handles Devin extension notifications. `_cognition.ai/agent_stopped` carries
 * the authoritative model label; it only feeds turn attribution, not a visible
 * event (the prompt response remains the turn boundary).
 */
export function observeDevinExtensionNotification(
  method: string,
  params: unknown,
  state: DevinAcpTurnState | null,
): void {
  if (!state) return;
  if (method !== "_cognition.ai/agent_stopped") return;
  const record = asRecord(params);
  const cause = typeof record?.cause === "string" ? record.cause : undefined;
  if (cause) state.stopCause = cause;
  const stats = record ? asRecord(record.stats) : undefined;
  const label = typeof stats?.modelLabel === "string" ? stats.modelLabel : undefined;
  if (label) state.stoppedModelLabel = label;
}

/** Command preview shown on a permission card, preferring Devin's editable command. */
export function devinPermissionPreview(toolCall: unknown): string | undefined {
  const record = asRecord(toolCall);
  const meta = record ? asRecord(record._meta) : undefined;
  const editable = meta?.[EDITABLE_COMMAND_META];
  return typeof editable === "string" ? editable : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
