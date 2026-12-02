import { z } from "zod";
import { lazySchema } from "./utils/lazySchema.js";
import { ThreadPullRequestSchema } from "./models/thread-pull-request.js";

/** Explicit URL link input shared by manual callers. */
export const ThreadPullRequestLinkParamsSchema = lazySchema(() => z.object({
  threadId: z.string().min(1).max(256), url: z.string().max(2048),
}).strict());
/** Number-scoped removal from a thread. */
export const ThreadPullRequestUnlinkParamsSchema = lazySchema(() => z.object({
  threadId: z.string().min(1).max(256), number: z.number().int().positive().safe(),
}).strict());
/** Each URL reports its own actionable outcome and collision identity. */
export const ThreadPullRequestLinkResultSchema = lazySchema(() => z.discriminatedUnion("outcome", [
  z.object({ outcome: z.enum(["linked", "alreadyLinked"]), link: ThreadPullRequestSchema() }),
  z.object({ outcome: z.literal("numberTaken"), link: ThreadPullRequestSchema() }),
  z.object({ outcome: z.enum(["invalid", "otherRepository", "unreadable"]), reason: z.string() }),
]));
/** Result of removing an explicit thread link. */
export const ThreadPullRequestUnlinkResultSchema = lazySchema(() => z.object({
  outcome: z.enum(["wasLinked", "notLinked"]),
}));
/** Public URL-link outcome. */
export type ThreadPullRequestLinkResult = z.infer<ReturnType<typeof ThreadPullRequestLinkResultSchema>>;

/** Start an opt-in watch of one of the thread's stored links. */
export const ThreadPullRequestWatchParamsSchema = lazySchema(() => ThreadPullRequestUnlinkParamsSchema().extend({
  until: z.enum(["checks", "merged"]).optional(),
}));
/** Immediate result; a satisfied or terminal PR never starts a watch. */
export const ThreadPullRequestWatchResultSchema = lazySchema(() => z.object({
  outcome: z.enum(["watching", "wasWatching", "notLinked", "merged", "closed", "until-reached"]),
}));
/** Immediate answer to a watch or unwatch request. */
export type ThreadPullRequestWatchResult = z.infer<ReturnType<typeof ThreadPullRequestWatchResultSchema>>;
