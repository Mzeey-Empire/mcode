import type { SubagentRosterEntry } from "@mcode/contracts/models/subagent-roster";
import { formatReasoningLabel, resolveModelDisplayLabel } from "@/lib/format-model-label";

function runParts(entry: Pick<SubagentRosterEntry, "model" | "reasoningEffort">): string[] {
  return [
    entry.model && resolveModelDisplayLabel(entry.model),
    entry.reasoningEffort && formatReasoningLabel(entry.reasoningEffort),
  ].filter((part): part is string => Boolean(part));
}

/** The entry's model and effort labeled the way the composer labels them, leaving out what was not reported. */
export function subagentRunLabel(entry: Pick<SubagentRosterEntry, "model" | "reasoningEffort">): string {
  return runParts(entry).join(" ");
}

/** The same labels set apart by a dot, as the preview card reads them; empty when neither was reported. */
export function subagentRunSummary(entry: Pick<SubagentRosterEntry, "model" | "reasoningEffort">): string {
  return runParts(entry).join(" · ");
}

/** The entry's agent, model, and effort labeled the way the composer labels them, leaving out what was not reported. */
export function subagentKind(entry: Pick<SubagentRosterEntry, "subagentType" | "model" | "reasoningEffort">): string {
  return [entry.subagentType, subagentRunLabel(entry)].filter(Boolean).join(" · ");
}
