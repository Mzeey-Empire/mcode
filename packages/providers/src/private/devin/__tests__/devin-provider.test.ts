import { runBoundary, startBoundary } from "@mcode/shared/effect";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeChildProcess from "node:child_process";
import { RequestError, type ClientSideConnection } from "@agentclientprotocol/sdk";
import which from "which";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import { type TurnRequest } from "@mcode/contracts/providers/interfaces";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { ProviderHostPorts } from "../../../host-ports.js";
import { AcpSessionRuntime, SessionRecoveryFailedError } from "../../protocols/acp/acp-session-runtime.js";
import type { AcpPermissionOutcome, AcpPermissionRequest } from "../../protocols/acp/acp-session-types.js";
import { ProviderTurnError } from "../../../provider-turn-error.js";
import { createTestDevinProvider } from "./test-provider.js";

vi.mock("which", () => ({ default: vi.fn() }));
const whichMock = vi.mocked(which as unknown as (cmd: string) => Promise<string | null>);

interface CapturedAcpCallbacks {
  onPermissionRequest?: (request: AcpPermissionRequest) => Promise<AcpPermissionOutcome>;
  onSessionUpdate?: (update: unknown) => Promise<void>;
  onExtensionNotification?: (method: string, params: unknown) => Promise<void>;
  readTextFile?: (path: string) => Promise<{ content: string } | string>;
  writeTextFile?: (path: string, content: string) => Promise<void>;
}

interface FakeRuntime {
  runtime: AcpSessionRuntime;
  child: NodeChildProcess.ChildProcess;
  connection: ClientSideConnection & {
    authenticate: ReturnType<typeof vi.fn>;
    newSession: ReturnType<typeof vi.fn>;
    loadSession: ReturnType<typeof vi.fn>;
    setSessionConfigOption: ReturnType<typeof vi.fn>;
  };
  callbacks: CapturedAcpCallbacks;
}

function createHost(): ProviderHostPorts {
  return {
    occupancy: { read: () => ({ held: false, lastActivityAt: null, lastUserTurnAt: null }), openSession: () => 1, closeSession: () => {}, nativeChanged: () => {} },
    runtime: { platform: "linux", architecture: "x64", nodeAbi: "127" },
    effect: { runner: { run: runBoundary, start: startBoundary } },
    environment: { snapshot: vi.fn(() => ({ WINDSURF_API_KEY: "test-key" })) },
    processes: {
      open: () => { throw new Error("devin-provider.test.ts fixture does not support process sessions"); }, run: async () => { throw new Error("devin-provider.test.ts fixture does not support process runs"); },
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
    stderr: new NodeEvents.EventEmitter(),
  }) as unknown as NodeChildProcess.ChildProcess;
  const callbacks: CapturedAcpCallbacks = {};
  const connection = {
    signal: new AbortController().signal,
    authenticate: vi.fn(async () => ({})),
    newSession: vi.fn(async () => ({ sessionId })),
    loadSession: vi.fn(async () => ({ sessionId })),
    setSessionConfigOption: vi.fn(async () => ({})),
  } as unknown as FakeRuntime["connection"];
  const runtime = {
    state: { child, connection, sessionId: "" },
    initialize: vi.fn(async () => ({ agentCapabilities: { loadSession: true }, authMethods: [] })),
    openSession: vi.fn(async ({ resumeFrom, cwd }: { resumeFrom?: string; cwd?: string }) => {
      if (resumeFrom) {
        const loaded = await connection.loadSession({ sessionId: resumeFrom, cwd, mcpServers: [] });
        runtime.state.sessionId = loaded.sessionId ?? resumeFrom;
        return { sessionId: runtime.state.sessionId, reloaded: true };
      }
      const created = await connection.newSession({ cwd, mcpServers: [] });
      runtime.state.sessionId = created.sessionId;
      return { sessionId: created.sessionId, reloaded: false };
    }),
    prompt: vi.fn(async () => ({
      stopReason: "end_turn",
      usage: { inputTokens: 3, outputTokens: 5 },
    })),
    cancel: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  } as unknown as AcpSessionRuntime;
  return { runtime, child, connection, callbacks };
}

/** Installs an AcpSessionRuntime.start spy that returns each fake in order. */
function mockAcpStart(runtimes: FakeRuntime[]) {
  return vi.spyOn(AcpSessionRuntime, "start").mockImplementation(async (options) => {
    const fake = runtimes.shift();
    if (!fake) throw new Error("Unexpected Devin ACP spawn");
    fake.callbacks.onPermissionRequest = options.callbacks.onPermissionRequest;
    fake.callbacks.onSessionUpdate = options.callbacks.onSessionUpdate;
    fake.callbacks.onExtensionNotification = options.callbacks.onExtensionNotification;
    fake.callbacks.readTextFile = options.callbacks.readTextFile;
    fake.callbacks.writeTextFile = options.callbacks.writeTextFile;
    return fake.runtime;
  });
}

function turn(overrides: Partial<TurnRequest<"devin">> = {}): TurnRequest<"devin"> {
  return {
    turnId: "turn-1",
    turnExecutionId: "execution-1",
    sessionId: "mcode-thread-1",
    workspaceId: "workspace-1",
    threadId: "thread-1",
    message: "do the thing",
    cwd: NodeOS.tmpdir(),
    model: "swe-2",
    permissionMode: "default",
    approvalReviewMode: "manual",
    interactionMode: "build",
    providerOptions: {},
    ...overrides,
  };
}

function submittedRuntimeEvents(host: ProviderHostPorts): Record<string, unknown>[] {
  return vi.mocked(host.events.submit).mock.calls.flatMap(([batch]) =>
    batch.events.map((draft) =>
      (draft.payload as { item: { payload: { runtimeEvent: { event: Record<string, unknown> } } } })
        .item.payload.runtimeEvent.event,
    ),
  );
}

async function textChunk(
  runtime: FakeRuntime,
  sessionId: string,
  text: string,
): Promise<void> {
  await runtime.callbacks.onSessionUpdate?.({
    sessionId,
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
    },
  });
}

describe("DevinProvider", () => {
  let provider: ReturnType<typeof createTestDevinProvider> | undefined;
  const starts: MockInstance[] = [];

  beforeEach(() => {
    whichMock.mockResolvedValue("devin");
  });

  afterEach(async () => {
    for (const spy of starts) spy.mockRestore();
    starts.length = 0;
    await provider?.shutdown();
    provider = undefined;
  });

  function createProvider(
    host: ProviderHostPorts,
    cancelSettleTimeoutMs?: number,
    stopDrainReuseTimeoutMs?: number,
  ): ReturnType<typeof createTestDevinProvider> {
    provider = createTestDevinProvider(host, {
      settings: { get: () => getDefaultSettings() },
    }, 60_000, cancelSettleTimeoutMs, stopDrainReuseTimeoutMs);
    return provider;
  }

  it("cancels teardown-waiting requests beyond ten seconds and starts the next distinct turn once", async () => {
    const host = createHost();
    const first = createFakeRuntime("devin-acp-first", 101);
    const next = createFakeRuntime("devin-acp-next", 102);
    starts.push(mockAcpStart([first, next]));
    const p = createProvider(host);
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    vi.mocked(first.runtime.close).mockImplementationOnce(async () => { await closeGate; });
    try {
      await p.sendTurn(turn({ turnExecutionId: "seed-execution" }));
      const teardown = p.discardSession("mcode-thread-1");
      await vi.waitFor(() => expect(first.runtime.close).toHaveBeenCalledOnce());
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const cancelled = p.sendTurn(turn({ turnExecutionId: "cancelled-execution", message: "cancel me" }));
      await vi.advanceTimersByTimeAsync(11_000);
      expect(next.runtime.initialize).not.toHaveBeenCalled();
      await p.stopSession("mcode-thread-1");
      await cancelled;
      const cancelledEvents = submittedRuntimeEvents(host).filter((event) => event.turnExecutionId === "cancelled-execution");
      expect(cancelledEvents).toEqual([expect.objectContaining({ type: "ended", outcome: "cancelled" })]);
      const following = p.sendTurn(turn({ turnId: "next-turn", turnExecutionId: "next-execution", message: "next" }));
      releaseClose();
      await Promise.all([teardown, following]);
      expect(first.runtime.prompt).toHaveBeenCalledOnce();
      expect(next.runtime.prompt).toHaveBeenCalledOnce();
      expect(submittedRuntimeEvents(host).some((event) => event.type === "error")).toBe(false);
    } finally {
      releaseClose();
      vi.useRealTimers();
    }
  });

  it("authenticates the ACP host with windsurf-api-key and _meta.api_key", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    createProvider(host);

    await provider!.sendTurn(turn());

    expect(fake.connection.authenticate).toHaveBeenCalledWith({
      methodId: "windsurf-api-key",
      _meta: { headless: true, api_key: "test-key" },
    });
  });

  it("does not prompt after Stop while an image read is pending", async () => {
    const root = await NodeFS.promises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "devin-stop-image-"));
    const image = NodePath.join(root, "image.png");
    await NodeFS.promises.writeFile(image, Buffer.from([0, 1, 2, 255]));
    const bytes = await NodeFS.promises.readFile(image);
    let release!: (value: Buffer) => void;
    const pending = new Promise<Buffer>((resolve) => { release = resolve; });
    let reading!: () => void;
    const started = new Promise<void>((resolve) => { reading = resolve; });
    const read = vi.spyOn(NodeFS.promises, "readFile").mockImplementationOnce(() => {
      reading();
      return pending;
    });
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    const p = createProvider(host);
    try {
      const sending = p.sendTurn(turn({ attachments: [
        { id: "image", name: "image.png", mimeType: "image/png", sizeBytes: 4, sourcePath: image },
      ] }));
      await started;
      const stopping = p.stopSession("mcode-thread-1");
      release(bytes);
      await Promise.all([sending, stopping]);
      expect(fake.runtime.prompt).not.toHaveBeenCalled();
      expect(submittedRuntimeEvents(host).filter((event) => event.type === "ended"))
        .toEqual([expect.objectContaining({ outcome: "cancelled" })]);
    } finally {
      release(bytes);
      read.mockRestore();
      await NodeFS.promises.rm(root, { recursive: true, force: true });
    }
  });

  it("awaits image bytes and preserves attachment order and unreadable-file links", async () => {
    const root = await NodeFS.promises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "devin-images-"));
    const image = NodePath.join(root, "image.png");
    const missing = NodePath.join(root, "missing.png");
    const document = NodePath.join(root, "notes.txt");
    await NodeFS.promises.writeFile(image, Buffer.from([0, 1, 2, 255]));
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    createProvider(host);
    try {
      await provider!.sendTurn(turn({ attachments: [
        { id: "image", name: "image.png", mimeType: "image/png", sizeBytes: 4, sourcePath: image },
        { id: "missing", name: "missing.png", mimeType: "image/png", sizeBytes: 0, sourcePath: missing },
        { id: "notes", name: "notes.txt", mimeType: "text/plain", sizeBytes: 0, sourcePath: document },
      ] }));
      expect(vi.mocked(fake.runtime.prompt).mock.calls[0][0]).toEqual({ prompt: [
        { type: "text", text: "do the thing" },
        { type: "image", data: "AAEC/w==", mimeType: "image/png" },
        { type: "resource_link", uri: `file://${missing}`, name: "missing.png", mimeType: "image/png" },
        { type: "resource_link", uri: `file://${document}`, name: "notes.txt", mimeType: "text/plain" },
      ] });
    } finally {
      await NodeFS.promises.rm(root, { recursive: true, force: true });
    }
  });

  it("opens a session, prompts, and publishes cursor + terminal events", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    createProvider(host);

    let resolvePrompt!: (value: unknown) => void;
    vi.mocked(fake.runtime.prompt).mockImplementation(
      async () => await new Promise((resolve) => { resolvePrompt = resolve; }),
    );

    const sending = provider!.sendTurn(turn());
    await vi.waitFor(() => expect(fake.runtime.prompt).toHaveBeenCalledOnce());
    await textChunk(fake, "devin-acp-1", "streamed reply");
    resolvePrompt({ stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 5 } });
    await sending;

    expect(fake.connection.newSession).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: NodeOS.tmpdir(), mcpServers: [] }),
    );
    const events = submittedRuntimeEvents(host);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "system", subtype: "sdk_session_id:devin-acp-1" }),
      expect.objectContaining({ type: "textDelta", delta: "streamed reply" }),
      expect.objectContaining({ type: "message", content: "streamed reply" }),
      expect.objectContaining({ type: "turnComplete", tokensIn: 3, tokensOut: 5 }),
      expect.objectContaining({ type: "ended", turnExecutionId: "execution-1" }),
    ]));
  });

  it("publishes exactly routed empty completion batches and waits for live acceptance", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-empty", 101);
    starts.push(mockAcpStart([fake]));
    createProvider(host);
    await provider!.sendTurn(turn());
    const batches = vi.mocked(host.events.submit).mock.calls.map(([batch]) => batch);
    expect(submittedRuntimeEvents(host)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "turnComplete", reason: "end_turn" }),
      expect.objectContaining({ type: "ended", turnExecutionId: "execution-1" }),
    ]));
    for (const batch of batches) {
      expect(batch).toMatchObject({ batchId: batch.events[0]?.eventId, deliveryAttempt: 1,
        threadId: "thread-1", turnId: "turn-1", executionId: "execution-1" });
    }
    expect(new Set(batches.map((batch) => batch.batchId)).size).toBe(batches.length);
  });

  it("propagates an original canonical admission failure instead of returning a successful prompt", async () => {
    const host = createHost();
    const error = new Error("Canonical worker batch does not match execution ownership");
    vi.mocked(host.events.submit).mockRejectedValue(error);
    starts.push(mockAcpStart([createFakeRuntime("devin-rejected", 101)]));
    createProvider(host);
    await expect(provider!.sendTurn(turn())).rejects.toMatchObject({
      message: error.message,
      failure: { kind: "fatal" },
      cause: error,
    });
  });

  it("preserves the native successful ending and tail during shutdown with saving held", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-drain", 101);
    const start = mockAcpStart([fake]);
    starts.push(start);
    const saved = host.events.submit;
    const held = Promise.withResolvers<void>();
    host.events.submit = vi.fn(async (batch) => { await held.promise; return saved(batch); });
    const result = Promise.withResolvers<{ stopReason: string }>();
    vi.mocked(fake.runtime.prompt).mockImplementation(() => result.promise);
    vi.mocked(fake.runtime.cancel).mockImplementation(async () => {
      await textChunk(fake, "devin-drain", "tail");
      result.resolve({ stopReason: "end_turn" });
    });
    const p = createProvider(host);
    const running = p.sendTurn(turn());
    try {
      await vi.waitFor(() => expect(fake.runtime.prompt).toHaveBeenCalledOnce());
      for (let index = 0; index < 1_500; index++) await textChunk(fake, "devin-drain", String(index));
      const signal = new AbortController();
      let readable = false;
      const capacity = start.mock.calls[0]![0].waitForOutputCapacity(signal.signal).then(() => { readable = true; });
      await Promise.resolve();
      expect(readable).toBe(false);
      signal.abort();
      await capacity;
      const closing = p.shutdown();
      await vi.waitFor(() => expect(fake.runtime.cancel).toHaveBeenCalledOnce());
      held.resolve();
      await Promise.all([closing, running]);
      const events = submittedRuntimeEvents(host);
      expect(events.filter((event) => event.type === "textDelta").map((event) =>
        event.type === "textDelta" ? event.delta : "")).toEqual([...Array.from({ length: 1_500 }, (_, index) => String(index)), "tail"]);
      expect(events.filter((event) => event.type === "turnComplete")).toMatchObject([{ reason: "end_turn" }]);
      expect(events.at(-1)).toMatchObject({ type: "ended" });
      expect(events.at(-1)).not.toHaveProperty("outcome", "cancelled");
    } finally {
      held.resolve();
      result.resolve({ stopReason: "end_turn" });
      await running;
    }
  });

  it("resumes through session/load when resumeFrom carries an ACP session id", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    createProvider(host);

    await provider!.sendTurn(turn({ resumeFrom: "saved-acp-session" }));

    expect(fake.runtime.openSession).toHaveBeenCalledWith(
      expect.objectContaining({ resumeFrom: "saved-acp-session" }),
    );
    expect(fake.connection.loadSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "saved-acp-session" }),
    );
    expect(fake.connection.newSession).not.toHaveBeenCalled();
  });

  it("fails a required resume of an unrecoverable session instead of opening a fresh one", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    vi.mocked(fake.runtime.openSession).mockRejectedValue(new SessionRecoveryFailedError());
    starts.push(mockAcpStart([fake]));
    createProvider(host);

    await expect(provider!.sendTurn(turn({ resumeFrom: "saved-acp-session", resumeRequired: true }))).rejects.toMatchObject({
      failure: { kind: "fatal", code: "session_resume_unavailable" },
    });
    expect(fake.connection.newSession).not.toHaveBeenCalled();
  });

  it.each([
    { exitCode: 1, signalCode: null },
    { exitCode: null, signalCode: "SIGTERM" },
  ] satisfies Pick<NodeChildProcess.ChildProcess, "exitCode" | "signalCode">[])(
    "replaces an exited process before resuming the next turn: %j",
    async ({ exitCode, signalCode }) => {
      const host = createHost();
      const first = createFakeRuntime("devin-acp-first", 101);
      const replacement = createFakeRuntime("devin-acp-replacement", 102);
      starts.push(mockAcpStart([first, replacement]));
      const p = createProvider(host);
      await p.sendTurn(turn());

      first.child.exitCode = exitCode;
      first.child.signalCode = signalCode;
      first.child.emit("exit", exitCode, signalCode);
      vi.mocked(first.runtime.prompt).mockRejectedValue(new Error("Connection closed"));
      await p.sendTurn(turn({
        turnId: "turn-2",
        turnExecutionId: "execution-2",
        resumeFrom: "devin-acp-first",
      }));

      expect(first.runtime.prompt).toHaveBeenCalledOnce();
      expect(first.runtime.close).toHaveBeenCalledOnce();
      expect(replacement.connection.loadSession).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: "devin-acp-first" }),
      );
      expect(replacement.connection.newSession).not.toHaveBeenCalled();
      expect(replacement.runtime.prompt).toHaveBeenCalledOnce();
      expect(submittedRuntimeEvents(host).some((event) => event.type === "error")).toBe(false);
    },
  );

  it("applies model and native mode through session/set_config_option, restoring the prior mode after plan", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    createProvider(host);

    await provider!.sendTurn(turn({ providerOptions: { mode: "smart" } }));
    await provider!.sendTurn(turn({ interactionMode: "plan", planTurn: { kind: "planning", planFilePath: null } }));
    await provider!.sendTurn(turn({ providerOptions: { mode: "smart" } }));

    const modeCalls = fake.connection.setSessionConfigOption.mock.calls
      .filter(([args]) => (args as { configId: string }).configId === "mode")
      .map(([args]) => (args as { value: string }).value);
    expect(modeCalls).toEqual(["smart", "plan", "smart"]);

    const modelCalls = fake.connection.setSessionConfigOption.mock.calls
      .filter(([args]) => (args as { configId: string }).configId === "model");
    expect(modelCalls).toHaveLength(1);
  });

  it.each(["questions", "planning", "revise"] as const)("applies plan for a classified %s turn and leaves it on the next build", async (kind) => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    const p = createProvider(host);
    let mode = "normal";
    fake.connection.setSessionConfigOption.mockImplementation(async (input: { configId: string; value: string }) => {
      if (input.configId === "mode") mode = input.value;
      return {};
    });
    vi.mocked(fake.runtime.prompt).mockImplementation(async () => {
      await textChunk(fake, "devin-acp-1", `Reply in ${mode}`);
      return { stopReason: "end_turn", usage: {} };
    });
    await p.sendTurn(turn({ planTurn: { kind, planFilePath: null } }));
    await p.sendTurn(turn({ turnId: "turn-2", turnExecutionId: "execution-2", providerOptions: { mode: "plan" } }));
    expect(submittedRuntimeEvents(host).filter((event) => event.type === "message").map((event) => event.content))
      .toEqual(["Reply in plan", "Reply in normal"]);
  });

  it("restores build mode after an observed native plan switch despite the dedupe cache", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    const p = createProvider(host);
    let mode = "normal";
    fake.connection.setSessionConfigOption.mockImplementation(async (input: { configId: string; value: string }) => {
      if (input.configId === "mode") mode = input.value;
      return {};
    });
    vi.mocked(fake.runtime.prompt).mockImplementation(async () => {
      await textChunk(fake, "devin-acp-1", `Reply in ${mode}`);
      mode = "plan";
      await fake.callbacks.onSessionUpdate?.({ sessionId: "devin-acp-1",
        update: { sessionUpdate: "current_mode_update", currentModeId: "plan" } });
      return { stopReason: "end_turn", usage: {} };
    });
    await p.sendTurn(turn());
    await p.sendTurn(turn({ turnId: "turn-2", turnExecutionId: "execution-2", interactionMode: "plan" }));
    expect(submittedRuntimeEvents(host).filter((event) => event.type === "message").map((event) => event.content))
      .toEqual(["Reply in normal", "Reply in normal"]);
  });

  it("composes the wire model id from the family model and reasoning level", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    createProvider(host);

    await provider!.sendTurn(turn({ model: "swe-2", reasoningLevel: "medium" }));

    const modelCalls = fake.connection.setSessionConfigOption.mock.calls
      .filter(([args]) => (args as { configId: string }).configId === "model")
      .map(([args]) => (args as { value: string }).value);
    expect(modelCalls).toEqual(["swe-2-medium"]);
  });

  it("passes provider-native permission options through and resolves them by optionId", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    const p = createProvider(host);
    const permissionEvents: ApprovalRequestEnvelope[] = [];
    const resolvedEvents: unknown[] = [];
    p.on("approval_request", (request) => permissionEvents.push(request));
    p.on("approval_resolved", (event) => resolvedEvents.push(event));

    vi.mocked(fake.runtime.prompt).mockImplementation(async () => {
      const outcome = await fake.callbacks.onPermissionRequest?.({
        sessionId: "devin-acp-1",
        toolCall: { toolCallId: "tc-perm", title: "Bash", _meta: { "cognition.ai/editableCommand": "rm -rf build" } },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "allow_always_global", name: "Always allow in all projects", kind: "allow_always" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      } as AcpPermissionRequest);
      expect(outcome).toEqual({ outcome: { outcome: "selected", optionId: "reject_once" } });
      return { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } };
    });

    const sending = p.sendTurn(turn());
    await vi.waitFor(() => expect(permissionEvents).toHaveLength(1));
    const request = permissionEvents[0];
    if (!request) throw new Error("Expected a pending approval");
    const body = ApprovalRequestBodySchema().parse(request.body);
    expect(body.choices).toEqual([
      { id: "allow_once", label: "Allow once", intent: "allow_once" },
      { id: "reject_once", label: "Reject", intent: "deny" },
    ]);
    expect(body.subject).toEqual({ kind: "command", command: "rm -rf build" });
    expect(body.toolCallId).toBe("tc-perm");

    expect(await p.resolveApproval(request.requestId, { choiceId: "reject_once" })).toEqual({ status: "resolved" });
    await sending;
    expect(resolvedEvents).toEqual([{ requestId: request.requestId, threadId: request.threadId, outcome: { status: "denied", choiceLabel: "Reject" } }]);
  });

  it.each(["connection", "session"])("does not acknowledge an approval on a closed %s", async (closed) => {
    const fake = createFakeRuntime("devin-acp-1", 101);
    const controller = new AbortController();
    Object.defineProperty(fake.connection, "signal", { value: controller.signal });
    starts.push(mockAcpStart([fake]));
    const p = createProvider(createHost());
    await p.sendTurn(turn());
    const resolved = vi.fn();
    p.on("approval_resolved", resolved);
    const native = fake.callbacks.onPermissionRequest!({ sessionId: "devin-acp-1",
      toolCall: { toolCallId: "closed", title: "Bash" },
      options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }] });
    const answered = vi.fn();
    void native.then(answered);
    const [request] = p.listPendingApprovals();
    if (!request) throw new Error("Expected a pending approval");
    if (closed === "connection") controller.abort();
    else fake.child.exitCode = 0;
    expect(await p.resolveApproval(request.requestId, { choiceId: "allow_once" })).toMatchObject({ status: "failed" });
    expect(answered.mock.calls).toEqual([]);
    expect(resolved.mock.calls).toEqual([]);
    expect(p.listPendingApprovals()).toEqual([request]);
    await p.stopSession("mcode-thread-1");
  });

  it("uses a fallback for an empty title and reports synthetic denial as denied", async () => {
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    const p = createProvider(createHost());
    await p.sendTurn(turn());
    const resolved = vi.fn();
    p.on("approval_resolved", resolved);
    const native = fake.callbacks.onPermissionRequest!({ sessionId: "devin-acp-1",
      toolCall: { toolCallId: "empty", title: "" },
      options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }] });
    const [request] = p.listPendingApprovals();
    if (!request) throw new Error("Expected a pending approval");
    expect(ApprovalRequestBodySchema().parse(request.body).subject).toEqual({ kind: "tool", toolName: "Tool", preview: "{}" });
    expect(await p.resolveApproval(request.requestId, { choiceId: "mcode-deny" })).toEqual({ status: "resolved" });
    await expect(native).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    expect(resolved.mock.calls).toEqual([[{ requestId: request.requestId, threadId: request.threadId, outcome: { status: "denied", choiceLabel: "Deny" } }]]);
  });

  it("emits an entire oversized command for server validation", async () => {
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    const p = createProvider(createHost());
    await p.sendTurn(turn());
    const emitted = vi.fn();
    p.on("approval_request", emitted);
    const native = fake.callbacks.onPermissionRequest!({ sessionId: "devin-acp-1",
      toolCall: { toolCallId: "large", title: "Bash", _meta: { "cognition.ai/editableCommand": "x".repeat(70_000) } },
      options: [{ optionId: "reject_once", name: "Reject", kind: "reject_once" }] });
    const [request] = p.listPendingApprovals();
    if (!request) throw new Error("Expected a pending approval");
    expect(request.body).toMatchObject({ subject: { kind: "command", command: "x".repeat(70_000) } });
    expect(emitted.mock.calls).toEqual([[request]]);
    expect(await p.resolveApproval(request.requestId, { autoDeny: "too_large" })).toEqual({ status: "resolved" });
    await expect(native).resolves.toEqual({ outcome: { outcome: "selected", optionId: "reject_once" } });
  });

  it("auto-allows permission requests while bypass mode is active", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    const p = createProvider(host);
    const permissionEvents: ApprovalRequestEnvelope[] = [];
    p.on("approval_request", (request) => permissionEvents.push(request));

    vi.mocked(fake.runtime.prompt).mockImplementation(async () => {
      const outcome = await fake.callbacks.onPermissionRequest?.({
        sessionId: "devin-acp-1",
        toolCall: { toolCallId: "tc-perm" },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      } as AcpPermissionRequest);
      expect(outcome).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });
      return { stopReason: "end_turn", usage: {} };
    });

    await p.sendTurn(turn({ providerOptions: { mode: "bypass" } }));
    expect(permissionEvents).toEqual([]);
  });

  it("scopes ACP file reads and writes to the session worktree", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    const p = createProvider(host);
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "devin-acp-"));

    vi.mocked(fake.runtime.prompt).mockImplementation(async () => {
      await expect(fake.callbacks.readTextFile?.("../escape.txt")).rejects.toThrow("outside workspace");
      await expect(
        fake.callbacks.writeTextFile?.("../escape.txt", "nope"),
      ).rejects.toThrow("outside workspace");
      await fake.callbacks.writeTextFile?.("nested/inside.txt", "inside");
      const read = await fake.callbacks.readTextFile?.("nested/inside.txt");
      const content = typeof read === "string" ? read : read?.content;
      expect(content).toBe("inside");
      return { stopReason: "end_turn", usage: {} };
    });

    await p.sendTurn(turn({ cwd: root }));
    expect(NodeFS.readFileSync(NodePath.join(root, "nested", "inside.txt"), "utf-8")).toBe("inside");
    expect(NodeFS.existsSync(NodePath.join(root, "..", "escape.txt"))).toBe(false);
    NodeFS.rmSync(root, { recursive: true, force: true });
  });

  it("forwards usage_update cost onto the turn's costUsd", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    createProvider(host);

    vi.mocked(fake.runtime.prompt).mockImplementation(async () => {
      await fake.callbacks.onSessionUpdate?.({
        sessionId: "devin-acp-1",
        update: {
          sessionUpdate: "usage_update",
          used: 1_000,
          size: 200_000,
          cost: { amount: 0.42, currency: "USD" },
        },
      });
      return { stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 5 } };
    });

    await provider!.sendTurn(turn());

    expect(submittedRuntimeEvents(host)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "turnComplete", costUsd: 0.42 }),
    ]));
  });

  it("reports the mode select advertised by the probe session", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    createProvider(host);
    fake.connection.newSession.mockResolvedValue({
      sessionId: "devin-acp-1",
      configOptions: [
        {
          id: "model",
          type: "select",
          options: [{ value: "swe-2-high", name: "SWE-2 High" }],
        },
        {
          id: "mode",
          type: "select",
          options: [
            { value: "normal", name: "Normal" },
            { value: "bypass", name: "Bypass" },
          ],
        },
      ],
    });

    expect(await provider!.listModes()).toEqual(["normal", "bypass"]);
  });

  it("reports null modes without a probe when the devin binary is absent", async () => {
    const host = createHost();
    whichMock.mockResolvedValue(null);
    starts.push(vi.spyOn(AcpSessionRuntime, "start"));
    const p = createProvider(host);

    expect(await p.listModes()).toBeNull();
  });

  it("serves the static model catalog without spawning when the devin binary is absent", async () => {
    const host = createHost();
    whichMock.mockResolvedValue(null);
    const startSpy = vi.spyOn(AcpSessionRuntime, "start");
    starts.push(startSpy);
    const p = createProvider(host);

    const models = await p.listModels();

    expect(startSpy).not.toHaveBeenCalled();
    expect(models.map((model) => model.id)).toContain("swe-2");
  });

  it("fails the turn without spawning when the devin binary is absent", async () => {
    const host = createHost();
    whichMock.mockResolvedValue(null);
    const startSpy = vi.spyOn(AcpSessionRuntime, "start");
    starts.push(startSpy);
    const p = createProvider(host);

    await expect(p.sendTurn(turn())).rejects.toThrow("Devin CLI not found");
    expect(startSpy).not.toHaveBeenCalled();
  });

  it("skips access modes the session did not advertise while still applying plan", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    const p = createProvider(host);

    vi.mocked(fake.runtime.prompt).mockImplementation(async () => {
      await fake.callbacks.onSessionUpdate?.({
        sessionId: "devin-acp-1",
        update: {
          sessionUpdate: "config_option_update",
          configOptions: [
            {
              id: "mode",
              type: "select",
              options: [
                { value: "normal", name: "Normal" },
                { value: "bypass", name: "Bypass" },
              ],
            },
          ],
        },
      });
      return { stopReason: "end_turn", usage: {} };
    });

    await p.sendTurn(turn());
    await p.sendTurn(turn({ providerOptions: { mode: "smart" } }));
    await p.sendTurn(turn({ interactionMode: "plan", planTurn: { kind: "planning", planFilePath: null } }));

    const modeCalls = fake.connection.setSessionConfigOption.mock.calls
      .filter(([args]) => (args as { configId: string }).configId === "mode")
      .map(([args]) => (args as { value: string }).value);
    expect(modeCalls).toEqual(["normal", "plan"]);
  });

  it("tracks switch_bypass so later prompts in the session auto-allow and the mode is not re-applied", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    const p = createProvider(host);
    const permissionEvents: { requestId: string }[] = [];
    p.on("approval_request", (request) => permissionEvents.push(request));

    let call = 0;
    vi.mocked(fake.runtime.prompt).mockImplementation(async () => {
      call += 1;
      const outcome = await fake.callbacks.onPermissionRequest?.({
        sessionId: "devin-acp-1",
        toolCall: { toolCallId: `tc-${call}` },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "switch_bypass", name: "Switch to Bypass", kind: "allow_always" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      } as AcpPermissionRequest);
      if (call === 1) {
        expect(outcome).toEqual({ outcome: { outcome: "selected", optionId: "switch_bypass" } });
      } else {
        // bypass is active session-side: no card, straight to the allow option.
        expect(outcome).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });
      }
      return { stopReason: "end_turn", usage: {} };
    });

    const first = p.sendTurn(turn());
    await vi.waitFor(() => expect(permissionEvents).toHaveLength(1));
    expect(await p.resolveApproval(permissionEvents[0].requestId, { choiceId: "switch_bypass" })).toEqual({ status: "resolved" });
    await first;
    expect(submittedRuntimeEvents(host).filter((event) => event.type === "approvalDecided").map((event) => event.outcome))
      .toEqual([{ status: "allowed", intent: "provider", choiceLabel: "Switch to Bypass" }]);
    await p.sendTurn(turn({ providerOptions: { mode: "bypass" } }));

    expect(permissionEvents).toHaveLength(1);
    const modeCalls = fake.connection.setSessionConfigOption.mock.calls
      .filter(([args]) => (args as { configId: string }).configId === "mode")
      .map(([args]) => (args as { value: string }).value);
    expect(modeCalls).toEqual(["normal"]);
  });

  it.each([false, true])("cancels pending requests on stop with their original cause (failed deny: %s)", async (failedDeny) => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    const p = createProvider(host);
    const permissionEvents: { requestId: string }[] = [];
    p.on("approval_request", (request) => permissionEvents.push(request));

    vi.mocked(fake.runtime.prompt).mockImplementation(async () => {
      const outcome = await fake.callbacks.onPermissionRequest?.({
        sessionId: "devin-acp-1",
        toolCall: { toolCallId: "tc-perm" },
        options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
      } as AcpPermissionRequest);
      expect(outcome).toEqual({ outcome: { outcome: "cancelled" } });
      return { stopReason: "end_turn", usage: {} };
    });

    const sending = p.sendTurn(turn());
    await vi.waitFor(() => expect(permissionEvents).toHaveLength(1));
    expect(await p.resolveApproval("unknown-id", { choiceId: "allow_once" })).toEqual({ status: "not_pending" });
    if (failedDeny) {
      fake.child.exitCode = 0;
      const pending = permissionEvents[0];
      if (!pending) throw new Error("Missing approval");
      expect(await p.resolveApproval(pending.requestId, { autoDeny: "unreadable" })).toMatchObject({ status: "failed" });
    }
    await p.stopSession("mcode-thread-1");
    await sending;
    expect(fake.runtime.cancel).toHaveBeenCalledOnce();
    expect(submittedRuntimeEvents(host).filter((event) => event.type === "approvalDecided").map((event) => event.outcome))
      .toEqual([{ status: "cancelled", reason: failedDeny ? "unanswerable" : "session_stopped" }]);
  });

  it("auto-continues with a follow-up prompt when the turn hits Devin's request limit", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    createProvider(host);

    vi.mocked(fake.runtime.prompt)
      .mockImplementationOnce(async () => ({ stopReason: "max_turn_requests", usage: {} }))
      .mockImplementationOnce(async () => ({ stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } }));

    await provider!.sendTurn(turn());

    expect(fake.runtime.prompt).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fake.runtime.prompt).mock.calls[1][0]).toEqual({
      prompt: [{ type: "text", text: "continue" }],
    });
    const events = submittedRuntimeEvents(host);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "system", subtype: "devin_auto_continue" }),
      expect.objectContaining({ type: "turnComplete", reason: "end_turn" }),
    ]));
  });

  it("stops auto-continuing at the bound and reports the limit reason", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    createProvider(host);

    vi.mocked(fake.runtime.prompt).mockImplementation(
      async () => ({ stopReason: "max_turn_requests", usage: {} }),
    );

    await provider!.sendTurn(turn());

    // 1 initial prompt + 8 continuations (MAX_AUTO_CONTINUES)
    expect(fake.runtime.prompt).toHaveBeenCalledTimes(9);
    expect(submittedRuntimeEvents(host)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "turnComplete", reason: "max_turn_requests" }),
    ]));
  });

  it("does not auto-continue a refusal", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    createProvider(host);

    vi.mocked(fake.runtime.prompt).mockImplementation(
      async () => ({ stopReason: "refusal", usage: {} }),
    );

    await provider!.sendTurn(turn());

    expect(fake.runtime.prompt).toHaveBeenCalledTimes(1);
    expect(submittedRuntimeEvents(host)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "turnComplete", reason: "refusal" }),
    ]));
  });

  it("marks the turn cancelled when the prompt resolves with the cancelled stop reason", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    createProvider(host);

    vi.mocked(fake.runtime.prompt).mockImplementation(
      async () => ({ stopReason: "cancelled", usage: {} }),
    );

    await provider!.sendTurn(turn());

    expect(submittedRuntimeEvents(host)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "ended", outcome: "cancelled" }),
    ]));
  });

  it("marks the turn cancelled when the prompt rejects after a user stop", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    const p = createProvider(host);

    let rejectPrompt!: (error: unknown) => void;
    vi.mocked(fake.runtime.prompt).mockImplementation(
      async () => await new Promise((_, reject) => { rejectPrompt = reject; }),
    );

    const sending = p.sendTurn(turn());
    await vi.waitFor(() => expect(fake.runtime.prompt).toHaveBeenCalledOnce());
    const stopping = p.stopSession("mcode-thread-1");
    rejectPrompt(new Error("Request cancelled"));
    await Promise.all([sending, stopping]);

    const events = submittedRuntimeEvents(host);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "ended", outcome: "cancelled" }),
    ]));
    expect(events.some((event) => event.type === "error")).toBe(false);
    // A prompt that settles after cancel keeps the session warm; no kill.
    expect(fake.runtime.close).not.toHaveBeenCalled();
  });

  it("publishes the partial reply before the error when a prompt fails", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    const p = createProvider(host);
    vi.mocked(fake.runtime.prompt).mockImplementation(async () => {
      await textChunk(fake, "devin-acp-1", "Partial answer.");
      throw new Error("ACP connection closed");
    });

    await p.sendTurn(turn());

    const settled = submittedRuntimeEvents(host).filter((event) => event.type !== "textDelta");
    expect(settled.slice(-3)).toEqual([
      expect.objectContaining({ type: "message", content: "Partial answer." }),
      expect.objectContaining({ type: "error" }),
      expect.objectContaining({ type: "ended", outcome: "errored" }),
    ]);
  });

  it("kills a wedged child and warms a replacement when cancel is ignored", async () => {
    const host = createHost();
    const stuck = createFakeRuntime("devin-acp-1", 101);
    const warm = createFakeRuntime("devin-acp-2", 102);
    starts.push(mockAcpStart([stuck, warm]));
    const p = createProvider(host, 25);

    let rejectPrompt!: (error: unknown) => void;
    vi.mocked(stuck.runtime.prompt).mockImplementation(
      async () => await new Promise((_, reject) => { rejectPrompt = reject; }),
    );
    // The ACP SDK rejects pending requests when the child dies and the
    // connection drops; emulate that on the fake's close.
    vi.mocked(stuck.runtime.close).mockImplementation(async () => {
      rejectPrompt(new Error("ACP connection closed"));
    });

    const sending = p.sendTurn(turn());
    await vi.waitFor(() => expect(stuck.runtime.prompt).toHaveBeenCalledOnce());
    await p.stopSession("mcode-thread-1");
    await sending;

    expect(stuck.runtime.close).toHaveBeenCalledOnce();
    expect(vi.mocked(host.processes.terminateTree)).toHaveBeenCalledWith(101);
    await vi.waitFor(() => expect(warm.runtime.initialize).toHaveBeenCalledOnce());
    expect(submittedRuntimeEvents(host)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "ended", outcome: "cancelled" }),
    ]));
  });

  it("resumes the Devin session on the warmed process after a forced kill", async () => {
    const host = createHost();
    const stuck = createFakeRuntime("devin-acp-1", 101);
    const warm = createFakeRuntime("devin-acp-2", 102);
    starts.push(mockAcpStart([stuck, warm]));
    const p = createProvider(host, 25);

    let rejectPrompt!: (error: unknown) => void;
    vi.mocked(stuck.runtime.prompt).mockImplementation(
      async () => await new Promise((_, reject) => { rejectPrompt = reject; }),
    );
    vi.mocked(stuck.runtime.close).mockImplementation(async () => {
      rejectPrompt(new Error("ACP connection closed"));
    });

    const sending = p.sendTurn(turn());
    await vi.waitFor(() => expect(stuck.runtime.prompt).toHaveBeenCalledOnce());
    await p.stopSession("mcode-thread-1");
    await sending;
    await vi.waitFor(() => expect(warm.runtime.initialize).toHaveBeenCalledOnce());

    await p.sendTurn(turn({
      turnId: "turn-2",
      turnExecutionId: "execution-2",
      resumeFrom: "devin-acp-1",
    }));

    // The warm entry was reused (a third spawn would throw in mockAcpStart)
    // and the thread's persisted cursor reloads the same Devin session.
    expect(warm.connection.loadSession).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "devin-acp-1" }),
    );
    expect(warm.runtime.prompt).toHaveBeenCalledOnce();
  });

  it("reuses the warm session for a follow-up sent during a healthy cancel drain", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    const p = createProvider(host, 10_000, 1_000);

    let resolvePrompt!: (response: { stopReason: string }) => void;
    vi.mocked(fake.runtime.prompt)
      .mockImplementationOnce(async () => await new Promise((resolve) => { resolvePrompt = resolve; }))
      .mockImplementation(async () => ({ stopReason: "end_turn", usage: {} }));

    const sending = p.sendTurn(turn());
    await vi.waitFor(() => expect(fake.runtime.prompt).toHaveBeenCalledOnce());
    const stopping = p.stopSession("mcode-thread-1");
    const followUp = p.sendTurn(turn({ turnId: "turn-2", turnExecutionId: "execution-2" }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    // The follow-up is held behind the in-flight turn's drain, not sent yet.
    expect(fake.runtime.prompt).toHaveBeenCalledTimes(1);
    resolvePrompt({ stopReason: "cancelled" });
    await Promise.all([sending, stopping, followUp]);

    // No respawn happened (mockAcpStart would throw) — the same runtime ran both prompts.
    expect(fake.runtime.prompt).toHaveBeenCalledTimes(2);
    expect(fake.runtime.close).not.toHaveBeenCalled();
  });

  it("kills and respawns for a follow-up that outlives a wedged cancel drain", async () => {
    const host = createHost();
    const stuck = createFakeRuntime("devin-acp-1", 101);
    const replacement = createFakeRuntime("devin-acp-2", 102);
    starts.push(mockAcpStart([stuck, replacement]));
    const p = createProvider(host, 10_000, 25);

    let rejectPrompt!: (error: unknown) => void;
    vi.mocked(stuck.runtime.prompt).mockImplementation(
      async () => await new Promise((_, reject) => { rejectPrompt = reject; }),
    );
    vi.mocked(stuck.runtime.close).mockImplementation(async () => {
      rejectPrompt(new Error("ACP connection closed"));
    });

    const sending = p.sendTurn(turn());
    await vi.waitFor(() => expect(stuck.runtime.prompt).toHaveBeenCalledOnce());
    const stopping = p.stopSession("mcode-thread-1");
    await p.sendTurn(turn({ turnId: "turn-2", turnExecutionId: "execution-2" }));
    await Promise.all([sending, stopping]);

    // The gate killed the wedged child early and the follow-up ran on a respawn.
    expect(stuck.runtime.close).toHaveBeenCalledOnce();
    expect(vi.mocked(host.processes.terminateTree)).toHaveBeenCalledWith(101);
    await vi.waitFor(() => expect(replacement.runtime.prompt).toHaveBeenCalledOnce());
  });

  it("prefers the agent_stopped cause when it is more specific than the stop reason", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    createProvider(host);

    vi.mocked(fake.runtime.prompt).mockImplementation(async () => {
      await fake.callbacks.onExtensionNotification?.("_cognition.ai/agent_stopped", {
        cause: "quota_exhausted",
        stats: {},
      });
      return { stopReason: "end_turn", usage: {} };
    });

    await provider!.sendTurn(turn());

    const events = submittedRuntimeEvents(host);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "error",
        failure: { kind: "usage_limit", code: "quota_exhausted" },
      }),
      expect.objectContaining({ type: "ended", outcome: "errored" }),
    ]));
    expect(events.some((event) => event.type === "turnComplete")).toBe(false);
  });

  it.each([
    ["auth_required", { kind: "auth", code: "auth_required" }],
    ["content_filter", { kind: "fatal", code: "content_filter" }],
  ])("ends the turn errored when Devin stops with %s", async (cause, failure) => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    createProvider(host);

    vi.mocked(fake.runtime.prompt).mockImplementation(async () => {
      await textChunk(fake, "devin-acp-1", "partial answer");
      await fake.callbacks.onExtensionNotification?.("_cognition.ai/agent_stopped", { cause });
      return { stopReason: "end_turn", usage: {} };
    });

    await provider!.sendTurn(turn());

    const events = submittedRuntimeEvents(host);
    expect(events.filter((event) => ["message", "error", "turnComplete", "ended"].includes(String(event.type))))
      .toEqual([
        expect.objectContaining({ type: "message", content: "partial answer" }),
        expect.objectContaining({ type: "error", failure }),
        expect.objectContaining({ type: "ended", outcome: "errored" }),
      ]);
  });

  it("classifies an ACP authentication rejection of the prompt as auth", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    createProvider(host);

    vi.mocked(fake.runtime.prompt).mockRejectedValue(new RequestError(-32000, "Authentication required"));

    await provider!.sendTurn(turn());

    expect(submittedRuntimeEvents(host)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "error",
        error: "Authentication required",
        failure: { kind: "auth", code: "-32000" },
      }),
      expect.objectContaining({ type: "ended", outcome: "errored" }),
    ]));
  });

  it("rejects the turn with an auth failure when Devin credentials are missing", async () => {
    const emptyHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "devin-no-creds-"));
    const host = createHost();
    vi.mocked(host.environment.snapshot).mockReturnValue({ HOME: emptyHome, XDG_DATA_HOME: emptyHome });
    starts.push(mockAcpStart([createFakeRuntime("devin-acp-1", 101)]));
    const p = createProvider(host);

    try {
      const sending = p.sendTurn(turn());
      await expect(sending).rejects.toBeInstanceOf(ProviderTurnError);
      await expect(sending).rejects.toMatchObject({
        failure: { kind: "auth", code: "missing_credentials" },
      });
    } finally {
      NodeFS.rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  it("rejects the turn with an auth failure when Devin refuses the API key", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    // Captured from devin acp when authenticate received an invalid key.
    const rejection = new RequestError(
      -32603,
      "Authentication failed: Failed to fetch team settings: Authentication required: invalid api key (trace ID: 15a67831bf3aa23eea37e22c8df04503)",
    );
    vi.mocked(fake.connection.authenticate).mockRejectedValue(rejection);
    starts.push(mockAcpStart([fake]));
    createProvider(host);

    await expect(provider!.sendTurn(turn())).rejects.toMatchObject({
      message: rejection.message,
      failure: { kind: "auth", code: "-32603" },
    });
    expect(fake.runtime.prompt).not.toHaveBeenCalled();
  });

  it("auto-continues when agent_stopped reports output_truncated", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    createProvider(host);

    let call = 0;
    vi.mocked(fake.runtime.prompt).mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        await fake.callbacks.onExtensionNotification?.("_cognition.ai/agent_stopped", {
          cause: "output_truncated",
        });
      }
      return { stopReason: "end_turn", usage: {} };
    });

    await provider!.sendTurn(turn());

    expect(fake.runtime.prompt).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fake.runtime.prompt).mock.calls[1][0]).toEqual({
      prompt: [{ type: "text", text: "continue" }],
    });
  });

  it("absorbs session/load replay without republishing it as turn output", async () => {
    const host = createHost();
    const fake = createFakeRuntime("devin-acp-1", 101);
    starts.push(mockAcpStart([fake]));
    createProvider(host);

    fake.connection.loadSession.mockImplementation(async ({ sessionId }: { sessionId: string }) => {
      await fake.callbacks.onSessionUpdate?.({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "historical reply" },
        },
      });
      return { sessionId };
    });
    vi.mocked(fake.runtime.prompt).mockImplementation(async () => {
      await textChunk(fake, "saved-acp-session", "live reply");
      return { stopReason: "end_turn", usage: {} };
    });

    await provider!.sendTurn(turn({ resumeFrom: "saved-acp-session" }));

    const events = submittedRuntimeEvents(host);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "textDelta", delta: "live reply" }),
    ]));
    expect(events.some((event) => event.type === "textDelta" && event.delta === "historical reply")).toBe(false);
    expect(events.some((event) => event.type === "message" && event.content === "historical reply")).toBe(false);
  });
});
import { ApprovalRequestBodySchema, type ApprovalRequestEnvelope } from "@mcode/contracts/models/approval";
