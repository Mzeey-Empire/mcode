import { useId, useMemo, useState, type ReactNode } from "react";
import { toolKindOf } from "@mcode/contracts/compat/tool-kind";
import { delegatedTaskRosterEntryId, stripMcodeMcpPrefix } from "@mcode/contracts/models/subagent-roster";
import { AnimatedCollapsible } from "@/components/ui/animated-collapsible";
import { TREE_LINE_CLASS } from "@/components/ui/tree-line";
import {
  DEFAULT_ICON,
  buildToolSummaryText,
  toolKindIcon,
  toolPresentation,
} from "@/components/chat/tool-renderers/constants";
import { formatDuration } from "@/lib/time";
import type { ToolCall } from "@/transport/types";
import type { ToolGroup } from "./types";
import { delegatedTaskId, extractToolInputDetail, extractToolInputPath } from "./tool-detail";
import { useSubagentRoster } from "@/features/subagents/state/subagentRosterStore";
import { useSubagentThreadId } from "./subagent-provider";
import { GroupSummaryLabel, toolCallOutcome } from "./GroupSummaryLabel";
import { ToolOutputTruncationNotice } from "./ToolOutputTruncationNotice";
import { ShellToolCallRow } from "./ShellToolCallRow";
import { isUnstartedCommand } from "./extract-narrative-command";
import {
  FailedWord,
  NarrativeToolRow,
  NarrativeToolRowDetail,
  NarrativeToolRowMeta,
  ToolClock,
  useRowExpansion,
  type RowExpansion,
} from "./NarrativeToolRow";
import { ActiveToolRow } from "./ActiveToolRow";
import { ToolObject } from "./ToolObject";
import { ThoughtRow } from "./ThoughtRow";
import { mergedNames, stepChildren, type MergedKind, type StepChild } from "./step-children";
import { BrowserActivityCall, BrowserActivitySummary, isBrowserNarrativeCall } from "./BrowserActivityRow";
import { isCallRunning, parallelPhase, runningParallelCount, type ParallelPhase } from "./parallel-calls";
import { useParallelFold } from "./useParallelFold";

interface ToolSummaryLineProps {
  /** Keeps expansion in the owning viewport when children are separate virtual rows. */
  virtualExpansion?: RowExpansion;
  /** The step's calls and nested thoughts. */
  group: ToolGroup;
  /** The step's running call, while one runs. */
  live?: ToolCall;
}

/** The longest run of names a merged row lists inline before it counts them behind a chevron. */
const INLINE_NAME_LIMIT = 3;

/** The row's verb for a call: its display name, which a failure does not rewrite. */
function toolCallVerb(toolCall: ToolCall): string {
  return toolPresentation(toolCall).label;
}

/** Result and time of a settled child call: the word "failed", or a duration the record holds. */
function settledMeta(toolCall: ToolCall) {
  const outcome = toolCallOutcome(toolCall);
  if (outcome === "failed") return <FailedWord />;
  if (outcome !== "completed") return <NarrativeToolRowMeta>{outcome}</NarrativeToolRowMeta>;
  const { durationMs } = toolCall;
  if (durationMs == null || !Number.isFinite(durationMs) || durationMs < 1000) return null;
  return <NarrativeToolRowMeta>{formatDuration(Math.round(durationMs / 1000))}</NarrativeToolRowMeta>;
}

/** A call that runs beside others keeps its own spinner and clock until it settles in place. */
function callRowStatus(toolCall: ToolCall, concurrent: boolean) {
  const running = concurrent && isCallRunning(toolCall);
  return { running, meta: running ? <ToolClock startedAt={toolCall.startedAt} /> : settledMeta(toolCall) };
}

function ApprovalReviewRow({ toolCall, child }: { toolCall: ToolCall; child: boolean }) {
  const outcome = toolCallOutcome(toolCall);
  const label = !toolCall.isComplete ? "Reviewing" : "Reviewed";
  const meta = outcome === "failed" ? <FailedWord /> : null;
  return (
    <NarrativeToolRow icon={DEFAULT_ICON} label={label} child={child} trailing={child ? meta : undefined}>
      {toolCall.output ? <NarrativeToolRowDetail kind="file">{toolCall.output}</NarrativeToolRowDetail> : null}
      {child ? null : meta}
    </NarrativeToolRow>
  );
}

function ToolCallOutput({ toolCall, panelId }: { toolCall: ToolCall; panelId: string }) {
  return (
    <section
      id={panelId}
      aria-label="Tool output"
      className="mt-1 flex min-w-0 max-w-full flex-col gap-1 overflow-hidden rounded-lg bg-hover/25 px-3 py-2"
    >
      <ToolOutputTruncationNotice toolCall={toolCall} />
      <pre className="max-h-40 max-w-full overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-5 text-ink/75">
        {toolCall.output}
      </pre>
    </section>
  );
}

const TASK_ID_TOOLS = new Set(["task_status", "task_cancel"]);

function useDelegatedTaskTitle(toolCall: ToolCall, isTaskCall: boolean): string | undefined {
  const entries = useSubagentRoster(useSubagentThreadId())?.entries;
  const taskId = isTaskCall ? delegatedTaskId(toolCall) : undefined;
  return taskId ? entries?.find((entry) => entry.id === delegatedTaskRosterEntryId(taskId))?.title : undefined;
}

function genericToolDetail(toolCall: ToolCall, isTaskCall: boolean, taskTitle: string | undefined): string | undefined {
  return isTaskCall ? taskTitle : extractToolInputDetail(toolCall);
}

/**
 * The object of a call: a path split into muted directory and ink name, or the plain detail. A function,
 * not a component, so a call with no object leaves the row's label unclipped.
 */
function toolCallObject(toolCall: ToolCall, detail: string | undefined, child: boolean): ReactNode {
  // A lone row keeps the short name; the directory only earns its room in a child row.
  const path = child ? extractToolInputPath(toolCall) : undefined;
  if (path) return <ToolObject path={path} />;
  return detail ? <NarrativeToolRowDetail kind="file">{detail}</NarrativeToolRowDetail> : null;
}

function GenericToolCallRow({ toolCall, expansion, child, concurrent }: { toolCall: ToolCall; expansion?: RowExpansion; child: boolean; concurrent: boolean }) {
  const { open, onToggle } = useRowExpansion(expansion);
  const panelId = useId();
  const { icon: Icon } = toolPresentation(toolCall);
  const hasOutput = Boolean(toolCall.output);
  const isTaskCall = TASK_ID_TOOLS.has(stripMcodeMcpPrefix(toolCall.toolName));
  const detail = genericToolDetail(toolCall, isTaskCall, useDelegatedTaskTitle(toolCall, isTaskCall));
  const { running, meta } = callRowStatus(toolCall, concurrent);

  return (
    <div className="min-w-0 max-w-full">
      <NarrativeToolRow
        icon={Icon}
        label={toolCallVerb(toolCall)}
        running={running}
        child={child}
        trailing={child ? meta : undefined}
        disclosure={hasOutput
          ? { open, onToggle, controlsId: open ? panelId : undefined }
          : undefined}
      >
        {toolCallObject(toolCall, detail, child)}
        {child ? null : meta}
      </NarrativeToolRow>
      {hasOutput && open ? <ToolCallOutput toolCall={toolCall} panelId={panelId} /> : null}
    </div>
  );
}

/**
 * Renders one tool call as its own collapsed row; a child row fills the step's rail. `concurrent` marks a
 * call that ran beside others, which shows a spinner and clock while it runs.
 */
export function ToolCallRow({ toolCall, expansion, child = false, concurrent = false }: {
  toolCall: ToolCall;
  expansion?: RowExpansion;
  child?: boolean;
  concurrent?: boolean;
}) {
  const kind = toolKindOf(toolCall);
  if (kind === "approval-review") return <ApprovalReviewRow toolCall={toolCall} child={child} />;
  if (kind === "shell" || isUnstartedCommand(toolCall)) return <ShellToolCallRow toolCall={toolCall} expansion={expansion} child={child} />;
  return <GenericToolCallRow toolCall={toolCall} expansion={expansion} child={child} concurrent={concurrent} />;
}

/**
 * Whether a step renders as its lone call's own row. Such a step discloses
 * that call's output in place, so it never lists children as separate rows.
 * A thought nested in the step is a child, so it keeps the step's summary.
 */
export function rendersAsSingleCallRow(group: ToolGroup): boolean {
  return group.calls.length === 1 && !group.thoughts?.length && !group.calls.some(isBrowserNarrativeCall);
}

/** Renders one tool call as a child row of a step, inside a semantic list. */
export function ToolCallDetailRow({ toolCall, expansion }: { toolCall: ToolCall; expansion?: RowExpansion }) {
  return (
    <li className={`relative min-w-0 max-w-full pl-2 after:h-3 last:before:hidden ${TREE_LINE_CLASS}`}>
      <ToolCallRow toolCall={toolCall} expansion={expansion} child />
    </li>
  );
}

const MERGED_LABELS: Record<MergedKind, { verb: string; noun: readonly [string, string] }> = {
  read: { verb: "Read", noun: ["file", "files"] },
  search: { verb: "Searched", noun: ["pattern", "patterns"] },
  list: { verb: "Listed", noun: ["folder", "folders"] },
};

function MergedName({ name, callKind }: { name: string; callKind: MergedKind }) {
  return callKind === "search"
    ? <span className="min-w-0 text-fade whitespace-nowrap font-mono text-code text-ink">{name}</span>
    : <ToolObject path={name} />;
}

/**
 * Settled reads, searches or listings of one kind as a single row. Up to
 * three names read inline; more read as a count. Opening lists each call and its output disclosure.
 */
export function MergedCallsRow({ callKind, calls, expansion }: {
  callKind: MergedKind;
  calls: readonly ToolCall[];
  expansion?: RowExpansion;
}) {
  const { open, onToggle } = useRowExpansion(expansion);
  const [instant, setInstant] = useState(false);
  const toggle = (keyboard?: boolean) => {
    setInstant(keyboard === true);
    onToggle(keyboard);
  };
  const panelId = useId();
  const names = mergedNames(calls);
  const { verb, noun } = MERGED_LABELS[callKind];
  const Icon = toolKindIcon(callKind);
  const inline = names.length <= INLINE_NAME_LIMIT;
  return (
    <div className="min-w-0 max-w-full">
      <NarrativeToolRow
        icon={Icon}
        label={verb}
        child
        disclosure={{ open, onToggle: toggle, controlsId: open ? panelId : undefined }}
      >
        {inline
          ? names.map((name) => <MergedName key={name} name={name} callKind={callKind} />)
          : <span className="whitespace-nowrap text-body text-ink">{`${names.length} ${noun[1]}`}</span>}
      </NarrativeToolRow>
      <AnimatedCollapsible open={open} instant={instant}>
        <ul id={panelId} className="ml-4 min-w-0 max-w-full pb-1">
          {calls.map((call) => <ToolCallDetailRow key={call.id} toolCall={call} />)}
        </ul>
      </AnimatedCollapsible>
    </div>
  );
}

/** Renders one row under an opened step. A thought keeps the owner's expansion, so it survives unmounts. */
export function StepChildRow({ child, expansion }: { child: StepChild; expansion?: RowExpansion }) {
  if (child.kind === "thought") {
    return <ThoughtRow segment={child.segment} isActive={child.isActive} virtualExpansion={expansion} />;
  }
  if (child.kind === "merged") return <MergedCallsRow callKind={child.callKind} calls={child.calls} expansion={expansion} />;
  if (isBrowserNarrativeCall(child.call)) return <BrowserActivityCall toolCall={child.call} />;
  return <ToolCallRow toolCall={child.call} expansion={expansion} child concurrent={child.parallel === true} />;
}

function stepChildKey(child: StepChild, index: number): string {
  if (child.kind === "call") return child.call.id;
  return `${child.kind}:${index}`;
}

function StepChildList({ group }: { group: ToolGroup }) {
  return (
    <ul className="ml-4 min-w-0 max-w-full pb-2">
      {stepChildren(group).map((child, index) => (
        <li key={stepChildKey(child, index)} className={`relative min-w-0 max-w-full pl-2 after:h-3 last:before:hidden ${TREE_LINE_CLASS}`}>
          <StepChildRow child={child} />
        </li>
      ))}
    </ul>
  );
}

/** The step's summary or, while a call runs, the live row naming it in the present tense. */
function stepRowContent(group: ToolGroup, live: ToolCall | undefined) {
  const [firstCall] = group.calls;
  const lead = live ?? firstCall;
  const Icon = lead ? toolPresentation(lead).icon : DEFAULT_ICON;
  const together = live ? runningParallelCount(group.calls) : 0;
  if (together > 0) return { icon: Icon, label: `Running ${together} at once`, running: true as const, meta: null };
  if (live) {
    const { phase, label: past } = toolPresentation(live);
    const label = phase ?? past;
    const detail = extractToolInputDetail(live);
    return {
      icon: Icon,
      label,
      running: true as const,
      meta: (
        <>
          {detail ? <NarrativeToolRowDetail kind="file">{detail}</NarrativeToolRowDetail> : null}
          <ToolClock startedAt={live.startedAt} />
        </>
      ),
    };
  }
  const executedCalls = group.calls.filter((call) => call.status !== "denied");
  const summary = executedCalls.length > 0 ? buildToolSummaryText(executedCalls) : "Commands";
  return { icon: Icon, label: <GroupSummaryLabel text={summary} calls={group.calls} />, running: false as const, meta: null };
}

function ToolGroupRow({ group, live, open, onToggle, listsChildren }: {
  group: ToolGroup;
  live: ToolCall | undefined;
  open: boolean;
  onToggle: (instant?: boolean) => void;
  /** False when the owning viewport renders the children as its own rows. */
  listsChildren: boolean;
}) {
  const { icon, label, running, meta } = stepRowContent(group, live);
  return (
    <>
      <NarrativeToolRow icon={icon} label={label} running={running} disclosure={{ open, onToggle }}>
        {meta}
      </NarrativeToolRow>
      {open && listsChildren ? (
        <AnimatedCollapsible open>
          <StepChildList group={group} />
        </AnimatedCollapsible>
      ) : null}
    </>
  );
}

/** A step of one call is that call's own row, live while it runs. */
function SingleCallStep({ call, live, expansion }: { call: ToolCall; live: ToolCall | undefined; expansion?: RowExpansion }) {
  return live ? <ActiveToolRow toolCall={live} expansion={expansion} /> : <ToolCallRow toolCall={call} expansion={expansion} />;
}

const PARALLEL_STEP_KEY = "step";

/** A step whose owner holds the open state, and with it the parallel fold's timer. */
function OwnedGroupStep({ group, live, expansion }: { group: ToolGroup; live: ToolCall | undefined; expansion: RowExpansion }) {
  return <ToolGroupRow group={group} live={live} open={expansion.open} onToggle={expansion.onToggle} listsChildren={false} />;
}

/** A step that keeps its own open state, so it owns the parallel fold's timer too. */
function LocalGroupStep({ group, live }: { group: ToolGroup; live: ToolCall | undefined }) {
  const phase = parallelPhase(group.calls);
  const [open, setOpen] = useState(phase === "running");
  const phases = useMemo(() => new Map<string, ParallelPhase>(phase ? [[PARALLEL_STEP_KEY, phase]] : []), [phase]);
  const touch = useParallelFold(phases, { isOpen: () => open, setOpen: (_key, next) => setOpen(next) });
  const toggle = () => {
    touch(PARALLEL_STEP_KEY);
    setOpen((previous) => !previous);
  };
  return <ToolGroupRow group={group} live={live} open={open} onToggle={toggle} listsChildren />;
}

/** A step of several calls, or of one call and a thought, keeps its own open state unless the owner holds it. */
function GroupStep({ group, live, expansion }: { group: ToolGroup; live: ToolCall | undefined; expansion?: RowExpansion }) {
  return expansion
    ? <OwnedGroupStep group={group} live={live} expansion={expansion} />
    : <LocalGroupStep group={group} live={live} />;
}

/**
 * Renders one step's calls as one row: a lone call is its own row, so a single
 * edit reads "Edited file" and a lone command keeps its transcript. Several
 * calls, or a nested thought, read as a summary such as "Read 2 files, searched
 * 1 pattern". While a call runs the row is live and names it in place.
 */
export function ToolSummaryLine({ group, virtualExpansion, live }: ToolSummaryLineProps) {
  const { calls } = group;

  if (calls.some(isBrowserNarrativeCall)) {
    return (
      <BrowserActivitySummary
        calls={calls}
        active={live !== undefined}
        virtualExpansion={virtualExpansion}
        renderOtherCall={(call) => <ToolCallDetailRow key={call.id} toolCall={call} />}
      />
    );
  }

  const [firstCall] = calls;
  return (
    <div
      className="min-w-0 max-w-full"
      data-first-tool-call-id={firstCall?.id}
      data-last-tool-call-id={calls.at(-1)?.id}
    >
      {rendersAsSingleCallRow(group) && firstCall
        ? <SingleCallStep call={firstCall} live={live} expansion={virtualExpansion} />
        : <GroupStep group={group} live={live} expansion={virtualExpansion} />}
    </div>
  );
}
