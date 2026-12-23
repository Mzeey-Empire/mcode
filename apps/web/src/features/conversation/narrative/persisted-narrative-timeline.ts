import { createCanonicalSubagentPresentation, createSubagentPresentation, decodeCanonicalSubagentDetailTarget, decodeSubagentAliasDetailTarget } from "@mcode/contracts/models/tool-call-record";
import { isDelegateTaskToolName } from "@mcode/contracts/models/subagent-roster";
import { isToolCallActive } from "@mcode/contracts/models/tool-call-record";
import { isTaskListToolName } from "@mcode/contracts/models/task-list-tools";
import { resolveBrowserNarrativeTool } from "@mcode/contracts/models/browser-narrative";
import type { ApprovalReceiptRecord } from "@mcode/contracts/models/approval-receipt";
import type {
  HookExecution,
  HookExecutionRecord,
  ThoughtSegmentRecord,
  ToolCall,
  ToolCallRecord,
} from "@/transport/types";
import {
  collapseSubagentRecords,
  isNativeSubagentHook,
  isNativeSubagentRecord,
  isSubagentLifecycleRecord,
  parseSubagentLifecycleInput,
  subagentLifecycleParticipants,
  type SubagentLifecycle,
} from "./subagent-lifecycle";
import {
  addStepReasoning,
  buildToolCallHierarchy,
  createPendingStep,
  createSubagentItem,
  createSubagentLaunchPresentation,
  flushStep,
  isSubagentLaunchRecord,
} from "./narrative-builder-helpers";
import { filterPersistedFinalResponseThoughts, isReasoningSegment } from "./narrative-thought-classification";
import { approvalSubjectLabel } from "./tool-detail";
import type { ApprovalReceipt, NarrativeItem, SubagentActivity, ThoughtSegment, TurnNotice } from "./types";

/** Inputs that reconstruct a persisted turn narrative from durable records. */
export interface PersistedNarrativeInputs {
  tools: readonly ToolCallRecord[];
  thoughts: readonly ThoughtSegmentRecord[];
  hooks: readonly HookExecutionRecord[];
  /** Persisted approval receipts; absent when the message has none. */
  approvals?: readonly ApprovalReceiptRecord[];
  /** Notes such as a context compaction, placed by time among the saved rows. */
  notices?: readonly TurnNotice[];
  messageContent?: string;
}

/** One chronological persisted event before it projects into a narrative row. */
export type PersistedTimelineEvent =
  | { kind: "thought"; segment: ThoughtSegment; sortOrder: number }
  | { kind: "tool"; call: ToolCall; sortOrder: number }
  | { kind: "subagent"; call: ToolCall; marker?: ToolCall; lifecycle: SubagentLifecycle; sortOrder: number }
  | { kind: "hook"; hook: HookExecution; sortOrder: number }
  | { kind: "approval"; receipt: ApprovalReceipt; sortOrder: number }
  | { kind: "notice"; notice: TurnNotice };

type SavedTimelineEvent = Exclude<PersistedTimelineEvent, { kind: "notice" }>;

/** Normalized persisted state that preserves durable ordering and parent groups. */
export interface PersistedNarrativePreparation {
  toolRecords: readonly ToolCallRecord[];
  allToolCalls: readonly ToolCall[];
  liveHooks: readonly HookExecution[];
  childrenByParent: ReadonlyMap<string, readonly ToolCallRecord[]>;
  timeline: readonly PersistedTimelineEvent[];
}

const toolCallCache = new WeakMap<ToolCallRecord, ToolCall>();
const thoughtSegmentCache = new WeakMap<ThoughtSegmentRecord, ThoughtSegment>();
const hookExecutionCache = new WeakMap<HookExecutionRecord, HookExecution>();
const approvalReceiptCache = new WeakMap<ApprovalReceiptRecord, ApprovalReceipt>();

function persistedToolClassification(record: ToolCallRecord): Pick<ToolCall, "kind" | "subject"> {
  return { ...(record.kind ? { kind: record.kind } : {}), ...(record.subject ? { subject: record.subject } : {}) };
}

/** Maps one persisted tool record to the live row model. */
export function recordToToolCall(record: ToolCallRecord): ToolCall {
  const cached = toolCallCache.get(record);
  if (cached) return cached;

  const durationMs = record.phase === "denied" ? undefined : persistedDurationMs(record.started_at, record.completed_at);
  const lifecycleInput = isSubagentLifecycleRecord(record)
    ? parseSubagentLifecycleInput(record.input_summary)
    : undefined;
  const subagentPresentation = persistedSubagentPresentation(record);
  const toolCall: ToolCall = {
    id: record.id,
    toolName: record.tool_name,
    ...persistedToolClassification(record),
    toolInput: lifecycleInput ?? persistedToolInputWithAgentMetadata(record),
    ...(subagentPresentation ? { subagentPresentation } : {}),
    output: record.output_summary || null,
    isError: record.status === "failed",
    status: record.phase ?? record.status,
    isComplete: !isToolCallActive(record.status),
    ...persistedToolCallOptionalFields(record, durationMs),
    parentToolCallId: record.parent_tool_call_id ?? undefined,
    startedAt: isoToMs(record.started_at),
  };
  toolCallCache.set(record, toolCall);
  return toolCall;
}

/** Maps one persisted hook record to the live row model. */
export function recordToHookExecution(record: HookExecutionRecord): HookExecution {
  const cached = hookExecutionCache.get(record);
  if (cached) return cached;

  const detailLines = persistedHookDetailLines(record);
  const hook: HookExecution = {
    hookName: record.hook_name,
    hookType: record.phase === "stop" ? "stop" : "permission",
    toolName: record.tool_name ?? undefined,
    status: "completed",
    outputLines: detailLines,
    fullOutput: detailLines,
    detailLines,
    durationMs: record.duration_ms ?? undefined,
    didBlock: record.did_block,
    startedAt: isoToMs(record.started_at),
  };
  hookExecutionCache.set(record, hook);
  return hook;
}

/** Maps one persisted approval receipt to the row model, keeping its identity stable across renders. */
export function recordToApprovalReceipt(record: ApprovalReceiptRecord): ApprovalReceipt {
  const cached = approvalReceiptCache.get(record);
  if (cached) return cached;
  const receipt: ApprovalReceipt = {
    requestId: record.id,
    subjectLabel: approvalSubjectLabel(record.kind, record.subject_label),
    outcome: record.outcome,
    decidedAt: isoToMs(record.decided_at),
  };
  approvalReceiptCache.set(record, receipt);
  return receipt;
}

/** Formats persisted hook metadata into the bounded detail lines used by HookRow. */
export function persistedHookDetailLines(record: HookExecutionRecord): string[] {
  const lines: string[] = [`phase: ${record.phase}`];
  if (record.tool_name) lines.push(`tool: ${record.tool_name}`);
  if (record.duration_ms != null) lines.push(`duration: ${record.duration_ms}ms`);
  lines.push(`blocked: ${record.did_block ? "yes" : "no"}`);
  const payload = record.payload.trim();
  if (payload.length > 0 && payload !== "{}") {
    lines.push(`payload: ${payload.length > 500 ? `${payload.slice(0, 500)}...` : payload}`);
  }
  return lines;
}

/** Normalizes persisted records into durable ordering and authoritative parent groups. */
export function preparePersistedNarrative(
  inputs: PersistedNarrativeInputs,
): PersistedNarrativePreparation {
  const toolRecords = collapseSubagentRecords(inputs.tools)
    .filter((toolRecord) => !isTaskListToolName(toolRecord.tool_name));
  const filteredThoughts = filterPersistedFinalResponseThoughts(inputs.thoughts, inputs.messageContent);
  const hierarchy = buildToolCallHierarchy(
    toolRecords,
    (toolRecord) => toolRecord.parent_tool_call_id,
    false,
  );
  const allToolCalls = toolRecords.map(recordToToolCall);
  const liveHooks = inputs.hooks.map(recordToHookExecution);
  return {
    toolRecords,
    allToolCalls,
    liveHooks,
    childrenByParent: hierarchy.childrenByParent,
    timeline: insertNoticeEvents(createPersistedTimeline(
      filteredThoughts,
      hierarchy.topLevel,
      toolRecords,
      hierarchy.childrenByParent,
      inputs.hooks,
      inputs.approvals ?? [],
    ), inputs.notices ?? []),
  };
}

/** Projects normalized persisted events into static narrative rows. */
export function projectPersistedNarrativeItems(
  preparation: PersistedNarrativePreparation,
): NarrativeItem[] {
  const items: NarrativeItem[] = [];
  const step = createPendingStep();
  const subagentEvents = preparation.timeline.filter(
    (event): event is Extract<PersistedTimelineEvent, { kind: "subagent" }> => event.kind === "subagent" && !event.call.parentToolCallId,
  );

  for (let index = 0; index < preparation.timeline.length; index += 1) {
    const event = preparation.timeline[index]!;
    if (isAlreadyGroupedSubagentEvent(event, subagentEvents[0])) continue;
    switch (event.kind) {
      case "thought":
        if (isReasoningSegment(event.segment)) {
          addStepReasoning(step, event.segment, false);
          break;
        }
        flushStep(items, step);
        items.push({ type: "thought", segment: event.segment, isActive: false, saved: true });
        break;
      case "hook":
        flushStep(items, step);
        items.push({ type: "hook", hook: event.hook });
        break;
      case "approval":
        flushStep(items, step);
        items.push({ type: "approval", receipt: event.receipt });
        break;
      case "notice":
        flushStep(items, step);
        items.push({ type: "notice", notice: event.notice });
        break;
      case "subagent": {
        flushStep(items, step);
        const groupedEvents = collectSubagentEvents(preparation.timeline, index, event, subagentEvents);
        items.push(createSubagentItem(createPersistedSubagentActivities(
          groupedEvents.events,
          preparation.childrenByParent,
          preparation.allToolCalls,
          preparation.liveHooks,
        )));
        index = groupedEvents.lastIndex;
        break;
      }
      case "tool":
        step.calls.push(event.call);
        break;
    }
  }
  flushStep(items, step);
  return items;
}

function isAlreadyGroupedSubagentEvent(
  event: PersistedTimelineEvent,
  firstSubagentEvent: Extract<PersistedTimelineEvent, { kind: "subagent" }> | undefined,
): boolean {
  return event.kind === "subagent" && !event.call.parentToolCallId && event !== firstSubagentEvent;
}

function isoToMs(value: string | null | undefined): number {
  if (!value) return 0;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function persistedDurationMs(
  startedAt: string | null | undefined,
  completedAt: string | null | undefined,
): number | undefined {
  if (!startedAt || !completedAt) return undefined;
  const start = Date.parse(startedAt);
  const end = Date.parse(completedAt);
  return Number.isFinite(start) && Number.isFinite(end) && end >= start
    ? end - start
    : undefined;
}

function persistedToolInput(record: ToolCallRecord): Record<string, unknown> {
  if (!resolveBrowserNarrativeTool(record.tool_name)) return { _summary: record.input_summary };
  try {
    const parsed: unknown = JSON.parse(record.input_summary);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function persistedToolInputWithAgentMetadata(record: ToolCallRecord): Record<string, unknown> {
  const input = persistedToolInput(record);
  if (!isNativeSubagentRecord(record)) return input;
  addPersistedTextField(input, "agentName", record.display_name);
  addPersistedTextField(input, "prompt", record.subagent_prompt);
  addPersistedTextField(input, "subagentType", record.subagent_type);
  addPersistedTextField(input, "agentId", record.subagent_agent_id);
  addPersistedNumberField(input, "durationMs", record.subagent_duration_ms);
  return input;
}

function persistedSubagentPresentation(record: ToolCallRecord): ToolCall["subagentPresentation"] {
  if (isDelegateTaskToolName(record.tool_name)) {
    return createSubagentLaunchPresentation({ kind: record.kind, toolName: record.tool_name }, { prompt: record.input_summary }, record.id);
  }
  if (!isNativeSubagentRecord(record)) return undefined;
  const input: Record<string, unknown> = {};
  addPersistedTextField(input, "agentName", record.display_name);
  addPersistedProviderAgentInput(input, record.provider_agent_key);
  addPersistedTextField(input, "subagentProviderName", record.subagent_provider_name);
  addPersistedTextField(input, "prompt", record.subagent_prompt ?? record.input_summary);
  addPersistedTextField(input, "subagentType", record.subagent_type);
  addPersistedTextField(input, "agentId", record.subagent_agent_id);
  addPersistedNumberField(input, "durationMs", record.subagent_duration_ms);
  addPersistedTextField(input, "model", record.model);
  addPersistedTextField(input, "reasoningEffort", record.reasoning_effort);
  const canonicalChildThreadId = decodeCanonicalSubagentDetailTarget(record.subagent_identity_key);
  if (canonicalChildThreadId) {
    return createCanonicalSubagentPresentation(
      input,
      record.provider_agent_key ?? record.id,
      canonicalChildThreadId,
    );
  }
  addPersistedTextField(
    input,
    "nativeThreadId",
    decodeSubagentAliasDetailTarget(record.subagent_identity_key) ?? record.subagent_identity_key,
  );
  return createSubagentPresentation(input, record.provider_agent_key ?? record.id);
}

function addPersistedTextField(
  input: Record<string, unknown>,
  name: string,
  value: string | null | undefined,
): void {
  if (value) input[name] = value;
}

function addPersistedNumberField(
  input: Record<string, unknown>,
  name: string,
  value: number | null | undefined,
): void {
  if (typeof value === "number") input[name] = value;
}

function addPersistedProviderAgentInput(
  input: Record<string, unknown>,
  providerAgentKey: string | null | undefined,
): void {
  if (!providerAgentKey) return;
  input.codexCollabKind = "spawnAgent";
  input.agentPath = providerAgentKey;
}

function persistedToolCallOptionalFields(
  record: ToolCallRecord,
  durationMs: number | undefined,
): Partial<Pick<ToolCall, "isCancelled" | "background" | "outputTruncated" | "outputTotalBytes" | "outputArtifactPath" | "durationMs" | "exitCode">> {
  const fields: Partial<Pick<ToolCall, "isCancelled" | "background" | "outputTruncated" | "outputTotalBytes" | "outputArtifactPath" | "durationMs" | "exitCode">> = {};
  if (record.status === "cancelled" && record.phase !== "denied") fields.isCancelled = true;
  if (record.background === true) fields.background = true;
  if (record.output_truncated === 1) fields.outputTruncated = true;
  if (typeof record.output_total_bytes === "number") fields.outputTotalBytes = record.output_total_bytes;
  if (record.output_artifact_path) fields.outputArtifactPath = record.output_artifact_path;
  if (durationMs !== undefined) fields.durationMs = durationMs;
  if (typeof record.exit_code === "number") fields.exitCode = record.exit_code;
  return fields;
}

function recordToThoughtSegment(record: ThoughtSegmentRecord): ThoughtSegment {
  const cached = thoughtSegmentCache.get(record);
  if (cached) return cached;
  const segment: ThoughtSegment = {
    id: record.id,
    text: record.text,
    startedAt: isoToMs(record.started_at),
    endedAt: record.ended_at ? isoToMs(record.ended_at) : undefined,
    ...(record.kind === "reasoning" ? { kind: "reasoning" as const, isExplicitNonFinal: true } : {}),
  };
  thoughtSegmentCache.set(record, segment);
  return segment;
}

function createPersistedTimeline(
  thoughts: readonly ThoughtSegmentRecord[],
  topLevelRecords: readonly ToolCallRecord[],
  toolRecords: readonly ToolCallRecord[],
  childrenByParent: ReadonlyMap<string, readonly ToolCallRecord[]>,
  hooks: readonly HookExecutionRecord[],
  approvals: readonly ApprovalReceiptRecord[],
): SavedTimelineEvent[] {
  const timeline = createPersistedThoughtEvents(thoughts)
    .concat(createPersistedTopLevelToolEvents(topLevelRecords))
    .concat(createPersistedSubagentEvents(toolRecords, childrenByParent))
    .concat(createPersistedHookEvents(hooks))
    .concat(approvals.map((record) => ({ kind: "approval" as const, receipt: recordToApprovalReceipt(record), sortOrder: record.sort_order })));
  return timeline.sort((left, right) => left.sortOrder - right.sortOrder);
}

/** A notice has a time but no saved sort order, so it goes before the first saved event that started after it. */
function insertNoticeEvents(
  timeline: readonly SavedTimelineEvent[],
  notices: readonly TurnNotice[],
): PersistedTimelineEvent[] {
  const merged: PersistedTimelineEvent[] = [...timeline];
  for (const notice of [...notices].sort((left, right) => left.at - right.at)) {
    const index = merged.findIndex((event) => event.kind !== "notice" && savedEventStartedAt(event) > notice.at);
    merged.splice(index === -1 ? merged.length : index, 0, { kind: "notice", notice });
  }
  return merged;
}

function savedEventStartedAt(event: SavedTimelineEvent): number {
  switch (event.kind) {
    case "thought": return event.segment.startedAt;
    case "tool":
    case "subagent": return event.call.startedAt ?? 0;
    case "hook": return event.hook.startedAt;
    case "approval": return event.receipt.decidedAt;
  }
}

function createPersistedThoughtEvents(
  thoughts: readonly ThoughtSegmentRecord[],
): SavedTimelineEvent[] {
  return thoughts.map((thought) => ({
    kind: "thought",
    segment: recordToThoughtSegment(thought),
    sortOrder: thought.sort_order,
  }));
}

function createPersistedTopLevelToolEvents(
  topLevelRecords: readonly ToolCallRecord[],
): SavedTimelineEvent[] {
  return topLevelRecords.flatMap((toolRecord) => isSubagentLaunchRecord(toolRecord)
    ? []
    : [{ kind: "tool" as const, call: recordToToolCall(toolRecord), sortOrder: toolRecord.sort_order }]);
}

function createPersistedSubagentEvents(
  toolRecords: readonly ToolCallRecord[],
  childrenByParent: ReadonlyMap<string, readonly ToolCallRecord[]>,
): SavedTimelineEvent[] {
  return toolRecords.flatMap((toolRecord) => {
    if (!isSubagentLaunchRecord(toolRecord)) return [];
    const marker = latestPersistedLifecycleMarker(childrenByParent.get(toolRecord.id) ?? []);
    return [{
      kind: "subagent" as const,
      call: recordToToolCall(toolRecord),
      ...(marker ? { marker: recordToToolCall(marker) } : {}),
      lifecycle: toolRecord.status !== "running" ? "finished" : marker ? "updated" : "started",
      sortOrder: toolRecord.sort_order,
    }];
  });
}

function latestPersistedLifecycleMarker(
  children: readonly ToolCallRecord[],
): ToolCallRecord | undefined {
  let latestMarker: ToolCallRecord | undefined;
  for (const child of children) {
    if (!isSubagentLifecycleRecord(child)) continue;
    if (!latestMarker || child.sort_order >= latestMarker.sort_order) latestMarker = child;
  }
  return latestMarker;
}

function createPersistedHookEvents(
  hooks: readonly HookExecutionRecord[],
): SavedTimelineEvent[] {
  return hooks.flatMap((hook) => hook.phase === "stop"
    ? []
    : [{ kind: "hook" as const, hook: recordToHookExecution(hook), sortOrder: hook.sort_order }]);
}

function collectSubagentEvents(
  timeline: readonly PersistedTimelineEvent[],
  startIndex: number,
  firstEvent: Extract<PersistedTimelineEvent, { kind: "subagent" }>,
  topLevelEvents: Extract<PersistedTimelineEvent, { kind: "subagent" }>[],
): { events: Extract<PersistedTimelineEvent, { kind: "subagent" }>[]; lastIndex: number } {
  if (!firstEvent.call.parentToolCallId) return { events: topLevelEvents, lastIndex: startIndex };
  const events = [firstEvent];
  let lastIndex = startIndex;
  while (lastIndex + 1 < timeline.length) {
    const nextEvent = timeline[lastIndex + 1];
    if (nextEvent?.kind !== "subagent" || nextEvent.call.parentToolCallId !== firstEvent.call.parentToolCallId) break;
    events.push(nextEvent);
    lastIndex += 1;
  }
  return { events, lastIndex };
}

function createPersistedSubagentActivities(
  events: readonly Extract<PersistedTimelineEvent, { kind: "subagent" }>[],
  childrenByParent: ReadonlyMap<string, readonly ToolCallRecord[]>,
  allToolCalls: readonly ToolCall[],
  hooks: readonly HookExecution[],
): SubagentActivity[] {
  return events.map((event) => ({
    lifecycle: event.lifecycle,
    toolCall: event.call,
    participants: subagentLifecycleParticipants(event.call, event.marker, allToolCalls),
    children: (childrenByParent.get(event.call.id) ?? [])
      .filter((child) => !isSubagentLifecycleRecord(child))
      .slice()
      .sort((left, right) => left.sort_order - right.sort_order)
      .map(recordToToolCall),
    hooks: hooks.filter(isNativeSubagentHook),
  }));
}
