import "reflect-metadata";
import * as NodeEvents from "node:events";
import * as NodePath from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createMockPullRequestObservation, createMockThreadPullRequest } from "@mcode/contracts/testing";
import type { PullRequestWatchSnapshot, PullRequestWatchTarget } from "../../../../pull-requests/github/github-service.js";
import { PullRequestLinkFunnel } from "../../../../pull-requests/links/pull-request-link-funnel.js";
import { CiWatcherService } from "../../../../pull-requests/status/ci-watcher.js";
import { createThreadPersistenceTestRuntime } from "../../../../thread-control/testing/thread-persistence-test-runtime.js";
import { ThreadRepo } from "../../../../thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../../persistence/workspace-repo.js";
import { FakeGitExecutor } from "../../../git/execution/index.js";
import { WorkspaceService } from "../../workspace-service.js";
import { addClient, broadcast, _resetForTest } from "../../../../../application/transport/push.js";
import { createNoProjectWorkspace, syncThreadPullRequests, updateThreadSettings } from "../workspace-thread-rpc.js";
import { TurnPullRequestCompletionEffect } from "../../../../pull-requests/lifecycle/turn-pull-request-completion-effect.js";

const pushSchema = z.object({ channel: z.string(), data: z.unknown() });
const checks = { aggregate: "passing", runs: [], fetchedAt: 1 } satisfies PullRequestWatchSnapshot["checks"];

async function fixture() {
  const runtime = createThreadPersistenceTestRuntime();
  const threads = new ThreadRepo(runtime.reader, runtime.writer);
  const workspaces = new WorkspaceRepo(runtime.reader, runtime.writer);
  const workspace = await workspaces.create("Fixture", "/fixture", true);
  const other = await workspaces.create("Unopened", "/unopened", true);
  const thread = await threads.create(other.id, "Feature", "worktree", "feature");
  const github = {
    listBranchPrs: vi.fn().mockResolvedValue([]),
    getPullRequestWatchSnapshots: vi.fn<(targets: PullRequestWatchTarget[]) => Promise<PullRequestWatchSnapshot[]>>()
      .mockResolvedValue([]),
    cancelAllInFlight: vi.fn().mockResolvedValue(undefined),
  };
  const watcher = new CiWatcherService(github, broadcast);
  const funnel = new PullRequestLinkFunnel(runtime.writer, (threadId, pullRequests) => {
    broadcast("thread.pullRequests", { threadId, pullRequests });
  }, () => undefined);
  threads.pullRequests = funnel;
  const deps = {
    threadRepo: threads, workspaceService: workspaces, githubService: github,
    pullRequestLinkFunnel: funnel, ciWatcherService: watcher,
  };
  return { ...runtime, threads, workspaces, workspace, other, thread, github, watcher, funnel, deps };
}

async function connectClients() {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  server.on("connection", addClient);
  await NodeEvents.once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test server address");
  const clients = [new WebSocket(`ws://127.0.0.1:${address.port}`), new WebSocket(`ws://127.0.0.1:${address.port}`)];
  await Promise.all(clients.map((client) => NodeEvents.once(client, "open")));
  return {
    clients,
    async close() {
      clients.forEach((client) => client.terminate());
      server.clients.forEach((client) => client.terminate());
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

function nextPush(client: WebSocket): Promise<z.infer<typeof pushSchema>> {
  return new Promise((resolve, reject) => client.once("message", (data) => {
    try { resolve(pushSchema.parse(JSON.parse(data.toString()))); }
    catch (error) { reject(error); }
  }));
}

afterEach(() => _resetForTest());

it("refreshes connected clients only when a no-project workspace is created", async () => {
  const f = await fixture();
  const workspaceService = new WorkspaceService(f.workspaces, f.threads, f.writer,
    { removeForThread: vi.fn() },
    {
      teardownThread: vi.fn(async () => undefined),
      deletePersistentData: async <Result>(_ids: readonly string[], remove: () => Promise<Result>) => remove(),
      beginDeletion: () => ({ ready: Promise.resolve(), release: () => {} }),
      notifyThreadsHidden: vi.fn(),
    },
    new FakeGitExecutor(),
    { killByThread: vi.fn(async () => undefined) },
    NodePath.dirname(f.database.filename),
  );
  const socket = await connectClients();
  const id = crypto.randomUUID();
  try {
    const pushes = socket.clients.map(nextPush);
    const workspace = await createNoProjectWorkspace({ workspaceService }, { id, nameHint: "Name this folder" });
    expect(workspace).toMatchObject({ id, kind: "no_project" });
    expect(NodePath.basename(workspace.path)).toMatch(new RegExp(`^\\d{4}-\\d{2}-\\d{2}-name-this-folder-${id}$`));
    expect(await Promise.all(pushes)).toEqual([
      { channel: "workspace.orderChanged", data: {} },
      { channel: "workspace.orderChanged", data: {} },
    ]);

    const afterDuplicate = socket.clients.map(nextPush);
    await expect(createNoProjectWorkspace({ workspaceService }, { id })).rejects.toThrow(/Workspace ID.*already exists/);
    broadcast("workspace.deleted", { workspaceId: id });
    expect(await Promise.all(afterDuplicate)).toEqual([
      { channel: "workspace.deleted", data: { workspaceId: id } },
      { channel: "workspace.deleted", data: { workspaceId: id } },
    ]);
  } finally {
    await socket.close();
  }
});

it.each([true, null])("passes Thinking %s to the settings service", async (thinking) => {
  const updateSettings = vi.fn().mockResolvedValue(true);
  expect(await updateThreadSettings({ threadService: { updateSettings } }, { threadId: "thread-1", thinking })).toBe(true);
  expect(updateSettings).toHaveBeenCalledWith("thread-1", expect.objectContaining({ thinking }));
});

describe("global thread PR sync", () => {
  it("refreshes only linked PRs after a turn, including on the main branch", async () => {
    const f = await fixture();
    try {
      await f.funnel.link(f.thread.id, createMockPullRequestObservation({ url: "https://github.com/o/r/pull/42" }), "created");
      await f.threads.updateCheckoutFromHead(f.thread.id, "main", "named", null, null);
      f.github.listBranchPrs.mockResolvedValue([{ number: 99, state: "open", title: "Unlinked", url: "https://github.com/o/r/pull/99" }]);
      f.github.getPullRequestWatchSnapshots.mockResolvedValue([{
        threadId: f.thread.id, prNumber: 42, state: "merged", title: "Merged", url: "https://github.com/o/r/pull/42", checks,
      }]);
      new TurnPullRequestCompletionEffect(f.threads, f.workspaces, f.github, f.funnel).schedule(f.thread.id);
      await vi.waitFor(() => expect(f.threads.findById(f.thread.id)?.pull_requests)
        .toMatchObject([{ number: 42, state: "merged", source: "created" }]));
      expect(f.github.listBranchPrs).not.toHaveBeenCalled();
      expect(f.github.getPullRequestWatchSnapshots).toHaveBeenCalledWith([
        { threadId: f.thread.id, prNumber: 42, repoPath: "/unopened", repository: "o/r" },
      ]);
    } finally { await f.watcher.dispose(); }
  });
  it("publishes a found merge to every client without an active workspace", async () => {
    const f = await fixture();
    await f.funnel.link(f.thread.id, createMockPullRequestObservation({ url: "https://github.com/o/r/pull/42" }), "manual");
    f.github.getPullRequestWatchSnapshots.mockResolvedValue([{
      threadId: f.thread.id, prNumber: 42, state: "merged", title: "Merged feature", url: "https://github.com/o/r/pull/42", checks,
    }]);
    const sockets = await connectClients();
    try {
      const pushes = sockets.clients.map(nextPush);
      expect(await syncThreadPullRequests(f.deps)).toEqual({ checked: 1 });
      const expected = { channel: "thread.pullRequests", data: {
        threadId: f.thread.id, pullRequests: [createMockThreadPullRequest({ state: "merged", title: "Merged feature", source: "manual" })],
      } };
      expect(await Promise.all(pushes)).toMatchObject([expected, expected]);
      expect(f.threads.findById(f.thread.id)?.pull_requests[0]?.state).toBe("merged");
      expect(f.github.getPullRequestWatchSnapshots).toHaveBeenCalledWith([
        { threadId: f.thread.id, prNumber: 42, repoPath: "/unopened", repository: "o/r" },
      ]);
    } finally {
      await sockets.close();
      await f.watcher.dispose();
    }
  });

  it("never discovers an unlinked PR on the thread branch", async () => {
    const f = await fixture();
    try {
      await f.threads.create(f.workspace.id, "Direct", "direct", "main");
      await f.threads.create(f.workspace.id, "Detached", "worktree", "HEAD", false, "codex", {}, "branchless");
      f.github.listBranchPrs.mockResolvedValue([{ number: 17, state: "open", title: "New feature", url: "https://github.com/o/r/pull/17" }]);
      expect(await syncThreadPullRequests(f.deps)).toEqual({ checked: 1 });
      expect(f.threads.findById(f.thread.id)?.pull_requests).toEqual([]);
      expect(f.github.listBranchPrs).not.toHaveBeenCalled();
    } finally { await f.watcher.dispose(); }
  });

  it("ignores a snapshot for a checkout changed while GitHub was responding", async () => {
    const f = await fixture();
    try {
      await f.funnel.link(f.thread.id, createMockPullRequestObservation({ url: "https://github.com/o/r/pull/42" }), "manual");
      f.github.getPullRequestWatchSnapshots.mockImplementation(async () => {
        await f.threads.updateCheckoutFromHead(f.thread.id, "other", "named", null, null);
        return [{ threadId: f.thread.id, prNumber: 42, state: "merged", title: "Merged feature", url: "https://github.com/o/r/pull/42", checks }];
      });
      await syncThreadPullRequests(f.deps);
      expect(f.threads.findById(f.thread.id)?.branch).toBe("other");
      expect(f.threads.findById(f.thread.id)?.pull_requests).toMatchObject([{ number: 42, state: "open" }]);
    } finally { await f.watcher.dispose(); }
  });
});
