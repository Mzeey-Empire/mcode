import type { LucideIcon } from "lucide-react";
import type { ComponentType, SVGProps } from "react";
import {
  CircleSlash, FileText, FilePen, FolderSearch, Globe,
  ListChecks, Pencil, Search, Terminal, Wrench,
} from "lucide-react";
import { toolKindOf } from "@mcode/contracts/compat/tool-kind";
import { stripMcodeMcpPrefix } from "@mcode/contracts/models/subagent-roster";
import type { ToolKind, ToolSubject } from "@mcode/contracts/models/tool-kind";
import { StackedLayersIcon } from "@/components/ui/StackedLayersIcon";

/** Accepts both Lucide icons and plain SVG function components. */
export type IconComponent = LucideIcon | ComponentType<SVGProps<SVGSVGElement> & { size?: number }>;

export const DEFAULT_ICON: IconComponent = Wrench;

/** How one tool call reads in a row: its icon, past-tense label, and the present-tense phase while it runs. */
interface ToolPresentation {
  icon: IconComponent;
  /** The label's verb alone, for rows that name the target beside it, such as "Read" before a file. */
  verb?: string;
  label?: string;
  phase?: string;
  /**
   * Singular and plural summary templates; a kind without them counts its calls by name. The singular spells the
   * count as a word ("Ran a command"), because "ran 1 command" reads like a form field; the plural keeps its `%d`.
   */
  summary?: readonly [string, string];
}

/** The icon and wording shared by every tool of a kind, whichever provider ran it. */
const KIND_PRESENTATION: Record<ToolKind, ToolPresentation> = {
  shell: { icon: Terminal, verb: "Ran", label: "Ran command", phase: "Running a command", summary: ["Ran a command", "Ran %d commands"] },
  read: { icon: FileText, verb: "Read", label: "Read file", phase: "Reading files", summary: ["Read a file", "Read %d files"] },
  list: { icon: FolderSearch, verb: "Listed", label: "Listed directory", phase: "Searching the codebase", summary: ["Listed a directory", "Listed %d directories"] },
  search: { icon: Search, verb: "Searched", label: "Searched files", phase: "Searching the codebase", summary: ["Searched a pattern", "Searched %d patterns"] },
  edit: { icon: Pencil, verb: "Edited", label: "Edited file", phase: "Making changes", summary: ["Edited a file", "Edited %d files"] },
  write: { icon: FilePen, verb: "Created", label: "Created file", phase: "Making changes", summary: ["Created a file", "Created %d files"] },
  "web-search": { icon: Globe, verb: "Searched", label: "Searched web", phase: "Searching the web", summary: ["A web search", "%d web searches"] },
  "web-fetch": { icon: Globe, verb: "Fetched", label: "Fetched page", phase: "Fetching a page", summary: ["Fetched a page", "Fetched %d pages"] },
  browser: { icon: Globe },
  subagent: { icon: StackedLayersIcon, verb: "Delegated", label: "Delegated task" },
  "task-list": { icon: DEFAULT_ICON },
  plan: { icon: DEFAULT_ICON },
  "approval-review": { icon: DEFAULT_ICON },
  mcp: { icon: DEFAULT_ICON },
  other: { icon: DEFAULT_ICON },
};

/**
 * Mcode's own tools, which a kind cannot tell apart: several share one kind but read differently.
 * Keyed by the tool name without its MCP prefix.
 */
const MCODE_TOOL_PRESENTATION: Record<string, Partial<ToolPresentation>> = {
  browser_open: { verb: "Opened", label: "Opened page", phase: "Opening a page" },
  browser_inspect: { verb: "Inspected", label: "Inspected page", phase: "Inspecting the page" },
  browser_act: { verb: "Acted on", label: "Acted on page", phase: "Acting on the page" },
  browser_tabs: { verb: "Updated", label: "Updated Browser tabs", phase: "Updating Browser tabs" },
  browser_evaluate: { verb: "Evaluated", label: "Evaluated page", phase: "Evaluating the page" },
  delegate_task: { verb: "Delegated", label: "Delegate task", phase: "Delegating a task", summary: ["Delegated a task", "Delegated %d tasks"] },
  task_status: { icon: ListChecks, verb: "Checked", label: "Check task", phase: "Checking a task", summary: ["Checked a task", "Checked %d tasks"] },
  task_cancel: { icon: CircleSlash, verb: "Cancelled", label: "Cancel task", phase: "Cancelling a task", summary: ["Cancelled a task", "Cancelled %d tasks"] },
  workspace_search: { verb: "Searched", label: "Searched projects", phase: "Searching projects", summary: ["A project search", "%d project searches"] },
  worktree_list: { verb: "Listed", label: "Listed worktrees", phase: "Listing worktrees", summary: ["Listed worktrees once", "Listed worktrees %d times"] },
  thread_target_list: { verb: "Listed", label: "Listed targets", phase: "Listing targets", summary: ["Listed targets once", "Listed targets %d times"] },
  thread_launch: { verb: "Launched", label: "Launched thread", phase: "Launching a thread", summary: ["Launched a thread", "Launched %d threads"] },
  thread_search: { verb: "Searched", label: "Searched threads", phase: "Searching threads", summary: ["A thread search", "%d thread searches"] },
  thread_get: { verb: "Read", label: "Read thread", phase: "Reading a thread", summary: ["Read a thread", "Read %d threads"] },
  thread_send: { verb: "Sent to", label: "Sent to thread", phase: "Sending to a thread", summary: ["Sent a message", "Sent %d messages"] },
  thread_stop: { verb: "Stopped", label: "Stopped thread", phase: "Stopping a thread", summary: ["Stopped a thread", "Stopped %d threads"] },
  thread_wait: { verb: "Waited on", label: "Waited on threads", phase: "Waiting on threads", summary: ["Waited once", "Waited %d times"] },
};

/**
 * Well-known provider tools that no kind covers, so every reader says what they did instead of the identifier the
 * provider uses. Keyed by the name after any `mcp__server__` prefix. The live row, a finished row and a fold's
 * grouped row all read this one table.
 */
const NAMED_TOOL_PRESENTATION: Record<string, Partial<ToolPresentation>> = {
  ToolSearch: { label: "Loaded tools", phase: "Loading tools", summary: ["Loaded tools", "Loaded tools %d times"] },
  Skill: { label: "Loaded a skill", phase: "Loading a skill", summary: ["Loaded a skill", "Loaded %d skills"] },
};

/** The wording a tool has of its own, which its kind's does not replace: an Mcode tool's or a well-known provider tool's. */
function ownPresentation(toolName: string): Partial<ToolPresentation> | undefined {
  return MCODE_TOOL_PRESENTATION[bareToolName(toolName)] ?? NAMED_TOOL_PRESENTATION[toolName.split("__").at(-1) ?? toolName];
}

/** A tool call as the readers see it: its typed kind, when a provider set one, and its native name. */
export interface ToolIdentity {
  kind?: ToolKind | undefined;
  toolName: string;
  subject?: ToolSubject | undefined;
}

const PATH_COUNTED_KINDS: ReadonlySet<ToolKind> = new Set(["read", "list", "edit", "write"]);

/** A file or folder summary counts each path a call names, so one Codex read command of three files reads as three. */
function summaryCount(call: ToolIdentity, kind: ToolKind | undefined): number {
  return kind && PATH_COUNTED_KINDS.has(kind) ? call.subject?.paths?.length || 1 : 1;
}

/** The tool name without Mcode's MCP prefix or a browser tool's server prefix, so Mcode's own tools read the same under every provider. */
function bareToolName(toolName: string): string {
  return toolName.match(/(?:^|__)(browser_[a-z_]+)$/)?.[1] ?? stripMcodeMcpPrefix(toolName);
}

/**
 * True for Mcode's own tools. Some share a file kind, such as thread_get with read, but name threads
 * and worktrees, so file-oriented readers must not treat their input as a path.
 */
export function isMcodeTool(toolName: string): boolean {
  return MCODE_TOOL_PRESENTATION[bareToolName(toolName)] !== undefined;
}

/** Icon for a tool kind, or for the "tool" a run of mixed kinds reads as. */
export function toolKindIcon(kind: ToolKind | "tool"): IconComponent {
  return kind === "tool" ? DEFAULT_ICON : KIND_PRESENTATION[kind].icon;
}

/**
 * The row wording and icon of a tool call: its kind's. An Mcode tool with its own wording replaces the
 * kind's, so a thread listing does not read as a codebase search while it runs.
 */
export function toolPresentation(tool: ToolIdentity): ToolPresentation & { label: string } {
  const name = bareToolName(tool.toolName);
  const base = KIND_PRESENTATION[toolKindOf(tool)];
  const own = ownPresentation(tool.toolName);
  const merged = own ? { icon: base.icon, ...own } : base;
  return { ...merged, label: merged.label ?? name };
}

/**
 * Generate a summary string from a group of tool calls.
 * Example: "Read 3 files, 1 search"
 */
export function buildToolSummaryText(calls: readonly ToolIdentity[]): string {
  const counts = new Map<string, { count: number; template?: readonly [string, string]; name: string }>();
  for (const call of calls) {
    const name = bareToolName(call.toolName);
    const { summary } = toolPresentation(call);
    // A call with no summary wording counts under its own name, so unlike tools stay apart.
    const kind = summary && !ownPresentation(call.toolName) ? toolKindOf(call) : undefined;
    const key = kind ?? name;
    const entry = counts.get(key) ?? { count: 0, template: summary, name };
    entry.count += summaryCount(call, kind);
    counts.set(key, entry);
  }
  const parts = [...counts.values()].map(({ count, template, name }) => template
    ? template[count === 1 ? 0 : 1].replace("%d", String(count))
    : count === 1 ? `One ${name} call` : `${count} ${name} calls`);
  // "Read 2 files, searched a pattern": only the first part opens the sentence.
  return parts.map((part, index) => (index === 0 ? part : part.charAt(0).toLowerCase() + part.slice(1))).join(", ");
}
