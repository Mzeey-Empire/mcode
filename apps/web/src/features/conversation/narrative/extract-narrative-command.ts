import { toolKindOf } from "@mcode/contracts/compat/tool-kind";
import type { ToolCall } from "@/transport/types";

function subjectCommand(toolCall: ToolCall): string | undefined {
  const command = toolCall.subject?.command;
  return command !== undefined && command.trim().length > 0 ? command : undefined;
}

function directCommand(toolCall: ToolCall): string | undefined {
  const command = toolCall.toolInput.command;
  return typeof command === "string" && command.trim().length > 0
    ? command
    : undefined;
}

function commandFromJson(summary: string): string | undefined {
  if (!summary.startsWith("{")) return undefined;

  try {
    const parsed: unknown = JSON.parse(summary);
    if (
      parsed !== null
      && typeof parsed === "object"
      && "command" in parsed
      && typeof parsed.command === "string"
    ) {
      return parsed.command;
    }
  } catch {
    // Older persisted summaries can end in the middle of JSON.
  }

  return undefined;
}

function commandFromLegacySummary(summary: string): string | undefined {
  const prefix = '{"command":"';
  if (!summary.startsWith(prefix)) return undefined;

  const escapedCommand = summary.slice(prefix.length).replace(/"}$/, "");
  const escapedSlash = "\u0000";
  return escapedCommand
    .replace(/\\\\/g, escapedSlash)
    .replace(/\\"/g, '"')
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\\//g, "/")
    .split(escapedSlash)
    .join("\\");
}

function summaryText(toolCall: ToolCall): string | undefined {
  const summary = toolCall.toolInput._summary ?? toolCall.toolInput.summary;
  return typeof summary === "string" ? summary : undefined;
}

function structuredCommand(toolCall: ToolCall): string | undefined {
  const summary = summaryText(toolCall)?.trim();
  return subjectCommand(toolCall)
    ?? directCommand(toolCall)
    ?? (summary === undefined ? undefined : commandFromJson(summary) ?? commandFromLegacySummary(summary));
}

/**
 * Extracts the command text from a live or persisted shell tool call. The subject comes first: it keeps the
 * whole command where a persisted input holds only a truncated summary.
 */
export function extractNarrativeCommand(toolCall: ToolCall): string {
  return structuredCommand(toolCall) ?? summaryText(toolCall) ?? "";
}

const RECLASSIFIED_COMMAND_KINDS = new Set(["read", "list", "search"]);

/**
 * A command that has not run: denied, or waiting for approval or a queue slot. A Codex command classified as
 * a read, list or search still needs the shell row then, the only row that names those states. Other kinds
 * keep their own row even when their input has a command field.
 */
export function isUnstartedCommand(toolCall: ToolCall): boolean {
  const unstarted = toolCall.status === "denied"
    || (!toolCall.isComplete && (toolCall.status === "queued" || toolCall.status === "waiting"));
  return unstarted && RECLASSIFIED_COMMAND_KINDS.has(toolKindOf(toolCall)) && structuredCommand(toolCall) !== undefined;
}
