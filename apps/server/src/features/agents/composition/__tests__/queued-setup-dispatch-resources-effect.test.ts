import "reflect-metadata";
import { NativeProviderRegistry } from "../../../providers/composition/provider-resources.js";
import { nativeProviderFixture } from "../../orchestration/__tests__/native-provider-fixture.js";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Database } from "bun:sqlite";
import { container } from "tsyringe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import type { ScriptedProvider } from "../../orchestration/__tests__/scripted-provider.js";
import { setupContainer } from "../../../../application/composition/container.js";
import { MemoryPressureService } from "../../../../runtime/memory/memory-pressure-service.js";
import { PersistenceScope } from "../../../../runtime/persistence/persistence-scope.js";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { SnapshotRefPins } from "../../../projects/diffs/snapshots/snapshot-ref-pins.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { ThreadStartupService } from "../../../thread-startup/thread-startup-service.js";
import { MessageRepo } from "../../conversation/persistence/message-repo.js";
import { WorkerOwnedTurnRuntime } from "../../execution/worker-owned-turn-runtime.js";
import { TurnRuntimeController } from "../../orchestration/turn-runtime-controller.js";
import { AgentResources } from "../agent-resources.js";

let directory: string | undefined;
let database: Database | undefined;

afterEach(async () => {
  if (database) {
    await container.resolve(SnapshotRefPins).drain();
    await container.resolve(WorkerOwnedTurnRuntime).close();
    await container.resolve(MemoryPressureService).dispose();
    await container.resolve(PersistenceScope).close();
    await container.resolve(ApplicationDatabaseWriter).close();
    database.close(true);
    database = undefined;
    container.reset();
  }
  if (directory) NodeFS.rmSync(directory, { recursive: true, force: true });
  directory = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("queued setup dispatch owned by the agent layer", () => {
  it("never dispatches when its startup commit returns after disposal", async () => {
    const allowed = Promise.withResolvers<void>();
    await runBoundary(Effect.scoped(Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
      const context = yield* Layer.buildWithScope(AgentResources.layer(null), scope);
      const resources = yield* Effect.provide(AgentResources, context);
      yield* Effect.promise(async () => {
        container.reset();
        directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-queued-setup-dispatch-"));
        vi.stubEnv("MCODE_DB_PATH", NodePath.join(directory, "app.sqlite"));
  await setupContainer(directory, {
    authToken: "terminal-test-token", singleInstance: false, instanceToken: null, worktreeIdentity: null,
    hostname: "127.0.0.1", port: 0,
  }, { agentResources: resources, effectRunner: { run: runBoundary, start: startBoundary } });
        database = container.resolve<Database>("Database");
        await container.resolve(WorkerOwnedTurnRuntime).whenReady();
      });
      const sendTurn = vi.fn(async () => {});
      const provider: ScriptedProvider = Object.assign(new NodeEvents.EventEmitter(), {
        id: "codex" as const, descriptor: { id: "codex" as const, capabilities: [] },
        supportsCompletion: false, maxInputCharactersPerTurn: 16_000,
        sendTurn, stopSession: async () => {}, shutdown: () => {}, listModels: async () => [],
      });
      container.registerInstance(NativeProviderRegistry.key, nativeProviderFixture({
        resolve: () => provider, resolveAll: () => [provider], shutdown: async () => {},
      }));
      const thread = yield* Effect.promise(async () => {
        const workspace = await container.resolve(WorkspaceRepo).create("Queued setup", directory ?? "");
        const created = await container.resolve(ThreadRepo).create(workspace.id, "Queued setup", "worktree", "main", true, "codex");
        const startups = container.resolve(ThreadStartupService);
        const startupId = "075771b9-5137-47c0-8cec-d95ab54bb2dd";
        await startups.start({ startupId, workspaceId: workspace.id, kind: "managed-worktree" });
        await startups.advance(startupId, "thread");
        await startups.bindThread(startupId, created.id);
        await startups.advance(startupId, "worktree");
        await startups.advance(startupId, "setup");
        return created;
      });
      const controller = container.resolve(TurnRuntimeController);
      const writer = container.resolve(ApplicationDatabaseWriter);
      const execute = writer.execute.bind(writer);
      const writing = Promise.withResolvers<void>();
      const returned = Promise.withResolvers<void>();
      vi.spyOn(writer, "execute").mockImplementationOnce(async (...args) => {
        writing.resolve();
        await allowed.promise;
        try { return await execute(...args); } finally { returned.resolve(); }
      });
      let settled = false;
      const dispatch = controller.dispatchQueuedAutomaticTurn({
        threadId: thread.id, messageId: "queued-setup-message", content: "Continue after setup",
        displayContent: "Continue after setup", model: "", permissionMode: "default", provider: "codex",
        attachments: [], persistedAttachments: [], mentions: [],
      }).then(() => "dispatched", () => "interrupted").finally(() => { settled = true; });
      yield* Effect.promise(() => writing.promise);
      yield* TestClock.adjust(999);
      expect(settled).toBe(false);
      yield* Scope.close(scope, Exit.void);
      expect(yield* Effect.promise(() => dispatch)).toBe("interrupted");
      allowed.resolve();
      yield* Effect.promise(() => returned.promise);
      yield* TestClock.adjust(30_000);
      expect(sendTurn.mock.calls).toEqual([]);
      expect(container.resolve(MessageRepo).getLatestSequenceIncludingInternal(thread.id)).toBe(0);
      expect(controller.runtimeAccess().activeThreadIds()).toEqual([]);
    })).pipe(Effect.ensuring(Effect.sync(() => allowed.resolve())), Effect.provide(TestClock.layer())));
  });
});
