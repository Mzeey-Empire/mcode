import { describe, expect, it, vi } from "vitest";
import { DelegateTaskResultSchema, ThreadGetResultSchema, ThreadSearchResultSchema, ThreadSendResultSchema, ThreadStopResultSchema, ThreadWaitResultSchema, WorkspaceSearchResultSchema, WorktreeListResultSchema } from "@mcode/contracts/thread-control";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { McodeSessionAuthority, type McodeSession } from "../mcode-session-authority.js";
import { createThreadControlToolkit, type ThreadControlToolService } from "../toolkits/thread-control-toolkit.js";
import { createPullRequestsToolkit } from "../toolkits/pull-requests-toolkit.js";

const session: McodeSession = {
  providerId: "claude",
  sessionId: "pooled-provider-session",
  threadId: "source-thread",
  threadControl: true,
};

const NO_ACTIVE_TURN = /^Mcode thread control is unavailable because no user turn is active for this session\./;

const thread = {
  workspaceId: "workspace-1",
  threadId: "destination-thread",
  title: "Destination",
  providerId: "claude",
  modelId: "claude-model",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:01.000Z",
  state: { status: "running" },
};

const execution = {
  providerId: "claude",
  modelId: "claude-sonnet-4-6",
  permissionMode: "full",
  interactionMode: "build",
} as const;

function createService() {
  return {
    workspaceSearch: vi.fn<ThreadControlToolService["workspaceSearch"]>(),
    worktreeList: vi.fn<ThreadControlToolService["worktreeList"]>(),
    delegate: vi.fn<ThreadControlToolService["delegate"]>(),
    launch: vi.fn<ThreadControlToolService["launch"]>(),
    status: vi.fn<ThreadControlToolService["status"]>(),
    cancel: vi.fn<ThreadControlToolService["cancel"]>(),
    threadTargetList: vi.fn<ThreadControlToolService["threadTargetList"]>(),
    threadSearch: vi.fn<ThreadControlToolService["threadSearch"]>(),
    threadGet: vi.fn<ThreadControlToolService["threadGet"]>(),
    threadSend: vi.fn<ThreadControlToolService["threadSend"]>(),
    threadStop: vi.fn<ThreadControlToolService["threadStop"]>(),
    threadWait: vi.fn<ThreadControlToolService["threadWait"]>(),
  } satisfies ThreadControlToolService;
}

function setup(options: { lease?: "active" | "none"; threadControl?: boolean } = {}) {
  const authority = new McodeSessionAuthority();
  if (options.lease !== "none") {
    authority.activate({
      sessionId: session.sessionId,
      sourceThreadId: session.threadId,
      sourceTurnId: "source-turn",
      sourceProviderId: "claude",
      permissionMode: "full",
    });
  }
  const service = createService();
  const boundSession = { ...session, threadControl: options.threadControl ?? true };
  const bound = createThreadControlToolkit({ authority, service }).bind(boundSession);

  function call(
    name: string,
    args: unknown = {},
    context: { toolCallId?: string; signal?: AbortSignal } = {},
  ): Promise<CallToolResult> {
    const tool = bound?.tools.find((candidate) => candidate.name === name);
    if (!tool) throw new Error(`tool ${name} is not bound`);
    return tool.call(args, {
      toolCallId: context.toolCallId ?? "call-1",
      signal: context.signal ?? new AbortController().signal,
    });
  }

  return { authority, service, bound, call };
}

function waitUntilAborted(signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) resolve();
    signal?.addEventListener("abort", () => resolve(), { once: true });
  });
}

const timedOutWait = () => ThreadWaitResultSchema().parse({
  status: "success",
  timedOut: true,
  results: [{ workspaceId: "workspace-1", threadId: "destination-thread", state: { status: "running" } }],
});

describe("thread-control toolkit", () => {
  it("dispatches workspace_search with the lease's source thread and the call id, applying defaults", async () => {
    const { call, service } = setup();
    service.workspaceSearch.mockReturnValue(WorkspaceSearchResultSchema().parse({ workspaces: [] }));

    const result = await call("workspace_search", { query: "mcode" }, { toolCallId: "call-1" });

    expect(result.structuredContent).toEqual({ workspaces: [] });
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify({ workspaces: [] }) }]);
    expect(service.workspaceSearch).toHaveBeenCalledWith(
      expect.objectContaining({ sourceThreadId: "source-thread", sourceToolCallId: "call-1" }),
      { query: "mcode", limit: 20 },
    );
  });

  it("lists task delegation instead of internal batch creation", () => {
    const { bound } = setup({ lease: "none" });

    const tools = bound?.tools.filter((tool) => tool.listed) ?? [];
    expect(tools.map((tool) => tool.name)).toEqual([
      "workspace_search",
      "worktree_list",
      "delegate_task",
      "thread_launch",
      "task_status",
      "task_cancel",
      "thread_target_list",
      "thread_search",
      "thread_get",
      "thread_send",
      "thread_stop",
      "thread_wait",
    ]);
    expect(tools.find((tool) => tool.name === "worktree_list")?.outputSchema).toBeUndefined();
    expect(tools.find((tool) => tool.name === "workspace_search")?.outputSchema).toBeDefined();
  });

  it("lists nothing when the session was attached without thread control", () => {
    expect(setup({ threadControl: false }).bound).toBeNull();
  });

  it("lists thread_launch for an internal lease and marks a rejected launch as an error", async () => {
    const { bound, call, service } = setup();
    expect(bound?.tools.filter((tool) => tool.listed).map((tool) => tool.name)).toContain("thread_launch");
    service.launch.mockResolvedValueOnce({ status: "rejected", error: {
      code: "invalid_placement", message: "Unknown worktree", retryable: false,
    } });
    expect(await call("thread_launch", { title: "Independent work", prompt: "Implement it" })).toMatchObject({
      isError: true,
      structuredContent: { status: "rejected", error: { code: "invalid_placement", retryable: false } },
    });
  });

  it("refuses every call without a turn lease and says why", async () => {
    const { call, service } = setup({ lease: "none" });

    await expect(call("workspace_search", { query: "mcode" })).resolves.toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringMatching(NO_ACTIVE_TURN) }],
    });
    expect(service.workspaceSearch).not.toHaveBeenCalled();
  });

  it("fails closed once the lease is revoked", async () => {
    const { authority, call, service } = setup();
    service.worktreeList.mockResolvedValue(WorktreeListResultSchema().parse({
      status: "found",
      workspaceId: "workspace-1",
      worktrees: [{ worktreeId: "worktree-1", label: "main", branch: "main" }],
    }));

    await expect(call("worktree_list", { workspaceId: "workspace-1" })).resolves.toMatchObject({
      structuredContent: { status: "found", workspaceId: "workspace-1" },
    });
    authority.revoke(session.sessionId);
    await expect(call("worktree_list", { workspaceId: "workspace-1" })).resolves.toMatchObject({ isError: true });
    expect(service.worktreeList).toHaveBeenCalledTimes(1);
  });

  it("answers an unauthorized call with the denial before it validates the arguments", async () => {
    const { call } = setup({ lease: "none" });

    await expect(call("thread_search", { statuses: [] })).resolves.toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringMatching(NO_ACTIVE_TURN) }],
    });
  });

  it.each([
    ["workspace_search", { sourceThreadId: "forged" }],
    ["thread_send", { threadId: "destination-thread", message: "Forged", sourceThreadId: "source-thread" }],
    ["thread_stop", { threadId: "destination-thread", sourceThreadId: "source-thread" }],
    ["thread_wait", { threadIds: ["duplicate", "duplicate"] }],
    ["thread_search", { statuses: [] }],
  ])("rejects invalid %s arguments as InvalidParams without calling the service", async (name, args) => {
    const { call, service } = setup();

    await expect(call(name, args)).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
      message: expect.stringContaining(`Input validation error: Invalid arguments for tool ${name}: `),
    });
    for (const method of Object.values(service)) expect(method).not.toHaveBeenCalled();
  });

  it("dispatches delegate_task with authenticated lineage and validates its result", async () => {
    const { call, service } = setup();
    const receipt = {
      taskId: "00000000-0000-4000-8000-000000000001",
      threadId: "thread-1", effectivePermissionMode: "full",
      state: { status: "working", phase: "preparing" },
    };
    service.delegate.mockResolvedValue(DelegateTaskResultSchema().parse(receipt));
    const input = {
      clientRequestId: "review-1", title: "Review", prompt: "Find bugs",
      providerId: "codex", modelId: "gpt-test", isolation: "worktree",
    };
    const accepted = await call("delegate_task", input, { toolCallId: "create-call" });
    expect(accepted.structuredContent).toEqual(receipt);
    expect(accepted.isError).not.toBe(true);
    expect(service.delegate).toHaveBeenCalledWith(
      expect.objectContaining({ sourceThreadId: "source-thread", sourceToolCallId: "create-call" }), input,
    );
    service.delegate.mockResolvedValueOnce({ status: "rejected", error: { code: "invalid_model", message: "Unavailable", retryable: false } });
    expect(await call("delegate_task", input)).toMatchObject({
      isError: true,
      structuredContent: {
        status: "rejected", error: { code: "invalid_model", message: "Unavailable", retryable: false },
      },
    });
  });

  it("publishes delegate_task options.reasoningEffort as a closed enum of the seven levels", () => {
    const { bound } = setup({ lease: "none" });
    const schema = bound?.tools.find((tool) => tool.name === "delegate_task")?.inputSchema;
    expect(schema?.properties?.options).toMatchObject({
      type: "object",
      properties: { reasoningEffort: { type: "string", enum: expect.arrayContaining(["none", "minimal", "low", "medium", "high", "xhigh", "max"]) } },
      additionalProperties: false,
    });
    const options = schema?.properties?.options as { properties: { reasoningEffort: { enum: string[] } } } | undefined;
    expect(options?.properties.reasoningEffort.enum).toHaveLength(7);
    expect(schema?.required ?? []).not.toContain("options");
  });

  it("accepts delegate_task options and passes them to the service unchanged", async () => {
    const { call, service } = setup();
    service.delegate.mockResolvedValue(DelegateTaskResultSchema().parse({
      taskId: "00000000-0000-4000-8000-000000000001", effectivePermissionMode: "full",
      state: { status: "working", phase: "preparing" }, effectiveOptions: { reasoningEffort: "xhigh" },
    }));
    const input = {
      clientRequestId: "review-1", title: "Review", prompt: "Find bugs", providerId: "codex", modelId: "gpt-test",
      isolation: "worktree", options: { reasoningEffort: "xhigh" },
    };
    await call("delegate_task", input);
    expect(service.delegate).toHaveBeenCalledWith(expect.anything(), input);
    await expect(call("delegate_task", { ...input, options: { effort: "high" } })).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  });

  it("returns each thread_send and thread_stop result variant", async () => {
    const { call, service } = setup();
    const sent = (value: unknown) => ThreadSendResultSchema().parse(value);
    const stopped = (value: unknown) => ThreadStopResultSchema().parse(value);
    const base = { workspaceId: "workspace-1", threadId: "destination-thread" };
    service.threadSend
      .mockResolvedValueOnce(sent({ ...base, status: "accepted", turnId: "turn-1", execution, state: { status: "starting" } }))
      .mockResolvedValueOnce(sent({ ...base, status: "pending_approval", approvalId: "approval-1", state: { status: "waiting_for_approval", approvalId: "approval-1" } }))
      .mockResolvedValueOnce(sent({ ...base, status: "rejected", error: { code: "thread_busy", message: "Thread is already running", retryable: true } }));
    service.threadStop
      .mockResolvedValueOnce(stopped({ ...base, status: "accepted", state: { status: "stopped" } }))
      .mockResolvedValueOnce(stopped({ ...base, status: "pending_approval", approvalId: "approval-2", state: { status: "waiting_for_approval", approvalId: "approval-2" } }))
      .mockResolvedValueOnce(stopped({ ...base, status: "rejected", error: { code: "internal_error", message: "Stop failed", retryable: true } }));

    const sends: CallToolResult[] = [];
    const stops: CallToolResult[] = [];
    for (const id of ["send-1", "send-2", "send-3"]) {
      sends.push(await call("thread_send", { threadId: "destination-thread", message: "Continue" }, { toolCallId: id }));
      stops.push(await call("thread_stop", { threadId: "destination-thread" }, { toolCallId: id }));
    }

    expect(sends.map((result) => result.structuredContent)).toMatchObject([{ status: "accepted" }, { status: "pending_approval" }, { status: "rejected" }]);
    expect(stops.map((result) => result.structuredContent)).toMatchObject([{ status: "accepted" }, { status: "pending_approval" }, { status: "rejected" }]);
    expect(sends.map((result) => result.isError === true)).toEqual([false, false, true]);
    expect(stops.map((result) => result.isError === true)).toEqual([false, false, true]);
  });

  it("dispatches search, get, and wait with defaults and without mutating the destination", async () => {
    const { call, service } = setup();
    service.threadSearch.mockResolvedValue(ThreadSearchResultSchema().parse({ threads: [thread] }));
    service.threadGet.mockResolvedValue(ThreadGetResultSchema().parse({
      status: "found",
      workspaceId: "workspace-1",
      thread,
      messages: [],
      hasMoreMessages: false,
    }));
    service.threadWait.mockResolvedValue(timedOutWait());

    await expect(call("thread_search", { query: "Destination" }, { toolCallId: "search-call" }))
      .resolves.toMatchObject({ structuredContent: { threads: [{ threadId: "destination-thread" }] } });
    await expect(call("thread_get", { threadId: "destination-thread" }, { toolCallId: "get-call" }))
      .resolves.toMatchObject({ structuredContent: { status: "found", thread: { threadId: "destination-thread" } } });
    await expect(call("thread_wait", { threadIds: ["destination-thread"], timeoutSeconds: 1 }, { toolCallId: "wait-call" }))
      .resolves.toMatchObject({ structuredContent: { status: "success", timedOut: true } });

    expect(service.threadSearch).toHaveBeenCalledWith(expect.objectContaining({ sourceToolCallId: "search-call" }), { query: "Destination", limit: 20 });
    expect(service.threadGet).toHaveBeenCalledWith(expect.objectContaining({ sourceToolCallId: "get-call" }), { threadId: "destination-thread", messageLimit: 50 });
    expect(service.threadWait).toHaveBeenCalledWith(
      expect.objectContaining({ sourceToolCallId: "wait-call" }),
      { threadIds: ["destination-thread"], until: "attention_or_terminal", timeoutSeconds: 1 },
      expect.any(AbortSignal),
    );
    expect(service.threadSend).not.toHaveBeenCalled();
    expect(service.threadStop).not.toHaveBeenCalled();
    expect(service.delegate).not.toHaveBeenCalled();
    expect(service.cancel).not.toHaveBeenCalled();
  });

  it("aborts a pending thread_wait when the turn lease is revoked", async () => {
    const { authority, call, service } = setup();
    service.threadWait.mockImplementation(async (_authority, _input, signal) => {
      await waitUntilAborted(signal);
      return timedOutWait();
    });

    const pending = call("thread_wait", { threadIds: ["destination-thread"], timeoutSeconds: 10 });
    await vi.waitFor(() => expect(service.threadWait).toHaveBeenCalledOnce());
    authority.revoke(session.sessionId);

    await expect(pending).resolves.toMatchObject({ structuredContent: { status: "success", timedOut: true } });
    expect(service.threadWait.mock.calls[0]?.[2]?.aborted).toBe(true);
  });

  it("aborts a pending thread_wait when the client disconnects", async () => {
    const { call, service } = setup();
    const disconnect = new AbortController();
    service.threadWait.mockImplementation(async (_authority, _input, signal) => {
      await waitUntilAborted(signal);
      return timedOutWait();
    });

    const pending = call(
      "thread_wait",
      { threadIds: ["destination-thread"], timeoutSeconds: 10 },
      { signal: disconnect.signal },
    );
    await vi.waitFor(() => expect(service.threadWait).toHaveBeenCalledOnce());
    disconnect.abort();

    await expect(pending).resolves.toMatchObject({ structuredContent: { status: "success", timedOut: true } });
    expect(service.threadWait.mock.calls[0]?.[2]?.aborted).toBe(true);
  });

  it("turns a service failure into a tool error the model can read", async () => {
    const { call, service } = setup();
    service.threadGet.mockRejectedValue(new Error("Thread store unavailable"));

    await expect(call("thread_get", { threadId: "destination-thread" })).resolves.toEqual({
      isError: true,
      content: [{ type: "text", text: "Thread store unavailable" }],
    });
  });

  it("stops linking PRs when the lease is revoked during an item", async () => {
    const { authority } = setup();
    const service: ReturnType<Parameters<typeof createPullRequestsToolkit>[0]["service"]> = {
      link: vi.fn(async () => {
        authority.revoke(session.sessionId);
        return { outcome: "invalid", reason: "Invalid fixture URL" };
      }),
      list: vi.fn(() => []),
      unlink: vi.fn(),
      watch: vi.fn(),
      unwatch: vi.fn(),
    };
    const tool = createPullRequestsToolkit({ authority, service: () => service }).bind(session)?.tools.find(({ name }) => name === "link_pull_request");
    if (!tool) throw new Error("Missing PR link tool");
    const signal = new AbortController().signal;
    const result = await tool.call({ urls: ["https://github.com/owner/repo/pull/1", "https://github.com/owner/repo/pull/2", "https://github.com/owner/repo/pull/3"] }, { toolCallId: "links", signal });
    expect(result.isError).toBe(true);
    expect(service.link).toHaveBeenCalledTimes(1);
    expect(service.link).toHaveBeenCalledWith(session.threadId, "https://github.com/owner/repo/pull/1", "agent", expect.any(AbortSignal));
  });
});
