import * as NodeChildProcess from "node:child_process";
import * as NodeStream from "node:stream";
import { ClientSideConnection, ndJsonStream } from "@agentclientprotocol/sdk";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { Clock, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import type { ProviderHostPorts } from "../../../host-ports.js";
import { AcpSessionRuntime } from "../../protocols/acp/acp-session-runtime.js";
import { createTestCursorProvider } from "./test-provider.js";

const rpcRequestSchema = z.object({ id: z.union([z.string(), z.number()]).optional(), method: z.string().optional() });

async function setup() {
  const scope = Scope.makeUnsafe();
  const clock = await runBoundary(TestClock.make().pipe(Effect.provideService(Scope.Scope, scope)));
  const children = new Map<number, () => void>();
  const host: ProviderHostPorts = {
    runtime: { platform: "linux", architecture: "x64", nodeAbi: "127" },
    effect: { runner: {
      run: (effect) => runBoundary(effect.pipe(Effect.provideService(Clock.Clock, clock))),
      start: (effect) => startBoundary(effect.pipe(Effect.provideService(Clock.Clock, clock))),
    } },
    occupancy: { read: () => ({ held: false, lastActivityAt: null, lastUserTurnAt: null }), openSession: () => 1, closeSession: () => {}, nativeChanged: () => {} },
    environment: { snapshot: () => ({}) },
    processes: {
      open: () => { throw new Error("This test injects the ACP transport"); },
      run: async () => { throw new Error("This test does not run buffered commands"); },
      attach: () => {}, terminateTree: async (pid) => { children.get(pid)?.(); },
    },
    browser: {
      isConfigured: () => false, releaseSession: () => 0,
      stage: () => ({ leaseId: "lease", expiresAt: 60_000 }),
      issue: () => null,
      refresh: () => ({ ok: false, leaseId: "lease", reason: "unconfigured" }),
      release: () => ({ leaseId: "lease", released: false }),
      revokeCredential: () => false,
    },
    mcode: { attach: async () => null, close: async () => {} },
    grants: { consume: () => false },
    events: { submit: async () => ({ commit: { outcome: "committed", conversationRevision: 1, rosterRevision: 1, acceptedThrough: 1, durableThrough: 1, eventCount: 1 }, delivery: { ingress: "queued" } }) },
  };
  const prompt = vi.fn(async () => ({ stopReason: "end_turn" }));
  const originalStart = AcpSessionRuntime.start;
  const start = vi.spyOn(AcpSessionRuntime, "start").mockImplementation((options) => originalStart({
    ...options,
    transportFactory: async (_spec, client) => {
      const child = new NodeChildProcess.ChildProcess();
      child.pid = 101 + children.size;
      const input = new NodeStream.PassThrough();
      const output = new NodeStream.PassThrough();
      child.stdin = input;
      child.stdout = output;
      children.set(child.pid, () => { output.end(); child.emit("exit", 0, null); });
      input.on("data", (chunk: Buffer) => {
        const request = rpcRequestSchema.parse(JSON.parse(chunk.toString()));
        const respond = (result: unknown) => { output.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n"); };
        if (request.method === "initialize") respond({ protocolVersion: 1, agentCapabilities: {} });
        else if (request.method === "session/new") respond({ sessionId: "native" });
        else if (request.method === "session/prompt") void prompt().then(respond);
        else if (request.id !== undefined) respond({});
      });
      return { child, connection: new ClientSideConnection(() => client, ndJsonStream(NodeStream.Writable.toWeb(input), NodeStream.Readable.toWeb(output))) };
    },
  }));
  const provider = createTestCursorProvider(host, { settings: { get: () => getDefaultSettings() }, skills: { list: async () => [] } }, 60_000);
  return { clock, provider, prompt, close: async () => {
    await provider.shutdown();
    start.mockRestore();
    await runBoundary(Scope.close(scope, Exit.void));
  } };
}

function turn(execution: string): TurnRequest<"cursor"> {
  return { sessionId: "session", threadId: "thread", workspaceId: "workspace", turnId: execution, turnExecutionId: execution,
    message: "hello", cwd: ".", model: "cursor-model", permissionMode: "default", interactionMode: "build", providerOptions: {} };
}

it.each([9_999, 10_000])("pending stop expires at ten seconds, elapsed %s", async (elapsed) => {
  const test = await setup();
  try {
    await test.provider.stopSession("session");
    expect(test.clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).toContain(10_000);
    await runBoundary(test.clock.adjust(elapsed));
    await test.provider.sendTurn(turn("first"));
    expect(test.prompt).toHaveBeenCalledTimes(elapsed < 10_000 ? 0 : 1);
  } finally { await test.close(); }
});

it("session closure removes a pending-stop timer", async () => {
  const test = await setup();
  try {
    await test.provider.stopSession("session");
    expect(test.clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).toContain(10_000);
    await test.provider.sendTurn(turn("stopped-before-open"));
    expect(test.prompt).toHaveBeenCalledTimes(0);
    expect(test.clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).not.toContain(10_000);
    await runBoundary(test.clock.adjust(10_000));
    await test.provider.sendTurn(turn("after-close"));
    expect(test.prompt).toHaveBeenCalledTimes(1);
  } finally { await test.close(); }
});

it("a healthy stop drain cancels its losing three-second timer", async () => {
  const test = await setup();
  let finish = () => {};
  test.prompt.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ stopReason: "cancelled" }); }));
  try {
    const sending = test.provider.sendTurn(turn("first"));
    await vi.waitFor(() => expect(test.prompt).toHaveBeenCalledTimes(1));
    await test.provider.stopSession("session");
    const followUp = test.provider.sendTurn(turn("second"));
    await vi.waitFor(() => expect(test.clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).toContain(3_000));
    finish();
    await Promise.all([sending, followUp]);
    expect(test.prompt).toHaveBeenCalledTimes(2);
    expect(test.clock.stateUnsafe().sleeps.map(([deadline]) => deadline)).not.toContain(3_000);
  } finally { finish(); await test.close(); }
});
