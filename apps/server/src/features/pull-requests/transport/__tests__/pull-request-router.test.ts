import "reflect-metadata";
import { describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { routeMessage, type RouterDeps } from "../../../../application/transport/ws-router.js";
import { GitPushService } from "../../../projects/git/git-push-service.js";
import { createMockThread, createMockThreadPullRequest } from "@mcode/contracts/testing";

type PushDeps = ConstructorParameters<typeof GitPushService>;

/** Build git.push router deps around a real GitPushService so routing and target rules are both exercised. */
function pushRouterDeps(deps: {
  gitRepository: Partial<PushDeps[1]>;
  pullRequestReviews?: Partial<PushDeps[2]>;
  reviewWorktreeService: PushDeps[3];
  ciWatcherService?: Partial<PushDeps[4]>;
}): RouterDeps {
  const unexpected = () => { throw new Error("Unexpected push operation"); };
  const gitPush = new GitPushService(
    { exec: vi.fn(unexpected) },
    { push: unexpected, getCurrentBranchAt: unexpected, ...deps.gitRepository },
    { pushPullRequestReviewBranch: unexpected, ...deps.pullRequestReviews },
    deps.reviewWorktreeService,
    { findByWorkspaceBranch: () => [], scheduleBumpAfterPush: unexpected, ...deps.ciWatcherService },
    { findById: vi.fn() },
  );
  return {
    workspaceService: {
      findById: vi.fn().mockReturnValue({ id: "workspace-1", path: "C:/repo", is_git_repo: true }),
    },
    gitPush,
  } as unknown as RouterDeps;
}

describe("pull request WebSocket routing", () => {
  it("returns checks for a repaired unresolved link", async () => {
    const checks = { aggregate: "passing", runs: [], fetchedAt: 1 };
    const deps = {
      threadRepo: { findById: () => createMockThread({ id: "t1", workspace_id: "ws", pull_requests: [createMockThreadPullRequest({ number: 41, state: "unresolved", repository: "acme/app", linkVersion: "g41" })] }) },
      workspaceRepo: { findById: () => ({ id: "ws", path: "/fixture" }) },
      ciWatcherService: { getFreshCache: () => null, refresh: vi.fn() },
      githubService: { getPullRequestWatchSnapshots: async () => [{ threadId: "t1", prNumber: 41, state: "open", title: "PR", url: "https://github.com/acme/app/pull/41", checks }] },
      pullRequestLinkFunnel: { refresh: async () => true },
    } as unknown as RouterDeps;
    const response = await routeMessage(JSON.stringify({ id: "checks", method: "github.checkStatus", params: { threadId: "t1" } }), deps);
    expect(response.result).toEqual({ threadId: "t1", links: [{ prNumber: 41, linkVersion: "g41", checks }] });
  });
  it("routes legacy pull-request lookups and draft generation", async () => {
    const getBranchPr = vi.fn().mockResolvedValue(null);
    const generateDraft = vi.fn().mockResolvedValue({ title: "Draft", body: "Body" });
    const deps = {
      githubService: { getBranchPr },
      prDraftService: { generateDraft },
    } as unknown as RouterDeps;

    await routeMessage(JSON.stringify({
      id: "branch-pr",
      method: "github.branchPr",
      params: { branch: "feat/pull-request-routes", cwd: "C:/repo" },
    }), deps);
    await routeMessage(JSON.stringify({
      id: "pr-draft",
      method: "github.generatePrDraft",
      params: { workspaceId: "workspace-1", threadId: "thread-42", baseBranch: "main" },
    }), deps);

    expect(getBranchPr).toHaveBeenCalledWith("feat/pull-request-routes", "C:/repo");
    expect(generateDraft).toHaveBeenCalledWith("workspace-1", "thread-42", "main");
  });

  it("routes named reads and cancellation through the same connection identity", async () => {
    const connection = {} as WebSocket;
    const list = vi.fn().mockResolvedValue({
      ok: true,
      items: [],
      nextCursor: null,
      snapshotVersion: "snapshot-1",
      fetchedAt: "2026-07-11T12:00:00.000Z",
      staleAt: "2026-07-11T12:00:30.000Z",
      limitations: [],
    });
    const cancel = vi.fn().mockReturnValue({ ok: true, cancelled: true });
    const deps = {
      pullRequestService: { list, cancel },
    } as unknown as RouterDeps;

    const listResponse = await routeMessage(
      JSON.stringify({
        id: "request-list",
        method: "pullRequest.list",
        params: { operationId: "inbox-page-1" },
      }),
      deps,
      { client: connection },
    );
    const cancelResponse = await routeMessage(
      JSON.stringify({
        id: "request-cancel",
        method: "pullRequest.cancel",
        params: { operationId: "inbox-page-1" },
      }),
      deps,
      { client: connection },
    );

    expect(listResponse.error).toBeUndefined();
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: "inbox-page-1",
        states: ["open"],
        limit: 30,
      }),
      connection,
    );
    expect(cancelResponse.result).toEqual({ ok: true, cancelled: true });
    expect(cancel).toHaveBeenCalledWith(connection, "inbox-page-1");
  });

  it("rejects a non-ASCII operation ID before service dispatch", async () => {
    const list = vi.fn();
    const deps = {
      pullRequestService: { list },
    } as unknown as RouterDeps;

    const response = await routeMessage(
      JSON.stringify({
        id: "request-hostile",
        method: "pullRequest.list",
        params: { operationId: "inbox-☃" },
      }),
      deps,
    );

    expect(response.error?.code).toBe("INVALID_PARAMS");
    expect(list).not.toHaveBeenCalled();
  });

  it("routes detail and Timeline reads through the requesting connection", async () => {
    const connection = {} as WebSocket;
    const get = vi.fn().mockResolvedValue({ ok: false, error: { code: "not_found" } });
    const timeline = vi.fn().mockResolvedValue({
      ok: true,
      lane: "initial",
      items: [],
      olderCursor: null,
      newerCursor: null,
      hasMoreOlder: false,
      hasMoreNewer: false,
      snapshotVersion: "snapshot-1",
      fetchedAt: "2026-07-11T12:00:00.000Z",
      staleAt: "2026-07-11T12:00:30.000Z",
      boundedData: null,
    });
    const deps = {
      pullRequestService: { get, timeline },
    } as unknown as RouterDeps;
    const identity = {
      provider: "github",
      repositoryNodeId: "R_repo",
      owner: "Mzeey-Empire",
      repository: "mcode",
      number: 42,
    };

    await routeMessage(JSON.stringify({
      id: "request-detail",
      method: "pullRequest.get",
      params: { operationId: "detail-1", identity, resource: "detail" },
    }), deps, { client: connection });
    await routeMessage(JSON.stringify({
      id: "request-timeline",
      method: "pullRequest.timeline",
      params: { operationId: "timeline-1", identity, lane: "initial" },
    }), deps, { client: connection });

    expect(get).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: "detail-1", resource: "detail" }),
      connection,
    );
    expect(timeline).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: "timeline-1", lane: "initial", limit: 30 }),
      connection,
    );
  });

  it("routes snapshot-qualified files and patches through the requesting connection", async () => {
    const connection = {} as WebSocket;
    const files = vi.fn().mockResolvedValue({
      ok: true,
      items: [],
      nextCursor: null,
      baseOid: "b".repeat(40),
      headOid: "a".repeat(40),
      snapshotVersion: "code-snapshot-1",
      fetchedAt: "2026-07-11T12:00:00.000Z",
      staleAt: "2026-07-11T12:00:30.000Z",
      boundedData: null,
    });
    const patch = vi.fn().mockResolvedValue({
      ok: true,
      status: "binary",
      locator: "eyJ2IjoxLCJwb3NpdGlvbiI6MH0",
      path: "assets/image.png",
      previousPath: null,
      changeType: "added",
      blobOid: "c".repeat(40),
      baseOid: "b".repeat(40),
      headOid: "a".repeat(40),
      patch: null,
      parsedLineCount: null,
      fetchedAt: "2026-07-11T12:00:00.000Z",
      staleAt: "2026-07-11T12:10:00.000Z",
    });
    const deps = {
      pullRequestService: { files, patch },
    } as unknown as RouterDeps;
    const identity = {
      provider: "github",
      repositoryNodeId: "R_repo",
      owner: "Mzeey-Empire",
      repository: "mcode",
      number: 42,
    };
    const snapshot = { baseOid: "b".repeat(40), headOid: "a".repeat(40) };

    await routeMessage(JSON.stringify({
      id: "request-files",
      method: "pullRequest.files",
      params: { operationId: "files-1", identity, ...snapshot },
    }), deps, { client: connection });
    await routeMessage(JSON.stringify({
      id: "request-patch",
      method: "pullRequest.patch",
      params: {
        operationId: "patch-1",
        identity,
        ...snapshot,
        locator: "eyJ2IjoxLCJwb3NpdGlvbiI6MH0",
      },
    }), deps, { client: connection });

    expect(files).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: "files-1", limit: 50 }),
      connection,
    );
    expect(patch).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: "patch-1", ...snapshot }),
      connection,
    );
  });

  it("routes Review task preparation and durable link lookup", async () => {
    const createReviewTask = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: "workspace_mapping_missing", message: "Add this project." },
    });
    const getReviewLink = vi.fn().mockReturnValue(null);
    const deps = {
      reviewWorktreeService: { createReviewTask, getReviewLink },
    } as unknown as RouterDeps;
    const identity = {
      provider: "github",
      repositoryNodeId: "R_repo",
      owner: "Mzeey-Empire",
      repository: "mcode",
      number: 42,
    };

    await routeMessage(JSON.stringify({
      id: "prepare-review",
      method: "pullRequest.createReviewTask",
      params: { action: "prepare", operationId: "review-42", identity },
    }), deps);
    await routeMessage(JSON.stringify({
      id: "review-link",
      method: "pullRequest.reviewLink",
      params: { threadId: "thread-42" },
    }), deps);

    expect(createReviewTask).toHaveBeenCalledWith(
      expect.objectContaining({ action: "prepare", identity }),
    );
    expect(getReviewLink).toHaveBeenCalledWith("thread-42");
  });

  it("routes five explicit writes without connection-owned cancellation", async () => {
    const identity = {
      provider: "github",
      repositoryNodeId: "R_repo",
      owner: "Mzeey-Empire",
      repository: "mcode",
      number: 42,
    };
    const expected = {
      providerNodeId: "PR_node",
      state: "open",
      readiness: "ready",
      baseOid: "b".repeat(40),
      headOid: "a".repeat(40),
    };
    const idempotencyKey = "11111111-1111-4111-8111-111111111111";
    const postComment = vi.fn().mockResolvedValue({
      ok: true,
      effect: "comment",
      idempotencyKey,
      comment: {
        providerNodeId: "IC_comment",
        url: "https://github.com/Mzeey-Empire/mcode/pull/42#issuecomment-1",
        createdAt: "2026-07-12T12:00:00.000Z",
      },
    });
    const submitReview = vi.fn().mockResolvedValue({
      ok: true,
      effect: "review",
      idempotencyKey,
      review: {
        providerNodeId: "PRR_review",
        url: "https://github.com/Mzeey-Empire/mcode/pull/42#pullrequestreview-1",
        state: "commented",
        submittedAt: "2026-07-12T12:00:00.000Z",
      },
      acceptedDraftIds: [],
    });
    const setReadiness = vi.fn().mockResolvedValue({
      ok: true,
      effect: "readiness",
      idempotencyKey,
      readiness: "draft",
    });
    const close = vi.fn().mockResolvedValue({
      ok: true,
      effect: "close",
      idempotencyKey,
      state: "closed",
    });
    const merge = vi.fn().mockResolvedValue({
      ok: true,
      effect: "merge",
      idempotencyKey,
      state: "merged",
      mergeCommit: null,
    });
    const deps = {
      pullRequestMutationService: {
        postComment,
        submitReview,
        setReadiness,
        close,
        merge,
      },
    } as unknown as RouterDeps;
    const common = { identity, expected, idempotencyKey };

    await routeMessage(JSON.stringify({
      id: "comment",
      method: "pullRequest.postComment",
      params: { ...common, body: "Comment" },
    }), deps, { client: {} as WebSocket });
    await routeMessage(JSON.stringify({
      id: "review",
      method: "pullRequest.submitReview",
      params: { ...common, event: "comment", body: "Review", drafts: [] },
    }), deps, { client: {} as WebSocket });
    await routeMessage(JSON.stringify({
      id: "readiness",
      method: "pullRequest.setReadiness",
      params: { ...common, readiness: "draft" },
    }), deps, { client: {} as WebSocket });
    await routeMessage(JSON.stringify({
      id: "close",
      method: "pullRequest.close",
      params: common,
    }), deps, { client: {} as WebSocket });
    await routeMessage(JSON.stringify({
      id: "merge",
      method: "pullRequest.merge",
      params: { ...common, method: "squash" },
    }), deps, { client: {} as WebSocket });

    expect(postComment).toHaveBeenCalledWith(expect.objectContaining({ body: "Comment" }));
    expect(submitReview).toHaveBeenCalledWith(expect.objectContaining({ event: "comment" }));
    expect(setReadiness).toHaveBeenCalledWith(expect.objectContaining({ readiness: "draft" }));
    expect(close).toHaveBeenCalledWith(expect.objectContaining({ identity }));
    expect(merge).toHaveBeenCalledWith(expect.objectContaining({ method: "squash" }));
    expect(postComment.mock.calls[0]).toHaveLength(1);
  });

  describe("review thread tools", () => {
    const threadParams = {
      identity: {
        provider: "github",
        repositoryNodeId: "R_repo",
        owner: "Mzeey-Empire",
        repository: "mcode",
        number: 42,
      },
      idempotencyKey: "11111111-1111-4111-8111-111111111111",
      expected: { providerNodeId: "PR_node", state: "open", readiness: "ready", baseOid: "b".repeat(40), headOid: "a".repeat(40) },
      threadProviderNodeId: "PRRT_thread",
    };

    it("routes resolve and reply to the mutation service", async () => {
      const setThreadResolved = vi.fn().mockResolvedValue({ ok: true, effect: "threadResolution" });
      const replyToThread = vi.fn().mockResolvedValue({ ok: true, effect: "threadReply" });
      const deps = { pullRequestMutationService: { setThreadResolved, replyToThread } } as unknown as RouterDeps;

      await routeMessage(JSON.stringify({
        id: "resolve-thread",
        method: "pullRequest.setThreadResolved",
        params: { ...threadParams, resolved: true },
      }), deps, { client: {} as WebSocket });
      await routeMessage(JSON.stringify({
        id: "reply-thread",
        method: "pullRequest.replyToThread",
        params: { ...threadParams, body: "Fixed." },
      }), deps, { client: {} as WebSocket });

      expect(setThreadResolved).toHaveBeenCalledWith(expect.objectContaining({
        threadProviderNodeId: "PRRT_thread",
        resolved: true,
      }));
      expect(replyToThread).toHaveBeenCalledWith(expect.objectContaining({ body: "Fixed." }));
    });

    it("routes the commit list, Viewed read, and Viewed write to their services", async () => {
      const connection = {} as WebSocket;
      const commits = vi.fn().mockResolvedValue({ ok: true });
      const viewedFiles = vi.fn().mockResolvedValue({ ok: true });
      const setFileViewed = vi.fn().mockResolvedValue({ ok: true, effect: "fileViewed" });
      const deps = {
        pullRequestService: { commits, viewedFiles },
        pullRequestMutationService: { setFileViewed },
      } as unknown as RouterDeps;
      const { identity } = threadParams;

      await routeMessage(JSON.stringify({
        id: "commits",
        method: "pullRequest.commits",
        params: { operationId: "commits-1", identity, headOid: "a".repeat(40) },
      }), deps, { client: connection });
      await routeMessage(JSON.stringify({
        id: "viewed",
        method: "pullRequest.viewedFiles",
        params: { operationId: "viewed-1", identity, headOid: "a".repeat(40) },
      }), deps, { client: connection });
      await routeMessage(JSON.stringify({
        id: "set-viewed",
        method: "pullRequest.setFileViewed",
        params: { ...threadParams, path: "src/a.ts", viewed: true },
      }), deps, { client: connection });

      expect(commits).toHaveBeenCalledWith(expect.objectContaining({ operationId: "commits-1", limit: 30 }), connection);
      expect(viewedFiles).toHaveBeenCalledWith(expect.objectContaining({ operationId: "viewed-1" }), connection);
      expect(setFileViewed).toHaveBeenCalledWith(expect.objectContaining({ path: "src/a.ts", viewed: true }));
    });

    it("routes the Since your last review read to its service", async () => {
      const connection = {} as WebSocket;
      const sinceReview = vi.fn().mockResolvedValue({ ok: true });
      const deps = { pullRequestService: { sinceReview } } as unknown as RouterDeps;

      await routeMessage(JSON.stringify({
        id: "since",
        method: "pullRequest.sinceReview",
        params: { operationId: "since-1", identity: threadParams.identity, headOid: "a".repeat(40) },
      }), deps, { client: connection });

      expect(sinceReview).toHaveBeenCalledWith(expect.objectContaining({ operationId: "since-1" }), connection);
    });

    it("rejects a blank reply before it reaches GitHub", async () => {
      const replyToThread = vi.fn();
      const deps = { pullRequestMutationService: { replyToThread } } as unknown as RouterDeps;

      const response = await routeMessage(JSON.stringify({
        id: "reply-thread",
        method: "pullRequest.replyToThread",
        params: { ...threadParams, body: "" },
      }), deps, { client: {} as WebSocket });

      expect(replyToThread).not.toHaveBeenCalled();
      expect(response).toHaveProperty("error");
    });
  });

  it("routes enable and cancel auto-merge to the mutation service", async () => {
    const identity = {
      provider: "github",
      repositoryNodeId: "R_repo",
      owner: "Mzeey-Empire",
      repository: "mcode",
      number: 42,
    };
    const expected = {
      providerNodeId: "PR_node",
      state: "open",
      readiness: "ready",
      baseOid: "b".repeat(40),
      headOid: "a".repeat(40),
    };
    const idempotencyKey = "11111111-1111-4111-8111-111111111111";
    const enableAutoMerge = vi.fn().mockResolvedValue({
      ok: true,
      effect: "enableAutoMerge",
      idempotencyKey,
      method: "squash",
    });
    const disableAutoMerge = vi.fn().mockResolvedValue({
      ok: true,
      effect: "disableAutoMerge",
      idempotencyKey,
    });
    const deps = {
      pullRequestMutationService: { enableAutoMerge, disableAutoMerge },
    } as unknown as RouterDeps;
    const common = { identity, expected, idempotencyKey };

    await routeMessage(JSON.stringify({
      id: "enable",
      method: "pullRequest.enableAutoMerge",
      params: { ...common, method: "squash" },
    }), deps, { client: {} as WebSocket });
    await routeMessage(JSON.stringify({
      id: "disable",
      method: "pullRequest.disableAutoMerge",
      params: common,
    }), deps, { client: {} as WebSocket });

    expect(enableAutoMerge).toHaveBeenCalledWith(expect.objectContaining({ method: "squash" }));
    expect(disableAutoMerge).toHaveBeenCalledWith(expect.objectContaining({ identity }));
  });

  it("routes the reviewer and label writes and candidate reads to their services", async () => {
    const identity = { provider: "github", repositoryNodeId: "R_repo", owner: "Mzeey-Empire", repository: "mcode", number: 42 };
    const expected = {
      providerNodeId: "PR_node", state: "open", readiness: "ready", baseOid: "b".repeat(40), headOid: "a".repeat(40),
    };
    const idempotencyKey = "11111111-1111-4111-8111-111111111111";
    const common = { identity, expected, idempotencyKey };
    const label = { providerNodeId: "LA_ui", name: "ui" };
    const reviewer = { kind: "team", providerNodeId: "T_core", organization: "acme", slug: "core" };
    const requestReview = vi.fn().mockResolvedValue({ ok: true, effect: "requestReview", idempotencyKey, reviewer });
    const removeReviewRequest = vi.fn().mockResolvedValue({ ok: true, effect: "removeReviewRequest", idempotencyKey, reviewer });
    const addLabel = vi.fn().mockResolvedValue({ ok: true, effect: "addLabel", idempotencyKey, label });
    const removeLabel = vi.fn().mockResolvedValue({ ok: true, effect: "removeLabel", idempotencyKey, label });
    const reviewerCandidates = vi.fn().mockResolvedValue({ ok: true, candidates: [], teamsOmitted: false, fetchedAt: "2026-07-12T12:00:00.000Z" });
    const labelCandidates = vi.fn().mockResolvedValue({ ok: true, labels: [label], fetchedAt: "2026-07-12T12:00:00.000Z" });
    const deps = {
      pullRequestMutationService: { requestReview, removeReviewRequest, addLabel, removeLabel },
      pullRequestCandidateService: { reviewerCandidates, labelCandidates },
    } as unknown as RouterDeps;
    const send = (method: string, params: unknown) =>
      routeMessage(JSON.stringify({ id: method, method, params }), deps, { client: {} as WebSocket });

    await send("pullRequest.requestReview", { ...common, reviewer });
    await send("pullRequest.removeReviewRequest", { ...common, reviewer });
    await send("pullRequest.addLabel", { ...common, label });
    await send("pullRequest.removeLabel", { ...common, label });
    const labelsResponse = await send("pullRequest.labelCandidates", { identity });
    await send("pullRequest.reviewerCandidates", { identity });

    expect(requestReview).toHaveBeenCalledWith(expect.objectContaining({ reviewer }));
    expect(removeReviewRequest).toHaveBeenCalledWith(expect.objectContaining({ reviewer }));
    expect(addLabel).toHaveBeenCalledWith(expect.objectContaining({ label }));
    expect(removeLabel).toHaveBeenCalledWith(expect.objectContaining({ label }));
    expect(labelCandidates).toHaveBeenCalledWith({ identity });
    expect(reviewerCandidates).toHaveBeenCalledWith({ identity });
    expect(labelsResponse).toMatchObject({ result: { ok: true, labels: [label] } });
  });

  it("rejects a withdrawal whose login or slug breaks GitHub's character rules before any service runs", async () => {
    const removeReviewRequest = vi.fn();
    const deps = { pullRequestMutationService: { removeReviewRequest } } as unknown as RouterDeps;

    const response = await routeMessage(JSON.stringify({
      id: "bad",
      method: "pullRequest.removeReviewRequest",
      params: {
        identity: { provider: "github", repositoryNodeId: "R_repo", owner: "Mzeey-Empire", repository: "mcode", number: 42 },
        idempotencyKey: "11111111-1111-4111-8111-111111111111",
        expected: { providerNodeId: "PR_node", state: "open", readiness: "ready", baseOid: "b".repeat(40), headOid: "a".repeat(40) },
        reviewer: { kind: "team", providerNodeId: "T_core", organization: "acme", slug: "core/../admin" },
      },
    }), deps, { client: {} as WebSocket });

    expect(removeReviewRequest).not.toHaveBeenCalled();
    expect(response).toHaveProperty("error");
  });

  it("rejects a review request that names neither a user nor a team before any service runs", async () => {
    const requestReview = vi.fn();
    const deps = { pullRequestMutationService: { requestReview } } as unknown as RouterDeps;

    const response = await routeMessage(JSON.stringify({
      id: "bad",
      method: "pullRequest.requestReview",
      params: {
        identity: { provider: "github", repositoryNodeId: "R_repo", owner: "Mzeey-Empire", repository: "mcode", number: 42 },
        idempotencyKey: "11111111-1111-4111-8111-111111111111",
        expected: { providerNodeId: "PR_node", state: "open", readiness: "ready", baseOid: "b".repeat(40), headOid: "a".repeat(40) },
      },
    }), deps, { client: {} as WebSocket });

    expect(requestReview).not.toHaveBeenCalled();
    expect(response).toHaveProperty("error");
  });

  it("routes resolve through the requesting connection and returns the failed lookup as data", async () => {
    const connection = {} as WebSocket;
    const resolve = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: "not_found", message: "The pull request was not found." },
    });
    const deps = { pullRequestService: { resolve } } as unknown as RouterDeps;

    const response = await routeMessage(JSON.stringify({
      id: "resolve",
      method: "pullRequest.resolve",
      params: { operationId: "resolve-1", provider: "github", owner: "Mzeey-Empire", repository: "mcode", number: 42 },
    }), deps, { client: connection });

    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ number: 42 }), connection);
    expect(response).toMatchObject({ result: { ok: false, error: { code: "not_found" } } });
  });

  describe("reopen", () => {
    const identity = { provider: "github", repositoryNodeId: "R_repo", owner: "Mzeey-Empire", repository: "mcode", number: 42 };
    const params = {
      identity,
      idempotencyKey: "11111111-1111-4111-8111-111111111111",
      expected: { providerNodeId: "PR_node", state: "closed", readiness: "ready", baseOid: "b".repeat(40), headOid: "a".repeat(40) },
      threadId: "thread-1",
    };
    const closedLink = { number: 42, state: "closed", repository: "mzeey-empire/mcode", linkVersion: "7", title: "Inbox", url: "https://github.com/Mzeey-Empire/mcode/pull/42" };

    function reopenDeps(reopen: ReturnType<typeof vi.fn>, refresh: ReturnType<typeof vi.fn>) {
      return {
        pullRequestMutationService: { reopen },
        pullRequestLinkFunnel: { refresh },
        threadRepo: { findById: vi.fn().mockReturnValue({ pull_requests: [closedLink] }) },
      } as unknown as RouterDeps;
    }

    it("shows the reopened state on the thread's link at once, without a poll", async () => {
      const reopen = vi.fn().mockResolvedValue({ ok: true, effect: "reopen", idempotencyKey: params.idempotencyKey, state: "open" });
      const refresh = vi.fn().mockResolvedValue(true);

      await routeMessage(JSON.stringify({ id: "reopen", method: "pullRequest.reopen", params }), reopenDeps(reopen, refresh), { client: {} as WebSocket });

      expect(refresh).toHaveBeenCalledWith("thread-1", expect.objectContaining({ number: 42, state: "open" }), "7");
    });

    it("leaves the link alone when GitHub refuses the reopen", async () => {
      const reopen = vi.fn().mockResolvedValue({
        ok: false,
        error: { code: "conflict", message: "Only closed pull requests can be reopened.", conflictReason: "state_changed" },
      });
      const refresh = vi.fn();

      const response = await routeMessage(JSON.stringify({ id: "reopen", method: "pullRequest.reopen", params }), reopenDeps(reopen, refresh), { client: {} as WebSocket });

      expect(refresh).not.toHaveBeenCalled();
      expect(response).toMatchObject({ result: { ok: false } });
    });

    it("still reports success when the link write fails after GitHub reopened the pull request", async () => {
      const reopen = vi.fn().mockResolvedValue({ ok: true, effect: "reopen", idempotencyKey: params.idempotencyKey, state: "open" });
      const refresh = vi.fn().mockRejectedValue(new Error("database is locked"));

      const response = await routeMessage(JSON.stringify({ id: "reopen", method: "pullRequest.reopen", params }), reopenDeps(reopen, refresh), { client: {} as WebSocket });

      expect(response).toMatchObject({ result: { ok: true, state: "open" } });
    });
  });

  describe("mergeStack", () => {
    const identity = { provider: "github", repositoryNodeId: "R_repo", owner: "Mzeey-Empire", repository: "mcode", number: 417 };
    const params = {
      identity,
      idempotencyKey: "11111111-1111-4111-8111-111111111111",
      expected: { providerNodeId: "PR_node", state: "open", readiness: "ready", baseOid: "b".repeat(40), headOid: "a".repeat(40) },
      method: "squash",
      members: [412, 417],
      threadId: "thread-1",
    };
    const links = [412, 417, 500].map((number) => ({
      number, state: "open", repository: "mzeey-empire/mcode", linkVersion: String(number), title: null, url: null,
    }));

    function stackDeps(mergeStack: ReturnType<typeof vi.fn>, refresh: ReturnType<typeof vi.fn>) {
      return {
        pullRequestMutationService: { mergeStack },
        pullRequestLinkFunnel: { refresh },
        threadRepo: { findById: vi.fn().mockReturnValue({ pull_requests: links }) },
      } as unknown as RouterDeps;
    }

    const merged = { ok: true, effect: "mergeStack", idempotencyKey: params.idempotencyKey, outcome: "merged", members: [412, 417] };

    it("shows every merged member on the thread's links, and only the members that merged", async () => {
      const mergeStack = vi.fn().mockResolvedValue(merged);
      const refresh = vi.fn().mockResolvedValue(true);

      await routeMessage(JSON.stringify({ id: "stack", method: "pullRequest.mergeStack", params }), stackDeps(mergeStack, refresh), { client: {} as WebSocket });

      expect(refresh.mock.calls.map((call) => [call[1].number, call[1].state, call[2]])).toEqual([
        [412, "merged", "412"],
        [417, "merged", "417"],
      ]);
    });

    it("leaves the links alone while GitHub's merge queue still holds the group", async () => {
      const mergeStack = vi.fn().mockResolvedValue({ ...merged, outcome: "enqueued" });
      const refresh = vi.fn();

      await routeMessage(JSON.stringify({ id: "stack", method: "pullRequest.mergeStack", params }), stackDeps(mergeStack, refresh), { client: {} as WebSocket });

      expect(refresh).not.toHaveBeenCalled();
    });

    it("leaves the links alone when the stack did not merge", async () => {
      const mergeStack = vi.fn().mockResolvedValue({
        ok: false,
        error: { code: "conflict", message: "GitHub did not merge the stack.", conflictReason: "merge_blocked" },
        blockingNumber: 412,
      });
      const refresh = vi.fn();

      const response = await routeMessage(JSON.stringify({ id: "stack", method: "pullRequest.mergeStack", params }), stackDeps(mergeStack, refresh), { client: {} as WebSocket });

      expect(refresh).not.toHaveBeenCalled();
      expect(response).toMatchObject({ result: { ok: false, blockingNumber: 412 } });
    });

    it("still reports the merge when one link write fails, and refreshes the rest", async () => {
      const mergeStack = vi.fn().mockResolvedValue(merged);
      const refresh = vi.fn().mockRejectedValueOnce(new Error("database is locked")).mockResolvedValue(true);

      const response = await routeMessage(JSON.stringify({ id: "stack", method: "pullRequest.mergeStack", params }), stackDeps(mergeStack, refresh), { client: {} as WebSocket });

      expect(refresh).toHaveBeenCalledTimes(2);
      expect(response).toMatchObject({ result: { ok: true, outcome: "merged" } });
    });

    it("routes the stacks read through the requesting connection", async () => {
      const connection = {} as WebSocket;
      const stacks = vi.fn().mockResolvedValue({ ok: true, stacks: [] });
      const deps = { pullRequestService: { stacks } } as unknown as RouterDeps;

      await routeMessage(JSON.stringify({
        id: "stacks",
        method: "pullRequest.stacks",
        params: { operationId: "stacks-1", provider: "github", pullRequests: [{ owner: "Mzeey-Empire", repository: "mcode", number: 417 }] },
      }), deps, { client: connection });

      expect(stacks).toHaveBeenCalledWith(expect.objectContaining({ operationId: "stacks-1" }), connection);
    });
  });

  it("routes linked Review pushes through the persisted explicit target", async () => {
    const pushPullRequestReviewBranch = vi.fn().mockResolvedValue(undefined);
    const push = vi.fn();
    const deps = pushRouterDeps({
      reviewWorktreeService: {
        resolvePushTarget: vi.fn().mockReturnValue({
          kind: "review",
          target: {
            workspaceId: "workspace-1",
            worktreePath: "C:/review-worktree",
            localBranch: "mcode/pr-42",
            pushRemote: "contrib",
            pushRef: "feature/review",
            expectedHeadRepositoryUrl: "https://github.com/contributor/mcode",
          },
        }),
      },
      gitRepository: {
        push,
        getCurrentBranchAt: vi.fn().mockResolvedValue("mcode/pr-42"),
      },
      pullRequestReviews: { pushPullRequestReviewBranch },
    });

    const response = await routeMessage(JSON.stringify({
      id: "push-review",
      method: "git.push",
      params: {
        workspaceId: "workspace-1",
        threadId: "thread-42",
        branch: "mcode/pr-42",
      },
    }), deps);

    expect(response.result).toEqual({ success: true });
    expect(pushPullRequestReviewBranch).toHaveBeenCalledWith(
      "C:/review-worktree",
      "contrib",
      "feature/review",
      "https://github.com/contributor/mcode",
    );
    expect(push).not.toHaveBeenCalled();
  });

  it("fails closed when a Review link is missing during push", async () => {
    const push = vi.fn();
    const deps = pushRouterDeps({
      reviewWorktreeService: {
        resolvePushTarget: vi.fn().mockReturnValue({ kind: "invalid_review" }),
      },
      gitRepository: { push },
    });

    const response = await routeMessage(JSON.stringify({
      id: "push-review-race",
      method: "git.push",
      params: { workspaceId: "workspace-1", threadId: "thread-42", branch: "mcode/pr-42" },
    }), deps);

    expect(response.error?.message).toContain("Review task link changed");
    expect(push).not.toHaveBeenCalled();
  });

  it("blocks a Review push when the worktree is on another branch", async () => {
    const pushPullRequestReviewBranch = vi.fn();
    const deps = pushRouterDeps({
      reviewWorktreeService: {
        resolvePushTarget: vi.fn().mockReturnValue({
          kind: "review",
          target: {
            workspaceId: "workspace-1",
            worktreePath: "C:/review-worktree",
            localBranch: "mcode/pr-42",
            pushRemote: "contrib",
            pushRef: "feature/review",
            expectedHeadRepositoryUrl: "https://github.com/contributor/mcode",
          },
        }),
      },
      gitRepository: { getCurrentBranchAt: vi.fn().mockResolvedValue("other-branch") },
      pullRequestReviews: { pushPullRequestReviewBranch },
    });

    const response = await routeMessage(JSON.stringify({
      id: "push-review-wrong-branch",
      method: "git.push",
      params: { workspaceId: "workspace-1", threadId: "thread-42", branch: "mcode/pr-42" },
    }), deps);

    expect(response.error?.message).toContain("other-branch");
    expect(pushPullRequestReviewBranch).not.toHaveBeenCalled();
  });
});
