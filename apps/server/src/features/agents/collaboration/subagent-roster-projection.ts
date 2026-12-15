import { createSubagentPresentation, formatSubagentDisplayName, type SubagentPresentation, type ToolCallRecord } from "@mcode/contracts/models/tool-call-record";
import { type ProviderId } from "@mcode/contracts/providers/interfaces";
import { isLiveSubagentStatus, type SubagentDetail, type SubagentRosterEntry, type SubagentStatus } from "@mcode/contracts/models/subagent-roster";
import type { CreateToolCallRecordInput } from "../tools/persistence/tool-call-record-store.js";
import type { CanonicalChildActivity } from "../canonical/canonical-child-roster.js";

/** Narrative evidence, retaining the provider and outcome of its owning message. */
export interface RosterToolCall extends CreateToolCallRecordInput {
  toolCallId: string;
  startedAt: string;
  provider: string | null;
  parentStopped: boolean;
  presentation?: SubagentPresentation;
}

/** Convert persisted narrative columns without reinterpreting provider identities. */
export function rosterToolCall(record: ToolCallRecord, provider: string | null, outcome: string | null): RosterToolCall {
  return {
    toolCallId: record.id, messageId: record.message_id, toolName: record.tool_name,
    parentToolCallId: record.parent_tool_call_id ?? undefined,
    displayName: record.display_name ?? undefined, inputSummary: record.input_summary,
    outputSummary: record.output_summary, status: record.status,
    startedAt: record.started_at, completedAt: record.completed_at ?? undefined,
    subagentPrompt: record.subagent_prompt ?? undefined,
    subagentType: record.subagent_type ?? undefined,
    model: record.model ?? undefined, reasoningEffort: record.reasoning_effort ?? undefined,
    sortOrder: record.sort_order, provider,
    parentStopped: outcome === "cancelled" || outcome === "interrupted",
    presentation: record.tool_name === "Agent" ? createSubagentPresentation({
      agentName: record.display_name, description: record.input_summary, prompt: record.subagent_prompt,
      model: record.model, reasoningEffort: record.reasoning_effort,
    }, record.id) : undefined,
  };
}

/** Normalize canonical and narrative outcomes at the server boundary. */
export function subagentStatusFrom(status: string | null, parentStopped = false): SubagentStatus {
  // Unrecognized persisted outcomes must not keep the active count stuck forever.
  const normalized = NORMALIZED_STATUS.get(status?.toLowerCase() ?? "") ?? "failed";
  return parentStopped && normalized !== "finished" ? "stopped" : normalized;
}

/** Status of a canonical child before any pending approval or question can turn a live one into needs-you. */
export function canonicalChildStatus(row: CanonicalChildActivity): SubagentStatus {
  const awaitingFirstTurn = row.latestTurnStatus === null && row.endedAt === null && row.activityState === "Idle";
  return awaitingFirstTurn ? "setting-up" : subagentStatusFrom(row.latestTurnStatus ?? row.activityState);
}

const NORMALIZED_STATUS = new Map<string, SubagentStatus>([
  ["running", "running"], ["active", "running"],
  ["pending", "running"], ["starting", "running"],
  // An idle child with an end time has no work left to report.
  ["idle", "finished"], ["closed", "stopped"], ["unavailable", "failed"],
  ["cancelled", "stopped"], ["interrupted", "stopped"], ["stopped", "stopped"],
  ["completed", "finished"], ["done", "finished"], ["success", "finished"],
  ["errored", "failed"], ["error", "failed"], ["failed", "failed"],
]);

/** Find a root Agent through exact parent-call links, including old nested Devin markers. */
export function rootAgent<T extends { toolCallId?: string; toolName: string; parentToolCallId?: string }>(
  call: T, calls: ReadonlyMap<string | undefined, T>,
): T | undefined {
  let root = call.toolName === "Agent" ? call : undefined;
  let parentId = call.parentToolCallId;
  const visited = new Set([call.toolCallId]);
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = calls.get(parentId);
    if (!parent) break;
    if (parent.toolName === "Agent") root = parent;
    parentId = parent.parentToolCallId;
  }
  return root;
}

/** Project one narrative root using only its message identity and reported fields. */
export function narrativeRosterEntry(call: RosterToolCall, steps: readonly RosterToolCall[], provider: ProviderId, childSteps: boolean): SubagentRosterEntry {
  const status = subagentStatusFrom(call.status, call.parentStopped);
  const stepCount = steps.length;
  return {
    id: `call:${call.toolCallId}`, provider, ...narrativeMetadata(call),
    stepCount, latestStep: latestStepLabel(steps, status), resultSummary: resultSummaryOf(call, status), status,
    startedAt: call.startedAt, endedAt: call.completedAt ?? null,
    tier: stepCount > 0 || childSteps ? "steps" : "meta", canStop: false,
    sourceToolCallId: call.toolCallId, childThreadId: null,
    sourceMessageId: call.messageId || null, parentEntryId: null,
  };
}

/** The newest step's label while the agent is live; a settled agent reports no current step. */
export function latestStepLabel(steps: readonly RosterToolCall[], status: SubagentStatus): string | null {
  const newest = steps.at(-1);
  return newest && isLiveSubagentStatus(status) ? stepLabel(newest) : null;
}

/** The result an ended agent reported, the same text its detail shows as the summary; none while it is live. */
export function resultSummaryOf(call: RosterToolCall, status: SubagentStatus): string | null {
  return isLiveSubagentStatus(status) ? null : call.outputSummary || null;
}

function stepLabel(call: RosterToolCall): string {
  return call.displayName ?? (call.inputSummary || call.toolName);
}

function narrativeMetadata(call: RosterToolCall) {
  const prompt = call.subagentPrompt ?? null;
  const title = subagentTitle((call.presentation?.task ?? prompt)?.split("\n")[0] || call.displayName || "Subagent task");
  return { title, prompt, subagentType: call.subagentType ?? null,
    model: call.model ?? null, reasoningEffort: call.reasoningEffort ?? null };
}

const SNAKE_CASE_IDENTIFIER = /^[a-z0-9]+(?:_[a-z0-9]+)+$/i;

/** Codex names children by snake_case task identifiers, which read better as words in a title. */
export function subagentTitle(title: string): string {
  return SNAKE_CASE_IDENTIFIER.test(title) ? formatSubagentDisplayName(title) : title;
}

/** Keep the latest activity while preserving its total count and summary. */
export function narrativeSubagentDetail(entryId: string, root: RosterToolCall, steps: readonly RosterToolCall[]): SubagentDetail {
  return {
    entryId, totalSteps: steps.length, summary: root.outputSummary || null,
    steps: steps.slice(-32).map((call) => ({
      toolCallId: call.toolCallId, toolName: call.toolName,
      label: stepLabel(call),
      status: call.status === "running" ? "running" : call.status === "failed" ? "failed" : "done",
    })),
  };
}
