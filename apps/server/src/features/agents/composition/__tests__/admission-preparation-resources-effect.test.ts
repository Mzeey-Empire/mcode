import "reflect-metadata";
import { NativeProviderRegistry } from "../../../providers/composition/provider-resources.js";
import { nativeProviderFixture } from "../../orchestration/__tests__/native-provider-fixture.js";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeEvents from "node:events";
import type { Database } from "bun:sqlite";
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
import { MessageRepo } from "../../conversation/persistence/message-repo.js";
import { WorkerOwnedTurnRuntime } from "../../execution/worker-owned-turn-runtime.js";
import { TurnAdmissionDispatchCoordinator, TURN_ADMISSION_DISPATCH_COORDINATOR } from "../../turns/turn-admission-dispatch-coordinator.js";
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

async function fixture(resources: typeof AgentResources.Service) {
  container.reset();
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-admission-preparation-"));
  directory = root;
  vi.stubEnv("MCODE_DB_PATH", NodePath.join(root, "app.sqlite"));
  await setupContainer(root, {
    authToken: "terminal-test-token", singleInstance: false, instanceToken: null, worktreeIdentity: null,
    hostname: "127.0.0.1", port: 0,
  }, { agentResources: resources, effectRunner: { run: runBoundary, start: startBoundary } });
  database = container.resolve<Database>("Database");
  await container.resolve(WorkerOwnedTurnRuntime).whenReady();
  container.registerInstance(HandoffStorage, HandoffStorage.forTesting({ mcodeDirFn: () => root }));
  const provider: ScriptedProvider = Object.assign(new NodeEvents.EventEmitter(), {
    id: "codex" as const, descriptor: { id: "codex" as const, capabilities: [] },
    supportsCompletion: false, maxInputCharactersPerTurn: 16_000,
    sendTurn: async () => {}, stopSession: async () => {},
    shutdown: () => {}, listModels: async () => [],
  });
  container.registerInstance(NativeProviderRegistry.key, nativeProviderFixture({
    resolve: () => provider, resolveAll: () => [provider], shutdown: async () => {},
  }));
  const workspace = await container.resolve(WorkspaceRepo).create("Setup", root);
  const threads = container.resolve(ThreadRepo);
  const thread = await threads.create(workspace.id, "Setup", "worktree", "main", true, "codex");
  await threads.updateWorktreePath(thread.id, root);
  return {
    thread,
    admission: container.resolve<TurnAdmissionDispatchCoordinator>(TURN_ADMISSION_DISPATCH_COORDINATOR),
    attachments: container.resolve(AttachmentService),
    messages: container.resolve(MessageRepo),
  };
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

describe("automatic setup preparation owned by the agent layer", () => {
  it("never queues an initial turn when attachment preparation returns after disposal", async () => {
    const allowed = Promise.withResolvers<void>();
    await withResources((resources, scope) => Effect.gen(function* () {
      const { thread, admission, attachments, messages } = yield* Effect.promise(() => fixture(resources));
      const writing = Promise.withResolvers<void>();
      const returned = Promise.withResolvers<void>();
      vi.spyOn(attachments, "persist").mockImplementationOnce(async () => {
        writing.resolve();
        await allowed.promise;
        returned.resolve();
        return { stored: [], persisted: [] };
      });
      const pending = admission.admitInitialAutomaticTurn({ threadId: thread.id, content: "Start setup" })
        .then(() => "queued", () => "interrupted");
      yield* Effect.promise(() => writing.promise);
      yield* Scope.close(scope, Exit.void);
      expect(yield* Effect.promise(() => pending)).toBe("interrupted");
      allowed.resolve();
      yield* Effect.promise(() => returned.promise);
      yield* TestClock.adjust(30_000);
      expect(messages.getLatestSequenceIncludingInternal(thread.id)).toBe(0);
    }).pipe(Effect.ensuring(Effect.sync(() => allowed.resolve()))));
  });

  it("preserves the original initial setup storage error and admits the next attempt", async () => {
    await withResources((resources) => Effect.gen(function* () {
      const { thread, admission, attachments, messages } = yield* Effect.promise(() => fixture(resources));
      const failure = new Error("Setup attachments unavailable");
      vi.spyOn(attachments, "persist").mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
      const attempt = () => admission.admitInitialAutomaticTurn({ threadId: thread.id, content: "Start setup" })
        .then(() => undefined, (error: unknown) => error);
      expect(yield* Effect.promise(attempt)).toBe(failure);
      expect(yield* Effect.promise(attempt)).toBe(failure);
      expect(messages.getLatestSequenceIncludingInternal(thread.id)).toBe(0);
    }));
  });
});
