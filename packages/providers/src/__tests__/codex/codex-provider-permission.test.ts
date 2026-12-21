import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@mcode/shared", () => ({
  getMcodeDir: () => process.env.MCODE_DATA_DIR ?? ".",
  logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

import { CodexProvider, stubEnvService } from "./codex-provider-test-fixture.js";
import type { CodexApprovalRequest } from "../../private/codex/codex-app-server.js";
import { CodexAppServer } from "../../private/codex/codex-app-server.js";
import { CodexEventMapper } from "../../private/codex/codex-event-mapper.js";
import type { ApprovalRequestEnvelope, ApprovalOutcome, ApprovalOrigin } from "@mcode/contracts/models/approval";
import type { ProviderRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";
import { logger } from "@mcode/shared";

/**
 * These tests exercise the provider-level permission plumbing in isolation:
 * handleApprovalRequest, resolveApproval, listPendingApprovals,
 * stopSession drain, shutdown drain. They do NOT spawn a codex child
 * process; we call handleApprovalRequest directly as if CodexAppServer
 * had invoked our handler.
 *
 * Session lifecycle now lives in the held SessionRuntime. The provider holds
 * `runtime`, whose private `sessions` pool keys `sessionId -> { state, pids,
 * lastUsedAt }`. `seedSession` plants a fake-server state directly in that pool
 * so the permission-drain paths have something to iterate without spawning a
 * real child.
 */
function seedSession(
  provider: CodexProvider,
  sessionId: string,
  threadId: string,
  state: Record<string, unknown>,
): { kill: ReturnType<typeof vi.fn> } {
  const fullState: Record<string, unknown> = {
    sessionId,
    threadId,
    cwd: "/",
    runTurnSeq: 0,
    pendingTurnId: null,
    childExecutionGenerations: new Map(),
    nativeThreadExecutionIds: new Map(),
    pendingChildEvents: [],
    nativeExecutionConflictKeys: new Set(),
    ...state,
  };
  const pool = (
    provider as unknown as {
      runtime: { sessions: Map<string, { key: { providerId: string; threadId: string }; epoch: number; state: unknown; pids: number[]; lastUsedAt: number }> };
    }
  ).runtime.sessions;
  pool.set(sessionId, {
    key: { providerId: "codex", threadId }, epoch: 1,
    state: fullState, pids: [], lastUsedAt: (state.lastUsedAt as number) ?? Date.now(),
  });
  return fullState.server as { kill: ReturnType<typeof vi.fn> };
}

describe("CodexProvider permission flow", () => {
  let provider: CodexProvider;
  const threadId = "thread-abc";
  const sessionId = "mcode-" + threadId;

  beforeEach(() => {
    vi.useFakeTimers();
    // settingsService and jobObject are unused for these paths; pass minimal stubs.
    provider = new CodexProvider(
      { get: async () => ({ provider: { cli: { codex: "codex" } } }) } as never,
      stubEnvService() as never,
      { persistGeneratedImageFromPath: vi.fn() } as never,
      {
        currentSkills: vi.fn(() => []),
        listModels: vi.fn(async () => []),
        currentPrompts: vi.fn(() => []),
        refreshCustomPrompts: vi.fn(async () => ({ prompts: [] })),
        refresh: vi.fn(async () => ({ skills: [] })),
        onSkillsChanged: vi.fn(() => () => undefined),
        shutdown: vi.fn(async () => undefined),
      } as never,
    );
    // Pre-register a session entry so drain logic has something to iterate.
    seedSession(provider, sessionId, threadId, {
      server: { kill: vi.fn().mockResolvedValue(undefined), interruptTurn: vi.fn().mockResolvedValue(undefined), isAlive: true },
      mapper: new CodexEventMapper(threadId, "native-parent"),
      lastUsedAt: Date.now() - 1000,
      sandboxMode: "workspace-write",
    });
  });

  afterEach(async () => {
    try {
      await provider.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<{
    name: string; nativeThreadId?: string; identity?: string; command?: string; origin: ApprovalOrigin;
  }>([
    { name: "parent request", nativeThreadId: "native-parent", origin: { kind: "agent" } },
    { name: "legacy request without a native thread", origin: { kind: "agent" } },
    { name: "entire oversized command scope", command: "x".repeat(70_000), origin: { kind: "agent" } },
    { name: "child activity name", nativeThreadId: "native-child", origin: { kind: "subagent", label: "worker", parentToolCallId: "spawn-child" } },
    { name: "authoritative child identity", nativeThreadId: "native-child", identity: "Reviewer", origin: { kind: "subagent", label: "Reviewer", parentToolCallId: "spawn-child" } },
    { name: "child metadata before spawn evidence", nativeThreadId: "metadata-only", identity: "Researcher", origin: { kind: "subagent", label: "Researcher" } },
    { name: "unknown child", nativeThreadId: "unseen-child", origin: { kind: "subagent", label: "Subagent" } },
    { name: "bounded child identity", nativeThreadId: "native-child", identity: "x".repeat(201), origin: { kind: "subagent", label: "x".repeat(200), parentToolCallId: "spawn-child" } },
    { name: "blank identity retains activity name", nativeThreadId: "native-child", identity: "   ", origin: { kind: "subagent", label: "worker", parentToolCallId: "spawn-child" } },
  ])("emits and lists $name with its origin and command scope", async ({ nativeThreadId, identity, command = "ls -la", origin }) => {
    const mapper = new CodexEventMapper(threadId, "native-parent");
    await mapper.mapNotification({ method: "item/started", params: { threadId: "native-parent", turnId: "parent-turn", item: {
      type: "subAgentActivity", id: "spawn-child", kind: "started", agentThreadId: "native-child", agentPath: "/root/worker",
    } } });
    if (identity !== undefined) mapper.applyChildThreadMetadata(nativeThreadId ?? "native-child", { identity });
    seedSession(provider, sessionId, threadId, {
      server: { kill: vi.fn().mockResolvedValue(undefined), interruptTurn: vi.fn().mockResolvedValue(undefined), isAlive: true },
      mapper, sandboxMode: "workspace-write",
    });
    const emitted: ApprovalRequestEnvelope[] = [];
    provider.on("approval_request", (r) => emitted.push(r));

    const nativeRequest: CodexApprovalRequest = {
      rpcId: 42,
      method: "item/commandExecution/requestApproval",
      params: { command, cwd: "/tmp", threadId: nativeThreadId },
    };
    const resultPromise = (provider as unknown as {
      handleApprovalRequest: (sessionId: string, threadId: string, req: unknown) => Promise<unknown>;
    }).handleApprovalRequest(sessionId, threadId, nativeRequest);

    expect(emitted).toHaveLength(1);
    expect(emitted[0].body).toMatchObject({ subject: { kind: "command", command, cwd: "/tmp" } });
    expect(emitted[0].body).toHaveProperty("origin", origin);
    expect(emitted[0].threadId).toBe(threadId);

    const pending = provider.listPendingApprovals!(threadId);
    expect(pending).toHaveLength(1);
    expect(pending[0].requestId).toBe(emitted[0].requestId);

    // Resolve and assert the handler's promise produces the mapped response.
    const resolved = provider.resolveApproval!(emitted[0].requestId, { choiceId: "allow" });

    const response = await resultPromise;
    nativeRequest.responseWritten?.(true);
    expect(await resolved).toEqual({ status: "resolved" });
    expect(response).toEqual({ decision: "accept" });
    expect(provider.listPendingApprovals!(threadId)).toHaveLength(0);
  });

  it("emits approval_resolved when resolveApproval fires", async () => {
    const resolved: Array<{ requestId: string; threadId: string; outcome: ApprovalOutcome }> = [];
    provider.on("approval_resolved", (p) => resolved.push(p));

    const nativeRequest: CodexApprovalRequest = {
      rpcId: 7,
      method: "item/fileChange/requestApproval",
      params: { itemId: "x" },
    };
    const p = (provider as unknown as {
      handleApprovalRequest: (sessionId: string, threadId: string, req: unknown) => Promise<unknown>;
    }).handleApprovalRequest(sessionId, threadId, nativeRequest);

    const pending = provider.listPendingApprovals!(threadId);
    const delivery = provider.resolveApproval!(pending[0].requestId, { choiceId: "deny" });

    await p;
    nativeRequest.responseWritten?.(true);
    expect(await delivery).toEqual({ status: "resolved" });
    expect(resolved).toEqual([{ requestId: pending[0].requestId, threadId, outcome: { status: "denied", choiceLabel: "Deny" } }]);
  });

  describe("MCP tool approval", () => {
    const toolApproval = (persist?: string | string[]): CodexApprovalRequest => ({
      rpcId: 11,
      method: "mcpServer/elicitation/request",
      params: {
        serverName: "mcode", threadId: "native-parent", turnId: "turn", mode: "form",
        message: "Allow the mcode MCP server to run tool \"delegate_task\"?",
        requestedSchema: { type: "object", properties: {} },
        _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "delegate_task",
          tool_params: { title: "Level check" }, ...(persist === undefined ? {} : { persist }) },
      },
    });
    const request = (native: CodexApprovalRequest) => (provider as unknown as {
      handleApprovalRequest: (sessionId: string, threadId: string, req: unknown) => Promise<unknown>;
    }).handleApprovalRequest(sessionId, threadId, native);

    it.each([
      ["allow", undefined, { action: "accept" }],
      ["allow-session", "session", { action: "accept", _meta: { persist: "session" } }],
      ["allow-session", ["session", "always"], { action: "accept", _meta: { persist: "session" } }],
      ["deny", "session", { action: "decline" }],
    ] as const)("answers %s with the elicitation action Codex reads (persist offered: %j)", async (choiceId, persist, expected) => {
      const native = toolApproval(persist);
      const reply = request(native);
      const [pending] = provider.listPendingApprovals!(threadId);
      const delivery = provider.resolveApproval!(pending.requestId, { choiceId });
      expect(await reply).toEqual(expected);
      native.responseWritten?.(true);
      expect(await delivery).toEqual({ status: "resolved" });
    });

    it("shows the server, tool, and arguments, and offers the session choice only when Codex does", () => {
      void request(toolApproval("session"));
      void request(toolApproval());
      const [withSession, withoutSession] = provider.listPendingApprovals!(threadId).map(({ body }) => body);
      expect(withSession.subject).toEqual({ kind: "tool", toolName: "mcode/delegate_task", preview: JSON.stringify({ title: "Level check" }) });
      expect(withSession.choices.map(({ id }) => id)).toEqual(["allow", "allow-session", "deny"]);
      expect(withoutSession.choices.map(({ id }) => id)).toEqual(["allow", "deny"]);
    });

    it("cancels a pending tool approval when the session stops", async () => {
      const reply = request(toolApproval("session"));
      await provider.stopSession(sessionId);
      expect(await reply).toEqual({ action: "cancel" });
    });
  });

  it.each([true, false])("lets an in-flight answer settle a stop that lands before its write acknowledgement (delivered: %s)", async (delivered) => {
    const resolved: Array<{ requestId: string; outcome: ApprovalOutcome }> = [];
    provider.on("approval_resolved", ({ requestId, outcome }) => resolved.push({ requestId, outcome }));
    const nativeRequest: CodexApprovalRequest = { rpcId: 8, method: "item/commandExecution/requestApproval", params: { command: "ls", cwd: "/" } };
    const native = (provider as unknown as {
      handleApprovalRequest: (sessionId: string, threadId: string, req: unknown) => Promise<unknown>;
    }).handleApprovalRequest(sessionId, threadId, nativeRequest);
    const [pending] = provider.listPendingApprovals!(threadId);
    const delivery = provider.resolveApproval!(pending.requestId, { choiceId: "allow" });
    await native;

    const stopped = provider.stopSession(sessionId);
    expect(resolved).toEqual([]);
    nativeRequest.responseWritten?.(delivered);
    expect(await delivery).toEqual(delivered ? { status: "resolved" } : { status: "failed", message: "The answer did not reach Codex" });
    await vi.runAllTimersAsync();
    await stopped;

    expect(resolved).toEqual([{
      requestId: pending.requestId,
      outcome: delivered ? { status: "allowed", intent: "allow_once", choiceLabel: "Allow once" } : { status: "cancelled", reason: "session_stopped" },
    }]);
    expect(provider.listPendingApprovals!(threadId)).toEqual([]);
  });

  it("returns not_pending when requestId is unknown", async () => {
    expect(await provider.resolveApproval!("does-not-exist", { choiceId: "allow" })).toEqual({ status: "not_pending" });
  });

  it("stopSession drains pending permissions as cancelled and emits events", async () => {
    const resolved: Array<{ requestId: string; threadId: string; outcome: ApprovalOutcome }> = [];
    provider.on("approval_resolved", (p) => resolved.push(p));

    const p = (provider as unknown as {
      handleApprovalRequest: (sessionId: string, threadId: string, req: unknown) => Promise<unknown>;
    }).handleApprovalRequest(sessionId, threadId, {
      rpcId: 11,
      method: "item/commandExecution/requestApproval",
      params: { command: "sleep 999", cwd: "/" },
    });

    const pending = provider.listPendingApprovals!(threadId);
    expect(pending).toHaveLength(1);
    const requestId = pending[0].requestId;

    const pool = (
      provider as unknown as {
        runtime: { sessions: Map<string, { state: { server: { interruptTurn: () => Promise<void> } } }> };
      }
    ).runtime.sessions;
    const state = pool.get(sessionId)!.state;
    let releaseInterrupt!: () => void;
    const interruptGate = new Promise<void>((resolve) => { releaseInterrupt = resolve; });
    state.server.interruptTurn = vi.fn(() => interruptGate);

    const stopPromise = provider.stopSession(sessionId);

    const response = await p;
    expect(response).toEqual({ decision: "cancel" });
    expect(resolved).toEqual([{ requestId, threadId, outcome: { status: "cancelled", reason: "session_stopped" } }]);
    expect(provider.listPendingApprovals!(threadId)).toHaveLength(0);

    releaseInterrupt();
    await stopPromise;
  });

  it("shutdown drains pending permissions across all sessions", async () => {
    const p = (provider as unknown as {
      handleApprovalRequest: (sessionId: string, threadId: string, req: unknown) => Promise<unknown>;
    }).handleApprovalRequest(sessionId, threadId, {
      rpcId: 13,
      method: "applyPatchApproval",
      params: {},
    });

    const pending = provider.listPendingApprovals!(threadId);
    expect(pending).toHaveLength(1);

    await provider.shutdown();

    const response = await p;
    expect(response).toEqual({ decision: "abort" });
    expect(provider.listPendingApprovals!(threadId)).toHaveLength(0);
  });

  it("drains pending permissions when the fatal handler fires on the app-server", async () => {
    const resolved: Array<{ requestId: string; outcome: ApprovalOutcome }> = [];
    provider.on("approval_resolved", (p) => resolved.push(p as never));

    // Re-register session with a fake server that we can drive fatal from.
    const fakeServer = new (require("events").EventEmitter)();
    fakeServer.kill = vi.fn().mockResolvedValue(undefined);
    fakeServer.interruptTurn = vi.fn().mockResolvedValue(undefined);
    fakeServer.isAlive = true;
    seedSession(provider, sessionId, threadId, {
      server: fakeServer,
      mapper: new CodexEventMapper(threadId, "native-parent"),
      lastUsedAt: Date.now(),
      sandboxMode: "workspace-write",
    });

    // Install the fatal listener that sendMessage is responsible for wiring.
    (provider as unknown as {
      attachFatalDrain: (sessionId: string, server: unknown) => void;
    }).attachFatalDrain(sessionId, fakeServer);

    const p = (provider as unknown as {
      handleApprovalRequest: (s: string, t: string, r: unknown) => Promise<unknown>;
    }).handleApprovalRequest(sessionId, threadId, {
      rpcId: 202,
      method: "item/commandExecution/requestApproval",
      params: { command: "x", cwd: "/" },
    });

    fakeServer.emit("fatal", "simulated fatal");

    const response = await p;
    expect(response).toEqual({ decision: "cancel" });
    expect(resolved).toHaveLength(1);
    expect(resolved[0].outcome).toEqual({ status: "cancelled", reason: "session_stopped" });
  });

  it("logs fatal breadcrumbs and drops failure events without an admitted turn", async () => {
    const start = vi.spyOn(CodexAppServer.prototype, "start").mockResolvedValue(undefined);
    try {
      const events: ProviderRuntimeEvent[] = [];
      provider.observeCanonicalEvents((event) => events.push(event));

      const result = await (provider as unknown as {
        spawn: (args: {
          sessionId: string;
          threadId: string;
          cwd: string;
          permissionMode: string;
          env: Record<string, string>;
        }) => Promise<{ state: { server: CodexAppServer }; pids: number[] }>;
      }).spawn({
        sessionId,
        threadId,
        cwd: "/",
        permissionMode: "workspace-write",
        env: {},
      });
      const breadcrumb = {
        cause: "unexpected_exit" as const,
        pid: 4321,
        activeRequestId: null,
        activeTurnId: "turn-bounded",
        lastActivity: { method: "turn/started", timestamp: Date.now() },
        exit: { code: 2, signal: null },
        stderrTail: ["crash"],
      };
      Object.assign(result.state.server as unknown as { _lastTransportBreadcrumb: unknown; _lastFatalKind: unknown }, {
        _lastTransportBreadcrumb: breadcrumb,
        _lastFatalKind: "retryable",
      });

      result.state.server.emit("fatal", "simulated fatal");

      expect(vi.mocked(logger.error)).toHaveBeenCalledWith(
        "CodexAppServer fatal",
        expect.objectContaining({ sessionId, error: "simulated fatal", breadcrumb }),
      );
      expect(events).toEqual([]);
    } finally {
      start.mockRestore();
    }
  });

  it("runtime eviction spares a session with a turn in flight (busy guard)", async () => {
    // The runtime owns idle eviction now and consults the adapter's isBusy
    // guard. A pending permission only ever exists mid-turn, so the converged
    // guard derives busyness from pendingTurnId: a turn in flight => not evicted.
    const runtime = (
      provider as unknown as {
        runtime: {
          sessions: Map<string, { state: { pendingTurnId: string | null }; lastUsedAt: number }>;
          evictIdle: () => Promise<void>;
        };
      }
    ).runtime;
    const entry = runtime.sessions.get(sessionId)!;
    entry.lastUsedAt = Date.now() - 60 * 60 * 1000; // 1 hour ago
    entry.state.pendingTurnId = "turn-1"; // a turn is in flight => busy

    await runtime.evictIdle();

    // Busy session must survive the sweep regardless of idle time.
    expect(runtime.sessions.has(sessionId)).toBe(true);

    // Once the turn settles (pendingTurnId cleared) the same idle session is evictable.
    entry.state.pendingTurnId = null;
    await runtime.evictIdle();
    expect(runtime.sessions.has(sessionId)).toBe(false);
  });

  it("drains pending permissions when sendMessage detects a permission mode swap", async () => {
    const resolved: Array<{ requestId: string; outcome: ApprovalOutcome }> = [];
    provider.on("approval_resolved", (p) => resolved.push(p as never));

    // Queue a pending permission on the existing workspace-write session.
    const pendingPromise = (provider as unknown as {
      handleApprovalRequest: (s: string, t: string, r: unknown) => Promise<unknown>;
    }).handleApprovalRequest(sessionId, threadId, {
      rpcId: 55,
      method: "item/commandExecution/requestApproval",
      params: { command: "x", cwd: "/" },
    });
    expect(provider.listPendingApprovals!(threadId)).toHaveLength(1);

    // Point the settings stub at a bogus cliPath so checkCodexVersion fails
    // fast and sendMessage exits before spawning a real child process. The
    // mode-swap drain executes before the version check, which is what we
    // want to observe.
    (provider as unknown as {
      settingsService: { get: () => Promise<unknown> };
    }).settingsService.get = async () => ({
      provider: { cli: { codex: "/totally/bogus/codex-path" } },
    });

    vi.useRealTimers();
    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId,
      workspaceId: "workspace-test",
      threadId,
      message: "hi",
      cwd: "/",
      model: "gpt-5",
      permissionMode: "full",
      approvalReviewMode: "manual",
      interactionMode: "build",
      providerOptions: {},
    });

    const response = await pendingPromise;
    expect(response).toEqual({ decision: "cancel" });
    expect(resolved).toHaveLength(1);
    expect(resolved[0].outcome).toEqual({ status: "cancelled", reason: "session_stopped" });
    expect(provider.listPendingApprovals!(threadId)).toHaveLength(0);
  });
});
