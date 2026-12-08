import { describe, expect, it, vi } from "vitest";
import type { PullRequestMergeStackRequest } from "@mcode/contracts/pull-requests";
import type { PullRequestStackMember } from "@mcode/contracts/models/pull-request-stack";
import { GithubPullRequestMutationClientError } from "../../github/github-pull-request-client.js";
import type { StackMergeStatus } from "../../github/github-pull-request-stack.js";
import type {
  PullRequestRemoteClient,
  PullRequestRemoteMutationClient,
  PullRequestRemoteMutationPreflight,
  PullRequestViewerContext,
} from "../../github/pull-request-remote.js";
import type { PullRequestService } from "../../queries/pull-request-service.js";
import { PullRequestMutationService } from "../pull-request-mutation-service.js";

const identity = { provider: "github" as const, repositoryNodeId: "R_repo", owner: "acme", repository: "app", number: 417 };
const expected = {
  providerNodeId: "PR_417",
  state: "open" as const,
  readiness: "ready" as const,
  baseOid: "b".repeat(40),
  headOid: "a".repeat(40),
};
const viewer: PullRequestViewerContext = {
  actor: { providerNodeId: "U_viewer", login: "viewer", avatarUrl: null, profileUrl: "https://github.com/viewer" },
  scopes: ["repo"],
  fetchedAt: new Date("2026-07-12T12:00:00.000Z"),
};

function member(number: number, overrides: Partial<PullRequestStackMember> = {}): PullRequestStackMember {
  return { number, state: "open", draft: false, readiness: "ready", ...overrides };
}

function preflight(overrides: Partial<PullRequestRemoteMutationPreflight> = {}): PullRequestRemoteMutationPreflight {
  return {
    viewerNodeId: "U_viewer", snapshot: expected, locked: false, viewerPermission: "write",
    allowedMergeMethods: ["merge", "squash"], viewerCanUpdate: true, viewerCanClose: true, viewerCanReopen: true,
    viewerCanMergeAsAdmin: false, viewerCanEnableAutoMerge: true, viewerCanDisableAutoMerge: true,
    autoMergeAllowed: true, mergeQueueRequired: false, viewerDidAuthor: false, mergeability: "mergeable",
    mergeStateStatus: "clean", replyThreads: [], ...overrides,
  };
}

function request(overrides: Partial<PullRequestMergeStackRequest> = {}): PullRequestMergeStackRequest {
  return {
    identity,
    idempotencyKey: "11111111-1111-4111-8111-111111111111",
    expected,
    method: "squash",
    members: [412, 415, 417],
    ...overrides,
  };
}

function fake(options: {
  members?: PullRequestStackMember[];
  start?: StackMergeStatus | Error;
  polls?: StackMergeStatus[];
  preflight?: PullRequestRemoteMutationPreflight;
  timeoutMs?: number;
} = {}) {
  const members = options.members ?? [member(412), member(415), member(417), member(420)];
  const polls = [...(options.polls ?? [])];
  const readStacks = vi.fn(async () => [{ owner: "acme", repository: "app", stack: { number: 9, baseRefName: "main", members } }]);
  const startStackMerge = vi.fn(async (): Promise<StackMergeStatus> => {
    if (options.start instanceof Error) throw options.start;
    return options.start ?? { state: "merged" };
  });
  const pollStackMerge = vi.fn(async (): Promise<StackMergeStatus> => polls.shift() ?? { state: "pending", uuid: "u-1" });
  const merge = vi.fn();
  const client = {
    getViewer: vi.fn(async () => viewer),
    preflightMutation: vi.fn(async () => options.preflight ?? preflight()),
    readStacks, startStackMerge, pollStackMerge, merge,
  } as unknown as PullRequestRemoteClient & PullRequestRemoteMutationClient;
  const invalidateAfterMutation = vi.fn();
  let clock = 0;
  const service = new PullRequestMutationService(client, { invalidateAfterMutation } as unknown as PullRequestService, {
    stackMergePolling: {
      intervalMs: 1_000,
      timeoutMs: options.timeoutMs ?? 10_000,
      sleep: async (ms) => { clock += ms; },
      now: () => clock,
    },
  });
  return { service, readStacks, startStackMerge, pollStackMerge, merge, invalidateAfterMutation };
}

describe("PullRequestMutationService.mergeStack", () => {
  it("merges the confirmed group through one call, polls it to the end and refreshes every member", async () => {
    const { service, startStackMerge, pollStackMerge, merge, invalidateAfterMutation } = fake({
      start: { state: "pending", uuid: "u-1" },
      polls: [{ state: "pending", uuid: "u-1" }, { state: "merged" }],
    });

    const result = await service.mergeStack(request());

    expect(result).toEqual({ ok: true, effect: "mergeStack", idempotencyKey: request().idempotencyKey, outcome: "merged", members: [412, 415, 417] });
    expect(startStackMerge).toHaveBeenCalledTimes(1);
    expect(startStackMerge).toHaveBeenCalledWith(expect.objectContaining({
      target: { owner: "acme", repository: "app", number: 417 },
      headOid: expected.headOid,
      method: "squash",
    }));
    expect(pollStackMerge).toHaveBeenCalledTimes(2);
    expect(merge).not.toHaveBeenCalled();
    expect(invalidateAfterMutation.mock.calls.map((call) => call[1].number)).toEqual([412, 415, 417]);
  });

  it("never offers GitHub a way to bypass rules, even for a viewer who could", async () => {
    const { service, startStackMerge } = fake({ preflight: preflight({ viewerCanMergeAsAdmin: true, viewerPermission: "admin" }) });

    await service.mergeStack(request());

    const input = startStackMerge.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(Object.keys(input).sort()).toEqual(["headOid", "method", "signal", "target"]);
  });

  it("merges a mid-stack pull request together with everything below it and nothing above", async () => {
    const { service, startStackMerge } = fake();

    const result = await service.mergeStack(request({
      identity: { ...identity, number: 415 },
      members: [412, 415],
    }));

    expect(result).toMatchObject({ ok: true, members: [412, 415] });
    expect(startStackMerge).toHaveBeenCalledWith(expect.objectContaining({ target: expect.objectContaining({ number: 415 }) }));
  });

  it("skips members that already merged when it works out what GitHub will take", async () => {
    const { service } = fake({ members: [member(412, { state: "merged" }), member(415), member(417)] });

    expect(await service.mergeStack(request({ members: [415, 417] }))).toMatchObject({ ok: true, members: [415, 417] });
  });

  it("reports a queued group as enqueued, not merged", async () => {
    const { service } = fake({ start: { state: "enqueued" }, preflight: preflight({ mergeQueueRequired: true }) });

    expect(await service.mergeStack(request())).toMatchObject({ ok: true, outcome: "enqueued" });
  });

  it("refuses without calling GitHub when the stack is not what the user confirmed", async () => {
    const { service, startStackMerge } = fake({ members: [member(412), member(414), member(415), member(417)] });

    const result = await service.mergeStack(request());

    expect(result).toMatchObject({ ok: false, error: { code: "conflict", conflictReason: "state_changed" } });
    expect(startStackMerge).not.toHaveBeenCalled();
  });

  it("names a draft member as the blocker and starts nothing", async () => {
    const { service, startStackMerge } = fake({ members: [member(412), member(415, { draft: true, readiness: "blocked" }), member(417)] });

    const result = await service.mergeStack(request());

    expect(result).toMatchObject({ ok: false, blockingNumber: 415, error: { conflictReason: "readiness_changed" } });
    expect(startStackMerge).not.toHaveBeenCalled();
  });

  it("names the pull request GitHub blames and reports that nothing merged", async () => {
    const { service, merge, invalidateAfterMutation } = fake({
      start: { state: "pending", uuid: "u-1" },
      polls: [{ state: "failed", failureKind: "merge_blocked", message: "Required checks are failing on #415." }],
    });

    const result = await service.mergeStack(request());

    expect(result).toMatchObject({ ok: false, blockingNumber: 415, error: { code: "conflict", conflictReason: "merge_blocked" } });
    expect(merge).not.toHaveBeenCalled();
    expect(invalidateAfterMutation).not.toHaveBeenCalled();
  });

  it("falls back to the lowest member GitHub reports as blocked when the message names none", async () => {
    const { service } = fake({
      members: [member(412), member(415, { readiness: "blocked" }), member(417, { readiness: "blocked" })],
      start: { state: "failed", failureKind: "merge_blocked", message: "" },
    });

    expect(await service.mergeStack(request())).toMatchObject({ ok: false, blockingNumber: 415 });
  });

  it("ignores a pull request number in the message that is not part of the group", async () => {
    const { service } = fake({ start: { state: "failed", failureKind: "merge_blocked", message: "See #999 and #417." } });

    expect(await service.mergeStack(request())).toMatchObject({ ok: false, blockingNumber: 417 });
  });

  it("reports an unknown outcome when GitHub is still pending at the deadline, so the user does not retry blindly", async () => {
    const { service, pollStackMerge } = fake({ start: { state: "pending", uuid: "u-1" }, timeoutMs: 3_000 });

    const result = await service.mergeStack(request());

    expect(result).toMatchObject({ ok: false, error: { conflictReason: "outcome_unknown" } });
    expect(pollStackMerge).toHaveBeenCalledTimes(3);
  });

  it("reports an unknown outcome when the merge call itself is unreadable", async () => {
    const { service } = fake({
      start: new GithubPullRequestMutationClientError("remote_unavailable", "unknown", "unknown", "other"),
    });

    expect(await service.mergeStack(request())).toMatchObject({ ok: false, error: { conflictReason: "outcome_unknown" } });
  });

  it("refuses a viewer who cannot write, a draft target and a merge method the repository forbids", async () => {
    expect(await fake({ preflight: preflight({ viewerPermission: "read" }) }).service.mergeStack(request()))
      .toMatchObject({ ok: false, error: { conflictReason: "permission_changed" } });
    expect(await fake({ preflight: preflight({ snapshot: { ...expected, readiness: "draft" } }) }).service.mergeStack(request({ expected: { ...expected, readiness: "draft" } })))
      .toMatchObject({ ok: false, error: { conflictReason: "readiness_changed" } });
    expect(await fake({ preflight: preflight({ allowedMergeMethods: ["merge"] }) }).service.mergeStack(request()))
      .toMatchObject({ ok: false, error: { conflictReason: "merge_blocked" } });
  });

  it("starts one merge when the same confirmed request arrives twice", async () => {
    const { service, startStackMerge } = fake();

    await Promise.all([service.mergeStack(request()), service.mergeStack(request())]);

    expect(startStackMerge).toHaveBeenCalledTimes(1);
  });
});
