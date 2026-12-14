import { z } from "zod";
import { lazySchema } from "../utils/lazySchema.js";

/** Provider-neutral action performed by a tool call. */
export const ToolKindSchema = z.enum([
  "shell", "read", "list", "search", "edit", "write", "web-search", "web-fetch",
  "browser", "subagent", "task-list", "plan", "approval-review", "mcp", "other",
]);

/** Provider-neutral tool action. */
export type ToolKind = z.infer<typeof ToolKindSchema>;

/** Structured subject of a tool action, independent of its native input. */
export const ToolSubjectSchema = lazySchema(() => z.object({
  paths: z.array(z.string()).max(256).optional(),
  pattern: z.string().optional(),
  command: z.string().optional(),
  url: z.string().optional(),
  description: z.string().optional(),
}).strict());

/** Structured subject of a tool action. */
export type ToolSubject = z.infer<ReturnType<typeof ToolSubjectSchema>>;
