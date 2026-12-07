import { describe, expect, it } from "vitest";
import { createMockPullRequestObservation, createMockThreadPullRequest } from "../testing.js";
import { PullRequestObservationSchema, pullRequestsSettledMerged, rankPullRequests, ThreadPullRequestSchema } from "../models/thread-pull-request.js";

describe("thread pull requests", () => {
  it("ranks open, draft, unresolved, merged and closed, then newer numbers first", () => {
    const prs = [
      createMockThreadPullRequest({ number: 1, state: "closed" }),
      createMockThreadPullRequest({ number: 2, state: "merged" }),
      createMockThreadPullRequest({ number: 3, state: "unresolved" }),
      createMockThreadPullRequest({ number: 4, state: "draft" }),
      createMockThreadPullRequest({ number: 5, state: "open" }),
      createMockThreadPullRequest({ number: 6, state: "open" }),
    ];
    expect(rankPullRequests(prs).map((pr) => pr.number)).toEqual([6, 5, 4, 3, 2, 1]);
    expect(prs.map((pr) => pr.number)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it.each([
    { states: ["merged", "closed"], expected: true },
    { states: ["closed", "closed"], expected: false },
    { states: ["merged", "merged"], expected: true },
    { states: ["merged", "unresolved"], expected: false },
    { states: [], expected: false },
  ] satisfies Array<{ states: Array<"merged" | "closed" | "unresolved">; expected: boolean }>)
    ("requires settled links and at least one merge: $states", ({ states, expected }) => {
      expect(pullRequestsSettledMerged(states.map((state) => createMockThreadPullRequest({ state })))).toBe(expected);
    });

  it("parses a stored link and refuses one without a repository, a source or a link version", () => {
    const link = createMockThreadPullRequest();
    expect(ThreadPullRequestSchema().safeParse(link).success).toBe(true);
    const { repository: _repository, ...withoutRepository } = link;
    const { linkVersion: _linkVersion, ...withoutVersion } = link;
    expect(ThreadPullRequestSchema().safeParse(withoutRepository).success).toBe(false);
    expect(ThreadPullRequestSchema().safeParse(withoutVersion).success).toBe(false);
    expect(ThreadPullRequestSchema().safeParse({ ...link, source: null }).success).toBe(false);
    expect(ThreadPullRequestSchema().safeParse({ ...link, url: null }).success).toBe(false);
  });

  it("parses an observation, which carries no repository, source or link version, and refuses a stored link as one", () => {
    expect(PullRequestObservationSchema().safeParse(createMockPullRequestObservation()).success).toBe(true);
    expect(PullRequestObservationSchema().safeParse(createMockThreadPullRequest()).success).toBe(false);
  });
});
