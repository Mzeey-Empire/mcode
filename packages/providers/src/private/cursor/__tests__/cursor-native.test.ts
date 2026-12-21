import { ClientSideConnection, ndJsonStream, type Client, type PromptResponse } from "@agentclientprotocol/sdk";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { runBoundary } from "@mcode/shared/effect";
import { Effect, Fiber, Result } from "effect";
import * as NodeChildProcess from "node:child_process";
import * as NodeStream from "node:stream";
import { expect, it, vi } from "vitest";
import { mockShutdownHost } from "../../__tests__/helpers/mock-shutdown-host.js";
import { AcpSessionRuntime } from "../../protocols/acp/acp-session-runtime.js";
import { CursorProvider } from "../cursor-provider.js";

vi.mock("which", () => ({ default: async () => "fixture-cursor" }));

const request: TurnRequest<"cursor"> = {
  turnId: "turn", turnExecutionId: "11111111-1111-4111-8111-111111111111", sessionId: "session",
  workspaceId: "workspace", threadId: "thread", cwd: ".", message: "work", model: "cursor-model",
  permissionMode: "default", approvalReviewMode: "manual", interactionMode: "build", providerOptions: {},
};
const permission = { sessionId: "native", toolCall: { toolCallId: "permission" }, options: [
  { optionId: "allow_once", name: "Allow once", kind: "allow_once" as const },
] };

function run<A, E>(program: Effect.Effect<A, E>): Promise<A> {
  return runBoundary(Effect.result(program)).then((result) => {
    if (Result.isFailure(result)) throw result.failure;
    return result.success;
  });
}

async function fixture() {
  const started = Promise.withResolvers<void>();
  const prompt = Promise.withResolvers<PromptResponse>();
  const child = new NodeChildProcess.ChildProcess();
  child.stderr = new NodeStream.PassThrough();
  Object.defineProperty(child, "pid", { value: 2846 });
  const input = new TransformStream<Uint8Array, Uint8Array>();
  const output = new TransformStream<Uint8Array, Uint8Array>();
  const writer = output.writable.getWriter();
  const host = mockShutdownHost(() => {});
  host.environment = { snapshot: () => ({ WINDSURF_API_KEY: "fixture-key" }) };
  let closing: Promise<void> | undefined;
  host.processes.terminateTree = vi.fn(async () => {
    await (closing ??= (async () => {
      child.exitCode = 0;
      child.emit("exit", 0, null);
      await writer.close();
    })());
  });
  let client: Client | undefined;
  const original = AcpSessionRuntime.start;
  const start = vi.spyOn(AcpSessionRuntime, "start").mockImplementation((options) => original({
    ...options,
    transportFactory: async (_spec, handlers) => {
      client = handlers;
      const connection = new ClientSideConnection(() => handlers, ndJsonStream(input.writable, output.readable));
      vi.spyOn(connection, "initialize").mockResolvedValue({ protocolVersion: 1, agentCapabilities: {} });
      vi.spyOn(connection, "authenticate").mockResolvedValue({});
      vi.spyOn(connection, "newSession").mockResolvedValue({ sessionId: "native" });
      vi.spyOn(connection, "setSessionConfigOption").mockResolvedValue({ configOptions: [] });
      vi.spyOn(connection, "unstable_setSessionModel").mockResolvedValue({});
      vi.spyOn(connection, "cancel").mockResolvedValue();
      vi.spyOn(connection, "prompt").mockImplementation(() => { started.resolve(); return prompt.promise; });
      return { child, connection };
    },
  }));
  const provider = new CursorProvider(host, { settings: { get: getDefaultSettings }, skills: { list: async () => [] } }, 60_000);
  return {
    provider, host, child, started: started.promise,
    permission: () => {
      if (!client) throw new Error("Transport has not opened");
      return client.requestPermission(permission);
    },
    dispose: async () => {
      prompt.resolve({ stopReason: "end_turn" });
      try { await run(provider.shutdown()); } finally { start.mockRestore(); }
    },
  };
}

it("interrupts a native turn, releases its child and scoped callback, and rejects late permissions", async () => {
  const f = await fixture();
  const seen: string[] = [];
  const fiber = await runBoundary(Effect.forkDetach(Effect.scoped(Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => f.provider.on("approval_request", (event) => { seen.push(event.requestId); })),
      (remove) => Effect.sync(remove),
    );
    yield* f.provider.sendTurn(request);
  }))));
  try {
    await f.started;
    const pending = f.permission();
    await Promise.resolve();
    expect(f.provider.listPendingApprovals()).toHaveLength(1);
    await runBoundary(Fiber.interrupt(fiber));
    await expect(pending).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    const delivered = [...seen];
    await expect(f.permission()).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    expect(seen).toEqual(delivered);
    expect(seen).toHaveLength(1);
    expect(f.host.processes.terminateTree).toHaveBeenCalledWith(2846);
    expect(f.child.exitCode).toBe(0);
    expect(f.child.listenerCount("exit")).toBe(0);
    expect(f.provider.listPendingApprovals()).toEqual([]);
  } finally { await f.dispose(); }
});

it("removes only the exact callback registration, including duplicate handlers", async () => {
  const f = await fixture();
  const first = vi.fn();
  const other = vi.fn();
  const removeFirst = f.provider.on("approval_request", first);
  const removeDuplicate = f.provider.on("approval_request", first);
  const removeOther = f.provider.on("approval_request", other);
  const sending = run(f.provider.sendTurn(request));
  try {
    await f.started;
    const one = f.permission();
    await Promise.resolve();
    expect(first).toHaveBeenCalledTimes(2);
    expect(other).toHaveBeenCalledTimes(1);
    removeFirst();
    removeFirst();
    const two = f.permission();
    await Promise.resolve();
    expect(first).toHaveBeenCalledTimes(3);
    expect(other).toHaveBeenCalledTimes(2);
    await run(f.provider.discardSession(request.sessionId));
    await Promise.all([one, two, sending]);
  } finally { removeDuplicate(); removeOther(); await f.dispose(); }
});

