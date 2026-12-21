import type { CodexAppServerOptions, CodexApprovalRequest } from "../../private/codex/codex-app-server.js";
import { describe, it, expect, vi, beforeEach, afterEach, assert } from "vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

vi.mock("@mcode/shared", () => ({
  getMcodeDir: () => process.env.MCODE_DATA_DIR ?? ".",
  logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

const { checkCodexVersionMock, meetsMinVersionMock } = vi.hoisted(() => ({
  checkCodexVersionMock: vi.fn<() =>
    | { ok: true; version: string }
    | { ok: false; error: string }>(() => ({ ok: true, version: "0.40.0" })),
  meetsMinVersionMock: vi.fn(() => true),
}));

vi.mock("../../private/codex/codex-version.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../private/codex/codex-version.js")>(),
  checkCodexVersion: checkCodexVersionMock,
}));

vi.mock("../../version-policy.js", () => ({ meetsMinVersion: meetsMinVersionMock }));

const { sendTurnMock, startCompactionMock, readConfigMock, appServers, startError, startGate } = vi.hoisted(() => ({
  sendTurnMock: vi.fn().mockResolvedValue("turn-test-id"),
  startCompactionMock: vi.fn<() => Promise<string>>(),
  readConfigMock: vi.fn(),
  appServers: [] as Array<import("node:events").EventEmitter & {
    isAlive: boolean;
    outputPaused: boolean;
    resumeFailed: boolean;
    notify(notification: unknown): Promise<void>;
    options: CodexAppServerOptions;
    spawnedEnv?: Record<string, string>;
  }>,
  startError: { current: null as Error | null },
  startGate: { current: null as Promise<void> | null },
}));

vi.mock("../../private/codex/codex-app-server.js", async () => {
  const { EventEmitter } = await import("node:events");
  class MockCodexAppServer extends EventEmitter {
    readonly lastFatalKind = "fatal";
    private projection: ((notification: unknown) => Promise<void>) | undefined;
    setNotificationProjection(handler: (notification: unknown) => Promise<void>): void { this.projection = handler; }
    async waitForNotifications(): Promise<void> {}
    async notify(notification: unknown): Promise<void> {
      await this.projection?.(notification);
      this.emit("notification", notification);
    }
    isAlive = true;
    threadId = "sdk-thread-1";
    resumeFailed = false;
    options: CodexAppServerOptions;
    constructor(options: CodexAppServerOptions) {
      super();
      this.options = options;
      appServers.push(this);
    }
    spawnedEnv?: Record<string, string>;
    async start(): Promise<void> {
      const getSpawnEnv = (this.options as { getSpawnEnv?: () => Record<string, string> }).getSpawnEnv;
      const env = getSpawnEnv?.();
      this.spawnedEnv = env ? { ...env } : undefined;
      await startGate.current;
      if (startError.current) {
        this.isAlive = false;
        throw startError.current;
      }
    }
    async readConfig(cwd: string): Promise<unknown> {
      return readConfigMock(cwd);
    }
    async sendTurn(input: unknown, turnOptions: unknown): Promise<string> {
      return sendTurnMock(input, turnOptions);
    }
    async startCompaction(): Promise<string> {
      return startCompactionMock();
    }
    outputPaused = false;
    pauseOutput(): void { this.outputPaused = true; }
    resumeOutput(): void { this.outputPaused = false; }
    releaseOutput(): void { this.outputPaused = false; }
    async interruptTurn(): Promise<void> {}
    async interruptTurnAndDrain(turnId: string): Promise<void> {
      await this.notify({
        method: "turn/completed",
        params: {
          threadId: this.threadId,
          turn: { id: turnId, status: "interrupted" },
        },
      });
    }
    async kill(): Promise<void> {
      this.isAlive = false;
    }
  }
  return { CodexAppServer: MockCodexAppServer };
});

import { BrowserAutomationSessionLease, CodexProvider, mcodeAttachment, stubEnvService } from "./codex-provider-test-fixture.js";
import { AgentEventSchema, AgentEventType } from "@mcode/contracts/events/agent-event";
import { ProviderRuntimeEventSchema, providerRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";
import type { ApprovalRequestEnvelope } from "@mcode/contracts/models/approval";
import type { ProviderFileMutationStart, ProviderTurnDiffUpdate, TurnRequest } from "@mcode/contracts/providers/interfaces";
import type { ProviderRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";
import type { ProviderEventBatch, ProviderEventSinkPort, ProviderEventSubmissionReceipt, ProviderMcodeAttachRequest, ProviderMcodeAttachment } from "../../host-ports.js";
import { buildMcodeInstructionSections, NO_MCODE_TOOLKITS } from "@mcode/thread-orchestration";

const schemaValidExecutionId = "00000000-0000-4000-8000-000000000001";
const acceptedEventReceipt: ProviderEventSubmissionReceipt = {
  commit: {
    outcome: "committed", conversationRevision: 1, rosterRevision: 1,
    acceptedThrough: 1, durableThrough: 1, eventCount: 1,
  },
  delivery: { ingress: "queued" },
};

function submittedRuntimeEvents(batches: readonly ProviderEventBatch[]): ProviderRuntimeEvent[] {
  return batches.flatMap((batch) => batch.events.flatMap((draft) => {
    if (draft.payload.type !== "item.recorded" || draft.payload.item.payload.projection !== "providerRuntimeEvent") return [];
    return [ProviderRuntimeEventSchema().parse(draft.payload.item.payload.runtimeEvent)];
  }));
}

/** Settles the startup wait the way a connected Codex app-server does. */
async function emitMcpStartup(server: (typeof appServers)[number], name: string, status: string): Promise<void> {
  await server.notify({
    method: "mcpServer/startupStatus/updated",
    params: { threadId: "sdk-thread-1", name, status },
  });
}

function configuredLease(): BrowserAutomationSessionLease {
  const lease = new BrowserAutomationSessionLease();
  lease.configure({ worktreeIdentity: "worktree-test" });
  return lease;
}

function makeProvider(
  catalogService: {
    currentSkills: (cwd?: string) => unknown[];
    listModels: () => Promise<[]>;
    currentPrompts: () => unknown[];
    refreshCustomPrompts: () => Promise<{ prompts: unknown[] }>;
    refresh: (cwd?: string) => Promise<{ skills: unknown[] }>;
    onSkillsChanged: (handler: () => void) => () => void;
    shutdown: () => Promise<void>;
  } = {
    currentSkills: vi.fn(() => []),
    listModels: vi.fn(async () => []),
    currentPrompts: vi.fn(() => []),
    refreshCustomPrompts: vi.fn(async () => ({ prompts: [] })),
    refresh: vi.fn(async () => ({ skills: [] })),
    onSkillsChanged: vi.fn(() => () => undefined),
    shutdown: vi.fn(async () => undefined),
  },
  browserAutomationLease = new BrowserAutomationSessionLease(),
  mcode: {
    attach?: (request: ProviderMcodeAttachRequest) => Promise<ProviderMcodeAttachment | null>;
    close?: (sessionId: string) => Promise<void>;
  } = {},
  eventSink?: ProviderEventSinkPort,
): CodexProvider {
  return new CodexProvider(
    { get: async () => ({ provider: { cli: { codex: "codex" } } }) } as never,
    stubEnvService() as never,
    { persistGeneratedImageFromPath: vi.fn() } as never,
    catalogService as never,
    browserAutomationLease,
    mcode,
    eventSink,
  );
}

/**
 * Regression: the first turn on a new Codex session must reach `turn/start`.
 * SessionRuntime registers pool state after `spawn` resolves; scheduling the
 * first turn on queueMicrotask ran before that and skipped runTurn entirely.
 */
describe("CodexProvider first turn on new session", () => {
  it.each([
    { permissionMode: "supervised", approvalReviewMode: "manual", sandbox: "read-only", approvalPolicy: "untrusted" },
    { permissionMode: "supervised", approvalReviewMode: "automatic", sandbox: "workspace-write", approvalPolicy: "on-request" },
    { permissionMode: "auto", approvalReviewMode: "manual", sandbox: "workspace-write", approvalPolicy: "on-request" },
    { permissionMode: "full", approvalReviewMode: "manual", sandbox: "danger-full-access", approvalPolicy: "never" },
  ] satisfies Array<{
    permissionMode: TurnRequest<"codex">["permissionMode"];
    approvalReviewMode: "manual" | "automatic";
    sandbox: string;
    approvalPolicy: string;
  }>)("starts $permissionMode/$approvalReviewMode with the intended native permissions", async ({ permissionMode, approvalReviewMode, sandbox, approvalPolicy }) => {
    const provider = makeProvider();
    try {
      await provider.sendTurn({
        turnId: "access-turn", turnExecutionId: schemaValidExecutionId, sessionId, workspaceId: "workspace-test",
        threadId, message: "hello", cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
        providerOptions: {}, permissionMode, approvalReviewMode,
      });
      await vi.waitFor(() => expect(sendTurnMock.mock.calls.length).toBe(1));
      expect(appServers[0]?.options).toMatchObject({ sandbox, approvalPolicy });
    } finally {
      await provider.shutdown();
    }
  });

  it("records command execution from approval when completion beats the response write acknowledgement", async () => {
    const batches: ProviderEventBatch[] = [];
    const provider = makeProvider(undefined, undefined, undefined, {
      submit: async (batch) => { batches.push(batch); return acceptedEventReceipt; },
    });
    try {
      await provider.sendTurn({
        turnId: "access-turn", turnExecutionId: schemaValidExecutionId, sessionId, workspaceId: "workspace-test",
        threadId, message: "hello", cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
        providerOptions: {}, permissionMode: "supervised", approvalReviewMode: "manual",
      });
      await vi.waitFor(() => expect(sendTurnMock.mock.calls.length).toBe(1));
      const server = appServers[0];
      assert(server);
      const handler = server.options.approvalHandler;
      assert(handler);
      const scope = { threadId: "sdk-thread-1", turnId: "turn-test-id" };
      const item = { type: "commandExecution", id: "command-1", command: "echo approved" };
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-30T12:00:00.000Z"));
      await server.notify({ method: "item/started", params: { ...scope, item: { ...item, status: "inProgress" } } });
      const request: CodexApprovalRequest = {
        rpcId: 15, method: "item/commandExecution/requestApproval",
        params: { ...scope, itemId: item.id, command: item.command, cwd: process.cwd() },
      };
      const response = handler(request);
      const [approval] = provider.listPendingApprovals(threadId);
      assert(approval);

      vi.setSystemTime(new Date("2026-10-30T12:00:46.000Z"));
      const delivery = provider.resolveApproval(approval.requestId, { choiceId: "allow" });
      expect(await response).toEqual({ decision: "accept" });
      vi.setSystemTime(new Date("2026-10-30T12:00:46.250Z"));
      await server.notify({
        method: "item/completed", params: { ...scope, item: { ...item, status: "completed", exitCode: 0, aggregatedOutput: "approved\n" } },
      });
      request.responseWritten?.(true);
      expect(await delivery).toEqual({ status: "resolved" });
      await provider.flushCanonicalEvents();

      const commandTiming = batches.flatMap((batch) => submittedRuntimeEvents([batch]).flatMap(({ event }) => {
        if (event.type === AgentEventType.ToolResult && event.toolCallId === item.id) {
          return [{ type: event.type, at: batch.events[0]?.providerTimestamp }];
        }
        if (event.type === AgentEventType.ToolUse && event.toolCallId === item.id && event.status === "running" && !event.phase) {
          return [{ type: event.type, at: batch.events[0]?.providerTimestamp }];
        }
        return [];
      }));
      expect(commandTiming).toEqual([
        { type: "toolUse", at: "2026-10-30T12:00:46.000Z" },
        { type: "toolResult", at: "2026-10-30T12:00:46.250Z" },
      ]);
    } finally {
      vi.useRealTimers();
      await provider.shutdown();
    }
  });

  it("publishes no command events when approval is retried after a failed response write", async () => {
    const provider = makeProvider();
    const events: ProviderRuntimeEvent[] = [];
    provider.observeCanonicalEvents(event => events.push(event));
    try {
      await provider.sendTurn({
        turnId: "access-turn", turnExecutionId: schemaValidExecutionId, sessionId, workspaceId: "workspace-test",
        threadId, message: "hello", cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
        providerOptions: {}, permissionMode: "supervised", approvalReviewMode: "manual",
      });
      await vi.waitFor(() => expect(sendTurnMock.mock.calls.length).toBe(1));
      const server = appServers[0];
      assert(server?.options.approvalHandler);
      const scope = { threadId: "sdk-thread-1", turnId: "turn-test-id" };
      const item = { type: "commandExecution", id: "command-1", command: "echo approved", status: "inProgress" };
      await server.notify({ method: "item/started", params: { ...scope, item } });
      const request: CodexApprovalRequest = {
        rpcId: 15, method: "item/commandExecution/requestApproval",
        params: { ...scope, itemId: item.id, command: item.command, cwd: process.cwd() },
      };
      const response = server.options.approvalHandler(request);
      const [approval] = provider.listPendingApprovals(threadId);
      assert(approval);

      const delivery = provider.resolveApproval(approval.requestId, { choiceId: "allow" });
      expect(await response).toEqual({ decision: "accept" });
      assert(request.responseWritten);
      request.responseWritten(false);
      expect(await delivery).toMatchObject({ status: "failed" });
      await provider.flushCanonicalEvents();
      const eventsBeforeRetry = events.length;

      const retry = await provider.resolveApproval(approval.requestId, { choiceId: "allow" });
      expect(retry).toMatchObject({ status: "failed" });
      await provider.flushCanonicalEvents();
      const retryCommandEvents = events.slice(eventsBeforeRetry).map(({ event }) => event)
        .filter(event => (event.type === AgentEventType.ToolUse || event.type === AgentEventType.ToolResult) && event.toolCallId === item.id);
      expect(retryCommandEvents).toEqual([]);
    } finally {
      await provider.shutdown();
    }
  });

  it.each([
    { choiceId: "allow", decision: "accept" },
    { choiceId: "deny", decision: "decline" },
  ])("updates Ask me command rows through the canonical UI path and returns $decision", async ({ choiceId, decision }) => {
    const provider = makeProvider();
    const approvals: ApprovalRequestEnvelope[] = [];
    const events: ProviderRuntimeEvent[] = [];
    provider.on("approval_request", request => approvals.push(request));
    provider.observeCanonicalEvents(event => events.push(event));
    try {
      await provider.sendTurn({
        turnId: "access-turn", turnExecutionId: schemaValidExecutionId, sessionId, workspaceId: "workspace-test",
        threadId, message: "edit", cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
        providerOptions: {}, permissionMode: "supervised", approvalReviewMode: "manual",
      });
      await vi.waitFor(() => expect(sendTurnMock.mock.calls.length).toBe(1));
      const server = appServers[0];
      assert(server);
      const handler = server.options.approvalHandler;
      assert(handler);
      const nativeScope = { threadId: "sdk-thread-1", turnId: "turn-test-id" };
      const command = { type: "commandExecution", id: "command-1", command: "echo approved" };
      const notifyCommand = async (method: string, item: Record<string, unknown>) => {
        await server.notify({ method, params: { ...nativeScope, item } });
      };
      const commandEvents = () => events.map(({ event }) => event)
        .filter(event => event.type === AgentEventType.ToolUse || event.type === AgentEventType.ToolResult);

      await notifyCommand("item/started", { ...command, status: "inProgress" });
      await provider.flushCanonicalEvents();
      expect(commandEvents()).toMatchObject([{ type: "toolUse", toolCallId: "command-1" }]);

      const unmatched: CodexApprovalRequest = {
        rpcId: 14, method: "item/commandExecution/requestApproval",
        params: { ...nativeScope, itemId: "network-approval-1", command: command.command, cwd: process.cwd() },
      };
      const unmatchedResponse = handler(unmatched);
      const unmatchedApproval = approvals.shift();
      assert(unmatchedApproval);
      const unmatchedDelivery = provider.resolveApproval(unmatchedApproval.requestId, { choiceId: "deny" });
      expect(await unmatchedResponse).toEqual({ decision: "decline" });
      unmatched.responseWritten?.(true);
      expect(await unmatchedDelivery).toEqual({ status: "resolved" });
      await provider.flushCanonicalEvents();
      expect(commandEvents()).toHaveLength(1);

      const request: CodexApprovalRequest = {
        rpcId: 15, method: "item/commandExecution/requestApproval",
        params: { ...nativeScope, itemId: command.id, command: command.command, cwd: process.cwd() },
      };
      const response = handler(request);
      expect(approvals).toHaveLength(1);
      const approval = approvals[0];
      assert(approval);
      expect(approval.body.subject).toMatchObject({ kind: "command", command: "echo approved" });
      await provider.flushCanonicalEvents();
      expect(commandEvents().slice(1)).toMatchObject([
        { type: "toolUse", toolCallId: "command-1", status: "running", phase: "waiting" },
      ]);
      const delivery = provider.resolveApproval(approval.requestId, { choiceId });
      expect(await response).toEqual({ decision });
      request.responseWritten?.(true);
      expect(await delivery).toEqual({ status: "resolved" });
      expect(provider.listPendingApprovals(threadId)).toEqual([]);
      await provider.flushCanonicalEvents();
      if (choiceId === "allow") {
        expect(commandEvents().slice(2)).toMatchObject([{ type: "toolUse", toolCallId: "command-1", status: "running" }]);
        expect(commandEvents().at(-1)).not.toHaveProperty("phase");
        await notifyCommand("item/completed", { ...command, status: "completed", exitCode: 0, aggregatedOutput: "approved\n" });
        await provider.flushCanonicalEvents();
        expect(commandEvents().slice(3)).toMatchObject([{ type: "toolResult", toolCallId: "command-1", isError: false, output: "approved\n" }]);
      } else {
        expect(commandEvents().slice(2)).toMatchObject([{ type: "toolResult", toolCallId: "command-1", denied: true, isError: false }]);
        await notifyCommand("item/started", { ...command, status: "inProgress" });
        await notifyCommand("item/completed", { ...command, status: "failed", exitCode: 1 });
        await provider.flushCanonicalEvents();
        expect(commandEvents()).toHaveLength(3);
      }
    } finally {
      await provider.shutdown();
    }
  });

  it.each([
    [{ fastMode: true }, { serviceTier: "priority" }],
    [{ fastMode: false }, {}],
    [{}, {}],
  ])("sends the priority tier only when the turn asks for Fast: %j", async (providerOptions, tier) => {
    const provider = makeProvider();
    await provider.sendTurn({
      turnId: "fast-turn", turnExecutionId: schemaValidExecutionId, sessionId, workspaceId: "workspace-test",
      threadId, message: "hello", cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
      providerOptions, permissionMode: "supervised",
    });
    await vi.waitFor(() => expect(sendTurnMock.mock.calls.length).toBe(1));
    const turnOptions = sendTurnMock.mock.calls[0]?.[1];
    expect(turnOptions).toMatchObject(tier);
    if (!("serviceTier" in tier)) expect(turnOptions).not.toHaveProperty("serviceTier");
    await provider.shutdown();
  });

  it.each([true, false])("reports actual Fast tier: %s", async (fastMode) => {
    const provider = makeProvider();
    const events: ProviderRuntimeEvent[] = [];
    provider.observeCanonicalEvents(event => events.push(event));
    await provider.sendTurn({
      turnId: "fast-status", turnExecutionId: schemaValidExecutionId, sessionId, workspaceId: "workspace-test",
      threadId, message: "hello", cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
      providerOptions: { fastMode }, permissionMode: "supervised",
    });
    await vi.waitFor(() => expect(events.filter(({ event }) => event.type === "fastModeStatus").map(({ event }) => event)).toEqual([
      { type: "fastModeStatus", threadId, turnExecutionId: schemaValidExecutionId, status: { modelId: "gpt-5.4", state: fastMode ? "on" : "off" } },
    ]));
    await provider.shutdown();
  });

  it.each([false, true])("enriches a file approval from native changes arriving late: %s", async (late) => {
    const provider = makeProvider();
    const emitted: ApprovalRequestEnvelope[] = [];
    provider.on("approval_request", (request) => emitted.push(request));
    await provider.sendTurn({
      turnId: "approval-turn", turnExecutionId: schemaValidExecutionId, sessionId, workspaceId: "workspace-test",
      threadId, message: "edit", cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
      providerOptions: {}, permissionMode: "supervised",
    });
    await vi.waitFor(() => expect(sendTurnMock.mock.calls.length).toBe(1));
    const server = appServers[0];
    assert(server?.options.approvalHandler);
    const changes = [{ path: "fixture.txt", kind: { type: "update" }, diff: "--- a/fixture.txt\n+++ b/fixture.txt\n@@ -1 +1 @@\n-old\n+new\n" }];
    const started = { jsonrpc: "2.0", method: "item/started", params: { threadId: "sdk-thread-1", turnId: "turn-test-id", item: { type: "fileChange", id: "edit-1", changes } } };
    if (!late) await server.notify(started);
    await provider.flushCanonicalEvents();
    const request: CodexApprovalRequest = { rpcId: 1, method: "item/fileChange/requestApproval", params: { threadId: "sdk-thread-1", itemId: "edit-1" } };
    const native = server.options.approvalHandler(request);
    const initial = emitted[0];
    assert(initial);
    if (late) await server.notify({ jsonrpc: "2.0", method: "item/fileChange/patchUpdated", params: { threadId: "sdk-thread-1", turnId: "turn-test-id", itemId: "edit-1", changes } });
    await provider.flushCanonicalEvents();
    const pending = provider.listPendingApprovals();
    expect(pending).toEqual([emitted.at(-1)]);
    expect(emitted.map(({ requestId }) => requestId)).toEqual(late ? [initial.requestId, initial.requestId] : [initial.requestId]);
    expect(pending[0]?.body).toMatchObject({ subject: { kind: "file_edit", files: [{
      path: "fixture.txt", change: "edited", additions: 1, deletions: 1,
      patch: "--- a/fixture.txt\n+++ b/fixture.txt\n@@ -1 +1 @@\n-old\n+new\n",
    }] } });
    const result = provider.resolveApproval(initial.requestId, { choiceId: "deny" });
    expect(await native).toEqual({ decision: "decline" });
    request.responseWritten?.(true);
    expect(await result).toEqual({ status: "resolved" });
    await server.notify(started);
    await provider.flushCanonicalEvents();
    expect(provider.listPendingApprovals()).toEqual([]);
    expect(emitted).toHaveLength(late ? 2 : 1);
    await provider.shutdown();
  });

  it.each([false, true])("orders one cancellation receipt before stop (failed deny: %s)", async (failedDeny) => {
    const batches: ProviderEventBatch[] = [];
    const provider = makeProvider(undefined, undefined, undefined, { submit: async (batch) => { batches.push(batch); return acceptedEventReceipt; } });
    await provider.sendTurn({
      turnId: "approval-turn", turnExecutionId: schemaValidExecutionId, sessionId, workspaceId: "workspace-test",
      threadId, message: "lint", cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
      providerOptions: {}, permissionMode: "supervised",
    });
    const handler = appServers[0]?.options.approvalHandler;
    assert(handler);
    const request: CodexApprovalRequest = { rpcId: 1, method: "item/commandExecution/requestApproval", params: { command: "bun run lint", itemId: "tool-1" } };
    const native = handler(request);
    const [pending] = provider.listPendingApprovals();
    assert(pending);
    if (failedDeny) {
      const response = provider.resolveApproval(pending.requestId, { autoDeny: "unreadable" });
      await native;
      request.responseWritten?.(false);
      expect(await response).toMatchObject({ status: "failed" });
    }
    await provider.stopSession(sessionId);
    await native;
    await vi.waitFor(() => expect(submittedRuntimeEvents(batches).filter(({ event }) => event.type === "approvalDecided").map(({ event }) => event)).toEqual([{
      type: "approvalDecided", threadId, requestId: pending.requestId, turnExecutionId: schemaValidExecutionId,
      kind: failedDeny ? "tool" : "command", subjectLabel: failedDeny ? "Mcode couldn't read this request" : "bun run lint",
      outcome: { status: "cancelled", reason: failedDeny ? "unanswerable" : "session_stopped" },
      ...(failedDeny ? {} : { toolCallId: "tool-1", origin: { kind: "agent" } }),
    }]));
    await provider.shutdown();
  });

  const threadId = "first-turn-thread";
  const sessionId = `mcode-${threadId}`;

  beforeEach(() => {
    sendTurnMock.mockClear();
    startCompactionMock.mockReset();
    checkCodexVersionMock.mockClear();
    meetsMinVersionMock.mockClear();
    appServers.length = 0;
    startError.current = null;
    startGate.current = null;
    readConfigMock.mockReset();
    readConfigMock.mockResolvedValue({
      config: { mcp_servers: { mcode: {} } },
    });
  });

  afterEach(() => {
    for (const server of appServers) server.emit("fatal", "test cleanup");
  });

  it("pauses the thread's app-server output while saving falls behind and keeps every streamed delta", async () => {
    const batches: ProviderEventBatch[] = [];
    let saveSlowly = true;
    const waiting: Array<() => void> = [];
    const provider = makeProvider(undefined, undefined, undefined, { submit: async (batch) => {
      batches.push(batch);
      if (saveSlowly) await new Promise<void>((resolve) => { waiting.push(resolve); });
      return acceptedEventReceipt;
    } });
    await provider.sendTurn({
      turnId: "stream-turn", turnExecutionId: schemaValidExecutionId, sessionId, workspaceId: "workspace-test",
      threadId, message: "write", cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
      providerOptions: {}, permissionMode: "full",
    });
    await vi.waitFor(() => expect(sendTurnMock.mock.calls.length).toBe(1));
    const server = appServers[0]!;
    const deltas = 1_500;
    for (let index = 0; index < deltas; index++) {
      await server.notify({ method: "item/agentMessage/delta",
        params: { threadId: "sdk-thread-1", turnId: "turn-test-id", itemId: "answer", delta: `${index} ` } });
    }
    expect(server.outputPaused).toBe(true);

    saveSlowly = false;
    for (const release of waiting.splice(0)) release();
    await vi.waitFor(() => expect(server.outputPaused).toBe(false));
    await provider.waitForCanonicalTurnEvents({ threadId, turnId: "stream-turn", executionId: schemaValidExecutionId, deliveryAttempt: 1 });
    const streamed = submittedRuntimeEvents(batches).flatMap(({ event }) => event.type === "textDelta" ? [event.delta] : []);
    expect(streamed).toEqual(Array.from({ length: deltas }, (_, index) => `${index} `));
    await provider.shutdown();
  });

  it("starts a new app-server paused while the thread's saving is behind, and resumes it before it registers", async () => {
    let saveSlowly = true;
    const waiting: Array<() => void> = [];
    const provider = makeProvider(undefined, undefined, undefined, { submit: async () => {
      if (saveSlowly) await new Promise<void>((resolve) => { waiting.push(resolve); });
      return acceptedEventReceipt;
    } });
    // A backlog left by an earlier app-server for this thread, still saving when the next one starts.
    const publisher = (provider as unknown as { canonicalEventPublisher: {
      publish: (routing: { threadId: string; turnId: string; executionId: string; deliveryAttempt: number }, event: ProviderRuntimeEvent) => void;
    } }).canonicalEventPublisher;
    const earlier = { threadId, turnId: "earlier-turn", executionId: "612520b0-7178-49f4-88b2-a9594d359f89", deliveryAttempt: 1 };
    for (let index = 0; index < 300; index++) {
      publisher.publish(earlier, providerRuntimeEvent({ type: AgentEventType.TextDelta, threadId,
        turnExecutionId: earlier.executionId, delta: `${index} ` }));
    }
    let finishStart!: () => void;
    startGate.current = new Promise<void>((resolve) => { finishStart = resolve; });

    const sent = provider.sendTurn({
      turnId: "next-turn", turnExecutionId: schemaValidExecutionId, sessionId, workspaceId: "workspace-test",
      threadId, message: "write", cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
      providerOptions: {}, permissionMode: "full",
    });
    await vi.waitFor(() => expect(appServers).toHaveLength(1));
    const replacement = appServers[0]!;
    expect(replacement.outputPaused).toBe(true);

    saveSlowly = false;
    for (const release of waiting.splice(0)) release();
    await vi.waitFor(() => expect(replacement.outputPaused).toBe(false));
    finishStart();
    await sent;
    await provider.shutdown();
  });

  it.each([true, false])("reports delivery only after the native approval write: %s", async (delivered) => {
    const provider = makeProvider();
    const resolved = vi.fn();
    provider.on("approval_resolved", resolved);
    await provider.sendTurn({
      turnId: "approval-turn", turnExecutionId: schemaValidExecutionId, sessionId, workspaceId: "workspace-test",
      threadId, message: "lint", cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
      providerOptions: {}, permissionMode: "supervised",
    });
    await vi.waitFor(() => expect(appServers.length).toBe(1));
    const handler = appServers[0]?.options.approvalHandler;
    assert(handler);
    const native: CodexApprovalRequest = {
      rpcId: 42, method: "item/commandExecution/requestApproval",
      params: { itemId: "tool-1", command: "bun run lint", cwd: "/fixture" },
    };
    const nativeResponse = handler(native);
    const pending = provider.listPendingApprovals(threadId);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.body).toMatchObject({ toolCallId: "tool-1", subject: { kind: "command", command: "bun run lint", cwd: "/fixture" } });
    const result = provider.resolveApproval(pending[0]!.requestId, { choiceId: "deny" });
    expect(await nativeResponse).toEqual({ decision: "decline" });
    expect(resolved.mock.calls).toEqual([]);
    assert(native.responseWritten);
    native.responseWritten(delivered);
    expect(await result).toEqual(delivered ? { status: "resolved" } : { status: "failed", message: "The answer did not reach Codex" });
    expect(resolved.mock.calls).toEqual(delivered ? [[{ requestId: pending[0]!.requestId, threadId, outcome: { status: "denied", choiceLabel: "Deny" } }]] : []);
    await provider.shutdown();
  });

  it("pushes complete native aggregates with dispatch identity and rejects foreign native turns", async () => {
    const provider = makeProvider();
    const updates: ProviderTurnDiffUpdate[] = [];
    const unsubscribe = provider.onTurnDiff((event) => updates.push(event));
    await provider.sendTurn({
      turnId: "mcode-turn", turnExecutionId: schemaValidExecutionId, deliveryAttempt: 2,
      sessionId, workspaceId: "workspace-test", threadId, message: "edit", cwd: process.cwd(),
      model: "gpt-5.4", interactionMode: "build", providerOptions: {}, permissionMode: "full",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const server = appServers[0]!;
    const notify = (turnId: string, diff: string) => server.notify({
      method: "turn/diff/updated", params: { threadId: "sdk-thread-1", turnId, diff },
    });
    await notify("foreign-turn", "ignored");
    await notify("turn-test-id", "first aggregate");
    await notify("turn-test-id", "replacement aggregate");
    await notify("turn-test-id", "");
    expect(updates).toEqual([
      { turnId: "mcode-turn", turnExecutionId: schemaValidExecutionId, deliveryAttempt: 2, revision: 1, state: "snapshot", nativeFidelity: "agent", patch: "first aggregate" },
      { turnId: "mcode-turn", turnExecutionId: schemaValidExecutionId, deliveryAttempt: 2, revision: 2, state: "snapshot", nativeFidelity: "agent", patch: "replacement aggregate" },
      { turnId: "mcode-turn", turnExecutionId: schemaValidExecutionId, deliveryAttempt: 2, revision: 3, state: "indeterminate-empty" },
    ]);
    unsubscribe();
    await notify("turn-test-id", "unsubscribed");
    expect(updates).toHaveLength(3);
    provider.shutdown();
  });

  it("rejects a failed attempt's stale native diff after a retry starts", async () => {
    const provider = makeProvider();
    const updates: ProviderTurnDiffUpdate[] = [];
    const unsubscribe = provider.onTurnDiff((event) => updates.push(event));
    sendTurnMock.mockResolvedValueOnce("failed-native-turn").mockResolvedValueOnce("retry-native-turn");
    const request = {
      turnId: "mcode-turn",
      turnExecutionId: schemaValidExecutionId,
      deliveryAttempt: 1,
      sessionId,
      workspaceId: "workspace-test",
      threadId,
      message: "edit",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build" as const,
      providerOptions: {},
      permissionMode: "supervised" as const,
      approvalReviewMode: "automatic" as const,
    };

    await provider.sendTurn(request);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const failedServer = appServers[0]!;
    await provider.discardSession(sessionId);

    await provider.sendTurn({ ...request, deliveryAttempt: 2, resumeFrom: undefined });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const retryServer = appServers[1]!;
    const notify = (server: (typeof appServers)[number], turnId: string, diff: string) => server.notify({
      method: "turn/diff/updated",
      params: { threadId: "sdk-thread-1", turnId, diff },
    });
    await notify(failedServer, "failed-native-turn", "stale aggregate");
    await notify(retryServer, "retry-native-turn", "retry aggregate");

    expect(updates).toEqual([
      { turnId: "mcode-turn", turnExecutionId: schemaValidExecutionId, deliveryAttempt: 2, revision: 1, state: "snapshot", nativeFidelity: "agent", patch: "retry aggregate" },
    ]);
    unsubscribe();
    provider.shutdown();
  });

  it("keeps repeated public item IDs on their native attempts and rejects old server callbacks", async () => {
    const provider = makeProvider();
    const events: ProviderRuntimeEvent[] = [];
    const mutations: ProviderFileMutationStart[] = [];
    provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));
    provider.on("file_mutation_start", (event: ProviderFileMutationStart) => mutations.push(event));
    sendTurnMock.mockResolvedValueOnce("native-attempt-1").mockResolvedValueOnce("native-attempt-2");
    const request = {
      turnId: "mcode-turn", turnExecutionId: schemaValidExecutionId, deliveryAttempt: 1,
      sessionId, workspaceId: "workspace-test", threadId, message: "edit", cwd: process.cwd(),
      model: "gpt-5.4", interactionMode: "build" as const, providerOptions: {},
      permissionMode: "supervised" as const, approvalReviewMode: "automatic" as const,
    };
    const notifyTool = (server: (typeof appServers)[number], turnId: string) => server.notify({
      method: "item/started",
      params: {
        threadId: "sdk-thread-1", turnId,
        item: { type: "fileChange", id: "same-native-item", changes: [{ path: "tracked.txt", kind: "edit" }] },
      },
    });
    const notifyUnknownChild = (server: (typeof appServers)[number]) => server.notify({
      method: "item/started",
      params: {
        threadId: "unknown-child",
        item: { type: "fileChange", id: "unbound-child-edit", changes: [{ path: "child.txt", kind: "edit" }] },
      },
    });

    await provider.sendTurn(request);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const firstServer = appServers[0]!;
    await notifyTool(firstServer, "native-attempt-1");
    await notifyUnknownChild(firstServer);
    await provider.discardSession(sessionId);

    await provider.sendTurn({ ...request, deliveryAttempt: 2, resumeFrom: undefined });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const retryServer = appServers[1]!;
    await notifyTool(firstServer, "native-attempt-1");
    await notifyUnknownChild(firstServer);
    await notifyTool(retryServer, "native-attempt-2");
    await notifyUnknownChild(retryServer);
    await retryServer.notify({
      method: "turn/completed",
      params: { threadId: "sdk-thread-1", turn: { id: "native-attempt-2", status: "completed", usage: {} } },
    });
    await provider.flushCanonicalEvents();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(events.filter((event) => event.event.type === AgentEventType.ToolUse
      && event.event.toolCallId === "same-native-item").map((event) => event.deliveryAttempt)).toEqual([1, 2]);
    expect(mutations.filter((event) => event.toolCallId === "unbound-child-edit")
      .map((event) => event.deliveryAttempt)).toEqual([undefined, undefined]);
    expect(events.find((event) => event.event.type === AgentEventType.Ended
      && event.event.turnExecutionId === schemaValidExecutionId && event.deliveryAttempt === 2)).toBeDefined();
    await provider.shutdown();
  });

  it("passes one mcode server and a child-only bearer token", async () => {
    const lease = configuredLease();
    const inheritedToken = process.env.MCODE_MCP_TOKEN;
    const stage = vi.spyOn(lease, "stage");
    const attach = vi.fn().mockResolvedValue(mcodeAttachment());
    const provider = makeProvider(undefined, lease, { attach });

    const send = provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId,
      workspaceId: "workspace-test",
      threadId,
      message: "inspect the page",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "supervised",
      resumeFrom: "native-thread-to-resume",
    });
    await vi.waitFor(() => expect(appServers.at(-1)).toBeDefined());
    await emitMcpStartup(appServers.at(-1)!, "mcode", "ready");
    await send;

    const server = appServers.at(-1)!;
    expect(server.options.configOverrides).toEqual([
      'mcp_servers.mcode.url="http://127.0.0.1:19400/mcp/mcode"',
      'mcp_servers.mcode.bearer_token_env_var="MCODE_MCP_TOKEN"',
      'plugins."browser@openai-bundled".enabled=false',
    ]);
    expect(server.options.instructionSections?.map((section) => section.key)).toEqual([
      "mcode_identity", "mcode_provider_subagents", "mcode_thread_control", "mcode_pull_requests", "mcode_browser", "mcode_visuals", "mcode_repository_search",
    ]);
    expect(server.options.instructionSections).toEqual(buildMcodeInstructionSections({ toolkits: mcodeAttachment().toolkits }));
    expect(server.spawnedEnv?.MCODE_MCP_TOKEN).toBe("session-token-fixture");
    expect(server.spawnedEnv).not.toHaveProperty("MCODE_BROWSER_MCP_TOKEN");
    expect(JSON.stringify(server.options.configOverrides)).not.toContain("session-token-fixture");
    expect(process.env.MCODE_MCP_TOKEN).toBe(inheritedToken);
    // The mcode server finds a Browser lease only under the session id it was staged with.
    expect(attach).toHaveBeenCalledExactlyOnceWith({ providerId: "codex", sessionId, threadId, threadControl: true });
    expect(stage.mock.calls[0]?.[0]).toMatchObject({ mcodeSessionId: sessionId, providerSessionId: "native-thread-to-resume" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await provider.stopSession(sessionId);
    expect(lease.credentials.size()).toBe(1);
    await provider.discardSession(sessionId);
    expect(lease.credentials.size()).toBe(0);
  });

  it.each([
    ["thread control only", { browser: false, threadControl: true, visuals: true }, { thread: true, browser: false, plugin: false }],
    ["Browser only", { browser: true, threadControl: false, visuals: false }, { thread: false, browser: true, plugin: true }],
    ["neither toolkit listed", { browser: false, threadControl: false, visuals: false }, { thread: false, browser: false, plugin: false }],
  ])("grants instructions and the Browser plugin switch from the listed toolkits: %s", async (_name, toolkits, expected) => {
    const lease = configuredLease();
    const provider = makeProvider(undefined, lease, { attach: vi.fn().mockResolvedValue(mcodeAttachment(toolkits)) });

    const send = provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId,
      workspaceId: "workspace-test",
      threadId,
      message: "inspect the page",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "supervised",
    });
    await vi.waitFor(() => expect(appServers.at(-1)).toBeDefined());
    await emitMcpStartup(appServers.at(-1)!, "mcode", "ready");
    await send;

    const server = appServers.at(-1)!;
    expect(server.options.instructionSections).toEqual(buildMcodeInstructionSections({ toolkits }));
    expect(server.options.configOverrides?.includes('plugins."browser@openai-bundled".enabled=false')).toBe(expected.plugin);
    // A Browser grant the server does not list would sit unused until it expires.
    expect(lease.status().active).toBe(expected.browser ? 1 : 0);
    await provider.stopSession(sessionId);
  });

  it("attaches the Delegation toolkit whatever the user's wording, without a Browser grant", async () => {
    const attach = vi.fn().mockResolvedValue(mcodeAttachment({ browser: false, threadControl: true, visuals: true }));
    const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), { attach });

    const send = provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId,
      workspaceId: "workspace-test",
      threadId,
      message: "Farm this out to Claude",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "supervised",
    });
    await vi.waitFor(() => expect(appServers.at(-1)).toBeDefined());
    await emitMcpStartup(appServers.at(-1)!, "mcode", "ready");
    await send;

    expect(attach).toHaveBeenCalledExactlyOnceWith({ providerId: "codex", sessionId, threadId, threadControl: true });
    await provider.stopSession(sessionId);
  });

  it("settles startup only on the mcode server's status", async () => {
    const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), {
      attach: vi.fn().mockResolvedValue(mcodeAttachment({ browser: false, threadControl: true, visuals: true })),
    });
    let settled = false;

    const send = provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId,
      workspaceId: "workspace-test",
      threadId,
      message: "inspect the page",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "supervised",
    }).then(() => { settled = true; });
    await vi.waitFor(() => expect(appServers.at(-1)).toBeDefined());
    const server = appServers.at(-1)!;
    await emitMcpStartup(server, "mcode_internal_thread_control", "failed");
    await emitMcpStartup(server, "other-server", "ready");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    await emitMcpStartup(server, "mcode", "ready");
    await send;
    expect(settled).toBe(true);
    await provider.stopSession(sessionId);
  });

  it("does not disable the bundled Browser plugin without a Browser v2 grant", async () => {
    const provider = makeProvider();

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId: "mcode-without-browser-grant",
      workspaceId: "workspace-test",
      threadId: "without-browser-grant",
      message: "continue without Browser",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "supervised",
    });

    const server = appServers.at(-1)!;
    expect(server.options.configOverrides).not.toContain(
      'plugins."browser@openai-bundled".enabled=false',
    );
    await provider.stopSession("mcode-without-browser-grant");
  });

  it.each(["gpt-5.4", "gpt-6.1-sol"])("routes an explicit child brief with native model %s", async (model) => {
    const provider = makeProvider();
    const childBrief = "Spawn one nested child and return NESTED_DONE exactly.";

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "25491fe6-4286-4aa0-8eeb-9e8fafba0942",
      sessionId: "mcode-child-routing",
      workspaceId: "workspace-test",
      threadId: "child-routing",
      message: childBrief,
      cwd: process.cwd(),
      model,
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "supervised",
    });

    const server = appServers.at(-1)!;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(server.options.instructionSections).toEqual(buildMcodeInstructionSections({ toolkits: NO_MCODE_TOOLKITS }));
    expect(sendTurnMock).toHaveBeenCalledWith(
      [{ type: "text", text: childBrief }],
      { model, approvalsReviewer: "user" },
    );
    await provider.stopSession("mcode-child-routing");
  });

  it("tells Luna parents to choose the nested-capable Sol child model", async () => {
    const provider = makeProvider();

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "bd6bd311-81d7-476d-8d86-f5e80de4ca7a",
      sessionId: "mcode-nested-model-guidance",
      workspaceId: "workspace-test",
      threadId: "nested-model-guidance",
      message: "Spawn a child that must spawn one nested child.",
      cwd: process.cwd(),
      model: "gpt-5.6-luna",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "supervised",
    });

    const server = appServers.at(-1)!;
    expect(server.options.instructionSections).toEqual(buildMcodeInstructionSections({
      toolkits: NO_MCODE_TOOLKITS,
      nestedDelegationModel: "gpt-5.6-sol",
    }));
    await provider.stopSession("mcode-nested-model-guidance");
  });

  it("revokes a browser credential when app-server startup fails", async () => {
    const lease = new BrowserAutomationSessionLease();
    lease.configure({
      worktreeIdentity: "worktree-test",
    });
    startError.current = new Error("handshake failed");
    const close = vi.fn().mockResolvedValue(undefined);
    const provider = makeProvider(undefined, lease, { attach: vi.fn().mockResolvedValue(mcodeAttachment()), close });
    const events: ProviderRuntimeEvent[] = [];
    provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId: "mcode-browser-spawn-failure",
      workspaceId: "workspace-test",
      threadId: "browser-spawn-failure",
      message: "inspect the page",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "supervised",
    });

    expect(lease.credentials.size()).toBe(0);
    expect(close).toHaveBeenCalledWith("mcode-browser-spawn-failure");
    expect(appServers.at(-1)?.isAlive).toBe(false);
    expect(sendTurnMock).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(events.filter(({ event }) => event.type !== AgentEventType.System)).toEqual([
      { deliveryAttempt: 1,
        event: {
          type: AgentEventType.Error,
          threadId: "browser-spawn-failure",
          error: "handshake failed",
          failure: { kind: "fatal" },
          turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
        },
      },
      { deliveryAttempt: 1,
        event: {
          type: AgentEventType.Ended,
          threadId: "browser-spawn-failure",
          turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
        },
      },
    ]));
  });

  it("continues without Mcode tools and releases the Browser grant when the mcode attach fails", async () => {
    const submit = vi.fn<(batch: ProviderEventBatch) => Promise<ProviderEventSubmissionReceipt>>().mockResolvedValue(acceptedEventReceipt);
    const lease = new BrowserAutomationSessionLease();
    lease.configure({
      worktreeIdentity: "worktree-test",
    });
    const events: ProviderRuntimeEvent[] = [];
    const provider = makeProvider(undefined, lease, {
      attach: vi.fn().mockRejectedValue(new Error("MCP config failed")),
    }, { submit });
    provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: schemaValidExecutionId,
      sessionId: "mcode-browser-config-failure",
      workspaceId: "workspace-test",
      threadId: "browser-config-failure",
      message: "inspect the page",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "supervised",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(lease.status()).toEqual({ active: 0, pending: 0 });
    expect(sendTurnMock).toHaveBeenCalledWith(
      [{ type: "text", text: "inspect the page" }],
      { model: "gpt-5.4", approvalsReviewer: "user" },
    );
    expect(appServers.at(-1)?.isAlive).toBe(true);
    expect(appServers.at(-1)?.options.configOverrides).toEqual([]);
    expect(appServers.at(-1)?.options.instructionSections?.map((section) => section.key)).not.toContain("mcode_browser");
    const failure = submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch))
      .filter((runtimeEvent) => runtimeEvent.event.type === AgentEventType.McpServerStartupStatus);
    expect(failure).toHaveLength(1);
    expect(failure[0]?.event).toMatchObject({
      threadId: "browser-config-failure",
      providerId: "codex",
      serverThreadId: "sdk-thread-1",
      name: "mcode",
      status: "failed",
      error: "MCP config failed",
      turnExecutionId: schemaValidExecutionId,
    });
    expect(AgentEventSchema().parse(failure[0]?.event)).toEqual(failure[0]?.event);
    expect(events.some((runtimeEvent) => runtimeEvent.event.type === AgentEventType.Error)).toBe(false);
    expect(events.some((runtimeEvent) => runtimeEvent.event.type === AgentEventType.Ended)).toBe(false);
    await provider.stopSession("mcode-browser-config-failure");
  });

  it("releases the previous staged browser access for overlapping sends", async () => {
    const lease = new BrowserAutomationSessionLease();
    lease.configure({
      worktreeIdentity: "worktree-test",
    });
    const provider = makeProvider(undefined, lease);
    let rejectAcquire!: (error: Error) => void;
    const acquirePromise = new Promise<never>((_, reject) => {
      rejectAcquire = reject;
    });
    (provider as any).runtime.acquire = vi.fn(() => acquirePromise);
    const release = vi.spyOn(lease, "release");
    const request = {
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId: "mcode-overlapping-browser-stage",
      workspaceId: "workspace-test",
      threadId: "overlapping-browser-stage",
      message: "inspect the page",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build" as const,
      providerOptions: {},
      permissionMode: "supervised" as const,
    };

    const firstSend = provider.sendTurn(request);
    await vi.waitFor(() => expect(lease.status()).toEqual({ active: 0, pending: 1 }));
    const firstStage = (provider as any).pendingBrowserAccess.get(request.sessionId).stage.leaseId;

    const secondSend = provider.sendTurn({ ...request, message: "inspect again" });
    await vi.waitFor(() => expect(release).toHaveBeenCalledWith(firstStage));
    expect(lease.status()).toEqual({ active: 0, pending: 1 });
    expect((provider as any).pendingBrowserAccess.get(request.sessionId).stage.leaseId).not.toBe(firstStage);

    rejectAcquire(new Error("acquire failed"));
    await Promise.all([firstSend, secondSend]);
    expect(lease.status()).toEqual({ active: 0, pending: 0 });
  });

  it("releases staged browser access when stopped before runtime acquisition", async () => {
    const lease = new BrowserAutomationSessionLease();
    lease.configure({
      worktreeIdentity: "worktree-test",
    });
    const provider = makeProvider(undefined, lease);
    let rejectAcquire!: (error: Error) => void;
    const acquirePromise = new Promise<never>((_, reject) => {
      rejectAcquire = reject;
    });
    (provider as any).runtime.acquire = vi.fn(() => acquirePromise);

    const sessionId = "mcode-pending-stop";
    const sendPromise = provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId,
      workspaceId: "workspace-test",
      threadId: "pending-stop",
      message: "inspect the page",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "supervised",
    });

    await vi.waitFor(() => expect(lease.status()).toEqual({ active: 0, pending: 1 }));
    await provider.stopSession(sessionId);
    expect(lease.status()).toEqual({ active: 0, pending: 0 });

    rejectAcquire(new Error("stop requested"));
    await sendPromise;
  });

  it("cancels a turn waiting on teardown beyond ten seconds without poisoning its next turn", async () => {
    const provider = makeProvider();
    const events: ProviderRuntimeEvent[] = [];
    provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));
    const request: TurnRequest<"codex"> = { turnId: "seed-turn", turnExecutionId: "78c8ab30-6f8b-49b2-89fa-ba67e78fdded",
      sessionId: "mcode-teardown-cancel", workspaceId: "workspace-test", threadId: "teardown-cancel",
      message: "seed", cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build", providerOptions: {}, permissionMode: "full", approvalReviewMode: "manual" };
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    const closeOriginal = provider.close.bind(provider);
    const close = vi.spyOn(provider, "close").mockImplementationOnce(async (state) => { await closeGate; await closeOriginal(state); });
    try {
      await provider.sendTurn(request);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const teardown = provider.discardSession(request.sessionId);
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const cancelled = provider.sendTurn({ ...request, turnId: "cancelled-turn", turnExecutionId: "8a5b4476-45ba-40f0-8c76-92669d6e04da", message: "cancel me" });
      await vi.advanceTimersByTimeAsync(11_000);
      expect(appServers).toHaveLength(1);
      await provider.stopSession(request.sessionId);
      await cancelled;
      expect(events.filter(({ event }) => event.turnExecutionId === "8a5b4476-45ba-40f0-8c76-92669d6e04da").map(({ event }) => event.type)).toEqual([AgentEventType.Ended]);
      const next = provider.sendTurn({ ...request, turnId: "next-turn", turnExecutionId: "612520b0-7178-49f4-88b2-a9594d359f89", message: "next" });
      releaseClose();
      await Promise.all([teardown, next]);
      vi.useRealTimers();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sendTurnMock).toHaveBeenCalledTimes(2);
      expect(appServers).toHaveLength(2);
      expect(events.some(({ event }) => event.type === AgentEventType.Error)).toBe(false);
    } finally {
      releaseClose();
      vi.useRealTimers();
      close.mockRestore();
      await provider.shutdown();
    }
  });

  it("does not auto-start a cancelled staged turn when its shared spawn finishes later", async () => {
    const provider = makeProvider();
    const events: ProviderRuntimeEvent[] = [];
    provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));
    let releaseStart!: () => void;
    startGate.current = new Promise<void>((resolve) => { releaseStart = resolve; });
    const request: TurnRequest<"codex"> = { turnId: "cancelled-turn", turnExecutionId: "8a5b4476-45ba-40f0-8c76-92669d6e04da",
      sessionId: "mcode-spawn-cancel", workspaceId: "workspace-test", threadId: "spawn-cancel",
      message: "cancel me", cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build", providerOptions: {}, permissionMode: "full", approvalReviewMode: "manual" };
    try {
      const cancelled = provider.sendTurn(request);
      await vi.waitFor(() => expect(appServers).toHaveLength(1));
      await provider.stopSession(request.sessionId);
      await cancelled;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await vi.advanceTimersByTimeAsync(11_000);
      releaseStart();
      vi.useRealTimers();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sendTurnMock).not.toHaveBeenCalled();
      expect(events.filter(({ event }) => event.turnExecutionId === request.turnExecutionId && event.type !== AgentEventType.System).map(({ event }) => event.type)).toEqual([AgentEventType.Ended]);
      await provider.sendTurn({ ...request, turnId: "next-turn", turnExecutionId: "612520b0-7178-49f4-88b2-a9594d359f89", message: "next" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sendTurnMock).toHaveBeenCalledOnce();
      expect(events.some(({ event }) => event.type === AgentEventType.Error)).toBe(false);
    } finally {
      releaseStart();
      vi.useRealTimers();
      await provider.shutdown();
    }
  });

  it("does not shut down the shared lease when Codex stops", () => {
    const lease = new BrowserAutomationSessionLease();
    lease.configure({
      worktreeIdentity: "worktree-test",
    });
    const claudeGrant = lease.issue({
      providerId: "claude",
      providerSessionId: "claude-session",
      mcodeSessionId: "claude-session",
      threadId: "claude-thread",
      workspaceId: "workspace-test",
      permissionCapability: "interact",
    })!;
    const codexGrant = lease.issue({
      providerId: "codex",
      providerSessionId: "codex-session",
      mcodeSessionId: "codex-session",
      threadId: "codex-thread",
      workspaceId: "workspace-test",
      permissionCapability: "interact",
    })!;
    const provider = makeProvider(undefined, lease);
    const shutdown = vi.spyOn(lease, "shutdown");

    provider.shutdown();

    expect(shutdown).not.toHaveBeenCalled();
    expect(lease.credentials.touch(claudeGrant.credentialId)).not.toBeNull();
    expect(lease.credentials.touch(codexGrant.credentialId)).not.toBeNull();
  });

  it("sent turn/start after spawn when the runtime pool registers on the next tick", async () => {
    const provider = makeProvider();

    const ended = new Promise<void>((resolve) => {
      provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => {
        if (event.event.type === AgentEventType.Ended && event.event.threadId === threadId) resolve();
      });
    });

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId,
      workspaceId: "workspace-test",
      threadId,
      message: "hey",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "auto",
    });

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sendTurnMock).toHaveBeenCalledTimes(1);

    const pool = (
      provider as unknown as {
        runtime: { get: (id: string) => { server: { notify: (notification: unknown) => Promise<void> } } | undefined };
      }
    ).runtime;
    const state = pool.get(sessionId);
    expect(state).toBeDefined();
    await state!.server.notify({
      method: "turn/completed",
      params: { turn: { id: "turn-test-id", status: "completed" } },
    });
    await provider.flushCanonicalEvents();

    await ended;
  });

  const compactChip = { id: "command:command:compact", kind: "command", label: "compact", namespace: "command", range: { start: 0, end: 8 } } as const;

  it.each([
    { form: "typed", message: " /compact\n", mentions: [] },
    { form: "chip", message: "/compact", mentions: [compactChip] },
  ])("runs a $form /compact as native compaction and ends on its compaction turn", async ({ message, mentions }) => {
    const provider = makeProvider();
    const events: ProviderRuntimeEvent[] = [];
    provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));
    const notify = (method: string, params: Record<string, unknown>) =>
      appServers[0]!.notify({ method, params: { threadId: "sdk-thread-1", ...params } });
    // Codex answers thread/compact/start with {} and announces the turn id only on turn/started.
    startCompactionMock.mockImplementation(async () => {
      await notify("turn/started", { turn: { id: "compact-turn", status: "inProgress" } });
      return "compact-turn";
    });

    await provider.sendTurn({
      turnId: "compact-turn-request", turnExecutionId: "3714c3a0-b58e-45ec-8401-a4c5d4a96504", sessionId, workspaceId: "workspace-test",
      threadId, message, mentions: [...mentions], cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
      providerOptions: {}, permissionMode: "auto",
    });
    await vi.waitFor(() => expect(startCompactionMock).toHaveBeenCalledTimes(1));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await notify("item/started", { turnId: "compact-turn", item: { type: "contextCompaction", id: "compaction-1" } });
    await notify("item/completed", { turnId: "compact-turn", item: { type: "contextCompaction", id: "compaction-1" } });
    await notify("turn/completed", { turn: { id: "compact-turn", status: "completed" } });

    await vi.waitFor(() => expect(events.at(-1)?.event.type).toBe(AgentEventType.Ended));
    expect(sendTurnMock).not.toHaveBeenCalled();
    expect(events.filter(({ event }) => event.type !== AgentEventType.System).map(({ event }) =>
      event.type === AgentEventType.Compacting ? `${event.type}:${event.active}` : event.type)).toEqual([
      "compacting:true", "compacting:false", AgentEventType.TurnComplete, AgentEventType.Ended,
    ]);
    await provider.stopSession(sessionId);
  });

  it.each([
    { message: "/compact now", mentions: [] },
    { message: "please /compact", mentions: [] },
    { message: "/compact", mentions: [compactChip, { id: "file:a", kind: "file", label: "a.ts", path: "/repo/a.ts", range: { start: 0, end: 1 } }] },
  ] as const)("sends $message with $mentions.length mentions as an ordinary turn", async ({ message, mentions }) => {
    const provider = makeProvider();

    await provider.sendTurn({
      turnId: "text-turn", turnExecutionId: "a96d66d9-9548-48b6-895e-2c04afd59f6c", sessionId, workspaceId: "workspace-test",
      threadId, message, mentions: [...mentions], cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
      providerOptions: {}, permissionMode: "auto",
    });

    await vi.waitFor(() => expect(sendTurnMock).toHaveBeenCalledTimes(1));
    expect(sendTurnMock.mock.calls[0]?.[0]).toContainEqual({ type: "text", text: message });
    expect(startCompactionMock).not.toHaveBeenCalled();
    await provider.stopSession(sessionId);
  });

  it.each([false, true])("routes session events from a fresh spawn through the active canonical turn (resume failed: %s)", async (resumeFailed) => {
    const submit = vi.fn<(batch: ProviderEventBatch) => Promise<ProviderEventSubmissionReceipt>>().mockResolvedValue(acceptedEventReceipt);
    const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), undefined, { submit });
    const legacy: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => legacy.push(event));
    const startup = Promise.withResolvers<void>();
    startGate.current = startup.promise;
    const request: TurnRequest<"codex"> = {
      turnId: "session-turn", turnExecutionId: schemaValidExecutionId, sessionId, workspaceId: "workspace-test",
      threadId, message: "hello", cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
      providerOptions: {}, permissionMode: "supervised",
      ...(resumeFailed ? { resumeFrom: "missing-native-thread" } : {}),
    };
    try {
      const sending = provider.sendTurn(request);
      await vi.waitFor(() => expect(appServers).toHaveLength(1));
      appServers[0]!.resumeFailed = resumeFailed;
      startup.resolve();
      await sending;
      await vi.waitFor(() => expect(sendTurnMock).toHaveBeenCalledTimes(1));
      await provider.waitForCanonicalTurnEvents({ threadId, turnId: request.turnId, executionId: schemaValidExecutionId, deliveryAttempt: 1 });

      const sessionEvents = submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch))
        .filter(({ event }) => event.type === AgentEventType.System);
      expect(sessionEvents.map(({ event }) => event)).toMatchObject([
        { type: AgentEventType.System, threadId, subtype: "provider.session.started", turnExecutionId: schemaValidExecutionId },
        ...(resumeFailed ? [{ type: AgentEventType.System, threadId, subtype: "context_lost", turnExecutionId: schemaValidExecutionId }] : []),
        { type: AgentEventType.System, threadId, subtype: "sdk_session_id:sdk-thread-1", turnExecutionId: schemaValidExecutionId },
      ]);
      expect(legacy.filter(({ event }) => event.type === AgentEventType.System)).toEqual([]);
    } finally {
      startup.resolve();
      await provider.shutdown();
    }
  });

  it("routes session events from a reused server through the second turn and drops them after completion", async () => {
    const submit = vi.fn<(batch: ProviderEventBatch) => Promise<ProviderEventSubmissionReceipt>>().mockResolvedValue(acceptedEventReceipt);
    const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), undefined, { submit });
    const legacy: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => legacy.push(event));
    const request: TurnRequest<"codex"> = {
      turnId: "session-turn-1", turnExecutionId: schemaValidExecutionId, sessionId, workspaceId: "workspace-test",
      threadId, message: "hello", cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
      providerOptions: {}, permissionMode: "supervised",
    };
    const secondExecutionId = "00000000-0000-4000-8000-000000000002";
    try {
      await provider.sendTurn(request);
      await vi.waitFor(() => expect(sendTurnMock).toHaveBeenCalledTimes(1));
      const server = appServers[0]!;
      await server.notify({ method: "turn/completed", params: {
        threadId: "sdk-thread-1", turn: { id: "turn-test-id", status: "completed" },
      } });
    await provider.flushCanonicalEvents();
      await vi.waitFor(() => expect(submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch)))
        .toContainEqual(expect.objectContaining({ event: expect.objectContaining({ type: AgentEventType.Ended, turnExecutionId: schemaValidExecutionId }) })));
      await provider.sendTurn({ ...request, turnId: "session-turn-2", turnExecutionId: secondExecutionId });
      await vi.waitFor(() => expect(sendTurnMock).toHaveBeenCalledTimes(2));
      expect(appServers).toHaveLength(1);
      server.emit("threadIdChanged", "sdk-thread-2");
      const routing = { threadId, turnId: "session-turn-2", executionId: secondExecutionId, deliveryAttempt: 1 };
      await provider.waitForCanonicalTurnEvents(routing);
      const cursors = () => submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch))
        .filter(({ event }) => event.type === AgentEventType.System && event.subtype.startsWith("sdk_session_id:"));
      expect(cursors().map(({ event }) => event)).toEqual([
        { type: AgentEventType.System, threadId, subtype: "sdk_session_id:sdk-thread-1", turnExecutionId: schemaValidExecutionId },
        { type: AgentEventType.System, threadId, subtype: "sdk_session_id:sdk-thread-2", turnExecutionId: secondExecutionId },
      ]);
      await server.notify({ method: "turn/completed", params: {
        threadId: "sdk-thread-2", turn: { id: "turn-test-id", status: "completed" },
      } });
    await provider.flushCanonicalEvents();
      await vi.waitFor(() => expect(submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch)))
        .toContainEqual(expect.objectContaining({ event: expect.objectContaining({ type: AgentEventType.Ended, turnExecutionId: secondExecutionId }) })));
      server.emit("threadIdChanged", "sdk-thread-idle");
      await provider.waitForCanonicalTurnEvents(routing);
      expect(cursors()).toHaveLength(2);
      expect(legacy.filter(({ event }) => event.type === AgentEventType.System)).toEqual([]);
    } finally {
      await provider.shutdown();
    }
  });

  it("submits an attempt-bound parent event through the canonical sink only when enabled", async () => {
    const submit = vi.fn<(batch: ProviderEventBatch) => Promise<ProviderEventSubmissionReceipt>>().mockResolvedValue(acceptedEventReceipt);
    const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), undefined, { submit });
    const legacy: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => legacy.push(event));

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: schemaValidExecutionId,
      deliveryAttempt: 2,
      sessionId,
      workspaceId: "workspace-test",
      threadId,
      message: "hey",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "auto",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const server = appServers[0]!;
    await server.notify({
      method: "item/agentMessage/delta",
      params: { threadId: "sdk-thread-1", turnId: "turn-test-id", delta: "Hello" },
    });
    await provider.flushCanonicalEvents();
    await vi.waitFor(() => expect(submit).toHaveBeenCalled());

    const batches = submit.mock.calls.map(([batch]) => batch);
    expect(batches.some((batch) => batch.events.some((event) => event.payload.type === "item.recorded"
      && event.payload.item.payload.projection === "providerRuntimeEvent"
      && event.payload.item.payload.runtimeEvent.event.type === AgentEventType.TextDelta))).toBe(true);
    expect(batches.every((batch) => batch.deliveryAttempt === 2 && batch.turnId === "test-turn")).toBe(true);
    expect(legacy.some((event) => event.event.type === AgentEventType.TextDelta)).toBe(false);
  });

  it("keeps a parent approval pending when a sub-agent turn completes", async () => {
    const submit = vi.fn<(batch: ProviderEventBatch) => Promise<ProviderEventSubmissionReceipt>>()
      .mockResolvedValue(acceptedEventReceipt);
    const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), undefined, { submit });
    await provider.sendTurn({
      turnId: "test-turn", turnExecutionId: schemaValidExecutionId, deliveryAttempt: 2,
      sessionId, workspaceId: "workspace-test", threadId, message: "delegate", cwd: process.cwd(),
      model: "gpt-5.4", interactionMode: "build", providerOptions: {}, permissionMode: "supervised",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const server = appServers[0];
    const handler = server?.options.approvalHandler;
    assert(server && handler);
    void handler({ rpcId: 1, method: "item/commandExecution/requestApproval", params: { command: "bun run lint", itemId: "tool-1" } });
    await server.notify({
      method: "item/started",
      params: { threadId: "sdk-thread-1", turnId: "turn-test-id", item: {
        type: "subAgentActivity", id: "spawn-child", kind: "started",
        agentThreadId: "native-child", agentPath: "/root/worker",
      } },
    });
    await provider.flushCanonicalEvents();
    await server.notify({ method: "turn/started", params: { threadId: "native-child", turn: { id: "child-turn" } } });
    await provider.flushCanonicalEvents();
    await server.notify({
      method: "turn/completed", params: { threadId: "native-child", turn: { id: "child-turn", status: "completed" } },
    });
    await provider.flushCanonicalEvents();
    const runtimeEvents = () => submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch));
    const receipts = () => runtimeEvents().filter(({ event }) => event.type === AgentEventType.ApprovalDecided);
    await vi.waitFor(() => expect(runtimeEvents().some((event) => event.extension?.child && event.event.type === AgentEventType.TurnComplete)).toBe(true));
    expect(provider.listPendingApprovals(threadId)).toHaveLength(1);
    expect(receipts()).toEqual([]);

    await server.notify({
      method: "turn/completed", params: { threadId: "sdk-thread-1", turn: { id: "turn-test-id", status: "completed" } },
    });
    await provider.flushCanonicalEvents();
    await vi.waitFor(() => expect(receipts().map(({ event }) => event.type === AgentEventType.ApprovalDecided && event.outcome))
      .toEqual([{ status: "cancelled", reason: "turn_ended" }]));
    expect(provider.listPendingApprovals(threadId)).toEqual([]);
    await provider.shutdown();
  });

  it("keeps native child progress in the parent's canonical stream through parent completion", async () => {
    const submit = vi.fn<(batch: ProviderEventBatch) => Promise<ProviderEventSubmissionReceipt>>()
      .mockResolvedValue(acceptedEventReceipt);
    const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), undefined, { submit });
    const legacy: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => legacy.push(event));
    await provider.sendTurn({
      turnId: "test-turn", turnExecutionId: schemaValidExecutionId, deliveryAttempt: 2,
      sessionId, workspaceId: "workspace-test", threadId, message: "delegate", cwd: process.cwd(),
      model: "gpt-5.4", interactionMode: "build", providerOptions: {}, permissionMode: "auto",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const server = appServers[0];
    if (!server) throw new Error("Expected native app-server session");
    await server.notify({
      method: "item/started",
      params: { threadId: "sdk-thread-1", turnId: "turn-test-id", item: {
        type: "subAgentActivity", id: "spawn-child", kind: "started",
        agentThreadId: "native-child", agentPath: "/root/worker",
      } },
    });
    await provider.flushCanonicalEvents();
    await server.notify({
      method: "turn/started", params: { threadId: "native-child", turn: { id: "child-turn" } },
    });
    await provider.flushCanonicalEvents();
    await server.notify({
      method: "item/agentMessage/delta", params: {
        threadId: "native-child", turnId: "child-turn", itemId: "child-message", delta: "Child answer",
      },
    });
    await provider.flushCanonicalEvents();
    await server.notify({
      method: "turn/completed", params: { threadId: "native-child", turn: { id: "child-turn", status: "completed" } },
    });
    await provider.flushCanonicalEvents();
    await server.notify({
      method: "item/agentMessage/delta", params: {
        threadId: "sdk-thread-1", turnId: "turn-test-id", itemId: "parent-message", delta: "Parent continues",
      },
    });
    await provider.flushCanonicalEvents();
    await server.notify({
      method: "turn/completed", params: { threadId: "sdk-thread-1", turn: { id: "turn-test-id", status: "completed" } },
    });
    await provider.flushCanonicalEvents();
    const runtimeEvents = () => submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch));
    await vi.waitFor(() => expect(runtimeEvents().at(-1)?.event.type).toBe(AgentEventType.Ended));

    const childEvents = runtimeEvents().filter((event) => event.extension?.child);
    expect(childEvents.map((event) => event.event.type)).toEqual([
      AgentEventType.TurnStarted, AgentEventType.TextDelta, AgentEventType.TurnComplete,
    ]);
    expect(childEvents).toContainEqual(expect.objectContaining({
      deliveryAttempt: 2,
      event: { type: AgentEventType.TextDelta, threadId, turnExecutionId: schemaValidExecutionId,
        delta: "Child answer", isFinalResponse: false },
      extension: expect.objectContaining({ child: expect.objectContaining({
        nativeThreadId: "native-child", nativeTurnId: "child-turn", parentCollaborationItemId: "spawn-child",
      }) }),
    }));
    expect(runtimeEvents().filter((event) => !event.extension?.child && event.event.type === AgentEventType.TextDelta)
      .map((event) => event.event.delta)).toEqual(["Parent continues"]);
    expect(runtimeEvents().filter((event) => !event.extension?.child && event.event.type === AgentEventType.TurnComplete))
      .toHaveLength(1);
    expect(legacy.filter((event) => event.extension?.child)).toEqual([]);
    expect(submit.mock.calls.every(([batch]) => batch.executionId === schemaValidExecutionId
      && batch.threadId === threadId && batch.turnId === "test-turn" && batch.deliveryAttempt === 2)).toBe(true);
  });

  it("delivers linked-child MCP startup states through canonical execution before and after child turn binding", async () => {
    const submit = vi.fn<(batch: ProviderEventBatch) => Promise<ProviderEventSubmissionReceipt>>()
      .mockResolvedValue(acceptedEventReceipt);
    const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), undefined, { submit });
    await provider.sendTurn({ turnId: "test-turn", turnExecutionId: schemaValidExecutionId, deliveryAttempt: 2,
      sessionId, workspaceId: "workspace-test", threadId, message: "delegate", cwd: process.cwd(),
      model: "gpt-5.4", interactionMode: "build", providerOptions: {}, permissionMode: "auto" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const server = appServers[0];
    if (!server) throw new Error("Expected native app-server session");
    await server.notify({ method: "item/started", params: { threadId: "sdk-thread-1",
      turnId: "turn-test-id", item: { type: "subAgentActivity", id: "spawn-child", kind: "started",
        agentThreadId: "native-child", agentPath: "/root/worker" } } });
    await provider.flushCanonicalEvents();
    const startup = (status: string, details: Record<string, unknown> = {}) => server.notify({
      method: "mcpServer/startupStatus/updated", params: { threadId: "native-child", name: "native-mcp", status, ...details },
    });
    await startup("starting");
    await server.notify({ method: "turn/started",
      params: { threadId: "native-child", turn: { id: "child-turn" } } });
    await provider.flushCanonicalEvents();
    await startup("ready");
    await server.notify({ method: "turn/completed",
      params: { threadId: "sdk-thread-1", turn: { id: "turn-test-id", status: "completed" } } });
    await provider.flushCanonicalEvents();
    await startup("failed", { error: "connection refused", failureReason: "optional server unavailable" });
    await server.notify({ method: "turn/completed",
      params: { threadId: "native-child", turn: { id: "child-turn", status: "completed" } } });
    await provider.flushCanonicalEvents();
    await provider.waitForCanonicalTurnEvents({ threadId, turnId: "test-turn",
      executionId: schemaValidExecutionId, deliveryAttempt: 2 });
    const runtimeEvents = submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch));
    const startupEvents = runtimeEvents.filter((event) => event.event.type === AgentEventType.McpServerStartupStatus);
    const base = { type: AgentEventType.McpServerStartupStatus, threadId, turnExecutionId: schemaValidExecutionId,
      providerId: "codex", serverThreadId: "native-child", name: "native-mcp" };
    expect(startupEvents.map((event) => event.event)).toEqual([
      { ...base, status: "starting" }, { ...base, status: "ready" },
    ]);
    for (const event of startupEvents) {
      expect(event).toMatchObject({ deliveryAttempt: 2, extension: { child: {
        nativeThreadId: "native-child", parentCollaborationItemId: "spawn-child",
      } } });
    }
    expect(startupEvents[0]?.extension?.child?.nativeTurnId).toBeUndefined();
    expect(startupEvents.slice(1).map((event) => event.extension?.child?.nativeTurnId)).toEqual(["child-turn"]);
    expect(new Set(startupEvents.map((event) => event.extension?.child?.nativeEventId)).size).toBe(2);
    expect(runtimeEvents.filter((event) => event.event.type === AgentEventType.System
      && event.event.subtype === "provider.notice.unknown-event")).toEqual([]);
    await provider.shutdown();
  });

  it.each([{}, { turnId: "child-turn" }])("holds a linked child's warning until its native turn is bound while suppressing unknown notices (%j)", async (nativeTurn) => {
    const submit = vi.fn<(batch: ProviderEventBatch) => Promise<ProviderEventSubmissionReceipt>>()
      .mockResolvedValue(acceptedEventReceipt);
    const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), undefined, { submit });
    await provider.sendTurn({ turnId: "test-turn", turnExecutionId: schemaValidExecutionId, deliveryAttempt: 2,
      sessionId, workspaceId: "workspace-test", threadId, message: "delegate", cwd: process.cwd(),
      model: "gpt-5.4", interactionMode: "build", providerOptions: {}, permissionMode: "auto" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const server = appServers[0];
    if (!server) throw new Error("Expected native app-server session");
    await server.notify({ method: "item/started", params: { threadId: "sdk-thread-1",
      turnId: "turn-test-id", item: { type: "subAgentActivity", id: "spawn-child", kind: "started",
        agentThreadId: "native-child", agentPath: "/root/worker" } } });
    await provider.flushCanonicalEvents();
    await server.notify({ method: "future/childStartupNotice", params: { threadId: "native-child", ...nativeTurn } });
    await provider.flushCanonicalEvents();
    await server.notify({ method: "warning", params: { threadId: "native-child", ...nativeTurn,
      message: "Child startup warning" } });
    await provider.flushCanonicalEvents();
    await provider.waitForCanonicalTurnEvents({ threadId, turnId: "test-turn",
      executionId: schemaValidExecutionId, deliveryAttempt: 2 });
    expect(submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch))
      .filter((event) => event.event.type === AgentEventType.System && event.extension?.child)).toEqual([]);

    await server.notify({ method: "turn/started",
      params: { threadId: "native-child", turn: { id: "child-turn" } } });
    await provider.flushCanonicalEvents();
    await server.notify({ method: "turn/completed",
      params: { threadId: "native-child", turn: { id: "child-turn", status: "completed" } } });
    await provider.flushCanonicalEvents();
    await server.notify({ method: "turn/completed",
      params: { threadId: "sdk-thread-1", turn: { id: "turn-test-id", status: "completed" } } });
    await provider.flushCanonicalEvents();
    await provider.waitForCanonicalTurnEvents({ threadId, turnId: "test-turn",
      executionId: schemaValidExecutionId, deliveryAttempt: 2 });
    const childEvents = submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch))
      .filter((event) => event.extension?.child);
    const noticeIndex = childEvents.findIndex((event) => event.event.type === AgentEventType.System);
    const startedIndex = childEvents.findIndex((event) => event.event.type === AgentEventType.TurnStarted);
    expect(startedIndex).toBeGreaterThanOrEqual(0);
    expect(noticeIndex).toBeGreaterThan(startedIndex);
    expect(childEvents[startedIndex]).toMatchObject({
      extension: { child: { nativeThreadId: "native-child", nativeTurnId: "child-turn" } },
    });
    expect(childEvents[noticeIndex]).toMatchObject({ deliveryAttempt: 2,
      event: { threadId, subtype: "provider.notice.warning", message: "Child startup warning",
        turnExecutionId: schemaValidExecutionId },
      extension: { child: { nativeThreadId: "native-child",
        parentCollaborationItemId: "spawn-child" } } });
    expect(childEvents.filter((event) => event.event.type === AgentEventType.System)).toHaveLength(1);
    expect(submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch)).at(-1)?.event)
      .toMatchObject({ type: AgentEventType.Ended, outcome: "completed" });
    await provider.shutdown();
  });

  it("rejects stale child callbacks after replacing a canonical delivery attempt", async () => {
    const submit = vi.fn<(batch: ProviderEventBatch) => Promise<ProviderEventSubmissionReceipt>>()
      .mockResolvedValue(acceptedEventReceipt);
    const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), undefined, { submit });
    sendTurnMock.mockResolvedValueOnce("native-attempt-1").mockResolvedValueOnce("native-attempt-2");
    const request: TurnRequest<"codex"> = {
      turnId: "test-turn", turnExecutionId: schemaValidExecutionId, deliveryAttempt: 1,
      sessionId, workspaceId: "workspace-test", threadId, message: "delegate", cwd: process.cwd(),
      model: "gpt-5.4", interactionMode: "build", providerOptions: {}, permissionMode: "auto",
    };
    const childProgress = async (server: (typeof appServers)[number], nativeParentTurnId: string, delta: string) => {
      await server.notify({
        method: "item/started", params: { threadId: "sdk-thread-1", turnId: nativeParentTurnId, item: {
          type: "subAgentActivity", id: "spawn-child", kind: "started",
          agentThreadId: "native-child", agentPath: "/root/worker",
        } },
      });
      await server.notify({
        method: "turn/started", params: { threadId: "native-child", turn: { id: "child-turn" } },
      });
      await server.notify({
        method: "item/agentMessage/delta", params: {
          threadId: "native-child", turnId: "child-turn", itemId: "child-message", delta,
        },
      });
    };

    await provider.sendTurn(request);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const firstServer = appServers[0];
    if (!firstServer) throw new Error("Expected first native app-server session");
    await childProgress(firstServer, "native-attempt-1", "First child");
    await provider.waitForCanonicalTurnEvents({
      threadId, turnId: "test-turn", executionId: schemaValidExecutionId, deliveryAttempt: 1,
    });
    await provider.discardSession(sessionId);
    await provider.sendTurn({ ...request, deliveryAttempt: 2, resumeFrom: undefined });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const retryServer = appServers[1];
    if (!retryServer) throw new Error("Expected retry native app-server session");
    await childProgress(firstServer, "native-attempt-1", "Stale child");
    await childProgress(retryServer, "native-attempt-2", "Retry child");
    await provider.waitForCanonicalTurnEvents({
      threadId, turnId: "test-turn", executionId: schemaValidExecutionId, deliveryAttempt: 2,
    });

    expect(submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch))
      .filter((event) => event.extension?.child && event.event.type === AgentEventType.TextDelta)
      .map((event) => ({ delta: event.event.delta, attempt: event.deliveryAttempt }))).toEqual([
      { delta: "First child", attempt: 1 }, { delta: "Retry child", attempt: 2 },
    ]);
    await provider.shutdown();
  });

  it("suppresses unlinked startup updates while owning a later turn's main-thread startup through its active canonical stream", async () => {
    const submit = vi.fn<(batch: ProviderEventBatch) => Promise<ProviderEventSubmissionReceipt>>()
      .mockResolvedValue(acceptedEventReceipt);
    const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), undefined, { submit });
    const legacy: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => legacy.push(event));
    const request: TurnRequest<"codex"> = {
      turnId: "test-turn", turnExecutionId: schemaValidExecutionId, deliveryAttempt: 2,
      sessionId, workspaceId: "workspace-test", threadId, message: "delegate", cwd: process.cwd(),
      model: "gpt-5.4", interactionMode: "build", providerOptions: {}, permissionMode: "auto",
    };
    await provider.sendTurn(request);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const server = appServers[0];
    if (!server) throw new Error("Expected native app-server session");
    await server.notify({
      method: "turn/completed", params: { threadId: "sdk-thread-1", turn: { id: "turn-test-id", status: "completed" } },
    });
    await provider.flushCanonicalEvents();
    await vi.waitFor(() => expect(submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch)).at(-1)?.event.type)
      .toBe(AgentEventType.Ended));
    const nextExecutionId = "00000000-0000-4000-8000-000000000002";
    sendTurnMock.mockResolvedValueOnce("next-native-turn");
    await provider.sendTurn({ ...request, turnId: "next-turn", turnExecutionId: nextExecutionId });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const legacyBeforeStartup = legacy.length;
    await server.notify({
      method: "mcpServer/startupStatus/updated", params: { threadId: "unlinked-child", name: "native-mcp", status: "ready" },
    });
    await provider.flushCanonicalEvents();
    await server.notify({
      method: "mcpServer/startupStatus/updated", params: {
        threadId: "unlinked-child", turnId: "turn-test-id", name: "stale-mcp", status: "ready",
      },
    });
    await provider.flushCanonicalEvents();
    await server.notify({
      method: "mcpServer/startupStatus/updated", params: { threadId: "sdk-thread-1", name: "current-mcp", status: "ready" },
    });
    await provider.flushCanonicalEvents();
    await server.notify({
      method: "mcpServer/startupStatus/updated", params: {
        threadId: "sdk-thread-1", turnId: "turn-test-id", name: "stale-main-mcp", status: "ready",
      },
    });
    await provider.flushCanonicalEvents();
    await provider.waitForCanonicalTurnEvents({
      threadId, turnId: "next-turn", executionId: nextExecutionId, deliveryAttempt: 2,
    });

    expect(submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch))).toContainEqual(expect.objectContaining({
      deliveryAttempt: 2,
      event: expect.objectContaining({ type: AgentEventType.McpServerStartupStatus, threadId, turnExecutionId: nextExecutionId,
        serverThreadId: "sdk-thread-1", name: "current-mcp", status: "ready" }),
    }));
    expect(submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch)).filter((event) =>
      event.event.turnExecutionId === nextExecutionId
      && (event.event.type === AgentEventType.System || event.event.type === AgentEventType.McpServerStartupStatus)))
      .toMatchObject([{ deliveryAttempt: 2, event: { type: AgentEventType.McpServerStartupStatus, name: "current-mcp" } }]);
    expect(legacy.slice(legacyBeforeStartup)).toEqual([]);
    await provider.shutdown();
  });

  it("fences duplicate parent Ended callbacks for an owned attempt", async () => {
    const submit = vi.fn<(batch: ProviderEventBatch) => Promise<ProviderEventSubmissionReceipt>>()
      .mockResolvedValue(acceptedEventReceipt);
    const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), undefined, { submit });
    const legacy: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => legacy.push(event));
    await provider.sendTurn({
      turnId: "test-turn", turnExecutionId: schemaValidExecutionId, deliveryAttempt: 2,
      sessionId, workspaceId: "workspace-test", threadId, message: "hey", cwd: process.cwd(),
      model: "gpt-5.4", interactionMode: "build", providerOptions: {}, permissionMode: "auto",
    });
    const emit = (provider as unknown as { emitRuntimeEvent(event: ProviderRuntimeEvent): void }).emitRuntimeEvent.bind(provider);
    const ended: ProviderRuntimeEvent = { event: { type: AgentEventType.Ended,
      threadId, turnExecutionId: schemaValidExecutionId, outcome: "completed" } };
    emit(ended);
    emit(ended);
    await provider.waitForCanonicalTurnEvents({
      threadId, turnId: "test-turn", executionId: schemaValidExecutionId, deliveryAttempt: 2,
    });

    expect(submit.mock.calls.flatMap(([batch]) => batch.events).filter((event) =>
      event.payload.type === "item.recorded"
      && event.payload.item.payload.projection === "providerRuntimeEvent"
      && event.payload.item.payload.runtimeEvent.event.type === AgentEventType.Ended)).toHaveLength(1);
    expect(legacy.some((event) => event.event.type === AgentEventType.Ended)).toBe(false);
  });

  it("stamps the admitted attempt on an early parent event before native turn binding", async () => {
    let resolveNativeTurn!: (turnId: string) => void;
    sendTurnMock.mockImplementationOnce(() => new Promise<string>((resolve) => { resolveNativeTurn = resolve; }));
    const submit = vi.fn<(batch: ProviderEventBatch) => Promise<ProviderEventSubmissionReceipt>>().mockResolvedValue(acceptedEventReceipt);
    const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), undefined, { submit });
    const legacy: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => legacy.push(event));

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: schemaValidExecutionId,
      deliveryAttempt: 3,
      sessionId,
      workspaceId: "workspace-test",
      threadId,
      message: "hey",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "auto",
    });
    await vi.waitFor(() => expect(sendTurnMock).toHaveBeenCalled());
    const server = appServers[0]!;
    await server.notify({
      method: "item/agentMessage/delta",
      params: { threadId: "sdk-thread-1", turnId: "early-native-turn", delta: "Early" },
    });
    await provider.flushCanonicalEvents();
    await provider.waitForCanonicalTurnEvents({
      threadId, turnId: "test-turn", executionId: schemaValidExecutionId, deliveryAttempt: 3,
    });
    expect(submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch))
      .filter(({ event }) => event.type === AgentEventType.TextDelta)).toMatchObject([{
      deliveryAttempt: 3,
      event: { type: AgentEventType.TextDelta, threadId, turnExecutionId: schemaValidExecutionId, delta: "Early" },
    }]);
    expect(legacy.some((event) => event.event.type === AgentEventType.TextDelta)).toBe(false);

    resolveNativeTurn("early-native-turn");
    await server.notify({
      method: "turn/completed",
      params: { threadId: "sdk-thread-1", turn: { id: "early-native-turn", status: "completed" } },
    });
    await provider.flushCanonicalEvents();
    await provider.waitForCanonicalTurnEvents({
      threadId, turnId: "test-turn", executionId: schemaValidExecutionId, deliveryAttempt: 3,
    });
  });

  it("fences new parent events synchronously while draining already queued batches", async () => {
    const submit = vi.fn<(batch: ProviderEventBatch) => Promise<ProviderEventSubmissionReceipt>>().mockResolvedValue(acceptedEventReceipt);
    const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), undefined, { submit });
    const legacy: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => legacy.push(event));
    await provider.sendTurn({
      turnId: "test-turn", turnExecutionId: schemaValidExecutionId, deliveryAttempt: 2,
      sessionId, workspaceId: "workspace-test", threadId, message: "hey", cwd: process.cwd(),
      model: "gpt-5.4", interactionMode: "build", providerOptions: {}, permissionMode: "auto",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const emitText = (delta: string) => appServers[0]!.notify({
      method: "item/agentMessage/delta",
      params: { threadId: "sdk-thread-1", turnId: "turn-test-id", delta },
    });
    await emitText("Before stop");
    const drained = provider.fenceCanonicalTurnEvents({
      threadId, turnId: "test-turn", executionId: schemaValidExecutionId, deliveryAttempt: 2,
    });
    await emitText("After stop");
    await drained;

    expect(submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch))
      .filter(({ event }) => event.type === AgentEventType.TextDelta).map(({ event }) => event)).toMatchObject([
      { type: AgentEventType.TextDelta, threadId, turnExecutionId: schemaValidExecutionId, delta: "Before stop" },
    ]);
    expect(legacy.some((event) => event.event.type === AgentEventType.TextDelta)).toBe(false);
  });

  it("cancels the main turn and reuses its app-server for the next turn", async () => {
    const provider = makeProvider();
    const events: ProviderRuntimeEvent[] = [];
    provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId,
      workspaceId: "workspace-test",
      threadId,
      message: "stop this turn",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "auto",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    const runtime = (provider as unknown as {
      runtime: {
        get: (id: string) => { abortPendingTurnWait?: () => void } | undefined;
      };
    }).runtime;
    const state = runtime.get(sessionId);
    expect(state).toBeDefined();

    try {
      await provider.stopSession(sessionId);
      await vi.waitFor(() => {
        expect(events).toContainEqual({ deliveryAttempt: 1,
          event: {
            type: AgentEventType.Ended,
            threadId,
            turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
            outcome: "cancelled",
          },
        });
      });
      expect(appServers[0]!.isAlive).toBe(true);
      sendTurnMock.mockResolvedValueOnce("next-native-turn");
      await provider.sendTurn({
        turnId: "next-turn", turnExecutionId: "612520b0-7178-49f4-88b2-a9594d359f89", sessionId,
        workspaceId: "workspace-test", threadId, message: "continue",
        cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
        providerOptions: {}, permissionMode: "auto",
      });
      await vi.waitFor(() => expect(sendTurnMock).toHaveBeenCalledTimes(2));
      expect(appServers).toHaveLength(1);
      await appServers[0]!.notify({
        method: "turn/completed",
        params: { threadId: "sdk-thread-1", turn: { id: "turn-test-id", status: "completed" } },
      });
    await provider.flushCanonicalEvents();
      expect(events.filter(({ event }) => event.type === AgentEventType.TurnComplete)).toEqual([]);
      await appServers[0]!.notify({
        method: "turn/completed",
        params: { threadId: "sdk-thread-1", turn: { id: "next-native-turn", status: "completed" } },
      });
    await provider.flushCanonicalEvents();
      expect(events.filter(({ event }) => event.type === AgentEventType.TurnComplete).map(({ event }) => event.turnExecutionId)).toEqual(["612520b0-7178-49f4-88b2-a9594d359f89"]);
    } finally {
      state?.abortPendingTurnWait?.();
      await provider.discardSession(sessionId);
    }
  });

  it("holds a follow-up send behind the stop drain, then reuses the warm session", async () => {
    const provider = makeProvider();
    const events: ProviderRuntimeEvent[] = [];
    provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));

    await provider.sendTurn({
      turnId: "test-turn", turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d", sessionId,
      workspaceId: "workspace-test", threadId, message: "stop this turn",
      cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
      providerOptions: {}, permissionMode: "auto",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    const runtime = (provider as unknown as {
      runtime: {
        get: (id: string) => { abortPendingTurnWait?: () => void; interruptDrain?: Promise<boolean> } | undefined;
      };
    }).runtime;
    const state = runtime.get(sessionId);
    expect(state).toBeDefined();

    try {
      // Hold the interrupt drain open so the follow-up send must wait on it.
      const server = appServers[0]!;
      let releaseDrain!: () => void;
      const drainGate = new Promise<void>((resolve) => { releaseDrain = resolve; });
      server.interruptTurnAndDrain = vi.fn(async (turnId: string) => {
        await drainGate;
        await server.notify({
          method: "turn/completed",
          params: { threadId: "sdk-thread-1", turn: { id: turnId, status: "interrupted" } },
        });
    await provider.flushCanonicalEvents();
      });

      const stop = provider.stopSession(sessionId);
      await vi.waitFor(() => expect(state!.interruptDrain).toBeDefined());
      sendTurnMock.mockResolvedValueOnce("next-native-turn");
      const send = provider.sendTurn({
        turnId: "next-turn", turnExecutionId: "612520b0-7178-49f4-88b2-a9594d359f89", sessionId,
        workspaceId: "workspace-test", threadId, message: "continue",
        cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
        providerOptions: {}, permissionMode: "auto",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      // The send is queued behind the drain: no second turn/start yet.
      expect(sendTurnMock).toHaveBeenCalledTimes(1);
      releaseDrain();
      await Promise.all([stop, send]);
      await vi.waitFor(() => expect(sendTurnMock).toHaveBeenCalledTimes(2));
      expect(appServers).toHaveLength(1);
      expect(server.isAlive).toBe(true);
    } finally {
      state?.abortPendingTurnWait?.();
      await provider.discardSession(sessionId);
    }
  });

  it("discards and respawns when a follow-up send outlives a wedged stop drain", async () => {
    const provider = makeProvider();
    // Shrink the reuse bound so the test does not wait seconds.
    (provider as unknown as { stopDrainReuseTimeoutMs: number }).stopDrainReuseTimeoutMs = 25;

    await provider.sendTurn({
      turnId: "test-turn", turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d", sessionId,
      workspaceId: "workspace-test", threadId, message: "stop this turn",
      cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
      providerOptions: {}, permissionMode: "auto",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    const runtime = (provider as unknown as {
      runtime: {
        get: (id: string) => { abortPendingTurnWait?: () => void; interruptDrain?: Promise<boolean> } | undefined;
      };
    }).runtime;
    const state = runtime.get(sessionId);
    expect(state).toBeDefined();

    // A wedged drain: the interrupt drain never settles.
    state!.interruptDrain = new Promise<boolean>(() => {});
    sendTurnMock.mockResolvedValueOnce("next-native-turn");
    const send = provider.sendTurn({
      turnId: "next-turn", turnExecutionId: "612520b0-7178-49f4-88b2-a9594d359f89", sessionId,
      workspaceId: "workspace-test", threadId, message: "continue",
      cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
      providerOptions: {}, permissionMode: "auto",
    });
    await send;
    await vi.waitFor(() => expect(sendTurnMock).toHaveBeenCalledTimes(2));
    expect(appServers).toHaveLength(2);
    expect(appServers[0]!.isAlive).toBe(false);
    expect(appServers[1]!.isAlive).toBe(true);

    // A killed server's late exit must not evict the replacement session.
    appServers[0]!.emit("exit");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(appServers[1]!.isAlive).toBe(true);

    state?.abortPendingTurnWait?.();
    await provider.discardSession(sessionId);
  });

  it("keeps the respawned session when a rejected stop drain settles after replacement", async () => {
    const provider = makeProvider();

    await provider.sendTurn({
      turnId: "test-turn", turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d", sessionId,
      workspaceId: "workspace-test", threadId, message: "stop this turn",
      cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
      providerOptions: {}, permissionMode: "auto",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    const runtime = (provider as unknown as {
      runtime: {
        get: (id: string) => { abortPendingTurnWait?: () => void; interruptDrain?: Promise<boolean> } | undefined;
      };
    }).runtime;
    const state = runtime.get(sessionId);
    expect(state).toBeDefined();

    const server = appServers[0]!;
    let releaseDrain!: () => void;
    const drainGate = new Promise<void>((resolve) => { releaseDrain = resolve; });
    server.interruptTurnAndDrain = vi.fn(async (turnId: string) => {
      await drainGate;
      await server.notify({
        method: "turn/completed",
        params: { threadId: "sdk-thread-1", turn: { id: turnId, status: "interrupted" } },
      });
    await provider.flushCanonicalEvents();
      throw new Error("drain rejected");
    });

    const stop = provider.stopSession(sessionId);
    await vi.waitFor(() => expect(state!.interruptDrain).toBeDefined());
    sendTurnMock.mockResolvedValueOnce("next-native-turn");
    const send = provider.sendTurn({
      turnId: "next-turn", turnExecutionId: "612520b0-7178-49f4-88b2-a9594d359f89", sessionId,
      workspaceId: "workspace-test", threadId, message: "continue",
      cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
      providerOptions: {}, permissionMode: "auto",
    });
    releaseDrain();
    await Promise.all([stop, send]);
    await vi.waitFor(() => expect(sendTurnMock).toHaveBeenCalledTimes(2));
    expect(appServers).toHaveLength(2);
    // Whoever observed the failed drain first may own the discard; the
    // replacement must survive both the teardown and the dead server's exit.
    expect(appServers[0]!.isAlive).toBe(false);
    appServers[0]!.emit("exit");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(appServers[1]!.isAlive).toBe(true);
    expect(runtime.get(sessionId)).not.toBe(state);

    state?.abortPendingTurnWait?.();
    await provider.discardSession(sessionId);
  });

  it("cancels a staged turn before turn/start without closing the app-server", async () => {
    const provider = makeProvider();
    await provider.sendTurn({
      turnId: "staged-turn", turnExecutionId: "b02c7431-ccea-496d-813c-1cfa7b5aaccb", sessionId,
      workspaceId: "workspace-test", threadId, message: "cancel before dispatch",
      cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
      providerOptions: {}, permissionMode: "auto",
    });
    await provider.stopSession(sessionId);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sendTurnMock).not.toHaveBeenCalled();
    expect(appServers[0]!.isAlive).toBe(true);
    await provider.discardSession(sessionId);
    expect(appServers[0]!.isAlive).toBe(false);
  });

  it("cancels during app-server startup and keeps the session for the next turn", async () => {
    let finishStartup!: () => void;
    startGate.current = new Promise<void>((resolve) => { finishStartup = resolve; });
    const provider = makeProvider();
    const request = {
      turnId: "spawning-turn", turnExecutionId: "85b74ebf-37b0-4312-8a0b-212abc4af209", sessionId,
      workspaceId: "workspace-test", threadId, message: "cancel during startup",
      cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build" as const,
      providerOptions: {}, permissionMode: "auto",
    };
    const send = provider.sendTurn(request);
    await vi.waitFor(() => expect(appServers).toHaveLength(1));
    await provider.stopSession(sessionId);
    finishStartup();
    await send;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sendTurnMock).not.toHaveBeenCalled();
    expect(appServers[0]!.isAlive).toBe(true);
    await provider.sendTurn({ ...request, turnId: "next-turn", turnExecutionId: "612520b0-7178-49f4-88b2-a9594d359f89", message: "continue" });
    await vi.waitFor(() => expect(sendTurnMock).toHaveBeenCalledTimes(1));
    expect(appServers).toHaveLength(1);
    await provider.discardSession(sessionId);
  });

  it("waits for turn/start identity before cancelling without closing the app-server", async () => {
    let finishStart!: (turnId: string) => void;
    sendTurnMock.mockImplementationOnce(() => new Promise<string>((resolve) => { finishStart = resolve; }));
    const provider = makeProvider();
    const events: ProviderRuntimeEvent[] = [];
    provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));
    await provider.sendTurn({
      turnId: "starting-turn", turnExecutionId: "843b5d31-2ccd-4282-8585-85873f5bbc66", sessionId,
      workspaceId: "workspace-test", threadId, message: "cancel during dispatch",
      cwd: process.cwd(), model: "gpt-5.4", interactionMode: "build",
      providerOptions: {}, permissionMode: "auto",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const stop = provider.stopSession(sessionId);
    finishStart("starting-native-turn");
    await stop;
    expect(events).toContainEqual({ deliveryAttempt: 1, event: {
      type: AgentEventType.Ended, threadId,
      turnExecutionId: "843b5d31-2ccd-4282-8585-85873f5bbc66", outcome: "cancelled",
    } });
    expect(appServers[0]!.isAlive).toBe(true);
    await provider.stopSession(sessionId);
    expect(appServers[0]!.isAlive).toBe(true);
    await provider.discardSession(sessionId);
  });

  it("reports provider_lost and discards the session when main-turn drain fails", async () => {
    const provider = makeProvider();
    const events: ProviderRuntimeEvent[] = [];
    provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId,
      workspaceId: "workspace-test",
      threadId,
      message: "stop this turn",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "auto",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    const server = appServers.at(-1)! as typeof appServers[number] & {
      interruptTurnAndDrain: (turnId: string) => Promise<void>;
    };
    let interruptRejected = false;
    server.interruptTurnAndDrain = vi.fn(async () => {
      interruptRejected = true;
      throw new Error("Main interruption timed out waiting for terminal completion.");
    });
    const runtime = (provider as unknown as {
      runtime: {
        get: (id: string) => { abortPendingTurnWait?: () => void } | undefined;
      };
    }).runtime;
    const state = runtime.get(sessionId);

    try {
      // A failed interrupt is treated like a wedged drain: the stop resolves
      // and the untrusted session is discarded so the next turn respawns.
      await provider.stopSession(sessionId);
      expect(interruptRejected).toBe(true);
      expect(server.isAlive).toBe(false);
      expect(events).toContainEqual({
        deliveryAttempt: 1,
        event: {
          type: AgentEventType.Ended,
          threadId,
          turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
          reason: "provider_lost",
        },
      });
      expect(events.some((event) => event.event.type === AgentEventType.Error)).toBe(false);
    } finally {
      state?.abortPendingTurnWait?.();
    }
  });

  it("emits Error before Ended when CLI preflight fails before runtime acquire", async () => {
    checkCodexVersionMock.mockReturnValueOnce({ ok: false, error: "Codex CLI unavailable" });
    const provider = makeProvider();
    const events: ProviderRuntimeEvent[] = [];
    provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId: "mcode-preflight-failure",
      workspaceId: "workspace-test",
      threadId: "preflight-failure",
      message: "hello",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "auto",
    });

    await vi.waitFor(() => expect(events).toEqual([
      { deliveryAttempt: 1, event: { type: AgentEventType.Error, threadId: "preflight-failure", error: "Codex CLI unavailable", failure: { kind: "fatal" }, turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d" } },
      { deliveryAttempt: 1, event: { type: AgentEventType.Ended, threadId: "preflight-failure", turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d" } },
    ]));
    expect(appServers).toHaveLength(0);
  });

  it("skips CLI preflight when reusing a live session", async () => {
    const provider = makeProvider();
    const sessionId = "mcode-reusable-session";
    const threadId = "reusable-session";
    const events: ProviderRuntimeEvent[] = [];
    provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));
    const request = {
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId,
      workspaceId: "workspace-test",
      threadId,
      message: "first",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build" as const,
      providerOptions: {},
      permissionMode: "auto" as const,
    };

    await provider.sendTurn(request);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(checkCodexVersionMock).toHaveBeenCalledTimes(1);
    const runtime = (provider as unknown as {
      runtime: { get: (id: string) => { server: { notify: (notification: unknown) => Promise<void> } } | undefined };
    }).runtime;
    const state = runtime.get(sessionId);
    expect(state).toBeDefined();
    await state!.server.notify({
      method: "turn/completed",
      params: { turn: { id: "turn-test-id", status: "completed" } },
    });
    await provider.flushCanonicalEvents();
    await new Promise<void>((resolve) => setImmediate(resolve));

    await provider.sendTurn({ ...request, message: "second" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(checkCodexVersionMock).toHaveBeenCalledTimes(1);
    await state!.server.notify({
      method: "turn/completed",
      params: { turn: { id: "turn-test-id", status: "completed" } },
    });
    await provider.flushCanonicalEvents();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(events.filter((runtimeEvent) => runtimeEvent.event.type === AgentEventType.Ended)).toHaveLength(2);
  });

  it("starts the first turn from cached Skills without waiting for catalog I/O", async () => {
    const nativeSkill = {
      name: "review",
      description: "Review changes",
      kind: "skill" as const,
      source: "project" as const,
      providers: ["codex"],
      nativeName: "review",
      path: "C:/repo/.codex/skills/review/SKILL.md",
    };
    const currentSkills = vi.fn(() => [nativeSkill]);
    const refresh = vi.fn(() => new Promise<{ skills: unknown[] }>(() => undefined));
    const provider = makeProvider({
      currentSkills,
      currentPrompts: vi.fn(() => []),
      refreshCustomPrompts: vi.fn(async () => ({ prompts: [] })),
      refresh,
      onSkillsChanged: vi.fn(() => () => undefined),
      shutdown: vi.fn(async () => undefined),
    });

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId: "mcode-catalog-independent",
      workspaceId: "workspace-test",
      threadId: "catalog-independent",
      message: "hello",
      cwd: "C:/repo",
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "auto",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(sendTurnMock).toHaveBeenCalledTimes(1);
    expect(currentSkills).toHaveBeenCalledWith("C:/repo");
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each(["low", "high", "ultra", undefined] as const)("preserves selected effort (%s) during proactive orchestration", async (reasoningLevel) => {
    const provider = makeProvider();

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId: "mcode-ultra-sol",
      workspaceId: "workspace-test",
      threadId: "ultra-sol",
      message: "delegate this work",
      cwd: process.cwd(),
      model: "gpt-5.6-sol",
      reasoningLevel,
      interactionMode: "build",
      orchestrationMode: "proactive",
      providerOptions: {},
      permissionMode: "auto",
    });

    for (let i = 0; i < 20 && sendTurnMock.mock.calls.length === 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(sendTurnMock.mock.calls[0]![1]?.effort).toBe(reasoningLevel);

    sendTurnMock.mockClear();
    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId: "mcode-ultra-luna",
      workspaceId: "workspace-test",
      threadId: "ultra-luna",
      message: "delegate this work",
      cwd: process.cwd(),
      model: "gpt-5.6-luna",
      reasoningLevel,
      interactionMode: "build",
      orchestrationMode: "proactive",
      providerOptions: {},
      permissionMode: "auto",
    });

    for (let i = 0; i < 20 && sendTurnMock.mock.calls.length === 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(sendTurnMock.mock.calls[0]![1]?.effort).toBe(reasoningLevel);
  });

  it("did not overwrite pendingTurnId when a superseding runTurn finished sendTurn first", async () => {
    const supersedeThreadId = "supersede-turn-thread";
    const supersedeSessionId = `mcode-${supersedeThreadId}`;
    const events: ProviderRuntimeEvent[] = [];

    let resolveSend!: (id: string) => void;
    const sendTurnDeferred = new Promise<string>((resolve) => {
      resolveSend = resolve;
    });
    sendTurnMock.mockImplementationOnce(() => sendTurnDeferred);

    const provider = makeProvider();

    provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));
    void provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId: supersedeSessionId,
      workspaceId: "workspace-test",
      threadId: supersedeThreadId,
      message: "hey",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "auto",
    });

    for (let i = 0; i < 20 && sendTurnMock.mock.calls.length === 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(sendTurnMock).toHaveBeenCalled();

    const pool = (
      provider as unknown as {
        runtime: {
          get: (id: string) => { runTurnSeq: number; pendingTurnId: string | null } | undefined;
        };
      }
    ).runtime;
    const entry = pool.get(supersedeSessionId);
    expect(entry).toBeDefined();
    const staleSeq = entry!.runTurnSeq;
    entry!.runTurnSeq += 1;
    entry!.pendingTurnId = "superseding-turn";

    resolveSend("stale-turn-id");
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(staleSeq).toBeLessThan(entry!.runTurnSeq);
    expect(entry!.pendingTurnId).toBe("superseding-turn");
    expect(events.filter(({ event }) => event.type === AgentEventType.FastModeStatus)).toEqual([]);
  });

  it("sends Codex native skill input for slash skill invocations", async () => {
    const skillPath = "C:\\Users\\Test\\.codex\\plugins\\cache\\openai-bundled\\browser\\1.0.0\\skills\\control-in-app-browser\\SKILL.md";
    const nativeSkill = {
      name: "browser:control-in-app-browser",
      nativeName: "control-in-app-browser",
      description: "Control browser",
      kind: "skill",
      source: "plugin",
      providers: ["codex"],
      path: skillPath,
    };
    const provider = makeProvider({
      currentSkills: vi.fn(() => [nativeSkill]),
      listModels: vi.fn(async () => []),
      currentPrompts: vi.fn(() => []),
      refreshCustomPrompts: vi.fn(async () => ({ prompts: [] })),
      refresh: vi.fn(async () => ({ skills: [nativeSkill] })),
      onSkillsChanged: vi.fn(() => () => undefined),
      shutdown: vi.fn(async () => undefined),
    });

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId: "mcode-skill-turn",
      workspaceId: "workspace-test",
      threadId: "skill-turn",
      message: "/browser:control-in-app-browser inspect localhost",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "auto",
    });

    for (let i = 0; i < 20 && sendTurnMock.mock.calls.length === 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    expect(sendTurnMock).toHaveBeenCalledWith([
      { type: "skill", name: "control-in-app-browser", path: skillPath },
      { type: "text", text: "$control-in-app-browser inspect localhost" },
    ], expect.anything());
  });

  it("sends selected file mentions as native Codex mention input", async () => {
    const provider = makeProvider();

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId: "mcode-mentioned-file",
      workspaceId: "workspace-test",
      threadId: "mentioned-file",
      message: "check @src/app.ts",
      mentions: [{
        id: "mention-1",
        kind: "file",
        label: "src/app.ts",
        path: "src/app.ts",
        range: { start: 6, end: 17 },
      }],
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "auto",
    });

    for (let i = 0; i < 20 && sendTurnMock.mock.calls.length === 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    expect(sendTurnMock.mock.calls[0][0]).toEqual([
      { type: "mention", name: "src/app.ts", path: "src/app.ts" },
      { type: "text", text: "check @src/app.ts" },
    ]);
  });

  it("sends selected plugin mentions as native Codex mention input", async () => {
    const provider = makeProvider();

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId: "mcode-mentioned-plugin",
      workspaceId: "workspace-test",
      threadId: "mentioned-plugin",
      message: "@Browser inspect the page",
      mentions: [{
        id: "mention-plugin-1",
        kind: "plugin",
        label: "Browser",
        name: "Browser",
        path: "plugin://browser@openai-bundled",
        range: { start: 0, end: 8 },
      }],
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      permissionMode: "auto",
      providerOptions: {},
    });

    for (let i = 0; i < 20 && sendTurnMock.mock.calls.length === 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    expect(sendTurnMock.mock.calls[0][0]).toEqual([
      { type: "mention", name: "Browser", path: "plugin://browser@openai-bundled" },
      { type: "text", text: "@Browser inspect the page" },
    ]);
  });

  it("sends selected agent mentions as Codex subagent URI input", async () => {
    const provider = makeProvider();

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId: "mcode-mentioned-agent",
      workspaceId: "workspace-test",
      threadId: "mentioned-agent",
      message: "ask @planner",
      mentions: [{
        id: "mention-agent-1",
        kind: "agent",
        label: "planner",
        name: "planner",
        path: "C:\\Users\\Test\\.codex\\agents\\planner.toml",
        provider: "codex",
        range: { start: 4, end: 12 },
      }],
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "auto",
    });

    for (let i = 0; i < 20 && sendTurnMock.mock.calls.length === 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    expect(sendTurnMock.mock.calls[0][0]).toEqual([
      { type: "text", text: "ask subagent://planner" },
    ]);
  });

  it("expands Codex prompt commands before turn/start", async () => {
    const promptDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "codex-provider-prompt-"));
    try {
      const promptPath = NodePath.join(promptDir, "draftpr.md");
      NodeFS.writeFileSync(
        promptPath,
        "---\ndescription: Draft a PR\n---\nDraft a PR for $FILES titled $PR_TITLE. Args: $ARGUMENTS",
      );
      const prompt = {
        name: "prompts:draftpr",
        nativeName: "draftpr",
        description: "Draft a PR",
        kind: "command",
        source: "user",
        providers: ["codex"],
        path: promptPath,
      };
      const refreshCustomPrompts = vi.fn(async () => ({ prompts: [prompt] }));
      const provider = makeProvider({
          currentSkills: vi.fn(() => []),
          listModels: vi.fn(async () => []),
          currentPrompts: vi.fn(() => []),
          refreshCustomPrompts,
          refresh: vi.fn(async () => ({ skills: [] })),
          onSkillsChanged: vi.fn(() => () => undefined),
          shutdown: vi.fn(async () => undefined),
      });

      await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
        sessionId: "mcode-prompt-turn",
        workspaceId: "workspace-test",
        threadId: "prompt-turn",
        message: '/prompts:draftpr FILES="src/a.ts src/b.ts" PR_TITLE="Add files"',
        cwd: process.cwd(),
        model: "gpt-5.4",
        interactionMode: "build",
        providerOptions: {},
        permissionMode: "auto",
      });

      for (let i = 0; i < 20 && sendTurnMock.mock.calls.length === 0; i++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      expect(sendTurnMock.mock.calls[0][0]).toEqual([{
        type: "text",
        text: 'Draft a PR for src/a.ts src/b.ts titled Add files. Args: FILES="src/a.ts src/b.ts" PR_TITLE="Add files"',
      }]);
      expect(refreshCustomPrompts).toHaveBeenCalledTimes(1);
    } finally {
      NodeFS.rmSync(promptDir, { recursive: true, force: true });
    }
  });

  it("uses selected catalog identity when a Skill and custom prompt share a name", async () => {
    const promptDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "codex-provider-collision-"));
    try {
      const promptPath = NodePath.join(promptDir, "release.md");
      const skillPath = NodePath.join(promptDir, "release-skill", "SKILL.md");
      NodeFS.writeFileSync(promptPath, "Prompt release $ARGUMENTS");
      const prompt = {
        name: "prompts:release",
        nativeName: "release",
        description: "Prompt release",
        kind: "command",
        source: "user",
        providers: ["codex"],
        path: promptPath,
      };
      const skill = {
        name: "prompts:release",
        nativeName: "prompts:release",
        description: "Skill release",
        kind: "skill",
        source: "user",
        providers: ["codex"],
        path: skillPath,
      };
      const provider = makeProvider({
          currentSkills: vi.fn(() => [skill]),
          listModels: vi.fn(async () => []),
          currentPrompts: vi.fn(() => [prompt]),
          refreshCustomPrompts: vi.fn(async () => ({ prompts: [prompt] })),
          refresh: vi.fn(async () => ({ skills: [skill] })),
          onSkillsChanged: vi.fn(() => () => undefined),
          shutdown: vi.fn(async () => undefined),
      });

      await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
        sessionId: "mcode-prompt-collision",
        workspaceId: "workspace-test",
        threadId: "prompt-collision",
        message: "/prompts:release alpha",
        mentions: [{
          id: "command:command:prompts:release",
          kind: "command",
          label: "prompts:release",
          namespace: "command",
          capabilityIdentity: {
            providerId: "codex",
            kind: "customPrompt",
            nativeId: "release",
          },
          range: { start: 0, end: 16 },
        }],
        cwd: process.cwd(),
        model: "gpt-5.4",
        interactionMode: "build",
        providerOptions: {},
        permissionMode: "auto",
      });
      await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
        sessionId: "mcode-skill-collision",
        workspaceId: "workspace-test",
        threadId: "skill-collision",
        message: "/prompts:release beta",
        mentions: [{
          id: "command:skill:prompts:release",
          kind: "command",
          label: "prompts:release",
          namespace: "skill",
          capabilityIdentity: {
            providerId: "codex",
            kind: "skill",
            nativeId: skillPath,
          },
          range: { start: 0, end: 16 },
        }],
        cwd: process.cwd(),
        model: "gpt-5.4",
        interactionMode: "build",
        providerOptions: {},
        permissionMode: "auto",
      });

      for (let i = 0; i < 20 && sendTurnMock.mock.calls.length < 2; i++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      expect(sendTurnMock.mock.calls[0][0]).toEqual([
        { type: "text", text: "Prompt release alpha" },
      ]);
      expect(sendTurnMock.mock.calls[1][0]).toEqual([
        { type: "skill", name: "prompts:release", path: skillPath },
        { type: "text", text: "$prompts:release beta" },
      ]);
    } finally {
      NodeFS.rmSync(promptDir, { recursive: true, force: true });
    }
  });

  it("emits a controlled error when a listed Codex prompt cannot be read", async () => {
    const promptDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "missing-codex-prompt-"));
    try {
      const prompt = {
        name: "prompts:draftpr",
        nativeName: "draftpr",
        description: "Draft a PR",
        kind: "command",
        source: "user",
        providers: ["codex"],
        path: NodePath.join(promptDir, "draftpr.md"),
      };
      const provider = makeProvider({
          currentSkills: vi.fn(() => []),
          listModels: vi.fn(async () => []),
          currentPrompts: vi.fn(() => []),
          refreshCustomPrompts: vi.fn(async () => ({ prompts: [prompt] })),
          refresh: vi.fn(async () => ({ skills: [] })),
          onSkillsChanged: vi.fn(() => () => undefined),
          shutdown: vi.fn(async () => undefined),
      });
      const events: ProviderRuntimeEvent[] = [];
      provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));

      await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
        sessionId: "mcode-missing-prompt",
        workspaceId: "workspace-test",
        threadId: "missing-prompt",
        message: "/prompts:draftpr src/a.ts",
        cwd: process.cwd(),
        model: "gpt-5.4",
        interactionMode: "build",
        providerOptions: {},
        permissionMode: "auto",
      });

      expect(sendTurnMock).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(events).toEqual([
        { deliveryAttempt: 1,
          event: {
            type: AgentEventType.Error,
            threadId: "missing-prompt",
            error: "Could not load Codex prompt /prompts:draftpr. Refresh commands and try again.",
            failure: { kind: "fatal" },
            turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
          },
        },
        { deliveryAttempt: 1, event: { type: AgentEventType.Ended, threadId: "missing-prompt", turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d" } },
      ]));
    } finally {
      NodeFS.rmSync(promptDir, { recursive: true, force: true });
    }
  });

  it("leaves unknown slash commands unchanged", async () => {
    const provider = makeProvider();

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId: "mcode-unknown-slash",
      workspaceId: "workspace-test",
      threadId: "unknown-slash",
      message: "/goal clear",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "auto",
    });

    for (let i = 0; i < 20 && sendTurnMock.mock.calls.length === 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    expect(sendTurnMock.mock.calls[0][0]).toEqual([{ type: "text", text: "/goal clear" }]);
  });

  it("links a selected slash command to its backing file when no native channel matches", async () => {
    const provider = makeProvider();

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId: "mcode-command-link",
      workspaceId: "workspace-test",
      threadId: "command-link",
      message: "/deploy staging",
      mentions: [{
        id: "command:skill:deploy",
        kind: "command",
        label: "deploy",
        namespace: "skill",
        capabilityIdentity: {
          providerId: "codex",
          kind: "skill",
          nativeId: "deploy",
        },
        path: "C:\\skills\\deploy\\SKILL.md",
        range: { start: 0, end: 7 },
      }],
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "auto",
    });

    for (let i = 0; i < 20 && sendTurnMock.mock.calls.length === 0; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    expect(sendTurnMock.mock.calls[0][0]).toEqual([
      { type: "text", text: "[/deploy](C:\\skills\\deploy\\SKILL.md) staging" },
    ]);
  });

  it("closes the mcode session when the attach fails", async () => {
    const submit = vi.fn<(batch: ProviderEventBatch) => Promise<ProviderEventSubmissionReceipt>>().mockResolvedValue(acceptedEventReceipt);
    const close = vi.fn().mockResolvedValue(undefined);
    const events: ProviderRuntimeEvent[] = [];
    const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), {
      attach: vi.fn().mockRejectedValue(new Error("MCP setup failed")),
      close,
    }, { submit });
    provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));

    await provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: schemaValidExecutionId,
      sessionId: "mcode-mcp-failure",
      workspaceId: "workspace-mcp-failure",
      threadId: "mcp-failure",
      message: "hello",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "auto",
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(close).toHaveBeenCalledWith("mcode-mcp-failure");
    expect((provider as unknown as { runtime: { get: (sessionId: string) => unknown } }).runtime.get("mcode-mcp-failure")).toBeDefined();
    expect(appServers.at(-1)?.isAlive).toBe(true);
    expect(sendTurnMock).toHaveBeenCalledTimes(1);
    const failure = submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch))
      .filter((runtimeEvent) => runtimeEvent.event.type === AgentEventType.McpServerStartupStatus);
    expect(failure).toHaveLength(1);
    expect(AgentEventSchema().parse(failure[0]?.event)).toEqual(failure[0]?.event);
    expect(events.some((runtimeEvent) => runtimeEvent.event.type === AgentEventType.Error)).toBe(false);
    expect(events.some((runtimeEvent) => runtimeEvent.event.type === AgentEventType.Ended)).toBe(false);
    await provider.stopSession("mcode-mcp-failure");
  });

  it("continues the first turn when internal MCP startup reports failure", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), {
      attach: vi.fn().mockResolvedValue(mcodeAttachment({ browser: false, threadControl: true, visuals: true })),
      close,
    });
    const events: ProviderRuntimeEvent[] = [];
    provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));

    const send = provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: schemaValidExecutionId,
      sessionId: "mcode-mcp-startup-failure",
      workspaceId: "workspace-mcp-failure",
      threadId: "mcp-startup-failure",
      message: "continue without the failed MCP",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "auto",
    });

    await vi.waitFor(() => expect(appServers.at(-1)).toBeDefined());
    const server = appServers.at(-1)!;
    await server.notify({
      method: "mcpServer/startupStatus/updated",
      params: {
        threadId: "sdk-thread-1",
        name: "mcode",
        status: "failed",
        error: "fixture MCP failed to start",
      },
    });
    await provider.flushCanonicalEvents();

    await send;
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(sendTurnMock).toHaveBeenCalledWith(
      [{ type: "text", text: "continue without the failed MCP" }],
      { model: "gpt-5.4", approvalsReviewer: "user" },
    );
    expect(readConfigMock).not.toHaveBeenCalled();
    expect(server.isAlive).toBe(true);
    expect(close).not.toHaveBeenCalled();
    expect(events).not.toContainEqual(expect.objectContaining({ event: expect.objectContaining({ type: AgentEventType.Error }) }));
    const failures = events.filter((runtimeEvent) => runtimeEvent.event.type === AgentEventType.McpServerStartupStatus);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.event).toMatchObject({
      threadId: "mcp-startup-failure",
      providerId: "codex",
      serverThreadId: "sdk-thread-1",
      name: "mcode",
      status: "failed",
      error: "fixture MCP failed to start",
      turnExecutionId: schemaValidExecutionId,
    });
    expect(AgentEventSchema().parse(failures[0]?.event)).toEqual(failures[0]?.event);
    await provider.stopSession("mcode-mcp-startup-failure");
  });

  it("normalizes a legacy internal MCP error status without duplicating the failure event", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), {
      attach: vi.fn().mockResolvedValue(mcodeAttachment({ browser: false, threadControl: true, visuals: true })),
      close,
    });
    const events: ProviderRuntimeEvent[] = [];
    provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));

    const send = provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: schemaValidExecutionId,
      sessionId: "mcode-mcp-legacy-error",
      workspaceId: "workspace-mcp-legacy-error",
      threadId: "mcp-legacy-error",
      message: "continue after the legacy MCP error",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "auto",
    });

    await vi.waitFor(() => expect(appServers.at(-1)).toBeDefined());
    const server = appServers.at(-1)!;
    await server.notify({
      method: "mcpServer/startupStatus/updated",
      params: {
        threadId: "sdk-thread-1",
        name: "mcode",
        status: "error",
        failureReason: "legacy fixture failure",
      },
    });
    await provider.flushCanonicalEvents();

    await send;
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(sendTurnMock).toHaveBeenCalledWith(
      [{ type: "text", text: "continue after the legacy MCP error" }],
      { model: "gpt-5.4", approvalsReviewer: "user" },
    );
    expect(readConfigMock).not.toHaveBeenCalled();
    expect(server.isAlive).toBe(true);
    expect(close).not.toHaveBeenCalled();
    const failures = events.filter((runtimeEvent) => runtimeEvent.event.type === AgentEventType.McpServerStartupStatus);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.event).toMatchObject({
      status: "failed",
      failureReason: "legacy fixture failure",
      turnExecutionId: schemaValidExecutionId,
    });
    expect(AgentEventSchema().parse(failures[0]?.event)).toEqual(failures[0]?.event);
    expect(events.some((runtimeEvent) => runtimeEvent.event.type === AgentEventType.Error)).toBe(false);
    expect(events.some((runtimeEvent) => runtimeEvent.event.type === AgentEventType.Ended)).toBe(false);
    await provider.stopSession("mcode-mcp-legacy-error");
  });

  it("continues promptly when native internal MCP startup is cancelled", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), {
      attach: vi.fn().mockResolvedValue(mcodeAttachment({ browser: false, threadControl: true, visuals: true })),
      close,
    });
    const events: ProviderRuntimeEvent[] = [];
    provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));

    const send = provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: schemaValidExecutionId,
      sessionId: "mcode-mcp-cancelled",
      workspaceId: "workspace-mcp-cancelled",
      threadId: "mcp-cancelled",
      message: "continue after MCP cancellation",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "auto",
    });

    await vi.waitFor(() => expect(appServers.at(-1)).toBeDefined());
    const server = appServers.at(-1)!;
    await server.notify({
      method: "mcpServer/startupStatus/updated",
      params: {
        threadId: "sdk-thread-1",
        name: "mcode",
        status: "cancelled",
      },
    });
    await provider.flushCanonicalEvents();

    await send;
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(sendTurnMock).toHaveBeenCalledWith(
      [{ type: "text", text: "continue after MCP cancellation" }],
      { model: "gpt-5.4", approvalsReviewer: "user" },
    );
    expect(readConfigMock).not.toHaveBeenCalled();
    expect(server.isAlive).toBe(true);
    expect(close).not.toHaveBeenCalled();
    const statuses = events.filter((runtimeEvent) => runtimeEvent.event.type === AgentEventType.McpServerStartupStatus);
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.event).toMatchObject({
      threadId: "mcp-cancelled",
      providerId: "codex",
      serverThreadId: "sdk-thread-1",
      name: "mcode",
      status: "cancelled",
      turnExecutionId: schemaValidExecutionId,
    });
    expect(AgentEventSchema().parse(statuses[0]?.event)).toEqual(statuses[0]?.event);
    expect(events.some((runtimeEvent) => runtimeEvent.event.type === AgentEventType.Error)).toBe(false);
    expect(events.some((runtimeEvent) => runtimeEvent.event.type === AgentEventType.Ended)).toBe(false);
    expect(events.some((runtimeEvent) => runtimeEvent.event.type === AgentEventType.McpServerStartupStatus && runtimeEvent.event.status === "failed")).toBe(false);
    await provider.stopSession("mcode-mcp-cancelled");
  });

  it.each([
    ["missing registration", { config: { mcp_servers: {} } }, "Codex app-server did not register mcode in effective configuration"],
    ["read failure", new Error("effective config unavailable"), "effective config unavailable"],
  ] as const)("continues when internal MCP effective config has a $0", async (_name, result, expectedError) => {
    const submit = vi.fn<(batch: ProviderEventBatch) => Promise<ProviderEventSubmissionReceipt>>().mockResolvedValue(acceptedEventReceipt);
    if (result instanceof Error) {
      readConfigMock.mockRejectedValue(result);
    } else {
      readConfigMock.mockResolvedValue(result);
    }
    const close = vi.fn().mockResolvedValue(undefined);
    const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), {
      attach: vi.fn().mockResolvedValue(mcodeAttachment({ browser: false, threadControl: true, visuals: true })),
      close,
    }, { submit });
    const events: ProviderRuntimeEvent[] = [];
    provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));

    const sessionId = `mcode-mcp-config-${_name.replaceAll(" ", "-")}`;
    const threadId = `mcp-config-${_name.replaceAll(" ", "-")}`;
    const send = provider.sendTurn({
      turnId: "test-turn",
      turnExecutionId: schemaValidExecutionId,
      sessionId,
      workspaceId: "workspace-mcp-config",
      threadId,
      message: "continue after config verification",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "auto",
    });

    await vi.waitFor(() => expect(appServers.at(-1)).toBeDefined());
    const server = appServers.at(-1)!;
    await server.notify({
      method: "mcpServer/startupStatus/updated",
      params: {
        threadId: "sdk-thread-1",
        name: "mcode",
        status: "ready",
      },
    });
    await provider.flushCanonicalEvents();

    await send;
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(readConfigMock).toHaveBeenCalledTimes(1);
    expect(sendTurnMock).toHaveBeenCalledWith(
      [{ type: "text", text: "continue after config verification" }],
      { model: "gpt-5.4", approvalsReviewer: "user" },
    );
    expect(server.isAlive).toBe(true);
    expect(close).toHaveBeenCalledWith(sessionId);
    const failures = submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch))
      .filter((runtimeEvent) => runtimeEvent.event.type === AgentEventType.McpServerStartupStatus && runtimeEvent.event.status === "failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]?.event).toMatchObject({
      threadId,
      providerId: "codex",
      serverThreadId: "sdk-thread-1",
      name: "mcode",
      status: "failed",
      error: expectedError,
      turnExecutionId: schemaValidExecutionId,
    });
    expect(AgentEventSchema().parse(failures[0]?.event)).toEqual(failures[0]?.event);
    expect(events.some((runtimeEvent) => runtimeEvent.event.type === AgentEventType.Error)).toBe(false);
    expect(events.some((runtimeEvent) => runtimeEvent.event.type === AgentEventType.Ended)).toBe(false);
    await provider.stopSession(sessionId);
  });

  it("restarts a pooled session and attaches again once its Browser credential expires", async () => {
    const attach = vi.fn().mockImplementation(async () => mcodeAttachment());
    const provider = makeProvider(undefined, configuredLease(), { attach });
    const request = {
      turnId: "test-turn",
      turnExecutionId: "755083ae-6cb3-45dd-810e-7b86bb3de89d",
      sessionId,
      workspaceId: "workspace-test",
      threadId,
      message: "inspect the page",
      cwd: process.cwd(),
      model: "gpt-5.4",
      interactionMode: "build",
      providerOptions: {},
      permissionMode: "supervised",
    };

    const first = provider.sendTurn(request);
    await vi.waitFor(() => expect(appServers).toHaveLength(1));
    await emitMcpStartup(appServers[0]!, "mcode", "ready");
    await first;

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 60_000);
      const second = provider.sendTurn({ ...request, turnExecutionId: "59bc6e42-5312-4482-89ad-6730967bcc84" });
      await vi.waitFor(() => expect(appServers).toHaveLength(2));
      await emitMcpStartup(appServers[1]!, "mcode", "ready");
      await second;
    } finally {
      vi.useRealTimers();
    }

    expect(attach).toHaveBeenCalledTimes(2);
    await provider.stopSession(sessionId);
  });

  it("continues after an internal MCP startup timeout and keeps the authority open", async () => {
    vi.useFakeTimers();
    try {
      readConfigMock.mockImplementation(() => new Promise(() => undefined));
      const submit = vi.fn<(batch: ProviderEventBatch) => Promise<ProviderEventSubmissionReceipt>>().mockResolvedValue(acceptedEventReceipt);
      const close = vi.fn().mockResolvedValue(undefined);
      const provider = makeProvider(undefined, new BrowserAutomationSessionLease(), {
        attach: vi.fn().mockResolvedValue(mcodeAttachment({ browser: false, threadControl: true, visuals: true })),
        close,
      }, { submit });
      const events: ProviderRuntimeEvent[] = [];
      provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));

      const send = provider.sendTurn({
        turnId: "test-turn",
        turnExecutionId: schemaValidExecutionId,
        sessionId: "mcode-mcp-startup-timeout",
        workspaceId: "workspace-mcp-timeout",
        threadId: "mcp-startup-timeout",
        message: "hello",
        cwd: process.cwd(),
        model: "gpt-5.4",
        interactionMode: "build",
        providerOptions: {},
        permissionMode: "auto",
      });

      await vi.advanceTimersByTimeAsync(10_000);
      await send;
      await vi.runOnlyPendingTimersAsync();
      await Promise.resolve();

      expect(close).not.toHaveBeenCalled();
      expect(appServers.at(-1)?.isAlive).toBe(true);
      expect(sendTurnMock).toHaveBeenCalledWith(
        [{ type: "text", text: "hello" }],
        { model: "gpt-5.4", approvalsReviewer: "user" },
      );
      expect(readConfigMock).not.toHaveBeenCalled();
      const failures = submittedRuntimeEvents(submit.mock.calls.map(([batch]) => batch))
        .filter((runtimeEvent) => runtimeEvent.event.type === AgentEventType.McpServerStartupStatus);
      expect(failures).toHaveLength(1);
      expect(failures[0]?.event).toMatchObject({
        threadId: "mcp-startup-timeout",
        providerId: "codex",
        serverThreadId: "sdk-thread-1",
        name: "mcode",
        status: "failed",
        error: "Codex mcode MCP startup timed out",
        turnExecutionId: schemaValidExecutionId,
      });
      expect(AgentEventSchema().parse(failures[0]?.event)).toEqual(failures[0]?.event);
      expect(events.some((runtimeEvent) => runtimeEvent.event.type === AgentEventType.Error)).toBe(false);
      expect(events.some((runtimeEvent) => runtimeEvent.event.type === AgentEventType.Ended)).toBe(false);
      await provider.stopSession("mcode-mcp-startup-timeout");
    } finally {
      vi.useRealTimers();
    }
  });
});
