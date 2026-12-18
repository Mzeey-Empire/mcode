import type { Message, ToolCall } from "@/transport/types";
import { buildNarrativeItems } from "../narrative/build-narrative";
import { buildPersistedNarrativeItems } from "../narrative/build-persisted-narrative";
import { ANSWERING_STATUS } from "../narrative/run-status";
import type { NarrativeItem } from "../narrative/types";
import { parallelPhase, type ParallelPhase } from "../narrative/parallel-calls";
import { stepChildren, type StepChild } from "../narrative/step-children";
import { isSubagentLaunchCall } from "../narrative/narrative-builder-helpers";
import { rendersAsSingleCallRow } from "../narrative/ToolSummaryLine";
import type { MessageListItem } from "./message-list-virtualization";
import type { ToolCallTransition } from "./useToolCallTransitions";
import { isAgentDisplayActive, liveAnswerShows, liveFinalResponseItemKey, liveTurnPrefix, type ChatVirtualItem, type CurrentTurnResponseIdentity, type PersistedNarrativeRecords, type PersistedNarrativeRecordsByMessage } from "./virtual-items";

const PERSISTED_NARRATIVE_VISIBLE_TOOL_LIMIT = 32;

type PersistedNarrativeRecordSet = NonNullable<PersistedNarrativeRecords>;
type PersistedToolRecord = PersistedNarrativeRecordSet["tools"][number];

/** One independently measured narrative row in the transcript's scroll window. */
export interface TranscriptNarrativeItem {
  readonly type: "narrative-row";
  readonly key: string;
  /** Assistant message whose persisted detail produced this virtual row. */
  readonly messageId?: string;
  readonly item: NarrativeItem;
  readonly index: number;
  /** Set while a step's first call has just started, so the row fades in at full height. */
  readonly transition?: "entering";
  /** The row is a child of the current live disclosure. */
  readonly inLiveWork?: boolean;
}

/** An expanded step child measured and mounted independently of its summary. */
export interface TranscriptToolItem {
  readonly type: "tool-row";
  readonly key: string;
  /** Assistant message whose persisted tool group produced this virtual row. */
  readonly messageId?: string;
  readonly groupKey: string;
  /** Output keys of every call in the group, any of which holds the group open. */
  readonly groupCallKeys: readonly string[];
  readonly child: StepChild;
  readonly index: number;
  readonly count: number;
  readonly inLiveWork?: boolean;
}

/** The approval-review sentence that opens an expanded work fold. */
export interface TranscriptFoldNoteItem {
  readonly type: "fold-note";
  readonly key: string;
  readonly messageId: string;
  readonly text: string;
}

function callDisclosureKey(call: ToolCall): string {
  return `tool-call:${call.id}`;
}

/**
 * Open-state key for what a row discloses beneath itself. A call's output keeps one key whether the call
 * is running, lone, or grouped, so a manual open survives the call completing or its step growing.
 * A merged row of names and a reasoning row own their rows' keys.
 */
export function toolCallDisclosureKey(row: TranscriptNarrativeItem | TranscriptToolItem): string | undefined {
  if (row.type === "tool-row") return row.child.kind === "call" ? callDisclosureKey(row.child.call) : row.key;
  if (row.item.type !== "tool-group" || !rendersAsSingleCallRow(row.item.group)) return undefined;
  const [call] = row.item.group.calls;
  return call ? callDisclosureKey(call) : undefined;
}

/** Output keys of the calls in the tool group a row belongs to. */
export function transcriptGroupCallKeys(row: TranscriptNarrativeItem | TranscriptToolItem): readonly string[] {
  if (row.type === "tool-row") return row.groupCallKeys;
  return row.item.type === "tool-group" ? row.item.group.calls.map(callDisclosureKey) : [];
}

/**
 * A group is open while its own key or any of its calls' output is open, so a
 * call the user opened never lands hidden in a collapsed group when it completes.
 */
export function isTranscriptGroupOpen(row: TranscriptNarrativeItem | TranscriptToolItem, open: ReadonlySet<string>): boolean {
  return open.has(row.type === "tool-row" ? row.groupKey : row.key)
    || transcriptGroupCallKeys(row).some((key) => open.has(key));
}

/**
 * Open-state keys of a subagent row. The user's choice for the group is recorded as an open key or a
 * closed key, never a flip, so it still wins after the group's own default changes when its agents settle.
 */
export function subagentDisclosureKeys(rowKey: string) {
  return { open: `${rowKey}:group-open`, closed: `${rowKey}:group-closed`, more: `${rowKey}:more` } as const;
}

/** Props carrying what the transcript's open keys say about a subagent row; empty for any other row. */
export function subagentDisclosureProps(
  row: TranscriptNarrativeItem | TranscriptToolItem, open: ReadonlySet<string>,
): { subagentGroupOpen?: boolean; subagentMoreOpen?: boolean } {
  if (row.type !== "narrative-row" || row.item.type !== "subagent") return {};
  const keys = subagentDisclosureKeys(row.key);
  return { subagentGroupOpen: open.has(keys.open) ? true : open.has(keys.closed) ? false : undefined, subagentMoreOpen: open.has(keys.more) };
}

/** A step with parallel calls: where it stands and the disclosure keys of its calls. */
export interface ParallelGroupEntry {
  readonly phase: ParallelPhase;
  readonly callKeys: readonly string[];
}

/** The steps with parallel calls among the rows, by row key, so the transcript can open and fold them. */
export function parallelGroupEntries(
  items: readonly MessageListItem[],
): ReadonlyMap<string, ParallelGroupEntry> {
  const entries = new Map<string, ParallelGroupEntry>();
  for (const row of items) {
    if (row.type !== "narrative-row" || row.item.type !== "tool-group") continue;
    const phase = parallelPhase(row.item.group.calls);
    if (phase) entries.set(row.key, { phase, callKeys: transcriptGroupCallKeys(row) });
  }
  return entries;
}

/** Inserts open group children into the existing viewport, without another scroll owner. */
export function expandTranscriptToolGroups(
  items: readonly (ChatVirtualItem | TranscriptNarrativeItem | TranscriptFoldNoteItem)[],
  expandedGroups: ReadonlySet<string>,
): (ChatVirtualItem | TranscriptNarrativeItem | TranscriptFoldNoteItem | TranscriptToolItem)[] {
  return items.flatMap((row): (ChatVirtualItem | TranscriptNarrativeItem | TranscriptFoldNoteItem | TranscriptToolItem)[] => {
    if (row.type !== "narrative-row" || row.item.type !== "tool-group" || !isTranscriptGroupOpen(row, expandedGroups)) return [row];
    if (rendersAsSingleCallRow(row.item.group)) return [row];
    const groupCallKeys = transcriptGroupCallKeys(row);
    const children = stepChildren(row.item.group);
    return [row, ...children.map((child, index): TranscriptToolItem => ({
      type: "tool-row", key: `${row.key}:${stepChildKey(child)}`, groupKey: row.key, groupCallKeys, child, index, count: children.length,
      messageId: row.messageId,
      inLiveWork: row.inLiveWork,
    }))];
  });
}

function stepChildKey(child: StepChild): string {
  switch (child.kind) {
    case "call": return `call:${child.call.id}`;
    case "merged": return `merged:${child.callKind}`;
    case "thought": return `thought:${child.segment.startedAt}`;
  }
}

function rowIdentity(item: NarrativeItem): string {
  switch (item.type) {
    case "thought": return `thought:${item.segment.startedAt}`;
    case "reasoning": return `reasoning:${item.segment.startedAt}`;
    case "tool-group": return `tool:${item.group.calls[0]?.id}`;
    case "subagent": return `subagent:${item.toolCall.id}`;
    case "delta": return "delta";
    default: return markerRowIdentity(item);
  }
}

function markerRowIdentity(item: Extract<NarrativeItem, { type: "hook" | "approval" | "notice" }>): string {
  switch (item.type) {
    case "hook": return `hook:${item.hook.hookName}:${item.hook.startedAt}`;
    case "approval": return `approval:${item.receipt.requestId}`;
    case "notice": return `notice:${item.notice.id}`;
  }
}


function includePersistedToolWithParents(
  record: PersistedToolRecord,
  byId: ReadonlyMap<string, PersistedToolRecord>,
  selected: Set<string>,
): void {
  if (selected.has(record.id)) return;
  selected.add(record.id);
  const parent = record.parent_tool_call_id ? byId.get(record.parent_tool_call_id) : undefined;
  if (parent) includePersistedToolWithParents(parent, byId, selected);
}

function visiblePersistedTools(
  tools: PersistedNarrativeRecordSet["tools"],
): PersistedNarrativeRecordSet["tools"] {
  if (tools.length <= PERSISTED_NARRATIVE_VISIBLE_TOOL_LIMIT) return tools;
  const byId = new Map(tools.map((tool) => [tool.id, tool]));
  const ordered = [...tools].sort((left, right) => left.sort_order - right.sort_order || left.id.localeCompare(right.id));
  const selected = new Set<string>();
  for (let index = ordered.length - 1; index >= 0 && selected.size < PERSISTED_NARRATIVE_VISIBLE_TOOL_LIMIT; index -= 1) {
    includePersistedToolWithParents(ordered[index]!, byId, selected);
  }
  return tools.filter((tool) => selected.has(tool.id));
}

function visiblePersistedRecords(
  records: PersistedNarrativeRecordSet,
): PersistedNarrativeRecordSet {
  const tools = visiblePersistedTools(records.tools);
  return tools === records.tools ? records : { ...records, tools };
}

function narrativeRows(
  prefix: string,
  items: readonly NarrativeItem[],
  messageId?: string,
): TranscriptNarrativeItem[] {
  const occurrences = new Map<string, number>();
  return items.filter((item) => item.type !== "delta" && item.type !== "hook").map((item, index) => {
    const identity = rowIdentity(item);
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);
    return {
      type: "narrative-row",
      key: `narrative:${prefix}:${identity}:${occurrence}`,
      messageId,
      item,
      index,
    };
  });
}

type ExpandedTranscriptItem = ChatVirtualItem | TranscriptNarrativeItem | TranscriptFoldNoteItem;
type WorkFoldVirtualItem = Extract<ChatVirtualItem, { type: "work-fold" }>;
type NarrativeFlowVirtualItem = Extract<ChatVirtualItem, { type: "narrative-flow" }>;

function placeSettledHeader(items: readonly ChatVirtualItem[], currentTurn?: CurrentTurnResponseIdentity): readonly ChatVirtualItem[] {
  const header = items.find((item) => item.type === "work-fold" && currentTurn?.messageIds?.includes(item.messageId));
  if (!header) return items;
  const flow = items.find((item) => item.type === "narrative-flow");
  const rest = items.filter((item) => item !== header && item !== flow);
  const firstMessageIndex = rest.findIndex((item) => item.type === "message" && item.message.role === "assistant"
    && item.message.thread_id === currentTurn?.threadId && currentTurn.messageIds?.includes(item.message.id));
  if (firstMessageIndex < 0) return items;
  return [...rest.slice(0, firstMessageIndex), header, ...(flow ? [flow] : []), ...rest.slice(firstMessageIndex)];
}

/** The rows the live row opens: finished work, without a reasoning block that is still streaming. */
function currentWorkItems(live: NarrativeFlowVirtualItem) {
  return buildNarrativeItems({
    ...live,
    thoughtSegments: live.thoughtSegments.filter((segment) => segment.kind !== "reasoning" || segment.endedAt != null),
  }).items;
}

/**
 * The streaming answer and a turn's hooks are not rows of their own, and a running turn's subagent groups stay
 * outside its folds, so only other rows make a header worth opening.
 */
function hasWorkRows(items: readonly { type: string }[]): boolean {
  return items.some((row) => row.type !== "hook" && row.type !== "delta" && row.type !== "subagent");
}

function withoutSubagents(items: readonly NarrativeItem[]): readonly NarrativeItem[] {
  return items.filter((item) => item.type !== "subagent");
}

/**
 * A running turn's subagent groups, from the whole turn so a group never splits where the answer begins.
 * They render under the live row whether its fold is open or closed, so the user sees who is working without
 * opening anything. Once the turn settles its fold owns them again, like every other step.
 */
function pinnedSubagentRows(flow: NarrativeFlowVirtualItem | undefined, prefix: string): TranscriptNarrativeItem[] {
  if (!flow?.toolCalls.some(isSubagentLaunchCall)) return [];
  const { items } = buildNarrativeItems({ ...flow, committedAssistantBody: flow.isAgentRunning ? undefined : flow.committedAssistantBody });
  return narrativeRows(prefix, items.filter((item) => item.type === "subagent"));
}

/**
 * The live row's status under a reply that has painted from a saved message of this turn. The streaming answer slot
 * is empty then, so the status would read "Thinking" under text the reader can already see. It reads "Answering"
 * until reasoning or a tool call starts after the reply was saved, which is the model working again. A reply
 * that streams has no save time, and its own status already says "Answering".
 */
function statusUnderReply(
  indicator: Extract<ChatVirtualItem, { type: "narrative-indicator" }>,
  paintedReplies: readonly Extract<ChatVirtualItem, { type: "message" }>[],
  flow: NarrativeFlowVirtualItem,
): Pick<typeof indicator, "status" | "lastStep"> {
  const savedAt = paintedReplies.reduce((latest, item) => Math.max(latest, Date.parse(item.message.timestamp) || 0), 0);
  if (indicator.status.kind !== "thinking" || savedAt === 0) return indicator;
  const startedLater = flow.thoughtSegments.some((segment) => segment.kind === "reasoning" && segment.startedAt > savedAt)
    || flow.toolCalls.some((call) => call.parentToolCallId == null && (call.startedAt ?? 0) > savedAt);
  return startedLater ? indicator : { status: ANSWERING_STATUS };
}

/**
 * Joins a running turn's rows into one block. Once the answer text streams, the work above it folds under the
 * header, so the reader's text does not move when the turn settles and only the header's label changes.
 * The store cannot always tell at that moment that the text is the final answer: a tool may still close it as
 * narration. The signal it has is the live response row, which is what the answer slot already shows, so the fold
 * follows that row. If a tool then demotes the text, the work returns above it, as it was before the text began.
 * Until the row paints its first sentence the work, with the commentary the agent wrote beside it, stays in view:
 * folding earlier would leave a blank gap before the answer.
 */
function mergeLiveWorkBlock(items: readonly ChatVirtualItem[], expandedFolds: ReadonlySet<string>, currentTurn?: CurrentTurnResponseIdentity): readonly ChatVirtualItem[] {
  const fold = items.find((item) => item.type === "live-work-fold");
  const indicator = items.find((item) => item.type === "narrative-indicator");
  if (!fold) return placeSettledHeader(items, currentTurn);
  if (!indicator) return items;
  const flow = items[items.indexOf(fold) + 1];
  if (flow?.type !== "narrative-flow") return items;
  const bodySegments = flow.thoughtSegments.filter((segment) => {
    return segment.kind !== "reasoning" && segment.text.trim().length > 0;
  });
  const boundary = bodySegments.at(-1);
  const itemsAfterFlow = items.slice(items.indexOf(flow) + 1, items.indexOf(indicator));
  const replies = itemsAfterFlow.filter((item): item is Extract<ChatVirtualItem, { type: "message" }> => {
    return item.type === "message" && item.message.role === "assistant" && item.message.content.trim().length > 0
      // The live row mounts with the first chunk but paints nothing yet, so it is not an answer the reader can see.
      && (!isLiveResponseRow(item, currentTurn) || liveAnswerShows(item.message.content, item.textIsStreaming, item.agentDisplayState));
  });
  const hasReply = replies.some((item) => !bodySegments.some((segment) => segment.text.trim() === item.message.content.trim()));
  const answerIsStreaming = hasReply || replies.some((item) => isLiveResponseRow(item, currentTurn));
  const beforeBoundary = (startedAt: number | undefined): boolean => {
    if (hasReply) return true;
    if (!boundary || startedAt === undefined) return false;
    return startedAt <= boundary.startedAt;
  };
  const callsById = new Map(flow.toolCalls.map((call) => [call.id, call]));
  const belongsToEarlierChunk = (call: ToolCall): boolean => {
    const parent = call.parentToolCallId ? callsById.get(call.parentToolCallId) : undefined;
    return parent ? belongsToEarlierChunk(parent) : beforeBoundary(call.startedAt);
  };
  const chunk = (earlier: boolean): NarrativeFlowVirtualItem => ({
    ...flow,
    toolCalls: flow.toolCalls.filter((call) => belongsToEarlierChunk(call) === earlier),
    thoughtSegments: flow.thoughtSegments.filter((segment) => beforeBoundary(segment.startedAt) === earlier),
    notices: flow.notices?.filter((notice) => beforeBoundary(notice.at) === earlier),
    approvals: flow.approvals?.filter((receipt) => beforeBoundary(receipt.decidedAt) === earlier),
    streamingText: "",
  });
  const headerKey = `turn-header:${fold.key}`;
  const earlierWork = chunk(true);
  // The streaming answer is not a row of its own, so only real rows make the header worth opening.
  const foldable = answerIsStreaming && hasWorkRows(buildNarrativeItems({ ...earlierWork, committedAssistantBody: undefined }).items);
  const earlier = foldable && !expandedFolds.has(headerKey) ? { ...earlierWork, toolCalls: [], thoughtSegments: [], notices: [], approvals: [] } : earlierWork;
  const firstMessageIndex = items.findIndex((item) => item.type === "message" && item.message.role === "assistant"
    && item.message.thread_id === currentTurn?.threadId
    && currentTurn.messageIds?.includes(item.message.id));
  const headerIndex = firstMessageIndex < 0 ? items.indexOf(fold) : Math.min(firstMessageIndex, items.indexOf(fold));
  return items.flatMap((item, index): ChatVirtualItem[] => {
    const header: ChatVirtualItem[] = index === headerIndex
      ? [{ type: "live-turn-header", key: headerKey, startTime: fold.startTime, ...(foldable ? { foldable: true as const } : {}) }]
      : [];
    if (item === fold) return header;
    if (header.length > 0) return [...header, item];
    if (item === flow) return [earlier];
    if (item !== indicator) return [item];
    // The count is the turn's top-level calls, the rule the settled footer uses, not the rows of this chunk: a Thinking row is not a step.
    const current = chunk(false);
    // The chevron follows the rows this row would open, not the turn's step count: steps folded under the header open there.
    const { status, lastStep } = statusUnderReply(indicator, replies, flow);
    return [{ ...fold, key: boundary ? `${fold.key}:${boundary.startedAt}` : fold.key, status, stepCount: indicator.stepCount, lastStep, canOpen: hasWorkRows(currentWorkItems(current)) }, current];
  });
}

/**
 * Work rows mount only when the user opens their fold.
 */
export function isWorkFoldOpen(item: ChatVirtualItem, toggled: ReadonlySet<string>): boolean {
  return toggled.has(item.key);
}

/**
 * The rows each open fold or live-turn header holds, by the header's key. The rows are siblings of the header in the
 * list, so this names which of them the header's disclosure opened: the run of work rows right after it, up to the
 * answer or the next header. Work the live row opens sits before that row and is not counted.
 */
export function foldRowKeys(items: readonly MessageListItem[]): ReadonlyMap<string, readonly string[]> {
  const owned = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const item of items) {
    if (item.type === "work-fold" || item.type === "live-turn-header") {
      current = [];
      owned.set(item.key, current);
    } else if (isFoldRow(item)) {
      current?.push(item.key);
    } else {
      current = undefined;
    }
  }
  return new Map([...owned].filter(([, rows]) => rows.length > 0));
}

function isFoldRow(item: MessageListItem): boolean {
  if (item.type === "fold-note") return true;
  return (item.type === "narrative-row" || item.type === "tool-row") && !item.inLiveWork;
}

/**
 * Expands open work folds into their narrative rows without changing message order.
 * A settled current turn still carries its live narrative-flow item after the fold,
 * so an open fold shows those live rows and a closed fold drops them. Saved records stand in only when the
 * live state shows nothing, because a stopped turn can drop its tools and keep only the answer's thought.
 */
export function expandTranscriptNarrative(
  items: readonly ChatVirtualItem[],
  recordsByMessage: PersistedNarrativeRecordsByMessage,
  expandedFolds: ReadonlySet<string>,
  currentTurn?: CurrentTurnResponseIdentity,
  transitions: ReadonlyMap<string, ToolCallTransition> = new Map(),
): ExpandedTranscriptItem[] {
  const merged = mergeLiveWorkBlock(items, expandedFolds, currentTurn);
  const context: ExpansionContext = {
    recordsByMessage,
    expandedFolds,
    transitions,
    livePrefix: liveTurnPrefix(currentTurn),
    liveFlow: items.find((item) => item.type === "narrative-flow"),
    // A live row with its work after it holds the turn's subagent groups outside every fold, see pinnedSubagentRows.
    pinsSubagents: merged.some((item, index) => item.type === "live-work-fold" && merged[index + 1]?.type === "narrative-flow"),
    currentTurn,
    messages: new Map(items.flatMap((item) => item.type === "message" ? [[item.message.id, item.message] as const] : [])),
  };
  const expanded: ExpandedTranscriptItem[] = [];
  for (let index = 0; index < merged.length; index += 1) {
    const item = merged[index]!;
    const next = merged[index + 1];
    const live = (item.type === "work-fold" || item.type === "live-work-fold") && next?.type === "narrative-flow" ? next : undefined;
    if (live) index += 1;
    expanded.push(...expandItem(item, live, context));
  }
  return expanded;
}

interface ExpansionContext {
  recordsByMessage: PersistedNarrativeRecordsByMessage;
  expandedFolds: ReadonlySet<string>;
  transitions: ReadonlyMap<string, ToolCallTransition>;
  livePrefix: string;
  liveFlow: NarrativeFlowVirtualItem | undefined;
  /** Whether a running turn keeps its subagent groups under its live row, so no fold lists them. */
  pinsSubagents: boolean;
  currentTurn: CurrentTurnResponseIdentity | undefined;
  messages: ReadonlyMap<string, Message>;
}

/** Whether a message row is the current turn's response, by its own key or by the key its saved message was mapped to. */
function isLiveResponseRow(item: Extract<ChatVirtualItem, { type: "message" }>, currentTurn: CurrentTurnResponseIdentity | undefined): boolean {
  const threadId = currentTurn?.threadId ?? "__active_thread__";
  // Saving the answer rotates the turn's response key, so the saved message is recognised by the key it was mapped to.
  const mappedKey = currentTurn?.responseKeysByMessageId?.[item.message.id];
  return item.key === liveFinalResponseItemKey(threadId, currentTurn?.responseKey)
    || (mappedKey !== undefined && item.key === liveFinalResponseItemKey(threadId, mappedKey));
}

/**
 * Where an assistant message goes among a live turn's rows. The live answer is a message row under the
 * response key from its first delta, and its saved message carries that key, so settling never changes the
 * row. Any other prose that arrives while the turn runs is narration, and is dropped when a segment repeats it.
 */
function assistantProseRows(item: Extract<ChatVirtualItem, { type: "message" }>, context: ExpansionContext): ExpandedTranscriptItem[] {
  const flow = context.liveFlow;
  if (item.message.role !== "assistant" || !flow) return [item];
  if (!isAgentDisplayActive(item.agentDisplayState)) return [item];
  if (isLiveResponseRow(item, context.currentTurn)) return [item];
  const repeated = flow.thoughtSegments.some((thought) => (
    thought.kind !== "reasoning" && thought.text.trim() === item.message.content.trim()
  ));
  if (repeated) return [];
  return [{
    type: "narrative-row", key: item.key, index: 0,
    item: {
      type: "thought",
      segment: { text: item.message.content, startedAt: flow.startTime ?? 0 },
      isActive: item.textIsStreaming !== false,
    },
  }];
}

function expandItem(
  item: ChatVirtualItem,
  live: NarrativeFlowVirtualItem | undefined,
  context: ExpansionContext,
): ExpandedTranscriptItem[] {
  if (item.type === "message") return assistantProseRows(item, context);
  if (item.type === "narrative-flow") return liveNarrativeRows(item, context.livePrefix, context.transitions, context.pinsSubagents);
  if (item.type === "live-work-fold") {
    if (!live) return [item];
    const pinned = pinnedSubagentRows(context.liveFlow ?? live, context.livePrefix);
    if (!isWorkFoldOpen(item, context.expandedFolds)) return [item, ...pinned];
    const rows = narrativeRows(context.livePrefix, withoutSubagents(currentWorkItems(live)));
    return [...rows.map((row) => ({ ...row, inLiveWork: true })), item, ...pinned];
  }
  if (item.type !== "work-fold") return [item];
  return context.expandedFolds.has(item.key) ? [item, ...foldChildren(item, live, context)] : [item];
}

function foldChildren(
  fold: WorkFoldVirtualItem,
  live: NarrativeFlowVirtualItem | undefined,
  context: ExpansionContext,
): ExpandedTranscriptItem[] {
  const note: TranscriptFoldNoteItem[] = fold.approvalNote
    ? [{ type: "fold-note", key: `${fold.key}:approval`, messageId: fold.messageId, text: fold.approvalNote }]
    : [];
  const liveFlow = live && fold.notices ? { ...live, notices: fold.notices } : live;
  const liveRows = liveFlow ? liveNarrativeRows(liveFlow, context.livePrefix, context.transitions) : [];
  const rows = liveFlow && (liveRows.some((row) => row.item.type !== "notice") || !context.recordsByMessage[fold.messageId])
    ? liveRows
    : persistedFoldRows(fold, context.recordsByMessage, context.messages.get(fold.messageId)?.outcomeExecutionId);
  return [...note, ...rows];
}

function persistedFoldRows(
  fold: WorkFoldVirtualItem,
  recordsByMessage: PersistedNarrativeRecordsByMessage,
  outcomeExecutionId: string | null | undefined,
): TranscriptNarrativeItem[] {
  const records = recordsByMessage[fold.messageId];
  if (!records) return [];
  const visibleRecords = visiblePersistedRecords(records);
  return narrativeRows(
    outcomeExecutionId ?? fold.messageId,
    buildPersistedNarrativeItems({ ...visibleRecords, messageContent: fold.messageContent, notices: fold.notices }),
    fold.messageId,
  );
}

function liveNarrativeRows(
  item: NarrativeFlowVirtualItem,
  prefix: string,
  transitions: ReadonlyMap<string, ToolCallTransition>,
  omitSubagents = false,
): TranscriptNarrativeItem[] {
  const built = buildNarrativeItems({
    ...item,
    committedAssistantBody: item.isAgentRunning ? undefined : item.committedAssistantBody,
  }).items;
  const rows = narrativeRows(prefix, omitSubagents ? withoutSubagents(built) : built);
  return rows.map((row) => {
    const lead = row.item.type === "tool-group" ? row.item.group.calls[0] : undefined;
    return lead && transitions.get(lead.id)?.phase === "entering" ? { ...row, transition: "entering" } : row;
  });
}
