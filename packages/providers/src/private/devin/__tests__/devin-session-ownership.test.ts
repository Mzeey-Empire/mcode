import { ClientSideConnection, ndJsonStream, type Client, type PromptResponse } from "@agentclientprotocol/sdk";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Clock, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import * as NodeChildProcess from "node:child_process";
import * as NodeStream from "node:stream";
import { expect, it, vi } from "vitest";
import which from "which";
import { mockShutdownHost } from "../../__tests__/helpers/mock-shutdown-host.js";
import { AcpSessionRuntime } from "../../protocols/acp/acp-session-runtime.js";
import { createTestDevinProvider } from "./test-provider.js";

vi.mock("which", () => ({ default: vi.fn(async () => "devin") }));

const request: TurnRequest<"devin"> = {
  turnId: "turn", turnExecutionId: "11111111-1111-4111-8111-111111111111", sessionId: "session",
  workspaceId: "workspace", threadId: "thread", cwd: ".", message: "work",
  model: "swe-2", permissionMode: "default", approvalReviewMode: "manual",
  interactionMode: "build", providerOptions: {},
};

async function fixture() {
  const scope = Scope.makeUnsafe();
  const clock = await runBoundary(TestClock.make().pipe(Effect.provideService(Scope.Scope, scope)));
  const runner: BoundaryRunner<never> = {
    run: (effect) => runBoundary(effect.pipe(Effect.provideService(Clock.Clock, clock))),
    start: (effect) => startBoundary(effect.pipe(Effect.provideService(Clock.Clock, clock))),
  };
  const children: { child: NodeChildProcess.ChildProcess; client: Client; connection: ClientSideConnection; close: () => Promise<void> }[] = [];
  const promptStarted = Promise.withResolvers<void>();
  const heldPrompt = Promise.withResolvers<PromptResponse>();
  const events: string[] = [];
  const host = mockShutdownHost(({ event }) => { events.push(event.type); });
  const ownerScope = Scope.forkUnsafe(scope);
  const closeOwner = () => runner.run(Scope.close(ownerScope, Exit.void));
  // Close the owner directly to exercise scope propagation without facade cleanup.
  host.effect = { runner, acpLifecycle: { scope: ownerScope, runner, own: () => {}, close: closeOwner } };
  host.environment = { snapshot: () => ({ WINDSURF_API_KEY: "test-key" }) };
  const killed: number[] = [];
  host.processes.terminateTree = async (pid) => {
    killed.push(pid);
    const transport = children.find(({ child }) => child.pid === pid);
    if (transport) await transport.close();
  };
  const originalStart = AcpSessionRuntime.start;
  const start = vi.spyOn(AcpSessionRuntime, "start").mockImplementation((options) => originalStart({
    ...options,
    transportFactory: async (_spec, client) => {
      const child = new NodeChildProcess.ChildProcess();
      child.stderr = new NodeStream.PassThrough();
      Object.defineProperty(child, "pid", { value: 100 + children.length });
      const input = new TransformStream<Uint8Array, Uint8Array>();
      const output = new TransformStream<Uint8Array, Uint8Array>();
      const writer = output.writable.getWriter();
      const connection = new ClientSideConnection(() => client, ndJsonStream(input.writable, output.readable));
      vi.spyOn(connection, "initialize").mockResolvedValue({ protocolVersion: 1, agentCapabilities: {} });
      vi.spyOn(connection, "authenticate").mockResolvedValue({});
      vi.spyOn(connection, "newSession").mockResolvedValue({ sessionId: "native" });
      vi.spyOn(connection, "setSessionConfigOption").mockResolvedValue({ configOptions: [] });
      vi.spyOn(connection, "cancel").mockResolvedValue();
      const first = children.length === 0;
      vi.spyOn(connection, "prompt").mockImplementation(async () => {
        if (!first) return { stopReason: "end_turn" };
        promptStarted.resolve();
        return heldPrompt.promise;
      });
      let closing: Promise<void> | undefined;
      children.push({ child, client, connection, close: () => closing ??= (async () => {
        child.exitCode = 0;
        child.emit("exit", 0, null);
        await writer.close();
      })() });
      return { child, connection };
    },
  }));
  const provider = createTestDevinProvider(host, { settings: { get: getDefaultSettings } }, 60_000);
  return {
    provider, children, killed, events, closeOwner, promptStarted: promptStarted.promise,
    releasePrompt: () => heldPrompt.resolve({ stopReason: "cancelled" }),
    advance: (ms: number) => runner.run(clock.adjust(ms)),
    deadlines: () => clock.stateUnsafe().sleeps.map(([deadline]) => deadline),
    dispose: async () => {
      heldPrompt.resolve({ stopReason: "cancelled" });
      try { await provider.shutdown(); } finally {
        start.mockRestore();
        vi.mocked(which).mockClear();
        await runBoundary(Scope.close(scope, Exit.void));
      }
    },
  };
}

it("keeps the ignored-cancel child until ten seconds, then warms its replacement", async () => {
  const f = await fixture();
  try {
    const sending = f.provider.sendTurn(request);
    await f.promptStarted;
    const stopping = f.provider.stopSession(request.sessionId);
    await f.advance(0);
    expect(f.deadlines()).toContain(10_000);
    await f.advance(9_999);
    expect(f.killed).toEqual([]);
    expect(f.children).toHaveLength(1);
    await f.advance(1);
    await stopping;
    await sending;
    await f.advance(0);
    expect(f.killed).toContain(100);
    expect(f.children).toHaveLength(2);
    expect(f.deadlines()).not.toContain(10_000);
  } finally { await f.dispose(); }
});

it("gives a follow-up three seconds to reuse a draining child before replacing it", async () => {
  const f = await fixture();
  try {
    const sending = f.provider.sendTurn(request);
    await f.promptStarted;
    const stopping = f.provider.stopSession(request.sessionId);
    const next = f.provider.sendTurn({ ...request, turnId: "next", turnExecutionId: "22222222-2222-4222-8222-222222222222" });
    await f.advance(0);
    expect(f.deadlines()).toContain(3_000);
    await f.advance(2_999);
    expect(f.killed).toEqual([]);
    expect(f.children).toHaveLength(1);
    await f.advance(1);
    await Promise.all([sending, stopping, next]);
    expect(f.killed).toContain(100);
    expect(f.children).toHaveLength(2);
    expect(f.deadlines()).not.toContain(10_000);
    expect(f.deadlines()).not.toContain(3_000);
  } finally { await f.dispose(); }
});

it.each(["settles", "closes"])("removes both deadlines when their turn %s without a late replacement", async (outcome) => {
  const f = await fixture();
  try {
    const sending = f.provider.sendTurn(request);
    await f.promptStarted;
    const stopping = f.provider.stopSession(request.sessionId);
    const next = outcome === "settles"
      ? undefined
      : f.provider.sendTurn({ ...request, turnId: "next", turnExecutionId: "22222222-2222-4222-8222-222222222222" });
    await f.advance(0);
    if (outcome === "settles") f.releasePrompt();
    else await f.provider.discardSession(request.sessionId);
    await Promise.all([sending, stopping, next]);
    await f.provider.shutdown();
    expect(f.deadlines()).toEqual([]);
    const before = [...f.killed];
    await f.advance(60_000);
    expect(f.killed).toEqual(before);
    expect(f.deadlines()).toEqual([]);
  } finally { await f.dispose(); }
});

it.each(["session", "owner"])("cancels concurrent permissions on %s close, removes registrations and rejects late requests", async (closing) => {
  const f = await fixture();
  const resolved: unknown[] = [];
  f.provider.on("approval_resolved", ({ outcome }) => { resolved.push(outcome); });
  const permission = { sessionId: "native", toolCall: { toolCallId: "tool", title: "Bash" },
    options: [{ kind: "allow_once" as const, name: "Run", optionId: "once" }] };
  try {
    const sending = f.provider.sendTurn(request);
    await f.promptStarted;
    const { client, child } = f.children[0]!;
    const first = client.requestPermission(permission);
    const second = client.requestPermission({ ...permission, toolCall: { toolCallId: "second" } });
    await f.advance(0);
    expect(f.provider.listPendingApprovals()).toHaveLength(2);
    if (closing === "session") await f.provider.discardSession(request.sessionId);
    else {
      await f.closeOwner();
      f.releasePrompt();
    }
    await sending;
    await expect(first).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    await expect(second).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    await expect(client.requestPermission(permission)).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    expect(f.provider.listPendingApprovals()).toEqual([]);
    expect(resolved).toEqual(Array.from({ length: 2 }, () => ({ status: "cancelled", reason: "session_stopped" })));
    expect(f.events.filter((event) => event === "approvalDecided")).toEqual(["approvalDecided", "approvalDecided"]);
    expect(child.listenerCount("exit")).toBe(0);
    expect(child.stderr?.listenerCount("data")).toBe(0);
  } finally { await f.dispose(); }
});
