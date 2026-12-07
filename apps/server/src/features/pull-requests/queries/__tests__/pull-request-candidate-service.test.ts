import { describe, expect, it, vi } from "vitest";
import type { PullRequestIdentity, PullRequestLabel, PullRequestReviewerTarget } from "@mcode/contracts/pull-requests";
import { GithubPullRequestClientError } from "../../github/github-pull-request-client.js";
import type { PullRequestRemoteCandidateClient, PullRequestViewerContext } from "../../github/pull-request-remote.js";
import { PullRequestCandidateService } from "../pull-request-candidate-service.js";

const identity: PullRequestIdentity = {
  provider: "github",
  repositoryNodeId: "R_repo",
  owner: "Mzeey-Empire",
  repository: "mcode",
  number: 42,
};
const user: PullRequestReviewerTarget = {
  kind: "user",
  actor: { providerNodeId: "U_ada", login: "ada", avatarUrl: null, profileUrl: null },
};
const label: PullRequestLabel = { providerNodeId: "LA_ui", name: "ui" };

function viewer(overrides: Partial<PullRequestViewerContext> = {}): PullRequestViewerContext {
  return {
    actor: { providerNodeId: "U_viewer", login: "viewer", avatarUrl: null, profileUrl: null },
    scopes: ["repo", "read:org"],
    fetchedAt: new Date("2026-07-12T12:00:00.000Z"),
    ...overrides,
  };
}

function fakeClient(options: { viewer?: PullRequestViewerContext } = {}) {
  const getViewer = vi.fn(async () => options.viewer ?? viewer());
  const listReviewerCandidates = vi.fn(async (_input: { includeTeams: boolean }) => [user]);
  const listLabelCandidates = vi.fn(async () => [label]);
  const client = { getViewer, listReviewerCandidates, listLabelCandidates } as unknown as PullRequestRemoteCandidateClient;
  return { client, getViewer, listReviewerCandidates, listLabelCandidates };
}

describe("PullRequestCandidateService", () => {
  it("reads once per viewer and repository inside the five-minute window, then reads again", async () => {
    let now = 0;
    const fake = fakeClient();
    const service = new PullRequestCandidateService(fake.client, { now: () => now });

    await service.reviewerCandidates({ identity });
    await service.reviewerCandidates({ identity: { ...identity, number: 43 } });
    await service.labelCandidates({ identity });
    await service.labelCandidates({ identity });
    expect(fake.listReviewerCandidates).toHaveBeenCalledTimes(1);
    expect(fake.listLabelCandidates).toHaveBeenCalledTimes(1);

    now = 5 * 60_000 - 1;
    await service.labelCandidates({ identity });
    expect(fake.listLabelCandidates).toHaveBeenCalledTimes(1);
    now = 5 * 60_000;
    await service.labelCandidates({ identity });
    await service.reviewerCandidates({ identity });
    expect(fake.listLabelCandidates).toHaveBeenCalledTimes(2);
    expect(fake.listReviewerCandidates).toHaveBeenCalledTimes(2);
  });

  it("keeps one repository's candidates away from another repository", async () => {
    const fake = fakeClient();
    const service = new PullRequestCandidateService(fake.client);

    await service.labelCandidates({ identity });
    await service.labelCandidates({ identity: { ...identity, repositoryNodeId: "R_other", repository: "other" } });

    expect(fake.listLabelCandidates).toHaveBeenCalledTimes(2);
  });

  it("returns the candidates with the time they were read", async () => {
    const service = new PullRequestCandidateService(fakeClient().client, { now: () => Date.parse("2026-07-12T12:00:00.000Z") });

    expect(await service.reviewerCandidates({ identity })).toEqual({
      ok: true, candidates: [user], teamsOmitted: false, fetchedAt: "2026-07-12T12:00:00.000Z",
    });
    expect(await service.labelCandidates({ identity })).toEqual({
      ok: true, labels: [label], fetchedAt: "2026-07-12T12:00:00.000Z",
    });
  });

  it("asks for teams only when the token can list them, and says so when it cannot", async () => {
    const withTeams = fakeClient();
    await new PullRequestCandidateService(withTeams.client).reviewerCandidates({ identity });
    expect(withTeams.listReviewerCandidates).toHaveBeenCalledWith(expect.objectContaining({ includeTeams: true }));

    const withoutTeams = fakeClient({ viewer: viewer({ scopes: ["repo"] }) });
    const result = await new PullRequestCandidateService(withoutTeams.client).reviewerCandidates({ identity });
    expect(withoutTeams.listReviewerCandidates).toHaveBeenCalledWith(expect.objectContaining({ includeTeams: false }));
    expect(result).toMatchObject({ ok: true, teamsOmitted: true });
  });

  it("returns a failed read as an error and never caches it", async () => {
    const fake = fakeClient();
    fake.listLabelCandidates.mockRejectedValueOnce(new GithubPullRequestClientError("rate_limited", "Slow down.", 30));
    const service = new PullRequestCandidateService(fake.client);

    expect(await service.labelCandidates({ identity })).toMatchObject({
      ok: false, error: { code: "rate_limited", message: "Slow down." },
    });
    expect(await service.labelCandidates({ identity })).toMatchObject({ ok: true });
    expect(fake.listLabelCandidates).toHaveBeenCalledTimes(2);
  });

  it("reports an unexpected failure without leaking its message", async () => {
    const fake = fakeClient();
    fake.listReviewerCandidates.mockRejectedValueOnce(new Error("token ghp_secret rejected"));

    const result = await new PullRequestCandidateService(fake.client).reviewerCandidates({ identity });

    expect(result).toEqual({ ok: false, error: { code: "remote_unavailable", message: "Pull request data is unavailable." } });
  });

  it("evicts the oldest repository when the cache is full", async () => {
    const fake = fakeClient();
    const service = new PullRequestCandidateService(fake.client, { maxEntries: 1 });
    const other = { ...identity, repositoryNodeId: "R_other" };

    await service.labelCandidates({ identity });
    await service.labelCandidates({ identity: other });
    await service.labelCandidates({ identity });

    expect(fake.listLabelCandidates).toHaveBeenCalledTimes(3);
  });
});
