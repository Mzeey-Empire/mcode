import { z } from "zod";
import {
  PULL_REQUEST_LABELS_MAX,
  PULL_REQUEST_REVIEWER_CANDIDATES_MAX,
  type PullRequestLabel,
  type PullRequestReviewerTarget,
  type PullRequestWithdrawnReviewer,
} from "@mcode/contracts/pull-requests";
import { normalizeGithubReviewerTarget } from "./github-pull-request-detail-normalizers.js";

/** Users and teams per candidate list, which is also the bound GitHub's connections are read to. */
const CANDIDATE_PAGE_SIZE = 100;

/**
 * One read of who can be asked to review: the repository's assignable users, and, when the viewer's token can
 * list teams, the organization teams that have the repository. A user-owned repository has no teams.
 */
export const REVIEWER_CANDIDATES_QUERY = `query PullRequestReviewerCandidates($repositoryId: ID!, $repositoryName: String!, $includeTeams: Boolean!) {
  repositoryNode: node(id: $repositoryId) {
    ... on Repository {
      id
      assignableUsers(first: ${CANDIDATE_PAGE_SIZE}) {
        nodes { __typename id login avatarUrl url }
      }
      owner {
        __typename
        ... on Organization @include(if: $includeTeams) {
          teams(first: ${CANDIDATE_PAGE_SIZE}) {
            nodes {
              __typename
              id
              slug
              organization { login }
              repositories(first: ${CANDIDATE_PAGE_SIZE}, query: $repositoryName) { nodes { id } }
            }
          }
        }
      }
    }
  }
}`;

/** One read of the repository's label connection. */
export const LABEL_CANDIDATES_QUERY = `query PullRequestLabelCandidates($repositoryId: ID!) {
  repositoryNode: node(id: $repositoryId) {
    ... on Repository {
      id
      labels(first: ${CANDIDATE_PAGE_SIZE}) { nodes { id name } }
    }
  }
}`;

const reviewerCandidatesSchema = z.object({
  repositoryNode: z
    .object({
      id: z.string().min(1).max(256),
      assignableUsers: z.object({ nodes: z.array(z.unknown()).max(CANDIDATE_PAGE_SIZE) }),
      owner: z
        .object({
          teams: z
            .object({
              nodes: z
                .array(
                  z.object({
                    __typename: z.literal("Team"),
                    id: z.string().min(1).max(256),
                    slug: z.string().min(1).max(1_024),
                    organization: z.object({ login: z.string().min(1).max(1_024) }),
                    repositories: z.object({ nodes: z.array(z.object({ id: z.string() })) }),
                  }),
                )
                .max(CANDIDATE_PAGE_SIZE),
            })
            .optional(),
        })
        .optional(),
    })
    .nullable(),
});

const labelCandidatesSchema = z.object({
  repositoryNode: z
    .object({
      id: z.string().min(1).max(256),
      labels: z.object({
        nodes: z
          .array(z.object({ id: z.string().min(1).max(256), name: z.string().min(1).max(1_024) }))
          .max(CANDIDATE_PAGE_SIZE),
      }),
    })
    .nullable(),
});

/**
 * The reviewer targets a repository offers: its assignable users, then the organization teams that have the
 * repository, capped together. A team only counts when the repository is among the repositories it reads, so the
 * menu never offers a team GitHub would refuse. Throws on malformed data or a missing repository.
 */
export function parseReviewerCandidates(data: unknown, repositoryNodeId: string): PullRequestReviewerTarget[] {
  const node = reviewerCandidatesSchema.parse(data).repositoryNode;
  if (!node || node.id !== repositoryNodeId) throw new Error("GitHub returned no matching repository.");
  const users = node.assignableUsers.nodes.flatMap((user) => {
    const target = normalizeGithubReviewerTarget(user);
    return target?.kind === "user" ? [target] : [];
  });
  const teams = (node.owner?.teams?.nodes ?? [])
    .filter((team) => team.repositories.nodes.some((repository) => repository.id === repositoryNodeId))
    .flatMap((team) => {
      const target = normalizeGithubReviewerTarget(team);
      return target ? [target] : [];
    });
  return [...users, ...teams].slice(0, PULL_REQUEST_REVIEWER_CANDIDATES_MAX);
}

/** The repository's first labels, each with the node id a label write needs. */
export function parseLabelCandidates(data: unknown, repositoryNodeId: string): PullRequestLabel[] {
  const node = labelCandidatesSchema.parse(data).repositoryNode;
  if (!node || node.id !== repositoryNodeId) throw new Error("GitHub returned no matching repository.");
  return node.labels.nodes
    .map((label) => ({ providerNodeId: label.id, name: label.name.slice(0, 100) }))
    .slice(0, PULL_REQUEST_LABELS_MAX);
}

/** Ask GitHub to add reviewers to the ones already requested, then read the requests back to prove it. */
export const REQUEST_REVIEWS_MUTATION = `mutation RequestPullRequestReviews($input: RequestReviewsInput!) {
  requestReviews(input: $input) {
    pullRequest {
      id
      reviewRequests(first: ${CANDIDATE_PAGE_SIZE}) {
        nodes { requestedReviewer { __typename ... on User { id } ... on Team { id } } }
      }
    }
  }
}`;

/** Put labels on a pull request, then read its labels back to prove it. */
export const ADD_LABELS_MUTATION = `mutation AddPullRequestLabels($input: AddLabelsToLabelableInput!) {
  addLabelsToLabelable(input: $input) {
    labelable { ... on PullRequest { id labels(first: ${CANDIDATE_PAGE_SIZE}) { nodes { id } } } }
  }
}`;

/** Take labels off a pull request, then read its labels back to prove it. */
export const REMOVE_LABELS_MUTATION = `mutation RemovePullRequestLabels($input: RemoveLabelsFromLabelableInput!) {
  removeLabelsFromLabelable(input: $input) {
    labelable { ... on PullRequest { id labels(first: ${CANDIDATE_PAGE_SIZE}) { nodes { id } } } }
  }
}`;

/** What `requestReviews` returns: the pull request and every reviewer now requested. */
export const requestReviewsReceiptSchema = z.object({
  pullRequest: z.object({
    id: z.string().min(1).max(256),
    reviewRequests: z.object({
      nodes: z
        .array(z.object({ requestedReviewer: z.object({ id: z.string().max(256).optional() }).nullable() }))
        .max(CANDIDATE_PAGE_SIZE),
    }),
  }),
});

/**
 * Body of GitHub's REST `DELETE .../requested_reviewers`. GraphQL has no mutation that removes one review
 * request, so withdrawal goes through REST, which names a user by login and a team by slug. `reviewers` is
 * required even when only a team is withdrawn.
 */
export function removeReviewRequestBody(reviewer: PullRequestWithdrawnReviewer): {
  reviewers: string[];
  team_reviewers?: string[];
} {
  return reviewer.kind === "user"
    ? { reviewers: [reviewer.actor.login] }
    : { reviewers: [], team_reviewers: [reviewer.slug] };
}

/** Upper bound on the requests REST lists back, far above the 100 GraphQL reads, so a large list is not misread. */
const REST_REVIEW_REQUESTS_MAX = 1_000;

/** What the REST withdrawal returns: the pull request, with every user and team still asked to review. */
export const removeReviewRequestReceiptSchema = z.object({
  node_id: z.string().min(1).max(256),
  requested_reviewers: z.array(z.object({ node_id: z.string().min(1).max(256) })).max(REST_REVIEW_REQUESTS_MAX),
  requested_teams: z.array(z.object({ node_id: z.string().min(1).max(256) })).max(REST_REVIEW_REQUESTS_MAX),
});

/** What the label writes return: the pull request and every label it now carries. */
export const labelWriteReceiptSchema = z.object({
  labelable: z.object({
    id: z.string().min(1).max(256),
    labels: z.object({ nodes: z.array(z.object({ id: z.string().min(1).max(256) })).max(CANDIDATE_PAGE_SIZE) }),
  }),
});
