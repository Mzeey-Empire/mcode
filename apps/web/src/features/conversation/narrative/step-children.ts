import { toolKindOf } from "@mcode/contracts/compat/tool-kind";
import { isMcodeTool } from "@/components/chat/tool-renderers/constants";
import type { ToolCall } from "@/transport/types";
import { isCancelledCall } from "./narrative-builder-helpers";
import { parallelCallIds } from "./parallel-calls";
import { extractToolInputDetail, extractToolInputPath, subjectPaths } from "./tool-detail";
import type { ThoughtSegment, ToolGroup } from "./types";

/** Call kinds whose runs read as names of one kind, so a step that explores does not list every file. */
const MERGED_KINDS = ["read", "search", "list"] as const;

/** A call kind that {@link StepChild} can merge into one row. */
export type MergedKind = (typeof MERGED_KINDS)[number];

/** One row under an opened step. */
export type StepChild =
  /** `parallel` marks a call that ran beside another of its step; it keeps its own row after it settles. */
  | { kind: "call"; call: ToolCall; parallel?: true }
  | { kind: "merged"; callKind: MergedKind; calls: readonly ToolCall[] }
  | { kind: "thought"; segment: ThoughtSegment; isActive: boolean };

function mergedKindOf(call: ToolCall, parallel: ReadonlySet<string>): MergedKind | undefined {
  // Concurrency is the record of the step: a settled group is never coalesced into a name list.
  if (parallel.has(call.id)) return undefined;
  // A merged row lists file paths; Mcode's thread and worktree tools share these kinds but name no files.
  if (isMcodeTool(call.toolName)) return undefined;
  const toolKind = toolKindOf(call);
  const kind = MERGED_KINDS.find((candidate) => candidate === toolKind);
  // A failure, a cancellation or a call still running keeps its own row, where its outcome is readable.
  const settledCleanly = call.isComplete && !call.isError && !isCancelledCall(call) && call.status !== "denied";
  return settledCleanly && call.background !== true ? kind : undefined;
}

function thoughtsBefore(group: ToolGroup, callIndex: number): StepChild[] {
  return (group.thoughts ?? [])
    .filter((entry) => entry.afterCalls === callIndex)
    .map((entry): StepChild => ({ kind: "thought", segment: entry.segment, isActive: entry.isActive }));
}

/**
 * The rows under an opened step, in the order things happened. Reasoning sits where it occurred.
 * Settled reads, searches and listings of one kind merge into one row at the place of their first call,
 * except calls that ran in parallel, which keep a row each.
 */
export function stepChildren(group: ToolGroup): StepChild[] {
  const children: StepChild[] = [];
  const merged = new Map<MergedKind, Extract<StepChild, { kind: "merged" }>>();
  const parallel = parallelCallIds(group.calls);
  group.calls.forEach((call, index) => {
    children.push(...thoughtsBefore(group, index));
    const kind = mergedKindOf(call, parallel);
    const slot = kind && merged.get(kind);
    if (slot) {
      slot.calls = [...slot.calls, call];
    } else if (kind) {
      const row: Extract<StepChild, { kind: "merged" }> = { kind: "merged", callKind: kind, calls: [call] };
      merged.set(kind, row);
      children.push(row);
    } else {
      children.push(parallel.has(call.id) ? { kind: "call", call, parallel: true } : { kind: "call", call });
    }
  });
  children.push(...thoughtsBefore(group, group.calls.length));
  return children.map(unwrapLoneMerge);
}

/** One call of a kind is just that call's own row. */
function unwrapLoneMerge(child: StepChild): StepChild {
  return child.kind === "merged" && child.calls.length === 1 ? { kind: "call", call: child.calls[0]! } : child;
}

/** Distinct paths or search patterns a merged row lists. Paths stay whole, so two files of one name stay two. */
export function mergedNames(calls: readonly ToolCall[]): string[] {
  const names = calls.flatMap((call) => subjectPaths(call) ?? extractToolInputPath(call) ?? extractToolInputDetail(call) ?? []);
  return [...new Set(names)];
}
