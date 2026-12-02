import { describe, expect, it } from "vitest";
import {
  PULL_REQUEST_LABELS_MAX,
  PullRequestAddLabelRequestSchema,
  PullRequestAddLabelResultSchema,
  PullRequestDetailSchema,
  PullRequestLabelCandidatesResultSchema,
  PullRequestRemoveLabelResultSchema,
  PullRequestRemoveReviewRequestRequestSchema,
  PullRequestRemoveReviewRequestResultSchema,
  PullRequestRequestReviewRequestSchema,
  PullRequestRequestReviewResultSchema,
  PullRequestReviewerCandidatesResultSchema,
} from "@mcode/contracts/pull-requests";
import { WS_METHODS } from "@mcode/contracts/ws/methods";
import { createMockPullRequestChecks } from "@mcode/contracts/testing";

const identity = {
  provider: "github" as const,
  repositoryNodeId: "R_repo",
  owner: "Mzeey-Empire",
  repository: "mcode",
  number: 42,
};
const base = {
  identity,
  idempotencyKey: "11111111-1111-4111-8111-111111111111",
  expected: { providerNodeId: "PR_42", state: "open", readiness: "ready", baseOid: "b".repeat(40), headOid: "a".repeat(40) },
};
const user = {
  kind: "user" as const,
  actor: { providerNodeId: "U_ada", login: "ada", avatarUrl: null, profileUrl: null },
};
const team = { kind: "team" as const, providerNodeId: "T_core", organization: "acme", slug: "core" };
const label = { providerNodeId: "LA_ui", name: "ui" };
const detailInput = {
  identity, providerNodeId: "PR_42", url: "https://github.com/Mzeey-Empire/mcode/pull/42", title: "t", body: "",
  author: null, state: "open", readiness: "ready",
  head: { owner: "Mzeey-Empire", repository: "mcode", name: "feature", oid: "a".repeat(40) },
  base: { owner: "Mzeey-Empire", repository: "mcode", name: "main", oid: "b".repeat(40) },
  additions: 1, deletions: 1, changedFiles: 1,
  createdAt: "2026-07-10T12:00:00.000Z", updatedAt: "2026-07-11T12:00:00.000Z",
  mergeability: "mergeable", mergeMethods: ["squash"], defaultMergeMethod: "squash",
  reviewDecision: "unknown", reviewers: [], checks: createMockPullRequestChecks("passing"),
  checkCount: 0, commentCount: 0, reviewThreadCount: 0,
};

describe("pull request reviewers and labels contracts", () => {
  it("registers the candidate reads and the three writes", () => {
    for (const method of ["reviewerCandidates", "labelCandidates", "requestReview", "removeReviewRequest", "addLabel", "removeLabel"] as const) {
      expect(WS_METHODS()[`pullRequest.${method}`]).toBeDefined();
    }
  });

  it("keeps labels on a detail optional, so an older server's detail still parses, and bounds them", () => {
    expect(PullRequestDetailSchema().safeParse(detailInput).success).toBe(true);
    expect(PullRequestDetailSchema().parse({ ...detailInput, labels: [label] }).labels).toEqual([label]);
    const tooMany = Array.from({ length: PULL_REQUEST_LABELS_MAX + 1 }, (_, i) => ({ providerNodeId: `LA_${i}`, name: `l${i}` }));
    expect(PullRequestDetailSchema().safeParse({ ...detailInput, labels: tooMany }).success).toBe(false);
  });

  it("requests one user or team and refuses a request naming neither", () => {
    const schema = PullRequestRequestReviewRequestSchema();
    expect(schema.safeParse({ ...base, reviewer: user }).success).toBe(true);
    expect(schema.safeParse({ ...base, reviewer: team }).success).toBe(true);
    expect(schema.safeParse(base).success).toBe(false);
    expect(schema.safeParse({ ...base, reviewer: { kind: "bot", providerNodeId: "B_1" } }).success).toBe(false);
    expect(PullRequestRequestReviewResultSchema().safeParse({
      ok: true, effect: "requestReview", idempotencyKey: base.idempotencyKey, reviewer: team,
    }).success).toBe(true);
  });

  it("withdraws one user or team, and holds the login and slug that travel in the body to GitHub's character rules", () => {
    const schema = PullRequestRemoveReviewRequestRequestSchema();
    expect(schema.safeParse({ ...base, reviewer: user }).success).toBe(true);
    expect(schema.safeParse({ ...base, reviewer: team }).success).toBe(true);
    expect(schema.safeParse(base).success).toBe(false);
    const withLogin = (login: string) => ({ ...user, actor: { ...user.actor, login } });
    for (const login of ["", "-ada", "ada lovelace", 'ada"', "ada/../x", "a".repeat(40), "bot[bot]"]) {
      expect(schema.safeParse({ ...base, reviewer: withLogin(login) }).success, login).toBe(false);
    }
    expect(schema.safeParse({ ...base, reviewer: withLogin("octo_acme-1") }).success).toBe(true);
    for (const slug of ["", " core", "core team", "core/ops", "x".repeat(101)]) {
      expect(schema.safeParse({ ...base, reviewer: { ...team, slug } }).success, slug).toBe(false);
    }
    expect(PullRequestRemoveReviewRequestResultSchema().safeParse({
      ok: true, effect: "requestReview", idempotencyKey: base.idempotencyKey, reviewer: team,
    }).success).toBe(false);
    expect(PullRequestRemoveReviewRequestResultSchema().safeParse({
      ok: true, effect: "removeReviewRequest", idempotencyKey: base.idempotencyKey, reviewer: team,
    }).success).toBe(true);
  });

  it("adds and removes a label by its node id, and each result names its own effect", () => {
    expect(PullRequestAddLabelRequestSchema().safeParse({ ...base, label }).success).toBe(true);
    expect(PullRequestAddLabelRequestSchema().safeParse({ ...base, label: { name: "ui" } }).success).toBe(false);
    expect(PullRequestAddLabelResultSchema().safeParse({
      ok: true, effect: "removeLabel", idempotencyKey: base.idempotencyKey, label,
    }).success).toBe(false);
    expect(PullRequestRemoveLabelResultSchema().safeParse({
      ok: true, effect: "removeLabel", idempotencyKey: base.idempotencyKey, label,
    }).success).toBe(true);
  });

  it("bounds each candidate list", () => {
    const labels = Array.from({ length: PULL_REQUEST_LABELS_MAX + 1 }, (_, i) => ({ providerNodeId: `LA_${i}`, name: `l${i}` }));
    const fetchedAt = "2026-07-11T12:00:00.000Z";
    expect(PullRequestLabelCandidatesResultSchema().safeParse({ ok: true, labels, fetchedAt }).success).toBe(false);
    expect(PullRequestLabelCandidatesResultSchema().safeParse({ ok: true, labels: labels.slice(1), fetchedAt }).success).toBe(true);
    expect(PullRequestReviewerCandidatesResultSchema().safeParse({
      ok: true, candidates: [user, team], teamsOmitted: false, fetchedAt,
    }).success).toBe(true);
  });
});
