import { z } from "zod";
import type { ThreadPullRequestState } from "@mcode/contracts/models/thread-pull-request";
import type { CheckRun, PrInfo } from "@mcode/contracts/github";

const githubThreadPullRequestSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  isDraft: z.boolean(),
  title: z.string().max(65_536),
  url: z.string().url().max(4_096),
});

const githubBranchPullRequestNodeSchema = githubThreadPullRequestSchema.extend({
  headRepository: z.object({ nameWithOwner: z.string().max(1_024) }).nullable(),
});

const githubBranchPullRequestsSchema = z.array(z.object({
  data: z.object({ repository: z.object({
    pullRequests: z.object({ nodes: z.array(githubBranchPullRequestNodeSchema) }),
  }) }),
}));

const githubCheckCountEntrySchema = z.object({
  state: z.string().max(64),
  count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

/** The per-state context counts GitHub reports for a status check rollup. */
export const githubCheckCountsSchema = z.object({
  checkRunCountsByState: z.array(githubCheckCountEntrySchema).max(64).nullish(),
  statusContextCountsByState: z.array(githubCheckCountEntrySchema).max(64).nullish(),
});

function normalizeThreadPullRequest(pr: z.infer<typeof githubThreadPullRequestSchema>): PrInfo {
  return { number: pr.number, title: pr.title.slice(0, 512), url: pr.url,
    state: normalizeThreadPullRequestState(pr.state, pr.isDraft) };
}

/** Parse and normalize a branch lookup response at the GitHub boundary. */
export function parseGithubThreadPullRequest(input: unknown): PrInfo | null {
  const parsed = githubThreadPullRequestSchema.safeParse(input);
  return parsed.success ? normalizeThreadPullRequest(parsed.data) : null;
}

/**
 * Normalize every page returned by a paginated branch PR discovery, keeping only PRs whose head
 * branch lives in `headRepository` (`owner/name`).
 */
export function parseGithubBranchPullRequests(input: unknown, headRepository: string): PrInfo[] {
  // GitHub matches `headRefName` across forks, so a fork reusing the branch name would otherwise link to this thread.
  const head = headRepository.toLowerCase();
  return githubBranchPullRequestsSchema.parse(input)
    .flatMap((page) => page.data.repository.pullRequests.nodes)
    .filter((pr) => pr.headRepository?.nameWithOwner.toLowerCase() === head)
    .map(normalizeThreadPullRequest);
}

/** Normalize legacy and GitHub lifecycle observations at the provider boundary. */
export function normalizeThreadPullRequestState(state: string, isDraft = false): ThreadPullRequestState {
  switch (state.toLowerCase()) {
    case "open": return isDraft ? "draft" : "open";
    case "draft": return "draft";
    case "merged": return "merged";
    case "closed": return "closed";
    default: return "unresolved";
  }
}
import type { PullRequestRelationship, PullRequestState, PullRequestSummary } from "@mcode/contracts/pull-requests";

const githubActorSchema = z.object({
  id: z.string().min(1).max(256),
  login: z.string().min(1).max(1_024),
  avatarUrl: z.string().max(4_096).nullable().optional(),
  url: z.string().max(4_096).nullable().optional(),
});

const githubRequestedReviewerSchema = z.discriminatedUnion("__typename", [
  z.object({
    __typename: z.literal("User"),
    id: z.string().min(1).max(256),
    login: z.string().min(1).max(1_024),
  }),
  z.object({
    __typename: z.literal("Team"),
    id: z.string().min(1).max(256),
    slug: z.string().min(1).max(1_024),
    organization: z.object({ login: z.string().min(1).max(1_024) }),
  }),
]);

const githubPullRequestNodeSchema = z.object({
  id: z.string().min(1).max(256),
  number: z.number().int().positive().max(2_147_483_647),
  url: z.string().max(4_096),
  title: z.string().max(65_536),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  isDraft: z.boolean(),
  additions: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  deletions: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  updatedAt: z.string().datetime({ offset: true }),
  author: githubActorSchema.nullable(),
  repository: z.object({
    id: z.string().min(1).max(256),
    name: z.string().min(1).max(1_024),
    owner: z.object({ login: z.string().min(1).max(1_024) }),
  }),
  headRefName: z.string().min(1).max(1_024),
  headRefOid: z.string().regex(/^[0-9a-f]{40,64}$/i).nullable(),
  headRepository: z
    .object({
      name: z.string().min(1).max(1_024),
      owner: z.object({ login: z.string().min(1).max(1_024) }),
    })
    .nullable(),
  baseRefName: z.string().min(1).max(1_024),
  baseRefOid: z.string().regex(/^[0-9a-f]{40,64}$/i).nullable(),
  baseRepository: z
    .object({
      defaultBranchRef: z
        .object({ name: z.string().min(1).max(1_024) })
        .nullable(),
    })
    .nullable(),
  comments: z.object({
    totalCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  }),
  commits: z.object({
    nodes: z
      .array(
        z.object({
          commit: z.object({
            statusCheckRollup: z
              .object({ state: z.string().max(64), contexts: githubCheckCountsSchema })
              .nullable(),
          }),
        }),
      )
      .max(1),
  }),
  reviewRequests: z.object({
    nodes: z
      .array(
        z.object({
          requestedReviewer: githubRequestedReviewerSchema.nullable(),
        }),
      )
      .max(50),
  }),
});

/** Parsed GitHub pull request node with unknown provider fields removed. */
export type GithubPullRequestNode = z.infer<typeof githubPullRequestNodeSchema>;

/** Parse a hostile GitHub GraphQL node into the bounded normalization input. */
export function parseGithubPullRequestNode(input: unknown): GithubPullRequestNode | null {
  const parsed = githubPullRequestNodeSchema.safeParse(input);
  return parsed.success ? parsed.data : null;
}

/** Map a GitHub pull request lifecycle value to the provider-neutral state. */
export function normalizeGithubPullRequestState(
  state: GithubPullRequestNode["state"],
): PullRequestState {
  switch (state) {
    case "OPEN":
      return "open";
    case "CLOSED":
      return "closed";
    case "MERGED":
      return "merged";
  }
}

/** Map a GitHub status rollup value to the compact inbox check state. */
export function normalizeGithubCheckState(
  state: string | null | undefined,
): PullRequestSummary["checks"]["state"] {
  switch (state) {
    case "SUCCESS":
      return "passing";
    case "ERROR":
    case "FAILURE":
      return "failing";
    case "EXPECTED":
    case "PENDING":
      return "pending";
    case "NEUTRAL":
      return "neutral";
    default:
      return "unknown";
  }
}

/**
 * Normalize a GitHub check conclusion to the conclusion a check run carries. An unknown or
 * attention-needing conclusion (such as action required) counts as a failure, so a check never reads passing by accident.
 */
export function normalizeGithubCheckConclusion(conclusion: string | null): CheckRun["conclusion"] {
  if (conclusion === null) return null;
  const normalized = conclusion.toLowerCase();
  if (normalized === "success") return "success";
  if (normalized === "cancelled") return "cancelled";
  if (normalized === "skipped") return "skipped";
  if (normalized === "timed_out") return "timed_out";
  if (normalized === "neutral") return "neutral";
  return "failure";
}

type CheckGroup = "failing" | "running" | "passing";

/** Check run states that are not yet completed. Every other state names a conclusion, or COMPLETED without one. */
const RUNNING_CHECK_RUN_STATES: ReadonlySet<string> = new Set(["IN_PROGRESS", "PENDING", "QUEUED", "REQUESTED", "WAITING"]);

/** Groups a rollup check run state the way a linked PR's own checks group a run. Cancelled, skipped and neutral runs have no group. */
function checkRunStateGroup(state: string): CheckGroup | null {
  if (RUNNING_CHECK_RUN_STATES.has(state)) return "running";
  const conclusion = state === "COMPLETED" ? null : normalizeGithubCheckConclusion(state);
  if (conclusion === "success") return "passing";
  return conclusion === "failure" || conclusion === "timed_out" ? "failing" : null;
}

/** Groups a commit status context state with the same meaning the aggregate state gives it. */
function statusContextStateGroup(state: string): CheckGroup | null {
  switch (normalizeGithubCheckState(state)) {
    case "passing": return "passing";
    case "failing": return "failing";
    case "pending": return "running";
    default: return null;
  }
}

/**
 * Build the checks summary of one pull request from its latest commit's rollup. A missing rollup
 * has no checks, so every count is zero.
 */
export function normalizeGithubChecksSummary(
  rollup: { state: string; contexts: z.infer<typeof githubCheckCountsSchema> } | null | undefined,
): PullRequestSummary["checks"] {
  const counts: Record<CheckGroup, number> = { failing: 0, running: 0, passing: 0 };
  for (const entry of rollup?.contexts.checkRunCountsByState ?? []) {
    const group = checkRunStateGroup(entry.state);
    if (group) counts[group] += entry.count;
  }
  for (const entry of rollup?.contexts.statusContextCountsByState ?? []) {
    const group = statusContextStateGroup(entry.state);
    if (group) counts[group] += entry.count;
  }
  return { state: normalizeGithubCheckState(rollup?.state), ...counts };
}

/** Resolve direct and team review-request relationships from GitHub reviewer nodes. */
export function normalizeGithubRequestedRelationships(
  node: GithubPullRequestNode,
  viewerLogin: string,
  teamRequestsAllowed: boolean,
  viewerTeamNodeIds: ReadonlySet<string>,
): PullRequestRelationship[] {
  const requestedReviewers = node.reviewRequests.nodes
    .map((entry) => entry.requestedReviewer)
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  const direct = requestedReviewers.some(
    (reviewer) =>
      reviewer.__typename === "User" &&
      reviewer.login.localeCompare(viewerLogin, undefined, { sensitivity: "accent" }) === 0,
  );
  const team = teamRequestsAllowed && requestedReviewers.some(
    (reviewer) =>
      reviewer.__typename === "Team" && viewerTeamNodeIds.has(reviewer.id),
  );

  const relationships: PullRequestRelationship[] = [];
  if (direct || (requestedReviewers.length === 0 && !team)) {
    relationships.push("direct_review_requested");
  }
  if (team) relationships.push("team_review_requested");
  return relationships;
}

function normalizeGithubPullRequestAuthor(
  author: GithubPullRequestNode["author"],
): PullRequestSummary["author"] {
  if (!author) return null;
  return {
    providerNodeId: author.id,
    login: author.login.slice(0, 100),
    avatarUrl: author.avatarUrl ?? null,
    profileUrl: author.url ?? null,
  };
}

/** A repository with no default branch ref (empty, or unreadable) has no default to match. */
function isDefaultBaseBranch(node: GithubPullRequestNode): boolean {
  return node.baseRepository?.defaultBranchRef?.name === node.baseRefName;
}

/** Normalize one GitHub GraphQL node into the bounded provider-neutral inbox row. */
export function normalizeGithubPullRequest(
  node: GithubPullRequestNode,
  relationships: PullRequestRelationship[],
): PullRequestSummary | null {
  if (relationships.length === 0) return null;

  const title = node.title.slice(0, 512);
  const owner = node.repository.owner.login.slice(0, 100);
  const repository = node.repository.name.slice(0, 100);
  const headOwner = node.headRepository?.owner.login.slice(0, 100) ?? null;
  const headRepository = node.headRepository?.name.slice(0, 100) ?? null;
  const statusRollup = node.commits.nodes.at(0)?.commit.statusCheckRollup;

  return {
    identity: {
      provider: "github",
      repositoryNodeId: node.repository.id,
      owner,
      repository,
      number: node.number,
    },
    url: node.url,
    title,
    author: normalizeGithubPullRequestAuthor(node.author),
    state: normalizeGithubPullRequestState(node.state),
    readiness: node.isDraft ? "draft" : "ready",
    head: {
      owner: headOwner,
      repository: headRepository,
      name: node.headRefName.slice(0, 255),
      oid: node.headRefOid,
    },
    base: {
      owner,
      repository,
      name: node.baseRefName.slice(0, 255),
      oid: node.baseRefOid,
    },
    baseIsDefault: isDefaultBaseBranch(node),
    relationships,
    checks: normalizeGithubChecksSummary(statusRollup),
    commentCount: node.comments.totalCount,
    additions: node.additions,
    deletions: node.deletions,
    updatedAt: node.updatedAt,
  };
}
