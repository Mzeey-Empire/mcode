import "reflect-metadata";
import { NativeProviderRegistry } from "../../../providers/composition/provider-resources.js";
import { nativeProviderFixture } from "../../orchestration/__tests__/native-provider-fixture.js";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeEvents from "node:events";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { container } from "tsyringe";
import { Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import type { ScriptedProvider } from "../../orchestration/__tests__/scripted-provider.js";
import { setupContainer } from "../../../../application/composition/container.js";
import { MemoryPressureService } from "../../../../runtime/memory/memory-pressure-service.js";
import { PersistenceScope } from "../../../../runtime/persistence/persistence-scope.js";
import { ApplicationDatabaseWriter } from "../../../../runtime/persistence/sqlite/application-database-writer.js";
import { AttachmentService } from "../../../attachments/storage/attachment-service.js";
import { HandoffStorage } from "../../../handoff/persistence/handoff-storage.js";
import { SnapshotRefPins } from "../../../projects/diffs/snapshots/snapshot-ref-pins.js";
import { WorkspaceRepo } from "../../../projects/persistence/workspace-repo.js";
import { ThreadRepo } from "../../../thread-control/persistence/thread-repo.js";
import { WorkerOwnedTurnRuntime } from "../../execution/worker-owned-turn-runtime.js";
import { TurnRuntimeController } from "../../orchestration/turn-runtime-controller.js";
import { AgentResources } from "../agent-resources.js";

const runner = { run: runBoundary, start: startBoundary };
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

async function fixture(resources: typeof AgentResources.Service) {
  container.reset();
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-admission-"));
  directory = root;
  vi.stubEnv("MCODE_DB_PATH", NodePath.join(root, "app.sqlite"));
  await setupContainer(root, {
    authToken: "terminal-test-token", singleInstance: false, instanceToken: null, worktreeIdentity: null,
    hostname: "127.0.0.1", port: 0,
  }, { agentResources: resources, effectRunner: runner });
  database = container.resolve<Database>("Database");
  await container.resolve(WorkerOwnedTurnRuntime).whenReady();
  container.registerInstance(HandoffStorage, HandoffStorage.forTesting({ mcodeDirFn: () => root }));
  const sends: string[] = [];
  const provider: ScriptedProvider = Object.assign(new NodeEvents.EventEmitter(), {
    id: "codex" as const, descriptor: { id: "codex" as const, capabilities: [] },
    supportsCompletion: false, maxInputCharactersPerTurn: 16_000,
    sendTurn: async () => { sends.push("sent"); }, stopSession: async () => {},
    shutdown: () => {}, listModels: async () => [],
  });
  container.registerInstance(NativeProviderRegistry.key, nativeProviderFixture({
    resolve: () => provider, resolveAll: () => [provider], shutdown: async () => {},
  }));
  const workspace = await container.resolve(WorkspaceRepo).create("Admission", root);
  const thread = await container.resolve(ThreadRepo).create(workspace.id, "Admission", "direct", "main", true, "codex");
  return { thread, sends, attachments: container.resolve(AttachmentService), controller: container.resolve(TurnRuntimeController) };
}

function withResources(test: (resources: typeof AgentResources.Service, scope: Scope.Closeable) => Effect.Effect<void>) {
  return runBoundary(Effect.scoped(Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const context = yield* Layer.buildWithScope(AgentResources.layer(null), scope);
    const resources = yield* Effect.provide(AgentResources, context);
    yield* test(resources, scope);
  })).pipe(Effect.provide(TestClock.layer())));
}

describe("admission owned by the agent layer", () => {
  it("releases a reserved turn on layer close and never dispatches when storage later returns", async () => {
    const allowed = Promise.withResolvers<void>();
    await withResources((resources, scope) => Effect.gen(function* () {
      const { thread, sends, attachments, controller } = yield* Effect.promise(() => fixture(resources));
      const writing = Promise.withResolvers<void>();
      vi.spyOn(attachments, "persist").mockImplementationOnce(async () => {
        writing.resolve();
        await allowed.promise;
        return { stored: [], persisted: [] };
      });
      const send = controller.sendMessage({ threadId: thread.id, content: "Start", provider: "codex", model: "gpt-5.5", permissionMode: "full" })
        .then(() => "sent", () => "interrupted");
      yield* Effect.promise(() => writing.promise);
      expect(controller.runtimeAccess().activeTurnThreadIds()).toEqual([thread.id]);
      yield* Scope.close(scope, Exit.void);
      expect(yield* Effect.promise(() => send)).toBe("interrupted");
      expect(controller.runtimeAccess().activeTurnThreadIds()).toEqual([]);
      allowed.resolve();
      yield* TestClock.adjust(30_000);
      expect(sends).toEqual([]);
    }).pipe(Effect.ensuring(Effect.sync(() => allowed.resolve()))));
  });

  it("preserves a storage failure and releases the reservation before the next admission", async () => {
    await withResources((resources) => Effect.gen(function* () {
      const { thread, sends, attachments, controller } = yield* Effect.promise(() => fixture(resources));
      const failure = new Error("Attachment storage unavailable");
      vi.spyOn(attachments, "persist").mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
      const command = { threadId: thread.id, content: "Start", provider: "codex" as const, model: "gpt-5.5", permissionMode: "full" as const };
      const failed = () => controller.sendMessage(command).then(() => undefined, (error: unknown) => error);
      expect(yield* Effect.promise(failed)).toBe(failure);
      expect(controller.runtimeAccess().activeTurnThreadIds()).toEqual([]);
      // A leaked mutation reservation would reject this retry as busy before it reached storage.
      expect(yield* Effect.promise(failed)).toBe(failure);
      expect(controller.runtimeAccess().activeTurnThreadIds()).toEqual([]);
      expect(sends).toEqual([]);
    }));
  });
});
