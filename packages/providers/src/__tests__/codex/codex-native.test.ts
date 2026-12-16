import * as NodeEvents from "node:events";
import { Cause, Effect, Exit, Fiber, Result, Scope } from "effect";
import { expect, it, vi } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { createCodexProvider } from "../../factories.js";
import type { CodexAppServerOptions } from "../../private/codex/codex-app-server.js";
import { mockShutdownHost } from "../../private/__tests__/helpers/mock-shutdown-host.js";

const native = vi.hoisted(() => ({ options: undefined as CodexAppServerOptions | undefined, servers: new Array<{ isAlive: boolean }>(), sendTurn: vi.fn(async () => "native-turn"), getGoal: vi.fn(async (): Promise<null> => null),
  interruptChildTurn: vi.fn(async (_threadId: string, _turnId: string, _signal?: AbortSignal): Promise<void> => {}) }));
vi.mock("../../private/codex/codex-version.js", () => ({
  checkCodexVersion: () => ({ ok: true, version: "0.150.0" }), currentCodexVersion: () => "0.150.0", clearVersionCache: () => {},
}));
vi.mock("../../private/codex/codex-app-server.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../private/codex/codex-app-server.js")>(),
  CodexAppServer: class extends NodeEvents.EventEmitter {
    isAlive = true;
    threadId = "native-thread";
    constructor(options: CodexAppServerOptions) { super(); native.options = options; native.servers.push(this); }
    async start() {}
    async readConfig() { return { config: {} }; }
    sendTurn() { return native.sendTurn(); }
    getGoal() { return native.getGoal(); }
    interruptChildTurn(threadId: string, turnId: string, signal?: AbortSignal) { return native.interruptChildTurn(threadId, turnId, signal); }
    async interruptTurnAndDrain() {}
    async kill() { this.isAlive = false; }
    pauseOutput() {}
    resumeOutput() {}
    releaseOutput() {}
    setNotificationProjection() {}
    async waitForNotifications() {}
  },
}));

const request: TurnRequest<"codex"> = {
  turnId: "turn", turnExecutionId: "11111111-1111-4111-8111-111111111111", sessionId: "mcode-thread",
  workspaceId: "workspace", threadId: "thread", cwd: ".", message: "hello", model: "gpt-5.4",
  permissionMode: "supervised", approvalReviewMode: "manual", interactionMode: "build", providerOptions: {},
};

function fixture() {
  const host = mockShutdownHost(() => {});
  const catalog = { listModels: async () => [], currentSkills: () => [], currentPrompts: () => [], refreshCustomPrompts: async () => ({ prompts: [] }), shutdown: async () => {} };
  const settings = { get: async () => ({ cliPath: "codex" }) };
  const provider = createCodexProvider({ configuration: { cliPath: "codex", idleSessionTtlMs: 60_000 }, host,
    codex: { settings, attachments: { persistGeneratedImageFromPath: () => { throw new Error("Unexpected image"); } }, catalog } });
  return { host, settings, catalog, provider };
}

function run<A, E>(program: Effect.Effect<A, E>): Promise<A> {
  return runBoundary(Effect.result(program)).then((result) => {
    if (Result.isFailure(result)) throw result.failure;
    return result.success;
  });
}

it("interrupts native usage during the rate-limit read and releases its throwaway process", async () => {
  const f = fixture();
  f.settings.get = async () => ({ cliPath: "/test/codex" });
  const reading = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const stop = vi.fn(() => { stopped.resolve(); });
  f.host.processes.open = (_request, observer) => ({
    write: (line) => {
      const message = JSON.parse(line);
      if (message.id === 1) queueMicrotask(() => observer.onStdout?.('{"id":1,"result":{}}\n'));
      if (message.id === 2) reading.resolve();
    },
    stop,
    exited: new Promise(() => {}),
  });
  const released = Promise.withResolvers<void>();
  const interrupt = startBoundary(Effect.result(f.provider.getUsage()).pipe(Effect.ensuring(Effect.sync(() => { released.resolve(); }))));
  try {
    await reading.promise;
    interrupt();
    await stopped.promise;
    await released.promise;
    expect(stop).toHaveBeenCalledTimes(1);
  } finally { interrupt(); await run(f.provider.shutdown()); }
});

it("awaits native warmup and memory shedding before later work without stopping the active session", async () => {
  const f = fixture();
  const order: string[] = [];
  const sending = Promise.withResolvers<void>();
  const turnStarted = Promise.withResolvers<string>();
  native.sendTurn.mockImplementationOnce(() => { sending.resolve(); return turnStarted.promise; });
  f.settings.get = async () => ({ cliPath: "/test/codex" });
  f.host.processes.open = (_request, observer) => {
    order.push("open");
    return {
      write: (line) => {
        const message = JSON.parse(line);
        order.push(message.method);
        if (message.id === 1) queueMicrotask(() => observer.onStdout?.('{"id":1,"result":{}}\n'));
        if (message.id === 2) queueMicrotask(() => observer.onStdout?.('{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":12,"windowDurationMins":300}}}}\n'));
      },
      stop: () => { order.push("stop"); },
      exited: new Promise(() => {}),
    };
  };
  try {
    await run(f.provider.sendTurn(request));
    await sending.promise;
    const active = native.servers.at(-1);
    const warmup = f.provider.warmUsageCache(true);
    const shedding = f.provider.shedMemoryPressure("critical", () => { order.push("inspect-session"); return false; });
    expect(order).toEqual([]);
    const usage = await run(Effect.gen(function* () {
      const result = yield* warmup;
      yield* shedding;
      order.push("later");
      return result;
    }));
    expect(order).toEqual(["open", "initialize", "initialized", "account/rateLimits/read", "stop", "inspect-session", "later"]);
    expect(usage.quotaCategories).toEqual([{ label: "5-hour limit", used: 12, total: 100, remainingPercent: 0.88, resetDate: undefined, isUnlimited: false }]);
    expect(active?.isAlive).toBe(true);
  } finally { turnStarted.resolve("native-turn"); await run(f.provider.shutdown()); }
});

it("interrupts native admission, releasing its browser lease and scoped callback", async () => {
  const f = fixture();
  const acquired = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<{ cliPath: string }>();
  let leased = false;
  f.host.browser.isConfigured = () => true;
  f.host.browser.stage = () => { leased = true; return { leaseId: "admission", expiresAt: 60_000 }; };
  f.host.browser.release = (leaseId) => { leased = false; return { leaseId, released: true }; };
  f.settings.get = async () => {
    if (leased) { acquired.resolve(); return blocked.promise; }
    return { cliPath: "codex" };
  };
  const callback = vi.fn();
  const released = Promise.withResolvers<void>();
  let release = () => {};
  const interrupt = startBoundary(Effect.result(Effect.scoped(Effect.gen(function* () {
    yield* Effect.acquireRelease(Effect.sync(() => {
      release = f.provider.on("approval_request", callback);
      return release;
    }), (remove) => Effect.sync(() => { remove(); released.resolve(); }));
    yield* f.provider.sendTurn(request);
  }))));
  try {
    await acquired.promise;
    expect(leased).toBe(true);
    interrupt();
    await released.promise;
    expect(leased).toBe(false);
    blocked.resolve({ cliPath: "codex" });
    await run(f.provider.sendTurn({ ...request, turnExecutionId: "22222222-2222-4222-8222-222222222222" }));
    const approval = native.options?.approvalHandler?.({ id: 1, method: "item/commandExecution/requestApproval", params: { itemId: "command", threadId: "native-thread", turnId: "native-turn", command: "echo hello", cwd: "." } });
    expect(callback).toHaveBeenCalledTimes(0);
    await run(f.provider.discardSession(request.sessionId));
    await approval;
  } finally {
    release(); blocked.resolve({ cliPath: "codex" }); await run(f.provider.shutdown());
  }
});

it("interrupting turn-controller acquisition aborts the request before it starts a native process", async () => {
  const f = fixture();
  const NativeAbortController = globalThis.AbortController;
  let controller: AbortController | undefined;
  const before = native.servers.length;
  try {
    const exit = await runBoundary(Effect.withFiber((fiber) => {
      vi.stubGlobal("AbortController", class extends NativeAbortController {
        constructor() {
          super();
          controller = this;
          fiber.interruptUnsafe();
        }
      });
      return f.provider.sendTurn(request);
    }).pipe(Effect.forkChild, Effect.flatMap(Fiber.await)));
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(controller?.signal.aborted).toBe(true);
    expect(native.servers.length).toBe(before);
  } finally {
    vi.unstubAllGlobals();
    await run(f.provider.shutdown());
  }
});

it("removes the exact callback while duplicate and other registrations keep receiving", async () => {
  const f = fixture();
  const first = vi.fn();
  const other = vi.fn();
  const remove = f.provider.on("approval_request", first);
  const removeDuplicate = f.provider.on("approval_request", first);
  const removeOther = f.provider.on("approval_request", other);
  try {
    await run(f.provider.sendTurn(request));
    await vi.waitFor(() => expect(native.options?.approvalHandler).toBeTypeOf("function"));
    const approval = (id: number) => native.options?.approvalHandler?.({ id, method: "item/commandExecution/requestApproval", params: { itemId: `command-${id}`, threadId: "native-thread", turnId: "native-turn", command: "echo hello", cwd: "." } });
    const one = approval(1);
    expect(first).toHaveBeenCalledTimes(2);
    expect(other).toHaveBeenCalledTimes(1);
    remove(); remove();
    const two = approval(2);
    expect(first).toHaveBeenCalledTimes(3);
    expect(other).toHaveBeenCalledTimes(2);
    await run(f.provider.discardSession(request.sessionId));
    await Promise.all([one, two]);
  } finally { removeDuplicate(); removeOther(); await run(f.provider.shutdown()); }
});

it("interrupts a native goal lookup and releases its scoped approval subscription", async () => {
  const f = fixture();
  const entered = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<null>();
  const released = Promise.withResolvers<void>();
  const callback = vi.fn();
  native.getGoal.mockImplementation(() => { entered.resolve(); return blocked.promise; });
  let interrupt = () => {};
  try {
    await run(f.provider.sendTurn(request));
    interrupt = startBoundary(Effect.result(Effect.scoped(Effect.gen(function* () {
      yield* Effect.acquireRelease(Effect.sync(() => f.provider.on("approval_request", callback)),
        (remove) => Effect.sync(() => { remove(); released.resolve(); }));
      yield* f.provider.getGoal(request.sessionId);
    }))));
    await entered.promise;
    interrupt();
    await released.promise;
    const approval = native.options?.approvalHandler?.({ id: 3, method: "item/commandExecution/requestApproval", params: {
      itemId: "command-3", threadId: "native-thread", turnId: "native-turn", command: "echo hello", cwd: ".",
    } });
    expect(callback).toHaveBeenCalledTimes(0);
    expect(f.provider.listPendingApprovals(request.threadId)).toHaveLength(1);
    await run(f.provider.discardSession(request.sessionId));
    await approval;
  } finally {
    interrupt(); blocked.resolve(null); native.getGoal.mockImplementation(async () => null);
    await run(f.provider.shutdown());
  }
});

it("resolves a native approval through its owning session and preserves unknown approval results", async () => {
  const f = fixture();
  try {
    await run(f.provider.sendTurn(request));
    const approvalRequest: Parameters<NonNullable<CodexAppServerOptions["approvalHandler"]>>[0] = {
      id: 4, method: "item/commandExecution/requestApproval", params: {
        itemId: "command-4", threadId: "native-thread", turnId: "native-turn", command: "echo hello", cwd: ".",
      },
    };
    const response = native.options?.approvalHandler?.(approvalRequest);
    const [pending] = f.provider.listPendingApprovals(request.threadId);
    expect(pending.threadId).toBe(request.threadId);
    const delivery = run(f.provider.resolveApproval(pending.requestId, { choiceId: "allow" }));
    expect(await response).toEqual({ decision: "accept" });
    approvalRequest.responseWritten?.(true);
    expect(await delivery).toEqual({ status: "resolved" });
    expect(f.provider.listPendingApprovals(request.threadId)).toEqual([]);
    expect(await run(f.provider.resolveApproval("unknown", { choiceId: "allow" }))).toEqual({ status: "not_pending" });
  } finally { await run(f.provider.shutdown()); }
});

it("interrupts a native child command and releases its app-server drain listener without closing the parent scope", async () => {
  const { CodexAppServer } = await vi.importActual<typeof import("../../private/codex/codex-app-server.js")>("../../private/codex/codex-app-server.js");
  const server = new CodexAppServer({ cliPath: "codex", workingDirectory: process.cwd(), platform: process.platform });
  const scope = Scope.makeUnsafe();
  const entered = Promise.withResolvers<void>();
  Reflect.set(server, "rpc", { sendRequest: async () => { entered.resolve(); return {}; } });
  Reflect.set(server, "processScope", scope);
  native.interruptChildTurn.mockImplementation((threadId, turnId, signal) => server.interruptChildTurn(threadId, turnId, signal));
  const f = fixture();
  let interrupt = () => {};
  try {
    await run(f.provider.sendTurn(request));
    interrupt = startBoundary(Effect.result(f.provider.interruptChildTurn(request.sessionId, "child-thread", "child-turn")));
    await entered.promise;
    expect(server.listenerCount("notification")).toBe(1);
    interrupt();
    await vi.waitFor(() => expect(server.listenerCount("notification")).toBe(0));
    expect(await run(f.provider.stopBackgroundTask(request.sessionId, "unknown"))).toBe("not-running");
    // A second child command proves that cancelling the first retained its process scope.
    const next = run(f.provider.interruptChildTurn(request.sessionId, "child-thread", "next-turn"));
    await vi.waitFor(() => expect(server.listenerCount("notification")).toBe(1));
    server.emit("notification", { method: "turn/completed", params: { threadId: "child-thread", turn: { id: "next-turn", status: "interrupted" } } });
    await next;
    expect(server.listenerCount("notification")).toBe(0);
  } finally {
    interrupt(); native.interruptChildTurn.mockImplementation(async () => {});
    await runBoundary(Scope.close(scope, Exit.void));
    await run(f.provider.shutdown());
  }
});

it.each(["wait", "fence", "retire"] as const)("the native %s barrier waits for pending canonical publication", async (kind) => {
  const f = fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const submit = f.host.events.submit;
  f.host.events.submit = async (batch) => { entered.resolve(); await release.promise; return submit(batch); };
  const routing = { threadId: request.threadId, turnId: request.turnId, executionId: request.turnExecutionId, deliveryAttempt: 1 };
  const completed = vi.fn();
  try {
    await run(f.provider.sendTurn(request));
    await entered.promise;
    const fence = kind === "retire" ? run(f.provider.fenceCanonicalTurnEvents(routing)) : undefined;
    const program = kind === "wait" ? f.provider.waitForCanonicalTurnEvents(routing)
      : kind === "fence" ? f.provider.fenceCanonicalTurnEvents(routing) : f.provider.retireCanonicalTurnEvents(routing);
    const barrier = run(program).then(completed);
    await Promise.resolve();
    expect(completed).toHaveBeenCalledTimes(0);
    release.resolve();
    await barrier;
    await fence;
    expect(completed).toHaveBeenCalledTimes(1);
  } finally { release.resolve(); await run(f.provider.shutdown()); }
});
