import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Layer } from "effect";
import { runWithLayer } from "../../../../shared/src/effect/testing.js";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { isNativeTurnSteerCapable as isTurnSteerCapable, createCodexProvider } from "../../index.js";
import { mockShutdownHost } from "../../private/__tests__/helpers/mock-shutdown-host.js";
import { type NativePlanQuestionBatch } from "@mcode/contracts/models/plan-questions";
import { type ProviderRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";
import { CodexProvider, stubEnvService } from "./codex-provider-test-fixture.js";
import { CodexEventMapper } from "../../private/codex/codex-event-mapper.js";
import type { ProviderBackgroundToolSettlement, ProviderEventSinkPort, ProviderProcessRunner } from "../../host-ports.js";
import { currentCodexVersion, clearVersionCache } from "../../private/codex/codex-version.js";

const { spawn, cli } = vi.hoisted(() => ({ spawn: vi.fn(), cli: { version: "0.150.0" } }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn,
}));
vi.mock("which", () => ({ default: async () => "/usr/bin/codex" }));

interface RpcRequest {
  id?: number;
  method: string;
  params?: { turnId?: string; expectedTurnId?: string; threadId?: string; processId?: string };
}

class NativeProcess extends NodeEvents.EventEmitter {
  readonly stdin = new NodeStream.PassThrough();
  readonly stdout = new NodeStream.PassThrough();
  readonly stderr = new NodeStream.PassThrough();
  readonly requests: RpcRequest[] = [];
  readonly kill = vi.fn(() => {
    setImmediate(() => this.emit("exit", 0, null));
    return true;
  });
  /** When set, `turn/steer` answers with this JSON-RPC error message. */
  steerError: string | undefined;
  /** When set, `turn/interrupt` gets this reply in place of a response and an interrupted completion. */
  interruptReply: ((request: RpcRequest) => void) | undefined;
  /** When true, `turn/start` waits for {@link answerHeldTurnStart} or {@link failHeldTurnStart}. */
  holdTurnStart = false;
  initializeReply: ((request: RpcRequest) => void) | undefined;
  terminateReply: ((request: RpcRequest) => void) | undefined;
  private heldTurnStart: RpcRequest | undefined;
  private buffer = "";
  private turnCount = 0;

  constructor() {
    super();
    // A real process's stdout ends once its last bytes are read after it exits.
    this.once("exit", () => this.stdout.end());
    this.stdin.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString();
      const lines = this.buffer.split("\n");
      this.buffer = lines.pop() ?? "";
      for (const line of lines) this.respond(JSON.parse(line));
    });
  }

  complete(turnId: string, status = "completed"): void {
    this.stdout.write(JSON.stringify({ method: "turn/completed", params: {
      threadId: "native-thread", turn: { id: turnId, status, items: [] },
    } }) + "\n");
  }

  commandItem(method: "started" | "completed", item: Record<string, unknown>, turnId = "native-turn-1"): void {
    this.stdout.write(JSON.stringify({ method: `item/${method}`, params: {
      threadId: "native-thread", turnId, item: { type: "commandExecution", ...item },
    } }) + "\n");
  }

  answerHeldTurnStart(): void {
    const held = this.takeHeldTurnStart();
    this.stdout.write(JSON.stringify({ id: held.id, result: this.resultFor(held) }) + "\n");
  }

  failHeldTurnStart(message: string): void {
    const held = this.takeHeldTurnStart();
    this.stdout.write(JSON.stringify({ id: held.id, error: { code: -32600, message } }) + "\n");
  }

  private takeHeldTurnStart(): RpcRequest {
    const held = this.heldTurnStart;
    if (!held) throw new Error("No turn/start is held");
    this.heldTurnStart = undefined;
    return held;
  }

  private respond(request: RpcRequest): void {
    this.requests.push(request);
    if (request.id === undefined) return;
    if (request.method === "thread/backgroundTerminals/terminate" && this.terminateReply) {
      this.terminateReply(request);
      return;
    }
    if (this.answerAsScripted(request)) return;
    this.stdout.write(JSON.stringify({ id: request.id, result: this.resultFor(request) }) + "\n");
    if (request.method === "turn/interrupt" && request.params?.turnId) this.complete(request.params.turnId, "interrupted");
  }

  /** Answers a request the test scripted, returning false when the default answer applies. */
  private answerAsScripted(request: RpcRequest): boolean {
    if (request.method === "initialize" && this.initializeReply) {
      this.initializeReply(request);
      return true;
    }
    if (request.method === "turn/start" && this.holdTurnStart) {
      this.heldTurnStart = request;
      return true;
    }
    if (request.method === "turn/interrupt" && this.interruptReply) {
      this.interruptReply(request);
      return true;
    }
    if (request.method === "turn/steer" && this.steerError) {
      this.stdout.write(JSON.stringify({ id: request.id, error: { code: -32600, message: this.steerError } }) + "\n");
      return true;
    }
    return false;
  }

  private resultFor(request: RpcRequest): object {
    switch (request.method) {
      case "thread/start": return { thread: { id: "native-thread" } };
      case "turn/start": return { turn: { id: `native-turn-${++this.turnCount}` } };
      case "account/rateLimits/read": return { rateLimits: {} };
      case "config/read": return { config: {} };
      case "turn/steer": return { turnId: request.params?.expectedTurnId };
      default: return {};
    }
  }
}

const request: TurnRequest<"codex"> = {
  turnId: "turn-1", turnExecutionId: "63093cff-69b8-4efb-82db-20a75f993612", sessionId: "mcode-lifecycle",
  threadId: "lifecycle", workspaceId: "fixture", cwd: process.cwd(), message: "hello",
  model: "gpt-5.4", permissionMode: "supervised", approvalReviewMode: "manual", interactionMode: "build", providerOptions: {},
};

function answerLine(delta: string): string {
  return JSON.stringify({ method: "item/agentMessage/delta",
    params: { threadId: "native-thread", turnId: "native-turn-1", itemId: "answer", delta } }) + "\n";
}

function completionLine(status: string): string {
  return JSON.stringify({ method: "turn/completed",
    params: { threadId: "native-thread", turn: { id: "native-turn-1", status, items: [] } } }) + "\n";
}

function turnEventsOf(events: ProviderRuntimeEvent[]) {
  return events.map(({ event }) => event).filter((event) => event.turnExecutionId === request.turnExecutionId);
}

function turnTexts(events: ProviderRuntimeEvent[]): string[] {
  return turnEventsOf(events).flatMap((event) => event.type === AgentEventType.TextDelta ? [event.delta] : []);
}

function turnEnds(events: ProviderRuntimeEvent[]) {
  return turnEventsOf(events).filter((event) => event.type === AgentEventType.Ended);
}

/** Lets pending stream and RPC callbacks run, so teardown reaches its interrupt. */
function settleIo(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function createProvider(eventSink?: ProviderEventSinkPort, runProcess: ProviderProcessRunner = async () => ({ stdout: `codex-cli ${cli.version}`, stderr: "" })) {
  const settings = { provider: { cli: { codex: "codex" } } };
  const getSettings = vi.fn(async () => settings);
  const child = new NativeProcess();
  const catalogShutdown = vi.fn(async () => {});
  const settlements: ProviderBackgroundToolSettlement[] = [];
  spawn.mockImplementation(() => {
    setImmediate(() => child.emit("spawn"));
    return child;
  });
  const provider = new CodexProvider(
    { get: getSettings }, stubEnvService(),
    { persistGeneratedImageFromPath: () => { throw new Error("Unexpected image"); } },
    {
      listModels: async () => [], currentSkills: () => [], currentPrompts: () => [],
      refreshCustomPrompts: async () => ({ prompts: [] }), shutdown: catalogShutdown,
    },
    undefined, undefined, eventSink, async (settlement) => { settlements.push(settlement); },
    undefined, runProcess,
  );
  const events: ProviderRuntimeEvent[] = [];
  provider.observeCanonicalEvents((event: ProviderRuntimeEvent) => events.push(event));
  const starts = () => child.requests.filter(({ method }) => method === "turn/start");
  const complete = async (number: number, executionId: string) => {
    await vi.waitFor(() => expect(starts()).toHaveLength(number));
    child.complete(`native-turn-${number}`);
    await vi.waitFor(() => expect(events).toContainEqual({ deliveryAttempt: 1, event: {
      type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: executionId, outcome: "completed",
    } }));
  };
  return { provider, child, settings, getSettings, starts, complete, events, catalogShutdown, settlements };
}

const backgroundBuild = { id: "build", processId: "101", command: "  bun run build  ", status: "inProgress" };
const backgroundSettlement = { providerId: "codex", threadId: request.threadId, executionId: request.turnExecutionId, toolCallId: "build" };

async function startBackgroundBuild(f: ReturnType<typeof createProvider>) {
  await f.provider.sendTurn(request);
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  f.child.commandItem("started", backgroundBuild);
}

async function pendingQuestion(f: ReturnType<typeof createProvider>, settled: () => Promise<void>) {
  cli.version = "0.161.0";
  const batches: NativePlanQuestionBatch[] = [];
  f.provider.bindPlanQuestions({ requested: async batch => { batches.push(batch); }, settled });
  await f.provider.sendTurn({ ...request, deliveryAttempt: 3, planTurn: { kind: "planning", planFilePath: null } });
  await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
  f.child.stdout.write(JSON.stringify({ id: 90, method: "item/tool/requestUserInput", params: {
    threadId: "native-thread", turnId: "native-turn-1", itemId: "item",
    questions: [{ id: "tone", header: "Tone", question: "Which greeting?", isOther: true, isSecret: false,
      options: [{ label: "Brief", description: "One sentence" }, { label: "Detailed", description: "A paragraph" }] }],
  } }) + "\n");
  await vi.waitFor(() => expect(batches).toHaveLength(1));
}

afterEach(() => {
  vi.clearAllMocks();
  cli.version = "0.150.0";
  clearVersionCache();
});

const STEER_ID = "1d7f7a1e-58a1-4d0b-9a55-4f4b3c0f6a10";

describe("Codex provider lifecycle through native transport", () => {
  it("clears the Stop deadline after a mid-stream interrupt and fences late output", async () => {
    const f = createProvider();
    try {
      await f.provider.sendTurn(request);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      f.child.stdout.write(answerLine("before Stop"));
      await settleIo();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await f.provider.stopSession(request.sessionId);
      expect(vi.getTimerCount()).toBe(0);
      f.child.stdout.write(answerLine("late after Stop"));
      await settleIo();
      expect(turnTexts(f.events)).toEqual(["before Stop"]);
      expect(turnEnds(f.events)).toEqual([{ type: AgentEventType.Ended, threadId: request.threadId,
        turnExecutionId: request.turnExecutionId, outcome: "cancelled" }]);
      expect(f.child.kill).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); await f.provider.shutdown(); }
  });

  it("clears the replacement deadline after a mid-stream interrupt and fences late old output", async () => {
    const f = createProvider();
    try {
      await f.provider.sendTurn(request);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      f.child.stdout.write(answerLine("before interrupt"));
      await settleIo();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await f.provider.sendTurn({ ...request, turnId: "turn-2", turnExecutionId: STEER_ID });
      await settleIo();
      await settleIo();
      expect(f.starts()).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(0);
      f.child.stdout.write(answerLine("late old output"));
      f.child.complete("native-turn-2");
      await settleIo();
      expect(turnTexts(f.events)).toEqual(["before interrupt"]);
      expect(turnEnds(f.events)).toEqual([{ type: AgentEventType.Ended, threadId: request.threadId,
        turnExecutionId: request.turnExecutionId, outcome: "cancelled" }]);
    } finally { vi.useRealTimers(); await f.provider.shutdown(); }
  });

  it("starts the replacement without a bare interrupt when the old start fails before binding", async () => {
    const f = createProvider();
    f.child.holdTurnStart = true;
    try {
      await f.provider.sendTurn(request);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      await f.provider.sendTurn({ ...request, turnId: "turn-2", turnExecutionId: STEER_ID });
      f.child.holdTurnStart = false;
      f.child.failHeldTurnStart("old start rejected");
      await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
      f.child.complete("native-turn-1");
      await vi.waitFor(() => expect(f.events.map(({ event }) => event)).toContainEqual({
        type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: STEER_ID, outcome: "completed",
      }));
      expect(f.child.requests.filter(rpc => rpc.method === "turn/interrupt")).toEqual([]);
      expect(turnEnds(f.events)).toMatchObject([{ outcome: "errored" }]);
    } finally { await f.provider.shutdown(); }
  });

  it.each(["terminal notification", "turn/start response"])("respawns a replacement blocked on an old %s and accepts the next turn", async (blocked) => {
    const f = createProvider();
    const fresh = new NativeProcess();
    const replacement = { ...request, turnId: "turn-2", turnExecutionId: STEER_ID };
    const next = { ...request, turnId: "turn-3", turnExecutionId: "83093cff-69b8-4efb-82db-20a75f993612" };
    f.child.holdTurnStart = blocked === "turn/start response";
    try {
      await f.provider.sendTurn(request);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      f.child.stdout.write(answerLine("accepted old text"));
      await vi.waitFor(() => expect(turnTexts(f.events)).toEqual(["accepted old text"]));
      f.child.interruptReply = (rpc) => f.child.stdout.write(JSON.stringify({ id: rpc.id, result: {} }) + "\n");
      spawn.mockImplementation(() => { setImmediate(() => fresh.emit("spawn")); return fresh; });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await f.provider.sendTurn(replacement);
      await settleIo();
      await vi.advanceTimersByTimeAsync(10_000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(fresh.requests.filter(rpc => rpc.method === "turn/start")).toHaveLength(1));
      fresh.complete("native-turn-1");
      await vi.waitFor(() => expect(f.events.map(({ event }) => event)).toContainEqual({
        type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: STEER_ID, outcome: "completed",
      }));
      await f.provider.sendTurn(next);
      await vi.waitFor(() => expect(fresh.requests.filter(rpc => rpc.method === "turn/start")).toHaveLength(2));
      fresh.complete("native-turn-2");
      await vi.waitFor(() => expect(f.events.filter(({ event }) => event.type === AgentEventType.Ended)).toHaveLength(3));
      // The user replaced the old turn, so it ends cancelled, not as a failure or a lost provider.
      const oldEnd = { outcome: "cancelled" };
      expect(turnEnds(f.events)).toMatchObject([oldEnd]);
      expect(turnTexts(f.events)).toEqual(["accepted old text"]);
      expect(f.events.filter(({ event }) => event.type === AgentEventType.Ended).map(({ event }) => event)).toMatchObject([
        { turnExecutionId: request.turnExecutionId, ...oldEnd },
        { turnExecutionId: STEER_ID, outcome: "completed" },
        { turnExecutionId: next.turnExecutionId, outcome: "completed" },
      ]);
    } finally { vi.useRealTimers(); await f.provider.shutdown(); }
  });

  it("starts a replacement behind a wedged turn once the replacement wait expires, without interrupting it again", async () => {
    const f = createProvider();
    const fresh = new NativeProcess();
    const freshStarts = () => fresh.requests.filter(rpc => rpc.method === "turn/start");
    try {
      await f.provider.sendTurn(request);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      f.child.stdout.write(answerLine("old text"));
      await vi.waitFor(() => expect(turnTexts(f.events)).toEqual(["old text"]));
      // Codex acknowledges the interrupt but never reports the turn's end.
      f.child.interruptReply = (rpc) => f.child.stdout.write(JSON.stringify({ id: rpc.id, result: {} }) + "\n");
      spawn.mockImplementation(() => { setImmediate(() => fresh.emit("spawn")); return fresh; });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await f.provider.sendTurn({ ...request, turnId: "turn-2", turnExecutionId: STEER_ID });
      await settleIo();
      await vi.advanceTimersByTimeAsync(3_000);
      // waitFor advances fake time by its polling interval, so this bounds the start well under the 5 s grace.
      await vi.waitFor(() => expect(freshStarts()).toHaveLength(1), { timeout: 500 });
      vi.useRealTimers();
      expect(f.child.requests.filter(rpc => rpc.method === "turn/interrupt" && rpc.params?.turnId)).toHaveLength(1);
      expect(turnTexts(f.events)).toEqual(["old text"]);
      expect(turnEnds(f.events)).toEqual([{ type: AgentEventType.Ended, threadId: request.threadId,
        turnExecutionId: request.turnExecutionId, outcome: "cancelled" }]);
    } finally { vi.useRealTimers(); await f.provider.shutdown(); }
  });

  // Fresh spawn resumes the same native thread, so it waits for the old process to exit; only the
  // 3 s replacement wait and that exit stand between the new turn and its start.
  it.each([
    { exit: "on SIGTERM", startsBetweenFakeMs: [3_000, 3_500] },
    { exit: "only on SIGKILL", startsBetweenFakeMs: [6_000, 6_500] },
  ])("starts a replacement behind an unresponsive turn whose process exits $exit without asking it to interrupt again", async ({ exit, startsBetweenFakeMs }) => {
    const f = createProvider();
    const fresh = new NativeProcess();
    const freshStarts = () => fresh.requests.filter(rpc => rpc.method === "turn/start");
    try {
      await f.provider.sendTurn(request);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      f.child.stdout.write(answerLine("old text"));
      await vi.waitFor(() => expect(turnTexts(f.events)).toEqual(["old text"]));
      f.child.interruptReply = () => {};
      f.child.kill.mockImplementation(() => {
        if (exit === "on SIGTERM" || f.child.kill.mock.calls.length > 1) setImmediate(() => f.child.emit("exit", null, "SIGKILL"));
        return true;
      });
      spawn.mockImplementation(() => { setImmediate(() => fresh.emit("spawn")); return fresh; });
      const advanceFakeMs = async (ms: number) => {
        for (let advanced = 0; advanced < ms; advanced += 50) {
          await vi.advanceTimersByTimeAsync(50);
          await settleIo();
        }
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await f.provider.sendTurn({ ...request, turnId: "turn-2", turnExecutionId: STEER_ID });
      await advanceFakeMs(startsBetweenFakeMs[0]! - 50);
      expect(freshStarts()).toHaveLength(0);
      await advanceFakeMs(startsBetweenFakeMs[1]! - startsBetweenFakeMs[0]! + 50);
      expect(freshStarts()).toHaveLength(1);
      vi.useRealTimers();
      expect(f.child.requests.filter(rpc => rpc.method === "turn/interrupt")).toHaveLength(1);
      expect(turnTexts(f.events)).toEqual(["old text"]);
      expect(turnEnds(f.events)).toEqual([{ type: AgentEventType.Ended, threadId: request.threadId,
        turnExecutionId: request.turnExecutionId, outcome: "cancelled" }]);
    } finally { vi.useRealTimers(); await f.provider.shutdown(); }
  });

  it("interrupts the next turn on Stop after a Stop during a replacement wait kept the session", async () => {
    const f = createProvider();
    const next = { ...request, turnId: "turn-3", turnExecutionId: "83093cff-69b8-4efb-82db-20a75f993612" };
    try {
      await f.provider.sendTurn(request);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      f.child.interruptReply = (rpc) => f.child.stdout.write(JSON.stringify({ id: rpc.id, result: {} }) + "\n");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await f.provider.sendTurn({ ...request, turnId: "turn-2", turnExecutionId: STEER_ID });
      await settleIo();
      const stopping = f.provider.stopSession(request.sessionId);
      await settleIo();
      // The replacement wait expires on the old turn, which then ends before Stop's own wait does.
      await vi.advanceTimersByTimeAsync(3_000);
      f.child.complete("native-turn-1", "interrupted");
      await settleIo();
      await stopping;
      vi.useRealTimers();
      f.child.interruptReply = undefined;
      await f.provider.sendTurn(next);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
      await f.provider.stopSession(request.sessionId);
      expect(f.child.requests.filter(rpc => rpc.method === "turn/interrupt" && rpc.params?.turnId === "native-turn-2")).toHaveLength(1);
      await vi.waitFor(() => expect(f.events.map(({ event }) => event).filter(event =>
        event.type === AgentEventType.Ended && event.turnExecutionId === next.turnExecutionId)).toHaveLength(1));
    } finally { vi.useRealTimers(); await f.provider.shutdown(); }
  });

  it("reuses the session when the old turn completes before its replacement interrupt fails", async () => {
    const f = createProvider();
    const fresh = new NativeProcess();
    try {
      await f.provider.sendTurn(request);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      f.child.interruptReply = (rpc) => {
        f.child.complete("native-turn-1");
        f.child.stdout.write(JSON.stringify({ id: rpc.id, error: { code: -32600, message: "no active turn" } }) + "\n");
      };
      spawn.mockImplementation(() => { setImmediate(() => fresh.emit("spawn")); return fresh; });
      await f.provider.sendTurn({ ...request, turnId: "turn-2", turnExecutionId: STEER_ID });
      await f.complete(2, STEER_ID);
      expect(fresh.requests).toEqual([]);
      expect(f.child.kill).not.toHaveBeenCalled();
      expect(turnEnds(f.events)).toEqual([{ type: AgentEventType.Ended, threadId: request.threadId,
        turnExecutionId: request.turnExecutionId, outcome: "completed" }]);
    } finally { f.child.interruptReply = undefined; await f.provider.shutdown(); }
  });

  it("cancels a waiting replacement once and runs the next turn sent during the wait", async () => {
    const f = createProvider();
    const fresh = new NativeProcess();
    const waiting = { ...request, turnId: "turn-2", turnExecutionId: STEER_ID };
    const next = { ...request, turnId: "turn-3", turnExecutionId: "83093cff-69b8-4efb-82db-20a75f993612" };
    const endsOf = (executionId: string) => f.events.map(({ event }) => event)
      .filter((event) => event.type === AgentEventType.Ended && event.turnExecutionId === executionId);
    try {
      await f.provider.sendTurn(request);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      f.child.interruptReply = (rpc) => f.child.stdout.write(JSON.stringify({ id: rpc.id, result: {} }) + "\n");
      spawn.mockImplementation(() => { setImmediate(() => fresh.emit("spawn")); return fresh; });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await f.provider.sendTurn(waiting);
      await settleIo();
      // The server let the waiting turn go without a provider end and admitted the next one.
      await f.provider.sendTurn(next);
      await settleIo();
      await vi.advanceTimersByTimeAsync(10_000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(fresh.requests.filter(rpc => rpc.method === "turn/start")).toHaveLength(1));
      fresh.complete("native-turn-1");
      await vi.waitFor(() => expect(endsOf(next.turnExecutionId)).toEqual([{
        type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: next.turnExecutionId, outcome: "completed",
      }]));
      await f.provider.flushCanonicalEvents();
      expect(endsOf(waiting.turnExecutionId)).toEqual([{
        type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: waiting.turnExecutionId, outcome: "cancelled",
      }]);
      expect(turnEnds(f.events)).toHaveLength(1);
    } finally { vi.useRealTimers(); await f.provider.shutdown(); }
  });

  it("cancels once when Stop arrives during replacement respawn before initialization", async () => {
    const f = createProvider();
    const fresh = new NativeProcess();
    const initialized = Promise.withResolvers<RpcRequest>();
    fresh.initializeReply = rpc => initialized.resolve(rpc);
    try {
      await f.provider.sendTurn(request);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      f.child.interruptReply = rpc => f.child.stdout.write(JSON.stringify({ id: rpc.id, result: {} }) + "\n");
      spawn.mockImplementation(() => { setImmediate(() => fresh.emit("spawn")); return fresh; });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await f.provider.sendTurn({ ...request, turnId: "turn-2", turnExecutionId: STEER_ID });
      await settleIo();
      await vi.advanceTimersByTimeAsync(10_000);
      vi.useRealTimers();
      const rpc = await Promise.race([initialized.promise, new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("Replacement did not respawn")), 1_000).unref();
      })]);
      const stopping = f.provider.stopSession(request.sessionId);
      fresh.stdout.write(JSON.stringify({ id: rpc.id, result: {} }) + "\n");
      await stopping;
      await vi.waitFor(() => expect(f.events.filter(({ event }) => event.type === AgentEventType.Ended)).toHaveLength(2));
      await f.provider.flushCanonicalEvents();
      expect(fresh.requests.filter(rpc => rpc.method === "turn/start")).toEqual([]);
      expect(f.events.filter(({ event }) => event.type === AgentEventType.Ended && event.turnExecutionId === STEER_ID)
        .map(({ event }) => event)).toEqual([{
        type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: STEER_ID, outcome: "cancelled",
      }]);
    } finally { vi.useRealTimers(); await f.provider.shutdown(); }
  });

  it("preserves cancellation routing while replacement settings are held", async () => {
    const f = createProvider();
    const replacement = { ...request, turnId: "turn-2", turnExecutionId: "73093cff-69b8-4efb-82db-20a75f993612" };
    const held = Promise.withResolvers<typeof f.settings>();
    try {
      await f.provider.sendTurn(request);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      f.getSettings.mockImplementationOnce(() => held.promise);
      const sending = f.provider.sendTurn(replacement);
      await settleIo();
      await f.provider.stopSession(request.sessionId);
      held.resolve(f.settings);
      await sending;
      await f.provider.flushCanonicalEvents();
      expect(f.starts()).toHaveLength(1);
      expect(f.events.map(({ event }) => event).filter((event) => event.type === AgentEventType.Ended
        && event.turnExecutionId === replacement.turnExecutionId)).toEqual([{
        type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: replacement.turnExecutionId, outcome: "cancelled",
      }]);
      expect(turnEnds(f.events)).toHaveLength(1);
    } finally { held.resolve(f.settings); await f.provider.shutdown(); }
  });

  it("keeps old final output when the replacement interrupt reply precedes completion", async () => {
    const f = createProvider();
    const replied = Promise.withResolvers<void>();
    try {
      await f.provider.sendTurn(request);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      f.child.interruptReply = (interrupt) => {
        f.child.stdout.write(JSON.stringify({ id: interrupt.id, result: {} }) + "\n");
        replied.resolve();
      };
      await f.provider.sendTurn({ ...request, turnId: "turn-2", turnExecutionId: "73093cff-69b8-4efb-82db-20a75f993612" });
      await replied.promise;
      await settleIo();
      f.child.stdout.write(answerLine("old final answer"));
      f.child.complete("native-turn-1", "interrupted");
      await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
      await f.provider.flushCanonicalEvents();
      expect(turnTexts(f.events)).toEqual(["old final answer"]);
      expect(turnEnds(f.events)).toEqual([{ type: AgentEventType.Ended, threadId: request.threadId,
        turnExecutionId: request.turnExecutionId, outcome: "cancelled" }]);
    } finally { f.child.interruptReply = undefined; await f.provider.shutdown(); }
  });

  it("preserves a fresh request fence through spawn", async () => {
    const f = createProvider();
    const held = Promise.withResolvers<typeof f.settings>();
    f.getSettings.mockImplementationOnce(() => held.promise);
    try {
      const sending = f.provider.sendTurn(request);
      await settleIo();
      await f.provider.fenceCanonicalTurnEvents({ threadId: request.threadId, turnId: request.turnId,
        executionId: request.turnExecutionId, deliveryAttempt: 1 });
      held.resolve(f.settings);
      await sending;
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      f.child.complete("native-turn-1");
      await settleIo();
      await f.provider.flushCanonicalEvents();
      expect(turnEventsOf(f.events)).toEqual([]);
    } finally { held.resolve(f.settings); await f.provider.shutdown(); }
  });

  it("preserves a pending replacement fence through activation", async () => {
    const f = createProvider();
    const replacement = { ...request, turnId: "turn-2", turnExecutionId: "73093cff-69b8-4efb-82db-20a75f993612" };
    const held = Promise.withResolvers<RpcRequest>();
    try {
      await f.provider.sendTurn(request);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      f.child.interruptReply = (interrupt) => held.resolve(interrupt);
      await f.provider.sendTurn(replacement);
      const interrupt = await held.promise;
      await f.provider.fenceCanonicalTurnEvents({ threadId: request.threadId, turnId: replacement.turnId,
        executionId: replacement.turnExecutionId, deliveryAttempt: 1 });
      f.child.interruptReply = undefined;
      const stopping = f.provider.stopSession(request.sessionId);
      f.child.complete("native-turn-1", "interrupted");
      f.child.stdout.write(JSON.stringify({ id: interrupt.id, result: {} }) + "\n");
      await stopping;
      await settleIo();
      await f.provider.flushCanonicalEvents();
      expect(f.starts()).toHaveLength(1);
      expect(f.events.filter(({ event }) => event.turnExecutionId === replacement.turnExecutionId)).toEqual([]);
    } finally { f.child.interruptReply = undefined; await f.provider.shutdown(); }
  });

  it.each([
    ["the probe fails", () => { throw new Error("spawn codex ENOENT"); }],
    ["the version is unsupported", () => ({ stdout: "codex-cli 0.1.0", stderr: "" })],
  ])("ends cancelled, not failed, when Stop arrives while the CLI check is pending and %s", async (_name, settle) => {
    const probe = Promise.withResolvers<void>();
    const probing = Promise.withResolvers<void>();
    const { provider, events, starts } = createProvider(undefined, async () => {
      probing.resolve();
      await probe.promise;
      return settle();
    });
    const sending = provider.sendTurn(request);
    await probing.promise;
    await provider.stopSession(request.sessionId);
    probe.resolve();
    await sending;
    await provider.flushCanonicalEvents();
    expect(turnEventsOf(events).filter((event) => event.type === AgentEventType.Error)).toEqual([]);
    expect(turnEnds(events)).toEqual([{
      type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: request.turnExecutionId, outcome: "cancelled",
    }]);
    expect(starts()).toEqual([]);
    await provider.shutdown();
  });

  it("keeps final output when Stop arrives before the turn start response", async () => {
    const { provider, child, starts, events } = createProvider();
    child.holdTurnStart = true;
    await provider.sendTurn(request);
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    child.interruptReply = (interrupt) => {
      child.stdout.write(answerLine("final answer") + completionLine("interrupted")
        + JSON.stringify({ id: interrupt.id, result: {} }) + "\n");
    };
    const stopping = provider.stopSession(request.sessionId);
    await settleIo();
    expect(turnEnds(events)).toEqual([]);
    child.answerHeldTurnStart();
    await stopping;
    await vi.waitFor(() => expect(turnEnds(events)).toEqual([{
      type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: request.turnExecutionId, outcome: "cancelled",
    }]));
    expect(turnTexts(events)).toEqual(["final answer"]);
    await provider.shutdown();
  });

  it.each(["stop", "shutdown", "shutdown without interrupt reply"])("cancels a replacement during the old interrupt on %s", async (action) => {
    const { provider, child, starts, events } = createProvider();
    const replacement = { ...request, turnId: "turn-2", turnExecutionId: "73093cff-69b8-4efb-82db-20a75f993612" };
    const held = Promise.withResolvers<RpcRequest>();
    await provider.sendTurn(request);
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    child.interruptReply = (interrupt) => {
      if (child.requests.filter(({ method }) => method === "turn/interrupt").length === 1) held.resolve(interrupt);
      else {
        child.stdout.write(JSON.stringify({ id: interrupt.id, result: {} }) + "\n");
        child.complete(interrupt.params.turnId, "interrupted");
      }
    };
    await provider.sendTurn(replacement);
    const interrupt = await held.promise;
    const stopping = action === "stop" ? provider.stopSession(request.sessionId) : provider.shutdown();
    await settleIo();
    if (action !== "shutdown without interrupt reply") {
      child.complete("native-turn-1", "interrupted");
      child.stdout.write(JSON.stringify({ id: interrupt.id, result: {} }) + "\n");
    }
    await stopping;
    await settleIo();
    expect(starts()).toHaveLength(1);
    await vi.waitFor(() => expect(events.map(({ event }) => event).filter((event) =>
      event.type === AgentEventType.Ended && event.turnExecutionId === replacement.turnExecutionId)).toEqual([{
      type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: replacement.turnExecutionId, outcome: "cancelled",
    }]));
    expect(starts()).toHaveLength(1);
    expect(turnEnds(events)).toEqual([{
      type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: request.turnExecutionId, outcome: "cancelled",
    }]);
    child.interruptReply = undefined;
    if (action === "stop") await provider.shutdown();
  });

  it("interrupts a replacement after its turn/start binds", async () => {
    const { provider, child, starts, events } = createProvider();
    await provider.sendTurn(request);
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    child.interruptReply = (interrupt) => {
      child.complete(interrupt.params?.turnId ?? "native-turn-1", "interrupted");
      child.stdout.write(JSON.stringify({ id: interrupt.id, result: {} }) + "\n");
    };
    await provider.sendTurn({ ...request, turnId: "turn-2", turnExecutionId: "73093cff-69b8-4efb-82db-20a75f993612" });
    await vi.waitFor(() => expect(starts()).toHaveLength(2));
    await provider.stopSession(request.sessionId);
    expect(child.requests.filter(({ method, params }) => method === "turn/interrupt" && params?.turnId)
      .map(({ params }) => params?.turnId)).toEqual(["native-turn-1", "native-turn-2"]);
    await vi.waitFor(() => expect(events.map(({ event }) => event).filter((event) => event.type === AgentEventType.Ended)).toEqual([
      { type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: request.turnExecutionId, outcome: "cancelled" },
      { type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: "73093cff-69b8-4efb-82db-20a75f993612", outcome: "cancelled" },
    ]));
    await provider.shutdown();
  });

  it("ends a crashed question turn with its attempt even when durable expiry fails", async () => {
    const f = createProvider();
    const drain = Promise.withResolvers<void>();
    try {
      await pendingQuestion(f, () => drain.promise);
      f.child.emit("exit", 1, null);
      await vi.waitFor(() => expect(f.child.kill).toHaveBeenCalled());
      drain.reject(new Error("Question persistence unavailable"));
      await vi.waitFor(() => expect(f.events.filter(({ event }) => event.type === AgentEventType.Ended)).toEqual([
        { deliveryAttempt: 3, event: { type: AgentEventType.Ended, threadId: request.threadId,
          turnExecutionId: request.turnExecutionId, outcome: "interrupted" } },
      ]));
    } finally { drain.resolve(); await f.provider.shutdown(); }
  });

  it("still tears down sessions and the catalog when question expiry fails during shutdown", async () => {
    const f = createProvider();
    try {
      await pendingQuestion(f, async () => { throw new Error("Question persistence unavailable"); });
      await expect(f.provider.shutdown()).rejects.toBeInstanceOf(AggregateError);
      expect(f.child.kill).toHaveBeenCalledTimes(1);
      expect(f.catalogShutdown).toHaveBeenCalledTimes(1);
      expect(f.child.requests.filter(({ method, params }) => method === "turn/interrupt" && params?.turnId).map(({ params }) => params?.turnId))
        .toEqual(["native-turn-1"]);
    } finally { await f.provider.shutdown(); }
  });

  it("keeps a silent turn active without model-list probes until native completion", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const { provider, child, starts, complete, events } = createProvider();
    try {
      await provider.sendTurn(request);
      await vi.waitFor(() => expect(starts()).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
      expect(child.requests.some(({ method }) => method === "model/list")).toBe(false);
      expect(events.some(({ event }) => event.type === AgentEventType.Ended || event.type === AgentEventType.Error)).toBe(false);
      await complete(1, request.turnExecutionId);
    } finally {
      vi.useRealTimers();
      await provider.shutdown();
    }
  });

  it("still settles an active turn when the native process exits unexpectedly", async () => {
    const { provider, child, starts, events } = createProvider();
    try {
      await provider.sendTurn({ ...request, deliveryAttempt: 3 });
      await vi.waitFor(() => expect(starts()).toHaveLength(1));
      child.emit("exit", 1, null);
      await vi.waitFor(() => expect(events).toContainEqual({ deliveryAttempt: 3, event: {
        type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: request.turnExecutionId, outcome: "errored",
      } }));
      expect(events.filter(({ event }) => event.type === AgentEventType.Error)).toMatchObject([
        { deliveryAttempt: 3, event: { type: AgentEventType.Error, turnExecutionId: request.turnExecutionId } },
      ]);
    } finally {
      await provider.shutdown();
    }
  });

  it("settles process exit even when optional assistant boundary projection throws", async () => {
    const { provider, child, starts, events } = createProvider();
    let fault: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await provider.sendTurn(request);
      await vi.waitFor(() => expect(starts()).toHaveLength(1));
      fault = vi.spyOn(CodexEventMapper.prototype, "drainPendingAssistantBoundary")
        .mockImplementationOnce(() => { throw new Error("optional boundary projection failed"); });
      expect(() => child.emit("exit", 1, null)).not.toThrow();
      await vi.waitFor(() => expect(events).toContainEqual({ deliveryAttempt: 1, event: {
        type: AgentEventType.Ended, threadId: request.threadId,
        turnExecutionId: request.turnExecutionId, outcome: "errored",
      } }));
      expect(events.filter(({ event }) => event.type === AgentEventType.Ended)).toHaveLength(1);
    } finally {
      fault?.mockRestore();
      await provider.shutdown();
    }
  });

  it.each(["synchronous", "asynchronous"])("consumes native completion even when its optional mapper fails %s", async (mode) => {
    const { provider, complete, events } = createProvider();
    let mapperFault: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await provider.sendTurn(request);
      const failure = Object.assign(new Error("optional projection failed"), { code: "ENOSPC" });
      mapperFault = vi.spyOn(CodexEventMapper.prototype, "mapValidatedNotification").mockImplementationOnce(() => {
        if (mode === "asynchronous") return Promise.reject(failure);
        throw failure;
      });
      await complete(1, request.turnExecutionId);
      expect(events.filter(({ event }) => event.type === AgentEventType.Ended)).toHaveLength(1);
      expect(events.some(({ event }) => event.type === AgentEventType.Error)).toBe(false);
    } finally {
      mapperFault?.mockRestore();
      await provider.shutdown();
    }
  });

  it("publishes nothing from an artifact projection that outlives the shutdown output drain", async () => {
    const { provider, child, complete, events } = createProvider();
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const write = new Promise<void>((resolve) => { release = resolve; });
    const mapValidated = CodexEventMapper.prototype.mapValidatedNotification;
    let heldWrite: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await provider.sendTurn(request);
      await complete(1, request.turnExecutionId);
      heldWrite = vi.spyOn(CodexEventMapper.prototype, "mapValidatedNotification").mockImplementationOnce(
        async function (this: CodexEventMapper, ...args: Parameters<typeof mapValidated>) {
          enter();
          await write;
          return mapValidated.apply(this, args);
        },
      );
      child.stdout.write(JSON.stringify({ method: "configWarning", params: { summary: "Late config warning", details: null } }) + "\n");
      await entered;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const shutdown = Promise.resolve(provider.shutdown());
      await vi.advanceTimersByTimeAsync(20_000);
      await shutdown;
      vi.useRealTimers();
      await provider.flushCanonicalEvents();
      const afterTeardown = events.length;

      release();
      await vi.waitFor(() => expect(heldWrite).toHaveReturned());
      await new Promise<void>((resolve) => setImmediate(resolve));
      await provider.flushCanonicalEvents();
      expect(events.slice(afterTeardown)).toEqual([]);
    } finally {
      vi.useRealTimers();
      release();
      heldWrite?.mockRestore();
    }
  });

  it("drops an unscoped nonretry diagnostic without ending the active canonical turn", async () => {
    const { provider, child, complete, events } = createProvider();
    try {
      await provider.sendTurn(request);
      child.stdout.write(JSON.stringify({ method: "error", params: { threadId: "native-thread", turnId: "native-turn-1",
        willRetry: false, error: { message: "Tool update failed" } } }) + "\n");
      await new Promise<void>((resolve) => setImmediate(resolve));
      await provider.flushCanonicalEvents();
      expect(events.filter(({ event }) => event.type === AgentEventType.System && event.subtype === "provider.notice.codex-error")).toEqual([]);
      expect(events.some(({ event }) => event.type === AgentEventType.Ended || event.type === AgentEventType.Error)).toBe(false);
      await complete(1, request.turnExecutionId);
    } finally {
      await provider.shutdown();
    }
  });

  it("maps pooled session IDs to live thread protection before memory eviction", async () => {
    const { provider, child, complete } = createProvider();
    const isThreadProtected = vi.fn((threadId: string) => threadId === request.threadId);
    try {
      await provider.sendTurn(request);
      await complete(1, request.turnExecutionId);
      await provider.shedMemoryPressure("critical", isThreadProtected);
      expect(isThreadProtected).toHaveBeenCalledExactlyOnceWith(request.threadId);
      expect(child.kill).not.toHaveBeenCalled();
      isThreadProtected.mockReturnValue(false);
      await provider.shedMemoryPressure("critical", isThreadProtected);
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    } finally {
      await provider.shutdown();
    }
  });

  it("interrupts an active turn and waits for process exit during shutdown", async () => {
    const { provider, child, starts } = createProvider();
    child.kill.mockImplementation(() => true);
    await provider.sendTurn(request);
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    let settled = false;
    const shutdown = Promise.resolve(provider.shutdown()).then(() => { settled = true; });
    try {
      await vi.waitFor(() => expect(child.kill).toHaveBeenCalledWith("SIGTERM"));
      expect(child.requests.some(({ method }) => method === "turn/interrupt")).toBe(true);
      expect(settled).toBe(false);
      child.emit("exit", 0, null);
      await shutdown;
      expect(settled).toBe(true);
    } finally {
      child.emit("exit", 0, null);
      await shutdown;
    }
  });

  it("publishes held output and the real completion when shutdown starts while saving is behind", async () => {
    let releaseSaves!: () => void;
    const savesBlocked = new Promise<void>((resolve) => { releaseSaves = resolve; });
    const { provider, child, starts, events } = createProvider({ submit: async (batch) => {
      await savesBlocked;
      return { commit: { outcome: "committed", conversationRevision: 1, rosterRevision: 0, acceptedThrough: 1,
        durableThrough: 1, eventCount: batch.events.length }, delivery: { ingress: "queued" } };
    } });
    await provider.sendTurn(request);
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    // One chunk, so the lines past the pause threshold are read but held, with the completion last.
    const deltas = Array.from({ length: 400 }, (_, index) => `${index} `);
    child.stdout.write(deltas.map((delta) => JSON.stringify({ method: "item/agentMessage/delta",
      params: { threadId: "native-thread", turnId: "native-turn-1", itemId: "answer", delta } }) + "\n").join("")
      + JSON.stringify({ method: "turn/completed", params: { threadId: "native-thread",
        turn: { id: "native-turn-1", status: "completed", items: [] } } }) + "\n");
    await vi.waitFor(() => expect(child.stdout.isPaused()).toBe(true));

    // Saving stays behind past every teardown grace, as with a stalled database.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const shutdown = provider.shutdown();
      await vi.advanceTimersByTimeAsync(20_000);
      releaseSaves();
      await shutdown;
    } finally {
      vi.useRealTimers();
    }

    const turnEvents = events.map(({ event }) => event).filter((event) => event.turnExecutionId === request.turnExecutionId);
    expect(turnEvents.flatMap((event) => event.type === AgentEventType.TextDelta ? [event.delta] : [])).toEqual(deltas);
    expect(turnEvents.filter((event) => event.type === AgentEventType.Ended)).toEqual([{
      type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: request.turnExecutionId, outcome: "completed",
    }]);
  });

  it("publishes output still in the pipe and the real completion when shutdown starts while saving is behind", async () => {
    let releaseSaves!: () => void;
    const savesBlocked = new Promise<void>((resolve) => { releaseSaves = resolve; });
    const { provider, child, starts, events } = createProvider({ submit: async (batch) => {
      await savesBlocked;
      return { commit: { outcome: "committed", conversationRevision: 1, rosterRevision: 0, acceptedThrough: 1,
        durableThrough: 1, eventCount: batch.events.length }, delivery: { ingress: "queued" } };
    } });
    await provider.sendTurn(request);
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    const deltas = Array.from({ length: 1_300 }, (_, index) => `${index} `);
    const deltaLines = (slice: string[]) => slice.map((delta) => JSON.stringify({ method: "item/agentMessage/delta",
      params: { threadId: "native-thread", turnId: "native-turn-1", itemId: "answer", delta } }) + "\n").join("");
    child.stdout.write(deltaLines(deltas.slice(0, 650)));
    await vi.waitFor(() => expect(child.stdout.isPaused()).toBe(true));
    // Written while paused, so these lines and the completion are still in the pipe when shutdown starts.
    child.stdout.write(deltaLines(deltas.slice(650)) + JSON.stringify({ method: "turn/completed", params: {
      threadId: "native-thread", turn: { id: "native-turn-1", status: "completed", items: [] } } }) + "\n");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const shutdown = provider.shutdown();
      await vi.advanceTimersByTimeAsync(20_000);
      releaseSaves();
      await shutdown;
    } finally {
      vi.useRealTimers();
    }

    const turnEvents = events.map(({ event }) => event).filter((event) => event.turnExecutionId === request.turnExecutionId);
    expect(turnEvents.flatMap((event) => event.type === AgentEventType.TextDelta ? [event.delta] : [])).toEqual(deltas);
    expect(turnEvents.filter((event) => event.type === AgentEventType.Ended)).toEqual([{
      type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: request.turnExecutionId, outcome: "completed",
    }]);
  });

  it("publishes late output and the real completion when the turn's interrupt times out during shutdown", async () => {
    const { provider, child, starts, events } = createProvider();
    await provider.sendTurn(request);
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    child.stdout.write(answerLine("before "));
    await vi.waitFor(() => expect(turnTexts(events)).toEqual(["before "]));
    child.interruptReply = (interrupt) => {
      // The exact-turn interrupt never answers; the server's final interrupt before the kill does,
      // a little later, as a real process would, so the answer follows the first interrupt's timeout.
      if (interrupt.params?.turnId) return;
      setTimeout(() => child.stdout.write(answerLine("late ") + completionLine("completed")
        + JSON.stringify({ id: interrupt.id, result: {} }) + "\n"), 100);
    };

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const shutdown = provider.shutdown();
      await vi.advanceTimersByTimeAsync(20_000);
      await shutdown;
    } finally {
      vi.useRealTimers();
    }

    expect(turnTexts(events)).toEqual(["before ", "late "]);
    expect(turnEnds(events)).toEqual([{
      type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: request.turnExecutionId, outcome: "completed",
    }]);
  });

  it("publishes late output and the real completion when app shutdown stops the session before the provider shuts down", async () => {
    const { provider, child, starts, events } = createProvider();
    await provider.sendTurn(request);
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    child.stdout.write(answerLine("before "));
    await vi.waitFor(() => expect(turnTexts(events)).toEqual(["before "]));
    child.interruptReply = (interrupt) => {
      if (interrupt.params?.turnId) return;
      setTimeout(() => child.stdout.write(answerLine("late ") + completionLine("completed")
        + JSON.stringify({ id: interrupt.id, result: {} }) + "\n"), 100);
    };

    // Server shutdown stops each live session, unfenced, and then shuts the provider down.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const stop = provider.stopSession(request.sessionId);
      await vi.advanceTimersByTimeAsync(30_000);
      await stop;
      const shutdown = provider.shutdown();
      await vi.advanceTimersByTimeAsync(20_000);
      await shutdown;
    } finally {
      vi.useRealTimers();
    }

    expect(turnTexts(events)).toEqual(["before ", "late "]);
    expect(turnEnds(events)).toEqual([{
      type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: request.turnExecutionId, outcome: "completed",
    }]);
  });

  it("ends the turn once as provider_lost after reading the output of a server killed without a real end", async () => {
    const { provider, child, starts, events } = createProvider();
    await provider.sendTurn(request);
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    child.stdout.write(answerLine("before "));
    await vi.waitFor(() => expect(turnTexts(events)).toEqual(["before "]));
    // No interrupt answers. The process writes its last text, with no end, as it is terminated.
    child.interruptReply = () => {};
    child.kill.mockImplementation(() => {
      child.stdout.write(answerLine("late "));
      setImmediate(() => child.emit("exit", 0, null));
      return true;
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const shutdown = provider.shutdown();
      await vi.advanceTimersByTimeAsync(20_000);
      await shutdown;
    } finally {
      vi.useRealTimers();
    }

    expect(turnTexts(events)).toEqual(["before ", "late "]);
    expect(turnEventsOf(events).slice(-2)).toMatchObject([
      { type: AgentEventType.AssistantMessageBoundary, content: "before late " },
      { type: AgentEventType.Ended, reason: "provider_lost" },
    ]);
    expect(turnEnds(events)).toHaveLength(1);
  });

  it("interrupts a turn stopped before turn/start answers once the answer binds it, and saves its output and real end", async () => {
    const { provider, child, starts, events } = createProvider();
    child.holdTurnStart = true;
    child.kill.mockImplementation(() => true);
    await provider.sendTurn(request);
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    child.interruptReply = (interrupt) => {
      const output = interrupt.params?.turnId === "native-turn-1" ? answerLine("late ") + completionLine("interrupted") : "";
      child.stdout.write(output + JSON.stringify({ id: interrupt.id, result: {} }) + "\n");
    };

    const shutdown = provider.shutdown();
    await settleIo();
    child.answerHeldTurnStart();
    await vi.waitFor(() => expect(child.kill).toHaveBeenCalled());
    child.emit("exit", 0, null);
    await shutdown;

    expect(child.requests.some(({ method, params }) => method === "turn/interrupt" && params?.turnId === "native-turn-1")).toBe(true);
    expect(turnTexts(events)).toEqual(["late "]);
    expect(turnEnds(events)).toEqual([{
      type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: request.turnExecutionId, outcome: "cancelled",
    }]);
  });

  it("interrupts the bound turn when a user Stop arrives before turn/start answers", async () => {
    const { provider, child, starts, events } = createProvider();
    child.holdTurnStart = true;
    await provider.sendTurn(request);
    await vi.waitFor(() => expect(starts()).toHaveLength(1));

    const stop = provider.stopSession(request.sessionId);
    await settleIo();
    child.answerHeldTurnStart();
    await stop;

    expect(child.requests.some(({ method, params }) => method === "turn/interrupt" && params?.turnId === "native-turn-1")).toBe(true);
    expect(turnEnds(events)).toEqual([{
      type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: request.turnExecutionId, outcome: "cancelled",
    }]);
    expect(child.kill).not.toHaveBeenCalled();
    await provider.shutdown();
  });

  it("ends a turn stopped before turn/start answers once when turn/start then fails", async () => {
    const { provider, child, starts, events } = createProvider();
    child.holdTurnStart = true;
    child.kill.mockImplementation(() => true);
    await provider.sendTurn(request);
    await vi.waitFor(() => expect(starts()).toHaveLength(1));

    const shutdown = provider.shutdown();
    await settleIo();
    child.failHeldTurnStart("turn rejected");
    await vi.waitFor(() => expect(child.kill).toHaveBeenCalled());
    child.emit("exit", 0, null);
    await shutdown;

    expect(turnEnds(events)).toMatchObject([{ type: AgentEventType.Ended, outcome: "errored" }]);
  });

  it("ends a turn stopped before turn/start answers once as provider_lost when the server closes first, keeping its output", async () => {
    const { provider, child, starts, events } = createProvider();
    child.holdTurnStart = true;
    await provider.sendTurn(request);
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    // Codex can stream a turn before it answers turn/start.
    child.stdout.write(answerLine("early "));
    await vi.waitFor(() => expect(turnTexts(events)).toEqual(["early "]));
    child.kill.mockImplementationOnce(() => {
      child.stdout.write(answerLine("late "));
      setImmediate(() => child.emit("exit", 0, null));
      return true;
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const shutdown = provider.shutdown();
      await vi.advanceTimersByTimeAsync(20_000);
      await shutdown;
    } finally {
      vi.useRealTimers();
    }

    expect(child.requests.some(({ method, params }) => method === "turn/interrupt" && params?.turnId)).toBe(false);
    expect(turnTexts(events)).toEqual(["early ", "late "]);
    expect(turnEnds(events)).toMatchObject([{ type: AgentEventType.Ended, reason: "provider_lost" }]);
  });

  it("settles a user Stop without its timeouts while saving is behind, and publishes nothing past the fence", async () => {
    let releaseFirstSave!: () => void;
    const firstSaveBlocked = new Promise<void>((resolve) => { releaseFirstSave = resolve; });
    let releaseLaterSaves!: () => void;
    const laterSavesBlocked = new Promise<void>((resolve) => { releaseLaterSaves = resolve; });
    let firstSave = true;
    const { provider, child, starts, events } = createProvider({ submit: async (batch) => {
      // Saving stays behind after the first save too, so only discarding the backlog can resume the stream.
      const gate = firstSave ? firstSaveBlocked : laterSavesBlocked;
      firstSave = false;
      await gate;
      return { commit: { outcome: "committed", conversationRevision: 1, rosterRevision: 0, acceptedThrough: 1,
        durableThrough: 1, eventCount: batch.events.length }, delivery: { ingress: "queued" } };
    } });
    await provider.sendTurn(request);
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    const deltas = Array.from({ length: 400 }, (_, index) => `${index} `);
    child.stdout.write(deltas.map(answerLine).join(""));
    await vi.waitFor(() => expect(child.stdout.isPaused()).toBe(true));
    // The interrupt's answer queues behind the held output, so it is read only once the stream resumes.
    child.interruptReply = (interrupt) => {
      child.stdout.write(answerLine("after stop ") + completionLine("interrupted")
        + JSON.stringify({ id: interrupt.id, result: {} }) + "\n");
    };

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const fenced = provider.fenceCanonicalTurnEvents({ threadId: request.threadId, turnId: request.turnId,
        executionId: request.turnExecutionId, deliveryAttempt: 1 }, { discardQueued: true });
      let stopped = false;
      const stop = provider.stopSession(request.sessionId).then(() => { stopped = true; });
      releaseFirstSave();
      await fenced;
      // No timer advances: Stop settles on the interrupt's real answer, not on a timeout.
      await vi.waitFor(() => expect(stopped).toBe(true));
      await stop;
      expect(child.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
    releaseLaterSaves();
    await provider.shutdown();

    // Only the save already in flight at the fence lands; the held text, the late text, and the end do not.
    const texts = turnTexts(events);
    expect(texts.length).toBeLessThan(deltas.length);
    expect(texts).toEqual(deltas.slice(0, texts.length));
    expect(turnEnds(events)).toEqual([]);
  });

  it("skips mapping answer deltas held behind a user Stop", async () => {
    const save = Promise.withResolvers<void>();
    const { provider, child, starts, events } = createProvider({ submit: async (batch) => {
      await save.promise;
      return { commit: { outcome: "committed", conversationRevision: 1, rosterRevision: 0, acceptedThrough: 1,
        durableThrough: 1, eventCount: batch.events.length }, delivery: { ingress: "queued" } };
    } });
    await provider.sendTurn(request);
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    child.stdout.write(answerLine("before ").repeat(400));
    await vi.waitFor(() => expect(child.stdout.isPaused()).toBe(true));
    child.stdout.write(answerLine("held ").repeat(2_000));
    child.interruptReply = (interrupt) => {
      child.stdout.write(completionLine("interrupted") + JSON.stringify({ id: interrupt.id, result: {} }) + "\n");
    };

    const mapNotification = vi.spyOn(CodexEventMapper.prototype, "mapValidatedNotification");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const fenced = provider.fenceCanonicalTurnEvents({ threadId: request.threadId, turnId: request.turnId,
        executionId: request.turnExecutionId, deliveryAttempt: 1 }, { discardQueued: true });
      let stopped = false;
      const stop = provider.stopSession(request.sessionId).then(() => { stopped = true; });
      save.resolve();
      await fenced;
      await vi.waitFor(() => expect(stopped).toBe(true));
      await stop;

      const mappedDeltas = mapNotification.mock.calls.filter(([notification]) => notification?.method === "item/agentMessage/delta");
      expect(mappedDeltas.length).toBe(0);
      expect(turnTexts(events)).not.toContain("held ");
      expect(turnEnds(events)).toEqual([]);
    } finally {
      vi.useRealTimers();
      mapNotification.mockRestore();
      await provider.shutdown();
    }
  });

  it("publishes nothing past the Stop fence while a slow interrupt and teardown settle", async () => {
    const { provider, child, starts, events } = createProvider();
    await provider.sendTurn(request);
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    child.stdout.write(answerLine("before "));
    await vi.waitFor(() => expect(turnTexts(events)).toEqual(["before "]));
    child.interruptReply = (interrupt) => {
      if (interrupt.params?.turnId) return;
      child.stdout.write(answerLine("late ") + completionLine("completed") + JSON.stringify({ id: interrupt.id, result: {} }) + "\n");
    };
    const published = events.length;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const fenced = provider.fenceCanonicalTurnEvents({ threadId: request.threadId, turnId: request.turnId,
        executionId: request.turnExecutionId, deliveryAttempt: 1 }, { discardQueued: true });
      const stop = provider.stopSession(request.sessionId);
      await fenced;
      await vi.advanceTimersByTimeAsync(30_000);
      await stop;
      await provider.shutdown();
    } finally {
      vi.useRealTimers();
    }

    expect(turnEventsOf(events.slice(published))).toEqual([]);
  });

  it("steers the running native turn by its id and maps a vanished turn to turn_not_running", async () => {
    const { provider, child, complete } = createProvider();
    const steer = { sessionId: request.sessionId, threadId: request.threadId, turnExecutionId: request.turnExecutionId,
      steerId: STEER_ID, message: "also check the tests" };
    try {
      await provider.sendTurn(request);
      // Steers before the native turn id is known are refused locally and send nothing.
      await vi.waitFor(async () => expect(await provider.steerTurn(steer)).toEqual({ outcome: "accepted" }));
      child.steerError = "expected active turn id `native-turn-1` but found `native-turn-2`";
      const stale = await provider.steerTurn({ ...steer, steerId: "0b5f5c1e-2a3d-4c6e-8f90-a1b2c3d4e5f6" });

      expect(child.requests.filter(({ method }) => method === "turn/steer").map(({ params }) => params)).toEqual([
        { threadId: "native-thread", expectedTurnId: "native-turn-1", clientUserMessageId: STEER_ID,
          input: [{ type: "text", text: "also check the tests" }] },
        { threadId: "native-thread", expectedTurnId: "native-turn-1",
          clientUserMessageId: "0b5f5c1e-2a3d-4c6e-8f90-a1b2c3d4e5f6", input: [{ type: "text", text: "also check the tests" }] },
      ]);
      expect(stale).toEqual({ outcome: "rejected", reason: "turn_not_running",
        detail: "expected active turn id `native-turn-1` but found `native-turn-2`" });
      await complete(1, request.turnExecutionId);
      expect(await provider.steerTurn(steer)).toEqual({ outcome: "rejected", reason: "turn_not_running",
        detail: "The Codex turn is not running." });
    } finally {
      await provider.shutdown();
    }
  });

  it("steers with the native mention parts a new turn would send", async () => {
    const { provider, child } = createProvider();
    const message = "also read @notes.md";
    const steer = { sessionId: request.sessionId, threadId: request.threadId, turnExecutionId: request.turnExecutionId,
      steerId: STEER_ID, message,
      mentions: [{ id: "mention-notes", kind: "file" as const, label: "notes.md", path: "docs/notes.md", range: { start: 10, end: 19 } }] };
    try {
      await provider.sendTurn(request);
      await vi.waitFor(async () => expect(await provider.steerTurn(steer)).toEqual({ outcome: "accepted" }));

      expect(child.requests.filter(({ method }) => method === "turn/steer").map(({ params }) => params)).toEqual([
        { threadId: "native-thread", expectedTurnId: "native-turn-1", clientUserMessageId: STEER_ID,
          input: [{ type: "mention", name: "notes.md", path: "docs/notes.md" }, { type: "text", text: message }] },
      ]);
    } finally {
      await provider.shutdown();
    }
  });

  it.each([["0.98.9", false], ["0.99.0", true]])("declares turn-steer for Codex CLI %s: %s", async (version, supported) => {
    const host = mockShutdownHost(() => {});
    host.processes.run = async () => ({ stdout: `codex-cli ${cli.version}`, stderr: "" });
    const provider = createCodexProvider({
      configuration: { cliPath: "codex", idleSessionTtlMs: 600_000 },
      host,
      codex: {
        settings: { get: () => ({ cliPath: "codex" }) },
        attachments: { persistGeneratedImageFromPath: () => { throw new Error("Unexpected image"); } },
        catalog: { listModels: async () => [], currentSkills: () => [], currentPrompts: () => [],
          refreshCustomPrompts: async () => ({ prompts: [] }), shutdown: async () => {} },
      },
    });
    cli.version = version;

    await runWithLayer(provider.supportsNativePlanQuestions(), Layer.empty);
    expect(currentCodexVersion()).toBe(version);
    expect(isTurnSteerCapable(provider)).toBe(supported);
  });

  it("keeps the process after completion and starts the next turn on the same transport", async () => {
    const { provider, child, complete } = createProvider();
    try {
      await provider.sendTurn(request);
      await complete(1, "63093cff-69b8-4efb-82db-20a75f993612");
      expect(child.kill).not.toHaveBeenCalled();
      await provider.sendTurn({ ...request, turnId: "turn-2", turnExecutionId: "44fa60e2-d5d4-423a-89d0-7852a1e951de" });
      await complete(2, "44fa60e2-d5d4-423a-89d0-7852a1e951de");
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(child.kill).not.toHaveBeenCalled();
    } finally {
      await provider.discardSession(request.sessionId);
      await provider.shutdown();
    }
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("carries the task id as soon as it arrives and backgrounds only commands still running at turn end", async () => {
    const f = createProvider();
    try {
      await f.provider.sendTurn(request);
      await vi.waitFor(() => expect(f.starts()).toHaveLength(1));
      f.child.commandItem("started", { ...backgroundBuild, processId: null });
      f.child.commandItem("started", backgroundBuild);
      f.child.commandItem("started", { id: "lint", processId: "102", command: "bun run lint", status: "inProgress" });
      f.child.commandItem("completed", { id: "lint", processId: "102", command: "bun run lint", status: "completed", exitCode: 0 });
      await f.provider.flushCanonicalEvents();
      expect(turnEventsOf(f.events).filter((event) => event.type === "toolUse")).toContainEqual(expect.objectContaining({
        toolCallId: "build", backgroundTaskId: "101",
      }));
      expect(turnEventsOf(f.events).filter((event) => event.type === "toolBackgrounded")).toEqual([]);
      await f.complete(1, request.turnExecutionId);
      expect(turnEventsOf(f.events).filter((event) => ["toolResult", "toolBackgrounded", "turnComplete"].includes(event.type)))
        .toMatchObject([
          { type: "toolResult", toolCallId: "lint", isError: false },
          { type: "toolBackgrounded", toolCallId: "build", kind: "command", taskId: "101", label: "bun run build" },
          { type: "turnComplete" },
        ]);
      expect(f.child.requests.filter(({ method }) => method === "thread/backgroundTerminals/list")).toEqual([]);
    } finally {
      await f.provider.shutdown();
    }
  });

  it.each([
    ["completed", 0, "completed"],
    ["completed", 7, "failed"],
    ["failed", null, "failed"],
  ])("settles a command with native status %s and exit code %s against its original turn", async (status, exitCode, expected) => {
    const f = createProvider();
    try {
      await startBackgroundBuild(f);
      await f.complete(1, request.turnExecutionId);
      await f.provider.sendTurn({ ...request, turnId: "turn-2", turnExecutionId: STEER_ID });
      await vi.waitFor(() => expect(f.starts()).toHaveLength(2));
      const completed = { ...backgroundBuild, status, exitCode, aggregatedOutput: "Build output" };
      f.child.commandItem("completed", completed, "native-turn-2");
      f.child.commandItem("completed", completed);
      f.child.commandItem("completed", completed);
      await f.complete(2, STEER_ID);
      expect(f.settlements).toEqual([{ ...backgroundSettlement, output: "Build output", status: expected }]);
      expect(f.child.requests.filter(({ method }) => method === "thread/backgroundTerminals/list")).toEqual([]);
    } finally {
      await f.provider.shutdown();
    }
  });

  it.each(["session discard", "process exit"])("cancels held commands on %s", async (ending) => {
    const f = createProvider();
    try {
      await startBackgroundBuild(f);
      await f.complete(1, request.turnExecutionId);
      if (ending === "session discard") await f.provider.discardSession(request.sessionId);
      else f.child.emit("exit", 1, null);
      await vi.waitFor(() => expect(f.settlements).toEqual([
        expect.objectContaining({ ...backgroundSettlement, status: "cancelled" }),
      ]));
    } finally {
      await f.provider.shutdown();
    }
  });

  it.each([
    { terminated: true, completionFirst: true, status: "failed" },
    { terminated: false, completionFirst: true, status: "failed" },
    { terminated: true, completionFirst: false, status: "cancelled" },
  ])("settles $status when terminate answers $terminated and completion first is $completionFirst", async ({ terminated, completionFirst, status }) => {
    const f = createProvider();
    try {
      await startBackgroundBuild(f);
      await f.complete(1, request.turnExecutionId);
      f.child.terminateReply = (rpc) => {
        const completion = JSON.stringify({ method: "item/completed", params: {
          threadId: "native-thread", turnId: "native-turn-1",
          item: { type: "commandExecution", ...backgroundBuild, status: "failed", exitCode: 1, aggregatedOutput: "Build exited" },
        } });
        const reply = JSON.stringify({ id: rpc.id, result: { terminated } });
        f.child.stdout.write(completionFirst ? `${completion}\n${reply}\n` : `${reply}\n${completion}\n`);
      };
      await expect(f.provider.stopBackgroundTask?.(request.sessionId, "unknown")).resolves.toBe("not-running");
      await expect(f.provider.stopBackgroundTask?.(request.sessionId, "101")).resolves.toBe(terminated ? "stopped" : "not-running");
      await vi.waitFor(() => expect(f.settlements).toEqual([
        { ...backgroundSettlement, status, output: "Build exited" },
      ]));
      expect(f.child.requests.filter(({ method }) => method === "thread/backgroundTerminals/terminate").map(({ params }) => params))
        .toEqual([{ threadId: "native-thread", processId: "101" }]);
    } finally {
      await f.provider.shutdown();
    }
  });

  it("waits for settlement on both Stops when completion arrives during terminate", async () => {
    const f = createProvider();
    try {
      await startBackgroundBuild(f);
      await f.complete(1, request.turnExecutionId);
      const terminate = Promise.withResolvers<RpcRequest>();
      f.child.terminateReply = terminate.resolve;
      const first = f.provider.stopBackgroundTask?.(request.sessionId, "101");
      const rpc = await terminate.promise;
      f.child.commandItem("completed", { ...backgroundBuild, status: "completed", exitCode: 0, aggregatedOutput: "Build passed" });
      await f.provider.flushCanonicalEvents();
      const second = f.provider.stopBackgroundTask?.(request.sessionId, "101").then((result) =>
        ({ result, settlements: [...f.settlements] }));
      f.child.stdout.write(JSON.stringify({ id: rpc.id, result: { terminated: false } }) + "\n");

      await expect(first).resolves.toBe("not-running");
      await expect(second).resolves.toEqual({ result: "not-running",
        settlements: [{ ...backgroundSettlement, status: "completed", output: "Build passed" }] });
      expect(f.child.requests.filter(({ method }) => method === "thread/backgroundTerminals/terminate")).toHaveLength(1);
    } finally {
      await f.provider.shutdown();
    }
  });

  it("holds the Stop response after terminate finds an exited command until its late result arrives", async () => {
    const f = createProvider();
    try {
      await startBackgroundBuild(f);
      await f.complete(1, request.turnExecutionId);
      const terminate = Promise.withResolvers<RpcRequest>();
      f.child.terminateReply = terminate.resolve;
      const stop = f.provider.stopBackgroundTask?.(request.sessionId, "101").then((result) =>
        ({ result, settlements: [...f.settlements] }));
      const rpc = await terminate.promise;
      f.child.stdout.write(JSON.stringify({ id: rpc.id, result: { terminated: false } }) + "\n");
      await new Promise<void>((resolve) => setImmediate(resolve));
      f.child.commandItem("completed", { ...backgroundBuild, status: "failed", exitCode: 7, aggregatedOutput: "Build failed" });

      await expect(stop).resolves.toEqual({ result: "not-running",
        settlements: [{ ...backgroundSettlement, status: "failed", output: "Build failed" }] });
    } finally {
      await f.provider.shutdown();
    }
  });

  it.each(["active launch", "missing completion", "unconfirmed termination"])("bounds Stop with %s", async (scenario) => {
    const f = createProvider();
    const active = scenario === "active launch";
    const terminated = scenario !== "unconfirmed termination";
    let startReplyPending = active;
    f.child.holdTurnStart = active;
    try {
      await startBackgroundBuild(f);
      f.child.complete("native-turn-1");
      await vi.waitFor(() => expect(turnEventsOf(f.events)).toContainEqual(expect.objectContaining({
        type: AgentEventType.ToolBackgrounded, toolCallId: "build",
      })));
      expect(turnEnds(f.events)).toHaveLength(active ? 0 : 1);
      f.child.terminateReply = (rpc) => {
        f.child.stdout.write(JSON.stringify({ id: rpc.id, result: { terminated } }) + "\n");
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let result: string | undefined;
      const stop = f.provider.stopBackgroundTask?.(request.sessionId, "101").then((value) => { result = value; });
      await vi.advanceTimersByTimeAsync(2_500);
      expect(result).toBe(terminated ? "stopped" : "settling");
      await stop;
      expect(f.settlements.map(({ status }) => status)).toEqual(active || !terminated ? [] : ["cancelled"]);
      if (active) {
        f.child.answerHeldTurnStart();
        startReplyPending = false;
        await settleIo();
        expect(f.settlements.map(({ status }) => status)).toEqual(["cancelled"]);
      }
      if (!terminated) {
        const retry = f.provider.stopBackgroundTask?.(request.sessionId, "101");
        await settleIo();
        expect(f.child.requests.filter(({ method }) => method === "thread/backgroundTerminals/terminate")).toHaveLength(2);
        f.child.commandItem("completed", { ...backgroundBuild, status: "completed", exitCode: 0, aggregatedOutput: "Build passed" });
        await expect(retry).resolves.toBe("not-running");
        expect(f.settlements).toEqual([{ ...backgroundSettlement, status: "completed", output: "Build passed" }]);
      }
    } finally {
      vi.useRealTimers();
      if (startReplyPending) f.child.answerHeldTurnStart();
      await f.provider.shutdown();
    }
  });

  it("keeps command output and exit status when optional item fields have unexpected types", async () => {
    const f = createProvider();
    try {
      await startBackgroundBuild(f);
      await f.complete(1, request.turnExecutionId);
      f.child.commandItem("completed", { ...backgroundBuild, processId: 101, status: { code: "unknown" },
        exitCode: 7, aggregatedOutput: "Build failed" });
      await f.provider.flushCanonicalEvents();
      expect(f.settlements).toEqual([{ ...backgroundSettlement, status: "failed", output: "Build failed" }]);
    } finally {
      await f.provider.shutdown();
    }
  });

  it("does not background commands or send terminal RPCs on a CLI below 0.140.0", async () => {
    cli.version = "0.135.0";
    const f = createProvider();
    try {
      await startBackgroundBuild(f);
      await f.complete(1, request.turnExecutionId);
      await expect(f.provider.stopBackgroundTask?.(request.sessionId, "101")).resolves.toBe("not-running");
      expect(turnEventsOf(f.events).filter((event) => event.type === "toolBackgrounded")).toEqual([]);
      expect(f.child.requests.filter(({ method }) => method.startsWith("thread/backgroundTerminals/"))).toEqual([]);
    } finally {
      await f.provider.shutdown();
    }
  });

  it("cancels a reused turn during settings preparation without poisoning the next turn", async () => {
    const { provider, child, settings, getSettings, starts, complete } = createProvider();
    try {
      await provider.sendTurn(request);
      await complete(1, "63093cff-69b8-4efb-82db-20a75f993612");
      let releaseSettings!: (value: typeof settings) => void;
      getSettings.mockImplementationOnce(() => new Promise((resolve) => { releaseSettings = resolve; }));
      const sending = provider.sendTurn({ ...request, turnId: "turn-2", turnExecutionId: "44fa60e2-d5d4-423a-89d0-7852a1e951de" });
      await vi.waitFor(() => expect(releaseSettings).toBeTypeOf("function"));
      await provider.stopSession(request.sessionId);
      releaseSettings(settings);
      await sending;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(starts()).toHaveLength(1);
      expect(child.kill).not.toHaveBeenCalled();
      await provider.sendTurn({ ...request, turnId: "turn-3", turnExecutionId: "5e53289f-8482-4b33-8d2d-9eef25d7899c" });
      await complete(2, "5e53289f-8482-4b33-8d2d-9eef25d7899c");
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      await provider.discardSession(request.sessionId);
      await provider.shutdown();
    }
  });
});
