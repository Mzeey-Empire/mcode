import { createMockMessage, createMockThread } from "@mcode/contracts/testing";
// @vitest-environment jsdom
import type { AgentEvent } from "@mcode/contracts/events/agent-event";
import {
  resetThreadStoreForTests,
  getTestActiveMessages,
  getTestThreadToolCalls,
  getTestThreadError,
  getTestThreadLastFallback,
  readThreadField,
} from "@/stores/thread-store-test-utils";
import { createEmptyThreadRecord, patchThreadRecord, type ThreadRecord } from "@/stores/thread-record";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { countActiveSubagentCalls, useThreadStore } from "@/stores/threadStore";
import { mockTransport } from "./mocks/transport";
import { useWorkspaceStore } from "@/features/projects/state/workspaceStore";
import { useToastStore } from "@/stores/toastStore";
import { useTaskStore } from "@/stores/taskStore";
import { SnapshotBuilder } from "@/features/conversation/hydration/snapshot-builder";
import { persistedTurnDurationMs } from "@/features/conversation/turn/turn-summary";
import { mergedNames, stepChildren } from "@/features/conversation/narrative/step-children";

vi.mock("@/transport", async () => ({
  ...(await vi.importActual("@/transport")),
  getTransport: () => mockTransport,
}));

describe("handleAgentEvent branches", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useWorkspaceStore.setState({
      activeThreadId: "thread-1",
      threads: [createMockThread({ id: "thread-1" })],
    });
    useTaskStore.setState({ tasksByThread: {} });
    resetThreadStoreForTests({
      currentThreadId: "thread-1",
      runningThreadIds: new Set(["thread-1"]),
      records: new Map<string, ThreadRecord>([
        [
          "thread-1",
          {
            ...createEmptyThreadRecord(),
            messages: [],
            loading: false,
            agentStartTime: new Date("2026-01-01T00:00:00Z").getTime(),
          },
        ],
      ]),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("publishes a visual system message once without retaining it as a session notice", () => {
    const event: Extract<AgentEvent, { type: "system" }> = {
      type: "system", threadId: "thread-1", subtype: "mcode.visual", message: "Visual: Latency",
      messageId: "09201c64-30cf-4ef3-b58d-cecb05834856",
      visual: { title: "Latency", html: "<svg><rect/></svg>", maxHeight: 720 },
    };
    useThreadStore.getState().handleAgentEvent(event);
    useThreadStore.getState().handleAgentEvent(event);
    expect(getTestActiveMessages()).toMatchObject([
      { id: event.messageId, role: "system", content: "Visual: Latency",
        visual: { title: "Latency", html: "<svg><rect/></svg>", maxHeight: 720 } },
    ]);
    expect(getTestActiveMessages()).toHaveLength(1);
    expect(readThreadField("thread-1", (record) => record.sessionNotices)).toEqual([]);
  });

  it("carries a live visual placement onto the visual's message", () => {
    useThreadStore.getState().handleAgentEvent({
      type: "system", threadId: "thread-1", subtype: "mcode.visual", message: "Visual: Inline",
      messageId: "4b8f3f7e-7c1e-4a55-9f8a-0d6a2f1c9b31",
      visual: { title: "Inline", html: "<p/>", maxHeight: 720 }, visualPlacement: "inline",
    });
    expect(getTestActiveMessages()).toMatchObject([{ id: "4b8f3f7e-7c1e-4a55-9f8a-0d6a2f1c9b31", visualPlacement: "inline" }]);
  });

  it("session.error clears thread running state and sets error", () => {
    useThreadStore.getState().handleAgentEvent({ type: "error", threadId: "thread-1", error: "Out of tokens", failure: { kind: "fatal" } });

    const state = useThreadStore.getState();
    expect(state.runningThreadIds.has("thread-1")).toBe(false);
    expect(getTestThreadError("thread-1")).toBe("Out of tokens");
    expect(readThreadField("thread-1", (record) => record.runtimePhase)).toBe("errored");
    expect(useWorkspaceStore.getState().threads[0]?.status).toBe("errored");
  });

  it("interrupts the thread without an error when a usage limit stops the turn", () => {
    useThreadStore.getState().handleAgentEvent({ type: "error", threadId: "thread-1", error: "Usage limit reached",
      failure: { kind: "usage_limit", limitType: "five_hour" } });

    expect(useThreadStore.getState().runningThreadIds.has("thread-1")).toBe(false);
    expect(getTestThreadError("thread-1")).toBeUndefined();
    expect(readThreadField("thread-1", (record) => record.runtimePhase)).toBe("interrupted");
    expect(useWorkspaceStore.getState().threads[0]?.status).toBe("interrupted");
  });

  it("keeps retry state through retry events and clears it on the next provider event", () => {
    const handle = useThreadStore.getState().handleAgentEvent;
    const retryState = () => readThreadField("thread-1", (record) => ({ rateLimit: record.rateLimit, apiRetry: record.apiRetry }));
    handle({ type: "rateLimited", threadId: "thread-1", active: true, retryAfterMs: 30000 } as AgentEvent);
    handle({ type: "apiRetry", threadId: "thread-1", reason: "rate_limit", attempt: 1 } as AgentEvent);
    expect(retryState()).toEqual({ rateLimit: { retryAfterMs: 30000 }, apiRetry: {} });

    handle({ type: "rateLimited", threadId: "thread-1", active: true, retryAfterMs: 20000 } as AgentEvent);
    expect(retryState()).toEqual({ rateLimit: { retryAfterMs: 20000 }, apiRetry: undefined });

    handle({ type: "textDelta", threadId: "thread-1", delta: "back online" } as AgentEvent);
    expect(retryState()).toEqual({ rateLimit: undefined, apiRetry: undefined });
  });

  it("session.system sdk_session_invalidated appends a reset hairline message", () => {
    useThreadStore.getState().handleAgentEvent({ type: "system", threadId: "thread-1", subtype: "sdk_session_invalidated" } as AgentEvent);

    const messages = getTestActiveMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("system");
    expect(messages[0].content).toBe(
      "Session reset. Earlier context cleared. Send again to continue.",
    );
  });

  it("shows a bounded provider-neutral system notice", () => {
    useThreadStore.getState().handleAgentEvent({
      type: "system",
      threadId: "thread-1",
      subtype: "provider.notice.configuration",
      message: "The provider reported a configuration update that may require attention.",
    } as AgentEvent);

    expect(getTestActiveMessages()).toMatchObject([{
      role: "system",
      content: "The provider reported a configuration update that may require attention.",
    }]);
  });

  it("handles reroutes and provider notices through canonical contracts", () => {
    const handle = useThreadStore.getState().handleAgentEvent;
    handle({
      type: "modelFallback",
      threadId: "thread-1",
      requestedModel: "anthropic/claude-opus-4-6",
      actualModel: "anthropic/claude-sonnet-4-6",
    } as AgentEvent);
    handle({ type: "system", threadId: "thread-1", subtype: "provider.notice.warning", message: "Provider warning: disk almost full" } as AgentEvent);
    handle({ type: "system", threadId: "thread-1", subtype: "provider.notice.authentication-required", message: "Authentication is required before the provider can continue." } as AgentEvent);

    expect(getTestActiveMessages()).toMatchObject([
      { role: "system", content: "Provider warning: disk almost full" },
      { role: "system", content: "Authentication is required before the provider can continue." },
    ]);
    expect(getTestThreadLastFallback("thread-1")).toEqual({
      requestedModel: "anthropic/claude-opus-4-6",
      actualModel: "anthropic/claude-sonnet-4-6",
    });
  });

  it("shows one row for an unknown provider diagnostic without touching thread state", () => {
    useThreadStore.setState((state) => ({
      records: patchThreadRecord(state.records, "thread-1", { runtimePhase: "running" as const }),
    }));
    useThreadStore.getState().handleAgentEvent({
      type: "system",
      threadId: "thread-1",
      subtype: "provider.notice.unknown-event",
      message: "The provider sent an update this client does not recognize. The thread continues normally.",
    } as AgentEvent);

    expect(getTestActiveMessages()).toMatchObject([{
      role: "system",
      content: "The provider sent an update this client does not recognize. The thread continues normally.",
    }]);
    expect(readThreadField("thread-1", (record) => record.runtimePhase)).toBe("running");
    expect(useThreadStore.getState().runningThreadIds.has("thread-1")).toBe(true);
  });

  it("does not duplicate a persisted provider notice after reconnect delivery", () => {
    const handle = useThreadStore.getState().handleAgentEvent;
    const event = {
      type: "system" as const,
      threadId: "thread-1",
      subtype: "provider.notice.warning",
      message: "Disk space is low.",
      messageId: "d2d3f8a6-2a49-4e33-b038-a40ce92f9519",
    };
    handle(event);
    handle(event);

    expect(getTestActiveMessages()).toMatchObject([{ id: event.messageId, content: event.message }]);
    expect(getTestActiveMessages()).toHaveLength(1);
  });

  it("retains reroute metadata in the Composer collection without a duplicate toast", () => {
    useToastStore.setState({ toasts: [] });
    const event = {
      type: "system",
      threadId: "thread-1",
      subtype: "provider.notice.model-rerouted",
      message: "Codex rerouted this turn from gpt-5 to gpt-5-safe.",
      messageId: "server-receipt-1",
      systemNotice: { kind: "model-rerouted", presentation: "toast", scope: "turn", sessionId: "session-1", noticeKey: "turn-reroute-1", fromModel: "gpt-5", toModel: "gpt-5-safe", reason: "safety" },
    } as const;
    useThreadStore.getState().handleAgentEvent({ ...event, messageId: "server-receipt-2" });
    useThreadStore.getState().handleAgentEvent(event);

    expect(getTestActiveMessages()).toMatchObject([{
      content: "Codex rerouted this turn from gpt-5 to gpt-5-safe.",
      systemNotice: { kind: "model-rerouted", presentation: "toast" },
    }]);
    expect(getTestActiveMessages()).toHaveLength(1);
    expect(useThreadStore.getState().records.get("thread-1")!.sessionNotices).toMatchObject([{
      content: event.message,
      systemNotice: { kind: "model-rerouted", sessionId: "session-1" },
    }]);
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it("replaces a live planned-restart success with its later failure at the server sequence", () => {
    const systemNotice = { kind: "diagnostic", presentation: "timeline", noticeKey: "planned-restart:turn-1" } as const;
    const event = { type: "system", threadId: "thread-1", subtype: "planned-restart.notice", systemNotice } as const;
    useThreadStore.getState().handleAgentEvent({ ...event, message: "Woke after Mcode restarted", messageId: "8f0b6d1e-5d36-4f60-9f0e-0b6c9a1d0a01", sequence: 3 });
    useThreadStore.getState().handleAgentEvent({ ...event, message: "Could not wake after Mcode restarted", messageId: "8f0b6d1e-5d36-4f60-9f0e-0b6c9a1d0a02", sequence: 7 });

    expect(getTestActiveMessages().map(({ content, sequence }) => ({ content, sequence })))
      .toEqual([{ content: "Could not wake after Mcode restarted", sequence: 7 }]);
  });

  it("retains current-session configuration notices for the Composer and clears a replaced session", () => {
    const event = { type: "system", threadId: "thread-1", subtype: "provider.notice.configuration", message: "Fix <config>", messageId: "config-1", systemNotice: { kind: "configuration", presentation: "timeline", scope: "session", sessionId: "session-1", noticeKey: "config-key", configPath: "C:/config.toml", configRange: { startLine: 2, startColumn: 3, endLine: 2, endColumn: 9 } } } as const;
    useThreadStore.getState().handleAgentEvent(event);
    useThreadStore.getState().handleAgentEvent({ ...event, messageId: "config-duplicate" });
    const sessionNotices = useThreadStore.getState().records.get("thread-1")!.sessionNotices;
    expect(getTestActiveMessages()).toEqual([]);
    expect(sessionNotices).toMatchObject([{ content: "Fix <config>", systemNotice: event.systemNotice }]);
    const patch = new SnapshotBuilder().build({ messages: [], sessionNotices, hasMore: false });
    useThreadStore.setState((state) => ({ records: patchThreadRecord(state.records, "thread-1", patch) }));
    useThreadStore.getState().handleAgentEvent({ ...event, subtype: "provider.session.started", message: undefined });
    expect(useThreadStore.getState().records.get("thread-1")!.sessionNotices).toEqual(sessionNotices);
    useThreadStore.getState().handleAgentEvent({ ...event, subtype: "provider.session.started", message: undefined, systemNotice: { ...event.systemNotice, sessionId: "session-2" } });
    expect(useThreadStore.getState().records.get("thread-1")!.sessionNotices).toEqual([]);
    expect(getTestActiveMessages()).toEqual([]);
    useThreadStore.getState().handleAgentEvent({
      type: "system",
      threadId: "thread-1",
      subtype: "provider.session.started",
    });
    expect(useThreadStore.getState().records.get("thread-1")!.noticeSessionId).toBeNull();
    expect(useThreadStore.getState().records.get("thread-1")!.sessionNotices).toEqual([]);
  });

  it("keeps a current turn notice in the Composer collection while retaining its timeline row", () => {
    const event = {
      type: "system" as const,
      threadId: "thread-1",
      subtype: "provider.notice.warning",
      message: "Review the provider warning.",
      messageId: "turn-warning",
      systemNotice: {
        kind: "warning" as const,
        presentation: "timeline" as const,
        scope: "turn" as const,
        sessionId: "session-1",
        noticeKey: "turn-warning",
      },
    };

    useThreadStore.getState().handleAgentEvent(event);
    expect(getTestActiveMessages()).toMatchObject([{ id: "turn-warning", content: event.message }]);
    expect(useThreadStore.getState().records.get("thread-1")!.sessionNotices)
      .toMatchObject([{ id: "turn-warning", content: event.message }]);

    useThreadStore.getState().handleAgentEvent({
      ...event,
      subtype: "provider.session.started",
      message: undefined,
    });
    expect(getTestActiveMessages()).toMatchObject([{ id: "turn-warning", content: event.message }]);
    expect(useThreadStore.getState().records.get("thread-1")!.sessionNotices)
      .toMatchObject([{ id: "turn-warning", content: event.message }]);
  });

  it("keeps a repeated boundary and rejects a late notice from an older session", () => {
    const currentSession = "session-current";
    useThreadStore.getState().handleAgentEvent({
      type: "system",
      threadId: "thread-1",
      subtype: "provider.session.started",
      systemNotice: {
        kind: "diagnostic",
        presentation: "timeline",
        sessionId: currentSession,
      },
    });
    useThreadStore.getState().handleAgentEvent({
      type: "system",
      threadId: "thread-1",
      subtype: "provider.session.started",
      systemNotice: {
        kind: "diagnostic",
        presentation: "timeline",
        sessionId: currentSession,
      },
    });
    useThreadStore.getState().handleAgentEvent({
      type: "system",
      threadId: "thread-1",
      subtype: "provider.notice.warning",
      message: "Late warning from an earlier session.",
      messageId: "late-warning",
      systemNotice: {
        kind: "warning",
        presentation: "timeline",
        scope: "turn",
        sessionId: "session-old",
        noticeKey: "late-warning",
      },
    });

    expect(useThreadStore.getState().records.get("thread-1")!.sessionNotices).toEqual([]);
    expect(getTestActiveMessages()).toMatchObject([{ id: "late-warning" }]);
  });

  it("uses hydrated current-session notices to reject a late older-session event", () => {
    const current = createMockMessage({
      id: "hydrated-current",
      thread_id: "thread-1",
      role: "system",
      content: "Current provider notice.",
      systemNotice: {
        kind: "warning",
        presentation: "timeline",
        scope: "turn",
        sessionId: "session-current",
        noticeKey: "hydrated-current",
      },
    });
    useThreadStore.setState((state) => ({
      records: patchThreadRecord(state.records, "thread-1", { sessionNotices: [current] }),
    }));

    useThreadStore.getState().handleAgentEvent({
      type: "system",
      threadId: "thread-1",
      subtype: "provider.notice.warning",
      message: "Late warning from an earlier session.",
      messageId: "late-warning",
      systemNotice: {
        kind: "warning",
        presentation: "timeline",
        scope: "turn",
        sessionId: "session-old",
        noticeKey: "late-warning",
      },
    });

    expect(useThreadStore.getState().records.get("thread-1")!.sessionNotices).toEqual([current]);
    expect(getTestActiveMessages()).toMatchObject([{ id: "late-warning" }]);
  });

  it("keeps a background reroute in its thread without interrupting the active thread", () => {
    useToastStore.setState({ toasts: [] });
    useWorkspaceStore.setState({ activeThreadId: "other-thread" });
    useThreadStore.getState().handleAgentEvent({
      type: "system",
      threadId: "thread-1",
      subtype: "provider.notice.model-rerouted",
      message: "Codex rerouted this turn.",
      messageId: "2ed71b20-e3c7-41fb-8dfe-8f4c4b27b89b",
      systemNotice: { kind: "model-rerouted", presentation: "toast" },
    });
    expect(getTestActiveMessages()).toHaveLength(1);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it("does not let a late reroute replace the current provider session", () => {
    const handle = useThreadStore.getState().handleAgentEvent;
    const reroute = (sessionId: string, messageId: string, message: string) => ({
      type: "system" as const,
      threadId: "thread-1",
      subtype: "provider.notice.model-rerouted",
      messageId,
      message,
      systemNotice: {
        kind: "model-rerouted" as const,
        presentation: "toast" as const,
        scope: "turn" as const,
        sessionId,
        noticeKey: `reroute-${messageId}`,
      },
    });
    handle({
      type: "system",
      threadId: "thread-1",
      subtype: "provider.session.started",
      systemNotice: { kind: "diagnostic", presentation: "timeline", sessionId: "old-session" },
    });
    handle(reroute("old-session", "old-reroute", "Old model changed."));
    handle({
      type: "system",
      threadId: "thread-1",
      subtype: "provider.session.started",
      systemNotice: { kind: "diagnostic", presentation: "timeline", sessionId: "current-session" },
    });
    handle(reroute("current-session", "current-reroute", "Current model changed."));
    handle(reroute("old-session", "late-reroute", "Late old model changed."));

    const current = getTestActiveMessages().find((message) =>
      message.systemNotice?.sessionId === "current-session");
    expect(current?.content).toBe("Current model changed.");
    expect(useThreadStore.getState().records.get("thread-1")!.sessionNotices)
      .toMatchObject([{ id: "current-reroute" }]);
  });

  it("session.system with an unknown subtype appends no message", () => {
    useThreadStore.getState().handleAgentEvent({ type: "system", threadId: "thread-1", subtype: "some_other_subtype" } as AgentEvent);

    expect(getTestActiveMessages()).toHaveLength(0);
  });

  it("session.turnComplete without streaming content clears state only", () => {
    useThreadStore.getState().handleAgentEvent({ type: "turnComplete", threadId: "thread-1", reason: "end_turn", costUsd: null, tokensIn: 0, tokensOut: 0 } as AgentEvent);
    vi.runAllTimers();

    const state = useThreadStore.getState();
    expect(getTestActiveMessages()).toHaveLength(0);
    expect(state.runningThreadIds.has("thread-1")).toBe(false);
  });

  it("writes a late persisted hook to durable narrative without changing live hooks", () => {
    useThreadStore.setState((state) => ({
      records: patchThreadRecord(state.records, "thread-1", (record) => ({
        narrativeByMessage: {
          ...record.narrativeByMessage,
          "assistant-persisted": { tools: [], thoughts: [], approvals: [], hooks: [] },
        },
      })),
    }));
    useThreadStore.getState().handleAgentEvent({
      type: "hookStarted",
      threadId: "thread-1",
      hookName: "live-hook",
      hookType: "stop",
    } as AgentEvent);

    useThreadStore.getState().handleAgentEvent({
      type: "hookCompleted",
      threadId: "thread-1",
      hookName: "late-hook",
      exitCode: 0,
      durationMs: 12,
      didBlock: false,
      persistedMessageId: "assistant-persisted",
      persistedHookId: "late-hook-id",
    } as AgentEvent);

    expect(readThreadField("thread-1", (record) => record.hooks)).toEqual([
      expect.objectContaining({ hookName: "live-hook", status: "running" }),
    ]);
    expect(readThreadField(
      "thread-1",
      (record) => record.narrativeByMessage["assistant-persisted"]?.hooks,
    )).toEqual([
      expect.objectContaining({ id: "late-hook-id", hook_name: "late-hook", duration_ms: 12 }),
    ]);
  });

  it.each([
    ["a follow-up without a status", {}],
    ["a status follow-up", { status: "running" }],
  ])("reclassifies a live Codex command as a file read from %s", (_name, followUp) => {
    const dispatch = (event: Record<string, unknown>): void => {
      useThreadStore.getState().handleAgentEvent({ threadId: "thread-1", ...event } as AgentEvent);
    };
    const command = { type: "toolUse", toolCallId: "codex-read", toolName: "command_execution", toolInput: { command: "cat src/codex.ts" } };
    dispatch({ ...command, kind: "shell", subject: { command: "cat src/codex.ts" } });
    dispatch({ ...command, ...followUp, kind: "read", subject: { paths: ["src/codex.ts"] } });
    dispatch({ type: "toolUse", toolCallId: "claude-read", toolName: "Read", toolInput: { file_path: "src/claude.ts" } });
    for (const toolCallId of ["codex-read", "claude-read"]) dispatch({ type: "toolResult", toolCallId, output: "ok", isError: false });

    const children = stepChildren({ calls: getTestThreadToolCalls("thread-1") });
    expect(children).toHaveLength(1);
    if (children[0]?.kind !== "merged") throw new Error("Expected a merged read step");
    expect(children[0].callKind).toBe("read");
    expect(mergedNames(children[0].calls)).toEqual(["src/codex.ts", "src/claude.ts"]);
  });

  describe("background tool calls", () => {
    const heldRecord = {
      id: "agent-bg", message_id: "assistant-persisted", parent_tool_call_id: null, tool_name: "Agent",
      input_summary: "{}", output_summary: "", status: "running" as const, background: true,
      started_at: "2026-01-01T00:00:00.000Z", completed_at: null, sort_order: 1,
    };

    const dispatch = (event: Record<string, unknown>): void => {
      useThreadStore.getState().handleAgentEvent({ threadId: "thread-1", ...event } as AgentEvent);
    };

    const launchBackgroundAgent = (): void => {
      useThreadStore.setState((state) => ({
        records: patchThreadRecord(state.records, "thread-1", { runtimePhase: "running" as const }),
      }));
      dispatch({ type: "toolUse", toolCallId: "agent-bg", toolName: "Agent", toolInput: { prompt: "survey" } });
      dispatch({ type: "toolBackgrounded", toolCallId: "agent-bg" });
    };

    const seedPersistedNarrative = (): void => {
      useThreadStore.setState((state) => ({
        records: patchThreadRecord(state.records, "thread-1", (record) => ({
          narrativeByMessage: {
            ...record.narrativeByMessage,
            "assistant-persisted": { tools: [heldRecord], thoughts: [], approvals: [], hooks: [] },
          },
        })),
      }));
    };

    const persistedTools = () => readThreadField(
      "thread-1",
      (record) => record.narrativeByMessage["assistant-persisted"]?.tools,
    );

    it("keeps the Agent row running across turn end while settling its foreground siblings", () => {
      launchBackgroundAgent();
      dispatch({ type: "toolUse", toolCallId: "read-1", toolName: "Read", toolInput: { path: "/a" } });

      dispatch({ type: "turnComplete", reason: "end_turn", costUsd: null, tokensIn: 0, tokensOut: 0 });
      vi.runAllTimers();

      expect(getTestThreadToolCalls("thread-1")).toEqual([
        expect.objectContaining({ id: "agent-bg", background: true, isComplete: false }),
        expect.objectContaining({ id: "read-1", isComplete: true }),
      ]);
      expect(countActiveSubagentCalls(getTestThreadToolCalls("thread-1"))).toBe(1);
    });

    it.each([
      { outcome: "completed", event: { isError: false }, status: "completed", live: { isError: false } },
      { outcome: "failed", event: { isError: true }, status: "failed", live: { isError: true } },
      { outcome: "stopped", event: { isError: false, cancelled: true }, status: "cancelled", live: { isCancelled: true } },
    ])("settles the live and persisted row from a late $outcome result", ({ event, status, live }) => {
      launchBackgroundAgent();
      dispatch({ type: "turnComplete", reason: "end_turn", costUsd: null, tokensIn: 0, tokensOut: 0 });
      vi.runAllTimers();
      seedPersistedNarrative();

      dispatch({ type: "toolResult", toolCallId: "agent-bg", output: "Survey done", persistedMessageId: "assistant-persisted", ...event });

      expect(getTestThreadToolCalls("thread-1")).toEqual([
        expect.objectContaining({ id: "agent-bg", isComplete: true, output: "Survey done", ...live }),
      ]);
      expect(persistedTools()).toEqual([
        expect.objectContaining({ id: "agent-bg", status, output_summary: "Survey done", completed_at: expect.any(String) }),
      ]);
    });

    it("leaves a background agent's steps running at turn end, then settles them with its late result", () => {
      launchBackgroundAgent();
      dispatch({ type: "toolUse", toolCallId: "step", toolName: "Bash", toolInput: { command: "ls" }, parentToolCallId: "agent-bg" });
      dispatch({ type: "toolUse", toolCallId: "nested", toolName: "Read", toolInput: { path: "/a" }, parentToolCallId: "step" });

      dispatch({ type: "turnComplete", reason: "end_turn", costUsd: null, tokensIn: 0, tokensOut: 0 });
      vi.runAllTimers();

      expect(getTestThreadToolCalls("thread-1")).toEqual([
        expect.objectContaining({ id: "agent-bg", isComplete: false }),
        expect.objectContaining({ id: "step", isComplete: false }),
        expect.objectContaining({ id: "nested", isComplete: false }),
      ]);

      const step = { ...heldRecord, id: "step", parent_tool_call_id: "agent-bg", tool_name: "Bash", background: false, sort_order: 2 };
      useThreadStore.setState((state) => ({
        records: patchThreadRecord(state.records, "thread-1", (record) => ({
          narrativeByMessage: {
            ...record.narrativeByMessage,
            "assistant-persisted": { tools: [heldRecord, step], thoughts: [], approvals: [], hooks: [] },
          },
        })),
      }));
      dispatch({ type: "toolResult", toolCallId: "agent-bg", output: "Stopped", isError: false, cancelled: true, persistedMessageId: "assistant-persisted" });

      expect(getTestThreadToolCalls("thread-1")).toEqual([
        expect.objectContaining({ id: "agent-bg", isComplete: true, isCancelled: true, output: "Stopped" }),
        expect.objectContaining({ id: "step", isComplete: true, isCancelled: true, output: null }),
        expect.objectContaining({ id: "nested", isComplete: true, isCancelled: true }),
      ]);
      expect(persistedTools()).toEqual([
        expect.objectContaining({ id: "agent-bg", status: "cancelled" }),
        expect.objectContaining({ id: "step", status: "cancelled", output_summary: "", completed_at: expect.any(String) }),
      ]);
    });

    it("keeps the finished turn's duration when its background call settles minutes later", () => {
      const read = { id: "read-1", message_id: "assistant-persisted", parent_tool_call_id: null, tool_name: "Read",
        input_summary: "/a", output_summary: "ok", status: "completed" as const,
        started_at: "2026-01-01T00:00:01.000Z", completed_at: "2026-01-01T00:00:05.000Z", sort_order: 0 };
      useThreadStore.setState((state) => ({
        records: patchThreadRecord(state.records, "thread-1", (record) => ({
          narrativeByMessage: {
            ...record.narrativeByMessage,
            "assistant-persisted": { tools: [read, heldRecord], thoughts: [], approvals: [], hooks: [] },
          },
        })),
      }));
      vi.setSystemTime(new Date("2026-01-01T00:10:00.000Z"));

      dispatch({ type: "toolResult", toolCallId: "agent-bg", output: "Survey done", isError: false, persistedMessageId: "assistant-persisted" });

      const tools = persistedTools() ?? [];
      expect(tools).toEqual([
        expect.objectContaining({ id: "read-1" }),
        expect.objectContaining({ id: "agent-bg", status: "completed", background: true, completed_at: "2026-01-01T00:10:00.000Z" }),
      ]);
      expect(persistedTurnDurationMs({ tools, thoughts: [] })).toBe(5_000);
    });

    it("never lets a late result settle a different running call, and ignores its redelivery", () => {
      seedPersistedNarrative();
      dispatch({ type: "toolUse", toolCallId: "wake-read", toolName: "Read", toolInput: { path: "/b" } });
      const late = { type: "toolResult", toolCallId: "agent-bg", output: "Survey done", isError: false, persistedMessageId: "assistant-persisted" };

      dispatch(late);
      const settled = persistedTools();
      dispatch({ ...late, output: "redelivered" });

      expect(getTestThreadToolCalls("thread-1")).toEqual([
        expect.objectContaining({ id: "wake-read", isComplete: false, output: null }),
      ]);
      expect(persistedTools()).toBe(settled);
      expect(settled).toEqual([expect.objectContaining({ status: "completed", output_summary: "Survey done" })]);
    });

    it("does not let an id-less fallback result complete a background call", () => {
      launchBackgroundAgent();

      dispatch({ type: "toolResult", toolCallId: "unknown-call", output: "stray", isError: false });

      expect(getTestThreadToolCalls("thread-1")).toEqual([
        expect.objectContaining({ id: "agent-bg", isComplete: false }),
      ]);
    });
  });

  it("flushes same-frame textDelta before turnComplete persists assistant content", () => {
    useThreadStore.getState().handleAgentEvent({
      type: "textDelta",
      threadId: "thread-1",
      delta: "final assistant answer",
      isFinalResponse: true,
    } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({
      type: "turnComplete",
      threadId: "thread-1",
      reason: "end_turn",
      costUsd: null,
      tokensIn: 0,
      tokensOut: 0,
    } as AgentEvent);

    expect(getTestActiveMessages().find((message) => message.role === "assistant")?.content)
      .toBe("final assistant answer");
  });

  it("flushes same-frame background textDelta before turnComplete persists content", () => {
    const backgroundThreadId = "thread-background-complete";
    resetThreadStoreForTests({
      currentThreadId: "thread-1",
      runningThreadIds: new Set(["thread-1", backgroundThreadId]),
      records: new Map<string, ThreadRecord>([
        ["thread-1", { ...createEmptyThreadRecord() }],
        [backgroundThreadId, { ...createEmptyThreadRecord() }],
      ]),
    });

    useThreadStore.getState().handleAgentEvent({
      type: "textDelta",
      threadId: backgroundThreadId,
      delta: "background final answer",
      isFinalResponse: true,
    } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({
      type: "turnComplete",
      threadId: backgroundThreadId,
      reason: "end_turn",
      costUsd: null,
      tokensIn: 0,
      tokensOut: 0,
    } as AgentEvent);

    expect(readThreadField(backgroundThreadId, (thread) => thread.messages)
      .find((message) => message.role === "assistant")?.content)
      .toBe("background final answer");
  });

  it("session.toolUse adds tool call to toolCallsByThread", () => {
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "tc1", toolName: "Read", toolInput: { path: "/foo" } } as AgentEvent);
    vi.runAllTimers();

    const calls = getTestThreadToolCalls("thread-1");
    expect(calls).toHaveLength(1);
    expect(calls[0].toolName).toBe("Read");
    expect(calls[0].id).toBe("tc1");
    expect(calls[0].toolInput).toEqual({ path: "/foo" });
    expect(calls[0].isComplete).toBe(false);
  });

  it("does not reapply a stable publication after thread rehydration and a server restart", () => {
    const threadId = "thread-stable-publication";
    const executionId = "00000000-0000-4000-8000-000000000001";
    const publicationId = "2";
    const key = `mcode-agent-publication-v2:${threadId}`;
    sessionStorage.removeItem(key);
    try {
      resetThreadStoreForTests({ currentThreadId: threadId,
        runningThreadIds: new Set([threadId]),
        records: new Map([[threadId, { ...createEmptyThreadRecord(), runtimePhase: "running",
          turnExecutionId: executionId }]]),
      });
      const original: Extract<AgentEvent, { type: "toolUse" }> = { type: "toolUse", threadId, turnExecutionId: executionId,
        publicationId, toolCallId: "stable-call",
        toolName: "Read", toolInput: { path: "/original" } };
      useThreadStore.getState().handleAgentEvent(original);
      const persistedCalls = readThreadField(threadId, (record) => record.toolCalls);
      expect(persistedCalls).toHaveLength(1);

      resetThreadStoreForTests({ currentThreadId: threadId,
        runningThreadIds: new Set([threadId]),
        records: new Map([[threadId, { ...createEmptyThreadRecord(), runtimePhase: "running",
          turnExecutionId: executionId, toolCalls: persistedCalls }]]),
      });
      useThreadStore.getState().handleAgentEvent({ ...original,
        toolInput: { path: "/replayed" } });
      expect(readThreadField(threadId, (record) => record.toolCalls)).toEqual(persistedCalls);
      useThreadStore.getState().handleAgentEvent({ ...original, publicationId: undefined,
        toolCallId: "legacy-call" });
      expect(readThreadField(threadId, (record) => record.toolCalls)).toHaveLength(2);
    } finally {
      sessionStorage.removeItem(key);
    }
  });

  it("does not repeat terminal projection after a stable completion is replayed", () => {
    const threadId = "thread-stable-terminal";
    const executionId = "00000000-0000-4000-8000-000000000011";
    const key = `mcode-agent-publication-v2:${threadId}`;
    sessionStorage.removeItem(key);
    try {
      resetThreadStoreForTests({ currentThreadId: threadId,
        runningThreadIds: new Set([threadId]),
        records: new Map([[threadId, { ...createEmptyThreadRecord(), runtimePhase: "running",
          turnExecutionId: executionId, streaming: "completed answer" }]]),
      });
      const completion = { type: "turnComplete", threadId, turnExecutionId: executionId,
        publicationId: "3", reason: "end_turn",
        costUsd: null, tokensIn: 0, tokensOut: 0 } as AgentEvent;
      useThreadStore.getState().handleAgentEvent(completion);
      const completed = readThreadField(threadId, (record) => record);
      const messageCount = completed.messages.length;
      expect(messageCount).toBeGreaterThan(0);

      resetThreadStoreForTests({ currentThreadId: threadId,
        runningThreadIds: new Set(), records: new Map([[threadId, completed]]),
      });
      useThreadStore.getState().handleAgentEvent({ ...completion });
      expect(readThreadField(threadId, (record) => record.messages)).toHaveLength(messageCount);
      expect(readThreadField(threadId, (record) => record.runtimePhase)).toBe(completed.runtimePhase);
    } finally {
      sessionStorage.removeItem(key);
    }
  });

  it("retains hook progress for an inactive thread", () => {
    const backgroundThreadId = "thread-background-hook";
    resetThreadStoreForTests({
      currentThreadId: "thread-1",
      runningThreadIds: new Set(["thread-1", backgroundThreadId]),
      records: new Map([
        ["thread-1", createEmptyThreadRecord()],
        [backgroundThreadId, createEmptyThreadRecord()],
      ]),
    });

    const handleAgentEvent = useThreadStore.getState().handleAgentEvent;
    handleAgentEvent({
      type: "hookStarted",
      threadId: backgroundThreadId,
      hookName: "format",
      hookType: "stop",
    } as AgentEvent);
    handleAgentEvent({
      type: "hookProgress",
      threadId: backgroundThreadId,
      hookName: "format",
      output: "line one\nline two",
    } as AgentEvent);

    expect(readThreadField(backgroundThreadId, (thread) => thread.hooks[0]?.outputLines))
      .toEqual(["line one", "line two"]);
  });

  it("background textDelta keeps streaming state without growing narrative state", async () => {
    const backgroundThreadId = "thread-deferred";
    const backgroundToolCall = {
      id: "background-tool",
      toolName: "Read",
      toolInput: { path: "/tmp/background" },
      output: null,
      isError: false,
      isComplete: false,
    };
    const backgroundThought = { text: "existing thought", startedAt: 1, endedAt: 2 };
    resetThreadStoreForTests({
      currentThreadId: "thread-1",
      runningThreadIds: new Set(["thread-1", backgroundThreadId]),
      records: new Map<string, ThreadRecord>([
        ["thread-1", { ...createEmptyThreadRecord() }],
        [backgroundThreadId, {
          ...createEmptyThreadRecord(),
          streaming: "",
          thoughtSegments: [backgroundThought],
          toolCalls: [backgroundToolCall],
        }],
      ]),
    });

    useThreadStore.getState().handleAgentEvent({
      type: "textDelta",
      threadId: backgroundThreadId,
      delta: "background text",
    } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({
      type: "toolProgress",
      threadId: backgroundThreadId,
      toolCallId: backgroundToolCall.id,
      elapsedSeconds: 1,
    } as AgentEvent);
    await Promise.resolve();
    vi.runAllTimers();

    const record = readThreadField(backgroundThreadId, (thread) => thread);
    expect(record.streaming).toBe("background text");
    expect(record.thoughtSegments).toEqual([backgroundThought]);
    expect(record.toolCalls).toEqual([backgroundToolCall]);
  });

  it("materializes deferred events at the count cap without reordering or duplication", () => {
    const backgroundThreadId = "thread-deferred-count-cap";
    resetThreadStoreForTests({
      currentThreadId: "thread-1",
      runningThreadIds: new Set(["thread-1", backgroundThreadId]),
      records: new Map([
        ["thread-1", createEmptyThreadRecord()],
        [backgroundThreadId, createEmptyThreadRecord()],
      ]),
    });

    const deltas = Array.from({ length: 2049 }, (_, index) => `event-${index}|`);
    for (const delta of deltas) {
      useThreadStore.getState().handleAgentEvent({
        type: "textDelta",
        threadId: backgroundThreadId,
        delta,
      } as AgentEvent);
    }
    vi.runAllTimers();

    const materializedBeforeActivation = readThreadField(
      backgroundThreadId,
      (thread) => thread.thoughtSegments.map((segment) => segment.text).join(""),
    );
    expect(materializedBeforeActivation).toBe(deltas.slice(0, 2048).join(""));

    useThreadStore.setState({ currentThreadId: backgroundThreadId });
    useThreadStore.getState().handleAgentEvent({
      type: "toolProgress",
      threadId: backgroundThreadId,
      toolCallId: "missing-tool",
      elapsedSeconds: 0,
    } as AgentEvent);

    const materialized = readThreadField(
      backgroundThreadId,
      (thread) => thread.thoughtSegments.map((segment) => segment.text).join(""),
    );
    expect(materialized).toBe(deltas.join(""));
    expect(materialized.match(/event-/g)).toHaveLength(2049);
  });

  it("materializes deferred events at the byte cap without losing content", () => {
    const backgroundThreadId = "thread-deferred-byte-cap";
    resetThreadStoreForTests({
      currentThreadId: "thread-1",
      runningThreadIds: new Set(["thread-1", backgroundThreadId]),
      records: new Map([
        ["thread-1", createEmptyThreadRecord()],
        [backgroundThreadId, createEmptyThreadRecord()],
      ]),
    });

    const deltas = ["A".repeat(100_000), "B".repeat(100_000)];
    for (const delta of deltas) {
      useThreadStore.getState().handleAgentEvent({
        type: "textDelta",
        threadId: backgroundThreadId,
        delta,
      } as AgentEvent);
    }
    vi.runAllTimers();

    expect(readThreadField(
      backgroundThreadId,
      (thread) => thread.thoughtSegments.map((segment) => segment.text).join(""),
    )).toBe(deltas[0]);

    useThreadStore.setState({ currentThreadId: backgroundThreadId });
    useThreadStore.getState().handleAgentEvent({
      type: "toolProgress",
      threadId: backgroundThreadId,
      toolCallId: "missing-tool",
      elapsedSeconds: 0,
    } as AgentEvent);

    expect(readThreadField(
      backgroundThreadId,
      (thread) => thread.thoughtSegments.map((segment) => segment.text).join(""),
    )).toBe(deltas.join(""));
  });

  it("splits an oversized deferred textDelta into bounded ordered chunks", () => {
    const backgroundThreadId = "thread-deferred-oversized-delta";
    resetThreadStoreForTests({
      currentThreadId: "thread-1",
      runningThreadIds: new Set(["thread-1", backgroundThreadId]),
      records: new Map([
        ["thread-1", createEmptyThreadRecord()],
        [backgroundThreadId, createEmptyThreadRecord()],
      ]),
    });

    const maxChunkLength = Math.floor((256 * 1024 - 32) / 2);
    const delta = "x".repeat(maxChunkLength + 17);
    useThreadStore.getState().handleAgentEvent({
      type: "textDelta",
      threadId: backgroundThreadId,
      delta,
    } as AgentEvent);
    vi.runAllTimers();

    expect(readThreadField(
      backgroundThreadId,
      (thread) => thread.thoughtSegments.map((segment) => segment.text).join(""),
    )).toBe(delta.slice(0, maxChunkLength));

    useThreadStore.setState({ currentThreadId: backgroundThreadId });
    useThreadStore.getState().handleAgentEvent({
      type: "toolProgress",
      threadId: backgroundThreadId,
      toolCallId: "missing-tool",
      elapsedSeconds: 0,
    } as AgentEvent);

    expect(readThreadField(
      backgroundThreadId,
      (thread) => thread.thoughtSegments.map((segment) => segment.text).join(""),
    )).toBe(delta);
  });

  it("promotes deferred text, boundaries, and tool progress once in source order", async () => {
    const backgroundThreadId = "thread-2";
    const backgroundToolCall = {
      id: "background-tool",
      toolName: "Read",
      toolInput: { path: "/tmp/background" },
      output: null,
      isError: false,
      isComplete: false,
    };
    resetThreadStoreForTests({
      currentThreadId: "thread-1",
      runningThreadIds: new Set(["thread-1", backgroundThreadId]),
      records: new Map<string, ThreadRecord>([
        ["thread-1", { ...createEmptyThreadRecord() }],
        [backgroundThreadId, { ...createEmptyThreadRecord(), toolCalls: [backgroundToolCall] }],
      ]),
    });

    useThreadStore.getState().handleAgentEvent({
      type: "textDelta",
      threadId: backgroundThreadId,
      delta: "first sentence that is deliberately long enough to stay closed.",
      isFinalResponse: false,
    } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({
      type: "assistantMessageBoundary",
      threadId: backgroundThreadId,
      isFinalResponse: false,
    } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({
      type: "textDelta",
      threadId: backgroundThreadId,
      delta: "Second",
      isFinalResponse: false,
    } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({
      type: "toolProgress",
      threadId: backgroundThreadId,
      toolCallId: backgroundToolCall.id,
      elapsedSeconds: 3,
    } as AgentEvent);
    vi.runAllTimers();

    useThreadStore.setState({ currentThreadId: backgroundThreadId });
    useThreadStore.getState().handleTurnPersisted({
      settledMessage: null,
      threadId: backgroundThreadId,
      messageId: "server-message",
      toolCallCount: 0,
    });

    const promoted = readThreadField(backgroundThreadId, (thread) => thread);
    expect(promoted.thoughtSegments.map((segment) => segment.text)).toEqual([
      "first sentence that is deliberately long enough to stay closed.",
      "Second",
    ]);
    expect(promoted.thoughtSegments[0]?.endedAt).toBeDefined();
    expect(promoted.toolCalls[0]?.elapsedSeconds).toBe(3);

    useThreadStore.getState().handleAgentEvent({
      type: "toolProgress",
      threadId: backgroundThreadId,
      toolCallId: "missing-tool",
      elapsedSeconds: 0,
    } as AgentEvent);
    expect(readThreadField(backgroundThreadId, (thread) => thread.thoughtSegments))
      .toHaveLength(2);
  });

  it("promotes inactive text before projecting its following toolUse", () => {
    const backgroundThreadId = "thread-tool-boundary";
    resetThreadStoreForTests({
      currentThreadId: "thread-1",
      runningThreadIds: new Set(["thread-1", backgroundThreadId]),
      records: new Map([
        ["thread-1", createEmptyThreadRecord()],
        [backgroundThreadId, createEmptyThreadRecord()],
      ]),
    });

    useThreadStore.getState().handleAgentEvent({
      type: "textDelta",
      threadId: backgroundThreadId,
      delta: "Before the tool call.",
      isFinalResponse: false,
    } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({
      type: "toolUse",
      threadId: backgroundThreadId,
      toolCallId: "background-tool",
      toolName: "Read",
      toolInput: { path: "/tmp/background" },
    } as AgentEvent);

    const beforeSwitch = readThreadField(backgroundThreadId, (thread) => thread);
    expect(beforeSwitch.thoughtSegments.map((segment) => segment.text)).toEqual([
      "Before the tool call.",
    ]);
    expect(beforeSwitch.thoughtSegments[0]?.endedAt).toBeDefined();
    expect(beforeSwitch.toolCalls.map((call) => call.id)).toEqual(["background-tool"]);

    useThreadStore.setState({ currentThreadId: backgroundThreadId });
    const afterSwitch = readThreadField(backgroundThreadId, (thread) => thread);
    expect(afterSwitch.thoughtSegments.map((segment) => segment.text)).toEqual([
      "Before the tool call.",
    ]);
    expect(afterSwitch.thoughtSegments[0]?.endedAt).toBeDefined();
    expect(afterSwitch.toolCalls.map((call) => call.id)).toEqual(["background-tool"]);
  });

  it("does not treat null selection as active for multiple running threads", async () => {
    resetThreadStoreForTests({
      currentThreadId: null,
      runningThreadIds: new Set(["thread-2", "thread-3"]),
      records: new Map<string, ThreadRecord>([
        ["thread-2", { ...createEmptyThreadRecord() }],
        ["thread-3", { ...createEmptyThreadRecord() }],
      ]),
    });

    for (const threadId of ["thread-2", "thread-3"]) {
      useThreadStore.getState().handleAgentEvent({
        type: "textDelta",
        threadId,
        delta: `background-${threadId}`,
      } as AgentEvent);
    }
    vi.runAllTimers();

    for (const threadId of ["thread-2", "thread-3"]) {
      const record = readThreadField(threadId, (thread) => thread);
      expect(record.streaming).toBe(`background-${threadId}`);
      expect(record.thoughtSegments).toEqual([]);
    }
  });

  it("does not promote final-response deltas into thought segments", () => {
    const backgroundThreadId = "thread-final-response";
    resetThreadStoreForTests({
      currentThreadId: "thread-1",
      runningThreadIds: new Set(["thread-1", backgroundThreadId]),
      records: new Map<string, ThreadRecord>([
        ["thread-1", { ...createEmptyThreadRecord() }],
        [backgroundThreadId, { ...createEmptyThreadRecord() }],
      ]),
    });

    useThreadStore.getState().handleAgentEvent({
      type: "textDelta",
      threadId: backgroundThreadId,
      delta: "final response",
      isFinalResponse: true,
    } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({
      type: "assistantMessageBoundary",
      threadId: backgroundThreadId,
      isFinalResponse: true,
    } as AgentEvent);
    vi.runAllTimers();

    useThreadStore.setState({ currentThreadId: backgroundThreadId });
    useThreadStore.getState().handleTurnPersisted({
      settledMessage: null,
      threadId: backgroundThreadId,
      messageId: "server-message",
      toolCallCount: 0,
    });

    expect(readThreadField(backgroundThreadId, (thread) => thread.thoughtSegments)).toEqual([]);
  });

  it("session.toolUse ignores duplicate toolCallId (defense in depth)", () => {
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "dup", toolName: "Read", toolInput: { path: "/a" } } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "dup", toolName: "Read", toolInput: { path: "/b" } } as AgentEvent);
    vi.runAllTimers();

    const calls = getTestThreadToolCalls("thread-1");
    expect(calls).toHaveLength(1);
    expect(calls[0].toolInput).toEqual({ path: "/a" });
  });

  it("session.toolUse merges enriched Agent toolInput for duplicate toolCallId", () => {
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "agent-1",
        toolName: "Agent",
        toolInput: { description: "Subagent task" }, } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "agent-1",
        toolName: "Agent",
        toolInput: {
          description: "Read detection file",
          prompt: "Read cursor-subagent-detection.ts",
          model: "composer-2.5-fast",
        }, } as AgentEvent);
    vi.runAllTimers();

    const calls = getTestThreadToolCalls("thread-1");
    expect(calls).toHaveLength(1);
    expect(calls[0].toolInput).toMatchObject({
      description: "Read detection file",
      prompt: "Read cursor-subagent-detection.ts",
      model: "composer-2.5-fast",
    });
    expect(calls[0].isComplete).toBe(false);
  });

  it("session.toolUse merges enriched Agent metadata after completion", () => {
    const handleAgentEvent = useThreadStore.getState().handleAgentEvent;
    handleAgentEvent({
      type: "toolUse",
      threadId: "thread-1",
      toolCallId: "agent-late-name",
      toolName: "Agent",
      toolInput: { receiverThreadIds: ["child-late-name"] },
    } as AgentEvent);
    handleAgentEvent({
      type: "toolResult",
      threadId: "thread-1",
      toolCallId: "agent-late-name",
      output: "done",
      isError: false,
    } as AgentEvent);
    handleAgentEvent({
      type: "toolUse",
      threadId: "thread-1",
      toolCallId: "agent-late-name",
      toolName: "Agent",
      toolInput: { agentName: "Hubble", model: "gpt-5.6-luna", reasoningEffort: "low" },
    } as AgentEvent);
    vi.runAllTimers();

    expect(getTestThreadToolCalls("thread-1")).toEqual([
      expect.objectContaining({
        isComplete: true,
        toolInput: expect.objectContaining({
          agentName: "Hubble",
          model: "gpt-5.6-luna",
          reasoningEffort: "low",
        }),
      }),
    ]);
  });

  it("session.toolResult applies normalized Agent presentation after completion", () => {
    const handleAgentEvent = useThreadStore.getState().handleAgentEvent;
    handleAgentEvent({
      type: "toolUse",
      threadId: "thread-1",
      toolCallId: "agent-result-name",
      toolName: "Agent",
      toolInput: { receiverThreadIds: ["child-result-name"] },
      subagentPresentation: {
        displayName: "Subagent",
        hasExplicitIdentity: false,
        identityKey: "child-result-name",
        detail: { kind: "canonical-child", threadId: "child-result-name" },
      },
    } as AgentEvent);
    handleAgentEvent({
      type: "toolResult",
      threadId: "thread-1",
      toolCallId: "agent-result-name",
      output: "done",
      isError: false,
      toolInput: { agentName: "Franklin" },
      subagentPresentation: {
        displayName: "Franklin",
        hasExplicitIdentity: true,
        identityKey: "child-result-name",
        detail: { kind: "canonical-child", threadId: "child-result-name" },
        model: "gpt-5.6-luna",
        reasoningEffort: "low",
      },
    } as AgentEvent);
    vi.runAllTimers();

    expect(getTestThreadToolCalls("thread-1")).toEqual([
      expect.objectContaining({
        isComplete: true,
        subagentPresentation: {
          displayName: "Franklin",
          hasExplicitIdentity: true,
          identityKey: "child-result-name",
          detail: { kind: "canonical-child", threadId: "child-result-name" },
          model: "gpt-5.6-luna",
          reasoningEffort: "low",
        },
      }),
    ]);
  });

  it("session.toolUse updates tasks when duplicate TodoWrite enriches sparse input", () => {
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "todo-1",
        toolName: "TodoWrite",
        toolInput: {}, } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "todo-1",
        toolName: "TodoWrite",
        toolInput: {
          todos: [
            { id: "a", content: "Run mapper tests", status: "in_progress" },
          ],
        }, } as AgentEvent);

    const calls = getTestThreadToolCalls("thread-1");
    expect(calls).toHaveLength(1);
    expect(calls[0].toolInput).toEqual({
      todos: [
        { id: "a", content: "Run mapper tests", status: "in_progress" },
      ],
    });
    expect(useTaskStore.getState().tasksByThread["thread-1"]).toEqual([
      {
        id: "a",
        content: "Run mapper tests",
        status: "in_progress",
        group: "Tasks",
      },
    ]);
  });

  it("session.toolUse records the latest user message as the parent task list's source", () => {
    resetThreadStoreForTests({
      currentThreadId: "thread-1",
      runningThreadIds: new Set(["thread-1"]),
      records: new Map<string, ThreadRecord>([
        ["thread-1", {
          ...createEmptyThreadRecord(),
          messages: [
            createMockMessage({ id: "user-1", role: "user" }),
            createMockMessage({ id: "assistant-1", role: "assistant" }),
            createMockMessage({ id: "user-2", role: "user" }),
            createMockMessage({ id: "assistant-2", role: "assistant" }),
          ],
          loading: false,
        }],
      ]),
    });

    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "todo-1",
        toolName: "TodoWrite",
        toolInput: { todos: [{ id: "a", content: "Run mapper tests", status: "pending" }] }, } as AgentEvent);

    expect(useTaskStore.getState().taskBubbleByThread["thread-1"]?.sourceMessageId).toBe("user-2");
  });

  it("session.toolUse keeps sub-agent task grouping when duplicate TodoWrite omits parent", () => {
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "agent-1",
        toolName: "Agent",
        toolInput: { description: "Audit child scope" }, } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "todo-child",
        toolName: "TodoWrite",
        toolInput: {},
        parentToolCallId: "agent-1", } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "todo-child",
        toolName: "TodoWrite",
        toolInput: {
          todos: [
            { id: "child-a", content: "Trace child scope", status: "in_progress" },
          ],
        }, } as AgentEvent);

    const calls = getTestThreadToolCalls("thread-1");
    expect(calls.find((call) => call.id === "todo-child")?.parentToolCallId).toBe("agent-1");
    expect(useTaskStore.getState().tasksByThread["thread-1"]).toEqual([
      {
        id: "child-a",
        content: "Trace child scope",
        status: "in_progress",
        group: "Audit child scope",
      },
    ]);
  });

  it("session.toolUse updates tasks from TaskCreate tool calls", () => {
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "task-create-1",
        toolName: "TaskCreate",
        toolInput: {
          subject: "Buy groceries",
          description: "Pick up milk, eggs, bread",
        }, } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "task-create-2",
        toolName: "TaskCreate",
        toolInput: {
          subject: "Clean the kitchen",
          description: "Dishes, counters, floor",
        }, } as AgentEvent);

    expect(useTaskStore.getState().tasksByThread["thread-1"]).toEqual([
      {
        id: "task-create-1",
        content: "Buy groceries - Pick up milk, eggs, bread",
        status: "pending",
        group: "Tasks",
      },
      {
        id: "task-create-2",
        content: "Clean the kitchen - Dishes, counters, floor",
        status: "pending",
        group: "Tasks",
      },
    ]);
  });

  it("session.toolUse groups sub-agent TaskCreate calls by parent Agent", () => {
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "agent-1",
        toolName: "Agent",
        toolInput: { description: "Prepare child tasks" }, } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "task-create-child",
        toolName: "TaskCreate",
        toolInput: { subject: "Check child output" },
        parentToolCallId: "agent-1", } as AgentEvent);

    expect(useTaskStore.getState().tasksByThread["thread-1"]).toEqual([
      {
        id: "task-create-child",
        content: "Check child output",
        status: "pending",
        group: "Prepare child tasks",
      },
    ]);
  });

  it("captures the harness task id from a TaskCreate result", () => {
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "task-create-1",
        toolName: "TaskCreate",
        toolInput: { subject: "Buy groceries", description: "milk, eggs", activeForm: "Buying groceries" }, } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({ type: "toolResult", threadId: "thread-1", toolCallId: "task-create-1",
        output: "Task #1 created successfully: Buy groceries",
        isError: false, } as AgentEvent);

    expect(useTaskStore.getState().tasksByThread["thread-1"]).toEqual([
      {
        id: "task-create-1",
        harnessTaskId: "1",
        content: "Buy groceries - milk, eggs",
        status: "pending",
        activeForm: "Buying groceries",
        group: "Tasks",
      },
    ]);
  });

  it("applies a TaskUpdate status transition by harness task id", () => {
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "task-create-1",
        toolName: "TaskCreate",
        toolInput: { subject: "Buy groceries", description: "milk, eggs" }, } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({ type: "toolResult", threadId: "thread-1", toolCallId: "task-create-1", output: "Task #1 created successfully", isError: false } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "task-update-1",
        toolName: "TaskUpdate",
        toolInput: { taskId: "1", status: "in_progress", activeForm: "Buying groceries" }, } as AgentEvent);

    expect(useTaskStore.getState().tasksByThread["thread-1"]).toEqual([
      {
        id: "task-create-1",
        harnessTaskId: "1",
        content: "Buy groceries - milk, eggs",
        status: "in_progress",
        activeForm: "Buying groceries",
        group: "Tasks",
      },
    ]);
  });

  it("removes a task when a TaskUpdate sets status deleted", () => {
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "task-create-1",
        toolName: "TaskCreate",
        toolInput: { subject: "Buy groceries" }, } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({ type: "toolResult", threadId: "thread-1", toolCallId: "task-create-1", output: "Task #1 created successfully", isError: false } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "task-update-1",
        toolName: "TaskUpdate",
        toolInput: { taskId: "1", status: "deleted" }, } as AgentEvent);

    expect(useTaskStore.getState().tasksByThread["thread-1"]).toEqual([]);
  });

  it("ignores a TaskUpdate that matches no known task", () => {
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "task-update-orphan",
        toolName: "TaskUpdate",
        toolInput: { taskId: "99", status: "completed" }, } as AgentEvent);

    expect(useTaskStore.getState().tasksByThread["thread-1"]).toBeUndefined();
  });

  it("leaves both tasks untouched when a TaskUpdate id collides across groups and the resolved group matches neither", () => {
    // Two sub-agents each number their own list, so harness id "1" exists in two
    // groups. An update whose group resolves to "Tasks" (no parent Agent call)
    // matches neither sub-agent group, so the ambiguous collision must be a no-op
    // rather than silently mutating an arbitrary one of the two.
    useTaskStore.getState().setGroupTasks("thread-1", "Sub-agent A", [
      { id: "sa-1", harnessTaskId: "1", content: "child A", status: "pending", group: "Sub-agent A" },
    ]);
    useTaskStore.getState().setGroupTasks("thread-1", "Sub-agent B", [
      { id: "sb-1", harnessTaskId: "1", content: "child B", status: "pending", group: "Sub-agent B" },
    ]);

    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "task-update-collide",
        toolName: "TaskUpdate",
        toolInput: { taskId: "1", status: "completed" }, } as AgentEvent);

    expect(useTaskStore.getState().tasksByThread["thread-1"]).toEqual([
      { id: "sa-1", harnessTaskId: "1", content: "child A", status: "pending", group: "Sub-agent A" },
      { id: "sb-1", harnessTaskId: "1", content: "child B", status: "pending", group: "Sub-agent B" },
    ]);
  });

  it("session.toolUse updates parent scope tasks from Codex update_plan calls", () => {
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "update-plan-1",
        toolName: "update_plan",
        toolInput: {
          plan: [
            { status: "pending", step: "Test todo item one with CODE-A1 and CODE-B1" },
            { status: "inProgress", step: "Test todo item two with CODE-A2 and CODE-B2" },
            { status: "completed", step: "Test todo item three with CODE-A3 and CODE-B3" },
          ],
        }, } as AgentEvent);

    expect(useTaskStore.getState().tasksByThread["thread-1"]).toEqual([
      {
        id: "0",
        content: "Test todo item one with CODE-A1 and CODE-B1",
        status: "pending",
        group: "Tasks",
      },
      {
        id: "1",
        content: "Test todo item two with CODE-A2 and CODE-B2",
        status: "in_progress",
        group: "Tasks",
      },
      {
        id: "2",
        content: "Test todo item three with CODE-A3 and CODE-B3",
        status: "completed",
        group: "Tasks",
      },
    ]);
  });

  it("session.toolUse updates Codex update_plan tasks when duplicate enriches sparse input", () => {
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "update-plan-1",
        toolName: "update_plan",
        toolInput: {}, } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "update-plan-1",
        toolName: "update_plan",
        toolInput: {
          plan: [{ status: "in_progress", step: "Fill plan after completion" }],
        }, } as AgentEvent);

    expect(useTaskStore.getState().tasksByThread["thread-1"]).toEqual([
      {
        id: "0",
        content: "Fill plan after completion",
        status: "in_progress",
        group: "Tasks",
      },
    ]);
  });

  it("session.toolUse keeps child Codex update_plan tasks out of the parent group", () => {
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "agent-1",
        toolName: "Agent",
        toolInput: { description: "Child work" }, } as AgentEvent);
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "update-plan-child",
        toolName: "update_plan",
        toolInput: {
          plan: [{ status: "pending", step: "Child-only plan item" }],
        },
        parentToolCallId: "agent-1", } as AgentEvent);

    expect(useTaskStore.getState().tasksByThread["thread-1"]).toEqual([
      {
        id: "0",
        content: "Child-only plan item",
        status: "pending",
        group: "Child work",
      },
    ]);
  });

  it("toolResult fallback does not mark an Agent call complete when it has active children", () => {
    resetThreadStoreForTests({
      records: new Map<string, ThreadRecord>([
        [
          "thread-1",
          {
            ...createEmptyThreadRecord(),
            toolCalls: [
              // Parent Agent call — should NOT be matched by fallback
              { id: "agent-1", toolName: "Agent", toolInput: {}, output: null, isError: false, isComplete: false },
              // Child call with no ID match — this result is for this child
              { id: "child-1", toolName: "Read", toolInput: {}, output: null, isError: false, isComplete: false, parentToolCallId: "agent-1" },
            ],
          },
        ],
      ]),
    });

    useThreadStore.getState().handleAgentEvent({ type: "toolResult", threadId: "thread-1", toolCallId: "no-match", output: "file contents", isError: false } as AgentEvent);

    const calls = getTestThreadToolCalls("thread-1");
    const agentCall = calls.find((c) => c.id === "agent-1");
    // The Agent call must NOT be marked complete
    expect(agentCall?.isComplete).toBe(false);
    // Derived count stays at 1 while the Agent row stays incomplete
    expect(countActiveSubagentCalls(getTestThreadToolCalls("thread-1"))).toBe(
      1,
    );
    // The child call MUST be marked complete — fallback resolves to it, not the Agent
    const childCall = calls.find((c) => c.id === "child-1");
    expect(childCall?.isComplete).toBe(true);
    expect(childCall?.output).toBe("file contents");
  });

  it("records provider activity time for tool progress and results", () => {
    vi.setSystemTime(1_000);
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "read-1", toolName: "Read", toolInput: { file_path: "README.md" } } as AgentEvent);

    vi.setSystemTime(2_000);
    useThreadStore.getState().handleAgentEvent({ type: "toolProgress", threadId: "thread-1", toolCallId: "read-1", elapsedSeconds: 1 } as AgentEvent);
    expect(getTestThreadToolCalls("thread-1").find((call) => call.id === "read-1")?.lastActivityAt).toBe(2_000);

    vi.setSystemTime(3_000);
    useThreadStore.getState().handleAgentEvent({ type: "toolProgress", threadId: "thread-1", toolCallId: "read-1", elapsedSeconds: 1 } as AgentEvent);
    expect(getTestThreadToolCalls("thread-1").find((call) => call.id === "read-1")?.lastActivityAt).toBe(3_000);

    vi.setSystemTime(4_000);
    useThreadStore.getState().handleAgentEvent({ type: "toolResult", threadId: "thread-1", toolCallId: "read-1", output: "done", isError: false } as AgentEvent);
    expect(getTestThreadToolCalls("thread-1").find((call) => call.id === "read-1")?.lastActivityAt).toBe(4_000);
  });
});

describe("session.modelFallback", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    const thread = createMockThread({ id: "thread-1", model: "claude-opus-4-6" });
    useWorkspaceStore.setState({
      threads: [thread],
      activeWorkspaceId: thread.workspace_id,
      activeThreadId: "thread-1",
      workspaces: [],
    });
    resetThreadStoreForTests({
      currentThreadId: "thread-1",
      runningThreadIds: new Set(["thread-1"]),
      records: new Map<string, ThreadRecord>([
        [
          "thread-1",
          {
            ...createEmptyThreadRecord(),
            messages: [],
            loading: false,
            agentStartTime: Date.now(),
          },
        ],
      ]),
    });
    useToastStore.setState({ toasts: [] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("stores transient fallback info without mutating thread.model", () => {
    useThreadStore.getState().handleAgentEvent({ type: "modelFallback", threadId: "thread-1", requestedModel: "claude-opus-4-6",
        actualModel: "claude-sonnet-4-6", } as AgentEvent);

    // thread.model must NOT be changed
    const thread = useWorkspaceStore.getState().threads.find((t) => t.id === "thread-1");
    expect(thread?.model).toBe("claude-opus-4-6");

    // Fallback stored transiently
    const fallback = getTestThreadLastFallback("thread-1");
    expect(fallback).toEqual({
      requestedModel: "claude-opus-4-6",
      actualModel: "claude-sonnet-4-6",
    });
  });

  it("shows an info toast on fallback", () => {
    useThreadStore.getState().handleAgentEvent({ type: "modelFallback", threadId: "thread-1", requestedModel: "claude-opus-4-6",
        actualModel: "claude-sonnet-4-6", } as AgentEvent);

    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].kind).toBe("info");
    expect(toasts[0].title).toContain("Sonnet");
  });

  it("normalizes dated SDK variant in transient fallback info", () => {
    useThreadStore.getState().handleAgentEvent({ type: "modelFallback", threadId: "thread-1", requestedModel: "claude-opus-4-6",
        actualModel: "claude-haiku-4-5-20251001", } as AgentEvent);

    // thread.model unchanged
    const thread = useWorkspaceStore.getState().threads.find((t) => t.id === "thread-1");
    expect(thread?.model).toBe("claude-opus-4-6");

    // Fallback normalized
    const fallback = getTestThreadLastFallback("thread-1");
    expect(fallback?.actualModel).toBe("claude-haiku-4-5");
  });

  it("shows human-readable label in toast for dated SDK variant", () => {
    useThreadStore.getState().handleAgentEvent({ type: "modelFallback", threadId: "thread-1", requestedModel: "claude-opus-4-6",
        actualModel: "claude-haiku-4-5-20251001", } as AgentEvent);

    const toasts = useToastStore.getState().toasts;
    expect(toasts[0].title).toContain("Haiku");
    expect(toasts[0].title).not.toContain("20251001");
  });

  it("does not show toast for unknown model IDs (uses raw ID)", () => {
    useThreadStore.getState().handleAgentEvent({ type: "modelFallback", threadId: "thread-1", requestedModel: "claude-unknown-model",
        actualModel: "claude-another-unknown", } as AgentEvent);

    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].title).toContain("claude-another-unknown");
  });
});

describe("subagent count during overlapping tool calls", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetThreadStoreForTests({
      currentThreadId: "thread-1",
      runningThreadIds: new Set(["thread-1"]),
      records: new Map<string, ThreadRecord>([
        [
          "thread-1",
          {
            ...createEmptyThreadRecord(),
            messages: [],
            toolCalls: [
              { id: "agent-1", toolName: "Agent", toolInput: {}, output: null, isError: false, isComplete: false },
            ],
          },
        ],
      ]),
    });
  });

  afterEach(() => { vi.useRealTimers(); });

  it("does NOT complete an in-flight Agent call when a peer top-level toolUse arrives", () => {
    // A subagent's child tool calls keep arriving on the same thread after a
    // peer top-level event. Completing the parent Agent here would zero the
    // subagent counter and hide the live LiveAgentGroup mid-run.
    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "tc2", toolName: "Read", toolInput: {} } as AgentEvent);
    vi.runAllTimers();

    const calls = getTestThreadToolCalls("thread-1");
    expect(calls.find((c) => c.id === "agent-1")?.isComplete).toBe(false);

    expect(countActiveSubagentCalls(getTestThreadToolCalls("thread-1"))).toBe(
      1,
    );
  });

  it("leaves in-flight Agent calls and non-Agent peers active until their results", () => {
    resetThreadStoreForTests({
      records: new Map<string, ThreadRecord>([
        [
          "thread-1",
          {
            ...createEmptyThreadRecord(),
            toolCalls: [
              { id: "agent-1", toolName: "Agent", toolInput: {}, output: null, isError: false, isComplete: false },
              { id: "agent-2", toolName: "Agent", toolInput: {}, output: null, isError: false, isComplete: false },
              { id: "read-1", toolName: "Read", toolInput: {}, output: null, isError: false, isComplete: false },
            ],
          },
        ],
      ]),
    });

    useThreadStore.getState().handleAgentEvent({ type: "toolUse", threadId: "thread-1", toolCallId: "tc3", toolName: "Bash", toolInput: {} } as AgentEvent);
    vi.runAllTimers();

    const calls = getTestThreadToolCalls("thread-1");
    // Both Agent calls remain live
    expect(calls.find((c) => c.id === "agent-1")?.isComplete).toBe(false);
    expect(calls.find((c) => c.id === "agent-2")?.isComplete).toBe(false);
    expect(calls.find((c) => c.id === "read-1")?.isComplete).toBe(false);
    expect(countActiveSubagentCalls(getTestThreadToolCalls("thread-1"))).toBe(
      2,
    );
  });

  it("keeps the provider that wrote a streamed reply", () => {
    useThreadStore.getState().handleAgentEvent({ type: "message", threadId: "thread-1", messageId: "answer-1", content: "Done.", provider: "codex" } as AgentEvent);

    const rec = readThreadField("thread-1", (record) => record);
    expect(rec.messages.find((message) => message.id === "answer-1")?.provider).toBe("codex");
  });

  it("does not let goal receipts claim current turn response identity", () => {
    useThreadStore.getState().handleAgentEvent({ type: "message", threadId: "thread-1", messageId: "answer-1", content: "The rendering bug is fixed." } as AgentEvent);

    useThreadStore.getState().handleAgentEvent({ type: "message", threadId: "thread-1", messageId: "goal-1", content: "Goal achieved in 19s." } as AgentEvent);

    const rec = readThreadField("thread-1", (record) => record);
    expect(rec.currentTurnMessageId).toBe("answer-1");
    expect(rec.assistantResponseKeys["answer-1"]).toBeDefined();
    expect(rec.assistantResponseKeys["goal-1"]).toBeUndefined();
    expect(rec.messages.map((message) => message.id)).toEqual(["answer-1", "goal-1"]);
  });

  it("keeps near-match goal receipt text as a normal assistant response", () => {
    useThreadStore.getState().handleAgentEvent({ type: "message", threadId: "thread-1", messageId: "answer-1", content: "Goal achieved in 19s. Here is the summary." } as AgentEvent);

    const rec = readThreadField("thread-1", (record) => record);
    expect(rec.currentTurnMessageId).toBe("answer-1");
    expect(rec.assistantResponseKeys["answer-1"]).toBeDefined();
  });

  it("clears active goal state when a goal update is complete", () => {
    useThreadStore.getState().handleAgentEvent({ type: "goalUpdated", threadId: "thread-1", goal: {
          objective: "fix rendering",
          status: "active",
          tokenBudget: null,
          tokensUsed: 0,
          timeUsedSeconds: 0,
          createdAt: 1,
          updatedAt: 1,
          source: "claude",
          controls: { canInspect: true, canClear: true },
        }, } as AgentEvent);
    expect(readThreadField("thread-1", (record) => record.goal?.status)).toBe("active");

    useThreadStore.getState().handleAgentEvent({ type: "goalUpdated", threadId: "thread-1", goal: {
          objective: "fix rendering",
          status: "complete",
          tokenBudget: null,
          tokensUsed: 10,
          timeUsedSeconds: 19,
          createdAt: 1,
          updatedAt: 20,
          source: "codex",
          controls: { canInspect: true, canClear: false },
        }, } as AgentEvent);

    expect(readThreadField("thread-1", (record) => record.goal)).toBeNull();
  });

  it("clears active goal state when a goalCleared event arrives", () => {
    useThreadStore.getState().handleAgentEvent({ type: "goalUpdated", threadId: "thread-1", goal: {
          objective: "say hi",
          status: "active",
          tokenBudget: null,
          tokensUsed: 0,
          timeUsedSeconds: 0,
          createdAt: 1,
          updatedAt: 1,
          source: "codex",
          controls: { canInspect: true, canClear: true },
        }, } as AgentEvent);
    expect(readThreadField("thread-1", (record) => record.goal?.objective)).toBe("say hi");

    useThreadStore.getState().handleAgentEvent({ type: "goalCleared", threadId: "thread-1", providerId: "codex", reason: "completed" } as AgentEvent);

    expect(readThreadField("thread-1", (record) => record.goal)).toBeNull();
  });
});
