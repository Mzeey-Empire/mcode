import * as NodeChildProcess from "node:child_process";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import type { ProviderRuntimeEvent } from "@mcode/contracts/events/provider-runtime-event";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { makeBoundaryRunner } from "@mcode/shared/effect";
import { ManagedRuntime } from "effect";
import { expect, it, vi } from "vitest";
import { CodexLifecycle, makeCodexLifecycleLayer } from "../../codex-lifecycle.js";
import type { ProviderEventBatch, ProviderEventSubmissionReceipt } from "../../host-ports.js";
import type { CodexAppServer } from "../../private/codex/codex-app-server.js";
import { CodexProvider, stubEnvService } from "./codex-provider-test-fixture.js";

const { children } = vi.hoisted(() => ({ children: [] as NodeChildProcess.ChildProcessWithoutNullStreams[] }));
vi.mock("which", () => ({ default: async () => process.execPath }));
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof NodeChildProcess>();
  return {
    ...original,
    spawnSync: () => ({ status: 0, stdout: "codex-cli 0.161.0", stderr: "" }),
    spawn: () => {
      const child = original.spawn(process.execPath, ["-e", `
        const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
        const text = (delta) => send({ method: "item/agentMessage/delta",
          params: { threadId: "native-thread", turnId: "native-turn", itemId: "answer", delta } });
        require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
          const request = JSON.parse(line);
          if (request.method === "config/read" || request.method === "model/list") return;
          if (request.id) send({ id: request.id, result: request.method === "thread/start"
            ? { thread: { id: "native-thread" } } : request.method === "turn/start"
            ? { turn: { id: "native-turn" } } : {} });
          if (request.method === "turn/start") text("accepted output");
          if (request.method === "turn/interrupt") {
            text("during teardown");
            send({ method: "turn/completed", params: { threadId: "native-thread",
              turn: { id: "native-turn", status: "interrupted", items: [] } } });
          }
        });
      `], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      children.push(child);
      return child;
    },
  };
});

it("disposes an active Codex session, settles RPCs and drains accepted receipts before fencing output", async () => {
  const runtime = ManagedRuntime.make(makeCodexLifecycleLayer());
  const runner = makeBoundaryRunner(runtime);
  const lifecycle = await runner.run(CodexLifecycle);
  let server: CodexAppServer | undefined;
  let textObserved = false;
  class RuntimeProvider extends CodexProvider {
    override async spawn(args: Parameters<CodexProvider["spawn"]>[0]) {
      const spawned = await super.spawn(args);
      server = spawned.state.server;
      server.on("notification", ({ method }: { method: string }) => {
        if (method === "item/agentMessage/delta") textObserved = true;
      });
      return spawned;
    }
  }
  const batches: ProviderEventBatch[] = [];
  const receipts: ProviderEventSubmissionReceipt[] = [];
  const events: ProviderRuntimeEvent[] = [];
  let releaseReceipt: () => void = () => {};
  const receiptGate = new Promise<void>((resolve) => { releaseReceipt = resolve; });
  const provider = new RuntimeProvider(
    { get: async () => ({ provider: { cli: { codex: "codex" } } }) }, stubEnvService(),
    { persistGeneratedImageFromPath: () => { throw new Error("Unexpected image"); } },
    { listModels: async () => [], currentSkills: () => [], currentPrompts: () => [],
      refreshCustomPrompts: async () => ({ prompts: [] }), shutdown: async () => {} },
    undefined, undefined,
    { submit: async (batch) => {
      batches.push(batch);
      await receiptGate;
      const receipt: ProviderEventSubmissionReceipt = {
        commit: { outcome: "committed", conversationRevision: receipts.length + 1, rosterRevision: 0,
          acceptedThrough: receipts.length + 1, durableThrough: receipts.length + 1, eventCount: batch.events.length },
        delivery: { ingress: "queued" },
      };
      receipts.push(receipt);
      return receipt;
    } },
    undefined, { runner, codexLifecycle: lifecycle },
  );
  provider.observeCanonicalEvents((event) => { events.push(event); });
  const request: TurnRequest<"codex"> = {
    turnId: "turn", turnExecutionId: "63093cff-69b8-4efb-82db-20a75f993612", sessionId: "runtime-session",
    threadId: "runtime-thread", workspaceId: "fixture", cwd: process.cwd(), message: "hello",
    model: "gpt-5.4", permissionMode: "supervised", approvalReviewMode: "manual", interactionMode: "build", providerOptions: {},
  };
  try {
    await provider.sendTurn(request);
    await vi.waitFor(() => expect(batches).toHaveLength(1));
    await vi.waitFor(() => expect(textObserved).toBe(true));
    if (!server) throw new Error("Codex did not acquire a session");
    const activeServer = server;
    const pid = activeServer.pid;
    if (pid === undefined) throw new Error("Codex did not spawn a real child");
    const pending = Promise.allSettled([activeServer.readConfig(process.cwd()), activeServer.listModels()]);
    let disposed = false;
    const disposal = runtime.dispose().then(() => { disposed = true; });
    await vi.waitFor(() => expect(activeServer.isAlive).toBe(false));
    expect(disposed).toBe(false);
    expect((await pending).map((result) => result.status)).toEqual(["rejected", "rejected"]);
    releaseReceipt();
    await disposal;
    expect(receipts.map((receipt) => receipt.commit.outcome)).toEqual(batches.map(() => "committed"));
    expect(batches.map((batch) => ({ execution: batch.executionId, attempt: batch.deliveryAttempt })))
      .toEqual(batches.map(() => ({ execution: request.turnExecutionId, attempt: 1 })));
    expect(events.filter((event) => event.event.type === AgentEventType.TextDelta).map((event) => event.event))
      .toMatchObject([{ delta: "accepted output" }, { delta: "during teardown" }]);
    let exitError: unknown;
    try { process.kill(pid, 0); } catch (error) { exitError = error; }
    expect(exitError).toHaveProperty("code", "ESRCH");
    const delivered = events.length;
    activeServer.emit("notification", { method: "item/agentMessage/delta", params: {
      threadId: "native-thread", turnId: "native-turn", itemId: "answer", delta: "after fence",
    } });
    await provider.flushCanonicalEvents();
    expect(events).toHaveLength(delivered);
  } finally {
    releaseReceipt();
    await runtime.dispose();
    await provider.shutdown();
    for (const child of children) child.kill();
  }
});
