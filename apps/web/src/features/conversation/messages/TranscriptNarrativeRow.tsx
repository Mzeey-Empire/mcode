import { useCallback, useEffect, useMemo } from "react";
import { AnimatedCollapsible } from "@/components/ui/animated-collapsible";
import { TREE_LINE_CLASS } from "@/components/ui/tree-line";
import { useThreadStore } from "@/stores/threadStore";
import { useThreadRecord } from "@/stores/thread-selectors";
import { BrowserActivityCall, isBrowserNarrativeCall } from "../narrative/BrowserActivityRow";
import { ActiveToolRow } from "../narrative/ActiveToolRow";
import { NarrativeRow } from "../narrative/NarrativeRow";
import type { RowExpansion } from "../narrative/NarrativeToolRow";
import { ThoughtRow } from "../narrative/ThoughtRow";
import { ToolCallDetailRow, ToolSummaryLine } from "../narrative/ToolSummaryLine";
import type { SubagentRosterTarget, ThoughtSegment } from "../narrative/types";
import { toolCallDisclosureKey, transcriptGroupCallKeys, type TranscriptNarrativeItem, type TranscriptToolItem } from "./transcript-narrative-items";

interface TranscriptNarrativeRowProps {
  readonly row: TranscriptNarrativeItem | TranscriptToolItem;
  readonly threadId: string | null | undefined;
  readonly expanded: boolean;
  /** Whether the output of the call this row discloses is open. */
  readonly callExpanded?: boolean;
  readonly entering?: boolean;
  /** Toggles a disclosure key, clearing linked keys on close, while keeping the anchor row still. */
  readonly onToggle: (key: string, linkedKeys?: readonly string[], anchorKey?: string) => void;
  readonly onSubagentSelect?: (id: string, target: SubagentRosterTarget) => void;
  readonly onOpenSubagents?: (target: SubagentRosterTarget) => void;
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

function ToolChildRow({ row, open, entering, expansion }: {
  row: TranscriptToolItem;
  open: boolean;
  entering?: boolean;
  expansion?: RowExpansion;
}) {
  return (
    // Like a running row, an opening group's children fade in at full height so the row below moves once.
    <AnimatedCollapsible open={open} className={entering ? "transition-[grid-template-rows,opacity] starting:opacity-0" : undefined}>
      <ul className="min-w-0 max-w-full pl-6" aria-label={`Tool call ${row.index + 1} of ${row.count}`}>
        {isBrowserNarrativeCall(row.toolCall)
          ? <BrowserActivityCall toolCall={row.toolCall} />
          : <ToolCallDetailRow toolCall={row.toolCall} expansion={expansion} />}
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

/** Rows whose open state lives in the transcript owner, so it survives virtual unmounts. */
function disclosureItemRow(
  row: TranscriptNarrativeItem,
  expanded: boolean,
  callExpansion: RowExpansion | undefined,
  onToggle: TranscriptNarrativeRowProps["onToggle"],
) {
  if (row.item.type === "tool-group") {
    return <ToolSummaryLine {...row.item} virtualExpansion={callExpansion ?? { open: expanded, onToggle: () => onToggle(row.key, transcriptGroupCallKeys(row)) }} />;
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

function TranscriptNarrativeRowContent({ row, threadId, expanded, callExpanded = false, entering, onToggle, onSubagentSelect, onOpenSubagents }: TranscriptNarrativeRowProps) {
  const loader = row.messageId && threadId
    ? <VisibleNarrativeLoader threadId={threadId} messageId={row.messageId} />
    : null;
  const callExpansion = callExpansionFor(row, callExpanded, onToggle);
  if (row.type === "tool-row") {
    return <>{loader}<ToolChildRow row={row} open={expanded} entering={entering} expansion={callExpansion} /></>;
  }
  const disclosureRow = disclosureItemRow(row, expanded, callExpansion, onToggle);
  if (disclosureRow) return <>{loader}{disclosureRow}</>;
  if (row.item.type === "active-tool") {
    return (
      <>
        {loader}
        {/* An open running shell skips its exit collapse, because its completed row takes over the same open output. */}
        {/* A running row fades in at full height: growing it open would slide over the row below, whose position the viewport corrects a frame late. */}
        <AnimatedCollapsible open={row.transition !== "exiting" || callExpanded} className={row.transition === "entering" ? "transition-[grid-template-rows,opacity] starting:opacity-0" : undefined}>
          <ActiveToolRow toolCall={row.item.toolCall} expansion={callExpansion} />
        </AnimatedCollapsible>
      </>
    );
  }
  return <>{loader}<NarrativeRow rowId={row.key} item={row.item} onSubagentSelect={onSubagentSelect} onOpenSubagents={onOpenSubagents} /></>;
}
