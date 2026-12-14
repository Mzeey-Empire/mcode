import type { ApprovalSubject } from "@mcode/contracts/models/approval";
import { toolKindOf } from "@mcode/contracts/compat/tool-kind";
import type { ToolKind, ToolSubject } from "@mcode/contracts/models/tool-kind";
import { toolPresentation } from "@/components/chat/tool-renderers/constants";
import type { ToolCall } from "@/transport/types";

/** Kinds whose stored summary is the path they touched. */
const FILE_SUMMARY_KINDS: ReadonlySet<ToolKind> = new Set(["read", "edit", "write"]);

/**
 * Short label derived from the call's subject, or its tool input where the provider sent no subject
 * (path tail, pattern, command, etc.). Undefined when neither names anything worth showing.
 */
export function extractToolInputDetail(tc: ToolCall): string | undefined {
  const input = tc.toolInput;
  return subjectDetail(tc.subject)
    ?? pathTail(input.file_path)
    ?? pathTail(input.path)
    ?? pathTail(singleFile(input.files))
    ?? fileSummaryTail(tc)
    ?? quotedDetail(input.pattern)
    ?? quotedDetail(input.query)
    ?? stringDetail(input.command)
    ?? stringDetail(input.description)
    ?? Object.values(input).find(isDisplayableDetail);
}

/**
 * The full path a file tool touched, when the call carries one, so a row can show the directory
 * apart from the file name. Undefined for calls that name no file, such as a search.
 */
export function extractToolInputPath(tc: ToolCall): string | undefined {
  const input = tc.toolInput;
  return singleSubjectPath(tc.subject)
    ?? stringDetail(input.file_path) ?? stringDetail(input.path) ?? singleFile(input.files) ?? fileSummaryPath(tc);
}

/**
 * Receipt subject for a decided approval. A tool approval names the tool the
 * way its tool row does; other subjects are already plain, such as a command.
 */
export function approvalSubjectLabel(kind: ApprovalSubject["kind"], subjectLabel: string): string {
  return kind === "tool" ? toolPresentation({ toolName: subjectLabel }).label : subjectLabel;
}

/**
 * The delegated task a task_status or task_cancel call names. A live call has
 * parsed input, while a reloaded one carries only the server's JSON summary.
 */
export function delegatedTaskId(tc: ToolCall): string | undefined {
  if (typeof tc.toolInput.taskId === "string") return tc.toolInput.taskId;
  const summary = tc.toolInput._summary ?? tc.toolInput.summary;
  if (typeof summary !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(summary);
    const taskId = typeof parsed === "object" && parsed !== null && "taskId" in parsed ? parsed.taskId : undefined;
    return typeof taskId === "string" ? taskId : undefined;
  } catch {
    // The server truncates long summaries, so stored JSON can be cut off.
    return undefined;
  }
}

/** A lone path names the file a row shows; several paths belong to a merged row's list instead. */
function singleSubjectPath(subject: ToolSubject | undefined): string | undefined {
  return subject?.paths?.length === 1 ? subject.paths[0] : undefined;
}

/** Every path a call's subject names, so a merged row lists each file a Codex command read. */
export function subjectPaths(tc: ToolCall): readonly string[] | undefined {
  return tc.subject?.paths?.length ? tc.subject.paths : undefined;
}

function subjectDetail(subject: ToolSubject | undefined): string | undefined {
  return pathTail(singleSubjectPath(subject))
    ?? subjectPathTails(subject)
    ?? quotedDetail(subject?.pattern)
    ?? stringDetail(subject?.command)
    ?? stringDetail(subject?.url)
    ?? stringDetail(subject?.description);
}

/** A lone call that touched several files, such as one Codex read command, names each file. */
function subjectPathTails(subject: ToolSubject | undefined): string | undefined {
  return subject?.paths && subject.paths.length > 1 ? subject.paths.map((path) => pathTail(path)).join(", ") : undefined;
}

function pathTail(value: unknown): string | undefined {
  return typeof value === "string" ? value.split(/[/\\]/).pop() ?? value : undefined;
}

/** Codex file changes list their paths as one comma-joined string. */
function singleFile(value: unknown): string | undefined {
  return typeof value === "string" && !value.includes(", ") ? value : undefined;
}

/**
 * Persisted and recovered calls carry only the server summary, which is a path
 * for file tools. Older Codex rows stored truncated JSON instead, so skip it.
 */
function fileSummaryTail(tc: ToolCall): string | undefined {
  const path = fileSummaryPath(tc);
  return path === undefined ? undefined : pathTail(path) || undefined;
}

function fileSummaryPath(tc: ToolCall): string | undefined {
  if (!FILE_SUMMARY_KINDS.has(toolKindOf(tc))) return undefined;
  const summary = tc.toolInput._summary ?? tc.toolInput.summary;
  if (typeof summary !== "string" || summary.startsWith("{")) return undefined;
  return singleFile(summary) || undefined;
}

function quotedDetail(value: unknown): string | undefined {
  return typeof value === "string" ? `"${value}"` : undefined;
}

function stringDetail(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function isDisplayableDetail(value: unknown): value is string {
  return typeof value === "string" && value.length < 100 && value !== "{}";
}
