import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecutionThreadWorkerPort, type ExecutionWorkerInbound, type ExecutionWorkerOutbound } from "../execution-worker-port.js";

const request: Extract<ExecutionWorkerInbound, { kind: "command" }>["request"] = {
  requestId: "effect-worker-request", ordinal: 1,
  execution: { threadId: "effect-thread", turnId: "effect-turn", executionId: "effect-execution" },
  lease: { ownerEpoch: 1, workerIndex: 0, workerGeneration: 1, leaseId: "effect-lease" },
  command: { kind: "start", providerId: "codex", input: {
    thread: { id: "effect-thread", workspaceId: "fixture-workspace", providerId: "codex", createdAt: "2026-09-24T12:00:00.000Z" },
    turnId: "effect-turn", executionId: "effect-execution", permissionMode: "full", providerIdentities: [],
    userMessage: { kind: "create", content: "Test", sequence: 1 },
  } },
};

async function workerFixture(failStartup = false) {
  vi.resetModules();
  const messages: ExecutionWorkerOutbound[] = [];
  const write = Promise.withResolvers<Extract<ExecutionWorkerOutbound, { kind: "writer-request" }>>();
  const reply = Promise.withResolvers<Extract<ExecutionWorkerOutbound, { kind: "command-reply" }>>();
  const closed = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const listeners = new Map<string, EventListenerOrEventListenerObject>();
  const close = vi.fn(() => closed.resolve());
  vi.stubGlobal("onmessage", null);
  vi.stubGlobal("addEventListener", (name: string, listener: EventListenerOrEventListenerObject) => { listeners.set(name, listener); });
  const removeListener = vi.fn((name: string, listener: EventListenerOrEventListenerObject) => {
    if (listeners.get(name) === listener) listeners.delete(name);
  });
  vi.stubGlobal("removeEventListener", removeListener);
  vi.stubGlobal("postMessage", (message: ExecutionWorkerOutbound) => {
    if (message.kind === "ready" && failStartup) throw new Error("parent unavailable during startup");
    messages.push(message);
    if (message.kind === "ready") ready.resolve();
    if (message.kind === "writer-request") write.resolve(message);
    if (message.kind === "command-reply") reply.resolve(message);
  });
  vi.stubGlobal("close", close);
  await import("../execution.worker.js");
  if (!failStartup) await ready.promise;
  const send = (message: ExecutionWorkerInbound) => globalThis.onmessage?.(new MessageEvent("message", { data: message }));
  return { send, messages, write: write.promise, reply: reply.promise, closed: closed.promise, close, listeners, removeListener };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("execution worker Effect resources", () => {
  it.each(["close", "terminate"] as const)("does not start an unused execution worker before %s", async (ending) => {
    const construct = vi.fn(() => { throw new Error("Unused worker must stay lazy"); });
    vi.stubGlobal("Worker", class {
      constructor() { construct(); }
    });
    const port = new ExecutionThreadWorkerPort({ transact: async () => { throw new Error("unexpected write"); } });
    if (ending === "close") expect(await port.close()).toBe(true);
    else port.terminate();
    expect(await port.whenReady()).toBe(false);
    expect(() => port.postMessage(request)).toThrow();
    expect(construct).toHaveBeenCalledTimes(0);
  });

  it("propagates Worker construction failure synchronously to the readiness caller", async () => {
    const failure = new Error("worker acquisition failed");
    vi.stubGlobal("Worker", class {
      constructor() { throw failure; }
    });
    const port = new ExecutionThreadWorkerPort({ transact: async () => { throw new Error("unexpected write"); } });
    expect(() => port.whenReady()).toThrow(failure);
    expect(await port.whenReady()).toBe(false);
  });

  it.each(["close", "parent loss"] as const)("settles an in-flight parent RPC on %s and releases listeners", async (ending) => {
    const worker = await workerFixture();
    worker.send({ kind: "command", request });
    await worker.write;
    if (ending === "close") worker.send({ kind: "close" });
    else {
      const listener = worker.listeners.get("messageerror");
      if (typeof listener !== "function") throw new Error("Missing parent error listener");
      listener(new MessageEvent("messageerror"));
    }
    await worker.closed;
    expect(await worker.reply).toEqual({ kind: "command-reply", reply: {
      requestId: request.requestId, execution: request.execution, lease: request.lease, ordinal: 1,
      result: { kind: "rejected", reason: "writer-failure", failure: { name: "Error", message: "Execution writer RPC unavailable" } },
    } });
    expect(globalThis.onmessage).toBeNull();
    expect(worker.listeners.size).toBe(0);
    expect(worker.close).toHaveBeenCalledTimes(1);
  }, 10_000);

  it("returns the unchanged serialized handler failure to the parent", async () => {
    const worker = await workerFixture();
    try {
      worker.send({ kind: "command", request });
      const write = await worker.write;
      const failure = { name: "ProgressAdmissionError", message: "Accepted progress admission rejected: retention-exhausted",
        admissionReason: "retention-exhausted", code: "CAPACITY", cause: { name: "Error", message: "capacity exhausted" } } as const;
      worker.send({ kind: "writer-failure", rpcId: write.rpcId, failure });
      expect(await worker.reply).toEqual({ kind: "command-reply", reply: {
        requestId: request.requestId, execution: request.execution, lease: request.lease, ordinal: 1,
        result: { kind: "rejected", reason: "retention-exhausted", failure },
      } });
    } finally {
      worker.send({ kind: "close" });
      await worker.closed;
    }
  });

  it("releases startup acquisitions once when the ready notification fails", async () => {
    const worker = await workerFixture(true);
    await worker.closed;
    expect(worker.messages).toEqual([{ kind: "fatal" }, { kind: "closed" }]);
    expect(worker.close).toHaveBeenCalledTimes(1);
    expect(globalThis.onmessage).toBeNull();
    expect(worker.listeners.size).toBe(0);
    expect(worker.removeListener).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("releases the parent port listeners and Node timer on graceful=%s close", async (graceful) => {
    vi.useFakeTimers();
    class ParentWorker extends EventTarget {
      static instance: ParentWorker;
      onmessage: ((event: MessageEvent<ExecutionWorkerOutbound>) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      onmessageerror: (() => void) | null = null;
      readonly terminate = vi.fn();
      readonly postMessage = vi.fn();
      constructor() { super(); ParentWorker.instance = this; }
    }
    vi.stubGlobal("Worker", ParentWorker);
    const port = new ExecutionThreadWorkerPort({ transact: async () => { throw new Error("unexpected write"); } });
    void port.whenReady();
    const worker = ParentWorker.instance;
    const remove = vi.spyOn(worker, "removeEventListener");
    try {
      const closed = port.close();
      expect(vi.getTimerCount()).toBe(1);
      if (graceful) worker.onmessage?.(new MessageEvent("message", { data: { kind: "closed" } }));
      else vi.advanceTimersByTime(2_000);
      expect(await closed).toBe(graceful);
      expect(vi.getTimerCount()).toBe(0);
      expect(worker.onmessage).toBeNull();
      expect(worker.onerror).toBeNull();
      expect(worker.onmessageerror).toBeNull();
      expect(remove.mock.calls.map(([name]) => name)).toEqual(["close"]);
      port.terminate();
      expect(worker.terminate).toHaveBeenCalledTimes(1);
    } finally { port.terminate(); }
  });
});
