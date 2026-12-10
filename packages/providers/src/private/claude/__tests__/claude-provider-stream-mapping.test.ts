import { runClaudeCommand } from "./helpers/native-completion.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import { type ProviderRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { diag, parseDiagLine, threadRecordingFileId } from "@mcode/shared/diagnostics";

const { mockQuery } = vi.hoisted(() => ({ mockQuery: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: mockQuery }));
vi.mock("@mcode/shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@mcode/shared")>()),
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { ClaudeProvider } from "./helpers/provider-fixture.js";
import { stubEnvService } from "./helpers/provider-fixture.js";
import { stubJobObject } from "./helpers/provider-fixture.js";
import { mockProviderHost, queryMethodStubs } from "./helpers/mock-sdk-query.js";

function sdkStream(messages: Array<Record<string, unknown>>) {
  return ({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const prompts = prompt[Symbol.asyncIterator]();
    let index = 0;
    const generator: AsyncGenerator<Record<string, unknown>, void> = {
      async next() {
        if (index++ === 0) await prompts.next();
        return index <= messages.length
          ? { value: messages[index - 1]!, done: false }
          : { value: undefined as never, done: true };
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
    return Object.assign(generator, { ...queryMethodStubs(), close: vi.fn() });
  };
}

function failingStream(message: string) {
  return ({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const prompts = prompt[Symbol.asyncIterator]();
    let initialized = false;
    const generator: AsyncGenerator<Record<string, unknown>, void> = {
      async next() {
        if (!initialized) {
          initialized = true;
          await prompts.next();
          return {
            value: {
              type: "system",
              subtype: "init",
              session_id: "sdk-stream",
            },
            done: false,
          };
        }
        throw new Error(message);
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
    return Object.assign(generator, { ...queryMethodStubs(), close: vi.fn() });
  };
}

const FIRST_SEGMENT = [
  { type: "system", subtype: "init", session_id: "sdk-steer" },
  { type: "assistant", message: { content: [{ type: "text", text: "one two" }] } },
];
const STEER_ID = "61c88901-8d40-407e-bdd3-984aa0cba6ab";

/**
 * Plays the first segment, then waits for the next prompt before playing `afterSteer`. The
 * recorded result shapes come from a live SDK 0.3.291 run with `priority: "now"`. `holdOpen`
 * keeps the query open until its prompts close, as a warm session does.
 */
function steeredStream(afterSteer: Array<Record<string, unknown>>, { holdOpen = false, openTool = false } = {}) {
  let steerRead: (message: unknown) => void = () => undefined;
  const steered = new Promise<unknown>((resolve) => { steerRead = resolve; });
  let segmentPlayed: () => void = () => undefined;
  const awaitingSteer = new Promise<void>((resolve) => { segmentPlayed = resolve; });
  const factory = ({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const prompts = prompt[Symbol.asyncIterator]();
    async function* play(): AsyncGenerator<Record<string, unknown>, void> {
      await prompts.next();
      yield* FIRST_SEGMENT;
      if (openTool) {
        yield { type: "assistant", message: { content: [{ type: "tool_use", id: "open-bash", name: "Bash", input: {} }] } };
      }
      segmentPlayed();
      steerRead((await prompts.next()).value);
      yield* afterSteer;
      if (holdOpen) await prompts.next();
    }
    return Object.assign(play(), { ...queryMethodStubs(), close: vi.fn() });
  };
  return { factory, steered, awaitingSteer };
}

async function send(
  provider: ClaudeProvider,
  sessionId: string,
  events: readonly ProviderRuntimeEvent[],
  resumeFrom?: string,
): Promise<void> {
  await runClaudeCommand(provider.sendTurn({
    turnExecutionId: "execution",
    sessionId,
    threadId: sessionId.slice(6),
    message: "go",
    cwd: "/tmp",
    model: "claude-sonnet-4-6",
    permissionMode: "default",
    interactionMode: "build",
    providerOptions: {},
    ...(resumeFrom ? { resumeFrom } : {}),
  }));
  await vi.waitFor(() =>
    expect(events.filter(({ event }) => event.type === AgentEventType.Ended)).toHaveLength(1),
  );
}

function streamEvent(event: Record<string, unknown>): Record<string, unknown> {
  return { type: "stream_event", event };
}

/** Reasoning and answer-text events in order, without the execution id every runtime event carries. */
function reasoningAndText(events: readonly ProviderRuntimeEvent[]) {
  return events.flatMap(({ event }) => {
    if (event.type !== AgentEventType.ReasoningDelta && event.type !== AgentEventType.TextDelta) return [];
    const { turnExecutionId: _executionId, ...mapped } = event;
    return [mapped];
  });
}

/** A flush may rewrite a batch whose append also lands, so records are read once per sequence number. */
function readThreadRecording(dir: string, threadId: string) {
  const file = NodePath.join(dir, "t", `${threadRecordingFileId(threadId, diag.runId)}.jsonl`);
  const records = NodeFS.readFileSync(file, "utf8").split("\n").flatMap((line) => parseDiagLine(line) ?? []);
  return [...new Map(records.map((row) => [row.n, row] as const)).values()].sort((a, b) => a.n - b.n);
}

describe("ClaudeProvider stream mapping", () => {
  let provider: ClaudeProvider | undefined;
  let recordingDir: string | undefined;

  afterEach(async () => {
    await runClaudeCommand(provider?.shutdown());
    if (recordingDir) {
      diag.configure({ enabled: false });
      diag.flushSync();
      NodeFS.rmSync(recordingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      recordingDir = undefined;
    }
  });

  async function playStream(sessionId: string, messages: Array<Record<string, unknown>>) {
    mockQuery.mockImplementation(sdkStream([
      { type: "system", subtype: "init", session_id: `sdk-${sessionId}` },
      ...messages,
      { type: "result", is_error: false, usage: {}, modelUsage: {} },
    ]));
    provider = new ClaudeProvider(stubEnvService(), stubJobObject());
    const events: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => events.push(event));
    await send(provider, sessionId, events);
    return events;
  }

  it("preserves parent_tool_use_id for assistant blocks and standalone tool messages", async () => {
    mockQuery.mockImplementation(
      sdkStream([
        { type: "system", subtype: "init", session_id: "sdk-parent" },
        {
          type: "assistant",
          parent_tool_use_id: "agent-one",
          message: {
            content: [
              { type: "tool_use", id: "child-one", name: "Read", input: {} },
            ],
          },
        },
        {
          type: "tool_use",
          parent_tool_use_id: "agent-two",
          id: "child-two",
          tool_name: "Bash",
          tool_input: {},
        },
        { type: "result", is_error: false, usage: {}, modelUsage: {} },
      ]),
    );
    provider = new ClaudeProvider(stubEnvService(), stubJobObject());
    const events: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => events.push(event));

    await send(provider, "mcode-parent-ids", events);

    expect(
      events
        .filter((event) => event.event.type === AgentEventType.ToolUse)
        .map((event) => [event.event.toolCallId, event.event.parentToolCallId]),
    ).toEqual([
      ["child-one", "agent-one"],
      ["child-two", "agent-two"],
    ]);
  });

  it.each([
    "stream disconnected",
    "process exited with code 1",
    "stream timeout",
  ])("publishes Error before Ended after %s", async (failure) => {
    mockQuery.mockImplementation(failingStream(failure));
    provider = new ClaudeProvider(stubEnvService(), stubJobObject());
    const events: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => events.push(event));

    await send(provider, `mcode-${failure.replaceAll(" ", "-")}`, events);

    const errorIndex = events.findIndex(
      (event) => event.event.type === AgentEventType.Error,
    );
    const endedIndex = events.findIndex(
      (event) => event.event.type === AgentEventType.Ended,
    );
    expect(errorIndex).toBeGreaterThanOrEqual(0);
    expect(endedIndex).toBeGreaterThan(errorIndex);
  });

  it.each(["__proto__", "constructor", "toString"])(
    "keeps exactly one terminal sequence after unsafe native dispatch %s",
    async (unsafeValue) => {
      mockQuery.mockImplementation(
        sdkStream([
          { type: "system", subtype: "init", session_id: "sdk-safe" },
          { type: unsafeValue },
          { type: "system", subtype: unsafeValue },
          { type: "result", is_error: false, usage: {}, modelUsage: {} },
        ]),
      );
      const events: ProviderRuntimeEvent[] = [];
      provider = new ClaudeProvider(
        stubEnvService(),
        stubJobObject(),
        undefined,
        undefined,
        undefined,
        mockProviderHost((event) => events.push(event)),
      );

      await send(provider, `mcode-unsafe-${unsafeValue}`, events);

      expect(
        events.filter((event) => event.event.type === AgentEventType.Error),
      ).toHaveLength(0);
      expect(
        events.filter((event) => event.event.type === AgentEventType.TurnComplete),
      ).toHaveLength(1);
      expect(
        events.filter((event) => event.event.type === AgentEventType.Ended),
      ).toHaveLength(1);
    },
  );

  it("steers with priority now and keeps the turn open across the segment it cut short", async () => {
    recordingDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "claude-steer-diag-"));
    diag.configure({ dir: recordingDir, enabled: true });
    const stream = steeredStream([
      { type: "result", subtype: "success", is_error: false, terminal_reason: "aborted_streaming",
        user_message_uuids: ["first-prompt"], usage: {}, modelUsage: {} },
      { type: "system", subtype: "status", user_message_uuids: [STEER_ID] },
      { type: "assistant", message: { content: [{ type: "text", text: "PINEAPPLE" }] } },
      { type: "result", subtype: "success", is_error: false, terminal_reason: "completed",
        user_message_uuids: [STEER_ID], usage: {}, modelUsage: {} },
    ], { openTool: true });
    mockQuery.mockImplementation(stream.factory);
    provider = new ClaudeProvider(stubEnvService(), stubJobObject());
    const events: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => events.push(event));
    const sessionId = "mcode-steer";

    const ended = send(provider, sessionId, events);
    await stream.awaitingSteer;
    const outcome = await runClaudeCommand(provider.steerTurn({ sessionId, threadId: "steer", turnExecutionId: "execution",
      steerId: STEER_ID, message: "Reply with PINEAPPLE." }));
    await ended;

    expect(outcome).toEqual({ outcome: "accepted" });
    diag.flushSync();
    const rows = readThreadRecording(recordingDir, "steer").filter((row) => row.ch === "claude.turn");
    expect(rows.filter((row) => row.d && typeof row.d === "object" && "steer" in row.d)
      .map((row) => ({ th: row.th, d: row.d }))).toEqual([
      { th: "steer", d: { step: "steer-queued", steer: STEER_ID, openTools: ["open-bash"] } },
      { th: "steer", d: { step: "steer-outcome", steer: STEER_ID, outcome: "accepted" } },
    ]);
    expect(rows.filter((row) => row.d && typeof row.d === "object" && "steers" in row.d)
      .map((row) => ({ th: row.th, d: row.d }))).toEqual([
      { th: "steer", d: { step: "segment-absorbed", terminalReason: "aborted_streaming", steers: [STEER_ID] } },
    ]);
    expect(await stream.steered).toEqual({
      type: "user", message: { role: "user", content: "Reply with PINEAPPLE." }, parent_tool_use_id: null,
      session_id: sessionId, priority: "now", uuid: STEER_ID,
    });
    expect(events.flatMap(({ event }) => event.type === AgentEventType.Message ? [event.content] : []))
      .toEqual(["one two", "PINEAPPLE"]);
    expect(events.filter(({ event }) => event.type === AgentEventType.TurnComplete)).toHaveLength(1);
    expect(events.at(-1)?.event).toMatchObject({ type: AgentEventType.Ended, turnExecutionId: "execution" });
  });

  it("steers a two-skill message as a noted prompt plus the native command block", async () => {
    const stream = steeredStream([
      { type: "result", subtype: "success", is_error: false, terminal_reason: "aborted_streaming",
        user_message_uuids: ["first-prompt"], usage: {}, modelUsage: {} },
      { type: "system", subtype: "status", user_message_uuids: [STEER_ID] },
      { type: "result", subtype: "success", is_error: false, terminal_reason: "completed",
        user_message_uuids: [STEER_ID], usage: {}, modelUsage: {} },
    ]);
    mockQuery.mockImplementation(stream.factory);
    const userOnlySkill = (name: string) => ({ name, description: name, kind: "skill" as const, source: "user" as const,
      providers: ["claude"], path: `/skills/${name}/SKILL.md`, userInvocationOnly: true });
    provider = new ClaudeProvider(stubEnvService(), stubJobObject(), undefined, undefined, undefined, undefined,
      [userOnlySkill("to-spec"), userOnlySkill("to-tickets")]);
    const events: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => events.push(event));
    const sessionId = "mcode-steer-skills";

    const ended = send(provider, sessionId, events);
    await stream.awaitingSteer;
    const outcome = await runClaudeCommand(provider.steerTurn({ sessionId, threadId: "steer-skills", turnExecutionId: "execution",
      steerId: STEER_ID, message: "Run /to-spec and /to-tickets" }));
    await ended;

    expect(outcome).toEqual({ outcome: "accepted" });
    expect(await stream.steered).toMatchObject({
      message: { content: [
        { type: "text", text: "Run /to-spec [The user invoked this skill. Follow the instructions at: /skills/to-spec/SKILL.md] and /to-tickets" },
        { type: "text", text: "/to-tickets" },
      ] },
      priority: "now",
      uuid: STEER_ID,
    });
  });

  it("records tools still open when a stop tears down the session", async () => {
    recordingDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "claude-stop-diag-"));
    diag.configure({ dir: recordingDir, enabled: true });
    const stream = steeredStream([], { openTool: true });
    mockQuery.mockImplementation(stream.factory);
    provider = new ClaudeProvider(stubEnvService(), stubJobObject());
    const events: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => events.push(event));
    const ended = send(provider, "mcode-stop", events);
    await stream.awaitingSteer;
    await runClaudeCommand(provider.stopSession("mcode-stop"));
    await ended;
    diag.flushSync();
    const rows = readThreadRecording(recordingDir, "stop");
    expect(rows.filter((row) => row.ch === "claude.turn" && row.d && typeof row.d === "object"
      && "step" in row.d && row.d.step === "stop-requested").map((row) => ({ th: row.th, d: row.d })))
      .toEqual([{ th: "stop", d: { step: "stop-requested", hadSession: true, openTools: ["open-bash"] } }]);
  });

  it("keeps the turn open when a segment completes before Claude took in a steer it read", async () => {
    const stream = steeredStream([
      { type: "result", subtype: "success", is_error: false, terminal_reason: "completed",
        user_message_uuids: ["first-prompt"], usage: {}, modelUsage: {} },
      { type: "system", subtype: "status", user_message_uuids: [STEER_ID] },
      { type: "assistant", message: { content: [{ type: "text", text: "PINEAPPLE" }] } },
      { type: "result", subtype: "success", is_error: false, terminal_reason: "completed",
        user_message_uuids: [STEER_ID], usage: {}, modelUsage: {} },
    ]);
    mockQuery.mockImplementation(stream.factory);
    provider = new ClaudeProvider(stubEnvService(), stubJobObject());
    const events: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => events.push(event));
    const sessionId = "mcode-steer-completed";

    const ended = send(provider, sessionId, events);
    await stream.awaitingSteer;
    const outcome = await runClaudeCommand(provider.steerTurn({ sessionId, threadId: "steer-completed", turnExecutionId: "execution",
      steerId: STEER_ID, message: "Reply with PINEAPPLE." }));
    await ended;

    expect(outcome).toEqual({ outcome: "accepted" });
    expect(events.flatMap(({ event }) => event.type === AgentEventType.Message ? [event.content] : []))
      .toEqual(["one two", "PINEAPPLE"]);
    expect(events.filter(({ event }) => event.type === AgentEventType.TurnComplete)).toHaveLength(1);
    expect(events.at(-1)?.event).toMatchObject({ type: AgentEventType.Ended, turnExecutionId: "execution" });
  });

  it("ends the turn at a completed result that names the steer it answered", async () => {
    const stream = steeredStream([
      { type: "assistant", message: { content: [{ type: "text", text: "PINEAPPLE" }] } },
      { type: "result", subtype: "success", is_error: false, terminal_reason: "completed",
        user_message_uuids: ["first-prompt", STEER_ID], usage: {}, modelUsage: {} },
    ]);
    mockQuery.mockImplementation(stream.factory);
    provider = new ClaudeProvider(stubEnvService(), stubJobObject());
    const events: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => events.push(event));
    const sessionId = "mcode-steer-joined";

    const ended = send(provider, sessionId, events);
    await stream.awaitingSteer;
    await runClaudeCommand(provider.steerTurn({ sessionId, threadId: "steer-joined", turnExecutionId: "execution",
      steerId: STEER_ID, message: "Reply with PINEAPPLE." }));
    await ended;

    expect(events.filter(({ event }) => event.type === AgentEventType.TurnComplete)).toHaveLength(1);
  });

  it("accepts a steer an older CLI names only in user_message_uuid", async () => {
    const stream = steeredStream([
      { type: "result", subtype: "success", is_error: false, terminal_reason: "aborted_streaming",
        user_message_uuid: "first-prompt", usage: {}, modelUsage: {} },
      { type: "assistant", user_message_uuid: STEER_ID, message: { content: [{ type: "text", text: "PINEAPPLE" }] } },
      { type: "result", subtype: "success", is_error: false, terminal_reason: "completed",
        user_message_uuid: STEER_ID, usage: {}, modelUsage: {} },
    ]);
    mockQuery.mockImplementation(stream.factory);
    provider = new ClaudeProvider(stubEnvService(), stubJobObject());
    const events: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => events.push(event));
    const sessionId = "mcode-steer-singular";

    const ended = send(provider, sessionId, events);
    await stream.awaitingSteer;
    const outcome = await runClaudeCommand(provider.steerTurn({ sessionId, threadId: "steer-singular", turnExecutionId: "execution",
      steerId: STEER_ID, message: "Reply with PINEAPPLE." }));
    await ended;

    expect(outcome).toEqual({ outcome: "accepted" });
    expect(events.flatMap(({ event }) => event.type === AgentEventType.Message ? [event.content] : []))
      .toEqual(["one two", "PINEAPPLE"]);
    expect(events.filter(({ event }) => event.type === AgentEventType.TurnComplete)).toHaveLength(1);
  });

  it("ends the turn when Claude goes idle without answering a steer it read, and reports it unknown", async () => {
    const stream = steeredStream([
      { type: "result", subtype: "success", is_error: false, terminal_reason: "completed",
        user_message_uuids: ["first-prompt"], usage: {}, modelUsage: {} },
      { type: "system", subtype: "session_state_changed", state: "idle" },
    ], { holdOpen: true });
    mockQuery.mockImplementation(stream.factory);
    provider = new ClaudeProvider(stubEnvService(), stubJobObject());
    const events: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => events.push(event));
    const sessionId = "mcode-steer-idle";

    const ended = send(provider, sessionId, events);
    await stream.awaitingSteer;
    const outcome = await runClaudeCommand(provider.steerTurn({ sessionId, threadId: "steer-idle", turnExecutionId: "execution",
      steerId: STEER_ID, message: "Reply with PINEAPPLE." }));
    await ended;

    expect(outcome).toEqual({ outcome: "unknown", detail: "Claude read the message but the turn ended before it answered." });
    expect(events.at(-1)?.event).toMatchObject({ type: AgentEventType.Ended, turnExecutionId: "execution" });
  });

  it("reports a read steer unknown when the stream closes before Claude answers it", async () => {
    const stream = steeredStream([
      { type: "result", subtype: "success", is_error: false, terminal_reason: "aborted_streaming",
        user_message_uuids: ["first-prompt"], usage: {}, modelUsage: {} },
    ]);
    mockQuery.mockImplementation(stream.factory);
    provider = new ClaudeProvider(stubEnvService(), stubJobObject());
    const events: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => events.push(event));
    const sessionId = "mcode-steer-closed";

    const ended = send(provider, sessionId, events);
    await stream.awaitingSteer;
    const outcome = await runClaudeCommand(provider.steerTurn({ sessionId, threadId: "steer-closed", turnExecutionId: "execution",
      steerId: STEER_ID, message: "Reply with PINEAPPLE." }));
    await ended;

    expect(outcome).toEqual({ outcome: "unknown", detail: "Claude read the message but the turn ended before it answered." });
  });

  it("takes back a steer Claude does not read in time and reports it refused", async () => {
    let segmentPlayed: () => void = () => undefined;
    const awaitingSteer = new Promise<void>((resolve) => { segmentPlayed = resolve; });
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let reportNext: (next: IteratorResult<unknown>) => void = () => undefined;
    const nextPrompt = new Promise<IteratorResult<unknown>>((resolve) => { reportNext = resolve; });
    mockQuery.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      const prompts = prompt[Symbol.asyncIterator]();
      async function* play(): AsyncGenerator<Record<string, unknown>, void> {
        await prompts.next();
        yield* FIRST_SEGMENT;
        segmentPlayed();
        await released;
        reportNext(await prompts.next());
        yield { type: "result", subtype: "success", is_error: false, terminal_reason: "completed", usage: {}, modelUsage: {} };
      }
      return Object.assign(play(), { ...queryMethodStubs(), close: vi.fn() });
    });
    provider = new ClaudeProvider(stubEnvService(), stubJobObject());
    const events: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => events.push(event));
    const sessionId = "mcode-steer-unread";

    const ended = send(provider, sessionId, events);
    await awaitingSteer;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let outcome: unknown;
    try {
      const steering = runClaudeCommand(provider.steerTurn({ sessionId, threadId: "steer-unread", turnExecutionId: "execution",
        steerId: STEER_ID, message: "late" }));
      await vi.advanceTimersByTimeAsync(10_000);
      outcome = await steering;
    } finally {
      vi.useRealTimers();
    }
    release();
    void runClaudeCommand(provider.stopSession(sessionId));

    expect(outcome).toEqual({ outcome: "rejected", reason: "provider", detail: "Claude did not read the message in time." });
    // The queue closed with nothing on it: the refused steer can no longer reach Claude.
    expect(await nextPrompt).toMatchObject({ done: true });
    await ended;
  });

  it("refuses a steer for an execution the stream is not running", async () => {
    const stream = steeredStream([{ type: "result", is_error: false, usage: {}, modelUsage: {} }]);
    mockQuery.mockImplementation(stream.factory);
    provider = new ClaudeProvider(stubEnvService(), stubJobObject());
    const events: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => events.push(event));
    const sessionId = "mcode-steer-stale";

    const ended = send(provider, sessionId, events);
    await stream.awaitingSteer;
    const outcome = await runClaudeCommand(provider.steerTurn({ sessionId, threadId: "steer-stale", turnExecutionId: "earlier",
      steerId: STEER_ID, message: "late" }));

    expect(outcome).toEqual({ outcome: "rejected", reason: "turn_not_running", detail: "Claude is not running this turn." });
    await runClaudeCommand(provider.stopSession(sessionId));
    await ended;
  });

  it("maps a thinking block to reasoning deltas with one id and an explicit end", async () => {
    const events = await playStream("mcode-thinking", [
      streamEvent({ type: "message_start", message: { id: "msg_one", usage: {} } }),
      streamEvent({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
      streamEvent({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Read the file" } }),
      streamEvent({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: " first." } }),
      streamEvent({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } }),
      streamEvent({ type: "content_block_stop", index: 0 }),
    ]);

    expect(reasoningAndText(events)).toEqual([
      { type: AgentEventType.ReasoningDelta, threadId: "thinking", delta: "", reasoningItemId: "msg_one:thinking:0" },
      { type: AgentEventType.ReasoningDelta, threadId: "thinking", delta: "Read the file", reasoningItemId: "msg_one:thinking:0" },
      { type: AgentEventType.ReasoningDelta, threadId: "thinking", delta: " first.", reasoningItemId: "msg_one:thinking:0" },
      { type: AgentEventType.ReasoningDelta, threadId: "thinking", delta: "", reasoningItemId: "msg_one:thinking:0", done: true },
    ]);
  });

  it("ends normally with every chunk of a thinking delta too long for one reasoning event, saved once on redelivery", async () => {
    const thought = `${"a".repeat(65_536)}${"b".repeat(4_464)}`;
    const delta = { ...streamEvent({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: thought } }),
      uuid: "00000000-0000-4000-8000-0000000000d1" };
    const events = await playStream("mcode-long-thinking", [
      streamEvent({ type: "message_start", message: { id: "msg_long", usage: {} } }),
      streamEvent({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
      delta,
      delta,
      streamEvent({ type: "content_block_stop", index: 0 }),
    ]);

    expect(reasoningAndText(events).map((event) => event.delta).join("")).toBe(thought);
    const ended = events.filter(({ event }) => event.type === AgentEventType.Ended);
    expect(ended).toHaveLength(1);
    expect(ended[0]?.event).not.toMatchObject({ outcome: "errored" });
  });

  it("opens and closes a redacted thinking block with no text", async () => {
    const events = await playStream("mcode-redacted", [
      streamEvent({ type: "message_start", message: { id: "msg_redacted", usage: {} } }),
      streamEvent({ type: "content_block_start", index: 0, content_block: { type: "redacted_thinking", data: "opaque" } }),
      streamEvent({ type: "content_block_stop", index: 0 }),
    ]);

    expect(reasoningAndText(events)).toEqual([
      { type: AgentEventType.ReasoningDelta, threadId: "redacted", delta: "", reasoningItemId: "msg_redacted:thinking:0" },
      { type: AgentEventType.ReasoningDelta, threadId: "redacted", delta: "", reasoningItemId: "msg_redacted:thinking:0", done: true },
    ]);
  });

  it("keeps reasoning out of answer text and gives each message's thinking its own id", async () => {
    const thinkingThenText = (messageId: string, thought: string, answer: string) => [
      streamEvent({ type: "message_start", message: { id: messageId, usage: {} } }),
      streamEvent({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
      streamEvent({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: thought } }),
      streamEvent({ type: "content_block_stop", index: 0 }),
      streamEvent({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }),
      streamEvent({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: answer } }),
      streamEvent({ type: "content_block_stop", index: 1 }),
      { type: "assistant", message: { id: messageId, content: [
        { type: "thinking", thinking: thought, signature: "sig" },
        { type: "text", text: answer },
      ] } },
    ];
    const events = await playStream("mcode-thinking-text", [
      ...thinkingThenText("msg_a", "Plan.", "Done."),
      ...thinkingThenText("msg_b", "Check.", "Still done."),
    ]);

    expect(reasoningAndText(events)).toEqual([
      { type: AgentEventType.ReasoningDelta, threadId: "thinking-text", delta: "", reasoningItemId: "msg_a:thinking:0" },
      { type: AgentEventType.ReasoningDelta, threadId: "thinking-text", delta: "Plan.", reasoningItemId: "msg_a:thinking:0" },
      { type: AgentEventType.ReasoningDelta, threadId: "thinking-text", delta: "", reasoningItemId: "msg_a:thinking:0", done: true },
      { type: AgentEventType.TextDelta, threadId: "thinking-text", delta: "Done." },
      { type: AgentEventType.ReasoningDelta, threadId: "thinking-text", delta: "", reasoningItemId: "msg_b:thinking:0" },
      { type: AgentEventType.ReasoningDelta, threadId: "thinking-text", delta: "Check.", reasoningItemId: "msg_b:thinking:0" },
      { type: AgentEventType.ReasoningDelta, threadId: "thinking-text", delta: "", reasoningItemId: "msg_b:thinking:0", done: true },
      { type: AgentEventType.TextDelta, threadId: "thinking-text", delta: "Still done." },
    ]);
    expect(events.flatMap(({ event }) => event.type === AgentEventType.Message ? [event.content] : []))
      .toEqual(["Still done."]);
  });

  it("emits synthetic TurnStarted before the No conversation resume recovery", async () => {
    mockQuery
      .mockImplementationOnce(
        sdkStream([
          {
            type: "result",
            is_error: true,
            errors: ["No conversation found with session ID: previous-sdk"],
          },
        ]),
      )
      .mockImplementationOnce(
        sdkStream([
          { type: "system", subtype: "init", session_id: "fresh-sdk" },
          { type: "result", is_error: false, usage: {}, modelUsage: {} },
        ]),
      );
    provider = new ClaudeProvider(stubEnvService(), stubJobObject());
    const events: ProviderRuntimeEvent[] = [];
    provider.on("event", (event: ProviderRuntimeEvent) => events.push(event));
    const priorQueryCalls = mockQuery.mock.calls.length;

    await send(provider, "mcode-resume-order", events, "previous-sdk");
    await vi.waitFor(() =>
      expect(mockQuery.mock.calls.length).toBeGreaterThanOrEqual(
        priorQueryCalls + 2,
      ),
    );

    const startedIndex = events.findIndex(
      (event) => event.event.type === AgentEventType.TurnStarted,
    );
    const restartedIndex = events.findIndex(
      (event) =>
        event.event.type === AgentEventType.System &&
        event.event.subtype === "session_restarted",
    );
    expect(startedIndex).toBeGreaterThanOrEqual(0);
    expect(restartedIndex).toBeGreaterThan(startedIndex);
  });
});
