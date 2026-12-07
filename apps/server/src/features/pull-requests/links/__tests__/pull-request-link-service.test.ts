import "reflect-metadata";
import { describe, expect, it } from "vitest";
import { createThreadPersistenceTestRuntime } from "../../../thread-control/testing/thread-persistence-test-runtime.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { PullRequestLinkFunnel } from "../pull-request-link-funnel.js";
import { PullRequestLinkService } from "../pull-request-link-service.js";
import { createPullRequestsToolkit } from "../../../mcode-mcp/toolkits/pull-requests-toolkit.js";
import { McodeSessionAuthority } from "../../../mcode-mcp/mcode-session-authority.js";
import { routePullRequestRpc, type PullRequestRouterDeps } from "../../transport/pull-request-rpc.js";
import { ThreadPullRequestLinkResultSchema } from "@mcode/contracts/thread-pull-request-links";

async function setup() {
  const runtime = createThreadPersistenceTestRuntime();

  const threads = new ThreadRepo(runtime.reader, runtime.writer);
  const workspaces = new WorkspaceRepo(runtime.reader, runtime.writer);
  const workspace = await workspaces.create("Links", "/fixture");
  const thread = await threads.create(workspace.id, "Feature", "worktree", "feature");
  const funnel = new PullRequestLinkFunnel(runtime.writer, () => undefined, () => undefined);
  threads.pullRequests = funnel;
  let repository = "owner/repo";
  const service = new PullRequestLinkService(threads, workspaces,
    { getRemoteUrl: async () => ({ webUrl: `https://github.com/${repository}`, label: repository }) },
    { getExactPullRequestTarget: async ({ query }) => query === "404" ? null : ({
      number: Number(query), title: "Feature", url: `https://github.com/owner/repo/pull/${query}`,
      headRefName: "feature", author: null, isCrossRepository: false, state: "open",
    }) }, funnel);
  return { ...runtime, thread, threads, funnel, service, setRepository: (value: string) => { repository = value; } };
}

describe("intentional PR links", () => {
  it("routes manual URLs through validation and records manual source", async () => {
    const f = await setup();
    const deps = { pullRequestLinkService: f.service } as PullRequestRouterDeps;
    const result = await routePullRequestRpc("thread.pullRequest.link", { threadId: f.thread.id,
      url: "https://github.com/OWNER/Repo/pull/42/files?diff=1" }, deps, undefined);
    expect(ThreadPullRequestLinkResultSchema().parse(result)).toMatchObject({ outcome: "linked",
      link: { number: 42, repository: "owner/repo", source: "manual", url: "https://github.com/owner/repo/pull/42" } });
    expect(await routePullRequestRpc("thread.pullRequest.link", { threadId: f.thread.id,
      url: "https://github.com/other/repo/pull/43" }, deps, undefined)).toEqual({ outcome: "otherRepository",
      reason: "PR must belong to the workspace repository (owner/repo)." });
    expect(f.service.list(f.thread.id).map((link) => link.number)).toEqual([42]);
  });

  it("names collisions, refuses mismatched URL removal and removes by number", async () => {
    const f = await setup();
    await f.service.link(f.thread.id, "https://github.com/owner/repo/pull/42", "manual");
    f.setRepository("other/repo");
    expect(await f.service.link(f.thread.id, "https://github.com/other/repo/pull/42", "agent"))
      .toMatchObject({ outcome: "numberTaken", link: { number: 42, repository: "owner/repo", source: "manual" } });
    expect(await f.service.unlink(f.thread.id, { url: "https://github.com/other/repo/pull/42" })).toEqual({ outcome: "notLinked" });
    expect(f.service.list(f.thread.id).map((link) => link.repository)).toEqual(["owner/repo"]);
    expect(await f.service.unlink(f.thread.id, { number: 42 })).toEqual({ outcome: "wasLinked" });
    await f.funnel.refresh(f.thread.id, null, null);
    await f.funnel.followBranch(f.thread.id, [{ number: 42, state: "open", title: "Feature", url: "https://github.com/owner/repo/pull/42" }]);
    await f.funnel.forgetBranch(f.thread.id);
    expect(f.service.list(f.thread.id)).toEqual([]);
    f.database.exec("DROP TRIGGER pr_links_ignore_legacy_insert; DROP TRIGGER pr_links_ignore_unresolved_insert;");
    f.database.query("INSERT INTO thread_pull_requests (thread_id, number, state, observed_at) VALUES (?, 42, 'unresolved', 'now')").run(f.thread.id);
    expect(await f.service.link(f.thread.id, "https://github.com/other/repo/pull/42", "agent"))
      .toMatchObject({ outcome: "numberTaken", link: { number: 42, repository: null, state: "unresolved" } });
  });

  it("links stack layers per URL, scopes tools to their session and refuses a stale turn", async () => {
    const f = await setup();
    const authority = new McodeSessionAuthority();
    const { token } = authority.attach({ providerId: "codex", sessionId: "session", threadId: f.thread.id, threadControl: true });
    const session = authority.resolve(token);
    if (!session) throw new Error("Missing session");
    authority.activate({ sessionId: "session", sourceThreadId: f.thread.id, sourceTurnId: "turn", sourceProviderId: "codex", permissionMode: "full" });
    const toolkit = createPullRequestsToolkit({ authority, service: () => f.service }).bind(session);
    expect(toolkit?.tools.map((entry) => entry.name)).toEqual(["link_pull_request", "list_thread_pull_requests", "unlink_pull_request", "watch_pull_request", "unwatch_pull_request"]);
    const tool = toolkit?.tools.find((entry) => entry.name === "link_pull_request");
    if (!tool) throw new Error("Missing tool");
    const call = { toolCallId: "call", signal: new AbortController().signal };
    const urls = [1, 2, 3].map((number) => `https://github.com/owner/repo/pull/${number}`);
    const result = await tool.call({ urls: [...urls, "bad", "https://github.com/other/repo/pull/4", "https://github.com/owner/repo/pull/404"] }, call);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ results: [
      ...urls.map((url) => ({ url, outcome: "linked", link: { source: "agent" } })),
      { outcome: "invalid" }, { outcome: "otherRepository", reason: "PR must belong to the workspace repository (owner/repo)." }, { outcome: "unreadable" },
    ] });
    expect((await f.service.link(f.thread.id, urls[0]!, "manual"))).toMatchObject({ outcome: "alreadyLinked", link: { source: "agent" } });
    const list = toolkit?.tools.find((entry) => entry.name === "list_thread_pull_requests");
    const unlink = toolkit?.tools.find((entry) => entry.name === "unlink_pull_request");
    if (!list || !unlink) throw new Error("Missing link tools");
    expect(await unlink.call({ url: "https://github.com/other/repo/pull/1" }, call))
      .toMatchObject({ structuredContent: { outcome: "notLinked" } });
    expect(await unlink.call({ number: 1 }, call)).toMatchObject({ structuredContent: { outcome: "wasLinked" } });
    authority.revoke("session");
    expect(await tool.call({ urls: ["https://github.com/owner/repo/pull/5"] }, call)).toMatchObject({ isError: true });
    expect(await unlink.call({ number: 2 }, call)).toMatchObject({ isError: true });
    expect(await list.call({}, call)).toMatchObject({ structuredContent: { pullRequests: [{ number: 3 }, { number: 2 }] } });
  });

  it("refuses both watch tools at call time for a delegated child", async () => {
    const f = await setup();
    const authority = new McodeSessionAuthority();
    const { token } = authority.attach({ providerId: "codex", sessionId: "child", threadId: f.thread.id, threadControl: true });
    const session = authority.resolve(token);
    if (!session) throw new Error("Missing child session");
    authority.activate({ sessionId: "child", sourceThreadId: f.thread.id, sourceTurnId: "turn", sourceProviderId: "codex", permissionMode: "full" });
    const toolkit = createPullRequestsToolkit({ authority, service: () => f.service }).bind(session);
    const call = { toolCallId: "call", signal: new AbortController().signal };
    const parent = await f.threads.create(f.thread.workspace_id, "Parent", "direct", "main");
    f.database.query("UPDATE threads SET delegation_coordinator_thread_id = ? WHERE id = ?").run(parent.id, f.thread.id);
    for (const name of ["watch_pull_request", "unwatch_pull_request"]) {
      const watchTool = toolkit?.tools.find((entry) => entry.name === name);
      if (!watchTool) throw new Error("Missing watch tool");
      expect(await watchTool.call({ number: 2 }, call)).toMatchObject({ isError: true });
    }
  });
});
