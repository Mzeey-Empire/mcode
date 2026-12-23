import type { ToolKind } from "../models/tool-kind.js";
import { isDelegateTaskToolName, stripMcodeMcpPrefix } from "../models/subagent-roster.js";
import { isTaskListToolName } from "../models/task-list-tools.js";

const legacyKinds = new Map<string, ToolKind>([
  ["Bash", "shell"], ["PowerShell", "shell"], ["Shell", "shell"],
  ["Terminal", "shell"], ["command_execution", "shell"],
  ["Read", "read"], ["Glob", "list"], ["Grep", "search"],
  ["Edit", "edit"], ["file_change", "edit"], ["fileChange", "edit"], ["apply_patch", "edit"],
  ["Write", "write"], ["WebSearch", "web-search"], ["WebFetch", "web-fetch"],
  ["Agent", "subagent"], ["delegate_task", "subagent"], ["thread_launch", "subagent"],
  ["__McodeSubagentLifecycle", "subagent"],
  ["workspace_search", "search"], ["thread_search", "search"],
  ["worktree_list", "list"], ["thread_target_list", "list"], ["thread_get", "read"],
  ["EnterPlanMode", "plan"], ["ExitPlanMode", "plan"], ["Approval review", "approval-review"],
]);

/** Classifies historical tool names using the renderer's existing aliases. */
export function legacyToolKind(toolName: string): ToolKind {
  const name = stripMcodeMcpPrefix(toolName);
  if (isTaskListToolName(name)) return "task-list";
  if (/(?:^|__)browser_[a-z_]+$/.test(name)) return "browser";
  const kind = legacyKinds.get(name);
  if (kind) return kind;
  if (toolName.startsWith("mcp__") || toolName.startsWith("mcp:")) return "mcp";
  return "other";
}

/** Uses an explicit classification when present, including an explicit other kind. */
export function toolKindOf(tool: { kind?: ToolKind; toolName: string }): ToolKind {
  return tool.kind ?? legacyToolKind(tool.toolName);
}

/** Mcode tools that share the subagent kind but start no sub-agent: a thread launch and Codex's lifecycle marker. */
const NON_LAUNCH_SUBAGENT_TOOLS = new Set(["thread_launch", "__McodeSubagentLifecycle"]);

/** True when a call starts a sub-agent: a provider-native one or an Mcode delegation. */
export function isSubagentLaunch(tool: { kind?: ToolKind; toolName: string }): boolean {
  return toolKindOf(tool) === "subagent" && !NON_LAUNCH_SUBAGENT_TOOLS.has(stripMcodeMcpPrefix(tool.toolName));
}

/** True for a provider-native sub-agent call such as Claude's Agent, as opposed to an Mcode delegation. */
export function isNativeSubagentCall(tool: { kind?: ToolKind; toolName: string }): boolean {
  return isSubagentLaunch(tool) && !isDelegateTaskToolName(tool.toolName);
}
