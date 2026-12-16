import "reflect-metadata";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { container } from "tsyringe";
import type { Database } from "bun:sqlite";
import { AgentEventType } from "@mcode/contracts/events/agent-event";
import type { ProviderHostPorts } from "@mcode/providers";

import { setupContainer } from "../../../../application/composition/container.js";
import { WorkerOwnedTurnRuntime } from "../../../agents/execution/worker-owned-turn-runtime.js";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { openDatabase } from "../../../../runtime/persistence/sqlite/database.js";
import { NativeProviderRegistry } from "../provider-resources.js";
import { runBoundary } from "@mcode/shared/effect";
import { Effect } from "effect";
import { ProviderOperationFailed } from "@mcode/providers";
import { shutdownProviderResources } from "../../../../application/bootstrap/provider-shutdown.js";
import { runNativeCommand } from "./native-command.js";
import { SettingsService } from "../../../settings/settings-service.js";
import { ProviderEventIngress, type ProviderEventIngressEvent } from "../provider-event-ingress.js";

const EXECUTION_ID = "00000000-0000-4000-8000-000000000001";
const NOW = "2026-08-28T12:00:00.000Z";

function seedThread(db: Database): void {
  db.prepare(
    "INSERT INTO workspaces (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run("workspace-1", "Workspace", "C:/workspace", NOW, NOW);
  db.prepare(
    "INSERT INTO threads (id, workspace_id, title, branch, provider, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("thread-1", "workspace-1", "Thread", "main", "cursor", NOW, NOW);
}

function runtimeBatch(): Parameters<ProviderHostPorts["events"]["submit"]>[0] {
  return {
    threadId: "thread-1",
    turnId: "turn-1",
    executionId: EXECUTION_ID,
    batchId: "cursor:runtime-event-1",
    deliveryAttempt: 1,
    phase: "running",
    events: [{
      eventId: "cursor:runtime-event-1",
      routing: {
        threadId: "thread-1",
        turnId: "turn-1",
        executionId: EXECUTION_ID,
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
                turnExecutionId: EXECUTION_ID,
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

describe("provider composition container", () => {
  let database: Database | undefined;
  let seedDatabase: Database | undefined;
  let temporaryDirectory: string | undefined;
  const previousDatabasePath = process.env.MCODE_DB_PATH;

  beforeEach(async () => {
    container.reset();
    temporaryDirectory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-provider-composition-"));
    process.env.MCODE_DB_PATH = NodePath.join(temporaryDirectory, "mcode.db");
    await setupContainer(temporaryDirectory, {
      authToken: "terminal-test-token", singleInstance: false, instanceToken: null, worktreeIdentity: null,
      hostname: "127.0.0.1", port: 0,
    });
    database = container.resolve<Database>("Database");
    seedDatabase = openDatabase({ dbPath: process.env.MCODE_DB_PATH });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await runNativeCommand(container.resolve<typeof NativeProviderRegistry.Service>(NativeProviderRegistry.key).shutdown());
    await container.resolve(ProviderEventIngress).stopAdmissionAndDrain();
    await container.resolve(WorkerOwnedTurnRuntime).close();
    container.resolve(SettingsService).dispose();
    await container.resolve(ApplicationDatabaseWriter).close();
    seedDatabase?.close(true);
    seedDatabase = undefined;
    database?.close(true);
    database = undefined;
    container.reset();
    if (previousDatabasePath === undefined) delete process.env.MCODE_DB_PATH;
    else process.env.MCODE_DB_PATH = previousDatabasePath;
    if (temporaryDirectory) NodeFS.rmSync(temporaryDirectory, { recursive: true, force: true });
    temporaryDirectory = undefined;
  });

  it("constructs providers before ingress starts and accepts worker-owned canonical progress", async () => {
    const host = container.resolve<ProviderHostPorts>("ProviderHostPorts");
    const ingress = container.resolve(ProviderEventIngress);
    const registry = container.resolve<typeof NativeProviderRegistry.Service>(NativeProviderRegistry.key);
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

    if (!seedDatabase) throw new Error("The fixture seed database must be initialized");
    seedThread(seedDatabase);
    const runtime = container.resolve(WorkerOwnedTurnRuntime);
    const execution = { threadId: "thread-1", turnId: "turn-1", executionId: EXECUTION_ID };
    await runtime.owner.start({
      execution,
      ownerEpoch: 1,
      providerId: "cursor",
      parentTurn: {
        thread: { id: "thread-1", workspaceId: "workspace-1", providerId: "cursor", createdAt: NOW },
        turnId: "turn-1",
        executionId: EXECUTION_ID,
        permissionMode: "supervised",
        providerIdentities: [],
        userMessage: { kind: "create", messageId: "thread-1-user", content: "Start", sequence: 1 },
      },
    });
    await runtime.providerEvents.bind(execution, 1);

    await expect(host.events.submit(runtimeBatch())).resolves.toMatchObject({
      commit: { outcome: "accepted", eventCount: 1 },
      delivery: { ingress: "not-required" },
    });
    expect(received).toEqual([]);
  });

  it("waits for provider cleanup even when another provider shutdown fails", async () => {
    const registry = container.resolve<typeof NativeProviderRegistry.Service>(NativeProviderRegistry.key);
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
