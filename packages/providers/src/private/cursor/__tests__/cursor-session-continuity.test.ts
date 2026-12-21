import { runBoundary, startBoundary } from "@mcode/shared/effect";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeChildProcess from "node:child_process";
import { RequestError, type ClientSideConnection, type SessionNotification } from "@agentclientprotocol/sdk";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import { type TurnRequest } from "@mcode/contracts/providers/interfaces";
import { describe, expect, it, vi } from "vitest";
import type { ProviderHostPorts } from "../../../host-ports.js";
import { AcpSessionRuntime, SessionRecoveryFailedError } from "../../protocols/acp/acp-session-runtime.js";
import type { CursorSessionState } from "../cursor-session-state.js";
import { createTestCursorProvider } from "./test-provider.js";

type FakeRuntime = {
  runtime: AcpSessionRuntime;
  child: NodeChildProcess.ChildProcess;
  connection: ClientSideConnection & { newSession: ReturnType<typeof vi.fn> };
};

function createHost(): ProviderHostPorts {
  return {
    occupancy: { read: () => ({ held: false, lastActivityAt: null, lastUserTurnAt: null }), openSession: () => 1, closeSession: () => {}, nativeChanged: () => {} },
    runtime: { platform: "linux", architecture: "x64", nodeAbi: "127" },
    effect: { runner: { run: runBoundary, start: startBoundary } },
    environment: { snapshot: vi.fn(() => ({})) },
    processes: {
      open: () => { throw new Error("cursor-session-continuity.test.ts fixture does not support process sessions"); }, run: async () => { throw new Error("cursor-session-continuity.test.ts fixture does not support process runs"); },
      attach: vi.fn(),
      terminateTree: vi.fn(async () => undefined),
    },
    browser: {
      stage: vi.fn(() => ({ leaseId: "lease", expiresAt: Date.now() + 60_000 })),
      releaseSession: vi.fn(() => 0),
      isConfigured: vi.fn(() => false),
      issue: vi.fn(() => null),
      refresh: vi.fn(() => ({ ok: false as const, leaseId: "lease", reason: "unconfigured" as const })),
      release: vi.fn(() => ({ leaseId: "lease", released: false })),
      revokeCredential: vi.fn(() => false),
    },
    mcode: { attach: vi.fn(async () => null), close: vi.fn(async () => undefined) },
    grants: { consume: vi.fn(() => false) },
    events: {
      submit: vi.fn(async () => ({
        commit: {
          outcome: "committed" as const,
          conversationRevision: 1,
          rosterRevision: 1,
          acceptedThrough: 1,
          durableThrough: 1,
          eventCount: 1,
        },
        delivery: { ingress: "queued" as const },
      })),
    },
  };
}

function createFakeRuntime(sessionId: string, pid: number): FakeRuntime {
  const child = Object.assign(new NodeEvents.EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true),
  }) as unknown as NodeChildProcess.ChildProcess;
  const connection = {
    newSession: vi.fn(async () => ({ sessionId })),
    unstable_setSessionModel: vi.fn(async () => ({})),
  } as unknown as FakeRuntime["connection"];
  const state = {
    child,
    connection,
    sessionId: "",
    agentCapabilities: {},
    activePrompt: null,
  };
  const runtime = {
    state,
    initialize: vi.fn(async () => ({ agentCapabilities: {}, authMethods: [] })),
    openSession: vi.fn(async ({ resumeFrom }: { resumeFrom?: string }) => {
      if (resumeFrom) {
        state.sessionId = resumeFrom;
        return { sessionId: resumeFrom, reloaded: true };
      }
      const created = await connection.newSession({});
      state.sessionId = created.sessionId;
      return { sessionId: created.sessionId, reloaded: false };
    }),
    prompt: vi.fn(async () => ({ stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } })),
    cancel: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  } as unknown as AcpSessionRuntime;
  return { runtime, child, connection };
}

function turn(message: string, execution: string, resumeFrom?: string): TurnRequest<"cursor"> {
  return {
    turnId: `turn-${execution}`,
    turnExecutionId: execution,
    sessionId: "mcode-thread-1",
    workspaceId: "workspace-1",
    threadId: "thread-1",
    message,
    cwd: ".",
    model: "cursor-model",
    permissionMode: "default",
    interactionMode: "build",
    providerOptions: {},
    ...(resumeFrom ? { resumeFrom } : {}),
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  return {
    promise: new Promise<T>((done) => {
      resolve = done;
    }),
    resolve,
  };
}

function submittedRuntimeEvents(host: ProviderHostPorts): unknown[] {
  return vi.mocked(host.events.submit).mock.calls.flatMap(([batch]) =>
    batch.events.map((draft) =>
      (draft.payload as { item: { payload: { runtimeEvent: { event: unknown } } } }).item.payload.runtimeEvent.event,
    ),
  );
}

describe("CursorProvider session continuity", () => {
  it("rejects outside reads through both ACP callbacks and serves files inside the session folder", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cursor-acp-read-"));
    const cwd = NodePath.join(root, "workspace");
    NodeFS.mkdirSync(cwd);
    NodeFS.writeFileSync(NodePath.join(cwd, "inside.txt"), "inside content");
    NodeFS.writeFileSync(NodePath.join(root, "outside.txt"), "outside content");
    const fake = createFakeRuntime("cursor-session-1", 101);
    const start = vi.spyOn(AcpSessionRuntime, "start").mockResolvedValue(fake.runtime);
    const provider = createTestCursorProvider(createHost(), {
      settings: { get: () => getDefaultSettings() }, skills: { list: async () => [] },
    }, 60_000);
    try {
      await provider.sendTurn({ ...turn("Read files", "execution-1"), cwd });
      const options = start.mock.calls[0]?.[0];
      const callback = options?.callbacks.readTextFile;
      const client = options?.clientFactory?.(options.callbacks);
      const readClientFile = client?.readTextFile;
      if (!callback || !readClientFile) throw new Error("ACP reads are unavailable");
      await expect(callback("../outside.txt")).rejects.toThrow();
      await expect(callback("inside.txt")).resolves.toBe("inside content");
      await expect(callback("missing.txt")).resolves.toBe("");
      const read = (path: string) => readClientFile({ sessionId: "cursor-session-1", path });
      await expect(read("../outside.txt")).rejects.toThrow();
      await expect(read("inside.txt")).resolves.toEqual({ content: "inside content" });
      await expect(read("missing.txt")).resolves.toEqual({ content: "" });
    } finally {
      await provider.shutdown();
      start.mockRestore();
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("holds the production ACP capacity hook until accepted saves drain", async () => {
    const host = createHost();
    const held = Promise.withResolvers<void>();
    const save = host.events.submit;
    host.events.submit = vi.fn(async (batch) => { await held.promise; return save(batch); });
    const fake = createFakeRuntime("cursor-session-1", 101);
    const start = vi.spyOn(AcpSessionRuntime, "start").mockResolvedValue(fake.runtime);
    const ending = Promise.withResolvers<{ stopReason: "end_turn" }>();
    vi.mocked(fake.runtime.prompt).mockImplementation(() => ending.promise);
    const provider = createTestCursorProvider(host, { settings: { get: () => getDefaultSettings() }, skills: { list: async () => [] } }, 60_000);
    const running = provider.sendTurn(turn("prompt", "execution-1"));
    try {
      await vi.waitFor(() => expect(fake.runtime.prompt).toHaveBeenCalledOnce());
      const options = start.mock.calls[0]![0];
      for (let index = 0; index < 300; index++) await options.callbacks.onSessionUpdate?.({ sessionId: "cursor-session-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: String(index) } } });
      let readable = false;
      const capacity = options.waitForOutputCapacity(new AbortController().signal).then(() => { readable = true; });
      await Promise.resolve();
      expect(readable).toBe(false);
      held.resolve();
      await capacity;
      expect(readable).toBe(true);
      ending.resolve({ stopReason: "end_turn" });
      await running;
      expect(submittedRuntimeEvents(host).filter((event) => typeof event === "object" && event !== null && "type" in event && event.type === "textDelta")).toHaveLength(300);
    } finally { held.resolve(); ending.resolve({ stopReason: "end_turn" }); await running; start.mockRestore(); await provider.shutdown(); }
  });
  it("delivers the turn through the canonical host without EventEmitter duplicates", async () => {
    const host = createHost();
    const fake = createFakeRuntime("cursor-session-1", 101);
    const start = vi.spyOn(AcpSessionRuntime, "start").mockResolvedValue(fake.runtime);
    const provider = createTestCursorProvider(host, {
      settings: { get: () => getDefaultSettings() },
      skills: { list: async () => [] },
    }, 60_000);
    const directEvents = vi.fn();
    provider.on("event", directEvents);

    try {
      await provider.sendTurn(turn("prompt", "execution-1"));

      expect(submittedRuntimeEvents(host)).toEqual([
        expect.objectContaining({ type: AgentEventType.System, turnExecutionId: "execution-1" }),
        expect.objectContaining({ type: AgentEventType.TurnComplete, turnExecutionId: "execution-1" }),
        expect.objectContaining({ type: AgentEventType.Ended, turnExecutionId: "execution-1" }),
      ]);
      expect(directEvents).not.toHaveBeenCalled();
    } finally {
      start.mockRestore();
      await (provider as unknown as { runtime: { shutdown(): Promise<void> } }).runtime.shutdown();
    }
  });

  it("rejects the turn when canonical host delivery fails", async () => {
    const host = createHost();
    host.events.submit = vi.fn(async () => { throw new Error("writer unavailable"); });
    const fake = createFakeRuntime("cursor-session-1", 101);
    const start = vi.spyOn(AcpSessionRuntime, "start").mockResolvedValue(fake.runtime);
    const provider = createTestCursorProvider(host, {
      settings: { get: () => getDefaultSettings() },
      skills: { list: async () => [] },
    }, 60_000);
    const directEvents = vi.fn();
    provider.on("event", directEvents);

    try {
      await expect(provider.sendTurn(turn("prompt", "execution-1")))
        .rejects.toThrow("writer unavailable");
      expect(directEvents).not.toHaveBeenCalled();
    } finally {
      start.mockRestore();
      await (provider as unknown as { runtime: { shutdown(): Promise<void> } }).runtime.shutdown();
    }
  });

  it("reuses a healthy ACP child for normal turns and replaces it only for an explicit fresh session", async () => {
    const host = createHost();
    const first = createFakeRuntime("cursor-session-1", 101);
    const second = createFakeRuntime("cursor-session-2", 202);
    const runtimes = [first.runtime, second.runtime];
    const start = vi.spyOn(AcpSessionRuntime, "start").mockImplementation(async () => {
      const runtime = runtimes.shift();
      if (!runtime) throw new Error("Unexpected Cursor ACP spawn");
      return runtime;
    });
    const provider = createTestCursorProvider(host, {
      settings: { get: () => getDefaultSettings() },
      skills: { list: async () => [] },
    }, 60_000);

    try {
      await provider.sendTurn(turn("first prompt", "execution-1"));
      await provider.sendTurn(turn("second prompt", "execution-2", "cursor-session-1"));

      expect(start).toHaveBeenCalledTimes(1);
      expect(first.connection.newSession).toHaveBeenCalledTimes(1);
      expect(first.runtime.prompt).toHaveBeenCalledTimes(2);
      expect(first.runtime.prompt.mock.calls.map(([request]) => request.sessionId)).toEqual([
        "cursor-session-1",
        "cursor-session-1",
      ]);
      expect(first.runtime.prompt.mock.calls.map(([request]) => JSON.stringify(request.prompt))).toEqual([
        expect.stringContaining("first prompt"),
        expect.stringContaining("second prompt"),
      ]);
      expect(first.runtime.close).not.toHaveBeenCalled();
      expect(host.processes.terminateTree).not.toHaveBeenCalled();

      await provider.sendTurn(turn("fresh prompt", "execution-3"));

      expect(start).toHaveBeenCalledTimes(2);
      expect(second.connection.newSession).toHaveBeenCalledTimes(1);
      expect(host.processes.terminateTree).toHaveBeenCalledExactlyOnceWith(101);
    } finally {
      start.mockRestore();
      await (provider as unknown as { runtime: { shutdown(): Promise<void> } }).runtime.shutdown();
    }
  });

  it("reuses an unchanged Cursor process configuration and replaces it when the CLI changes", async () => {
    const host = createHost();
    const settings = getDefaultSettings();
    const first = createFakeRuntime("cursor-session-1", 101);
    const second = createFakeRuntime("cursor-session-2", 202);
    const runtimes = [first.runtime, second.runtime];
    const start = vi.spyOn(AcpSessionRuntime, "start").mockImplementation(async () => {
      const runtime = runtimes.shift();
      if (!runtime) throw new Error("Unexpected Cursor ACP spawn");
      return runtime;
    });
    const provider = createTestCursorProvider(host, {
      settings: { get: () => settings },
      skills: { list: async () => [] },
    }, 60_000);

    try {
      await provider.sendTurn(turn("first prompt", "execution-1"));
      await provider.sendTurn(turn("second prompt", "execution-2", "cursor-session-1"));

      expect(start).toHaveBeenCalledTimes(1);
      expect(host.processes.terminateTree).not.toHaveBeenCalled();

      settings.provider.cli.cursor = "alternate-cursor-agent";
      await provider.sendTurn(turn("third prompt", "execution-3", "cursor-session-1"));

      expect(start).toHaveBeenCalledTimes(2);
      expect(host.processes.terminateTree).toHaveBeenCalledExactlyOnceWith(101);
      expect(second.runtime.prompt).toHaveBeenCalledOnce();
    } finally {
      start.mockRestore();
      await (provider as unknown as { runtime: { shutdown(): Promise<void> } }).runtime.shutdown();
    }
  });

  it("publishes a safe recovery error and leaves the saved Cursor identity untouched", async () => {
    const host = createHost();
    const failed = createFakeRuntime("replacement", 303);
    vi.mocked(failed.runtime.openSession).mockRejectedValue(new SessionRecoveryFailedError());
    const start = vi.spyOn(AcpSessionRuntime, "start").mockResolvedValue(failed.runtime);
    const provider = createTestCursorProvider(host, {
      settings: { get: () => getDefaultSettings() },
      skills: { list: async () => [] },
    }, 60_000);

    try {
      await provider.sendTurn(turn("continue", "execution-failed", "saved-cursor-session"));

      const events = submittedRuntimeEvents(host);
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: "error",
          error: "SessionRecoveryFailed: Cursor could not recover the saved session. Retry starts a new Cursor session.",
          failure: { kind: "fatal", code: "session_resume_unavailable" },
        }),
        expect.objectContaining({ type: "ended", turnExecutionId: "execution-failed" }),
      ]));
      expect(failed.connection.newSession).not.toHaveBeenCalled();
    } finally {
      start.mockRestore();
      await (provider as unknown as { runtime: { shutdown(): Promise<void> } }).runtime.shutdown();
    }
  });

  it("hides history Cursor replays while resuming and streams the new prompt's text live", async () => {
    const host = createHost();
    const fake = createFakeRuntime("unused", 101);
    const start = vi.spyOn(AcpSessionRuntime, "start").mockResolvedValue(fake.runtime);
    const chunk = (text: string): SessionNotification => ({ sessionId: "cursor-session-1",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
    const opening = vi.mocked(fake.runtime.openSession).getMockImplementation()!;
    vi.mocked(fake.runtime.openSession).mockImplementation(async (options) => {
      // session/load streams the saved history before the runtime records the session id.
      await start.mock.calls[0]![0].callbacks.onSessionUpdate?.(chunk("OLD"));
      return opening(options);
    });
    vi.mocked(fake.runtime.prompt).mockImplementation(async () => {
      await start.mock.calls[0]![0].callbacks.onSessionUpdate?.(chunk("NEW"));
      return { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } };
    });
    const provider = createTestCursorProvider(host, { settings: { get: () => getDefaultSettings() }, skills: { list: async () => [] } }, 60_000);

    try {
      await provider.sendTurn(turn("prompt", "execution-1", "cursor-session-1"));

      const drafts = vi.mocked(host.events.submit).mock.calls.flatMap(([batch]) => batch.events);
      const textDrafts = drafts.flatMap((draft) => {
        const event = (draft.payload as { item: { payload: { runtimeEvent: { event: { type: string; delta?: string } } } } })
          .item.payload.runtimeEvent.event;
        return event.type === "textDelta" ? [{ delta: event.delta, delivery: draft.delivery }] : [];
      });
      expect(textDrafts).toEqual([{ delta: "NEW", delivery: "live" }]);
    } finally {
      start.mockRestore();
      await provider.shutdown();
    }
  });

  it("retries a transient prompt on a replacement ACP connection and rejects late updates from the failed connection", async () => {
    const host = createHost();
    const first = createFakeRuntime("cursor-session-1", 101);
    const second = createFakeRuntime("cursor-session-2", 202);
    const runtimes = [first.runtime, second.runtime];
    const start = vi.spyOn(AcpSessionRuntime, "start").mockImplementation(async () => {
      const runtime = runtimes.shift();
      if (!runtime) throw new Error("Unexpected Cursor ACP spawn");
      return runtime;
    });
    const provider = createTestCursorProvider(host, {
      settings: { get: () => getDefaultSettings() },
      skills: { list: async () => [] },
    }, 60_000);
    const retryResponse = deferred<{ stopReason: "end_turn"; usage: { inputTokens: number; outputTokens: number } }>();
    let failedEntry: CursorSessionState | undefined;
    vi.mocked(first.runtime.prompt).mockImplementation(async () => {
      failedEntry = (provider as unknown as {
        runtime: { get(sessionId: string): CursorSessionState | undefined };
      }).runtime.get("mcode-thread-1");
      throw new Error("[canceled] http/2 stream closed with error code CANCEL (0x8)");
    });
    vi.mocked(second.runtime.prompt).mockImplementation(async () => await retryResponse.promise);

    try {
      const sending = provider.sendTurn(turn("retry prompt", "execution-retry"));
      await vi.waitFor(() => expect(second.runtime.prompt).toHaveBeenCalledOnce());
      const bridge = (provider as unknown as {
        getAcpClientBridge(): {
          deliverSessionUpdate(entry: CursorSessionState, update: SessionNotification): Promise<void>;
        };
      }).getAcpClientBridge();
      const replacement = (provider as unknown as {
        runtime: { get(sessionId: string): CursorSessionState | undefined };
      }).runtime.get("mcode-thread-1");

      expect(failedEntry).toBeDefined();
      expect(failedEntry?.activeTurnState).toBeNull();
      expect(replacement).toBeDefined();
      expect(replacement).not.toBe(failedEntry);
      expect(second.runtime.openSession).toHaveBeenCalledWith(expect.objectContaining({
        resumeFrom: "cursor-session-1",
      }));
      expect(second.runtime.prompt).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: "cursor-session-1",
      }));
      expect(first.connection.newSession).toHaveBeenCalledOnce();
      expect(second.connection.newSession).not.toHaveBeenCalled();
      expect(host.processes.terminateTree).toHaveBeenCalledExactlyOnceWith(101);

      await bridge.deliverSessionUpdate(failedEntry!, {
        sessionId: "cursor-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "late failed text" },
        },
      } as SessionNotification);
      await bridge.deliverSessionUpdate(failedEntry!, {
        sessionId: "cursor-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "late-failed-tool",
          title: "Read File",
          kind: "read",
          rawInput: { path: "late.txt" },
        },
      } as SessionNotification);
      await bridge.deliverSessionUpdate(replacement!, {
        sessionId: "cursor-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "live retry response" },
        },
      } as SessionNotification);
      retryResponse.resolve({ stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } });
      await sending;

      const events = submittedRuntimeEvents(host);
      expect(events).toContainEqual(expect.objectContaining({
        type: "message",
        content: "live retry response",
        turnExecutionId: "execution-retry",
      }));
      expect(events).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ delta: "late failed text" }),
        expect.objectContaining({ toolCallId: "late-failed-tool" }),
        expect.objectContaining({
          type: "message",
          content: expect.stringContaining("late failed text"),
        }),
      ]));
    } finally {
      start.mockRestore();
      await (provider as unknown as { runtime: { shutdown(): Promise<void> } }).runtime.shutdown();
    }
  });

  it("classifies an ACP authentication rejection of the prompt as auth", async () => {
    const host = createHost();
    const fake = createFakeRuntime("cursor-session-1", 101);
    const start = vi.spyOn(AcpSessionRuntime, "start").mockResolvedValue(fake.runtime);
    const provider = createTestCursorProvider(host, {
      settings: { get: () => getDefaultSettings() },
      skills: { list: async () => [] },
    }, 60_000);
    vi.mocked(fake.runtime.prompt).mockRejectedValue(new RequestError(-32000, "Authentication required"));

    try {
      await provider.sendTurn(turn("prompt", "execution-auth"));

      expect(submittedRuntimeEvents(host)).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: "error",
          error: "Authentication required",
          failure: { kind: "auth", code: "-32000" },
        }),
        expect.objectContaining({ type: "ended", turnExecutionId: "execution-auth" }),
      ]));
    } finally {
      start.mockRestore();
      await (provider as unknown as { runtime: { shutdown(): Promise<void> } }).runtime.shutdown();
    }
  });

  it("announces a rate-limit retry read from ACP error data before prompting the replacement", async () => {
    const host = createHost();
    const first = createFakeRuntime("cursor-session-1", 101);
    const second = createFakeRuntime("cursor-session-2", 202);
    const runtimes = [first.runtime, second.runtime];
    const start = vi.spyOn(AcpSessionRuntime, "start").mockImplementation(async () => {
      const runtime = runtimes.shift();
      if (!runtime) throw new Error("Unexpected Cursor ACP spawn");
      return runtime;
    });
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const defaults = getDefaultSettings();
    const settings = {
      ...defaults,
      provider: {
        ...defaults.provider,
        cursor: { ...defaults.provider.cursor, retryTransientFailuresOnce: true, rateLimitRetryBackoffMs: 0 },
      },
    };
    const provider = createTestCursorProvider(host, {
      settings: { get: () => settings },
      skills: { list: async () => [] },
    }, 60_000);
    vi.mocked(first.runtime.prompt).mockRejectedValue(
      new RequestError(-32603, "Internal error", { details: "429 Too Many Requests" }),
    );
    let eventsAtRetryPrompt: unknown[] = [];
    vi.mocked(second.runtime.prompt).mockImplementation(async () => {
      eventsAtRetryPrompt = submittedRuntimeEvents(host);
      return { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } };
    });

    try {
      await provider.sendTurn(turn("prompt", "execution-rate-limit"));

      const apiRetry = {
        type: "apiRetry",
        threadId: "thread-1",
        reason: "rate_limit",
        attempt: 1,
        maxRetries: 1,
        delayMs: 0,
        errorStatus: 429,
        turnExecutionId: "execution-rate-limit",
      };
      expect(eventsAtRetryPrompt).toContainEqual(apiRetry);
      const events = submittedRuntimeEvents(host);
      expect(events).toContainEqual(expect.objectContaining({
        type: "turnComplete",
        turnExecutionId: "execution-rate-limit",
      }));
      expect(events.some((event) => (event as { type?: string }).type === "error")).toBe(false);
    } finally {
      random.mockRestore();
      start.mockRestore();
      await (provider as unknown as { runtime: { shutdown(): Promise<void> } }).runtime.shutdown();
    }
  });

  it("does not create a replacement after a transient first-turn failure without a saved logical session", async () => {
    const host = createHost();
    const first = createFakeRuntime("cursor-session-1", 101);
    const start = vi.spyOn(AcpSessionRuntime, "start").mockResolvedValue(first.runtime);
    const provider = createTestCursorProvider(host, {
      settings: { get: () => getDefaultSettings() },
      skills: { list: async () => [] },
    }, 60_000);
    vi.mocked(first.runtime.prompt).mockImplementation(async () => {
      (provider as unknown as { sdkSessionIds: Map<string, string> }).sdkSessionIds.delete(
        "mcode-thread-1",
      );
      throw new Error("[canceled] http/2 stream closed with error code CANCEL (0x8)");
    });

    try {
      await provider.sendTurn(turn("first prompt", "execution-first"));

      expect(start).toHaveBeenCalledOnce();
      expect(first.connection.newSession).toHaveBeenCalledOnce();
      expect(host.processes.terminateTree).toHaveBeenCalledExactlyOnceWith(101);
      expect(submittedRuntimeEvents(host)).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "error", turnExecutionId: "execution-first" }),
        expect.objectContaining({ type: "ended", turnExecutionId: "execution-first" }),
      ]));
    } finally {
      start.mockRestore();
      await (provider as unknown as { runtime: { shutdown(): Promise<void> } }).runtime.shutdown();
    }
  });

  it("reuses the warm session for a follow-up sent during a healthy cancel drain", async () => {
    const host = createHost();
    const first = createFakeRuntime("cursor-session-1", 101);
    const runtimes = [first.runtime];
    const start = vi.spyOn(AcpSessionRuntime, "start").mockImplementation(async () => {
      const runtime = runtimes.shift();
      if (!runtime) throw new Error("Unexpected Cursor ACP spawn");
      return runtime;
    });
    const provider = createTestCursorProvider(host, {
      settings: { get: () => getDefaultSettings() },
      skills: { list: async () => [] },
    }, 60_000, 1_000);

    const held = deferred<{ stopReason: string }>();
    vi.mocked(first.runtime.prompt)
      .mockImplementationOnce(async () => await held.promise)
      .mockImplementation(async () => ({ stopReason: "end_turn", usage: {} }));

    try {
      const sending = provider.sendTurn(turn("first prompt", "execution-1"));
      await vi.waitFor(() => expect(first.runtime.prompt).toHaveBeenCalledOnce());
      const stopping = provider.stopSession("mcode-thread-1");
      const followUp = provider.sendTurn(turn("second prompt", "execution-2"));
      await new Promise<void>((resolve) => setImmediate(resolve));
      // The follow-up waits on the in-flight turn's drain rather than racing it.
      expect(first.runtime.prompt).toHaveBeenCalledTimes(1);
      held.resolve({ stopReason: "cancelled" });
      await Promise.all([sending, stopping, followUp]);

      expect(first.runtime.prompt).toHaveBeenCalledTimes(2);
      expect(first.runtime.close).not.toHaveBeenCalled();
      expect(host.processes.terminateTree).not.toHaveBeenCalled();
    } finally {
      start.mockRestore();
      await (provider as unknown as { runtime: { shutdown(): Promise<void> } }).runtime.shutdown();
    }
  });

  it("kills and respawns for a follow-up that outlives a wedged cancel drain", async () => {
    const host = createHost();
    const stuck = createFakeRuntime("cursor-session-1", 101);
    const replacement = createFakeRuntime("cursor-session-2", 202);
    const runtimes = [stuck.runtime, replacement.runtime];
    const start = vi.spyOn(AcpSessionRuntime, "start").mockImplementation(async () => {
      const runtime = runtimes.shift();
      if (!runtime) throw new Error("Unexpected Cursor ACP spawn");
      return runtime;
    });
    const provider = createTestCursorProvider(host, {
      settings: { get: () => getDefaultSettings() },
      skills: { list: async () => [] },
    }, 60_000, 25);

    vi.mocked(stuck.runtime.prompt).mockImplementation(async () => await new Promise(() => {}));

    try {
      // The wedged prompt never settles, so this send stays pending by design.
      void provider.sendTurn(turn("first prompt", "execution-1"));
      await vi.waitFor(() => expect(stuck.runtime.prompt).toHaveBeenCalledOnce());
      await provider.stopSession("mcode-thread-1");
      await provider.sendTurn(turn("second prompt", "execution-2"));

      // The gate killed the wedged child early and the follow-up ran on a respawn.
      expect(vi.mocked(host.processes.terminateTree)).toHaveBeenCalledWith(101);
      await vi.waitFor(() => expect(replacement.runtime.prompt).toHaveBeenCalledOnce());
      expect(start).toHaveBeenCalledTimes(2);
    } finally {
      start.mockRestore();
      await (provider as unknown as { runtime: { shutdown(): Promise<void> } }).runtime.shutdown();
    }
  });
});
