import { z } from "zod";
import { AgentThreadIdSchema, CanonicalAgentEventEnvelopeSchema } from "../compat/agent-model.js";
import { lazySchema } from "../utils/lazySchema.js";
import { ThreadStatusSchema } from "./enums.js";
import { ProviderIdSchema, ReasoningLevelSchema } from "./settings.js";

const ReplayDelegatedTaskSchema = /* @__PURE__ */ lazySchema(() => z.object({
  taskId: z.string(), coordinatorThreadId: AgentThreadIdSchema, childThreadId: AgentThreadIdSchema.nullable(),
  clientRequestId: z.string(), title: z.string(), prompt: z.string(), providerId: ProviderIdSchema,
  modelId: z.string(), reasoningLevel: ReasoningLevelSchema.nullable(), creatorTurnId: z.string(),
  sourceToolCallId: z.string().nullable(), sourceMessageId: z.string().nullable(),
  createdAtMs: z.number().int().safe(), endedAtMs: z.number().int().safe().nullable(),
  stateChanges: z.array(z.object({ atMs: z.number().int().safe(), state: z.enum(["pending", "running", "completed", "cancelled", "interrupted", "errored"]) }).strict()).min(1),
}).strict());

// Every schema here is a pure lazy factory so production bundles that import only the
// generation tag can drop the fixture, command and status schemas.
const ReplayThreadSchema = /* @__PURE__ */ lazySchema(() => z.object({
  id: AgentThreadIdSchema,
  parentThreadId: AgentThreadIdSchema.nullable(),
  delegationCoordinatorThreadId: AgentThreadIdSchema.nullable(),
  savedStatus: ThreadStatusSchema.optional(),
}).strict());

const ReplayEventSchema = /* @__PURE__ */ lazySchema(() => z.object({
  atMs: z.number().int().nonnegative().safe(),
  order: z.number().int().nonnegative().safe(),
  envelope: CanonicalAgentEventEnvelopeSchema,
}).strict());

/** Versioned recording of a thread family and its deterministically ordered canonical history. */
export const ReplayFixtureV1Schema = /* @__PURE__ */ lazySchema(() => z.object({
  version: z.literal(1),
  id: z.string().min(1).max(256),
  title: z.string().min(1).max(256),
  rootThreadId: AgentThreadIdSchema,
  durationMs: z.number().int().nonnegative().safe(),
  threads: z.array(ReplayThreadSchema()).min(1),
  events: z.array(ReplayEventSchema()),
  delegatedTasks: z.array(ReplayDelegatedTaskSchema()).default([]),
}).strict().superRefine((fixture, context) => {
  const threadIds = new Set<string>();
  for (const [index, thread] of fixture.threads.entries()) {
    if (threadIds.has(thread.id)) {
      context.addIssue({ code: "custom", path: ["threads", index, "id"], message: "Duplicate thread identity" });
    }
    threadIds.add(thread.id);
  }
  if (!threadIds.has(fixture.rootThreadId)) {
    context.addIssue({ code: "custom", path: ["rootThreadId"], message: "Missing root thread" });
  }
  for (const [index, thread] of fixture.threads.entries()) {
    for (const relation of ["parentThreadId", "delegationCoordinatorThreadId"] satisfies (keyof typeof thread)[]) {
      const parentId = thread[relation];
      if (parentId !== null && !threadIds.has(parentId)) {
        context.addIssue({ code: "custom", path: ["threads", index, relation], message: "Missing related thread" });
      }
    }
  }

}).superRefine((fixture, context) => {
  const threadIds = new Set(fixture.threads.map((thread) => thread.id));
  const taskIds = new Set<string>();
  for (const [index, task] of fixture.delegatedTasks.entries()) {
    if (taskIds.has(task.taskId) || !threadIds.has(task.coordinatorThreadId)
      || (task.childThreadId !== null && !threadIds.has(task.childThreadId))
      || task.stateChanges.some((change, position) => change.atMs < (task.stateChanges[position - 1]?.atMs ?? task.createdAtMs))) {
      context.addIssue({ code: "custom", path: ["delegatedTasks", index], message: "Invalid delegated task identity, lineage or ordering" });
    }
    taskIds.add(task.taskId);
  }
}).superRefine((fixture, context) => {
  const threadIds = new Set(fixture.threads.map((thread) => thread.id));
  const eventIds = new Set<string>();
  const executionSequences = new Map<string, number>();
  let previousTime = 0;
  for (const [index, event] of fixture.events.entries()) {
    const { envelope } = event;
    if (event.order !== index) {
      context.addIssue({ code: "custom", path: ["events", index, "order"], message: "Event order must be contiguous from zero" });
    }
    if (event.atMs < previousTime || event.atMs > fixture.durationMs) {
      context.addIssue({ code: "custom", path: ["events", index, "atMs"], message: "Event time outside ordered duration" });
    }
    previousTime = event.atMs;
    if (eventIds.has(envelope.eventId)) {
      context.addIssue({ code: "custom", path: ["events", index, "envelope", "eventId"], message: "Duplicate event identity" });
    }
    eventIds.add(envelope.eventId);
    if (!threadIds.has(envelope.routing.threadId)) {
      context.addIssue({ code: "custom", path: ["events", index, "envelope", "routing", "threadId"], message: "Missing routed thread" });
    }
    const previousSequence = executionSequences.get(envelope.routing.executionId) ?? 0;
    if (envelope.acceptedSequence <= previousSequence) {
      context.addIssue({ code: "custom", path: ["events", index, "envelope", "acceptedSequence"], message: "Execution sequence must increase" });
    }
    executionSequences.set(envelope.routing.executionId, envelope.acceptedSequence);
  }
}).superRefine((fixture, context) => {
  const threadIds = new Set(fixture.threads.map((thread) => thread.id));
  function checkThreadReference(id: string | undefined, path: (string | number)[]): void {
    if (id !== undefined && !threadIds.has(id)) {
      context.addIssue({ code: "custom", path, message: "Missing related thread" });
    }
  }
  for (const [index, event] of fixture.events.entries()) {
    const payload = event.envelope.payload;
    const payloadPath = ["events", index, "envelope", "payload"];
    if (payload.type === "thread.recorded" || payload.type === "child-thread.recorded") {
      const recordField = payload.type === "thread.recorded" ? "thread" : "childThread";
      const thread = payload.type === "thread.recorded" ? payload.thread : payload.childThread;
      for (const field of ["id", "parentThreadId", "rootThreadId", "owningParentThreadId"] satisfies (keyof typeof thread)[]) {
        checkThreadReference(thread[field], [...payloadPath, recordField, field]);
      }
    }
    if (payload.type === "child-thread.recorded" || payload.type === "child-thread.bound") {
      checkThreadReference(payload.parentThreadId, [...payloadPath, "parentThreadId"]);
    }
    if (payload.type === "child-thread.bound") {
      checkThreadReference(payload.childThreadId, [...payloadPath, "childThreadId"]);
    }
  }
}));

/** Validated version-one replay fixture. */
export type ReplayFixtureV1 = z.infer<ReturnType<typeof ReplayFixtureV1Schema>>;

const replayCursor = () => z.number().int().nonnegative().safe();
const replayTime = () => z.number().nonnegative().finite();
const ReplayBoundarySchema = /* @__PURE__ */ lazySchema(() => z.object({ cursor: replayCursor(), offsetMs: replayTime() }).strict());

/** Exclusive end cursor disambiguates events that share a timestamp. */
export const ReplayLoopSchema = /* @__PURE__ */ lazySchema(() => z.object({ a: ReplayBoundarySchema(), b: ReplayBoundarySchema() }).strict()
  .refine(({ a, b }) => a.cursor < b.cursor && a.offsetMs <= b.offsetMs, "Loop A must precede B"));

/** Validated commands for the server-owned replay clock. */
export const ReplayCommandSchema = /* @__PURE__ */ lazySchema(() => z.discriminatedUnion("type", [
  z.object({ type: z.literal("play") }).strict(),
  z.object({ type: z.literal("pause") }).strict(),
  z.object({ type: z.literal("setSpeed"), speed: z.number().finite().min(0.5).max(8) }).strict(),
  z.object({ type: z.literal("seek"), offsetMs: z.number().finite() }).strict(),
  z.object({ type: z.literal("step"), direction: z.union([z.literal(1), z.literal(-1)]) }).strict(),
  z.object({ type: z.literal("restart") }).strict(),
  z.object({ type: z.literal("setLoop"), a: ReplayBoundarySchema(), b: ReplayBoundarySchema() }).strict(),
  z.object({ type: z.literal("clearLoop") }).strict(),
]));

/** Playback state shared by all clients; cursor is the number of applied event ordinals. */
export const ReplayStatusSchema = /* @__PURE__ */ lazySchema(() => z.object({
  fixtureId: z.string().min(1).max(256),
  title: z.string(),
  rootThreadId: AgentThreadIdSchema,
  threadIds: z.array(AgentThreadIdSchema).min(1),
  generation: z.number().int().positive().safe(),
  cursor: replayCursor(),
  eventCount: replayCursor(),
  offsetMs: replayTime(),
  durationMs: replayTime(),
  playing: z.boolean(),
  speed: z.number().min(0.5).max(8),
  loop: ReplayLoopSchema().nullable(),
  replayTime: z.string().datetime(),
  error: z.string().nullable(),
}).strict());

/** Generation attached to replay-owned replies and canonical progress. */
export const ReplayGenerationSchema = /* @__PURE__ */ lazySchema(() => z.object({
  fixtureId: z.string().min(1).max(256), generation: z.number().int().positive().safe(),
}).strict());

/** Validated replay control input. */
export type ReplayCommand = z.infer<ReturnType<typeof ReplayCommandSchema>>;
/** Shared playback state including the synthetic clock for child durations. */
export type ReplayStatus = z.infer<ReturnType<typeof ReplayStatusSchema>>;
/** Replay family generation used to fence stale reads. */
export type ReplayGeneration = z.infer<ReturnType<typeof ReplayGenerationSchema>>;
