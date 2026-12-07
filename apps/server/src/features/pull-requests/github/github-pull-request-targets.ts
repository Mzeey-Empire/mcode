import { z } from "zod";
import { PullRequestTargetSchema, type PullRequestTargetsListParams } from "@mcode/contracts/github";

/** Repository identity and paging arguments for the GitHub target query. */
export type RepositoryPullRequestTargetsRequest = Omit<PullRequestTargetsListParams, "workspaceId"> & {
  owner: string;
  name: string;
  signal: AbortSignal;
};

const targetFields = "number title headRefName author { login } isCrossRepository url state isDraft";
const targetNodeSchema = PullRequestTargetSchema().extend({
  author: z.object({ login: z.string().max(100) }).nullable(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  isDraft: z.boolean(),
});
const exactTargetSchema = z.object({ repository: z.object({
  pullRequest: targetNodeSchema.extend({ state: z.enum(["OPEN", "CLOSED", "MERGED"]) }).nullable(),
}) });

/** Exact-number lookup used before the first numeric search page. */
export const exactPullRequestTargetQuery = `query ExactPullRequestTarget($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { ${targetFields} } }
}`;

/** Return an exact-number target only when its lifecycle is allowed. */
export function parseExactPullRequestTarget(data: unknown, states: RepositoryPullRequestTargetsRequest["states"]) {
  const node = exactTargetSchema.parse(data).repository.pullRequest;
  if (!node) return null;
  const target = normalizeTarget(node);
  if (!(states ?? ["open"]).includes(target.state === "draft" ? "open" : target.state)) return null;
  return target;
}

function normalizeTarget(node: z.infer<typeof targetNodeSchema>) {
  let state: "open" | "draft" | "closed" | "merged";
  switch (node.state) {
    case "OPEN":
      state = node.isDraft ? "draft" : "open";
      break;
    case "CLOSED":
      state = "closed";
      break;
    case "MERGED":
      state = "merged";
      break;
    default: {
      const exhaustive: never = node.state;
      return exhaustive;
    }
  }
  return PullRequestTargetSchema().parse({ ...node, state, author: node.author?.login ?? null });
}
const connectionSchema = z.object({
  nodes: z.array(targetNodeSchema),
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
});
const searchPageSchema = z.object({ search: connectionSchema.extend({ issueCount: z.number().int().nonnegative() }) });
const repositoryPageSchema = z.object({ repository: z.object({
  pullRequests: connectionSchema.extend({ totalCount: z.number().int().nonnegative() }),
}) });

/** GraphQL repository connection for a lifecycle-filtered PR page. */
export const repositoryPullRequestTargetsQuery = `query RepositoryPullRequestTargets(
  $owner: String!, $name: String!, $first: Int!, $after: String, $states: [PullRequestState!]!
) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: $states, first: $first, after: $after, orderBy: {field: UPDATED_AT, direction: DESC}) {
      totalCount pageInfo { hasNextPage endCursor } nodes { ${targetFields} }
    }
  }
}`;

/** GraphQL search connection for repository-scoped open PR targets. */
export const searchPullRequestTargetsQuery = `query SearchPullRequestTargets($query: String!, $first: Int!, $after: String) {
  search(query: $query, type: ISSUE, first: $first, after: $after) {
    issueCount pageInfo { hasNextPage endCursor } nodes { ... on PullRequest { ${targetFields} } }
  }
}`;

/** Validate GitHub's target connection before exposing rows across the RPC boundary. */
export function parsePullRequestTargetPage(data: unknown, searched: boolean) {
  const connection = searched
    ? searchPageSchema.parse(data).search
    : repositoryPageSchema.parse(data).repository.pullRequests;
  if (connection.pageInfo.hasNextPage && !connection.pageInfo.endCursor) {
    throw new Error("GitHub returned a page without its continuation cursor");
  }
  return {
    ok: true as const,
    items: connection.nodes.map(normalizeTarget),
    total: "issueCount" in connection ? connection.issueCount : connection.totalCount,
    nextCursor: connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null,
  };
}
