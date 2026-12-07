import { describe, expect, it } from "vitest";
import {
  PullRequestMergeStackRequestSchema,
  PullRequestMergeStackResultSchema,
  PullRequestStacksRequestSchema,
  PullRequestStacksResultSchema,
} from "@mcode/contracts/pull-requests";
import { WS_METHODS } from "@mcode/contracts/ws/methods";

const identity = {
  provider: "github" as const,
  repositoryNodeId: "R_repo",
  owner: "acme",
  repository: "app",
  number: 417,
};
const expected = {
  providerNodeId: "PR_417",
  state: "open" as const,
  readiness: "ready" as const,
  baseOid: "b".repeat(40),
  headOid: "a".repeat(40),
};
const idempotencyKey = "11111111-1111-4111-8111-111111111111";

describe("pull request stack methods", () => {
  it("registers the stack merge write and the stacks read", () => {
    expect(WS_METHODS()["pullRequest.mergeStack"]).toBeDefined();
    expect(WS_METHODS()["pullRequest.stacks"]).toBeDefined();
  });

  it("accepts a merge whose confirmed members end with the pull request being merged", () => {
    const request = { identity, idempotencyKey, expected, method: "squash", members: [412, 415, 417] };
    expect(PullRequestMergeStackRequestSchema().safeParse(request).success).toBe(true);
  });

  it("refuses a merge whose confirmed members do not end with the pull request being merged", () => {
    const request = { identity, idempotencyKey, expected, method: "squash", members: [417, 415] };
    expect(PullRequestMergeStackRequestSchema().safeParse(request).success).toBe(false);
    expect(PullRequestMergeStackRequestSchema().safeParse({ ...request, members: [] }).success).toBe(false);
  });

  it("carries the blocking pull request on a failed merge", () => {
    const failed = {
      ok: false,
      error: { code: "conflict", message: "#415 is blocked.", conflictReason: "merge_blocked" },
      blockingNumber: 415,
    };
    expect(PullRequestMergeStackResultSchema().parse(failed)).toEqual(failed);
  });

  it("separates a merged stack from one the merge queue took", () => {
    const base = { ok: true, effect: "mergeStack", idempotencyKey, members: [412, 415] };
    expect(PullRequestMergeStackResultSchema().safeParse({ ...base, outcome: "enqueued" }).success).toBe(true);
    expect(PullRequestMergeStackResultSchema().safeParse({ ...base, outcome: "pending" }).success).toBe(false);
  });

  it("bounds how many pull requests one stacks read asks about", () => {
    const ref = { owner: "acme", repository: "app", number: 1 };
    const request = { operationId: "op-1", provider: "github" };
    expect(PullRequestStacksRequestSchema().safeParse({ ...request, pullRequests: [ref] }).success).toBe(true);
    expect(PullRequestStacksRequestSchema().safeParse({ ...request, pullRequests: [] }).success).toBe(false);
    const tooMany = Array.from({ length: 51 }, (_, index) => ({ ...ref, number: index + 1 }));
    expect(PullRequestStacksRequestSchema().safeParse({ ...request, pullRequests: tooMany }).success).toBe(false);
  });

  it("returns each stack with the repository it was read for", () => {
    const result = {
      ok: true,
      stacks: [{
        owner: "acme",
        repository: "app",
        stack: {
          number: 412,
          baseRefName: "main",
          members: [{ number: 412, state: "open", draft: false, readiness: "ready" }],
        },
      }],
    };
    expect(PullRequestStacksResultSchema().parse(result)).toEqual(result);
  });
});
