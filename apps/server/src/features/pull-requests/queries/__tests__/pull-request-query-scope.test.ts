import { Effect, Exit, Scope } from "effect";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { describe, expect, it, vi } from "vitest";
import type { PullRequestListRequest, PullRequestPatchRequest } from "@mcode/contracts/pull-requests";
import type { PullRequestRemoteClient, PullRequestRemotePage } from "../../github/pull-request-remote.js";
import { GithubPullRequestClientError } from "../../github/github-pull-request-client.js";
import { createPullRequestFileLocator } from "../../github/github-pull-request-file-normalizers.js";
import { PullRequestService } from "../pull-request-service.js";
import { PullRequestQueryScope, runPullRequestQuery } from "../pull-request-query-scope.js";

function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((complete) => { resolve = complete; });
  return { promise, resolve };
}

async function queryOwner() {
  const scope = await runBoundary(Scope.make());
  const runner: BoundaryRunner<PullRequestQueryScope> = {
    run: (operation) => runBoundary(Effect.provideService(operation, PullRequestQueryScope, { scope })),
    start: (operation) => startBoundary(Effect.provideService(operation, PullRequestQueryScope, { scope })),
  };
  return { runner, close: () => runBoundary(Scope.close(scope, Exit.void)) };
}

const request: PullRequestListRequest = {
  operationId: "inbox", provider: "github", relationships: ["authored"], states: ["open"], limit: 30,
};

const unused = async (): Promise<never> => { throw new Error("Unexpected remote operation"); };
function client(overrides: Partial<PullRequestRemoteClient> = {}): PullRequestRemoteClient {
  return {
    getViewer: async () => ({
      actor: { providerNodeId: "viewer", login: "viewer", avatarUrl: "https://github.com/avatar", profileUrl: "https://github.com/viewer" },
      scopes: ["repo"], fetchedAt: new Date(0),
    }),
    listPage: unused, getDetail: unused, resolvePullRequest: unused, listChecks: unused,
    listComments: unused, listTimeline: unused, listFiles: unused, getPatch: unused,
    listCommits: unused, listViewedFiles: unused, readStacks: unused, readSinceReview: unused,
    ...overrides,
  };
}

describe("pull request query ownership", () => {
  it("cancels a pending read at its deadline", async () => {
    vi.useFakeTimers();
    const started = deferred<AbortSignal>();
    try {
      const pending = runPullRequestQuery(undefined, (signal) => {
        started.resolve(signal);
        return new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new GithubPullRequestClientError("cancelled", "Cancelled.")), { once: true });
        });
      }, undefined, 30_000);
      const failure = expect(pending).rejects.toMatchObject({ code: "cancelled" });
      const signal = await started.promise;
      await vi.advanceTimersByTimeAsync(29_999);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await failure;
      expect(signal.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("clears a completed read's deadline without aborting its signal", async () => {
    vi.useFakeTimers();
    try {
      const signal = await runPullRequestQuery(undefined, async (ownedSignal) => ownedSignal, undefined, 30_000);
      expect(signal.aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(signal.aborted).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("aborts a scoped read and clears its pending deadline when the server scope closes", async () => {
    vi.useFakeTimers();
    const owner = await queryOwner();
    const started = deferred<AbortSignal>();
    const pending = runPullRequestQuery(undefined, (signal) => {
      started.resolve(signal);
      return new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new GithubPullRequestClientError("cancelled", "Cancelled.")), { once: true });
      });
    }, owner.runner, 30_000);
    const settled = pending.catch(() => undefined);
    try {
      const signal = await started.promise;
      expect(signal.aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(1);
      await owner.close();
      await settled;
      expect(signal.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await owner.close();
      vi.useRealTimers();
    }
  });

  it("keeps a shared patch reader for its remaining waiter and releases it when the last waiter cancels", async () => {
    const owner = await queryOwner();
    const started = deferred<AbortSignal>();
    const released = deferred<void>();
    const stream = new ReadableStream<Uint8Array>();
    const service = new PullRequestService(client({ getPatch: async ({ signal }) => {
      const reader = stream.getReader();
      const abort = () => { void reader.cancel(); };
      signal.addEventListener("abort", abort, { once: true });
      started.resolve(signal);
      try {
        await reader.read();
        throw new GithubPullRequestClientError("cancelled", "Cancelled.");
      } finally {
        signal.removeEventListener("abort", abort);
        reader.releaseLock();
        released.resolve();
      }
    } }), { runner: owner.runner });
    const patch: PullRequestPatchRequest = {
      operationId: "patch", identity: { provider: "github", owner: "o", repository: "r", repositoryNodeId: "repo", number: 1 },
      baseOid: "b".repeat(40), headOid: "a".repeat(40),
      locator: createPullRequestFileLocator({ globalPosition: 1, path: "file.ts", previousPath: null, changeType: "modified", additions: 1, deletions: 1, changes: 2, blobOid: "c".repeat(40), hasPatch: true }),
    };
    try {
      const firstConnection = {};
      const secondConnection = {};
      const first = service.patch(patch, firstConnection);
      const signal = await started.promise;
      const second = service.patch(patch, secondConnection);
      // The later cached-viewer operation completes after the second patch joins the shared read.
      await service.capabilities({ operationId: "barrier", provider: "github" });
      expect(service.cancel(firstConnection, "patch")).toEqual({ ok: true, cancelled: true });
      await expect(first).resolves.toMatchObject({ ok: false, error: { code: "cancelled" } });
      expect(signal.aborted).toBe(false);
      expect(stream.locked).toBe(true);
      expect(service.cancel(secondConnection, "patch")).toEqual({ ok: true, cancelled: true });
      await expect(second).resolves.toMatchObject({ ok: false, error: { code: "cancelled" } });
      await released.promise;
      expect(signal.aborted).toBe(true);
      expect(stream.locked).toBe(false);
    } finally { await owner.close(); }
  });

  it("aborts a replaced query and prevents its late response from overwriting the cache", async () => {
    const owner = await queryOwner();
    const started = deferred<AbortSignal>();
    const late = deferred<PullRequestRemotePage>();
    let reads = 0;
    const service = new PullRequestService(client({ listPage: async ({ signal }) => {
      reads++;
      if (reads === 1) { started.resolve(signal); return late.promise; }
      return { buckets: {} };
    } }), { runner: owner.runner });
    try {
      const connection = {};
      const first = service.list(request, connection);
      const signal = await started.promise;
      await expect(service.list(request, connection)).resolves.toMatchObject({ ok: true, nextCursor: null });
      expect(signal.aborted).toBe(true);
      late.resolve({ buckets: { authored: { items: [], hasNextPage: true, endCursor: "late" } } });
      await expect(first).resolves.toMatchObject({ ok: false, error: { code: "cancelled" } });
      await expect(service.list(request, connection)).resolves.toMatchObject({ ok: true, nextCursor: null });
      expect(reads).toBe(2);
    } finally { late.resolve({ buckets: {} }); await owner.close(); }
  });

  it("aborts in-flight query fetches when the feature scope closes", async () => {
    const owner = await queryOwner();
    const started = deferred<AbortSignal>();
    const released = deferred<void>();
    const service = new PullRequestService(client({ listPage: ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => {
        released.resolve();
        reject(new GithubPullRequestClientError("cancelled", "Cancelled."));
      }, { once: true });
      started.resolve(signal);
    }) }), { runner: owner.runner });
    const settled = service.list(request).then(() => "completed", () => "interrupted");
    try {
      const signal = await started.promise;
      await owner.close();
      await released.promise;
      expect(signal.aborted).toBe(true);
      expect(await settled).toBe("interrupted");
    } finally { await owner.close(); }
  });
});
