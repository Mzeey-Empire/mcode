import * as NodeChildProcess from "node:child_process";
import * as NodeStream from "node:stream";
import { ClientSideConnection, ndJsonStream } from "@agentclientprotocol/sdk";
import { getDefaultSettings } from "@mcode/contracts/models/settings";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { Exit, Scope } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ProviderHostPorts } from "../../../../host-ports.js";
import { AcpSessionRuntime } from "../../../protocols/acp/acp-session-runtime.js";
import { CursorAcpClientBridge } from "../../acp/cursor-acp-client-bridge.js";
import { CursorAcpProcessSpawner } from "../cursor-acp-process-spawner.js";

const requestSchema = z.object({ id: z.union([z.string(), z.number()]), method: z.string() });

afterEach(() => vi.restoreAllMocks());

function setup(failInitialize: boolean) {
  const scope = Scope.makeUnsafe();
  const settings = getDefaultSettings();
  const opening = new Map<string, AcpSessionRuntime>();
  const child = new NodeChildProcess.ChildProcess();
  child.pid = 123;
  const input = new NodeStream.PassThrough();
  const output = new NodeStream.PassThrough();
  child.stdin = input;
  child.stdout = output;
  child.stderr = new NodeStream.PassThrough();
  const terminateTree = vi.fn(async () => {
    child.exitCode = 0;
    output.end();
    child.emit("exit", 0, null);
  });
  const host: ProviderHostPorts = {
    runtime: { platform: "linux", architecture: "x64", nodeAbi: "127" },
    effect: { runner: { run: runBoundary, start: startBoundary } },
    occupancy: { read: () => ({ held: false, lastActivityAt: null, lastUserTurnAt: null }), openSession: () => 1, closeSession: () => {}, nativeChanged: () => {} },
    environment: { snapshot: () => ({}) },
    processes: {
      open: () => { throw new Error("ACP transport is injected"); },
      run: async () => { throw new Error("No buffered command is expected"); },
      attach: () => {}, terminateTree,
    },
    browser: {
      isConfigured: () => false, releaseSession: () => 0,
      stage: () => ({ leaseId: "lease", expiresAt: 60_000 }), issue: () => null,
      refresh: () => ({ ok: false, leaseId: "lease", reason: "unconfigured" }),
      release: () => ({ leaseId: "lease", released: false }), revokeCredential: () => false,
    },
    mcode: { attach: async () => null, close: async () => {} },
    grants: { consume: () => false },
    events: { submit: async () => { throw new Error("Spawner does not publish canonical events"); } },
  };
  input.on("data", (chunk: Buffer) => {
    const request = requestSchema.parse(JSON.parse(chunk.toString()));
    output.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...(failInitialize
      ? { error: { code: -32001, message: "initialization refused" } }
      : { result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } }),
    }) + "\n");
  });
  const originalStart = AcpSessionRuntime.start;
  vi.spyOn(AcpSessionRuntime, "start").mockImplementation((options) => originalStart({
    ...options,
    transportFactory: async (_spec, client) => ({
      child,
      connection: new ClientSideConnection(() => client, ndJsonStream(NodeStream.Writable.toWeb(input), NodeStream.Readable.toWeb(output))),
    }),
  }));
  const bridge = new CursorAcpClientBridge({
    settings: { get: () => settings }, publishEvent: () => {}, publishNativeTurnDiff: () => {},
    emitApprovalRequest: () => {}, emitApprovalResolved: () => {}, emitPlanCaptured: () => {},
  });
  const onChildExit = vi.fn();
  const spawner = new CursorAcpProcessSpawner({
    host, bridge, getSettings: () => settings, getEnvironment: () => ({}),
    getBrowserContext: () => undefined, sessionScope: () => scope,
    waitForOutputCapacity: async () => {},
    registerOpening: (sessionId, runtime) => { opening.set(sessionId, runtime); },
    clearOpening: (sessionId, runtime) => { if (opening.get(sessionId) === runtime) opening.delete(sessionId); },
    onChildExit,
  });
  return { spawner, child, opening, onChildExit, terminateTree,
    close: () => runBoundary(Scope.close(scope, Exit.void)),
  };
}

it("failed handshake releases the opening runtime, child and listeners while preserving the ACP error", async () => {
  const test = setup(true);
  try {
    await expect(test.spawner.spawnOneCli("cursor-agent", "session", "thread", ".", "default", "identity"))
      .rejects.toMatchObject({ code: -32001, message: "initialization refused" });
    expect(test.opening.size).toBe(0);
    expect(test.child.listenerCount("exit")).toBe(0);
    expect(test.child.listenerCount("error")).toBe(0);
    expect(test.child.stderr?.listenerCount("data")).toBe(0);
    expect(test.terminateTree).toHaveBeenCalledExactlyOnceWith(123);
    expect(test.onChildExit).toHaveBeenCalledTimes(0);
  } finally { await test.close(); }
});

it("session closure releases a successful spawn and prevents stale exit callbacks", async () => {
  const test = setup(false);
  try {
    const entry = await test.spawner.spawnOneCli("cursor-agent", "session", "thread", ".", "default", "identity");
    expect(entry.supportsHttpMcp).toBe(true);
    expect(test.opening.get("session")).toBe(entry.acpRuntime);
    test.child.stderr?.emit("data", Buffer.from(Array.from({ length: 52 }, (_, i) => `line ${i}`).join("\n")));
    expect(entry.stderrTailLines).toEqual(Array.from({ length: 48 }, (_, i) => `line ${i + 4}`));
    await test.close();
    await test.close();
    test.child.emit("exit", 0, null);
    test.child.stderr?.emit("data", Buffer.from("late stderr"));
    expect(test.opening.size).toBe(0);
    expect(test.child.listenerCount("exit")).toBe(0);
    expect(test.child.stderr?.listenerCount("data")).toBe(0);
    expect(entry.stderrTailLines).toEqual(Array.from({ length: 48 }, (_, i) => `line ${i + 4}`));
    expect(test.terminateTree).toHaveBeenCalledExactlyOnceWith(123);
    expect(test.onChildExit).toHaveBeenCalledTimes(0);
  } finally { await test.close(); }
});
