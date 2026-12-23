import { createSubagentPresentation } from "@mcode/contracts/models/tool-call-record";
import type { SubagentRosterEntry } from "@mcode/contracts/models/subagent-roster";
import { createMockSubagentRosterEntry } from "@mcode/contracts/testing";
import type { ToolCall } from "@/transport/types";
import { useSubagentRosterStore } from "@/features/subagents/state/subagentRosterStore";
import type { SubagentActivity } from "../types";

export function agent(id = "agent-1", overrides: Partial<ToolCall> = {}): ToolCall {
  return { id, toolName: "Agent", toolInput: { agentName: "Untrusted raw identity" }, output: "Private summary",
    isError: false, isComplete: false,
    subagentPresentation: createSubagentPresentation({ description: "Provisional task" }, id), ...overrides };
}

export function entry(id = "agent-1", overrides: Partial<SubagentRosterEntry> = {}): SubagentRosterEntry {
  return createMockSubagentRosterEntry({
    id: `call:${id}`, prompt: "Private prompt", subagentType: "Explore", stepCount: 2, tier: "steps",
    startedAt: "2026-10-10T10:00:00.000Z", sourceToolCallId: id, sourceMessageId: "message", ...overrides,
  });
}

export function seed(entries: SubagentRosterEntry[], revision = 1, epoch = "chips-boot"): void {
  useSubagentRosterStore.setState({ loads: new Map([["parent", { kind: "ready", roster: {
    owningParentThreadId: "parent", epoch, revision, entries, truncated: false,
  } }]]) });
}

export function activity(call: ToolCall): SubagentActivity {
  return { toolCall: call, participants: [call], lifecycle: "started", children: [], hooks: [] };
}
