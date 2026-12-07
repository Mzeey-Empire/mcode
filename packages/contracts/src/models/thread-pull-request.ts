import { z } from "zod";
import { lazySchema } from "../utils/lazySchema.js";
/** Why a PR watch stopped, retained with its final wake. */
export const PullRequestWatchEndReasonSchema = z.enum([
  "merged", "closed", "unwatched", "thread-closed", "until-reached", "no-checks",
  "checks-stalled", "comment-only-limit", "read-failures",
]);
/** Terminal or cancellation reason for one PR watch instance. */
export type PullRequestWatchEndReason = z.infer<typeof PullRequestWatchEndReasonSchema>;

/** GitHub `owner/name` of a pull request's base repository. */
export const PullRequestRepositorySchema = z.string().max(201).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);

/**
 * The pull request a new thread starts from. It names its repository because a number alone cannot say which
 * repository's pull request to fetch and link.
 */
export const PullRequestPickSchema = lazySchema(() => z.object({
  repository: PullRequestRepositorySchema,
  number: z.number().int().positive(),
}).strict());
/** The pull request a new thread starts from. */
export type PullRequestPick = z.infer<ReturnType<typeof PullRequestPickSchema>>;

/**
 * Origin of an explicit thread link. `imported` marks a link a later release converts from an older build's
 * record; this build must already read it, because builds share the database.
 */
export const ThreadPullRequestSourceSchema = z.enum(["created", "review", "agent", "manual", "shell", "imported"]);
/** Origin recorded on an explicit link. */
export type ThreadPullRequestSource = z.infer<typeof ThreadPullRequestSourceSchema>;

/** Normalized lifecycle of a linked PR; `unresolved` is a link whose GitHub reads are failing. */
export const ThreadPullRequestStateSchema = z.enum(["open", "draft", "merged", "closed", "unresolved"]);
/** Lifecycle shown for a linked pull request. */
export type ThreadPullRequestState = z.infer<typeof ThreadPullRequestStateSchema>;

const threadPullRequestSchema = lazySchema(() => z.object({
  number: z.number().int().positive(),
  state: ThreadPullRequestStateSchema,
  title: z.string().max(512).nullable(),
  url: z.string().url(),
  repository: z.string(),
  source: ThreadPullRequestSourceSchema,
  linkedAt: z.string().nullable().optional(),
  headRepository: z.string().nullable().optional(),
  headBranch: z.string().nullable().optional(),
  baseBranch: z.string().nullable().optional(),
  linkVersion: z.string(),
  watch: z.object({
    until: z.enum(["checks", "merged"]),
    startedAt: z.string(),
    endedReason: PullRequestWatchEndReasonSchema.nullable(),
    terminalNoticePending: z.boolean(),
  }).nullable().optional(),
}).strict());
/** Stored pull-request link exposed to clients; always names its repository, URL, source and link version. */
export type ThreadPullRequest = z.infer<ReturnType<typeof threadPullRequestSchema>>;

const pullRequestObservationSchema = lazySchema(() => z.object({
  number: z.number().int().positive(),
  state: ThreadPullRequestStateSchema,
  title: z.string().max(512).nullable(),
  url: z.string().url(),
  headRepository: z.string().nullable().optional(),
  headBranch: z.string().nullable().optional(),
  baseBranch: z.string().nullable().optional(),
}).strict());
/**
 * What one GitHub read says about a pull request. It is not a stored link: the server merges it into the link
 * that already holds the repository, source and link version, or into the identity a new link takes from the URL.
 */
export type PullRequestObservation = z.infer<ReturnType<typeof pullRequestObservationSchema>>;

/** Validate a GitHub observation of a pull request for the link write path. */
export const PullRequestObservationSchema: () => z.ZodType<PullRequestObservation> = pullRequestObservationSchema;

/** Current watch and pending terminal-delivery state shown on a link. */
export type ThreadPullRequestWatch = NonNullable<ThreadPullRequest["watch"]>;

/** Validate a linked pull request for transport. */
export const ThreadPullRequestSchema: () => z.ZodType<ThreadPullRequest> = threadPullRequestSchema;

const STATE_RANK: Record<ThreadPullRequestState, number> = {
  open: 0, draft: 1, unresolved: 2, merged: 3, closed: 4,
};

/** Order by attention, then newest PR number, without mutating the input. */
export function rankPullRequests(prs: readonly ThreadPullRequest[]): ThreadPullRequest[] {
  return [...prs].sort((a, b) => STATE_RANK[a.state] - STATE_RANK[b.state] || b.number - a.number);
}

/** Links that prevent settlement; closed links settle only alongside a merged link. */
export function blockingPullRequests(prs: readonly ThreadPullRequest[]): ThreadPullRequest[] {
  const hasMerged = prs.some((pr) => pr.state === "merged");
  return prs.filter((pr) => pr.state !== "merged" && (pr.state !== "closed" || !hasMerged));
}

/** Every link must settle and at least one must have merged. */
export function pullRequestsSettledMerged(prs: readonly ThreadPullRequest[]): boolean {
  return prs.some((pr) => pr.state === "merged") && blockingPullRequests(prs).length === 0;
}
