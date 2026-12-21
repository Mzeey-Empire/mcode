import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CreateAndSendInput, SendMessageInput } from "@mcode/contracts/ws/methods";
import { useSettingsStore } from "@/stores/settingsStore";
import { createWsTransport } from "../ws-transport";

class MockWebSocket {
  static readonly OPEN = 1;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  readyState = 0;
  readonly sent: string[] = [];

  close(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: "" });
  }

  send(data: string): void {
    this.sent.push(data);
    const request = parseRequest(data);
    if (request.method === "app.version") this.respond(request.id, "test");
  }

  simulateOpen(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  respond(id: string, result: unknown): void {
    this.onmessage?.({ data: JSON.stringify({ id, result }) });
  }
}

let mockWs: MockWebSocket;

function parseRequest(raw: string) {
  const value: unknown = JSON.parse(raw);
  if (value === null || typeof value !== "object" || !("id" in value) || typeof value.id !== "string"
    || !("method" in value) || typeof value.method !== "string" || !("params" in value)) throw new Error("invalid RPC request");
  return { id: value.id, method: value.method, params: value.params };
}

beforeEach(() => {
  useSettingsStore.setState({ loaded: false });
  vi.stubGlobal(
    "WebSocket",
    new Proxy(MockWebSocket, {
      construct(Target) {
        mockWs = new Target();
        return mockWs;
      },
    }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Fakes only timeouts so tests can skip the reconnect backoff without freezing `Date`. */
function fakeReconnectTimers() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
}

/** Elapses the transport's minimum reconnect delay. */
async function elapseReconnectDelay() {
  await vi.advanceTimersByTimeAsync(1_000);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe("agent command transport", () => {
  it.each([false, true])("retries only saving work for the exact thread, retried=%s", async (retried) => {
    const transport = createWsTransport("ws://localhost:1234");
    mockWs.simulateOpen();
    const response = transport.retrySave("thread-with-failed-save");
    await vi.waitFor(() => expect(mockWs.sent.some((row) => parseRequest(row).method === "agent.retrySave")).toBe(true));
    const requests = mockWs.sent.map(parseRequest);
    const request = requests.find((candidate) => candidate.method === "agent.retrySave");
    if (!request) throw new Error("missing retry-save request");
    expect(request.params).toEqual({ threadId: "thread-with-failed-save" });
    expect(requests.filter((candidate) => candidate.method === "agent.retrySave")).toHaveLength(1);
    expect(requests.map((candidate) => candidate.method)).not.toContain("agent.send");
    expect(requests.map((candidate) => candidate.method)).not.toContain("turn.retry");
    mockWs.respond(request.id, { retried });
    await expect(response).resolves.toEqual({ retried });
    transport.close();
  });

  it("requests settled diffs after reconnect and admits Live only after a fresh push for that thread", async () => {
    fakeReconnectTimers();
    const transport = createWsTransport("ws://localhost:1234");
    mockWs.simulateOpen();
    async function expectLiveAdmission(threadId: string, includeLive: boolean) {
      const before = mockWs.sent.length;
      const result = transport.getTurnDiffComparison(threadId);
      await vi.waitFor(() => expect(mockWs.sent.slice(before).some((row) => JSON.parse(row).method === "turnDiff.getComparison")).toBe(true));
      const request = mockWs.sent.slice(before).map((row) => JSON.parse(row) as { id: string; method: string; params: unknown })
        .find((row) => row.method === "turnDiff.getComparison");
      expect(request?.params).toEqual({ threadId, includeLive });
      mockWs.respond(request!.id, null);
      await expect(result).resolves.toBeNull();
    }
    await expectLiveAdmission("thread-1", false);
    mockWs.onmessage?.({ data: JSON.stringify({ type: "push", channel: "turn.diffChanged", data: { threadId: "thread-1" } }) });
    await expectLiveAdmission("thread-1", true);
    await expectLiveAdmission("thread-2", false);
    const previous = mockWs;
    previous.close();
    await elapseReconnectDelay();
    expect(mockWs).not.toBe(previous);
    mockWs.simulateOpen();
    await expectLiveAdmission("thread-1", false);
    mockWs.onmessage?.({ data: JSON.stringify({ type: "push", channel: "turn.diffChanged", data: { threadId: "thread-1" } }) });
    await expectLiveAdmission("thread-1", true);
    transport.close();
  });

  it("sends bounded Project Action stop and restart commands through their typed RPC methods", async () => {
    const transport = createWsTransport("ws://localhost:1234");
    mockWs.simulateOpen();

    const stopPending = transport.stopWorkspaceAction("thread-1", "build");
    const restartPending = transport.restartWorkspaceAction("thread-1", "build");
    await vi.waitFor(() => {
      const methods = mockWs.sent.map((row) => (JSON.parse(row) as { method: string }).method);
      expect(methods).toContain("workspace.environment.action.stop");
      expect(methods).toContain("workspace.environment.action.restart");
    });
    const requests = mockWs.sent.map((row) => JSON.parse(row) as { id: string; method: string; params: unknown });
    const stopRequest = requests.find((request) => request.method === "workspace.environment.action.stop");
    const restartRequest = requests.find((request) => request.method === "workspace.environment.action.restart");

    expect(stopRequest?.params).toEqual({ threadId: "thread-1", actionId: "build" });
    expect(restartRequest?.params).toEqual({ threadId: "thread-1", actionId: "build" });
    mockWs.respond(stopRequest!.id, { run: null });
    mockWs.respond(restartRequest!.id, { runId: "run-2" });
    await expect(stopPending).resolves.toBeNull();
    await expect(restartPending).resolves.toMatchObject({ runId: "run-2" });
    transport.close();
  });

  it("sends completed-thread cleanup count and retry commands", async () => {
    const transport = createWsTransport("ws://localhost:1234");
    mockWs.simulateOpen();

    const countPending = transport.countBlockedThreadCleanupCandidates();
    await vi.waitFor(() => {
      expect(mockWs.sent.some((row) => JSON.parse(row).method === "thread.cleanupBlockedCount")).toBe(true);
    });
    const countRequest = mockWs.sent
      .map((row) => JSON.parse(row) as { id: string; method: string; params: unknown })
      .find((row) => row.method === "thread.cleanupBlockedCount");
    expect(countRequest?.params).toEqual({});
    mockWs.respond(countRequest!.id, { count: 2 });
    await expect(countPending).resolves.toEqual({ count: 2 });

    const retryPending = transport.retryThreadCleanup("thread-1");
    await vi.waitFor(() => {
      expect(mockWs.sent.some((row) => JSON.parse(row).method === "thread.retryCleanup")).toBe(true);
    });
    const retryRequest = mockWs.sent
      .map((row) => JSON.parse(row) as { id: string; method: string; params: unknown })
      .find((row) => row.method === "thread.retryCleanup");
    expect(retryRequest?.params).toEqual({ threadId: "thread-1" });
    mockWs.respond(retryRequest!.id, { id: "thread-1" });
    await expect(retryPending).resolves.toEqual({ id: "thread-1" });
    transport.close();
  });

  it("sends provider catalog context through the typed RPC method", async () => {
    const transport = createWsTransport("ws://localhost:1234");
    mockWs.simulateOpen();
    const requestParams = {
      providerId: "codex" as const,
      workspaceId: "workspace-1",
      threadId: "thread-1",
    };

    const pending = transport.getProviderCatalog(requestParams);
    await vi.waitFor(() => {
      expect(mockWs.sent.some((row) => JSON.parse(row).method === "provider.catalog")).toBe(true);
    });
    const request = mockWs.sent
      .map((row) => JSON.parse(row) as { id: string; method: string; params: unknown })
      .find((row) => row.method === "provider.catalog");

    expect(request?.params).toEqual(requestParams);
    const snapshot = {
      providerId: "codex",
      context: { scope: "workspace", workspaceId: "workspace-1", threadId: "thread-1" },
      freshness: { status: "fresh", fetchedAt: "2026-07-20T12:00:00.000Z" },
      diagnostics: [],
      entries: [],
      selectableAgents: [],
    };
    mockWs.respond(request!.id, snapshot);
    await expect(pending).resolves.toEqual(snapshot);
    transport.close();
  });

  it("sends the typed existing-thread command without changing its RPC fields", async () => {
    const transport = createWsTransport("ws://localhost:1234");
    mockWs.simulateOpen();

    const command = {
      threadId: "thread-1",
      content: "Inspect this change",
      displayContent: "Inspect this change",
      model: "gpt-5",
      permissionMode: "full",
      reasoningLevel: "high",
      provider: "codex",
      interactionMode: "build",
      thinking: false,
      fastMode: true,
      replyToMessageId: "6b2cf031-4c42-4fe4-8dc0-938756cd31dd",
      quotedText: "Original request",
      mentions: [],
    } satisfies SendMessageInput;

    const pending = transport.sendMessage(command);
    await vi.waitFor(() => {
      expect(mockWs.sent.some((row) => JSON.parse(row).method === "agent.send")).toBe(true);
    });
    const request = mockWs.sent
      .map((row) => JSON.parse(row) as { id: string; method: string; params: unknown })
      .find((row) => row.method === "agent.send");

    expect(request?.params).toEqual(command);
    mockWs.respond(request!.id, null);
    await pending;
    transport.close();
  });

  it("preserves omission of empty reply metadata", async () => {
    const transport = createWsTransport("ws://localhost:1234");
    mockWs.simulateOpen();

    const pending = transport.sendMessage({
      threadId: "thread-1",
      content: "Continue",
      replyToMessageId: "",
      quotedText: "",
    });
    await vi.waitFor(() => {
      expect(mockWs.sent.some((row) => JSON.parse(row).method === "agent.send")).toBe(true);
    });
    const request = mockWs.sent
      .map((row) => JSON.parse(row) as { id: string; method: string; params: unknown })
      .find((row) => row.method === "agent.send");

    expect(request?.params).toEqual({ threadId: "thread-1", content: "Continue" });
    mockWs.respond(request!.id, null);
    await pending;
    transport.close();
  });

  it.each([true, false])("confirms a timed-out send by its exact message id, admitted=%s", async (admitted) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const transport = createWsTransport("ws://localhost:1234");
    mockWs.simulateOpen();
    const messageId = "00000000-0000-4000-8000-000000000078";
    const pending = transport.sendMessage({ threadId: "thread-1", messageId, content: "Send once" });
    const outcome = pending.then(() => "sent", (error: unknown) => error);

    await vi.advanceTimersByTimeAsync(20_000);
    const confirmation = mockWs.sent.map(parseRequest).find((request) => request.method === "agent.confirmMessage");
    expect(confirmation?.params).toEqual({ threadId: "thread-1", messageId });
    if (!confirmation) throw new Error("missing message confirmation");
    mockWs.respond(confirmation.id, { admitted });

    if (admitted) expect(await outcome).toBe("sent");
    else expect(await outcome).toMatchObject({ name: "RpcTimeoutError", method: "agent.send" });
    expect(mockWs.sent.map(parseRequest).filter((request) => request.method === "agent.send")).toHaveLength(1);
    transport.close();
  });

  it.each([true, false])("settles a lost acknowledgement without admitting twice, confirmation arrives=%s", async (confirmationArrives) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const admission = deferred();
    const confirmationDelivery = deferred();
    const admittedCommands: unknown[] = [];
    vi.spyOn(MockWebSocket.prototype, "send").mockImplementation(function (this: MockWebSocket, data) {
      this.sent.push(data);
      const request = parseRequest(data);
      if (request.method === "agent.send") {
        admittedCommands.push(request.params);
        admission.resolve();
      }
      if (request.method === "agent.confirmMessage") {
        void confirmationDelivery.promise.then(() => {
          const admitted = admittedCommands.some((command) => (
            command !== null && typeof command === "object"
            && "threadId" in command && command.threadId === "thread-1"
            && "messageId" in command && command.messageId === messageId
          ));
          this.respond(request.id, { admitted });
        });
      }
    });
    const transport = createWsTransport("ws://localhost:1234");
    mockWs.simulateOpen();
    const messageId = "00000000-0000-4000-8000-000000000079";
    const pending = transport.sendMessage({ threadId: "thread-1", messageId, content: "Send once" });
    const outcome = pending.then(() => "sent", (error: unknown) => error);
    const settled = vi.fn();
    void outcome.then(settled);
    await admission.promise;
    const firstSocket = mockWs;

    firstSocket.close();
    await elapseReconnectDelay();
    mockWs.simulateOpen();
    await vi.advanceTimersByTimeAsync(0);
    const confirmation = mockWs.sent.map(parseRequest).find((request) => request.method === "agent.confirmMessage");
    expect(confirmation?.params).toEqual({ threadId: "thread-1", messageId });
    if (!confirmation) throw new Error("missing message confirmation");
    expect(settled).not.toHaveBeenCalled();
    if (confirmationArrives) {
      confirmationDelivery.resolve();
      expect(await outcome).toBe("sent");
    } else {
      await vi.advanceTimersByTimeAsync(118_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await outcome).toMatchObject({ name: "Error" });
    }
    expect(admittedCommands).toEqual([{ threadId: "thread-1", messageId, content: "Send once" }]);
    expect([...firstSocket.sent, ...mockWs.sent].map(parseRequest).filter((request) => request.method === "agent.send")).toHaveLength(1);
    transport.close();
  });

  it("preserves an explicit send refusal without asking whether it was admitted", async () => {
    const transport = createWsTransport("ws://localhost:1234");
    mockWs.simulateOpen();
    const pending = transport.sendMessage({
      threadId: "thread-1", messageId: "00000000-0000-4000-8000-000000000080", content: "Rejected prompt",
    });
    const outcome = expect(pending).rejects.toMatchObject({
      name: "RpcError", code: "TURN_ADMISSION_REJECTED", data: { reason: "busy" },
    });
    await vi.waitFor(() => expect(mockWs.sent.map(parseRequest).some((request) => request.method === "agent.send")).toBe(true));
    const request = mockWs.sent.map(parseRequest).find((candidate) => candidate.method === "agent.send");
    if (!request) throw new Error("missing send request");
    mockWs.onmessage?.({ data: JSON.stringify({
      id: request.id, error: { code: "TURN_ADMISSION_REJECTED", data: { reason: "busy" }, message: "Busy" },
    }) });

    await outcome;
    expect(mockWs.sent.map(parseRequest).filter((candidate) => candidate.method === "agent.confirmMessage")).toHaveLength(0);
    transport.close();
  });

  it("keeps the send failure when its admission cannot be confirmed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const transport = createWsTransport("ws://localhost:1234");
    mockWs.simulateOpen();
    const pending = transport.sendMessage({
      threadId: "thread-1", messageId: "00000000-0000-4000-8000-000000000081", content: "Unconfirmed prompt",
    });
    const outcome = pending.then(() => "sent", (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(20_000);
    const confirmation = mockWs.sent.map(parseRequest).find((request) => request.method === "agent.confirmMessage");
    if (!confirmation) throw new Error("missing message confirmation");
    mockWs.onmessage?.({ data: JSON.stringify({ id: confirmation.id, error: { code: "INTERNAL_ERROR", message: "Unavailable" } }) });

    expect(await outcome).toMatchObject({ name: "RpcTimeoutError", method: "agent.send" });
    transport.close();
  });

  it.each([false, true])("rejects an intentional close without waiting for confirmation, connected=%s", async (connected) => {
    vi.useFakeTimers();
    const transport = createWsTransport("ws://localhost:1234");
    if (connected) mockWs.simulateOpen();
    const pending = transport.sendMessage({
      threadId: "thread-1", messageId: "00000000-0000-4000-8000-000000000082", content: "Closing prompt",
    });
    const rejection = expect(pending).rejects.toBeInstanceOf(Error);
    transport.close();

    await rejection;
    expect(mockWs.sent.map(parseRequest).filter((request) => request.method === "agent.confirmMessage")).toHaveLength(0);
  });

  it("sends the typed new-thread command without changing its RPC fields", async () => {
    const transport = createWsTransport("ws://localhost:1234");
    mockWs.simulateOpen();

    const command = {
      workspaceId: "workspace-1",
      content: "Start in isolation",
      displayContent: "Start in isolation",
      model: "gpt-5",
      permissionMode: "full",
      mode: "worktree",
      branch: "main",
      worktreeBranchMode: "branchless",
      reasoningLevel: "high",
      provider: "codex",
      interactionMode: "build",
      thinking: false,
      fastMode: true,
      mentions: [],
    } satisfies CreateAndSendInput;

    const pending = transport.createAndSendMessage(command);
    await vi.waitFor(() => {
      expect(mockWs.sent.some((row) => JSON.parse(row).method === "agent.createAndSend")).toBe(true);
    });
    const request = mockWs.sent
      .map((row) => JSON.parse(row) as { id: string; method: string; params: unknown })
      .find((row) => row.method === "agent.createAndSend");

    expect(request?.params).toEqual(command);
    mockWs.respond(request!.id, { thread: {}, handoff: null });
    await pending;
    transport.close();
  });

  it("keeps a startup request pending and replays its exact params after socket loss", async () => {
    useSettingsStore.setState({ loaded: true });
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    fakeReconnectTimers();
    const transport = createWsTransport("ws://localhost:1234");
    mockWs.simulateOpen();
    const startupId = "00000000-0000-4000-8000-000000000073";
    const pending = transport.createAndSendMessage({
      workspaceId: "workspace-1",
      content: "Build once",
      model: "gpt-5",
      mode: "worktree",
      branch: "main",
      startupId,
    });
    const settled = vi.fn();
    void pending.then(settled, settled);
    await vi.waitFor(() => expect(mockWs.sent.some((row) => JSON.parse(row).method === "agent.createAndSend")).toBe(true));
    const firstSocket = mockWs;
    const firstRequest = firstSocket.sent.map((row) => JSON.parse(row) as { id: string; method: string; params: Record<string, unknown> })
      .find((row) => row.method === "agent.createAndSend")!;
    expect(firstRequest.params).toMatchObject({ startupId });
    expect(firstRequest.params).not.toHaveProperty("maxBudgetUsd");
    expect(firstRequest.params).not.toHaveProperty("maxTurns");

    // A healthy server request can outlast the offline wait budget.
    now += 121_000;
    firstSocket.close();
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    await elapseReconnectDelay();
    expect(mockWs).not.toBe(firstSocket);
    mockWs.simulateOpen();
    await vi.waitFor(() => expect(mockWs.sent.some((row) => JSON.parse(row).method === "agent.createAndSend")).toBe(true));
    const replay = mockWs.sent.map((row) => JSON.parse(row) as { id: string; method: string; params: Record<string, unknown> })
      .find((row) => row.method === "agent.createAndSend")!;
    expect(replay.params).toEqual(firstRequest.params);
    expect(replay.id).not.toBe(firstRequest.id);
    mockWs.respond(replay.id, { thread: {}, handoff: null });
    await expect(pending).resolves.toBeDefined();
    expect(settled).toHaveBeenCalledOnce();
    transport.close();
  });

  it("sends an offline startup after its initial socket fails and reconnects", async () => {
    fakeReconnectTimers();
    const transport = createWsTransport("ws://localhost:1234");
    const pending = transport.createAndSendMessage({
      workspaceId: "workspace-1", content: "Build once", model: "gpt-5", mode: "direct", branch: "main",
      startupId: "00000000-0000-4000-8000-000000000075",
    });
    const initialSocket = mockWs;
    expect(initialSocket.sent).toHaveLength(0);
    initialSocket.close();
    await elapseReconnectDelay();
    expect(mockWs).not.toBe(initialSocket);
    mockWs.simulateOpen();
    await vi.waitFor(() => expect(mockWs.sent.some((row) => JSON.parse(row).method === "agent.createAndSend")).toBe(true));
    const request = mockWs.sent.map((row) => JSON.parse(row) as { id: string; method: string; params: { startupId: string } })
      .find((row) => row.method === "agent.createAndSend")!;
    expect(request.params.startupId).toBe("00000000-0000-4000-8000-000000000075");
    mockWs.respond(request.id, { thread: {}, handoff: null });
    await expect(pending).resolves.toBeDefined();
    transport.close();
  });

  it("bounds a startup submitted while the socket remains offline", async () => {
    const transport = createWsTransport("ws://localhost:1234");
    vi.useFakeTimers();
    try {
      const pending = transport.createAndSendMessage({
        workspaceId: "workspace-1", content: "Build once", model: "gpt-5", mode: "direct", branch: "main",
        startupId: "00000000-0000-4000-8000-000000000076",
      });
      const rejection = expect(pending).rejects.toThrow("Could not connect to server");
      await vi.advanceTimersByTimeAsync(120_001);
      await rejection;
      expect(mockWs.sent).toHaveLength(0);
    } finally {
      transport.close();
      vi.useRealTimers();
    }
  });

  it("does not replay an intentional transport close", async () => {
    const transport = createWsTransport("ws://localhost:1234");
    mockWs.simulateOpen();
    const pending = transport.createAndSendMessage({
      workspaceId: "workspace-1", content: "Build once", model: "gpt-5", mode: "direct", branch: "main",
      startupId: "00000000-0000-4000-8000-000000000074",
    });
    await vi.waitFor(() => expect(mockWs.sent.some((row) => JSON.parse(row).method === "agent.createAndSend")).toBe(true));
    transport.close();
    await expect(pending).rejects.toThrow("Transport closed");
    expect(mockWs.sent.filter((row) => JSON.parse(row).method === "agent.createAndSend")).toHaveLength(1);
  });

  it("does not replay a server error whose text resembles a disconnect", async () => {
    const transport = createWsTransport("ws://localhost:1234");
    mockWs.simulateOpen();
    const pending = transport.createAndSendMessage({
      workspaceId: "workspace-1", content: "Build once", model: "gpt-5", mode: "direct", branch: "main",
      startupId: "00000000-0000-4000-8000-000000000077",
    });
    await vi.waitFor(() => expect(mockWs.sent.some((row) => JSON.parse(row).method === "agent.createAndSend")).toBe(true));
    const request = mockWs.sent.map((row) => JSON.parse(row) as { id: string; method: string })
      .find((row) => row.method === "agent.createAndSend")!;
    mockWs.onmessage?.({ data: JSON.stringify({ id: request.id, error: { code: "SERVER_FAILURE", message: "WebSocket disconnected" } }) });
    await expect(pending).rejects.toMatchObject({ name: "RpcError", code: "SERVER_FAILURE" });
    expect(mockWs.sent.filter((row) => JSON.parse(row).method === "agent.createAndSend")).toHaveLength(1);
    transport.close();
  });
});

describe("thread settings transport", () => {
  it.each([true, false, null])("sends the merge completion override %s to the server", async (autoCompleteOnMerge) => {
    const transport = createWsTransport("ws://localhost:1234");
    mockWs.simulateOpen();
    void transport.updateThreadSettings("thread-1", { autoCompleteOnMerge });
    await vi.waitFor(() => expect(mockWs.sent.some((row) => parseRequest(row).method === "thread.updateSettings")).toBe(true));
    const request = mockWs.sent.map(parseRequest).find((candidate) => candidate.method === "thread.updateSettings");
    expect(request?.params).toMatchObject({ threadId: "thread-1", autoCompleteOnMerge });
  });
});
