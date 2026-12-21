import { runClaudeCommand } from "./helpers/native-completion.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { mockQuery } = vi.hoisted(() => ({ mockQuery: vi.fn() }));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: mockQuery }));
vi.mock("@mcode/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mcode/shared")>();
  return {
    ...actual,
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
  };
});

import { ClaudeProvider } from "./helpers/provider-fixture.js";
import { stubEnvService } from "./helpers/provider-fixture.js";
import { stubJobObject } from "./helpers/provider-fixture.js";
import { mockProviderHost, queryMethodStubs } from "./helpers/mock-sdk-query.js";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import { type ProviderRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";

/** Build a minimal mock Query that yields init, assistant messages, then result. */
function mockSdkStream(messages: Array<Record<string, unknown>>) {
  return ({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const iterator = prompt[Symbol.asyncIterator]();
    const queue = [
      { type: "system", subtype: "init", session_id: "sdk-boundary" },
      ...messages,
    ];
    let i = 0;
    const gen: AsyncGenerator<Record<string, unknown>, void> = {
      async next() {
        if (i === 0) await iterator.next();
        if (i < queue.length) return { value: queue[i++], done: false };
        return { value: undefined as never, done: true };
      },
      async return() {
        return { value: undefined as never, done: true };
      },
      async throw(e: unknown) {
        throw e;
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
    return Object.assign(gen, {
      ...queryMethodStubs(),
      close: vi.fn(),
    });
  };
}

describe("ClaudeProvider AssistantMessageBoundary from stop_reason", () => {
  let provider: ClaudeProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new ClaudeProvider(stubEnvService(), stubJobObject());
  });

  afterEach(() => {
    runClaudeCommand(provider.shutdown());
  });

  it("emits isFinalResponse=true when stop_reason is end_turn", async () => {
    mockQuery.mockImplementation(
      mockSdkStream([
        {
          type: "assistant",
          message: {
            content: [{ type: "text", text: "Here is the answer." }],
            stop_reason: "end_turn",
          },
        },
        { type: "result", is_error: false, result: "Here is the answer.", usage: { output_tokens: 5 } },
      ]),
    );

    const boundaries: ProviderRuntimeEvent[] = [];
    provider.on("event", (runtimeEvent: ProviderRuntimeEvent) => {
      if (runtimeEvent.event.type === AgentEventType.AssistantMessageBoundary) boundaries.push(runtimeEvent);
    });

    await runClaudeCommand(provider.sendTurn({
      turnExecutionId: "test-execution",
      sessionId: "mcode-thread-boundary-final",
      threadId: "thread-boundary-final",
      message: "hi",
      cwd: "/tmp",
      model: "claude-sonnet-4-6",
      permissionMode: "default",
      interactionMode: "build",
      providerOptions: {},
    }));
    await new Promise((r) => setTimeout(r, 10));

    expect(boundaries).toHaveLength(1);
    expect(boundaries[0]?.event.isFinalResponse).toBe(true);
  });

  it("emits isFinalResponse=false when stop_reason is tool_use", async () => {
    mockQuery.mockImplementation(
      mockSdkStream([
        {
          type: "assistant",
          message: {
            content: [
              { type: "text", text: "Let me read the file." },
              {
                type: "tool_use",
                id: "tu-1",
                name: "Read",
                input: { file_path: "/a.ts" },
              },
            ],
            stop_reason: "tool_use",
          },
        },
        { type: "result", is_error: false, result: "done", usage: { output_tokens: 3 } },
      ]),
    );

    const boundaries: ProviderRuntimeEvent[] = [];
    provider.on("event", (runtimeEvent: ProviderRuntimeEvent) => {
      if (runtimeEvent.event.type === AgentEventType.AssistantMessageBoundary) boundaries.push(runtimeEvent);
    });

    await runClaudeCommand(provider.sendTurn({
      turnExecutionId: "test-execution",
      sessionId: "mcode-thread-boundary-preamble",
      threadId: "thread-boundary-preamble",
      message: "read file",
      cwd: "/tmp",
      model: "claude-sonnet-4-6",
      permissionMode: "default",
      interactionMode: "build",
      providerOptions: {},
    }));
    await new Promise((r) => setTimeout(r, 10));

    expect(boundaries).toHaveLength(1);
    expect(boundaries[0]?.event.isFinalResponse).toBe(false);
  });

  async function runStreamedTurn(messages: Array<Record<string, unknown>>, threadId: string) {
    mockQuery.mockImplementation(mockSdkStream(messages));
    const events: ProviderRuntimeEvent[] = [];
    provider.on("event", (runtimeEvent: ProviderRuntimeEvent) => events.push(runtimeEvent));
    await runClaudeCommand(provider.sendTurn({
      turnExecutionId: "test-execution",
      sessionId: `mcode-${threadId}`,
      threadId,
      message: "go",
      cwd: "/tmp",
      model: "claude-sonnet-4-6",
      permissionMode: "default",
      interactionMode: "build",
      providerOptions: {},
    }));
    await new Promise((r) => setTimeout(r, 10));
    return events.map((runtimeEvent) => runtimeEvent.event);
  }

  // The CLI yields each finished content block as its own assistant message before the API
  // reports the stop reason, so these messages carry stop_reason null.
  const streamedText = (text: string) => [
    { type: "stream_event", event: { type: "message_start", message: { id: "msg-1" } } },
    { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text" } } },
    { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } },
    { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
    { type: "assistant", message: { id: "msg-1", content: [{ type: "text", text }], stop_reason: null } },
  ];

  it("classifies a streamed tool-free answer as final once message_delta reports end_turn", async () => {
    const events = await runStreamedTurn([
      ...streamedText("Ready when you are."),
      { type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" } } },
      { type: "stream_event", event: { type: "message_stop" } },
      { type: "result", is_error: false, result: "Ready when you are.", usage: { output_tokens: 5 } },
    ], "thread-streamed-final");

    const boundaries = events.filter((event) => event.type === AgentEventType.AssistantMessageBoundary);
    expect(boundaries.map((event) => event.isFinalResponse)).toEqual([true]);
  });

  it("classifies streamed text before a tool call as a preamble, ahead of the tool call", async () => {
    const events = await runStreamedTurn([
      ...streamedText("Let me read the file."),
      {
        type: "assistant",
        message: { id: "msg-1", content: [{ type: "tool_use", id: "tu-3", name: "Read", input: { file_path: "/a.ts" } }], stop_reason: null },
      },
      { type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "tool_use" } } },
      { type: "result", is_error: false, result: "done", usage: { output_tokens: 3 } },
    ], "thread-streamed-preamble");

    const order = events
      .filter((event) => event.type === AgentEventType.AssistantMessageBoundary || event.type === AgentEventType.ToolUse)
      .map((event) => event.type === AgentEventType.AssistantMessageBoundary ? `boundary:${event.isFinalResponse}` : event.type);
    expect(order).toEqual(["boundary:false", AgentEventType.ToolUse]);
  });

  it("classifies a tool-free answer as final when the turn ends without a message_delta", async () => {
    const events = await runStreamedTurn([
      { type: "assistant", message: { id: "msg-1", content: [{ type: "text", text: "Done." }], stop_reason: null } },
      { type: "result", is_error: false, result: "Done.", usage: { output_tokens: 1 } },
    ], "thread-unstreamed-final");

    const boundaries = events.filter((event) => event.type === AgentEventType.AssistantMessageBoundary);
    expect(boundaries.map((event) => event.isFinalResponse)).toEqual([true]);
    const boundaryIndex = events.findIndex((event) => event.type === AgentEventType.AssistantMessageBoundary);
    const messageIndex = events.findIndex((event) => event.type === AgentEventType.Message);
    expect(boundaryIndex).toBeLessThan(messageIndex);
  });

  it("does not emit AssistantMessageBoundary for text-free tool-only messages", async () => {
    mockQuery.mockImplementation(
      mockSdkStream([
        {
          type: "assistant",
          message: {
            content: [
              {
                type: "tool_use",
                id: "tu-2",
                name: "Read",
                input: { file_path: "/b.ts" },
              },
            ],
            stop_reason: "tool_use",
          },
        },
        { type: "result", is_error: false, result: "done", usage: { output_tokens: 1 } },
      ]),
    );

    const boundaries: ProviderRuntimeEvent[] = [];
    provider.on("event", (runtimeEvent: ProviderRuntimeEvent) => {
      if (runtimeEvent.event.type === AgentEventType.AssistantMessageBoundary) boundaries.push(runtimeEvent);
    });

    await runClaudeCommand(provider.sendTurn({
      turnExecutionId: "test-execution",
      sessionId: "mcode-thread-boundary-no-text",
      threadId: "thread-boundary-no-text",
      message: "go",
      cwd: "/tmp",
      model: "claude-sonnet-4-6",
      permissionMode: "default",
      interactionMode: "build",
      providerOptions: {},
    }));
    await new Promise((r) => setTimeout(r, 10));

    expect(boundaries).toHaveLength(0);
  });

  it("drops a self-started continuation the server declines while a queued prompt holds the thread", async () => {
    let releaseContinuation!: () => void;
    const continuationReleased = new Promise<void>((resolve) => {
      releaseContinuation = resolve;
    });
    let resolveTurnComplete!: () => void;
    const turnCompleteSeen = new Promise<void>((resolve) => {
      resolveTurnComplete = resolve;
    });
    let resolveBText!: () => void;
    const bTextSeen = new Promise<void>((resolve) => {
      resolveBText = resolve;
    });
    const events: ProviderRuntimeEvent[] = [];

    mockQuery.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      const iterator = prompt[Symbol.asyncIterator]();
      let stage = 0;
      const gen: AsyncGenerator<Record<string, unknown>, void> = {
        async next() {
          switch (stage++) {
            case 0:
              await iterator.next();
              return { value: { type: "system", subtype: "init", session_id: "sdk-ordering" }, done: false };
            case 1:
              return {
                value: {
                  type: "assistant",
                  message: { content: [{ type: "text", text: "A" }], stop_reason: "end_turn" },
                },
                done: false,
              };
            case 2:
              return { value: { type: "result", is_error: false, result: "A", usage: { output_tokens: 1 } }, done: false };
            case 3:
              await continuationReleased;
              return {
                value: {
                  type: "stream_event",
                  event: { type: "content_block_delta", delta: { type: "text_delta", text: "A continuation" } },
                },
                done: false,
              };
            case 4:
              await iterator.next();
              return {
                value: {
                  type: "assistant",
                  message: { content: [{ type: "text", text: "B" }], stop_reason: "end_turn" },
                },
                done: false,
              };
            case 5:
              return {
                value: {
                  type: "stream_event",
                  event: { type: "content_block_delta", delta: { type: "text_delta", text: "B started" } },
                },
                done: false,
              };
            case 6:
              return { value: { type: "result", is_error: false, result: "B", usage: { output_tokens: 1 } }, done: false };
            default:
              return { value: undefined as never, done: true };
          }
        },
        async return() {
          return { value: undefined as never, done: true };
        },
        async throw(error: unknown) {
          throw error;
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
      return Object.assign(gen, { ...queryMethodStubs(), close: vi.fn() });
    });

    provider = new ClaudeProvider(
      stubEnvService(),
      stubJobObject(),
      undefined,
      undefined,
      undefined,
      {
        ...mockProviderHost((runtimeEvent) => {
          events.push(runtimeEvent);
          if (runtimeEvent.event.type === AgentEventType.TurnComplete && runtimeEvent.event.turnExecutionId === "A") {
            resolveTurnComplete();
          }
          if (runtimeEvent.event.type === AgentEventType.TextDelta && runtimeEvent.event.delta === "B started") {
            resolveBText();
          }
        }),
        // The queued prompt was admitted first, so the server refuses the self-started turn.
        turns: { open: async () => ({ kind: "declined" as const, reason: "busy" as const }), settleBackgroundTool: async () => {} },
      },
    );

    await runClaudeCommand(provider.sendTurn({
      turnExecutionId: "A",
      sessionId: "mcode-thread-ordering",
      threadId: "thread-ordering",
      message: "first",
      cwd: "/tmp",
      model: "claude-sonnet-4-6",
      permissionMode: "default",
      interactionMode: "build",
      providerOptions: {},
    }));
    await turnCompleteSeen;

    await runClaudeCommand(provider.sendTurn({
      turnExecutionId: "B",
      sessionId: "mcode-thread-ordering",
      threadId: "thread-ordering",
      message: "second",
      cwd: "/tmp",
      model: "claude-sonnet-4-6",
      permissionMode: "default",
      interactionMode: "build",
      providerOptions: {},
    }));
    releaseContinuation();
    await bTextSeen;

    const continuation = events.find(
      (runtimeEvent) => runtimeEvent.event.type === AgentEventType.TextDelta && runtimeEvent.event.delta === "A continuation",
    );
    expect(continuation).toBeUndefined();
    expect(
      events.some(
        (runtimeEvent) => runtimeEvent.event.type === AgentEventType.TurnStarted && runtimeEvent.event.turnExecutionId === "B",
      ),
    ).toBe(true);
    expect(
      events.find((runtimeEvent) => runtimeEvent.event.type === AgentEventType.TextDelta && runtimeEvent.event.delta === "B started")?.event.turnExecutionId,
    ).toBe("B");
  });
});
