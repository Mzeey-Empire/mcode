import type { ToolCall, HookExecution } from "@/transport/types";
import type { ApprovalOutcome } from "@mcode/contracts/models/approval";
import type { ApprovalReviewMode } from "@mcode/contracts/models/enums";
import type { ThoughtSegmentKind } from "@mcode/contracts/models/thought-segment";
import type { TurnOutcome } from "@mcode/contracts/models/turn-outcome";
import type { SubagentLifecycle } from "./subagent-lifecycle";

/** Roster view associated with a sub-agent activity control. */
export type SubagentRosterTarget = "active" | "finished";

/** One sibling Agent call rendered inside a compact parent collaboration row. */
export interface SubagentActivity {
  /** Lifecycle state of the delegated Agent call. */
  lifecycle: SubagentLifecycle;
  /** Agent call represented by this activity. */
  toolCall: ToolCall;
  /** Identity-bearing lineage participants for this activity. */
  participants: readonly ToolCall[];
  /** Direct child calls retained for the detail projection contract. */
  children: readonly ToolCall[];
  /** Agent hook activity retained for the detail projection contract. */
  hooks: readonly HookExecution[];
}

/**
 * Contiguous streamed reasoning text for one timeline row, bounded by tool use or turn end.
 */
export interface ThoughtSegment {
  /** Stable persisted record identity when supplied by the provider. */
  id?: string;
  /** Accumulated textDelta content for this segment. */
  text: string;
  /** Epoch ms when the first textDelta for this segment arrived. */
  startedAt: number;
  /** Epoch ms when the segment ended (next toolUse or turnComplete). Undefined if still streaming. */
  endedAt?: number;
  /** True when the provider explicitly classified this segment as non-final narration. */
  isExplicitNonFinal?: boolean;
  /** True once an assistant-message boundary ended this row as narration, so later text never reopens it. */
  closedByBoundary?: boolean;
  /** True once a tool call ended this row, so unflagged text after the tool starts a new row instead of reopening it. */
  closedByTool?: boolean;
  /** Narration is visible prose; reasoning is the model's collapsed thinking. Absent means narration. */
  kind?: ThoughtSegmentKind;
}

/** One decided approval, rendered where the decision happened in the turn. */
export interface ApprovalReceipt {
  /** Provider request id; one receipt per request. */
  requestId: string;
  /** Short adapter-built subject, such as the command or host. */
  subjectLabel: string;
  outcome: ApprovalOutcome;
  /** Epoch ms of the decision; orders live receipts against tool rows. */
  decidedAt: number;
}

/** A timeline note that belongs at the point in a turn where it happened, such as a context compaction. */
export interface TurnNotice {
  /** Id of the system message that records the note. */
  id: string;
  text: string;
  /** Epoch ms of the system message; places the note among the turn's rows. */
  at: number;
}

/** Reasoning inside a step, placed by how many of the step's calls came before it. */
export interface StepThought {
  segment: ThoughtSegment;
  /** True while the segment can still receive reasoning text. */
  isActive: boolean;
  /** Calls of the step that precede this reasoning; 0 puts it before the first call. */
  afterCalls: number;
}

/**
 * The calls one step made after its narration line, shown as one summary row.
 * A call that is still running belongs to the step, so the row stays put as it settles.
 */
export interface ToolGroup {
  /** Ordered calls in this step. */
  calls: readonly ToolCall[];
  /** Reasoning that occurred inside the step, shown as a collapsed child row. */
  thoughts?: readonly StepThought[];
}

/**
 * One row in the live narrative timeline: thought, reasoning, step of tool calls, hook, approval receipt, turn notice, subagent, or final delta.
 */
export type NarrativeItem =
  | {
      type: "thought";
      segment: ThoughtSegment;
      isActive: boolean;
      /** Read back from the thread's records, so it is history however late it loads, never text that is arriving. */
      saved?: true;
    }
  | { type: "reasoning"; segment: ThoughtSegment; isActive: boolean }
  | {
      type: "tool-group";
      group: ToolGroup;
      hasError: boolean;
      hasCancelled: boolean;
      /** The step's call that is still running; the row reads as live while it is set. */
      live?: ToolCall;
    }
  | { type: "hook"; hook: HookExecution }
  | { type: "approval"; receipt: ApprovalReceipt }
  | { type: "notice"; notice: TurnNotice }
  | {
      type: "subagent";
      lifecycle: SubagentLifecycle;
      toolCall: ToolCall;
      participants: readonly ToolCall[];
      children: readonly ToolCall[];
      hooks: readonly HookExecution[];
      /** Contiguous sibling Agent calls sharing the same parent timeline unit. */
      activities?: readonly SubagentActivity[];
    }
  | { type: "delta"; text: string };

/**
 * Aggregate counts for the timeline, derived during `buildNarrativeItems`.
 * Powers the per-turn footer that appears between the timeline and the final
 * assistant message when the agent is no longer running.
 */
export interface NarrativeCounts {
  /**
   * Total number of top-level timeline rows (one per top-level tool call).
   * Includes Agent calls — those are also surfaced separately as `subagents`.
   * Read alongside `subagents` as: "N steps, of which K were sub-agents".
   */
  steps: number;
  /**
   * Number of thought segments rendered as inline timeline rows.
   * The final streaming response is rendered as `delta`, not `thought`,
   * so it is intentionally excluded here.
   */
  thoughts: number;
  /**
   * Number of top-level Agent tool calls (delegated sub-agents).
   * Subset of `steps`.
   */
  subagents: number;
}

/** Settled-turn counts, wall time, and outcome shown by the work fold and meta line. */
export interface TurnSummary {
  /** Structured activity counts for the completed turn. */
  counts: NarrativeCounts;
  /** Elapsed structured-activity time, or null when no complete boundary exists. */
  durationMs: number | null;
  /** Wall-clock bounds behind `durationMs`, so a replay can read them on the transport's clock. */
  startedAt?: number;
  endedAt?: number;
  /** Explicit terminal outcome. Omitted for legacy rows with no durable outcome. */
  outcome?: TurnOutcome | null;
  /** Exact execution identity used by the existing retry command. */
  outcomeExecutionId?: string | null;
  /** Frozen review selection persisted with the canonical turn. */
  approvalReview?: { mode: ApprovalReviewMode; reason: string };
}

/** When a settled turn ran: its length and the wall-clock bounds behind it. */
export type TurnTiming = Pick<TurnSummary, "durationMs" | "startedAt" | "endedAt">;

/** Return value of `buildNarrativeItems` — items plus aggregate counts. */
export interface NarrativeBuildResult {
  items: NarrativeItem[];
  counts: NarrativeCounts;
}
