import { z } from "zod";
import {
  PULL_REQUEST_COMMIT_SUBJECT_MAX_LENGTH,
  PULL_REQUEST_FILE_PATH_MAX_LENGTH,
  type PullRequestCommit,
} from "@mcode/contracts/pull-requests";
import type {
  PullRequestRemoteCommitsPage,
  PullRequestRemoteViewedFilesPage,
} from "./pull-request-remote.js";

const oidSchema = z.string().regex(/^[0-9a-f]{40,64}$/i);

const githubCommitNodeSchema = z.object({
  commit: z.object({
    oid: oidSchema,
    abbreviatedOid: z.string().min(4).max(40),
    messageHeadline: z.string().max(PULL_REQUEST_COMMIT_SUBJECT_MAX_LENGTH * 4),
    committedDate: z.string().datetime({ offset: true }),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    changedFilesIfAvailable: z.number().int().nonnegative().nullable(),
    parents: z.object({ nodes: z.array(z.object({ oid: oidSchema })).max(1) }),
  }),
});

const githubCommitsPullRequestSchema = z.object({
  number: z.number().int().positive(),
  headRefOid: oidSchema,
  commits: z.object({
    pageInfo: z.object({
      hasPreviousPage: z.boolean(),
      startCursor: z.string().min(1).max(512).nullable(),
    }),
    nodes: z.array(githubCommitNodeSchema).max(100),
  }),
});

const githubViewedFilesPullRequestSchema = z.object({
  number: z.number().int().positive(),
  headRefOid: oidSchema,
  files: z.object({
    pageInfo: z.object({
      hasNextPage: z.boolean(),
      endCursor: z.string().min(1).max(512).nullable(),
    }),
    nodes: z
      .array(
        z.object({
          path: z.string().min(1).max(PULL_REQUEST_FILE_PATH_MAX_LENGTH),
          viewerViewedState: z.enum(["VIEWED", "UNVIEWED", "DISMISSED"]),
        }),
      )
      .max(100),
  }),
});

/** Result of a mark or unmark Viewed mutation: the pull request GitHub says it changed. */
export const githubFileViewedMutationSchema = z.object({
  pullRequest: z.object({ id: z.string().min(1).max(256) }),
});

/**
 * Reads one page of commits newest first. GraphQL pages an oldest-first connection from its end with
 * `last` and `before`, so each page is reversed here to put the newest commit first.
 */
export const GITHUB_COMMITS_QUERY = `query PullRequestCommits(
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
        commits(last: $limit, before: $cursor) {
          pageInfo { hasPreviousPage startCursor }
          nodes {
            commit {
              oid
              abbreviatedOid
              messageHeadline
              committedDate
              additions
              deletions
              changedFilesIfAvailable
              parents(first: 1) { nodes { oid } }
            }
          }
        }
      }
    }
  }
}`;

/** Reads one page of the viewer's per-file Viewed state. */
export const GITHUB_VIEWED_FILES_QUERY = `query PullRequestViewedFiles(
  $repositoryId: ID!
  $number: Int!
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
        files(first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes { path viewerViewedState }
        }
      }
    }
  }
}`;

const githubSinceReviewPullRequestSchema = z.object({
  number: z.number().int().positive(),
  headRefOid: oidSchema,
  viewerDidAuthor: z.boolean(),
  viewerLatestReview: z
    .object({
      state: z.enum(["PENDING", "COMMENTED", "APPROVED", "CHANGES_REQUESTED", "DISMISSED"]),
      submittedAt: z.string().datetime({ offset: true }).nullable(),
      commit: z.object({ oid: oidSchema }).nullable(),
    })
    .nullable(),
});

/**
 * Reads the pull request's head, whether the viewer wrote it, and the commit of the viewer's latest review.
 * GitHub's field is the viewer's latest review of any state, so a review still in draft is told apart by its
 * state and missing submission time.
 */
export const GITHUB_SINCE_REVIEW_QUERY = `query PullRequestSinceReview($repositoryId: ID!, $number: Int!) {
  repositoryNode: node(id: $repositoryId) {
    ... on Repository {
      id
      name
      owner { login }
      pullRequest(number: $number) {
        number
        headRefOid
        viewerDidAuthor
        viewerLatestReview {
          state
          submittedAt
          commit { oid }
        }
      }
    }
  }
}`;

/** The projection that keeps a REST comparison response to the few fields the Since your last review check reads. */
export const GITHUB_COMPARISON_SUMMARY_PROJECTION = `{
  status: .status,
  total_commits: .total_commits,
  files: ((.files // []) | length)
}`;

const githubComparisonSummarySchema = z.object({
  status: z.enum(["ahead", "behind", "diverged", "identical"]),
  total_commits: z.number().int().nonnegative(),
  files: z.number().int().nonnegative(),
});

/** What GitHub's comparison of the reviewed commit to the head says. */
export interface GithubComparisonSummary {
  /** `ahead` means the head contains the baseline and has commits after it. */
  status: "ahead" | "behind" | "diverged" | "identical";
  /** Commits after the baseline as GitHub counts them, not the length of its capped commit list. */
  totalCommits: number;
  /** Files in the comparison's list, which GitHub cuts at 300. */
  files: number;
}

/** Validate a projected comparison response, or return null when GitHub's data is malformed. */
export function parseGithubComparisonSummary(raw: unknown): GithubComparisonSummary | null {
  const parsed = githubComparisonSummarySchema.safeParse(raw);
  if (!parsed.success) return null;
  return { status: parsed.data.status, totalCommits: parsed.data.total_commits, files: parsed.data.files };
}

/**
 * Validate the viewer's review data. `reviewedOid` is the commit of a submitted review by a viewer who did not
 * write the pull request, and null otherwise; the whole result is null when GitHub's data is malformed.
 */
export function parseGithubSinceReview(
  rawPullRequest: unknown,
  expectedNumber: number,
): { headOid: string; reviewedOid: string | null } | null {
  const parsed = githubSinceReviewPullRequestSchema.safeParse(rawPullRequest);
  if (!parsed.success || parsed.data.number !== expectedNumber) return null;
  const { headRefOid, viewerDidAuthor, viewerLatestReview: review } = parsed.data;
  if (viewerDidAuthor || !review || review.state === "PENDING" || review.submittedAt === null) {
    return { headOid: headRefOid, reviewedOid: null };
  }
  return { headOid: headRefOid, reviewedOid: review.commit?.oid ?? null };
}

/** Marks one file Viewed for the signed-in viewer. */
export const GITHUB_MARK_FILE_VIEWED_MUTATION = `mutation MarkFileAsViewed($input: MarkFileAsViewedInput!) {
  markFileAsViewed(input: $input) { pullRequest { id } }
}`;

/** Clears one file's Viewed mark for the signed-in viewer. */
export const GITHUB_UNMARK_FILE_VIEWED_MUTATION = `mutation UnmarkFileAsViewed($input: UnmarkFileAsViewedInput!) {
  unmarkFileAsViewed(input: $input) { pullRequest { id } }
}`;

/** Validate one commits page and return it newest first, or null when GitHub's data is malformed. */
export function parseGithubCommitsPage(
  rawPullRequest: unknown,
  expectedNumber: number,
): PullRequestRemoteCommitsPage | null {
  const parsed = githubCommitsPullRequestSchema.safeParse(rawPullRequest);
  if (!parsed.success || parsed.data.number !== expectedNumber) return null;
  const items: PullRequestCommit[] = [];
  for (const node of parsed.data.commits.nodes) {
    const parent = node.commit.parents.nodes.at(0);
// A root commit has no parent to compare against, so it is left out.
    if (!parent) continue;
    items.push({
      oid: node.commit.oid,
      abbreviatedOid: node.commit.abbreviatedOid,
      parentOid: parent.oid,
      subject: node.commit.messageHeadline.slice(0, PULL_REQUEST_COMMIT_SUBJECT_MAX_LENGTH),
      committedAt: node.commit.committedDate,
      additions: node.commit.additions,
      deletions: node.commit.deletions,
      changedFiles: node.commit.changedFilesIfAvailable,
    });
  }
  const { pageInfo } = parsed.data.commits;
  return {
    items: items.reverse(),
    nextCursor: pageInfo.hasPreviousPage ? pageInfo.startCursor : null,
    headOid: parsed.data.headRefOid,
  };
}

/**
 * Validate one Viewed-files page and keep only the paths in the exact Viewed state, or return null when
 * GitHub's data is malformed.
 */
export function parseGithubViewedFilesPage(
  rawPullRequest: unknown,
  expectedNumber: number,
): PullRequestRemoteViewedFilesPage | null {
  const parsed = githubViewedFilesPullRequestSchema.safeParse(rawPullRequest);
  if (!parsed.success || parsed.data.number !== expectedNumber) return null;
  const { pageInfo, nodes } = parsed.data.files;
  return {
    // DISMISSED means the file changed after it was viewed, so GitHub asks for another look: not Viewed.
    paths: nodes.filter((node) => node.viewerViewedState === "VIEWED").map((node) => node.path),
    nextCursor: pageInfo.hasNextPage ? pageInfo.endCursor : null,
    headOid: parsed.data.headRefOid,
  };
}
