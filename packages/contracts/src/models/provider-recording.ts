import { z } from "zod";
import { CreateAndSendSchema, WS_METHODS } from "../ws/methods.js";
import { lazySchema } from "../utils/lazySchema.js";
import { ProviderIdSchema } from "./settings.js";

const position = { seq: z.number().int().nonnegative(), t: z.number().nonnegative() };

/** Identifies a utility request independently of the provider that answers it. */
export const RecordedCompletionContextSchema = lazySchema(() => z.object({
  purpose: z.enum(["title", "recap", "commit-message", "pr-draft", "completion"]),
  threadId: z.string().optional(),
}));

/** The resolved utility provider, model and returned prose. */
export const RecordedCompletionResultSchema = lazySchema(() => z.object({
  provider: ProviderIdSchema, model: z.string(), text: z.string(),
}));

/** Utility request identity retained in a recording. */
export type RecordedCompletionContext = z.infer<ReturnType<typeof RecordedCompletionContextSchema>>;
/** Utility response retained in a recording. */
export type RecordedCompletionResult = z.infer<ReturnType<typeof RecordedCompletionResultSchema>>;

/** Header of a local provider wire recording. Incomplete recordings cannot be played. */
export const ProviderRecordingHeaderSchema = lazySchema(() => z.object({
  v: z.literal(1), id: z.string(), appRevision: z.string(), wallStart: z.string(),
  complete: z.boolean(), rootThread: z.string(), projectRoot: z.string(),
  recorder: z.object({ profile: z.literal("auth-only-v1"), scenario: z.string() }).optional(),
  providers: z.array(z.object({ id: z.enum(["claude", "codex"]), cliVersion: z.string(), sdkVersion: z.string() })),
}));

/** Wire, MCP and client-action records. Process arguments and environments are never persisted. */
export const ProviderRecordingEntrySchema = lazySchema(() => z.union([
  z.object({ ...position, kind: z.literal("completion"), ordinal: z.number().int().nonnegative(),
    context: z.lazy(RecordedCompletionContextSchema), result: z.lazy(RecordedCompletionResultSchema) }),
  z.object({ ...position, kind: z.literal("spawn"), lane: z.string(), provider: z.enum(["claude", "codex"]),
    purpose: z.enum(["session", "completion", "models"]), thread: z.string().optional(), taskId: z.string().optional(), argvShape: z.array(z.string()) }),
  z.object({ ...position, kind: z.enum(["in", "out"]), lane: z.string(), line: z.string() }),
  z.object({ ...position, kind: z.literal("err"), lane: z.string(), chunk: z.string() }),
  z.object({ ...position, kind: z.literal("exit"), lane: z.string(), code: z.number().nullable(), signal: z.string().nullable() }),
  z.object({ ...position, kind: z.literal("mcp"), tEnd: z.number().nonnegative(), lane: z.string(),
    tool: z.string(), callId: z.string(), args: z.record(z.string(), z.unknown()),
    resultIds: z.object({ taskId: z.string().optional(), threadId: z.string().optional() }) }),
  z.object({ ...position, kind: z.literal("probe"), provider: z.enum(["claude", "codex"]),
    probe: z.enum(["version", "auth", "usage", "models"]), result: z.unknown() }),
  z.object({ ...position, kind: z.literal("action"), action: z.literal("create-and-send"),
    thread: z.string(), params: z.lazy(CreateAndSendSchema) }),
  z.object({ ...position, kind: z.literal("action"), action: z.literal("approval"),
    thread: z.string(), toolCallId: z.string(), params: z.lazy(() => WS_METHODS()["approval.respond"].params) }),
]));

/** Validated provider recording header. */
export type ProviderRecordingHeader = z.infer<ReturnType<typeof ProviderRecordingHeaderSchema>>;
/** One globally ordered entry in a provider recording. */
export type ProviderRecordingEntry = z.infer<ReturnType<typeof ProviderRecordingEntrySchema>>;
