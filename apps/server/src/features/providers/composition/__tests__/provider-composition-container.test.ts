import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Database } from "bun:sqlite";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import type { ProviderHostPorts } from "@mcode/providers";

import { openDatabase } from "../../../../runtime/persistence/sqlite/database.js";
import { runBoundary } from "@mcode/shared/effect";
import { Effect } from "effect";
import { ProviderOperationFailed } from "@mcode/providers";
import { shutdownProviderResources } from "../../../../application/bootstrap/provider-shutdown.js";
import { runNativeCommand } from "./native-command.js";
import { type ProviderEventIngressEvent } from "../provider-event-ingress.js";

import { createAgentTestComposition, closeAgentTestComposition } from "../../../agents/__tests__/agent-composition-fixture.js";

const NOW = "2026-08-28T12:00:00.000Z";

function seedThread(db: Database, workspacePath: string): void {
  db.prepare(
    "INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run("workspace-1", "Workspace", workspacePath, NOW, NOW);
  db.prepare(
    "INSERT INTO threads (id, workspace_id, title, branch, provider, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("thread-1", "workspace-1", "Thread", "main", "cursor", NOW, NOW);
}

function runtimeBatch(executionId: string): Parameters<ProviderHostPorts["events"]["submit"]>[0] {
  return {
    threadId: "thread-1",
    turnId: "turn-1",
    executionId,
    batchId: "cursor:runtime-event-1",
    deliveryAttempt: 1,
    phase: "running",
    events: [{
      eventId: "cursor:runtime-event-1",
      routing: {
        threadId: "thread-1",
        turnId: "turn-1",
        executionId,
        itemId: "cursor:runtime-item-1",
      },
      sourceProviderId: "cursor",
      sourceIdentities: [],
      sourceSequence: 1,
      payload: {
        type: "item.recorded",
        item: {
          id: "cursor:runtime-item-1",
          threadId: "thread-1",
          turnId: "turn-1",
          kind: "system",
          providerIdentities: [],
          payload: {
            projection: "providerRuntimeEvent",
            runtimeEvent: {
              event: {
                type: AgentEventType.TextDelta,
                threadId: "thread-1",
                turnExecutionId: executionId,
                delta: "canonical delivery",
              },
            },
          },
          createdAt: NOW,
          updatedAt: NOW,
        },
      },
    }],
  };
}

describe("provider composition", () => {
  let root: Awaited<ReturnType<typeof createAgentTestComposition>>;
  let seedDatabase: Database | undefined;
  let temporaryDirectory: string | undefined;
  const previousDatabasePath = process.env.MCODE_DB_PATH;

  beforeEach(async () => {
    temporaryDirectory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-provider-composition-"));
    process.env.MCODE_DB_PATH = NodePath.join(temporaryDirectory, "mcode.db");
    root = await createAgentTestComposition(temporaryDirectory);
    seedDatabase = openDatabase({ dbPath: process.env.MCODE_DB_PATH });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await runNativeCommand(root.providerResources.nativeRegistry.shutdown());
    await root.providerComposition.ingress.stopAdmissionAndDrain();
    seedDatabase?.close(true);
    seedDatabase = undefined;
    await root.threadCompletion.shutdown();
    await root.threadControl.delegatedTasks.dispose();
    await closeAgentTestComposition(root);
    root.jobObject.close();
    if (previousDatabasePath === undefined) delete process.env.MCODE_DB_PATH;
    else process.env.MCODE_DB_PATH = previousDatabasePath;
    if (temporaryDirectory) NodeFS.rmSync(temporaryDirectory, { recursive: true, force: true });
    temporaryDirectory = undefined;
  });

  it("constructs providers before ingress starts and accepts worker-owned canonical progress", async () => {
    const host = root.providerHost;
    const ingress = root.providerComposition.ingress;
    const runtime = root.agents.workers;
    await runtime.whenReady();
    const registry = root.providerResources.nativeRegistry;
    const providers = registry.resolveAll();
    const received: ProviderEventIngressEvent[] = [];

    expect(providers.map((provider) => provider.id)).toEqual(expect.arrayContaining([
      "claude", "copilot", "codex", "cursor",
    ]));

    ingress.start(registry, {
      handleProjectedCommitted: (event) => received.push(event),
      handleProviderFileMutation: () => undefined,
      handleProviderTurnDiff: () => undefined,
    });

    if (!seedDatabase || !temporaryDirectory) throw new Error("The fixture seed database must be initialized");
    seedThread(seedDatabase, temporaryDirectory);
    root.agents.publication.bind(() => undefined);
    vi.spyOn(registry.resolve("cursor"), "sendTurn").mockReturnValue(Effect.void);
    vi.spyOn(root.providerRuntime.availability, "assertUsable").mockReturnValue(undefined);
    await root.agentFacade.sendMessage({
      threadId: "thread-1", sourceTurnId: "turn-1", content: "Start", provider: "cursor", model: "auto",
      permissionMode: "full",
    });
    const owned = runtime.owner.current("thread-1");
    if (!owned) throw new Error("The agent must start a worker-owned execution");

    await expect(host.events.submit(runtimeBatch(owned.execution.executionId))).resolves.toMatchObject({
      commit: { outcome: "accepted", eventCount: 1 },
      delivery: { ingress: "not-required" },
    });
    expect(received).toEqual([]);
  });

  it("waits for provider cleanup even when another provider shutdown fails", async () => {
    const registry = root.providerResources.nativeRegistry;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const failure = new Error("Provider cleanup failed");
    vi.spyOn(registry.resolve("codex"), "shutdown").mockReturnValue(Effect.promise(() => pending));
    vi.spyOn(registry.resolve("claude"), "shutdown").mockImplementation(() => Effect.fail(new ProviderOperationFailed({ provider: "claude", operation: "shutdown", cause: failure })));
    let settled = false;
    const shutdown = shutdownProviderResources({
      providers: registry, runner: { run: runBoundary },
      codexLifecycle: { close: async () => {} },
      ingress: { stopAdmissionAndDrain: async () => {} },
      setPhase: () => {}, captureCleanupFailure: (cleanup) => cleanup(),
    }).finally(() => { settled = true; });
    const rejected = expect(shutdown).rejects.toMatchObject({ errors: [failure] });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
    } finally {
      release();
      await rejected;
      vi.restoreAllMocks();
    }
  });
});
