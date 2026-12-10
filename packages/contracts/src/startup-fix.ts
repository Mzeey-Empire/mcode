import { z } from "zod";
import { WorkspaceEnvironmentActionIdSchema } from "./models/workspace-environment.js";
import { lazySchema } from "./utils/lazySchema.js";

/** Failed startup action identified by its immutable attempt or run. */
export const StartupFixTargetSchema = lazySchema(() => z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("setup"), actionId: WorkspaceEnvironmentActionIdSchema, attemptId: z.string().min(1).max(256) }).strict(),
  z.object({ kind: z.literal("action"), actionId: WorkspaceEnvironmentActionIdSchema, runId: z.string().min(1).max(256) }).strict(),
]));
/** Durable outcome of the first fix turn. */
export const StartupFixStateSchema = z.enum(["running", "completed", "failed", "stopped"]);
/** Relationship between an ordinary fix thread and its original thread. */
export const StartupFixSchema = lazySchema(() => z.object({
  fixId: z.string().uuid(),
  parentThreadId: z.string(),
  fixThreadId: z.string().nullable(),
  target: StartupFixTargetSchema(),
  state: StartupFixStateSchema,
  stopCause: z.enum(["user", "continued", "thread-deleted"]).nullable(),
  followUp: z.enum(["pending", "done"]).nullable(),
  createdAt: z.string().datetime(),
  endedAt: z.string().datetime().nullable(),
  revision: z.number().int(),
}).strict());
/** Relationship between an ordinary fix thread and its original thread. */
export type StartupFix = z.infer<ReturnType<typeof StartupFixSchema>>;
/** Start a repair using the server's current failed setup or action note. */
export const StartupFixStartInputSchema = lazySchema(() => z.object({
  threadId: z.string().min(1).max(256),
  clientRequestId: z.string().uuid(),
  target: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("setup") }).strict(),
    z.object({ kind: z.literal("action"), messageId: z.string().min(1).max(256) }).strict(),
  ]),
}).strict());
/** Start a repair using the server's current failed setup or action note. */
export type StartupFixStartInput = z.infer<ReturnType<typeof StartupFixStartInputSchema>>;
/** Stop the active fix belonging to the parent thread. */
export const StartupFixStopInputSchema = lazySchema(() => z.object({ threadId: z.string().min(1).max(256) }).strict());
/** Read relationships in either direction for a thread. */
export const StartupFixListInputSchema = lazySchema(() => z.object({ threadId: z.string().min(1).max(256) }).strict());
/** Recent fixes as a parent, and provenance as a fix thread. */
export const StartupFixListResultSchema = lazySchema(() => z.object({
  asParent: z.array(StartupFixSchema()).max(16),
  asFix: StartupFixSchema().nullable(),
}).strict());
/** Recent fixes as a parent, and provenance as a fix thread. */
export type StartupFixListResult = z.infer<ReturnType<typeof StartupFixListResultSchema>>;
