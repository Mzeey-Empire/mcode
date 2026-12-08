import {
  TOOL_ICONS,
  TOOL_PHASE_LABELS,
  DEFAULT_ICON,
  resolveToolName,
  isShellTool,
  toolDisplayLabel,
} from "@/components/chat/tool-renderers/constants";
import type { ToolCall } from "@/transport/types";
import { extractToolInputDetail } from "./tool-detail";
import { ShellToolCallRow } from "./ShellToolCallRow";
import { BrowserActivitySummary, isBrowserNarrativeCall } from "./BrowserActivityRow";
import { NarrativeToolRow, NarrativeToolRowDetail, ToolClock, type RowExpansion } from "./NarrativeToolRow";

interface ActiveToolRowProps {
  toolCall: ToolCall;
  /** Transcript-owned open state, so a shell's open output survives its completion. */
  expansion?: RowExpansion;
}

/**
 * Renders a lone running call as a live row: a spinner, a present-tense verb
 * such as "Reading files", and a ticking clock.
 */
export function ActiveToolRow({ toolCall, expansion }: ActiveToolRowProps) {
  if (isBrowserNarrativeCall(toolCall)) {
    return <BrowserActivitySummary calls={[toolCall]} active />;
  }

  if (isShellTool(toolCall.toolName)) return <ShellToolCallRow toolCall={toolCall} expansion={expansion} />;

  if (toolCall.toolName === "Approval review") {
    return <NarrativeToolRow icon={DEFAULT_ICON} label="Reviewing" running />;
  }

  const canonicalName = resolveToolName(toolCall.toolName);
  const label = TOOL_PHASE_LABELS[canonicalName] ?? toolDisplayLabel(toolCall.toolName);
  const detail = extractToolInputDetail(toolCall);
  return (
    <NarrativeToolRow icon={TOOL_ICONS[canonicalName] ?? DEFAULT_ICON} label={label} running>
      {detail ? <NarrativeToolRowDetail kind="file">{detail}</NarrativeToolRowDetail> : null}
      <ToolClock startedAt={toolCall.startedAt} />
    </NarrativeToolRow>
  );
}
