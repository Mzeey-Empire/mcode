import { z } from "zod";
import type { PullRequestResolveResult } from "@mcode/contracts/pull-requests";
import { PullRequestResolveResultSchema } from "@mcode/contracts/pull-requests";
import { normalizeGithubActor, normalizeGithubHttpUrl } from "./github-pull-request-detail-normalizers.js";
import { normalizeGithubPullRequestState } from "./github-pull-request-normalizers.js";

/** GraphQL lookup of one pull request by repository owner, name, and number. */
export const resolvePullRequestQuery = `query ResolvePullRequest($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    id
    name
    owner { login }
    pullRequest(number: $number) {
      number
      url
      title
      state
      isDraft
      createdAt
      author { login avatarUrl url ... on Node { id } }
    }
  }
}`;

const resolveSchema = z.object({
  repository: z
    .object({
      id: z.string().min(1).max(256),
      name: z.string().min(1).max(100),
      owner: z.object({ login: z.string().min(1).max(100) }),
      pullRequest: z
        .object({
          number: z.number().int().positive().max(2_147_483_647),
          url: z.string().max(4_096),
          title: z.string().max(65_536),
          state: z.enum(["OPEN", "CLOSED", "MERGED"]),
          isDraft: z.boolean(),
          createdAt: z.string().datetime({ offset: true }),
          author: z.unknown(),
        })
        .nullable(),
    })
    .nullable(),
});

/** Why a lookup produced no pull request: the repository or number does not exist for this viewer. */
export class ResolvePullRequestNotFoundError extends Error {}

/**
 * Turn GitHub's lookup payload into the resolve result, carrying the repository node id that the
 * detail reads require. Throws when GitHub returns no repository or pull request, or malformed data.
 */
export function parseResolvedPullRequest(data: unknown): PullRequestResolveResult & { ok: true } {
  const parsed = resolveSchema.parse(data);
  const repository = parsed.repository;
  const node = repository?.pullRequest;
  if (!repository || !node) throw new ResolvePullRequestNotFoundError("The pull request was not found.");
  const url = normalizeGithubHttpUrl(node.url);
  if (!url) throw new z.ZodError([{ code: "custom", path: ["url"], message: "Invalid pull request URL" }]);
  const result = PullRequestResolveResultSchema().parse({
    ok: true,
    identity: {
      provider: "github",
      repositoryNodeId: repository.id,
      owner: repository.owner.login,
      repository: repository.name,
      number: node.number,
    },
    url,
    title: node.title.slice(0, 512),
    state: normalizeGithubPullRequestState(node.state),
    readiness: node.isDraft ? "draft" : "ready",
    author: normalizeGithubActor(node.author),
    openedAt: node.createdAt,
  });
  if (!result.ok) throw new Error("Resolved pull request failed validation");
  return result;
}
