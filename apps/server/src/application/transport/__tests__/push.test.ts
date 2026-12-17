import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { diag, parseDiagLine, threadRecordingFileId } from "@mcode/shared/diagnostics";
import { createMockApproval } from "@mcode/contracts/testing";
import { WS_CHANNELS } from "@mcode/contracts/ws/channels";
import { WebSocket } from "ws";
import { bindProviderReplayGeneration, fenceProviderReplayGeneration } from "../../../features/replay/provider-replay-generations.js";
import {
  addClient,
  broadcast,
  clientCount,
  removeClient,
  sendToClient,
  setClientThreadSubscriptions,
  subscribeClientToThread,
  unsubscribeClientFromThread,
  _resetForTest,
} from "../push.js";
import {
  createPassThroughTransportPayloadValidator,
  createValidatingTransportPayloadValidator,
  resetTransportPayloadValidatorForTest,
  setTransportPayloadValidatorForTest,
} from "../payload-validation.js";

function canonicalBatch(threadId: string) {
  return {
    phase: "saved" as const,
    threadId,
    epoch: `epoch-${threadId}`,
    through: 1,
    revision: { conversationRevision: 1, rosterRevision: 0 },
    events: [{
      eventId: `event-${threadId}`,
      routing: {
        threadId,
        turnId: `turn-${threadId}`,
        executionId: "00000000-0000-4000-8000-000000000001",
      },
      sourceProviderId: "codex",
      sourceIdentities: [],
      acceptedSequence: 1,
      durableRevision: 1,
      serverTimestamps: {
        acceptedAt: "2026-08-09T20:00:00.000Z",
        persistedAt: "2026-08-09T20:00:00.000Z",
      },
      payload: { type: "turn.started", startedAt: "2026-08-09T20:00:00.000Z" },
    }],
  };
}

function fakeOpenSocket(received: Array<{ buf: Buffer; binary: boolean }>, completeImmediately = true): WebSocket {
  const ws: Partial<WebSocket> = {
    readyState: 1, // OPEN
    OPEN: 1,
    bufferedAmount: 0,
    close: () => undefined,
    terminate: () => undefined,
    send: ((data: unknown, optsOrComplete?: { binary?: boolean } | (() => void), complete?: () => void) => {
      const buf = Buffer.isBuffer(data)
        ? data
        : Buffer.from(data as Uint8Array);
      const opts = typeof optsOrComplete === "function" ? undefined : optsOrComplete;
      received.push({ buf, binary: !!opts?.binary });
      if (completeImmediately) (typeof optsOrComplete === "function" ? optsOrComplete : complete)?.();
    }) as WebSocket["send"],
  };
  return ws as WebSocket;
}

it("drops a fenced family's canonical output but delivers its authoritative sidebar deletion without the old generation tag", () => {
  _resetForTest();
  const received: Array<{ buf: Buffer; binary: boolean }> = [];
  const ws = fakeOpenSocket(received);
  addClient(ws);
  const threadId = crypto.randomUUID();
  const tag = { fixtureId: crypto.randomUUID(), generation: 1 };
  bindProviderReplayGeneration(threadId, tag);
  subscribeClientToThread(ws, threadId);
  fenceProviderReplayGeneration(tag);
  broadcast("agent.canonical", canonicalBatch(threadId));
  broadcast("thread.deleted", { threadId });
  expect(received.map(({ buf }) => JSON.parse(buf.toString()))).toEqual([
    { type: "push", channel: "thread.deleted", data: { threadId } },
  ]);
  removeClient(ws);
});

it("tags a replayed thread's push on the envelope so strict channel payloads stay valid", () => {
  _resetForTest();
  const received: Array<{ buf: Buffer; binary: boolean }> = [];
  const ws = fakeOpenSocket(received);
  addClient(ws);
  const threadId = crypto.randomUUID();
  const tag = { fixtureId: crypto.randomUUID(), generation: 3 };
  bindProviderReplayGeneration(threadId, tag);
  // files.changed and backgroundCommand.changed are strict: a replay key inside data would fail their schemas.
  broadcast("files.changed", { workspaceId: "workspace-1", threadId, wholeWorkspace: true });
  broadcast("backgroundCommand.changed", { threadId });
  const frames = received.map(({ buf }) => JSON.parse(buf.toString()));
  expect(frames).toEqual([
    { type: "push", channel: "files.changed", data: { workspaceId: "workspace-1", threadId, wholeWorkspace: true }, replay: tag },
    { type: "push", channel: "backgroundCommand.changed", data: { threadId }, replay: tag },
  ]);
  for (const frame of frames) expect(WS_CHANNELS[frame.channel as "files.changed"].safeParse(frame.data).success).toBe(true);
  fenceProviderReplayGeneration(tag);
  removeClient(ws);
});

/** A push of about 1 MiB, to fill a client's push budget in a few sends. */
function broadcastLargePush(): void {
  // The real schema caps provider ids, and the budget is what these tests exercise.
  setTransportPayloadValidatorForTest(createPassThroughTransportPayloadValidator());
  broadcast("skills.changed", { providerIds: ["x".repeat(1_024 * 1_024)] });
}

describe("push delivery", () => {
  it("records approval writes with the receiving connection identity", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "approval-push-"));
    diag.configure({ dir, enabled: true });
    try {
      const received: Array<{ buf: Buffer; binary: boolean }> = [];
      const ws = fakeOpenSocket(received);
      addClient(ws, "conn-approval");
      subscribeClientToThread(ws, "thread-1");
      broadcast("approval.requested", createMockApproval());
      broadcast("approval.resolved", { threadId: "thread-1", requestId: "req-1", outcome: { status: "cancelled", reason: "turn_ended" } });
      removeClient(ws);
      broadcast("approval.requested", createMockApproval());
      diag.flushSync();
      const rows = NodeFS.readFileSync(NodePath.join(dir, "t", threadRecordingFileId("thread-1", diag.runId) + ".jsonl"), "utf8").split("\n").map(parseDiagLine);
      expect(rows.filter((row) => row?.ch === "approval.push").map((row) => row?.d)).toEqual([
        { request: "req-1", kind: "requested", conns: ["conn-approval"] },
        { request: "req-1", kind: "resolved", conns: ["conn-approval"] },
        { request: "req-1", kind: "requested", conns: [] },
      ]);
      expect(received.map((frame) => JSON.parse(frame.buf.toString()).channel)).toEqual(["approval.requested", "approval.resolved"]);
    } finally {
      diag.configure({ enabled: false });
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("scopes subagent changes to subscribers of the owning parent", () => {
    const parent: Array<{ buf: Buffer; binary: boolean }> = [];
    const other: Array<{ buf: Buffer; binary: boolean }> = [];
    const child: Array<{ buf: Buffer; binary: boolean }> = [];
    const parentSocket = fakeOpenSocket(parent);
    const otherSocket = fakeOpenSocket(other);
    const childSocket = fakeOpenSocket(child);
    addClient(parentSocket); addClient(otherSocket); addClient(childSocket);
    subscribeClientToThread(parentSocket, "parent");
    subscribeClientToThread(otherSocket, "other");
    subscribeClientToThread(childSocket, "child");
    broadcast("subagents.changed", { threadId: "parent", epoch: "boot-one", revision: 4 });
    expect(parent.map((frame) => JSON.parse(frame.buf.toString()))).toEqual([{
      type: "push", channel: "subagents.changed", data: { threadId: "parent", epoch: "boot-one", revision: 4 },
    }]);
    expect(other).toEqual([]);
    expect(child).toEqual([]);
  });
  beforeEach(() => {
    _resetForTest();
    resetTransportPayloadValidatorForTest();
  });
  afterEach(() => {
    _resetForTest();
    resetTransportPayloadValidatorForTest();
  });

  it("keeps push delivery alive while an RPC response is buffered", () => {
    const slowReceived: Array<{ buf: Buffer; binary: boolean }> = [];
    const healthyReceived: Array<{ buf: Buffer; binary: boolean }> = [];
    const slow = fakeOpenSocket(slowReceived);
    const terminate = vi.fn();
    Object.defineProperties(slow, {
      bufferedAmount: { value: 35 * 1_024 * 1_024 },
      terminate: { value: terminate },
    });
    addClient(slow);
    addClient(fakeOpenSocket(healthyReceived));

    broadcast("skills.changed", { providerIds: ["claude"] });

    expect(terminate).not.toHaveBeenCalled();
    expect(slowReceived).toHaveLength(1);
    expect(healthyReceived).toHaveLength(1);
  });

  it("releases the push budget when queued frames finish sending", () => {
    const completions: Array<() => void> = [];
    const terminate = vi.fn();
    const send = vi.fn((_data: unknown, optionsOrComplete: unknown, complete?: () => void) => {
      completions.push(typeof optionsOrComplete === "function" ? optionsOrComplete as () => void : complete!);
    });
    const ws = { readyState: 1, OPEN: 1, bufferedAmount: 0, send, terminate } as unknown as WebSocket;
    addClient(ws);

    for (let index = 0; index < 15; index++) {
      broadcastLargePush();
    }
    for (const complete of completions.splice(0)) complete();
    for (let index = 15; index < 30; index++) {
      broadcastLargePush();
    }

    expect(send).toHaveBeenCalledTimes(30);
    expect(terminate).not.toHaveBeenCalled();
  });
});

describe("broadcast", () => {
  beforeEach(() => {
    _resetForTest();
    resetTransportPayloadValidatorForTest();
  });
  afterEach(() => {
    _resetForTest();
    resetTransportPayloadValidatorForTest();
  });

  it("routes thread-scoped events only to clients subscribed to that thread", () => {
    const a: Array<{ buf: Buffer; binary: boolean }> = [];
    const b: Array<{ buf: Buffer; binary: boolean }> = [];
    const wsA = fakeOpenSocket(a);
    const wsB = fakeOpenSocket(b);
    addClient(wsA);
    addClient(wsB);
    subscribeClientToThread(wsA, "thread-a");
    subscribeClientToThread(wsB, "thread-b");

    broadcast("agent.canonical", canonicalBatch("thread-a"));

    expect(a).toHaveLength(1);
    expect(b).toHaveLength(0);
    expect(JSON.parse(a[0].buf.toString("utf-8")).data.threadId).toBe("thread-a");
  });

  it("routes canonical batches only to clients subscribed to their thread", () => {
    const a: Array<{ buf: Buffer; binary: boolean }> = [];
    const b: Array<{ buf: Buffer; binary: boolean }> = [];
    const wsA = fakeOpenSocket(a);
    const wsB = fakeOpenSocket(b);
    addClient(wsA);
    addClient(wsB);
    subscribeClientToThread(wsA, "thread-a");
    subscribeClientToThread(wsB, "thread-b");

    broadcast("agent.canonical", canonicalBatch("thread-a"));

    expect(a).toHaveLength(1);
    expect(b).toHaveLength(0);
  });

  it("routes live file effects only to clients subscribed to that thread", () => {
    const a: Array<{ buf: Buffer; binary: boolean }> = [];
    const b: Array<{ buf: Buffer; binary: boolean }> = [];
    const wsA = fakeOpenSocket(a);
    const wsB = fakeOpenSocket(b);
    addClient(wsA);
    addClient(wsB);
    subscribeClientToThread(wsA, "thread-a");
    subscribeClientToThread(wsB, "thread-b");

    broadcast("turn.fileEffectsUpdated", {
      threadId: "thread-a",
      turnId: "turn-1",
      summary: { revision: 1, fileCount: 0, additions: 0, deletions: 0, effects: [] },
    });

    expect(a).toHaveLength(1);
    expect(b).toHaveLength(0);
  });

  it("stops routing after a client unsubscribes from a thread", () => {
    const received: Array<{ buf: Buffer; binary: boolean }> = [];
    const ws = fakeOpenSocket(received);
    addClient(ws);
    subscribeClientToThread(ws, "thread-a");
    unsubscribeClientFromThread(ws, "thread-a");

    broadcast("agent.canonical", canonicalBatch("thread-a"));

    expect(received).toHaveLength(0);
  });

  it("atomically replaces all thread subscriptions", () => {
    const received: Array<{ buf: Buffer; binary: boolean }> = [];
    const ws = fakeOpenSocket(received);
    addClient(ws);
    subscribeClientToThread(ws, "thread-old");

    setClientThreadSubscriptions(ws, ["thread-new"]);

    broadcast("agent.canonical", canonicalBatch("thread-old"));
    broadcast("agent.canonical", canonicalBatch("thread-new"));

    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0].buf.toString("utf-8")).data.threadId).toBe("thread-new");
  });

  it("clears all thread subscriptions when replacing with an empty set", () => {
    const received: Array<{ buf: Buffer; binary: boolean }> = [];
    const ws = fakeOpenSocket(received);
    addClient(ws);
    subscribeClientToThread(ws, "thread-a");

    setClientThreadSubscriptions(ws, []);
    broadcast("agent.canonical", canonicalBatch("thread-a"));

    expect(received).toHaveLength(0);
  });

  it("broadcasts threadless events to every client", () => {
    const a: Array<{ buf: Buffer; binary: boolean }> = [];
    const b: Array<{ buf: Buffer; binary: boolean }> = [];
    addClient(fakeOpenSocket(a));
    addClient(fakeOpenSocket(b));

    broadcast("skills.changed", { providerIds: ["claude", "copilot", "cursor"] });

    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
  });

  it("broadcasts thread metadata events to clients subscribed to other threads", () => {
    const a: Array<{ buf: Buffer; binary: boolean }> = [];
    const b: Array<{ buf: Buffer; binary: boolean }> = [];
    const wsA = fakeOpenSocket(a);
    const wsB = fakeOpenSocket(b);
    addClient(wsA);
    addClient(wsB);
    subscribeClientToThread(wsA, "thread-a");
    subscribeClientToThread(wsB, "thread-b");

    broadcast("thread.checkoutChanged", {
      threadId: "thread-a",
      workspaceId: "ws-1",
      branch: "feat/thread",
      checkoutState: "named",
      baseBranch: null,
      headSha: null,
      prNumber: null,
      prStatus: null,
    });

    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(JSON.parse(b[0].buf.toString("utf-8")).data.threadId).toBe("thread-a");
  });

  it("keeps broadcasting to other clients when one send throws", () => {
    const good: Array<{ buf: Buffer; binary: boolean }> = [];
    const dead = {
      readyState: 1,
      OPEN: 1,
      send: () => { throw new Error("closed during send"); },
    } as unknown as WebSocket;
    addClient(dead);
    addClient(fakeOpenSocket(good));

    expect(() => broadcast("skills.changed", { providerIds: ["claude"] })).not.toThrow();
    expect(good).toHaveLength(1);
  });

  it("terminates a client with unsent pushes", () => {
    const slowReceived: Array<{ buf: Buffer; binary: boolean }> = [];
    const healthyReceived: Array<{ buf: Buffer; binary: boolean }> = [];
    const slow = Object.assign(new NodeEvents.EventEmitter(), fakeOpenSocket(slowReceived, false));
    const terminate = vi.fn(() => slow.emit("close"));
    Object.defineProperties(slow, {
      terminate: { value: terminate },
    });
    const healthy = fakeOpenSocket(healthyReceived);
    addClient(slow);
    slow.once("close", () => removeClient(slow));
    addClient(healthy);
    subscribeClientToThread(slow, "thread-recovery");
    subscribeClientToThread(healthy, "thread-recovery");

    for (let index = 0; index < 16; index++) {
      broadcastLargePush();
    }

    broadcast("agent.canonical", canonicalBatch("thread-recovery"));

    expect(terminate).toHaveBeenCalledOnce();
    expect(clientCount()).toBe(1);
    expect(slowReceived).toHaveLength(15);
    expect(healthyReceived).toHaveLength(17);
  });

  it("lets tests swap validating and pass-through payload adapters", () => {
    const validating: Array<{ buf: Buffer; binary: boolean }> = [];
    const validatingWs = fakeOpenSocket(validating);
    addClient(validatingWs);
    subscribeClientToThread(validatingWs, "thread-a");
    setTransportPayloadValidatorForTest(createValidatingTransportPayloadValidator());

    broadcast("thread.status", { threadId: "thread-a", status: "not-a-status" });
    expect(validating).toHaveLength(0);

    _resetForTest();
    const passThrough: Array<{ buf: Buffer; binary: boolean }> = [];
    const passThroughWs = fakeOpenSocket(passThrough);
    addClient(passThroughWs);
    subscribeClientToThread(passThroughWs, "thread-a");
    setTransportPayloadValidatorForTest(createPassThroughTransportPayloadValidator());

    broadcast("thread.status", { threadId: "thread-a", status: "not-a-status" });
    expect(passThrough).toHaveLength(1);
  });
});

describe("sendToClient", () => {
  beforeEach(() => {
    _resetForTest();
    resetTransportPayloadValidatorForTest();
  });
  afterEach(() => {
    _resetForTest();
    resetTransportPayloadValidatorForTest();
  });

  it("delivers a browser request to one registered socket without broadcasting", () => {
    const first: Array<{ buf: Buffer; binary: boolean }> = [];
    const second: Array<{ buf: Buffer; binary: boolean }> = [];
    const firstSocket = fakeOpenSocket(first);
    addClient(firstSocket);
    addClient(fakeOpenSocket(second));

    expect(sendToClient(firstSocket, "browserAutomation.request", {
      hostId: "host-a",
      generation: 1,
      dispatch: {
        scope: { workspaceId: "workspace-a", threadId: "thread-a", providerSessionId: "provider-a", providerInstanceId: "mcode-a" },
        connection: { desktopInstanceId: "desktop-a", windowId: 1, connectionGeneration: 1, targetGeneration: 0 },
        target: {
          desktopInstanceId: "desktop-a",
          windowId: 1,
          connectionGeneration: 1,
          threadId: "thread-a",
          tabId: "tab-a",
          targetGeneration: 0,
          active: true,
          focused: true,
          lastUsedAt: 10,
        },
        request: {
          contractVersion: 1,
          workspaceId: "workspace-a",
          threadId: "thread-a",
          providerSessionId: "provider-a",
          providerInstanceId: "mcode-a",
          requestId: "request-a",
          sequence: 1,
          deadline: 100,
          expectedControlEpoch: 0,
          operation: "status",
          args: {},
        },
      },
    })).toBe(true);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
  });

  it("delivers a directed push while an unrelated response is buffered", () => {
    const received: Array<{ buf: Buffer; binary: boolean }> = [];
    const ws = fakeOpenSocket(received);
    const terminate = vi.fn();
    Object.defineProperties(ws, {
      bufferedAmount: { value: 35 * 1_024 * 1_024 },
      terminate: { value: terminate },
    });
    addClient(ws);

    expect(sendToClient(ws, "browserAutomation.cancel", {
      hostId: "host-a",
      generation: 1,
      target: {
        desktopInstanceId: "desktop-a",
        windowId: 1,
        connectionGeneration: 1,
        threadId: "thread-a",
        tabId: "tab-a",
        targetGeneration: 0,
        active: true,
        focused: true,
        lastUsedAt: 10,
      },
      requestId: "request-a",
      sequence: 1,
      reason: "deadline-exceeded",
    })).toBe(true);

    expect(terminate).not.toHaveBeenCalled();
    expect(clientCount()).toBe(1);
    expect(received).toHaveLength(1);
  });

  it("reports a synchronous socket delivery failure without throwing", () => {
    const ws = {
      readyState: 1,
      OPEN: 1,
      send: () => { throw new Error("closed during send"); },
    } as unknown as WebSocket;
    addClient(ws);
    expect(sendToClient(ws, "browserAutomation.cancel", {
      hostId: "host-a",
      generation: 1,
      target: {
        desktopInstanceId: "desktop-a",
        windowId: 1,
        connectionGeneration: 1,
        threadId: "thread-a",
        tabId: "tab-a",
        targetGeneration: 0,
        active: true,
        focused: true,
        lastUsedAt: 10,
      },
      requestId: "request-a",
      sequence: 1,
      reason: "deadline-exceeded",
    })).toBe(false);
  });
});
