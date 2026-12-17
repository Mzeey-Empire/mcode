import { useCallback, useEffect, useMemo } from "react";
import { AnimatedCollapsible } from "@/components/ui/animated-collapsible";
import { TREE_LINE_CLASS } from "@/components/ui/tree-line";
import { useThreadStore } from "@/stores/threadStore";
import { useThreadRecord } from "@/stores/thread-selectors";
import { NarrativeRow } from "../narrative/NarrativeRow";
import type { RowExpansion } from "../narrative/NarrativeToolRow";
import { ThoughtRow } from "../narrative/ThoughtRow";
import { StepChildRow, ToolSummaryLine } from "../narrative/ToolSummaryLine";
import type { SubagentRosterTarget, ThoughtSegment } from "../narrative/types";
import type { SubagentDisclosure } from "../narrative/subagent-disclosure";
import { subagentDisclosureKeys, toolCallDisclosureKey, transcriptGroupCallKeys, type TranscriptNarrativeItem, type TranscriptToolItem } from "./transcript-narrative-items";

interface TranscriptNarrativeRowProps {
  readonly row: TranscriptNarrativeItem | TranscriptToolItem;
  readonly threadId: string | null | undefined;
  readonly expanded: boolean;
  /** Whether the output of the call this row discloses is open. */
  readonly callExpanded?: boolean;
  readonly entering?: boolean;
  /** The user's open or closed choice for a subagent group; undefined until they make one. */
  readonly subagentGroupOpen?: boolean;
  /** Whether a subagent group's "+N" tile is expanded. */
  readonly subagentMoreOpen?: boolean;
  /** Toggles a disclosure key, clearing linked keys on close, while keeping the anchor row still. */
  readonly onToggle: (key: string, linkedKeys?: readonly string[], anchorKey?: string) => void;
  readonly onSubagentSelect?: (id: string, target: SubagentRosterTarget) => void;
}

/** Keeps loading detail while any virtual row from one persisted turn remains visible. */
export function VisibleNarrativeLoader({ threadId, messageId }: { threadId: string; messageId: string }) {
  const records = useThreadRecord(threadId, (record) => record.narrativeByMessage[messageId]);
  const load = useThreadStore((state) => state.loadNarrativeForMessage);

  useEffect(() => {
    void load(messageId, threadId);
  }, [load, messageId, records, threadId]);

  return null;
}

function callExpansionFor(
  row: TranscriptNarrativeItem | TranscriptToolItem,
  open: boolean,
  onToggle: TranscriptNarrativeRowProps["onToggle"],
): RowExpansion | undefined {
  const key = toolCallDisclosureKey(row);
  return key ? { open, onToggle: () => onToggle(key, [], row.key) } : undefined;
}

function ToolChildRow({ row, open, callExpanded, entering, expansion, onToggle }: {
  row: TranscriptToolItem;
  open: boolean;
  callExpanded: boolean;
  entering?: boolean;
  expansion?: RowExpansion;
  onToggle: TranscriptNarrativeRowProps["onToggle"];
}) {
  const { child } = row;
  return (
    // An opening step's children fade in at full height so the row below moves once. The rail is continuous across stacked children.
    <AnimatedCollapsible open={open} className={entering ? "transition-[grid-template-rows,opacity] starting:opacity-85" : undefined}>
      <ul
        className={`ml-4 min-w-0 max-w-full ${row.index === row.count - 1 ? "pb-2" : ""}`}
        aria-label={`Tool call ${row.index + 1} of ${row.count}`}
      >
        <li className={`relative min-w-0 max-w-full pl-2 after:h-3 ${TREE_LINE_CLASS} ${row.index === row.count - 1 ? "before:hidden" : ""}`}>
          {child.kind === "thought"
            ? <TranscriptThoughtRow rowKey={row.key} segment={child.segment} isActive={child.isActive} expanded={callExpanded} onToggle={onToggle} />
            : <StepChildRow child={child} expansion={expansion} />}
        </li>
      </ul>
    </AnimatedCollapsible>
  );
}

/** A stable toggle keeps the collapsed reasoning header memoized while its text streams. */
function TranscriptThoughtRow({ rowKey, segment, isActive, expanded, onToggle }: {
  rowKey: string;
  segment: ThoughtSegment;
  isActive: boolean;
  expanded: boolean;
  onToggle: TranscriptNarrativeRowProps["onToggle"];
}) {
  const toggle = useCallback(() => onToggle(rowKey, [], rowKey), [onToggle, rowKey]);
  const expansion = useMemo(() => ({ open: expanded, onToggle: toggle }), [expanded, toggle]);
  return <ThoughtRow segment={segment} isActive={isActive} virtualExpansion={expansion} />;
}

/**
 * A subagent row keeps its group choice as an open or a closed key in the transcript's open set, so a later
 * default change cannot flip it, and its "+N" tile as a plain key. Both survive the row unmounting.
 */
function TranscriptSubagentRow({ row, groupOpen, moreOpen, onToggle, onSubagentSelect }: {
  row: TranscriptNarrativeItem;
  groupOpen: boolean | undefined;
  moreOpen: boolean;
  onToggle: TranscriptNarrativeRowProps["onToggle"];
  onSubagentSelect: TranscriptNarrativeRowProps["onSubagentSelect"];
}) {
  const rowKey = row.key;
  const disclosure = useMemo<SubagentDisclosure>(() => {
    const keys = subagentDisclosureKeys(rowKey);
    const toggle = (key: string) => onToggle(key, [], rowKey);
    return {
      groupOpen, moreOpen,
      onGroupChange: (open) => {
        if (groupOpen !== undefined) toggle(groupOpen ? keys.open : keys.closed);
        toggle(open ? keys.open : keys.closed);
      },
      onMoreToggle: () => toggle(keys.more),
    };
  }, [groupOpen, moreOpen, onToggle, rowKey]);
  return <NarrativeRow rowId={rowKey} item={row.item} onSubagentSelect={onSubagentSelect} subagentDisclosure={disclosure} />;
}

/** Rows whose open state lives in the transcript owner, so it survives virtual unmounts. */
function disclosureItemRow(
  row: TranscriptNarrativeItem,
  expanded: boolean,
  callExpansion: RowExpansion | undefined,
  onToggle: TranscriptNarrativeRowProps["onToggle"],
) {
  if (row.item.type === "tool-group") {
    return <ToolSummaryLine group={row.item.group} live={row.item.live} virtualExpansion={callExpansion ?? { open: expanded, onToggle: () => onToggle(row.key, transcriptGroupCallKeys(row)) }} />;
  }
  if (row.item.type === "reasoning") {
    return <TranscriptThoughtRow rowKey={row.key} segment={row.item.segment} isActive={row.item.isActive} expanded={expanded} onToggle={onToggle} />;
  }
  return null;
}

/** Renders group summaries and children as peers in the transcript viewport. */
export function TranscriptNarrativeRow(props: TranscriptNarrativeRowProps) {
  const content = <TranscriptNarrativeRowContent {...props} />;
  return props.row.inLiveWork ? (
    <div className="pl-[15px]" data-live-work-step>
      <div className={`relative pl-2 ${TREE_LINE_CLASS} ${props.row.type === "narrative-row" && props.row.index === 0 ? "before:top-3" : "before:-top-3"} after:top-3 after:h-3 after:rounded-bl-none after:rounded-tl-[8px] after:border-t after:border-b-0`}>{content}</div>
    </div>
  ) : content;
}

function TranscriptNarrativeRowContent({ row, threadId, expanded, callExpanded = false, entering, subagentGroupOpen, subagentMoreOpen = false, onToggle, onSubagentSelect }: TranscriptNarrativeRowProps) {
  const loader = row.messageId && threadId
    ? <VisibleNarrativeLoader threadId={threadId} messageId={row.messageId} />
    : null;
  const callExpansion = callExpansionFor(row, callExpanded, onToggle);
  if (row.type === "tool-row") {
    return <>{loader}<ToolChildRow row={row} open={expanded} callExpanded={callExpanded} entering={entering} expansion={callExpansion} onToggle={onToggle} /></>;
  }
  const disclosureRow = disclosureItemRow(row, expanded, callExpansion, onToggle);
  if (disclosureRow) return <>{loader}{disclosureRow}</>;
  if (row.item.type === "subagent") {
    return <>{loader}<TranscriptSubagentRow row={row} groupOpen={subagentGroupOpen} moreOpen={subagentMoreOpen} onToggle={onToggle} onSubagentSelect={onSubagentSelect} /></>;
  }
  return <>{loader}<NarrativeRow rowId={row.key} item={row.item} onSubagentSelect={onSubagentSelect} /></>;
}
