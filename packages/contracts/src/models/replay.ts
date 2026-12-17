import { z } from "zod";
import { AgentThreadIdSchema } from "../compat/agent-model.js";
import { lazySchema } from "../utils/lazySchema.js";

const replayCursor = () => z.number().int().nonnegative().safe();
const replayTime = () => z.number().nonnegative().finite();
const ReplayBoundarySchema = /* @__PURE__ */ lazySchema(() => z.object({ cursor: replayCursor(), offsetMs: replayTime() }).strict());

/** Id of the workspace a --replay server creates at startup to hold played recordings. Development builds only use it. */
export const REPLAY_WORKSPACE_ID = "dev:recorded-replays";

/** Exclusive end cursor disambiguates events that share a timestamp. */
export const ReplayLoopSchema = /* @__PURE__ */ lazySchema(() => z.object({ a: ReplayBoundarySchema(), b: ReplayBoundarySchema() }).strict()
  .refine(({ a, b }) => a.cursor < b.cursor && a.offsetMs <= b.offsetMs, "Loop A must precede B"));

/** Validated commands for recording playback. */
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

/** Playback state shared by all clients; cursor is the number of committed canonical events. */
export const ReplayStatusSchema = /* @__PURE__ */ lazySchema(() => z.object({
  fixtureId: z.string().min(1).max(256),
  title: z.string(),
  rootThreadId: AgentThreadIdSchema,
  threadIds: z.array(AgentThreadIdSchema),
  generation: z.number().int().positive().safe(),
  cursor: replayCursor(),
  eventCount: replayCursor(),
  offsetMs: replayTime(),
  durationMs: replayTime(),
  playing: z.boolean(),
  speed: z.number().min(0.5).max(8),
  loop: ReplayLoopSchema().nullable(),
  error: z.string().nullable(),
  /** Why playback stopped when the server can say. Absent for a failure whose cause playback does not know. */
  errorCause: z.enum(["diverged"]).optional(),
}).strict());

/** Why playback stopped. "diverged": the input the provider sent no longer matches what the recording holds. */
export type ReplayErrorCause = NonNullable<z.infer<ReturnType<typeof ReplayStatusSchema>>["errorCause"]>;

/** Generation attached to replay-owned replies and canonical progress. */
export const ReplayGenerationSchema = /* @__PURE__ */ lazySchema(() => z.object({
  fixtureId: z.string().min(1).max(256), generation: z.number().int().positive().safe(),
}).strict());

/** Validated replay control input. */
export type ReplayCommand = z.infer<ReturnType<typeof ReplayCommandSchema>>;
/** Recording position and transport state shared by clients. */
export type ReplayStatus = z.infer<ReturnType<typeof ReplayStatusSchema>>;
/** Replay family generation used to fence stale reads. */
export type ReplayGeneration = z.infer<ReturnType<typeof ReplayGenerationSchema>>;
