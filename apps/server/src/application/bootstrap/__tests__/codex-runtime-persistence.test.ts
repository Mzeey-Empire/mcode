import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import { ProviderRuntimeEventSchema } from "@mcode/contracts/events/provider-runtime-event";
import type { TurnRequest } from "@mcode/contracts/providers/interfaces";
import { CanonicalAgentProgressFrameSchema, type CanonicalAgentProgressFrame } from "@mcode/contracts/models/canonical-agent-progress";
import { CodexLifecycle, createCodexProvider, makeCodexLifecycleLayer } from "@mcode/providers";
import { makeBoundaryRunner, runBoundary } from "@mcode/shared/effect";
import { ManagedRuntime } from "effect";
import { expect, it, vi } from "vitest";
import { CanonicalAgentWriterClient } from "../../../features/agents/canonical/canonical-agent-writer-client.js";
import { CanonicalAgentBoundary } from "../../../features/agents/canonical/canonical-agent-boundary.js";
import { CanonicalAgentStore } from "../../../features/agents/canonical/canonical-agent-store.js";
import type { CanonicalWriterRequest, CanonicalWriterResponse } from "../../../features/agents/canonical/canonical-agent-writer-protocol.js";
import { WorkerOwnedTurnRuntime } from "../../../features/agents/execution/worker-owned-turn-runtime.js";
import { AgentEventPublicationRegistry } from "../../../features/agents/orchestration/agent-event-publication-registry.js";
import { ProviderEventIngress, type ProviderEventIngressEvent } from "../../../features/providers/composition/provider-event-ingress.js";
import { runNativeCommand } from "../../../features/providers/composition/__tests__/native-command.js";
import {
  createProviderHostPorts,
  type WorkerOwnedProviderEventBatch,
  type WorkerOwnedProviderEventResult,
} from "../../../features/providers/composition/provider-host-ports.js";
import { SessionOccupancyRegistry } from "../../../features/session-occupancy/session-occupancy-registry.js";
import { runShutdownPhases } from "../../../runtime/lifecycle/shutdown-phases.js";
import { ApplicationDatabaseWriter } from "../../../runtime/persistence/sqlite/application-database-writer.js";
import { openMigratedTestDatabase } from "../../../runtime/persistence/sqlite/testing/migrated-test-database.js";
import { leaseWriterWorker } from "../../../runtime/persistence/sqlite/testing/reusable-writer-worker.js";
import { shutdownProviderResources } from "../provider-shutdown.js";

const native = vi.hoisted(() => ({
  children: [] as NodeChildProcess.ChildProcessWithoutNullStreams[],
  frames: [] as CanonicalAgentProgressFrame[],
  output: "",
}));
vi.mock("../../transport/push.js", () => ({
  broadcast: (channel: string, frame: unknown) => {
    if (channel === "agent.canonical") native.frames.push(CanonicalAgentProgressFrameSchema().parse(frame));
  },
  subscribedThreadIds: () => new Set<string>(),
}));
vi.mock("which", () => ({ default: async () => process.execPath }));
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof NodeChildProcess>();
  return {
    ...original,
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
          if (request.method === "turn/start") {
            send({ method: "item/started", params: { threadId: "native-thread", turnId: "native-turn",
              item: { type: "agentMessage", id: "answer", text: "", phase: "final_answer" } } });
            text("accepted output");
          }
          if (request.method === "turn/interrupt") {
            text("during teardown");
            send({ method: "turn/completed", params: { threadId: "native-thread",
              turn: { id: "native-turn", status: "interrupted", items: [] } } });
          }
        });
      `], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      child.stdout.on("data", (chunk: Buffer) => { native.output += chunk.toString(); });
      native.children.push(child);
      return child;
    },
  };
});

// Real database/execution workers plus a child process: CI 2.574 s, local 2.398 s;
// earlier loaded CI exceeded 5 s. Main has no equivalent case, but its real-worker
// restart checks already allow 30 s. This bounds cleanup, not a product deadline.
it("drains active Codex acceptance before ingress closes and persists it before the writer closes", async () => {
  const scratch = NodePath.resolve(".dev");
  NodeFS.mkdirSync(scratch, { recursive: true });
  const directory = NodeFS.mkdtempSync(NodePath.join(scratch, "codex-runtime-persistence-"));
  const dbPath = NodePath.join(directory, "app.sqlite");
  const db = openMigratedTestDatabase(dbPath);
  let releaseCommit: () => void = () => {};
  const commitGate = new Promise<void>((resolve) => { releaseCommit = resolve; });
  const saved: Extract<CanonicalWriterResponse, { kind: "accepted-appended" }>[] = [];
  const writes: Extract<CanonicalWriterRequest, { kind: "append-accepted" }>[] = [];
  let writesHeld = 0;
  class GatedDatabaseWriter extends ApplicationDatabaseWriter {
    override async sendCanonical(...args: Parameters<ApplicationDatabaseWriter["sendCanonical"]>) {
      if (args[0].kind === "append-accepted") {
        writes.push(args[0]);
        writesHeld++;
        await commitGate;
      }
      const response = await super.sendCanonical(...args);
      if (response.kind === "accepted-appended") {
        expect(response.operationId).toBe(args[0].operationId);
        expect(response.executionId).toBe(args[0].executionId);
        saved.push(response);
      }
      return response;
    }
  }
  const writer = new GatedDatabaseWriter(dbPath, leaseWriterWorker);
  const canonicalWriter = new CanonicalAgentWriterClient(writer);
  const canonical = new CanonicalAgentBoundary(db, writer, canonicalWriter, () => {});
  const publication = new AgentEventPublicationRegistry();
  publication.bind(() => {});
  const turns = new WorkerOwnedTurnRuntime(canonicalWriter, publication, canonical);
  const runtime = ManagedRuntime.make(makeCodexLifecycleLayer());
  const runner = makeBoundaryRunner(runtime);
  const codexLifecycle = await runner.run(CodexLifecycle);
  const execution = {
    threadId: "runtime-thread", turnId: "runtime-turn", executionId: "63093cff-69b8-4efb-82db-20a75f993612",
  };
  const now = "2026-12-09T10:00:00.000Z";
  const batches: WorkerOwnedProviderEventBatch[] = [];
  const receipts: WorkerOwnedProviderEventResult[] = [];
  const delivered: ProviderEventIngressEvent[] = [];
  const ingress = new ProviderEventIngress();
  let ingressClosed = false;
  let receiptsAtIngressClose: WorkerOwnedProviderEventResult[] = [];
  let enterPersistence: () => void = () => {};
  const persistenceEntered = new Promise<void>((resolve) => { enterPersistence = resolve; });
  const host = createProviderHostPorts({
    effect: { runner, codexLifecycle },
    occupancy: new SessionOccupancyRegistry({ now: Date.now }),
    runtime: { platform: "linux", architecture: "x64", nodeAbi: "127" },
    envService: { getEnv: () => ({}) },
    jobObject: { isWindowsJob: false },
    browser: { isConfigured: () => false, stage: async () => null, releaseSession: async () => {} },
    mcode: { attach: async () => null, close: async () => {} },
    grants: { tryConsume: () => false },
    turns: () => ({ open: async () => ({ kind: "declined", reason: "busy" }), settleBackgroundTool: async () => {} }),
    ingress,
    eventOwnership: {
      resolve: (executionId: string, providerId?: string) => {
        const route = turns.providerEvents.resolve(executionId, providerId);
        if (route.kind !== "worker") return route;
        return { ...route, submit: async (batch: WorkerOwnedProviderEventBatch) => {
          batches.push(batch);
          const receipt = await route.submit(batch);
          receipts.push(receipt);
          return receipt;
        } };
      },
    },
  } as never);
  const nativeProvider = createCodexProvider({
    // CI has no Codex CLI, so the version probe answers here instead of reaching the real process runner.
    host: { ...host, processes: { ...host.processes, run: async () => ({ stdout: "codex-cli 0.161.0", stderr: "" }) } },
    configuration: { cliPath: "codex", idleSessionTtlMs: 600_000 },
    codex: {
      settings: { get: () => ({ cliPath: "codex" }) },
      attachments: { persistGeneratedImageFromPath: () => { throw new Error("Unexpected image"); } },
      catalog: { listModels: async () => [], currentSkills: () => [], currentPrompts: () => [],
        refreshCustomPrompts: async () => ({ prompts: [] }), shutdown: async () => {} },
    },
  });
  const provider = nativeProvider;
  ingress.start({ resolveAll: () => [provider] }, {
    handleProjectedCommitted: (event) => { delivered.push(event); },
    handleProviderFileMutation: () => {}, handleProviderTurnDiff: () => {},
  });
  const request: TurnRequest<"codex"> = {
    ...execution, turnExecutionId: execution.executionId, sessionId: execution.threadId, workspaceId: "fixture",
    cwd: directory, message: "hello", model: "gpt-5.4", permissionMode: "supervised",
    approvalReviewMode: "manual", interactionMode: "build", providerOptions: {},
  };
  const routing = { ...execution, deliveryAttempt: 1 };
  const text = () => native.frames.flatMap((frame) => frame.phase === "live"
    ? frame.events.flatMap((event) => event.type === AgentEventType.TextDelta ? [event.delta] : []) : []);
  let shutdownWork: Promise<PromiseSettledResult<void>[]> | undefined;
  try {
    db.prepare("INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("fixture", "Fixture", directory, now, now);
    db.prepare("INSERT INTO threads (id, workspace_id, title, branch, provider, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(execution.threadId, "fixture", "Runtime", "main", "codex", now, now);
    await turns.whenReady();
    await turns.owner.start({ execution, ownerEpoch: 1, providerId: "codex", publishParentStart: true,
      parentLive: { planFeature: "none", precedingMessageId: "runtime-user" }, parentTurn: {
      thread: { id: execution.threadId, workspaceId: "fixture", providerId: "codex", createdAt: now },
      turnId: execution.turnId, executionId: execution.executionId, permissionMode: "supervised", providerIdentities: [],
      userMessage: { kind: "create", messageId: "runtime-user", content: "hello", sequence: 1 },
    } });
    turns.providerEvents.bindCommandPreparation(async (_execution, batch) => {
      const [draft] = batch.events;
      if (!draft || draft.payload.type !== "item.recorded") throw new Error("Expected Codex runtime observation");
      const { event } = ProviderRuntimeEventSchema().parse(draft.payload.item.payload.runtimeEvent);
      const outcome = event.type === "ended" ? event.outcome === "cancelled" ? "interrupted" : event.outcome
        : event.type === "turnComplete" ? "completed" : event.type === "error" ? "errored" : undefined;
      return {
        kind: "event", phase: batch.phase, nativeCursor: batch.nativeCursor ?? null,
        events: batch.events, deliveryAttempt: batch.deliveryAttempt,
        ...(outcome ? { terminalInput: {
          ...execution, providerId: "codex", providerIdentities: [], outcome,
          deliveryAttempt: batch.deliveryAttempt, projection: { kind: "writer-staged" as const },
        } } : {}),
      };
    });
    await turns.providerEvents.bind(execution, 1);
    await runNativeCommand(provider.sendTurn(request));
    await vi.waitFor(() => expect(text()).toEqual(["accepted output"]));
    await vi.waitFor(() => expect(writesHeld).toBe(1));
    const [child] = native.children;
    if (!child?.pid) throw new Error("Codex did not spawn a real child");
    const pid = child.pid;
    const disposal = runtime.dispose();
    const shutdown = runShutdownPhases({
      stopServices: async () => {
        await shutdownProviderResources({
          providers: nativeProvider, runner: { run: runBoundary }, codexLifecycle,
          ingress: { stopAdmissionAndDrain: async () => {
            expect(text()).toEqual(["accepted output", "during teardown"]);
            expect(receipts.map((receipt) => ({ batchId: receipt.batchId, attempt: receipt.deliveryAttempt, outcome: receipt.commit.outcome })))
              .toEqual(batches.map((batch) => ({ batchId: batch.batchId, attempt: 1, outcome: "accepted" })));
            receiptsAtIngressClose = [...receipts];
            await ingress.stopAdmissionAndDrain();
            ingressClosed = true;
          } },
          setPhase: () => {}, captureCleanupFailure: (cleanup) => cleanup(),
        });
        await publication.drain();
        await disposal;
      },
      persist: async (attemptsUntil) => {
        enterPersistence();
        await turns.close({ attemptsUntil });
        const accepted = receiptsAtIngressClose.at(-1)?.commit;
        if (accepted?.outcome !== "accepted") throw new Error("Expected accepted progress receipt");
        const acceptedWrite = writes.find((write) => write.input.through.epoch === accepted.progressPosition.epoch
          && write.input.through.sequence === accepted.progressPosition.sequence);
        if (!acceptedWrite) throw new Error("Last accepted position has no persistence request");
        expect(acceptedWrite.input.execution).toEqual(execution);
        const durable = saved.at(-1);
        expect(durable?.result.receipt.through).toEqual(accepted.progressPosition);
        expect(durable?.operationId).toBe(acceptedWrite.operationId);
        expect(durable?.result.receipt.operationId).toBe(acceptedWrite.operationId);
        expect(durable?.executionId).toBe(execution.executionId);
        await writer.close();
      },
      onServicesOverrun: () => { throw new Error("Provider shutdown overran"); },
    });
    shutdownWork = Promise.allSettled([disposal, shutdown]);
    await persistenceEntered;
    await vi.waitFor(() => expect(child.exitCode !== null || child.signalCode !== null).toBe(true));
    expect(saved).toEqual([]);
    expect(ingressClosed).toBe(true);
    releaseCommit();
    await expect(Promise.all([disposal, shutdown])).resolves.toEqual([undefined, undefined]);
    const recovery = new CanonicalAgentStore(db, () => {}).recoverThread(execution.threadId,
      { conversationRevision: Number.MAX_SAFE_INTEGER, rosterRevision: Number.MAX_SAFE_INTEGER });
    if (recovery.mode !== "snapshot") throw new Error("Expected durable conversation snapshot");
    expect(recovery.snapshot.state.items[`assistant-response-text:${execution.executionId}`]?.payload.content)
      .toBe("accepted outputduring teardown");
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    const beforeFence = [...native.frames];
    const deliveredBeforeFence = [...delivered];
    const batchesBeforeFence = [...batches];
    const receiptsBeforeFence = [...receipts];
    const savedBeforeFence = [...saved];
    const storedBeforeFence = db.prepare("SELECT COUNT(*) AS count FROM canonical_agent_events WHERE execution_id = ?").get(execution.executionId);
    child.stdout.emit("data", Buffer.from(JSON.stringify({ method: "item/agentMessage/delta", params: {
      threadId: "native-thread", turnId: "native-turn", itemId: "answer", delta: "after fence",
    } }) + "\n"));
    await runNativeCommand(provider.waitForCanonicalTurnEvents(routing));
    expect(native.frames).toEqual(beforeFence);
    expect(delivered).toEqual(deliveredBeforeFence);
    expect(batches).toEqual(batchesBeforeFence);
    expect(receipts).toEqual(receiptsBeforeFence);
    expect(saved).toEqual(savedBeforeFence);
    expect(db.prepare("SELECT COUNT(*) AS count FROM canonical_agent_events WHERE execution_id = ?").get(execution.executionId))
      .toEqual(storedBeforeFence);
  } finally {
    releaseCommit();
    await shutdownWork;
    await Promise.allSettled([runtime.dispose(), runNativeCommand(provider.shutdown())]);
    await ingress.stopAdmissionAndDrain();
    await turns.close();
    await writer.close();
    db.close(true);
    for (const child of native.children) child.kill();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);
