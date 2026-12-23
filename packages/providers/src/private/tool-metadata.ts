import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import { legacyToolKind } from "@mcode/contracts/compat/tool-kind";
import type { ToolKind, ToolSubject } from "@mcode/contracts/models/tool-kind";

/** Extracts the subject shared by providers' native tool inputs. */
export function toolSubject(kind: ToolKind, input: Record<string, unknown>): ToolSubject {
  if (["read", "list", "edit", "write"].includes(kind)) {
    return pathSubject(input);
  }
  if (["search", "web-search"].includes(kind)) {
    const pattern = [input.pattern, input.query, input.searchTerm].find(value => typeof value === "string");
    return typeof pattern === "string" ? { pattern } : {};
  }
  if (kind === "shell") return typeof input.command === "string" ? { command: input.command } : {};
  if (["web-fetch", "browser"].includes(kind)) return typeof input.url === "string" ? { url: input.url } : {};
  if (kind === "subagent") return typeof input.description === "string" ? { description: input.description } : {};
  return {};
}

function pathSubject(input: Record<string, unknown>): ToolSubject {
  const inputPaths = Array.isArray(input.paths) ? input.paths : [];
  const paths = [input.file_path, input.filePath, input.path, ...inputPaths]
    .filter((path): path is string => typeof path === "string");
  const changes = Array.isArray(input.changes) ? input.changes : [];
  for (const change of changes) {
    if (typeof change === "object" && change !== null && "path" in change && typeof change.path === "string") paths.push(change.path);
  }
  return paths.length ? { paths: [...new Set(paths)].slice(0, 256) } : {};
}

/** Adds provider-neutral metadata at each adapter's output boundary. */
export function withToolMetadata(event: AgentEvent): AgentEvent {
  if (event.type !== "toolUse" && event.type !== "toolProgress" && event.type !== "hookStarted") return event;
  // A stop or session hook runs without a tool, so it has no tool kind to claim.
  if (event.type === "hookStarted" && !event.toolName) return event;
  const kind = event.kind ?? legacyToolKind(event.toolName ?? "");
  const input = event.type === "toolUse" ? event.toolInput : {};
  return { ...event, kind, subject: event.subject ?? toolSubject(kind, input) };
}
