import { ToolCallRecordSchema } from "@mcode/contracts/models/tool-call-record";
import { isTaskListToolName } from "@mcode/contracts/models/task-list-tools";
import { type AgentItem, type AgentModelState, type AgentTurn } from "@mcode/contracts/compat/agent-model";
import { type Message } from "@mcode/contracts/models/message";
import { type TurnOutcome } from "@mcode/contracts/models/turn-outcome";
import type { ToolCall } from "@/transport/types";
import { recordToToolCall } from "../narrative/build-persisted-narrative";
import { isSubagentLaunchCall } from "../narrative/narrative-builder-helpers";
import { collapseSubagentCalls } from "../narrative/subagent-lifecycle";
import type { ThoughtSegment, TurnSummary } from "../narrative/types";
import {
  agentDisplayStateFromCanonicalTurnStatus,
  type AgentDisplayState,
} from "./virtual-items";

/** Live canonical child state adapted to the shared chat timeline inputs. */
export interface CanonicalMessageProjection {
  messages: Message[];
  /** Latest assistant text that belongs in the shared live response row. */
  streamingText: string | undefined;
  agentDisplayState: AgentDisplayState;
  agentStartTime?: number;
  toolCalls: ToolCall[];
  thoughtSegments: ThoughtSegment[];
  currentTurnMessageId: string;
  /** Includes staged narrative anchors before an answer message is published. */
  currentTurnMessageIds: readonly string[];
  currentTurnResponseKey: string;
  assistantResponseKeys: Record<string, string>;
  turnSummariesByMessageId: Record<string, TurnSummary>;
}

interface CanonicalProjectionInput {
  threadId: string;
  state: AgentModelState;
  messages: readonly Message[];
  toolCalls: readonly ToolCall[];
  thoughtSegments: readonly ThoughtSegment[];
}

const CANONICAL_VISIBLE_TOOL_CALL_LIMIT = 32;

function timestamp(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function compareTurns(left: AgentTurn, right: AgentTurn): number {
  return (timestamp(left.startedAt ?? left.createdAt) ?? 0)
    - (timestamp(right.startedAt ?? right.createdAt) ?? 0)
    || left.id.localeCompare(right.id);
}

function compareItems(left: AgentItem, right: AgentItem): number {
  return (timestamp(left.createdAt) ?? 0) - (timestamp(right.createdAt) ?? 0)
    || left.id.localeCompare(right.id);
}

function canonicalMessage(payload: Record<string, unknown>): Message | undefined {
  if (payload.projection !== "message") return undefined;
  const message = payload.message;
  if (!message || typeof message !== "object") return undefined;
  const candidate = message as Partial<Message>;
  if (!hasCanonicalMessageFields(candidate)) return undefined;
  return candidate as Message;
}

function hasCanonicalMessageFields(candidate: Partial<Message>): boolean {
  const stringFields = [candidate.id, candidate.thread_id, candidate.content, candidate.timestamp];
  return stringFields.every((field) => typeof field === "string")
    && ["user", "assistant", "system"].includes(candidate.role ?? "")
    && typeof candidate.sequence === "number";
}

function payloadString(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === "string" ? value : undefined;
}

function toolInput(payload: Record<string, unknown>): Record<string, unknown> {
  const value = payload.toolInput;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return value === undefined ? {} : { value };
}

function isTerminalTurn(turn: AgentTurn): boolean {
  return turn.status === "Completed"
    || turn.status === "Cancelled"
    || turn.status === "Interrupted"
    || turn.status === "Errored";
}

function terminalTurnOutcome(turn: AgentTurn): TurnOutcome | undefined {
  switch (turn.status) {
    case "Cancelled":
      return "cancelled";
    case "Interrupted":
      return "interrupted";
    case "Errored":
      return "errored";
    case "Completed":
      return "completed";
    default:
      return undefined;
  }
}

function messageOutcomeExecutionId(message: Message | undefined): string | null | undefined {
  return message
    ? (message as Message & { outcomeExecutionId?: string | null }).outcomeExecutionId
    : undefined;
}

function summaryToolCalls(items: readonly AgentItem[]): ToolCall[] {
  const calls = items.flatMap((item) => {
    if (item.kind !== "tool-call") return [];
    if (item.payload.projection === "toolCall") {
      return [recordToToolCall(ToolCallRecordSchema().parse(item.payload.record))];
    }
    return item.payload.projection === "codexChildToolCall"
      ? [{ ...projectedToolCallStart(item, payloadString(item.payload, "nativeItemId") ?? item.id), parentToolCallId: item.parentItemId }]
      : [];
  });
  return collapseSubagentCalls(calls)
    .filter((call) => call.parentToolCallId == null && !isTaskListToolName(call.toolName));
}

function canonicalTurnSummary(turn: AgentTurn, items: readonly AgentItem[]): TurnSummary {
  const topLevelTools = summaryToolCalls(items);
  const reasoningItems = items.filter((item) => item.payload.projection === "codexChildReasoning");
  const activityItems = items.filter((item) =>
    item.payload.projection === "codexChildToolCall"
    || item.payload.projection === "codexChildToolResult"
    || item.payload.projection === "codexChildReasoning");
  const answer = latestAssistantMessage(items);
  const outcome = terminalTurnOutcome(turn);
  const outcomeExecutionId = messageOutcomeExecutionId(answer);
  return {
    counts: {
      steps: topLevelTools.length,
      thoughts: reasoningItems.length,
      subagents: topLevelTools.filter(isSubagentLaunchCall).length,
    },
    ...canonicalTurnTiming(turn, activityItems),
    ...(outcome !== undefined && outcome !== "completed" ? { outcome } : {}),
    ...(outcomeExecutionId !== undefined ? { outcomeExecutionId } : {}),
    ...(turn.permissionMode !== "full" && { approvalReview: { mode: turn.approvalReviewMode, reason: turn.approvalReviewReason } }),
  };
}

function datedItemValues(items: readonly AgentItem[], field: "createdAt" | "updatedAt"): number[] {
  return items.flatMap((item) => {
    const value = timestamp(item[field]);
    return value === undefined ? [] : [value];
  });
}

/** The turn's wall-clock bounds and their difference. The bounds let a replay read the duration on its transport's clock. */
function canonicalTurnTiming(turn: AgentTurn, activityItems: readonly AgentItem[]): Pick<TurnSummary, "durationMs" | "startedAt" | "endedAt"> {
  const turnStartedAt = timestamp(turn.startedAt ?? turn.createdAt);
  const turnEndedAt = timestamp(turn.endedAt ?? turn.updatedAt);
  if (turnStartedAt !== undefined && turnEndedAt !== undefined) {
    return { durationMs: Math.max(0, turnEndedAt - turnStartedAt), startedAt: turnStartedAt, endedAt: Math.max(turnStartedAt, turnEndedAt) };
  }
  const starts = datedItemValues(activityItems, "createdAt");
  const ends = datedItemValues(activityItems, "updatedAt");
  if (starts.length > 0 && ends.length > 0) {
    const startedAt = Math.min(...starts);
    const endedAt = Math.max(startedAt, ...ends);
    return { durationMs: endedAt - startedAt, startedAt, endedAt };
  }
  return { durationMs: null };
}

function latestAssistantMessage(items: readonly AgentItem[]): Message | undefined {
  return [...items].reverse()
    .map((item) => canonicalMessage(item.payload))
    .find((message) => message?.role === "assistant");
}

function projectedMessages(items: readonly AgentItem[]): Message[] {
  return items.flatMap((item) => {
    const message = canonicalMessage(item.payload);
    return message ? [message] : [];
  });
}

function mergedMessages(messages: readonly Message[], projected: readonly Message[]): Message[] {
  const messagesById = new Map(messages.map((message) => [message.id, message]));
  for (const message of projected) messagesById.set(message.id, message);
  const sorted = [...messagesById.values()].sort((left, right) => left.sequence - right.sequence || left.id.localeCompare(right.id));
  return openedTurnsFirst(sorted, projected);
}

/**
 * A turn the provider started by itself opens with its notice, and the canonical turn records the notice before
 * the answer. The sequence numbers of the two can disagree, because the answer can be numbered locally before the
 * notice arrives, so the turn's own order wins. A steer is a user message too, but it belongs after the answer.
 */
function openedTurnsFirst(sorted: Message[], projected: readonly Message[]): Message[] {
  const answer = projected.find((message) => message.role === "assistant");
  if (!answer) return sorted;
  const ordered = [...sorted];
  for (const notice of projected.filter((message) => message.systemNotice?.kind === "provider-turn")) {
    const noticeAt = ordered.findIndex((message) => message.id === notice.id);
    const answerAt = ordered.findIndex((message) => message.id === answer.id);
    if (noticeAt < 0 || answerAt < 0 || noticeAt < answerAt) continue;
    ordered.splice(noticeAt, 1);
    ordered.splice(answerAt, 0, notice);
  }
  return ordered;
}

function projectedResponse(messages: readonly Message[], projected: readonly Message[]) {
  const assistantMessage = [...projected].reverse().find((message) => message.role === "assistant");
  return { assistantMessage, messages: mergedMessages(messages, projected), streamingText: undefined };
}

function turnMessageIds(items: readonly AgentItem[]): string[] {
  return [...new Set(items.flatMap(({ payload }) => {
    const message = canonicalMessage(payload);
    if (message) return [message.id];
    const narrative = payload.narrative;
    const record = payload.record ?? (narrative && typeof narrative === "object" && "record" in narrative ? narrative.record : undefined);
    return record && typeof record === "object" && "message_id" in record && typeof record.message_id === "string"
      ? [record.message_id] : [];
  }))];
}

function projectedToolCallStart(item: AgentItem, nativeItemId: string): ToolCall {
  const startedAt = timestamp(item.createdAt);
  return {
    id: nativeItemId, toolName: payloadString(item.payload, "toolName") ?? "Tool", toolInput: toolInput(item.payload), output: null, isError: false, isComplete: false,
    ...(startedAt === undefined ? {} : { startedAt, lastActivityAt: startedAt }),
  };
}

function projectedToolCallTiming(
  item: AgentItem,
  existing: ToolCall | undefined,
): Pick<ToolCall, "startedAt" | "lastActivityAt" | "durationMs"> {
  const completedAt = timestamp(item.updatedAt) ?? timestamp(item.createdAt);
  const startedAt = existing?.startedAt ?? timestamp(item.createdAt);
  return {
    ...(startedAt === undefined ? {} : { startedAt }), ...(completedAt === undefined ? {} : { lastActivityAt: completedAt }),
    ...(startedAt === undefined || completedAt === undefined ? {} : { durationMs: Math.max(0, completedAt - startedAt) }),
  };
}

function projectedToolCallResult(item: AgentItem, nativeItemId: string, existing: ToolCall | undefined): ToolCall {
  return {
    id: nativeItemId,
    toolName: existing?.toolName ?? "Tool",
    toolInput: existing?.toolInput ?? {},
    output: payloadString(item.payload, "output") ?? "",
    isError: item.payload.isError === true,
    isComplete: true,
    ...projectedToolCallTiming(item, existing),
  };
}

function projectedToolIdentity(item: AgentItem): string | undefined {
  return item.payload.projection === "codexChildToolCall" || item.payload.projection === "codexChildToolResult"
    ? payloadString(item.payload, "nativeItemId") ?? item.id
    : undefined;
}

function visibleProjectedToolIds(items: readonly AgentItem[]): Set<string> | undefined {
  const allIds = new Set<string>();
  for (const item of items) {
    const id = projectedToolIdentity(item);
    if (id) allIds.add(id);
  }
  if (allIds.size <= CANONICAL_VISIBLE_TOOL_CALL_LIMIT) return undefined;

  const visibleIds = new Set<string>();
  for (let index = items.length - 1; index >= 0 && visibleIds.size < CANONICAL_VISIBLE_TOOL_CALL_LIMIT; index -= 1) {
    const id = projectedToolIdentity(items[index]!);
    if (id) visibleIds.add(id);
  }
  return visibleIds;
}

function projectedToolCall(item: AgentItem, calls: Map<string, ToolCall>): void {
  const nativeItemId = payloadString(item.payload, "nativeItemId") ?? item.id;
  if (item.payload.projection === "codexChildToolCall") {
    calls.set(nativeItemId, projectedToolCallStart(item, nativeItemId));
    return;
  }
  if (item.payload.projection === "codexChildToolResult") {
    calls.set(nativeItemId, projectedToolCallResult(item, nativeItemId, calls.get(nativeItemId)));
  }
}

function projectedToolCalls(items: readonly AgentItem[]): Map<string, ToolCall> {
  const calls = new Map<string, ToolCall>();
  const visibleIds = visibleProjectedToolIds(items);
  for (const item of items) {
    const id = projectedToolIdentity(item);
    if (visibleIds && (!id || !visibleIds.has(id))) continue;
    projectedToolCall(item, calls);
  }
  return calls;
}

function visibleToolCalls(toolCalls: readonly ToolCall[], projectedCalls: Iterable<ToolCall>): ToolCall[] {
  const calls = new Map(toolCalls.map((toolCall) => [toolCall.id, toolCall]));
  for (const toolCall of projectedCalls) calls.set(toolCall.id, toolCall);
  const visible = [...calls.values()];
  return visible.length <= CANONICAL_VISIBLE_TOOL_CALL_LIMIT
    ? visible
    : visible.slice(-CANONICAL_VISIBLE_TOOL_CALL_LIMIT);
}

function projectedThoughtSegments(items: readonly AgentItem[], terminal: boolean, activityItems: readonly AgentItem[]): ThoughtSegment[] {
  const thoughts: ThoughtSegment[] = [];
  for (const item of items.filter((candidate) => candidate.payload.projection === "codexChildReasoning")) {
    const text = payloadString(item.payload, "content");
    const startedAt = timestamp(item.createdAt);
    if (text === undefined || startedAt === undefined) continue;
    const hasLaterItem = activityItems.some((candidate) => candidate.turnId === item.turnId && compareItems(candidate, item) > 0);
    const endedAt = terminal || hasLaterItem ? timestamp(item.updatedAt) ?? startedAt : undefined;
    thoughts.push({ text, startedAt, ...(endedAt === undefined ? {} : { endedAt }), isExplicitNonFinal: true, kind: "reasoning" });
  }
  return thoughts;
}

function settledTurnProjection(threadTurns: readonly AgentTurn[], threadItems: readonly AgentItem[]) {
  const summaries: Record<string, TurnSummary> = {};
  for (const turn of threadTurns.filter(isTerminalTurn)) {
    const turnItems = threadItems.filter((item) => item.turnId === turn.id).sort(compareItems);
    const answer = latestAssistantMessage(turnItems);
    if (!answer) continue;
    summaries[answer.id] = canonicalTurnSummary(turn, turnItems);
  }
  return { turnSummariesByMessageId: summaries };
}

/** Project the latest canonical child turn over hydrated conversation history. */
export function projectCanonicalMessageList({
  threadId,
  state,
  messages,
  toolCalls,
  thoughtSegments,
}: CanonicalProjectionInput): CanonicalMessageProjection | undefined {
  const threadTurns = Object.values(state.turns)
    .filter((turn) => turn.threadId === threadId)
    .sort(compareTurns);
  const latestTurn = threadTurns.at(-1);
  if (!latestTurn) return undefined;

  const terminal = isTerminalTurn(latestTurn);
  const agentDisplayState = agentDisplayStateFromCanonicalTurnStatus(latestTurn.status);
  const threadItems = Object.values(state.items).filter((item) => item.threadId === threadId);
  const displayItems = threadItems.filter((item) => item.payload.projection !== "providerRuntimeEvent");
  const items = displayItems
    .filter((item) => item.turnId === latestTurn.id)
    .sort(compareItems);

  const projected = projectedMessages(items);
  const projectedCalls = projectedToolCalls(items);
  const projectedThoughts = projectedThoughtSegments(items, terminal, threadItems);
  const response = projectedResponse(messages, projected);
  const responseKey = `canonical-turn-response:${latestTurn.id}`;

  return {
    messages: response.messages,
    streamingText: response.streamingText,
    agentDisplayState,
    agentStartTime: timestamp(latestTurn.startedAt ?? latestTurn.createdAt),
    // The canonical model keeps every activity item. The mounted timeline gets a
    // bounded recent window so extreme long-running turns do not monopolize the renderer.
    toolCalls: visibleToolCalls(toolCalls, projectedCalls.values()),
    thoughtSegments: projectedThoughts.length > 0 ? projectedThoughts : [...thoughtSegments],
    currentTurnMessageId: response.assistantMessage?.id ?? "",
    currentTurnMessageIds: turnMessageIds(items),
    currentTurnResponseKey: responseKey,
    assistantResponseKeys: response.assistantMessage ? { [response.assistantMessage.id]: responseKey } : {},
    ...settledTurnProjection(threadTurns, displayItems),
  };
}
