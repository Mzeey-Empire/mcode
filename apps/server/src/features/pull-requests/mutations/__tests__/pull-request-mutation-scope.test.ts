import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { Effect, Exit, Scope } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PullRequestMergeStackRequest, PullRequestPostCommentRequest } from "@mcode/contracts/pull-requests";
import type { PullRequestRemoteMutationPreflight, PullRequestViewerContext } from "../../github/pull-request-remote.js";
import { GithubPullRequestClient, GithubPullRequestMutationClientError } from "../../github/github-pull-request-client.js";
import { PullRequestService } from "../../queries/pull-request-service.js";
import { PullRequestAttachmentStaging } from "../pull-request-attachment-staging.js";
import { PullRequestMutationService } from "../pull-request-mutation-service.js";
import { PullRequestMutationScope } from "../pull-request-mutation-scope.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, open: vi.fn(original.open) };
});

const identity: PullRequestPostCommentRequest["identity"] = {
  provider: "github", repositoryNodeId: "R_repo", owner: "acme", repository: "app", number: 417,
};
const expected: PullRequestPostCommentRequest["expected"] = {
  providerNodeId: "PR_417", state: "open", readiness: "ready", baseOid: "b".repeat(40), headOid: "a".repeat(40),
};
const viewer: PullRequestViewerContext = {
  actor: { providerNodeId: "U_viewer", login: "viewer", avatarUrl: null, profileUrl: "https://github.com/viewer" },
  scopes: ["repo"], fetchedAt: new Date("2026-07-12T12:00:00.000Z"),
};
const preflight: PullRequestRemoteMutationPreflight = {
  viewerNodeId: "U_viewer", snapshot: expected, locked: false, viewerPermission: "write",
  allowedMergeMethods: ["merge", "squash"], viewerCanUpdate: true, viewerCanClose: true, viewerCanReopen: true,
  viewerCanMergeAsAdmin: false, viewerCanEnableAutoMerge: true, viewerCanDisableAutoMerge: true,
  autoMergeAllowed: true, mergeQueueRequired: false, viewerDidAuthor: false, mergeability: "mergeable",
  mergeStateStatus: "clean", replyThreads: [],
};
const comment: PullRequestPostCommentRequest = {
  identity, expected, idempotencyKey: "11111111-1111-4111-8111-111111111111", body: "Review the boundary.",
};

function mutationOwner() {
  const scope = Scope.makeUnsafe();
  const runner: BoundaryRunner<PullRequestMutationScope> = {
    run: (operation) => runBoundary(Effect.provideService(operation, PullRequestMutationScope, { scope })),
    start: (operation) => startBoundary(Effect.provideService(operation, PullRequestMutationScope, { scope })),
  };
  return { runner, close: () => runBoundary(Scope.close(scope, Exit.void)) };
}

function remote() {
  const client = new GithubPullRequestClient({ run: async () => { throw new Error("Unexpected GitHub request"); } });
  vi.spyOn(client, "getViewer").mockResolvedValue(viewer);
  vi.spyOn(client, "preflightMutation").mockResolvedValue(preflight);
  return client;
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("pull-request mutation scope ownership", () => {
  it("closes an in-flight staging handle and removes only this process's folder on feature disposal", async () => {
    const root = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "mcode-mutation-scope-"));
    const owner = mutationOwner();
    const reading = Promise.withResolvers<void>();
    const finishRead = Promise.withResolvers<void>();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const closed = vi.fn();
    vi.mocked(NodeFSPromises.open).mockImplementationOnce(async (...args) => {
      const original = await vi.importActual<typeof NodeFSPromises>("node:fs/promises");
      const handle = await original.open(...args);
      const close = handle.close.bind(handle);
      vi.spyOn(handle, "read").mockImplementation(async () => {
        reading.resolve();
        await finishRead.promise;
        return { bytesRead: png.length, buffer: png };
      });
      vi.spyOn(handle, "close").mockImplementation(async () => { await close(); closed(); });
      return handle;
    });
    try {
      await NodeFSPromises.mkdir(NodePath.join(root, "other-process"));
      await NodeFSPromises.writeFile(NodePath.join(root, "other-process", "keep.png"), png);
      const client = remote();
      const attachments = new PullRequestAttachmentStaging({ root, planFor: async () => "free" });
      const service = new PullRequestMutationService(client, new PullRequestService(client), { attachments, runner: owner.runner });
      const upload = service.stageAttachment({
        uploadId: comment.idempotencyKey, owner: "acme", fileName: "image.png", sizeBytes: png.length, index: 0, count: 1,
      }, png);
      await reading.promise;
      await owner.close();
      expect(closed).toHaveBeenCalledTimes(1);
      expect(await NodeFSPromises.readdir(root)).toEqual(["other-process"]);
      expect(await NodeFSPromises.readFile(NodePath.join(root, "other-process", "keep.png"))).toEqual(png);
      expect(await upload).toMatchObject({ ok: false, error: { code: "remote_unavailable" } });
      expect(attachments.resolve([comment.idempotencyKey])).toBeNull();
    } finally {
      finishRead.resolve();
      await owner.close();
      await NodeFSPromises.rm(root, { recursive: true, force: true });
    }
  });

  it("releases a pending mutation poll timer and never polls after feature disposal", async () => {
    vi.useFakeTimers();
    const owner = mutationOwner();
    const client = remote();
    vi.spyOn(client, "readStacks").mockResolvedValue([{ owner: "acme", repository: "app", stack: {
      number: 9, baseRefName: "main", members: [{ number: 417, state: "open", draft: false, readiness: "ready" }],
    } }]);
    const accepted = Promise.withResolvers<void>();
    const start = vi.spyOn(client, "startStackMerge").mockImplementation(async () => {
      accepted.resolve();
      return { state: "pending", uuid: "merge-1" };
    });
    const poll = vi.spyOn(client, "pollStackMerge").mockResolvedValue({ state: "pending", uuid: "merge-1" });
    const service = new PullRequestMutationService(client, new PullRequestService(client), { runner: owner.runner });
    const request: PullRequestMergeStackRequest = { identity, expected, idempotencyKey: comment.idempotencyKey, method: "squash", members: [417] };
    try {
      const result = service.mergeStack(request);
      await accepted.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      await owner.close();
      expect(await result).toMatchObject({ ok: false, error: { code: "conflict", conflictReason: "outcome_unknown" } });
      expect(vi.getTimerCount()).toBe(0);
      expect(await service.mergeStack(request)).toMatchObject({ ok: false, error: { conflictReason: "outcome_unknown" } });
      await vi.advanceTimersByTimeAsync(365 * 24 * 60 * 60_000);
      expect(poll).toHaveBeenCalledTimes(0);
      expect(start).toHaveBeenCalledTimes(1);
    } finally { await owner.close(); }
  });

  it("reports an accepted write's receipt after caller interruption and never dispatches it twice", async () => {
    const client = remote();
    const accepted = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<Awaited<ReturnType<typeof client.postComment>>>();
    const post = vi.spyOn(client, "postComment").mockImplementation(async () => { accepted.resolve(); return receipt.promise; });
    let interrupt = () => {};
    const owner = mutationOwner();
    const runner: BoundaryRunner<PullRequestMutationScope> = {
      run: owner.runner.run,
      start: (operation) => { interrupt = owner.runner.start(operation); return interrupt; },
    };
    const service = new PullRequestMutationService(client, new PullRequestService(client), { runner });
    try {
      const result = service.postComment(comment);
      await accepted.promise;
      interrupt();
      const acknowledgement = { providerNodeId: "IC_receipt", url: "https://github.com/acme/app/pull/417#issuecomment-1", createdAt: "2026-07-12T12:00:00.000Z" };
      receipt.resolve(acknowledgement);
      expect(await result).toEqual({ ok: true, effect: "comment", idempotencyKey: comment.idempotencyKey, comment: acknowledgement });
      expect(await service.postComment(comment)).toEqual(await result);
      expect(post).toHaveBeenCalledTimes(1);
    } finally { await owner.close(); }
  });

  it("preserves an accepted mutation's unknown-outcome classification without dispatching it twice", async () => {
    const client = remote();
    const accepted = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<Awaited<ReturnType<typeof client.postComment>>>();
    const post = vi.spyOn(client, "postComment").mockImplementation(async () => { accepted.resolve(); return receipt.promise; });
    const service = new PullRequestMutationService(client, new PullRequestService(client));
    const result = service.postComment(comment);
    await accepted.promise;
    receipt.reject(new GithubPullRequestMutationClientError("remote_unavailable", "Receipt lost", "unknown", "other"));
    expect(await result).toMatchObject({ ok: false, error: { code: "conflict", conflictReason: "outcome_unknown" } });
    expect(await service.postComment(comment)).toEqual(await result);
    expect(post).toHaveBeenCalledTimes(1);
    await service.dispose();
  });
});
