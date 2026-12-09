import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import type { ProviderRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Clock, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearVersionCache } from "../../private/codex/codex-version.js";
import { CodexProvider, stubEnvService } from "./codex-provider-test-fixture.js";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn,
  spawnSync: () => ({ status: 0, stdout: "codex-cli 0.150.0", stderr: "" }),
}));
vi.mock("which", () => ({ default: async () => "/usr/bin/codex" }));

interface RpcRequest { id?: number; method: string; params?: { turnId?: string } }

class NativeProcess extends NodeEvents.EventEmitter {
  readonly stdin = new NodeStream.PassThrough();
  readonly stdout = new NodeStream.PassThrough();
  readonly stderr = new NodeStream.PassThrough();
  readonly requests: RpcRequest[] = [];
  readonly kill = vi.fn(() => { setImmediate(() => this.emit("exit", 0, null)); return true; });
  initialize: RpcRequest | undefined;
  holdInitialize = false;
  private buffer = "";
  private turns = 0;

  constructor() {
    super();
    this.once("exit", () => this.stdout.end());
    this.stdin.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString();
      const lines = this.buffer.split("\n");
      this.buffer = lines.pop() ?? "";
      for (const line of lines) this.respond(JSON.parse(line));
    });
  }

  private respond(request: RpcRequest): void {
    this.requests.push(request);
    if (request.id === undefined) return;
    if (request.method === "initialize" && this.holdInitialize) { this.initialize = request; return; }
    const result = request.method === "thread/start" || request.method === "thread/resume"
      ? { thread: { id: "native-thread" } }
      : request.method === "turn/start" ? { turn: { id: `native-turn-${++this.turns}` } } : {};
    this.stdout.write(JSON.stringify({ id: request.id, result }) + "\n");
    if (request.method === "turn/interrupt" && request.params?.turnId) this.complete(request.params.turnId, "interrupted");
  }

  releaseInitialize(): void {
    if (!this.initialize) throw new Error("No pending initialize request");
    this.stdout.write(JSON.stringify({ id: this.initialize.id, result: {} }) + "\n");
    this.initialize = undefined;
  }

  complete(turnId = `native-turn-${this.turns}`, status = "completed"): void {
    this.stdout.write(JSON.stringify({ method: "turn/completed", params: {
      threadId: "native-thread", turn: { id: turnId, status, items: [] },
    } }) + "\n");
  }
}

const request: TurnRequest<"codex"> = {
  turnId: "turn-1", turnExecutionId: "63093cff-69b8-4efb-82db-20a75f993612", sessionId: "mcode-pool-proof",
  threadId: "pool-proof", workspaceId: "fixture", cwd: process.cwd(), message: "hello",
  model: "gpt-5.4", permissionMode: "supervised", approvalReviewMode: "manual", interactionMode: "build", providerOptions: {},
};
const nextRequest = { ...request, turnId: "turn-2", turnExecutionId: "1d7f7a1e-58a1-4d0b-9a55-4f4b3c0f6a10" };

async function fixture(holdInitialize = false) {
  const scope = await runBoundary(Scope.make());
  const clock = await runBoundary(TestClock.make().pipe(Effect.provideService(Scope.Scope, scope)));
  const runner: BoundaryRunner<never> = {
    run: (effect) => runBoundary(effect.pipe(Effect.provideService(Clock.Clock, clock))),
    start: (effect) => startBoundary(effect.pipe(Effect.provideService(Clock.Clock, clock))),
  };
  const children: NativeProcess[] = [];
  spawn.mockImplementation(() => {
    const child = new NativeProcess();
    child.holdInitialize = holdInitialize;
    children.push(child);
    setImmediate(() => child.emit("spawn"));
    return child;
  });
  const provider = new CodexProvider(
    { get: async () => ({ provider: { cli: { codex: "codex" } } }) }, stubEnvService(),
    { persistGeneratedImageFromPath: () => { throw new Error("Unexpected image"); } },
    { listModels: async () => [], currentSkills: () => [], currentPrompts: () => [],
      refreshCustomPrompts: async () => ({ prompts: [] }), shutdown: async () => {} },
    undefined, undefined, undefined, undefined, { runner },
  );
  const events: ProviderRuntimeEvent[] = [];
  provider.observeCanonicalEvents((event) => events.push(event));
  const ended = (executionId: string, outcome: "completed" | "cancelled") => expect(events).toContainEqual({
    deliveryAttempt: 1, event: { type: AgentEventType.Ended, threadId: request.threadId, turnExecutionId: executionId, outcome },
  });
  const complete = async (child: NativeProcess, executionId: string) => {
    await vi.waitFor(() => expect(child.requests.filter(({ method }) => method === "turn/start")).toHaveLength(1));
    child.complete();
    await vi.waitFor(() => ended(executionId, "completed"));
  };
  return { provider, children, complete, ended, advance: (ms: number) => runner.run(clock.adjust(ms)),
    dispose: async () => { await provider.shutdown(); await runBoundary(Scope.close(scope, Exit.void)); } };
}

afterEach(() => { vi.clearAllMocks(); clearVersionCache(); });

describe("Codex shared session runtime", () => {
  it("cancels a waiter during acquisition and completes the next turn on the same spawn", async () => {
    const f = await fixture(true);
    let child: NativeProcess | undefined;
    try {
      const first = f.provider.sendTurn(request);
      await vi.waitFor(() => expect(f.children).toHaveLength(1));
      child = f.children[0];
      if (!child) throw new Error("Codex did not spawn");
      await vi.waitFor(() => expect(child?.requests.map(({ method }) => method)).toContain("initialize"));
      await f.provider.stopSession(request.sessionId);
      // The facade translates its aborted acquisition into a cancelled event.
      await expect(first).resolves.toBeUndefined();
      await vi.waitFor(() => f.ended(request.turnExecutionId, "cancelled"));
      expect(child.requests.filter(({ method }) => method === "turn/start")).toEqual([]);
      expect(child.kill).not.toHaveBeenCalled();
      const second = f.provider.sendTurn(nextRequest);
      child.releaseInitialize();
      await second;
      await f.complete(child, nextRequest.turnExecutionId);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(child.kill).not.toHaveBeenCalled();
    } finally {
      if (child?.initialize) child.releaseInitialize();
      await f.dispose();
    }
  });

  it("keeps a session at its idle TTL, evicts at the next sweep and respawns for the next turn", async () => {
    const f = await fixture();
    try {
      await f.provider.sendTurn(request);
      const child = f.children[0];
      if (!child) throw new Error("Codex did not spawn");
      await f.complete(child, request.turnExecutionId);
      await f.advance(600_000);
      expect(child.kill).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledTimes(1);
      await f.advance(60_000);
      await vi.waitFor(() => expect(child.kill).toHaveBeenCalledTimes(1));
      await f.provider.sendTurn(nextRequest);
      const fresh = f.children[1];
      if (!fresh) throw new Error("Codex did not respawn after eviction");
      await f.complete(fresh, nextRequest.turnExecutionId);
      expect(spawn).toHaveBeenCalledTimes(2);
    } finally { await f.dispose(); }
  });
});
