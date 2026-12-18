import type { ToolCall } from "@/transport/types";
import { toolKindOf } from "@mcode/contracts/compat/tool-kind";
import type { ToolKind } from "@mcode/contracts/models/tool-kind";
import { isMcodeTool, toolPresentation, type ToolIdentity } from "@/components/chat/tool-renderers/constants";
import { stripPlanFences } from "@/lib/plan-fences";
import { extractNarrativeCommand } from "./extract-narrative-command";
import { isReasoningSegment } from "./narrative-thought-classification";
import type { ThoughtSegment } from "./types";

const LABEL_LIMIT = 120;

/** The title shown beside a reasoning segment's elapsed time. */
export function reasoningSummaryTitle(text: string): string {
  const firstLine = text.split("\n").find((line) => line.trim().length > 0) ?? "";
  const unmarked = firstLine.trim().replace(/^(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)+/, "");
  return unmarked.replace(/^(\*\*|__|\*|_)(.+)\1$/, "$2").trim();
}

function shortLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.slice(0, 1024).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  // The status line fades overflow, so a hard cut reads cleaner than an ellipsis.
  return text.slice(0, LABEL_LIMIT);
}

/** A hidden plan's headings must not surface as the live label; the cheap check skips the scan for ordinary prose. */
function withoutHiddenPlan(text: string): string {
  return text.includes("plan") ? stripPlanFences(text, true) : text;
}

function openNarrationSegment(segments: readonly ThoughtSegment[]): ThoughtSegment | undefined {
  const current = segments.at(-1);
  // Reasoning headings are the model's private planning, not what the agent says it is doing.
  return current && current.endedAt === undefined && !isReasoningSegment(current) ? current : undefined;
}

/** Extracts a complete Markdown heading from the current open narration segment. */
export function currentActivityHeading(segments: readonly ThoughtSegment[]): string | undefined {
  const current = openNarrationSegment(segments);
  if (!current) return undefined;
  const text = withoutHiddenPlan(current.text);
  // Bound work on long streams and exclude a cut-off first line.
  const tail = text.slice(-4096);
  const lines = tail.split("\n");
  if (text.length > tail.length) lines.shift();
  let heading: string | undefined;
  for (const [index, line] of lines.entries()) {
    const bold = line.match(/^\s*\*\*([^*]+)\*\*\s*$/);
    const markdown = index < lines.length - 1 ? line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/) : null;
    const candidate = shortLabel(bold?.[1] ?? markdown?.[1]);
    if (candidate) heading = candidate;
  }
  return heading;
}

const FILE_ACTIVITY_VERBS: Partial<Record<ToolKind, string>> = { read: "Reading", edit: "Editing", write: "Writing" };

/** Live recovered tool calls keep only the server's input summary, which for file tools is the bare path. */
function filePath(tool: ToolCall): unknown {
  return tool.subject?.paths?.[0] ?? tool.toolInput.file_path ?? tool.toolInput.path ?? tool.toolInput._summary;
}

function fileActivity(tool: ToolCall, kind: ToolKind): string | undefined {
  // A recovered thread_get's summary is its JSON input, not a path.
  if (isMcodeTool(tool.toolName)) return undefined;
  const verb = FILE_ACTIVITY_VERBS[kind];
  const path = filePath(tool);
  if (!verb || typeof path !== "string") return undefined;
  const file = shortLabel(path.split(/[\\/]/).at(-1));
  return file ? shortLabel(`${verb} ${file}`) : undefined;
}

/**
 * Live recovered calls carry only the server's `_summary`, so the fallback shares the shell row's extraction.
 */
function shellActivity(tool: ToolCall): string {
  const command = shortLabel(extractNarrativeCommand(tool));
  return shortLabel(command && `Running ${command}`) ?? "Running command";
}

function shellActivityWithReasoning(tool: ToolCall, thoughts: readonly ThoughtSegment[]): string {
  const summary = thoughts.filter(isReasoningSegment).at(-1);
  if (summary && tool.startedAt !== undefined && summary.startedAt > tool.startedAt) {
    const title = shortLabel(reasoningSummaryTitle(summary.text));
    if (title) return title;
  }
  return shellActivity(tool);
}

/** Status line label for one running tool call. */
export function toolActivityLabel(tool: ToolCall, thoughts: readonly ThoughtSegment[] = []): string {
  if (tool.status === "queued") return "Command queued";
  if (tool.status === "waiting") return "Waiting for approval";
  if (tool.status === "denied") return "Command denied";
  const description = shortLabel(tool.toolInput.description);
  if (description) return description;
  const kind = toolKindOf(tool);
  if (kind === "shell") return shellActivityWithReasoning(tool, thoughts);
  return fileActivity(tool, kind)
    ?? toolPresentation(tool).phase
    ?? "Working";
}

/** One live sentence for simultaneous calls instead of several live rows. */
export function runningActivityLabel(tools: readonly ToolCall[], thoughts: readonly ThoughtSegment[] = []): string {
  if (tools.length > 1) return `Running ${tools.length} ${tools.every((tool) => toolKindOf(tool) === "shell") ? "commands" : "tools"} at once`;
  return tools[0] ? toolActivityLabel(tools[0], thoughts) : "Working";
}

/** The one tool every call in the live sentence is, so the status shows that tool's own icon; absent when they differ. */
export function runningActivityTool(tools: readonly ToolCall[]): ToolIdentity | undefined {
  const first = tools[0];
  if (!first) return undefined;
  const kind = toolKindOf(first);
  return tools.every((tool) => tool.toolName === first.toolName && toolKindOf(tool) === kind)
    ? { kind, toolName: first.toolName }
    : undefined;
}

/** Tool kind shared by the calls described by the live sentence, or "tool" when they differ. */
export function runningActivityKind(tools: readonly ToolCall[]): ToolKind | "tool" {
  const first = tools[0];
  if (!first) return "tool";
  const kind = toolKindOf(first);
  return tools.every((tool) => toolKindOf(tool) === kind) ? kind : "tool";
}
