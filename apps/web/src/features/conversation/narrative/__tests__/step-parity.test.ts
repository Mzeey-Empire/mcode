import { describe, expect, it } from "vitest";
import type { ThoughtSegmentRecord, ToolCall, ToolCallRecord } from "@/transport/types";
import { buildNarrativeItems } from "../build-narrative";
import { buildPersistedNarrativeItems } from "../build-persisted-narrative";
import { stepChildren } from "../step-children";
import type { NarrativeItem, ThoughtSegment } from "../types";

const iso = (ms: number) => new Date(ms).toISOString();

interface Step { id: string; toolName: string; input: Record<string, unknown>; at: number; failed?: boolean }

const STEPS: Step[] = [
  { id: "read-a", toolName: "Read", input: { file_path: "src/a.ts" }, at: 1200 },
  { id: "read-b", toolName: "Read", input: { file_path: "src/b.ts" }, at: 1300 },
  { id: "grep-c", toolName: "Grep", input: { pattern: "TODO" }, at: 1500 },
  { id: "edit-d", toolName: "Edit", input: { file_path: "src/d.ts" }, at: 1800, failed: true },
];

const NARRATION = [
  { text: "Reading the sources.", startedAt: 1000, endedAt: 1100 },
  { text: "Now the edit.", startedAt: 1600, endedAt: 1700 },
];
const REASONING = { text: "Weighing the options.", startedAt: 1400, endedAt: 1450 };

function liveCalls(): ToolCall[] {
  return STEPS.map((step) => ({
    id: step.id, toolName: step.toolName, toolInput: step.input, output: "ok",
    isError: step.failed === true, isComplete: true, startedAt: step.at,
  }));
}

function liveThoughts(): ThoughtSegment[] {
  return [
    ...NARRATION.map((segment) => ({ ...segment, isExplicitNonFinal: true })),
    { ...REASONING, kind: "reasoning" as const, isExplicitNonFinal: true },
  ].sort((a, b) => a.startedAt - b.startedAt);
}

function savedTools(): ToolCallRecord[] {
  return STEPS.map((step, index) => ({
    id: step.id, message_id: "m-1", parent_tool_call_id: null, tool_name: step.toolName,
    input_summary: JSON.stringify(step.input), output_summary: "ok",
    status: step.failed ? "failed" : "completed", started_at: iso(step.at), completed_at: iso(step.at + 50),
    sort_order: index * 2 + 1,
  }));
}

function savedThoughts(): ThoughtSegmentRecord[] {
  const records = [...NARRATION.map((segment) => ({ ...segment, kind: undefined })), { ...REASONING, kind: "reasoning" as const }];
  return records.map((segment, index) => ({
    id: `th-${index}`, message_id: "m-1", text: segment.text, started_at: iso(segment.startedAt),
    ended_at: iso(segment.endedAt), sort_order: segment.startedAt === 1000 ? 0 : segment.startedAt === 1400 ? 4 : 6,
    ...(segment.kind ? { kind: segment.kind, is_final_response: 0 } : {}),
  }));
}

/** What the reader sees of a projection: its steps, their calls and children, never the id of a turn. */
function readerView(items: readonly NarrativeItem[]) {
  return items.map((item) => {
    if (item.type === "thought") return { type: item.type, text: item.segment.text };
    if (item.type !== "tool-group") return { type: item.type };
    return {
      type: item.type,
      hasError: item.hasError,
      children: stepChildren(item.group).map((child) => {
        if (child.kind === "thought") return { kind: child.kind, text: child.segment.text };
        if (child.kind === "merged") return { kind: child.kind, ids: child.calls.map((c) => c.id) };
        return { kind: child.kind, ids: [child.call.id] };
      }),
    };
  });
}

describe("parallel membership reads the same live and reloaded", () => {
  const BATCH = [
    { id: "read-p", at: 5_000, ms: 600, name: "src/p.ts" },
    { id: "read-q", at: 5_100, ms: 600, name: "src/q.ts" },
    { id: "read-r", at: 5_200, ms: 600, name: "src/r.ts" },
    { id: "read-s", at: 9_000, ms: 100, name: "src/s.ts" },
  ];

  function membership(items: readonly NarrativeItem[]) {
    return items.flatMap((item) => item.type === "tool-group"
      ? [stepChildren(item.group).map((child) => child.kind === "call" ? `${child.call.id}:${child.parallel === true}` : child.kind)]
      : []);
  }

  it("keeps the same groups and does not coalesce them after a reload", () => {
    const live = buildNarrativeItems({
      toolCalls: BATCH.map((step): ToolCall => ({
        id: step.id, toolName: "Read", toolInput: { file_path: step.name }, output: "ok", isError: false, isComplete: true,
        startedAt: step.at + 7, eventStartedAt: step.at, durationMs: step.ms,
      })),
      hooks: [], thoughtSegments: [], streamingText: "", isAgentRunning: false,
    }).items;
    const saved = buildPersistedNarrativeItems({
      tools: BATCH.map((step, index): ToolCallRecord => ({
        id: step.id, message_id: "m-1", parent_tool_call_id: null, tool_name: "Read",
        input_summary: JSON.stringify({ file_path: step.name }), output_summary: "ok", status: "completed",
        started_at: iso(step.at), completed_at: iso(step.at + step.ms), sort_order: index + 1,
      })),
      thoughts: [], hooks: [],
    });

    expect(membership(saved)).toEqual(membership(live));
    expect(membership(live)).toEqual([["read-p:true", "read-q:true", "read-r:true", "read-s:false"]]);
  });
});

describe("steps read the same live and reloaded", () => {
  it("projects interleaved narration, calls, reasoning and a failure into the same steps", () => {
    const live = buildNarrativeItems({
      toolCalls: liveCalls(), hooks: [], thoughtSegments: liveThoughts(), streamingText: "", isAgentRunning: true,
    }).items;
    const saved = buildPersistedNarrativeItems({ tools: savedTools(), thoughts: savedThoughts(), hooks: [] });

    expect(readerView(saved)).toEqual(readerView(live));
    expect(readerView(live)).toEqual([
      { type: "thought", text: "Reading the sources." },
      {
        type: "tool-group", hasError: false,
        children: [
          { kind: "merged", ids: ["read-a", "read-b"] },
          { kind: "thought", text: "Weighing the options." },
          { kind: "call", ids: ["grep-c"] },
        ],
      },
      { type: "thought", text: "Now the edit." },
      { type: "tool-group", hasError: true, children: [{ kind: "call", ids: ["edit-d"] }] },
    ]);
  });
});

describe("subagent grouping reads the same live and reloaded", () => {
  function project(calls: readonly ToolCall[]) {
    const live = buildNarrativeItems({
      toolCalls: calls, hooks: [], thoughtSegments: [], streamingText: "", isAgentRunning: false,
    }).items;
    const saved = buildPersistedNarrativeItems({
      tools: calls.map((call, index): ToolCallRecord => ({
        id: call.id, message_id: "m-1", parent_tool_call_id: call.parentToolCallId ?? null,
        tool_name: call.toolName, input_summary: JSON.stringify(call.toolInput), output_summary: "ok",
        status: "completed", started_at: iso(call.startedAt ?? 0), completed_at: iso((call.startedAt ?? 0) + 50),
        sort_order: index,
      })),
      thoughts: [], hooks: [],
    });
    return [live, saved];
  }

  function call(id: string, toolName: string, startedAt: number, parentToolCallId?: string): ToolCall {
    return { id, toolName, startedAt, parentToolCallId, toolInput: {}, output: "ok", isError: false, isComplete: true };
  }

  function rows(items: readonly NarrativeItem[]) {
    return items.map((item) => {
      if (item.type === "subagent") {
        return {
          type: item.type,
          grouped: item.activities !== undefined,
          agents: (item.activities ?? [item]).map((activity) => ({
            id: activity.toolCall.id, children: activity.children.map((child) => child.id),
          })),
        };
      }
      if (item.type === "tool-group") return { type: item.type, calls: item.group.calls.map((tool) => tool.id) };
      return { type: item.type };
    });
  }

  it("groups agents across tools at the first launch and keeps nested agents under their parent", () => {
    for (const items of project([
      call("before", "Read", 1000), call("agent-a", "Agent", 1100),
      call("between", "Read", 1200), call("nested", "Agent", 1250, "agent-a"),
      call("agent-b", "Agent", 1300), call("after", "Read", 1400),
    ])) {
      expect(rows(items)).toEqual([
        { type: "tool-group", calls: ["before"] },
        { type: "subagent", grouped: true, agents: [
          { id: "agent-a", children: ["nested"] }, { id: "agent-b", children: [] },
        ] },
        { type: "tool-group", calls: ["between"] },
        { type: "subagent", grouped: false, agents: [{ id: "nested", children: [] }] },
        { type: "tool-group", calls: ["after"] },
      ]);
    }
  });

  it("keeps a single agent as a lone tile", () => {
    for (const items of project([call("agent-a", "Agent", 1000)])) {
      expect(rows(items)).toEqual([
        { type: "subagent", grouped: false, agents: [{ id: "agent-a", children: [] }] },
      ]);
    }
  });
});
