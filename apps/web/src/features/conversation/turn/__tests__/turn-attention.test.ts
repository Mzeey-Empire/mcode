import { describe, expect, it } from "vitest";
import {
  attentionCallsOf,
  liveCallAttention,
  recordedCallAttention,
  turnAttention,
} from "../turn-attention";
import type { ToolCall, ToolCallRecord } from "@/transport/types";

function liveCall(overrides: Partial<ToolCall> = {}): ToolCall {
  return { id: "c1", toolName: "Bash", toolInput: {}, output: null, isError: false, isComplete: true, ...overrides };
}

function record(overrides: Partial<ToolCallRecord> = {}): ToolCallRecord {
  return {
    id: "r1", message_id: "m1", parent_tool_call_id: null, tool_name: "Bash", input_summary: "", output_summary: "",
    status: "completed", started_at: "2026-01-01T00:00:00Z", completed_at: "2026-01-01T00:00:01Z", sort_order: 1,
    ...overrides,
  };
}

describe("turnAttention", () => {
  it("counts nothing for a turn without failures or waits", () => {
    expect(turnAttention([liveCall(), liveCall({ id: "c2" })].map(liveCallAttention))).toEqual({ failed: 0, needsYou: 0 });
  });

  it("counts a call that failed even though the retry succeeded", () => {
    const calls = [liveCall({ id: "bad", isError: true }), liveCall({ id: "retry" })].map(liveCallAttention);
    expect(turnAttention(calls)).toEqual({ failed: 1, needsYou: 0 });
  });

  it("counts a permission wait as needing the user, not as failed", () => {
    expect(turnAttention([liveCall({ status: "waiting", isComplete: false })].map(liveCallAttention))).toEqual({ failed: 0, needsYou: 1 });
  });

  it("does not count a refused or cancelled call as failed", () => {
    const calls = [
      liveCall({ id: "denied", status: "denied", isError: true }),
      liveCall({ id: "cancelled", isCancelled: true, isError: true }),
    ].map(liveCallAttention);
    expect(turnAttention(calls)).toEqual({ failed: 0, needsYou: 0 });
  });

  it("reads saved records with the same rules as live calls", () => {
    const records = [
      record({ id: "a", status: "failed" }),
      record({ id: "b", status: "cancelled" }),
      record({ id: "c", status: "running", phase: "waiting" }),
      record({ id: "d" }),
    ];
    expect(turnAttention(records.map(recordedCallAttention))).toEqual({ failed: 1, needsYou: 1 });
    expect(attentionCallsOf(records, recordedCallAttention).map((call) => call.id)).toEqual(["a", "c"]);
  });

  it("counts a subagent once when its launch call also failed", () => {
    const calls = [{ id: "agent-call", failed: true, needsYou: false }];
    const subagents = [
      { id: "child-1", sourceToolCallId: "agent-call", status: "failed" as const },
      { id: "child-2", sourceToolCallId: null, status: "needs-you" as const },
      { id: "child-3", sourceToolCallId: "other", status: "running" as const },
    ];
    expect(turnAttention(calls, subagents)).toEqual({ failed: 1, needsYou: 1 });
  });
});
