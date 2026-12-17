import type { ToolCall } from "@/transport/types";
import { toolKindOf } from "@mcode/contracts/compat/tool-kind";
import type { ToolKind } from "@mcode/contracts/models/tool-kind";
import { isMcodeTool, toolPresentation, type ToolIdentity } from "@/components/chat/tool-renderers/constants";
import { stripPlanFences } from "@/lib/plan-fences";
import { extractNarrativeCommand } from "./extract-narrative-command";
import { extractToolInputDetail } from "./tool-detail";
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
/** A call that has not started names its file with the bare verb, because "Editing" would say it already runs. */
const PENDING_FILE_VERBS: Partial<Record<ToolKind, string>> = { read: "Read", edit: "Edit", write: "Write" };

/** Live recovered tool calls keep only the server's input summary, which for file tools is the bare path. */
function filePath(tool: ToolCall): unknown {
  return tool.subject?.paths?.[0] ?? tool.toolInput.file_path ?? tool.toolInput.path ?? tool.toolInput._summary;
}

function fileActivity(tool: ToolCall, kind: ToolKind, verbs = FILE_ACTIVITY_VERBS): string | undefined {
  // A recovered thread_get's summary is its JSON input, not a path.
  if (isMcodeTool(tool.toolName)) return undefined;
  const verb = verbs[kind];
  const path = filePath(tool);
  if (!verb || typeof path !== "string") return undefined;
  const file = shortLabel(path.split(/[\\/]/).at(-1));
  return file ? shortLabel(`${verb} ${file}`) : undefined;
}

const SHELL_PROGRAMS = new Set(["pwsh", "powershell", "bash", "sh", "zsh", "fish", "cmd", "nu"]);
/** The flags that hand a shell its script, so the script is the meaningful part of the command. */
const SCRIPT_FLAG = /^(?:-command|-c|-lc|-ic|\/c)$/i;
const PATH_BUDGET = 40;

/** Splits off the first word, which may be quoted. */
function firstWord(text: string): { word: string; rest: string } {
  const quote = text[0] === '"' || text[0] === "'" ? text[0] : undefined;
  if (quote) {
    const close = text.indexOf(quote, 1);
    const end = close < 0 ? text.length : close;
    return { word: text.slice(1, end), rest: text.slice(end + 1).trimStart() };
  }
  const word = /^\S*/.exec(text)?.[0] ?? "";
  return { word, rest: text.slice(word.length).trimStart() };
}

/**
 * Keeps the start and the end of a long absolute path, because the file name is what the reader looks for.
 * A short path, or one already relative, is left alone.
 */
function shortenPath(path: string): string {
  if (path.length <= PATH_BUDGET) return path;
  const parts = path.split(/[\\/]/);
  const file = parts.at(-1) ?? "";
  const head = parts[0] ? `${parts[0]}/` : "/";
  // Whole trailing folders while they fit, so the end never starts mid-word.
  let tail = file;
  for (let index = parts.length - 2; index > 0; index -= 1) {
    const next = `${parts[index]}/${tail}`;
    if (head.length + 2 + next.length > PATH_BUDGET) break;
    tail = next;
  }
  return tail.length + head.length + 2 > PATH_BUDGET ? `…${path.slice(-(PATH_BUDGET - 1))}` : `${head}…/${tail}`;
}

function withShortPaths(text: string): string {
  return text.replace(/(?<![\w.~\\/-])(?:[A-Za-z]:[\\/]|\/)[^\s"'`]+/g, shortenPath);
}

/** The script a shell was asked to run, without the program path and flags that wrap it. */
function wrappedScript(args: string): string | undefined {
  let rest = args;
  while (rest) {
    const { word, rest: next } = firstWord(rest);
    if (SCRIPT_FLAG.test(word)) {
      const quote = next[0] === '"' || next[0] === "'" ? next[0] : undefined;
      const script = quote ? next.slice(1, next.endsWith(quote) && next.length > 1 ? -1 : undefined) : next;
      return script.replace(/\\"/g, '"');
    }
    rest = next;
  }
  return undefined;
}

/**
 * One short line for a command: the program's own name, not its path, and the first statement of a shell's script,
 * with long absolute paths cut in the middle. The full command stays in the step's disclosure.
 */
function commandSummary(command: string): string {
  const { word, rest } = firstWord(command.trim());
  const program = (word.split(/[\\/]/).at(-1) ?? word).replace(/\.(?:exe|cmd|bat|com)$/i, "");
  if (SHELL_PROGRAMS.has(program.toLowerCase())) {
    const script = wrappedScript(rest)?.split(/\s*(?:;|&&|\|\||\r?\n)\s*/).find((statement) => statement.trim().length > 0);
    if (script) return withShortPaths(script.trim());
  }
  const args = withShortPaths(rest);
  return args ? `${program} ${args}` : program;
}

/**
 * Live recovered calls carry only the server's `_summary`, so the fallback shares the shell row's extraction.
 */
function shellSummary(tool: ToolCall): string | undefined {
  const command = extractNarrativeCommand(tool);
  return command.trim() ? shortLabel(commandSummary(command)) : undefined;
}

function shellActivity(tool: ToolCall): string {
  const summary = shellSummary(tool);
  return shortLabel(summary && `Running ${summary}`) ?? "Running command";
}

function shellActivityWithReasoning(tool: ToolCall, thoughts: readonly ThoughtSegment[]): string {
  const summary = thoughts.filter(isReasoningSegment).at(-1);
  if (summary && tool.startedAt !== undefined && summary.startedAt > tool.startedAt) {
    const title = shortLabel(reasoningSummaryTitle(summary.text));
    if (title) return title;
  }
  return shellActivity(tool);
}

/** The kind's present-tense phase, or the tool's own name when it has none, so a running tool is never anonymous. */
function toolPhase(tool: ToolCall): string {
  const presentation = toolPresentation(tool);
  if (presentation.phase) return presentation.phase;
  // Without a verb the label is just the tool's name.
  return (!presentation.verb && shortLabel(`Running ${presentation.label}`)) || "Working";
}

/** Status line label for one running tool call. */
export function toolActivityLabel(tool: ToolCall, thoughts: readonly ThoughtSegment[] = []): string {
  if (tool.status === "queued") return "Command queued";
  if (tool.status === "waiting") return "Waiting for approval";
  if (tool.status === "denied") return "Command denied";
  return stepActivityLabel(tool, thoughts);
}

/** What a call does, in the live row's words. */
function stepActivityLabel(tool: ToolCall, thoughts: readonly ThoughtSegment[] = []): string {
  const description = shortLabel(tool.toolInput.description);
  if (description) return description;
  const kind = toolKindOf(tool);
  if (kind === "shell") return shellActivityWithReasoning(tool, thoughts);
  return fileActivity(tool, kind) ?? toolPhase(tool);
}

/**
 * What a call that waits for approval would do, without the "Running" or "Editing" of a step under way. A row
 * that says both "Waiting" and "Running" contradicts itself. Undefined when nothing can name the step.
 */
export function pendingStepLabel(tool: ToolCall): string | undefined {
  const description = shortLabel(tool.toolInput.description);
  const kind = toolKindOf(tool);
  const step = description ?? (kind === "shell" ? shellSummary(tool) : fileActivity(tool, kind, PENDING_FILE_VERBS) ?? shortLabel(toolDisplayName(tool)));
  return step && endAtWord(step, PENDING_STEP_LIMIT);
}

/**
 * What a finished call did, for the live row while the model thinks again: the step's own label and object, such
 * as "Read replay-approval.txt". Quick tools settle between the status line's frames, so this is the only place
 * the reader sees them name themselves.
 */
export function finishedStepLabel(tool: ToolCall): string | undefined {
  const { verb, label } = toolPresentation(tool);
  // A call with no verb of its own has nothing a detail could complete, so it keeps its bare name.
  if (!verb) return shortLabel(label);
  const detail = toolKindOf(tool) === "shell" ? commandSummary(extractNarrativeCommand(tool).trim()) : extractToolInputDetail(tool);
  return shortLabel(detail ? `${verb} ${detail}` : label);
}

const NAMED_TOOL_LIMIT = 3;
/** Long enough for a command's program and its first flags, short enough that the row's count stays beside it. */
const PENDING_STEP_LIMIT = 56;

/** Cuts at a word and says so with an ellipsis, because the row's edge fade would cut mid-word and say nothing. */
function endAtWord(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const room = text.slice(0, limit + 1);
  const space = room.lastIndexOf(" ");
  // A single long word has no earlier break worth keeping.
  return `${(space > limit / 2 ? room.slice(0, space) : text.slice(0, limit)).trimEnd()} …`;
}

/**
 * The tool as the model named it, without the MCP server prefix, so a list of tools stays short.
 * Snake case reads as words, so Codex item types such as command_execution do not show as identifiers.
 */
function toolDisplayName(tool: ToolCall): string {
  return (tool.toolName.split("__").at(-1) || tool.toolName).replace(/_/g, " ");
}

/** Names the distinct running tools, such as "Running Bash, ToolSearch"; the rest collapse into a count. */
function namedToolsLabel(names: readonly string[]): string {
  const extra = names.length - NAMED_TOOL_LIMIT;
  return shortLabel(`Running ${names.slice(0, NAMED_TOOL_LIMIT).join(", ")}${extra > 0 ? ` +${extra}` : ""}`) ?? "Working";
}

/** One live sentence for simultaneous calls instead of several live rows. */
export function runningActivityLabel(tools: readonly ToolCall[], thoughts: readonly ThoughtSegment[] = []): string {
  if (tools.length > 1) {
    const names = [...new Set(tools.map(toolDisplayName))];
    // Copies of one tool have nothing to tell apart, so they keep a count.
    if (names.length > 1) return namedToolsLabel(names);
    return `Running ${tools.length} ${tools.every((tool) => toolKindOf(tool) === "shell") ? "commands" : "tools"} at once`;
  }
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
