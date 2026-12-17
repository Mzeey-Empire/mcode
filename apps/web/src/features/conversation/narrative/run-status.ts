import type { ToolKind } from "@mcode/contracts/models/tool-kind";
import type { ToolIdentity } from "@/components/chat/tool-renderers/constants";
import type { ToolCall } from "@/transport/types";
import { statusPhrase } from "../turn-ending/provider-retry";
import { pendingStepLabel, runningActivityKind, runningActivityLabel, runningActivityTool, toolActivityLabel } from "./activity-label";
import type { ThoughtSegment } from "./types";

/** Single source for the status line label and icon. `dot` marks a turn held on the user, with no step count or clock. */
export type RunStatus = {
  label: string;
  icon: "layers" | "spinner" | "dot";
  kind?: ToolKind | "tool" | "thinking" | "answering";
  /** The one tool every running call is, whose own icon can differ from its kind's, as task_status does. */
  tool?: ToolIdentity;
};

/** A provider retry holding the turn; `errorStatus` is the HTTP status that triggered it, absent for connection errors. */
export type RunRetry = { kind: "rate-limited" } | { kind: "retrying"; errorStatus?: number };

/** Turn-level holding states read from the thread record and store, not from narrative events. */
export interface RunHoldingSignals {
  stopPending: boolean;
  compacting: boolean;
  retry?: RunRetry;
  waitingFor?: "approval" | "answers";
  /** The server is writing the plan after the questions were answered. */
  planning?: boolean;
  /** What this thread's subagents are doing; absent when none still runs or waits on the user. */
  descendants?: "running" | "needs-you";
}

/** Everything the status line needs to pick one label for a running turn. */
export interface RunStatusInput extends RunHoldingSignals {
  /** Latest incomplete top-level call that is not an Agent call. */
  activeTool?: ToolCall;
  /** Running calls share one live sentence. */
  activeTools?: readonly ToolCall[];
  /** Reasoning summaries can name a command whose provider supplied no description. */
  thoughts?: readonly ThoughtSegment[];
  /** Any incomplete top-level Agent call. */
  subagentsRunning: boolean;
  /** The provisional answer slot is non-empty. */
  answering: boolean;
  /** Complete heading from the open narration segment, shown only in place of "Thinking". */
  summaryHeading?: string;
}

interface RunStatusRule {
  icon: RunStatus["icon"];
  kind?: (input: RunStatusInput) => NonNullable<RunStatus["kind"]>;
  tool?: (input: RunStatusInput) => RunStatus["tool"];
  label: (input: RunStatusInput) => string | undefined;
}

function runningTools(input: RunStatusInput): readonly ToolCall[] {
  return input.activeTools?.length ? input.activeTools : input.activeTool ? [input.activeTool] : [];
}

function retryLabel(retry: RunRetry): string {
  if (retry.kind === "rate-limited") return "Rate limited";
  return retry.errorStatus === undefined ? "Retrying" : `Retrying after ${statusPhrase(retry.errorStatus)}`;
}

const WAITING_LABELS = { approval: "Waiting for approval", answers: "Waiting for your answers" } as const;

/** The status of a reply that has painted and has no later reasoning or tool event after it. */
export const ANSWERING_STATUS: RunStatus = { label: "Answering", icon: "layers", kind: "answering" };

/**
 * The held label, naming the step an approval holds: the call that waits, or the one running call when none is
 * marked. Several calls with none marked name nothing, because a guess could point at the wrong one.
 */
function waitingLabel(input: RunStatusInput): string | undefined {
  if (!input.waitingFor) return undefined;
  const label = WAITING_LABELS[input.waitingFor];
  if (input.waitingFor !== "approval") return label;
  const tools = runningTools(input);
  const pending = tools.find((tool) => tool.status === "waiting") ?? (tools.length === 1 ? tools[0] : undefined);
  const step = pending && pendingStepLabel(pending);
  // One state, not two: the step is named in its not-yet-started form after a colon, never as "Running".
  return step ? `${label}: ${step}` : label;
}

/** Precedence order is the product decision; the first rule with a label wins, else the default row. */
const RUN_STATUS_RULES: readonly RunStatusRule[] = [
  { icon: "spinner", label: (input) => (input.stopPending ? "Stopping" : undefined) },
  { icon: "spinner", label: (input) => (input.compacting ? "Compacting context" : undefined) },
  { icon: "spinner", label: (input) => (input.retry ? retryLabel(input.retry) : undefined) },
  { icon: "dot", label: waitingLabel },
  {
    icon: "layers",
    kind: (input) => runningActivityKind(runningTools(input)),
    tool: (input) => runningActivityTool(runningTools(input)),
    label: (input) => input.activeTools?.length ? runningActivityLabel(input.activeTools, input.thoughts) : input.activeTool ? toolActivityLabel(input.activeTool, input.thoughts) : undefined,
  },
  { icon: "layers", kind: () => "subagent", label: (input) => (input.subagentsRunning ? "Waiting on subagents" : undefined) },
  { icon: "layers", label: (input) => (input.planning ? "Planning" : undefined) },
  { icon: "layers", kind: () => "answering", label: (input) => (input.answering ? ANSWERING_STATUS.label : undefined) },
];

/**
 * The status line after the thread's own turn ended. `running` covers awaited background commands
 * as well as subagents, and cannot tell them apart, so it names neither.
 */
export function descendantsRunStatus(descendants: NonNullable<RunHoldingSignals["descendants"]>): RunStatus {
  return descendants === "needs-you"
    ? { label: "Subagent needs you", icon: "layers" }
    : { label: "Waiting on background work", icon: "layers" };
}

/** Picks the status line label and icon for a running turn. */
export function deriveRunStatus(input: RunStatusInput): RunStatus {
  for (const rule of RUN_STATUS_RULES) {
    const label = rule.label(input);
    if (label === undefined) continue;
    const tool = rule.tool?.(input);
    return { label, icon: rule.icon, ...(rule.kind ? { kind: rule.kind(input) } : {}), ...(tool ? { tool } : {}) };
  }
  return { label: input.summaryHeading ?? "Thinking", icon: "layers", kind: "thinking" };
}
