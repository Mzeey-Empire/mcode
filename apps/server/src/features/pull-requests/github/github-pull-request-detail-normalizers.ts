import { z } from "zod";
import { githubCheckRunIdentitySchema, newestGithubCheckRuns } from "./github-check-runs.js";
import { PULL_REQUEST_COMMENT_HTML_MAX_LENGTH, PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH, PULL_REQUEST_REVIEW_THREAD_COMMENTS_MAX, PullRequestCheckSchema, PullRequestConversationItemSchema, PullRequestDetailSchema, PullRequestTimelineItemSchema, type PullRequestActor, type PullRequestBoundedDataMarker, type PullRequestCheck, type PullRequestConversationItem, type PullRequestDetail, type PullRequestIdentity, type PullRequestMergeMethod, type PullRequestReviewer, type PullRequestReviewerTarget, type PullRequestTimelineItem } from "@mcode/contracts/pull-requests";
import {
  githubCheckCountsSchema,
  normalizeGithubChecksSummary,
  normalizeGithubPullRequestState,
} from "./github-pull-request-normalizers.js";

const githubActorSchema = z.object({
  id: z.string().min(1).max(256),
  login: z.string().min(1).max(1_024),
  avatarUrl: z.string().max(4_096).nullable().optional(),
  url: z.string().max(4_096).nullable().optional(),
});

const githubReviewerTargetSchema = z.discriminatedUnion("__typename", [
  z.object({
    __typename: z.literal("User"),
    id: z.string().min(1).max(256),
    login: z.string().min(1).max(1_024),
    avatarUrl: z.string().max(4_096).nullable().optional(),
    url: z.string().max(4_096).nullable().optional(),
  }),
  z.object({
    __typename: z.literal("Team"),
    id: z.string().min(1).max(256),
    slug: z.string().min(1).max(1_024),
    organization: z.object({ login: z.string().min(1).max(1_024) }),
  }),
]);

const githubReviewStateSchema = z.enum([
  "APPROVED",
  "CHANGES_REQUESTED",
  "COMMENTED",
  "DISMISSED",
  "PENDING",
]);

const githubDetailSchema = z.object({
  id: z.string().min(1).max(256),
  number: z.number().int().positive().max(2_147_483_647),
  url: z.string().max(4_096),
  title: z.string().max(65_536),
  body: z.string().max(4 * PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH),
  bodyHTML: z.string().nullable().optional(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  isDraft: z.boolean(),
  additions: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  deletions: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  changedFiles: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
  closedAt: z.string().datetime({ offset: true }).nullable().optional(),
  mergedAt: z.string().datetime({ offset: true }).nullable().optional(),
  mergeCommit: z
    .object({ oid: z.string().regex(/^[0-9a-f]{40,64}$/i), url: z.string().max(4_096) })
    .nullable()
    .optional(),
  mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
  mergeStateStatus: z
    .enum(["CLEAN", "HAS_HOOKS", "UNSTABLE", "BLOCKED", "BEHIND", "DIRTY", "UNKNOWN"])
    .optional()
    .default("UNKNOWN"),
  viewerCanMergeAsAdmin: z.boolean().optional().default(false),
  viewerCanEnableAutoMerge: z.boolean().optional().default(false),
  viewerCanDisableAutoMerge: z.boolean().optional().default(false),
  isMergeQueueEnabled: z.boolean().optional().default(false),
  autoMergeRequest: z
    .object({ mergeMethod: z.enum(["MERGE", "SQUASH", "REBASE"]) })
    .nullable()
    .optional()
    .default(null),
  reviewDecision: z
    .enum(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"])
    .nullable(),
  repository: z.object({
    mergeCommitAllowed: z.boolean(),
    squashMergeAllowed: z.boolean(),
    rebaseMergeAllowed: z.boolean(),
    viewerDefaultMergeMethod: z.enum(["MERGE", "SQUASH", "REBASE"]),
    viewerPermission: z
      .enum(["READ", "TRIAGE", "WRITE", "MAINTAIN", "ADMIN"])
      .nullable()
      .optional()
      .default(null),
    autoMergeAllowed: z.boolean().optional().default(false),
  }),
  author: githubActorSchema.nullable(),
  headRefName: z.string().min(1).max(1_024),
  headRefOid: z.string().regex(/^[0-9a-f]{40,64}$/i),
  headRepository: z
    .object({
      id: z.string().min(1).max(256),
      name: z.string().min(1).max(1_024),
      owner: z.object({ login: z.string().min(1).max(1_024) }),
    })
    .nullable(),
  baseRefName: z.string().min(1).max(1_024),
  baseRefOid: z.string().regex(/^[0-9a-f]{40,64}$/i).nullable(),
  comments: z.object({ totalCount: z.number().int().nonnegative() }),
  reviewThreads: z.object({ totalCount: z.number().int().nonnegative() }),
  reviewRequests: z.object({
    nodes: z
      .array(z.object({ requestedReviewer: githubReviewerTargetSchema.nullable() }))
      .max(50),
  }),
  labels: z
    .object({ nodes: z.array(z.object({ id: z.string().min(1).max(256), name: z.string().min(1).max(1_024) })).max(100) })
    .optional()
    .default({ nodes: [] }),
  latestReviews: z.object({
    nodes: z
      .array(
        z.object({
          state: githubReviewStateSchema,
          submittedAt: z.string().datetime({ offset: true }).nullable(),
          author: githubActorSchema.nullable(),
        }),
      )
      .max(50),
  }),
  commits: z.object({
    nodes: z
      .array(
        z.object({
          commit: z.object({
            oid: z.string().regex(/^[0-9a-f]{40,64}$/i),
            statusCheckRollup: z
              .object({
                state: z.string().max(64),
                contexts: githubCheckCountsSchema.extend({
                  totalCount: z.number().int().nonnegative(),
                  nodes: z.array(z.discriminatedUnion("__typename", [
                    githubCheckRunIdentitySchema.extend({ status: z.string(), conclusion: z.string().nullable() }),
                    z.object({ __typename: z.literal("StatusContext"), context: z.string(), state: z.string() }),
                  ])).max(100).optional(),
                }),
              })
              .nullable(),
          }),
        }),
      )
      .max(1),
  }),
});

const githubCheckRunSchema = githubCheckRunIdentitySchema.extend({
  __typename: z.literal("CheckRun"),
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(2_048),
  status: z.string().max(64),
  conclusion: z.string().max(64).nullable(),
  detailsUrl: z.string().max(4_096).nullable(),
  startedAt: z.string().datetime({ offset: true }).nullable(),
  completedAt: z.string().datetime({ offset: true }).nullable(),
});

const githubStatusContextSchema = z.object({
  __typename: z.literal("StatusContext"),
  id: z.string().min(1).max(256),
  context: z.string().min(1).max(2_048),
  state: z.string().max(64),
  targetUrl: z.string().max(4_096).nullable(),
  createdAt: z.string().datetime({ offset: true }),
});

const githubCheckSchema = z.discriminatedUnion("__typename", [
  githubCheckRunSchema,
  githubStatusContextSchema,
]);

const githubCommentSchema = z.object({
  id: z.string().min(1).max(256),
  author: githubActorSchema.nullable(),
  body: z.string().max(4 * PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH),
  // Not length-capped here: an over-long rendering is dropped by boundedBodyHtml so the comment still parses.
  bodyHTML: z.string().nullable().optional(),
  isMinimized: z.boolean().optional(),
  minimizedReason: z.string().max(256).nullable().optional(),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
  url: z.string().max(4_096).nullable(),
  commit: z.object({ oid: z.string().regex(/^[0-9a-f]{40,64}$/i) }).nullable().optional(),
  originalCommit: z.object({ oid: z.string().regex(/^[0-9a-f]{40,64}$/i) }).nullable().optional(),
});

const githubReviewThreadSchema = z.object({
  id: z.string().min(1).max(256),
  path: z.string().min(1).max(4_096),
  line: z.number().int().positive().nullable(),
  startLine: z.number().int().positive().nullable(),
  diffSide: z.enum(["LEFT", "RIGHT"]).nullable(),
  startDiffSide: z.enum(["LEFT", "RIGHT"]).nullable(),
  originalLine: z.number().int().positive().nullable(),
  originalStartLine: z.number().int().positive().nullable(),
  subjectType: z.enum(["FILE", "LINE"]),
  isResolved: z.boolean(),
  resolvedBy: githubActorSchema.nullable().optional(),
  viewerCanResolve: z.boolean().optional(),
  viewerCanUnresolve: z.boolean().optional(),
  viewerCanReply: z.boolean().optional(),
  isOutdated: z.boolean(),
  comments: z.object({
    totalCount: z.number().int().nonnegative(),
    nodes: z.array(githubCommentSchema).max(PULL_REQUEST_REVIEW_THREAD_COMMENTS_MAX),
  }),
});

/** One commit's check rollup as the Timeline reads it: its first 100 checks, each parsed on its own. */
export const githubCommitChecksRollupSchema = z.object({
  state: z.string().max(64),
  contexts: z.object({
    totalCount: z.number().int().nonnegative(),
    nodes: z.array(z.unknown()).max(100),
  }),
});

const githubCommitTimelineSchema = z.object({ commit: z.object({
  id: z.string().min(1).max(256), oid: z.string().regex(/^[0-9a-f]{40,64}$/i),
  messageHeadline: z.string().max(65_536), committedDate: z.string().datetime({ offset: true }),
  url: z.string().max(4_096).nullable().optional(), author: z.object({ user: githubActorSchema.nullable() }).nullable(),
  statusCheckRollup: githubCommitChecksRollupSchema.nullable().optional(),
}) });

const githubReviewTimelineSchema = z.object({
  id: z.string().min(1).max(256), state: githubReviewStateSchema,
  body: z.string().max(4 * PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH),
  submittedAt: z.string().datetime({ offset: true }).nullable(), createdAt: z.string().datetime({ offset: true }).optional(),
  url: z.string().max(4_096).nullable(), author: githubActorSchema.nullable(),
  commit: z.object({ oid: z.string().regex(/^[0-9a-f]{40,64}$/i) }).nullable(),
});

const githubMergeTimelineSchema = z.object({
  id: z.string().min(1).max(256), createdAt: z.string().datetime({ offset: true }),
  actor: githubActorSchema.nullable(), url: z.string().max(4_096).nullable().optional(),
  commit: z.object({ oid: z.string().regex(/^[0-9a-f]{40,64}$/i) }).nullable(),
  mergeRefName: z.string().max(1_024).nullable(),
});

const githubTimelineBaseSchema = z.object({
  __typename: z.string().min(1).max(100),
});

/** Parsed bounded GitHub detail node. */
export type GithubPullRequestDetailNode = z.infer<typeof githubDetailSchema>;

/** Parse a hostile GitHub detail node before normalization. */
export function parseGithubPullRequestDetailNode(
  input: unknown,
): GithubPullRequestDetailNode | null {
  const parsed = githubDetailSchema.safeParse(input);
  return parsed.success ? parsed.data : null;
}

/** Keep only HTTP(S) provider links before they reach the application boundary. */
export function normalizeGithubHttpUrl(input: string | null | undefined): string | null {
  if (!input || input.length > 2_048) return null;
  try {
    const url = new URL(input);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password
      ? input
      : null;
  } catch {
    return null;
  }
}

/** Keep only HTTPS check links before they reach the application boundary. */
export function normalizeGithubHttpsUrl(input: string | null | undefined): string | null {
  const url = normalizeGithubHttpUrl(input);
  return url && new URL(url).protocol === "https:" ? url : null;
}

/** Normalize one bounded GitHub actor. */
export function normalizeGithubActor(input: unknown): PullRequestActor | null {
  const actor = githubActorSchema.safeParse(input);
  if (!actor.success) return null;
  return {
    providerNodeId: actor.data.id,
    login: actor.data.login.slice(0, 100),
    avatarUrl: normalizeGithubHttpUrl(actor.data.avatarUrl),
    profileUrl: normalizeGithubHttpUrl(actor.data.url),
  };
}

/** Normalize a GitHub user or team review target. */
export function normalizeGithubReviewerTarget(input: unknown): PullRequestReviewerTarget | null {
  const target = githubReviewerTargetSchema.safeParse(input);
  if (!target.success) return null;
  if (target.data.__typename === "Team") {
    return {
      kind: "team",
      providerNodeId: target.data.id,
      organization: target.data.organization.login.slice(0, 100),
      slug: target.data.slug.slice(0, 100),
    };
  }
  const actor = normalizeGithubActor(target.data);
  return actor ? { kind: "user", actor } : null;
}

function reviewerKey(target: PullRequestReviewerTarget): string {
  return target.kind === "user"
    ? `user:${target.actor.providerNodeId}`
    : `team:${target.providerNodeId}`;
}

function normalizeReviewState(state: z.infer<typeof githubReviewStateSchema>) {
  switch (state) {
    case "APPROVED":
      return "approved" as const;
    case "CHANGES_REQUESTED":
      return "changes_requested" as const;
    case "COMMENTED":
      return "commented" as const;
    case "DISMISSED":
      return "dismissed" as const;
    case "PENDING":
      return "pending" as const;
  }
}

function normalizeCurrentReviewers(node: GithubPullRequestDetailNode): PullRequestReviewer[] {
  const reviewers = new Map<string, PullRequestReviewer>();
  for (const request of node.reviewRequests.nodes) {
    const target = normalizeGithubReviewerTarget(request.requestedReviewer);
    if (target) {
      reviewers.set(reviewerKey(target), { target, state: "requested", submittedAt: null });
    }
  }
  for (const review of node.latestReviews.nodes) {
    const actor = normalizeGithubActor(review.author);
    if (!actor) continue;
    const target = { kind: "user" as const, actor };
    if (reviewers.has(reviewerKey(target))) continue;
    reviewers.set(reviewerKey(target), {
      target,
      state: normalizeReviewState(review.state),
      submittedAt: review.submittedAt,
    });
  }
  return [...reviewers.values()].slice(0, 50);
}

function availableMergeMethods(node: GithubPullRequestDetailNode): PullRequestMergeMethod[] {
  const methods: PullRequestMergeMethod[] = [];
  if (node.repository.mergeCommitAllowed) methods.push("merge");
  if (node.repository.squashMergeAllowed) methods.push("squash");
  if (node.repository.rebaseMergeAllowed) methods.push("rebase");
  return methods;
}

function defaultMergeMethod(
  node: GithubPullRequestDetailNode,
  mergeMethods: readonly PullRequestMergeMethod[],
): PullRequestMergeMethod | null {
  const providerDefault = node.repository.viewerDefaultMergeMethod
    .toLowerCase() as PullRequestMergeMethod;
  return mergeMethods.includes(providerDefault) ? providerDefault : mergeMethods[0] ?? null;
}

function normalizeDetailMergeability(
  mergeable: GithubPullRequestDetailNode["mergeable"],
): PullRequestDetail["mergeability"] {
  if (mergeable === "MERGEABLE") return "mergeable";
  return mergeable === "CONFLICTING" ? "conflicting" : "unknown";
}

const WRITE_PERMISSIONS: ReadonlySet<string | null> = new Set(["WRITE", "MAINTAIN", "ADMIN"]);

/** What GitHub says about merging now, and what the viewer may do about it. */
function normalizeDetailMergeState(node: GithubPullRequestDetailNode): NonNullable<PullRequestDetail["mergeState"]> {
  return {
    status: node.mergeStateStatus.toLowerCase() as NonNullable<PullRequestDetail["mergeState"]>["status"],
    viewerCanMerge: WRITE_PERMISSIONS.has(node.repository.viewerPermission) || node.viewerCanMergeAsAdmin,
    viewerCanEnableAutoMerge: node.viewerCanEnableAutoMerge,
    viewerCanDisableAutoMerge: node.viewerCanDisableAutoMerge,
    autoMergeAllowed: node.repository.autoMergeAllowed,
    autoMerge: node.autoMergeRequest
      ? { method: node.autoMergeRequest.mergeMethod.toLowerCase() as PullRequestMergeMethod }
      : null,
    queueRequired: node.isMergeQueueEnabled,
  };
}

function normalizeDetailReviewDecision(
  reviewDecision: GithubPullRequestDetailNode["reviewDecision"],
): PullRequestDetail["reviewDecision"] {
  if (reviewDecision === "APPROVED") return "approved";
  if (reviewDecision === "CHANGES_REQUESTED") return "changes_requested";
  return reviewDecision === "REVIEW_REQUIRED" ? "review_required" : "unknown";
}

function normalizeDetailChecks(rollup: GithubPullRequestDetailNode["commits"]["nodes"][number]["commit"]["statusCheckRollup"]) {
  const contexts = rollup?.contexts;
  if (!contexts?.nodes || contexts.totalCount > contexts.nodes.length) {
    return { checks: normalizeGithubChecksSummary(rollup), checkCount: contexts?.totalCount ?? 0 };
  }
  const nodes = newestGithubCheckRuns(contexts.nodes);
  const failures = new Set(["FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED", "CANCELLED", "STALE"]);
  const failed = nodes.some((node) => node.__typename === "CheckRun"
    ? failures.has(node.conclusion ?? "") : node.state === "FAILURE" || node.state === "ERROR");
  const pending = nodes.some((node) => node.__typename === "CheckRun"
    ? node.status !== "COMPLETED" : node.state === "PENDING" || node.state === "EXPECTED");
  let state = "SUCCESS";
  if (failed) state = "FAILURE";
  else if (pending) state = "PENDING";
  const checks = normalizeGithubChecksSummary(nodes.length === 0 ? null : {
    state,
    contexts: {
      checkRunCountsByState: nodes.flatMap((node) => node.__typename === "CheckRun"
        ? [{ state: node.status === "COMPLETED" ? node.conclusion ?? "COMPLETED" : node.status, count: 1 }] : []),
      statusContextCountsByState: nodes.flatMap((node) => node.__typename === "StatusContext"
        ? [{ state: node.state, count: 1 }] : []),
    },
  });
  return { checks, checkCount: nodes.length };
}

function githubLifecycleTimes(node: GithubPullRequestDetailNode) {
  const url = normalizeGithubHttpUrl(node.mergeCommit?.url);
  return {
    closedAt: node.closedAt ?? null,
    mergedAt: node.mergedAt ?? null,
    mergeCommit: node.mergeCommit && url ? { oid: node.mergeCommit.oid, url } : null,
  };
}

function githubPullRequestDetailCandidate(
  node: GithubPullRequestDetailNode,
  identity: PullRequestIdentity,
  url: string,
  latestCommit: NonNullable<GithubPullRequestDetailNode["commits"]["nodes"][number]>["commit"],
  mergeMethods: PullRequestMergeMethod[],
  selectedMergeMethod: PullRequestMergeMethod,
): unknown {
  return {
    identity,
    providerNodeId: node.id,
    url,
    title: node.title.slice(0, 512),
    body: node.body.slice(0, PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH),
    bodyHtml: boundedBodyHtml(node),
    author: normalizeGithubActor(node.author),
    state: normalizeGithubPullRequestState(node.state),
    readiness: node.isDraft ? "draft" as const : "ready" as const,
    head: {
      owner: node.headRepository?.owner.login.slice(0, 100) ?? null,
      repository: node.headRepository?.name.slice(0, 100) ?? null,
      name: node.headRefName.slice(0, 255),
      oid: node.headRefOid,
    },
    base: {
      owner: identity.owner,
      repository: identity.repository,
      name: node.baseRefName.slice(0, 255),
      oid: node.baseRefOid,
    },
    additions: node.additions,
    deletions: node.deletions,
    changedFiles: node.changedFiles,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    ...githubLifecycleTimes(node),
    mergeability: normalizeDetailMergeability(node.mergeable),
    mergeMethods,
    defaultMergeMethod: selectedMergeMethod,
    viewerCanBypassMergeRequirements: node.viewerCanMergeAsAdmin,
    mergeState: normalizeDetailMergeState(node),
    reviewDecision: normalizeDetailReviewDecision(node.reviewDecision),
    reviewers: normalizeCurrentReviewers(node),
    labels: node.labels.nodes.map((label) => ({ providerNodeId: label.id, name: label.name.slice(0, 100) })),
    ...normalizeDetailChecks(latestCommit.statusCheckRollup),
    commentCount: node.comments.totalCount,
    reviewThreadCount: node.reviewThreads.totalCount,
  };
}

/** Normalize bounded GitHub core detail into the provider-neutral read model. */
export function normalizeGithubPullRequestDetail(
  node: GithubPullRequestDetailNode,
  identity: PullRequestIdentity,
): { item: PullRequestDetail; headRepositoryNodeId: string | null; snapshotMarker: string; boundedData: PullRequestBoundedDataMarker | null } | null {
  const url = normalizeGithubHttpUrl(node.url);
  const latestCommit = node.commits.nodes.at(0)?.commit;
  // GitHub nulls the head repository once a fork is deleted; a merged pull request must stay readable.
  if (!url || !latestCommit) return null;
  const bodyWasBounded = node.body.length > PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH;
  const mergeMethods = availableMergeMethods(node);
  const selectedMergeMethod = defaultMergeMethod(node, mergeMethods);
  if (!selectedMergeMethod) return null;
  const item = githubPullRequestDetailCandidate(
    node,
    identity,
    url,
    latestCommit,
    mergeMethods,
    selectedMergeMethod,
  );
  const validated = PullRequestDetailSchema().safeParse(item);
  return validated.success
    ? {
        item: validated.data,
        headRepositoryNodeId: node.headRepository?.id ?? null,
        snapshotMarker: latestCommit.oid,
        boundedData: bodyWasBounded ? { reason: "byte_limit" } : null,
      }
    : null;
}

/** Normalize one hostile GitHub status context or check run. */
export function normalizeGithubCheck(input: unknown, fallbackUpdatedAt: string): PullRequestCheck | null {
  const parsed = githubCheckSchema.safeParse(input);
  if (!parsed.success) return null;
  const check = parsed.data;
  const item = check.__typename === "CheckRun"
    ? {
        providerNodeId: check.id,
        kind: "check_run" as const,
        name: check.name.slice(0, 512),
        state: check.status !== "COMPLETED"
          ? "pending" as const
          : normalizeGithubCheckConclusion(check.conclusion),
        isRequired: null,
        detailsUrl: normalizeGithubHttpsUrl(check.detailsUrl),
        startedAt: check.startedAt,
        completedAt: check.completedAt,
        updatedAt: check.completedAt ?? check.startedAt ?? fallbackUpdatedAt,
      }
    : {
        providerNodeId: check.id,
        kind: "status_context" as const,
        name: check.context.slice(0, 512),
        state: normalizeGithubStatusContextState(check.state),
        isRequired: null,
        detailsUrl: normalizeGithubHttpsUrl(check.targetUrl),
        startedAt: check.createdAt,
        completedAt: check.state === "PENDING" || check.state === "EXPECTED"
          ? null
          : check.createdAt,
        updatedAt: check.createdAt,
      };
  const validated = PullRequestCheckSchema().safeParse(item);
  return validated.success ? validated.data : null;
}

const githubCheckConclusionStates: Record<string, PullRequestCheck["state"]> = {
  SUCCESS: "passing",
  FAILURE: "failing",
  ERROR: "failing",
  TIMED_OUT: "failing",
  STARTUP_FAILURE: "failing",
  ACTION_REQUIRED: "failing",
  NEUTRAL: "neutral",
  STALE: "neutral",
  SKIPPED: "skipped",
  CANCELLED: "cancelled",
};

function normalizeGithubCheckConclusion(conclusion: string | null): PullRequestCheck["state"] {
  return conclusion === null ? "unknown" : githubCheckConclusionStates[conclusion] ?? "unknown";
}

function normalizeGithubStatusContextState(state: string): PullRequestCheck["state"] {
  switch (state) {
    case "SUCCESS":
      return "passing";
    case "FAILURE":
    case "ERROR":
      return "failing";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return "unknown";
  }
}

/** Normalize one top-level issue comment. */
export function normalizeGithubIssueComment(input: unknown): PullRequestConversationItem | null {
  const parsed = githubCommentSchema.safeParse(input);
  if (!parsed.success) return null;
  const comment = parsed.data;
  const validated = PullRequestConversationItemSchema().safeParse({
    kind: "issue_comment",
    providerNodeId: comment.id,
    author: normalizeGithubActor(comment.author),
    body: comment.body.slice(0, PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH),
    bodyHtml: boundedBodyHtml(comment),
    ...githubMinimization(comment),
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt,
    url: normalizeGithubHttpUrl(comment.url),
  });
  return validated.success ? validated.data : null;
}

/**
 * GitHub's hidden flag and reason. A reason without the flag is dropped, and an empty reason reads as none,
 * so a view never shows "hidden as" for a comment that is not hidden.
 */
function githubMinimization(comment: { isMinimized?: boolean; minimizedReason?: string | null }): {
  isMinimized: boolean;
  minimizedReason: string | null;
} {
  const isMinimized = comment.isMinimized === true;
  const reason = comment.minimizedReason?.trim().slice(0, 64) ?? "";
  return { isMinimized, minimizedReason: isMinimized && reason ? reason : null };
}

/**
 * Keep GitHub's rendered HTML only when it matches a body that was not itself cut short, so a reader never
 * sees a rendering of different text than the Markdown beside it, and only when it fits the contract bound.
 */
function boundedBodyHtml(comment: { body: string; bodyHTML?: string | null }): string | null {
  const html = comment.bodyHTML;
  if (!html || comment.body.length > PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH) return null;
  return html.length <= PULL_REQUEST_COMMENT_HTML_MAX_LENGTH ? html : null;
}

/** Normalize one bounded GitHub review thread and its embedded comment preview. */
export function normalizeGithubReviewThread(
  input: unknown,
  headOid: string,
): PullRequestConversationItem | null {
  if (!/^[0-9a-f]{40,64}$/i.test(headOid)) return null;
  const parsed = githubReviewThreadSchema.safeParse(input);
  if (!parsed.success || parsed.data.comments.nodes.length === 0) return null;
  const thread = parsed.data;
  const comments = normalizeGithubReviewThreadComments(thread);
  const firstComment = comments[0];
  if (!firstComment) return null;
  const validated = PullRequestConversationItemSchema().safeParse(
    githubReviewThreadCandidate(thread, comments, firstComment, headOid),
  );
  return validated.success ? validated.data : null;
}

function normalizeGithubReviewThreadComments(
  thread: z.infer<typeof githubReviewThreadSchema>,
) {
  return thread.comments.nodes.map((comment) => ({
    providerNodeId: comment.id,
    author: normalizeGithubActor(comment.author),
    body: comment.body.slice(0, PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH),
    bodyHtml: boundedBodyHtml(comment),
    ...githubMinimization(comment),
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt,
    url: normalizeGithubHttpUrl(comment.url),
  }));
}

function latestGithubReviewThreadCommentUpdate(
  comments: ReturnType<typeof normalizeGithubReviewThreadComments>,
  firstComment: ReturnType<typeof normalizeGithubReviewThreadComments>[number],
): string {
  return comments.reduce(
    (latest, comment) => Date.parse(comment.updatedAt) > Date.parse(latest) ? comment.updatedAt : latest,
    firstComment.updatedAt,
  );
}

function githubReviewThreadCandidate(
  thread: z.infer<typeof githubReviewThreadSchema>,
  comments: ReturnType<typeof normalizeGithubReviewThreadComments>,
  firstComment: ReturnType<typeof normalizeGithubReviewThreadComments>[number],
  headOid: string,
): unknown {
  return {
    kind: "review_thread",
    providerNodeId: thread.id,
    path: thread.path.slice(0, 1_024),
    line: thread.line,
    startLine: thread.startLine,
    side: thread.diffSide?.toLowerCase() ?? null,
    startSide: thread.startDiffSide?.toLowerCase() ?? null,
    originalLine: thread.originalLine,
    originalStartLine: thread.originalStartLine,
    subjectType: thread.subjectType.toLowerCase(),
    commitOid: githubReviewThreadCommitOid(thread),
    headOid,
    isResolved: thread.isResolved,
    resolvedBy: thread.isResolved ? normalizeGithubActor(thread.resolvedBy) : null,
    viewerCanResolve: thread.viewerCanResolve,
    viewerCanUnresolve: thread.viewerCanUnresolve,
    viewerCanReply: thread.viewerCanReply,
    isOutdated: thread.isOutdated,
    createdAt: firstComment.createdAt,
    updatedAt: latestGithubReviewThreadCommentUpdate(comments, firstComment),
    totalCount: thread.comments.totalCount,
    comments,
  };
}

function githubReviewThreadCommitOid(
  thread: z.infer<typeof githubReviewThreadSchema>,
): string | null {
  const comment = thread.comments.nodes[0];
  return comment?.commit?.oid ?? comment?.originalCommit?.oid ?? null;
}

/** Report whether a normalized conversation item was truncated at a remote boundary. */
export function conversationBoundedData(
  input: unknown,
): PullRequestBoundedDataMarker | null {
  if (githubConversationExceedsTextLimit(input)) return { reason: "byte_limit" };
  const parsed = githubReviewThreadSchema.safeParse(input);
  if (parsed.success && parsed.data.comments.totalCount > parsed.data.comments.nodes.length) {
    return { reason: "record_limit" };
  }
  return null;
}

function githubConversationExceedsTextLimit(input: unknown): boolean {
  if (typeof input !== "object" || input === null) return false;
  const record = input as Record<string, unknown>;
  return textExceedsDetailLimit(record.body) || embeddedCommentExceedsDetailLimit(record.comments);
}

function textExceedsDetailLimit(value: unknown): boolean {
  return typeof value === "string" && value.length > PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH;
}

function embeddedCommentExceedsDetailLimit(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const nodes = (value as Record<string, unknown>).nodes;
  return Array.isArray(nodes) && nodes.some(commentExceedsDetailLimit);
}

function commentExceedsDetailLimit(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  return textExceedsDetailLimit((value as Record<string, unknown>).body);
}

/** Report bounded prose or embedded comments on one GitHub Timeline node. */
export function timelineBoundedData(input: unknown): PullRequestBoundedDataMarker | null {
  return conversationBoundedData(input);
}

/** Normalize a provider Timeline node into one provider-neutral event. */
export function normalizeGithubTimelineNode(
  input: unknown,
  headOid: string,
): PullRequestTimelineItem | null {
  const base = githubTimelineBaseSchema.safeParse(input);
  if (!base.success || typeof input !== "object" || input === null) return null;
  const normalize = timelineNodeNormalizers[base.data.__typename];
  if (!normalize) return null;
  const candidate = normalize(input as Record<string, unknown>, headOid);
  if (!candidate) return null;
  const validated = PullRequestTimelineItemSchema().safeParse(candidate);
  return validated.success ? validated.data : null;
}

type TimelineNodeNormalizer = (node: Record<string, unknown>, headOid: string) => unknown | null;

const timelineNodeNormalizers: Partial<Record<
  z.infer<typeof githubTimelineBaseSchema>["__typename"],
  TimelineNodeNormalizer
>> = {
  PullRequestCommit: normalizeGithubTimelineCommit,
  PullRequestReview: normalizeGithubTimelineReview,
  IssueComment: normalizeGithubTimelineIssueComment,
  PullRequestReviewThread: normalizeGithubTimelineReviewThread,
  ConvertToDraftEvent: (node) => normalizeGithubTimelineLifecycle(node, "ConvertToDraftEvent"),
  ReadyForReviewEvent: (node) => normalizeGithubTimelineLifecycle(node, "ReadyForReviewEvent"),
  ClosedEvent: (node) => normalizeGithubTimelineLifecycle(node, "ClosedEvent"),
  ReopenedEvent: (node) => normalizeGithubTimelineLifecycle(node, "ReopenedEvent"),
  ReviewRequestedEvent: (node) => normalizeGithubTimelineReviewRequest(node, "ReviewRequestedEvent"),
  ReviewRequestRemovedEvent: (node) => normalizeGithubTimelineReviewRequest(node, "ReviewRequestRemovedEvent"),
  HeadRefForcePushedEvent: normalizeGithubTimelineRewrite,
  LabeledEvent: (node) => normalizeGithubTimelineLabel(node, "labeled"),
  UnlabeledEvent: (node) => normalizeGithubTimelineLabel(node, "unlabeled"),
  RenamedTitleEvent: normalizeGithubTimelineRename,
  MergedEvent: normalizeGithubTimelineMerge,
};

function normalizeGithubTimelineCommit(node: Record<string, unknown>): unknown | null {
  const parsed = githubCommitTimelineSchema.safeParse(node);
  if (!parsed.success) return null;
  const { commit } = parsed.data;
  return { kind: "commit", providerNodeId: commit.id, occurredAt: commit.committedDate,
    actor: normalizeGithubActor(commit.author?.user), url: normalizeGithubHttpUrl(commit.url),
    oid: commit.oid, messageHeadline: commit.messageHeadline.slice(0, 512) };
}

function normalizeGithubTimelineReview(node: Record<string, unknown>): unknown | null {
  const parsed = githubReviewTimelineSchema.safeParse(node);
  if (!parsed.success) return null;
  const occurredAt = parsed.data.submittedAt ?? parsed.data.createdAt;
  if (!occurredAt) return null;
  return { kind: "review", providerNodeId: parsed.data.id, occurredAt,
    actor: normalizeGithubActor(parsed.data.author), url: normalizeGithubHttpUrl(parsed.data.url),
    state: normalizeReviewState(parsed.data.state), body: parsed.data.body.slice(0, PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH),
    commitOid: parsed.data.commit?.oid ?? null };
}

function normalizeGithubTimelineIssueComment(node: Record<string, unknown>): unknown | null {
  const parsed = githubCommentSchema.safeParse(node);
  if (!parsed.success) return null;
  return { kind: "issue_comment", providerNodeId: parsed.data.id, occurredAt: parsed.data.createdAt,
    actor: normalizeGithubActor(parsed.data.author), url: normalizeGithubHttpUrl(parsed.data.url),
    body: parsed.data.body.slice(0, PULL_REQUEST_DETAIL_TEXT_MAX_LENGTH), bodyHtml: boundedBodyHtml(parsed.data),
    ...githubMinimization(parsed.data), updatedAt: parsed.data.updatedAt };
}

function normalizeGithubTimelineReviewThread(
  node: Record<string, unknown>,
  headOid: string,
): unknown | null {
  const thread = normalizeGithubReviewThread(node, headOid);
  if (!thread || thread.kind !== "review_thread") return null;
  return { kind: "review_thread", providerNodeId: thread.providerNodeId, occurredAt: thread.createdAt,
    actor: thread.comments[0]?.author ?? null, url: thread.comments[0]?.url ?? null,
    path: thread.path, line: thread.line, startLine: thread.startLine, side: thread.side,
    startSide: thread.startSide, originalLine: thread.originalLine, originalStartLine: thread.originalStartLine,
    subjectType: thread.subjectType, commitOid: thread.commitOid, headOid: thread.headOid,
    isResolved: thread.isResolved, isOutdated: thread.isOutdated, totalCount: thread.totalCount, comments: thread.comments };
}

const githubLifecycleTimelineSchema = z.object({
  id: z.string().min(1).max(256), createdAt: z.string().datetime({ offset: true }),
  actor: githubActorSchema.nullable(), url: z.string().max(4_096).nullable().optional(),
});

function normalizeGithubTimelineLifecycle(
  node: Record<string, unknown>,
  type: "ConvertToDraftEvent" | "ReadyForReviewEvent" | "ClosedEvent" | "ReopenedEvent",
): unknown | null {
  const parsed = githubLifecycleTimelineSchema.safeParse(node);
  if (!parsed.success) return null;
  if (type === "ConvertToDraftEvent" || type === "ReadyForReviewEvent") {
    return { kind: "readiness", providerNodeId: parsed.data.id, occurredAt: parsed.data.createdAt,
      actor: normalizeGithubActor(parsed.data.actor), url: normalizeGithubHttpUrl(parsed.data.url),
      readiness: type === "ConvertToDraftEvent" ? "draft" : "ready" };
  }
  return { kind: type === "ClosedEvent" ? "closed" : "reopened", providerNodeId: parsed.data.id,
    occurredAt: parsed.data.createdAt, actor: normalizeGithubActor(parsed.data.actor),
    url: normalizeGithubHttpUrl(parsed.data.url) };
}

const githubReviewRequestTimelineSchema = z.object({
  id: z.string().min(1).max(256), createdAt: z.string().datetime({ offset: true }),
  actor: githubActorSchema.nullable(), requestedReviewer: githubReviewerTargetSchema.nullable(),
});

function normalizeGithubTimelineReviewRequest(
  node: Record<string, unknown>,
  type: "ReviewRequestedEvent" | "ReviewRequestRemovedEvent",
): unknown | null {
  const parsed = githubReviewRequestTimelineSchema.safeParse(node);
  if (!parsed.success) return null;
  const reviewer = normalizeGithubReviewerTarget(parsed.data.requestedReviewer);
  if (!reviewer) return null;
  return { kind: type === "ReviewRequestedEvent" ? "review_requested" : "review_request_removed",
    providerNodeId: parsed.data.id, occurredAt: parsed.data.createdAt,
    actor: normalizeGithubActor(parsed.data.actor), url: null, reviewer };
}

function normalizeGithubTimelineMerge(node: Record<string, unknown>): unknown | null {
  const parsed = githubMergeTimelineSchema.safeParse(node);
  if (!parsed.success) return null;
  return { kind: "merged", providerNodeId: parsed.data.id, occurredAt: parsed.data.createdAt,
    actor: normalizeGithubActor(parsed.data.actor), url: normalizeGithubHttpUrl(parsed.data.url),
    commitOid: parsed.data.commit?.oid ?? null, refName: parsed.data.mergeRefName?.slice(0, 255) ?? null };
}

const githubRewriteTimelineSchema = z.object({
  id: z.string().min(1).max(256), createdAt: z.string().datetime({ offset: true }),
  actor: githubActorSchema.nullable(),
  beforeCommit: z.object({ oid: z.string().regex(/^[0-9a-f]{40,64}$/i) }).nullable().optional(),
  afterCommit: z.object({ oid: z.string().regex(/^[0-9a-f]{40,64}$/i) }).nullable().optional(),
});

function normalizeGithubTimelineRewrite(node: Record<string, unknown>): unknown | null {
  const parsed = githubRewriteTimelineSchema.safeParse(node);
  if (!parsed.success) return null;
  // Either commit can be missing once GitHub can no longer name it; the row then shows no hashes.
  return { kind: "force_push", providerNodeId: parsed.data.id, occurredAt: parsed.data.createdAt,
    actor: normalizeGithubActor(parsed.data.actor), url: null,
    beforeOid: parsed.data.beforeCommit?.oid ?? null, afterOid: parsed.data.afterCommit?.oid ?? null };
}

const githubLabelTimelineSchema = z.object({
  id: z.string().min(1).max(256), createdAt: z.string().datetime({ offset: true }),
  actor: githubActorSchema.nullable(), label: z.object({ name: z.string().min(1).max(1_024) }),
});

function normalizeGithubTimelineLabel(
  node: Record<string, unknown>,
  kind: "labeled" | "unlabeled",
): unknown | null {
  const parsed = githubLabelTimelineSchema.safeParse(node);
  if (!parsed.success) return null;
  return { kind, providerNodeId: parsed.data.id, occurredAt: parsed.data.createdAt,
    actor: normalizeGithubActor(parsed.data.actor), url: null, label: parsed.data.label.name.slice(0, 256) };
}

const githubRenameTimelineSchema = z.object({
  id: z.string().min(1).max(256), createdAt: z.string().datetime({ offset: true }),
  actor: githubActorSchema.nullable(), previousTitle: z.string().max(65_536), currentTitle: z.string().max(65_536),
});

function normalizeGithubTimelineRename(node: Record<string, unknown>): unknown | null {
  const parsed = githubRenameTimelineSchema.safeParse(node);
  if (!parsed.success) return null;
  return { kind: "renamed", providerNodeId: parsed.data.id, occurredAt: parsed.data.createdAt,
    actor: normalizeGithubActor(parsed.data.actor), url: null,
    previousTitle: parsed.data.previousTitle.slice(0, 512), currentTitle: parsed.data.currentTitle.slice(0, 512) };
}

function latestInstant(values: readonly string[]): string | null {
  let latest: string | null = null;
  for (const value of values) if (latest === null || Date.parse(value) > Date.parse(latest)) latest = value;
  return latest;
}

/** True when a commit's rollup holds more checks than the Timeline read, so its row may miss a failure. */
export function githubCommitChecksTruncated(
  rollup: z.infer<typeof githubCommitChecksRollupSchema> | null | undefined,
): boolean {
  return rollup ? rollup.contexts.totalCount > rollup.contexts.nodes.length : false;
}

/**
 * The one checks row a commit gets: failed at the latest failure's completion, else started at the latest
 * start of a check still running. A commit whose checks all finished without failing has no row, and the
 * commit date is never used as a time, so a failure hours after a push lands where it happened.
 */
export function normalizeGithubCommitChecks(input: {
  pullRequestUrl: string;
  commitOid: string;
  rollup: z.infer<typeof githubCommitChecksRollupSchema> | null | undefined;
  fallbackAt: string;
}): PullRequestTimelineItem | null {
  if (!input.rollup) return null;
  const checks = newestGithubCheckRuns(input.rollup.contexts.nodes).flatMap((node) => {
    const check = normalizeGithubCheck(node, input.fallbackAt);
    return check ? [check] : [];
  });
  const failing = checks.filter((check) => check.state === "failing");
  const outcome = failing.length > 0 ? "failed" : "started";
  const counted = outcome === "failed" ? failing : checks.filter((check) => check.state === "pending");
  const occurredAt = latestInstant(
    counted.flatMap((check) => {
      const at = outcome === "failed" ? (check.completedAt ?? check.updatedAt) : check.startedAt;
      return at ? [at] : [];
    }),
  );
  if (counted.length === 0 || !occurredAt) return null;
  const validated = PullRequestTimelineItemSchema().safeParse({
    kind: "checks",
    providerNodeId: `checks:${input.commitOid}`,
    occurredAt,
    actor: null,
    url: normalizeGithubHttpUrl(`${input.pullRequestUrl}/checks?sha=${input.commitOid}`),
    commitOid: input.commitOid,
    outcome,
    count: counted.length,
    name: counted.length === 1 ? (counted[0]?.name ?? null) : null,
  });
  return validated.success ? validated.data : null;
}

/** The checks row of one Timeline commit node, and whether its rollup held more checks than were read. */
export function normalizeGithubTimelineCommitChecks(
  node: unknown,
  context: { pullRequestUrl: string; fallbackAt: string },
): { item: PullRequestTimelineItem | null; truncated: boolean } {
  const parsed = githubCommitTimelineSchema.safeParse(node);
  if (!parsed.success) return { item: null, truncated: false };
  const { commit } = parsed.data;
  return {
    item: normalizeGithubCommitChecks({ ...context, commitOid: commit.oid, rollup: commit.statusCheckRollup }),
    truncated: githubCommitChecksTruncated(commit.statusCheckRollup),
  };
}

/** Sort Timeline events deterministically by provider timestamp and stable provider ID. */
export function sortGithubTimelineItems(
  items: readonly PullRequestTimelineItem[],
): PullRequestTimelineItem[] {
  return [...items].sort((left, right) => {
    const occurredAt = Date.parse(left.occurredAt) - Date.parse(right.occurredAt);
    return occurredAt !== 0
      ? occurredAt
      : left.providerNodeId.localeCompare(right.providerNodeId);
  });
}
