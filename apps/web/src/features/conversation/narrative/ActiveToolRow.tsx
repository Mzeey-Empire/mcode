import { toolKindOf } from "@mcode/contracts/compat/tool-kind";
import { DEFAULT_ICON, toolPresentation } from "@/components/chat/tool-renderers/constants";
import type { ToolCall } from "@/transport/types";
import { extractToolInputDetail } from "./tool-detail";
import { isUnstartedCommand } from "./extract-narrative-command";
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

  const kind = toolKindOf(toolCall);
  if (kind === "shell" || isUnstartedCommand(toolCall)) return <ShellToolCallRow toolCall={toolCall} expansion={expansion} />;

  if (kind === "approval-review") {
    return <NarrativeToolRow icon={DEFAULT_ICON} label="Reviewing" running />;
  }

  const { icon, phase, label: past } = toolPresentation(toolCall);
  const detail = extractToolInputDetail(toolCall);
  return (
    <NarrativeToolRow icon={icon} label={phase ?? past} running>
      {detail ? <NarrativeToolRowDetail kind="file">{detail}</NarrativeToolRowDetail> : null}
      <ToolClock startedAt={toolCall.startedAt} />
    </NarrativeToolRow>
  );
}
