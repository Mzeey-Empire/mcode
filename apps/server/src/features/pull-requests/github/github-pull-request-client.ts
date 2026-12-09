import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { z } from "zod";
import { newestGithubCheckRuns } from "./github-check-runs.js";
import { GithubDirectRunner } from "./github-direct-runner.js";
import { mergeAsyncBody, mergeAsyncPath, parseMergeAsyncResponse, parseStacksData, stacksQuery, stacksVariables, type GithubRepositoryStack, type GithubStackRef, type StackMergeStatus } from "./github-pull-request-stack.js";
import { readGithubWatchObservation } from "./github-watch-observation.js";
import type { RemarkMarks } from "../status/pull-request-watch-state.js";
import {
  ADD_LABELS_MUTATION,
  LABEL_CANDIDATES_QUERY,
  REMOVE_LABELS_MUTATION,
  REQUEST_REVIEWS_MUTATION,
  REVIEWER_CANDIDATES_QUERY,
  labelWriteReceiptSchema,
  parseLabelCandidates,
  parseReviewerCandidates,
  removeReviewRequestBody,
  removeReviewRequestReceiptSchema,
  requestReviewsReceiptSchema,
} from "./github-pull-request-candidates.js";
import { parseResolvedPullRequest, resolvePullRequestQuery, ResolvePullRequestNotFoundError } from "./github-pull-request-resolve.js";
import {
  repositoryPullRequestTargetsQuery, searchPullRequestTargetsQuery, parsePullRequestTargetPage,
  exactPullRequestTargetQuery, parseExactPullRequestTarget,
  type RepositoryPullRequestTargetsRequest,
} from "./github-pull-request-targets.js";
import { PULL_REQUEST_CURSOR_COMPONENT_MAX_LENGTH, PULL_REQUEST_FILE_MAX_COUNT, PULL_REQUEST_PATCH_MAX_BYTES, PullRequestCheckSchema, PullRequestSummarySchema, PullRequestTimelineItemSchema, PullRequestMutationExpectedSchema, type PullRequestErrorCode, type PullRequestIdentity, type PullRequestLabel, type PullRequestReviewerTarget, type PullRequestWithdrawnReviewer, type PullRequestMergeMethod, type PullRequestReadiness, type PullRequestReviewDraftSubmission, type PullRequestReviewState, type PullRequestReviewSubmissionEvent, type PullRequestRelationship, type PullRequestState, PULL_REQUEST_COMPARISON_FILE_LIMIT } from "@mcode/contracts/pull-requests";
import {
  conversationBoundedData,
  normalizeGithubCheck,
  normalizeGithubIssueComment,
  normalizeGithubPullRequestDetail,
  normalizeGithubReviewThread,
  githubCommitChecksRollupSchema,
  normalizeGithubCommitChecks,
  normalizeGithubTimelineCommitChecks,
  normalizeGithubTimelineNode,
  normalizeGithubActor,
  normalizeGithubHttpUrl,
  parseGithubPullRequestDetailNode,
  sortGithubTimelineItems,
  timelineBoundedData,
} from "./github-pull-request-detail-normalizers.js";
import {
  GITHUB_COMMITS_QUERY,
  GITHUB_MARK_FILE_VIEWED_MUTATION,
  GITHUB_SINCE_REVIEW_QUERY,
  GITHUB_UNMARK_FILE_VIEWED_MUTATION,
  GITHUB_VIEWED_FILES_QUERY,
  githubFileViewedMutationSchema,
  parseGithubCommitsPage,
  parseGithubComparisonSummary,
  parseGithubSinceReview,
  parseGithubViewedFilesPage,
} from "./github-pull-request-commits.js";
import {
  normalizeGithubPullRequest,
  normalizeGithubPullRequestState,
  normalizeGithubRequestedRelationships,
  parseGithubPullRequestNode,
} from "./github-pull-request-normalizers.js";
import type {
  PullRequestRemoteBucket,
  PullRequestRemoteBucketPage,
  PullRequestRemoteClient,
  PullRequestRemoteChecksPage,
  PullRequestRemoteChecksRequest,
  PullRequestRemoteCommentsPage,
  PullRequestRemoteCommentsRequest,
  PullRequestRemoteCommitsPage,
  PullRequestRemoteCommitsRequest,
  PullRequestRemoteSinceReview,
  PullRequestRemoteSinceReviewRequest,
  PullRequestRemoteViewedFilesPage,
  PullRequestRemoteViewedFilesRequest,
  PullRequestRemoteDetailRequest,
  PullRequestRemoteDetailResult,
  PullRequestRemoteFilesPage,
  PullRequestRemoteFilesRequest,
  PullRequestRemoteListRequest,
  PullRequestRemotePage,
  PullRequestRemoteResolveRequest,
  PullRequestRemoteResolveResult,
  PullRequestRemotePatchRequest,
  PullRequestRemotePatchResult,
  PullRequestRemoteTimelinePage,
  PullRequestRemoteTimelineRequest,
  PullRequestViewerContext,
  PullRequestRemoteMutationClient,
  PullRequestRemoteCandidateClient,
  PullRequestRemoteMutationPreflight,
  PullRequestRemoteMutationPreflightRequest,
  PullRequestRemoteCommentReceipt,
  PullRequestRemoteReviewReceipt,
  PullRequestRemoteMergeReceipt,
  PullRequestRemoteThreadResolution,
  PullRequestRemoteStackMergeRequest,
  PullRequestRemoteStacksRequest,
} from "./pull-request-remote.js";
import {
  isGithubGeneratedPath,
  normalizeGithubPullRequestFile,
  normalizeGithubPullRequestPatch,
  pullRequestRemoteFileFingerprint,
  type GithubGeneratedAttributeFile,
} from "./github-pull-request-file-normalizers.js";

const MAX_GITHUB_RESPONSE_BYTES = 8 * 1024 * 1024;
const GITHUB_REQUEST_TIMEOUT_MS = 20_000;
/** A 100 MB video upload through `gh pr comment --attach` outlasts an ordinary API request. */
const GITHUB_ATTACHMENT_TIMEOUT_MS = 5 * 60_000;
/** `gh pr comment --attach` first shipped in this GitHub CLI release. */
const GH_ATTACH_MIN_VERSION: readonly [number, number, number] = [2, 99, 0];
const MAX_VIEWER_ORGANIZATIONS = 50;
const MAX_VIEWER_TEAMS_PER_ORGANIZATION = 50;
const GITHUB_FILES_PER_PAGE = 100;
const GITHUB_FILES_MAX_PAGES = PULL_REQUEST_FILE_MAX_COUNT / GITHUB_FILES_PER_PAGE;
const MAX_GIT_ATTRIBUTE_FILES = 32;
const MAX_GIT_ATTRIBUTE_BYTES = 64 * 1_024;
const MAX_GITHUB_MUTATION_INPUT_BYTES = 2 * 1_024 * 1_024;

// The jq projection used to trim these replies inside gh, under the 8 MiB JSON limit; Mcode now trims them after
// reading the whole reply, and a raw range comparison carries up to 300 files' patches rather than one page's.
// Four times the old limit keeps real pull requests readable while eight requests in flight stay bounded in memory;
// a larger reply still takes the existing oversized-response error.
const MAX_GITHUB_FILES_RESPONSE_BYTES = 32 * 1024 * 1024;
const githubRawFilesSchema = z.array(z.record(z.string(), z.unknown()));
const githubRawComparisonSchema = z.object({ files: githubRawFilesSchema.nullish() });
const githubRawComparisonSummarySchema = z.object({
  status: z.unknown(),
  total_commits: z.unknown(),
  files: z.array(z.unknown()).nullish(),
});

function projectGithubFiles(
  input: unknown,
  page: number,
  perPage: number,
  includePatch: boolean,
  comparison?: GithubFixedComparison,
): unknown {
  let files = input;
  if (comparison) {
    const parsed = githubRawComparisonSchema.safeParse(input);
    if (!parsed.success) {
      return null;
    }
    files = parsed.data.files ?? [];
  }
  const parsed = githubRawFilesSchema.safeParse(files);
  if (!parsed.success) {
    return null;
  }
  const start = (page - 1) * perPage;
  const selected = comparison?.kind === "range" ? parsed.data.slice(start, start + perPage) : parsed.data;
  return selected.map((file) => ({
    sha: file.sha ?? null,
    filename: file.filename ?? null,
    status: file.status ?? null,
    additions: file.additions ?? null,
    deletions: file.deletions ?? null,
    changes: file.changes ?? null,
    previous_filename: file.previous_filename ?? null,
    has_patch: file.patch != null,
    ...(includePatch ? { patch: file.patch ?? null } : {}),
  }));
}

const githubViewerSchema = z.object({
  node_id: z.string().min(1).max(256),
  login: z.string().min(1).max(100),
  avatar_url: z.string().url().max(2_048).nullable(),
  html_url: z.string().url().max(2_048).nullable(),
});

const githubPlanSchema = z.object({
  login: z.string().default(""),
  plan: z.object({ name: z.string().optional() }).optional(),
});

const githubIssueCommentSchema = z.object({
  node_id: z.string().min(1).max(256),
  html_url: z.string().url().max(2_048),
  created_at: z.string().datetime({ offset: true }),
});

function unknownCommentOutcome(): GithubPullRequestMutationClientError {
  return new GithubPullRequestMutationClientError(
    "remote_unavailable",
    "The outcome of the GitHub pull request action is unknown.",
    "unknown",
    "other",
  );
}

/**
 * A failed `gh pr comment` may have uploaded files or even posted before it failed, so only GitHub's own
 * refusals count as a definite failure; anything else leaves the outcome unknown.
 */
function attachCommandError(error: unknown, signal: AbortSignal): GithubPullRequestMutationClientError {
  const normalized = normalizeCommandError(error, signal);
  const refusal: Partial<Record<PullRequestErrorCode, GithubPullRequestMutationFailureKind>> = {
    unauthenticated: "other",
    forbidden: "permission",
    not_found: "other",
    rate_limited: "rate_limited",
  };
  const kind = refusal[normalized.code];
  if (!kind) return unknownCommentOutcome();
  return new GithubPullRequestMutationClientError(
    normalized.code,
    safeMutationErrorMessage(normalized.code, kind),
    "definite",
    kind,
    normalized.retryAfterSeconds,
    normalized.resetAt,
  );
}

/**
 * The GitHub host a profile URL belongs to. `gh api user` runs against whichever host the CLI is signed in to, and
 * the profile URL is the one place that response names it.
 */
function hostOfProfileUrl(profileUrl: string | null): { host?: string } {
  if (!profileUrl) return {};
  const host = new URL(profileUrl).hostname.toLowerCase();
  return host ? { host } : {};
}

function planTier(name: string | undefined): "free" | "paid" {
  return name && name.toLowerCase() !== "free" ? "paid" : "free";
}

/** GitHub Enterprise Server stamps every API response with its version; github.com never does. */
function isEnterpriseResponse(headers: string): boolean {
  return /^x-github-enterprise-version:/im.test(headers);
}

function ghVersionAtLeast(output: string, minimum: readonly [number, number, number]): boolean {
  const match = /gh version (\d+)\.(\d+)\.(\d+)/.exec(output);
  if (!match) return false;
  const found = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let index = 0; index < 3; index += 1) {
    if (found[index]! !== minimum[index]!) return found[index]! > minimum[index]!;
  }
  return true;
}

const githubGraphqlEnvelopeSchema = z.object({
  data: z.record(z.unknown()).optional(),
  errors: z
    .array(z.object({ message: z.string().min(1).max(1_024) }))
    .max(20)
    .optional(),
});

const githubMutationEnvelopeSchema = z.object({
  data: z.record(z.unknown()).nullable().optional(),
  errors: z
    .array(z.object({ message: z.string().min(1).max(1_024) }))
    .max(20)
    .optional(),
});

const githubSearchPageSchema = z.object({
  nodes: z.array(z.unknown()).max(50),
  pageInfo: z.object({
    hasNextPage: z.boolean(),
    endCursor: z
      .string()
      .min(1)
      .max(PULL_REQUEST_CURSOR_COMPONENT_MAX_LENGTH)
      .nullable(),
  }),
});

const githubViewerTeamsSchema = z.object({
  organizations: z.object({
    nodes: z
      .array(
        z.object({
          teams: z.object({
            nodes: z
              .array(z.object({ id: z.string().min(1).max(256) }).nullable())
              .max(MAX_VIEWER_TEAMS_PER_ORGANIZATION),
          }),
        }).nullable(),
      )
      .max(MAX_VIEWER_ORGANIZATIONS),
  }),
});

const githubRepositorySchema = z.object({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(1_024),
  owner: z.object({ login: z.string().min(1).max(1_024) }),
  pullRequest: z.unknown().nullable(),
});

const githubCodeSnapshotSchema = z.object({
  number: z.number().int().positive().max(2_147_483_647),
  baseRefOid: z.string().regex(/^[0-9a-f]{40,64}$/i),
  headRefOid: z.string().regex(/^[0-9a-f]{40,64}$/i),
});

const githubProjectedFilesSchema = z.array(z.unknown()).max(GITHUB_FILES_PER_PAGE);

const githubProjectedPatchFileSchema = z.object({
  patch: z.string().max(MAX_GITHUB_RESPONSE_BYTES).nullable(),
}).passthrough();

const githubBlobEvidenceSchema = z.object({
  byteSize: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  isBinary: z.boolean().nullable(),
  text: z.string().max(MAX_GITHUB_RESPONSE_BYTES).nullable(),
});

const githubCheckPageSchema = z.object({
  number: z.number().int().positive(),
  headRefOid: z.string().regex(/^[0-9a-f]{40,64}$/i),
  updatedAt: z.string().datetime({ offset: true }),
  commits: z.object({
    nodes: z
      .array(
        z.object({
          commit: z.object({
            oid: z.string().regex(/^[0-9a-f]{40,64}$/i),
            committedDate: z.string().datetime({ offset: true }),
            statusCheckRollup: z
              .object({
                contexts: z.object({
                  nodes: z.array(z.unknown()).max(50),
                  pageInfo: z.object({
                    hasNextPage: z.boolean(),
                    endCursor: z
                      .string()
                      .min(1)
                      .max(PULL_REQUEST_CURSOR_COMPONENT_MAX_LENGTH)
                      .nullable(),
                  }),
                }),
              })
              .nullable(),
          }),
        }),
      )
      .max(1),
  }),
});

const githubConnectionPageSchema = z.object({
  nodes: z.array(z.unknown()).max(50),
  pageInfo: z.object({
    hasNextPage: z.boolean(),
    endCursor: z
      .string()
      .min(1)
      .max(PULL_REQUEST_CURSOR_COMPONENT_MAX_LENGTH)
      .nullable(),
  }),
});

const githubCommentsPageSchema = z.object({
  number: z.number().int().positive(),
  headRefOid: z.string().regex(/^[0-9a-f]{40,64}$/i),
  updatedAt: z.string().datetime({ offset: true }),
  issueComments: githubConnectionPageSchema.optional(),
  reviewThreads: githubConnectionPageSchema.optional(),
});

const githubTimelinePageSchema = z.object({
  id: z.string().min(1).max(256),
  number: z.number().int().positive(),
  url: z.string().max(4_096),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
  author: z.unknown().nullable(),
  headRefOid: z.string().regex(/^[0-9a-f]{40,64}$/i),
  timelineItems: z.object({
    nodes: z.array(z.unknown()).max(50),
    pageInfo: z.object({
      startCursor: z
        .string()
        .min(1)
        .max(PULL_REQUEST_CURSOR_COMPONENT_MAX_LENGTH)
        .nullable(),
      endCursor: z
        .string()
        .min(1)
        .max(PULL_REQUEST_CURSOR_COMPONENT_MAX_LENGTH)
        .nullable(),
      hasPreviousPage: z.boolean(),
      hasNextPage: z.boolean(),
    }),
  }),
  commits: z.object({
    nodes: z
      .array(
        z.object({
          commit: z.object({
            oid: z.string().regex(/^[0-9a-f]{40,64}$/i),
            statusCheckRollup: githubCommitChecksRollupSchema.nullable(),
          }),
        }),
      )
      .max(1),
  }),
});

/** The per-state counts of a rollup's contexts, read without loading any context. */
const GITHUB_CHECK_COUNTS_SELECTION = "checkRunCountsByState { state count } statusContextCountsByState { state count }";

const GITHUB_ACTOR_FIELDS = `fragment PullRequestActorFields on Actor {
  login
  avatarUrl
  url
  ... on Node { id }
}`;

const GITHUB_REVIEWER_FIELDS = `fragment PullRequestReviewerFields on RequestedReviewer {
  __typename
  ... on User { id login avatarUrl url }
  ... on Team { id slug organization { login } }
}`;

const GITHUB_COMMENT_FIELDS = `fragment PullRequestCommentFields on PullRequestReviewComment {
  id
  author { ...PullRequestActorFields }
  body
  bodyHTML
  isMinimized
  minimizedReason
  createdAt
  updatedAt
  url
  commit { oid }
  originalCommit { oid }
}`;

const GITHUB_REVIEW_THREAD_FIELDS = `fragment PullRequestReviewThreadFields on PullRequestReviewThread {
  id
  path
  line
  startLine
  diffSide
  startDiffSide
  originalLine
  originalStartLine
  subjectType
  isResolved
  resolvedBy { ...PullRequestActorFields }
  viewerCanResolve
  viewerCanUnresolve
  viewerCanReply
  isOutdated
  comments(first: 20) {
    totalCount
    nodes { ...PullRequestCommentFields }
  }
}`;

const GITHUB_CODE_SNAPSHOT_QUERY = `query PullRequestCodeSnapshot(
  $repositoryId: ID!
  $number: Int!
) {
  repositoryNode: node(id: $repositoryId) {
    ... on Repository {
      id
      name
      owner { login }
      pullRequest(number: $number) {
        number
        baseRefOid
        headRefOid
      }
    }
  }
}`;

const GITHUB_DETAIL_QUERY = `query PullRequestDetail($repositoryId: ID!, $number: Int!) {
  repositoryNode: node(id: $repositoryId) {
    ... on Repository {
      id
      name
      owner { login }
      pullRequest(number: $number) {
        id
        number
        url
        title
        body
        bodyHTML
        state
        isDraft
        additions
        deletions
        changedFiles
        createdAt
        updatedAt
        closedAt
        mergedAt
        mergeCommit { oid url }
        mergeable
        mergeStateStatus
        viewerCanMergeAsAdmin
        viewerCanEnableAutoMerge
        viewerCanDisableAutoMerge
        isMergeQueueEnabled
        autoMergeRequest { mergeMethod }
        reviewDecision
        repository {
          mergeCommitAllowed
          squashMergeAllowed
          rebaseMergeAllowed
          viewerDefaultMergeMethod
          viewerPermission
          autoMergeAllowed
        }
        author { ...PullRequestActorFields }
        headRefName
        headRefOid
        headRepository { id name owner { login } }
        baseRefName
        baseRefOid
        comments { totalCount }
        reviewThreads { totalCount }
        reviewRequests(first: 50) {
          nodes { requestedReviewer { ...PullRequestReviewerFields } }
        }
        labels(first: 100) { nodes { id name } }
        latestReviews(first: 50) {
          nodes {
            state
            submittedAt
            author { ...PullRequestActorFields }
          }
        }
        commits(last: 1) {
          nodes {
            commit {
              oid
              statusCheckRollup {
                state
                contexts(first: 100) {
                  totalCount ${GITHUB_CHECK_COUNTS_SELECTION}
                  nodes {
                    __typename
                    ... on CheckRun {
                      name status conclusion databaseId
                      checkSuite { databaseId app { databaseId } workflowRun { workflow { databaseId } } }
                    }
                    ... on StatusContext { context state }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
${GITHUB_ACTOR_FIELDS}
${GITHUB_REVIEWER_FIELDS}`;

const GITHUB_CHECKS_QUERY = `query PullRequestChecks(
  $repositoryId: ID!
  $number: Int!
  $limit: Int!
  $cursor: String
) {
  repositoryNode: node(id: $repositoryId) {
    ... on Repository {
      id
      name
      owner { login }
      pullRequest(number: $number) {
        number
        headRefOid
        updatedAt
        commits(last: 1) {
          nodes {
            commit {
              oid
              committedDate
              statusCheckRollup {
                contexts(first: $limit, after: $cursor) {
                  nodes {
                    __typename
                    ... on CheckRun {
                      id
                      databaseId
                      checkSuite { databaseId app { databaseId } workflowRun { workflow { databaseId } } }
                      name
                      status
                      conclusion
                      detailsUrl
                      startedAt
                      completedAt
                    }
                    ... on StatusContext {
                      id
                      context
                      state
                      targetUrl
                      createdAt
                    }
                  }
                  pageInfo { hasNextPage endCursor }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

const GITHUB_COMMENTS_QUERY = `query PullRequestComments(
  $repositoryId: ID!
  $number: Int!
  $issueLimit: Int!
  $issueCursor: String
  $includeIssue: Boolean!
  $threadLimit: Int!
  $threadCursor: String
  $includeThreads: Boolean!
) {
  repositoryNode: node(id: $repositoryId) {
    ... on Repository {
      id
      name
      owner { login }
      pullRequest(number: $number) {
        number
        headRefOid
        updatedAt
        issueComments: comments(
          first: $issueLimit
          after: $issueCursor
        ) @include(if: $includeIssue) {
          nodes {
            id
            author { ...PullRequestActorFields }
            body
            bodyHTML
            isMinimized
            minimizedReason
            createdAt
            updatedAt
            url
          }
          pageInfo { hasNextPage endCursor }
        }
        reviewThreads(
          first: $threadLimit
          after: $threadCursor
        ) @include(if: $includeThreads) {
          nodes { ...PullRequestReviewThreadFields }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
}
${GITHUB_ACTOR_FIELDS}
${GITHUB_COMMENT_FIELDS}
${GITHUB_REVIEW_THREAD_FIELDS}`;

const GITHUB_TIMELINE_ITEM_TYPES = `[
  PULL_REQUEST_COMMIT
  PULL_REQUEST_REVIEW
  ISSUE_COMMENT
  PULL_REQUEST_REVIEW_THREAD
  CONVERT_TO_DRAFT_EVENT
  READY_FOR_REVIEW_EVENT
  REVIEW_REQUESTED_EVENT
  REVIEW_REQUEST_REMOVED_EVENT
  HEAD_REF_FORCE_PUSHED_EVENT
  LABELED_EVENT
  UNLABELED_EVENT
  RENAMED_TITLE_EVENT
  MERGED_EVENT
  CLOSED_EVENT
  REOPENED_EVENT
]`;

/**
 * The checks of one commit, read with the commit so its Timeline row carries that commit's own failure and
 * start times. At most 100 checks are read: more are reported as a record limit rather than guessed at.
 */
const GITHUB_COMMIT_CHECKS_SELECTION = `statusCheckRollup {
  state
  contexts(first: 100) {
    totalCount
    nodes {
      __typename
      ... on CheckRun {
        id name status conclusion detailsUrl startedAt completedAt databaseId
        checkSuite { databaseId app { databaseId } workflowRun { workflow { databaseId } } }
      }
      ... on StatusContext { id context state targetUrl createdAt }
    }
  }
}`;

const GITHUB_TIMELINE_SELECTION = `
  nodes {
    __typename
    ... on PullRequestCommit {
      commit {
        id
        oid
        messageHeadline
        committedDate
        url
        author { user { id login avatarUrl url } }
        ${GITHUB_COMMIT_CHECKS_SELECTION}
      }
    }
    ... on PullRequestReview {
      id
      state
      body
      submittedAt
      createdAt
      url
      author { ...PullRequestActorFields }
      commit { oid }
    }
    ... on IssueComment {
      id
      author { ...PullRequestActorFields }
      body
      bodyHTML
      isMinimized
      minimizedReason
      createdAt
      updatedAt
      url
    }
    ... on PullRequestReviewThread { ...PullRequestReviewThreadFields }
    ... on ConvertToDraftEvent { id createdAt actor { ...PullRequestActorFields } }
    ... on ReadyForReviewEvent { id createdAt actor { ...PullRequestActorFields } }
    ... on ReviewRequestedEvent {
      id
      createdAt
      actor { ...PullRequestActorFields }
      requestedReviewer { ...PullRequestReviewerFields }
    }
    ... on ReviewRequestRemovedEvent {
      id
      createdAt
      actor { ...PullRequestActorFields }
      requestedReviewer { ...PullRequestReviewerFields }
    }
    ... on HeadRefForcePushedEvent {
      id
      createdAt
      actor { ...PullRequestActorFields }
      beforeCommit { oid }
      afterCommit { oid }
    }
    ... on LabeledEvent { id createdAt actor { ...PullRequestActorFields } label { name } }
    ... on UnlabeledEvent { id createdAt actor { ...PullRequestActorFields } label { name } }
    ... on RenamedTitleEvent {
      id
      createdAt
      actor { ...PullRequestActorFields }
      previousTitle
      currentTitle
    }
    ... on MergedEvent {
      id
      createdAt
      actor { ...PullRequestActorFields }
      commit { oid }
      mergeRefName
    }
    ... on ClosedEvent { id createdAt actor { ...PullRequestActorFields } }
    ... on ReopenedEvent { id createdAt actor { ...PullRequestActorFields } }
  }
  pageInfo { startCursor endCursor hasPreviousPage hasNextPage }
`;

function timelineQuery(direction: "backward" | "forward"): string {
  const pageArguments = direction === "backward"
    ? "last: $limit, before: $cursor"
    : "first: $limit, after: $cursor";
  return `query PullRequestTimeline(
    $repositoryId: ID!
    $number: Int!
    $limit: Int!
    $cursor: String
  ) {
    repositoryNode: node(id: $repositoryId) {
      ... on Repository {
        id
        name
        owner { login }
        pullRequest(number: $number) {
          id
          number
          url
          createdAt
          updatedAt
          author { ...PullRequestActorFields }
          headRefOid
          timelineItems(
            ${pageArguments}
            itemTypes: ${GITHUB_TIMELINE_ITEM_TYPES}
          ) { ${GITHUB_TIMELINE_SELECTION} }
          commits(last: 1) {
            nodes { commit { oid ${GITHUB_COMMIT_CHECKS_SELECTION} } }
          }
        }
      }
    }
  }
  ${GITHUB_ACTOR_FIELDS}
  ${GITHUB_REVIEWER_FIELDS}
  ${GITHUB_COMMENT_FIELDS}
  ${GITHUB_REVIEW_THREAD_FIELDS}`;
}

const GITHUB_TIMELINE_BACKWARD_QUERY = timelineQuery("backward");
const GITHUB_TIMELINE_FORWARD_QUERY = timelineQuery("forward");

const githubMutationPreflightSchema = z.object({
  viewer: z.object({ id: z.string().min(1).max(256) }),
  repositoryNode: z
    .object({
      id: z.string().min(1).max(256),
      name: z.string().min(1).max(1_024),
      owner: z.object({ login: z.string().min(1).max(1_024) }),
      viewerPermission: z.enum(["READ", "TRIAGE", "WRITE", "MAINTAIN", "ADMIN"]).nullable(),
      mergeCommitAllowed: z.boolean(),
      squashMergeAllowed: z.boolean(),
      rebaseMergeAllowed: z.boolean(),
      autoMergeAllowed: z.boolean(),
      pullRequest: z
        .object({
          id: z.string().min(1).max(256),
          number: z.number().int().positive().max(2_147_483_647),
          state: z.enum(["OPEN", "CLOSED", "MERGED"]),
          isDraft: z.boolean(),
          baseRefOid: z.string().regex(/^[0-9a-f]{40,64}$/i),
          headRefOid: z.string().regex(/^[0-9a-f]{40,64}$/i),
          locked: z.boolean(),
          mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
          mergeStateStatus: z.string().min(1).max(64),
          viewerCanUpdate: z.boolean(),
          viewerCanClose: z.boolean(),
          viewerCanReopen: z.boolean(),
          viewerCanMergeAsAdmin: z.boolean(),
          viewerCanEnableAutoMerge: z.boolean(),
          viewerCanDisableAutoMerge: z.boolean(),
          isMergeQueueEnabled: z.boolean(),
          viewerDidAuthor: z.boolean(),
        })
        .nullable(),
    })
    .nullable(),
  replyNodes: z.array(z.unknown()).max(100),
});

const githubMutationReplyThreadSchema = z.object({
  id: z.string().min(1).max(256),
  isOutdated: z.boolean(),
  isResolved: z.boolean(),
  viewerCanReply: z.boolean(),
  viewerCanResolve: z.boolean(),
  viewerCanUnresolve: z.boolean(),
  pullRequest: z.object({ id: z.string().min(1).max(256) }),
});

const githubThreadResolutionMutationSchema = z.object({
  thread: z.object({
    id: z.string().min(1).max(256),
    isResolved: z.boolean(),
    // Parsed by normalizeGithubActor, which treats a malformed actor as absent.
    resolvedBy: z.unknown(),
  }),
});
const githubThreadReplyMutationSchema = z.object({
  comment: z.object({
    id: z.string().min(1).max(256),
    url: z.string().max(4_096),
    createdAt: z.string().datetime({ offset: true }),
  }),
});

const githubCommentMutationSchema = z.object({
  commentEdge: z.object({
    node: z.object({
      id: z.string().min(1).max(256),
      url: z.string().max(4_096),
      createdAt: z.string().datetime({ offset: true }),
    }),
  }),
});
const githubBeginReviewMutationSchema = z.object({
  pullRequestReview: z.object({
    id: z.string().min(1).max(256),
    pullRequest: z.object({ id: z.string().min(1).max(256) }),
  }),
});
const githubReviewDraftThreadMutationSchema = z.object({
  thread: z.object({ id: z.string().min(1).max(256) }),
});
const githubReviewDraftReplyMutationSchema = z.object({
  comment: z.object({ id: z.string().min(1).max(256) }),
});
const githubSubmitReviewMutationSchema = z.object({
  pullRequestReview: z.object({
    id: z.string().min(1).max(256),
    url: z.string().max(4_096),
    state: z.enum(["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED", "PENDING"]),
    submittedAt: z.string().datetime({ offset: true }),
  }),
});
const githubDeleteReviewMutationSchema = z.object({
  pullRequestReview: z.object({ id: z.string().min(1).max(256) }),
});
const githubLifecycleMutationSchema = z.object({
  pullRequest: z.object({
    id: z.string().min(1).max(256),
    state: z.enum(["OPEN", "CLOSED", "MERGED"]),
    isDraft: z.boolean(),
  }),
});
const githubAutoMergeMutationSchema = z.object({
  pullRequest: z.object({
    id: z.string().min(1).max(256),
    autoMergeRequest: z.object({ mergeMethod: z.enum(["MERGE", "SQUASH", "REBASE"]) }).nullable(),
  }),
});
const githubMergeMutationSchema = z.object({
  pullRequest: z.object({
    id: z.string().min(1).max(256),
    state: z.literal("MERGED"),
    mergeCommit: z
      .object({
        oid: z.string().regex(/^[0-9a-f]{40,64}$/i),
        url: z.string().max(4_096),
      })
      .nullable(),
  }),
});

const GITHUB_MUTATION_PREFLIGHT_QUERY = `query PullRequestMutationPreflight(
  $repositoryId: ID!
  $number: Int!
  $replyThreadIds: [ID!]!
) {
  viewer { id }
  repositoryNode: node(id: $repositoryId) {
    ... on Repository {
      id
      name
      owner { login }
      viewerPermission
      mergeCommitAllowed
      squashMergeAllowed
      rebaseMergeAllowed
      autoMergeAllowed
      pullRequest(number: $number) {
        id
        number
        state
        isDraft
        baseRefOid
        headRefOid
        locked
        mergeable
        mergeStateStatus
        viewerCanUpdate
        viewerCanClose
        viewerCanReopen
        viewerCanMergeAsAdmin
        viewerCanEnableAutoMerge
        viewerCanDisableAutoMerge
        isMergeQueueEnabled
        viewerDidAuthor
      }
    }
  }
  replyNodes: nodes(ids: $replyThreadIds) {
    ... on PullRequestReviewThread {
      id
      isOutdated
      isResolved
      viewerCanReply
      viewerCanResolve
      viewerCanUnresolve
      pullRequest { id }
    }
  }
}`;

const GITHUB_POST_COMMENT_MUTATION = `mutation PostPullRequestComment($input: AddCommentInput!) {
  addComment(input: $input) {
    commentEdge { node { id url createdAt } }
  }
}`;
const GITHUB_RESOLVE_THREAD_MUTATION = `mutation ResolveReviewThread($input: ResolveReviewThreadInput!) {
  resolveReviewThread(input: $input) {
    thread { id isResolved resolvedBy { ...PullRequestActorFields } }
  }
}
${GITHUB_ACTOR_FIELDS}`;
const GITHUB_UNRESOLVE_THREAD_MUTATION = `mutation UnresolveReviewThread($input: UnresolveReviewThreadInput!) {
  unresolveReviewThread(input: $input) {
    thread { id isResolved resolvedBy { ...PullRequestActorFields } }
  }
}
${GITHUB_ACTOR_FIELDS}`;
// With no pullRequestReviewId the reply is posted at once instead of joining a pending review.
const GITHUB_REPLY_TO_THREAD_MUTATION = `mutation ReplyToPullRequestReviewThread($input: AddPullRequestReviewThreadReplyInput!) {
  addPullRequestReviewThreadReply(input: $input) { comment { id url createdAt } }
}`;
const GITHUB_BEGIN_REVIEW_MUTATION =`mutation BeginPullRequestReview($input: AddPullRequestReviewInput!) {
  addPullRequestReview(input: $input) { pullRequestReview { id pullRequest { id } } }
}`;
const GITHUB_SUBMIT_REVIEW_MUTATION = `mutation SubmitPullRequestReview($input: SubmitPullRequestReviewInput!) {
  submitPullRequestReview(input: $input) {
    pullRequestReview { id url state submittedAt }
  }
}`;
const GITHUB_DELETE_REVIEW_MUTATION = `mutation DeletePendingPullRequestReview($input: DeletePullRequestReviewInput!) {
  deletePullRequestReview(input: $input) { pullRequestReview { id } }
}`;
const GITHUB_READY_MUTATION = `mutation MarkPullRequestReady($input: MarkPullRequestReadyForReviewInput!) {
  markPullRequestReadyForReview(input: $input) { pullRequest { id state isDraft } }
}`;
const GITHUB_DRAFT_MUTATION = `mutation ConvertPullRequestToDraft($input: ConvertPullRequestToDraftInput!) {
  convertPullRequestToDraft(input: $input) { pullRequest { id state isDraft } }
}`;
const GITHUB_CLOSE_MUTATION = `mutation ClosePullRequest($input: ClosePullRequestInput!) {
  closePullRequest(input: $input) { pullRequest { id state isDraft } }
}`;
const GITHUB_REOPEN_MUTATION = `mutation ReopenPullRequest($input: ReopenPullRequestInput!) {
  reopenPullRequest(input: $input) { pullRequest { id state isDraft } }
}`;
const GITHUB_ENABLE_AUTO_MERGE_MUTATION = `mutation EnablePullRequestAutoMerge($input: EnablePullRequestAutoMergeInput!) {
  enablePullRequestAutoMerge(input: $input) {
    pullRequest { id autoMergeRequest { mergeMethod } }
  }
}`;
const GITHUB_DISABLE_AUTO_MERGE_MUTATION = `mutation DisablePullRequestAutoMerge($input: DisablePullRequestAutoMergeInput!) {
  disablePullRequestAutoMerge(input: $input) {
    pullRequest { id autoMergeRequest { mergeMethod } }
  }
}`;
const GITHUB_MERGE_MUTATION = `mutation MergePullRequest($input: MergePullRequestInput!) {
  mergePullRequest(input: $input) {
    pullRequest { id state mergeCommit { oid url } }
  }
}`;

/** Result returned by the injectable GitHub command runner. */
export interface GithubPullRequestCommandResult {
  stdout: string;
  stderr: string;
}

/** Command runner seam used to test GitHub requests without remote writes. */
export interface GithubPullRequestCommandRunner {
  /** Invalidate remote reads for one observed pull request. */
  invalidatePullRequestCache?: (owner: string, repository: string, number: number) => void;
  run(
    args: readonly string[],
    options: {
      signal: AbortSignal;
      timeoutMs: number;
      maxBuffer: number;
      stdin?: string;
      cwd?: string;
    },
  ): Promise<GithubPullRequestCommandResult>;
}

/** Planned GraphQL document and variables for one bounded inbox page. */
export interface GithubPullRequestQueryPlan {
  query: string;
  variables: Readonly<Record<string, string | number | null>>;
  buckets: readonly PullRequestRemoteBucket[];
  includesViewerTeams: boolean;
}

/** Typed failure raised by the GitHub pull request adapter. */
export class GithubPullRequestClientError extends Error {
  constructor(
    readonly code: PullRequestErrorCode,
    message: string,
    readonly retryAfterSeconds?: number,
    readonly resetAt?: string,
  ) {
    super(message);
    this.name = "GithubPullRequestClientError";
  }
}

/** Provider failure categories needed to preserve mutation outcome semantics. */
export type GithubPullRequestMutationFailureKind =
  | "permission"
  | "head_changed"
  | "merge_blocked"
  | "rate_limited"
  | "other";

/** How a definite HTTP 4xx refusal of a REST write reaches the viewer, by status. */
function restRefusal(status: number, rateLimited: boolean): {
  code: PullRequestErrorCode;
  message: string;
  kind: GithubPullRequestMutationFailureKind;
} {
  if (status === 429 || rateLimited) {
    return { code: "rate_limited", message: safeMutationErrorMessage("rate_limited", "rate_limited"), kind: "rate_limited" };
  }
  switch (status) {
    case 403:
      return { code: "forbidden", message: safeMutationErrorMessage("forbidden", "permission"), kind: "permission" };
    case 401:
      return { code: "unauthenticated", message: safeErrorMessage("unauthenticated"), kind: "other" };
    case 404:
      return { code: "not_found", message: "GitHub could not find the pull request.", kind: "other" };
    default:
      return { code: "invalid_input", message: "GitHub refused the review request withdrawal.", kind: "other" };
  }
}

/**
 * A failed `gh api` REST write. Only an HTTP 4xx answer proves GitHub refused it; a timeout, a cancel, a
 * 5xx, or no status at all may have applied the change, so those stay an unknown outcome.
 */
function restMutationError(error: unknown, signal: AbortSignal): GithubPullRequestMutationClientError {
  const normalized = normalizeCommandError(error, signal);
  const parsed = commandErrorSchema.safeParse(error);
  const diagnostic = parsed.success ? commandErrorDiagnostic(parsed.data) : "";
  const status = Number(/\(HTTP (\d{3})\)/.exec(diagnostic)?.[1] ?? 0);
  if (status < 400 || status >= 500) {
    return new GithubPullRequestMutationClientError(
      normalized.code,
      "The outcome of the GitHub pull request action is unknown.",
      "unknown",
      "other",
      normalized.retryAfterSeconds,
      normalized.resetAt,
    );
  }
  const refusal = restRefusal(status, status === 403 && mutationFailureKind(diagnostic) === "rate_limited");
  return new GithubPullRequestMutationClientError(
    refusal.code, refusal.message, "definite", refusal.kind,
    refusal.kind === "rate_limited" ? normalized.retryAfterSeconds : undefined,
    refusal.kind === "rate_limited" ? normalized.resetAt : undefined,
  );
}

function unknownMutationOutcome(): GithubPullRequestMutationClientError {
  return new GithubPullRequestMutationClientError(
    "remote_unavailable",
    "The outcome of the GitHub pull request action is unknown.",
    "unknown",
    "other",
  );
}

/** Typed mutation failure that distinguishes definite rejection from an unknown outcome. */
export class GithubPullRequestMutationClientError extends GithubPullRequestClientError {
  constructor(
    code: PullRequestErrorCode,
    message: string,
    readonly outcome: "definite" | "unknown",
    readonly failureKind: GithubPullRequestMutationFailureKind,
    retryAfterSeconds?: number,
    resetAt?: string,
  ) {
    super(code, message, retryAfterSeconds, resetAt);
    this.name = "GithubPullRequestMutationClientError";
  }
}

class ExecFileGithubCommandRunner implements GithubPullRequestCommandRunner {
  run(
    args: readonly string[],
    options: {
      signal: AbortSignal;
      timeoutMs: number;
      maxBuffer: number;
      stdin?: string;
      cwd?: string;
    },
  ): Promise<GithubPullRequestCommandResult> {
    return new Promise((resolve, reject) => {
      const child = NodeChildProcess.execFile(
        "gh",
        [...args],
        {
          encoding: "utf8",
          windowsHide: true,
          timeout: options.timeoutMs,
          maxBuffer: options.maxBuffer,
          signal: options.signal,
          cwd: options.cwd,
        },
        (error, stdout, stderr) => {
          if (error) {
            reject(Object.assign(error, { stdout, stderr }));
            return;
          }
          resolve({ stdout, stderr });
        },
      );
      if (options.stdin !== undefined) {
        // The exec callback owns process failure; an early CLI exit can close stdin first.
        child.stdin?.on("error", () => undefined);
        child.stdin?.end(options.stdin);
      }
    });
  }
}

const bucketRelationshipQualifier: Record<PullRequestRemoteBucket, string> = {
  authored: "author:@me",
  reviewRequested: "review-requested:@me",
  reviewed: "reviewed-by:@me",
};

function selectedBuckets(request: PullRequestRemoteListRequest): PullRequestRemoteBucket[] {
  const selected = new Set(request.relationships);
  const buckets: PullRequestRemoteBucket[] = [];
  if (selected.has("authored") && request.cursors.authored !== null) {
    buckets.push("authored");
  }
  if (
    request.cursors.reviewRequested !== null &&
    (
      selected.has("direct_review_requested") ||
      (request.teamRequestsAllowed && selected.has("team_review_requested"))
    )
  ) {
    buckets.push("reviewRequested");
  }
  if (selected.has("reviewed") && request.cursors.reviewed !== null) {
    buckets.push("reviewed");
  }
  return buckets;
}

function stateQualifier(states: readonly PullRequestState[]): string {
  const selected = new Set(states);
  if (selected.size === 3) return "";
  if (selected.size === 1) {
    if (selected.has("open")) return "is:open";
    if (selected.has("merged")) return "is:merged";
    return "is:closed is:unmerged";
  }
  if (!selected.has("open")) return "is:closed";
  if (!selected.has("merged")) return "is:unmerged";
  return "(is:open OR is:merged)";
}

function targetQueryVariables(request: RepositoryPullRequestTargetsRequest): GithubGraphqlVariables {
  const query = request.query?.trim();
  const paging = { first: request.limit ?? 30, after: request.cursor ?? null };
  const states = request.states ?? ["open"];
  if (query) {
    return {
      ...paging,
      query: [`repo:${request.owner}/${request.name}`, "is:pr", stateQualifier(states), query].filter(Boolean).join(" "),
    };
  }
  return {
    ...paging,
    owner: request.owner,
    name: request.name,
    states: states.map((state) => state.toUpperCase()),
  };
}

function bucketField(bucket: PullRequestRemoteBucket): string {
  return `${bucket}: search(
      query: $${bucket}Query
      type: ISSUE
      first: $${bucket}First
      after: $${bucket}Cursor
    ) {
      nodes {
        ... on PullRequest {
          ...PullRequestInboxNode
        }
      }
      pageInfo { hasNextPage endCursor }
    }`;
}

/** Build one GraphQL request containing every selected relationship bucket. */
export function buildGithubPullRequestQuery(
  request: PullRequestRemoteListRequest,
): GithubPullRequestQueryPlan {
  const buckets = selectedBuckets(request);
  const includesViewerTeams =
    request.teamRequestsAllowed &&
    request.relationships.includes("team_review_requested") &&
    buckets.includes("reviewRequested");
  if (buckets.length === 0) {
    return { query: "", variables: {}, buckets, includesViewerTeams };
  }

  const variables: Record<string, string | number | null> = {};
  const variableDefinitions: string[] = [];
  const pageSize = Math.floor(request.limit / buckets.length);
  let remainder = request.limit % buckets.length;

  if (includesViewerTeams) {
    variableDefinitions.push("$viewerLogin: String!");
    variables.viewerLogin = request.viewer.actor.login;
  }

  for (const bucket of buckets) {
    const count = pageSize + (remainder > 0 ? 1 : 0);
    remainder = Math.max(0, remainder - 1);
    variableDefinitions.push(
      `$${bucket}Query: String!`,
      `$${bucket}First: Int!`,
      `$${bucket}Cursor: String`,
    );
    // Search is applied after normalization because GitHub free text does not
    // cover branch, repository, and actor fields with the inbox's semantics.
    variables[`${bucket}Query`] = [
      "is:pr",
      bucketRelationshipQualifier[bucket],
      stateQualifier(request.states),
      "sort:updated-desc",
    ]
      .filter(Boolean)
      .join(" ");
    variables[`${bucket}First`] = count;
    variables[`${bucket}Cursor`] = request.cursors[bucket] ?? null;
  }

  const viewerTeamsField = includesViewerTeams
    ? `viewerTeams: viewer {
      organizations(first: ${MAX_VIEWER_ORGANIZATIONS}) {
        nodes {
          teams(
            first: ${MAX_VIEWER_TEAMS_PER_ORGANIZATION}
            userLogins: [$viewerLogin]
          ) { nodes { id } }
        }
      }
    }`
    : "";
  const query = `query PullRequestInbox(${variableDefinitions.join(", ")}) {
    ${viewerTeamsField}
    ${buckets.map(bucketField).join("\n    ")}
  }

  fragment PullRequestInboxNode on PullRequest {
    id
    number
    url
    title
    state
    isDraft
    additions
    deletions
    updatedAt
    author {
      login
      avatarUrl
      url
      ... on Node { id }
    }
    repository { id name owner { login } }
    headRefName
    headRefOid
    headRepository { name owner { login } }
    baseRefName
    baseRefOid
    baseRepository { defaultBranchRef { name } }
    comments { totalCount }
    commits(last: 1) {
      nodes { commit { statusCheckRollup { state contexts(first: 0) { ${GITHUB_CHECK_COUNTS_SELECTION} } } } }
    }
    reviewRequests(first: 50) {
      nodes {
        requestedReviewer {
          __typename
          ... on User { id login }
          ... on Team { id slug organization { login } }
        }
      }
    }
  }`;

  return { query, variables, buckets, includesViewerTeams };
}

function parseIncludedResponse(stdout: string): { headers: string; body: unknown } {
  const includedMatch = /^(?<headers>[\s\S]*?)(?:\r?\n){2}(?<body>\{[\s\S]*\})\s*$/.exec(stdout);
  const headers = includedMatch?.groups?.headers ?? "";
  const rawBody = includedMatch?.groups?.body ?? stdout;
  try {
    return { headers, body: JSON.parse(rawBody) as unknown };
  } catch {
    throw new GithubPullRequestClientError(
      "remote_unavailable",
      "GitHub returned an invalid response.",
    );
  }
}

function parseMutationResponse(stdout: unknown): {
  data: Record<string, unknown>;
  errors: string[];
} | null {
  if (typeof stdout !== "string") return null;
  try {
    const envelope = githubMutationEnvelopeSchema.safeParse(
      parseIncludedResponse(stdout).body,
    );
    if (!envelope.success) return null;
    return {
      data: envelope.data.data ?? {},
      errors: envelope.data.errors?.map((error) => error.message) ?? [],
    };
  } catch {
    return null;
  }
}

function parseScopes(headers: string): string[] {
  const match = /^x-oauth-scopes:\s*(.*)$/im.exec(headers);
  if (!match) return [];
  return match[1]
    .split(",")
    .map((scope) => scope.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 100);
}

function classifyErrorMessage(message: string): PullRequestErrorCode {
  const normalized = message.toLowerCase();
  const classification = githubErrorClassifications.find((entry) =>
    entry.fragments.some((fragment) => normalized.includes(fragment)));
  if (classification) return classification.code;
  return "remote_unavailable";
}

const githubErrorClassifications: ReadonlyArray<{
  code: PullRequestErrorCode;
  fragments: readonly string[];
}> = [
  { code: "not_found", fragments: ["could not resolve to a pullrequest"] },
  { code: "unauthenticated", fragments: ["not logged", "authentication", "http 401"] },
  { code: "rate_limited", fragments: ["rate limit", "secondary rate"] },
  { code: "forbidden", fragments: ["forbidden", "http 403", "resource not accessible"] },
  { code: "stale_cursor", fragments: ["invalid cursor", "cursor is invalid", "cursor specified in an after argument", "invalid value for cursor"] },
];

function safeErrorMessage(code: PullRequestErrorCode): string {
  switch (code) {
    case "unauthenticated":
      return "GitHub authentication is required.";
    case "rate_limited":
      return "GitHub rate limited the pull request request.";
    case "forbidden":
      return "GitHub denied access to pull request data.";
    case "stale_cursor":
      return "The pull request cursor is no longer valid.";
    case "cancelled":
      return "The pull request request was cancelled.";
    default:
      return "GitHub pull request data is unavailable.";
  }
}

const commandErrorSchema = z.object({
  message: z.string().optional(), stderr: z.string().optional(), stdout: z.string().optional(),
  code: z.union([z.number(), z.string()]).optional(), name: z.string().optional(),
});

function normalizeCommandError(error: unknown, signal: AbortSignal): GithubPullRequestClientError {
  const parsed = commandErrorSchema.safeParse(error);
  const commandError = parsed.success ? parsed.data : {};
  if (isAbortedCommand(signal, commandError)) {
    return new GithubPullRequestClientError("cancelled", safeErrorMessage("cancelled"));
  }
  const diagnostic = commandErrorDiagnostic(commandError);
  const code = commandError?.code === 4 ? "unauthenticated" : classifyErrorMessage(diagnostic);
  return new GithubPullRequestClientError(
    code, safeErrorMessage(code), undefined,
    code === "rate_limited" ? rateLimitResetAt(`${commandError.stdout ?? ""}\n${diagnostic}`) : undefined,
  );
}

/**
 * GitHub answers a comparison of commits that no longer share history, or of an unreachable commit, with 404 or
 * 422. Both mean the compared commit is gone from the pull request, which is a normal answer rather than a failure.
 */
function isMissingComparison(error: unknown): boolean {
  const parsed = commandErrorSchema.safeParse(error);
  if (!parsed.success) return false;
  return /\bhttp (404|422)\b/i.test(commandErrorDiagnostic(parsed.data));
}

function rateLimitResetAt(headers: string): string | undefined {
  const seconds = /^x-ratelimit-reset:\s*(\d+)\s*$/im.exec(headers)?.[1];
  if (!seconds) return undefined;
  const time = Number(seconds) * 1000;
  return Number.isSafeInteger(time) && time <= 8_640_000_000_000_000 ? new Date(time).toISOString() : undefined;
}

function isAbortedCommand(
  signal: AbortSignal,
  error: { code?: string | number; name?: string },
): boolean {
  return signal.aborted || error?.code === "ABORT_ERR" || error?.name === "AbortError";
}

function commandErrorDiagnostic(error: { message?: string; stderr?: string }): string {
  return `${error?.message ?? ""}\n${error?.stderr ?? ""}`.slice(0, 8_192);
}

function bucketRelationships(
  bucket: PullRequestRemoteBucket,
  input: unknown,
  request: PullRequestRemoteListRequest,
  viewerTeamNodeIds: ReadonlySet<string>,
): PullRequestRelationship[] {
  if (bucket === "authored") return ["authored"];
  if (bucket === "reviewed") return ["reviewed"];
  const node = parseGithubPullRequestNode(input);
  return node
    ? normalizeGithubRequestedRelationships(
        node,
        request.viewer.actor.login,
        request.teamRequestsAllowed,
        viewerTeamNodeIds,
      )
    : [];
}

function parseViewerTeamNodeIds(
  input: unknown,
  required: boolean,
): ReadonlySet<string> {
  if (!required) return new Set();
  const viewerTeams = githubViewerTeamsSchema.safeParse(input);
  if (!viewerTeams.success) {
    throw new GithubPullRequestClientError(
      "remote_unavailable",
      "GitHub returned invalid viewer team data.",
    );
  }

  return new Set(
    viewerTeams.data.organizations.nodes.flatMap((organization) =>
      organization?.teams.nodes.flatMap((team) => (team ? [team.id] : [])) ?? [],
    ),
  );
}

type GithubGraphqlVariables = Readonly<Record<string, string | number | boolean | null | readonly string[]>>;

function graphqlArgs(query: string, variables: GithubGraphqlVariables): string[] {
  const args = ["api", "graphql", "-i", "-f", `query=${query}`];
  for (const [name, value] of Object.entries(variables)) {
    if (Array.isArray(value)) {
      for (const item of value) args.push("-f", `${name}[]=${item}`);
      continue;
    }
    args.push(
      typeof value === "string" ? "-f" : "-F",
      `${name}=${value === null ? "null" : String(value)}`,
    );
  }
  return args;
}

function parseGraphqlData(stdout: string): Record<string, unknown> {
  const response = parseIncludedResponse(stdout);
  const parsedJson = response.body;
  const envelope = githubGraphqlEnvelopeSchema.safeParse(parsedJson);
  if (!envelope.success) {
    throw new GithubPullRequestClientError(
      "remote_unavailable",
      "GitHub returned invalid pull request data.",
    );
  }
  if (envelope.data.errors?.length) {
    const code = classifyErrorMessage(envelope.data.errors[0].message);
    throw new GithubPullRequestClientError(
      code, safeErrorMessage(code), undefined,
      code === "rate_limited" ? rateLimitResetAt(response.headers) : undefined,
    );
  }
  if (!envelope.data.data) {
    throw new GithubPullRequestClientError(
      "remote_unavailable",
      "GitHub returned no pull request data.",
    );
  }
  return envelope.data.data;
}

function pullRequestRepository(
  data: Record<string, unknown>,
  request: { identity: { repositoryNodeId: string; owner: string; repository: string } },
) {
  if (data.repositoryNode === null || data.repositoryNode === undefined) {
    throw new GithubPullRequestClientError("not_found", "The pull request was not found.");
  }
  const repository = githubRepositorySchema.safeParse(data.repositoryNode);
  if (!repository.success) {
    throw new GithubPullRequestClientError(
      "remote_unavailable",
      "GitHub returned invalid pull request repository data.",
    );
  }
  if (
    repository.data.id !== request.identity.repositoryNodeId
    || repository.data.name.toLocaleLowerCase()
      !== request.identity.repository.toLocaleLowerCase()
    || repository.data.owner.login.toLocaleLowerCase()
      !== request.identity.owner.toLocaleLowerCase()
  ) {
    throw new GithubPullRequestClientError(
      "remote_unavailable",
      "GitHub returned mismatched pull request repository data.",
    );
  }
  if (repository.data.pullRequest === null) {
    throw new GithubPullRequestClientError("not_found", "The pull request was not found.");
  }
  return repository.data.pullRequest;
}

function assertPullRequestNumber(number: number, expected: number): void {
  if (number !== expected) {
    throw new GithubPullRequestClientError(
      "remote_unavailable",
      "GitHub returned mismatched pull request data.",
    );
  }
}

function detailVariables(request: PullRequestRemoteDetailRequest): GithubGraphqlVariables {
  return {
    repositoryId: request.identity.repositoryNodeId,
    number: request.identity.number,
  };
}

/** A comparison fixed by its oids, read from its own endpoint instead of the pull request's file list. */
type GithubFixedComparison =
  | { kind: "commit"; oid: string }
  | { kind: "range"; baseOid: string; headOid: string };

function githubRepositoryPath(identity: PullRequestRemoteFilesRequest["identity"]): string {
  return `repos/${encodeURIComponent(identity.owner)}/${encodeURIComponent(identity.repository)}`;
}

/**
 * Arguments for one page of changed files. A commit's own endpoint returns an object that holds the page
 * under `files`, which is selected after parsing the raw response.
 *
 * GitHub's comparison endpoint lists all of its files (at most 300) on its first page of commits and pages only
 * the commits. A range therefore asks for one commit on page 1 and slices the files in TypeScript.
 */
function githubFilesArgs(
  identity: PullRequestRemoteFilesRequest["identity"],
  page: number,
  perPage: number,
  comparison?: GithubFixedComparison,
): string[] {
  const repository = githubRepositoryPath(identity);
  if (comparison?.kind === "range") {
    return [
      "api",
      "--method",
      "GET",
      `${repository}/compare/${encodeURIComponent(comparison.baseOid)}...${encodeURIComponent(comparison.headOid)}`,
      "-F",
      "per_page=1",
      "-F",
      "page=1",
    ];
  }
  return [
    "api",
    "--method",
    "GET",
    comparison
      ? `${repository}/commits/${encodeURIComponent(comparison.oid)}`
      : `${repository}/pulls/${identity.number}/files`,
    "-F",
    `per_page=${perPage}`,
    "-F",
    `page=${page}`,
  ];
}

/**
 * The fixed comparison of a single-commit or net range request, or null for a pull request comparison. Commits
 * never change, so the pull request's own base and head have no bearing on the answer.
 */
function commitComparison(
  request: PullRequestRemoteFilesRequest | PullRequestRemotePatchRequest,
): { baseOid: string; headOid: string } | null {
  if ("commit" in request && request.commit) return request.commit;
  if ("range" in request && request.range) return request.range;
  if (("commitScoped" in request && request.commitScoped) || ("rangeScoped" in request && request.rangeScoped)) {
    return { baseOid: request.baseOid, headOid: request.headOid };
  }
  return null;
}

/** Which endpoint lists the files of a files or patch request, or undefined for the pull request's own list. */
function fixedComparisonOf(
  request: PullRequestRemoteFilesRequest | PullRequestRemotePatchRequest,
): GithubFixedComparison | undefined {
  if ("commit" in request && request.commit) return { kind: "commit", oid: request.commit.headOid };
  if ("commitScoped" in request && request.commitScoped) return { kind: "commit", oid: request.headOid };
  const range = commitComparison(request);
  return range ? { kind: "range", baseOid: range.baseOid, headOid: range.headOid } : undefined;
}

function parseCodeSnapshot(
  data: Record<string, unknown>,
  request: PullRequestRemoteFilesRequest | PullRequestRemotePatchRequest,
): { baseOid: string; headOid: string } {
  const commit = commitComparison(request);
  if (commit) return commit;
  const rawPullRequest = pullRequestRepository(data, request);
  const snapshot = githubCodeSnapshotSchema.safeParse(rawPullRequest);
  if (!snapshot.success) {
    throw new GithubPullRequestClientError(
      "head_missing",
      "The pull request comparison snapshot is unavailable.",
    );
  }
  assertPullRequestNumber(snapshot.data.number, request.identity.number);
  return { baseOid: snapshot.data.baseRefOid, headOid: snapshot.data.headRefOid };
}

function attributeDirectories(path: string): { directories: string[]; complete: boolean } {
  const segments = path.split("/");
  const directories = Array.from(
    { length: Math.max(0, segments.length - 1) },
    (_, index) => segments.slice(0, index + 1).join("/"),
  );
  return directories.length <= MAX_GIT_ATTRIBUTE_FILES - 1
    ? { directories: ["", ...directories], complete: true }
    : { directories: [], complete: false };
}

interface GithubCodeEvidencePlan {
  query: string;
  variables: GithubGraphqlVariables;
  attributeDirectories: string[];
  attributeEvidenceComplete: boolean;
  includesOldBlob: boolean;
  includesNewBlob: boolean;
}

interface GithubPatchEvidence {
  snapshot: { baseOid: string; headOid: string };
  oldBlob: z.infer<typeof githubBlobEvidenceSchema> | null;
  newBlob: z.infer<typeof githubBlobEvidenceSchema> | null;
  attributeFiles: GithubGeneratedAttributeFile[];
  attributeEvidenceComplete: boolean;
}

function assertGithubPatchPosition(position: number): void {
  if (position < 0 || position >= PULL_REQUEST_FILE_MAX_COUNT) {
    throw new GithubPullRequestClientError("invalid_input", "The changed-file locator is invalid.");
  }
}

function matchesGithubPatchSnapshot(
  snapshot: { baseOid: string; headOid: string },
  request: PullRequestRemotePatchRequest,
): boolean {
  return snapshot.baseOid === request.baseOid && snapshot.headOid === request.headOid;
}

function buildGithubCodeEvidencePlan(
  request: PullRequestRemotePatchRequest,
  file: NonNullable<ReturnType<typeof normalizeGithubPullRequestFile>>,
  includeBlobText: boolean,
): GithubCodeEvidencePlan {
  const definitions = ["$repositoryId: ID!", "$number: Int!"];
  const variables: Record<string, string | number | boolean | null> = {
    repositoryId: request.identity.repositoryNodeId,
    number: request.identity.number,
  };
  const fields: string[] = [];
  const includesOldBlob = includeBlobText && file.changeType !== "added";
  const includesNewBlob = includeBlobText && file.changeType !== "deleted";
  if (includesOldBlob) {
    definitions.push("$oldExpression: String!");
    variables.oldExpression = `${request.baseOid}:${file.previousPath ?? file.path}`;
    fields.push("oldBlob: object(expression: $oldExpression) { ...PullRequestCodeBlob }");
  }
  if (includesNewBlob) {
    definitions.push("$newExpression: String!");
    variables.newExpression = `${request.headOid}:${file.path}`;
    fields.push("newBlob: object(expression: $newExpression) { ...PullRequestCodeBlob }");
  }
  const attributes = attributeDirectories(file.path);
  const directories = attributes.directories;
  for (const [index, directory] of directories.entries()) {
    const variable = `attributeExpression${index}`;
    definitions.push(`$${variable}: String!`);
    variables[variable] = `${request.headOid}:${directory ? `${directory}/` : ""}.gitattributes`;
    fields.push(`attribute${index}: object(expression: $${variable}) { ...PullRequestCodeBlob }`);
  }
  return {
    query: `query PullRequestCodeEvidence(${definitions.join(", ")}) {
      repositoryNode: node(id: $repositoryId) {
        ... on Repository {
          id
          name
          owner { login }
          pullRequest(number: $number) { number baseRefOid headRefOid }
          ${fields.join("\n          ")}
        }
      }
    }
    fragment PullRequestCodeBlob on Blob { byteSize isBinary text }`,
    variables,
    attributeDirectories: directories,
    attributeEvidenceComplete: attributes.complete,
    includesOldBlob,
    includesNewBlob,
  };
}

function parseCodeEvidenceRepository(
  data: Record<string, unknown>,
  request: PullRequestRemotePatchRequest,
): Record<string, unknown> {
  const repository = githubRepositorySchema.safeParse(data.repositoryNode);
  if (!repository.success || repository.data.id !== request.identity.repositoryNodeId) {
    throw new GithubPullRequestClientError(
      "remote_unavailable",
      "GitHub returned invalid pull request code evidence.",
    );
  }
  return data.repositoryNode as Record<string, unknown>;
}

function githubPatchEvidenceBlobs(
  repository: Record<string, unknown>,
  plan: GithubCodeEvidencePlan,
): Pick<GithubPatchEvidence, "oldBlob" | "newBlob"> {
  return {
    oldBlob: plan.includesOldBlob ? githubPatchEvidenceBlob(repository.oldBlob) : null,
    newBlob: plan.includesNewBlob ? githubPatchEvidenceBlob(repository.newBlob) : null,
  };
}

function githubPatchEvidenceBlob(value: unknown): z.infer<typeof githubBlobEvidenceSchema> | null {
  if (value === null || value === undefined) return null;
  const parsed = githubBlobEvidenceSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function githubPatchAttributeEvidence(
  repository: Record<string, unknown>,
  plan: GithubCodeEvidencePlan,
): { files: GithubGeneratedAttributeFile[]; complete: boolean } {
  const files: GithubGeneratedAttributeFile[] = [];
  let complete = plan.attributeEvidenceComplete;
  for (const [index, directory] of plan.attributeDirectories.entries()) {
    const raw = repository[`attribute${index}`];
    if (raw === null || raw === undefined) continue;
    const blob = githubPatchEvidenceBlob(raw);
    if (!blob) {
      complete = false;
      continue;
    }
    if (blob.text !== null && blob.isBinary !== true && blob.byteSize <= MAX_GIT_ATTRIBUTE_BYTES) {
      files.push({ directory, text: blob.text });
    } else {
      complete = false;
    }
  }
  return { files, complete };
}

function normalizeGithubPatchEvidence(
  metadata: { file: NonNullable<ReturnType<typeof normalizeGithubPullRequestFile>>; patch: string | null },
  evidence: GithubPatchEvidence,
) {
  return normalizeGithubPullRequestPatch({
    patch: metadata.patch,
    oldText: githubPatchOldText(metadata.file, evidence),
    newText: githubPatchNewText(metadata.file, evidence),
    binary: githubPatchIsBinary(evidence),
    generated: githubPatchIsGenerated(metadata.file.path, evidence),
    blobTooLarge: githubPatchBlobTooLarge(evidence),
  });
}

function githubPatchOldText(
  file: NonNullable<ReturnType<typeof normalizeGithubPullRequestFile>>,
  evidence: GithubPatchEvidence,
): string | null {
  return file.changeType === "added" ? "" : evidence.oldBlob?.text ?? null;
}

function githubPatchNewText(
  file: NonNullable<ReturnType<typeof normalizeGithubPullRequestFile>>,
  evidence: GithubPatchEvidence,
): string | null {
  return file.changeType === "deleted" ? "" : evidence.newBlob?.text ?? null;
}

function githubPatchIsBinary(evidence: GithubPatchEvidence): boolean {
  return evidence.oldBlob?.isBinary === true || evidence.newBlob?.isBinary === true;
}

function githubPatchIsGenerated(
  path: string,
  evidence: GithubPatchEvidence,
): boolean {
  return evidence.attributeEvidenceComplete && isGithubGeneratedPath(path, evidence.attributeFiles);
}

function githubPatchBlobTooLarge(evidence: GithubPatchEvidence): boolean {
  return (evidence.oldBlob?.byteSize ?? 0) > PULL_REQUEST_PATCH_MAX_BYTES
    || (evidence.newBlob?.byteSize ?? 0) > PULL_REQUEST_PATCH_MAX_BYTES;
}

function mergeBoundedData(
  current: PullRequestRemoteCommentsPage["boundedData"],
  next: PullRequestRemoteCommentsPage["boundedData"],
): PullRequestRemoteCommentsPage["boundedData"] {
  if (current?.reason === "byte_limit" || next?.reason === "byte_limit") {
    return { reason: "byte_limit" };
  }
  return current ?? next;
}

interface GithubCommentPageLimits {
  includeIssue: boolean;
  includeThreads: boolean;
  issue: number;
  threads: number;
}

function githubCommentPageLimits(request: PullRequestRemoteCommentsRequest): GithubCommentPageLimits {
  const includeIssue = request.cursors.issueComments !== null;
  const includeThreads = request.cursors.reviewThreads !== null;
  const activeCount = Number(includeIssue) + Number(includeThreads);
  const baseLimit = Math.max(1, Math.floor(request.limit / Math.max(1, activeCount)));
  const remainder = request.limit - baseLimit * activeCount;
  return {
    includeIssue,
    includeThreads,
    issue: includeIssue ? baseLimit + (remainder > 0 ? 1 : 0) : 1,
    threads: includeThreads ? baseLimit + (remainder > 1 ? 1 : 0) : 1,
  };
}

function parseGithubCommentsPage(
  input: unknown,
  limits: GithubCommentPageLimits,
): z.infer<typeof githubCommentsPageSchema> {
  const parsed = githubCommentsPageSchema.safeParse(input);
  if (!parsed.success || (limits.includeIssue && !parsed.data.issueComments) || (limits.includeThreads && !parsed.data.reviewThreads)) {
    throw new GithubPullRequestClientError("remote_unavailable", "GitHub returned invalid pull request comments.");
  }
  return parsed.data;
}

function normalizeGithubCommentPageItems(
  page: z.infer<typeof githubCommentsPageSchema>,
  headOid: string,
): { items: PullRequestRemoteCommentsPage["items"]; boundedData: PullRequestRemoteCommentsPage["boundedData"] } {
  let boundedData: PullRequestRemoteCommentsPage["boundedData"] = null;
  const items: PullRequestRemoteCommentsPage["items"] = [];
  for (const raw of page.issueComments?.nodes ?? []) {
    const normalized = normalizeGithubIssueComment(raw);
    if (normalized) items.push(normalized);
    else boundedData = mergeBoundedData(boundedData, { reason: "record_limit" });
    boundedData = mergeBoundedData(boundedData, conversationBoundedData(raw));
  }
  for (const raw of page.reviewThreads?.nodes ?? []) {
    const normalized = normalizeGithubReviewThread(raw, headOid);
    if (normalized) items.push(normalized);
    else boundedData = mergeBoundedData(boundedData, { reason: "record_limit" });
    boundedData = mergeBoundedData(boundedData, conversationBoundedData(raw));
  }
  return { items: sortGithubCommentItems(items), boundedData };
}

function sortGithubCommentItems(
  items: PullRequestRemoteCommentsPage["items"],
): PullRequestRemoteCommentsPage["items"] {
  return items.sort((left, right) => {
    const occurredAt = Date.parse(conversationOccurredAt(left)) - Date.parse(conversationOccurredAt(right));
    return occurredAt !== 0 ? occurredAt : left.providerNodeId.localeCompare(right.providerNodeId);
  });
}

function githubCommentPageCursors(
  page: z.infer<typeof githubCommentsPageSchema>,
  limits: GithubCommentPageLimits,
): PullRequestRemoteCommentsPage["cursors"] {
  return {
    issueComments: limits.includeIssue && page.issueComments?.pageInfo.hasNextPage
      ? page.issueComments.pageInfo.endCursor
      : null,
    reviewThreads: limits.includeThreads && page.reviewThreads?.pageInfo.hasNextPage
      ? page.reviewThreads.pageInfo.endCursor
      : null,
  };
}

type TimelinePageItems = {
  items: PullRequestRemoteTimelinePage["items"];
  boundedData: PullRequestRemoteTimelinePage["boundedData"];
};

function normalizeGithubTimelinePageItems(
  page: z.infer<typeof githubTimelinePageSchema>,
  headOid: string,
): TimelinePageItems {
  const items: PullRequestRemoteTimelinePage["items"] = [];
  let dropped = false;
  let boundedData: PullRequestRemoteTimelinePage["boundedData"] = null;
  for (const node of page.timelineItems.nodes) {
    const item = normalizeGithubTimelineNode(node, headOid);
    const validated = item ? PullRequestTimelineItemSchema().safeParse(item) : null;
    if (!validated?.success) {
      dropped = true;
      continue;
    }
    items.push(validated.data);
    boundedData = mergeBoundedData(boundedData, timelineBoundedData(node));
    if (validated.data.kind === "commit") {
      const checks = normalizeGithubTimelineCommitChecks(node, { pullRequestUrl: page.url, fallbackAt: page.updatedAt });
      if (checks.item) items.push(checks.item);
      if (checks.truncated) boundedData = mergeBoundedData(boundedData, { reason: "record_limit" });
    }
  }
  return { items, boundedData: dropped ? mergeBoundedData(boundedData, { reason: "record_limit" }) : boundedData };
}

function appendGithubTimelineSyntheticItems(
  page: z.infer<typeof githubTimelinePageSchema>,
  request: PullRequestRemoteTimelineRequest,
  normalized: TimelinePageItems,
): TimelinePageItems {
  const items = [...normalized.items];
  if (request.lane !== "newer" && !page.timelineItems.pageInfo.hasPreviousPage) {
    const opened = githubOpenedTimelineItem(page);
    if (opened) items.push(opened);
  }
  // A newer page re-reads the head commit's checks, so a check that finishes after the commit was listed
  // updates its row; the store keeps one row per commit by its stable ID.
  if (request.lane !== "older") {
    const headChecks = githubHeadChecksTimelineItem(page);
    if (headChecks && !items.some((item) => item.providerNodeId === headChecks.providerNodeId)) {
      items.push(headChecks);
    }
  }
  return { items, boundedData: normalized.boundedData };
}

function githubOpenedTimelineItem(
  page: z.infer<typeof githubTimelinePageSchema>,
): PullRequestRemoteTimelinePage["items"][number] | null {
  const opened = PullRequestTimelineItemSchema().safeParse({
    kind: "opened", providerNodeId: page.id, occurredAt: page.createdAt,
    actor: normalizeGithubActor(page.author), url: normalizeGithubHttpUrl(page.url),
  });
  return opened.success ? opened.data : null;
}

function githubHeadChecksTimelineItem(
  page: z.infer<typeof githubTimelinePageSchema>,
): PullRequestRemoteTimelinePage["items"][number] | null {
  const head = page.commits.nodes.at(0)?.commit;
  if (!head) return null;
  return normalizeGithubCommitChecks({
    pullRequestUrl: page.url, commitOid: head.oid, rollup: head.statusCheckRollup, fallbackAt: page.updatedAt,
  });
}

function conversationOccurredAt(item: PullRequestRemoteCommentsPage["items"][number]): string {
  return item.createdAt;
}

function mutationFailureKind(message: string): GithubPullRequestMutationFailureKind {
  const normalized = message.toLowerCase();
  return githubMutationFailureClassifications.find((entry) =>
    entry.fragments.some((fragment) => normalized.includes(fragment)))?.kind ?? "other";
}

const githubMutationFailureClassifications: ReadonlyArray<{
  kind: GithubPullRequestMutationFailureKind;
  fragments: readonly string[];
}> = [
  { kind: "rate_limited", fragments: ["rate limit", "secondary rate"] },
  { kind: "head_changed", fragments: ["expectedheadoid", "expected head", "head oid", "head branch was modified"] },
  { kind: "merge_blocked", fragments: ["not mergeable", "merge conflict", "protected branch", "merge is blocked", "merge queue"] },
  { kind: "permission", fragments: ["forbidden", "not authorized", "resource not accessible", "permission"] },
];

function mutationErrorCode(
  message: string,
  kind: GithubPullRequestMutationFailureKind,
): PullRequestErrorCode {
  if (kind === "head_changed" || kind === "merge_blocked") return "conflict";
  if (kind === "permission") return "forbidden";
  if (kind === "rate_limited") return "rate_limited";
  return classifyErrorMessage(message);
}

function safeMutationErrorMessage(
  code: PullRequestErrorCode,
  kind: GithubPullRequestMutationFailureKind,
): string {
  if (kind === "head_changed") return "The pull request head changed before GitHub accepted the action.";
  if (kind === "merge_blocked") return "GitHub blocked the pull request merge.";
  if (kind === "permission") return "GitHub denied the pull request action.";
  return safeErrorMessage(code);
}

function githubMutationPreflightResult(
  input: unknown,
  request: PullRequestRemoteMutationPreflightRequest,
): PullRequestRemoteMutationPreflight {
  const parsed = githubMutationPreflightSchema.safeParse(input);
  if (!parsed.success) {
    throw new GithubPullRequestClientError("remote_unavailable", "GitHub returned invalid pull request mutation state.");
  }
  assertGithubMutationViewer(parsed.data.viewer.id, request);
  const repository = githubMutationPreflightRepository(parsed.data.repositoryNode, request);
  return githubMutationPreflightContract(parsed.data.viewer.id, repository, parsed.data.replyNodes);
}

function assertGithubMutationViewer(
  viewerNodeId: string,
  request: PullRequestRemoteMutationPreflightRequest,
): void {
  if (viewerNodeId !== request.viewer.actor.providerNodeId) {
    throw new GithubPullRequestClientError("forbidden", "The authenticated GitHub viewer changed before the pull request action.");
  }
}

type GithubMutationRepository = NonNullable<z.infer<typeof githubMutationPreflightSchema>["repositoryNode"]>;
type GithubMutationPullRequest = NonNullable<GithubMutationRepository["pullRequest"]>;
type GithubMutationRepositoryWithPullRequest = GithubMutationRepository & {
  pullRequest: GithubMutationPullRequest;
};

function githubMutationPreflightRepository(
  repository: z.infer<typeof githubMutationPreflightSchema>["repositoryNode"],
  request: PullRequestRemoteMutationPreflightRequest,
): GithubMutationRepositoryWithPullRequest {
  const pullRequest = repository?.pullRequest;
  if (!repository || !pullRequest) {
    throw new GithubPullRequestClientError("not_found", "The pull request was not found.");
  }
  if (!githubMutationPreflightIdentityMatches(repository, request)) {
    throw new GithubPullRequestClientError("not_found", "The pull request identity no longer matches GitHub.");
  }
  return { ...repository, pullRequest };
}

function githubMutationPreflightIdentityMatches(
  repository: GithubMutationRepository,
  request: PullRequestRemoteMutationPreflightRequest,
): boolean {
  return repository.id === request.identity.repositoryNodeId
    && repository.name.toLocaleLowerCase() === request.identity.repository.toLocaleLowerCase()
    && repository.owner.login.toLocaleLowerCase() === request.identity.owner.toLocaleLowerCase()
    && repository.pullRequest?.number === request.identity.number;
}

function githubMutationPreflightContract(
  viewerNodeId: string,
  repository: GithubMutationRepositoryWithPullRequest,
  replyNodes: z.infer<typeof githubMutationPreflightSchema>["replyNodes"],
): PullRequestRemoteMutationPreflight {
  const pullRequest = repository.pullRequest;
  return {
    viewerNodeId,
    snapshot: PullRequestMutationExpectedSchema().parse({
      providerNodeId: pullRequest.id,
      state: normalizeGithubPullRequestState(pullRequest.state),
      readiness: pullRequest.isDraft ? "draft" : "ready",
      baseOid: pullRequest.baseRefOid,
      headOid: pullRequest.headRefOid,
    }),
    locked: pullRequest.locked,
    viewerPermission: githubMutationViewerPermission(repository.viewerPermission),
    allowedMergeMethods: githubMutationMergeMethods(repository),
    viewerCanUpdate: pullRequest.viewerCanUpdate,
    viewerCanClose: pullRequest.viewerCanClose,
    viewerCanReopen: pullRequest.viewerCanReopen,
    viewerCanMergeAsAdmin: pullRequest.viewerCanMergeAsAdmin,
    viewerCanEnableAutoMerge: pullRequest.viewerCanEnableAutoMerge,
    viewerCanDisableAutoMerge: pullRequest.viewerCanDisableAutoMerge,
    autoMergeAllowed: repository.autoMergeAllowed,
    mergeQueueRequired: pullRequest.isMergeQueueEnabled,
    viewerDidAuthor: pullRequest.viewerDidAuthor,
    mergeability: githubMutationMergeability(pullRequest.mergeable),
    mergeStateStatus: pullRequest.mergeStateStatus.toLowerCase(),
    replyThreads: githubMutationReplyThreads(replyNodes),
  };
}

function githubMutationViewerPermission(
  permission: GithubMutationRepository["viewerPermission"],
): PullRequestRemoteMutationPreflight["viewerPermission"] {
  return permission === null ? null : permission.toLowerCase() as PullRequestRemoteMutationPreflight["viewerPermission"];
}

function githubMutationMergeMethods(
  repository: GithubMutationRepositoryWithPullRequest,
): PullRequestMergeMethod[] {
  const methods: PullRequestMergeMethod[] = [];
  if (repository.mergeCommitAllowed) methods.push("merge");
  if (repository.squashMergeAllowed) methods.push("squash");
  if (repository.rebaseMergeAllowed) methods.push("rebase");
  return methods;
}

function githubMutationMergeability(
  mergeable: GithubMutationPullRequest["mergeable"],
): PullRequestRemoteMutationPreflight["mergeability"] {
  if (mergeable === "MERGEABLE") return "mergeable";
  return mergeable === "CONFLICTING" ? "conflicting" : "unknown";
}

function githubMutationReplyThreads(
  replyNodes: z.infer<typeof githubMutationPreflightSchema>["replyNodes"],
): PullRequestRemoteMutationPreflight["replyThreads"] {
  return replyNodes.flatMap((node) => {
    const thread = githubMutationReplyThreadSchema.safeParse(node);
    return thread.success
      ? [{ providerNodeId: thread.data.id, pullRequestProviderNodeId: thread.data.pullRequest.id,
        isOutdated: thread.data.isOutdated, isResolved: thread.data.isResolved,
        viewerCanReply: thread.data.viewerCanReply, viewerCanResolve: thread.data.viewerCanResolve,
        viewerCanUnresolve: thread.data.viewerCanUnresolve }]
      : [];
  });
}

function normalizeSubmittedReviewState(
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING",
): PullRequestReviewState {
  switch (state) {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "changes_requested";
    case "COMMENTED":
      return "commented";
    case "DISMISSED":
      return "dismissed";
    case "PENDING":
      return "pending";
  }
}

function githubReviewEvent(event: PullRequestReviewSubmissionEvent): string {
  switch (event) {
    case "approve":
      return "APPROVE";
    case "comment":
      return "COMMENT";
    case "request_changes":
      return "REQUEST_CHANGES";
  }
}

function githubMergeMethod(method: PullRequestMergeMethod): string {
  switch (method) {
    case "merge":
      return "MERGE";
    case "squash":
      return "SQUASH";
    case "rebase":
      return "REBASE";
  }
}

interface GithubReviewDraftMutationPlan {
  query: string;
  variables: Readonly<Record<string, unknown>>;
  aliases: ReadonlyArray<{ alias: string; kind: PullRequestReviewDraftSubmission["kind"] }>;
}

function buildGithubReviewDraftMutation(
  pullRequestReviewId: string,
  drafts: readonly PullRequestReviewDraftSubmission[],
  clientMutationId: string,
): GithubReviewDraftMutationPlan {
  const definitions: string[] = [];
  const selections: string[] = [];
  const variables: Record<string, unknown> = {};
  const aliases: Array<{ alias: string; kind: PullRequestReviewDraftSubmission["kind"] }> = [];
  drafts.forEach((draft, index) => {
    const alias = `draft${index}`;
    const variable = `input${index}`;
    aliases.push({ alias, kind: draft.kind });
    if (draft.kind === "reply") {
      definitions.push(`$${variable}: AddPullRequestReviewThreadReplyInput!`);
      selections.push(
        `${alias}: addPullRequestReviewThreadReply(input: $${variable}) { comment { id } }`,
      );
      variables[variable] = {
        pullRequestReviewId,
        pullRequestReviewThreadId: draft.threadProviderNodeId,
        body: draft.body,
        clientMutationId: `${clientMutationId}:${index}`,
      };
      return;
    }
    definitions.push(`$${variable}: AddPullRequestReviewThreadInput!`);
    selections.push(
      `${alias}: addPullRequestReviewThread(input: $${variable}) { thread { id } }`,
    );
    const coordinate = draft.coordinate;
    variables[variable] = {
      pullRequestReviewId,
      path: draft.path,
      body: draft.body,
      subjectType: coordinate.subjectType.toUpperCase(),
      ...(coordinate.subjectType === "line"
        ? {
            line: coordinate.line,
            side: coordinate.side.toUpperCase(),
            ...(coordinate.startLine === undefined
              ? {}
              : {
                  startLine: coordinate.startLine,
                  startSide: coordinate.startSide?.toUpperCase(),
                }),
          }
        : {}),
      clientMutationId: `${clientMutationId}:${index}`,
    };
  });
  return {
    query: `mutation AddPullRequestReviewDrafts(${definitions.join(", ")}) {
      ${selections.join("\n      ")}
    }`,
    variables,
    aliases,
  };
}

/** GitHub CLI adapter for bounded, batched pull request inbox reads. */
export class GithubPullRequestClient
implements PullRequestRemoteClient, PullRequestRemoteMutationClient, PullRequestRemoteCandidateClient {
  /** Invalidate the direct transport's ETag bodies before a watcher push. */
  invalidatePullRequestCache(owner: string, repository: string, number: number): void {
    this.runner.invalidatePullRequestCache?.(owner, repository, number);
  }
  private watchViewer: { login: Promise<string>; expiresAt: number } | null = null;
  private attachSupport: Promise<boolean> | null = null;
  constructor(
    private readonly runner: GithubPullRequestCommandRunner = new GithubDirectRunner(new ExecFileGithubCommandRunner()),
  ) {}

  /** List one repository's PR targets with GitHub totals and continuation cursors. */
  async listRepositoryOpenPullRequests(request: RepositoryPullRequestTargetsRequest) {
    const query = request.query?.trim();
    const exact = await this.getExactPullRequestTarget(request);
    const data = await this.runGraphql(
      query ? searchPullRequestTargetsQuery : repositoryPullRequestTargetsQuery,
      targetQueryVariables(request), request.signal,
    );
    try {
      const page = parsePullRequestTargetPage(data, Boolean(query));
      page.items = page.items.filter((item) => !request.cursor || !/^#?\d+$/.test(query ?? "")
        || item.number !== Number(query?.replace(/^#/, "")));
      // The exact lookup is independent of search; retain every edge behind GitHub's cursor.
      if (exact) page.items = [exact, ...page.items.filter((item) => item.number !== exact.number)];
      return page;
    } catch {
      throw new GithubPullRequestClientError("remote_unavailable", "GitHub returned invalid pull request targets.");
    }
  }

  /** Read one PR lifecycle in its stored repository before automatic completion. */
  async getExactPullRequestTarget(request: RepositoryPullRequestTargetsRequest) {
    const query = request.query?.trim() ?? "";
    if (request.cursor || !/^#?\d+$/.test(query)) return null;
    const number = Number(query.replace(/^#/, ""));
    if (number > 2_147_483_647) return null;
    try {
      const data = await this.runGraphql(exactPullRequestTargetQuery, {
        owner: request.owner, name: request.name, number,
      }, request.signal);
      return parseExactPullRequestTarget(data, request.states);
    } catch (error) {
      if (error instanceof GithubPullRequestClientError && error.code === "not_found") return null;
      if (error instanceof z.ZodError) {
        throw new GithubPullRequestClientError("remote_unavailable", "GitHub returned an invalid exact pull request target.");
      }
      throw error;
    }
  }

  private async runGraphql(
    query: string,
    variables: GithubGraphqlVariables,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    let commandResult: GithubPullRequestCommandResult;
    try {
      commandResult = await this.runner.run(graphqlArgs(query, variables), {
        signal,
        timeoutMs: GITHUB_REQUEST_TIMEOUT_MS,
        maxBuffer: MAX_GITHUB_RESPONSE_BYTES,
      });
    } catch (error) {
      throw normalizeCommandError(error, signal);
    }
    return parseGraphqlData(commandResult.stdout);
  }

  private async runGraphqlInput(
    query: string,
    variables: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const stdin = JSON.stringify({ query, variables });
    if (Buffer.byteLength(stdin, "utf8") > MAX_GITHUB_MUTATION_INPUT_BYTES) {
      throw new GithubPullRequestClientError(
        "invalid_input",
        "The GitHub pull request request exceeds the provider input limit.",
      );
    }
    let commandResult: GithubPullRequestCommandResult;
    try {
      commandResult = await this.runner.run(["api", "graphql", "--input", "-"], {
        signal,
        timeoutMs: GITHUB_REQUEST_TIMEOUT_MS,
        maxBuffer: MAX_GITHUB_RESPONSE_BYTES,
        stdin,
      });
    } catch (error) {
      throw normalizeCommandError(error, signal);
    }
    return parseGraphqlData(commandResult.stdout);
  }

  private async executeMutation(
    query: string,
    variables: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<{ data: Record<string, unknown>; errors: string[] }> {
    const stdin = JSON.stringify({ query, variables });
    if (Buffer.byteLength(stdin, "utf8") > MAX_GITHUB_MUTATION_INPUT_BYTES) {
      throw new GithubPullRequestMutationClientError(
        "invalid_input",
        "The pull request mutation exceeds the provider input limit.",
        "definite",
        "other",
      );
    }
    let commandResult: GithubPullRequestCommandResult;
    try {
      commandResult = await this.runner.run(["api", "graphql", "--input", "-"], {
        signal,
        timeoutMs: GITHUB_REQUEST_TIMEOUT_MS,
        maxBuffer: MAX_GITHUB_RESPONSE_BYTES,
        stdin,
      });
    } catch (error) {
      const response = parseMutationResponse(
        (error as { stdout?: unknown } | null)?.stdout,
      );
      if (response) return response;
      const normalized = normalizeCommandError(error, signal);
      throw new GithubPullRequestMutationClientError(
        normalized.code,
        "The outcome of the GitHub pull request action is unknown.",
        "unknown",
        "other",
        normalized.retryAfterSeconds,
        normalized.resetAt,
      );
    }

    const response = parseMutationResponse(commandResult.stdout);
    if (!response) {
      throw new GithubPullRequestMutationClientError(
        "remote_unavailable",
        "The outcome of the GitHub pull request action is unknown.",
        "unknown",
        "other",
      );
    }
    return response;
  }

  private async runMutationPayload<T>(
    query: string,
    variables: Readonly<Record<string, unknown>>,
    field: string,
    schema: z.ZodType<T>,
    signal: AbortSignal,
  ): Promise<T> {
    const response = await this.executeMutation(query, variables, signal);
    const parsed = schema.safeParse(response.data[field]);
    if (parsed.success) return parsed.data;
    if (response.errors.length > 0) {
      const diagnostic = response.errors[0];
      const kind = mutationFailureKind(diagnostic);
      const code = mutationErrorCode(diagnostic, kind);
      throw new GithubPullRequestMutationClientError(
        code,
        safeMutationErrorMessage(code, kind),
        "definite",
        kind,
      );
    }
    throw new GithubPullRequestMutationClientError(
      "remote_unavailable",
      "The outcome of the GitHub pull request action is unknown.",
      "unknown",
      "other",
    );
  }

  /** Send one REST write with its body on stdin, and parse the response the schema expects. */
  private async runRestMutation<T>(
    args: readonly string[],
    body: Readonly<Record<string, unknown>>,
    schema: z.ZodType<T>,
    signal: AbortSignal,
  ): Promise<T> {
    let commandResult: GithubPullRequestCommandResult;
    try {
      commandResult = await this.runner.run(args, {
        signal,
        timeoutMs: GITHUB_REQUEST_TIMEOUT_MS,
        maxBuffer: MAX_GITHUB_RESPONSE_BYTES,
        stdin: JSON.stringify(body),
      });
    } catch (error) {
      throw restMutationError(error, signal);
    }
    let responseBody: unknown;
    try {
      responseBody = parseIncludedResponse(commandResult.stdout).body;
    } catch {
      throw unknownMutationOutcome();
    }
    const parsed = schema.safeParse(responseBody);
    if (!parsed.success) throw unknownMutationOutcome();
    return parsed.data;
  }

  private async runJsonApi(
    args: readonly string[],
    signal: AbortSignal,
    maxBuffer: number = MAX_GITHUB_RESPONSE_BYTES,
  ): Promise<unknown> {
    let commandResult: GithubPullRequestCommandResult;
    try {
      commandResult = await this.runner.run(args, {
        signal,
        timeoutMs: GITHUB_REQUEST_TIMEOUT_MS,
        maxBuffer,
      });
    } catch (error) {
      throw normalizeCommandError(error, signal);
    }
    return parseIncludedResponse(commandResult.stdout).body;
  }

  private async readCodeSnapshot(
    request: PullRequestRemoteFilesRequest | PullRequestRemotePatchRequest,
  ): Promise<{ baseOid: string; headOid: string }> {
    const commit = commitComparison(request);
    if (commit) return commit;
    const data = await this.runGraphql(
      GITHUB_CODE_SNAPSHOT_QUERY,
      {
        repositoryId: request.identity.repositoryNodeId,
        number: request.identity.number,
      },
      request.signal,
    );
    return parseCodeSnapshot(data, request);
  }

  /** Resolve the active GitHub viewer and granted OAuth scopes without exposing a token. */
  async getViewer(signal: AbortSignal): Promise<PullRequestViewerContext> {
    let result: GithubPullRequestCommandResult;
    try {
      result = await this.runner.run(["api", "-i", "user"], {
        signal,
        timeoutMs: GITHUB_REQUEST_TIMEOUT_MS,
        maxBuffer: 256 * 1024,
      });
    } catch (error) {
      throw normalizeCommandError(error, signal);
    }

    const parsedResponse = parseIncludedResponse(result.stdout);
    const viewer = githubViewerSchema.safeParse(parsedResponse.body);
    if (!viewer.success) {
      throw new GithubPullRequestClientError(
        "remote_unavailable",
        "GitHub returned invalid viewer data.",
      );
    }

    return {
      actor: {
        providerNodeId: viewer.data.node_id,
        login: viewer.data.login,
        avatarUrl: viewer.data.avatar_url,
        profileUrl: viewer.data.html_url,
      },
      ...hostOfProfileUrl(viewer.data.html_url),
      scopes: parseScopes(parsedResponse.headers),
      fetchedAt: new Date(),
      canAttachFiles: !isEnterpriseResponse(parsedResponse.headers) && (await this.ghSupportsAttach()),
    };
  }

  /** Whether the installed CLI has `gh pr comment --attach`. An unreadable version reads as unsupported. */
  private ghSupportsAttach(): Promise<boolean> {
    this.attachSupport ??= this.readAttachSupport().then((supported) => {
      if (supported === null) this.attachSupport = null;
      return supported ?? false;
    });
    return this.attachSupport;
  }

  private async readAttachSupport(): Promise<boolean | null> {
    try {
      const result = await this.runner.run(["--version"], { signal: AbortSignal.timeout(10_000), timeoutMs: 10_000, maxBuffer: 16 * 1024 });
      if (!/gh version \d+\.\d+\.\d+/.test(result.stdout)) return null;
      return ghVersionAtLeast(result.stdout, GH_ATTACH_MIN_VERSION);
    } catch {
      return null;
    }
  }

  /** Read the plan tier of a repository owner: the viewer's own plan, or the organisation's when it shows one. */
  async getAccountPlan(owner: string, signal: AbortSignal): Promise<"free" | "paid"> {
    try {
      const viewer = githubPlanSchema.safeParse(await this.runJsonApi(["api", "user"], signal));
      if (viewer.success && viewer.data.login.toLowerCase() === owner.toLowerCase()) return planTier(viewer.data.plan?.name);
      const organization = githubPlanSchema.safeParse(
        await this.runJsonApi(["api", `orgs/${encodeURIComponent(owner)}`], signal),
      );
      return organization.success ? planTier(organization.data.plan?.name) : "free";
    } catch {
      // The plan only decides which video limit applies; failing to read it keeps the lower, safe one.
      return "free";
    }
  }

  /** Read a complete watch observation; any failed page fails this PR without advancing its baseline. */
  async getWatchObservation(repository: string, number: number, signal: AbortSignal, marks?: RemarkMarks) {
    if (!this.watchViewer || Date.now() >= this.watchViewer.expiresAt) {
      const login = this.getViewer(signal).then((viewer) => viewer.actor.login);
      const cached = { login, expiresAt: Date.now() + 10 * 60_000 };
      this.watchViewer = cached;
      void login.catch(() => { if (this.watchViewer === cached) this.watchViewer = null; });
    }
    const viewer = await this.watchViewer.login;
    return readGithubWatchObservation({ repository, number, viewer, marks },
      (path) => this.runJsonApi(["api", path], signal),
      (query, variables) => this.runGraphql(query, variables, signal));
  }

  /** Load all requested relationship buckets through one GraphQL subprocess. */
  async listPage(request: PullRequestRemoteListRequest): Promise<PullRequestRemotePage> {
    const plan = buildGithubPullRequestQuery(request);
    if (plan.buckets.length === 0) return { buckets: {} };
    const data = await this.runGraphql(plan.query, plan.variables, request.signal);

    const viewerTeamNodeIds = parseViewerTeamNodeIds(
      data.viewerTeams,
      plan.includesViewerTeams,
    );

    const buckets: Partial<Record<PullRequestRemoteBucket, PullRequestRemoteBucketPage>> = {};
    for (const bucket of plan.buckets) {
      const page = githubSearchPageSchema.safeParse(data[bucket]);
      if (!page.success) {
        throw new GithubPullRequestClientError(
          "remote_unavailable",
          "GitHub returned an invalid pull request page.",
        );
      }

      const items = page.data.nodes.flatMap((rawNode) => {
        const parsedNode = parseGithubPullRequestNode(rawNode);
        if (!parsedNode) return [];
        const relationships = bucketRelationships(
          bucket,
          rawNode,
          request,
          viewerTeamNodeIds,
        );
        const normalized = normalizeGithubPullRequest(parsedNode, relationships);
        if (!normalized) return [];
        const validated = PullRequestSummarySchema().safeParse(normalized);
        return validated.success ? [validated.data] : [];
      });

      buckets[bucket] = {
        items,
        endCursor: page.data.pageInfo.endCursor,
        hasNextPage: page.data.pageInfo.hasNextPage,
      };
    }

    return { buckets };
  }

  /** Load the bounded core pull request detail for one stable identity. */
  async getDetail(request: PullRequestRemoteDetailRequest): Promise<PullRequestRemoteDetailResult> {
    const data = await this.runGraphql(
      GITHUB_DETAIL_QUERY,
      detailVariables(request),
      request.signal,
    );
    const rawPullRequest = pullRequestRepository(data, request);
    const node = parseGithubPullRequestDetailNode(rawPullRequest);
    if (!node) {
      throw new GithubPullRequestClientError(
        "remote_unavailable",
        "GitHub returned invalid pull request detail.",
      );
    }
    assertPullRequestNumber(node.number, request.identity.number);
    const normalized = normalizeGithubPullRequestDetail(node, request.identity);
    if (!normalized) {
      throw new GithubPullRequestClientError(
        "remote_unavailable",
        "GitHub returned invalid pull request detail.",
      );
    }
    return normalized;
  }

  /** Look up one pull request by owner, name, and number, returning its full stable identity. */
  async resolvePullRequest(request: PullRequestRemoteResolveRequest): Promise<PullRequestRemoteResolveResult> {
    const data = await this.runGraphql(
      resolvePullRequestQuery,
      { owner: request.owner, name: request.repository, number: request.number },
      request.signal,
    );
    try {
      return parseResolvedPullRequest(data);
    } catch (error) {
      if (error instanceof ResolvePullRequestNotFoundError) {
        throw new GithubPullRequestClientError("not_found", "The pull request was not found.");
      }
      throw new GithubPullRequestClientError("remote_unavailable", "GitHub returned invalid pull request data.");
    }
  }

  /** Load one provider page of checks for one stable pull request identity. */
  async listChecks(request: PullRequestRemoteChecksRequest): Promise<PullRequestRemoteChecksPage> {
    const data = await this.runGraphql(
      GITHUB_CHECKS_QUERY,
      {
        ...detailVariables(request),
        limit: request.limit,
        cursor: request.cursor ?? null,
      },
      request.signal,
    );
    const rawPullRequest = pullRequestRepository(data, request);
    const parsed = githubCheckPageSchema.safeParse(rawPullRequest);
    if (!parsed.success) {
      throw new GithubPullRequestClientError(
        "remote_unavailable",
        "GitHub returned invalid pull request checks.",
      );
    }
    assertPullRequestNumber(parsed.data.number, request.identity.number);
    const commit = parsed.data.commits.nodes.at(0)?.commit;
    const contexts = commit?.statusCheckRollup?.contexts;
    if (!commit || !contexts) {
      return {
        items: [],
        endCursor: null,
        hasNextPage: false,
        snapshotMarker: parsed.data.headRefOid,
        boundedData: null,
      };
    }
    // Superseded runs on another page are not removed because only this page is available.
    const nodes = newestGithubCheckRuns(contexts.nodes);
    const items = nodes.flatMap((node) => {
      const normalized = normalizeGithubCheck(node, parsed.data.updatedAt);
      if (!normalized) return [];
      const validated = PullRequestCheckSchema().safeParse(normalized);
      return validated.success ? [validated.data] : [];
    });
    return {
      items,
      endCursor: contexts.pageInfo.endCursor,
      hasNextPage: contexts.pageInfo.hasNextPage,
      snapshotMarker: parsed.data.headRefOid,
      boundedData: items.length < nodes.length ? { reason: "record_limit" } : null,
    };
  }

  /** Load one combined provider page of issue comments and review threads. */
  async listComments(
    request: PullRequestRemoteCommentsRequest,
  ): Promise<PullRequestRemoteCommentsPage> {
    const limits = githubCommentPageLimits(request);
    const data = await this.runGraphql(
      GITHUB_COMMENTS_QUERY,
      {
        ...detailVariables(request),
        issueLimit: limits.issue,
        issueCursor: request.cursors.issueComments ?? null,
        includeIssue: limits.includeIssue,
        threadLimit: limits.threads,
        threadCursor: request.cursors.reviewThreads ?? null,
        includeThreads: limits.includeThreads,
      },
      request.signal,
    );
    const rawPullRequest = pullRequestRepository(data, request);
    const page = parseGithubCommentsPage(rawPullRequest, limits);
    assertPullRequestNumber(page.number, request.identity.number);
    const normalized = normalizeGithubCommentPageItems(page, page.headRefOid);
    const retained = normalized.items.slice(0, request.limit);
    const boundedData = retained.length < normalized.items.length
      ? { reason: "record_limit" } as const
      : normalized.boundedData;
    return {
      items: retained,
      cursors: githubCommentPageCursors(page, limits),
      hasNextPage: Boolean(page.issueComments?.pageInfo.hasNextPage || page.reviewThreads?.pageInfo.hasNextPage),
      snapshotMarker: `${page.headRefOid}\0${page.updatedAt}`,
      headMarker: page.headRefOid,
      boundedData,
    };
  }

  /** Load one authoritative GitHub changed-files page without returning patch text. */
  async listFiles(request: PullRequestRemoteFilesRequest): Promise<PullRequestRemoteFilesPage> {
    if (request.page < 1 || request.page > GITHUB_FILES_MAX_PAGES) {
      throw new GithubPullRequestClientError("invalid_input", "The changed-files page is invalid.");
    }
    const input = await this.runJsonApi(
      githubFilesArgs(
        request.identity,
        request.page,
        GITHUB_FILES_PER_PAGE,
        fixedComparisonOf(request),
      ),
      request.signal,
      MAX_GITHUB_FILES_RESPONSE_BYTES,
    );
    const page = githubProjectedFilesSchema.safeParse(
      projectGithubFiles(input, request.page, GITHUB_FILES_PER_PAGE, false, fixedComparisonOf(request)),
    );
    if (!page.success) {
      throw new GithubPullRequestClientError(
        "remote_unavailable",
        "GitHub returned invalid changed-file metadata.",
      );
    }
    // The caller already has the expected comparison, so the only read of GitHub's snapshot comes after REST. It is
    // handed back as read, never compared here: the service records it, which drops what it cached for the old head,
    // and then raises the conflict itself. A conflict thrown here would hide the push from the service.
    const currentSnapshot = await this.readCodeSnapshot(request);
    const startPosition = (request.page - 1) * GITHUB_FILES_PER_PAGE;
    const items = page.data.flatMap((raw, index) => {
      const normalized = normalizeGithubPullRequestFile(raw, startPosition + index);
      return normalized ? [normalized] : [];
    });
    return {
      items,
      page: request.page,
      hasNextPage: page.data.length === GITHUB_FILES_PER_PAGE
        && request.page < GITHUB_FILES_MAX_PAGES,
      providerLimitReached: page.data.length === GITHUB_FILES_PER_PAGE
        && request.page === GITHUB_FILES_MAX_PAGES,
      baseOid: currentSnapshot.baseOid,
      headOid: currentSnapshot.headOid,
    };
  }

  /** Load one page of the pull request's commits, newest first, against the head the viewer sees. */
  async listCommits(request: PullRequestRemoteCommitsRequest): Promise<PullRequestRemoteCommitsPage> {
    const data = await this.runGraphql(
      GITHUB_COMMITS_QUERY,
      { ...detailVariables(request), limit: request.limit, cursor: request.cursor ?? null },
      request.signal,
    );
    const page = parseGithubCommitsPage(pullRequestRepository(data, request), request.identity.number);
    if (!page) {
      throw new GithubPullRequestClientError("remote_unavailable", "GitHub returned invalid pull request commits.");
    }
    return page;
  }

  /** Load one page of the paths the viewer has marked Viewed on GitHub. */
  async listViewedFiles(
    request: PullRequestRemoteViewedFilesRequest,
  ): Promise<PullRequestRemoteViewedFilesPage> {
    const data = await this.runGraphql(
      GITHUB_VIEWED_FILES_QUERY,
      { ...detailVariables(request), cursor: request.cursor ?? null },
      request.signal,
    );
    const page = parseGithubViewedFilesPage(pullRequestRepository(data, request), request.identity.number);
    if (!page) {
      throw new GithubPullRequestClientError("remote_unavailable", "GitHub returned invalid pull request Viewed state.");
    }
    return page;
  }

  /**
   * Read the commit of the viewer's latest submitted review and what the pull request gained after it. The
   * baseline is returned only for a non-author whose reviewed commit is an ancestor of the head with at least one
   * commit after it, which GitHub's comparison states as `ahead`. A force-push that removed the reviewed commit
   * makes the comparison fail with a not-found style error, which means there is nothing to compare.
   */
  async readSinceReview(request: PullRequestRemoteSinceReviewRequest): Promise<PullRequestRemoteSinceReview> {
    const data = await this.runGraphql(GITHUB_SINCE_REVIEW_QUERY, detailVariables(request), request.signal);
    const review = parseGithubSinceReview(pullRequestRepository(data, request), request.identity.number);
    if (!review) {
      throw new GithubPullRequestClientError("remote_unavailable", "GitHub returned invalid pull request review data.");
    }
    if (!review.reviewedOid || review.reviewedOid.toLowerCase() === review.headOid.toLowerCase()) {
      return { headOid: review.headOid, baseline: null };
    }
    const summary = await this.readComparisonSummary(request, review.reviewedOid, review.headOid);
    if (!summary || summary.status !== "ahead" || summary.totalCommits < 1) {
      return { headOid: review.headOid, baseline: null };
    }
    return {
      headOid: review.headOid,
      baseline: {
        oid: review.reviewedOid,
        commitCount: summary.totalCommits,
        // GitHub stops listing at the limit, so a larger count would only be a surprise from the API.
        changedFiles: Math.min(summary.files, PULL_REQUEST_COMPARISON_FILE_LIMIT),
      },
    };
  }

  private async readComparisonSummary(
    request: PullRequestRemoteSinceReviewRequest,
    baseOid: string,
    headOid: string,
  ) {
    const args = [
      "api",
      "--method",
      "GET",
      `${githubRepositoryPath(request.identity)}/compare/${encodeURIComponent(baseOid)}...${encodeURIComponent(headOid)}`,
      // One commit is enough: the response still reports every commit in total_commits.
      "-F",
      "per_page=1",
      "-F",
      "page=1",
    ];
    let result: GithubPullRequestCommandResult;
    try {
      result = await this.runner.run(args, {
        signal: request.signal,
        timeoutMs: GITHUB_REQUEST_TIMEOUT_MS,
        maxBuffer: MAX_GITHUB_FILES_RESPONSE_BYTES,
      });
    } catch (error) {
      if (!request.signal.aborted && isMissingComparison(error)) return null;
      throw normalizeCommandError(error, request.signal);
    }
    const raw = githubRawComparisonSummarySchema.safeParse(parseIncludedResponse(result.stdout).body);
    const summary = raw.success ? parseGithubComparisonSummary({
      status: raw.data.status,
      total_commits: raw.data.total_commits,
      files: (raw.data.files ?? []).length,
    }) : null;
    if (!summary) {
      throw new GithubPullRequestClientError("remote_unavailable", "GitHub returned an invalid comparison.");
    }
    return summary;
  }

  /** Load one validated immutable-head patch and bounded blob evidence. */
  async getPatch(request: PullRequestRemotePatchRequest): Promise<PullRequestRemotePatchResult> {
    assertGithubPatchPosition(request.position);
    const initialSnapshot = await this.readCodeSnapshot(request);
    if (!matchesGithubPatchSnapshot(initialSnapshot, request)) {
      return { kind: "snapshot_changed", ...initialSnapshot };
    }
    const metadata = await this.readGithubPatchMetadata(request);
    const evidence = await this.readGithubPatchEvidence(request, metadata.file, metadata.patch === null);
    if (!matchesGithubPatchSnapshot(evidence.snapshot, request)) {
      return { kind: "snapshot_changed", ...evidence.snapshot };
    }
    const normalized = normalizeGithubPatchEvidence(metadata, evidence);
    return {
      kind: "patch",
      file: metadata.file,
      baseOid: request.baseOid,
      headOid: request.headOid,
      ...normalized,
    };
  }

  private async readGithubPatchMetadata(
    request: PullRequestRemotePatchRequest,
  ): Promise<{ file: NonNullable<ReturnType<typeof normalizeGithubPullRequestFile>>; patch: string | null }> {
    const input = await this.runJsonApi(
      githubFilesArgs(
        request.identity,
        request.position + 1,
        1,
        fixedComparisonOf(request),
      ),
      request.signal,
      MAX_GITHUB_FILES_RESPONSE_BYTES,
    );
    const page = githubProjectedFilesSchema.safeParse(
      projectGithubFiles(input, request.position + 1, 1, true, fixedComparisonOf(request)),
    );
    const rawFile = page.success && page.data.length === 1
      ? githubProjectedPatchFileSchema.safeParse(page.data[0])
      : null;
    if (!rawFile?.success) {
      throw new GithubPullRequestClientError("remote_unavailable", "GitHub returned invalid changed-file patch metadata.");
    }
    const file = normalizeGithubPullRequestFile(rawFile.data, request.position);
    if (!file || pullRequestRemoteFileFingerprint(file) !== request.fingerprint) {
      throw new GithubPullRequestClientError("conflict", "The changed-file locator no longer matches the pull request snapshot.");
    }
    return { file, patch: rawFile.data.patch };
  }

  private async readGithubPatchEvidence(
    request: PullRequestRemotePatchRequest,
    file: NonNullable<ReturnType<typeof normalizeGithubPullRequestFile>>,
    includeBlobText: boolean,
  ): Promise<GithubPatchEvidence> {
    const plan = buildGithubCodeEvidencePlan(request, file, includeBlobText);
    const data = await this.runGraphql(plan.query, plan.variables, request.signal);
    const repository = parseCodeEvidenceRepository(data, request);
    const blobs = githubPatchEvidenceBlobs(repository, plan);
    const attributes = githubPatchAttributeEvidence(repository, plan);
    return {
      snapshot: parseCodeSnapshot(data, request),
      oldBlob: blobs.oldBlob,
      newBlob: blobs.newBlob,
      attributeFiles: attributes.files,
      attributeEvidenceComplete: attributes.complete,
    };
  }

  /** Load one provider page for the initial, older, or newer Timeline lane. */
  async listTimeline(
    request: PullRequestRemoteTimelineRequest,
  ): Promise<PullRequestRemoteTimelinePage> {
    const page = await this.readGithubTimelinePage(request);
    const normalized = normalizeGithubTimelinePageItems(page, page.headRefOid);
    const augmented = appendGithubTimelineSyntheticItems(page, request, normalized);
    return {
      items: sortGithubTimelineItems(augmented.items),
      startCursor: page.timelineItems.pageInfo.startCursor ?? request.cursor ?? null,
      endCursor: page.timelineItems.pageInfo.endCursor ?? request.cursor ?? null,
      hasPreviousPage: page.timelineItems.pageInfo.hasPreviousPage,
      hasNextPage: page.timelineItems.pageInfo.hasNextPage,
      snapshotMarker: `${page.headRefOid}\0${page.updatedAt}`,
      headMarker: page.headRefOid,
      boundedData: augmented.boundedData,
    };
  }

  private async readGithubTimelinePage(
    request: PullRequestRemoteTimelineRequest,
  ): Promise<z.infer<typeof githubTimelinePageSchema>> {
    const reserve = request.lane === "initial" ? 2 : 1;
    const data = await this.runGraphql(
      request.lane === "newer" ? GITHUB_TIMELINE_FORWARD_QUERY : GITHUB_TIMELINE_BACKWARD_QUERY,
      { ...detailVariables(request), limit: Math.max(1, request.limit - reserve), cursor: request.cursor ?? null },
      request.signal,
    );
    const parsed = githubTimelinePageSchema.safeParse(pullRequestRepository(data, request));
    if (!parsed.success) {
      throw new GithubPullRequestClientError("remote_unavailable", "GitHub returned invalid pull request Timeline data.");
    }
    assertPullRequestNumber(parsed.data.number, request.identity.number);
    return parsed.data;
  }

  /** Revalidate the active viewer, pull request snapshot, permissions, and reply threads. */
  async preflightMutation(
    request: PullRequestRemoteMutationPreflightRequest,
  ): Promise<PullRequestRemoteMutationPreflight> {
    const data = await this.runGraphqlInput(
      GITHUB_MUTATION_PREFLIGHT_QUERY,
      {
        repositoryId: request.identity.repositoryNodeId,
        number: request.identity.number,
        replyThreadIds: [...new Set(request.replyThreadIds)].slice(0, 100),
      },
      request.signal,
    );
    return githubMutationPreflightResult(data, request);
  }

  /** Post one issue comment with all prose carried through stdin variables. */
  async postComment(input: {
    pullRequestProviderNodeId: string;
    pullRequest: { owner: string; repository: string; number: number };
    body: string;
    attachments?: readonly { path: string; alt: string }[];
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<PullRequestRemoteCommentReceipt> {
    if (input.attachments?.length) return this.postCommentWithFiles({ ...input, attachments: input.attachments });
    const payload = await this.runMutationPayload(
      GITHUB_POST_COMMENT_MUTATION,
      { input: {
        subjectId: input.pullRequestProviderNodeId,
        body: input.body,
        clientMutationId: input.clientMutationId,
      } },
      "addComment",
      githubCommentMutationSchema,
      input.signal,
    );
    const url = normalizeGithubHttpUrl(payload.commentEdge.node.url);
    if (!url) {
      throw new GithubPullRequestMutationClientError(
        "remote_unavailable",
        "The outcome of the GitHub pull request action is unknown.",
        "unknown",
        "other",
      );
    }
    return {
      providerNodeId: payload.commentEdge.node.id,
      url,
      createdAt: payload.commentEdge.node.createdAt,
    };
  }

  /**
   * Post a comment with files through `gh pr comment --attach`: GitHub has no REST or GraphQL upload for comment
   * attachments, so the CLI uploads them and writes the comment. The body goes through stdin, never an argument.
   */
  private async postCommentWithFiles(input: {
    pullRequest: { owner: string; repository: string; number: number };
    body: string;
    attachments: readonly { path: string; alt: string }[];
    signal: AbortSignal;
  }): Promise<PullRequestRemoteCommentReceipt> {
    const { owner, repository, number } = input.pullRequest;
    const first = input.attachments[0];
    if (!first) throw new Error("Missing comment attachment");
    const cwd = NodePath.dirname(NodePath.dirname(first.path));
    const files = input.attachments.flatMap((file) => ["--attach", `${NodePath.relative(cwd, file.path)}#${file.alt}`]);
    let stdout: string;
    try {
      ({ stdout } = await this.runner.run(
        ["pr", "comment", String(number), "-R", `${owner}/${repository}`, "--body-file", "-", ...files],
        { signal: input.signal, timeoutMs: GITHUB_ATTACHMENT_TIMEOUT_MS, maxBuffer: 256 * 1024, stdin: input.body, cwd },
      ));
    } catch (error) {
      throw attachCommandError(error, input.signal);
    }
    const commentId = /#issuecomment-(\d+)\s*$/m.exec(stdout)?.[1];
    if (!commentId) throw unknownCommentOutcome();
    return this.readIssueComment(owner, repository, commentId, input.signal);
  }

  /** Read back the comment the CLI created, because the CLI prints only its URL. */
  private async readIssueComment(
    owner: string,
    repository: string,
    commentId: string,
    signal: AbortSignal,
  ): Promise<PullRequestRemoteCommentReceipt> {
    let body: unknown;
    try {
      body = await this.runJsonApi(
        ["api", `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/issues/comments/${commentId}`],
        signal,
      );
    } catch {
      // The comment exists but could not be read back, so the caller must treat the outcome as unknown.
      throw unknownCommentOutcome();
    }
    const parsed = githubIssueCommentSchema.safeParse(body);
    const url = parsed.success ? normalizeGithubHttpUrl(parsed.data.html_url) : null;
    if (!parsed.success || !url) throw unknownCommentOutcome();
    return { providerNodeId: parsed.data.node_id, url, createdAt: parsed.data.created_at };
  }

  /** Create the pending review that owns a bounded draft submission. */
  async beginReview(input: {
    pullRequestProviderNodeId: string;
    headOid: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<string> {
    const payload = await this.runMutationPayload(
      GITHUB_BEGIN_REVIEW_MUTATION,
      { input: {
        pullRequestId: input.pullRequestProviderNodeId,
        commitOID: input.headOid,
        clientMutationId: input.clientMutationId,
      } },
      "addPullRequestReview",
      githubBeginReviewMutationSchema,
      input.signal,
    );
    if (payload.pullRequestReview.pullRequest.id !== input.pullRequestProviderNodeId) {
      throw new GithubPullRequestMutationClientError(
        "remote_unavailable",
        "The outcome of the GitHub pull request action is unknown.",
        "unknown",
        "other",
      );
    }
    return payload.pullRequestReview.id;
  }

  /** Add every inline thread and reply through one bounded aliased mutation. */
  async addReviewDrafts(input: {
    pullRequestReviewId: string;
    drafts: readonly PullRequestReviewDraftSubmission[];
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<void> {
    if (input.drafts.length === 0) return;
    const plan = buildGithubReviewDraftMutation(
      input.pullRequestReviewId,
      input.drafts,
      input.clientMutationId,
    );
    const response = await this.executeMutation(plan.query, plan.variables, input.signal);
    for (const entry of plan.aliases) {
      const schema = entry.kind === "inline"
        ? githubReviewDraftThreadMutationSchema
        : githubReviewDraftReplyMutationSchema;
      if (schema.safeParse(response.data[entry.alias]).success) continue;
      if (response.errors.length > 0) {
        const diagnostic = response.errors[0];
        const kind = mutationFailureKind(diagnostic);
        const code = mutationErrorCode(diagnostic, kind);
        throw new GithubPullRequestMutationClientError(
          code,
          safeMutationErrorMessage(code, kind),
          "definite",
          kind,
        );
      }
      throw new GithubPullRequestMutationClientError(
        "remote_unavailable",
        "The outcome of the GitHub pull request action is unknown.",
        "unknown",
        "other",
      );
    }
  }

  /** Submit one known pending review after all draft fields were accepted. */
  async submitReview(input: {
    pullRequestReviewId: string;
    event: PullRequestReviewSubmissionEvent;
    body?: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<PullRequestRemoteReviewReceipt> {
    const payload = await this.runMutationPayload(
      GITHUB_SUBMIT_REVIEW_MUTATION,
      { input: {
        pullRequestReviewId: input.pullRequestReviewId,
        event: githubReviewEvent(input.event),
        ...(input.body === undefined ? {} : { body: input.body }),
        clientMutationId: input.clientMutationId,
      } },
      "submitPullRequestReview",
      githubSubmitReviewMutationSchema,
      input.signal,
    );
    const review = payload.pullRequestReview;
    if (review.id !== input.pullRequestReviewId) {
      throw new GithubPullRequestMutationClientError(
        "remote_unavailable",
        "The outcome of the GitHub pull request action is unknown.",
        "unknown",
        "other",
      );
    }
    const url = normalizeGithubHttpUrl(review.url);
    if (!url) {
      throw new GithubPullRequestMutationClientError(
        "remote_unavailable",
        "The outcome of the GitHub pull request action is unknown.",
        "unknown",
        "other",
      );
    }
    return {
      providerNodeId: review.id,
      url,
      state: normalizeSubmittedReviewState(review.state),
      submittedAt: review.submittedAt,
    };
  }

  /** Delete a pending review after a definite downstream failure. */
  async deletePendingReview(input: {
    pullRequestReviewId: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<void> {
    const payload = await this.runMutationPayload(
      GITHUB_DELETE_REVIEW_MUTATION,
      { input: {
        pullRequestReviewId: input.pullRequestReviewId,
        clientMutationId: input.clientMutationId,
      } },
      "deletePullRequestReview",
      githubDeleteReviewMutationSchema,
      input.signal,
    );
    if (payload.pullRequestReview.id !== input.pullRequestReviewId) {
      throw new GithubPullRequestMutationClientError(
        "remote_unavailable",
        "The outcome of the GitHub pull request action is unknown.",
        "unknown",
        "other",
      );
    }
  }

  /** Set draft or ready state through the matching explicit GitHub mutation. */
  async setReadiness(input: {
    pullRequestProviderNodeId: string;
    readiness: PullRequestReadiness;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<PullRequestReadiness> {
    const ready = input.readiness === "ready";
    const payload = await this.runMutationPayload(
      ready ? GITHUB_READY_MUTATION : GITHUB_DRAFT_MUTATION,
      { input: {
        pullRequestId: input.pullRequestProviderNodeId,
        clientMutationId: input.clientMutationId,
      } },
      ready ? "markPullRequestReadyForReview" : "convertPullRequestToDraft",
      githubLifecycleMutationSchema,
      input.signal,
    );
    if (
      payload.pullRequest.id !== input.pullRequestProviderNodeId
      || payload.pullRequest.state !== "OPEN"
      || payload.pullRequest.isDraft === ready
    ) {
      throw new GithubPullRequestMutationClientError(
        "remote_unavailable",
        "The outcome of the GitHub pull request action is unknown.",
        "unknown",
        "other",
      );
    }
    return input.readiness;
  }

  /** Close one pull request after fresh state and permission preflight. */
  async close(input: {
    pullRequestProviderNodeId: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<"closed"> {
    const payload = await this.runMutationPayload(
      GITHUB_CLOSE_MUTATION,
      { input: {
        pullRequestId: input.pullRequestProviderNodeId,
        clientMutationId: input.clientMutationId,
      } },
      "closePullRequest",
      githubLifecycleMutationSchema,
      input.signal,
    );
    if (
      payload.pullRequest.id !== input.pullRequestProviderNodeId
      || payload.pullRequest.state !== "CLOSED"
    ) {
      throw new GithubPullRequestMutationClientError(
        "remote_unavailable",
        "The outcome of the GitHub pull request action is unknown.",
        "unknown",
        "other",
      );
    }
    return "closed";
  }

  /** Reopen one closed, unmerged pull request after fresh state and permission preflight. */
  async reopen(input: {
    pullRequestProviderNodeId: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<"open"> {
    const payload = await this.runMutationPayload(
      GITHUB_REOPEN_MUTATION,
      { input: {
        pullRequestId: input.pullRequestProviderNodeId,
        clientMutationId: input.clientMutationId,
      } },
      "reopenPullRequest",
      githubLifecycleMutationSchema,
      input.signal,
    );
    if (
      payload.pullRequest.id !== input.pullRequestProviderNodeId
      || payload.pullRequest.state !== "OPEN"
    ) {
      throw new GithubPullRequestMutationClientError(
        "remote_unavailable",
        "The outcome of the GitHub pull request action is unknown.",
        "unknown",
        "other",
      );
    }
    return "open";
  }

  /** Resolve or unresolve one review thread, returning the state GitHub reports afterwards. */
  async setThreadResolved(input: {
    threadProviderNodeId: string;
    resolved: boolean;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<PullRequestRemoteThreadResolution> {
    const payload = await this.runMutationPayload(
      input.resolved ? GITHUB_RESOLVE_THREAD_MUTATION : GITHUB_UNRESOLVE_THREAD_MUTATION,
      { input: {
        threadId: input.threadProviderNodeId,
        clientMutationId: input.clientMutationId,
      } },
      input.resolved ? "resolveReviewThread" : "unresolveReviewThread",
      githubThreadResolutionMutationSchema,
      input.signal,
    );
    if (payload.thread.id !== input.threadProviderNodeId || payload.thread.isResolved !== input.resolved) {
      throw new GithubPullRequestMutationClientError(
        "remote_unavailable",
        "The outcome of the GitHub pull request action is unknown.",
        "unknown",
        "other",
      );
    }
    return {
      providerNodeId: payload.thread.id,
      isResolved: payload.thread.isResolved,
      resolvedBy: payload.thread.isResolved ? normalizeGithubActor(payload.thread.resolvedBy) : null,
    };
  }

  /** Mark one file Viewed or clear its mark, confirming GitHub acted on this pull request. */
  async setFileViewed(input: {
    pullRequestProviderNodeId: string;
    path: string;
    viewed: boolean;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<void> {
    const payload = await this.runMutationPayload(
      input.viewed ? GITHUB_MARK_FILE_VIEWED_MUTATION : GITHUB_UNMARK_FILE_VIEWED_MUTATION,
      { input: {
        pullRequestId: input.pullRequestProviderNodeId,
        path: input.path,
        clientMutationId: input.clientMutationId,
      } },
      input.viewed ? "markFileAsViewed" : "unmarkFileAsViewed",
      githubFileViewedMutationSchema,
      input.signal,
    );
    if (payload.pullRequest.id !== input.pullRequestProviderNodeId) {
      throw new GithubPullRequestMutationClientError(
        "remote_unavailable",
        "The outcome of the GitHub pull request action is unknown.",
        "unknown",
        "other",
      );
    }
  }

  /** Post one reply inside a review thread, outside any pending review. */
  async replyToThread(input: {
    threadProviderNodeId: string;
    body: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<PullRequestRemoteCommentReceipt> {
    const payload = await this.runMutationPayload(
      GITHUB_REPLY_TO_THREAD_MUTATION,
      { input: {
        pullRequestReviewThreadId: input.threadProviderNodeId,
        body: input.body,
        clientMutationId: input.clientMutationId,
      } },
      "addPullRequestReviewThreadReply",
      githubThreadReplyMutationSchema,
      input.signal,
    );
    const url = normalizeGithubHttpUrl(payload.comment.url);
    if (!url) {
      throw new GithubPullRequestMutationClientError(
        "remote_unavailable",
        "The outcome of the GitHub pull request action is unknown.",
        "unknown",
        "other",
      );
    }
    return { providerNodeId: payload.comment.id, url, createdAt: payload.comment.createdAt };
  }

  /**
   * Schedule a merge that GitHub performs once the required checks and reviews pass. GitHub's expected-head
   * guard applies, so a push after the viewer looked cancels the schedule instead of merging new code.
   */
  async enableAutoMerge(input: {
    pullRequestProviderNodeId: string;
    expectedHeadOid: string;
    method: PullRequestMergeMethod;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<PullRequestMergeMethod> {
    const payload = await this.runMutationPayload(
      GITHUB_ENABLE_AUTO_MERGE_MUTATION,
      { input: {
        pullRequestId: input.pullRequestProviderNodeId,
        expectedHeadOid: input.expectedHeadOid,
        mergeMethod: githubMergeMethod(input.method),
        clientMutationId: input.clientMutationId,
      } },
      "enablePullRequestAutoMerge",
      githubAutoMergeMutationSchema,
      input.signal,
    );
    const scheduled = payload.pullRequest.autoMergeRequest;
    if (payload.pullRequest.id !== input.pullRequestProviderNodeId || !scheduled) {
      throw new GithubPullRequestMutationClientError(
        "remote_unavailable",
        "The outcome of the GitHub pull request action is unknown.",
        "unknown",
        "other",
      );
    }
    return scheduled.mergeMethod.toLowerCase() as PullRequestMergeMethod;
  }

  /** Cancel a scheduled auto-merge. */
  async disableAutoMerge(input: {
    pullRequestProviderNodeId: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<void> {
    const payload = await this.runMutationPayload(
      GITHUB_DISABLE_AUTO_MERGE_MUTATION,
      { input: {
        pullRequestId: input.pullRequestProviderNodeId,
        clientMutationId: input.clientMutationId,
      } },
      "disablePullRequestAutoMerge",
      githubAutoMergeMutationSchema,
      input.signal,
    );
    if (payload.pullRequest.id !== input.pullRequestProviderNodeId || payload.pullRequest.autoMergeRequest) {
      throw new GithubPullRequestMutationClientError(
        "remote_unavailable",
        "The outcome of the GitHub pull request action is unknown.",
        "unknown",
        "other",
      );
    }
  }

  /**
   * Ask one more user or team for review. `union` keeps the reviewers already requested, and the receipt must
   * list the new one, so a request GitHub quietly dropped (an author, a team without access) is not reported
   * as made.
   */
  async requestReview(input: {
    pullRequestProviderNodeId: string;
    reviewer: PullRequestReviewerTarget;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<void> {
    const reviewerId = input.reviewer.kind === "user" ? input.reviewer.actor.providerNodeId : input.reviewer.providerNodeId;
    const payload = await this.runMutationPayload(
      REQUEST_REVIEWS_MUTATION,
      { input: {
        pullRequestId: input.pullRequestProviderNodeId,
        ...(input.reviewer.kind === "user" ? { userIds: [reviewerId] } : { teamIds: [reviewerId] }),
        union: true,
        clientMutationId: input.clientMutationId,
      } },
      "requestReviews",
      requestReviewsReceiptSchema,
      input.signal,
    );
    const requested = payload.pullRequest.reviewRequests.nodes.some((node) => node.requestedReviewer?.id === reviewerId);
    if (payload.pullRequest.id !== input.pullRequestProviderNodeId || !requested) throw unknownMutationOutcome();
  }

  /**
   * Withdraw one pending review request. GraphQL has no mutation that removes a single request, so this goes
   * through REST (`gh api -X DELETE`), which names the pull request by owner, repository, and number. The
   * response is the pull request with its remaining requests, and it must be the same pull request and no
   * longer list the reviewer, so a withdrawal GitHub did not apply is not reported as made.
   */
  async removeReviewRequest(input: {
    identity: PullRequestIdentity;
    pullRequestProviderNodeId: string;
    reviewer: PullRequestWithdrawnReviewer;
    signal: AbortSignal;
  }): Promise<void> {
    const { identity } = input;
    const path = `repos/${encodeURIComponent(identity.owner)}/${encodeURIComponent(identity.repository)}/pulls/${identity.number}/requested_reviewers`;
    const receipt = await this.runRestMutation(
      ["api", "--method", "DELETE", path, "--input", "-"],
      removeReviewRequestBody(input.reviewer),
      removeReviewRequestReceiptSchema,
      input.signal,
    );
    const reviewerId = input.reviewer.kind === "user" ? input.reviewer.actor.providerNodeId : input.reviewer.providerNodeId;
    const stillRequested = [...receipt.requested_reviewers, ...receipt.requested_teams].some((node) => node.node_id === reviewerId);
    if (receipt.node_id !== input.pullRequestProviderNodeId || stillRequested) throw unknownMutationOutcome();
  }

  /** Put one label on a pull request; the receipt must list it. */
  async addLabel(input: {
    pullRequestProviderNodeId: string;
    labelProviderNodeId: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<void> {
    const payload = await this.runMutationPayload(
      ADD_LABELS_MUTATION,
      { input: {
        labelableId: input.pullRequestProviderNodeId,
        labelIds: [input.labelProviderNodeId],
        clientMutationId: input.clientMutationId,
      } },
      "addLabelsToLabelable",
      labelWriteReceiptSchema,
      input.signal,
    );
    const carried = payload.labelable.labels.nodes.some((label) => label.id === input.labelProviderNodeId);
    if (payload.labelable.id !== input.pullRequestProviderNodeId || !carried) throw unknownMutationOutcome();
  }

  /** Take one label off a pull request; the receipt must no longer list it. */
  async removeLabel(input: {
    pullRequestProviderNodeId: string;
    labelProviderNodeId: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<void> {
    const payload = await this.runMutationPayload(
      REMOVE_LABELS_MUTATION,
      { input: {
        labelableId: input.pullRequestProviderNodeId,
        labelIds: [input.labelProviderNodeId],
        clientMutationId: input.clientMutationId,
      } },
      "removeLabelsFromLabelable",
      labelWriteReceiptSchema,
      input.signal,
    );
    const carried = payload.labelable.labels.nodes.some((label) => label.id === input.labelProviderNodeId);
    if (payload.labelable.id !== input.pullRequestProviderNodeId || carried) throw unknownMutationOutcome();
  }

  /** The repository's first assignable users and, when asked, its organization teams. */
  async listReviewerCandidates(input: {
    identity: PullRequestIdentity;
    includeTeams: boolean;
    signal: AbortSignal;
  }): Promise<PullRequestReviewerTarget[]> {
    const data = await this.runGraphql(
      REVIEWER_CANDIDATES_QUERY,
      {
        repositoryId: input.identity.repositoryNodeId,
        repositoryName: input.identity.repository,
        includeTeams: input.includeTeams,
      },
      input.signal,
    );
    try {
      return parseReviewerCandidates(data, input.identity.repositoryNodeId);
    } catch {
      throw new GithubPullRequestClientError("remote_unavailable", "GitHub returned invalid reviewer data.");
    }
  }

  /** The repository's first labels. */
  async listLabelCandidates(input: { identity: PullRequestIdentity; signal: AbortSignal }): Promise<PullRequestLabel[]> {
    const data = await this.runGraphql(
      LABEL_CANDIDATES_QUERY,
      { repositoryId: input.identity.repositoryNodeId },
      input.signal,
    );
    try {
      return parseLabelCandidates(data, input.identity.repositoryNodeId);
    } catch {
      throw new GithubPullRequestClientError("remote_unavailable", "GitHub returned invalid label data.");
    }
  }

  /** Merge one pull request with GitHub's atomic expected-head guard. */
  async merge(input: {
    pullRequestProviderNodeId: string;
    expectedHeadOid: string;
    method: PullRequestMergeMethod;
    commitHeadline?: string;
    commitBody?: string;
    clientMutationId: string;
    signal: AbortSignal;
  }): Promise<PullRequestRemoteMergeReceipt | null> {
    const payload = await this.runMutationPayload(
      GITHUB_MERGE_MUTATION,
      { input: {
        pullRequestId: input.pullRequestProviderNodeId,
        expectedHeadOid: input.expectedHeadOid,
        mergeMethod: githubMergeMethod(input.method),
        ...(input.commitHeadline === undefined ? {} : { commitHeadline: input.commitHeadline }),
        ...(input.commitBody === undefined ? {} : { commitBody: input.commitBody }),
        clientMutationId: input.clientMutationId,
      } },
      "mergePullRequest",
      githubMergeMutationSchema,
      input.signal,
    );
    if (payload.pullRequest.id !== input.pullRequestProviderNodeId) {
      throw new GithubPullRequestMutationClientError(
        "remote_unavailable",
        "The outcome of the GitHub pull request action is unknown.",
        "unknown",
        "other",
      );
    }
    if (!payload.pullRequest.mergeCommit) return null;
    const url = normalizeGithubHttpUrl(payload.pullRequest.mergeCommit.url);
    if (!url) {
      throw new GithubPullRequestMutationClientError(
        "remote_unavailable",
        "The outcome of the GitHub pull request action is unknown.",
        "unknown",
        "other",
      );
    }
    return { oid: payload.pullRequest.mergeCommit.oid, url };
  }

  /** Read the GitHub stack of each requested pull request in one GraphQL call. */
  async readStacks(request: PullRequestRemoteStacksRequest): Promise<GithubRepositoryStack[]> {
    const data = await this.runGraphql(
      stacksQuery(request.pullRequests),
      stacksVariables(request.pullRequests),
      request.signal,
    );
    return parseStacksData(data, request.pullRequests);
  }

  /** Start GitHub's asynchronous stack merge through the highest pull request to merge. */
  async startStackMerge(input: PullRequestRemoteStackMergeRequest): Promise<StackMergeStatus> {
    return this.runStackMergeApi(
      ["api", "-i", "--method", "PUT", mergeAsyncPath(input.target), "--input", "-"],
      input.signal,
      mergeAsyncBody({ headOid: input.headOid, method: input.method }),
    );
  }

  /** Read the status of a pending stack merge. */
  async pollStackMerge(input: { target: GithubStackRef; uuid: string; signal: AbortSignal }): Promise<StackMergeStatus> {
    return this.runStackMergeApi(
      ["api", "-i", "--method", "GET", mergeAsyncPath(input.target, input.uuid)],
      input.signal,
    );
  }

  /**
   * Run one merge-async call. GitHub's documented 4xx rejections arrive as a non-zero `gh` exit that still
   * carries the response on stdout, so they read as a definite failure; anything unreadable is an unknown outcome.
   */
  private async runStackMergeApi(args: readonly string[], signal: AbortSignal, stdin?: string): Promise<StackMergeStatus> {
    let stdout: string;
    try {
      const result = await this.runner.run(args, {
        signal,
        timeoutMs: GITHUB_REQUEST_TIMEOUT_MS,
        maxBuffer: MAX_GITHUB_RESPONSE_BYTES,
        ...(stdin === undefined ? {} : { stdin }),
      });
      stdout = result.stdout;
    } catch (error) {
      const rejectedStdout = (error as { stdout?: unknown } | null)?.stdout;
      const rejected = typeof rejectedStdout === "string" ? parseMergeAsyncResponse(rejectedStdout) : null;
      if (rejected) return rejected;
      const normalized = normalizeCommandError(error, signal);
      throw new GithubPullRequestMutationClientError(
        normalized.code,
        "The outcome of the GitHub pull request action is unknown.",
        "unknown",
        "other",
        normalized.retryAfterSeconds,
        normalized.resetAt,
      );
    }
    const status = parseMergeAsyncResponse(stdout);
    if (status) return status;
    throw new GithubPullRequestMutationClientError(
      "remote_unavailable",
      "The outcome of the GitHub pull request action is unknown.",
      "unknown",
      "other",
    );
  }
}
