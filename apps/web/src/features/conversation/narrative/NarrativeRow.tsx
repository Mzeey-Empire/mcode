import { memo } from "react";
import type { NarrativeItem, StepThought, SubagentRosterTarget } from "./types";
import { NarrationLine } from "./NarrationLine";
import { ThoughtRow } from "./ThoughtRow";
import { ToolSummaryLine } from "./ToolSummaryLine";
import { HookRow } from "./HookRow";
import { ApprovalReceiptRow } from "./ApprovalReceiptRow";
import { TimelineNote } from "./TimelineNote";
import { SubagentRow } from "./SubagentRow";
import type { SubagentDisclosure } from "./subagent-disclosure";
import { DeltaBlock } from "./DeltaBlock";
import { NarrativePerformanceRow } from "./NarrativePerformanceBoundary";
import { narrationRevealKey } from "./response-keys";

/** Props for one independently updating narrative row. */
export interface NarrativeRowProps {
  /** Stable identifier used by the profiling collector. */
  rowId: string;
  /** Narrative item rendered in this row. */
  item: NarrativeItem;
  /** Opens a selected canonical child through the composition root. */
  onSubagentSelect?: (id: string, target: SubagentRosterTarget) => void;
  /** The transcript's open state for a subagent row, which keeps it across virtual unmounts. */
  subagentDisclosure?: SubagentDisclosure;
}

function sameItems<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  return left.every((item, index) => item === right[index]);
}

/** Step thoughts are rebuilt on every projection, so they compare by what they show. */
function sameStepThoughts(left: readonly StepThought[], right: readonly StepThought[]): boolean {
  return left.length === right.length && left.every((entry, index) => {
    const other = right[index]!;
    return entry.segment === other.segment && entry.isActive === other.isActive && entry.afterCalls === other.afterCalls;
  });
}

function sameValues(values: readonly boolean[]): boolean {
  return values.every(Boolean);
}

function sameVisibleSubagentState(
  left: Extract<NarrativeItem, { type: "subagent" }>,
  right: Extract<NarrativeItem, { type: "subagent" }>,
): boolean {
  return sameValues([
    left.lifecycle === right.lifecycle,
    sameItems(left.participants, right.participants),
  ]);
}

function sameNarrativeItems(left: NarrativeItem, right: NarrativeItem): boolean {
  if (left.type !== right.type) return false;

  switch (right.type) {
    case "thought":
    case "reasoning": {
      const leftThought = left as Extract<NarrativeItem, { type: "thought" | "reasoning" }>;
      return sameValues([
        leftThought.segment === right.segment,
        leftThought.isActive === right.isActive,
      ]);
    }
    case "tool-group": {
      const leftGroup = left as Extract<NarrativeItem, { type: "tool-group" }>;
      return sameValues([
        leftGroup.hasError === right.hasError,
        leftGroup.hasCancelled === right.hasCancelled,
        leftGroup.live === right.live,
        sameItems(leftGroup.group.calls, right.group.calls),
        sameStepThoughts(leftGroup.group.thoughts ?? [], right.group.thoughts ?? []),
      ]);
    }
    case "subagent": {
      const leftSubagent = left as Extract<NarrativeItem, { type: "subagent" }>;
      return sameValues([
        sameVisibleSubagentState(leftSubagent, right),
        leftSubagent.activities === right.activities,
      ]);
    }
    default:
      return sameSingleValueItems(left, right);
  }
}

function sameSingleValueItems(
  left: NarrativeItem,
  right: Extract<NarrativeItem, { type: "hook" | "approval" | "notice" | "delta" }>,
): boolean {
  switch (right.type) {
    case "hook": {
      const leftHook = left as Extract<NarrativeItem, { type: "hook" }>;
      return sameValues([leftHook.hook === right.hook]);
    }
    case "approval": {
      const leftApproval = left as Extract<NarrativeItem, { type: "approval" }>;
      return sameValues([leftApproval.receipt === right.receipt]);
    }
    case "notice": {
      const leftNotice = left as Extract<NarrativeItem, { type: "notice" }>;
      return sameValues([leftNotice.notice === right.notice]);
    }
    case "delta": {
      const leftDelta = left as Extract<NarrativeItem, { type: "delta" }>;
      return sameValues([leftDelta.text === right.text]);
    }
  }
}

/** Returns true when two row props produce the same visible row. */
export function areNarrativeRowPropsEqual(
  left: NarrativeRowProps,
  right: NarrativeRowProps,
): boolean {
  if (left.rowId !== right.rowId) return false;
  if (left.item.type !== right.item.type) return false;
  if (left.onSubagentSelect !== right.onSubagentSelect) return false;
  if (left.subagentDisclosure !== right.subagentDisclosure) return false;
  if (left.item === right.item) return true;
  return sameNarrativeItems(left.item, right.item);
}

function renderItem(
  item: NarrativeItem,
  onSubagentSelect?: (id: string, target: SubagentRosterTarget) => void,
  subagentDisclosure?: SubagentDisclosure,
): React.ReactNode {
  switch (item.type) {
    case "thought":
      return <NarrationLine text={item.segment.text} isStreaming={item.isActive} revealKey={narrationRevealKey(item.segment)} saved={item.saved} />;
    case "reasoning":
      return <ThoughtRow segment={item.segment} isActive={item.isActive} />;
    case "tool-group":
      return <ToolSummaryLine group={item.group} live={item.live} />;
    case "hook":
      return <HookRow hook={item.hook} />;
    case "approval":
      return <ApprovalReceiptRow receipt={item.receipt} />;
    case "notice":
      return <TimelineNote text={item.notice.text} />;
    case "subagent":
      return (
        <SubagentRow
          participants={item.participants}
          activities={item.activities}
          onSubagentSelect={onSubagentSelect}
          disclosure={subagentDisclosure}
        />
      );
    case "delta":
      return (
        <div className="pt-1">
          <DeltaBlock text={item.text} />
        </div>
      );
  }
}

/** Renders one narrative row and skips updates when its visible inputs are stable. */
export const NarrativeRow = memo(function NarrativeRow({
  rowId,
  item,
  onSubagentSelect,
  subagentDisclosure,
}: NarrativeRowProps) {
  return (
    <NarrativePerformanceRow rowId={rowId}>
      {renderItem(item, onSubagentSelect, subagentDisclosure)}
    </NarrativePerformanceRow>
  );
}, areNarrativeRowPropsEqual);
